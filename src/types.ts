/** Baseline status of a web platform feature. */
export type BaselineStatus = "limited" | "newly" | "widely";

/** Structured alternative to a query string. All fields are combined with `AND`. */
export interface FeatureQuery {
  baselineStatus?: BaselineStatus | undefined;
  /** Inclusive range of baseline dates, e.g. `{ start: "2023-01-01", end: "2023-12-31" }`. */
  baselineDateRange?: { start: string; end: string } | undefined;
  featureId?: string | undefined;
  group?: string | undefined;
  snapshot?: string | undefined;
  /** Raw query text, appended as is. */
  customQuery?: string | undefined;
}

/**
 * Mutable fluent builder for the `q` search parameter.
 * Every method appends a term and returns the same builder.
 */
export interface QueryBuilder {
  baseline(status: BaselineStatus): QueryBuilder;
  range(start: string, end: string): QueryBuilder;
  id(id: string): QueryBuilder;
  group(group: string): QueryBuilder;
  snapshot(s: string): QueryBuilder;
  /** Appends raw query text. Blank input is ignored. */
  custom(q: string): QueryBuilder;
  /** Same as {@link QueryBuilder.custom}. */
  andRaw(term: string): QueryBuilder;
  /** Renders all terms joined with `AND`. */
  toString(): string;
  /** Returns an independent copy. */
  clone(): QueryBuilder;
}

export type QueryInput = string | FeatureQuery | QueryBuilder;

export type BrowserKey =
  | "chrome"
  | "chrome_android"
  | "edge"
  | "firefox"
  | "firefox_android"
  | "safari"
  | "safari_ios";

export interface BrowserInfo {
  date?: string;
  status: string;
  version?: string;
}

type JsonScalar = string | number | boolean | null;
export type JsonValue = JsonScalar | JsonValue[] | { [key: string]: JsonValue };

export interface Feature {
  baseline: {
    status: BaselineStatus;
    low_date?: string;
    high_date?: string;
  };
  browser_implementations: Partial<Record<BrowserKey, BrowserInfo>>;
  feature_id: string;
  name: string;
  spec: { links: Array<{ link: string }> };
  group?: string;
  developer_signals?: { link: string; upvotes?: number };
  usage?: Partial<Record<BrowserKey, { daily?: number }>>;
  wpt?: {
    experimental?: Partial<
      Record<BrowserKey, { score?: number; metadata?: Record<string, JsonValue> }>
    >;
    stable?: Partial<Record<BrowserKey, { score?: number; metadata?: Record<string, JsonValue> }>>;
  };
}

export interface ApiResponse {
  /** Features of the page. Always an array: a missing `data` is normalized to `[]`. */
  data: Feature[];
  metadata?: { next_page_token?: string; total?: number };
}

/** Minimal `fetch` signature accepted by the client. */
export interface FetchLike {
  (input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

/** Exponential backoff between retries. */
export interface BackoffOptions {
  /** Delay before the first retry, in milliseconds. Default: `300`. */
  base?: number | undefined;
  /** Multiplier applied for every further retry. Default: `2`. */
  factor?: number | undefined;
  /** Upper bound of a single delay, in milliseconds. Default: `5000`. */
  max?: number | undefined;
  /** Shorten each delay by a random 0–20%. Default: `true`. */
  jitter?: boolean | undefined;
}

export interface ClientOptions {
  /** Features endpoint. Default: `https://api.webstatus.dev/v1/features`. */
  baseURL?: string | undefined;
  /**
   * Timeout of one attempt in milliseconds, covering headers and body.
   * `0` or `Infinity` disables it. Default: `30000`.
   */
  timeout?: number | undefined;
  /** Retries after the first attempt, so at most `retry + 1` attempts. Default: `3`. */
  retry?: number | undefined;
  backoff?: BackoffOptions | undefined;
  /** Custom `fetch`. Default: `globalThis.fetch`, resolved on every call. */
  fetch?: FetchLike | undefined;
  headers?: HeadersInit | undefined;
  /** Sent as `user-agent`. Overrides the same header from `headers`. Browsers ignore it. */
  userAgent?: string | undefined;
}

export interface RequestOptions {
  /** Aborts the request. The client then throws `signal.reason` and does not retry. */
  signal?: AbortSignal | undefined;
  /** Merged over the client headers. */
  headers?: HeadersInit | undefined;
  /** Overrides {@link ClientOptions.timeout}. */
  timeout?: number | undefined;
  /** Overrides {@link ClientOptions.retry}. */
  retry?: number | undefined;
}

/**
 * Client for the webstatus.dev features API.
 * Failures are reported as `WebStatusError`; aborts rethrow `signal.reason`.
 */
export interface WebStatusClient {
  /** Loads every page into memory. Prefer {@link WebStatusClient.stream} for large result sets. */
  features(query?: QueryInput, opts?: RequestOptions): Promise<Feature[]>;
  /** Yields raw pages lazily, one request per iteration. */
  pages(query?: QueryInput, opts?: RequestOptions): AsyncGenerator<ApiResponse, void, unknown>;
  /** Yields features lazily across pages. */
  stream(query?: QueryInput, opts?: RequestOptions): AsyncGenerator<Feature, void, unknown>;
  /** Returns the feature whose `feature_id` equals `id`, or `null`. Stops at the first match. */
  feature(id: string, opts?: RequestOptions): Promise<Feature | null>;
  baseline(status: BaselineStatus, opts?: RequestOptions): Promise<Feature[]>;
  byGroup(group: string, status?: BaselineStatus, opts?: RequestOptions): Promise<Feature[]>;
  css(status?: BaselineStatus, opts?: RequestOptions): Promise<Feature[]>;
  javascript(status?: BaselineStatus, opts?: RequestOptions): Promise<Feature[]>;
  html(status?: BaselineStatus, opts?: RequestOptions): Promise<Feature[]>;
  inDateRange(
    start: string,
    end: string,
    status?: BaselineStatus,
    opts?: RequestOptions,
  ): Promise<Feature[]>;
}
