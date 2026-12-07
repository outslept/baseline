import { afterEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import { createWebStatusClient, q, WebStatusError } from "./index";
import type { ClientOptions, FetchLike, WebStatusClient } from "./index";

afterEach(() => {
  vi.unstubAllGlobals();
});

// --- helpers -------------------------------------------------------------

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

function rawFeature(id: string): unknown {
  return {
    feature_id: id,
    name: id,
    baseline: { status: "widely", low_date: "2020-01-01", high_date: "2022-07-01" },
    browser_implementations: {},
    spec: { links: [] },
    usage: {},
  };
}

/** A response page; `next` becomes `metadata.next_page_token`. */
function page(ids: readonly string[], next?: string): Response {
  return json({
    data: ids.map(rawFeature),
    metadata: next === undefined ? {} : { next_page_token: next },
  });
}

/** Queues the given responses; any further call fails loudly. */
function mockFetch(...responses: Response[]): Mock<FetchLike> {
  const mock = vi.fn<FetchLike>(() => Promise.reject(new Error("unexpected extra fetch call")));
  for (const response of responses) {
    mock.mockResolvedValueOnce(response);
  }
  return mock;
}

/** Answers every call with a fresh response of the given status. */
function alwaysStatus(status: number): Mock<FetchLike> {
  return vi.fn<FetchLike>(() => Promise.resolve(new Response("down", { status })));
}

/** Never answers, but rejects when the request signal aborts. */
const hangUntilAborted: FetchLike = (_input, init) =>
  new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) {
      return;
    }
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

function createClient(fetch: FetchLike, options: ClientOptions = {}): WebStatusClient {
  return createWebStatusClient({ fetch, backoff: { base: 0 }, ...options });
}

function urlAt(mock: Mock<FetchLike>, index: number): URL {
  const call = mock.mock.calls[index];
  if (!call) {
    throw new Error(`fetch call #${index} did not happen`);
  }
  return new URL(String(call[0]));
}

/** Awaits a promise that must reject with a WebStatusError. */
async function failure(promise: Promise<unknown>): Promise<WebStatusError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof WebStatusError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected the promise to reject");
}

// --- tests ---------------------------------------------------------------

describe("features()", () => {
  it("fetches a single page from the default endpoint", async () => {
    const fetchMock = mockFetch(page(["subgrid", "has"]));

    const features = await createClient(fetchMock).features();

    expect(features.map((feature) => feature.feature_id)).toStrictEqual(["subgrid", "has"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = urlAt(fetchMock, 0);
    expect(url.origin + url.pathname).toBe("https://api.webstatus.dev/v1/features");
    expect(url.searchParams.has("q")).toBe(false);
    expect(url.searchParams.has("page_token")).toBe(false);
  });

  it("uses a custom baseURL", async () => {
    const fetchMock = mockFetch(page(["a"]));

    await createClient(fetchMock, { baseURL: "https://example.test/api/features" }).features();

    expect(urlAt(fetchMock, 0).href).toMatch(/^https:\/\/example\.test\/api\/features/);
  });

  it("follows next_page_token and keeps q on every request", async () => {
    const fetchMock = mockFetch(page(["a", "b"], "token-2"), page(["c"]));

    const features = await createClient(fetchMock).features("group:css");

    expect(features.map((feature) => feature.feature_id)).toStrictEqual(["a", "b", "c"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(urlAt(fetchMock, 0).searchParams.get("q")).toBe("group:css");
    expect(urlAt(fetchMock, 0).searchParams.has("page_token")).toBe(false);
    expect(urlAt(fetchMock, 1).searchParams.get("q")).toBe("group:css");
    expect(urlAt(fetchMock, 1).searchParams.get("page_token")).toBe("token-2");
  });

  it("stops on an empty page even if a token is present", async () => {
    const fetchMock = mockFetch(page(["a"], "t1"), page([], "t2"));

    const features = await createClient(fetchMock).features();

    expect(features).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("stops when the token is an empty string", async () => {
    const fetchMock = mockFetch(page(["a"], ""));

    await createClient(fetchMock).features();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("treats a missing data field as an empty page", async () => {
    const fetchMock = mockFetch(json({ metadata: {} }));

    await expect(createClient(fetchMock).features()).resolves.toStrictEqual([]);
  });

  it("throws BAD_RESPONSE when the same page token repeats", async () => {
    const fetchMock = mockFetch(page(["a"], "t"), page(["b"], "t"));

    const error = await failure(createClient(fetchMock).features());

    expect(error.code).toBe("BAD_RESPONSE");
  });

  it.each<[string, Parameters<WebStatusClient["features"]>[0]]>([
    ["a string", "group:css"],
    ["a builder", q().group("css")],
  ])("accepts %s as the query", async (_name, input) => {
    const fetchMock = mockFetch(page(["a"]));

    await createClient(fetchMock).features(input);

    expect(urlAt(fetchMock, 0).searchParams.get("q")).toBe("group:css");
  });

  it("accepts a FeatureQuery object", async () => {
    const fetchMock = mockFetch(page(["a"]));

    await createClient(fetchMock).features({ group: "css", baselineStatus: "widely" });

    const sent = urlAt(fetchMock, 0).searchParams.get("q");
    expect(sent).toContain("group:css");
    expect(sent).toContain("baseline_status:widely");
  });

  it("reads globalThis.fetch at call time, not at creation", async () => {
    const client = createWebStatusClient({ backoff: { base: 0 } });
    const fetchMock = mockFetch(page(["a"]));
    vi.stubGlobal("fetch", fetchMock);

    await client.features();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("pages() and stream()", () => {
  it("pages() yields one envelope per request", async () => {
    const fetchMock = mockFetch(page(["a", "b"], "next"), page(["c"]));
    const sizes: number[] = [];

    for await (const result of createClient(fetchMock).pages()) {
      sizes.push(result.data.length);
    }

    expect(sizes).toStrictEqual([2, 1]);
  });

  it("stream() yields features across pages in order", async () => {
    const fetchMock = mockFetch(page(["a", "b"], "next"), page(["c"]));
    const ids: string[] = [];

    for await (const feature of createClient(fetchMock).stream()) {
      ids.push(feature.feature_id);
    }

    expect(ids).toStrictEqual(["a", "b", "c"]);
  });

  it("stream() does not fetch the next page after an early break", async () => {
    const fetchMock = mockFetch(page(["a", "b"], "next"), page(["c"]));
    const ids: string[] = [];

    for await (const feature of createClient(fetchMock).stream()) {
      ids.push(feature.feature_id);
      if (ids.length === 1) {
        break;
      }
    }

    expect(ids).toStrictEqual(["a"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("feature()", () => {
  it("returns the exact match and stops reading pages", async () => {
    const fetchMock = mockFetch(page(["subgrid-extra", "subgrid"], "more"), page(["zzz"]));

    const feature = await createClient(fetchMock).feature("subgrid");

    expect(feature?.feature_id).toBe("subgrid");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(urlAt(fetchMock, 0).searchParams.get("q")).toBe("id:subgrid");
  });

  it("returns null when no feature matches the id exactly", async () => {
    const fetchMock = mockFetch(page(["subgrid-extra"]));

    await expect(createClient(fetchMock).feature("subgrid")).resolves.toBeNull();
  });

  it("returns null for an empty result", async () => {
    const fetchMock = mockFetch(page([]));

    await expect(createClient(fetchMock).feature("no-such-id")).resolves.toBeNull();
  });
});

describe("shortcut methods", () => {
  it.each<[string, (client: WebStatusClient) => Promise<unknown>, string]>([
    ["css()", (client) => client.css(), "group:css"],
    ["javascript()", (client) => client.javascript(), "group:javascript"],
    ["html()", (client) => client.html(), "group:html"],
    ["byGroup()", (client) => client.byGroup("svg"), "group:svg"],
    ["baseline()", (client) => client.baseline("widely"), "baseline_status:widely"],
  ])("%s sends the expected query", async (_name, call, expected) => {
    const fetchMock = mockFetch(page(["a"]));

    await call(createClient(fetchMock));

    expect(urlAt(fetchMock, 0).searchParams.get("q")).toContain(expected);
  });
});

describe("HTTP errors and retries", () => {
  it("does not retry a 404 and exposes the response details", async () => {
    const fetchMock = mockFetch(new Response("no such feature", { status: 404 }));

    const error = await failure(createClient(fetchMock).features());

    expect(error.code).toBe("HTTP");
    expect(error.status).toBe(404);
    expect(error.body).toContain("no such feature");
    expect(error.url).toContain("api.webstatus.dev");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries a 500 and succeeds", async () => {
    const fetchMock = mockFetch(new Response("boom", { status: 500 }), page(["a"]));

    const features = await createClient(fetchMock).features();

    expect(features).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("makes at most retry + 1 attempts", async () => {
    const fetchMock = alwaysStatus(503);

    const error = await failure(createClient(fetchMock, { retry: 2 }).features());

    expect(error.code).toBe("HTTP");
    expect(error.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("makes a single attempt with retry: 0", async () => {
    const fetchMock = alwaysStatus(503);

    await failure(createClient(fetchMock, { retry: 0 }).features());

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("honors a short Retry-After on 429", async () => {
    const fetchMock = mockFetch(
      new Response("slow down", { status: 429, headers: { "retry-after": "0" } }),
      page(["a"]),
    );

    await createClient(fetchMock).features();

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("fails at once when Retry-After exceeds backoff.max", async () => {
    const fetchMock = mockFetch(
      new Response("slow down", { status: 429, headers: { "retry-after": "3600" } }),
    );

    const error = await failure(
      createClient(fetchMock, { retry: 3, backoff: { base: 0, max: 1000 } }).features(),
    );

    expect(error.status).toBe(429);
    expect(error.retryAfterMs).toBe(3_600_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("network and response errors", () => {
  it("retries a network failure", async () => {
    const fetchMock = mockFetch();
    fetchMock
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(page(["a"]));

    await createClient(fetchMock).features();

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("reports NETWORK with the original cause when retries run out", async () => {
    const cause = new TypeError("fetch failed");
    const fetchMock = vi.fn<FetchLike>(() => Promise.reject(cause));

    const error = await failure(createClient(fetchMock, { retry: 1 }).features());

    expect(error.code).toBe("NETWORK");
    expect(error.cause).toBe(cause);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry invalid JSON on a 200", async () => {
    const fetchMock = mockFetch(new Response("not json", { status: 200 }));

    const error = await failure(createClient(fetchMock).features());

    expect(error.code).toBe("BAD_RESPONSE");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each<[string, unknown]>([
    ["a non-object body", "nope"],
    ["null", null],
    ["a non-array data field", { data: "x", metadata: {} }],
    ["a non-string page token", { data: [], metadata: { next_page_token: 5 } }],
  ])("rejects %s as BAD_RESPONSE", async (_name, body) => {
    const fetchMock = mockFetch(json(body));

    const error = await failure(createClient(fetchMock).features());

    expect(error.code).toBe("BAD_RESPONSE");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("timeout and abort", () => {
  it("reports TIMEOUT when the request takes too long", async () => {
    const fetchMock = vi.fn<FetchLike>(hangUntilAborted);

    const error = await failure(createClient(fetchMock, { timeout: 20, retry: 0 }).features());

    expect(error.code).toBe("TIMEOUT");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries a timeout", async () => {
    const fetchMock = vi.fn<FetchLike>(hangUntilAborted);

    const error = await failure(createClient(fetchMock, { timeout: 20, retry: 1 }).features());

    expect(error.code).toBe("TIMEOUT");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not time out with timeout: Infinity", async () => {
    const fetchMock = mockFetch(page(["a"]));

    await expect(
      createClient(fetchMock, { timeout: Number.POSITIVE_INFINITY }).features(),
    ).resolves.toHaveLength(1);
  });

  it("rejects with signal.reason and sends nothing when already aborted", async () => {
    const fetchMock = mockFetch(page(["a"]));
    const reason = new Error("stop");
    const controller = new AbortController();
    controller.abort(reason);

    await expect(
      createClient(fetchMock).features(undefined, { signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects with signal.reason when aborted in flight, without retrying", async () => {
    const fetchMock = vi.fn<FetchLike>(hangUntilAborted);
    const reason = new Error("stop");
    const controller = new AbortController();

    const promise = createClient(fetchMock, { retry: 3 }).features(undefined, {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    controller.abort(reason);

    await expect(promise).rejects.toBe(reason);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("option validation", () => {
  it.each([-1, 1.5, Number.NaN])("rejects retry: %s", (retry) => {
    expect(() => createWebStatusClient({ retry })).toThrow(RangeError);
  });

  it("rejects a negative timeout", () => {
    expect(() => createWebStatusClient({ timeout: -1 })).toThrow(RangeError);
  });

  it("rejects an invalid baseURL", () => {
    expect(() => createWebStatusClient({ baseURL: "not a url" })).toThrow(TypeError);
  });
});
