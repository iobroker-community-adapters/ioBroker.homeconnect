// The adapter as js-controller starts it, on the fleet's stand-in and with nothing but `fetch` replaced: what happens at a
// start and in a command beside krobi's core decisions, beyond what their sentences say.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeAdapter } from "./lib/adapter-fake";

/** The installation the next adapter starts on. */
const installation: Record<"config" | "objects", Record<string, unknown>> = vi.hoisted(() => ({
  config: {},
  objects: {},
}));

// The real adapter on the fleet's stand-in for js-controller. A name is not what these tests check, and without a
// data folder nothing reaches the disk.
vi.mock("@iobroker/adapter-core", async () => {
  const { FakeAdapter } = await import("./lib/adapter-fake.js");
  class Adapter extends FakeAdapter {
    constructor(options: object) {
      super({ ...options, name: "homeconnect", config: installation.config, objects: installation.objects });
    }
  }
  return {
    Adapter,
    I18n: {
      init: () => Promise.resolve(),
      getTranslatedObject: (key: string) => ({ en: key }),
      translate: (key: string) => key,
    },
    getAbsoluteInstanceDataDir: () => {
      throw new Error("no data folder in these tests");
    },
  };
});

import * as mainModule from "./main";

// main.ts exports nothing by name; the class rides on the factory.
const { Homeconnect } = mainModule as unknown as { Homeconnect: new () => FakeAdapter };

/** Let the fire-and-forget chains of the adapter land. */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn++) {
    await new Promise(resolve => setImmediate(resolve));
  }
};

/** When each timer of an adapter is due. */
const due = new WeakMap<object, number>();
/**
 * Lets time pass for an adapter: the clock goes from timer to timer, and each one that is due fires.
 *
 * @param adapter the adapter
 * @param ms how long
 */
const pass = async (adapter: FakeAdapter, ms: number): Promise<void> => {
  const end = Date.now() + ms;
  for (;;) {
    await settle();
    const open = adapter.timers.filter(timer => !timer.cleared && !timer.fired);
    open.forEach(timer => due.set(timer, due.get(timer) ?? Date.now() + timer.ms));
    const at = Math.min(end, ...open.map(timer => due.get(timer) ?? end));
    vi.setSystemTime(at);
    const next = open.find(timer => due.get(timer) === at);
    if (next === undefined || at === end) {
      return;
    }
    next.fired = true;
    next.callback();
  }
};

const API = "https://api.home-connect.com/api/homeappliances";

/**
 * An answer of Home Connect.
 *
 * @param status its status
 * @param body its body
 * @param headers its headers
 * @returns the answer
 */
const answer = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(status === 204 ? null : JSON.stringify(body), { status, headers });

// What the sign-in, the event stream and the appliance list answer; everything else is the case's own.
const common = (url: string): Response | undefined => {
  if (url.endsWith("/device_authorization")) {
    const link = { verification_uri: "https://verify", verification_uri_complete: "https://verify?user_code=1234" };
    return answer(200, { device_code: "DC", user_code: "1234", interval: 5, expires_in: 600, ...link });
  }
  if (url.endsWith("/token")) {
    return answer(200, { access_token: "AT", refresh_token: "RT", expires_in: 86400, token_type: "Bearer" });
  }
  if (url.endsWith("/events")) {
    return new Response(new ReadableStream()); // open, and silent
  }
  const appliance = (n: number): object => ({
    haId: `HA-${n}`,
    name: "Wt",
    type: "Washer",
    enumber: "Wt",
    connected: true,
  });
  return url === API ? answer(200, { data: { homeappliances: [1, 2, 3].map(appliance) } }) : undefined;
};

/** The public client of the Home Connect app. */
const APP_CLIENT = "9B75AC9EC512F36C84256AC47D813E2C1DD0D6520DF774B020E1E6E2EB29B1F3";
/** The Client ID a user created in the developer portal. */
const OWN_CLIENT = "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF";

const APPLIANCE = {
  "homeconnect.0.sx87tx02ce-5775": { type: "device", common: { name: "Dishwasher" }, native: {} },
  "homeconnect.0.sx87tx02ce-5775.settings": { type: "channel", common: { name: "Settings" }, native: {} },
  "homeconnect.0.sx87tx02ce-5775.settings.powerState": {
    type: "state",
    common: { name: "Power", type: "boolean", role: "switch.power", read: true, write: true },
    native: {},
  },
};

describe("the start while Home Connect cannot be reached", () => {
  beforeEach(() => {
    installation.config = { accessMode: "api", clientID: OWN_CLIENT, clientSecret: "" };
    installation.objects = structuredClone(APPLIANCE);
    vi.stubGlobal("fetch", () => Promise.reject(new Error("unreachable")));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps every object of the appliances (beside H-06)", async () => {
    const adapter = new Homeconnect();
    await adapter.emit("ready");
    await settle();
    expect([...adapter.objects.keys()]).toEqual(expect.arrayContaining(Object.keys(APPLIANCE)));
  });
});

describe("the requests of a sign-in", () => {
  /** The Client ID of every request that went out. */
  const asked: Array<string | null> = [];
  beforeEach(() => {
    // A second request would wait a moment for its place in the limits: the clock has to run on for it to go out.
    vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
    asked.length = 0;
    installation.objects = {};
    vi.stubGlobal("fetch", (_url: unknown, init?: { body?: string }) => {
      asked.push(new URLSearchParams(init?.body).get("client_id"));
      return Promise.resolve(new Response("{}", { status: 503 }));
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("developer access: one request asks for a link, and no second one right after a failure (beside H-11)", async () => {
    installation.config = { accessMode: "api", clientID: OWN_CLIENT, clientSecret: "" };
    const adapter = new Homeconnect();
    // The start itself waits for a request that is held, so it is not waited for before the clock ran on.
    await Promise.all([adapter.emit("ready"), pass(adapter, 60_000)]);
    expect(asked).toEqual([OWN_CLIENT]);
  });

  it("app access: one request ends the sign-in (beside H-11)", async () => {
    installation.config = { accessMode: "app", clientID: OWN_CLIENT, clientSecret: "" };
    const adapter = new Homeconnect();
    await adapter.emit("ready");
    await adapter.emit("message", { command: "appSignInLink", message: {}, from: "admin" });
    const address = "hcauth://auth/prod?code=THE-CODE";
    const signIn = adapter.emit("message", { command: "appSignInComplete", message: { address }, from: "admin" });
    await Promise.all([signIn, pass(adapter, 60_000)]);
    expect(asked).toEqual([APP_CLIENT]);
  });
});

describe("the log while Home Connect blocks for longer than it announced", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
    installation.config = { accessMode: "api", clientID: OWN_CLIENT, clientSecret: "" };
    installation.objects = {};
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("says it once in the first 80 s, for the appliance list and the event stream (beside H-14)", async () => {
    const description =
      'The rate limit "50 calls in 1 minute" was reached. Requests are blocked during the remaining period of 54 seconds.';
    vi.stubGlobal("fetch", (url: URL | string) =>
      Promise.resolve(
        String(url).startsWith(API)
          ? answer(429, { error: { key: "429", description } }, { "retry-after": "54" })
          : common(String(url)),
      ),
    );
    const adapter = new Homeconnect();
    await adapter.emit("ready");
    await pass(adapter, 80_000);
    const seen = adapter.lines.filter(line => line.level !== "debug" && /50 calls|429|block/i.test(line.message));
    expect(seen).toHaveLength(1);
  });
});

describe("the log when a command falls into a block of Home Connect", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
    installation.config = { accessMode: "api", clientID: OWN_CLIENT, clientSecret: "" };
    installation.objects = {};
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("writes no line for the command, the one line of the block covers it (beside H-14)", async () => {
    const description =
      'The rate limit "50 calls in 1 minute" was reached. Requests are blocked during the remaining period of 54 seconds.';
    vi.stubGlobal("fetch", (url: URL | string) =>
      Promise.resolve(
        common(String(url)) ?? answer(429, { error: { key: "429", description } }, { "retry-after": "54" }),
      ),
    );
    const adapter = new Homeconnect();
    await adapter.emit("ready");
    await pass(adapter, 20_000);
    const before = adapter.lines.length;
    await adapter.emit("stateChange", "homeconnect.0.wt-1.programs.stop", { val: true, ack: false });
    await adapter.emit("stateChange", "homeconnect.0.wt-1.programs.stop", { val: true, ack: false });
    await pass(adapter, 20_000);
    const since = adapter.lines.slice(before);
    // Both presses reached the block and were dropped by it.
    expect(since.filter(line => /programs\/active dropped/.test(line.message))).toHaveLength(2);
    expect(since.filter(line => line.level !== "debug")).toEqual([]);
  });
});

describe("the log while the adapter waits for a limit it keeps itself", () => {
  let reply: (method: string) => Response | Promise<Response>;
  let adapter: FakeAdapter;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
    installation.config = { accessMode: "api", clientID: "A".repeat(64), clientSecret: "" };
    installation.objects = {};
    vi.stubGlobal("fetch", (url: URL | string, init?: { method?: string }) =>
      Promise.resolve(common(String(url)) ?? reply(init?.method ?? "GET")),
    );
    adapter = new Homeconnect();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** The lines a user sees that speak of a limit. */
  const seen = (): string[] =>
    adapter.lines.filter(line => line.level !== "debug" && /limit/i.test(line.message)).map(line => line.message);

  /** A press on the stop button of the first appliance. */
  const pressStop = (): Promise<void> =>
    adapter.emit("stateChange", "homeconnect.0.wt-1.programs.stop", { val: true, ack: false });

  it("the adapter waits for a limit of a minute: one line with the limit and the time (beside H-14)", async () => {
    reply = method => answer(method === "GET" ? 200 : 204, { data: {} });
    await adapter.emit("ready");
    await pass(adapter, 20_000);
    // Home Connect takes five program stops a minute.
    for (let press = 0; press < 7; press++) {
      await pressStop();
    }
    await pass(adapter, 50_000);
    expect(seen()).toHaveLength(1);
    expect(seen()[0]).toContain("5 calls in 1 minute");
    expect(seen()[0]).toMatch(/\b60 s\b/);
  });

  it("the adapter waits for a longer limit: one line with the limit and the time, also when commands fall into it (beside H-14)", async () => {
    // Ten errors in a row make Home Connect block for ten minutes.
    reply = () => answer(500, {});
    await adapter.emit("ready");
    await pass(adapter, 60_000);
    await pressStop();
    await pressStop();
    await pass(adapter, 60_000);
    expect(seen()).toHaveLength(1);
    expect(seen()[0]).toMatch(/10 successive calls .* in 10 minutes/);
    expect(seen()[0]).toMatch(/for 10 min\b/);
  });
});
