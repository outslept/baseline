# baseline

A tiny, readable TypeScript client for the [Web Platform Status API](https://webstatus.dev). Fetch Baseline status and browser compatibility data with a clean, chainable API.

- Typed client and query builder, no runtime dependencies.
- Pagination as async iterators: `pages()` and `stream()`.
- Retries with exponential backoff, `Retry-After` support, per-attempt timeouts and `AbortSignal`.
- Typed errors with a machine-readable `code`.

Requires a runtime with global `fetch`, `AbortSignal.reason` and `AbortSignal.throwIfAborted` (Node.js 20+, modern browsers), or pass your own `fetch`.

## Quick start

```ts
import { createWebStatusClient, q } from "baseline";

const api = createWebStatusClient();

// All widely supported features
const widelySupported = await api.baseline("widely");

// CSS features
const cssFeatures = await api.css();

// A single feature by id (null if there is no exact match)
const grid = await api.feature("grid");

// Features of a group, filtered by status
const newJsFeatures = await api.byGroup("javascript", "newly");

// The query builder for flexible searches
const recentCss = await api.features(
  q().group("css").baseline("newly").range("2023-01-01", "2024-12-31"),
);
```

## Client

```ts
import { createWebStatusClient } from "baseline";

const api = createWebStatusClient(options?);
```

`createWebStatusClient` throws a `RangeError` for an invalid `timeout`, `retry` or `backoff`, and a `TypeError` if `baseURL` is not a valid URL.

### Options

| Option      | Type                                                                 | Default                                 |
| ----------- | -------------------------------------------------------------------- | --------------------------------------- |
| `baseURL`   | `string`                                                             | `https://api.webstatus.dev/v1/features` |
| `timeout`   | `number` (ms, per attempt; `0` or `Infinity` disables it)            | `30000`                                 |
| `retry`     | `number` (retries after the first attempt, integer >= 0)             | `3`                                     |
| `backoff`   | `{ base?: number; factor?: number; max?: number; jitter?: boolean }` | `{ 300, 2, 5000, true }`                |
| `headers`   | `HeadersInit`                                                        | none                                    |
| `userAgent` | `string` (sent as `user-agent`, overrides the same header)           | none                                    |
| `fetch`     | `FetchLike`                                                          | `globalThis.fetch`, resolved per call   |

`retry: 3` means at most 4 attempts. Browsers ignore `user-agent`.

### Methods

- `features(query?, opts?): Promise<Feature[]>`
- `feature(id, opts?): Promise<Feature | null>`
- `baseline(status, opts?): Promise<Feature[]>`
- `byGroup(group, status?, opts?): Promise<Feature[]>`
- `css(status?, opts?): Promise<Feature[]>`
- `javascript(status?, opts?): Promise<Feature[]>`
- `html(status?, opts?): Promise<Feature[]>`
- `inDateRange(start, end, status?, opts?): Promise<Feature[]>`
- `pages(query?, opts?): AsyncGenerator<ApiResponse>`
- `stream(query?, opts?): AsyncGenerator<Feature>`

`query` is a string, a `FeatureQuery` object or a builder created with `q()`. `status` is `"limited" | "newly" | "widely"`.

`features()` and the shortcut methods load every page into memory. For large result sets use `stream()` or `pages()`.

`feature(id)` searches by `id:` and returns the first feature whose `feature_id` equals `id`, stopping as soon as it is found. It returns `null` if there is none.

### Request options (`opts`)

| Option    | Type          | Description                                    |
| --------- | ------------- | ---------------------------------------------- |
| `signal`  | `AbortSignal` | Aborts the request. See [Abort](#abort).       |
| `headers` | `HeadersInit` | Merged over the client headers.                |
| `timeout` | `number`      | Overrides the client `timeout` for this call.  |
| `retry`   | `number`      | Overrides the client `retry` for this call.    |

For paginated calls the options apply to every page request, and `timeout` is per attempt, not for the whole iteration.

## Query builder

```ts
import { q } from "baseline";

const query = q().baseline("widely").group("css").range("2023-01-01", "2024-12-31");

query.toString();
// "baseline_status:widely AND group:css AND baseline_date:2023-01-01..2024-12-31"

const features = await api.features(query);
```

Terms are always joined with `AND`. The builder is **mutable**: every method appends a term and returns the same builder. Use `clone()` to branch:

```ts
const base = q().group("css");
const widely = base.clone().baseline("widely");
const newly = base.clone().baseline("newly");
```

### Methods

- `baseline(status)`
- `range(start, end)`
- `id(id)`
- `group(group)`
- `snapshot(name)`
- `custom(text)` and `andRaw(text)`: append raw query text. Blank text is ignored.
- `toString()`
- `clone()`

```ts
q().id("subgrid");
q().snapshot("ecmascript-2023");
q().custom("-baseline_status:limited"); // negation
q().custom("baseline_status:newly OR baseline_status:widely"); // OR
```

### Seeding

`q()` accepts a string, a `FeatureQuery` or another builder. The input is copied, so later changes to a seed builder do not affect the result.

```ts
q("group:css");
q({ group: "css", baselineStatus: "widely", baselineDateRange: { start: "2023-01-01", end: "2024-12-31" } });
q(otherBuilder);
```

`FeatureQuery` fields are `baselineStatus`, `baselineDateRange`, `featureId`, `group`, `snapshot` and `customQuery`. They are combined with `AND`.

`normalizeQuery(input?)` renders any query input to the value sent as the `q` parameter. An empty query is not sent at all.

### Quoting and grouping

- Values of `id`, `group` and `snapshot` are quoted when they contain whitespace, `:`, parentheses, quotes or backslashes. Quotes and backslashes are escaped.
- Raw text that contains whitespace is wrapped in parentheses when it is combined with other terms, so `OR` keeps its meaning:

```ts
q().custom("group:css OR group:html").baseline("widely").toString();
// "(group:css OR group:html) AND baseline_status:widely"
```

- `id`, `group` and `snapshot` throw a `TypeError` for a blank value. `range` throws a `TypeError` if a bound is empty or contains whitespace, quotes or parentheses.

## Streaming and pagination

```ts
// Features one by one
for await (const f of api.stream(q().baseline("newly"))) {
  console.log(f.feature_id, f.name);
}

// Page by page
for await (const page of api.pages(q().group("javascript"))) {
  console.log("count:", page.data.length, "total:", page.metadata?.total);
}
```

Requests are made lazily, one per iteration. Iteration ends when `metadata.next_page_token` is missing or empty, or when a page has no data. If the server returns a page token that was already used, the iterator throws a `WebStatusError` with code `BAD_RESPONSE` instead of looping forever.

## Errors

Every failure is a `WebStatusError`, except an abort requested through `signal` (see [Abort](#abort)).

```ts
import { WebStatusError } from "baseline";

try {
  await api.css();
} catch (error) {
  if (error instanceof WebStatusError && error.code === "HTTP") {
    console.error(error.status, error.body);
  } else {
    throw error;
  }
}
```

| `code`         | Meaning                                                                        | Retried |
| -------------- | ------------------------------------------------------------------------------ | ------- |
| `HTTP`         | Non-2xx status. `status`, `statusText` and `body` are set.                     | 429, 5xx |
| `TIMEOUT`      | The per-attempt timeout elapsed.                                               | yes     |
| `NETWORK`      | The request failed before a complete response arrived. `cause` has the error.  | yes     |
| `BAD_RESPONSE` | The response is not valid JSON or does not have the expected envelope.         | no      |

Properties: `code`, `url`, `status`, `statusText`, `body` (parsed JSON, or the text clipped to 4096 characters), `retryAfterMs` and `cause`.

### Retries

Network errors, timeouts, `429` and `5xx` are retried up to `retry` times. Other statuses, such as `400` and `404`, fail immediately. The delay between attempts is `base * factor^attempt`, capped at `max`, and shortened by a random 0–20% when `jitter` is on.

If the server sends `Retry-After`, that delay is used instead. When it is longer than `backoff.max`, the error is thrown immediately rather than waiting.

### Abort

```ts
const controller = new AbortController();
const promise = api.features(q().group("css"), { signal: controller.signal });
controller.abort();
await promise; // rejects with controller.signal.reason
```

An abort is never retried, and the client rethrows `signal.reason` as is, not a `WebStatusError`. An already aborted signal fails before any request is made. To limit the whole call rather than one attempt, pass `AbortSignal.timeout(ms)`.

## Data shape

`ApiResponse`:

- `data: Feature[]`. A missing `data` is normalized to `[]`.
- `metadata?: { next_page_token?: string; total?: number }`

`Feature`:

- `feature_id: string`
- `name: string`
- `baseline: { status: "limited" | "newly" | "widely"; low_date?: string; high_date?: string }`
- `spec: { links: { link: string }[] }`
- `browser_implementations`: a partial record of `chrome`, `chrome_android`, `edge`, `firefox`, `firefox_android`, `safari` and `safari_ios`. Each value is `{ date?: string; status: string; version?: string }`.
- Optional fields:
  - `group?: string`
  - `developer_signals?: { link: string; upvotes?: number }`
  - `usage?`: per browser, e.g. `{ chrome?: { daily?: number } }`
  - `wpt?: { experimental?, stable? }`: per browser, `{ score?: number; metadata?: Record<string, JsonValue> }`

## Limitations

- Only the response envelope is validated. Individual features are cast to `Feature` without checking, so fields that the API omits may be missing at runtime.
- Results are not cached, and the client does not limit the request rate.
- The query string is built on the client, but its syntax is interpreted by the API. A query the API rejects is reported as an `HTTP` error.

## Development

```sh
pnpm install
pnpm verify
pnpm build
```

## License

MIT
