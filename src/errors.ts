/** Machine-readable reason of a {@link WebStatusError}. */
export type WebStatusErrorCode =
  /** The server answered with a non-2xx status. */
  | "HTTP"
  /** The per-attempt timeout elapsed. */
  | "TIMEOUT"
  /** The request failed before a complete response was received. */
  | "NETWORK"
  /** The response was received but is not a valid API payload. */
  | "BAD_RESPONSE";

export interface WebStatusErrorInit {
  /** URL of the failed request. */
  url: string;
  status?: number | undefined;
  statusText?: string | undefined;
  /** Parsed JSON body of an error response, or its (clipped) text. */
  body?: unknown;
  /** Delay requested by the server through `Retry-After`, in milliseconds. */
  retryAfterMs?: number | undefined;
  cause?: unknown;
}

/**
 * Error thrown by the client for every failure except an abort requested
 * through `RequestOptions.signal`, which rethrows `signal.reason` as is.
 */
export class WebStatusError extends Error {
  override readonly name = "WebStatusError";
  readonly code: WebStatusErrorCode;
  readonly url: string;
  /** HTTP status, set for `HTTP` errors and for `BAD_RESPONSE` errors caused by a 2xx answer. */
  readonly status: number | undefined;
  readonly statusText: string | undefined;
  readonly body: unknown;
  readonly retryAfterMs: number | undefined;

  constructor(code: WebStatusErrorCode, message: string, init: WebStatusErrorInit) {
    super(message, init.cause === undefined ? undefined : { cause: init.cause });
    this.code = code;
    this.url = init.url;
    this.status = init.status;
    this.statusText = init.statusText;
    this.body = init.body;
    this.retryAfterMs = init.retryAfterMs;
  }
}
