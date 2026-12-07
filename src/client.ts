import { WebStatusError } from "./errors";
import { normalizeQuery, q } from "./query";
import type {
  ApiResponse,
  BackoffOptions,
  BaselineStatus,
  ClientOptions,
  Feature,
  FetchLike,
  QueryInput,
  RequestOptions,
  WebStatusClient,
} from "./types";

const DEFAULT_BASE_URL = "https://api.webstatus.dev/v1/features";
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY = 3;
const DEFAULT_BACKOFF: ResolvedBackoff = { base: 300, factor: 2, max: 5000, jitter: true };

/** Largest delay `setTimeout` accepts; bigger values fire immediately. */
const MAX_TIMER_MS = 2_147_483_647;
const MAX_ERROR_BODY_CHARS = 4096;

interface ResolvedBackoff {
  base: number;
  factor: number;
  max: number;
  jitter: boolean;
}

interface LinkedSignal {
  readonly signal: AbortSignal;
  readonly cleanup: () => void;
  readonly isTimedOut: () => boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requireRange(name: string, value: number, min: number, integer = false): number {
  if (!Number.isFinite(value) || value < min || (integer && !Number.isInteger(value))) {
    const kind = integer ? "an integer" : "a finite number";
    throw new RangeError(`${name} must be ${kind} >= ${min}, got ${value}`);
  }
  return value;
}

/** Returns the timer delay, or `undefined` when the timeout is disabled. */
function resolveTimeout(value: number): number | undefined {
  if (Number.isNaN(value) || value < 0) {
    throw new RangeError(`timeout must be a number >= 0, got ${value}`);
  }
  if (value === 0 || value === Number.POSITIVE_INFINITY) return undefined;
  return Math.min(value, MAX_TIMER_MS);
}

function resolveBackoff(options: BackoffOptions | undefined): ResolvedBackoff {
  return {
    base: requireRange("backoff.base", options?.base ?? DEFAULT_BACKOFF.base, 0),
    factor: requireRange("backoff.factor", options?.factor ?? DEFAULT_BACKOFF.factor, 1),
    max: requireRange("backoff.max", options?.max ?? DEFAULT_BACKOFF.max, 0),
    jitter: options?.jitter ?? DEFAULT_BACKOFF.jitter,
  };
}

function computeDelay(attempt: number, backoff: ResolvedBackoff): number {
  const raw = backoff.base * backoff.factor ** attempt;
  const delay = Number.isFinite(raw) ? Math.min(backoff.max, Math.round(raw)) : backoff.max;
  if (!backoff.jitter) return delay;
  return delay - Math.round(delay * 0.2 * Math.random());
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function isRetryable(error: WebStatusError): boolean {
  switch (error.code) {
    case "HTTP":
      return error.status !== undefined && isRetryableStatus(error.status);
    case "TIMEOUT":
    case "NETWORK":
      return true;
    case "BAD_RESPONSE":
      return false;
  }
}

/** Parses `Retry-After` (delta-seconds or HTTP-date) into milliseconds. */
function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function mergeHeaders(...sources: readonly (HeadersInit | undefined)[]): Headers {
  const merged = new Headers();
  for (const source of sources) {
    if (source !== undefined) new Headers(source).forEach((value, key) => merged.set(key, value));
  }
  return merged;
}

/**
 * Combines the caller's signal with a timeout. The caller must check
 * `userSignal.aborted` first: an already aborted signal never fires `abort` again.
 */
function linkSignals(
  userSignal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): LinkedSignal {
  const controller = new AbortController();
  let timedOut = false;

  const onAbort = (): void => controller.abort(userSignal?.reason);
  userSignal?.addEventListener("abort", onAbort, { once: true });

  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      userSignal?.removeEventListener("abort", onAbort);
    },
    isTimedOut: () => timedOut,
  };
}

/** Reads an error body without ever throwing. Long bodies are clipped and returned as text. */
async function readErrorBody(response: Response): Promise<unknown> {
  let text: string;
  try {
    text = await response.text();
  } catch {
    return undefined;
  }
  if (text.length > MAX_ERROR_BODY_CHARS) return text.slice(0, MAX_ERROR_BODY_CHARS);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

async function httpError(response: Response, url: string): Promise<WebStatusError> {
  return new WebStatusError("HTTP", `HTTP ${response.status} ${response.statusText}`.trim(), {
    url,
    status: response.status,
    statusText: response.statusText,
    body: await readErrorBody(response),
    retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
  });
}

/** Parses JSON. A syntax error is a bad payload; anything else is a transport failure. */
async function readJson(response: Response, url: string): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new WebStatusError("BAD_RESPONSE", "Response body is not valid JSON", {
        url,
        status: response.status,
        cause: error,
      });
    }
    throw error;
  }
}

/**
 * Checks the envelope of a page. Individual features are not validated.
 * A missing `data` is treated as an empty page.
 */
function toApiResponse(payload: unknown, url: string): ApiResponse {
  const invalid = (reason: string): WebStatusError =>
    new WebStatusError("BAD_RESPONSE", reason, { url });

  if (!isRecord(payload)) throw invalid("Response is not a JSON object");

  const data = payload["data"];
  if (data !== undefined && !Array.isArray(data)) throw invalid("Response data is not an array");

  const metadata = payload["metadata"];
  if (metadata !== undefined) {
    if (!isRecord(metadata)) throw invalid("Response metadata is not an object");
    const token = metadata["next_page_token"];
    if (token !== undefined && typeof token !== "string") {
      throw invalid("Response next_page_token is not a string");
    }
  }

  return { ...payload, data: data ?? [] } as unknown as ApiResponse;
}

/**
 * Creates a client for the webstatus.dev features API.
 *
 * Requests are retried on network errors, timeouts, 429 and 5xx. Other statuses
 * and malformed payloads fail immediately.
 *
 * @throws {RangeError} On invalid `timeout`, `retry` or `backoff` values.
 * @throws {TypeError} When `baseURL` is not a valid URL.
 */
export function createWebStatusClient(options: ClientOptions = {}): WebStatusClient {
  const baseURL = new URL(options.baseURL ?? DEFAULT_BASE_URL);
  const defaultTimeoutMs = resolveTimeout(options.timeout ?? DEFAULT_TIMEOUT_MS);
  const defaultRetry = requireRange("retry", options.retry ?? DEFAULT_RETRY, 0, true);
  const backoff = resolveBackoff(options.backoff);
  const defaultHeaders = mergeHeaders(
    options.headers,
    options.userAgent === undefined ? undefined : { "user-agent": options.userAgent },
  );
  // Resolved on every call so that replacing globalThis.fetch later still works.
  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  function buildUrl(query: string, pageToken: string | undefined): string {
    const url = new URL(baseURL.href);
    if (query !== "") url.searchParams.set("q", query);
    if (pageToken !== undefined && pageToken !== "") url.searchParams.set("page_token", pageToken);
    return url.toString();
  }

  async function fetchOnce(
    url: string,
    headers: Headers,
    timeoutMs: number | undefined,
    userSignal: AbortSignal | undefined,
  ): Promise<ApiResponse> {
    userSignal?.throwIfAborted();
    const link = linkSignals(userSignal, timeoutMs);
    try {
      const response = await fetchImpl(url, { signal: link.signal, headers });
      if (!response.ok) throw await httpError(response, url);
      return toApiResponse(await readJson(response, url), url);
    } catch (error) {
      // An abort requested by the caller always wins and is rethrown untouched.
      userSignal?.throwIfAborted();
      if (error instanceof WebStatusError) throw error;
      if (timeoutMs !== undefined && link.isTimedOut()) {
        throw new WebStatusError("TIMEOUT", `Request timed out after ${timeoutMs}ms`, {
          url,
          cause: error,
        });
      }
      throw new WebStatusError("NETWORK", `Request failed: ${errorMessage(error)}`, {
        url,
        cause: error,
      });
    } finally {
      link.cleanup();
    }
  }

  /** Delay before the next attempt, or `undefined` when the server asks to wait too long. */
  function retryDelay(error: WebStatusError, attempt: number): number | undefined {
    if (error.retryAfterMs === undefined) return computeDelay(attempt, backoff);
    return error.retryAfterMs <= backoff.max ? error.retryAfterMs : undefined;
  }

  async function requestPage(
    query: string,
    pageToken: string | undefined,
    opts: RequestOptions = {},
  ): Promise<ApiResponse> {
    const retries =
      opts.retry === undefined ? defaultRetry : requireRange("retry", opts.retry, 0, true);
    const timeoutMs = opts.timeout === undefined ? defaultTimeoutMs : resolveTimeout(opts.timeout);
    const url = buildUrl(query, pageToken);
    const headers = mergeHeaders(defaultHeaders, opts.headers);

    for (let attempt = 0; ; attempt++) {
      try {
        return await fetchOnce(url, headers, timeoutMs, opts.signal);
      } catch (error) {
        if (attempt >= retries || !(error instanceof WebStatusError) || !isRetryable(error)) {
          throw error;
        }
        const delay = retryDelay(error, attempt);
        if (delay === undefined) throw error;
        await sleep(delay, opts.signal);
      }
    }
  }

  async function* pages(
    query?: QueryInput,
    opts?: RequestOptions,
  ): AsyncGenerator<ApiResponse, void, unknown> {
    const queryString = normalizeQuery(query);
    const seenTokens = new Set<string>();
    let token: string | undefined;
    do {
      const page = await requestPage(queryString, token, opts);
      yield page;

      const next = page.metadata?.next_page_token;
      token = next === "" || page.data.length === 0 ? undefined : next;
      if (token !== undefined) {
        if (seenTokens.has(token)) {
          throw new WebStatusError("BAD_RESPONSE", "Server returned the same page token twice", {
            url: baseURL.href,
          });
        }
        seenTokens.add(token);
      }
    } while (token !== undefined);
  }

  async function* stream(
    query?: QueryInput,
    opts?: RequestOptions,
  ): AsyncGenerator<Feature, void, unknown> {
    for await (const page of pages(query, opts)) {
      yield* page.data;
    }
  }

  async function features(query?: QueryInput, opts?: RequestOptions): Promise<Feature[]> {
    const out: Feature[] = [];
    for await (const item of stream(query, opts)) out.push(item);
    return out;
  }

  async function feature(id: string, opts?: RequestOptions): Promise<Feature | null> {
    for await (const item of stream(q().id(id), opts)) {
      if (item.feature_id === id) return item;
    }
    return null;
  }

  function baseline(status: BaselineStatus, opts?: RequestOptions): Promise<Feature[]> {
    return features(q().baseline(status), opts);
  }

  function byGroup(
    group: string,
    status?: BaselineStatus,
    opts?: RequestOptions,
  ): Promise<Feature[]> {
    const builder = q().group(group);
    if (status) builder.baseline(status);
    return features(builder, opts);
  }

  function css(status?: BaselineStatus, opts?: RequestOptions): Promise<Feature[]> {
    return byGroup("css", status, opts);
  }

  function javascript(status?: BaselineStatus, opts?: RequestOptions): Promise<Feature[]> {
    return byGroup("javascript", status, opts);
  }

  function html(status?: BaselineStatus, opts?: RequestOptions): Promise<Feature[]> {
    return byGroup("html", status, opts);
  }

  function inDateRange(
    start: string,
    end: string,
    status?: BaselineStatus,
    opts?: RequestOptions,
  ): Promise<Feature[]> {
    const builder = q().range(start, end);
    if (status) builder.baseline(status);
    return features(builder, opts);
  }

  return {
    features,
    pages,
    stream,
    feature,
    baseline,
    byGroup,
    css,
    javascript,
    html,
    inDateRange,
  };
}
