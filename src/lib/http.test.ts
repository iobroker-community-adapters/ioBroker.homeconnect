import { describe, it, expect, vi, afterEach } from "vitest";
import {
  postForm,
  getAccountBytes,
  getAccountJson,
  getJson,
  putJson,
  deleteJson,
  rateLimitText,
  retryAfterMs,
} from "./http";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("retryAfterMs", () => {
  it("parses a whole-second Retry-After into ms", () => {
    expect(retryAfterMs("30")).toBe(30_000);
    expect(retryAfterMs(" 60 ")).toBe(60_000);
  });
  it("returns undefined for missing or non-numeric values", () => {
    expect(retryAfterMs(null)).toBeUndefined();
    expect(retryAfterMs("")).toBeUndefined();
    expect(retryAfterMs("soon")).toBeUndefined();
    expect(retryAfterMs("Wed, 21 Oct 2026 07:28:00 GMT")).toBeUndefined();
  });
});

describe("rateLimitText", () => {
  it("names the limit and the block in words a user reads", () => {
    const said = (limit: string, seconds: number): string =>
      `The rate limit "${limit}" was reached. Requests are blocked during the remaining period of ${seconds} seconds.`;
    expect(rateLimitText(said("50 calls in 1 minute", 54))).toBe(
      "Home Connect blocks requests for 54 s (limit: 50 calls in 1 minute)",
    );
    expect(rateLimitText(said("10 successive error calls in 10 minutes", 544))).toBe(
      "Home Connect blocks requests for 9 min (limit: 10 successive error calls in 10 minutes)",
    );
    expect(rateLimitText(said("1000 calls in 1 day", 18_295))).toBe(
      "Home Connect blocks requests for 5 h 5 min (limit: 1000 calls in 1 day)",
    );
  });

  it("falls back to the Retry-After window, and to Home Connect's own words for an unknown shape", () => {
    expect(rateLimitText(undefined, 60_000)).toBe("Home Connect blocks requests for 60 s");
    expect(rateLimitText("Too many parallel monitoring connections. Maximum is 10.")).toBe(
      "Home Connect blocks requests (Too many parallel monitoring connections. Maximum is 10.)",
    );
    expect(rateLimitText()).toBe("Home Connect blocks requests");
  });
});

describe("getJson 429", () => {
  it("surfaces the Retry-After window in ms on a 429", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { key: "429.Rate.Limit" } }), {
          status: 429,
          headers: { "retry-after": "42" },
        }),
      ),
    );
    const res = await getJson("https://api.home-connect.com", "/x", "T");
    expect(res).toMatchObject({ status: 429, ok: false, retryAfterMs: 42_000 });
  });

  it("carries Home Connect's description — on a 429 the only place that names the limit", async () => {
    // The body of a real 429 (ioBroker.homeconnect #327, 2025-10-23).
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            '{"error":{"description":"The rate limit \\"50 calls in 1 minute\\" was reached. Requests are blocked during the remaining period of 54 seconds.","key":"429"}}',
            { status: 429, headers: { "retry-after": "54" } },
          ),
        ),
    );
    const res = await getJson("https://api.home-connect.com", "/x", "T");
    expect(res).toMatchObject({
      status: 429,
      error: "429",
      description:
        'The rate limit "50 calls in 1 minute" was reached. Requests are blocked during the remaining period of 54 seconds.',
    });
  });

  it("leaves retryAfterMs undefined on a non-429 failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { key: "x" } }), { status: 409 })),
    );
    const res = await getJson("https://api.home-connect.com", "/x", "T");
    expect(res.retryAfterMs).toBeUndefined();
  });
});

describe("postForm", () => {
  it("sends a url-encoded body to the resolved URL and parses the JSON response", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ access_token: "x" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await postForm("https://api.home-connect.com", "/security/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: "RT",
    });

    expect(res).toEqual({
      status: 200,
      ok: true,
      body: { access_token: "x" },
      answeredAt: expect.any(Number),
      answeredStatus: 200,
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://api.home-connect.com/security/oauth/token");
    expect(init.method).toBe("POST");
    expect(init.body).toBe("grant_type=refresh_token&refresh_token=RT");
    expect(init.headers["content-type"]).toBe("application/x-www-form-urlencoded");
  });

  it("maps a network error / timeout to a non-ok result with status 0", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("boom")));
    const res = await postForm("https://api.home-connect.com", "/x", {});
    expect(res.ok).toBe(false);
    expect(res.status).toBe(0);
    expect(res.body).toMatchObject({ error_description: "boom" });
  });

  it("names the cause when fetch rejects with a plain object", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue({ code: "ECONNRESET" }));
    const res = await postForm("https://api.home-connect.com", "/x", {});
    // undici rejects with an Error carrying a `cause` object, and a proxy layer
    // with a bare object — "[object Object]" in the sign-in log names neither
    // the cause nor the place.
    expect(res.body).toMatchObject({ error_description: '{"code":"ECONNRESET"}' });
  });

  it("returns a non-ok result carrying the HTTP status for a 4xx", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })),
    );
    const res = await postForm("https://api.home-connect.com", "/x", {});
    expect(res).toEqual({
      status: 400,
      ok: false,
      body: { error: "invalid_grant" },
      answeredAt: expect.any(Number),
      answeredStatus: 400,
    });
  });

  it("passes on how long a 429 of the token endpoint blocks", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("{}", { status: 429, headers: { "retry-after": "60" } })),
    );
    const res = await postForm("https://api.home-connect.com", "/security/oauth/token", {});
    expect(res).toMatchObject({ status: 429, ok: false, retryAfterMs: 60_000 });
  });

  it("returns a null body for an empty or non-JSON response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 200 })));
    expect((await postForm("https://api.home-connect.com", "/x", {})).body).toBeNull();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<html>nope</html>", { status: 200 })));
    expect((await postForm("https://api.home-connect.com", "/x", {})).body).toBeNull();
  });
});

describe("getJson", () => {
  it("unwraps the data envelope and sends the bearer + accept headers", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ data: { homeappliances: [{ haId: "X" }] } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await getJson("https://api.home-connect.com", "/api/homeappliances", "TOKEN", "de-DE");

    expect(res).toEqual({
      status: 200,
      ok: true,
      data: { homeappliances: [{ haId: "X" }] },
      error: undefined,
      answeredAt: expect.any(Number),
      answeredStatus: 200,
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://api.home-connect.com/api/homeappliances");
    expect(init.headers.authorization).toBe("Bearer TOKEN");
    expect(init.headers.accept).toBe("application/vnd.bsh.sdk.v1+json");
    expect(init.headers["accept-language"]).toBe("de-DE");
  });

  it("surfaces the BSH error key on a failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ error: { key: "SDK.Error.UnsupportedProgram" } }), { status: 409 }),
        ),
    );
    const res = await getJson("https://api.home-connect.com", "/x", "T");
    expect(res).toMatchObject({ status: 409, ok: false, data: undefined, error: "SDK.Error.UnsupportedProgram" });
  });

  it("maps a network error to status 0, naming the cause", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("down")));
    const res = await getJson("https://api.home-connect.com", "/x", "T");
    expect(res.ok).toBe(false);
    expect(res.status).toBe(0);
    expect(res.error).toBe("network_error: down");
  });

  it("names the cause when fetch rejects with a plain object", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue({ code: "ECONNRESET" }));
    // The REST log line carries this text verbatim; "[object Object]" there
    // leaves the user with a failure and no reason.
    expect((await getJson("https://api.home-connect.com", "/x", "T")).error).toBe(
      'network_error: {"code":"ECONNRESET"}',
    );
  });

  it("names the reason Node's fetch hides in the cause", async () => {
    // The shape Node's fetch rejects every connection failure with (a timeout excepted) — the plain-object
    // test above never reached it: the log said "fetch failed" and nothing else.
    const cause = Object.assign(new Error("getaddrinfo ENOTFOUND api.home-connect.com"), { code: "ENOTFOUND" });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed", { cause })));
    expect((await getJson("https://api.home-connect.com", "/x", "T")).error).toBe(
      "network_error: fetch failed (getaddrinfo ENOTFOUND api.home-connect.com)",
    );
  });
});

describe("putJson", () => {
  it("wraps the value in a data envelope with the bsh content-type + bearer", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await putJson(
      "https://api.home-connect.com",
      "/api/homeappliances/X/settings/BSH.Common.Setting.PowerState",
      "T",
      {
        key: "BSH.Common.Setting.PowerState",
        value: "BSH.Common.EnumType.PowerState.On",
      },
    );

    expect(res).toMatchObject({ status: 204, ok: true });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(
      "https://api.home-connect.com/api/homeappliances/X/settings/BSH.Common.Setting.PowerState",
    );
    expect(init.method).toBe("PUT");
    expect(init.headers.authorization).toBe("Bearer T");
    expect(init.headers["content-type"]).toBe("application/vnd.bsh.sdk.v1+json");
    expect(JSON.parse(init.body)).toEqual({
      data: { key: "BSH.Common.Setting.PowerState", value: "BSH.Common.EnumType.PowerState.On" },
    });
  });

  it("surfaces the BSH error key on a 409 conflict", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ error: { key: "BSH.Common.Error.WrongOperationState" } }), { status: 409 }),
        ),
    );
    const res = await putJson("https://api.home-connect.com", "/x", "T", { key: "k", value: 1 });
    expect(res).toMatchObject({ status: 409, ok: false, error: "BSH.Common.Error.WrongOperationState" });
  });

  it("maps a network error to status 0", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("down")));
    const res = await putJson("https://api.home-connect.com", "/x", "T", { key: "k" });
    expect(res.ok).toBe(false);
    expect(res.status).toBe(0);
  });
});

describe("deleteJson", () => {
  it("sends a DELETE with the bearer and treats 204 as ok", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await deleteJson("https://api.home-connect.com", "/api/homeappliances/X/programs/active", "T");

    expect(res).toMatchObject({ status: 204, ok: true });
    const [, init] = fetchMock.mock.calls[0];
    expect(init.method).toBe("DELETE");
    expect(init.headers.authorization).toBe("Bearer T");
  });

  it("surfaces the BSH error key when there is no active program", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ error: { key: "BSH.Common.Error.NoProgramActive" } }), { status: 404 }),
        ),
    );
    const res = await deleteJson("https://api.home-connect.com", "/x", "T");
    expect(res).toMatchObject({ status: 404, ok: false, error: "BSH.Common.Error.NoProgramActive" });
  });
});

describe("retryAfterMs", () => {
  it("reads the header Home Connect sends (whole seconds)", () => {
    expect(retryAfterMs("30")).toBe(30_000);
    expect(retryAfterMs(" 30 ")).toBe(30_000);
  });

  it("returns nothing for a missing or non-numeric header", () => {
    // The 10/s burst limit answers WITHOUT the header, and the HTTP date form is
    // legal too — both must fall through to the caller's own floor rather than
    // producing NaN, which would compare false and disable the pause entirely.
    expect(retryAfterMs(null)).toBeUndefined();
    expect(retryAfterMs("")).toBeUndefined();
    expect(retryAfterMs("Wed, 21 Oct 2026 07:28:00 GMT")).toBeUndefined();
    expect(retryAfterMs("1.5")).toBeUndefined();
    expect(retryAfterMs("-5")).toBeUndefined();
  });
});

describe("requestJson envelope handling", () => {
  it("prefers the BSH error key over the bare status", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ error: { key: "BSH.Common.Error.WrongOperationState" } }), { status: 409 }),
        ),
    );
    const r = await getJson("https://api", "/x", "T");
    // "status 409" tells the user nothing; the BSH key names the actual reason.
    expect(r.error).toBe("BSH.Common.Error.WrongOperationState");
    expect(r.data).toBeUndefined();
  });

  it("falls back to the status when the error body has no usable key", async () => {
    const bodies = ["{}", JSON.stringify({ error: null }), JSON.stringify({ error: { key: 7 } }), "not json"];
    for (const text of bodies) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(text, { status: 500 })));
      expect((await getJson("https://api", "/x", "T")).error).toBe("status 500");
    }
  });

  it("reads Retry-After only on a 429", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("{}", { status: 503, headers: { "retry-after": "30" } })),
    );
    // The rate-limit pause belongs to 429 alone — arming it on a 503 would stop
    // all traffic for a minute over a single hiccup.
    expect((await getJson("https://api", "/x", "T")).retryAfterMs).toBeUndefined();
  });
});

describe("response body cap", () => {
  const big = (bytes: number): ReadableStream<Uint8Array> =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new Uint8Array(1024 * 1024).fill(120); // 1 MiB of "x"
        for (let sent = 0; sent < bytes; sent += chunk.byteLength) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });

  it("refuses a streamed body beyond the cap instead of buffering it", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(big(6 * 1024 * 1024), { status: 200 })));
    const res = await getJson("https://api.home-connect.com", "/x", "T");
    // A compromised endpoint or a broken proxy streaming megabytes must end in a
    // failed call, not in the adapter process growing until the host kills it.
    expect(res).toMatchObject({ ok: false, error: "response too large", data: undefined });
  });

  it("refuses a body whose declared length is already beyond the cap", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response("{}", { status: 200, headers: { "content-length": String(10 * 1024 * 1024) } }),
        ),
    );
    const res = await getJson("https://api.home-connect.com", "/x", "T");
    expect(res.ok).toBe(false);
    expect(res.error).toBe("response too large");
  });

  it("reads a normal streamed body in full", async () => {
    const text = JSON.stringify({ data: { list: "y".repeat(100_000) } });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(text, { status: 200 })));
    const res = await getJson("https://api.home-connect.com", "/x", "T");
    expect(res.ok).toBe(true);
    expect((res.data as { list: string }).list).toHaveLength(100_000);
  });

  it("applies the cap to the OAuth transport as well", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(big(6 * 1024 * 1024), { status: 200 })));
    const res = await postForm("https://api.home-connect.com", "/security/oauth/token", {});
    // Home Connect answered: the budget counts the status the headers carried
    expect(res).toEqual({
      status: 0,
      ok: false,
      body: { error: "response_too_large" },
      answeredAt: expect.any(Number),
      answeredStatus: 200,
    });
  });
});

describe("a body that breaks off after the headers", () => {
  // fetch resolves as soon as the headers arrive; a socket reset or the request
  // timeout while the body streams in rejects the READ, not the fetch. That must
  // end as a transport failure (status 0) like any other — a rejection travelled
  // up through the appliance sync and ended the whole start-up chain.
  const broken = (): ReadableStream<Uint8Array> =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"data":'));
        controller.error(new TypeError("terminated"));
      },
    });

  it("maps a broken GET body to status 0 instead of rejecting", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(broken(), { status: 200 })));
    const res = await getJson("https://api.home-connect.com", "/x", "T");
    expect(res).toMatchObject({ status: 0, ok: false, data: undefined });
    expect(res.error).toContain("terminated");
  });

  it("maps a broken PUT body to status 0 instead of rejecting", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(broken(), { status: 409 })));
    const res = await putJson("https://api.home-connect.com", "/x", "T", { key: "k", value: 1 });
    expect(res).toMatchObject({ status: 0, ok: false });
  });

  it("maps a broken OAuth body to status 0 instead of rejecting", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(broken(), { status: 200 })));
    const res = await postForm("https://api.home-connect.com", "/security/oauth/token", {});
    expect(res.status).toBe(0);
    expect(res.ok).toBe(false);
    expect((res.body as { error?: string }).error).toBe("network_error");
  });
});

describe("the answer stamp (tooling round 170)", () => {
  // The request budget frees a place a window's length after Home Connect's answer. The stamp is the moment fetch
  // resolved with the headers — never the end of the body, which may come much later or break off — and a request that
  // got no answer carries none (its place counts from its send).
  const HEADERS_AT = 1_800_000_000_000;
  const BODY_DONE_AT = HEADERS_AT + 1_500;
  afterEach(() => vi.useRealTimers());

  /**
   * A body that takes its time: the clock moves on while it is read, then it ends — or breaks off.
   *
   * @param text what the body carries
   * @param breaks whether the body breaks off instead of ending
   * @returns the body stream
   */
  const slowBody = (text: string, breaks = false): ReadableStream<Uint8Array> =>
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          vi.setSystemTime(BODY_DONE_AT);
          controller.enqueue(new TextEncoder().encode(text));
          if (breaks) {
            controller.error(new TypeError("terminated"));
          } else {
            controller.close();
          }
        },
      },
      // nothing is pulled before the adapter reads
      { highWaterMark: 0 },
    );

  /**
   * A fetch whose headers arrive at HEADERS_AT.
   *
   * @param body the body that follows the headers
   * @param status the HTTP status
   * @returns the fetch double
   */
  const headersAt = (body: ReadableStream<Uint8Array>, status = 200): ReturnType<typeof vi.fn> =>
    vi.fn(() => {
      vi.setSystemTime(HEADERS_AT);
      return Promise.resolve(new Response(body, { status }));
    });

  it("stamps a REST answer when its headers came, before its body was read", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(HEADERS_AT - 50);
    vi.stubGlobal("fetch", headersAt(slowBody('{"data":{"x":1}}')));
    const res = await getJson("https://api.home-connect.com", "/x", "T");
    expect(res).toMatchObject({ status: 200, ok: true, data: { x: 1 } });
    // the body really took its time
    expect(Date.now()).toBe(BODY_DONE_AT);
    expect(res.answeredAt).toBe(HEADERS_AT);
  });

  it("stamps a sign-in answer the same way", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(HEADERS_AT - 50);
    vi.stubGlobal("fetch", headersAt(slowBody('{"access_token":"x"}')));
    const res = await postForm("https://api.home-connect.com", "/security/oauth/token", {});
    expect(res).toMatchObject({ status: 200, ok: true, body: { access_token: "x" } });
    expect(Date.now()).toBe(BODY_DONE_AT);
    expect(res.answeredAt).toBe(HEADERS_AT);
  });

  it("keeps the stamp and the headers' status on a body that breaks off after them (status 0)", async () => {
    // Home Connect answered with that status — the budget counts it in a series of errors as the fleet judge does
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.stubGlobal("fetch", headersAt(slowBody('{"data":', true)));
    const read = await getJson("https://api.home-connect.com", "/x", "T");
    expect(read).toMatchObject({ status: 0, ok: false, answeredAt: HEADERS_AT, answeredStatus: 200 });
    vi.stubGlobal("fetch", headersAt(slowBody('{"error":', true), 409));
    const write = await putJson("https://api.home-connect.com", "/x", "T", { key: "k", value: 1 });
    expect(write).toMatchObject({ status: 0, ok: false, answeredAt: HEADERS_AT, answeredStatus: 409 });
    vi.stubGlobal("fetch", headersAt(slowBody('{"access', true), 400));
    const token = await postForm("https://api.home-connect.com", "/security/oauth/token", {});
    expect(token).toMatchObject({ status: 0, ok: false, answeredAt: HEADERS_AT, answeredStatus: 400 });
  });

  it("carries no stamp when no answer came — a transport error, a timeout", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    const read = await getJson("https://api.home-connect.com", "/x", "T");
    expect(read.status).toBe(0);
    expect(read).not.toHaveProperty("answeredAt");
    expect(read).not.toHaveProperty("answeredStatus");
    const write = await deleteJson("https://api.home-connect.com", "/x", "T");
    expect(write).not.toHaveProperty("answeredAt");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("The operation was aborted.", "TimeoutError")));
    const token = await postForm("https://api.home-connect.com", "/security/oauth/token", {});
    expect(token.status).toBe(0);
    expect(token).not.toHaveProperty("answeredAt");
  });
});

describe("getAccountJson", () => {
  it("GETs the whole address with the token and hands the bare body back", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify([{ favoriteId: "x" }]), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const res = await getAccountJson("https://eu.services.home-connect.com/api/favorites/v2/favorites", "TOK", "de");
    expect(res.status).toBe(200);
    expect(res.data).toEqual([{ favoriteId: "x" }]);
    const [url, init] = fetchMock.mock.calls[0] as [URL | string, RequestInit];
    expect(String(url)).toBe("https://eu.services.home-connect.com/api/favorites/v2/favorites");
    expect(init.method).toBe("GET");
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer TOK");
    expect(headers.accept).toBe("application/vnd.bsh.hca.v1+json, application/json");
    expect(headers["accept-language"]).toBe("de");
  });

  it("keeps the query of the address and unwraps a body that has a data envelope", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: { a: 1 } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await getAccountJson(
      "https://eu.services.home-connect.com/x?localTime=2026-12-17T12%3A00%3A00%2B01%3A00",
      "T",
    );
    expect(res.data).toEqual({ a: 1 });
    expect(String(fetchMock.mock.calls[0][0])).toContain("localTime=2026-12-17T12%3A00%3A00%2B01%3A00");
  });

  it("reports a transport failure as status 0", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("down")));
    expect((await getAccountJson("https://eu.services.home-connect.com/x", "T")).status).toBe(0);
  });
});

describe("a 429 says how long and which limit", () => {
  const refusal = (): Response =>
    new Response(
      JSON.stringify({ error: { key: "429", description: 'The rate limit "10 calls in 1 minute" was reached.' } }),
      {
        status: 429,
        headers: { "retry-after": "54" },
      },
    );

  it("to a sign-in request", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(refusal()));
    expect(await postForm("https://api.home-connect.com", "/security/oauth/token", {})).toMatchObject({
      status: 429,
      retryAfterMs: 54_000,
      description: 'The rate limit "10 calls in 1 minute" was reached.',
    });
  });

  it("to a binary request of the app's services", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(refusal()));
    expect(await getAccountBytes("https://eu.services.home-connect.com/x", "TOK")).toMatchObject({
      status: 429,
      retryAfterMs: 54_000,
    });
  });
});

describe("getAccountBytes", () => {
  const URL_ = "https://eu.services.home-connect.com/api/iddf/v1/iddf/HA-1";

  it("hands over the bytes and the moment the headers came — the request budget counts from it", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 2]), { status: 200 })));
    const before = Date.now();
    const res = await getAccountBytes(URL_, "TOK");
    expect(res).toMatchObject({ status: 200, data: new Uint8Array([1, 2]), answeredStatus: 200 });
    expect(res.answeredAt).toBeGreaterThanOrEqual(before);
  });

  it("refuses a body its headers announce as too large without reading it", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({ start: c => c.enqueue(new Uint8Array([1])), cancel });
    const headers = { "content-length": String(64 * 1024 * 1024) };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { status: 200, headers })));
    const res = await Promise.race([
      getAccountBytes(URL_, "TOK"),
      new Promise(r => setTimeout(r, 200, "still reading")),
    ]);
    expect(res).toMatchObject({ status: 200, error: "response too large" });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("stamps a refusal and a body that broke off after its headers, but no answer that never came", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 404 })));
    expect(await getAccountBytes(URL_, "TOK")).toMatchObject({ status: 404, answeredStatus: 404 });
    const broken = new ReadableStream({ start: c => c.error(new Error("reset")) });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(broken, { status: 200 })));
    expect(await getAccountBytes(URL_, "TOK")).toMatchObject({ status: 0, answeredStatus: 200 });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("down")));
    expect(await getAccountBytes(URL_, "TOK")).not.toHaveProperty("answeredAt");
  });
});
