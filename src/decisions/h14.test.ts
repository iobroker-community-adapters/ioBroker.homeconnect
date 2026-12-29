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
    await new Promise(resolve => setImmediate(resolve));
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

/** The event stream that is open: what Home Connect sends over it. */
let stream: ReadableStreamDefaultController<Uint8Array> | undefined;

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
    // open, and silent until the case sends something
    return new Response(new ReadableStream<Uint8Array>({ start: controller => void (stream = controller) }));
  }
  const appliance = { haId: "HA-1", name: "Wt", type: "Washer", enumber: "Wt", connected: true };
  return url === API ? answer(200, { data: { homeappliances: [appliance] } }) : undefined;
};

/** The words that name the user's command: one of them stands in every line about it. */
const COMMAND = "command stop stops stopped stopping program press pressed button action".split(" ");
/** What else a line may say that speaks of the command alone: whose it was, for which appliance, and that it came to nothing. */
const BESIDE_COMMAND = new Set(
  `
  wt washer dryer washing wash laundry machine appliance device datapoint adapter iobroker user user's you your yourself we
  request order click push tap write written value attempt problem delete run cycle active
  the a an of for on in into to from by with via at it its itself this that which and but or so there here
  is are was were be been being has have had do does did can could will would may able
  not isn't wasn't hasn't haven't didn't doesn't can't cannot couldn't won't wouldn't unable never
  carry carried out execute executed perform performed send sent deliver delivered transmitted forwarded pass passed
  process processed handle handled fulfil fulfill fulfilled complete completed incomplete finish finished unfinished
  requested asked wanted tried trying attempted try get got go goes went gone through arrive arrived received registered
  take taken work worked succeed succeeded successful successfully unsuccessful fail fails failed failure
  react reacts reacted respond responds responded affect affected ignore ignores ignored
  lost dropped discarded skipped omitted cancel canceled cancelled abort aborted end ended terminate terminated halt halted
  done undone confirmed possible impossible effective ineffective
  change changed unchanged continue continues continued remain remains stay stays running runs still yet now right currently
  again later anyway however instead manually directly check use please unfortunately sorry warning error
  `
    .trim()
    .split(/\s+/),
);

/**
 * Whether a line speaks of nothing but the user's command that did not go out. Listed is what such a line may say: any
 * other word — the limit, the block in whatever words, a reason, a number — makes it a line about more than the command.
 *
 * @param message the line
 * @returns true when it names the command and nothing beside it
 */
const ofCommandAlone = (message: string): boolean => {
  const words = message
    .toLowerCase()
    .replaceAll("\u2019", "'")
    // the request and the datapoint of the command are the command; reading the same path is not
    .replace(
      /(?<!get )\/api\/homeappliances\/ha-1\/programs\/active|(?:(?:homeconnect\.0\.)?wt-1\.)?programs\.stop/g,
      " command ",
    )
    .replace(/\b(?:homeconnect\.0\.wt-1|wt-1|ha-1)\b/g, " ")
    // Home Connect and its cloud as where the command goes, not as the one who does something
    .replace(
      /\b(?:to|at|reach|reached) (?:the )?(?:home connect|cloud|server)(?: (?:cloud|server|service|api))?\b/g,
      " ",
    )
    .replace(/\breach(?:ed)? (?:the )?(?:wt|washer|machine|appliance|device)\b/g, " ")
    // words that say more on their own, in the turns that say only what became of the command
    .replace(/\b(?:no|without|any) (?:effect|result|success|change)\b|\b(?:took|take|taken) effect\b/g, " ")
    .replace(
      /\b(?:came to nothing|did nothing|in vain|nothing (?:happened|(?:was |has |is )?(?:changed|done)|(?=was stopped)))\b/g,
      " ",
    )
    .replace(/\bkeeps? (?:on )?(?:running|going|washing)\b|\bas before\b|\bat the moment\b/g, " ")
    .replace(/\b(?:(?:state|status) (?:is |was |remains |stays )?unchanged|something went wrong)\b/g, " ")
    .match(/[\p{L}\p{N}]+(?:'\p{L}+)?/gu);
  return (
    !!words?.some(word => COMMAND.includes(word)) &&
    words.every(word => COMMAND.includes(word) || BESIDE_COMMAND.has(word))
  );
};

describe("H-14 a quota block is one clear log line", () => {
  let reply: (method: string) => Response | Promise<Response>;
  /** What Home Connect answers the appliance list and the event stream, if not as usual. */
  let instead: ((url: string) => Promise<Response>) | undefined;
  /** How many lines the log had when Home Connect refused the first request. */
  let before: number | undefined;
  let adapter: FakeAdapter;
  /** Home Connect's refusal of a request over a limit, in its own words (api-docs, Rate Limiting). */
  const refused = (): Response => {
    before ??= adapter.lines.length;
    const description =
      'The rate limit "50 calls in 1 minute" was reached. Requests are blocked during the remaining period of 54 seconds.';
    return answer(429, { error: { key: "429", description } }, { "retry-after": "54" });
  };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
    installation.config = { accessMode: "api", clientID: "A".repeat(64), clientSecret: "" };
    installation.objects = {};
    instead = undefined;
    before = undefined;
    vi.stubGlobal("fetch", (url: URL | string, init?: { method?: string }) =>
      Promise.resolve(
        (instead && [API, `${API}/events`].includes(String(url)) ? instead(String(url)) : common(String(url))) ??
          reply(init?.method ?? "GET"),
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

  /**
   * The lines about the block a user sees once Home Connect refused: every warning and error from then on, but one that
   * speaks of nothing but the user's command, and every info line that names the limit, the block, its status or its
   * seconds. Whether a command that did not go out is reported is not this decision's matter.
   */
  const seen = (): string[] => {
    if (before === undefined) {
      throw new Error("Home Connect refused nothing — this case has nothing to judge");
    }
    return adapter.lines
      .slice(before)
      .filter(
        ({ level, message }) =>
          ((level === "warn" || level === "error") && !ofCommandAlone(message)) ||
          (level === "info" && /limit|block|\b429\b|\b54\b/i.test(message)),
      )
      .map(line => line.message);
  };

  /** A press on the stop button of the appliance. */
  const pressStop = (): Promise<void> =>
    adapter.emit("stateChange", "homeconnect.0.wt-1.programs.stop", { val: true, ack: false });

  it("Home Connect blocks: one line that says which limit and for how long", async () => {
    reply = refused;
    await adapter.emit("ready");
    await pass(50_000);
    expect(seen()).toHaveLength(1);
    expect(seen()[0]).toContain("50 calls in 1 minute");
    expect(seen()[0]).toMatch(/\b54\b/);
  });

  it("Home Connect blocks: one line for the appliance list and the event stream", async () => {
    const onTheirWay = new Map<string, () => void>();
    reply = method => answer(method === "GET" ? 200 : 204, { data: {} });
    await adapter.emit("ready");
    await pass(20_000);
    // An appliance is added and the stream ends: the list is read and the stream opened again, both before one is refused.
    instead = url => new Promise(resolve => onTheirWay.set(url, () => resolve(refused())));
    stream?.enqueue(new TextEncoder().encode("event: PAIRED\nid: HA-2\ndata: \n\n"));
    await settle();
    stream?.close();
    await pass(15_000);
    if (onTheirWay.size < 2) {
      throw new Error("the appliance list and the event stream are not both on their way — nothing to judge");
    }
    onTheirWay.forEach(arrive => arrive());
    // The block lasts 54 seconds: what is refused after them is a new one.
    await pass(50_000);
    expect(seen()).toHaveLength(1);
  });

  it("Home Connect blocks: a command in that time brings no second line about the block", async () => {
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
});
