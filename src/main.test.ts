import type * as NodeFs from "node:fs";
import type * as KnownObjectsModule from "./lib/known-objects";
import { join } from "node:path";
import { vi } from "vitest";

/** The instance data folder the stubbed adapter-core hands out — a fresh temporary folder per test that sets it. */
const dataFolder = vi.hoisted(() => ({ path: "" }));

/**
 * Orchestration tests for the adapter lifecycle. `@iobroker/adapter-core` is
 * stubbed with a minimal Adapter base class carrying in-memory object/state
 * stores and a REVERSIBLE encrypt/decrypt (base64) — a pass-through would make
 * the stored token's two formats indistinguishable and hide the migration path.
 * The HTTP layer is mocked; the three collaborators are replaced through the
 * factory seams in main.ts. Nothing here touches the network.
 */
vi.mock("@iobroker/adapter-core", async () => {
  // The answers a user reads (the connection test) come in the system language — here the shipped English texts.
  const { readFileSync } = await vi.importActual<typeof NodeFs>("node:fs");
  const en = JSON.parse(readFileSync(join(__dirname, "..", "admin", "i18n", "en.json"), "utf8")) as Record<
    string,
    string
  >;
  const { extendedWith } = await vi.importActual<typeof KnownObjectsModule>("./lib/known-objects");
  const fill = (text: string, args: unknown[]): string =>
    args.reduce<string>((s, a) => s.replace("%s", () => String(a)), text);
  class Adapter {
    // The adapter hooks its diagnostics log ring onto these methods (LogRing.hook); the assignment is
    // ignored here, so the spies stay what every test reads.
    public log = new Proxy(
      { silly: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      { set: () => true },
    );
    public namespace = "homeconnect.0";
    public adapterDir = "/opt/iobroker/node_modules/iobroker.homeconnect";
    public language: string | undefined = undefined;
    public config: Record<string, unknown> = {};
    public objects = new Map<string, Record<string, unknown>>();
    public states = new Map<string, { val: unknown; ack: boolean }>();
    /**
     * Every state write that ACTUALLY landed, in order. `setStateChangedAsync`
     * writes only on a real change, so this is what tells an unconditional write
     * apart from a guarded one.
     */
    public writeLog: Array<{ id: string; val: unknown }> = [];
    public subscribed: string[] = [];
    public on = vi.fn();
    public registerNotification = vi.fn(() => Promise.resolve(undefined));
    public name = "homeconnect";
    /** Ends the process in js-controller; here it only records the exit code (src/lib/start-failure.ts). */
    public terminate = vi.fn();
    public sendTo = vi.fn();
    /** Reversible on purpose: the encrypted and the legacy cleartext form must stay distinguishable. */
    public encrypt = vi.fn((s: string) => `enc:${Buffer.from(s, "utf8").toString("base64")}`);
    public decrypt = vi.fn((s: string) => {
      if (s === "") {
        return ""; // js-controller 8 tools.ts: an empty text takes decryptLegacy, which returns it empty
      }
      if (!s.startsWith("enc:")) {
        throw new Error("not encrypted with this instance's secret");
      }
      return Buffer.from(s.slice(4), "base64").toString("utf8");
    });
    private key(id: string): string {
      return id.replace(`${this.namespace}.`, "");
    }
    public setState = vi.fn((id: string, state: unknown) => {
      const s = state as { val?: unknown; ack?: boolean };
      this.states.set(this.key(id), { val: s?.val, ack: s?.ack === true });
      this.writeLog.push({ id: this.key(id), val: s?.val });
      return Promise.resolve();
    });
    /**
     * js-controller writes only when the value actually differs
     * (`_setStateChangedHelper` reads the state first and compares). A fake that
     * always delegates to `setState` cannot tell the two calls apart — and then
     * no orchestration test notices when a marker write turns into an
     * unconditional one (history churn plus a change event on every tick). Same
     * correction the appliance-sync fake got on 2026-09-07 (finding A22).
     */
    public setStateChangedAsync = vi.fn(async (id: string, state: unknown) => {
      const s = state as { val?: unknown; ack?: boolean };
      const current = this.states.get(this.key(id));
      if (current !== undefined && current.val === s?.val && current.ack === (s?.ack === true)) {
        return Promise.resolve();
      }
      return this.setState(id, state);
    });
    // Reads answer with a copy, like the controller: with the stored object itself, a
    // change the code makes on what it read lands in the store without any write.
    public getStateAsync = vi.fn((id: string) => {
      const state = this.states.get(this.key(id));
      return Promise.resolve(state ? structuredClone(state) : null);
    });
    public getObjectAsync = vi.fn((id: string) => {
      const obj = this.objects.get(this.key(id));
      return Promise.resolve(obj ? structuredClone(obj) : null);
    });
    /** The instance's ioBroker file storage, by path below the instance. */
    public files = new Map<string, Buffer>();
    public writeFileAsync = vi.fn((_ns: string, name: string, data: Buffer) => {
      this.files.set(name, Buffer.from(data));
      return Promise.resolve();
    });
    // As js-controller 7.2.5 answers: `fileExists` is true for a file only, never for a folder (file database
    // `objectsInMemFileDB.ts` `stat.isFile()`, Redis `objectsInRedisClient.ts` `exists` on the file's own key);
    // `delFile` removes a folder with everything in it, and a missing one rejects "Not exists" in Redis (`_rm`).
    public fileExistsAsync = vi.fn((_ns: string, name: string) => Promise.resolve(this.files.has(name)));
    public delFileAsync = vi.fn((_ns: string, name: string) => {
      const hit = [...this.files.keys()].filter(f => f === name || f.startsWith(`${name}/`));
      if (hit.length === 0) {
        return Promise.reject(new Error("Not exists"));
      }
      for (const f of hit) {
        this.files.delete(f);
      }
      return Promise.resolve();
    });
    public setObjectNotExistsAsync = vi.fn((id: string, obj: Record<string, unknown>) => {
      if (!this.objects.has(this.key(id))) {
        this.objects.set(this.key(id), obj);
      }
      return Promise.resolve();
    });
    public extendObject = vi.fn((id: string, obj: Record<string, unknown>) => {
      // merged as js-controller does it: deep, key by key
      this.objects.set(
        this.key(id),
        extendedWith(this.objects.get(this.key(id)) ?? {}, obj) as Record<string, unknown>,
      );
      return Promise.resolve();
    });
    /** All own states in one call, like the controller's `getStatesAsync("*")` (by full id). */
    public getStatesAsync = vi.fn(() =>
      Promise.resolve(Object.fromEntries([...this.states].map(([k, v]) => [`${this.namespace}.${k}`, { ...v, q: 0 }]))),
    );
    /** One list call, like the controller's `getObjectList`: rows by full id, both ends of the range included. */
    public getObjectListAsync = vi.fn(({ startkey, endkey }: { startkey: string; endkey: string }) =>
      Promise.resolve({
        rows: [...[...this.objects].map(([k, v]) => [`${this.namespace}.${k}`, v] as const), ...this.foreign]
          .filter(([id]) => id >= startkey && id <= endkey)
          .sort(([x], [y]) => (x < y ? -1 : 1))
          .map(([id, v]) => ({ id, value: structuredClone(v) })),
      }),
    );
    public getAdapterObjectsAsync = vi.fn(() => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of this.objects) {
        out[`${this.namespace}.${k}`] = structuredClone(v);
      }
      return Promise.resolve(out);
    });
    /** Objects outside the namespace (rooms/functions, aliases), by full id. */
    public foreign = new Map<string, Record<string, unknown>>();
    public getForeignObjectsAsync = vi.fn((pattern: string) => {
      const prefix = pattern.replace(/\*$/, "");
      if (prefix.startsWith(`${this.namespace}.`)) {
        return Promise.resolve({});
      }
      return Promise.resolve(
        structuredClone(Object.fromEntries([...this.foreign].filter(([id]) => id.startsWith(prefix)))),
      );
    });
    public getForeignObjectAsync = vi.fn((id: string) =>
      Promise.resolve(
        structuredClone(
          (id.startsWith(`${this.namespace}.`) ? this.objects.get(this.key(id)) : this.foreign.get(id)) ?? null,
        ),
      ),
    );
    public setForeignObject = vi.fn((id: string, obj: Record<string, unknown>) => {
      if (id.startsWith(`${this.namespace}.`)) {
        this.objects.set(this.key(id), structuredClone(obj));
      } else {
        this.foreign.set(id, structuredClone(obj));
      }
      return Promise.resolve();
    });
    public extendForeignObjectAsync = vi.fn((id: string, obj: Record<string, unknown>) => {
      const own = id.startsWith(`${this.namespace}.`);
      const old = (own ? this.objects.get(this.key(id)) : this.foreign.get(id)) as Record<string, object> | undefined;
      const next = {
        ...old,
        ...obj,
        common: { ...old?.common, ...(obj.common as object) },
        native: { ...old?.native, ...(obj.native as object) },
      };
      return this.setForeignObject(id, next);
    });
    /** By a list of full ids or a pattern, like the controller's. */
    public getForeignStatesAsync = vi.fn((wanted: string | string[]) =>
      Promise.resolve(
        Object.fromEntries(
          [...this.states]
            .map(([k, v]) => [`${this.namespace}.${k}`, structuredClone(v)] as const)
            .filter(([id]) =>
              typeof wanted === "string" ? id.startsWith(wanted.replace(/\*$/, "")) : wanted.includes(id),
            ),
        ),
      ),
    );
    public setForeignStateAsync = vi.fn((id: string, state: unknown) => this.setState(id, state));
    /**
     * A deleted object takes its value along, and js-controller takes it out of every room and function.
     *
     * @param key the full id
     */
    private drop(key: string): void {
      this.objects.delete(key);
      this.states.delete(key);
      for (const obj of this.foreign.values()) {
        const common = obj.common as { members?: string[] } | undefined;
        if (Array.isArray(common?.members)) {
          common.members = common.members.filter(member => member !== `${this.namespace}.${key}`);
        }
      }
    }
    public delObjectAsync = vi.fn((id: string, opts?: { recursive?: boolean }) => {
      const key = this.key(id);
      for (const k of [...this.objects.keys()]) {
        if (k === key || (opts?.recursive && k.startsWith(`${key}.`))) {
          this.drop(k);
        }
      }
      return Promise.resolve();
    });
    public delForeignObjectAsync = vi.fn((id: string) => {
      this.drop(this.key(id));
      return Promise.resolve();
    });
    public subscribeStatesAsync = vi.fn((pattern: string) => {
      this.subscribed.push(pattern);
      return Promise.resolve();
    });
    public setInterval = vi.fn(() => ({ kind: "interval" }));
    public clearInterval = vi.fn();
    // Real (short) timers behind the spies: the REST transport spaces requests
    // through `this.delay`, so a stub that never resolves would hang every
    // second call. Long timers (re-read cooldowns) are driven by hand below.
    public setTimeout = vi.fn((cb: () => void, ms: number) => globalThis.setTimeout(cb, ms));
    public clearTimeout = vi.fn((handle: unknown) => globalThis.clearTimeout(handle as NodeJS.Timeout));
    public delay = vi.fn((ms: number) => new Promise<void>(resolve => globalThis.setTimeout(resolve, ms)));
    constructor(_opts: unknown) {}
  }
  const I18n = {
    init: vi.fn(() => Promise.resolve()),
    getTranslatedObject: vi.fn((key: string) => ({ en: key })),
    translate: vi.fn((key: string, ...args: unknown[]) => fill(en[key] ?? key, args)),
  };
  // A folder the host keeps across a restart; without one set, the adapter gets an error like a missing folder.
  const getAbsoluteInstanceDataDir = (): string => {
    if (!dataFolder.path) {
      throw new Error("no data folder in this test");
    }
    return dataFolder.path;
  };
  return { Adapter, I18n, getAbsoluteInstanceDataDir };
});

const httpMock = vi.hoisted(() => ({
  getAccountBytes: vi.fn(),
  getAccountJson: vi.fn(),
  getJson: vi.fn(),
  putJson: vi.fn(),
  deleteJson: vi.fn(),
  postForm: vi.fn(),
}));
// The transport is faked; the wording of a 429 is the real one.
vi.mock("./lib/http", async importOriginal => ({ ...(await importOriginal<typeof Http>()), ...httpMock }));

// The declared limits as the adapter loaded them; `widen` plays the inventory run's pacing hook, which multiplies every
// `max` by 1000 while the adapter process loads src/lib/api-limits.json.
const limitsMock = vi.hoisted(() => ({ widen: 1 }));
vi.mock("./lib/api-limits", async importOriginal => {
  const actual = await importOriginal<typeof ApiLimits>();
  return {
    ...actual,
    counterparts: (): ApiLimits.Counterpart[] =>
      actual.counterparts().map(c => ({ ...c, limits: c.limits.map(l => ({ ...l, max: l.max * limitsMock.widen })) })),
    limitFor: (call: ApiLimits.LimitedCall, seconds: number): number =>
      actual.limitFor(call, seconds) * limitsMock.widen,
  };
});

import * as mainModule from "./main";
import { APP_CLIENT_ID } from "./lib/app-client";
import { AppSignInError } from "./lib/auth-controller";
import type * as Http from "./lib/http";
import { ApplianceSync, type AdapterPort } from "./lib/appliance-sync";
import type { WriteRequest } from "./lib/command-dispatch";
import { EventStream } from "./lib/event-stream";
import type * as ApiLimits from "./lib/api-limits";

type JsonResult = Http.JsonResult;

// main.ts exports nothing by name (compact mode needs a callable module.exports); the class rides on the factory.
const { Homeconnect } = mainModule as unknown as { Homeconnect: new () => ioBroker.Adapter };

const okResult = (data: unknown = { fine: true }): JsonResult => ({
  status: 200,
  ok: true,
  data,
  error: undefined,
});
const failResult = (status: number, extra: Partial<JsonResult> = {}): JsonResult => ({
  status,
  ok: false,
  data: undefined,
  error: `status ${status}`,
  ...extra,
});

/** A client id in the portal's form — 64 hexadecimal characters. */
const CLIENT_ID = "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF";

interface FakeSync {
  sortOutLegacyTrees: ReturnType<typeof vi.fn>;
  migrateDeviceIds: ReturnType<typeof vi.fn>;
  migrateRenamedStates: ReturnType<typeof vi.fn>;
  migrateHistoryRuns: ReturnType<typeof vi.fn>;
  primeFromObjects: ReturnType<typeof vi.fn>;
  syncAppliances: ReturnType<typeof vi.fn>;
  markAllUnreachable: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  handleStreamEvent: ReturnType<typeof vi.fn>;
  noteTraffic: ReturnType<typeof vi.fn>;
  settled: ReturnType<typeof vi.fn>;
  handleWrite: ReturnType<typeof vi.fn>;
  noteUnsupportedProgram: ReturnType<typeof vi.fn>;
  noteNotReady: ReturnType<typeof vi.fn>;
  noteRefused: ReturnType<typeof vi.fn>;
  noteMissed: ReturnType<typeof vi.fn>;
  missesReads: ReturnType<typeof vi.fn>;
  readMissed: ReturnType<typeof vi.fn>;
  port: Record<string, (...a: never[]) => unknown>;
}
interface FakeAuthCtl {
  start: ReturnType<typeof vi.fn>;
  requestSignIn: ReturnType<typeof vi.fn>;
  resetLogin: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  refreshNow: ReturnType<typeof vi.fn>;
  persistPendingToken: ReturnType<typeof vi.fn>;
  settle: ReturnType<typeof vi.fn>;
  settled: ReturnType<typeof vi.fn>;
  appSignInLink: ReturnType<typeof vi.fn>;
  completeAppSignIn: ReturnType<typeof vi.fn>;
  tokenInfo: ReturnType<typeof vi.fn>;
  lastPastedForm: string | undefined;
  accessToken: string | undefined;
  port: Record<string, (...a: never[]) => unknown>;
  /** The OAuth driver the adapter built, and the options it gave the controller. */
  auth: { config: { clientId: string; flow?: string } };
  options: { mode?: string; baseUrl?: string } | undefined;
}
interface FakeStream {
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  reconnectNow: ReturnType<typeof vi.fn>;
  lastError?: string;
  deps: Record<string, (...a: never[]) => unknown>;
}

/**
 * Typed access to the private members the orchestration tests drive.
 *
 * @param adapter Adapter instance under test
 */
function internalOf(adapter: ioBroker.Adapter): {
  onReady(): Promise<void>;
  onUnload(cb: () => void): void;
  onStateChange(id: string, state: unknown): void;
  apiGet(path: string): Promise<unknown>;
  apiWrite(req: WriteRequest, goesOnFrom?: string): Promise<JsonResult | undefined>;
  acceptLanguage(): string | undefined;
  notifyUser(msg: string): void;
  onMessage(obj: unknown): Promise<void>;
  checkConnection(): Promise<{ result: string } | { error: string }>;
  streamUp: boolean;
  sendTo: ReturnType<typeof vi.fn>;
  authCtl: FakeAuthCtl | undefined;
  eventStream: FakeStream | undefined;
  sync: FakeSync | undefined;
  gate: { blockedUntil: Map<string, number> };
  rest: object;
  report: object;
  login: object;
  objects: Map<string, Record<string, unknown>>;
  foreign: Map<string, Record<string, unknown>>;
  states: Map<string, { val: unknown; ack: boolean }>;
  writeLog: Array<{ id: string; val: unknown }>;
  config: Record<string, unknown>;
  language: string | undefined;
  log: Record<"debug" | "info" | "warn" | "error", ReturnType<typeof vi.fn>>;
  subscribed: string[];
  registerNotification: ReturnType<typeof vi.fn>;
  terminate: ReturnType<typeof vi.fn>;
  encrypt(s: string): string;
  makeSync: unknown;
  makeAuthController: unknown;
  makeEventStream: unknown;
  setTimeout: ReturnType<typeof vi.fn>;
  clearTimeout: ReturnType<typeof vi.fn>;
  live: { resyncTimer: unknown };
  subscribeStatesAsync: ReturnType<typeof vi.fn>;
  getObjectAsync: ReturnType<typeof vi.fn>;
  extendObject: ReturnType<typeof vi.fn>;
  extendForeignObjectAsync: ReturnType<typeof vi.fn>;
  setForeignObject: ReturnType<typeof vi.fn>;
  delObjectAsync: ReturnType<typeof vi.fn>;
  getObjectListAsync: ReturnType<typeof vi.fn>;
  getStatesAsync: ReturnType<typeof vi.fn>;
  getStateAsync: ReturnType<typeof vi.fn>;
  setState: ReturnType<typeof vi.fn>;
  setStateChangedAsync: ReturnType<typeof vi.fn>;
  tree: { readOwnObjects(): Promise<void> };
  refreshManifestObjects(): Promise<void>;
} {
  return adapter as never;
}

/** The host of the Home Connect API. */
const API = "api.home-connect.com";

interface Ctx {
  i: ReturnType<typeof internalOf>;
  syncs: FakeSync[];
  auths: FakeAuthCtl[];
  streams: FakeStream[];
}

/**
 * A pass whose appliance list came.
 *
 * @param onList what the caller wants to know then
 * @returns true, like the real one
 */
const listCame = (onList?: () => void): Promise<boolean> => {
  onList?.();
  return Promise.resolve(true);
};

/**
 * Build an adapter with fake collaborators and a config.
 *
 * @param config native config fields for this run
 */
function setup(config: Record<string, unknown> = {}): Ctx {
  const i = internalOf(new Homeconnect());
  i.config = { clientID: CLIENT_ID, clientSecret: "sec", ...config };
  const syncs: FakeSync[] = [];
  const auths: FakeAuthCtl[] = [];
  const streams: FakeStream[] = [];

  i.makeSync = (port: Record<string, (...a: never[]) => unknown>) => {
    const s: FakeSync = {
      port,
      sortOutLegacyTrees: vi.fn(() => Promise.resolve(undefined)),
      migrateDeviceIds: vi.fn(() => Promise.resolve(undefined)),
      migrateRenamedStates: vi.fn(() => Promise.resolve(undefined)),
      migrateHistoryRuns: vi.fn(() => Promise.resolve(undefined)),
      primeFromObjects: vi.fn(() => Promise.resolve(undefined)),
      // Resolves TRUE: syncAppliances reports whether it reached the cloud, and
      // the outage catch-up only stamps its cooldown on a sync that did.
      syncAppliances: vi.fn(listCame),
      markAllUnreachable: vi.fn(() => Promise.resolve(undefined)),
      stop: vi.fn(),
      handleStreamEvent: vi.fn(),
      noteTraffic: vi.fn(),
      settled: vi.fn(() => Promise.resolve(undefined)),
      handleWrite: vi.fn(() => Promise.resolve(undefined)),
      noteUnsupportedProgram: vi.fn(),
      noteNotReady: vi.fn(),
      noteRefused: vi.fn(),
      noteMissed: vi.fn(),
      missesReads: vi.fn(() => false),
      readMissed: vi.fn(() => Promise.resolve(undefined)),
    };
    syncs.push(s);
    return s;
  };
  i.makeAuthController = (
    auth: FakeAuthCtl["auth"],
    port: Record<string, (...a: never[]) => unknown>,
    options?: FakeAuthCtl["options"],
  ) => {
    const a: FakeAuthCtl = {
      port,
      auth,
      options,
      accessToken: "AT",
      start: vi.fn(() => Promise.resolve(undefined)),
      requestSignIn: vi.fn(() => Promise.resolve({ key: "siLinkRequested" })),
      resetLogin: vi.fn(() => Promise.resolve({ key: "siLinkRequested" })),
      stop: vi.fn(),
      refreshNow: vi.fn(() => Promise.resolve(false)),
      persistPendingToken: vi.fn(() => Promise.resolve(undefined)),
      settle: vi.fn(() => Promise.resolve(undefined)),
      settled: vi.fn(() => Promise.resolve(undefined)),
      appSignInLink: vi.fn(() => Promise.resolve("https://api.home-connect.com/security/oauth/authorize?x=1")),
      completeAppSignIn: vi.fn(() => Promise.resolve({ key: "siSignedIn" })),
      tokenInfo: vi.fn(() => undefined),
      lastPastedForm: undefined,
    };
    auths.push(a);
    return a;
  };
  i.makeEventStream = (deps: Record<string, (...a: never[]) => unknown>) => {
    const s: FakeStream = { deps, start: vi.fn(), stop: vi.fn(), reconnectNow: vi.fn() };
    streams.push(s);
    return s;
  };
  return { i, syncs, auths, streams };
}

/**
 * Configure the fake sync the moment onReady creates it — its local start-up
 * steps run inside onReady, before a test could reach the instance otherwise.
 *
 * @param ctx the test context
 * @param configure applied to the new fake sync
 */
function withSync(ctx: Ctx, configure: (s: FakeSync) => void): void {
  const make = ctx.i.makeSync as (port: Record<string, (...a: never[]) => unknown>) => FakeSync;
  ctx.i.makeSync = (port: Record<string, (...a: never[]) => unknown>) => {
    const s = make(port);
    configure(s);
    return s;
  };
}

/** Let a chain of fire-and-forget state writes settle (publishConnection writes two states). */
const settle = (): Promise<void> => new Promise(resolve => globalThis.setTimeout(resolve, 0));

/**
 * Let the wait of the timer armed last pass, and fire it.
 *
 * @param ctx the context
 */
async function fireLastTimer(ctx: Ctx): Promise<void> {
  const [cb, wait] = ctx.i.setTimeout.mock.calls.at(-1) ?? [];
  expect(wait ?? 0).toBeGreaterThan(0);
  vi.setSystemTime(Date.now() + Number(wait));
  (cb as () => void)();
  await settle();
}

beforeEach(() => {
  vi.clearAllMocks();
  httpMock.getJson.mockResolvedValue(okResult());
  httpMock.putJson.mockResolvedValue(okResult());
  httpMock.deleteJson.mockResolvedValue(okResult());
  httpMock.postForm.mockResolvedValue({ status: 200, ok: true, body: {} });
});

describe("Homeconnect onReady", () => {
  it("starts the sign-in and reports itself disconnected until it succeeds", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    // A green instance before the token exists tells the user everything is fine
    // while nothing works.
    expect(ctx.i.states.get("info.connection")).toEqual({ val: false, ack: true });
    expect(ctx.auths[0].start).toHaveBeenCalledTimes(1);
  });

  it("ends the start as a settings error and starts no sign-in without a client id — but greys out the markers", async () => {
    for (const config of [{ clientID: "" }, { clientID: "  \n" }, { clientID: undefined }]) {
      const ctx = setup(config);
      // A crashed signed-in run left both markers green.
      ctx.i.states.set("auth.signedIn", { val: true, ack: true });
      await ctx.i.onReady();
      // The fleet's start failure (src/lib/start-failure.ts): one error line, a notification, exit code 11.
      expect(ctx.i.log.error).toHaveBeenCalledWith(
        `Settings: No Home Connect Client ID configured — open the adapter settings and enter the Client ID of your developer application.`,
      );
      expect(ctx.i.registerNotification).toHaveBeenCalledWith(
        "homeconnect",
        "userActionRequired",
        "No Home Connect Client ID configured — open the adapter settings and enter the Client ID of your developer application.",
      );
      expect(ctx.i.terminate).toHaveBeenCalledWith(
        "No Home Connect Client ID configured — open the adapter settings and enter the Client ID of your developer application.",
        11,
      );
      // Running the device flow against an empty client id produces a stream of
      // rejected requests and a sign-in link that can never work.
      expect(ctx.auths).toHaveLength(0);
      // The local steps still run: nothing else would ever turn a stale green
      // marker grey in an instance that cannot sign in.
      expect(ctx.i.states.get("auth.signedIn")).toEqual({ val: false, ack: true });
      // Once in the start, once more in the cleanup the failed start takes — the same path as a stop.
      expect(ctx.syncs[0].markAllUnreachable).toHaveBeenCalledTimes(2);
      expect(ctx.syncs[0].syncAppliances).not.toHaveBeenCalled();
    }
  });

  it("removes the settings an earlier version left behind once, and stops the start for the restart", async () => {
    const ctx = setup();
    // An instance first set up by the previous adapter generation still carries its keys.
    ctx.i.foreign.set("system.adapter.homeconnect.0", {
      common: { nogit: true, supportCustoms: true, enabled: true },
      native: { clientID: CLIENT_ID, username: "me@example.com", password: "secret" },
    });
    await ctx.i.onReady();
    const a = ctx.i as unknown as { extendForeignObjectAsync: ReturnType<typeof vi.fn> };
    // `nogit` stays: since 2.0 the adapter is installed from npm, and the flag keeps the GitHub install away.
    expect(a.extendForeignObjectAsync).toHaveBeenCalledWith("system.adapter.homeconnect.0", {
      native: { password: null, username: null },
      common: { supportCustoms: null },
    });
    // The write restarts the instance: nothing of this run may start after it.
    expect(ctx.syncs).toHaveLength(0);
    expect(ctx.auths).toHaveLength(0);
  });

  it("starts normally when no obsolete setting is left", async () => {
    const ctx = setup();
    ctx.i.foreign.set("system.adapter.homeconnect.0", {
      common: { enabled: true },
      native: { clientID: CLIENT_ID, clientSecret: "" },
    });
    await ctx.i.onReady();
    const a = ctx.i as unknown as { extendForeignObjectAsync: ReturnType<typeof vi.fn> };
    expect(a.extendForeignObjectAsync).not.toHaveBeenCalledWith("system.adapter.homeconnect.0", expect.anything());
    expect(ctx.auths[0].start).toHaveBeenCalledTimes(1);
  });

  it("sorts out the previous generation's trees first, before any tree moves", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const sync = ctx.syncs[0];
    expect(sync.sortOutLegacyTrees).toHaveBeenCalledTimes(1);
    expect(sync.sortOutLegacyTrees.mock.invocationCallOrder[0]).toBeLessThan(
      sync.migrateDeviceIds.mock.invocationCallOrder[0],
    );
  });

  it("starts no later step when sorting out the legacy trees throws", async () => {
    const ctx = setup();
    withSync(ctx, s => s.sortOutLegacyTrees.mockRejectedValue(new Error("objects db down")));
    await ctx.i.onReady();
    expect(ctx.i.log.error).toHaveBeenCalledWith("Start failed: legacy cleanup: objects db down");
    expect(ctx.i.terminate).toHaveBeenCalledWith("legacy cleanup: objects db down", 6);
    expect(ctx.syncs[0].migrateDeviceIds).not.toHaveBeenCalled();
    expect(ctx.auths).toHaveLength(0);
  });

  it("signs in without a client secret — the device flow needs none", async () => {
    const ctx = setup({ clientSecret: "" });
    await ctx.i.onReady();
    expect(ctx.auths).toHaveLength(1);
    expect(ctx.i.log.warn).not.toHaveBeenCalled();
  });

  it("trims the client id and warns — without stopping — when it does not look like one", async () => {
    const ctx = setup({ clientID: `  ${CLIENT_ID}\n` });
    await ctx.i.onReady();
    expect(ctx.i.log.warn).not.toHaveBeenCalled();

    const odd = setup({ clientID: "my-app" });
    await odd.i.onReady();
    expect(odd.i.log.warn).toHaveBeenCalledWith(
      "The Client ID does not look like one of Home Connect (64 hexadecimal characters, this one has 6 characters) — copy it again from the developer portal.",
    );
    // Home Connect decides — the sign-in still starts and says so if the id is unknown.
    expect(odd.auths).toHaveLength(1);
  });

  it("says nothing is known yet about a sign-in problem at start", async () => {
    const ctx = setup();
    ctx.i.states.set("auth.lastError", { val: "unauthorized_client: Invalid client id", ack: true });
    await ctx.i.onReady();
    expect(ctx.i.states.get("auth.lastError")).toEqual({ val: "Unknown", ack: true });
    await (ctx.auths[0].port.setProblem as (text: string) => Promise<void>)(
      "invalid_client: client secret validation failed",
    );
    expect(ctx.i.states.get("auth.lastError")).toEqual({
      val: "invalid_client: client secret validation failed",
      ack: true,
    });
  });

  it("reports a failing start-up instead of dying on an unhandled rejection", async () => {
    const ctx = setup();
    (ctx.i as unknown as { setStateChangedAsync: ReturnType<typeof vi.fn> }).setStateChangedAsync.mockRejectedValueOnce(
      new Error("states db down"),
    );
    await expect(ctx.i.onReady()).resolves.toBeUndefined();
    expect(ctx.i.log.error).toHaveBeenCalledWith("Start failed: states db down");
    expect(ctx.i.terminate).toHaveBeenCalledWith("states db down", 6);
  });
});

// The login is a secret the adapter creates: a file in the instance's data folder, never a datapoint (fleet standard,
// Werkbank round 173 R173-13). Up to 2.0.0-alpha it stood in auth.session — it moves once.
describe("Homeconnect stored login", () => {
  let loginFile = "";
  beforeEach(async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    dataFolder.path = mkdtempSync(join(tmpdir(), "hc-main-login-"));
    loginFile = join(dataFolder.path, "login.json");
  });
  afterEach(async () => {
    const { rmSync } = await import("node:fs");
    rmSync(dataFolder.path, { recursive: true, force: true });
    dataFolder.path = "";
  });
  const stored = async (): Promise<unknown> => {
    const { existsSync, readFileSync } = await import("node:fs");
    return existsSync(loginFile)
      ? (JSON.parse(readFileSync(loginFile, "utf8")) as { session: unknown }).session
      : undefined;
  };
  const keep = async (session: string): Promise<void> => {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(loginFile, JSON.stringify({ session }));
  };
  /**
   * The manifest object of the datapoint that held the login up to 2.0.0-alpha.
   *
   * @param ctx the test context
   * @param val the value it holds, if any
   */
  const sessionObject = (ctx: Ctx, val?: unknown): void => {
    ctx.i.objects.set("auth.session", {
      type: "state",
      common: { type: "string", read: true, write: false },
      native: {},
    });
    if (val !== undefined) {
      ctx.i.states.set("auth.session", { val, ack: true });
    }
  };

  it("ends the start when its data folder cannot be used — one error line, exit code 6 (start-failure standard)", async () => {
    const { writeFileSync } = await import("node:fs");
    const base = dataFolder.path;
    // A file where the folder's parent should be: no folder and no file can be made below it, for root as well.
    writeFileSync(join(base, "blocker"), "");
    dataFolder.path = join(base, "blocker", "homeconnect.0");
    try {
      const ctx = setup();
      await ctx.i.onReady();
      expect(ctx.i.log.error).toHaveBeenCalledTimes(1);
      expect(ctx.i.log.error.mock.calls[0][0]).toMatch(/^Start failed: the instance's data folder cannot be used: /);
      expect(ctx.i.terminate).toHaveBeenCalledWith(
        expect.stringMatching(/^the instance's data folder cannot be used: /),
        6,
      );
      expect(ctx.auths).toHaveLength(0);
    } finally {
      dataFolder.path = base;
    }
  });

  // Mode 000 stops neither root nor Windows — there the folder stays usable, and the test has nothing to judge.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "ends the start when its data folder exists but can be neither read nor written",
    async () => {
      const { chmodSync } = await import("node:fs");
      chmodSync(dataFolder.path, 0o000);
      try {
        const ctx = setup();
        await ctx.i.onReady();
        expect(ctx.i.log.error).toHaveBeenCalledTimes(1);
        expect(ctx.i.terminate).toHaveBeenCalledWith(
          expect.stringMatching(/^the instance's data folder cannot be used: EACCES/),
          6,
        );
        expect(ctx.auths).toHaveLength(0);
      } finally {
        chmodSync(dataFolder.path, 0o700);
      }
    },
  );

  it("stores the token encrypted in its data folder, never in a datapoint and never as readable JSON", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.saveToken({ accessToken: "AT", refreshToken: "RT", accessExpires: 1, scope: "" } as never);

    const session = (await stored()) as string;
    // The refresh token is a long-lived credential to the user's appliances.
    expect(session).not.toContain("RT");
    expect(session).toBe(ctx.i.encrypt('{"accessToken":"AT","refreshToken":"RT","accessExpires":1,"scope":""}'));
    expect(ctx.i.states.has("auth.session")).toBe(false);
  });

  it("reads back its own encrypted token", async () => {
    const ctx = setup();
    await keep(ctx.i.encrypt(JSON.stringify({ accessToken: "AT", refreshToken: "SECRET" })));
    await ctx.i.onReady();
    await expect(ctx.auths[0].port.loadRefreshToken()).resolves.toBe("SECRET");
  });

  it("forgets the stored login when the controller asks", async () => {
    const ctx = setup();
    await keep("enc:abc");
    await ctx.i.onReady();
    await (ctx.auths[0].port.clearStoredLogin as () => Promise<void>)();
    expect(await stored()).toBeUndefined();
    await expect(ctx.auths[0].port.loadRefreshToken()).resolves.toBeUndefined();
  });

  it("moves the login out of auth.session into its file once, and deletes the datapoint", async () => {
    const ctx = setup();
    const session = ctx.i.encrypt(JSON.stringify({ accessToken: "AT", refreshToken: "HELD" }));
    sessionObject(ctx, session);
    await ctx.i.onReady();
    expect(await stored()).toBe(session);
    expect(ctx.i.delObjectAsync).toHaveBeenCalledWith("auth.session", { recursive: false });
    expect(ctx.i.objects.has("auth.session")).toBe(false);
    ctx.i.getStateAsync.mockClear();
    await expect(ctx.auths[0].port.loadRefreshToken()).resolves.toBe("HELD");
    // from the start-up read, never one by one from the database
    const reads = ctx.i.getStateAsync.mock.calls as unknown[][];
    expect(reads.filter(([id]) => String(id).endsWith("auth.session"))).toEqual([]);
  });

  it("reads a read-only state from the start-up read and a writable one from the database", async () => {
    const ctx = setup();
    for (const [id, write] of [
      ["wm-1.status.doorState", false],
      ["wm-1.settings.childLock", true],
    ] as const) {
      ctx.i.objects.set(id, { type: "state", common: { name: id, type: "boolean", read: true, write }, native: {} });
      ctx.i.states.set(id, { val: true, ack: true });
    }
    await ctx.i.onReady();
    const read = ctx.syncs[0].port.getState as (id: string) => Promise<{ val: unknown } | null>;
    ctx.i.getStateAsync.mockClear();
    expect((await read("wm-1.status.doorState"))?.val).toBe(true);
    expect(ctx.i.getStateAsync).not.toHaveBeenCalled();
    expect((await read("wm-1.settings.childLock"))?.val).toBe(true);
    expect(ctx.i.getStateAsync.mock.calls).toEqual([["wm-1.settings.childLock"]]);
  });

  it("moves the previous adapter's cleartext login encrypted", async () => {
    const ctx = setup();
    // The old generation stored plain JSON. Without this path every existing user has to sign in again after updating.
    sessionObject(ctx, JSON.stringify({ refresh_token: "LEGACY" }));
    await ctx.i.onReady();
    expect(await stored()).toBe(ctx.i.encrypt(JSON.stringify({ refresh_token: "LEGACY" })));
    await expect(ctx.auths[0].port.loadRefreshToken()).resolves.toBe("LEGACY");
  });

  it("keeps a login file that is already there over the datapoint, and still deletes the datapoint", async () => {
    const ctx = setup();
    const newer = ctx.i.encrypt(JSON.stringify({ refreshToken: "NEWER" }));
    await keep(newer);
    sessionObject(ctx, ctx.i.encrypt(JSON.stringify({ refreshToken: "OLDER" })));
    await ctx.i.onReady();
    expect(await stored()).toBe(newer);
    expect(ctx.i.objects.has("auth.session")).toBe(false);
    await expect(ctx.auths[0].port.loadRefreshToken()).resolves.toBe("NEWER");
  });

  it("deletes an empty auth.session without writing a file", async () => {
    const ctx = setup();
    sessionObject(ctx);
    await ctx.i.onReady();
    expect(await stored()).toBeUndefined();
    expect(ctx.i.objects.has("auth.session")).toBe(false);
  });

  it("keeps the datapoint and this run's login when the file cannot be written", async () => {
    const ctx = setup();
    const { rmSync } = await import("node:fs");
    rmSync(dataFolder.path, { recursive: true, force: true });
    dataFolder.path = "";
    sessionObject(ctx, ctx.i.encrypt(JSON.stringify({ refreshToken: "KEPT" })));
    await ctx.i.onReady();
    expect(ctx.i.delObjectAsync).not.toHaveBeenCalledWith("auth.session");
    expect(ctx.i.log.warn).toHaveBeenCalledWith(
      expect.stringContaining("Could not move the stored Home Connect login into the instance's data folder"),
    );
    await expect(ctx.auths[0].port.loadRefreshToken()).resolves.toBe("KEPT");
    // a token that cannot be stored is reported by the controller, never lost in silence
    await expect(
      ctx.auths[0].port.saveToken({ accessToken: "A", refreshToken: "R", accessExpires: 1, scope: "" } as never),
    ).rejects.toThrow("data folder");
    // a reset forgets the unmoved login too, so the next start does not move it back
    await (ctx.auths[0].port.clearStoredLogin as () => Promise<void>)();
    expect(ctx.i.states.get("auth.session")).toEqual({ val: "", ack: true });
    await expect(ctx.auths[0].port.loadRefreshToken()).resolves.toBeUndefined();
  });

  it("says nothing of its files while the instance has no data folder", async () => {
    const { rmSync } = await import("node:fs");
    rmSync(dataFolder.path, { recursive: true, force: true });
    dataFolder.path = "";
    const ctx = setup();
    await ctx.i.onReady();
    await expect(ctx.auths[0].port.loadRefreshToken()).resolves.toBeUndefined();
    await new Promise<void>(resolve => ctx.i.onUnload(resolve));
    expect(ctx.i.log.warn).not.toHaveBeenCalled();
    expect(ctx.i.log.debug.mock.calls.filter(([m]) => /request budget|login file/.test(String(m)))).toEqual([]);
  });

  it("signs in with the previous adapter's cleartext login although it cannot be moved into the file", async () => {
    const { rmSync } = await import("node:fs");
    rmSync(dataFolder.path, { recursive: true, force: true });
    dataFolder.path = "";
    const ctx = setup();
    sessionObject(ctx, JSON.stringify({ refresh_token: "LEGACY" }));
    await ctx.i.onReady();
    await expect(ctx.auths[0].port.loadRefreshToken()).resolves.toBe("LEGACY");
  });

  it("reports no login for a missing, empty or undecryptable file", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const load = ctx.auths[0].port.loadRefreshToken as () => Promise<string | undefined>;

    await expect(load()).resolves.toBeUndefined();
    await keep("");
    await expect(load()).resolves.toBeUndefined();
    // A login written with a different instance secret: decrypt throws, and an
    // escaping throw here would abort onReady before the device flow could run.
    await keep("gAAAAA-not-ours");
    await expect(load()).resolves.toBeUndefined();
    // Unreadable is not absent: the user learns why a sign-in is asked for again.
    expect(ctx.i.log.warn).toHaveBeenCalledWith(
      "The stored Home Connect login cannot be read on this system (it was saved by another ioBroker installation) — a new sign-in is required.",
    );
  });

  it("sets a login file that is no JSON aside — kept for a look, never overwritten by the next sign-in", async () => {
    const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
    writeFileSync(loginFile, "{half a fil");
    const ctx = setup();
    await ctx.i.onReady();
    await expect(ctx.auths[0].port.loadRefreshToken()).resolves.toBeUndefined();
    expect(existsSync(loginFile)).toBe(false);
    expect(readFileSync(join(dataFolder.path, "login.unreadable.json"), "utf8")).toBe("{half a fil");
    expect(ctx.i.log.warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /^The stored Home Connect login could not be read \(no JSON: .+\) — the file was kept as login\.unreadable\.json; a new sign-in is required\.$/,
      ),
    );
    await ctx.auths[0].port.saveToken({ accessToken: "A", refreshToken: "R", accessExpires: 1, scope: "" } as never);
    expect(readFileSync(join(dataFolder.path, "login.unreadable.json"), "utf8")).toBe("{half a fil");
  });
});

describe("Homeconnect sign-in wiring", () => {
  it("runs migrations and priming at start, then syncs, subscribes and opens the stream once signed in", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();

    // Device trees move to the current id rule first, then renamed states
    // WITHIN a device — both BEFORE priming (the maps must only ever see current
    // ids), and priming BEFORE the REST sync: it fills the maps the write path
    // needs for an appliance that is offline right now.
    expect(ctx.syncs[0].migrateDeviceIds).toHaveBeenCalled();
    expect(ctx.syncs[0].migrateDeviceIds.mock.invocationCallOrder[0]).toBeLessThan(
      ctx.syncs[0].migrateRenamedStates.mock.invocationCallOrder[0],
    );
    expect(ctx.syncs[0].migrateRenamedStates).toHaveBeenCalled();
    expect(ctx.syncs[0].migrateRenamedStates.mock.invocationCallOrder[0]).toBeLessThan(
      ctx.syncs[0].primeFromObjects.mock.invocationCallOrder[0],
    );
    // The numbered history moves to named runs before priming too (decision 48).
    expect(ctx.syncs[0].migrateHistoryRuns).toHaveBeenCalledTimes(1);
    expect(ctx.syncs[0].migrateHistoryRuns.mock.invocationCallOrder[0]).toBeLessThan(
      ctx.syncs[0].primeFromObjects.mock.invocationCallOrder[0],
    );
    expect(ctx.syncs[0].primeFromObjects).toHaveBeenCalled();
    expect(ctx.syncs[0].primeFromObjects.mock.invocationCallOrder[0]).toBeLessThan(
      ctx.syncs[0].syncAppliances.mock.invocationCallOrder[0],
    );
    expect(ctx.i.subscribed).toEqual(["*"]);
    expect(ctx.streams[0].start).toHaveBeenCalledTimes(1);
  });

  it("stamps every appliance unreachable before the first cloud call", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    const sync = ctx.syncs[0];

    // The appliance list can fail to arrive (expired token, no internet). Without
    // the stamp nothing would ever correct the previous run's "reachable" and the
    // whole tree would sit there green while the adapter knows nothing.
    expect(sync.markAllUnreachable).toHaveBeenCalledTimes(1);
    expect(sync.markAllUnreachable.mock.invocationCallOrder[0]).toBeLessThan(
      sync.syncAppliances.mock.invocationCallOrder[0],
    );
  });

  it("opens the event stream right after the appliance list, before the appliances are read", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const openAtList: number[] = [];
    ctx.syncs[0].syncAppliances.mockImplementation((onList?: () => void) => {
      onList?.();
      // The appliances are read after this point: the stream must already be on its way.
      openAtList.push(ctx.streams[0]?.start.mock.calls.length ?? 0);
      return Promise.resolve(true);
    });
    await ctx.auths[0].port.onSignedIn();
    expect(openAtList).toEqual([1]);
    expect(ctx.streams).toHaveLength(1);
    expect(ctx.streams[0].start).toHaveBeenCalledTimes(1);
    expect(ctx.i.subscribed).toEqual(["*"]);
  });

  it("opens exactly one event stream, however often the sign-in completes", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    await ctx.auths[0].port.onSignedIn();
    // A second stream doubles every event and survives onUnload, which only ever
    // sees the newest one.
    expect(ctx.streams).toHaveLength(1);
  });

  it("publishes the verification URL and raises a notification for the user", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await (ctx.auths[0].port.setVerificationUrl as (u: string) => Promise<void>)("https://verify?code=1234");
    expect(ctx.i.states.get("auth.verificationUrl")).toEqual({ val: "https://verify?code=1234", ack: true });

    (ctx.auths[0].port.notify as (m: string) => void)("please sign in");
    expect(ctx.i.registerNotification).toHaveBeenCalledWith("homeconnect", "userActionRequired", "please sign in");
  });

  it("writes the verification URL only when it changes — a start with a stored login clears an empty one", async () => {
    const ctx = setup();
    ctx.i.states.set("auth.verificationUrl", { val: "", ack: true });
    await ctx.i.onReady();
    const publish = ctx.auths[0].port.setVerificationUrl as (u: string) => Promise<void>;
    ctx.i.setState.mockClear();
    await publish("");
    await publish("https://verify?code=1234");
    await publish("https://verify?code=1234");
    await publish("");
    expect(ctx.i.setState.mock.calls.map(([id, state]) => [id, state])).toEqual([
      ["auth.verificationUrl", { val: "https://verify?code=1234", ack: true }],
      ["auth.verificationUrl", { val: "", ack: true }],
    ]);
  });

  it("survives a js-controller without the notification subsystem", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    ctx.i.registerNotification.mockRejectedValue(new Error("no such scope"));
    // notifyUser is fire-and-forget from a sync caller: an unhandled rejection
    // here takes the whole adapter down over a cosmetic notification.
    expect(() => ctx.i.notifyUser("hi")).not.toThrow();
    await settle();
    await settle();
    expect(ctx.i.log.debug).toHaveBeenCalledWith("Could not raise notification: no such scope");
    expect(ctx.i.log.error).not.toHaveBeenCalled();
  });

  it("routes stream events into the sync and reflects the connection state", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    const deps = ctx.streams[0].deps;

    (deps.onEvent as (e: unknown) => void)({ event: "STATUS", data: "{}", id: "" });
    expect(ctx.syncs[0].handleStreamEvent).toHaveBeenCalledWith({ event: "STATUS", data: "{}", id: "" });

    // Signed in (the auth port says so) AND the stream is up → connected.
    await (ctx.auths[0].port.setConnected as (c: boolean) => Promise<void>)(true);
    (deps.onConnected as (c: boolean) => void)(true);
    await settle();
    expect(ctx.i.states.get("info.connection")).toEqual({ val: true, ack: true });
    (deps.onConnected as (c: boolean) => void)(false);
    await settle();
    expect(ctx.i.states.get("info.connection")).toEqual({ val: false, ack: true });
  });

  it("tells the appliances of every sign of life, and of none when the connection only changes", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    const deps = ctx.streams[0].deps;
    const onConnected = deps.onConnected as (c: boolean) => void;
    onConnected(true);
    onConnected(false);
    onConnected(true);
    expect(ctx.syncs[0].noteTraffic).not.toHaveBeenCalled();
    deps.onTraffic();
    expect(ctx.syncs[0].noteTraffic).toHaveBeenCalledTimes(1);
  });

  it("info.connection has one owner: a token refresh cannot turn a dead stream green", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    const deps = ctx.streams[0].deps;
    const setConnected = ctx.auths[0].port.setConnected as (c: boolean) => Promise<void>;

    await setConnected(true);
    (deps.onConnected as (c: boolean) => void)(true);
    await settle();
    (deps.onConnected as (c: boolean) => void)(false);
    await settle();
    expect(ctx.i.states.get("info.connection")).toEqual({ val: false, ack: true });

    // A routine token refresh reports "signed in" again. With two writers this
    // flipped the flag green while no value could arrive, until the next failed
    // reconnect flipped it back — a flicker every refresh.
    await setConnected(true);
    expect(ctx.i.states.get("info.connection")).toEqual({ val: false, ack: true });

    // The stream alone is not enough either: without a usable token it is dead.
    await setConnected(false);
    (deps.onConnected as (c: boolean) => void)(true);
    await settle();
    expect(ctx.i.states.get("info.connection")).toEqual({ val: false, ack: true });
  });

  it("lets a rejected stream token trigger a refresh", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    ctx.auths[0].refreshNow.mockResolvedValue(true);
    const onUnauthorized = ctx.streams[0].deps.onUnauthorized as () => Promise<boolean>;
    // A token the stream endpoint rejects would otherwise stay in use until the
    // periodic check notices the expiry — up to a day without live updates.
    await expect(onUnauthorized()).resolves.toBe(true);
    expect(ctx.auths[0].refreshNow).toHaveBeenCalledTimes(1);
  });

  it("gives the stream the CURRENT token, not the one from start-up", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    ctx.auths[0].accessToken = "REFRESHED";
    // A captured token would make every reconnect after the first refresh fail
    // with 401 until the adapter is restarted.
    expect((ctx.streams[0].deps.getAccessToken as () => string | undefined)()).toBe("REFRESHED");
  });
});

describe("Homeconnect REST reads", () => {
  it("sends the token and the system language, and unwraps the data", async () => {
    const ctx = setup();
    // The system language comes from system.config — `this.language` stays empty
    // for an adapter without `useFormatDate` (js-controller 7.2.2).
    ctx.i.foreign.set("system.config", { common: { language: "de" } });
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValue(okResult({ status: [] }));

    await expect(ctx.i.apiGet("/api/x")).resolves.toEqual({ status: [] });
    expect(httpMock.getJson).toHaveBeenCalledWith("https://api.home-connect.com", "/api/x", "AT", "de-DE");
  });

  it("hands the system language to the appliance sync — the language of every value label", async () => {
    const ctx = setup();
    ctx.i.foreign.set("system.config", { common: { language: "de" } });
    await ctx.i.onReady();
    expect((ctx.syncs[0].port as unknown as { language?: string }).language).toBe("de");
    const none = setup();
    await none.i.onReady();
    expect((none.syncs[0].port as unknown as { language?: string }).language).toBeUndefined();
  });

  it("asks the API to decide the language when the system language is unmapped", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    expect(ctx.i.acceptLanguage()).toBeUndefined();
    const other = setup();
    other.i.foreign.set("system.config", { common: { language: "kl" } });
    await other.i.onReady();
    expect(other.i.acceptLanguage()).toBeUndefined();
    const zh = setup();
    zh.i.foreign.set("system.config", { common: { language: "zh-cn" } });
    await zh.i.onReady();
    expect(zh.i.acceptLanguage()).toBe("zh-CN");
  });

  it("does not call the API while there is no token", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    ctx.auths[0].accessToken = undefined;
    await expect(ctx.i.apiGet("/api/x")).resolves.toBeUndefined();
    expect(httpMock.getJson).not.toHaveBeenCalled();
  });

  it("refreshes once on a 401 and repeats the call with the fresh token", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValueOnce(failResult(401)).mockResolvedValueOnce(okResult({ ok: 1 }));
    ctx.auths[0].refreshNow.mockImplementation(() => {
      ctx.auths[0].accessToken = "FRESH";
      return Promise.resolve(true);
    });

    await expect(ctx.i.apiGet("/api/x")).resolves.toEqual({ ok: 1 });
    expect(httpMock.getJson).toHaveBeenCalledTimes(2);
    expect(httpMock.getJson.mock.calls[1][2]).toBe("FRESH");
  });

  it("gives up after one 401 retry instead of looping", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValue(failResult(401));
    ctx.auths[0].refreshNow.mockResolvedValue(true);
    // Without the single-shot retry a permanently rejected token produces an
    // endless refresh/call loop against a rate-limited API.
    await expect(ctx.i.apiGet("/api/x")).resolves.toBeUndefined();
    expect(httpMock.getJson).toHaveBeenCalledTimes(2);
  });

  it("does not repeat the call when the refresh itself failed", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValue(failResult(401));
    ctx.auths[0].refreshNow.mockResolvedValue(false);
    await expect(ctx.i.apiGet("/api/x")).resolves.toBeUndefined();
    expect(httpMock.getJson).toHaveBeenCalledTimes(1);
  });
});

describe("Homeconnect rate limiting", () => {
  const NOW = 1_700_000_000_000;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());
  /**
   * apiGet under fake timers: let the 100 ms request spacing elapse.
   *
   * @param ctx the adapter under test
   * @param path the endpoint path
   * @returns what apiGet resolves to
   */
  const get = async (ctx: Ctx, path: string): Promise<unknown> => {
    const pending = ctx.i.apiGet(path);
    await vi.advanceTimersByTimeAsync(100);
    return pending;
  };

  it("holds every request to 50 per minute and says once that the first read is spread out", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockClear();
    httpMock.getJson.mockResolvedValue(okResult());
    const all = Array.from({ length: 52 }, (_, n) => ctx.i.apiGet(`/api/r${n}`));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(httpMock.getJson).toHaveBeenCalledTimes(50);
    // The 51st waits until the first is a minute old — not only 100 ms.
    await vi.advanceTimersByTimeAsync(55_000 - 1);
    expect(httpMock.getJson).toHaveBeenCalledTimes(50);
    await vi.advanceTimersByTimeAsync(1);
    expect(httpMock.getJson).toHaveBeenCalledTimes(51);
    await vi.advanceTimersByTimeAsync(100);
    expect(httpMock.getJson).toHaveBeenCalledTimes(52);
    await Promise.all(all);
    const said = ctx.i.log.info.mock.calls.filter(([m]) => String(m).includes("allows 50 requests per minute"));
    expect(said).toHaveLength(1);
  });

  it("counts a sign-in request against the minute and lets it go before the waiting reads", async () => {
    const ctx = setup();
    // The sign-in object the adapter builds — its requests are the ones that must take a place.
    let poster: ((p: string, f: Record<string, string>) => Promise<unknown>) | undefined;
    const realMake = ctx.i.makeAuthController as (a: unknown, p: unknown) => unknown;
    ctx.i.makeAuthController = (auth: { post?: unknown }, p: unknown) => {
      poster = (auth as unknown as { post: (p: string, f: Record<string, string>) => Promise<unknown> }).post;
      return realMake(auth, p);
    };
    await ctx.i.onReady();
    httpMock.getJson.mockClear();
    httpMock.postForm.mockClear();
    httpMock.getJson.mockResolvedValue(okResult());
    const reads = Array.from({ length: 52 }, (_, n) => ctx.i.apiGet(`/api/r${n}`));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(httpMock.getJson).toHaveBeenCalledTimes(50);
    expect(poster).toBeDefined();
    const token = poster?.("/security/oauth/token", { grant_type: "refresh_token" });
    await vi.advanceTimersByTimeAsync(10_000);
    // The minute is spent: the token request waits like any other.
    expect(httpMock.postForm).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(45_000);
    // Its place comes first, before the two reads that waited longer.
    expect(httpMock.postForm).toHaveBeenCalledTimes(1);
    expect(httpMock.getJson).toHaveBeenCalledTimes(50);
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all([...reads, token]);
    expect(httpMock.getJson).toHaveBeenCalledTimes(52);
  });

  it("hands the minute it spent to the next process of the instance, which waits for it", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    dataFolder.path = mkdtempSync(join(tmpdir(), "hc-main-budget-"));
    try {
      httpMock.getJson.mockResolvedValue(okResult());
      const first = setup();
      await first.i.onReady();
      httpMock.getJson.mockClear();
      const spent = Array.from({ length: 50 }, (_, n) => first.i.apiGet(`/api/a${n}`));
      await vi.advanceTimersByTimeAsync(5_000);
      await Promise.all(spent);
      expect(httpMock.getJson).toHaveBeenCalledTimes(50);
      await new Promise<void>(resolve => first.i.onUnload(resolve));
      // The host starts the instance again a few seconds later (a changed setting).
      await vi.advanceTimersByTimeAsync(3_000);
      const second = setup();
      await second.i.onReady();
      httpMock.getJson.mockClear();
      const next = second.i.apiGet("/api/b");
      await vi.advanceTimersByTimeAsync(50_000);
      // Home Connect still counts the old process's 50: nothing goes out before the first of them is a minute old.
      expect(httpMock.getJson).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(httpMock.getJson).toHaveBeenCalledTimes(1);
      await next;
    } finally {
      rmSync(dataFolder.path, { recursive: true, force: true });
      dataFolder.path = "";
    }
  });

  it("holds a sign-in request until a rate pause is over, and a 429 of the token endpoint pauses everything", async () => {
    const ctx = setup();
    let poster: ((p: string, f: Record<string, string>) => Promise<unknown>) | undefined;
    const realMake = ctx.i.makeAuthController as (a: unknown, p: unknown) => unknown;
    ctx.i.makeAuthController = (auth: { post?: unknown }, p: unknown) => {
      poster = (auth as unknown as { post: (p: string, f: Record<string, string>) => Promise<unknown> }).post;
      return realMake(auth, p);
    };
    await ctx.i.onReady();
    httpMock.postForm.mockClear();
    httpMock.postForm.mockResolvedValueOnce({ status: 429, ok: false, body: {}, retryAfterMs: 60_000 });
    httpMock.postForm.mockResolvedValue({ status: 200, ok: true, body: {} });
    const refused = poster?.("/security/oauth/token", { grant_type: "refresh_token" });
    await vi.advanceTimersByTimeAsync(200);
    await refused;
    expect(httpMock.postForm).toHaveBeenCalledTimes(1);
    // The token endpoint's own renewal comes back after 30 s — Home Connect blocks the whole minute.
    await vi.advanceTimersByTimeAsync(30_000);
    const retry = poster?.("/security/oauth/token", { grant_type: "refresh_token" });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(httpMock.postForm).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_200);
    expect(httpMock.postForm).toHaveBeenCalledTimes(2);
    await retry;
  });

  it("takes its pace from the declaration as the adapter loaded it — the pacing hook widens it there", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValue(okResult());
    limitsMock.widen = 1000;
    try {
      // Widened ×1000 (test/inventory-pacing-hook.cjs): 60 requests pass at a gap of 1 ms, far inside the minute budget.
      httpMock.getJson.mockClear();
      const wide = Array.from({ length: 60 }, (_, n) => ctx.i.apiGet(`/api/w${n}`));
      await vi.advanceTimersByTimeAsync(100);
      expect(httpMock.getJson).toHaveBeenCalledTimes(60);
      await Promise.all(wide);
      // the 50 of the real declaration mean nothing here: no line says the reads are spread out
      expect(ctx.i.log.info.mock.calls.filter(([m]) => String(m).includes("requests per minute"))).toEqual([]);
    } finally {
      limitsMock.widen = 1;
    }
  });

  it("gives the retry after a 401 a place of its own — it is a request like every other", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    ctx.auths[0].refreshNow.mockImplementation(() => {
      ctx.auths[0].accessToken = "FRESH";
      return Promise.resolve(true);
    });
    await vi.advanceTimersByTimeAsync(1_000);
    httpMock.getJson.mockClear();
    httpMock.getJson.mockResolvedValueOnce(failResult(401)).mockResolvedValueOnce(okResult({ ok: 1 }));
    const read = ctx.i.apiGet("/api/x");
    await vi.advanceTimersByTimeAsync(0);
    expect(httpMock.getJson).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(99);
    expect(httpMock.getJson).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(httpMock.getJson).toHaveBeenCalledTimes(2);
    await expect(read).resolves.toEqual({ ok: 1 });

    ctx.auths[0].accessToken = "OLD";
    await vi.advanceTimersByTimeAsync(1_000);
    httpMock.putJson.mockClear();
    httpMock.putJson.mockResolvedValueOnce(failResult(401)).mockResolvedValueOnce(okResult());
    const write = ctx.i.apiWrite({ method: "PUT", path: "/api/p", body: { key: "k" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(httpMock.putJson).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(99);
    expect(httpMock.putJson).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(httpMock.putJson).toHaveBeenCalledTimes(2);
    await expect(write).resolves.toMatchObject({ ok: true });
  });

  /**
   * Make the first request leave 5 ms after its place was handed out — the work a caller does between the hand-out and
   * the transport call. The fake clock moves inside the caller's step (timers along with it), the way real time does.
   *
   * @param ctx the adapter under test
   * @returns the times the transport was called at
   */
  function leaveFirstLate(ctx: ReturnType<typeof setup>): number[] {
    const callAt: number[] = [];
    httpMock.getJson.mockImplementation(() => {
      callAt.push(Date.now());
      return Promise.resolve(okResult());
    });
    const realLanguage = ctx.i.acceptLanguage.bind(ctx.i);
    let late = true;
    ctx.i.acceptLanguage = () => {
      if (late) {
        late = false;
        vi.advanceTimersByTime(5);
      }
      return realLanguage();
    };
    return callAt;
  }

  it("counts the gap from the moment a request went out, not from the hand-out of its place", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const callAt = leaveFirstLate(ctx);
    const reads = [ctx.i.apiGet("/api/a"), ctx.i.apiGet("/api/b")];
    await vi.advanceTimersByTimeAsync(300);
    await Promise.all(reads);
    expect(callAt).toHaveLength(2);
    expect(callAt[1] - callAt[0]).toBeGreaterThanOrEqual(100);
  });

  it("counts the minute budget from the moment a request went out — the 51st is a full minute after the first", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const callAt = leaveFirstLate(ctx);
    const reads = Array.from({ length: 51 }, (_, n) => ctx.i.apiGet(`/api/m${n}`));
    await vi.advanceTimersByTimeAsync(70_000);
    await Promise.all(reads);
    expect(callAt).toHaveLength(51);
    expect(callAt[50] - callAt[0]).toBeGreaterThanOrEqual(60_000);
  });

  it("puts a user's write before the reads that wait for their place", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const order: string[] = [];
    httpMock.getJson.mockImplementation((_base: string, path: string) => {
      order.push(`GET ${path}`);
      return Promise.resolve(okResult());
    });
    httpMock.putJson.mockImplementation((_base: string, path: string) => {
      order.push(`PUT ${path}`);
      return Promise.resolve(okResult());
    });
    const reads = [1, 2, 3].map(n => ctx.i.apiGet(`/api/r${n}`));
    const write = ctx.i.apiWrite({ method: "PUT", path: "/api/w", body: { key: "X", value: 1 } });
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all([...reads, write]);
    expect(order).toEqual(["GET /api/r1", "PUT /api/w", "GET /api/r2", "GET /api/r3"]);
  });

  it("tells the sync the error budget is used up two short of the declared series of ten, and free after a success", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const left = ctx.syncs[0].port.errorBudgetLeft as () => boolean;
    // answers as http.ts stamps them — a status without its answer stamp would be no answer at all
    httpMock.getJson.mockResolvedValue(failResult(409, { error: "SDK.Error.Refused", answeredAt: Date.now() }));
    for (let n = 0; n < 7; n++) {
      await get(ctx, `/api/f${n}`);
    }
    expect(left()).toBe(true);
    await get(ctx, "/api/f7");
    expect(left()).toBe(false);
    httpMock.getJson.mockResolvedValue({ ...okResult(), answeredAt: Date.now() });
    await get(ctx, "/api/ok");
    expect(left()).toBe(true);
  });

  it("honours the Retry-After the API sent", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValue(failResult(429, { retryAfterMs: 5_000 }));
    await get(ctx, "/api/x");
    httpMock.getJson.mockClear();

    await expect(get(ctx, "/api/y")).resolves.toBeUndefined();
    expect(httpMock.getJson).not.toHaveBeenCalled();

    vi.setSystemTime(NOW + 5_001);
    httpMock.getJson.mockResolvedValue(okResult({ back: true }));
    await expect(get(ctx, "/api/y")).resolves.toEqual({ back: true });
  });

  it("pauses even when the 429 carried no Retry-After", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValue(failResult(429));
    await get(ctx, "/api/x");
    httpMock.getJson.mockClear();

    // Hammering on through a 429 is how an app loses its Home Connect quota for
    // the rest of the day.
    await get(ctx, "/api/y");
    expect(httpMock.getJson).not.toHaveBeenCalled();
    vi.setSystemTime(NOW + 60_001);
    await get(ctx, "/api/y");
    expect(httpMock.getJson).toHaveBeenCalledTimes(1);
  });

  // One block of Home Connect is one line (H-14): it names the limit and the time and covers what happens in it.
  const LIMIT = (name: string, seconds: number): Partial<JsonResult> => ({
    retryAfterMs: seconds * 1000,
    error: "429",
    description: `The rate limit "${name}" was reached. Requests are blocked during the remaining period of ${seconds} seconds.`,
  });
  const BLOCKED =
    "Home Connect blocks requests for 54 s (limit: 50 calls in 1 minute) — the adapter waits and continues by itself; commands in that time are dropped.";
  const warned = (ctx: Ctx): string[] => ctx.i.log.warn.mock.calls.map(c => String(c[0]));

  it("says a block of Home Connect in one line that covers the commands dropped in it", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValue(failResult(429, LIMIT("50 calls in 1 minute", 54)));
    await get(ctx, "/api/x");
    expect(warned(ctx)).toEqual([BLOCKED]);
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("GET /api/x failed"));

    await get(ctx, "/api/y");
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("REST paused"));
    await expect(ctx.i.apiWrite({ method: "PUT", path: "/api/z", body: { key: "k" } })).resolves.toBeUndefined();
    expect(httpMock.putJson).not.toHaveBeenCalled();
    expect(warned(ctx)).toEqual([BLOCKED]);
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("PUT /api/z dropped"));
  });

  it("says a block once when it meets two requests that were on their way together", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const answers: Array<(res: JsonResult) => void> = [];
    httpMock.getJson.mockImplementation(() => new Promise<JsonResult>(resolve => answers.push(resolve)));
    const both = [ctx.i.apiGet("/api/x"), ctx.i.apiGet("/api/homeappliances/HA/status")];
    await vi.advanceTimersByTimeAsync(200);
    expect(answers).toHaveLength(2);
    answers[0](failResult(429, LIMIT("50 calls in 1 minute", 54)));
    answers[1](failResult(429, LIMIT("50 calls in 1 minute", 53)));
    await Promise.all(both);
    expect(warned(ctx)).toEqual([BLOCKED]);
  });

  it("gives another limit a line of its own, and the same one only after Home Connect answered again", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValue(failResult(429, LIMIT("50 calls in 1 minute", 54)));
    await get(ctx, "/api/x");
    vi.setSystemTime(NOW + 60_000);
    // Still the same block: Home Connect refused the first request after the pause as well.
    await get(ctx, "/api/x");
    expect(warned(ctx)).toEqual([BLOCKED]);
    vi.setSystemTime(NOW + 120_000);
    httpMock.getJson.mockResolvedValue(failResult(429, LIMIT("1000 calls in 1 day", 600)));
    await get(ctx, "/api/x");
    expect(warned(ctx)).toHaveLength(2);
    expect(warned(ctx)[1]).toContain("for 10 min (limit: 1000 calls in 1 day)");
    vi.setSystemTime(NOW + 800_000);
    httpMock.getJson.mockResolvedValue(okResult());
    await get(ctx, "/api/x");
    httpMock.getJson.mockResolvedValue(failResult(429, LIMIT("50 calls in 1 minute", 54)));
    await get(ctx, "/api/x");
    expect(warned(ctx)).toHaveLength(3);
    expect(warned(ctx)[2]).toBe(BLOCKED);
  });

  it("an answer that was on its way when the block began does not end it", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const answers: Array<(res: JsonResult) => void> = [];
    httpMock.getJson.mockImplementation(() => new Promise<JsonResult>(resolve => answers.push(resolve)));
    const all = ["/api/a", "/api/b", "/api/c"].map(path => ctx.i.apiGet(path));
    await vi.advanceTimersByTimeAsync(300);
    answers[0](failResult(429, LIMIT("50 calls in 1 minute", 54)));
    await vi.advanceTimersByTimeAsync(0);
    answers[1](okResult());
    await vi.advanceTimersByTimeAsync(0);
    answers[2](failResult(429, LIMIT("50 calls in 1 minute", 54)));
    await Promise.all(all);
    expect(warned(ctx)).toEqual([BLOCKED]);
  });

  it("says how long it waits when the 429 names neither the limit nor the time", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValue(failResult(429));
    await get(ctx, "/api/x");
    expect(warned(ctx)).toEqual([
      "Home Connect blocks requests for 60 s — the adapter waits and continues by itself; commands in that time are dropped.",
    ]);
  });

  // The stream's connect is a request like any other: no call to Home Connect before the pause of a 429 is over.
  const opened = (ctx: Ctx): { place: () => unknown; settled: Promise<void> } => {
    let place: unknown = "waiting";
    const settled = (ctx.streams[0].deps.takeSlot as () => Promise<unknown>)().then(got => {
      place = got;
    });
    return { place: () => place, settled };
  };

  it("opens the event stream only after a pause of Home Connect", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    httpMock.getJson.mockResolvedValue(failResult(429, LIMIT("50 calls in 1 minute", 54)));
    await get(ctx, "/api/x");
    const slot = opened(ctx);
    await vi.advanceTimersByTimeAsync(53_000);
    expect(slot.place()).toBe("waiting");
    await vi.advanceTimersByTimeAsync(1_200);
    expect(slot.place()).toBeDefined();
    expect(slot.place()).not.toBe("waiting");
  });

  it("holds the event stream too when the 429 comes while it stands in the queue", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    httpMock.getJson.mockImplementation(
      () =>
        new Promise<JsonResult>(resolve =>
          setTimeout(() => resolve(failResult(429, LIMIT("50 calls in 1 minute", 54))), 50),
        ),
    );
    const read = ctx.i.apiGet("/api/x");
    const slot = opened(ctx);
    await vi.advanceTimersByTimeAsync(10_000);
    await read;
    expect(slot.place()).toBe("waiting");
    // The place it had goes back: nothing went out with it.
    const host = (
      ctx.i.report as unknown as { reportHost(): { adapterState(): Record<string, unknown> } }
    ).reportHost();
    expect(host.adapterState().requestsLastMinute).toBe(1);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(slot.place()).not.toBe("waiting");
  });

  let connects = 0;
  /** One request of each kind — the event stream's place is its connect. */
  const REQUEST = {
    "a sign-in request": (ctx: Ctx) =>
      (ctx.auths[0].auth as unknown as { post(p: string, f: Record<string, string>): Promise<unknown> }).post(
        "/security/oauth/token",
        { grant_type: "refresh_token" },
      ),
    "the event stream": async (ctx: Ctx) => {
      const place = (await (ctx.streams[0].deps.takeSlot as () => Promise<unknown>)()) as
        { sent(): void; ended(): void } | undefined;
      connects += place ? 1 : 0;
      place?.sent();
      place?.ended();
      return place;
    },
    "a command": (ctx: Ctx) => ctx.i.apiWrite({ method: "PUT", path: "/api/p", body: { key: "k" } }),
    "the connection test": (ctx: Ctx) => ctx.i.checkConnection(),
    "a read": (ctx: Ctx) => ctx.i.apiGet("/api/r"),
    "the report": (ctx: Ctx) =>
      (ctx.i.rest as unknown as { readRaw(path: string): Promise<unknown> }).readRaw("/api/homeappliances/HA/status"),
  };
  /** How many requests went to the transport, the connects of the event stream among them. */
  const wentOut = (): number =>
    [httpMock.getJson, httpMock.putJson, httpMock.deleteJson, httpMock.postForm].reduce(
      (sum, call) => sum + call.mock.calls.length,
      connects,
    );

  // The 429 comes while the request waits for its place: between it and the end of the block nothing goes out.
  it.each([
    ["a sign-in request", 1, { ok: true }],
    ["the event stream", 1, {}],
    ["a command", 0, undefined],
    [
      "the connection test",
      0,
      { error: "Home Connect requests are paused after a rate limit for another 54 s — try again later." },
    ],
    ["a read", 0, undefined],
    ["the report", 0, { status: 0 }],
  ] as const)("sends nothing in a block that begins while %s waits for its place", async (kind, after, result) => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    await vi.advanceTimersByTimeAsync(1_000);
    httpMock.getJson.mockReset();
    httpMock.getJson.mockImplementationOnce(
      () =>
        new Promise<JsonResult>(resolve =>
          setTimeout(() => resolve(failResult(429, LIMIT("50 calls in 1 minute", 54))), 50),
        ),
    );
    httpMock.getJson.mockResolvedValue(okResult());
    httpMock.postForm.mockResolvedValue({ status: 200, ok: true, body: {} });
    const before = wentOut();
    const read = ctx.i.apiGet("/api/x");
    let answer: unknown = "waiting";
    const asked = REQUEST[kind](ctx).then(got => (answer = got));
    await vi.advanceTimersByTimeAsync(53_900);
    await read;
    expect(wentOut()).toBe(before + 1);
    expect(answer === "waiting").toBe(after === 1);
    await vi.advanceTimersByTimeAsync(300);
    await asked;
    expect(wentOut()).toBe(before + 1 + after);
    if (result === undefined) {
      expect(answer).toBeUndefined();
    } else {
      expect(answer).toMatchObject(result);
    }
    expect(warned(ctx)).toEqual([BLOCKED]);
  });

  it("refuses a command at once in a block, though its own limit would hold it longer than the block", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    httpMock.deleteJson.mockResolvedValue(okResult());
    const stop = (): Promise<unknown> =>
      ctx.i.apiWrite({ method: "DELETE", path: "/api/homeappliances/HA/programs/active" });
    const five = Promise.all([1, 2, 3, 4, 5].map(stop));
    await vi.advanceTimersByTimeAsync(1_000);
    await five;
    httpMock.getJson.mockResolvedValue(failResult(429, LIMIT("50 calls in 1 minute", 54)));
    await get(ctx, "/api/x");
    // The stream waits the block out, and with it the queue sleeps until then: 54 s. The sixth stop would fit after 59 s.
    const slot = opened(ctx);
    await vi.advanceTimersByTimeAsync(200);
    httpMock.deleteJson.mockClear();
    let answer: unknown = "waiting";
    void stop().then(got => (answer = got));
    await vi.advanceTimersByTimeAsync(0);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(slot.place()).not.toBe("waiting");
    expect(httpMock.deleteJson).not.toHaveBeenCalled();
  });

  it("blocks from the headers of a 429 of the event stream on, before its body is read", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    await vi.advanceTimersByTimeAsync(1_000);
    const slot = opened(ctx);
    await vi.advanceTimersByTimeAsync(1_000);
    const place = slot.place() as { sent(): void; answered(status: number, retryAfterMs?: number): void };
    place.sent();
    place.answered(429, 54_000);
    httpMock.getJson.mockClear();
    const read = ctx.i.apiGet("/api/x");
    await vi.advanceTimersByTimeAsync(53_000);
    await read;
    expect(httpMock.getJson).not.toHaveBeenCalled();
    // The line follows with the body, which names the limit.
    expect(warned(ctx)).toEqual([]);
  });

  it("opens the event stream once, and only after the block, when a new sign-in comes during it", async () => {
    const ctx = setup();
    ctx.i.makeEventStream = (deps: ConstructorParameters<typeof EventStream>[0]) => new EventStream(deps);
    const connects: number[] = [];
    vi.stubGlobal("fetch", () => {
      connects.push(Date.now());
      return Promise.resolve(
        connects.length === 1
          ? new Response(JSON.stringify({ error: { key: "429", ...LIMIT("50 calls in 1 minute", 54) } }), {
              status: 429,
              headers: { "retry-after": "54" },
            })
          : new Response(new ReadableStream()), // open, and silent
      );
    });
    try {
      await ctx.i.onReady();
      await ctx.auths[0].port.onSignedIn();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(connects).toHaveLength(1);
      await ctx.auths[0].port.onSignedIn();
      await vi.advanceTimersByTimeAsync(20_000);
      await ctx.auths[0].port.onSignedIn();
      await vi.advanceTimersByTimeAsync(32_000);
      expect(connects).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(connects).toHaveLength(2);
      expect(connects[1] - connects[0]).toBeGreaterThanOrEqual(54_000);
      expect(warned(ctx)).toEqual([BLOCKED]);
    } finally {
      await new Promise<void>(resolve => {
        ctx.i.onUnload(resolve);
        void vi.advanceTimersByTimeAsync(1_000);
      });
      vi.unstubAllGlobals();
    }
  });

  it("does not repeat a request after a 401 in a block that began meanwhile", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    ctx.auths[0].refreshNow.mockImplementation(() => {
      ctx.auths[0].accessToken = "FRESH";
      return Promise.resolve(true);
    });
    await vi.advanceTimersByTimeAsync(1_000);
    httpMock.getJson.mockReset();
    httpMock.putJson.mockReset();
    httpMock.putJson.mockResolvedValueOnce(failResult(401)).mockResolvedValue(okResult());
    // The read is still on its way when the command is answered 401, and meets the limit while its repetition waits.
    httpMock.getJson.mockImplementation(
      () =>
        new Promise<JsonResult>(resolve =>
          setTimeout(() => resolve(failResult(429, LIMIT("50 calls in 1 minute", 54))), 150),
        ),
    );
    const read = ctx.i.apiGet("/api/x");
    const write = ctx.i.apiWrite({ method: "PUT", path: "/api/p", body: { key: "k" } });
    await vi.advanceTimersByTimeAsync(53_000);
    await Promise.all([read, write]);
    expect(httpMock.getJson).toHaveBeenCalledTimes(1);
    expect(httpMock.putJson).toHaveBeenCalledTimes(1);
    await expect(write).resolves.toBeUndefined();
    expect(warned(ctx)).toEqual([BLOCKED]);
  });

  it("the stop ends the event stream's wait", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    httpMock.getJson.mockResolvedValue(failResult(429, LIMIT("1000 calls in 1 day", 18_000)));
    await get(ctx, "/api/x");
    const slot = opened(ctx);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(slot.place()).toBe("waiting");
    ctx.i.onUnload(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(slot.place()).toBeUndefined();
  });

  it("warns once per failure category, then drops to debug, and says when it recovers", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValue(failResult(500));
    await get(ctx, "/api/x");
    await get(ctx, "/api/x");
    expect(ctx.i.log.warn.mock.calls.filter(c => String(c[0]).includes("/api/x failed"))).toHaveLength(1);
    expect(ctx.i.log.debug.mock.calls.filter(c => String(c[0]).includes("/api/x failed"))).toHaveLength(1);

    httpMock.getJson.mockResolvedValue(okResult());
    await get(ctx, "/api/x");
    expect(ctx.i.log.info).toHaveBeenCalledWith("GET /api/x succeeded.");

    ctx.i.log.info.mockClear();
    await get(ctx, "/api/x");
    // Only the FIRST success after a failure is news. Announcing every routine
    // read as a recovery makes the info log useless.
    expect(ctx.i.log.info).not.toHaveBeenCalled();
  });

  it("says nothing at info about a call that never failed", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    ctx.i.log.info.mockClear();
    await get(ctx, "/api/fresh");
    expect(ctx.i.log.info).not.toHaveBeenCalled();
  });

  it("keeps an expected appliance answer out of the warnings entirely", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    // An idle appliance HAS no active program — the API ships that as an HTTP
    // error. Every adapter start next to an idle dishwasher used to warn.
    httpMock.getJson.mockResolvedValue(failResult(404, { error: "SDK.Error.NoProgramActive" }));
    await expect(get(ctx, "/api/a/programs/active")).resolves.toBeNull();
    expect(ctx.i.log.warn).not.toHaveBeenCalled();
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("SDK.Error.NoProgramActive"));

    // And it never arms the recovery echo: the next success is routine, not news.
    httpMock.getJson.mockResolvedValue(okResult());
    ctx.i.log.info.mockClear();
    await get(ctx, "/api/a/programs/active");
    expect(ctx.i.log.info).not.toHaveBeenCalled();
  });

  it("tells 'there is none' (null) apart from 'nothing is known' (undefined)", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    // "No program selected/active" is an answer — the caller may write "idle" on
    // it. A busy appliance, a 5xx and a transport failure answer NOTHING: a
    // caller that treated them like "none" wrote an idle program over a running
    // one after a single timeout and disarmed the option gate with it.
    httpMock.getJson.mockResolvedValue(failResult(404, { error: "SDK.Error.NoProgramSelected" }));
    await expect(get(ctx, "/api/a/programs/selected")).resolves.toBeNull();
    httpMock.getJson.mockResolvedValue(failResult(409, { error: "SDK.Error.WrongOperationState" }));
    await expect(get(ctx, "/api/a/programs/available")).resolves.toBeUndefined();
    httpMock.getJson.mockResolvedValue(failResult(503));
    await expect(get(ctx, "/api/a/programs/selected")).resolves.toBeUndefined();
    httpMock.getJson.mockResolvedValue(failResult(0));
    await expect(get(ctx, "/api/a/programs/selected")).resolves.toBeUndefined();
    // The busy answer stays quiet like the idle one; the two failures warn (deduped).
    expect(ctx.i.log.warn.mock.calls.filter(c => String(c[0]).includes("WrongOperationState"))).toHaveLength(0);
  });

  it("counts an appliance answer as the recovery of a failing endpoint kind", async () => {
    // Measured on a live server (2026-09-20 → 2026-09-23): an idle appliance only
    // ever answers "no program" on these two paths, so a failure there was never
    // cleared — the "succeeded again" line came days later, for another appliance,
    // and every failure of the same kind in between was debug-only.
    for (const error of ["SDK.Error.NoProgramActive", "SDK.Error.WrongOperationState"]) {
      const ctx = setup();
      await ctx.i.onReady();
      httpMock.getJson.mockResolvedValue(failResult(503));
      await get(ctx, "/api/homeappliances/A/programs/active");
      httpMock.getJson.mockResolvedValue(failResult(error.endsWith("State") ? 409 : 404, { error }));
      await get(ctx, "/api/homeappliances/A/programs/active");
      expect(ctx.i.log.info).toHaveBeenCalledWith(
        `GET /api/homeappliances/A/programs/active succeeded: ${error} (a normal appliance answer).`,
      );

      // Cleared for real: the next failure of the kind is news again.
      ctx.i.log.warn.mockClear();
      httpMock.getJson.mockResolvedValue(failResult(503));
      await get(ctx, "/api/homeappliances/A/programs/active");
      expect(ctx.i.log.warn).toHaveBeenCalledWith(expect.stringContaining("programs/active failed"));
    }
  });

  it("pins the price of the appliance-free dedup key: one appliance's answer clears another's failure", async () => {
    // Accepted, not accidental: the key is the endpoint KIND (one cloud outage must
    // not warn once per appliance), so an idle appliance's answer proves the kind
    // healthy while another appliance keeps failing on it. That costs one warn plus
    // one recovery line per pass — passes run on CONNECTED, the outage re-read
    // (at most hourly) and the start, a few per day.
    const ctx = setup();
    await ctx.i.onReady();
    for (let pass = 0; pass < 2; pass++) {
      httpMock.getJson.mockResolvedValueOnce(failResult(503));
      await get(ctx, "/api/homeappliances/A/programs/active");
      httpMock.getJson.mockResolvedValueOnce(failResult(404, { error: "SDK.Error.NoProgramActive" }));
      await get(ctx, "/api/homeappliances/B/programs/active");
    }
    expect(ctx.i.log.warn.mock.calls.filter(c => String(c[0]).includes("programs/active failed"))).toHaveLength(2);
    expect(ctx.i.log.info.mock.calls.filter(c => String(c[0]).includes(" succeeded"))).toHaveLength(2);
  });

  it("reads a refused program list (ProgramNotAvailable) as a busy appliance, not a failure", async () => {
    // Measured live (2026-09-16, 2026-09-20): a washer-dryer running a program the
    // API does not know refuses the LIST with this key — the swagger names it only
    // for the single-program path.
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValue(failResult(409, { error: "SDK.Error.ProgramNotAvailable" }));
    await expect(get(ctx, "/api/homeappliances/A/programs/available")).resolves.toBeUndefined();
    expect(ctx.i.log.warn).not.toHaveBeenCalled();
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("SDK.Error.ProgramNotAvailable"));
  });

  it("reads a program the API does not describe as an answer and reports it to the sync", async () => {
    // A program chosen at the dial that the API does not offer — a permanent
    // property of the appliance, nothing the user can fix (measured live
    // 2026-09-16 → 2026-09-22: one warning per selection spell).
    const ctx = setup();
    await ctx.i.onReady();
    const path = "/api/homeappliances/A/programs/available/P.Auto30";
    httpMock.getJson.mockResolvedValue(failResult(503));
    await get(ctx, "/api/homeappliances/A/programs/available/P.Other");
    ctx.i.log.warn.mockClear();
    httpMock.getJson.mockResolvedValue(failResult(400, { error: "SDK.Error.UnsupportedProgram" }));
    await expect(get(ctx, path)).resolves.toBeUndefined();
    expect(ctx.i.log.warn).not.toHaveBeenCalled();
    // The answer proves the endpoint kind healthy — one line, with the answer in it.
    expect(ctx.i.log.info).toHaveBeenCalledWith(
      `GET ${path} succeeded: SDK.Error.UnsupportedProgram (a normal appliance answer).`,
    );
    expect(ctx.syncs[0].noteUnsupportedProgram).toHaveBeenCalledWith(path);
  });

  it("reads 'connection still initializing' as a state: debug, reported to the sync, dedup untouched", async () => {
    // Measured live (2026-09-18/20/23): an appliance just switched on answered six
    // reads in a row with this — six warnings and five "succeeded again" lines per
    // power-on, a third of the whole log.
    const ctx = setup();
    await ctx.i.onReady();
    const path = "/api/homeappliances/A/status";
    httpMock.getJson.mockResolvedValue(failResult(503));
    await get(ctx, path);
    ctx.i.log.warn.mockClear();
    httpMock.getJson.mockResolvedValue(
      failResult(409, { error: "SDK.Error.HomeAppliance.Connection.Initialization.Failed" }),
    );
    await expect(get(ctx, path)).resolves.toBeUndefined();
    expect(ctx.i.log.warn).not.toHaveBeenCalled();
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("Initialization.Failed"));
    expect(ctx.syncs[0].noteNotReady).toHaveBeenCalledWith(path);
    // Neither a failure nor a proof the endpoint works: the earlier 503 is still
    // the open failure, and the next real success reports its recovery.
    expect(ctx.i.log.info).not.toHaveBeenCalledWith(`GET ${path} succeeded.`);
    httpMock.getJson.mockResolvedValue(okResult());
    await get(ctx, path);
    expect(ctx.i.log.info).toHaveBeenCalledWith(`GET ${path} succeeded.`);
  });
});

describe("Homeconnect request budget counted to the answer (tooling round 170)", () => {
  const NOW = 1_700_000_000_000;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  /** One call as the network hook stamps it: when it went out, and when its answer reached the adapter. */
  interface Call {
    t: number;
    answered?: number;
  }

  /**
   * The judge of the fleet's limit suite (test/inventory.js, tooling round 170): a call holds its place in a window
   * until `seconds · 1000` after its answer — a call without one from its send —, and each call finds the places of
   * the calls before it that still hold.
   *
   * @param calls the calls in the order they went out
   * @param seconds the window
   * @returns the most places held at any call, the call's own included
   */
  const mostHeld = (calls: readonly Call[], seconds: number): number => {
    let most = 0;
    for (let j = 0; j < calls.length; j++) {
      const held = 1 + calls.slice(0, j).filter(i => calls[j].t - (i.answered ?? i.t) < seconds * 1000).length;
      most = Math.max(most, held);
    }
    return most;
  };

  /**
   * The transport answers every read `ms` after it went out — the counted installations of the limit suite hand every
   * answer over 20 ms late — and stamps the answer like http.ts does.
   *
   * @param ms from the send to the answer, per call (by its index)
   * @returns the calls as they go out
   */
  const answerAfter = (ms: (n: number) => number): Call[] => {
    const calls: Call[] = [];
    httpMock.getJson.mockImplementation(() => {
      const call: Call = { t: Date.now() };
      const wait = ms(calls.length);
      calls.push(call);
      return new Promise<JsonResult>(resolve =>
        globalThis.setTimeout(() => {
          call.answered = Date.now();
          resolve({ ...okResult(), answeredAt: call.answered });
        }, wait),
      );
    });
    return calls;
  };

  /**
   * The transport holds every read until the test answers it.
   *
   * @returns the calls and their answers
   */
  const answerByHand = (): { calls: Call[]; answer: Array<(res: JsonResult) => void> } => {
    const calls: Call[] = [];
    const answer: Array<(res: JsonResult) => void> = [];
    httpMock.getJson.mockImplementation(() => {
      calls.push({ t: Date.now() });
      return new Promise<JsonResult>(resolve => answer.push(resolve));
    });
    return { calls, answer };
  };

  it("holds the second to ten calls when every answer comes 20 ms after its send", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const calls = answerAfter(() => 20);
    const reads = Array.from({ length: 12 }, (_, n) => ctx.i.apiGet(`/api/s${n}`));
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all(reads);
    expect(calls).toHaveLength(12);
    // A gap of 100 ms from each send held 11 places at the 11th call: the first answer came 20 ms after its send.
    expect(mostHeld(calls, 1)).toBeLessThanOrEqual(10);
  });

  it("holds the second to ten calls when the answers take longer than the gap", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const calls = answerAfter(() => 500);
    const reads = Array.from({ length: 15 }, (_, n) => ctx.i.apiGet(`/api/l${n}`));
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all(reads);
    expect(calls).toHaveLength(15);
    expect(mostHeld(calls, 1)).toBeLessThanOrEqual(10);
    // the 11th waits for a second after the first answer
    expect(calls[10].t - (calls[0].answered ?? 0)).toBeGreaterThanOrEqual(1_000);
  });

  it("counts the 51st call of a minute from the first call's answer, not from its send", async () => {
    // The tester's report (2.0.0-alpha.0): the list call's answer came at most 68 ms after its send, the next call
    // went out a minute after the send and drew 429 "50 calls in 1 minute".
    const ctx = setup();
    await ctx.i.onReady();
    const calls = answerAfter(() => 68);
    const reads = Array.from({ length: 51 }, (_, n) => ctx.i.apiGet(`/api/m${n}`));
    await vi.advanceTimersByTimeAsync(70_000);
    await Promise.all(reads);
    expect(calls).toHaveLength(51);
    expect(calls[50].t - (calls[0].answered ?? 0)).toBeGreaterThanOrEqual(60_000);
    expect(mostHeld(calls, 60)).toBeLessThanOrEqual(50);
  });

  it("lets a call that is still on its way hold its place in the minute", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    // the first call hangs for 70 s, every other one is answered at once
    const calls = answerAfter(n => (n === 0 ? 70_000 : 0));
    const reads = Array.from({ length: 51 }, (_, n) => ctx.i.apiGet(`/api/o${n}`));
    await vi.advanceTimersByTimeAsync(75_000);
    await Promise.all(reads);
    expect(calls).toHaveLength(51);
    // a minute after the first call's send it was still open — its place was not free
    expect(calls[50].t - calls[0].t).toBeGreaterThan(60_000);
    expect(mostHeld(calls, 60)).toBeLessThanOrEqual(50);
  });

  it("wakes the queue when an answer comes and holds the next call a second after it", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const { calls, answer } = answerByHand();
    const reads = Array.from({ length: 11 }, (_, n) => ctx.i.apiGet(`/api/w${n}`));
    await vi.advanceTimersByTimeAsync(5_000);
    // ten calls on their way fill the second — nothing frees on its own
    expect(calls).toHaveLength(10);
    const answeredAt = Date.now();
    answer[0]({ ...okResult(), answeredAt });
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toHaveLength(10);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(11);
    expect(calls[10].t - answeredAt).toBe(1_000);
    for (const give of answer) {
      give(okResult());
    }
    await Promise.all(reads);
  });

  it("frees the place of a call without an answer a window after its send — at once when that is past", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const { calls, answer } = answerByHand();
    const reads = Array.from({ length: 11 }, (_, n) => ctx.i.apiGet(`/api/n${n}`));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toHaveLength(10);
    // the first call ends without an answer (a timeout): it counts from its send, five seconds ago
    answer[0](failResult(0));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(11);
    expect(calls[10].t).toBe(NOW + 5_000);
    for (const give of answer) {
      give(okResult());
    }
    await Promise.all(reads);
  });

  it("answers a request waiting for its place at the stop, although the adapter's wait never ends then", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    answerAfter(() => 0);
    const first = ctx.i.apiGet("/api/first");
    await vi.advanceTimersByTimeAsync(0);
    await first;
    // js-controller resolves no `delay` once the stop began (adapter.ts, `_stopInProgress`)
    const delay = (ctx.i as unknown as { delay: ReturnType<typeof vi.fn> }).delay;
    delay.mockImplementation(() => new Promise<void>(() => {}));
    let done = false;
    const waiting = ctx.i.apiGet("/api/second").then(v => ((done = true), v));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    await new Promise<void>(resolve => ctx.i.onUnload(resolve));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
    await expect(waiting).resolves.toBeUndefined();
  });

  it("answers a request waiting for its place when the adapter gives out no timer any more", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    answerAfter(() => 0);
    const first = ctx.i.apiGet("/api/first");
    await vi.advanceTimersByTimeAsync(0);
    await first;
    // js-controller hands out none once the stop began (adapter.ts `setTimeout`, `_stopInProgress`)
    ctx.i.setTimeout.mockImplementation(() => undefined as never);
    let answered: unknown = "waiting";
    void ctx.i.apiGet("/api/second").then(v => (answered = v));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(answered).toBeUndefined();
    expect(httpMock.getJson).toHaveBeenCalledTimes(1);
  });

  describe("across a restart", () => {
    beforeEach(async () => {
      const { mkdtempSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      dataFolder.path = mkdtempSync(join(tmpdir(), "hc-main-held-"));
    });
    afterEach(async () => {
      const { rmSync } = await import("node:fs");
      rmSync(dataFolder.path, { recursive: true, force: true });
      dataFolder.path = "";
    });

    it("hands the next process the minute counted from the answers", async () => {
      const first = setup();
      await first.i.onReady();
      const calls = answerAfter(n => (n < 50 ? 500 : 0));
      const spent = Array.from({ length: 50 }, (_, n) => first.i.apiGet(`/api/a${n}`));
      await vi.advanceTimersByTimeAsync(20_000);
      await Promise.all(spent);
      await new Promise<void>(resolve => first.i.onUnload(resolve));
      await vi.advanceTimersByTimeAsync(3_000);
      const second = setup();
      await second.i.onReady();
      const next = second.i.apiGet("/api/b");
      await vi.advanceTimersByTimeAsync(45_000);
      await next;
      expect(calls).toHaveLength(51);
      // Home Connect counted the old process's first call when it answered, 500 ms after its send.
      expect(calls[50].t - (calls[0].answered ?? 0)).toBe(60_000);
    });

    it("hands its places over as the stop begins — the host may end the process before it reports done", async () => {
      const { readFileSync } = await import("node:fs");
      const ctx = setup();
      await ctx.i.onReady();
      const calls = answerAfter(() => 20);
      const read = ctx.i.apiGet("/api/a");
      await vi.advanceTimersByTimeAsync(100);
      await read;
      ctx.auths[0].settle.mockImplementation(() => new Promise<void>(() => {}));
      let done = false;
      ctx.i.onUnload(() => (done = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(false);
      const kept = JSON.parse(readFileSync(join(dataFolder.path, "request-times.json"), "utf8")) as {
        windows: Record<string, Record<string, unknown>>;
      };
      expect(kept.windows["Home Connect REST API"]["86400"]).toEqual({ account: [calls[0].answered] });
    });

    it("counts a request still on its way at the stop from the stop", async () => {
      const first = setup();
      await first.i.onReady();
      const { calls } = answerByHand();
      // ten reads that are still on their way at the stop
      for (let n = 0; n < 10; n++) {
        void first.i.apiGet(`/api/h${n}`);
      }
      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls).toHaveLength(10);
      const stop = Date.now();
      await new Promise<void>(resolve => first.i.onUnload(resolve));
      // the host starts the instance again at once
      await vi.advanceTimersByTimeAsync(300);
      const second = setup();
      await second.i.onReady();
      const sentAt: number[] = [];
      httpMock.getJson.mockImplementation(() => {
        sentAt.push(Date.now());
        return Promise.resolve(okResult());
      });
      const next = second.i.apiGet("/api/after");
      await vi.advanceTimersByTimeAsync(2_000);
      await next;
      // ten places that were on their way at the stop fill the second after it
      expect(sentAt).toEqual([stop + 1_000]);
    });

    it("hands over a request answered after the stop from its answer, so the next minute stays within 50", async () => {
      // The first call is still on its way at the stop and answered 440 ms after it — the old process still lives
      // then (the token request onUnload waits for, the host's grace after the callback). Every other call is
      // answered 20 ms after its send.
      const calls = answerAfter(n => (n === 0 ? 6_300 : 20));
      const first = setup();
      await first.i.onReady();
      const spent = Array.from({ length: 50 }, (_, n) => first.i.apiGet(`/api/a${n}`));
      await vi.advanceTimersByTimeAsync(5_860);
      expect(calls).toHaveLength(50);
      const stop = Date.now();
      await new Promise<void>(resolve => first.i.onUnload(resolve));
      expect(calls[0].answered).toBeUndefined();
      // the host starts the instance again two seconds later
      await vi.advanceTimersByTimeAsync(2_000);
      await Promise.all(spent);
      expect(calls[0].answered).toBe(stop + 440);
      const second = setup();
      await second.i.onReady();
      const next = Array.from({ length: 50 }, (_, n) => second.i.apiGet(`/api/b${n}`));
      await vi.advanceTimersByTimeAsync(80_000);
      await Promise.all(next);
      expect(calls).toHaveLength(100);
      // Home Connect counts the first call until a minute after its answer: the next process's 50th call waits for it
      expect(mostHeld(calls, 60)).toBeLessThanOrEqual(50);
      expect(calls[99].t - (calls[0].answered ?? 0)).toBe(60_000);
    });

    it("hands over a request still on its way when the stop reports done from that moment", async () => {
      const first = setup();
      await first.i.onReady();
      const { calls } = answerByHand();
      // ten reads that are still on their way when the stop reports done
      for (let n = 0; n < 10; n++) {
        void first.i.apiGet(`/api/d${n}`);
      }
      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls).toHaveLength(10);
      const stop = Date.now();
      // the stop waits a second for a token request before it reports done
      first.auths[0].settle.mockImplementation(
        () => new Promise<void>(resolve => globalThis.setTimeout(resolve, 1_000)),
      );
      let doneAt = 0;
      const done = new Promise<void>(resolve =>
        first.i.onUnload(() => {
          doneAt = Date.now();
          resolve();
        }),
      );
      await vi.advanceTimersByTimeAsync(1_000);
      await done;
      expect(doneAt).toBe(stop + 1_000);
      await vi.advanceTimersByTimeAsync(300);
      const second = setup();
      await second.i.onReady();
      const sentAt: number[] = [];
      httpMock.getJson.mockImplementation(() => {
        sentAt.push(Date.now());
        return Promise.resolve(okResult());
      });
      const next = second.i.apiGet("/api/after");
      await vi.advanceTimersByTimeAsync(2_000);
      await next;
      // still on their way when the stop reported done, they fill the second after that moment
      expect(sentAt).toEqual([doneAt + 1_000]);
    });
  });

  describe("the day's 1000 (krobi 2026-10-07 10:14: the limits are defined in the adapter and kept)", () => {
    const DAY = 86_400_000;
    beforeEach(async () => {
      const { mkdtempSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      dataFolder.path = mkdtempSync(join(tmpdir(), "hc-main-day-"));
    });
    afterEach(async () => {
      const { rmSync } = await import("node:fs");
      rmSync(dataFolder.path, { recursive: true, force: true });
      dataFolder.path = "";
    });

    /**
     * Leave places of the last day in the data folder, as a previous process hands them over: the oldest is a day old
     * `freesInMs` from now, the others spread up to an hour ago — none of them in the last minute.
     *
     * @param count the places
     * @param freesInMs when the oldest place is a day old
     */
    const seedDay = async (count: number, freesInMs: number): Promise<void> => {
      const { writeFileSync } = await import("node:fs");
      const oldest = NOW - DAY + freesInMs;
      const step = Math.floor((NOW - 3_600_000 - oldest) / (count - 1));
      const heldFrom = Array.from({ length: count }, (_, k) => oldest + k * step);
      writeFileSync(join(dataFolder.path, "request-times.json"), JSON.stringify({ heldFrom }));
    };

    /** The hold of a day whose oldest place frees in two minutes, as the log says it (decision H-14). */
    const HOLD_2_MIN =
      "The adapter holds its requests to Home Connect for 2 min (limit: 1000 calls in 1 day) — commands in that time are dropped, reads wait for their place.";

    /**
     * Every warn line of the adapter — not only the ones that name the day: a second line about the same hold is
     * one too many (decision H-14).
     *
     * @param ctx the adapter under test
     * @returns the warnings
     */
    const warnings = (ctx: Ctx): string[] => ctx.i.log.warn.mock.calls.map(([m]) => String(m));

    /**
     * The sign-in transport of the adapter (device code, token poll, refresh).
     *
     * @param ctx the adapter under test
     * @returns a refresh request as the sign-in sends it
     */
    const refresh = (ctx: Ctx): Promise<{ status: number; body: unknown }> =>
      (
        ctx.i.rest as unknown as {
          sendForm(path: string, form: Record<string, string>): Promise<{ status: number; body: unknown }>;
        }
      ).sendForm("/security/oauth/token", { grant_type: "refresh_token" });

    it("takes over the places of the last day at a restart: a read waits until the oldest is a day old, a command is dropped", async () => {
      await seedDay(1000, 120_000);
      const ctx = setup();
      await ctx.i.onReady();
      httpMock.getJson.mockClear();
      const read = ctx.i.apiGet("/api/a");
      await vi.advanceTimersByTimeAsync(0);
      expect(httpMock.getJson).not.toHaveBeenCalled();
      // a user's command in the hold is dropped, never sent later
      await expect(ctx.i.apiWrite({ method: "PUT", path: "/api/p", body: { key: "k" } })).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(120_000 - 1);
      expect(httpMock.getJson).not.toHaveBeenCalled();
      // nothing reads again what a dropped read missed — the read goes out when its place frees
      await vi.advanceTimersByTimeAsync(1);
      expect(httpMock.getJson).toHaveBeenCalledTimes(1);
      await expect(read).resolves.toEqual({ fine: true });
      expect(httpMock.putJson).not.toHaveBeenCalled();
      // one line for the hold, none for the dropped command
      expect(warnings(ctx)).toEqual([HOLD_2_MIN]);
    });

    it("says a spent day once — the hold after the first freed place goes to debug", async () => {
      await seedDay(1000, 120_000);
      const ctx = setup();
      await ctx.i.onReady();
      httpMock.getJson.mockClear();
      const first = ctx.i.apiGet("/api/a");
      await vi.advanceTimersByTimeAsync(120_000);
      await first;
      expect(httpMock.getJson).toHaveBeenCalledTimes(1);
      // the freed place is taken, the day is full again: the next frees with the seed's second place, 82.762 s on
      const second = ctx.i.apiGet("/api/b");
      await vi.advanceTimersByTimeAsync(82_762 - 1);
      expect(httpMock.getJson).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(httpMock.getJson).toHaveBeenCalledTimes(2);
      await second;
      expect(warnings(ctx)).toEqual([HOLD_2_MIN]);
      // that hold too is said once, however often the queue looks at it
      const again = ctx.i.apiGet("/api/c");
      await ctx.i.apiWrite({ method: "PUT", path: "/api/p", body: { key: "k" } });
      await ctx.i.apiWrite({ method: "PUT", path: "/api/p", body: { key: "k" } });
      expect(ctx.i.log.debug.mock.calls.filter(c => String(c[0]).startsWith("The adapter holds"))).toHaveLength(2);
      void again;
      expect(ctx.i.log.debug).toHaveBeenCalledWith(
        "The adapter holds its requests to Home Connect for 83 s (limit: 1000 calls in 1 day) — commands in that time are dropped, reads wait for their place.",
      );
    });

    it("says a spent day again once it had a minute's requests free in between", async () => {
      const { writeFileSync } = await import("node:fs");
      const oldest = NOW - DAY + 120_000;
      // fifty places free together in two minutes, the rest only hours later
      const heldFrom = Array.from({ length: 1000 }, (_, k) => (k < 50 ? oldest : NOW - 7_200_000 + k));
      writeFileSync(join(dataFolder.path, "request-times.json"), JSON.stringify({ heldFrom }));
      const ctx = setup();
      await ctx.i.onReady();
      httpMock.getJson.mockClear();
      for (let n = 0; n < 51; n++) {
        void ctx.i.apiGet(`/api/a${n}`);
      }
      await vi.advanceTimersByTimeAsync(120_000 - 1);
      expect(warnings(ctx)).toEqual([HOLD_2_MIN]);
      await vi.advanceTimersByTimeAsync(70_000);
      expect(httpMock.getJson).toHaveBeenCalledTimes(50);
      // the day is full again: news, so a line of its own
      expect(warnings(ctx)).toEqual([HOLD_2_MIN, expect.stringContaining("(limit: 1000 calls in 1 day)")]);
    });

    it.each([
      [60_000, 1],
      [60_001, 0],
    ])(
      "waits for the day's next place only up to a minute — frees in %i ms, commands sent: %i",
      async (freesIn, sent) => {
        await seedDay(1000, freesIn);
        const ctx = setup();
        await ctx.i.onReady();
        const write = ctx.i.apiWrite({ method: "PUT", path: "/api/p", body: { key: "k" } });
        await vi.advanceTimersByTimeAsync(60_001);
        await write;
        expect(httpMock.putJson).toHaveBeenCalledTimes(sent);
      },
    );

    it("sends the command that won the day's last place, although the read behind it starts the hold", async () => {
      await seedDay(999, 120_000);
      const ctx = setup();
      await ctx.i.onReady();
      httpMock.getJson.mockClear();
      const write = ctx.i.apiWrite({ method: "PUT", path: "/api/p", body: { key: "k" } });
      const read = ctx.i.apiGet("/api/a");
      await vi.advanceTimersByTimeAsync(0);
      await expect(write).resolves.toMatchObject({ ok: true });
      expect(httpMock.putJson).toHaveBeenCalledTimes(1);
      expect(httpMock.getJson).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(httpMock.getJson).toHaveBeenCalledTimes(1);
      await read;
      expect(warnings(ctx)).toEqual([HOLD_2_MIN]);
    });

    it("sends a sign-in request in a spent day at once — the REST API's day does not count it", async () => {
      await seedDay(1000, 7_200_000);
      const ctx = setup();
      await ctx.i.onReady();
      httpMock.postForm.mockClear();
      const answer = refresh(ctx);
      await vi.advanceTimersByTimeAsync(0);
      await expect(answer).resolves.toMatchObject({ status: 200 });
      expect(httpMock.postForm).toHaveBeenCalledTimes(1);
      expect(warnings(ctx)).toEqual([]);
      const host = (
        ctx.i.report as unknown as { reportHost(): { adapterState(): Record<string, unknown> } }
      ).reportHost();
      // api-docs: "Every HTTPS request to the Home Connect REST API counts toward the daily limit" — the token endpoint
      // has its own quota (src/lib/api-limits.json)
      expect(host.adapterState()).toMatchObject({ requestsLastDay: 1000 });
    });

    it("ends a sign-in request's wait for a pause of Home Connect at the stop, and the stop reports done", async () => {
      const ctx = setup();
      await ctx.i.onReady();
      httpMock.postForm.mockClear();
      ctx.i.gate.blockedUntil.set(API, Date.now() + 5 * 3_600_000);
      let answer: unknown = "pending";
      void refresh(ctx).then(res => (answer = res));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(answer).toBe("pending");
      let done = false;
      ctx.i.onUnload(() => (done = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(answer).toMatchObject({ status: 0, body: { error_description: "the adapter is shutting down" } });
      expect(httpMock.postForm).not.toHaveBeenCalled();
      expect(done).toBe(true);
    });

    it("hands the day's places to the request file while it runs, so a kill or a crash keeps them", async () => {
      const { existsSync, readFileSync } = await import("node:fs");
      const ctx = setup();
      await ctx.i.onReady();
      const calls = answerAfter(() => 20);
      const read = ctx.i.apiGet("/api/a");
      await vi.advanceTimersByTimeAsync(100);
      await read;
      const file = join(dataFolder.path, "request-times.json");
      type Kept = { windows: Record<string, Record<string, { account?: unknown[] }>> };
      const day = (): unknown[] =>
        (JSON.parse(readFileSync(file, "utf8")) as Kept).windows["Home Connect REST API"]?.["86400"]?.account ?? [];
      // The start wrote back the places it took over (none here) — the read's place follows within a minute, not at once.
      expect(existsSync(file)).toBe(true);
      expect(day()).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      const kept = JSON.parse(readFileSync(file, "utf8")) as { windows: Record<string, Record<string, unknown>> };
      expect(kept.windows["Home Connect REST API"]["86400"]).toEqual({ account: [calls[0].answered] });
    });

    it("starts with a full budget when the request file cannot be read, says so on debug and writes it anew", async () => {
      const { readFileSync, writeFileSync } = await import("node:fs");
      const file = join(dataFolder.path, "request-times.json");
      writeFileSync(file, "{half a fil");
      const ctx = setup();
      await ctx.i.onReady();
      expect(ctx.i.log.debug).toHaveBeenCalledWith(
        expect.stringMatching(/^Could not read the request budget of the previous run: no JSON: /),
      );
      const calls = answerAfter(() => 20);
      const read = ctx.i.apiGet("/api/a");
      await vi.advanceTimersByTimeAsync(100);
      await read;
      await vi.advanceTimersByTimeAsync(60_000);
      const kept = JSON.parse(readFileSync(file, "utf8")) as { windows: Record<string, Record<string, unknown>> };
      expect(kept.windows["Home Connect REST API"]["86400"]).toEqual({ account: [calls[0].answered] });
    });

    it("gives the event stream's connect its place before the reads that wait", async () => {
      const ctx = setup();
      await ctx.i.onReady();
      await ctx.auths[0].port.onSignedIn();
      httpMock.getJson.mockClear();
      const takeSlot = ctx.streams[0].deps.takeSlot as () => Promise<unknown>;
      const first = ctx.i.apiGet("/api/a");
      const second = ctx.i.apiGet("/api/b");
      let got: unknown = "pending";
      void takeSlot().then(place => (got = place));
      await vi.advanceTimersByTimeAsync(0);
      expect(httpMock.getJson).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(got).toMatchObject({ sent: expect.any(Function) });
      expect(httpMock.getJson).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(httpMock.getJson).toHaveBeenCalledTimes(2);
      await Promise.all([first, second]);
    });

    it("counts no connect of the event stream that ended before it went out", async () => {
      const ctx = setup();
      await ctx.i.onReady();
      await ctx.auths[0].port.onSignedIn();
      type Place = { sent(): void; ended(): void } | undefined;
      const takeSlot = ctx.streams[0].deps.takeSlot as () => Promise<Place>;
      const host = (
        ctx.i.report as unknown as { reportHost(): { adapterState(): Record<string, unknown> } }
      ).reportHost();
      const counted = (): unknown => host.adapterState().requestsLastMinute;
      const before = Number(counted());
      const asked = takeSlot();
      await vi.advanceTimersByTimeAsync(100);
      const place = await asked;
      expect(counted()).toBe(before + 1);
      place?.ended();
      expect(counted()).toBe(before);
    });

    it("drops a write that waits when the day fills, instead of sending it when a place frees later", async () => {
      await seedDay(990, 120_000);
      const ctx = setup();
      await ctx.i.onReady();
      const { calls, answer } = answerByHand();
      const reads = Array.from({ length: 10 }, (_, n) => ctx.i.apiGet(`/api/r${n}`));
      await vi.advanceTimersByTimeAsync(5_000);
      // ten reads on their way fill the second and, with the 990 of the last day, the day
      expect(calls).toHaveLength(10);
      const write = ctx.i.apiWrite({ method: "PUT", path: "/api/p", body: { key: "k" } });
      await vi.advanceTimersByTimeAsync(0);
      answer[0]({ ...okResult(), answeredAt: Date.now() });
      await vi.advanceTimersByTimeAsync(0);
      await expect(write).resolves.toBeUndefined();
      // five seconds into the run, the oldest place frees in 115 s
      expect(warnings(ctx)).toEqual([HOLD_2_MIN.replace("2 min", "115 s")]);
      for (const give of answer) {
        give(okResult());
      }
      await Promise.all(reads);
      // the hold ends when the oldest place is a day old — the dropped write still never goes out
      await vi.advanceTimersByTimeAsync(130_000);
      expect(httpMock.putJson).not.toHaveBeenCalled();
    });

    it("hands the next process every place of the last day, not only the last minute's", async () => {
      const { readFileSync } = await import("node:fs");
      const ctx = setup();
      await ctx.i.onReady();
      const calls = answerAfter(() => 20);
      const read = ctx.i.apiGet("/api/a");
      await vi.advanceTimersByTimeAsync(100);
      await read;
      expect(calls).toHaveLength(1);
      // the instance runs two more hours, then stops
      vi.setSystemTime(Date.now() + 2 * 3_600_000);
      await new Promise<void>(resolve => ctx.i.onUnload(resolve));
      const kept = JSON.parse(readFileSync(join(dataFolder.path, "request-times.json"), "utf8")) as {
        windows: Record<string, Record<string, Record<string, number[]>>>;
      };
      expect(kept.windows["Home Connect REST API"]["86400"].account).toContain(calls[0].answered);
    });

    it("waits for a place of the day that frees within the minute instead of dropping the write", async () => {
      await seedDay(1000, 5_000);
      const ctx = setup();
      await ctx.i.onReady();
      const write = ctx.i.apiWrite({ method: "PUT", path: "/api/p", body: { key: "k" } });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(httpMock.putJson).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(httpMock.putJson).toHaveBeenCalledTimes(1);
      await expect(write).resolves.toMatchObject({ ok: true });
      expect(warnings(ctx)).toEqual([]);
    });

    it("lets the event stream's connect wait for the end of the hold instead of asking again every few seconds", async () => {
      await seedDay(1000, 120_000);
      const ctx = setup();
      await ctx.i.onReady();
      await ctx.auths[0].port.onSignedIn();
      const takeSlot = ctx.streams[0].deps.takeSlot as () => Promise<unknown>;
      let got: unknown = "pending";
      void takeSlot().then(place => (got = place));
      await vi.advanceTimersByTimeAsync(119_000);
      expect(got).toBe("pending");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(got).toMatchObject({ sent: expect.any(Function) });
    });

    it("tells the connection test that requests pause, not that the adapter shuts down, when the day holds them", async () => {
      await seedDay(1000, 120_000);
      const ctx = setup();
      await ctx.i.onReady();
      await (ctx.auths[0].port.setConnected as (c: boolean) => Promise<void>)(true);
      await ctx.auths[0].port.onSignedIn();
      httpMock.getJson.mockClear();
      const answer = await ctx.i.checkConnection();
      expect(httpMock.getJson).not.toHaveBeenCalled();
      expect(answer).toEqual({
        error: "Home Connect requests are paused after a rate limit for another 120 s — try again later.",
      });
    });

    it("reports the requests of the last minute and of the last day apart, and a spent day apart from a 429 pause", async () => {
      await seedDay(1000, 120_000);
      const ctx = setup();
      await ctx.i.onReady();
      const host = (
        ctx.i.report as unknown as { reportHost(): { adapterState(): Record<string, unknown> } }
      ).reportHost();
      expect(host.adapterState()).toMatchObject({
        requestsLastMinute: 0,
        requestsLastDay: 1000,
        limitSpent: false,
        limitPlaceFreesInS: 0,
      });
      const read = ctx.i.apiGet("/api/a");
      await vi.advanceTimersByTimeAsync(0);
      expect(host.adapterState()).toMatchObject({ restPausedForS: 0, limitSpent: true, limitPlaceFreesInS: 120 });
      await vi.advanceTimersByTimeAsync(120_000);
      await read;
    });
  });

  describe("every counterpart of the declaration (tooling round 171: every limit of every kind)", () => {
    beforeEach(async () => {
      const { mkdtempSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      dataFolder.path = mkdtempSync(join(tmpdir(), "hc-main-counterparts-"));
    });
    afterEach(async () => {
      const { rmSync } = await import("node:fs");
      rmSync(dataFolder.path, { recursive: true, force: true });
      dataFolder.path = "";
    });
    /**
     * Every write is taken at once, its answer stamped like http.ts does.
     *
     * @returns the answer stamps of the PUT requests, in their order
     */
    const takeWrites = (): number[] => {
      const answered: number[] = [];
      httpMock.putJson.mockImplementation(() => {
        answered.push(Date.now());
        return Promise.resolve({ ...okResult(), answeredAt: Date.now() });
      });
      httpMock.deleteJson.mockImplementation(() => Promise.resolve({ ...okResult(), answeredAt: Date.now() }));
      return answered;
    };
    /**
     * A sign-in request as the sign-in sends it.
     *
     * @param ctx the adapter under test
     * @param grant the grant type of the form
     * @returns its answer
     */
    const signIn = (ctx: Ctx, grant: string): Promise<{ status: number }> =>
      (
        ctx.i.rest as unknown as {
          sendForm(path: string, form: Record<string, string>): Promise<{ status: number }>;
        }
      ).sendForm("/security/oauth/token", { grant_type: grant });
    const start = (ctx: Ctx, n: number): Promise<unknown> =>
      ctx.i.apiWrite({ method: "PUT", path: `/api/homeappliances/ha${n}/programs/active`, body: { key: "P" } });

    it("keeps 50 reads a minute although program starts and token refreshes allow fewer — each counts its own", async () => {
      const ctx = setup();
      await ctx.i.onReady();
      answerAfter(() => 20);
      const reads = Array.from({ length: 50 }, (_, n) => ctx.i.apiGet(`/api/r${n}`));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(httpMock.getJson).toHaveBeenCalledTimes(50);
      await Promise.all(reads);
    });

    it("holds a sixth program start within a minute — a stop and a read of the same moment go on", async () => {
      const ctx = setup();
      await ctx.i.onReady();
      const answered = takeWrites();
      answerAfter(() => 20);
      const starts = Array.from({ length: 6 }, (_, n) => start(ctx, n));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(httpMock.putJson).toHaveBeenCalledTimes(5);
      // decision H-14: which limit and for how long, in one line — a seventh start of the same hold adds none
      const holds = (): string[] =>
        ctx.i.log.info.mock.calls.map(([m]) => String(m)).filter(m => m.startsWith("The adapter holds"));
      expect(holds()).toEqual([
        "The adapter holds commands to Home Connect for 60 s (limit: 5 calls in 1 minute, Home Connect program starts).",
      ]);
      const seventh = start(ctx, 6);
      await vi.advanceTimersByTimeAsync(200);
      expect(holds()).toHaveLength(1);
      const stop = ctx.i.apiWrite({ method: "DELETE", path: "/api/homeappliances/ha0/programs/active" });
      const read = ctx.i.apiGet("/api/x");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(httpMock.deleteJson).toHaveBeenCalledTimes(1);
      expect(httpMock.getJson).toHaveBeenCalledTimes(1);
      // the first start's place frees a minute after its answer — as the fleet judge counts it (heldAt: t − answered < window)
      await vi.advanceTimersByTimeAsync(answered[0] + 60_000 - Date.now() - 1);
      expect(httpMock.putJson).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(1);
      expect(httpMock.putJson).toHaveBeenCalledTimes(6);
      // the seventh at the second start's place, a minute after its answer
      await vi.advanceTimersByTimeAsync(answered[1] + 60_000 - Date.now() - 1);
      expect(httpMock.putJson).toHaveBeenCalledTimes(6);
      await vi.advanceTimersByTimeAsync(1);
      expect(httpMock.putJson).toHaveBeenCalledTimes(7);
      await Promise.all([...starts, seventh, stop, read]);
      // the reads of the same moment went on without a line of their own
      expect(holds()).toHaveLength(1);
    });

    it("holds an eleventh token refresh within a minute, never a poll of the sign-in link's code", async () => {
      const ctx = setup();
      await ctx.i.onReady();
      httpMock.postForm.mockClear();
      httpMock.postForm.mockImplementation(() =>
        Promise.resolve({ status: 200, ok: true, body: {}, answeredAt: Date.now() }),
      );
      const refreshes = Array.from({ length: 11 }, () => signIn(ctx, "refresh_token"));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(httpMock.postForm).toHaveBeenCalledTimes(10);
      expect(ctx.i.log.info).toHaveBeenCalledWith(
        "The adapter holds its sign-in requests to Home Connect for 60 s (limit: 10 calls in 1 minute, Home Connect token refresh).",
      );
      const polls = Array.from({ length: 3 }, () => signIn(ctx, "urn:ietf:params:oauth:grant-type:device_code"));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(httpMock.postForm).toHaveBeenCalledTimes(13);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(httpMock.postForm).toHaveBeenCalledTimes(14);
      await Promise.all([...refreshes, ...polls]);
    });

    /**
     * Every read is answered at once with an error, its answer stamped like http.ts does.
     *
     * @returns the answer stamps, in their order
     */
    const failReads = (): number[] => {
      const answered: number[] = [];
      httpMock.getJson.mockImplementation(() => {
        answered.push(Date.now());
        return Promise.resolve({ ...failResult(409, { error: "SDK.Error.Refused" }), answeredAt: Date.now() });
      });
      return answered;
    };
    const holdLines = (ctx: Ctx): string[] =>
      ctx.i.log.warn.mock.calls.map(([m]) => String(m)).filter(m => m.startsWith("The adapter holds"));

    it("holds every REST request after ten successive error answers until the first leaves the window", async () => {
      const ctx = setup();
      await ctx.i.onReady();
      const answered = failReads();
      const reads = Array.from({ length: 11 }, (_, n) => ctx.i.apiGet(`/api/e${n}`));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(httpMock.getJson).toHaveBeenCalledTimes(10);
      // decision H-14: one line names the limit and the wait
      expect(holdLines(ctx)).toEqual([
        "The adapter holds its requests to Home Connect for 10 min (limit: 10 successive calls answered with an error in 10 minutes) — commands in that time are dropped, reads wait for their place.",
      ]);
      // a command would act ten minutes late: dropped
      takeWrites();
      await expect(
        ctx.i.apiWrite({ method: "PUT", path: "/api/homeappliances/ha1/settings/X", body: { key: "X", value: 1 } }),
      ).resolves.toBeUndefined();
      expect(httpMock.putJson).not.toHaveBeenCalled();
      // the first error's place frees ten minutes after its answer
      await vi.advanceTimersByTimeAsync(answered[0] + 600_000 - Date.now() - 1);
      expect(httpMock.getJson).toHaveBeenCalledTimes(10);
      await vi.advanceTimersByTimeAsync(1);
      expect(httpMock.getJson).toHaveBeenCalledTimes(11);
      await Promise.all(reads);
      expect(holdLines(ctx)).toHaveLength(1);
    });

    it("lets requests go on while an answer without an error ends each series — and never counts the poll of the sign-in link's code", async () => {
      const ctx = setup();
      await ctx.i.onReady();
      let n = 0;
      httpMock.getJson.mockImplementation(() =>
        Promise.resolve({
          ...(++n % 10 === 0 ? okResult() : failResult(404, { error: "SDK.Error.NoProgramActive" })),
          answeredAt: Date.now(),
        }),
      );
      const reads = Array.from({ length: 30 }, (_, k) => ctx.i.apiGet(`/api/s${k}`));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(httpMock.getJson).toHaveBeenCalledTimes(30);
      await Promise.all(reads);
      // the poll answers "pending" with an error until the user confirms — twelve of them hold nothing
      httpMock.postForm.mockClear();
      httpMock.postForm.mockImplementation(() =>
        Promise.resolve({ status: 400, ok: false, body: { error: "authorization_pending" }, answeredAt: Date.now() }),
      );
      const polls = Array.from({ length: 12 }, () => signIn(ctx, "urn:ietf:params:oauth:grant-type:device_code"));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(httpMock.postForm).toHaveBeenCalledTimes(12);
      await Promise.all(polls);
      expect(holdLines(ctx)).toEqual([]);
    });

    it("hands the series of error answers to the next process — a restart within the ten minutes holds the next request", async () => {
      const first = setup();
      await first.i.onReady();
      const answered = failReads();
      const reads = Array.from({ length: 10 }, (_, n) => first.i.apiGet(`/api/e${n}`));
      await vi.advanceTimersByTimeAsync(2_000);
      await Promise.all(reads);
      expect(httpMock.getJson).toHaveBeenCalledTimes(10);
      await new Promise<void>(resolve => first.i.onUnload(resolve));
      const next = setup();
      await next.i.onReady();
      const read = next.i.apiGet("/api/after");
      await vi.advanceTimersByTimeAsync(answered[0] + 600_000 - Date.now() - 1);
      expect(httpMock.getJson).toHaveBeenCalledTimes(10);
      await vi.advanceTimersByTimeAsync(1);
      expect(httpMock.getJson).toHaveBeenCalledTimes(11);
      await read;
    });

    /**
     * Nine reads answered at once with an error, then one the test answers by hand.
     *
     * @returns the answer stamps of the nine, and the hand that answers the tenth
     */
    const nineThenOpen = (): { answered: number[]; answerTenth: (res: JsonResult) => void } => {
      const answered: number[] = [];
      let answerTenth: (res: JsonResult) => void = () => undefined;
      httpMock.getJson.mockImplementation(() => {
        if (answered.length < 9) {
          answered.push(Date.now());
          return Promise.resolve({ ...failResult(409, { error: "SDK.Error.Refused" }), answeredAt: Date.now() });
        }
        return new Promise<JsonResult>(resolve => (answerTenth = resolve));
      });
      return { answered, answerTenth: res => answerTenth(res) };
    };

    it("goes on at once when a request on its way ends the series, though another request's hold lets the queue sleep", async () => {
      const ctx = setup();
      await ctx.i.onReady();
      httpMock.postForm.mockClear();
      httpMock.postForm.mockImplementation(() =>
        Promise.resolve({ status: 200, ok: true, body: {}, answeredAt: Date.now() }),
      );
      const refreshes = Array.from({ length: 11 }, () => signIn(ctx, "refresh_token"));
      await vi.advanceTimersByTimeAsync(1_500);
      // the eleventh refresh waits about a minute — no REST request, so the series never holds it: the queue sleeps
      expect(httpMock.postForm).toHaveBeenCalledTimes(10);
      const { answerTenth } = nineThenOpen();
      const reads = Array.from({ length: 12 }, (_, n) => ctx.i.apiGet(`/api/s${n}`));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(httpMock.getJson).toHaveBeenCalledTimes(10);
      httpMock.getJson.mockImplementation(() => Promise.resolve({ ...okResult(), answeredAt: Date.now() }));
      answerTenth({ ...okResult(), answeredAt: Date.now() });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(httpMock.getJson).toHaveBeenCalledTimes(12);
      expect(httpMock.postForm).toHaveBeenCalledTimes(10);
      expect(holdLines(ctx)).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      await Promise.all([...refreshes, ...reads]);
    });

    it("hands no request still on its way at the stop into the series — the judge counts only the answers that came", async () => {
      const first = setup();
      await first.i.onReady();
      nineThenOpen();
      const reads = Array.from({ length: 10 }, (_, n) => first.i.apiGet(`/api/e${n}`));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(httpMock.getJson).toHaveBeenCalledTimes(10);
      await new Promise<void>(resolve => first.i.onUnload(resolve));
      void reads;
      const next = setup();
      await next.i.onReady();
      httpMock.getJson.mockImplementation(() => Promise.resolve({ ...okResult(), answeredAt: Date.now() }));
      const read = next.i.apiGet("/api/after");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(httpMock.getJson).toHaveBeenCalledTimes(11);
      await read;
    });

    it("hands over the error a request still on its way at the stop got during it — the next process holds the request after the series", async () => {
      const first = setup();
      await first.i.onReady();
      const { answered, answerTenth } = nineThenOpen();
      const reads = Array.from({ length: 10 }, (_, n) => first.i.apiGet(`/api/e${n}`));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(httpMock.getJson).toHaveBeenCalledTimes(10);
      const stopped = new Promise<void>(resolve => first.i.onUnload(resolve));
      // the old process still lives when Home Connect answers the tenth with an error
      answerTenth({ ...failResult(409, { error: "SDK.Error.Refused" }), answeredAt: Date.now() });
      await stopped;
      await Promise.all(reads);
      const next = setup();
      await next.i.onReady();
      httpMock.getJson.mockImplementation(() => Promise.resolve({ ...okResult(), answeredAt: Date.now() }));
      const read = next.i.apiGet("/api/after");
      await vi.advanceTimersByTimeAsync(answered[0] + 600_000 - Date.now() - 1);
      expect(httpMock.getJson).toHaveBeenCalledTimes(10);
      await vi.advanceTimersByTimeAsync(1);
      expect(httpMock.getJson).toHaveBeenCalledTimes(11);
      await read;
    });

    it("hands a program start's place to the next process — a restart within the minute holds the sixth", async () => {
      const first = setup();
      await first.i.onReady();
      takeWrites();
      await vi.advanceTimersByTimeAsync(0);
      const starts = Array.from({ length: 5 }, (_, n) => start(first, n));
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.all(starts);
      expect(httpMock.putJson).toHaveBeenCalledTimes(5);
      await new Promise<void>(resolve => first.i.onUnload(resolve));
      const next = setup();
      await next.i.onReady();
      const sixth = start(next, 5);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(httpMock.putJson).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(httpMock.putJson).toHaveBeenCalledTimes(6);
      await sixth;
    });
  });
});

describe("Homeconnect REST writes", () => {
  it("routes PUT and DELETE to their transports", async () => {
    const ctx = setup();
    await ctx.i.onReady();

    await ctx.i.apiWrite({ method: "PUT", path: "/api/p", body: { key: "k", value: 1 } });
    expect(httpMock.putJson).toHaveBeenCalledWith("https://api.home-connect.com", "/api/p", "AT", {
      key: "k",
      value: 1,
    });

    await ctx.i.apiWrite({ method: "DELETE", path: "/api/d" });
    expect(httpMock.deleteJson).toHaveBeenCalledWith("https://api.home-connect.com", "/api/d", "AT");
    expect(httpMock.putJson).toHaveBeenCalledTimes(1);
  });

  it("returns the result so the caller can react to a 409", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.putJson.mockResolvedValue(failResult(409));
    // A rejected write logged as "ok" hides the one failure the user cares most
    // about — the button they just pressed.
    await ctx.i.apiWrite({ method: "PUT", path: "/api/p", body: { key: "k" } });
    expect(ctx.i.log.warn).toHaveBeenCalledWith(expect.stringContaining("PUT /api/p failed"));
    expect(ctx.i.log.debug).not.toHaveBeenCalledWith("PUT /api/p ok");

    // ApplianceSync retries a rejected program start with defaults — it can only
    // do that if the status actually comes back.
    await expect(ctx.i.apiWrite({ method: "PUT", path: "/api/p", body: { key: "k" } })).resolves.toMatchObject({
      status: 409,
      ok: false,
    });
  });

  it("does not warn when none runs any more and the option goes to the selected program", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    ctx.i.log.warn.mockClear();
    httpMock.putJson.mockResolvedValue({ ...failResult(409), error: "SDK.Error.NoProgramActive" });
    const path = "/api/homeappliances/HA/programs/active/options/X";
    const req: WriteRequest = { method: "PUT", path, body: { key: "X", value: 1 } };
    await expect(ctx.i.apiWrite(req, "SDK.Error.NoProgramActive")).resolves.toMatchObject({
      ok: false,
      error: "SDK.Error.NoProgramActive",
    });
    expect(ctx.i.log.warn).not.toHaveBeenCalled();
    expect(ctx.i.log.debug).toHaveBeenCalledWith(
      `PUT ${path} succeeded: SDK.Error.NoProgramActive (a normal appliance answer).`,
    );
  });

  it("takes the refusal the sync goes on from through its port", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    ctx.i.log.warn.mockClear();
    httpMock.putJson.mockResolvedValue({ ...failResult(409), error: "SDK.Error.NoProgramActive" });
    const port = ctx.syncs[0].port as unknown as AdapterPort;
    const req: WriteRequest = { method: "PUT", path: "/api/p", body: { key: "X", value: 1 } };
    await port.apiWrite(req, "SDK.Error.NoProgramActive");
    expect(ctx.i.log.warn).not.toHaveBeenCalled();
    await port.apiWrite(req);
    expect(ctx.i.log.warn).toHaveBeenCalledTimes(1);
  });

  // A refused command is lost: the user's value jumps back, and only the log can say why.
  const LOST: Array<[string, WriteRequest, string, string?]> = [
    [
      "an option of the running program that nothing takes instead",
      { method: "PUT", path: "/api/homeappliances/HA/programs/active/options/X", body: { key: "X", value: 1 } },
      "SDK.Error.NoProgramActive",
    ],
    [
      "an option refused for another reason than the one the caller goes on from",
      { method: "PUT", path: "/api/homeappliances/HA/programs/active/options/X", body: { key: "X", value: 1 } },
      "SDK.Error.InvalidOptionState",
      "SDK.Error.NoProgramActive",
    ],
    [
      "an option while no program is selected",
      { method: "PUT", path: "/api/homeappliances/HA/programs/selected/options/X", body: { key: "X", value: 1 } },
      "SDK.Error.NoProgramSelected",
    ],
    [
      "a stop while no program runs",
      { method: "DELETE", path: "/api/homeappliances/HA/programs/active" },
      "SDK.Error.NoProgramActive",
    ],
  ];
  for (const [what, req, error, goesOnFrom] of LOST) {
    it(`warns about ${what}`, async () => {
      const ctx = setup();
      await ctx.i.onReady();
      ctx.i.log.warn.mockClear();
      const refused = { ...failResult(409), error };
      httpMock.putJson.mockResolvedValue(refused);
      httpMock.deleteJson.mockResolvedValue(refused);
      await ctx.i.apiWrite(req, goesOnFrom);
      expect(ctx.i.log.warn).toHaveBeenCalledTimes(1);
      expect(ctx.i.log.warn).toHaveBeenCalledWith(expect.stringContaining(`${req.method} ${req.path} failed`));
    });
  }

  it("says when a write works again after a failing spell", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.putJson.mockResolvedValue(failResult(500));
    const req: WriteRequest = { method: "PUT", path: "/api/p", body: { key: "k" } };
    await ctx.i.apiWrite(req);
    expect(ctx.i.log.warn).toHaveBeenCalledWith(expect.stringContaining("PUT /api/p failed"));

    httpMock.putJson.mockResolvedValue(okResult());
    ctx.i.log.info.mockClear();
    await ctx.i.apiWrite(req);
    // The user saw the warning; without this they have no way to know the button
    // works again.
    expect(ctx.i.log.info).toHaveBeenCalledWith("PUT /api/p succeeded.");

    ctx.i.log.info.mockClear();
    await ctx.i.apiWrite(req);
    expect(ctx.i.log.info).not.toHaveBeenCalled();
  });

  it("retries a write once after a 401", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.putJson.mockResolvedValueOnce(failResult(401)).mockResolvedValueOnce(okResult());
    ctx.auths[0].refreshNow.mockImplementation(() => {
      ctx.auths[0].accessToken = "FRESH";
      return Promise.resolve(true);
    });

    await expect(ctx.i.apiWrite({ method: "PUT", path: "/api/p", body: { key: "k" } })).resolves.toMatchObject({
      ok: true,
    });
    expect(httpMock.putJson.mock.calls[1][2]).toBe("FRESH");
  });

  it("sends nothing while there is no token", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    ctx.auths[0].accessToken = undefined;
    await expect(ctx.i.apiWrite({ method: "PUT", path: "/api/p", body: { key: "k" } })).resolves.toBeUndefined();
    expect(httpMock.putJson).not.toHaveBeenCalled();
  });
});

describe("Homeconnect state changes", () => {
  it("routes a user write and ignores its own confirmations", async () => {
    const ctx = setup();
    await ctx.i.onReady();

    ctx.i.onStateChange("homeconnect.0.oven.settings.powerState", { val: "off", ack: false });
    expect(ctx.syncs[0].handleWrite).toHaveBeenCalledWith("homeconnect.0.oven.settings.powerState", "off");

    ctx.syncs[0].handleWrite.mockClear();
    // An acked change is the adapter's own echo. Sending it back would turn every
    // confirmation into a new cloud write — an endless loop.
    ctx.i.onStateChange("homeconnect.0.oven.settings.powerState", { val: "off", ack: true });
    ctx.i.onStateChange("homeconnect.0.oven.settings.powerState", null);
    ctx.i.onStateChange("homeconnect.0.oven.settings.powerState", undefined);
    expect(ctx.syncs[0].handleWrite).not.toHaveBeenCalled();
  });

  it("ignores a write without throwing when no client id is configured", async () => {
    const ctx = setup({ clientID: "" });
    await ctx.i.onReady();
    expect(() => ctx.i.onStateChange("homeconnect.0.x.y.z", { val: 1, ack: false })).not.toThrow();
  });
});

describe("Homeconnect onUnload", () => {
  it("stops both collaborators, reports disconnected and always calls back", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    const cb = vi.fn();

    await new Promise<void>(resolve => ctx.i.onUnload(() => (cb(), resolve())));
    expect(ctx.auths[0].stop).toHaveBeenCalledTimes(1);
    expect(ctx.streams[0].stop).toHaveBeenCalledTimes(1);
    expect(ctx.i.states.get("info.connection")).toEqual({ val: false, ack: true });
    expect(cb).toHaveBeenCalledTimes(1);
    // Dropping the references stops a late callback from reviving anything.
    expect(ctx.i.authCtl).toBeUndefined();
    expect(ctx.i.eventStream).toBeUndefined();
  });

  it("does not subscribe to states when the stop lands during the start-up chain", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    // The sign-in chain is fire-and-forget. Stop the adapter while it is between
    // two steps: nothing after the guard may run on a shutting-down instance.
    // After the LAST step of the chain: the guard after the appliance read is the
    // only one before the subscribe — which is exactly why it is not redundant.
    ctx.syncs[0].syncAppliances.mockImplementation(() => {
      ctx.i.onUnload(() => undefined);
      return Promise.resolve(true);
    });
    await ctx.auths[0].port.onSignedIn();
    await settle();
    expect(ctx.i.subscribeStatesAsync).not.toHaveBeenCalled();
  });

  it.each([
    // stop during … → … must not run any more
    ["the translations", "I18n.init", "getObjectListAsync"],
    ["an open move", "getObjectListAsync", "readOwnObjects"],
    ["the read of its own tree", "readOwnStates", "findDataFolder"],
    ["the move of the stored login", "moveSessionToFile", "refreshManifestObjects"],
  ])("ends the start at its next step when the stop comes during %s", async (_case, during, next) => {
    const ctx = setup();
    type Steps = Record<string, (...args: unknown[]) => unknown>;
    const ownerOf = (step: string): Steps =>
      [ctx.i, ctx.i.tree, ctx.i.login].find(owner => step in owner) as unknown as Steps;
    let called = false;
    const stopIn = (real: (...args: unknown[]) => unknown, owner: unknown = ctx.i) => {
      let stopped = false;
      return (...args: unknown[]): unknown => {
        if (!stopped) {
          stopped = true;
          ctx.i.onUnload(() => (called = true));
        }
        return real.apply(owner, args);
      };
    };
    if (during === "I18n.init") {
      const core = (await import("@iobroker/adapter-core")) as unknown as { I18n: { init: ReturnType<typeof vi.fn> } };
      core.I18n.init.mockImplementationOnce(stopIn(() => undefined));
    } else {
      ownerOf(during)[during] = stopIn(ownerOf(during)[during], ownerOf(during));
    }
    const after = vi.fn(ownerOf(next)[next]);
    ownerOf(next)[next] = after;
    await ctx.i.onReady();
    await settle();
    expect(after).not.toHaveBeenCalled();
    expect(called).toBe(true);
  });

  it("turns nothing on when the sign-in ends during the stop", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const done = new Promise<void>(resolve => ctx.i.onUnload(() => resolve()));
    await (ctx.auths[0].port.setConnected as (c: boolean) => Promise<void>)(true);
    await done;
    const values = [...ctx.i.setState.mock.calls, ...ctx.i.setStateChangedAsync.mock.calls]
      .filter(([id]) => id === "auth.signedIn")
      .map(([, state]) => (state as { val: unknown }).val);
    expect(values).not.toContain(true);
  });

  it.each([
    ["an event is still being written", "settled"],
    ["a user's write is still on its way", "handleWrite"],
  ] as const)("calls back only once nothing is underway: %s", async (_case, name) => {
    const ctx = setup();
    await ctx.i.onReady();
    let finish = (): void => undefined;
    ctx.syncs[0][name].mockImplementation(() => new Promise<void>(resolve => (finish = resolve)));
    (ctx.i as unknown as { onStateChange(id: string, state: object): void }).onStateChange(
      "homeconnect.0.oven.settings.childLock",
      { val: true, ack: false },
    );
    const cb = vi.fn();
    ctx.i.onUnload(cb);
    await settle();
    expect(cb).not.toHaveBeenCalled();
    finish();
    await settle();
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it("resets auth.signedIn — a stopped instance must not report itself signed in", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await (ctx.auths[0].port.setConnected as (c: boolean) => Promise<void>)(true);
    await ctx.auths[0].port.onSignedIn();
    expect(ctx.i.states.get("auth.signedIn")).toEqual({ val: true, ack: true });

    await new Promise<void>(resolve => ctx.i.onUnload(() => resolve()));

    // Before the fix only `publishConnection` wrote this marker, and it does not run during
    // teardown — so it stayed `true` after every signed-in stop and the sign-in
    // panel showed "signed in" for an instance that was not running. Same rule as
    // the appliance markers: what is set at runtime is reset on the way out.
    expect(ctx.i.states.get("auth.signedIn")).toEqual({ val: false, ack: true });
    expect(ctx.i.states.get("info.connection")).toEqual({ val: false, ack: true });
  });

  it("marks every appliance unreachable before reporting done", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    const sync = ctx.syncs[0];

    // Settle a turn LATER than the call — a write that resolves synchronously
    // would let this pass even with the callback fired first.
    const order: string[] = [];
    sync.markAllUnreachable.mockImplementation(
      async () => new Promise<void>(r => globalThis.setTimeout(() => (order.push("markers"), r()), 0)),
    );

    await new Promise<void>(resolve => ctx.i.onUnload(() => (order.push("callback"), resolve())));

    // Nothing else resets them, and the host's own reset writes to the wrong id —
    // a lost write leaves every appliance green while the adapter is off.
    expect(order).toEqual(["markers", "callback"]);
  });

  it("still reports done when the last write is rejected", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    ctx.syncs[0].markAllUnreachable.mockRejectedValue(new Error("states db down"));

    const cb = vi.fn();
    await new Promise<void>(resolve => ctx.i.onUnload(() => (cb(), resolve())));
    expect(cb).toHaveBeenCalledTimes(1);
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("Final shutdown write failed"));
  });

  it("still calls back when a teardown step throws", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    ctx.auths[0].stop.mockImplementation(() => {
      throw new Error("boom");
    });
    const cb = vi.fn();
    // A missed callback is a SIGKILL — js-controller does not wait.
    expect(() => ctx.i.onUnload(cb)).not.toThrow();
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it("unloads cleanly before anything was started", async () => {
    const ctx = setup();
    const cb = vi.fn();
    await new Promise<void>(resolve => ctx.i.onUnload(() => (cb(), resolve())));
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it("writes no marker on a stop before the start read its own states", async () => {
    const ctx = setup();
    await new Promise<void>(resolve => ctx.i.onUnload(() => resolve()));
    // The mirrors know nothing yet: each marker write would have read its state back from the database.
    const markers = ["info.connection", "auth.signedIn", "auth.lastError"];
    const touched = [...ctx.i.setStateChangedAsync.mock.calls, ...ctx.i.setState.mock.calls].map(([id]) => id);
    expect(touched.filter(id => markers.includes(id as string))).toEqual([]);
  });

  it("stops the still-running start-up chain: no REST, no late event stream", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await new Promise<void>(resolve => ctx.i.onUnload(resolve));

    // The sign-in/sync chain is fire-and-forget. On a stop right after start it
    // used to keep syncing past the teardown and re-open the event stream —
    // whose timer the host then refuses ("setTimeout called, but adapter is
    // shutting down") while the tree filled with post-shutdown online markers.
    httpMock.getJson.mockClear();
    await expect(ctx.i.apiGet("/api/x")).resolves.toBeUndefined();
    expect(httpMock.getJson).not.toHaveBeenCalled();
    await expect(ctx.i.apiWrite({ method: "PUT", path: "/api/p", body: { key: "k" } })).resolves.toBeUndefined();
    expect(httpMock.putJson).not.toHaveBeenCalled();

    await ctx.auths[0].port.onSignedIn();
    expect(ctx.streams).toHaveLength(0);
  });
  it("stops the diagnostics report jobs before reporting done", async () => {
    // B02: a report still being made ends after its current step, and no message starts a new one (round 165).
    const ctx = setup();
    await ctx.i.onReady();
    const order: string[] = [];
    const jobs = (ctx.i as unknown as { diagnostics: { stop: () => void } }).diagnostics;
    jobs.stop = () => order.push("diagnostics stopped");
    await new Promise<void>(resolve => ctx.i.onUnload(() => (order.push("callback"), resolve())));
    expect(order).toEqual(["diagnostics stopped", "callback"]);
  });

  it("stops the diagnostics report jobs when the start fails, before the exit code", async () => {
    const ctx = setup();
    withSync(ctx, s => s.sortOutLegacyTrees.mockRejectedValue(new Error("objects db down")));
    const order: string[] = [];
    const jobs = (ctx.i as unknown as { diagnostics: { stop: () => void } }).diagnostics;
    jobs.stop = () => order.push("diagnostics stopped");
    vi.mocked(ctx.i.terminate).mockImplementation((() => order.push("terminated")) as never);
    await ctx.i.onReady();
    expect(order).toEqual(["diagnostics stopped", "terminated"]);
  });
});

describe("Homeconnect port wiring", () => {
  it("builds the real collaborators when nothing replaces the seams", () => {
    // The seams exist only for these tests. If one pointed at the wrong class,
    // every test here would still pass while production started nothing.
    const i = internalOf(new Homeconnect());
    expect(typeof i.makeSync).toBe("function");
    expect(typeof i.makeAuthController).toBe("function");
    expect(typeof i.makeEventStream).toBe("function");
    const sync = (i.makeSync as (p: unknown) => object)({ namespace: "homeconnect.0", log: i.log });
    expect(sync.constructor.name).toBe("ApplianceSync");
    const stream = (i.makeEventStream as (d: unknown) => object)({ baseUrl: "https://x" });
    expect(stream.constructor.name).toBe("EventStream");
    const ctl = (i.makeAuthController as (a: unknown, p: unknown) => object)({}, { log: i.log });
    expect(ctl.constructor.name).toBe("AuthController");
  });

  it("removes through the user's deletion options: a recorded datapoint stays and stays known", async () => {
    vi.useFakeTimers();
    try {
      const ctx = setup({ deleteRecordedStates: false });
      await ctx.i.onReady();
      const port = ctx.syncs[0].port as unknown as {
        delObjectRecursive(id: string): Promise<unknown>;
        extendObject(id: string, o: unknown): Promise<unknown>;
      };
      const recorded = {
        type: "state",
        common: { name: "Recorded", type: "number", custom: { "history.0": { enabled: true } } },
        native: {},
      };
      const plain = { type: "state", common: { name: "Plain", type: "number" }, native: {} };
      await port.extendObject("fridge", { type: "device", common: { name: "Fridge" }, native: {} });
      await port.extendObject("fridge.status", { type: "channel", common: { name: "Status" }, native: {} });
      await port.extendObject("fridge.status.recorded", recorded);
      await port.extendObject("fridge.status.plain", plain);
      const a = ctx.i as unknown as Record<string, ReturnType<typeof vi.fn>>;
      a.delObjectAsync.mockClear();

      await port.delObjectRecursive("fridge");

      expect(a.delObjectAsync.mock.calls).toEqual([["homeconnect.0.fridge.status.plain"]]);
      expect([...ctx.i.objects.keys()].filter(k => k.startsWith("fridge")).sort()).toEqual([
        "fridge",
        "fridge.status",
        "fridge.status.recorded",
      ]);
      // Only what was deleted is forgotten: the kept datapoint is not written again, the deleted one is.
      a.extendObject.mockClear();
      await port.extendObject("fridge.status.recorded", recorded);
      await port.extendObject("fridge.status.plain", plain);
      expect(a.extendObject.mock.calls.map(c => c[0])).toEqual(["fridge.status.plain"]);
      vi.advanceTimersByTime(2_000);
      expect(ctx.i.log.info).toHaveBeenCalledWith(
        "Kept 1 datapoint the adapter no longer provides, used by history.0: fridge.status.recorded — please check it manually",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("hands the sync the adapter APIs its contract names", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const port = ctx.syncs[0].port as unknown as {
      namespace: string;
      extendObject(id: string, o: unknown): Promise<unknown>;
      setState(id: string, s: unknown): Promise<unknown>;
      setStateChanged(id: string, s: unknown): Promise<unknown>;
      getState(id: string): Promise<unknown>;
      getObject(id: string): Promise<unknown>;
      removeObject(id: string): Promise<unknown>;
      getForeignObjects(p: string, t: string): Promise<unknown>;
      getAdapterObjects(): Promise<unknown>;
      setForeignObject(id: string, o: unknown): Promise<unknown>;
      getAliases(): Promise<unknown>;
      getEnums(): Promise<unknown>;
      apiGet(p: string): Promise<unknown>;
      apiWrite(r: WriteRequest): Promise<unknown>;
    };
    const a = ctx.i as unknown as Record<string, ReturnType<typeof vi.fn>>;

    expect(port.namespace).toBe("homeconnect.0");
    await port.extendObject("oven", { type: "device" });
    expect(ctx.i.objects.get("oven")).toMatchObject({ type: "device" });
    await port.setState("oven.x", { val: 1, ack: true });
    expect(ctx.i.states.get("oven.x")).toEqual({ val: 1, ack: true });
    // setStateChanged must NOT be wired to setState: the sync leans on it to keep
    // the object DB quiet when a value did not move.
    await port.setStateChanged("oven.y", { val: 2, ack: true });
    expect(a.setStateChangedAsync).toHaveBeenCalledWith("oven.y", { val: 2, ack: true });
    await expect(port.getState("oven.x")).resolves.toEqual({ val: 1, ack: true });
    await expect(port.getObject("oven")).resolves.toMatchObject({ type: "device" });
    // removeObject must NOT be recursive here — the sync deletes single stale leaves; it goes through the fleet's
    // removal, which reads the user's deletion options.
    ctx.i.objects.set("oven.x", { type: "state", common: {} });
    await port.removeObject("oven.x");
    expect(a.delObjectAsync).toHaveBeenLastCalledWith("oven.x", { recursive: false });
    await port.getForeignObjects("homeconnect.0.*", "device");
    expect(a.getForeignObjectsAsync).toHaveBeenCalledWith("homeconnect.0.*", "device");
    await port.getAdapterObjects();
    expect(a.getAdapterObjectsAsync).toHaveBeenCalled();
    await port.setForeignObject("homeconnect.0.oven.z", { type: "state", common: {} });
    expect(ctx.i.objects.get("oven.z")).toMatchObject({ type: "state" });
    ctx.i.foreign.set("alias.0.x", { type: "state", common: {} });
    await expect(port.getAliases()).resolves.toMatchObject({ "alias.0.x": { type: "state" } });
    expect(a.getForeignObjectsAsync).toHaveBeenCalledWith("alias.*", "state");
    ctx.i.foreign.set("enum.rooms.kitchen", { type: "enum", common: { members: [] } });
    await expect(port.getEnums()).resolves.toMatchObject({ "enum.rooms.kitchen": { type: "enum" } });
    expect(a.getForeignObjectsAsync).toHaveBeenCalledWith("enum.*", "enum");

    httpMock.getJson.mockResolvedValue(okResult({ v: 7 }));
    await expect(port.apiGet("/api/q")).resolves.toEqual({ v: 7 });
    await port.apiWrite({ method: "PUT", path: "/api/w", body: { key: "k" } });
    expect(httpMock.putJson).toHaveBeenCalled();
  });

  it("hands the sync the adapter's MANAGED timers", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const port = ctx.syncs[0].port as unknown as {
      setTimer(cb: () => void, ms: number): unknown;
      clearTimer(h: unknown): void;
    };
    const a = ctx.i as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const cb = (): void => {};
    // The "not ready" re-read runs on these; a native timer outlives the unload.
    const t = port.setTimer(cb, 30_000);
    expect(a.setTimeout).toHaveBeenCalledWith(cb, 30_000);
    port.clearTimer(t);
    expect(a.clearTimeout).toHaveBeenCalledWith(t);
  });

  it("hands the sign-in the adapter's MANAGED timers", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const port = ctx.auths[0].port as unknown as {
      setTimer(cb: () => void, ms: number): unknown;
      clearTimer(h: unknown): void;
      setIntervalTimer(cb: () => void, ms: number): unknown;
      clearIntervalTimer(h: unknown): void;
      setConnected(c: boolean): Promise<void>;
    };
    const a = ctx.i as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const cb = (): void => {};

    // Native timers are not cleared on unload — js-controller SIGKILLs over them.
    const t = port.setTimer(cb, 10);
    expect(a.setTimeout).toHaveBeenCalledWith(cb, 10);
    port.clearTimer(t);
    expect(a.clearTimeout).toHaveBeenCalledWith(t);
    const iv = port.setIntervalTimer(cb, 20);
    expect(a.setInterval).toHaveBeenCalledWith(cb, 20);
    port.clearIntervalTimer(iv);
    expect(a.clearInterval).toHaveBeenCalledWith(iv);

    // "Signed in" alone is half of info.connection — the stream must be up too.
    await port.setConnected(true);
    expect(ctx.i.states.get("info.connection")).toEqual({ val: false, ack: true });
    await ctx.auths[0].port.onSignedIn();
    (ctx.streams[0].deps.onConnected as (c: boolean) => void)(true);
    await settle();
    expect(ctx.i.states.get("info.connection")).toEqual({ val: true, ack: true });
  });

  it("initialises the translations before any object is created", async () => {
    const ctx = setup();
    const core = (await import("@iobroker/adapter-core")) as unknown as { I18n: { init: ReturnType<typeof vi.fn> } };
    core.I18n.init.mockClear();
    await ctx.i.onReady();
    // Channel and marker names are translation objects from admin/i18n; without
    // init they would come out as bare keys.
    expect(core.I18n.init).toHaveBeenCalledTimes(1);
    expect(core.I18n.init.mock.calls[0][0]).toBe(join("/opt/iobroker/node_modules/iobroker.homeconnect", "admin"));
  });

  it("gives the event stream the adapter's logger and managed timers", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    const deps = ctx.streams[0].deps as unknown as {
      baseUrl: string;
      log(level: "debug" | "info", msg: string): void;
      setTimer(cb: () => void, ms: number): unknown;
      clearTimer(h: unknown): void;
    };
    const a = ctx.i as unknown as Record<string, ReturnType<typeof vi.fn>>;

    expect(deps.baseUrl).toBe("https://api.home-connect.com");
    deps.log("info", "hello");
    expect(ctx.i.log.info).toHaveBeenCalledWith("hello");
    deps.log("debug", "quiet");
    expect(ctx.i.log.debug).toHaveBeenCalledWith("quiet");
    const t = deps.setTimer(() => {}, 30);
    expect(a.setTimeout).toHaveBeenCalled();
    deps.clearTimer(t);
    expect(a.clearTimeout).toHaveBeenCalledWith(t);
  });

  it("posts the OAuth form to the configured host", async () => {
    const ctx = setup();
    let poster: ((p: string, f: Record<string, string>) => Promise<unknown>) | undefined;
    const realMake = ctx.i.makeAuthController as (a: unknown, p: unknown) => unknown;
    ctx.i.makeAuthController = (auth: { post?: unknown }, p: unknown) => {
      poster = (auth as unknown as { post: (p: string, f: Record<string, string>) => Promise<unknown> }).post;
      return realMake(auth, p);
    };
    await ctx.i.onReady();
    await poster?.("/security/oauth/token", { grant_type: "refresh_token" });
    expect(httpMock.postForm).toHaveBeenCalledWith("https://api.home-connect.com", "/security/oauth/token", {
      grant_type: "refresh_token",
    });
  });

  it("does not re-issue a call when the refresh produced no usable token", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValue(failResult(401));
    ctx.auths[0].refreshNow.mockImplementation(() => {
      ctx.auths[0].accessToken = undefined;
      return Promise.resolve(true);
    });
    // A refresh that reports success but leaves no token would otherwise repeat
    // the call with `undefined` in the Authorization header.
    await expect(ctx.i.apiGet("/api/x")).resolves.toBeUndefined();
    expect(httpMock.getJson).toHaveBeenCalledTimes(1);

    ctx.auths[0].accessToken = "AT";
    httpMock.putJson.mockResolvedValue(failResult(401));
    await ctx.i.apiWrite({ method: "PUT", path: "/api/p", body: { key: "k" } });
    expect(httpMock.putJson).toHaveBeenCalledTimes(1);
  });

  it("skips the appliance read but still subscribes and opens the stream when the sync was never built", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    ctx.i.sync = undefined;
    await expect(ctx.auths[0].port.onSignedIn()).resolves.toBeUndefined();
    expect(ctx.i.subscribed).toEqual(["*"]);
  });

  it("names the failure when the API sent no message", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValue({ status: 503, ok: false, data: undefined, error: undefined });
    await ctx.i.apiGet("/api/x");
    // "GET /api/x failed: undefined" is a bug report nobody can act on.
    expect(ctx.i.log.warn).toHaveBeenCalledWith("GET /api/x failed: unknown");
  });

  it("adds Home Connect's own words to any other failure", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValue(
      failResult(400, { error: "SDK.Error.InvalidSettingState", description: "Setting cannot be changed now" }),
    );
    await ctx.i.apiGet("/api/x");
    expect(ctx.i.log.warn).toHaveBeenCalledWith(
      "GET /api/x failed: SDK.Error.InvalidSettingState (Setting cannot be changed now)",
    );
  });

  it("says which limit a 429 hit and for how long, in Home Connect's words", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValue({
      status: 429,
      ok: false,
      data: undefined,
      error: "429",
      description:
        'The rate limit "10 successive error calls in 10 minutes" was reached. Requests are blocked during the remaining period of 544 seconds.',
    });
    await ctx.i.apiGet("/api/x");
    expect(ctx.i.log.warn).toHaveBeenCalledWith(
      "Home Connect blocks requests for 9 min (limit: 10 successive error calls in 10 minutes) — the adapter waits and continues by itself; commands in that time are dropped.",
    );
  });
});

describe("Homeconnect moves through the fleet's building block", () => {
  interface MovePort {
    extendObject(id: string, obj: Record<string, unknown>): Promise<unknown>;
    setForeignObject(id: string, obj: Record<string, unknown>): Promise<unknown>;
    setState(id: string, state: Record<string, unknown>): Promise<unknown>;
    setStateChanged(id: string, state: Record<string, unknown>): Promise<unknown>;
    removeObject(id: string): Promise<void>;
    delState(id: string): Promise<void>;
    delObjectRecursive(id: string): Promise<void>;
    moveDatapoints(from: string, to: string, options?: { fill?: boolean }): Promise<{ blocked?: true }>;
    replaceDatapoints(from: string, successors: Map<string, string[]>): Promise<number>;
    openMove(id: string): string | undefined;
  }
  const portOf = (ctx: Ctx): MovePort => ctx.syncs[0].port as unknown as MovePort;
  const state = (extra: object = {}): Record<string, unknown> => ({
    type: "state",
    common: { name: "Door", type: "boolean", write: false, ...extra },
    native: {},
  });
  const membersOf = (ctx: Ctx, id: string): string[] =>
    (ctx.i.foreign.get(id)?.common as { members: string[] }).members;
  /**
   * An appliance's tree under the id an earlier version gave it.
   *
   * @param ctx the adapter under test
   */
  const oldTree = (ctx: Ctx): void => {
    ctx.i.objects.set("old", { type: "device", common: { name: "Oven" }, native: { haId: "HA-1" } });
    ctx.i.objects.set("old.status", { type: "channel", common: { name: "Status" }, native: {} });
    ctx.i.objects.set("old.status.door", state());
    ctx.i.states.set("old.status.door", { val: true, ack: true });
    ctx.i.foreign.set("enum.rooms.kitchen", { type: "enum", common: { members: ["homeconnect.0.old.status.door"] } });
  };

  it("moves a tree with its value and room, and neither writes the moved value again nor an unchanged object", async () => {
    const ctx = setup();
    oldTree(ctx);
    await ctx.i.onReady();
    const port = portOf(ctx);
    await port.moveDatapoints("old", "new");
    expect([...ctx.i.objects.keys()].filter(id => id.startsWith("old"))).toEqual([]);
    expect(ctx.i.states.get("new.status.door")).toEqual({ val: true, ack: true });
    expect(membersOf(ctx, "enum.rooms.kitchen")).toEqual(["homeconnect.0.new.status.door"]);
    ctx.i.setState.mockClear();
    ctx.i.extendObject.mockClear();
    await port.setStateChanged("new.status.door", { val: true, ack: true });
    await port.extendObject("new.status.door", state());
    expect(ctx.i.setState).not.toHaveBeenCalled();
    expect(ctx.i.extendObject).not.toHaveBeenCalled();
    // What went is forgotten: under the old id everything is written as new.
    await port.extendObject("old.status.door", state());
    await port.setStateChanged("old.status.door", { val: true, ack: true });
    expect(ctx.i.objects.has("old.status.door")).toBe(true);
    expect(ctx.i.setState).toHaveBeenCalledTimes(1);
  });

  it("hands a replaced tree's rooms to every successor and removes it", async () => {
    const ctx = setup();
    oldTree(ctx);
    ctx.i.objects.set("new.doors.door", state());
    ctx.i.objects.set("new.doors.doorLocked", state());
    await ctx.i.onReady();
    const port = portOf(ctx);
    const successors = ["homeconnect.0.new.doors.door", "homeconnect.0.new.doors.doorLocked"];
    // One old datapoint can have two successors (a door text became open + locked).
    await expect(port.replaceDatapoints("old", new Map([["homeconnect.0.old.status.door", successors]]))).resolves.toBe(
      2,
    );
    expect(membersOf(ctx, "enum.rooms.kitchen").sort()).toEqual(successors);
    expect([...ctx.i.objects.keys()].filter(id => id.startsWith("old"))).toEqual([]);
    // The removal is held: the same object under the old id is a new one.
    ctx.i.extendObject.mockClear();
    await port.extendObject("old.status.door", state());
    expect(ctx.i.extendObject).toHaveBeenCalledTimes(1);
  });

  it("goes on with an interrupted move before it reads its own tree", async () => {
    const ctx = setup();
    oldTree(ctx);
    // As a version before the building block noted it: without the namespace.
    ctx.i.objects.set("old", { type: "device", common: { name: "Oven" }, native: { haId: "HA-1", movingTo: "new" } });
    await ctx.i.onReady();
    expect([...ctx.i.objects.keys()].filter(id => id.startsWith("old"))).toEqual([]);
    expect(ctx.i.states.get("new.status.door")).toEqual({ val: true, ack: true });
    // It is finished — the tree is written as any other.
    expect(portOf(ctx).openMove("new.status.door")).toBeUndefined();
    ctx.i.extendObject.mockClear();
    await portOf(ctx).extendObject("new.status.door", state());
    expect(ctx.i.extendObject).not.toHaveBeenCalled();
  });

  /** A start whose move of `old` to `new` breaks off at the datapoint. */
  const brokenOff = async (): Promise<Ctx> => {
    const ctx = setup();
    oldTree(ctx);
    ctx.i.objects.set("old", { type: "device", common: { name: "Oven" }, native: { haId: "HA-1", movingTo: "new" } });
    const real = ctx.i.setForeignObject.getMockImplementation() as (id: string, obj: object) => Promise<unknown>;
    ctx.i.setForeignObject.mockImplementation((id: string, obj: object) =>
      id === "homeconnect.0.new.status.door" ? Promise.reject(new Error("objects db down")) : real(id, obj),
    );
    await ctx.i.onReady();
    ctx.i.setForeignObject.mockImplementation(real);
    return ctx;
  };

  it("writes on under the old id of a move that stays open, and nothing under the new one", async () => {
    const ctx = await brokenOff();
    const port = portOf(ctx);
    expect(port.openMove("old.status.door")).toBe("source");
    expect(port.openMove("new")).toBe("closed");
    // A sibling whose id only begins alike is no part of it.
    expect(port.openMove("newer.status.door")).toBeUndefined();

    await port.setState("old.status.door", { val: false, ack: true });
    expect(ctx.i.states.get("old.status.door")).toEqual({ val: false, ack: true });
    await port.extendObject("new.status.door", state());
    await port.setForeignObject("homeconnect.0.new.status.door", state());
    await port.setState("new.status.door", { val: true, ack: true });
    await port.setStateChanged("new.status.door", { val: true, ack: true });
    expect(ctx.i.objects.has("new.status.door")).toBe(false);
    expect(ctx.i.states.has("new.status.door")).toBe(false);
  });

  it("deletes nothing under the ids of a move that stays open", async () => {
    const ctx = await brokenOff();
    const port = portOf(ctx);
    const before = [...ctx.i.objects.keys()].filter(id => /^(old|new)/.test(id));
    await port.removeObject("old.status.door");
    await port.delObjectRecursive("old.status");
    await port.delObjectRecursive("old");
    await port.delObjectRecursive("new");
    expect([...ctx.i.objects.keys()].filter(id => /^(old|new)/.test(id))).toEqual(before);
  });

  it("keeps the old id of a move that breaks off in this run, and closes the new one until the next start", async () => {
    const ctx = setup();
    oldTree(ctx);
    await ctx.i.onReady();
    const port = portOf(ctx);
    ctx.i.setForeignObject.mockImplementation(() => Promise.reject(new Error("objects db down")));
    await expect(port.moveDatapoints("old", "new")).rejects.toThrow("objects db down");
    expect(port.openMove("old")).toBe("source");
    expect(port.openMove("new.status.door")).toBe("closed");
    expect(ctx.i.objects.has("old.status.door")).toBe(true);
  });

  it("deletes no tree or channel above a datapoint whose move broke off", async () => {
    const ctx = setup();
    oldTree(ctx);
    await ctx.i.onReady();
    const port = portOf(ctx);
    const real = ctx.i.setForeignObject.getMockImplementation() as (id: string, obj: object) => Promise<unknown>;
    ctx.i.setForeignObject.mockImplementation(() => Promise.reject(new Error("objects db down")));
    await expect(port.moveDatapoints("old.status.door", "old.doors.door")).rejects.toThrow("objects db down");
    ctx.i.setForeignObject.mockImplementation(real);
    await port.delObjectRecursive("old");
    await port.removeObject("old.status");
    expect(ctx.i.objects.has("old.status.door")).toBe(true);
    expect(ctx.i.objects.has("old.status")).toBe(true);
    // Beside the open move nothing is held back.
    ctx.i.objects.set("other", { type: "device", common: { name: "Hob" }, native: {} });
    await port.delObjectRecursive("other");
    expect(ctx.i.objects.has("other")).toBe(false);
  });

  it("moves nothing onto an id something else holds, and leaves both as they are", async () => {
    const ctx = setup();
    oldTree(ctx);
    ctx.i.objects.set("new", { type: "folder", common: { name: "Another" }, native: {} });
    await ctx.i.onReady();
    await expect(portOf(ctx).moveDatapoints("old", "new")).resolves.toMatchObject({ blocked: true });
    expect(ctx.i.objects.has("old.status.door")).toBe(true);
    expect(ctx.i.objects.get("new")).toMatchObject({ type: "folder" });
    expect(portOf(ctx).openMove("old")).toBeUndefined();
  });

  it("leaves a filled target writable when the fill breaks off — it was the adapter's own before", async () => {
    const ctx = setup();
    oldTree(ctx);
    ctx.i.objects.set("new", { type: "device", common: { name: "Oven" }, native: { haId: "HA-1" } });
    await ctx.i.onReady();
    const port = portOf(ctx);
    const real = ctx.i.setForeignObject.getMockImplementation() as (id: string, obj: object) => Promise<unknown>;
    ctx.i.setForeignObject.mockImplementation(() => Promise.reject(new Error("objects db down")));
    await expect(port.moveDatapoints("old", "new", { fill: true })).rejects.toThrow("objects db down");
    ctx.i.setForeignObject.mockImplementation(real);
    expect(port.openMove("new")).toBeUndefined();
  });
});

describe("Homeconnect connection test (settings panel button)", () => {
  /** A signed-in adapter with the stream up, ready to be tested. */
  async function signedIn(): Promise<Ctx> {
    const ctx = setup();
    await ctx.i.onReady();
    await (ctx.auths[0].port.setConnected as (c: boolean) => Promise<void>)(true);
    await ctx.auths[0].port.onSignedIn();
    (ctx.streams[0].deps.onConnected as (c: boolean) => void)(true);
    await settle();
    return ctx;
  }

  it("makes a REAL request and reports the appliance count from that answer", async () => {
    const ctx = await signedIn();
    httpMock.getJson.mockResolvedValue(
      okResult({
        homeappliances: [
          { haId: "A", connected: true },
          { haId: "B", connected: false },
          { haId: "C", connected: true },
        ],
      }),
    );
    const answer = await ctx.i.checkConnection();
    expect(httpMock.getJson).toHaveBeenCalledWith(
      "https://api.home-connect.com",
      "/api/homeappliances",
      "AT",
      undefined,
    );
    // Every word is backed by the check: the count and the connected number come
    // from THIS response, "live updates" from the stream's actual state.
    expect(answer).toEqual({
      result: "Signed in — Home Connect listed 3 appliance(s), 2 of them connected right now. Live updates: connected.",
    });
  });

  it("says when the sign-in works but live updates are down, with the stream's own reason", async () => {
    const ctx = await signedIn();
    (ctx.streams[0].deps.onConnected as (c: boolean) => void)(false);
    ctx.streams[0].lastError = "status 503";
    httpMock.getJson.mockResolvedValue(okResult({ homeappliances: [] }));
    const answer = await ctx.i.checkConnection();
    expect(answer).toEqual({
      result:
        "Signed in — Home Connect listed 0 appliance(s), 0 of them connected right now. Live updates: NOT connected (status 503) — the adapter keeps retrying.",
    });
  });

  it("refreshes once on a 401 and reports a rejected login when that does not help", async () => {
    const ctx = await signedIn();
    httpMock.getJson.mockResolvedValueOnce(failResult(401)).mockResolvedValueOnce(okResult({ homeappliances: [] }));
    ctx.auths[0].refreshNow.mockImplementation(() => {
      ctx.auths[0].accessToken = "FRESH";
      return Promise.resolve(true);
    });
    await expect(ctx.i.checkConnection()).resolves.toMatchObject({ result: expect.stringContaining("listed 0") });
    expect(httpMock.getJson.mock.calls[1][2]).toBe("FRESH");

    httpMock.getJson.mockResolvedValue(failResult(401));
    ctx.auths[0].refreshNow.mockResolvedValue(false);
    // "Signed in" must never be claimed from a token the server just rejected.
    await expect(ctx.i.checkConnection()).resolves.toEqual({
      error: "Home Connect rejected the login (HTTP 401) — a new sign-in is required.",
    });
  });

  it("answers in the system language (fleet suite D14)", async () => {
    const ctx = await signedIn();
    const { I18n } = await import("@iobroker/adapter-core");
    const translate = I18n.translate as unknown as ReturnType<typeof vi.fn>;
    translate.mockClear();
    httpMock.getJson.mockResolvedValue({ status: 0, ok: false, data: undefined, error: "network_error: ECONNREFUSED" });
    await ctx.i.checkConnection();
    expect(translate).toHaveBeenCalledWith("ctUnreachable", "network_error: ECONNREFUSED");
  });

  it("names a network failure and an unexpected answer instead of calling them fine", async () => {
    const ctx = await signedIn();
    httpMock.getJson.mockResolvedValue({ status: 0, ok: false, data: undefined, error: "network_error: ECONNREFUSED" });
    await expect(ctx.i.checkConnection()).resolves.toEqual({
      error: "Home Connect is not reachable: network_error: ECONNREFUSED",
    });
    httpMock.getJson.mockResolvedValue(failResult(503, { error: "SDK.Error.Unavailable" }));
    await expect(ctx.i.checkConnection()).resolves.toEqual({
      error: "Home Connect answered HTTP 503: SDK.Error.Unavailable",
    });
    for (const body of [{ something: "else" }, { homeappliances: "none" }]) {
      httpMock.getJson.mockResolvedValue(okResult(body));
      await expect(ctx.i.checkConnection()).resolves.toMatchObject({
        error: expect.stringContaining("not with an appliance list"),
      });
    }
  });

  it("does not spend a request during a rate-limit pause, and says so", async () => {
    const ctx = await signedIn();
    ctx.i.gate.blockedUntil.set(API, Date.now() + 30_000);
    httpMock.getJson.mockClear();
    await expect(ctx.i.checkConnection()).resolves.toMatchObject({
      error: expect.stringContaining("paused after a rate limit"),
    });
    expect(httpMock.getJson).not.toHaveBeenCalled();
  });

  it("explains what is missing before any sign-in", async () => {
    const noCreds = setup({ clientID: "" });
    await noCreds.i.onReady();
    await expect(noCreds.i.checkConnection()).resolves.toMatchObject({
      error: expect.stringContaining("No Client ID configured"),
    });

    const ctx = setup();
    await ctx.i.onReady();
    ctx.auths[0].accessToken = undefined;
    await expect(ctx.i.checkConnection()).resolves.toMatchObject({
      error: expect.stringContaining("no Home Connect login is stored"),
    });
    // an emptied link is none
    ctx.i.states.set("auth.verificationUrl", { val: "", ack: true });
    await expect(ctx.i.checkConnection()).resolves.toMatchObject({
      error: expect.stringContaining("no Home Connect login is stored"),
    });
    ctx.i.states.set("auth.verificationUrl", { val: "https://verify?code=1", ack: true });
    await expect(ctx.i.checkConnection()).resolves.toMatchObject({
      error: expect.stringContaining("open the sign-in link"),
    });
    expect(httpMock.getJson).not.toHaveBeenCalled();
  });

  it("answers the panel's message with the test result, and unknown commands with an error", async () => {
    const ctx = await signedIn();
    httpMock.getJson.mockResolvedValue(okResult({ homeappliances: [] }));
    await ctx.i.onMessage({ command: "checkConnection", from: "system.adapter.admin.0", callback: { id: 1 } });
    expect(ctx.i.sendTo).toHaveBeenCalledWith(
      "system.adapter.admin.0",
      "checkConnection",
      { result: expect.stringContaining("Signed in") },
      { id: 1 },
    );
    await ctx.i.onMessage({ command: "somethingElse", from: "system.adapter.admin.0", callback: { id: 2 } });
    expect(ctx.i.sendTo).toHaveBeenLastCalledWith(
      "system.adapter.admin.0",
      "somethingElse",
      { error: "Unknown command: somethingElse" },
      { id: 2 },
    );
    // Without a callback there is nobody to answer — and nothing throws.
    ctx.i.sendTo.mockClear();
    await ctx.i.onMessage({ command: "checkConnection", from: "x" });
    expect(ctx.i.sendTo).not.toHaveBeenCalled();
  });

  it("passes the panel's sign-in buttons to the sign-in and answers with what happened", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.i.onMessage({ command: "requestSignIn", from: "system.adapter.admin.0", callback: { id: 3 } });
    expect(ctx.auths[0].requestSignIn).toHaveBeenCalledTimes(1);
    expect(ctx.i.sendTo).toHaveBeenLastCalledWith(
      "system.adapter.admin.0",
      "requestSignIn",
      { result: "A new sign-in link was requested." },
      { id: 3 },
    );
    await ctx.i.onMessage({ command: "resetLogin", from: "system.adapter.admin.0", callback: { id: 4 } });
    expect(ctx.auths[0].resetLogin).toHaveBeenCalledTimes(1);
    expect(ctx.auths[0].requestSignIn).toHaveBeenCalledTimes(1);
  });

  it("says what is missing when a sign-in button is pressed without a client id", async () => {
    const ctx = setup({ clientID: "" });
    await ctx.i.onReady();
    await ctx.i.onMessage({ command: "resetLogin", from: "system.adapter.admin.0", callback: { id: 5 } });
    expect(ctx.i.sendTo).toHaveBeenLastCalledWith(
      "system.adapter.admin.0",
      "resetLogin",
      { error: "No Client ID configured — enter it above and save first." },
      { id: 5 },
    );
  });

  it("publishes the sign-in half on its own for the panel", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await (ctx.auths[0].port.setConnected as (c: boolean) => Promise<void>)(true);
    // Signed in, stream not up: the panel must be able to show exactly that.
    expect(ctx.i.states.get("auth.signedIn")).toEqual({ val: true, ack: true });
    expect(ctx.i.states.get("info.connection")).toEqual({ val: false, ack: true });
  });
});

describe("findings of the 2026-09-04 audit", () => {
  it("names its own manifest objects on every start", async () => {
    const ctx = setup();
    await ctx.i.onReady();

    // js-controller applies the manifest at each start, but preserves
    // common.name — a rename would reach new installations only. The adapter
    // owns its datapoints, so it writes name and explanation itself.
    for (const id of [
      "auth",
      "auth.verificationUrl",
      "auth.signedIn",
      "info",
      "info.connection",
      "info.devicesTotal",
      "info.devicesOnline",
      "info.devicesAllOnline",
    ]) {
      expect(ctx.i.objects.get(id), id).toBeDefined();
      expect((ctx.i.objects.get(id) as { common: { name: unknown } }).common.name).toBeDefined();
    }
    // The states carry an explanation too; the two channels have nothing to explain.
    expect((ctx.i.objects.get("info.connection") as { common: { desc: unknown } }).common.desc).toBeDefined();
    expect((ctx.i.objects.get("info") as { common: Record<string, unknown> }).common.desc).toBeUndefined();
  });

  it("names them even when no credentials are configured yet", async () => {
    const ctx = setup({ clientID: "", clientSecret: "" });
    await ctx.i.onReady();

    // A fresh instance ends its start until the user enters the credentials — its
    // objects must still carry readable names in the object browser.
    expect(ctx.i.objects.get("info.connection")).toBeDefined();
    expect(ctx.i.log.error).toHaveBeenCalled();
  });

  it("stops the start-up chain when the adapter is shutting down", async () => {
    const ctx = setup();
    // A stop right after start: each local step takes a while. Without the guard
    // the tree moves and the label repair keep WRITING OBJECTS after onUnload
    // already reported done.
    withSync(ctx, s =>
      s.migrateDeviceIds.mockImplementation(() => {
        ctx.i.onUnload(() => undefined);
        return Promise.resolve(undefined);
      }),
    );
    await ctx.i.onReady();
    const sync = ctx.syncs[0];

    expect(ctx.auths).toHaveLength(0);
    expect(sync.migrateDeviceIds).toHaveBeenCalledTimes(1);
    expect(sync.migrateRenamedStates).not.toHaveBeenCalled();
    expect(sync.primeFromObjects).not.toHaveBeenCalled();
    expect(sync.syncAppliances).not.toHaveBeenCalled();
    expect(ctx.i.subscribed).toEqual([]);
  });

  it("runs the whole start-up chain in order when it is not shutting down", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const sync = ctx.syncs[0];
    await ctx.auths[0].port.onSignedIn();

    // The order matters: both migrations before priming (the in-memory maps must
    // only ever see current ids), the unreachable stamp before the first cloud call.
    const order = [
      sync.migrateDeviceIds,
      sync.migrateRenamedStates,
      sync.primeFromObjects,
      sync.markAllUnreachable,
      sync.syncAppliances,
    ].map(fn => fn.mock.invocationCallOrder[0]);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order.every(n => typeof n === "number")).toBe(true);
    expect(ctx.i.subscribed).toEqual(["*"]);
  });
});

describe("Homeconnect event-stream outage", () => {
  /**
   * Boot an adapter, sign it in and bring the stream up once — the state a live
   * instance is in before anything goes wrong.
   *
   * @returns the context plus the stream's onConnected callback
   */
  async function running(): Promise<{ ctx: Ctx; onConnected: (c: boolean) => void }> {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_700_000_000_000);
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    await settle();
    const onConnected = ctx.streams[0].deps.onConnected as unknown as (c: boolean) => void;
    onConnected(true);
    await settle();
    return { ctx, onConnected };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("re-reads the appliances after an outage long enough to have lost something", async () => {
    const { ctx, onConnected } = await running();
    expect(ctx.syncs[0].syncAppliances).toHaveBeenCalledTimes(1);

    onConnected(false);
    await settle();
    vi.setSystemTime(Date.now() + 120_000);
    onConnected(true);
    await settle();

    // Home Connect sends no snapshot on reconnect: without this the tree keeps
    // its pre-outage values while info.connection turns green again.
    expect(ctx.syncs[0].syncAppliances).toHaveBeenCalledTimes(2);
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("Live updates were interrupted for 120 s"));
    // An outage and its return are a state (info.connection), not a line above debug.
    expect(ctx.i.log.info).not.toHaveBeenCalledWith(expect.stringContaining("Live updates were interrupted"));
    expect(ctx.i.log.info).not.toHaveBeenCalledWith(expect.stringContaining("held back"));
  });

  it("measures an outage the keep-alive watchdog noticed from the last traffic, not from the abort", async () => {
    const { ctx } = await running();
    expect(ctx.syncs[0].syncAppliances).toHaveBeenCalledTimes(1);
    const onConnected = ctx.streams[0].deps.onConnected as unknown as (c: boolean, quietSince?: number) => void;

    // The connection went silent 130 s ago; the watchdog aborts only now and the
    // reconnect follows 5 s later. Counted from the abort, the outage looked like
    // 5 s and nothing was re-read — 130 s of events were simply missing.
    vi.setSystemTime(Date.now() + 600_000);
    const quietSince = Date.now() - 130_000;
    onConnected(false, quietSince);
    await settle();
    vi.setSystemTime(Date.now() + 5_000);
    onConnected(true);
    await settle();

    expect(ctx.syncs[0].syncAppliances).toHaveBeenCalledTimes(2);
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("Live updates were interrupted for 135 s"));
  });

  it("says so when the re-read was held back by the request quota", async () => {
    // Measured live 2026-09-23: a 925 s outage was re-read 21 minutes after the
    // stream came back — the info line read as if it had happened right away.
    const { ctx, onConnected } = await running();
    onConnected(false);
    await settle();
    vi.setSystemTime(Date.now() + 120_000);
    onConnected(true);
    await settle();
    onConnected(false);
    await settle();
    vi.setSystemTime(Date.now() + 120_000);
    onConnected(true);
    await settle();
    expect(ctx.i.log.debug).toHaveBeenCalledWith("re-read after the stream outage deferred by 3480 s (request quota).");
    await fireLastTimer(ctx);
    expect(ctx.i.log.debug).toHaveBeenCalledWith(
      "Live updates were interrupted for 120 s — re-read the appliances (held back 58 min to protect the daily request quota).",
    );
  });

  it("A7: a hold-back under a minute says seconds, not '1 min'", async () => {
    const { ctx, onConnected } = await running();
    onConnected(false);
    await settle();
    vi.setSystemTime(Date.now() + 120_000);
    onConnected(true);
    await settle();
    // The next outage ends 30 s before the cooldown runs out.
    onConnected(false);
    await settle();
    vi.setSystemTime(Date.now() + 60 * 60_000 - 30_000);
    onConnected(true);
    await settle();
    await fireLastTimer(ctx);
    expect(ctx.i.log.debug).toHaveBeenCalledWith(
      expect.stringContaining("(held back 30 s to protect the daily request quota)"),
    );
  });

  it("neither announces nor cools down a catch-up that never reached the cloud", async () => {
    const { ctx, onConnected } = await running();
    // The appliance list is unreachable (expired token, no internet) — the sync
    // returns having learned nothing, one request spent.
    ctx.syncs[0].syncAppliances.mockResolvedValue(false);

    onConnected(false);
    await settle();
    vi.setSystemTime(Date.now() + 120_000);
    onConnected(true);
    await settle();

    expect(ctx.syncs[0].syncAppliances).toHaveBeenCalledTimes(2);
    // No "re-read the appliances" line for a re-read that did not happen.
    expect(ctx.i.log.debug).not.toHaveBeenCalledWith(expect.stringContaining("Live updates were interrupted"));

    // And the cooldown did NOT start: the very next outage tries again instead of
    // leaving the tree on its pre-outage state for another 57 minutes.
    ctx.syncs[0].syncAppliances.mockImplementation(listCame);
    onConnected(false);
    await settle();
    vi.setSystemTime(Date.now() + 120_000);
    onConnected(true);
    await settle();
    expect(ctx.syncs[0].syncAppliances).toHaveBeenCalledTimes(3);
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("Live updates were interrupted"));
  });

  it("writes the two markers only when they actually change", async () => {
    const { ctx } = await running();
    const writes = (id: string): number => ctx.i.writeLog.filter(w => w.id === id).length;
    // Bring both halves up first — THAT write is a real change.
    await (ctx.auths[0].port.setConnected as (c: boolean) => Promise<void>)(true);
    await settle();
    const connBefore = writes("info.connection");
    const signedBefore = writes("auth.signedIn");
    expect(connBefore).toBeGreaterThan(0);

    // Now a routine token refresh: same values, so NOTHING may be written.
    // Writing unconditionally puts a change event and a history entry on every
    // token refresh (the check runs every ten minutes).
    await (ctx.auths[0].port.setConnected as (c: boolean) => Promise<void>)(true);
    await settle();
    expect(writes("info.connection")).toBe(connBefore);
    expect(writes("auth.signedIn")).toBe(signedBefore);
  });

  it("does not run a deferred re-read that comes due after the stop", async () => {
    const { ctx, onConnected } = await running();
    // Use up the hour, then queue a deferred re-read inside the cooldown.
    onConnected(false);
    await settle();
    vi.setSystemTime(Date.now() + 120_000);
    onConnected(true);
    await settle();
    onConnected(false);
    await settle();
    vi.setSystemTime(Date.now() + 120_000);
    onConnected(true);
    await settle();
    const [deferred, wait] = (ctx.i.setTimeout.mock.calls.at(-1) ?? []) as [(() => void)?, number?];
    expect(deferred).toBeTypeOf("function");
    const before = ctx.syncs[0].syncAppliances.mock.calls.length;

    // The instance stops, and only THEN the deferred callback fires — a timer
    // callback already queued still arrives. Syncing now writes objects past the
    // teardown and re-opens what onUnload just closed.
    ctx.i.onUnload(() => undefined);
    vi.setSystemTime(Date.now() + Number(wait));
    deferred?.();
    await settle();
    expect(ctx.syncs[0].syncAppliances.mock.calls.length).toBe(before);
  });

  it("does not defer a second re-read onto a timer nobody clears", async () => {
    const { ctx, onConnected } = await running();
    // First outage uses up the hour.
    onConnected(false);
    await settle();
    vi.setSystemTime(Date.now() + 120_000);
    onConnected(true);
    await settle();
    expect(ctx.syncs[0].syncAppliances).toHaveBeenCalledTimes(2);

    // Two more outages INSIDE the cooldown: the due re-read is deferred, but only
    // ONE timer may exist — onUnload clears a single handle, so a second one would
    // fire on a shut-down instance.
    const timers = (): number => ctx.i.setTimeout.mock.calls.length;
    onConnected(false);
    await settle();
    vi.setSystemTime(Date.now() + 120_000);
    onConnected(true);
    await settle();
    const afterFirst = timers();
    onConnected(false);
    await settle();
    vi.setSystemTime(Date.now() + 120_000);
    onConnected(true);
    await settle();
    expect(timers()).toBe(afterFirst);
  });

  it("does not re-read on the first connect of a run", async () => {
    const { ctx } = await running();
    // The start-up chain has just read everything — doing it again is a wasted
    // request out of a 1000/day quota.
    expect(ctx.syncs[0].syncAppliances).toHaveBeenCalledTimes(1);
  });

  it("re-reads after a FIRST connect that only succeeded after a long wait", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_700_000_000_000);
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    await settle();
    const onConnected = ctx.streams[0].deps.onConnected as unknown as (c: boolean) => void;
    // The start read the appliances at t=0, the stream comes up minutes later: what changed in between was never sent.
    onConnected(false);
    await settle();
    vi.setSystemTime(Date.now() + 300_000);
    onConnected(true);
    await settle();
    expect(ctx.syncs[0].syncAppliances).toHaveBeenCalledTimes(2);
  });

  it("does not re-read after a short drop", async () => {
    const { ctx, onConnected } = await running();
    onConnected(false);
    await settle();
    vi.setSystemTime(Date.now() + 10_000);
    onConnected(true);
    await settle();
    // A clean transport drop reconnects in ~5 s; nothing meaningful is lost.
    expect(ctx.syncs[0].syncAppliances).toHaveBeenCalledTimes(1);
  });

  it("counts the outage from the FIRST down report, not the last", async () => {
    const { ctx, onConnected } = await running();
    // The stream reports "down" again before every reconnect attempt.
    onConnected(false);
    await settle();
    vi.setSystemTime(Date.now() + 100_000);
    onConnected(false);
    await settle();
    onConnected(true);
    await settle();
    expect(ctx.syncs[0].syncAppliances).toHaveBeenCalledTimes(2);
  });

  it("defers a second re-read into the next cooldown window instead of dropping it", async () => {
    const { ctx, onConnected } = await running();
    onConnected(false);
    await settle();
    vi.setSystemTime(Date.now() + 120_000);
    onConnected(true);
    await settle();
    expect(ctx.syncs[0].syncAppliances).toHaveBeenCalledTimes(2);

    // A second outage right after: re-reading now would let a flapping stream
    // spend 4608 requests a day against a quota of 1000.
    ctx.i.setTimeout.mockClear();
    onConnected(false);
    await settle();
    vi.setSystemTime(Date.now() + 120_000);
    onConnected(true);
    await settle();
    expect(ctx.syncs[0].syncAppliances).toHaveBeenCalledTimes(2);

    // But it is DEFERRED, not dropped — a dropped one would leave the tree stale
    // exactly when it must not be.
    await fireLastTimer(ctx);
    expect(ctx.syncs[0].syncAppliances).toHaveBeenCalledTimes(3);
  });

  it("takes one last chance at storing a rotated token on unload", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    const auth = ctx.auths[0];
    await new Promise<void>(resolve => ctx.i.onUnload(resolve));
    // Home Connect kills the previous refresh token the moment it hands out a new
    // one — a rotated token the database refused earlier must get this last write,
    // or the next start asks the user for a fresh sign-in.
    expect(auth.persistPendingToken).toHaveBeenCalledTimes(1);
  });

  it("cancels a deferred re-read on unload", async () => {
    const { ctx, onConnected } = await running();
    onConnected(false);
    await settle();
    vi.setSystemTime(Date.now() + 120_000);
    onConnected(true);
    await settle();
    onConnected(false);
    await settle();
    vi.setSystemTime(Date.now() + 120_000);
    onConnected(true);
    await settle();
    expect(ctx.i.live.resyncTimer).toBeDefined();

    await new Promise<void>(resolve => ctx.i.onUnload(resolve));
    // A timer left running fires into a stopped instance ("setTimeout called,
    // but adapter is shutting down").
    expect(ctx.i.clearTimeout).toHaveBeenCalled();
    expect(ctx.i.live.resyncTimer).toBeUndefined();
  });

  it("opens no event stream when the stop arrives while it is still subscribing", async () => {
    // Between the last `terminating` check and startEventStream() there is an
    // await (subscribeStatesAsync). A stop landing in that window must not leave
    // a live stream behind on a shut-down instance — the guard sits in
    // startEventStream itself, not only in onAuthenticated.
    const ctx = setup();
    // Without a list the stream opens only after the subscription.
    withSync(ctx, sync => sync.syncAppliances.mockResolvedValue(false));
    await ctx.i.onReady();
    ctx.i.subscribeStatesAsync.mockImplementation(() => {
      // The host stops the instance while the subscription is still in flight.
      ctx.i.onUnload(() => undefined);
      return Promise.resolve();
    });
    await ctx.auths[0].port.onSignedIn();
    await settle();

    expect(ctx.streams).toHaveLength(0);
    expect(ctx.i.eventStream).toBeUndefined();
  });
});

describe("Homeconnect findings of the 2026-09-15 audit", () => {
  it("stops the sync before the markers are written on unload", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    const sync = ctx.syncs[0];
    const order: string[] = [];
    sync.stop.mockImplementation(() => order.push("stop"));
    sync.markAllUnreachable.mockImplementation(() => (order.push("markers"), Promise.resolve(undefined)));
    await new Promise<void>(resolve => ctx.i.onUnload(() => (order.push("callback"), resolve())));
    // A pass still in flight would otherwise mark appliances online AFTER the
    // offline stamp — measured: two of four stayed green after a stop.
    expect(order).toEqual(["stop", "markers", "callback"]);
  });

  it("reports a failing start-up step as its own error", async () => {
    const ctx = setup();
    withSync(ctx, s => s.primeFromObjects.mockRejectedValue(new Error("Connection is closed.")));
    await expect(ctx.i.onReady()).resolves.toBeUndefined();
    expect(ctx.i.log.error).toHaveBeenCalledWith("Start failed: priming: Connection is closed.");
    expect(ctx.i.log.error).toHaveBeenCalledTimes(1);
    expect(ctx.i.log.warn).not.toHaveBeenCalled();
    // The chain stops at the failed step — no sign-in, no sync, no stream.
    expect(ctx.auths).toHaveLength(0);
    expect(ctx.syncs[0].syncAppliances).not.toHaveBeenCalled();
    expect(ctx.streams).toHaveLength(0);
  });

  it("logs a start-up error during the teardown at debug only", async () => {
    const ctx = setup();
    withSync(ctx, s =>
      s.primeFromObjects.mockImplementation(() => {
        ctx.i.onUnload(() => undefined);
        return Promise.reject(new Error("Connection is closed."));
      }),
    );
    await expect(ctx.i.onReady()).resolves.toBeUndefined();
    expect(ctx.i.log.error).not.toHaveBeenCalled();
    expect(ctx.i.log.debug).toHaveBeenCalledWith("Start ended by the stop: priming: Connection is closed.");
    expect(ctx.i.terminate).not.toHaveBeenCalled();
  });
});

describe("Homeconnect REST log dedup per endpoint kind (2026-09-15, F10)", () => {
  it("warns once for an outage that hits every appliance and setting, and recovers once", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValue(failResult(503));
    for (const path of [
      "/api/homeappliances/HA-1/settings/BSH.Common.Setting.PowerState",
      "/api/homeappliances/HA-1/settings/BSH.Common.Setting.ChildLock",
      "/api/homeappliances/HA-2/settings/BSH.Common.Setting.PowerState",
      "/api/homeappliances/HA-2/status",
    ]) {
      await ctx.i.apiGet(path);
    }
    // Measured before the fix: one warning per path (25 for a single 503 over a
    // start-up), then 25 "succeeded again" lines. Now one per endpoint kind.
    const warns = ctx.i.log.warn.mock.calls.map(c => String(c[0]));
    expect(warns.filter(m => m.includes("/settings/"))).toHaveLength(1);
    expect(warns.filter(m => m.includes("/status"))).toHaveLength(1);
    // The line itself still names the real path.
    expect(warns[0]).toContain("/HA-1/settings/BSH.Common.Setting.PowerState");

    httpMock.getJson.mockResolvedValue(okResult());
    ctx.i.log.info.mockClear();
    await ctx.i.apiGet("/api/homeappliances/HA-2/settings/BSH.Common.Setting.ChildLock");
    await ctx.i.apiGet("/api/homeappliances/HA-1/settings/BSH.Common.Setting.PowerState");
    expect(ctx.i.log.info.mock.calls.filter(c => String(c[0]).includes("succeeded."))).toHaveLength(1);
  });
});

describe("Homeconnect §7 improvements (2026-09-15)", () => {
  it("kicks a waiting event stream when the user signs in again at runtime", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    expect(ctx.streams).toHaveLength(1);
    // A re-sign-in (revoked login → device flow → user confirms) runs the
    // sign-in callback again. The stream exists and used to be left alone —
    // waiting out a backoff of up to 300 s for a token that was already there.
    await ctx.auths[0].port.onSignedIn();
    expect(ctx.streams).toHaveLength(1);
    expect(ctx.streams[0].reconnectNow).toHaveBeenCalledTimes(1);
  });

  it("spaces two REST requests at least 100 ms apart", async () => {
    vi.useFakeTimers();
    try {
      const ctx = setup();
      await ctx.i.onReady();
      httpMock.getJson.mockResolvedValue(okResult());
      const first = ctx.i.apiGet("/api/a");
      const second = ctx.i.apiGet("/api/b");
      await vi.advanceTimersByTimeAsync(0);
      expect(httpMock.getJson).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(99);
      expect(httpMock.getJson).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(httpMock.getJson).toHaveBeenCalledTimes(2);
      await Promise.all([first, second]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("spaces three queued requests 100 ms apart each — one queue hands out the places", async () => {
    vi.useFakeTimers();
    try {
      const ctx = setup();
      await ctx.i.onReady();
      httpMock.getJson.mockResolvedValue(okResult());
      ctx.i.setTimeout.mockClear();
      const all = ["/api/a", "/api/b", "/api/c"].map(p => ctx.i.apiGet(p));
      await vi.advanceTimersByTimeAsync(100);
      expect(httpMock.getJson).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(100);
      expect(httpMock.getJson).toHaveBeenCalledTimes(3);
      await Promise.all(all);
      // One wait per gap: a second hand-out loop would arm its own timer for the same place.
      expect(ctx.i.setTimeout.mock.calls.map(([, ms]) => ms)).toEqual([100, 100]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not send a request whose spacing wait ran into the teardown", async () => {
    vi.useFakeTimers();
    try {
      const ctx = setup();
      await ctx.i.onReady();
      httpMock.getJson.mockResolvedValue(okResult());
      void ctx.i.apiGet("/api/a");
      const second = ctx.i.apiGet("/api/b");
      await vi.advanceTimersByTimeAsync(0);
      ctx.i.onUnload(() => undefined);
      await vi.advanceTimersByTimeAsync(100);
      await expect(second).resolves.toBeUndefined();
      expect(httpMock.getJson).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a place asked for during the teardown at once, without arming a wait", async () => {
    vi.useFakeTimers();
    try {
      const ctx = setup();
      await ctx.i.onReady();
      httpMock.getJson.mockResolvedValue(okResult());
      await ctx.i.apiGet("/api/a");
      ctx.i.onUnload(() => undefined);
      ctx.i.setTimeout.mockClear();
      // The gap after /api/a is still open — the adapter's timer refuses during shutdown and its promise would
      // never settle, so the queue must not wait at all.
      const place = (ctx.i.gate as unknown as { spaceRequests(kind?: string): Promise<unknown> }).spaceRequests(
        "write",
      );
      await vi.advanceTimersByTimeAsync(0);
      await expect(place).resolves.toBeUndefined();
      expect(ctx.i.setTimeout).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Homeconnect findings of the 2026-09-24 audit", () => {
  it("says on error where the start-up chain broke when the state subscription fails", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    ctx.i.subscribeStatesAsync.mockRejectedValueOnce(new Error("objects db down"));
    await expect(ctx.auths[0].port.onSignedIn()).resolves.toBeUndefined();
    expect(ctx.i.log.error).toHaveBeenCalledWith("Start-up failed at the state subscription: objects db down");
  });

  it("F2: starts the subscription and the event stream even when the appliance sync fails", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    ctx.syncs[0].syncAppliances.mockRejectedValue(new TypeError("terminated"));
    await expect(ctx.auths[0].port.onSignedIn()).resolves.toBeUndefined();
    expect(ctx.i.log.error).toHaveBeenCalledWith(
      "Setting up the appliances failed: terminated — live updates start anyway.",
    );
    // Before: signed in, but no stream and no write path until a restart.
    expect(ctx.i.subscribed).toEqual(["*"]);
    expect(ctx.streams).toHaveLength(1);
    expect(ctx.streams[0].start).toHaveBeenCalled();
  });
});

describe("Homeconnect findings of the 2026-09-24 audit (unload, 401)", () => {
  it("F18: reports done only after every final write, even when the first one is rejected", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    const order: string[] = [];
    // The first final write goes through setStateChangedAsync (the fake's objects carry no read-only flag).
    (
      ctx.i as unknown as { setStateChangedAsync: ReturnType<typeof vi.fn> }
    ).setStateChangedAsync.mockImplementationOnce(() => Promise.reject(new Error("db gone")));
    let finishMarkers: () => void = () => undefined;
    ctx.syncs[0].markAllUnreachable.mockImplementation(
      () =>
        new Promise<void>(resolve => {
          finishMarkers = () => {
            order.push("markers");
            resolve();
          };
        }),
    );
    const done = new Promise<void>(resolve => ctx.i.onUnload(() => (order.push("callback"), resolve())));
    await settle();
    // Promise.all gave up at the rejected write and fired the callback here.
    expect(order).toEqual([]);
    finishMarkers();
    await done;
    expect(order).toEqual(["markers", "callback"]);
    expect(ctx.i.log.debug).toHaveBeenCalledWith("Final shutdown write failed: db gone");
  });

  it("F12: waits for a token request in flight before storing the pending token", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const order: string[] = [];
    let finish: () => void = () => undefined;
    ctx.auths[0].settle.mockImplementation(
      () =>
        new Promise<void>(resolve => {
          finish = () => {
            order.push("settled");
            resolve();
          };
        }),
    );
    ctx.auths[0].persistPendingToken.mockImplementation(() => (order.push("persist"), Promise.resolve()));
    const done = new Promise<void>(resolve => ctx.i.onUnload(() => (order.push("callback"), resolve())));
    await settle();
    expect(order).toEqual([]);
    finish();
    await done;
    expect(order).toEqual(["settled", "persist", "callback"]);
  });

  it("C12: a 401 after someone else already refreshed retries with the new token, no second refresh", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockImplementationOnce(() => {
      // The token rotated while this request was on its way.
      ctx.auths[0].accessToken = "AT2";
      return Promise.resolve(failResult(401));
    });
    httpMock.getJson.mockResolvedValueOnce(okResult({ x: 1 }));
    await expect(ctx.i.apiGet("/api/homeappliances")).resolves.toEqual({ x: 1 });
    expect(ctx.auths[0].refreshNow).not.toHaveBeenCalled();
    expect(httpMock.getJson.mock.calls.at(-1)?.[2]).toBe("AT2");
  });
});

describe("Homeconnect findings of the 2026-09-24 audit (start-up once)", () => {
  it("F5: a runtime re-sign-in reads the appliances again but neither re-primes nor re-stamps", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    // The login was revoked at runtime and the user signed in again.
    await ctx.auths[0].port.onSignedIn();
    const sync = ctx.syncs[0];
    // Priming again added every writable option back into the armed gate, and the
    // stamp flipped every online appliance to offline.
    expect(sync.primeFromObjects).toHaveBeenCalledTimes(1);
    expect(sync.markAllUnreachable).toHaveBeenCalledTimes(1);
    expect(sync.migrateDeviceIds).toHaveBeenCalledTimes(1);
    expect(sync.syncAppliances).toHaveBeenCalledTimes(2);
  });

  it("F13: the local steps run before the sign-in starts", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const sync = ctx.syncs[0];
    expect(sync.markAllUnreachable.mock.invocationCallOrder[0]).toBeLessThan(
      ctx.auths[0].start.mock.invocationCallOrder[0],
    );
  });
});

describe("Homeconnect findings of the 2026-09-24 audit (write without login)", () => {
  it("F20: a write while not signed in is reported, not dropped silently", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    ctx.auths[0].accessToken = undefined;
    const req: WriteRequest = {
      method: "PUT",
      path: "/api/homeappliances/HA/settings/X",
      body: { key: "X", value: 1 },
    };
    await expect(ctx.i.apiWrite(req)).resolves.toBeUndefined();
    expect(ctx.i.log.warn).toHaveBeenCalledWith(
      "PUT /api/homeappliances/HA/settings/X dropped — not signed in to Home Connect (a new sign-in is pending).",
    );
    expect(httpMock.putJson).not.toHaveBeenCalled();
  });
});

describe("Homeconnect findings of the 2026-09-24 audit (rate pause)", () => {
  it("C8: a short 429 never shortens a long pause already running", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const answers: Array<(res: JsonResult) => void> = [];
    httpMock.getJson.mockImplementation(() => new Promise<JsonResult>(resolve => answers.push(resolve)));
    const both = [ctx.i.apiGet("/api/homeappliances/A/status"), ctx.i.apiGet("/api/homeappliances/B/status")];
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[0](failResult(429, { retryAfterMs: 3_600_000 }));
    await both[0];
    const long = ctx.i.gate.blockedUntil.get(API);
    expect(long).toBeGreaterThan(Date.now() + 3_500_000);
    // The request that was already in flight comes back with a header-less 429 (60 s).
    answers[1](failResult(429));
    await both[1];
    expect(ctx.i.gate.blockedUntil.get(API)).toBe(long);
  });

  it("C9: a request queued for its slot does not go out after a 429 armed the pause", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValueOnce(failResult(429, { retryAfterMs: 60_000 }));
    await Promise.all([ctx.i.apiGet("/api/homeappliances/A/status"), ctx.i.apiGet("/api/homeappliances/B/status")]);
    expect(httpMock.getJson).toHaveBeenCalledTimes(1);
  });

  it("C10: a 429 on the connection test pauses REST like on every other path", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValueOnce(failResult(429, { retryAfterMs: 30_000 }));
    await ctx.i.checkConnection();
    expect(ctx.i.gate.blockedUntil.get(API) ?? 0).toBeGreaterThan(Date.now() + 25_000);
  });

  it("the connection test adds Home Connect's own words to any other refusal", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValueOnce(
      failResult(400, { error: "SDK.Error.Invalid", description: "The request is not valid" }),
    );
    await expect(ctx.i.checkConnection()).resolves.toEqual({
      error: "Home Connect answered HTTP 400: SDK.Error.Invalid (The request is not valid)",
    });
  });

  it("the connection test names the limit a 429 hit, in Home Connect's words", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValueOnce(
      failResult(429, {
        error: "429",
        description:
          'The rate limit "1000 calls in 1 day" was reached. Requests are blocked during the remaining period of 18295 seconds.',
      }),
    );
    await expect(ctx.i.checkConnection()).resolves.toEqual({
      error: "Home Connect blocks requests for 5 h 5 min (limit: 1000 calls in 1 day) — try again later.",
    });
  });

  it("F17: a 429 on the event stream pauses REST too (one daily quota)", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    (ctx.streams[0].deps.onRateLimited as (ms: number) => void)(120_000);
    expect(ctx.i.gate.blockedUntil.get(API) ?? 0).toBeGreaterThan(Date.now() + 115_000);
  });
});

describe("Homeconnect findings of the 2026-09-24 audit (refused reads)", () => {
  it("B13: books a read refused for good (4xx) with the sync, not a transient failure", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValueOnce(failResult(400, { error: "SDK.Error.InvalidSettingKey" }));
    await ctx.i.apiGet("/api/homeappliances/HA/settings/X");
    expect(ctx.syncs[0].noteRefused).toHaveBeenCalledWith("/api/homeappliances/HA/settings/X");
    ctx.syncs[0].noteRefused.mockClear();
    for (const status of [503, 429, 401, 0]) {
      httpMock.getJson.mockResolvedValueOnce(failResult(status));
      await ctx.i.apiGet("/api/homeappliances/HA/settings/Y");
    }
    expect(ctx.syncs[0].noteRefused).not.toHaveBeenCalled();
  });
});

describe("Homeconnect findings of the 2026-09-24 audit (write path and connection test)", () => {
  const req: WriteRequest = { method: "PUT", path: "/api/homeappliances/HA/settings/X", body: { key: "X", value: 1 } };

  it("C10: the connection test takes its slot in the 10/s spacing like every other request", async () => {
    vi.useFakeTimers();
    try {
      const ctx = setup();
      await ctx.i.onReady();
      httpMock.getJson.mockResolvedValue(okResult({ homeappliances: [] }));
      const first = ctx.i.apiGet("/api/a");
      const test = ctx.i.checkConnection();
      await vi.advanceTimersByTimeAsync(0);
      expect(httpMock.getJson).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(99);
      expect(httpMock.getJson).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(httpMock.getJson).toHaveBeenCalledTimes(2);
      await Promise.all([first, test]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("C9: a write queued for its slot does not go out after a 429 armed the pause", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.putJson.mockResolvedValueOnce(failResult(429, { retryAfterMs: 60_000 }));
    await Promise.all([ctx.i.apiWrite(req), ctx.i.apiWrite({ ...req, path: "/api/homeappliances/HA/settings/Y" })]);
    expect(httpMock.putJson).toHaveBeenCalledTimes(1);
  });

  it("C12: a write's 401 after someone else already refreshed retries with the new token", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    httpMock.putJson.mockImplementationOnce(() => {
      ctx.auths[0].accessToken = "AT2";
      return Promise.resolve(failResult(401));
    });
    httpMock.putJson.mockResolvedValueOnce(okResult());
    await ctx.i.apiWrite(req);
    expect(ctx.auths[0].refreshNow).not.toHaveBeenCalled();
    expect(httpMock.putJson.mock.calls.at(-1)?.[2]).toBe("AT2");
  });

  it("a write after the teardown began is neither sent nor reported as a missing sign-in", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    ctx.i.onUnload(() => undefined);
    ctx.auths[0].accessToken = undefined;
    await expect(ctx.i.apiWrite(req)).resolves.toBeUndefined();
    expect(httpMock.putJson).not.toHaveBeenCalled();
    expect(ctx.i.log.warn).not.toHaveBeenCalledWith(expect.stringContaining("not signed in"));
    expect(ctx.i.log.debug).not.toHaveBeenCalledWith(expect.stringContaining("not signed in"));
  });
});

describe("Homeconnect writes an object only when it changes (tooling round 61)", () => {
  /**
   * The ids of the objects extendObject was called for.
   *
   * @param ctx the test context
   * @returns the ids, in call order
   */
  function extended(ctx: Ctx): string[] {
    return ctx.i.extendObject.mock.calls.map(c => String(c[0]));
  }

  it("leaves a manifest object alone when it already carries its texts", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    // js-controller extends every manifest object before onReady — on the next start the texts are there.
    await ctx.i.tree.readOwnObjects();
    ctx.i.extendObject.mockClear();
    await ctx.i.refreshManifestObjects();
    expect(extended(ctx)).toEqual([]);
  });

  it("removes the objects without an object type it finds at the start, and nothing else (decision 48)", async () => {
    const ctx = setup();
    // What an earlier version left under an appliance's former id: an object another writer created by
    // extending an id that did not exist — no type, no name.
    ctx.i.objects.set("wm-05.settings.powerState", { common: {}, from: "system.adapter.other.0" });
    ctx.i.objects.set("wm-1", { type: "device", common: { name: "Wm" }, native: {} });
    ctx.i.objects.set("wm-1.settings.powerState", { type: "state", common: { name: "Power" }, native: {} });
    // It is gone before the sync takes the stored objects over, and nothing was read on it.
    let atPriming: boolean | undefined;
    withSync(ctx, sync =>
      sync.primeFromObjects.mockImplementation(() => {
        atPriming = ctx.i.objects.has("wm-05.settings.powerState");
        return Promise.resolve(undefined);
      }),
    );
    await ctx.i.onReady();
    expect(atPriming).toBe(false);
    expect(ctx.i.getObjectAsync).not.toHaveBeenCalledWith("wm-05.settings.powerState");
    expect(ctx.i.objects.has("wm-05.settings.powerState")).toBe(false);
    expect(ctx.i.objects.has("wm-1")).toBe(true);
    expect(ctx.i.objects.has("wm-1.settings.powerState")).toBe(true);
    expect(ctx.i.log.info).toHaveBeenCalledWith("Removed 1 leftover object(s) without an object type.");
    // A start with nothing left over says nothing.
    const again = setup();
    again.i.objects.set("wm-1", { type: "device", common: { name: "Wm" }, native: {} });
    await again.i.onReady();
    expect(again.i.log.info).not.toHaveBeenCalledWith(expect.stringContaining("leftover"));
  });

  it("writes the one manifest object whose text differs", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    (ctx.i.objects.get("info.connection") as { common: Record<string, unknown> }).common.name = { en: "Old name" };
    await ctx.i.tree.readOwnObjects();
    ctx.i.extendObject.mockClear();
    await ctx.i.refreshManifestObjects();
    expect(extended(ctx)).toEqual(["info.connection"]);
  });

  it("gives the appliance sync a write that is left out when it would change nothing", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const port = ctx.syncs[0].port as unknown as {
      extendObject(id: string, obj: Record<string, unknown>): Promise<unknown>;
    };
    const channel = { type: "channel", common: { name: "Status" }, native: {} };
    await port.extendObject("wm-1.status", channel);
    await port.extendObject("wm-1.status", structuredClone(channel));
    expect(extended(ctx).filter(id => id === "wm-1.status")).toHaveLength(1);
    await port.extendObject("wm-1.status", { common: { name: "State" } });
    expect(extended(ctx).filter(id => id === "wm-1.status")).toHaveLength(2);
  });

  it("writes an object back to its old text although another write of it is still on its way", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const port = ctx.syncs[0].port as unknown as {
      extendObject(id: string, obj: Record<string, unknown>): Promise<unknown>;
    };
    const named = (name: string): Record<string, unknown> => ({ type: "channel", common: { name }, native: {} });
    await port.extendObject("wm-1.status", named("Status"));
    const real = ctx.i.extendObject.getMockImplementation() as (id: string, obj: object) => Promise<unknown>;
    ctx.i.extendObject.mockImplementation(async (id: string, obj: object) => {
      await settle();
      return real(id, obj);
    });
    await Promise.all([
      port.extendObject("wm-1.status", named("State")),
      port.extendObject("wm-1.status", named("Status")),
    ]);
    expect((ctx.i.objects.get("wm-1.status") as { common: { name: string } }).common.name).toBe("Status");
  });

  it("writes an object again after the sync deleted it", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const port = ctx.syncs[0].port as unknown as {
      extendObject(id: string, obj: Record<string, unknown>): Promise<unknown>;
      removeObject(id: string): Promise<unknown>;
      delObjectRecursive(id: string): Promise<unknown>;
    };
    const state = { type: "state", common: { name: "Door" }, native: {} };
    await port.extendObject("wm-1.status.door", state);
    await port.removeObject("wm-1.status.door");
    await port.extendObject("wm-1.status.door", structuredClone(state));
    await port.delObjectRecursive("wm-1");
    await port.extendObject("wm-1.status.door", structuredClone(state));
    expect(extended(ctx).filter(id => id === "wm-1.status.door")).toHaveLength(3);
    expect(ctx.i.objects.get("wm-1.status.door")).toBeDefined();
  });

  it("compares a read-only state in memory and writes it only on a change", async () => {
    const ctx = setup();
    ctx.i.objects.set("wm-1.status.running", { type: "state", common: { write: false }, native: {} });
    ctx.i.states.set("wm-1.status.running", { val: false, ack: true });
    await ctx.i.onReady();
    const port = ctx.syncs[0].port as unknown as {
      setStateChanged(id: string, state: Record<string, unknown>): Promise<unknown>;
    };
    ctx.i.setState.mockClear();
    ctx.i.setStateChangedAsync.mockClear();
    await port.setStateChanged("wm-1.status.running", { val: false, ack: true });
    await port.setStateChanged("wm-1.status.running", { val: true, ack: true });
    await port.setStateChanged("wm-1.status.running", { val: true, ack: true });
    // Never read back from the database: no setStateChangedAsync, one write for the one change.
    expect(ctx.i.setStateChangedAsync).not.toHaveBeenCalled();
    expect(ctx.i.setState.mock.calls.map(c => [c[0], (c[1] as { val: unknown }).val])).toEqual([
      ["wm-1.status.running", true],
    ]);
  });

  it("leaves a writable state to setStateChangedAsync, whose database compare sees a user's write", async () => {
    const ctx = setup();
    ctx.i.objects.set("wm-1.settings.power", { type: "state", common: { write: true }, native: {} });
    await ctx.i.onReady();
    const port = ctx.syncs[0].port as unknown as {
      setStateChanged(id: string, state: Record<string, unknown>): Promise<unknown>;
    };
    ctx.i.setStateChangedAsync.mockClear();
    await port.setStateChanged("wm-1.settings.power", { val: "on", ack: true });
    expect(ctx.i.setStateChangedAsync).toHaveBeenCalledWith("wm-1.settings.power", { val: "on", ack: true });
  });

  it("writes a read-only state again after the sync deleted it", async () => {
    const ctx = setup();
    const state = { type: "state", common: { write: false }, native: {} };
    ctx.i.objects.set("wm-1.status.running", state);
    ctx.i.objects.set("wm-2.status.running", structuredClone(state));
    await ctx.i.onReady();
    const port = ctx.syncs[0].port as unknown as {
      setStateChanged(id: string, state: Record<string, unknown>): Promise<unknown>;
      removeObject(id: string): Promise<unknown>;
      delObjectRecursive(id: string): Promise<unknown>;
      extendObject(id: string, obj: Record<string, unknown>): Promise<unknown>;
    };
    for (const id of ["wm-1.status.running", "wm-2.status.running"]) {
      await port.setStateChanged(id, { val: true, ack: true });
    }
    await port.removeObject("wm-1.status.running");
    await port.delObjectRecursive("wm-2");
    ctx.i.setState.mockClear();
    for (const id of ["wm-1.status.running", "wm-2.status.running"]) {
      await port.extendObject(id, structuredClone(state));
      await port.setStateChanged(id, { val: true, ack: true });
    }
    expect(ctx.i.setState.mock.calls.map(c => c[0])).toEqual(["wm-1.status.running", "wm-2.status.running"]);
  });

  it("writes a read-only state when the own states could not be read", async () => {
    const ctx = setup();
    ctx.i.objects.set("wm-1.status.running", { type: "state", common: { write: false }, native: {} });
    ctx.i.states.set("wm-1.status.running", { val: true, ack: true });
    ctx.i.getStatesAsync.mockImplementation(() => Promise.reject(new Error("states db down")));
    await ctx.i.onReady();
    const port = ctx.syncs[0].port as unknown as {
      setStateChanged(id: string, state: Record<string, unknown>): Promise<unknown>;
    };
    ctx.i.setState.mockClear();
    await port.setStateChanged("wm-1.status.running", { val: true, ack: true });
    expect(ctx.i.setState).toHaveBeenCalledTimes(1);
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("Could not read the own states"));
  });

  it("holds a value that is written every time", async () => {
    const ctx = setup();
    ctx.i.objects.set("wm-1.status.remaining", { type: "state", common: { write: false }, native: {} });
    await ctx.i.onReady();
    const port = ctx.syncs[0].port as unknown as {
      setStateChanged(id: string, state: Record<string, unknown>): Promise<unknown>;
      setState(id: string, state: Record<string, unknown>): Promise<unknown>;
    };
    await port.setState("wm-1.status.remaining", { val: 30, ack: true });
    ctx.i.setState.mockClear();
    await port.setStateChanged("wm-1.status.remaining", { val: 30, ack: true });
    expect(ctx.i.setState).not.toHaveBeenCalled();
  });

  it.each([
    ["a read-only state", false],
    ["a writable state", true],
  ])("writes the second of two opposite values that come in the same moment — %s", async (_case, write) => {
    const ctx = setup();
    const id = "wm-1.events.programFinished";
    ctx.i.objects.set(id, { type: "state", common: { write }, native: {} });
    ctx.i.states.set(id, { val: false, ack: true });
    await ctx.i.onReady();
    const port = ctx.syncs[0].port as unknown as {
      setStateChanged(id: string, state: Record<string, unknown>): Promise<unknown>;
    };
    // the database compares and answers later
    const changed = ctx.i.setStateChangedAsync.getMockImplementation() as (...args: unknown[]) => Promise<unknown>;
    ctx.i.setState.mockImplementation(async (at: string, state: unknown) => {
      await new Promise(resolve => setImmediate(resolve));
      ctx.i.states.set(at, state as { val: unknown; ack: boolean });
    });
    ctx.i.setStateChangedAsync.mockImplementation(async (at: string, state: { val: unknown }) => {
      const same = ctx.i.states.get(at)?.val === state.val;
      await new Promise(resolve => setImmediate(resolve));
      return same ? undefined : changed(at, state);
    });
    await Promise.all([true, false].map(val => port.setStateChanged(id, { val, ack: true })));
    expect(ctx.i.states.get(id)?.val).toBe(false);
    // the third one comes when the first is through and the second still on its way
    const [first, second] = [true, false].map(val => port.setStateChanged(id, { val, ack: true }));
    await first;
    await Promise.all([second, port.setStateChanged(id, { val: true, ack: true })]);
    expect(ctx.i.states.get(id)?.val).toBe(true);
    // nothing is left of the turn: the next value goes out as ever
    expect((ctx.i.tree as unknown as { stateWrites: Map<string, unknown> }).stateWrites.size).toBe(0);
  });

  it("writes a value although the write before it failed", async () => {
    const ctx = setup();
    const id = "wm-1.status.running";
    ctx.i.objects.set(id, { type: "state", common: { write: false }, native: {} });
    await ctx.i.onReady();
    const port = ctx.syncs[0].port as unknown as {
      setStateChanged(id: string, state: Record<string, unknown>): Promise<unknown>;
    };
    ctx.i.setState.mockImplementationOnce(() => Promise.reject(new Error("db down")));
    const [first, second] = await Promise.allSettled(
      [true, true].map(val => port.setStateChanged(id, { val, ack: true })),
    );
    expect([first.status, second.status]).toEqual(["rejected", "fulfilled"]);
    expect(ctx.i.states.get(id)).toEqual({ val: true, ack: true });
  });

  it.each([
    ["alone", "removeObject", "wm-1.status.door"],
    ["with its tree", "delObjectRecursive", "wm-1"],
  ] as const)(
    "writes the value of a datapoint made anew after it was removed %s, also when the own objects could not be read",
    async (_case, remove, id) => {
      const ctx = setup();
      const door = { type: "state", common: { name: "Door", write: false }, native: {} };
      ctx.i.objects.set("wm-1.status.door", door);
      ctx.i.states.set("wm-1.status.door", { val: true, ack: true });
      const { known } = ctx.i as unknown as { known: { load(): Promise<void> } };
      vi.spyOn(known, "load").mockRejectedValueOnce(new Error("objects db down"));
      await ctx.i.onReady();
      const port = ctx.syncs[0].port as unknown as {
        removeObject(id: string): Promise<unknown>;
        delObjectRecursive(id: string): Promise<unknown>;
        extendObject(id: string, obj: unknown): Promise<unknown>;
        setStateChanged(id: string, state: unknown): Promise<unknown>;
      };
      await port[remove](id);
      expect(ctx.i.states.has("wm-1.status.door")).toBe(false);
      await port.extendObject("wm-1.status.door", door);
      await port.setStateChanged("wm-1.status.door", { val: true, ack: true });
      expect(ctx.i.states.get("wm-1.status.door")).toEqual({ val: true, ack: true });
    },
  );

  it("writes everything when the own tree could not be read", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    // The objects carry their texts, but this start could not read them: nothing may be left out.
    ctx.i.getObjectListAsync.mockImplementation(() => Promise.reject(new Error("objects db down")));
    await ctx.i.tree.readOwnObjects();
    ctx.i.extendObject.mockClear();
    await ctx.i.refreshManifestObjects();
    expect(extended(ctx)).toHaveLength(9);
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("Could not read the own objects"));
  });
});

describe("Homeconnect diagnostics report", () => {
  const HA = "SIEMENS-WN54C2A40-68A40E123456";

  /**
   * The adapter's own report parts, as the tests reach them.
   *
   * @param ctx the test context
   * @returns the private members
   */
  const diag = (
    ctx: Ctx,
  ): {
    rest: { readRaw(path: string): Promise<{ status: number; error?: string }> };
    recorder: {
      snapshot(haId: string): { rest: Array<{ content?: Record<string, unknown> }>; stream: unknown[] };
      account(): { rest: Array<{ content?: Record<string, unknown> }>; stream: Array<{ content?: unknown }> };
    };
  } => ctx.i as never;

  /**
   * Signed in, stream up, one appliance reachable.
   *
   * @returns the test context
   */
  const ready = async (): Promise<Ctx> => {
    const ctx = setup();
    withSync(ctx, s => {
      Object.assign(s, {
        reportAppliances: vi.fn(() => [{ id: "wn54c2a40-3456", haId: HA, name: "Trockner", reachable: true }]),
        reportState: vi.fn(() => ({ notReady: false })),
      });
    });
    await ctx.i.onReady();
    await ctx.auths[0].port.onSignedIn();
    await (ctx.auths[0].port.setConnected as (c: boolean) => Promise<void>)(true);
    ctx.streams[0].deps.onConnected(true as never);
    return ctx;
  };

  it("answers the card: every appliance with its connection", async () => {
    const ctx = await ready();
    await ctx.i.onMessage({ command: "diagnostics", message: { action: "list" }, from: "admin", callback: {} });
    expect(ctx.i.sendTo).toHaveBeenCalledWith(
      "admin",
      "diagnostics",
      { devices: [{ value: "wn54c2a40-3456", label: "Trockner (wn54c2a40-3456)", connected: true }] },
      {},
    );
    ctx.streams[0].deps.onConnected(false as never);
    await ctx.i.onMessage({ command: "diagnostics", message: { action: "list" }, from: "admin", callback: {} });
    expect(ctx.i.sendTo).toHaveBeenLastCalledWith(
      "admin",
      "diagnostics",
      { devices: [{ value: "wn54c2a40-3456", label: "Trockner (wn54c2a40-3456)", connected: false }] },
      {},
    );
  });

  it("asks the account services for the report only with the app access", async () => {
    const ctx = await ready();
    const host = (
      ctx.i.report as unknown as { reportHost(): { readServices(id: string): Promise<unknown[]> } }
    ).reportHost();
    expect(await host.readServices("wn54c2a40-3456")).toEqual([]);
    const reportAnswers = vi.fn(() => Promise.resolve([{ path: "/account/assets/otherAssets", status: 200 }]));
    (ctx.i as unknown as { accountServices: unknown }).accountServices = { reportAnswers, stop: vi.fn() };
    expect(await host.readServices("wn54c2a40-3456")).toHaveLength(1);
    expect(reportAnswers).toHaveBeenCalledWith(HA, undefined, undefined);
    expect(await host.readServices("unknown")).toEqual([]);
    expect(reportAnswers).toHaveBeenCalledTimes(1);
  });

  it("records every REST answer and stream event for the report — never a token", async () => {
    const ctx = await ready();
    httpMock.getJson.mockResolvedValue(okResult({ status: [] }));
    await ctx.i.apiGet(`/api/homeappliances/${HA}/status`);
    ctx.streams[0].deps.onEvent({ event: "STATUS", data: JSON.stringify({ haId: HA, items: [] }), id: HA } as never);
    const trail = diag(ctx).recorder.snapshot(HA);
    expect(trail.rest[0].content).toEqual({
      method: "GET",
      path: `/api/homeappliances/${HA}/status`,
      status: 200,
      data: { status: [] },
    });
    expect(trail.stream).toHaveLength(1);
    expect(JSON.stringify(diag(ctx).recorder.account())).not.toContain("AT");
  });

  it("records a sign-in endpoint by its status and code only", async () => {
    const ctx = await ready();
    httpMock.postForm.mockResolvedValue({
      status: 400,
      ok: false,
      body: { error: "invalid_grant", access_token: "SECRET" },
    });
    await (ctx.i.rest as unknown as { sendForm(p: string, f: Record<string, string>): Promise<unknown> }).sendForm(
      "/security/oauth/token",
      {},
    );
    const account = JSON.stringify(diag(ctx).recorder.account());
    expect(account).toContain("invalid_grant");
    expect(account).not.toContain("SECRET");
  });

  it("the live read tells the sync nothing — no re-read after 'not ready', no refused booking", async () => {
    const ctx = await ready();
    httpMock.getJson.mockResolvedValueOnce(
      failResult(409, { error: "SDK.Error.HomeAppliance.Connection.Initialization.Failed" }),
    );
    await diag(ctx).rest.readRaw(`/api/homeappliances/${HA}/status`);
    httpMock.getJson.mockResolvedValueOnce(failResult(403));
    await diag(ctx).rest.readRaw(`/api/homeappliances/${HA}/programs/available/X`);
    expect(ctx.syncs[0].noteNotReady).not.toHaveBeenCalled();
    expect(ctx.syncs[0].noteRefused).not.toHaveBeenCalled();
    expect(diag(ctx).recorder.snapshot(HA).rest).toEqual([]);
  });

  it("the live read sends nothing while Home Connect blocks requests", async () => {
    const ctx = await ready();
    ctx.i.gate.blockedUntil.set(API, Date.now() + 60_000);
    httpMock.getJson.mockClear();
    await expect(diag(ctx).rest.readRaw(`/api/homeappliances/${HA}/status`)).resolves.toMatchObject({ status: 0 });
    expect(httpMock.getJson).not.toHaveBeenCalled();
  });

  it("records a write with what it sent", async () => {
    const ctx = await ready();
    httpMock.putJson.mockResolvedValue(failResult(409, { error: "SDK.Error.WrongOperationState" }));
    await ctx.i.apiWrite({ method: "PUT", path: `/api/homeappliances/${HA}/settings/X`, body: { key: "X", value: 1 } });
    const recorder = diag(ctx).recorder as unknown as {
      snapshot(haId: string): { writes: Array<{ content?: Record<string, unknown> }> };
    };
    expect(recorder.snapshot(HA).writes[0].content).toMatchObject({
      method: "PUT",
      status: 409,
      error: "SDK.Error.WrongOperationState",
      body: { key: "X", value: 1 },
    });
  });

  it("says why no live read may go out — shutdown, no sign-in, rate pause, error streak", async () => {
    const ctx = await ready();
    const host = (): { liveReadBlocked(): string | undefined; secrets(): string[] } =>
      (
        ctx.i.report as unknown as { reportHost(): { liveReadBlocked(): string | undefined; secrets(): string[] } }
      ).reportHost();
    expect(host().liveReadBlocked()).toBeUndefined();
    httpMock.getJson.mockResolvedValue(failResult(409, { error: "SDK.Error.Refused", answeredAt: Date.now() }));
    for (let n = 0; n < 8; n++) {
      await ctx.i.apiGet(`/api/homeappliances/${HA}/f${n}`);
    }
    expect(host().liveReadBlocked()).toBe("8 error answers in a row — requests wait (Home Connect blocks after 10)");
    httpMock.getJson.mockResolvedValue({ ...okResult(), answeredAt: Date.now() });
    await ctx.i.apiGet(`/api/homeappliances/${HA}/ok`);
    expect(host().liveReadBlocked()).toBeUndefined();
    ctx.i.gate.blockedUntil.set(API, Date.now() + 40_000);
    expect(host().liveReadBlocked()).toMatch(/Home Connect blocks requests for another 4\d s/);
    ctx.i.gate.blockedUntil.clear();
    // the adapter's own hold of a spent day is no block of Home Connect — and a live read would wait hours for it
    const inner = ctx.i.gate as unknown as {
      budget: { restore(kept: { windows: object; earlier: number[] }, now: number, call: object): void };
      noteLongHold(now: number, waitMs: number, window: object, kind: string): void;
      spentWindows: Map<string, unknown>;
    };
    inner.budget.restore(
      { windows: {}, earlier: Array.from({ length: 1000 }, (_, k) => Date.now() - 3_600_000 + k) },
      Date.now(),
      { host: "api.home-connect.com", method: "GET", path: "/api/homeappliances" },
    );
    inner.noteLongHold(
      Date.now(),
      3_600_000,
      { name: "Home Connect REST API", key: "86400", max: 1000, seconds: 86_400 },
      "read",
    );
    expect(host().liveReadBlocked()).toBe(
      "a request limit is spent (limit: 1000 calls in 1 day) — reads wait for their place",
    );
    inner.spentWindows.clear();
    ctx.auths[0].accessToken = undefined;
    expect(host().liveReadBlocked()).toBe("not signed in to Home Connect");
    (ctx.i as unknown as { terminating: boolean }).terminating = true;
    expect(host().liveReadBlocked()).toBe("the adapter is shutting down");
  });

  it("answers a diagnostics message only when it asks for an answer", async () => {
    const ctx = await ready();
    await ctx.i.onMessage({ command: "diagnostics", message: { action: "list" }, from: "admin" });
    expect(ctx.i.sendTo).not.toHaveBeenCalled();
  });

  it("the live read takes a fresh token after a 401, like any other read", async () => {
    const ctx = await ready();
    httpMock.getJson.mockReset();
    httpMock.getJson.mockResolvedValueOnce(failResult(401)).mockResolvedValueOnce(okResult({ status: [] }));
    ctx.auths[0].refreshNow.mockImplementation(() => {
      ctx.auths[0].accessToken = "FRESH";
      return Promise.resolve(true);
    });
    await expect(diag(ctx).rest.readRaw(`/api/homeappliances/${HA}/status`)).resolves.toMatchObject({ status: 200 });
    expect(httpMock.getJson.mock.calls[1][2]).toBe("FRESH");
  });

  it("hands the report every secret it must blank — token, client id and secret", async () => {
    const ctx = await ready();
    const secrets = (ctx.i.report as unknown as { reportHost(): { secrets(): string[] } }).reportHost().secrets();
    expect(secrets).toEqual(expect.arrayContaining(["AT", CLIENT_ID, "sec"]));
  });

  it("reads the sign-in link and Home Connect's last refusal from the own states for the report", async () => {
    const ctx = await ready();
    const port = ctx.auths[0].port as {
      setVerificationUrl(url: string): Promise<void>;
      setProblem(text: string): Promise<void>;
    };
    await port.setVerificationUrl("https://verify.example/?user_code=WXYZ-1234");
    await port.setProblem("invalid_client: client unknown");
    const host = (
      ctx.i.report as unknown as { reportHost(): { secrets(): string[]; adapterState(): Record<string, unknown> } }
    ).reportHost();
    // the link and its code are blanked in the report, and the refusal is told
    expect(host.secrets()).toEqual(
      expect.arrayContaining(["https://verify.example/?user_code=WXYZ-1234", "WXYZ-1234"]),
    );
    expect(host.adapterState()).toMatchObject({ signInLastError: "invalid_client: client unknown" });
  });

  it("a 429 during the live read pauses every request like any other 429", async () => {
    const ctx = await ready();
    httpMock.getJson.mockResolvedValueOnce(failResult(429, { retryAfterMs: 30_000 }));
    await diag(ctx).rest.readRaw(`/api/homeappliances/${HA}/status`);
    expect(ctx.i.gate.blockedUntil.get(API) ?? 0).toBeGreaterThan(Date.now() + 20_000);
  });
});

// The app access (beta): the instance signs in through the Home Connect app's public client — no Client ID of the
// user, never the device flow; the settings panel asks for the sign-in page and hands back the pasted address.
describe("Homeconnect app access (beta)", () => {
  const APP_SETTINGS = { clientID: "", clientSecret: "", accessMode: "app" };
  const PASTED = "https://qr.home-connect.com/authorize/prod/?code=UNIQUE-CODE-4711&state=x";
  const answerOf = (ctx: Ctx): unknown => (ctx.i.sendTo.mock.calls.at(-1) as unknown[] | undefined)?.[2];
  const ask = (ctx: Ctx, command: string, message: unknown = {}): Promise<void> =>
    ctx.i.onMessage({ command, message, from: "system.adapter.admin.0", callback: { id: 1, ack: false, time: 0 } });
  const allLogLines = (ctx: Ctx): string[] =>
    (["debug", "info", "warn", "error"] as const).flatMap(level =>
      ctx.i.log[level].mock.calls.map(call => String(call[0])),
    );
  beforeEach(async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    dataFolder.path = mkdtempSync(join(tmpdir(), "hc-main-app-"));
  });
  afterEach(async () => {
    const { rmSync } = await import("node:fs");
    rmSync(dataFolder.path, { recursive: true, force: true });
    dataFolder.path = "";
  });
  /**
   * Put a stored login into the login file, as an earlier run left it.
   *
   * @param session the stored (encrypted or legacy) login text
   */
  const keepLogin = async (session: string): Promise<void> => {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dataFolder.path, "login.json"), JSON.stringify({ session }));
  };

  it("signs in through the app's client without a Client ID", async () => {
    const ctx = setup(APP_SETTINGS);
    await ctx.i.onReady();
    expect(ctx.i.log.warn).not.toHaveBeenCalled();
    expect(ctx.auths).toHaveLength(1);
    expect(ctx.auths[0].options).toMatchObject({ mode: "app", baseUrl: "https://api.home-connect.com" });
    expect(ctx.auths[0].auth.config).toMatchObject({ clientId: APP_CLIENT_ID, flow: "app" });
    expect(ctx.auths[0].start).toHaveBeenCalledTimes(1);
  });

  describe("the account services of the app", () => {
    type Calls = { favorites(): Promise<unknown>; description(haId: string): Promise<unknown> } | undefined;
    const servicesOf = (ctx: Ctx): Calls => (ctx.syncs[0].port.services as () => Calls)();
    const answer = (status: number, data?: unknown): JsonResult => ({
      status,
      ok: status >= 200 && status < 300,
      data,
      error: undefined,
    });
    beforeEach(() => {
      httpMock.getAccountJson.mockReset();
      httpMock.getAccountJson.mockResolvedValue(answer(200, []));
      httpMock.getAccountBytes.mockReset();
      httpMock.getAccountBytes.mockResolvedValue({ status: 404 });
      vi.useFakeTimers();
    });
    afterEach(() => vi.useRealTimers());

    it("sends the next request a second after the answer, holds back no read of the API and says nothing of it", async () => {
      const ctx = setup(APP_SETTINGS);
      await ctx.i.onReady();
      ctx.i.log.info.mockClear();
      httpMock.getJson.mockClear();
      // The first answer takes 400 ms: the second counts from it, not from the send.
      httpMock.getAccountJson.mockImplementationOnce(
        () =>
          new Promise(resolve =>
            globalThis.setTimeout(
              () => resolve({ ...answer(200, []), answeredAt: Date.now(), answeredStatus: 200 }),
              400,
            ),
          ),
      );
      const services = servicesOf(ctx);
      const both = Promise.all([services?.favorites(), services?.description("HA-1")]);
      const reads = Promise.all([ctx.i.apiGet("/api/a"), ctx.i.apiGet("/api/b"), ctx.i.apiGet("/api/c")]);
      await vi.advanceTimersByTimeAsync(400);
      expect(httpMock.getAccountJson).toHaveBeenCalledTimes(1);
      expect(httpMock.getJson).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(999);
      expect(httpMock.getAccountBytes).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(httpMock.getAccountBytes).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10_000);
      await Promise.all([both, reads]);
      expect(ctx.i.log.info.mock.calls.filter(([m]) => String(m).includes("holds"))).toEqual([]);
    });

    // A 429 blocks the host that sent it, and no other.
    it("a block of the Home Connect API holds back no request of the services", async () => {
      const ctx = setup(APP_SETTINGS);
      await ctx.i.onReady();
      ctx.i.gate.blockedUntil.set(API, Date.now() + 54_000);
      expect(await servicesOf(ctx)?.favorites()).toEqual([]);
      expect(httpMock.getAccountJson).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["a list", "getAccountJson", { retryAfterMs: 54_000 }, 54_000],
      ["an appliance's description", "getAccountBytes", { retryAfterMs: 54_000 }, 54_000],
      ["a list without a time", "getAccountJson", {}, 60_000],
    ] as const)(
      "a 429 of the services to %s blocks them alone until its time is over",
      async (_what, call, extra, ms) => {
        const ctx = setup(APP_SETTINGS);
        await ctx.i.onReady();
        httpMock.getJson.mockClear();
        httpMock[call].mockResolvedValueOnce({ ...answer(429), ...extra, answeredAt: Date.now(), answeredStatus: 429 });
        const services = servicesOf(ctx);
        await (call === "getAccountJson" ? services?.favorites() : services?.description("HA-1"));
        const asked = (): number =>
          httpMock.getAccountJson.mock.calls.length + httpMock.getAccountBytes.mock.calls.length;
        expect(asked()).toBe(1);
        const read = ctx.i.apiGet("/api/a");
        await vi.advanceTimersByTimeAsync(ms - 1_000);
        await read;
        expect(httpMock.getJson).toHaveBeenCalledTimes(1);
        expect(await services?.favorites()).toBeUndefined();
        expect(asked()).toBe(1);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(await services?.favorites()).toEqual([]);
        expect(asked()).toBe(2);
        // Nothing a user does goes to them: no line above debug.
        expect(ctx.i.log.warn).not.toHaveBeenCalled();
      },
    );

    it("asks the services host with the app access's token", async () => {
      const ctx = setup(APP_SETTINGS);
      await ctx.i.onReady();
      expect(await servicesOf(ctx)?.favorites()).toEqual([]);
      expect(httpMock.getAccountJson.mock.calls[0].slice(0, 2)).toEqual([
        "https://eu.services.home-connect.com/api/favorites/v2/favorites",
        "AT",
      ]);
    });

    it("hands the sync no services in the developer access", async () => {
      const ctx = setup();
      await ctx.i.onReady();
      expect(servicesOf(ctx)).toBeUndefined();
    });

    it("asks once more when the token changed on the way", async () => {
      const ctx = setup(APP_SETTINGS);
      await ctx.i.onReady();
      const auth = ctx.auths[0];
      httpMock.getAccountJson.mockImplementationOnce(() => {
        auth.accessToken = "AT2";
        return Promise.resolve(answer(401));
      });
      const favorites = servicesOf(ctx)?.favorites();
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(favorites).resolves.toEqual([]);
      // the same address with the new token, not the other region
      const address = "https://eu.services.home-connect.com/api/favorites/v2/favorites";
      expect(httpMock.getAccountJson.mock.calls.map(c => c.slice(0, 2))).toEqual([
        [address, "AT"],
        [address, "AT2"],
      ]);
      expect(auth.refreshNow).not.toHaveBeenCalled();
    });

    it("spends no token refresh on a 401 of the services host", async () => {
      httpMock.getAccountJson.mockResolvedValue(answer(401));
      const ctx = setup(APP_SETTINGS);
      await ctx.i.onReady();
      const twice = Promise.all([servicesOf(ctx)?.favorites(), servicesOf(ctx)?.favorites()]);
      await vi.advanceTimersByTimeAsync(5_000);
      await twice;
      // Each asked both regions, none twice.
      expect(httpMock.getAccountJson).toHaveBeenCalledTimes(4);
      expect(ctx.auths[0].refreshNow).not.toHaveBeenCalled();
    });

    it("gives the place of a request that did not go out back to the next one", async () => {
      const ctx = setup(APP_SETTINGS);
      await ctx.i.onReady();
      const services = servicesOf(ctx);
      ctx.auths[0].accessToken = undefined;
      const signedOut = services?.favorites();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await signedOut).toBeUndefined();
      expect(httpMock.getAccountJson).not.toHaveBeenCalled();
      ctx.auths[0].accessToken = "AT";
      void services?.favorites();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(httpMock.getAccountJson).toHaveBeenCalledTimes(1);
    });

    it("sends nothing after the stop", async () => {
      const ctx = setup(APP_SETTINGS);
      await ctx.i.onReady();
      const services = servicesOf(ctx);
      await new Promise<void>(resolve => ctx.i.onUnload(resolve));
      expect(await services?.favorites()).toBeUndefined();
      expect(httpMock.getAccountJson).not.toHaveBeenCalled();
    });
  });

  it("takes any other access setting as the developer access", async () => {
    for (const accessMode of ["foo", 1, undefined, "API"]) {
      const ctx = setup({ accessMode });
      await ctx.i.onReady();
      expect(ctx.auths[0].options).toMatchObject({ mode: "api" });
      expect(ctx.auths[0].auth.config).toMatchObject({ clientId: CLIENT_ID });
      expect(ctx.auths[0].auth.config.flow).not.toBe("app");
    }
  });

  it("drops a stored login of the other access — a new sign-in on the chosen way follows", async () => {
    const ctx = setup(APP_SETTINGS);
    await keepLogin(ctx.i.encrypt(JSON.stringify({ accessToken: "AT", refreshToken: "DEV-RT", mode: "api" })));
    await ctx.i.onReady();
    await expect(ctx.auths[0].port.loadRefreshToken()).resolves.toBeUndefined();
    const { existsSync } = await import("node:fs");
    expect(existsSync(join(dataFolder.path, "login.json"))).toBe(false);
    expect(ctx.i.log.info).toHaveBeenCalledWith(
      "The Home Connect access was changed in the settings — the stored login belongs to the other access, a new sign-in is required.",
    );
  });

  it("takes a login without a mode as one of the developer access", async () => {
    // the previous adapter generation's cleartext login, moved out of auth.session at the update
    const legacy = setup(APP_SETTINGS);
    legacy.i.states.set("auth.session", { val: JSON.stringify({ refresh_token: "LEGACY" }), ack: true });
    await legacy.i.onReady();
    await expect(legacy.auths[0].port.loadRefreshToken()).resolves.toBeUndefined();

    const api = setup();
    await keepLogin(api.i.encrypt(JSON.stringify({ accessToken: "AT", refreshToken: "RT" })));
    await api.i.onReady();
    await expect(api.auths[0].port.loadRefreshToken()).resolves.toBe("RT");

    const app = setup(APP_SETTINGS);
    await keepLogin(app.i.encrypt(JSON.stringify({ accessToken: "AT", refreshToken: "APP-RT", mode: "app" })));
    await app.i.onReady();
    await expect(app.auths[0].port.loadRefreshToken()).resolves.toBe("APP-RT");
  });

  it("tests the connection without a Client ID and points at the sign-in page while signed out", async () => {
    const ctx = setup(APP_SETTINGS);
    await ctx.i.onReady();
    httpMock.getJson.mockResolvedValueOnce(okResult({ homeappliances: [] }));
    await expect(ctx.i.checkConnection()).resolves.toMatchObject({ result: expect.stringContaining("listed 0") });
    ctx.auths[0].accessToken = undefined;
    await expect(ctx.i.checkConnection()).resolves.toEqual({
      error: "Not signed in — open the sign-in page in the settings, sign in and paste the address it ends on.",
    });
    await (ctx.auths[0].port.setVerificationUrl as (u: string) => Promise<void>)(
      "https://api.home-connect.com/security/oauth/authorize?x=1",
    );
    await expect(ctx.i.checkConnection()).resolves.toEqual({
      error: "Not signed in yet — sign in on the sign-in page and paste the address it ends on, then test again.",
    });
  });

  it("answers the panel's sign-in page and pasted address through the controller", async () => {
    const ctx = setup(APP_SETTINGS);
    await ctx.i.onReady();
    await ask(ctx, "appSignInLink");
    expect(answerOf(ctx)).toEqual({ result: "https://api.home-connect.com/security/oauth/authorize?x=1" });
    await ask(ctx, "appSignInComplete", { address: PASTED });
    expect(ctx.auths[0].completeAppSignIn).toHaveBeenCalledWith(PASTED);
    expect(answerOf(ctx)).toEqual({ result: "Signed in to Home Connect." });
  });

  it("refuses a pasted message without an address before the controller", async () => {
    const ctx = setup(APP_SETTINGS);
    await ctx.i.onReady();
    for (const message of [{}, { address: 42 }, "just text", null]) {
      await ask(ctx, "appSignInComplete", message);
      expect(answerOf(ctx)).toEqual({
        error: "Nothing was pasted — paste the address of the page the sign-in ended on.",
      });
    }
    expect(ctx.auths[0].completeAppSignIn).not.toHaveBeenCalled();
  });

  it("answers a refused sign-in step with its reason, without an error line in the log", async () => {
    const ctx = setup(APP_SETTINGS);
    await ctx.i.onReady();
    ctx.auths[0].completeAppSignIn.mockRejectedValueOnce(
      new AppSignInError({ key: "siRefused", args: ["invalid_grant (code already used)"] }),
    );
    await ask(ctx, "appSignInComplete", { address: PASTED });
    expect(answerOf(ctx)).toEqual({ error: "Home Connect refused the sign-in: invalid_grant (code already used)" });
    ctx.auths[0].requestSignIn.mockRejectedValueOnce(new AppSignInError({ key: "siAppAccess" }));
    await ask(ctx, "requestSignIn");
    expect(answerOf(ctx)).toEqual({
      error: "The instance uses the Home Connect app access — open the sign-in page instead of requesting a link.",
    });
    expect(ctx.i.log.error).not.toHaveBeenCalled();
  });

  it("never writes the pasted address into a log line", async () => {
    const ctx = setup(APP_SETTINGS);
    await ctx.i.onReady();
    await ask(ctx, "appSignInComplete", { address: PASTED });
    ctx.auths[0].completeAppSignIn.mockRejectedValueOnce(new AppSignInError({ key: "siNoOpenLink" }));
    await ask(ctx, "appSignInComplete", { address: PASTED });
    ctx.auths[0].completeAppSignIn.mockRejectedValueOnce(new Error("objects db down"));
    await ask(ctx, "appSignInComplete", { address: PASTED });
    expect(allLogLines(ctx).filter(line => line.includes("UNIQUE-CODE-4711"))).toEqual([]);
  });

  it("answers the app sign-in in the developer access with the reason", async () => {
    const noClient = setup({ clientID: "" });
    await noClient.i.onReady();
    await ask(noClient, "appSignInLink");
    expect(answerOf(noClient)).toEqual({
      error: "The instance runs with the developer access — save the settings first.",
    });
  });

  it("points at the log when the start ended before the sign-in", async () => {
    const ctx = setup(APP_SETTINGS);
    withSync(ctx, s => s.sortOutLegacyTrees.mockRejectedValue(new Error("objects db down")));
    await ctx.i.onReady();
    expect(ctx.auths).toHaveLength(0);
    await ask(ctx, "appSignInLink");
    expect(answerOf(ctx)).toEqual({ error: "The sign-in did not start — look at the adapter's log." });
  });

  it("answers a sign-in step that broke with its error, and says it in the log", async () => {
    const ctx = setup(APP_SETTINGS);
    await ctx.i.onReady();
    ctx.auths[0].completeAppSignIn.mockRejectedValueOnce(new Error("objects db down"));
    await ask(ctx, "appSignInComplete", { address: PASTED });
    expect(answerOf(ctx)).toEqual({ error: "objects db down" });
    expect(ctx.i.log.error).toHaveBeenCalledWith("onMessage failed: objects db down");
  });

  it("names the access, the token times and the form of the pasted address in the report, never a token", async () => {
    const ctx = setup(APP_SETTINGS);
    await ctx.i.onReady();
    ctx.auths[0].tokenInfo.mockReturnValue({
      mode: "app",
      scopes: ["Monitor", "Control"],
      issuedAt: "2026-11-10T10:00:00.000Z",
      expiresAt: "2026-11-11T10:00:00.000Z",
      lifetimeAssumed: false,
    });
    ctx.auths[0].lastPastedForm = "handedOver";
    const host = (
      ctx.i.report as unknown as {
        reportHost(): { config(): Record<string, unknown>; adapterState(): Record<string, unknown> };
      }
    ).reportHost();
    expect(host.config()).toMatchObject({ accessMode: "app", clientIdSet: false });
    expect(host.adapterState()).toMatchObject({
      token: {
        mode: "app",
        scopes: ["Monitor", "Control"],
        issuedAt: "2026-11-10T10:00:00.000Z",
        expiresAt: "2026-11-11T10:00:00.000Z",
      },
      pastedForm: "handedOver",
    });
    expect(JSON.stringify(host.adapterState())).not.toContain('"AT"');
  });
});

describe("Homeconnect files of the instance (camera pictures)", () => {
  it("writes a picture into the file storage behind its meta object, once created, and removes an appliance's folder", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const port = ctx.syncs[0].port as unknown as {
      writeOwnFile(name: string, data: Uint8Array): Promise<boolean>;
      removeOwnFiles(folder: string): Promise<void>;
    };
    const i = ctx.i as unknown as {
      files: Map<string, Buffer>;
      objects: Map<string, Record<string, unknown>>;
      setObjectNotExistsAsync: ReturnType<typeof vi.fn>;
      writeFileAsync: ReturnType<typeof vi.fn>;
    };
    expect(await port.writeOwnFile("ofen-o/camera/cavity001.jpg", new Uint8Array([1, 2]))).toBe(true);
    expect(await port.writeOwnFile("ofen-o/camera/cavity001.jpg", new Uint8Array([3]))).toBe(true);
    expect(i.files.get("ofen-o/camera/cavity001.jpg")).toEqual(Buffer.from([3]));
    const metaCalls = i.setObjectNotExistsAsync.mock.calls.filter(c => c[0] === "homeconnect.0");
    expect(metaCalls).toHaveLength(1);
    expect(metaCalls[0][1]).toMatchObject({ type: "meta", common: { type: "meta.user" } });
    await port.removeOwnFiles("ofen-o");
    await port.removeOwnFiles("gone");
    expect(i.files.size).toBe(0);
  });

  it("hands on why a folder could not be removed — only a missing one is no failure", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const port = ctx.syncs[0].port as unknown as { removeOwnFiles(folder: string): Promise<void> };
    (ctx.i as unknown as { delFileAsync: ReturnType<typeof vi.fn> }).delFileAsync.mockRejectedValueOnce(
      new Error("Connection is closed."),
    );
    await expect(port.removeOwnFiles("ofen-o")).rejects.toThrow("Connection is closed.");
  });

  it("answers false when the file cannot be written", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    const port = ctx.syncs[0].port as unknown as { writeOwnFile(name: string, data: Uint8Array): Promise<boolean> };
    (ctx.i as unknown as { writeFileAsync: ReturnType<typeof vi.fn> }).writeFileAsync.mockRejectedValueOnce(
      new Error("full"),
    );
    expect(await port.writeOwnFile("a.jpg", new Uint8Array([1]))).toBe(false);
  });
});

describe("a stop at any moment", () => {
  afterEach(() => {
    limitsMock.widen = 1;
  });

  /** Every database call of the adapter; the second half writes. */
  const READS = ["getStateAsync", "getObjectAsync", "getStatesAsync", "getObjectListAsync", "getAdapterObjectsAsync"];
  READS.push("getForeignObjectsAsync", "getForeignObjectAsync", "getForeignStatesAsync");
  const WRITES = ["setState", "setStateChangedAsync", "extendObject", "setForeignObject", "extendForeignObjectAsync"];
  WRITES.push("setObjectNotExistsAsync", "setForeignStateAsync", "delObjectAsync", "delForeignObjectAsync");

  const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

  /** What one start with a stop in it showed. */
  interface Run {
    /** How many database calls the whole run made. */
    calls: number;
    /** The writes that reached the database after the unload callback. */
    late: string[];
    /** The markers that were green at the end. */
    green: string[];
    /** Whether the stop came: the requests' pacing lets the number of calls differ by a few from run to run. */
    stopped: boolean;
    /** Whether the start had read its own states: before that it knows no marker, the next start turns them off. */
    read: boolean;
  }

  /**
   * One start on the tree an older version left — a device under its old id, the numbered history, a datapoint of an
   * old channel, both markers and the appliance green as after a crash — with the real appliance sync behind it.
   *
   * @param stopAt the database call the stop comes with; 0 for none
   * @param behind whether the chain after the sign-in runs on behind the start, as after a sign-in in the panel
   * @param live whether the start is over before the first counted call, and events and a user's write come in
   * @returns what it showed
   */
  async function startAndStop(stopAt: number, behind: boolean, live: boolean): Promise<Run> {
    limitsMock.widen = 1000;
    const base = "/api/homeappliances";
    const answers: Record<string, unknown> = {
      [base]: {
        homeappliances: [{ haId: "HA-1", name: "Wt", type: "WasherDryer", enumber: "WN54C2A40/01", connected: true }],
      },
      [`${base}/HA-1/status`]: {
        status: [{ key: "BSH.Common.Status.DoorState", value: "BSH.Common.EnumType.DoorState.Open" }],
      },
      [`${base}/HA-1/settings`]: { settings: [{ key: "BSH.Common.Setting.ChildLock", value: false }] },
    };
    httpMock.getJson.mockImplementation((_base: string, path: string) =>
      Promise.resolve(path in answers ? okResult(answers[path]) : failResult(404)),
    );
    const ctx = setup();
    const i = ctx.i as unknown as Record<string, unknown> & typeof ctx.i;
    delete i.makeSync;
    i.makeSync = (port: AdapterPort): ApplianceSync => new ApplianceSync(port);
    const make = i.makeAuthController as (...args: unknown[]) => FakeAuthCtl;
    i.makeAuthController = (...args: unknown[]) => {
      const auth = make(...args);
      auth.start.mockImplementation(async () => {
        await (auth.port.setConnected as (c: boolean) => Promise<void>)(true);
        const chain = (auth.port.onSignedIn as () => Promise<void>)();
        if (!behind) {
          await chain;
        }
      });
      return auth;
    };

    const number = { type: "number", role: "value", read: true, write: false };
    const text = { type: "string", role: "text", read: true, write: false };
    const seed: Record<string, [string, Record<string, unknown>, Record<string, unknown>]> = {
      waschtrockner: ["device", { name: "Wt" }, { haId: "HA-1", type: "WasherDryer", enumber: "WN54C2A40/01" }],
      "waschtrockner.info": ["channel", { name: "info" }, {}],
      "waschtrockner.info.reachable": ["state", { name: "reachable", type: "boolean", role: "indicator" }, {}],
      "waschtrockner.history": ["channel", { name: "history" }, {}],
      "waschtrockner.history.program1": ["state", { name: "Program 1", ...text }, {}],
      "waschtrockner.history.duration1": ["state", { name: "Duration 1", ...number }, {}],
      "waschtrockner.lastRun": ["channel", { name: "lastRun" }, {}],
      "waschtrockner.lastRun.energy": ["state", { name: "Energy", ...number }, {}],
      "waschtrockner.status": ["channel", { name: "status" }, {}],
      "waschtrockner.status.remainingProgramTime": [
        "state",
        { name: "Remaining", ...number, unit: "seconds" },
        { bshKey: "BSH.Common.Option.RemainingProgramTime" },
      ],
    };
    for (const [id, [type, common, native]] of Object.entries(seed)) {
      i.objects.set(id, { type, common, native });
    }
    i.states.set("info.connection", { val: true, ack: true });
    i.states.set("auth.signedIn", { val: true, ack: true });
    i.states.set("waschtrockner.info.reachable", { val: true, ack: true });
    i.states.set("waschtrockner.history.program1", { val: "cotton", ack: true });
    i.states.set("waschtrockner.status.remainingProgramTime", { val: 60, ack: true });
    const foreign = i.getForeignObjectsAsync as (pattern: string) => Promise<Record<string, unknown>>;
    i.getForeignObjectsAsync = async (pattern: string, type?: string): Promise<Record<string, unknown>> =>
      pattern.startsWith("homeconnect.0.")
        ? structuredClone(
            Object.fromEntries(
              [...i.objects].filter(([, o]) => o.type === (type ?? "state")).map(([k, o]) => [`homeconnect.0.${k}`, o]),
            ),
          )
        : foreign(pattern);

    const run: Run = { calls: 0, late: [], green: [], stopped: false, read: false };
    let [called, counting] = [false, !live];
    let made = 0;
    const stop = (): void => ctx.i.onUnload(() => (called = true));
    for (const name of [...READS, ...WRITES]) {
      const real = i[name] as (...args: unknown[]) => Promise<unknown>;
      i[name] = async (...args: unknown[]): Promise<unknown> => {
        if (counting && ++run.calls === stopAt) {
          stop();
        }
        // The database answers later; what reaches it after the callback is lost or lands on a closed connection.
        made++;
        await tick();
        if (called && WRITES.includes(name)) {
          run.late.push(`${name} ${String(args[0])}`);
        }
        return real(...args);
      };
    }
    const quiet = async (): Promise<void> => {
      for (let still = 0; still < 20; still++) {
        const before = made;
        await tick();
        if (made !== before) {
          still = 0;
        }
      }
    };
    await ctx.i.onReady();
    await quiet();
    if (live) {
      counting = true;
      const { onEvent, onConnected } = ctx.streams[0].deps as unknown as {
        onEvent: (event: object) => void;
        onConnected: (up: boolean) => void;
      };
      const send = (event: string, items: object[] = []): void =>
        onEvent({ event, id: "HA-1", data: JSON.stringify({ haId: "HA-1", items }) });
      onConnected(true);
      send("STATUS", [{ key: "BSH.Common.Status.DoorState", value: "BSH.Common.EnumType.DoorState.Closed" }]);
      send("EVENT", [
        { key: "BSH.Common.Event.ProgramFinished", value: "BSH.Common.EnumType.EventPresentState.Present" },
      ]);
      send("DISCONNECTED");
      send("CONNECTED");
      i.onStateChange("homeconnect.0.wn54c2a40-1.settings.childLock", { val: true, ack: false });
      await quiet();
    }
    if (stopAt > 0 && run.calls >= stopAt) {
      expect(called).toBe(true);
    }
    run.green = [...i.states]
      .filter(([id, s]) => /^(info\.connection|auth\.signedIn|.*\.info\.reachable)$/.test(id) && s.val === true)
      .map(([id]) => id);
    run.stopped = called;
    run.read = i.ownStatesRead === true;
    return run;
  }

  it.each([
    ["the sign-in waits for the appliances", false, false],
    ["the appliances are read behind the sign-in", true, false],
    ["the start is over, events and a user's write come in", false, true],
  ])(
    "writes nothing after its callback and leaves no marker on — %s",
    async (_case, behind, live) => {
      const whole = await startAndStop(0, behind, live);
      // it really did its work: the tree moved and the appliance was read, or the events were written
      expect(whole.calls).toBeGreaterThan(live ? 10 : 50);
      expect(whole.green.some(id => id.endsWith(".info.reachable"))).toBe(true);
      const wrong: string[] = [];
      for (let at = 1; at <= whole.calls; at++) {
        const { late, green, stopped, read } = await startAndStop(at, behind, live);
        if (late.length > 0) {
          wrong.push(`stop at call ${at}: ${late.length} late, first ${late[0]}`);
        }
        if (stopped && read && green.length > 0) {
          wrong.push(`stop at call ${at}: green ${green.join(", ")}`);
        }
      }
      expect(wrong).toEqual([]);
    },
    60_000,
  );
});

describe("a stop during a sign-in step", () => {
  afterEach(() => {
    limitsMock.widen = 1;
  });

  const CALLS = ["getStateAsync", "getObjectAsync", "getStatesAsync", "getObjectListAsync", "getForeignObjectAsync"];
  const WRITES = ["setState", "setStateChangedAsync", "extendObject", "setForeignObject"];
  const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

  /** What Home Connect answers to a token request: the tokens, or the OAuth error of a refusal. */
  type Answer = "token" | "authorization_pending" | "unauthorized_client" | "expired_token";

  /** The step a stop comes into. */
  interface Step {
    /** The message of the settings panel; none for the poll of a link the user is to confirm. */
    command?: string;
    /** Whether the instance uses the app access. */
    app?: boolean;
    /** Whether the instance is signed in before the step. */
    signedIn?: boolean;
    /** What a token request gets during the step. */
    answer: Answer;
  }

  /**
   * One sign-in step with the real sign-in controller and a stop in it.
   *
   * @param step the step
   * @param stopAt the database call or request the stop comes with; 0 for none
   * @returns how many calls there were and what went wrong
   */
  async function stepAndStop(step: Step, stopAt: number): Promise<{ calls: number; wrong: string[] }> {
    const [fs, os] = [await import("node:fs"), await import("node:os")];
    limitsMock.widen = 1000;
    const folder = fs.mkdtempSync(join(os.tmpdir(), "hc-main-step-"));
    dataFolder.path = folder;
    let [calls, made] = [0, 0];
    let [counting, stopping, called] = [false, false, false];
    let answer: Answer = step.signedIn ? "token" : "authorization_pending";
    const wrong: string[] = [];
    const ctx = setup(step.app ? { accessMode: "app" } : {});
    const i = ctx.i as unknown as Record<string, unknown> & typeof ctx.i;
    i.makeAuthController = (internalOf(new Homeconnect()) as unknown as Record<string, unknown>).makeAuthController;
    const timers: Array<() => void> = [];
    ctx.i.setTimeout.mockImplementation((cb: () => void, ms: number): unknown => {
      if (stopping) {
        // js-controller refuses a timer during a stop with a warning
        wrong.push("a timer during the stop");
        return undefined;
      }
      return ms < 3000 ? globalThis.setTimeout(cb, 0) : timers.push(cb);
    });
    const point = (): void => {
      made++;
      if (counting && ++calls === stopAt) {
        stopping = true;
        ctx.i.onUnload(() => (called = true));
      }
    };
    httpMock.postForm.mockImplementation(async (...args: unknown[]) => {
      point();
      await tick();
      await tick();
      if (JSON.stringify(args).includes("device_authorization")) {
        const body = { device_code: "DC", user_code: "1", verification_uri: "https://v", interval: 5, expires_in: 600 };
        return { status: 200, ok: true, body };
      }
      return answer === "token"
        ? { status: 200, ok: true, body: { access_token: "AT", refresh_token: "RT", expires_in: 86400 } }
        : { status: 400, ok: false, body: { error: answer } };
    });
    for (const name of [...CALLS, ...WRITES]) {
      const real = i[name] as (...args: unknown[]) => Promise<unknown>;
      i[name] = async (...args: unknown[]): Promise<unknown> => {
        point();
        await tick();
        if (called && WRITES.includes(name)) {
          wrong.push(`late ${name} ${String(args[0])}`);
        }
        return real(...args);
      };
    }
    const quiet = async (): Promise<void> => {
      for (let still = 0; still < 10; still++) {
        const before = made;
        await settle();
        await tick();
        if (made !== before) {
          still = 0;
        }
      }
    };
    try {
      await ctx.i.onReady();
      await quiet();
      if (step.signedIn) {
        timers.splice(0).forEach(cb => cb());
        await quiet();
        expect(i.states.get("auth.signedIn")?.val).toBe(true);
      }
      ctx.i.registerNotification.mockClear();
      answer = step.answer;
      counting = true;
      if (step.command) {
        void i.onMessage({ command: step.command, from: "admin.0", message: {} });
      } else {
        timers.splice(0).forEach(cb => cb());
      }
      await quiet();
    } finally {
      dataFolder.path = "";
      fs.rmSync(folder, { recursive: true, force: true });
    }
    if (stopping) {
      if (!called) {
        wrong.push("no callback");
      }
      for (const id of ["info.connection", "auth.signedIn"]) {
        if (i.states.get(id)?.val === true) {
          wrong.push(`${id} stays on`);
        }
      }
    }
    return { calls, wrong };
  }

  it.each<[string, Step]>([
    ["a new link", { command: "requestSignIn", answer: "authorization_pending" }],
    ["a reset while signed in", { command: "resetLogin", signedIn: true, answer: "authorization_pending" }],
    ["the app's sign-in page", { command: "appSignInLink", app: true, answer: "authorization_pending" }],
    ["a reset in the app access", { command: "resetLogin", app: true, answer: "authorization_pending" }],
    ["the user confirmed", { answer: "token" }],
    ["Home Connect refuses the application", { answer: "unauthorized_client" }],
    ["the link ran out", { answer: "expired_token" }],
  ])(
    "writes nothing after its callback — %s",
    async (_case, step) => {
      const { calls, wrong } = await stepAndStop(step, 0);
      expect(calls).toBeGreaterThan(0);
      for (let at = 1; at <= calls; at++) {
        wrong.push(...(await stepAndStop(step, at)).wrong.map(what => `stop at ${at}: ${what}`));
      }
      expect(wrong).toEqual([]);
    },
    60_000,
  );
});

describe("Homeconnect reads later what it missed", () => {
  const LIST = "/api/homeappliances";
  const PART = (name: string): string => `${LIST}/HA-1/${name}`;
  const FRIDGE = { haId: "HA-1", name: "Fridge", type: "FridgeFreezer", vib: "KAD92HBFP", connected: true };
  const MIN = 60_000;
  const HOUR = 60 * MIN;
  const T0 = 1_700_000_000_000;

  /** What Home Connect answers per path, and every request with its time since the start. */
  let answers: Record<string, JsonResult>;
  let asked: Array<[string, number]>;

  /**
   * Start an adapter with the real appliance sync and a signed-in account of one appliance.
   *
   * @returns the context
   */
  async function start(): Promise<Ctx> {
    const ctx = setup();
    ctx.i.makeSync = (port: AdapterPort): ApplianceSync => new ApplianceSync(port);
    await ctx.i.onReady();
    void ctx.auths[0].port.onSignedIn();
    await vi.advanceTimersByTimeAsync(10_000);
    return ctx;
  }
  const paths = (): string[] => asked.map(([path]) => path);
  const listTimes = (): number[] => asked.filter(([path]) => path === LIST).map(([, at]) => at);
  const up = async (ctx: Ctx, connected: boolean): Promise<void> => {
    (ctx.streams[0].deps.onConnected as unknown as (c: boolean) => void)(connected);
    await vi.advanceTimersByTimeAsync(5_000);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    asked = [];
    answers = {
      [LIST]: okResult({ homeappliances: [FRIDGE] }),
      [PART("status")]: okResult({ status: [{ key: "BSH.Common.Status.DoorState", value: "x.DoorState.Open" }] }),
      [PART("settings")]: okResult({ settings: [] }),
      [PART("commands")]: okResult({ commands: [] }),
    };
    httpMock.getJson.mockImplementation((_base: string, path: string) => {
      asked.push([path, Date.now() - T0]);
      return Promise.resolve(answers[path] ?? failResult(404));
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads the appliances once after a block that met the list at the start", async () => {
    const good = answers[LIST];
    answers[LIST] = failResult(429, { retryAfterMs: 54_000 });
    await start();
    answers[LIST] = good;
    await vi.advanceTimersByTimeAsync(43_000);
    expect(paths()).toEqual([LIST]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(paths()).toEqual([LIST, LIST, PART("status"), PART("settings"), PART("commands")]);
    expect(asked[1][1]).toBeGreaterThanOrEqual(54_000);
    // Everything is there: nothing is asked again.
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(asked).toHaveLength(5);
  });

  it("asks for a list Home Connect failed to give after a growing wait, an hour at most, until it comes", async () => {
    const good = answers[LIST];
    answers[LIST] = failResult(503);
    const ctx = await start();
    await vi.advanceTimersByTimeAsync(5 * HOUR);
    const waits = listTimes().map((at, n, all) => Math.round((at - (all[n - 1] ?? at)) / MIN));
    expect(waits).toEqual([0, 1, 2, 4, 8, 16, 32, 60, 60, 60]);
    // One request per attempt, nothing of the appliances without a list.
    expect(new Set(paths())).toEqual(new Set([LIST]));
    answers[LIST] = good;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(paths().slice(-4)).toEqual([LIST, PART("status"), PART("settings"), PART("commands")]);
    // No outage was behind it, and the log does not speak of one.
    expect(ctx.i.log.debug).toHaveBeenCalledWith("The appliance list came on a later attempt — read the appliances.");
    expect(ctx.i.log.warn).not.toHaveBeenCalledWith(expect.stringContaining("after the stream outage"));
    const count = asked.length;
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(asked).toHaveLength(count);
  });

  it.each([0, 403])("asks for the list again when it did not come for another reason (status %d)", async status => {
    answers[LIST] = failResult(status);
    await start();
    await vi.advanceTimersByTimeAsync(MIN);
    expect(paths()).toEqual([LIST, LIST]);
  });

  it("asks for the list again after a growing wait when the pass broke off before it", async () => {
    const ctx = setup();
    withSync(ctx, sync => sync.syncAppliances.mockRejectedValue(new Error("broken")));
    await ctx.i.onReady();
    void ctx.auths[0].port.onSignedIn();
    await vi.advanceTimersByTimeAsync(4 * MIN);
    expect(ctx.syncs[0].syncAppliances).toHaveBeenCalledTimes(3);
  });

  it("reads only what is missing after a block in the middle of a pass", async () => {
    const good = answers[PART("settings")];
    answers[PART("settings")] = failResult(429, { retryAfterMs: 54_000 });
    await start();
    answers[PART("settings")] = good;
    expect(paths()).toEqual([LIST, PART("status"), PART("settings")]);
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(paths().slice(3)).toEqual([PART("settings"), PART("commands")]);
    expect(asked[3][1]).toBeGreaterThanOrEqual(54_000);
  });

  it.each([
    ["failed to give", 500],
    ["did not answer for", 0],
  ])("asks only for the part Home Connect %s, and the next failure starts at a minute again", async (_, status) => {
    const good = answers[PART("status")];
    answers[PART("status")] = failResult(status);
    const ctx = await start();
    await vi.advanceTimersByTimeAsync(4 * MIN);
    expect(paths()).toEqual([LIST, PART("status"), PART("settings"), PART("commands"), PART("status"), PART("status")]);
    answers[PART("status")] = good;
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(asked).toHaveLength(7);
    answers[PART("status")] = failResult(500);
    asked = [];
    void ctx.i.apiGet(PART("status"));
    await vi.advanceTimersByTimeAsync(MIN + 5_000);
    expect(paths()).toEqual([PART("status"), PART("status")]);
  });

  it("asks nothing again after an answer that says no", async () => {
    answers[PART("settings")] = failResult(404);
    await start();
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(asked).toHaveLength(4);
  });

  it("asks nothing more once the adapter stopped during the wait", async () => {
    answers[LIST] = failResult(503);
    const ctx = await start();
    expect(ctx.i.live.resyncTimer).toBeDefined();
    const stopped = new Promise<void>(resolve => ctx.i.onUnload(resolve));
    expect(ctx.i.live.resyncTimer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(HOUR);
    await stopped;
    expect(paths()).toEqual([LIST]);
  });

  it("arranges nothing for a read that fails after the stop", async () => {
    const ctx = await start();
    let fail: (res: JsonResult) => void = () => undefined;
    httpMock.getJson.mockImplementationOnce(() => new Promise<JsonResult>(resolve => (fail = resolve)));
    const read = ctx.i.apiGet(PART("status"));
    await vi.advanceTimersByTimeAsync(2_000);
    ctx.i.onUnload(() => undefined);
    fail(failResult(503));
    await read;
    expect(ctx.i.live.resyncTimer).toBeUndefined();
  });

  it("does not call a read the stop ended held back by a block", async () => {
    const ctx = await start();
    const reads = [1, 2, 3].map(() => ctx.i.apiGet(PART("status")));
    ctx.i.onUnload(() => undefined);
    const [, second, third] = await Promise.all(reads); // the first went out at once
    expect([second, third]).toEqual([undefined, undefined]);
    expect(ctx.i.log.debug).not.toHaveBeenCalledWith(expect.stringContaining("REST paused"));
  });

  it("does not count an attempt that met a block: the wait after it starts at a minute", async () => {
    answers[LIST] = failResult(429, { retryAfterMs: 2 * MIN });
    await start();
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(listTimes()).toHaveLength(2); // the second one met the next block
    answers[LIST] = failResult(503);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    const waits = listTimes().map((at, n, all) => Math.round((at - (all[n - 1] ?? at)) / MIN));
    expect(waits).toEqual([0, 2, 2, 2]);
  });

  it("asks for the missing list at once when the stream comes back", async () => {
    answers[LIST] = failResult(503);
    const ctx = await start();
    await up(ctx, false);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    const before = listTimes().length;
    await up(ctx, true);
    expect(listTimes()).toHaveLength(before + 1);
  });

  it("asks nothing without a sign-in, and what is missing stays missing", async () => {
    answers[PART("status")] = failResult(503);
    const ctx = await start();
    ctx.auths[0].accessToken = undefined;
    asked = [];
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(paths()).toEqual([]);
    expect((ctx.i.sync as unknown as ApplianceSync).missesReads()).toBe(true);
  });

  it("reads the appliances once when the stream comes back from the block the list waited for", async () => {
    const good = answers[LIST];
    answers[LIST] = failResult(429, { retryAfterMs: 10 * MIN });
    const ctx = await start();
    answers[LIST] = good;
    await up(ctx, false);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    await up(ctx, true);
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(listTimes()).toHaveLength(2);
  });

  it("keeps an hour between the pass it caught up and the one after an outage", async () => {
    const good = answers[LIST];
    answers[LIST] = failResult(503);
    const ctx = await start();
    answers[LIST] = good;
    await vi.advanceTimersByTimeAsync(MIN);
    expect(listTimes()).toHaveLength(2);
    await up(ctx, true);
    await up(ctx, false);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    await up(ctx, true);
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    const times = listTimes();
    expect(times).toHaveLength(3);
    expect(times[2] - times[1]).toBeGreaterThanOrEqual(HOUR);
    expect(times[2] - times[1]).toBeLessThan(HOUR + 5_000);
  });

  it("catches up a missing part at once although an outage's re-read waits out its hour", async () => {
    const ctx = await start();
    await up(ctx, true);
    for (const wait of [2 * MIN, 2 * MIN]) {
      await up(ctx, false);
      await vi.advanceTimersByTimeAsync(wait);
      await up(ctx, true);
    }
    expect(listTimes()).toHaveLength(2); // the start and the first outage; the second waits
    asked = [];
    const later = ctx.i.live.resyncTimer;
    const good = answers[PART("status")];
    answers[PART("status")] = failResult(500);
    void ctx.i.apiGet(PART("status"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ctx.i.clearTimeout).toHaveBeenCalledWith(later); // one timer, the earlier one
    answers[PART("status")] = good;
    await vi.advanceTimersByTimeAsync(MIN);
    expect(paths()).toEqual([PART("status"), PART("status")]);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(listTimes()).toHaveLength(1);
  });
});
