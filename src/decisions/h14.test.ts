// Core decision H-14 (accepted 2026-10-15): when a Home Connect quota blocks, the log says which limit and for how long,
// in one line, without overdoing it. krobi 2026-09-30 17:25/17:26: "The log must communicate that clearly to the user"
// · "But don't overdo it".
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeAdapter } from "../lib/adapter-fake";

/** The installation the next adapter starts on. */
const installation: Record<"config" | "objects", Record<string, unknown>> = vi.hoisted(() => ({
  config: {},
  objects: {},
}));

// The real adapter on the fleet's stand-in for js-controller. A name is not what this guard checks, and without a data
// folder nothing reaches the disk.
vi.mock("@iobroker/adapter-core", async () => {
  const { FakeAdapter } = await import("../lib/adapter-fake.js");
  class Adapter extends FakeAdapter {
    constructor(options: object) {
      super({ ...options, name: "homeconnect", config: installation.config, objects: installation.objects });
      // The stand-in's own record of sent messages hides the adapter's method of the same name.
      Reflect.deleteProperty(this, "sent");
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
      throw new Error("no data folder in this guard");
    },
  };
});

import * as mainModule from "../main";

// main.ts exports nothing by name; the class rides on the factory.
const { Homeconnect } = mainModule as unknown as { Homeconnect: new () => FakeAdapter };

/** Let the fire-and-forget chains of the adapter land. */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn++) {
    await new Promise(resolve => setTimeout(resolve, 1));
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

/** Home Connect's refusal of a request over a limit, in its own words (api-docs, Rate Limiting). */
const refused = (): Response => {
  const description =
    'The rate limit "50 calls in 1 minute" was reached. Requests are blocked during the remaining period of 54 seconds.';
  return answer(429, { error: { key: "429", description } }, { "retry-after": "54" });
};

describe("H-14 a quota block is one clear log line", () => {
  let reply: (method: string) => Response | Promise<Response>;
  /** Whether Home Connect blocks: then it answers every request of the REST API so. */
  let blocks: boolean;
  let adapter: FakeAdapter;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
    installation.config = { accessMode: "api", clientID: "A".repeat(64), clientSecret: "" };
    installation.objects = {};
    blocks = false;
    vi.stubGlobal("fetch", (url: URL | string, init?: { method?: string }) =>
      Promise.resolve(
        (blocks && String(url).startsWith(API) ? refused() : common(String(url))) ?? reply(init?.method ?? "GET"),
      ),
    );
    adapter = new Homeconnect();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /**
   * Lets time pass for the adapter: the clock goes from timer to timer, and each one that is due fires.
   *
   * @param ms how long
   */
  const due = new Map<object, number>();
  const pass = async (ms: number): Promise<void> => {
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

  /** The lines a user sees that speak of a limit. */
  const seen = (): string[] =>
    adapter.lines.filter(line => line.level !== "debug" && /limit/i.test(line.message)).map(line => line.message);

  /** A press on the stop button of the first appliance. */
  const pressStop = (): Promise<void> =>
    adapter.emit("stateChange", "homeconnect.0.wt-1.programs.stop", { val: true, ack: false });

  it("Home Connect blocks: one line with the limit and the time", async () => {
    reply = refused;
    await adapter.emit("ready");
    await pass(50_000);
    expect(seen()).toHaveLength(1);
    expect(seen()[0]).toContain("50 calls in 1 minute");
    expect(seen()[0]).toMatch(/\b54 s\b/);
  });

  it("Home Connect blocks from the start on: one line for the appliance list and the event stream", async () => {
    blocks = true;
    reply = refused;
    await adapter.emit("ready");
    await pass(80_000);
    expect(seen()).toHaveLength(1);
  });

  it("Home Connect blocks: a command in that time gets no line of its own", async () => {
    reply = refused;
    await adapter.emit("ready");
    await pass(20_000);
    await pressStop();
    await pressStop();
    await pass(20_000);
    expect(seen()).toHaveLength(1);
  });

  it("Home Connect blocks: two requests that were on their way together get one line", async () => {
    const onTheirWay: Array<() => void> = [];
    reply = method => answer(method === "GET" ? 200 : 204, { data: {} });
    await adapter.emit("ready");
    await pass(20_000);
    reply = () => new Promise(resolve => onTheirWay.push(() => resolve(refused())));
    await Promise.all([pressStop(), pressStop(), pass(5_000)]);
    if (onTheirWay.length < 2) {
      throw new Error("fewer than two requests are on their way — this case has nothing to judge");
    }
    onTheirWay.forEach(arrive => arrive());
    await pass(5_000);
    expect(seen()).toHaveLength(1);
  });

  it("the adapter waits for a limit of a minute: one line with the limit and the time", async () => {
    reply = method => answer(method === "GET" ? 200 : 204, { data: {} });
    await adapter.emit("ready");
    await pass(20_000);
    // Home Connect takes five program stops a minute.
    for (let press = 0; press < 7; press++) {
      await pressStop();
    }
    await pass(50_000);
    expect(seen()).toHaveLength(1);
    expect(seen()[0]).toContain("5 calls in 1 minute");
    expect(seen()[0]).toMatch(/\b60 s\b/);
  });

  it("the adapter waits for a longer limit: one line with the limit and the time, also when commands fall into it", async () => {
    // Ten errors in a row make Home Connect block for ten minutes.
    reply = () => answer(500, {});
    await adapter.emit("ready");
    await pass(60_000);
    await pressStop();
    await pressStop();
    await pass(60_000);
    expect(seen()).toHaveLength(1);
    expect(seen()[0]).toMatch(/10 successive calls .* in 10 minutes/);
    expect(seen()[0]).toMatch(/for 10 min\b/);
  });
});
