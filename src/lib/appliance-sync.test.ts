import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { vi, describe, it, expect, afterEach, beforeEach } from "vitest";

// The package itself looks for a js-controller, its text module does not: every name in these tests is filled by the code
// that fills it in the running adapter, with the shipped admin/i18n files.
vi.mock("@iobroker/adapter-core", async () => {
  const require = createRequire(__filename);
  const texts = join(dirname(require.resolve("@iobroker/adapter-core")), "i18n.js");
  const I18n = require(texts) as { init(rootDir: string, language: string): Promise<unknown> };
  await I18n.init(join(__dirname, "../../admin"), "en");
  return { I18n };
});

import { ApplianceSync, parseAppliancePath, type AccountServiceCalls, type AdapterPort } from "./appliance-sync";
import type { AppFavorite, ServiceNotification, ShiftRange } from "./account-services";
import type { CameraKind, MediaItem } from "./camera";
import type { ApplianceDescription } from "./device-description";
import {
  moveDatapoints,
  replaceDatapoints,
  resumeMoves,
  type DatapointMoveAdapter,
  type MoveResult,
  type ResumedMove,
} from "./datapoint-move";
import type { RemovalAdapter } from "./object-removal";
import { deviceIcon, ICON_URI_PREFIX } from "./device-icons";
import { tName } from "./i18n";
import { programLabels } from "./value-labels";
import type { WriteRequest } from "./command-dispatch";
import type { JsonResult } from "./http";

const NS = "homeconnect.0";
const ok: JsonResult = { status: 204, ok: true, data: undefined, error: undefined };

/**
 * The merge js-controller performs on extendObject (node.extend(true, target, source)):
 * plain objects and ARRAYS are merged recursively, `undefined` is not copied,
 * `null` overwrites.
 *
 * @param target the object as it stands in the database
 * @param source the partial update
 * @returns the merged object
 */
function deepExtend(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = Array.isArray(target) ? ([...target] as never) : { ...target };
  for (const [key, value] of Object.entries(source)) {
    if (value !== null && (Array.isArray(value) || (typeof value === "object" && value !== undefined))) {
      const base = out[key];
      const seed = Array.isArray(value)
        ? Array.isArray(base)
          ? base
          : []
        : base !== null && typeof base === "object" && !Array.isArray(base)
          ? base
          : {};
      out[key] = deepExtend(seed as Record<string, unknown>, value as Record<string, unknown>);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

/** A recording in-memory AdapterPort — no adapter, no network. */
class FakePort implements AdapterPort {
  readonly namespace = NS;
  /** The ioBroker system language (undefined = English labels). */
  language: string | undefined = undefined;
  /** Recorded log lines as `level: message`, so "what did the user see" is assertable. */
  readonly logs: string[] = [];
  readonly log = {
    debug: (m: string) => this.logs.push(`debug: ${m}`),
    info: (m: string) => this.logs.push(`info: ${m}`),
    warn: (m: string) => this.logs.push(`warn: ${m}`),
    error: (m: string) => this.logs.push(`error: ${m}`),
    silly: () => {},
  } as unknown as ioBroker.Logger;

  readonly objects = new Map<string, ioBroker.PartialObject>();
  readonly states = new Map<string, ioBroker.StateValue>();
  /** The ack each state carries — `false` after a user write, `true` once the adapter (the device) confirmed it. */
  readonly acks = new Map<string, boolean>();
  readonly deleted: string[] = [];
  readonly writes: WriteRequest[] = [];
  readonly getCalls: string[] = [];
  /** Every extendObject id, with repeats — an object must not be rewritten per sync. */
  readonly extendCalls: string[] = [];
  /** Every getState id, with repeats — the start payload must only be read for a start. */
  readonly getStateCalls: string[] = [];
  /** Every state write in order — a button press must produce exactly one. */
  readonly stateWrites: Array<{ id: string; val: ioBroker.StateValue }> = [];

  /** path → unwrapped data; absent ⇒ apiGet resolves undefined (a failure). */
  readonly getResponses = new Map<string, unknown>();
  writeResult: JsonResult | undefined = ok;
  /** Answers for the next writes, one each; {@link writeResult} answers once they are used up. */
  writeResults: JsonResult[] = [];
  /** Per write the refusal the sync goes on from — main warns about every other one. */
  goesOnFrom: (string | undefined)[] = [];
  primeDevices: Record<string, ioBroker.Object> = {};
  primeStates: Record<string, ioBroker.Object> = {};
  primeChannels: Record<string, ioBroker.Object> = {};
  primeFolders: Record<string, ioBroker.Object> = {};

  extendObject(id: string, obj: ioBroker.PartialObject): Promise<unknown> {
    this.extendCalls.push(id);
    // The real extendObject merges DEEPLY (js-controller 7.2.2 → node.extend(true, …)):
    // objects key by key, arrays element by element, `undefined` is skipped and
    // `null` overwrites. Emulated faithfully — a shallow merge here would hide
    // exactly the stale-entry problem the refresh has to solve.
    const existing = this.objects.get(id) as Record<string, unknown> | undefined;
    this.objects.set(id, existing ? deepExtend(existing, obj as unknown as Record<string, unknown>) : obj);
    return Promise.resolve();
  }
  /** The moment a write named as the value's own (`lc`), by id. */
  readonly changedAt = new Map<string, number>();
  setState(id: string, state: ioBroker.SettableState): Promise<unknown> {
    const val = (state as { val: ioBroker.StateValue }).val;
    if (state.lc !== undefined) {
      this.changedAt.set(id, state.lc);
    }
    this.stateWrites.push({ id, val });
    this.states.set(id, val);
    this.acks.set(id, (state as { ack?: boolean }).ack === true);
    return Promise.resolve();
  }
  /**
   * What js-controller does with a user's write before the adapter sees it: the
   * value lands in the database unconfirmed (ack:false).
   *
   * @param id the state id relative to the namespace
   * @param val the written value
   */
  userWrite(id: string, val: ioBroker.StateValue): void {
    this.states.set(id, val);
    this.acks.set(id, false);
  }
  setStateChanged(id: string, state: ioBroker.SettableState): Promise<unknown> {
    // js-controller writes only when the value actually differs. A fake that
    // always writes cannot tell the two calls apart — and then no test notices
    // when a value write turns into an unconditional one (history churn, a
    // change event on every sync).
    // Like js-controller 7.2.5 `_setStateChangedHelper`: a different ack is a change too —
    // the device confirming the value a user just wrote must reach the database.
    const val = (state as { val: ioBroker.StateValue }).val;
    const ack = (state as { ack?: boolean }).ack;
    if (
      this.states.has(id) &&
      this.states.get(id) === val &&
      (ack === undefined || (this.acks.get(id) ?? true) === ack)
    ) {
      return Promise.resolve();
    }
    return this.setState(id, state);
  }
  getState(id: string): Promise<ioBroker.State | null | undefined> {
    this.getStateCalls.push(id);
    return Promise.resolve(
      this.states.has(id)
        ? ({ val: this.states.get(id), ack: this.acks.get(id) ?? true, ...this.stateMeta.get(id) } as ioBroker.State)
        : null,
    );
  }
  getObject(id: string): Promise<ioBroker.Object | null | undefined> {
    // A copy, like the controller hands every read: with the stored object itself,
    // a change the code makes on what it read lands in the store without a write.
    const obj = this.objects.get(id) as ioBroker.Object | undefined;
    return Promise.resolve(obj ? structuredClone(obj) : null);
  }
  /** Objects outside the namespace — aliases (`alias.*`) and rooms/functions (`enum.*`), by full id. */
  readonly foreign = new Map<string, ioBroker.Object>();
  /** The relative root of every tree or datapoint the sync had replaced. */
  readonly replaced: string[] = [];

  /**
   * The namespace-relative id of a full id, or undefined for a foreign one.
   *
   * @param id a full id
   * @returns the relative id
   */
  private rel(id: string): string | undefined {
    return id.startsWith(`${NS}.`) ? id.slice(NS.length + 1) : undefined;
  }
  getAdapterObjects(): Promise<Record<string, ioBroker.Object | null | undefined>> {
    return Promise.resolve(
      structuredClone(
        Object.fromEntries([...this.objects].map(([id, obj]) => [`${NS}.${id}`, obj as ioBroker.Object])),
      ),
    );
  }
  /** Timestamps and quality of stored values, by relative id — a move must carry them. */
  readonly stateMeta = new Map<string, { ts?: number; lc?: number; q?: number }>();
  setForeignObject(id: string, obj: ioBroker.SettableObject): Promise<unknown> {
    const rel = this.rel(id);
    if (rel === undefined) {
      this.foreign.set(id, structuredClone(obj) as ioBroker.Object);
      return Promise.resolve();
    }
    this.extendCalls.push(rel);
    this.objects.set(rel, structuredClone(obj));
    return Promise.resolve();
  }
  private extendForeignObject(id: string, patch: ioBroker.PartialObject): Promise<unknown> {
    const rel = this.rel(id);
    if (rel === undefined) {
      const existing = this.foreign.get(id) as Record<string, unknown> | undefined;
      this.foreign.set(id, deepExtend(existing ?? {}, patch as Record<string, unknown>) as unknown as ioBroker.Object);
      return Promise.resolve();
    }
    return this.extendObject(rel, patch);
  }
  private setForeignState(id: string, state: ioBroker.SettableState): Promise<unknown> {
    const rel = this.rel(id) ?? id;
    const { ts, lc, q } = state as { ts?: number; lc?: number; q?: number };
    if (ts !== undefined || lc !== undefined || q !== undefined) {
      this.stateMeta.set(rel, { ts, lc, q });
    }
    return this.setState(rel, state);
  }
  getAliases(): Promise<Record<string, ioBroker.Object | null | undefined>> {
    return Promise.resolve(
      structuredClone(Object.fromEntries([...this.foreign].filter(([id]) => id.startsWith("alias.")))),
    );
  }
  getEnums(): Promise<Record<string, unknown>> {
    return Promise.resolve(
      structuredClone(Object.fromEntries([...this.foreign].filter(([id]) => id.startsWith("enum.")))),
    );
  }
  /** Ids whose write as an object or a value fails, by relative id — a move that breaks off in the middle. */
  readonly failingWrites = new Set<string>();
  /** The relative ids a move or a replacement deleted: a primed object among them is gone for the building block too. */
  private readonly gone = new Set<string>();
  /** The relative ids a move wrote: a listing names them from then on. */
  private readonly movedIn = new Set<string>();
  /** Every move the sync asked for, by relative ids. */
  readonly moves: Array<{ from: string; to: string; fill: boolean }> = [];
  /** The moves that did not finish, as main holds them: relative id → what it is ({@link AdapterPort.openMove}). */
  readonly open = new Map<string, "source" | "closed">();

  /**
   * The adapter as the fleet's building block sees it, over this port's own maps — the moves run for real.
   *
   * @returns the store
   */
  private store(): DatapointMoveAdapter & RemovalAdapter {
    const primed = { ...this.primeDevices, ...this.primeChannels, ...this.primeFolders, ...this.primeStates };
    const at = (id: string): unknown => {
      const rel = this.rel(id);
      if (rel === undefined) {
        return structuredClone(this.foreign.get(id));
      }
      return structuredClone(this.objects.get(rel) ?? (this.gone.has(rel) ? undefined : primed[id]));
    };
    const failing = (id: string): void => {
      if (this.failingWrites.has(this.rel(id) ?? id)) {
        throw new Error("the database is gone");
      }
    };
    const ids = (): string[] =>
      [
        ...new Set([
          ...Object.keys(primed),
          ...[...this.objects.keys()].map(id => `${NS}.${id}`),
          ...this.foreign.keys(),
        ]),
      ]
        .filter(id => at(id) !== undefined)
        .sort();
    const store = {
      namespace: NS,
      config: {},
      log: this.log,
      getObjectListAsync: ({ startkey, endkey }: { startkey: string; endkey: string }) =>
        Promise.resolve({
          rows: ids()
            .filter(id => id >= startkey && id <= endkey)
            .map(id => ({ id, value: at(id) })),
        }),
      getForeignObjectAsync: (id: string) => Promise.resolve(at(id)),
      getForeignObjectsAsync: (pattern: string, type?: string) =>
        Promise.resolve(
          Object.fromEntries(
            ids()
              .filter(id => id.startsWith(pattern.replace(/\*$/, "")))
              .map(id => [id, at(id)] as const)
              .filter(([, obj]) => (obj as { type?: string }).type === (type ?? "state")),
          ),
        ),
      setForeignObject: async (id: string, obj: ioBroker.SettableObject) => {
        failing(id);
        await this.setForeignObject(id, obj);
        const rel = this.rel(id);
        if (rel !== undefined) {
          this.movedIn.add(rel);
        }
      },
      extendForeignObjectAsync: async (id: string, patch: ioBroker.PartialObject) => {
        const rel = this.rel(id);
        if (rel !== undefined && !this.objects.has(rel)) {
          this.objects.set(rel, at(id) as ioBroker.PartialObject);
        }
        await this.extendForeignObject(id, patch);
      },
      getForeignStatesAsync: (wanted: string[]) =>
        Promise.resolve(
          Object.fromEntries(
            wanted.map(id => {
              const rel = this.rel(id) ?? id;
              const held = this.states.has(rel);
              return [
                id,
                held
                  ? { val: this.states.get(rel), ack: this.acks.get(rel) ?? true, ...this.stateMeta.get(rel) }
                  : null,
              ];
            }),
          ),
        ),
      setState: async (id: string, state: ioBroker.SettableState) => {
        failing(id);
        await this.setForeignState(id, state);
      },
      delForeignObjectAsync: (id: string) => {
        const rel = this.rel(id) ?? id;
        failing(id);
        this.deleted.push(rel);
        this.gone.add(rel);
        this.movedIn.delete(rel);
        this.objects.delete(rel);
        this.states.delete(rel);
        for (const [enumId, obj] of this.foreign) {
          const common = obj.common as { members?: string[] };
          if (enumId.startsWith("enum.") && Array.isArray(common.members)) {
            common.members = common.members.filter(member => member !== id);
          }
        }
        return Promise.resolve();
      },
    };
    return store as unknown as DatapointMoveAdapter & RemovalAdapter;
  }
  async moveDatapoints(from: string, to: string, options?: { fill?: boolean }): Promise<MoveResult> {
    const fill = options?.fill === true;
    this.moves.push({ from, to, fill });
    return moveDatapoints(this.store(), `${NS}.${from}`, `${NS}.${to}`, String, { fill });
  }
  replaceDatapoints(from: string, successors: ReadonlyMap<string, readonly string[]>): Promise<number> {
    this.replaced.push(from);
    const store = this.store();
    return replaceDatapoints(
      store,
      `${NS}.${from}`,
      id => successors.get(id) ?? [],
      String,
      async root => {
        const { rows } = await store.getObjectListAsync({ startkey: root, endkey: `${root}.\u9999` });
        for (const { id } of rows.filter(row => row.id === root || row.id.startsWith(`${root}.`)).reverse()) {
          await store.delForeignObjectAsync(id);
        }
      },
    );
  }
  /**
   * What main does first at every start: the moves an earlier start left go on.
   *
   * @returns what became of each, by its old full id
   */
  async resume(): Promise<Map<string, ResumedMove>> {
    const resumed = await resumeMoves(this.store(), String, {});
    for (const move of resumed.values()) {
      if (move.open) {
        move.ids.forEach((id, n) => this.open.set(this.rel(id) ?? id, move.atOldId && n === 0 ? "source" : "closed"));
      }
    }
    return resumed;
  }
  openMove(id: string): "source" | "closed" | undefined {
    return this.open.get([...this.open.keys()].find(root => id === root || id.startsWith(`${root}.`)) ?? "");
  }
  removeObject(id: string): Promise<void> {
    this.deleted.push(id);
    this.objects.delete(id);
    this.states.delete(id);
    return Promise.resolve();
  }
  /** Values deleted on their own — the object stays (it turned into another kind). */
  readonly deletedValues: string[] = [];
  delState(id: string): Promise<void> {
    this.deletedValues.push(id);
    this.states.delete(id);
    return Promise.resolve();
  }
  delObjectRecursive(id: string): Promise<void> {
    this.deleted.push(id);
    for (const map of [this.objects, this.states] as Map<string, unknown>[]) {
      for (const key of [...map.keys()]) {
        if (key === id || key.startsWith(`${id}.`)) {
          map.delete(key);
        }
      }
    }
    return Promise.resolve();
  }
  getForeignObjects(
    _pattern: string,
    type: "state" | "device" | "channel" | "folder",
  ): Promise<Record<string, ioBroker.Object>> {
    const byType = {
      device: this.primeDevices,
      channel: this.primeChannels,
      folder: this.primeFolders,
      state: this.primeStates,
    };
    const held = Object.entries(byType[type]).filter(([id]) => !this.gone.has(this.rel(id) ?? id));
    const moved = [...this.movedIn]
      .filter(id => this.objects.get(id)?.type === type)
      .map(id => [`${NS}.${id}`, this.objects.get(id)] as const);
    return Promise.resolve(structuredClone(Object.fromEntries([...held, ...moved]) as Record<string, ioBroker.Object>));
  }
  /** The sync under test — the transport reports classified appliance answers back to it, like main does. */
  sync: ApplianceSync | undefined;
  /** Paths Home Connect answers with `SDK.Error.UnsupportedProgram`. */
  readonly unsupportedPaths = new Set<string>();
  /** Paths Home Connect answers with `SDK.Error.HomeAppliance.Connection.Initialization.Failed`. */
  readonly notReadyPaths = new Set<string>();
  /** Paths Home Connect refuses for good (a 4xx that is no appliance state). */
  readonly refusedPaths = new Set<string>();
  /** Paths that get no answer of their own: Home Connect blocks, failed or did not answer. */
  readonly missedPaths = new Set<string>();
  /** Managed timers, driven by hand ({@link fire}). */
  readonly timers: Array<{ cb: () => void; ms: number; cleared: boolean; fired: boolean }> = [];

  /** Called on every GET before it answers — lets a test interleave a stop with a read in flight. */
  onGet: ((path: string) => void) | undefined;
  /** What the transport says about Home Connect's error limit (see `AdapterPort.errorBudgetLeft`). */
  errorBudget = true;

  errorBudgetLeft(): boolean {
    return this.errorBudget;
  }

  apiGet(path: string): Promise<unknown> {
    this.getCalls.push(path);
    this.onGet?.(path);
    if (this.unsupportedPaths.has(path)) {
      this.sync?.noteUnsupportedProgram(path);
      return Promise.resolve(undefined);
    }
    if (this.notReadyPaths.has(path)) {
      this.sync?.noteNotReady(path);
      return Promise.resolve(undefined);
    }
    if (this.refusedPaths.has(path)) {
      this.sync?.noteRefused(path);
      return Promise.resolve(undefined);
    }
    if (this.missedPaths.has(path)) {
      this.sync?.noteMissed(path);
      return Promise.resolve(undefined);
    }
    return Promise.resolve(this.getResponses.get(path));
  }
  setTimer(cb: () => void, ms: number): unknown {
    const timer = { cb, ms, cleared: false, fired: false };
    this.timers.push(timer);
    return timer;
  }
  clearTimer(handle: unknown): void {
    (handle as { cleared: boolean }).cleared = true;
  }
  /** Timers armed and neither cleared nor fired yet. */
  pendingTimers(): Array<{ cb: () => void; ms: number; cleared: boolean; fired: boolean }> {
    return this.timers.filter(t => !t.cleared && !t.fired);
  }
  /** Fire every pending timer once, as the host would. */
  fire(): void {
    for (const t of this.pendingTimers()) {
      t.fired = true;
      t.cb();
    }
  }
  apiWrite(req: WriteRequest, goesOnFrom?: string): Promise<JsonResult | undefined> {
    this.writes.push(req);
    this.goesOnFrom.push(goesOnFrom);
    return Promise.resolve(this.writeResults.shift() ?? this.writeResult);
  }
}

/** Let the fire-and-forget stream/write chains settle. */
const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 5));

/**
 * The appliance confirming values over the event stream (a NOTIFY), then let it land.
 *
 * @param sync the sync under test
 * @param items the confirmed key/value pairs
 * @param haId the appliance
 */
async function notify(
  sync: ApplianceSync,
  items: Array<{ key: string; value: unknown; unit?: string }>,
  haId = "HA-1",
): Promise<void> {
  sync.handleStreamEvent({ event: "NOTIFY", data: JSON.stringify({ haId, items }), id: undefined });
  await flush();
}

/**
 * Configure the endpoints one connected appliance's full sync hits.
 *
 * @param port Fake adapter port whose HTTP answers are primed
 * @param haId Home Connect appliance id
 * @param name Appliance name as the account lists it
 * @param parts Per-endpoint answers, each optional
 * @param parts.connected Whether the appliance reports as connected
 * @param parts.status Status endpoint payload
 * @param parts.settings Settings endpoint payload
 * @param parts.available Available programs endpoint payload
 * @param parts.commands Commands endpoint payload
 * @param parts.type Appliance type
 * @param parts.enumber E-number (model designation)
 * @param parts.vib VIB code
 */
function appliance(
  port: FakePort,
  haId: string,
  name: string,
  parts: {
    connected?: boolean;
    status?: unknown[];
    settings?: unknown[];
    available?: string[];
    commands?: unknown[];
    /** The appliance type (drives catalog events, door form, programs). */
    type?: string;
    /** Type-plate E-number (model part of the device id without a model code). Defaults to the name, so the fixture ids read `<name>-<haId tail>`; "" ⇒ absent. */
    enumber?: string;
    /** Model code fallback. */
    vib?: string;
  } = {},
): void {
  const base = `/api/homeappliances/${haId}`;
  const list =
    (port.getResponses.get("/api/homeappliances") as { homeappliances: unknown[] } | undefined)?.homeappliances ?? [];
  port.getResponses.set("/api/homeappliances", {
    homeappliances: [
      ...list,
      {
        haId,
        name,
        connected: parts.connected ?? true,
        type: parts.type ?? "Dishwasher",
        enumber: parts.enumber ?? name,
        vib: parts.vib,
      },
    ],
  });
  if (parts.status !== undefined) {
    port.getResponses.set(`${base}/status`, { status: parts.status });
  }
  if (parts.settings !== undefined) {
    port.getResponses.set(`${base}/settings`, { settings: parts.settings });
    // Home Connect answers the single-setting read with the definition — the
    // one source of whether a setting may be written (decision 27).
    for (const setting of parts.settings) {
      const key = (setting as { key?: unknown }).key;
      if (typeof key === "string") {
        port.getResponses.set(`${base}/settings/${encodeURIComponent(key)}`, setting);
      }
    }
  }
  port.getResponses.set(`${base}/programs/available`, { programs: (parts.available ?? []).map(key => ({ key })) });
  port.getResponses.set(`${base}/programs/selected`, {});
  port.getResponses.set(`${base}/programs/active`, {});
  if (parts.commands !== undefined) {
    port.getResponses.set(`${base}/commands`, { commands: parts.commands });
  }
}

/**
 * A restart of the adapter on the same database: the stored objects become what the next process primes from, and
 * a new sync with nothing in memory takes over.
 *
 * @param port the port whose stored objects the restart finds
 * @returns the new process's sync, primed from the stored tree
 */
async function restart(port: FakePort): Promise<ApplianceSync> {
  const byType: Record<string, Record<string, ioBroker.Object>> = {
    device: port.primeDevices,
    channel: port.primeChannels,
    folder: port.primeFolders,
    state: port.primeStates,
  };
  for (const [id, obj] of port.objects) {
    const into = byType[(obj as ioBroker.Object).type];
    if (into) {
      into[`${NS}.${id}`] = structuredClone(obj) as ioBroker.Object;
    }
  }
  const sync = new ApplianceSync(port);
  await sync.primeFromObjects();
  return sync;
}

describe("ApplianceSync.syncAppliances", () => {
  let port: FakePort;
  let sync: ApplianceSync;
  beforeEach(() => {
    port = new FakePort();
    sync = new ApplianceSync(port);
  });

  it("does not arm the option gate when no program is selected", async () => {
    // An appliance with nothing selected reports an empty /programs/selected.
    // Arming with that empty key would fetch a definition for "" (a request that
    // can only fail) and set the write gate to an EMPTY set — every option write
    // would then be refused until something re-armed it.
    appliance(port, "HA-1", "Geschirrspüler", { status: [] });
    await sync.syncAppliances();

    const badFetch = port.getCalls.filter(p => p.includes("/programs/available/") && p.endsWith("/"));
    expect(badFetch).toEqual([]);
    expect(port.getCalls).not.toContain("/homeappliances/HA-1/programs/available/");
  });

  it("refreshes the label of a command button that already exists", async () => {
    // A button from an older version carries a stale name. The sync must patch the
    // label instead of leaving the known object alone (mutation A23, 2026-09-08).
    const id = "geschirrspueler.commands.pauseProgram";
    const stale = {
      _id: "",
      type: "state",
      common: { name: "Old label", type: "boolean", role: "button", read: false, write: true },
      native: { bshKey: "BSH.Common.Command.PauseProgram" },
    } as unknown as ioBroker.Object;
    port.primeDevices = {
      [`${NS}.geschirrspueler`]: {
        _id: "",
        type: "device",
        common: {},
        native: { haId: "HA-1" },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = { [`${NS}.${id}`]: stale };
    port.objects.set(id, stale);
    await sync.primeFromObjects();

    appliance(port, "HA-1", "Geschirrspüler", {
      commands: [{ key: "BSH.Common.Command.PauseProgram", name: "Pause program" }],
    });
    await sync.syncAppliances();

    expect(port.extendCalls).toContain(id);
    // Our own translated name, not the cloud's single-language one.
    expect(port.objects.get(id)?.common?.name).toEqual(tName("cmdPauseProgram"));
  });

  it("writes a value only when it actually changed", async () => {
    // setStateChanged, not setState: an unchanged value written on every sync
    // fills the history and fires a change event each time.
    appliance(port, "HA-1", "Geschirrspüler", {
      status: [{ key: "BSH.Common.Status.DoorState", value: "BSH.Common.EnumType.DoorState.Closed" }],
    });
    await sync.syncAppliances();
    const first = port.stateWrites.filter(w => w.id.endsWith("doors.door")).length;
    expect(first).toBe(1);

    port.stateWrites.length = 0;
    await sync.syncAppliances();
    expect(port.stateWrites.filter(w => w.id.endsWith("doors.door"))).toEqual([]);
  });

  it("builds a speaking device tree with idiomatic values", async () => {
    appliance(port, "HA-1", "Geschirrspüler", {
      status: [{ key: "BSH.Common.Status.DoorState", value: "BSH.Common.EnumType.DoorState.Open" }],
      settings: [{ key: "BSH.Common.Setting.ChildLock", value: false }],
    });
    await sync.syncAppliances();

    expect(port.objects.has("geschirrspueler-1")).toBe(true);
    expect(port.objects.get("geschirrspueler-1")?.type).toBe("device");
    // The door is a proper boolean, not enum text (design principle: idiomatic types).
    expect(port.states.get("geschirrspueler-1.doors.door")).toBe(true);
    expect(port.objects.get("geschirrspueler-1.doors.door")?.common).toMatchObject({ type: "boolean" });
    // A dishwasher's door does not lock — no doorLocked state for this type.
    expect(port.objects.has("geschirrspueler-1.doors.doorLocked")).toBe(false);
    expect(port.objects.get("geschirrspueler-1.settings.childLock")?.common).toMatchObject({ write: true });
  });

  it("creates the catalog events of the type upfront — even for a switched-off appliance", async () => {
    appliance(port, "HA-1", "Geschirrspüler", { connected: false });
    await sync.syncAppliances();
    // Dishwasher catalog: the event exists with false BEFORE it ever fires.
    expect(port.states.get("geschirrspueler-1.events.saltNearlyEmpty")).toBe(false);
    expect(port.states.get("geschirrspueler-1.events.programAborted")).toBe(false);
    expect(port.objects.get("geschirrspueler-1.events.programFinished")?.common).toMatchObject({
      type: "boolean",
    });
  });

  it("derives the boolean programRunning from the operation state", async () => {
    appliance(port, "HA-1", "Waschtrockner", {
      type: "WasherDryer",
      status: [{ key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Run" }],
    });
    await sync.syncAppliances();
    expect(port.states.get("waschtrockner-1.status.operationState")).toBe("run");
    expect(port.states.get("waschtrockner-1.status.programRunning")).toBe(true);
  });

  it("gives a lockable-door type doorOpen AND doorLocked", async () => {
    appliance(port, "HA-1", "Waschtrockner", {
      type: "WasherDryer",
      status: [{ key: "BSH.Common.Status.DoorState", value: "BSH.Common.EnumType.DoorState.Locked" }],
    });
    await sync.syncAppliances();
    expect(port.states.get("waschtrockner-1.doors.door")).toBe(false);
    expect(port.states.get("waschtrockner-1.doors.doorLocked")).toBe(true);
  });

  it("routes nested BSH keys into their real channel instead of misc", async () => {
    appliance(port, "HA-1", "Kühlschrank", {
      type: "FridgeFreezer",
      status: [{ key: "Refrigeration.Common.Status.Door.Freezer", value: "BSH.Common.EnumType.DoorState.Open" }],
      settings: [{ key: "Refrigeration.Common.Setting.Light.Internal.Brightness", value: 70, unit: "%" }],
    });
    await sync.syncAppliances();
    // Per-compartment door → a speaking boolean under status, not "misc.freezer".
    expect(port.states.get("kuehlschrank-1.doors.freezer")).toBe(true);
    // A nested setting lands under settings and is writable.
    expect(port.states.get("kuehlschrank-1.settings.lightInternalBrightness")).toBe(70);
    expect(port.objects.get("kuehlschrank-1.settings.lightInternalBrightness")?.common).toMatchObject({ write: true });
    expect([...port.objects.keys()].some(k => k.includes(".misc."))).toBe(false);
  });

  it("creates no programs channel for a program-less appliance type", async () => {
    appliance(port, "HA-1", "Kühlschrank", { type: "FridgeFreezer", status: [], settings: [] });
    await sync.syncAppliances();
    expect([...port.objects.keys()].some(k => k.startsWith("kuehlschrank-1.programs"))).toBe(false);
  });

  it("creates each object once — a repeated item only updates the value", async () => {
    appliance(port, "HA-1", "Oven", {
      status: [{ key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Ready" }],
    });
    await sync.syncAppliances();
    port.objects.clear(); // if applyBshItem re-extended, the object would reappear
    await sync.syncAppliances();
    expect(port.objects.has("oven-1.status.operationState")).toBe(false);
    expect(port.states.get("oven-1.status.operationState")).toBe("ready");
  });

  it("gives two appliances of one model two trees, each named by its own number", async () => {
    appliance(port, "HA-AAAA1111", "Geschirrspüler", { status: [] });
    appliance(port, "HA-BBBB2222", "Geschirrspüler", { status: [] });
    await sync.syncAppliances();
    expect(port.objects.has("geschirrspueler-1111")).toBe(true);
    expect(port.objects.has("geschirrspueler-2222")).toBe(true);
  });

  it("gives start/stop buttons only to an appliance that has programs", async () => {
    appliance(port, "HA-FRIDGE", "Fridge", { status: [], available: [] });
    appliance(port, "HA-WASHER", "Washer", { status: [], available: ["LaundryCare.Washer.Program.Cotton"] });
    await sync.syncAppliances();
    expect(port.objects.has("fridge-idge.programs.start")).toBe(false);
    expect(port.objects.has("washer-sher.programs.start")).toBe(true);
  });
});

describe("ApplianceSync datapoint persistence", () => {
  let port: FakePort;
  let sync: ApplianceSync;
  beforeEach(() => {
    port = new FakePort();
    sync = new ApplianceSync(port);
  });

  it("keeps a state that a later, reduced response no longer carries", async () => {
    // The cloud reports a state-dependent SUBSET: a switched-off washer in
    // network standby answers with powerState only. That must never delete
    // anything (the childLock finding, 2026-09-01).
    appliance(port, "HA-1", "Waschtrockner", {
      type: "WasherDryer",
      settings: [
        { key: "BSH.Common.Setting.PowerState", value: "BSH.Common.EnumType.PowerState.On" },
        { key: "BSH.Common.Setting.ChildLock", value: false },
      ],
    });
    await sync.syncAppliances();
    expect(port.objects.has("waschtrockner-1.settings.childLock")).toBe(true);

    // Standby re-sync: only powerState comes back.
    port.getResponses.set("/api/homeappliances/HA-1/settings", {
      settings: [{ key: "BSH.Common.Setting.PowerState", value: "BSH.Common.EnumType.PowerState.Off" }],
    });
    await sync.syncAppliances();
    expect(port.deleted).not.toContain("waschtrockner-1.settings.childLock");
    expect(port.objects.has("waschtrockner-1.settings.childLock")).toBe(true);
  });

  it("keeps every state when the status GET fails entirely", async () => {
    appliance(port, "HA-1", "Oven", {
      type: "Oven",
      status: [{ key: "BSH.Common.Status.DoorState", value: "BSH.Common.EnumType.DoorState.Open" }],
    });
    await sync.syncAppliances();
    // Make the status GET fail (undefined).
    port.getResponses.delete("/api/homeappliances/HA-1/status");
    await sync.syncAppliances();
    expect(port.deleted).not.toContain("oven-1.doors.door");
    expect(port.objects.has("oven-1.doors.door")).toBe(true);
  });
});

describe("ApplianceSync.primeFromObjects + write after a restart-while-offline", () => {
  it("routes a settings write for an appliance that never synced this run", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.dishwasher`]: {
        _id: `${NS}.dishwasher`,
        type: "device",
        common: { name: "Dishwasher" },
        native: {
          haId: "HA-1",
          settingDefs: { "BSH.Common.Setting.PowerState": { type: "String", constraints: { access: "readWrite" } } },
        },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.dishwasher.settings.powerState`]: {
        _id: `${NS}.dishwasher.settings.powerState`,
        type: "state",
        common: { name: "powerState", type: "string", role: "text", read: true, write: true },
        native: {
          bshKey: "BSH.Common.Setting.PowerState",
          bshValues: ["BSH.Common.EnumType.PowerState.On", "BSH.Common.EnumType.PowerState.Off"],
        },
      } as unknown as ioBroker.Object,
    };
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();

    await sync.handleWrite(`${NS}.dishwasher.settings.powerState`, "off");
    expect(port.writes).toHaveLength(1);
    expect(port.writes[0]).toMatchObject({
      method: "PUT",
      path: "/api/homeappliances/HA-1/settings/BSH.Common.Setting.PowerState",
      body: { value: "BSH.Common.EnumType.PowerState.Off" },
    });
  });

  it("primes writable options into the start-payload set but not read-only display options", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.washer`]: {
        _id: "",
        type: "device",
        common: { name: "Washer" },
        native: { haId: "HA-2" },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.washer.options.spinSpeed`]: {
        _id: "",
        type: "state",
        common: { name: "spinSpeed", type: "string", role: "text", read: true, write: true },
        native: {
          bshKey: "LaundryCare.Washer.Option.SpinSpeed",
          bshValues: ["LaundryCare.Washer.EnumType.SpinSpeed.RPM1200"],
        },
      } as unknown as ioBroker.Object,
      [`${NS}.washer.options.remainingProgramTime`]: {
        _id: "",
        type: "state",
        common: { name: "remainingProgramTime", type: "number", role: "value", read: true, write: false },
        native: { bshKey: "BSH.Common.Option.RemainingProgramTime" },
      } as unknown as ioBroker.Object,
      [`${NS}.washer.options.finishInRelative`]: {
        _id: "",
        type: "state",
        common: { name: "finishInRelative", type: "number", role: "level", read: true, write: true, unit: "min" },
        native: { bshKey: "BSH.Common.Option.FinishInRelative" },
      } as unknown as ioBroker.Object,
    };
    // setState/getState use namespace-relative ids (like the adapter).
    port.states.set("washer.options.spinSpeed", "rpm1200");
    // Shown in minutes (decision 47) — the appliance gets seconds.
    port.states.set("washer.options.finishInRelative", 236);
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();

    // Start the (selected) program → only the writable option is collected.
    port.states.set("washer.programs.selectedProgram", "cotton");
    // selectedProgram meta needs bshValues to resolve; prime it too.
    port.primeStates[`${NS}.washer.programs.selectedProgram`] = {
      _id: "",
      type: "state",
      common: { write: true },
      native: { bshKey: "BSH.Common.Root.SelectedProgram", bshValues: ["LaundryCare.Washer.Program.Cotton"] },
    } as unknown as ioBroker.Object;
    await sync.primeFromObjects();

    await sync.handleWrite(`${NS}.washer.programs.start`, true);
    expect(port.writes).toHaveLength(1);
    expect(port.writes[0].body?.options).toEqual([
      { key: "LaundryCare.Washer.Option.SpinSpeed", value: "LaundryCare.Washer.EnumType.SpinSpeed.RPM1200" },
      { key: "BSH.Common.Option.FinishInRelative", value: 14160 },
    ]);
  });
});

describe("ApplianceSync.handleWrite", () => {
  it("resets a momentary command button to false after firing it", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.oven`]: { _id: "", type: "device", common: {}, native: { haId: "HA-1" } } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.oven.commands.pauseProgram`]: {
        _id: "",
        type: "state",
        common: { type: "boolean", role: "button", read: false, write: true },
        native: { bshKey: "BSH.Common.Command.PauseProgram" },
      } as unknown as ioBroker.Object,
    };
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();

    await sync.handleWrite(`${NS}.oven.commands.pauseProgram`, true);
    expect(port.writes[0]).toMatchObject({
      method: "PUT",
      path: "/api/homeappliances/HA-1/commands/BSH.Common.Command.PauseProgram",
    });
    expect(port.states.get("oven.commands.pauseProgram")).toBe(false);
  });

  it("leaves a button nobody answered pressed and unconfirmed", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.oven`]: { _id: "", type: "device", common: {}, native: { haId: "HA-1" } } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.oven.commands.pauseProgram`]: {
        _id: "",
        type: "state",
        common: { type: "boolean", role: "button", read: false, write: true },
        native: { bshKey: "BSH.Common.Command.PauseProgram" },
      } as unknown as ioBroker.Object,
    };
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    port.userWrite("oven.commands.pauseProgram", true);
    // Home Connect does not answer (the transport's status 0): nothing confirms the press.
    port.writeResult = { status: 0, ok: false, data: undefined, error: "fetch failed" };
    await sync.handleWrite(`${NS}.oven.commands.pauseProgram`, true);
    expect(port.writes).toHaveLength(1);
    expect(port.states.get("oven.commands.pauseProgram")).toBe(true);
    expect(port.acks.get("oven.commands.pauseProgram")).toBe(false);
  });

  it("lets a button fall back once Home Connect answered, also with a refusal (fleet suite D9)", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.oven`]: { _id: "", type: "device", common: {}, native: { haId: "HA-1" } } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.oven.commands.pauseProgram`]: {
        _id: "",
        type: "state",
        common: { type: "boolean", role: "button", read: false, write: true },
        native: { bshKey: "BSH.Common.Command.PauseProgram" },
      } as unknown as ioBroker.Object,
    };
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    port.userWrite("oven.commands.pauseProgram", true);
    // The appliance is in no state to pause: Home Connect answers, and the press is over.
    port.writeResult = { status: 409, ok: false, data: undefined, error: "SDK.Error.WrongOperationState" };
    await sync.handleWrite(`${NS}.oven.commands.pauseProgram`, true);
    expect(port.states.get("oven.commands.pauseProgram")).toBe(false);
    expect(port.acks.get("oven.commands.pauseProgram")).toBe(true);
  });

  it("ignores a write to an unknown device", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    await sync.handleWrite(`${NS}.ghost.settings.x`, true);
    expect(port.writes).toHaveLength(0);
  });
});

describe("ApplianceSync.handleStreamEvent", () => {
  it("applies NOTIFY items to a known device's states", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Oven", { status: [] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();

    sync.handleStreamEvent({
      event: "NOTIFY",
      id: "HA-1",
      data: JSON.stringify({
        items: [{ key: "BSH.Common.Status.DoorState", value: "BSH.Common.EnumType.DoorState.Closed" }],
      }),
    });
    await flush();
    expect(port.states.get("oven-1.doors.door")).toBe(false);
  });

  it("keeps a number setting a number when a value-less REST item arrives after a newer stream value", async () => {
    const port = new FakePort();
    const key = "Refrigeration.FridgeFreezer.Setting.SetpointTemperatureRefrigerator";
    appliance(port, "HA-1", "Kuehl", { type: "FridgeFreezer", status: [], settings: [{ key, value: 4, unit: "°C" }] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const id = "kuehl-1.settings.setpointTemperatureRefrigerator";
    expect((port.objects.get(id)?.common as ioBroker.StateCommon | undefined)?.type).toBe("number");

    // The next pass reads a key-only item, and the stream delivers a value for the
    // same key while that read is in flight — the REST answer is stale.
    port.getResponses.set("/api/homeappliances/HA-1/settings", { settings: [{ key }] });
    port.onGet = path => {
      if (path === "/api/homeappliances/HA-1/settings") {
        sync.handleStreamEvent({ event: "NOTIFY", id: "HA-1", data: JSON.stringify({ items: [{ key, value: 5 }] }) });
      }
    };
    await sync.syncAppliances();
    await flush();
    // Without a value the transformer can only guess text; that guess must not
    // refresh the metadata, stale or not (measured: number → string).
    expect((port.objects.get(id)?.common as ioBroker.StateCommon | undefined)?.type).toBe("number");
  });

  it("takes an event that arrives after the list and before its appliance is read, then the newer read", async () => {
    // The stream opens right after the appliance list (krobi 2026-11-05 18:50, "Strom zuerst"), so an appliance
    // can report while the one before it is still being read.
    const port = new FakePort();
    const key = "Refrigeration.FridgeFreezer.Setting.SetpointTemperatureRefrigerator";
    appliance(port, "HA-1", "Oven", { type: "Oven", status: [] });
    appliance(port, "HA-2", "Kuehl", { type: "FridgeFreezer", status: [], settings: [{ key, value: 4, unit: "°C" }] });
    await new ApplianceSync(port).syncAppliances();
    const id = "kuehl-2.settings.setpointTemperatureRefrigerator";
    expect(port.objects.has(id)).toBe(true);
    // The datapoint is not in the stored tree yet (an update brings it), and the appliance changes once more
    // between its event and its read.
    port.objects.delete(id);
    port.states.delete(id);
    port.getResponses.set("/api/homeappliances/HA-2/settings", { settings: [{ key, value: 6, unit: "°C" }] });
    const sync = await restart(port);
    port.extendCalls.length = 0;
    port.stateWrites.length = 0;

    // The fake answers at once, so the event and the start of the second appliance's pass can fall into the same
    // millisecond — which the stale check rightly reads as "the stream is newer". In the field the first
    // appliance's requests lie between them; a clock that moves on every reading models that.
    let clock = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => ++clock);
    try {
      await sync.syncAppliances(() =>
        sync.handleStreamEvent({ event: "NOTIFY", id: "HA-2", data: JSON.stringify({ items: [{ key, value: 5 }] }) }),
      );
      await flush();
    } finally {
      now.mockRestore();
    }
    // The event lands at once, and the read sent after it is the newer value — not judged stale.
    expect(port.stateWrites.filter(w => w.id === id).map(w => w.val)).toEqual([5, 6]);
    const common = port.objects.get(id)?.common as ioBroker.StateCommon | undefined;
    expect(common?.type).toBe("number");
    expect(common?.unit).toBe("°C");
    // The fleet's object-write rule of the inventory suites: at most three writes per object and start.
    expect(port.extendCalls.filter(x => x === id).length).toBeLessThanOrEqual(3);
  });

  describe("a connection event for an appliance the pass has listed but not reached yet", () => {
    // The list says whether an appliance was connected when the list was read; an event after it is newer. Since
    // the stream opens right after the list, such an event can come before the pass reaches its appliance.
    const KEY = "Refrigeration.FridgeFreezer.Setting.SetpointTemperatureRefrigerator";

    /**
     * An oven and a fridge on the account; the list reports the fridge as given.
     *
     * @param fridgeListed whether the list reports the fridge as connected
     * @param restarted whether the tree exists from an earlier run (else a fresh installation)
     * @returns the port and the sync of the run under test
     */
    async function account(
      fridgeListed: boolean,
      restarted: boolean,
    ): Promise<{ port: FakePort; sync: ApplianceSync }> {
      const port = new FakePort();
      appliance(port, "HA-1", "Oven", { type: "Oven", status: [] });
      appliance(port, "HA-2", "Kuehl", { type: "FridgeFreezer", status: [], settings: [{ key: KEY, value: 4 }] });
      // What a CONNECTED for an appliance the run does not know yet fetches.
      port.getResponses.set("/api/homeappliances/HA-2", {
        haId: "HA-2",
        name: "Kuehl",
        connected: true,
        type: "FridgeFreezer",
        enumber: "Kuehl",
      });
      let sync = new ApplianceSync(port);
      if (restarted) {
        await sync.syncAppliances();
        sync = await restart(port);
      }
      const list = port.getResponses.get("/api/homeappliances") as { homeappliances: Array<Record<string, unknown>> };
      list.homeappliances[1].connected = fridgeListed;
      port.getCalls.length = 0;
      return { port, sync };
    }

    /**
     * Run a pass that receives the given event right after its list.
     *
     * @param sync the sync under test
     * @param event the stream event's name
     */
    async function passWith(sync: ApplianceSync, event: string): Promise<void> {
      await sync.syncAppliances(() =>
        sync.handleStreamEvent({ event, id: "HA-2", data: JSON.stringify({ haId: "HA-2" }) }),
      );
      await flush();
    }

    const reads = (port: FakePort, path: string): number => port.getCalls.filter(p => p === path).length;

    it.each([false, true])("reads a CONNECTED appliance once (tree from an earlier run: %s)", async restarted => {
      const { port, sync } = await account(true, restarted);
      await passWith(sync, "CONNECTED");
      expect(reads(port, "/api/homeappliances/HA-2/status")).toBe(1);
      expect(reads(port, "/api/homeappliances/HA-2")).toBe(0);
      expect(port.states.get("kuehl-2.info.reachable")).toBe(true);
    });

    it("reads an appliance the list called offline as online once it connected", async () => {
      const { port, sync } = await account(false, true);
      await passWith(sync, "CONNECTED");
      expect(reads(port, "/api/homeappliances/HA-2/status")).toBe(1);
      expect(port.states.get("kuehl-2.info.reachable")).toBe(true);
    });

    it("does not read an appliance that disconnected after the list, and shows it offline", async () => {
      const { port, sync } = await account(true, true);
      await passWith(sync, "DISCONNECTED");
      expect(reads(port, "/api/homeappliances/HA-2/status")).toBe(0);
      expect(port.states.get("kuehl-2.info.reachable")).toBe(false);
    });

    it.each([false, true])(
      "does not build an appliance removed after the list again (earlier run: %s)",
      async restarted => {
        const { port, sync } = await account(true, restarted);
        await passWith(sync, "DEPAIRED");
        expect(reads(port, "/api/homeappliances/HA-2/status")).toBe(0);
        expect([...port.objects.keys()].filter(id => id.startsWith("kuehl-2"))).toEqual([]);
      },
    );
  });

  describe("a connection event while passes run", () => {
    const list = (port: FakePort): Array<Record<string, unknown>> =>
      (port.getResponses.get("/api/homeappliances") as { homeappliances: Array<Record<string, unknown>> })
        .homeappliances;
    const say = (sync: ApplianceSync, event: string, haId: string): void =>
      sync.handleStreamEvent({ event, id: haId, data: JSON.stringify({ haId }) });

    /** An oven and a fridge, both connected and read once. */
    async function two(): Promise<{ port: FakePort; sync: ApplianceSync }> {
      const port = new FakePort();
      appliance(port, "HA-1", "Oven", { type: "Oven", status: [] });
      appliance(port, "HA-2", "Kuehl", { type: "FridgeFreezer", status: [] });
      const sync = new ApplianceSync(port);
      port.sync = sync;
      await sync.syncAppliances();
      return { port, sync };
    }

    it("shows an appliance offline that disconnects after the pass read it", async () => {
      const { port, sync } = await two();
      port.onGet = path => {
        if (path === "/api/homeappliances/HA-2/status") {
          say(sync, "DISCONNECTED", "HA-1");
        }
      };
      await sync.syncAppliances();
      await flush();
      expect(port.states.get("oven-1.info.reachable")).toBe(false);
      expect(port.states.get("kuehl-2.info.reachable")).toBe(true);
    });

    it("keeps the event's word in a second pass that overlaps the first", async () => {
      const { port, sync } = await two();
      port.getCalls.length = 0;
      await Promise.all([sync.syncAppliances(), sync.syncAppliances(() => say(sync, "DISCONNECTED", "HA-2"))]);
      await flush();
      expect(port.states.get("kuehl-2.info.reachable")).toBe(false);
      expect(port.getCalls.filter(path => path === "/api/homeappliances/HA-2/status")).toEqual([]);
    });

    it("drops the re-read of an appliance that was not ready when it disconnects before the pass reaches it", async () => {
      const { port, sync } = await two();
      port.notReadyPaths.add("/api/homeappliances/HA-2/status");
      await sync.syncAppliances();
      expect(port.pendingTimers()).toHaveLength(1);
      expect(list(port)).toHaveLength(2);
      await sync.syncAppliances(() => say(sync, "DISCONNECTED", "HA-2"));
      await flush();
      expect(port.pendingTimers()).toEqual([]);
    });
  });

  it("fetches only the affected appliance on a CONNECTED for an unknown haId", async () => {
    const port = new FakePort();
    port.getResponses.set("/api/homeappliances/HA-NEW", { haId: "HA-NEW", name: "New Oven", connected: false });
    const sync = new ApplianceSync(port);

    sync.handleStreamEvent({ event: "CONNECTED", id: "HA-NEW", data: "{}" });
    await flush();
    expect(port.getCalls).toContain("/api/homeappliances/HA-NEW");
    expect(port.getCalls).not.toContain("/api/homeappliances");
  });

  it("prefers the payload haId over a stale SSE id (SSE ids persist across events)", async () => {
    const port = new FakePort();
    appliance(port, "HA-OVEN", "Oven", { status: [] });
    appliance(port, "HA-WASHER", "Washer", { status: [] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();

    // The SSE parser hands down the previous event's id ("HA-OVEN"); the payload names the washer.
    sync.handleStreamEvent({
      event: "NOTIFY",
      id: "HA-OVEN",
      data: JSON.stringify({
        haId: "HA-WASHER",
        items: [{ key: "BSH.Common.Status.DoorState", value: "BSH.Common.EnumType.DoorState.Open" }],
      }),
    });
    await flush();
    expect(port.states.get("washer-sher.doors.door")).toBe(true);
    expect(port.states.has("oven-oven.doors.door")).toBe(false);
  });
});

describe("ApplianceSync.settled", () => {
  it("waits for an event that is still being written", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Geschirrspüler", {
      status: [{ key: "BSH.Common.Status.DoorState", value: "BSH.Common.EnumType.DoorState.Closed" }],
    });
    await sync.syncAppliances();
    await sync.settled();
    const write = port.setStateChanged.bind(port);
    let finish = (): void => undefined;
    const gate = new Promise<void>(resolve => (finish = resolve));
    port.setStateChanged = async (id: string, state: ioBroker.SettableState): Promise<unknown> => {
      await gate;
      return write(id, state);
    };
    await notify(sync, [{ key: "BSH.Common.Status.DoorState", value: "BSH.Common.EnumType.DoorState.Open" }]);
    const settled = vi.fn();
    const wait = sync.settled().then(settled);
    await new Promise(resolve => setImmediate(resolve));
    expect(settled).not.toHaveBeenCalled();
    finish();
    await wait;
    expect(port.states.get("geschirrspueler-1.doors.door")).toBe(true);
  });
});

describe("ApplianceSync report accessors", () => {
  it("lists each appliance with its haId, name and reachability, and what the sync holds about it", async () => {
    const port = new FakePort();
    appliance(port, "HA-ON", "Oven", { status: [] });
    appliance(port, "HA-OFF", "Washer", { status: [], connected: false });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const list = sync.reportAppliances().sort((a, b) => a.id.localeCompare(b.id));
    expect(list.map(a => [a.id, a.haId, a.name, a.reachable])).toEqual([
      ["oven-on", "HA-ON", "Oven", true],
      ["washer-off", "HA-OFF", "Washer", false],
    ]);
    sync.noteUnsupportedProgram("/api/homeappliances/HA-ON/programs/available/Cooking.Oven.Program.X");
    expect(sync.reportState("oven-on")).toMatchObject({
      type: "Dishwasher",
      unsupportedPrograms: ["Cooking.Oven.Program.X"],
    });
  });
});

describe("ApplianceSync reachability", () => {
  it("creates info.reachable from the appliance list's connected flag", async () => {
    const port = new FakePort();
    appliance(port, "HA-ON", "Oven", { status: [] });
    appliance(port, "HA-OFF", "Washer", { status: [], connected: false });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();

    expect(port.objects.get("oven-on.info.reachable")?.common).toMatchObject({ type: "boolean", write: false });
    expect(port.states.get("oven-on.info.reachable")).toBe(true);
    expect(port.states.get("washer-off.info.reachable")).toBe(false);
  });

  it("tracks DISCONNECTED / CONNECTED / DEPAIRED stream events", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Oven", { status: [] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    expect(port.states.get("oven-1.info.reachable")).toBe(true);

    sync.handleStreamEvent({ event: "DISCONNECTED", id: "HA-1", data: "{}" });
    await flush();
    expect(port.states.get("oven-1.info.reachable")).toBe(false);

    sync.handleStreamEvent({ event: "CONNECTED", id: "HA-1", data: "{}" });
    await flush();
    expect(port.states.get("oven-1.info.reachable")).toBe(true);

    sync.handleStreamEvent({ event: "DEPAIRED", id: "HA-1", data: "{}" });
    await flush();
    // Removed from the account — the tree goes with it (see the dedicated tests).
    expect(port.objects.has("oven-1")).toBe(false);
  });

  it("builds the channels of an appliance again when it is paired again in the same run", async () => {
    // Channels are written once a run — a tree deleted meanwhile must not keep that mark.
    const port = new FakePort();
    appliance(port, "HA-1", "Oven", {
      status: [{ key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Ready" }],
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    expect(port.objects.has("oven-1.status")).toBe(true);
    sync.handleStreamEvent({ event: "DEPAIRED", id: "HA-1", data: "{}" });
    await flush();
    expect(port.objects.has("oven-1.status")).toBe(false);
    sync.handleStreamEvent({ event: "PAIRED", id: "", data: JSON.stringify({ haId: "HA-1" }) });
    await flush();
    expect(port.objects.has("oven-1.status.operationState")).toBe(true);
    expect(port.objects.get("oven-1.status")?.type).toBe("channel");
  });

  it("shows what the first read of an appliance paired again says, whatever the stream said before the removal", async () => {
    const key = "BSH.Common.Setting.ChildLock";
    const port = new FakePort();
    appliance(port, "HA-1", "Oven", { settings: [{ key, value: true }] });
    // A clock that stands still: the new read is not later than the old report, only the removal lies between them.
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      sync.handleStreamEvent({ event: "NOTIFY", id: "HA-1", data: JSON.stringify({ items: [{ key, value: false }] }) });
      await flush();
      expect(port.states.get("oven-1.settings.childLock")).toBe(false);
      sync.handleStreamEvent({ event: "DEPAIRED", id: "HA-1", data: "{}" });
      await flush();
      expect(port.states.has("oven-1.settings.childLock")).toBe(false);
      sync.handleStreamEvent({ event: "PAIRED", id: "", data: JSON.stringify({ haId: "HA-1" }) });
      await flush();
    } finally {
      now.mockRestore();
    }
    expect(port.states.get("oven-1.settings.childLock")).toBe(true);
  });
});

describe("ApplianceSync metadata refresh", () => {
  it("refreshes the selected-program dropdown + candidates when the program list changes", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Dishwasher", { status: [], available: ["Dishcare.Dishwasher.Program.Eco50"] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const before = port.objects.get("dishwasher-1.programs.selectedProgram");
    expect((before?.native as { bshValues: string[] }).bshValues).toEqual(["Dishcare.Dishwasher.Program.Eco50"]);

    // The appliance now reports an additional program (e.g. after a firmware update).
    port.getResponses.set("/api/homeappliances/HA-1/programs/available", {
      programs: [{ key: "Dishcare.Dishwasher.Program.Eco50" }, { key: "Dishcare.Dishwasher.Program.Auto2" }],
    });
    await sync.syncAppliances();

    const after = port.objects.get("dishwasher-1.programs.selectedProgram");
    expect((after?.native as { bshValues: string[] }).bshValues).toEqual([
      "Dishcare.Dishwasher.Program.Eco50",
      "Dishcare.Dishwasher.Program.Auto2",
    ]);
    expect((after?.common as ioBroker.StateCommon).states).toMatchObject({
      eco50: "Eco 50 °C",
      auto2: "Auto 45-65 °C",
    });
  });

  it("does not replace primed objects whose metadata is unchanged (no wave on update)", async () => {
    const port = new FakePort();
    // Objects from an older version (derived name, BSH key as desc): priming repairs them once.
    port.primeDevices = {
      [`${NS}.oven`]: {
        _id: "",
        type: "device",
        common: { name: "Oven" },
        native: {
          haId: "HA-1",
          settingDefs: { "BSH.Common.Setting.ChildLock": { constraints: { access: "readWrite" } } },
        },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      // An older version's shape: derived label, BSH key as desc.
      [`${NS}.oven.settings.childLock`]: {
        _id: "",
        type: "state",
        common: {
          name: "Child lock",
          desc: "BSH.Common.Setting.ChildLock",
          type: "boolean",
          role: "switch",
          read: true,
          write: true,
          def: false,
        },
        native: { bshKey: "BSH.Common.Setting.ChildLock", nameSource: "derived" },
      } as unknown as ioBroker.Object,
    };
    appliance(port, "HA-1", "Oven", {
      settings: [{ key: "BSH.Common.Setting.ChildLock", value: false }],
      status: [],
    });
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    port.extendCalls.length = 0;
    await sync.syncAppliances();
    // After priming repaired the object, the sync writes NO object —
    // neither a rewrite (the #387 flood: every state rewritten on every start)
    // nor a delete. Only the value is set.
    expect(port.extendCalls).not.toContain("oven.settings.childLock");
    expect(port.deleted).toHaveLength(0);
  });

  it("does not rewrite an unchanged object on a re-sync", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Oven", {
      status: [{ key: "BSH.Common.Status.DoorState", value: "BSH.Common.EnumType.DoorState.Open" }],
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    await sync.syncAppliances();
    expect(port.deleted).toHaveLength(0);
  });

  it("puts the adapter's name back over a rename typed in the object browser", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Dishwasher", { status: [], available: ["Dishcare.Dishwasher.Program.Eco50"] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    // Somebody renamed the state in the admin. The adapter owns its datapoints
    // (a user's own datapoints live under 0_userdata) — the next refresh restores it.
    const obj = port.objects.get("dishwasher-1.programs.selectedProgram")!;
    (obj.common as ioBroker.StateCommon).name = "Mein Programm";

    port.getResponses.set("/api/homeappliances/HA-1/programs/available", {
      programs: [{ key: "Dishcare.Dishwasher.Program.Eco50" }, { key: "Dishcare.Dishwasher.Program.Auto2" }],
    });
    await sync.syncAppliances();

    const after = port.objects.get("dishwasher-1.programs.selectedProgram");
    expect((after?.common as ioBroker.StateCommon).name).toMatchObject({ en: "Selected program" });
  });

  it("leaves definition reads for a later pass while Home Connect's error limit is near", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Washer", {
      type: "Washer",
      status: [],
      settings: [{ key: "BSH.Common.Setting.ChildLock", value: false }],
      available: ["LaundryCare.Washer.Program.Cotton"],
    });
    const defs = (): string[] =>
      port.getCalls.filter(p => p.includes("/programs/available/") || p.includes("/settings/BSH.Common.Setting."));
    port.errorBudget = false;
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    expect(defs()).toEqual([]);
    // The budget is back: the next pass asks for what it left out.
    port.errorBudget = true;
    await sync.syncAppliances();
    expect(defs()).toEqual([
      "/api/homeappliances/HA-1/settings/BSH.Common.Setting.ChildLock",
      "/api/homeappliances/HA-1/programs/available/LaundryCare.Washer.Program.Cotton",
    ]);
  });

  it("unions an option's allowed values across programs and keeps the chosen value", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Washer", {
      type: "Washer",
      status: [],
      available: ["LaundryCare.Washer.Program.Cotton", "LaundryCare.Washer.Program.Wool"],
    });
    port.getResponses.set("/api/homeappliances/HA-1/programs/selected", { key: "LaundryCare.Washer.Program.Cotton" });
    const spinDef = (allowed: string[]): unknown => ({
      options: [
        {
          key: "LaundryCare.Washer.Option.SpinSpeed",
          type: "LaundryCare.Washer.EnumType.SpinSpeed",
          constraints: { allowedvalues: allowed },
        },
      ],
    });
    port.getResponses.set(
      "/api/homeappliances/HA-1/programs/available/LaundryCare.Washer.Program.Cotton",
      spinDef(["LaundryCare.Washer.EnumType.SpinSpeed.RPM800", "LaundryCare.Washer.EnumType.SpinSpeed.RPM1200"]),
    );
    port.getResponses.set(
      "/api/homeappliances/HA-1/programs/available/LaundryCare.Washer.Program.Wool",
      spinDef(["LaundryCare.Washer.EnumType.SpinSpeed.RPM800", "LaundryCare.Washer.EnumType.SpinSpeed.RPM400"]),
    );
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    // The user picked a value.
    port.states.set("washer-1.options.spinSpeed", "rpm800");

    // Both program definitions feed ONE stable object: the union of all values.
    const after = port.objects.get("washer-1.options.spinSpeed");
    expect((after?.native as { bshValues: string[] }).bshValues).toHaveLength(3);

    // A later re-sync fetches no definition again and rewrites nothing.
    port.extendCalls.length = 0;
    await sync.syncAppliances();
    expect(port.extendCalls).not.toContain("washer-1.options.spinSpeed");
    expect(port.states.get("washer-1.options.spinSpeed")).toBe("rpm800");
    const defFetches = port.getCalls.filter(p => p.includes("/programs/available/LaundryCare.Washer.Program.Cotton"));
    expect(defFetches).toHaveLength(1);
  });

  it("does not let a stream event overwrite object metadata", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Oven", {
      settings: [
        {
          key: "BSH.Common.Setting.PowerState",
          value: "BSH.Common.EnumType.PowerState.On",
          constraints: {
            allowedvalues: ["BSH.Common.EnumType.PowerState.On", "BSH.Common.EnumType.PowerState.Standby"],
          },
        },
      ],
      status: [],
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();

    // A NOTIFY carries the value only (no constraints) — the object must keep its candidates.
    sync.handleStreamEvent({
      event: "NOTIFY",
      id: "HA-1",
      data: JSON.stringify({
        items: [{ key: "BSH.Common.Setting.PowerState", value: "BSH.Common.EnumType.PowerState.Standby" }],
      }),
    });
    await flush();
    const obj = port.objects.get("oven-1.settings.powerState");
    expect((obj?.native as { bshValues: string[] }).bshValues).toHaveLength(2);
    // The power state is a switch: Standby is off.
    expect(port.states.get("oven-1.settings.powerState")).toBe(false);
    expect(port.deleted).toHaveLength(0);
  });
});

describe("ApplianceSync options write gate", () => {
  it("does not send a write to a read-only display option", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.washer`]: { _id: "", type: "device", common: {}, native: { haId: "HA-1" } } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.washer.options.remainingProgramTime`]: {
        _id: "",
        type: "state",
        common: { name: "remainingProgramTime", type: "number", role: "value", read: true, write: false },
        native: { bshKey: "BSH.Common.Option.RemainingProgramTime" },
      } as unknown as ioBroker.Object,
    };
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();

    await sync.handleWrite(`${NS}.washer.options.remainingProgramTime`, 1200);
    expect(port.writes).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Gaps found by mutation testing: rules the suite above did not pin down.
// ---------------------------------------------------------------------------

describe("ApplianceSync.primeFromObjects robustness", () => {
  it("takes only top-level device objects into the haId mapping", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.oven`]: { _id: "", type: "device", common: {}, native: { haId: "HA-1" } } as unknown as ioBroker.Object,
      // A nested object that also carries a haId — a sub-device, or a leftover from
      // an older tree. Taking it as a device would map the SAME haId to a path that
      // is not a device root, and the write path would then aim there.
      [`${NS}.oven.info`]: {
        _id: "",
        type: "device",
        common: {},
        native: { haId: "HA-1" },
      } as unknown as ioBroker.Object,
    };
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();

    sync.handleStreamEvent({
      event: "NOTIFY",
      id: "",
      data: JSON.stringify({ haId: "HA-1", items: [{ key: "BSH.Common.Status.DoorState", value: "x" }] }),
    });
    await flush();
    // The haId must resolve to the device ROOT. Mapping it to a nested path puts
    // the appliance's whole live tree one level too deep, next to the real one.
    expect(port.states.has("oven.doors.door")).toBe(true);
    expect(port.states.has("oven.info.doors.door")).toBe(false);
  });

  it("ignores a state whose stored BSH key is not a string", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.oven`]: { _id: "", type: "device", common: {}, native: { haId: "HA-1" } } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.oven.settings.broken`]: {
        _id: "",
        type: "state",
        common: { write: true },
        // A hand-edited or half-migrated object. Passing this through would build
        // the path "/settings/42" and produce a permanent server-side error.
        native: { bshKey: 42, bshValues: "nope" },
      } as unknown as ioBroker.Object,
    };
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();

    await sync.handleWrite(`${NS}.oven.settings.broken`, "x");
    expect(port.writes).toHaveLength(0);
  });
});

describe("ApplianceSync malformed API responses", () => {
  it("keeps the tree when the appliance list has the wrong shape", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { status: [{ key: "BSH.Common.Status.DoorState", value: "x" }] });
    await sync.syncAppliances();
    port.logs.length = 0;

    // A 200 carrying an error envelope instead of the list.
    port.getResponses.set("/api/homeappliances", { error: { key: "SDK.Error.HomeAppliance.Offline" } });
    await sync.syncAppliances();
    // "Setting up 0 appliance(s)" would be a lie: nothing was learned, and the
    // user would go looking for a pairing problem that does not exist.
    expect(port.logs.some(l => l.includes("Setting up"))).toBe(false);
    expect(port.objects.has("oven-1")).toBe(true);
  });

  it("keeps every state when the response has the wrong shape", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", {
      type: "Oven",
      status: [{ key: "BSH.Common.Status.DoorState", value: "BSH.Common.EnumType.DoorState.Open" }],
    });
    await sync.syncAppliances();

    // Not a failure (undefined) but a record without the expected array — the
    // rate-limit / error envelope shape.
    port.getResponses.set("/api/homeappliances/HA-1/status", { error: { key: "SDK.Error.TooManyRequests" } });
    await sync.syncAppliances();
    expect(port.deleted).not.toContain("oven-1.doors.door");
    expect(port.objects.has("oven-1.doors.door")).toBe(true);
  });

  it("falls back to the haId when the appliance has an empty name", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    port.getResponses.set("/api/homeappliances", {
      homeappliances: [{ haId: "HA-XYZ", name: "", connected: false }],
    });
    await sync.syncAppliances();
    // No model code, no E-number, no type: the model half is "device", the haId still
    // names the appliance — and the empty app name gives way to the haId.
    const device = [...port.objects.entries()].find(([, o]) => o.type === "device");
    expect(device?.[0]).toBe("device-xyz");
    expect(device?.[1].common?.name).toBe("HA-XYZ");
  });
});

describe("ApplianceSync stream events for unknown and new appliances", () => {
  it("rebuilds a known appliance's tree on PAIRED, not just on CONNECTED", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { status: [] });
    await sync.syncAppliances();
    port.getCalls.length = 0;

    sync.handleStreamEvent({ event: "PAIRED", id: "", data: JSON.stringify({ haId: "HA-1" }) });
    await flush();
    expect(port.getCalls).toContain("/api/homeappliances/HA-1/status");
    expect(port.states.get("oven-1.info.reachable")).toBe(true);
  });

  it("fetches the whole list for a PAIRED appliance it has never seen", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-NEW", "New oven", { status: [] });
    port.getCalls.length = 0;

    sync.handleStreamEvent({ event: "PAIRED", id: "", data: JSON.stringify({ haId: "HA-NEW" }) });
    await flush();
    // A brand-new appliance has no name/type yet — only the list carries them, so
    // the single-appliance shortcut used for CONNECTED is not enough here.
    expect(port.getCalls).toContain("/api/homeappliances");
    expect(port.objects.has("new-oven-new")).toBe(true);
  });

  it("does not fetch a connected appliance's data twice for overlapping events", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { status: [] });
    await sync.syncAppliances();
    port.getCalls.length = 0;

    sync.handleStreamEvent({ event: "CONNECTED", id: "", data: JSON.stringify({ haId: "HA-1" }) });
    sync.handleStreamEvent({ event: "CONNECTED", id: "", data: JSON.stringify({ haId: "HA-1" }) });
    await flush();
    // The appliance sends CONNECTED more than once on a flaky link. Each pass is
    // ~6 cloud calls against a rate-limited API.
    expect(port.getCalls.filter(p => p === "/api/homeappliances/HA-1/status")).toHaveLength(1);
  });
});

describe("ApplianceSync firmware update under info (krobi 2026-12-15)", () => {
  const LOCAL = "BSH.Common.Command.AllowSoftwareUpdateLocalWiFi";
  const CLOUD = "BSH.Common.Command.AllowSoftwareUpdate";

  it("offers the install button and the waiting flag where the appliance offers the install command", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Kuehl", { type: "FridgeFreezer", status: [], commands: [{ key: LOCAL }] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const button = port.objects.get("kuehl-1.info.firmwareUpdate") as ioBroker.StateObject;
    expect(button.common).toMatchObject({ type: "boolean", role: "button", read: false, write: true });
    expect(button.native.bshKey).toBe(LOCAL);
    const flag = port.objects.get("kuehl-1.info.firmwareUpdateAvailable") as ioBroker.StateObject;
    expect(flag.common).toMatchObject({ type: "boolean", role: "indicator", read: true, write: false });
    // The flag waits for the appliance's event: no invented value.
    expect(port.states.has("kuehl-1.info.firmwareUpdateAvailable")).toBe(false);
    await notify(sync, [
      { key: "BSH.Common.Event.SoftwareUpdateAvailable", value: "BSH.Common.EnumType.EventPresentState.Present" },
    ]);
    expect(port.states.get("kuehl-1.info.firmwareUpdateAvailable")).toBe(true);
  });

  it("sends the install command over the cloud once the appliance offers it, and releases the button", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Spueler", { status: [], commands: [{ key: LOCAL }] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    port.getResponses.set("/api/homeappliances/HA-1/commands", { commands: [{ key: LOCAL }, { key: CLOUD }] });
    await sync.syncAppliances();
    expect((port.objects.get("spueler-1.info.firmwareUpdate") as ioBroker.StateObject).native.bshKey).toBe(CLOUD);
    await sync.handleWrite(`${NS}.spueler-1.info.firmwareUpdate`, true);
    expect(port.writes).toEqual([
      { method: "PUT", path: `/api/homeappliances/HA-1/commands/${CLOUD}`, body: { key: CLOUD, value: true } },
    ]);
    expect(port.states.get("spueler-1.info.firmwareUpdate")).toBe(false);
    expect(port.acks.get("spueler-1.info.firmwareUpdate")).toBe(true);
  });

  it("creates neither where the appliance offers no install command", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Oven", { status: [], commands: [{ key: "BSH.Common.Command.PauseProgram" }] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    expect(port.objects.has("oven-1.info.firmwareUpdate")).toBe(false);
    expect(port.objects.has("oven-1.info.firmwareUpdateAvailable")).toBe(false);
  });

  it("stays under info at the next start — the start's tree repair does not move it to commands", async () => {
    // Measured 2026-12-16 on the app path: every start moved `info.firmwareUpdate` to `commands.<install command>`
    // (its key's own place), and the next pass created the button again.
    for (const key of [LOCAL, CLOUD]) {
      const port = new FakePort();
      appliance(port, "HA-1", "Kuehl", { type: "FridgeFreezer", status: [], commands: [{ key }] });
      await new ApplianceSync(port).syncAppliances();
      const next = await restart(port);
      port.deleted.length = 0;
      await next.migrateRenamedStates();
      expect(port.objects.has("kuehl-1.info.firmwareUpdate")).toBe(true);
      expect(port.objects.has("kuehl-1.info.firmwareUpdateAvailable")).toBe(true);
      expect(port.deleted).toEqual([]);
      expect(port.logs.filter(l => l.startsWith("info: Migrated"))).toEqual([]);
    }
  });

  const button = (bshKey: string, extra: Record<string, unknown> = {}): ioBroker.Object =>
    ({
      _id: "",
      type: "state",
      common: { name: "Install", type: "boolean", role: "button", read: false, write: true, ...extra },
      native: { bshKey },
    }) as unknown as ioBroker.Object;

  /**
   * A tree of an earlier test build: the install buttons under `commands`, each with a room and an alias.
   *
   * @param port the port to seed
   * @param buttons the buttons by their id under the appliance
   */
  const oldTree = (port: FakePort, buttons: Record<string, ioBroker.Object>): void => {
    port.primeDevices = {
      [`${NS}.kuehl-1`]: {
        _id: "",
        type: "device",
        common: { name: "Kuehl" },
        native: { haId: "HA-1", type: "FridgeFreezer", idScheme: 2 },
      } as unknown as ioBroker.Object,
    };
    port.primeChannels = {
      [`${NS}.kuehl-1.commands`]: { _id: "", type: "channel", common: { name: "Commands" }, native: {} },
    };
    port.primeStates = Object.fromEntries(
      Object.entries(buttons).map(([id, obj]) => [`${NS}.kuehl-1.${id}`, obj] as const),
    );
    for (const [fullId, obj] of Object.entries({ ...port.primeDevices, ...port.primeStates, ...port.primeChannels })) {
      port.objects.set(fullId.slice(`${NS}.`.length), obj);
    }
    port.foreign.set("enum.rooms.kitchen", {
      type: "enum",
      common: { name: "Kitchen", members: Object.keys(port.primeStates) },
      native: {},
    } as unknown as ioBroker.Object);
    for (const id of Object.keys(buttons)) {
      port.foreign.set(`alias.0.${id}`, {
        type: "state",
        common: { name: "Install", alias: { id: `${NS}.kuehl-1.${id}` } },
        native: {},
      } as unknown as ioBroker.Object);
    }
  };
  const PLACE = `${NS}.kuehl-1.info.firmwareUpdate`;
  const roomMembers = (port: FakePort): string[] =>
    (port.foreign.get("enum.rooms.kitchen")?.common as { members: string[] }).members;
  const aliasTarget = (port: FakePort, id: string): unknown =>
    (port.foreign.get(`alias.0.${id}`)?.common as { alias: unknown }).alias;

  it.each([
    ["allowSoftwareUpdate", CLOUD],
    ["allowSoftwareUpdateLocalWiFi", LOCAL],
  ])("moves commands.%s to info with its room and alias, and the button still sends", async (id, key) => {
    const port = new FakePort();
    oldTree(port, { [`commands.${id}`]: button(key, { custom: { "influxdb.0": { enabled: true } } }) });
    await new ApplianceSync(port).migrateRenamedStates();

    expect(port.moves).toEqual([{ from: `kuehl-1.commands.${id}`, to: "kuehl-1.info.firmwareUpdate", fill: true }]);
    expect(port.objects.has(`kuehl-1.commands.${id}`)).toBe(false);
    expect(port.objects.has("kuehl-1.commands")).toBe(false);
    expect(port.objects.get("kuehl-1.info.firmwareUpdate")).toMatchObject({
      type: "state",
      common: {
        name: tName("firmwareUpdate"),
        desc: tName("firmwareUpdateDesc"),
        type: "boolean",
        role: "button",
        read: false,
        write: true,
        custom: { "influxdb.0": { enabled: true, aliasId: `${NS}.kuehl-1.commands.${id}` } },
      },
      native: { bshKey: key },
    });
    expect(roomMembers(port)).toEqual([PLACE]);
    expect(aliasTarget(port, `commands.${id}`)).toEqual({ id: PLACE });

    port.primeChannels = {}; // the emptied channel went with the move
    appliance(port, "HA-1", "Kuehl", { type: "FridgeFreezer", status: [], commands: [{ key }] });
    const sync = await restart(port);
    await sync.syncAppliances();
    expect([...port.objects.keys()].filter(k => k.includes(".commands"))).toEqual([]);
    await sync.handleWrite(PLACE, true);
    expect(port.writes).toEqual([
      { method: "PUT", path: `/api/homeappliances/HA-1/commands/${key}`, body: { key, value: true } },
    ]);
  });

  it.each([
    ["without a button under info", {}],
    ["with the button a test build already put under info", { "info.firmwareUpdate": button(LOCAL) }],
  ])("makes one button of both old ones, the one over the cloud — %s", async (_case, there) => {
    const port = new FakePort();
    oldTree(port, {
      "commands.allowSoftwareUpdate": button(CLOUD),
      "commands.allowSoftwareUpdateLocalWiFi": button(LOCAL),
      ...there,
    });
    await new ApplianceSync(port).migrateRenamedStates();

    // The one over the cloud lives on; the other gives its room and alias to it and goes the way of every removal.
    expect(port.moves).toEqual([
      { from: "kuehl-1.commands.allowSoftwareUpdate", to: "kuehl-1.info.firmwareUpdate", fill: true },
    ]);
    expect(port.replaced).toEqual(["kuehl-1.commands.allowSoftwareUpdateLocalWiFi"]);
    expect([...port.objects.keys()].filter(k => k.includes(".commands"))).toEqual([]);
    expect(roomMembers(port)).toEqual([PLACE]);
    expect(aliasTarget(port, "commands.allowSoftwareUpdate")).toEqual({ id: PLACE });
    expect(aliasTarget(port, "commands.allowSoftwareUpdateLocalWiFi")).toEqual({ id: PLACE });

    port.primeChannels = {}; // the emptied channel went with the move
    appliance(port, "HA-1", "Kuehl", { type: "FridgeFreezer", status: [], commands: [{ key: LOCAL }, { key: CLOUD }] });
    const sync = await restart(port);
    await sync.syncAppliances();
    expect((port.objects.get("kuehl-1.info.firmwareUpdate") as ioBroker.StateObject).native.bshKey).toBe(CLOUD);
    await sync.handleWrite(PLACE, true);
    expect(port.writes.map(w => w.path)).toEqual([`/api/homeappliances/HA-1/commands/${CLOUD}`]);
  });

  it("changes nothing at the second start after the move", async () => {
    const port = new FakePort();
    oldTree(port, {
      "commands.allowSoftwareUpdate": button(CLOUD),
      "commands.allowSoftwareUpdateLocalWiFi": button(LOCAL),
    });
    await new ApplianceSync(port).migrateRenamedStates();
    const before = structuredClone([...port.objects]);
    port.moves.length = 0;
    port.replaced.length = 0;
    port.deleted.length = 0;
    port.logs.length = 0;
    await new ApplianceSync(port).migrateRenamedStates();
    expect([...port.objects]).toEqual(before);
    expect(port.moves).toEqual([]);
    expect(port.replaced).toEqual([]);
    expect(port.deleted).toEqual([]);
    expect(port.logs).toEqual([]);
  });
});

describe("ApplianceSync run times an appliance leaves to the receiver", () => {
  const ELAPSED = "BSH.Common.Option.ElapsedProgramTime";
  const REMAINING = "BSH.Common.Option.RemainingProgramTime";
  const state = (name: string): { key: string; value: string } => ({
    key: "BSH.Common.Status.OperationState",
    value: `BSH.Common.EnumType.OperationState.${name}`,
  });
  let now = 0;

  beforeEach(() => {
    now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * One minute passes, then the stream gives a sign of life.
   *
   * @param sync the sync it reaches
   */
  async function minute(sync: ApplianceSync): Promise<void> {
    now += 60_000;
    sync.noteTraffic();
    await flush();
  }

  async function running(type: string): Promise<{ port: FakePort; sync: ApplianceSync; run: string }> {
    const port = new FakePort();
    appliance(port, "HA-1", "Geraet", { type, status: [] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const seconds = { unit: "seconds" };
    await notify(sync, [
      state("Run"),
      { key: REMAINING, value: 3600, ...seconds },
      { key: ELAPSED, value: 0, ...seconds },
    ]);
    return { port, sync, run: "geraet-1.run" };
  }

  it("counts an oven's times on, minute by minute, and stops with the run", async () => {
    const { port, sync, run } = await running("Oven");
    expect(port.states.get(`${run}.remainingProgramTime`)).toBe(60);
    await minute(sync);
    await minute(sync);
    expect(port.states.get(`${run}.remainingProgramTime`)).toBe(58);
    expect(port.states.get(`${run}.elapsedProgramTime`)).toBe(2);
    expect(port.acks.get(`${run}.elapsedProgramTime`)).toBe(true);

    // the connection breaks, and nobody knows yet: no value changes
    now += 118_000;
    port.fire();
    await flush();
    expect(port.states.get(`${run}.remainingProgramTime`)).toBe(58);
    expect(port.states.get(`${run}.elapsedProgramTime`)).toBe(2);
    sync.noteTraffic();
    await flush();
    expect(port.states.get(`${run}.remainingProgramTime`)).toBe(56);
    expect(port.states.get(`${run}.elapsedProgramTime`)).toBe(4);

    // the piece that brings the end is a sign of life too: the end has the last word
    now += 60_000;
    sync.noteTraffic();
    await notify(sync, [state("Ready")]);
    expect(port.states.get(`${run}.remainingProgramTime`)).toBeNull();
    await minute(sync);
    expect(port.states.get(`${run}.elapsedProgramTime`)).toBe(5);
    // C-01: no remaining time outside a run
    expect(port.states.get(`${run}.remainingProgramTime`)).toBeNull();
  });

  it("shows no counted minutes once the appliance names a time without its unit", async () => {
    const { port, sync, run } = await running("Oven");
    await minute(sync);
    expect(port.states.get(`${run}.remainingProgramTime`)).toBe(59);
    await notify(sync, [{ key: REMAINING, value: 3500 }]);
    await minute(sync);
    expect(port.states.get(`${run}.remainingProgramTime`)).toBe(3500);
    expect(port.objects.get(`${run}.remainingProgramTime`)?.common).not.toHaveProperty("unit");
  });

  it("does not count for an appliance that sends its times itself", async () => {
    const { port, sync, run } = await running("Dishwasher");
    await minute(sync);
    expect(port.states.get(`${run}.remainingProgramTime`)).toBe(60);
    expect(port.states.get(`${run}.elapsedProgramTime`)).toBe(0);
  });

  it("does not put a counted time back when a read repeats the last value", async () => {
    const { port, sync, run } = await running("Oven");
    await minute(sync);
    port.getResponses.set("/api/homeappliances/HA-1/programs/active", {
      key: "Cooking.Oven.Program.HeatingMode.HotAir",
      options: [{ key: REMAINING, value: 3600, unit: "seconds" }],
    });
    await sync.syncAppliances();
    expect(port.states.get(`${run}.remainingProgramTime`)).toBe(59);
    await notify(sync, [{ key: REMAINING, value: 3600, unit: "seconds" }]);
    expect(port.states.get(`${run}.remainingProgramTime`)).toBe(60);
  });

  it("shows a hob's stopwatch and counts it on while it runs, without a program", async () => {
    const port = new FakePort();
    port.language = "de";
    appliance(port, "HA-1", "Geraet", {
      type: "Hob",
      status: [
        { key: "BSH.Common.Status.StopWatchTime", value: 120, unit: "seconds" },
        { key: "BSH.Common.Status.StopWatchState", value: "BSH.Common.EnumType.StopWatchState.Off" },
        state("Inactive"),
      ],
      commands: [{ key: "BSH.Common.Command.StopWatchStartPauseResume" }, { key: "BSH.Common.Command.StopWatchReset" }],
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    expect(port.states.get("geraet-1.status.stopWatchTime")).toBe(2);
    expect(port.objects.get("geraet-1.status.stopWatchTime")?.common).toMatchObject({ unit: "min", write: false });
    expect(port.objects.get("geraet-1.status.stopWatchState")?.common).toMatchObject({
      states: { off: "Aus", running: "Läuft", paused: "Pausiert" },
    });
    expect(port.objects.has("geraet-1.commands.stopWatchStartPauseResume")).toBe(true);
    expect(port.objects.has("geraet-1.commands.stopWatchReset")).toBe(true);
    const running = "BSH.Common.EnumType.StopWatchState.Running";
    await notify(sync, [{ key: "BSH.Common.Status.StopWatchState", value: running }]);
    await minute(sync);
    expect(port.states.get("geraet-1.status.stopWatchTime")).toBe(3);
  });

  it("counts a cooking zone's time on by the state of the zone", async () => {
    const zone = "Cooking.Hob.Status.Zone.500";
    const port = new FakePort();
    appliance(port, "HA-1", "Geraet", { type: "Hob", status: [] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    await notify(sync, [
      { key: `${zone}.OperationState`, value: "BSH.Common.EnumType.OperationState.Run" },
      { key: `${zone}.ElapsedProgramTime`, value: 60, unit: "seconds" },
    ]);
    await minute(sync);
    expect(port.states.get("geraet-1.zones.500.elapsedProgramTime")).toBe(2);
    await notify(sync, [{ key: `${zone}.OperationState`, value: "BSH.Common.EnumType.OperationState.Pause" }]);
    await minute(sync);
    expect(port.states.get("geraet-1.zones.500.elapsedProgramTime")).toBe(2);
  });

  it("counts by what the appliance says about counting, not by its type", async () => {
    const flag = (on: boolean): { key: string; value: boolean } => ({ key: `${REMAINING}.AutoCounting`, value: on });
    const washer = await running("Dishwasher");
    await notify(washer.sync, [flag(true)]);
    await minute(washer.sync);
    expect(washer.port.states.get(`${washer.run}.remainingProgramTime`)).toBe(59);

    const oven = await running("Oven");
    await notify(oven.sync, [flag(false)]);
    await minute(oven.sync);
    expect(oven.port.states.get(`${oven.run}.remainingProgramTime`)).toBe(60);
  });

  it("does not count a time without a unit when a read repeats it", async () => {
    const { port, sync, run } = await running("Oven");
    await notify(sync, [{ key: REMAINING, value: 3500 }]);
    await minute(sync);
    port.getResponses.set("/api/homeappliances/HA-1/programs/active", {
      key: "Cooking.Oven.Program.HeatingMode.HotAir",
      options: [{ key: REMAINING, value: 3500 }],
    });
    await sync.syncAppliances();
    expect(port.states.get(`${run}.remainingProgramTime`)).toBe(3500);
  });

  it("counts on from the time the stream brought, not from an older one a read still answers with", async () => {
    const TIME = "BSH.Common.Status.StopWatchTime";
    const port = new FakePort();
    appliance(port, "HA-1", "Geraet", {
      type: "Hob",
      status: [
        { key: "BSH.Common.Status.StopWatchState", value: "BSH.Common.EnumType.StopWatchState.Running" },
        { key: TIME, value: 120, unit: "seconds" },
      ],
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    // The stream is faster than the answer of the next pass.
    port.onGet = path => {
      if (path === "/api/homeappliances/HA-1/status") {
        sync.handleStreamEvent({
          event: "STATUS",
          id: "HA-1",
          data: JSON.stringify({ items: [{ key: TIME, value: 600, unit: "seconds" }] }),
        });
      }
    };
    await sync.syncAppliances();
    await flush();
    expect(port.states.get("geraet-1.status.stopWatchTime")).toBe(10);
    await minute(sync);
    expect(port.states.get("geraet-1.status.stopWatchTime")).toBe(11);
  });

  it("stops when the appliance goes offline, when it leaves the account and when the adapter stops", async () => {
    for (const end of ["DISCONNECTED", "DEPAIRED", "stop"]) {
      const { port, sync, run } = await running("Oven");
      if (end === "stop") {
        sync.stop();
      } else {
        sync.handleStreamEvent({ event: end, id: "", data: JSON.stringify({ haId: "HA-1" }) });
        await flush();
      }
      const before = port.states.get(`${run}.elapsedProgramTime`);
      const written = vi.spyOn(port, "setStateChanged");
      await minute(sync);
      expect(written).not.toHaveBeenCalled();
      expect(port.states.get(`${run}.elapsedProgramTime`)).toBe(before);
    }
  });
});

describe("ApplianceSync a run whose operation state the stream never brought", () => {
  const ACTIVE = "BSH.Common.Root.ActiveProgram";
  const ECO = "Dishcare.Dishwasher.Program.Eco50";
  const STATUS = "/api/homeappliances/HA-1/status";
  const REMAINING = { key: "BSH.Common.Option.RemainingProgramTime", value: 3600, unit: "seconds" };
  const operation = (name: string): { key: string; value: string } => ({
    key: "BSH.Common.Status.OperationState",
    value: `BSH.Common.EnumType.OperationState.${name}`,
  });
  const reads = (port: FakePort): number => port.getCalls.filter(path => path === STATUS).length;

  /**
   * A dishwasher read once in the given state; the reads of that pass are not counted.
   *
   * @param name the operation state it is read with
   */
  async function resting(name = "Ready"): Promise<{ port: FakePort; sync: ApplianceSync }> {
    const port = new FakePort();
    appliance(port, "HA-1", "Spueler", { status: [operation(name)] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    port.getCalls.length = 0;
    return { port, sync };
  }

  it.each(["Ready", "Inactive", "Finished"])("asks for the state once when a program runs in %s", async name => {
    const { port, sync } = await resting(name);
    await notify(sync, [{ key: ACTIVE, value: ECO }]);
    await notify(sync, [{ key: ACTIVE, value: ECO }]);
    expect(reads(port)).toBe(0);
    expect(port.pendingTimers()).toHaveLength(1);
    port.getResponses.set(STATUS, { status: [operation("Run")] });
    port.fire();
    await flush();
    expect(reads(port)).toBe(1);
    expect(port.states.get("spueler-1.status.operationState")).toBe("run");
    expect(port.states.get("spueler-1.status.programRunning")).toBe(true);
    // The figures the appliance sends from now on are shown.
    await notify(sync, [REMAINING]);
    expect(port.states.get("spueler-1.run.remainingProgramTime")).toBe(60);
    expect(port.pendingTimers()).toEqual([]);
  });

  it("asks nothing when the state follows the program, as it normally does", async () => {
    const { port, sync } = await resting();
    await notify(sync, [{ key: ACTIVE, value: ECO }]);
    await notify(sync, [operation("Run")]);
    port.fire();
    await flush();
    expect(reads(port)).toBe(0);
  });

  it("asks nothing for a program that starts while the state already says run", async () => {
    const { port, sync } = await resting("Run");
    await notify(sync, [{ key: ACTIVE, value: ECO }]);
    expect(port.pendingTimers()).toEqual([]);
  });

  it("asks nothing once the program is gone again", async () => {
    const { port, sync } = await resting();
    await notify(sync, [{ key: ACTIVE, value: ECO }]);
    await notify(sync, [{ key: ACTIVE, value: null }]);
    expect(port.pendingTimers()).toEqual([]);
  });

  it("keeps a state the stream brings while the answer is on its way", async () => {
    const { port, sync } = await resting();
    await notify(sync, [{ key: ACTIVE, value: ECO }]);
    const answer = vi.spyOn(port, "apiGet").mockImplementation(async () => {
      await notify(sync, [operation("Pause")]);
      return { status: [operation("Ready")] };
    });
    port.fire();
    await flush();
    await flush();
    expect(answer).toHaveBeenCalledTimes(1);
    expect(port.states.get("spueler-1.status.operationState")).toBe("pause");
  });

  it("asks once more only with the next program, not on its own, when the read fails", async () => {
    const { port, sync } = await resting();
    port.getResponses.delete(STATUS);
    await notify(sync, [{ key: ACTIVE, value: ECO }]);
    port.fire();
    await flush();
    expect(reads(port)).toBe(1);
    expect(port.pendingTimers()).toEqual([]);
    expect(port.states.get("spueler-1.status.operationState")).toBe("ready");
  });

  it("reads nothing once stopped, even when the question fires in the same moment", async () => {
    const { port, sync } = await resting();
    await notify(sync, [{ key: ACTIVE, value: ECO }]);
    const [armed] = port.pendingTimers();
    sync.stop();
    armed.cb();
    await flush();
    expect(reads(port)).toBe(0);
  });

  it.each(["DISCONNECTED", "DEPAIRED", "stop"])("drops the question with %s", async end => {
    const { port, sync } = await resting();
    await notify(sync, [{ key: ACTIVE, value: ECO }]);
    expect(port.pendingTimers()).toHaveLength(1);
    if (end === "stop") {
      sync.stop();
    } else {
      sync.handleStreamEvent({ event: end, id: "", data: JSON.stringify({ haId: "HA-1" }) });
      await flush();
    }
    expect(port.pendingTimers()).toEqual([]);
  });
});

describe("ApplianceSync object churn", () => {
  it("creates a command button once, not on every sync", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { status: [], commands: [{ key: "BSH.Common.Command.PauseProgram" }] });
    await sync.syncAppliances();
    expect(port.objects.has("oven-1.commands.pauseProgram")).toBe(true);
    port.extendCalls.length = 0;

    await sync.syncAppliances();
    expect(port.extendCalls).not.toContain("oven-1.commands.pauseProgram");
  });

  it("keeps the previous program's options when the program changes — no datapoint ever disappears", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    const base = "/api/homeappliances/HA-1";
    port.getResponses.set(`${base}/programs/available/P.Cotton`, {
      options: [{ key: "LaundryCare.Washer.Option.SpinSpeed", type: "Int", constraints: { min: 0, max: 1600 } }],
    });
    port.getResponses.set(`${base}/programs/available/P.Wool`, {
      options: [{ key: "LaundryCare.Washer.Option.Temperature", type: "Int", constraints: { min: 0, max: 60 } }],
    });
    await sync.programOptions.activateProgramOptions("washer", "HA-1", "P.Cotton");
    expect(port.objects.has("washer.options.spinSpeed")).toBe(true);

    await sync.programOptions.activateProgramOptions("washer", "HA-1", "P.Wool");
    // The tree holds the union of all programs; which options the SELECTED
    // program accepts is the write gate's business, not the object tree's.
    expect(port.deleted).not.toContain("washer.options.spinSpeed");
    expect(port.objects.has("washer.options.spinSpeed")).toBe(true);
    expect(port.objects.has("washer.options.temperature")).toBe(true);
  });

  it("creates no option for the app's Bluetooth presence token (krobi 2026-12-17 11:55, decision 48)", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    port.getResponses.set("/api/homeappliances/HA-1/programs/available/P.Bake", {
      options: [
        { key: "BSH.Common.Option.BluetoothPresenceToken", type: "String" },
        { key: "Cooking.Oven.Option.SetpointTemperature", type: "Int", constraints: { min: 30, max: 300 } },
      ],
    });
    await sync.programOptions.activateProgramOptions("oven", "HA-1", "P.Bake");
    expect(port.objects.has("oven.options.setpointTemperature")).toBe(true);
    expect([...port.objects.keys()].filter(id => /bluetooth/i.test(id))).toEqual([]);
  });

  it("blocks a write to an option outside the selected program's definition", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    port.primeDevices = {
      [`${NS}.washer`]: {
        _id: "",
        type: "device",
        common: {},
        native: { haId: "HA-1" },
      } as unknown as ioBroker.Object,
    };
    await sync.primeFromObjects();
    const base = "/api/homeappliances/HA-1";
    port.getResponses.set(`${base}/programs/available/P.Cotton`, {
      options: [{ key: "LaundryCare.Washer.Option.SpinSpeed", type: "Int" }],
    });
    port.getResponses.set(`${base}/programs/available/P.Wool`, {
      options: [{ key: "LaundryCare.Washer.Option.Temperature", type: "Int" }],
    });
    await sync.programOptions.activateProgramOptions("washer", "HA-1", "P.Cotton");
    await sync.programOptions.activateProgramOptions("washer", "HA-1", "P.Wool");
    // spinSpeed still EXISTS (union) but belongs to the previous program only —
    // writing it now would just produce a server-side error, so it is not sent.
    await sync.handleWrite(`${NS}.washer.options.spinSpeed`, 800);
    expect(port.writes).toHaveLength(0);
    await sync.handleWrite(`${NS}.washer.options.temperature`, 40);
    expect(port.writes).toHaveLength(1);
  });

  it("re-fetches nothing on a program change the cache already knows", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    const base = "/api/homeappliances/HA-1";
    port.getResponses.set(`${base}/programs/available/P.Cotton`, { options: [] });
    port.getResponses.set(`${base}/programs/available/P.Wool`, { options: [] });
    await sync.programOptions.activateProgramOptions("washer", "HA-1", "P.Cotton");
    await sync.programOptions.activateProgramOptions("washer", "HA-1", "P.Wool");
    port.getCalls.length = 0;
    await sync.programOptions.activateProgramOptions("washer", "HA-1", "P.Cotton");
    expect(port.getCalls).toHaveLength(0);
  });
});

describe("ApplianceSync write results", () => {
  /** A washer primed with a selected program and one writable option. */
  function washer(): { port: FakePort; sync: ApplianceSync } {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.washer`]: {
        _id: "",
        type: "device",
        common: {},
        native: {
          haId: "HA-1",
          settingDefs: { "BSH.Common.Setting.PowerState": { constraints: { access: "readWrite" } } },
        },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.washer.programs.selectedProgram`]: {
        _id: "",
        type: "state",
        common: { write: true },
        native: { bshKey: "BSH.Common.Root.SelectedProgram", bshValues: ["LaundryCare.Washer.Program.Cotton"] },
      } as unknown as ioBroker.Object,
      [`${NS}.washer.settings.powerState`]: {
        _id: "",
        type: "state",
        common: { write: true },
        native: {
          bshKey: "BSH.Common.Setting.PowerState",
          bshValues: ["BSH.Common.EnumType.PowerState.On", "BSH.Common.EnumType.PowerState.Off"],
        },
      } as unknown as ioBroker.Object,
      [`${NS}.washer.options.spinSpeed`]: {
        _id: "",
        type: "state",
        common: { write: true },
        native: { bshKey: "LaundryCare.Washer.Option.SpinSpeed", bshValues: [] },
      } as unknown as ioBroker.Object,
    };
    port.states.set("washer.programs.selectedProgram", "cotton");
    port.states.set("washer.options.spinSpeed", 1200);
    return { port, sync: new ApplianceSync(port) };
  }

  it("switches the power off with the appliance's Off; the appliance confirms the switch as false", async () => {
    const { port, sync } = washer();
    await sync.primeFromObjects();
    port.userWrite("washer.settings.powerState", false);
    await sync.handleWrite(`${NS}.washer.settings.powerState`, false);
    expect(port.writes.at(-1)?.body).toEqual({
      key: "BSH.Common.Setting.PowerState",
      value: "BSH.Common.EnumType.PowerState.Off",
    });
    // Home Connect accepting the request is not the appliance taking it.
    expect(port.acks.get("washer.settings.powerState")).toBe(false);
    await notify(sync, [{ key: "BSH.Common.Setting.PowerState", value: "BSH.Common.EnumType.PowerState.Off" }]);
    expect(port.states.get("washer.settings.powerState")).toBe(false);
    expect(port.acks.get("washer.settings.powerState")).toBe(true);
  });

  it("says on info that an appliance without an off value cannot be switched off remotely", async () => {
    const { port, sync } = washer();
    port.primeStates[`${NS}.washer.settings.powerState`] = {
      _id: "",
      type: "state",
      common: { write: true, type: "boolean" },
      native: { bshKey: "BSH.Common.Setting.PowerState", bshValues: ["BSH.Common.EnumType.PowerState.On"] },
    } as unknown as ioBroker.Object;
    port.getResponses.set("/api/homeappliances/HA-1/settings/BSH.Common.Setting.PowerState", {
      key: "BSH.Common.Setting.PowerState",
      value: "BSH.Common.EnumType.PowerState.On",
    });
    await sync.primeFromObjects();
    await sync.handleWrite(`${NS}.washer.settings.powerState`, false);
    expect(port.writes).toHaveLength(0);
    expect(port.logs).toContain(
      `info: Write to washer.settings.powerState not sent: the appliance cannot be switched off remotely.`,
    );
    expect(port.states.get("washer.settings.powerState")).toBe(true);
  });

  it("does not confirm a value the appliance rejected — it restores the real one", async () => {
    const { port, sync } = washer();
    await sync.primeFromObjects();
    // The user's write already sits in the database (ack:false) when the
    // adapter reacts to it — exactly what the read-back has to overwrite.
    port.states.set("washer.settings.powerState", true);
    port.writeResult = { status: 409, ok: false, data: undefined, error: "wrong state" };
    port.getResponses.set("/api/homeappliances/HA-1/settings/BSH.Common.Setting.PowerState", {
      key: "BSH.Common.Setting.PowerState",
      value: "BSH.Common.EnumType.PowerState.Off",
    });

    await sync.handleWrite(`${NS}.washer.settings.powerState`, true);
    // Acking a rejected write shows the user's wish as if the appliance had done
    // it — and without a read-back the wish stayed there with ack:false, the
    // tree disagreeing with the machine until the next sync (measured: "on" in
    // the database for an appliance that was off). One targeted read fixes it.
    expect(port.stateWrites.filter(w => w.id === "washer.settings.powerState").map(w => w.val)).toEqual([false]);
    expect(port.states.get("washer.settings.powerState")).toBe(false);
    expect(port.getCalls.filter(p => p.endsWith("/settings/BSH.Common.Setting.PowerState"))).toHaveLength(1);
  });

  it("writes a pressed button exactly once — the reset, not the press", async () => {
    const { port, sync } = washer();
    await sync.primeFromObjects();
    port.stateWrites.length = 0;

    await sync.handleWrite(`${NS}.washer.programs.start`, true);
    const own = port.stateWrites.filter(w => w.id === "washer.programs.start");
    // Confirming the press with `true` and resetting to `false` right after leaves
    // a phantom true in history and fires two state events for one press.
    expect(own).toEqual([{ id: "washer.programs.start", val: false }]);
  });

  it("resets the start button and does not confirm it as a value", async () => {
    const { port, sync } = washer();
    await sync.primeFromObjects();

    await sync.handleWrite(`${NS}.washer.programs.start`, true);
    expect(port.writes[0]).toMatchObject({ method: "PUT", path: "/api/homeappliances/HA-1/programs/active" });
    // A press is momentary: leaving it true means the next press writes nothing
    // (the value did not change) and the button looks stuck in the UI.
    expect(port.states.get("washer.programs.start")).toBe(false);
  });

  it("sends an option that has no enum candidates", async () => {
    const { port, sync } = washer();
    await sync.primeFromObjects();

    await sync.handleWrite(`${NS}.washer.programs.start`, true);
    // A numeric option carries an empty candidate list. Treating "list present"
    // as "is an enum" resolves nothing and silently drops the option.
    expect(port.writes[0].body?.options).toEqual([{ key: "LaundryCare.Washer.Option.SpinSpeed", value: 1200 }]);
  });

  it("does not assemble the start payload for a plain program change", async () => {
    const { port, sync } = washer();
    await sync.primeFromObjects();
    port.getStateCalls.length = 0;

    await sync.handleWrite(`${NS}.washer.programs.selectedProgram`, "cotton");
    // Selecting a program is not a start: reading every option state for it costs
    // one DB round trip per option on every single program change.
    expect(port.getStateCalls).not.toContain("washer.options.spinSpeed");
  });

  it("retries a rejected start with defaults only when options were sent", async () => {
    const { port, sync } = washer();
    await sync.primeFromObjects();
    port.writeResult = { status: 409, ok: false, data: undefined, error: "not possible" };

    await sync.handleWrite(`${NS}.washer.programs.start`, true);
    expect(port.writes).toHaveLength(2);
    expect(port.writes[1].body).toEqual({ key: "LaundryCare.Washer.Program.Cotton" });

    // No options in the first attempt → the retry would be byte-identical and only
    // burn another call against the rate-limited API.
    port.states.delete("washer.options.spinSpeed");
    port.writes.length = 0;
    await sync.handleWrite(`${NS}.washer.programs.start`, true);
    expect(port.writes).toHaveLength(1);
    expect(port.logs.filter(l => l.startsWith("warn") || l.startsWith("error"))).toEqual([]);
    // Home Connect answered the press, so the button goes back.
    expect(port.states.get("washer.programs.start")).toBe(false);
  });

  describe("a start refused for one option (#373)", () => {
    const SPIN = "LaundryCare.Washer.Option.SpinSpeed";
    const TEMP = "LaundryCare.Washer.Option.Temperature";
    const COTTON = "LaundryCare.Washer.Program.Cotton";
    const refusal = (key: string): JsonResult => ({
      status: 409,
      ok: false,
      data: undefined,
      error: "SDK.Error.InvalidOptionState",
      description: `${key} currently not available or writable`,
    });

    /**
     * A washer with two options set, whose appliance answers the starts one after the other.
     *
     * @param answers the answers in order; the last one repeats
     */
    async function starting(answers: JsonResult[]): Promise<FakePort> {
      const { port, sync } = washer();
      port.primeStates[`${NS}.washer.options.temperature`] = {
        _id: "",
        type: "state",
        common: { write: true },
        native: { bshKey: TEMP, bshValues: [] },
      } as unknown as ioBroker.Object;
      port.states.set("washer.options.temperature", 40);
      await sync.primeFromObjects();
      port.apiWrite = req => {
        port.writes.push(req);
        return Promise.resolve(answers[Math.min(port.writes.length, answers.length) - 1]);
      };
      await sync.handleWrite(`${NS}.washer.programs.start`, true);
      return port;
    }

    it("leaves out only the option the refusal names and starts with the others", async () => {
      const port = await starting([refusal(SPIN), ok]);
      expect(port.writes.map(w => w.body)).toEqual([
        {
          key: COTTON,
          options: [
            { key: SPIN, value: 1200 },
            { key: TEMP, value: 40 },
          ],
        },
        { key: COTTON, options: [{ key: TEMP, value: 40 }] },
      ]);
      expect(port.logs.filter(l => l.startsWith("info: The program started without"))).toEqual([
        `info: The program started without ${SPIN} — the appliance does not accept it right now.`,
      ]);
    });

    it("leaves out one option after the other when each refusal names another", async () => {
      const port = await starting([refusal(SPIN), refusal(TEMP), ok]);
      expect(port.writes.map(w => w.body)).toEqual([
        {
          key: COTTON,
          options: [
            { key: SPIN, value: 1200 },
            { key: TEMP, value: 40 },
          ],
        },
        { key: COTTON, options: [{ key: TEMP, value: 40 }] },
        { key: COTTON },
      ]);
    });

    it("does not send the same start twice when nothing is left to leave out", async () => {
      const port = await starting([refusal(SPIN), refusal(TEMP), refusal("BSH.Common.Option.Other")]);
      expect(port.writes).toHaveLength(3);
      expect(port.logs.some(l => l.includes("The program started without"))).toBe(false);
    });

    it("takes a key that only begins like a sent one for another option", async () => {
      const port = await starting([refusal(`${SPIN}Extra`), ok]);
      // no sent option is named: the old way, once with the program's defaults
      expect(port.writes.map(w => w.body)).toEqual([expect.objectContaining({ key: COTTON }), { key: COTTON }]);
    });
  });
});

describe("ApplianceSync failure paths", () => {
  it("keeps starting when the object DB cannot be read for priming", async () => {
    const port = new FakePort();
    port.getForeignObjects = () => Promise.reject(new Error("objects db down"));
    const sync = new ApplianceSync(port);
    // Priming is best-effort: a DB hiccup at start must not abort onReady before
    // the sign-in and the REST sync ever run.
    await expect(sync.primeFromObjects()).resolves.toBeUndefined();
    expect(port.logs.filter(l => l.includes("priming"))).toHaveLength(2);
  });

  it("ignores stream payloads it cannot use", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { status: [] });
    await sync.syncAppliances();
    port.getCalls.length = 0;

    sync.handleStreamEvent({ event: "STATUS", id: "", data: "not json" });
    sync.handleStreamEvent({ event: "STATUS", id: "", data: "[1,2,3]" });
    sync.handleStreamEvent({ event: "STATUS", id: "", data: "{}" });
    sync.handleStreamEvent({ event: "STATUS", id: "", data: JSON.stringify({ haId: "" }) });
    await flush();
    // A malformed frame is a fact of life on a cloud stream — it must not warn
    // per frame and must not reach the device tree.
    expect(port.getCalls).toEqual([]);
    expect(port.logs.filter(l => l.startsWith("warn"))).toEqual([]);
  });

  it("removes the whole tree of an appliance that left the account", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { status: [] });
    await sync.syncAppliances();
    expect(port.objects.has("oven-1")).toBe(true);

    sync.handleStreamEvent({ event: "DEPAIRED", id: "", data: JSON.stringify({ haId: "HA-1" }) });
    await flush();

    // What is no longer on the account cannot be addressed either — every write
    // would go nowhere. Keeping the tree would leave datapoints that can never
    // update again and an entry counting as permanently offline in the summary.
    expect(port.logs.some(l => l.includes("removing its objects"))).toBe(true);
    expect(port.objects.has("oven-1")).toBe(false);
    expect(port.states.has("oven-1.info.reachable")).toBe(false);
    expect(port.states.get("info.devicesTotal")).toBe(0);
  });

  it("links the device object to its reachable state so the tree shows an icon", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { status: [] });
    await sync.syncAppliances();

    // The `info.reachable` value alone is just a value nobody connects to the
    // green/grey dot — statusStates is what makes the object browser show it, and
    // it needs the FULL id, not the device-relative one.
    const device = port.objects.get("oven-1") as { common?: { statusStates?: { onlineId?: string } } };
    expect(device.common?.statusStates?.onlineId).toBe(`${port.namespace}.oven-1.info.reachable`);
  });

  it("gives a device object the pictogram of its appliance type", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { type: "Oven", status: [] });
    await sync.syncAppliances();

    // The inline data URI, not a path: only an inlined SVG inherits the row's
    // text colour (`currentColor`); a path lands in an `<img>` and stays black.
    const device = port.objects.get("oven-1") as { common?: { icon?: string } };
    expect(device.common?.icon?.startsWith(ICON_URI_PREFIX)).toBe(true);
    expect(device.common?.icon).toBe(deviceIcon("Oven"));
  });

  it("gives an appliance that predates the pictograms its icon, exactly once", async () => {
    const port = new FakePort();
    // The device object as a version before the pictograms wrote it: name and
    // type plate, no icon.
    port.primeDevices = {
      [`${NS}.oven`]: {
        _id: "",
        type: "device",
        common: { name: "Oven" },
        // Byte-identical to what the sync forms, EXCEPT the icon — otherwise a
        // difference in the type plate would trigger the write on its own and the
        // test would pass without the fix (measured: it did).
        native: { haId: "HA-1", type: "Oven", enumber: "Oven" },
      },
    } as unknown as Record<string, ioBroker.Object>;
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { type: "Oven", status: [] });
    await sync.primeFromObjects();
    await sync.syncAppliances();

    // Priming forms the signature of what is actually STORED. Were the icon
    // derived inside the object builder instead of passed in, the primed
    // signature would already carry it, match itself, and no existing appliance
    // would EVER be given its pictogram — the memory marker cannot heal a field
    // it invents on both sides.
    expect(port.extendCalls.filter(id => id === "oven")).toHaveLength(1);
    const device = port.objects.get("oven") as { common?: { icon?: string } };
    expect(device.common?.icon?.startsWith(ICON_URI_PREFIX)).toBe(true);
    expect(device.common?.icon).toBe(deviceIcon("Oven"));

    // And it stays a one-off: the next pass finds the icon in the signature.
    port.extendCalls.length = 0;
    await sync.syncAppliances();
    expect(port.extendCalls.filter(id => id === "oven")).toHaveLength(0);
  });

  it("replaces the v1.19.0 path icon with the inline one, exactly once", async () => {
    const port = new FakePort();
    // The device object as v1.19.0 wrote it: the path form, which the Admin put
    // into a plain `<img>` — black on both dark themes.
    port.primeDevices = {
      [`${NS}.oven`]: {
        _id: "",
        type: "device",
        common: { name: "Oven", icon: "/icons/oven.svg" },
        native: { haId: "HA-1", type: "Oven", enumber: "Oven" },
      },
    } as unknown as Record<string, ioBroker.Object>;
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { type: "Oven", status: [] });
    await sync.primeFromObjects();
    await sync.syncAppliances();

    // The stored path differs from the data URI the sync now forms → one write.
    expect(port.extendCalls.filter(id => id === "oven")).toHaveLength(1);
    const device = port.objects.get("oven") as { common?: { icon?: string } };
    expect(device.common?.icon?.startsWith(ICON_URI_PREFIX)).toBe(true);
    expect(device.common?.icon).toBe(deviceIcon("Oven"));

    port.extendCalls.length = 0;
    await sync.syncAppliances();
    expect(port.extendCalls.filter(id => id === "oven")).toHaveLength(0);
  });

  it("does not rewrite a device that already carries the inline icon after a restart", async () => {
    const port = new FakePort();
    // Priming reads the icon of the STORED object into the signature; were it
    // ignored there, every start would write every device object once more.
    port.primeDevices = {
      [`${NS}.oven`]: {
        _id: "",
        type: "device",
        common: { name: "Oven", icon: deviceIcon("Oven") },
        native: { haId: "HA-1", type: "Oven", enumber: "Oven" },
      },
    } as unknown as Record<string, ioBroker.Object>;
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { type: "Oven", status: [] });
    await sync.primeFromObjects();
    await sync.syncAppliances();

    expect(port.extendCalls.filter(id => id === "oven")).toHaveLength(0);
  });

  it("an account without a single appliance does not report all-online", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { status: [] });
    await sync.syncAppliances();

    sync.handleStreamEvent({ event: "DEPAIRED", id: "", data: JSON.stringify({ haId: "HA-1" }) });
    await flush();

    // "All 0 of 0 connected" would be a success message for an empty setup.
    expect(port.states.get("info.devicesTotal")).toBe(0);
    expect(port.states.get("info.devicesAllOnline")).toBe(false);
  });

  it("keeps the tree of an appliance that is merely switched off", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { status: [] });
    await sync.syncAppliances();

    sync.handleStreamEvent({ event: "DISCONNECTED", id: "", data: JSON.stringify({ haId: "HA-1" }) });
    await flush();

    // Still on the account, just powered down — dropping the tree here would make
    // the datapoints vanish every evening and tear the history apart.
    expect(port.objects.has("oven-1")).toBe(true);
    expect(port.states.get("oven-1.info.reachable")).toBe(false);
    expect(port.states.get("info.devicesTotal")).toBe(1);
    expect(port.states.get("info.devicesOnline")).toBe(0);
  });

  it("removes an appliance that silently vanished from the account list", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { status: [] });
    appliance(port, "HA-2", "Dishwasher", { status: [] });
    await sync.syncAppliances();
    expect(port.states.get("info.devicesTotal")).toBe(2);

    // The second way an appliance disappears: removed while the adapter was off,
    // so no DEPAIRED event ever arrives — it is simply missing from the list.
    const list = (port.getResponses.get("/api/homeappliances") as { homeappliances: { haId: string }[] })
      .homeappliances;
    port.getResponses.set("/api/homeappliances", { homeappliances: list.filter(a => a.haId !== "HA-2") });
    await sync.syncAppliances();

    expect(port.objects.has("dishwasher-2")).toBe(false);
    expect(port.objects.has("oven-1")).toBe(true);
    expect(port.states.get("info.devicesTotal")).toBe(1);
  });

  it("a failed appliance list never wipes the tree", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { status: [] });
    await sync.syncAppliances();

    // Nothing was learned — deleting on a network hiccup would destroy the whole
    // configuration, so the removal pass must sit behind the success guard.
    port.apiGet = () => Promise.resolve(undefined);
    await sync.syncAppliances();

    expect(port.objects.has("oven-1")).toBe(true);
    expect(port.states.get("info.devicesTotal")).toBe(1);
  });

  it("reports a failing background task instead of dying on an unhandled rejection", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { status: [] });
    await sync.syncAppliances();
    port.setStateChanged = () => Promise.reject(new Error("states db down"));

    sync.handleStreamEvent({ event: "DISCONNECTED", id: "", data: JSON.stringify({ haId: "HA-1" }) });
    await flush();
    // Stream handling is fire-and-forget: an escaping rejection kills the process.
    expect(port.logs.some(l => l.includes("appliance sync task failed"))).toBe(true);
  });

  it("skips an appliance record without a haId", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    port.getResponses.set("/api/homeappliances", { homeappliances: [{ name: "Nameless" }] });
    await sync.syncAppliances();
    expect([...port.objects.keys()]).toEqual([]);
  });

  it("skips items and option definitions without a key", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { status: [{ value: 1 }, { key: 42, value: 2 }] });
    port.getResponses.set("/api/homeappliances/HA-1/programs/available/P.X", { options: [{ type: "Int" }] });
    await sync.syncAppliances();
    await sync.programOptions.activateProgramOptions("oven-1", "HA-1", "P.X");
    expect([...port.objects.keys()].filter(k => k.startsWith("oven-1.status."))).toEqual([]);
    expect([...port.objects.keys()].filter(k => k.startsWith("oven-1.options."))).toEqual([]);
  });

  it("retries a failed definition fetch on the next activation instead of caching the failure", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    const base = "/api/homeappliances/HA-1";
    // First activation: the definition fetch fails (no response configured).
    await sync.programOptions.activateProgramOptions("w", "HA-1", "P.A");
    expect(port.objects.has("w.options.one")).toBe(false);
    // The endpoint recovers → the next activation fetches and creates the option.
    port.getResponses.set(`${base}/programs/available/P.A`, { options: [{ key: "X.Option.One", type: "Int" }] });
    await sync.programOptions.activateProgramOptions("w", "HA-1", "P.A");
    expect(port.objects.has("w.options.one")).toBe(true);
  });

  it("ignores a program response whose options are not a list", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { status: [] });
    port.getResponses.set("/api/homeappliances/HA-1/programs/selected", { key: "P.A", options: "nonsense" });
    port.getResponses.set("/api/homeappliances/HA-1/programs/available/P.A", { options: [] });
    // Reached the cloud (the appliance list arrived) — a malformed PROGRAM response
    // is a per-appliance detail, not a failed sync.
    await expect(sync.syncAppliances()).resolves.toBe(true);
  });

  it("reports a failing write instead of dying on an unhandled rejection", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.oven`]: {
        _id: "",
        type: "device",
        common: {},
        native: {
          haId: "HA-1",
          settingDefs: { "BSH.Common.Setting.PowerState": { constraints: { access: "readWrite" } } },
        },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.oven.settings.powerState`]: {
        _id: "",
        type: "state",
        common: { write: true },
        native: { bshKey: "BSH.Common.Setting.PowerState" },
      } as unknown as ioBroker.Object,
    };
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    port.apiWrite = () => Promise.reject(new Error("transport blew up"));

    // handleWrite is called with `void` from onStateChange.
    await expect(sync.handleWrite(`${NS}.oven.settings.powerState`, "off")).resolves.toBeUndefined();
    expect(port.logs.some(l => l.includes("handling write to"))).toBe(true);
  });

  it("ignores a write to an id that is not a device state", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    for (const id of [`${NS}.info.connection`, `${NS}.oven`, `${NS}.oven.settings`, `${NS}.oven.settings.`]) {
      await sync.handleWrite(id, true);
    }
    expect(port.writes).toEqual([]);
  });
});

describe("ApplianceSync metadata replace details", () => {
  it("keeps the value, the recording configuration and the object itself across a metadata refresh", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { status: [] });
    port.getResponses.set("/api/homeappliances/HA-1/programs/available", {
      programs: [{ key: "Cooking.Oven.Program.HeatingMode.HotAir" }],
    });
    // The appliance has this program selected, so the sync's own value for the
    // state is "hotair" — what survives the refresh is then unambiguous.
    port.getResponses.set("/api/homeappliances/HA-1/programs/selected", {
      key: "Cooking.Oven.Program.HeatingMode.HotAir",
    });
    await sync.syncAppliances();
    const id = "oven-1.programs.selectedProgram";
    const obj = port.objects.get(id) as { common: Record<string, unknown> };
    obj.common.name = "My program";
    (obj.common as { custom?: unknown }).custom = { "history.0": { enabled: true } };
    port.states.set(id, "hotair");

    // A new program appears → the candidate list changes → the object is replaced.
    port.getResponses.set("/api/homeappliances/HA-1/programs/available", {
      programs: [
        { key: "Cooking.Oven.Program.HeatingMode.HotAir" },
        { key: "Cooking.Oven.Program.HeatingMode.TopBottomHeating" },
      ],
    });
    await sync.syncAppliances();
    const after = port.objects.get(id) as { common: Record<string, unknown> };
    // The name is the adapter's and comes back. Everything else the object
    // carries survives untouched, because the refresh MERGES — it never deletes
    // and re-creates (shelly's model): the recording configuration stays…
    expect(after.common.name).toMatchObject({ en: "Selected program" });
    expect((after.common as { custom?: unknown }).custom).toEqual({ "history.0": { enabled: true } });
    // …the object is never gone for a moment…
    expect(port.deleted).not.toContain(id);
    // …and the value is not dropped, so nothing has to be written back.
    expect(port.states.get(id)).toBe("hotair");
  });

  it("reports a failing metadata refresh and leaves the sync running", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { status: [] });
    port.getResponses.set("/api/homeappliances/HA-1/programs/available", { programs: [{ key: "P.A" }] });
    await sync.syncAppliances();
    // Only the refreshed state fails — the rest of the sync must carry on.
    const realExtend = port.extendObject.bind(port);
    port.extendObject = (objId: string, obj: ioBroker.PartialObject): Promise<unknown> =>
      objId === "oven-1.programs.selectedProgram"
        ? Promise.reject(new Error("objects db down"))
        : realExtend(objId, obj);
    port.getResponses.set("/api/homeappliances/HA-1/programs/available", {
      programs: [{ key: "P.A" }, { key: "P.B" }],
    });

    // The sync itself reached the cloud; a failing metadata refresh is reported per
    // datapoint and must not abort the pass.
    await expect(sync.syncAppliances()).resolves.toBe(true);
    expect(port.logs.some(l => l.includes("refreshing object metadata"))).toBe(true);
  });
});

describe("ApplianceSync start payload details", () => {
  it("leaves out options that carry no value or no BSH key", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.washer`]: { _id: "", type: "device", common: {}, native: { haId: "HA-1" } } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.washer.programs.selectedProgram`]: {
        _id: "",
        type: "state",
        common: { write: true },
        native: { bshKey: "BSH.Common.Root.SelectedProgram", bshValues: ["LaundryCare.Washer.Program.Cotton"] },
      } as unknown as ioBroker.Object,
      [`${NS}.washer.options.hasValue`]: {
        _id: "",
        type: "state",
        common: { write: true },
        native: { bshKey: "X.Option.HasValue" },
      } as unknown as ioBroker.Object,
      [`${NS}.washer.options.neverSet`]: {
        _id: "",
        type: "state",
        common: { write: true },
        native: { bshKey: "X.Option.NeverSet" },
      } as unknown as ioBroker.Object,
      [`${NS}.washer.options.noKey`]: {
        _id: "",
        type: "state",
        common: { write: true },
        native: {},
      } as unknown as ioBroker.Object,
    };
    port.states.set("washer.programs.selectedProgram", "cotton");
    port.states.set("washer.options.hasValue", 40);
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();

    await sync.handleWrite(`${NS}.washer.programs.start`, true);
    // Sending `null` for an option the user never touched makes the appliance
    // reject the whole start.
    expect(port.writes[0].body?.options).toEqual([{ key: "X.Option.HasValue", value: 40 }]);
  });

  it("sends no start when no program is selected in the tree", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.washer`]: { _id: "", type: "device", common: {}, native: { haId: "HA-1" } } as unknown as ioBroker.Object,
    };
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.handleWrite(`${NS}.washer.programs.start`, true);
    // No program → nothing to start. Sending a start without a key 400s.
    expect(port.writes).toEqual([]);
  });

  it("reloads the option definitions after the program was changed", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.washer`]: { _id: "", type: "device", common: {}, native: { haId: "HA-1" } } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.washer.programs.selectedProgram`]: {
        _id: "",
        type: "state",
        common: { write: true },
        native: { bshKey: "BSH.Common.Root.SelectedProgram", bshValues: ["LaundryCare.Washer.Program.Cotton"] },
      } as unknown as ioBroker.Object,
    };
    port.getResponses.set("/api/homeappliances/HA-1/programs/available/LaundryCare.Washer.Program.Cotton", {
      options: [{ key: "LaundryCare.Washer.Option.Temperature", type: "Int", constraints: { min: 0, max: 60 } }],
    });
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();

    await sync.handleWrite(`${NS}.washer.programs.selectedProgram`, "cotton");
    // Without the reload the options panel still shows the previous program's
    // options — writable, and rejected by the appliance.
    expect(port.objects.has("washer.options.temperature")).toBe(true);
  });
});

describe("ApplianceSync remaining guards", () => {
  it("ignores value and offline events for an appliance it does not know", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    for (const event of ["NOTIFY", "STATUS", "EVENT", "DISCONNECTED", "DEPAIRED"]) {
      sync.handleStreamEvent({
        event,
        id: "",
        data: JSON.stringify({ haId: "HA-GHOST", items: [{ key: "BSH.Common.Status.DoorState", value: "x" }] }),
      });
    }
    await flush();
    // Only CONNECTED/PAIRED may go and fetch. Everything else for an unknown
    // appliance would build a tree from a value frame — without name or type.
    expect(port.getCalls).toEqual([]);
    expect([...port.objects.keys()]).toEqual([]);
  });

  it("reports a broken stream frame instead of dying on it", () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    const hostile = {
      event: "STATUS",
      data: "{}",
      get id(): string {
        throw new Error("frame blew up");
      },
    };
    expect(() => sync.handleStreamEvent(hostile)).not.toThrow();
    expect(port.logs.some(l => l.includes("handling stream event failed"))).toBe(true);
  });

  it("applies the option values a program response carries", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Washer", { status: [], available: ["P.A"] });
    port.getResponses.set("/api/homeappliances/HA-1/programs/selected", {
      key: "P.A",
      options: [{ key: "LaundryCare.Washer.Option.Temperature", value: 40, unit: "°C" }],
    });
    port.getResponses.set("/api/homeappliances/HA-1/programs/available/P.A", { options: [] });
    await sync.syncAppliances();
    // The values of the selected program are what the user sees before pressing
    // start — dropping them leaves the panel empty until the appliance runs.
    expect(port.states.get("washer-1.options.temperature")).toBe(40);
  });

  it("does no follow-up when the write was never sent", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.washer`]: { _id: "", type: "device", common: {}, native: { haId: "HA-1" } } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.washer.programs.selectedProgram`]: {
        _id: "",
        type: "state",
        common: { write: true },
        native: { bshKey: "BSH.Common.Root.SelectedProgram", bshValues: ["P.A"] },
      } as unknown as ioBroker.Object,
    };
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    port.writeResult = undefined; // paused by the rate limiter / not signed in
    port.getCalls.length = 0;

    port.logs.length = 0;
    await sync.handleWrite(`${NS}.washer.programs.selectedProgram`, "a");
    expect(port.writes).toHaveLength(1);
    // Reloading the option definitions for a program change that never reached
    // the cloud spends calls from a quota that is already exhausted.
    expect(port.getCalls).toEqual([]);
    // And a not-sent write is not a failure — reading the missing result would
    // throw and turn a rate-limit pause into a warning per press.
    expect(port.logs.filter(l => l.startsWith("warn"))).toEqual([]);
  });
});

describe("ApplianceSync online/offline logging", () => {
  it("logs a reachability transition once at debug — never at info, none while nothing changes", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Waschtrockner", { type: "WasherDryer", status: [], settings: [] });
    await sync.syncAppliances();

    port.logs.length = 0;
    sync.handleStreamEvent({ event: "DISCONNECTED", id: "HA-1", data: "{}" });
    await flush();
    // Fleet convention: routine per-device connectivity is debug material — the
    // tree's green/grey dot and info.devicesOnline carry it for the user. The
    // line names the appliance as `Name (id)`.
    expect(
      port.logs.filter(l => l === "debug: Appliance Waschtrockner (waschtrockner-1) is now offline."),
    ).toHaveLength(1);
    expect(port.logs.filter(l => l.startsWith("info") && l.includes("is now"))).toHaveLength(0);

    // The same state again produces no second line.
    sync.handleStreamEvent({ event: "DISCONNECTED", id: "HA-1", data: "{}" });
    await flush();
    expect(port.logs.filter(l => l.includes("offline"))).toHaveLength(1);
  });

  it("does not flood the log with per-device lines at start — one summary line leads", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Geschirrspüler", { status: [] });
    appliance(port, "HA-2", "Waschtrockner", { type: "WasherDryer", status: [], connected: false });
    await sync.syncAppliances();

    const infos = port.logs.filter(l => l.startsWith("info"));
    // The summary is the FIRST info line — before any per-device output; the old
    // trailing "N found" after the per-device lines read like an afterthought.
    expect(infos[0]).toBe("info: Setting up 2 appliance(s) from the Home Connect account...");
    // The initial reachability stamping produces no transition lines at all.
    expect(port.logs.filter(l => l.startsWith("info") && l.includes("is now"))).toHaveLength(0);
  });
});

describe("ApplianceSync program-list flicker guard", () => {
  it("keeps the program dropdown when the available list is refused mid-run", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    const base = "/api/homeappliances/HA-1";
    appliance(port, "HA-1", "Washer", {
      type: "Washer",
      status: [],
      available: ["LaundryCare.Washer.Program.Cotton"],
    });
    port.getResponses.set(`${base}/programs/available/LaundryCare.Washer.Program.Cotton`, { options: [] });
    await sync.syncAppliances();
    const before = port.objects.get("washer-1.programs.selectedProgram");
    expect((before?.native as { bshValues: string[] }).bshValues).toEqual(["LaundryCare.Washer.Program.Cotton"]);

    // While a program runs the API refuses the list ("wrong operation state").
    port.getResponses.delete(`${base}/programs/available`);
    port.extendCalls.length = 0;
    await sync.syncAppliances();
    const after = port.objects.get("washer-1.programs.selectedProgram");
    // The dropdown values survive — the cache knows the programs.
    expect((after?.native as { bshValues: string[] }).bshValues).toEqual(["LaundryCare.Washer.Program.Cotton"]);
    // And the start/stop buttons are still justified by the cached list.
    expect(port.objects.has("washer-1.programs.start")).toBe(true);
  });
});

describe("ApplianceSync definition cache across restarts", () => {
  it("restores the cache from the device object and fetches no definition again", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.washer`]: {
        _id: "",
        type: "device",
        common: {},
        native: {
          haId: "HA-1",
          type: "Washer",
          programOptions: {
            "LaundryCare.Washer.Program.Cotton": {
              ids: ["spinSpeed"],
              keys: { spinSpeed: "LaundryCare.Washer.Option.SpinSpeed" },
              v: 7,
            },
          },
        },
      } as unknown as ioBroker.Object,
    };
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.programOptions.activateProgramOptions("washer", "HA-1", "LaundryCare.Washer.Program.Cotton");
    // No definition request — the persisted cache answers.
    expect(port.getCalls).toHaveLength(0);
  });

  it("fetches a definition of an older generation once more, and only once", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.washer`]: {
        _id: "",
        type: "device",
        common: {},
        native: {
          haId: "HA-1",
          type: "Washer",
          // The pre-generation shape: a bare id list, written before option
          // objects carried the cloud's localized name.
          programOptions: { "P.A": ["one"] },
        },
      } as unknown as ioBroker.Object,
    };
    // The same device as it stands in the database, so the write really merges.
    port.objects.set("washer", {
      type: "device",
      common: {},
      native: { haId: "HA-1", type: "Washer", programOptions: { "P.A": ["one"] } },
    });
    port.getResponses.set("/api/homeappliances/HA-1/programs/available/P.A", {
      options: [{ key: "X.Option.One", type: "Int", name: "Erste Wahl" }],
    });
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.programOptions.activateProgramOptions("washer", "HA-1", "P.A");
    expect(port.getCalls).toHaveLength(1);
    // No clearing is needed: a record written over the old list replaces it in the merge.
    const stored = (port.objects.get("washer")?.native as { programOptions: Record<string, unknown> }).programOptions;
    // A merge on top of the old list would leave a list carrying extra fields —
    // it must be a plain entry, not an array in disguise.
    expect(Array.isArray(stored["P.A"])).toBe(false);
    expect(stored).toEqual({
      "P.A": { ids: ["one"], keys: { one: "X.Option.One" }, v: 7, off: false, sel: true, ownStart: false },
    });
    expect(port.objects.get("washer")?.native).toMatchObject({ haId: "HA-1" });
    // The write gate stays armed on the same option id.
    await sync.programOptions.activateProgramOptions("washer", "HA-1", "P.A");
    expect(port.getCalls).toHaveLength(1);
  });

  it("persists a freshly fetched definition on the device object", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    port.objects.set("washer", { type: "device", common: {}, native: { haId: "HA-1" } });
    port.getResponses.set("/api/homeappliances/HA-1/programs/available/P.A", {
      options: [{ key: "X.Option.One", type: "Int" }],
    });
    await sync.programOptions.activateProgramOptions("washer", "HA-1", "P.A");
    const device = port.objects.get("washer");
    expect((device?.native as { programOptions: Record<string, unknown> }).programOptions).toEqual({
      "P.A": { ids: ["one"], keys: { one: "X.Option.One" }, v: 7, off: false, sel: true, ownStart: false },
    });
    // haId survived the partial native update (merge, not replace).
    expect((device?.native as { haId: string }).haId).toBe("HA-1");
  });
});

describe("ApplianceSync definition read while the appliance was off (2026-12-15)", () => {
  // A washer-dryer that is off describes every program with FinishInRelative alone (measured on the app path
  // 2026-12-15); switched on, the same program has its spin speed, temperature, drying options and more.
  const base = "/api/homeappliances/HA-1";
  const defPath = `${base}/programs/available/P.A`;
  const opState = (v: string): { key: string; value: string } => ({
    key: "BSH.Common.Status.OperationState",
    value: `BSH.Common.EnumType.OperationState.${v}`,
  });
  const finish = { key: "BSH.Common.Option.FinishInRelative", type: "Int", unit: "seconds" };
  const spin = { key: "LaundryCare.Washer.Option.SpinSpeed", type: "Int" };

  /**
   * A washer-dryer, switched off, with program P.A selected; its definition answers with FinishInRelative alone.
   *
   * @returns the port and the sync after the first pass
   */
  async function offWasher(): Promise<{ port: FakePort; sync: ApplianceSync }> {
    const port = new FakePort();
    appliance(port, "HA-1", "WT", { type: "WasherDryer", status: [opState("Inactive")], available: ["P.A"] });
    port.getResponses.set(`${base}/programs/selected`, { key: "P.A", options: [] });
    port.getResponses.set(defPath, { key: "P.A", options: [finish] });
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.syncAppliances();
    // From now on the appliance describes the program in full.
    port.getResponses.set(defPath, { key: "P.A", options: [finish, spin] });
    return { port, sync };
  }

  const defReads = (port: FakePort): number => port.getCalls.filter(p => p === defPath).length;
  const cacheOf = (port: FakePort): Record<string, { off?: boolean }> =>
    (port.objects.get("wt-1")?.native as { programOptions: Record<string, { off?: boolean }> }).programOptions;

  it("marks the definition and reads it again once the appliance is switched on — once", async () => {
    const { port, sync } = await offWasher();
    expect(defReads(port)).toBe(1);
    expect(cacheOf(port)["P.A"].off).toBe(true);
    expect(port.objects.has("wt-1.options.spinSpeed")).toBe(false);
    await notify(sync, [opState("Ready")]);
    expect(defReads(port)).toBe(2);
    expect(cacheOf(port)["P.A"].off).toBe(false);
    expect(port.objects.has("wt-1.options.spinSpeed")).toBe(true);
    // Read while on, it counts for good: neither the next switch-on nor a pass asks again.
    await notify(sync, [opState("Inactive")]);
    await notify(sync, [opState("Ready")]);
    await sync.syncAppliances();
    expect(defReads(port)).toBe(2);
  });

  it("lets the selected program's new options be written at once, without selecting it again", async () => {
    const { port, sync } = await offWasher();
    await notify(sync, [opState("Ready")]);
    await sync.handleWrite(`${NS}.wt-1.options.spinSpeed`, 800);
    expect(port.writes).toHaveLength(1);
  });

  it("asks nothing again while the appliance stays off", async () => {
    const { port, sync } = await offWasher();
    await sync.syncAppliances();
    await sync.programOptions.activateProgramOptions("wt-1", "HA-1", "P.A");
    expect(defReads(port)).toBe(1);
  });

  it("waits while a program is under way, and reads when it is over", async () => {
    const { port, sync } = await offWasher();
    await notify(sync, [opState("Run")]);
    await notify(sync, [opState("Finished")]);
    expect(defReads(port)).toBe(1);
    await notify(sync, [opState("Ready")]);
    expect(defReads(port)).toBe(2);
  });

  it("keeps the mark across a restart", async () => {
    const { port } = await offWasher();
    const sync = await restart(port);
    await notify(sync, [opState("Ready")]);
    expect(defReads(port)).toBe(2);
    expect(port.objects.has("wt-1.options.spinSpeed")).toBe(true);
  });
});

describe("ApplianceSync definitions that follow the selected program (2026-12-16)", () => {
  // krobi's washer-dryer answers the definition of ANY program with the options of the selected one (both
  // accesses, measured 2026-12-16): with Eco 40-60 selected no program had the temperature, with Cotton every one.
  const base = "/api/homeappliances/HA-1";
  const defA = `${base}/programs/available/P.A`;
  const defB = `${base}/programs/available/P.B`;
  const opState = (v: string): { key: string; value: string } => ({
    key: "BSH.Common.Status.OperationState",
    value: `BSH.Common.EnumType.OperationState.${v}`,
  });
  const spin = { key: "LaundryCare.Washer.Option.SpinSpeed", type: "Int" };
  const temperature = { key: "LaundryCare.Washer.Option.Temperature", type: "Int" };

  /**
   * Every program's definition answers with the given options — the selected program's.
   *
   * @param port the fake port
   * @param options the selected program's options
   */
  function answerAs(port: FakePort, options: unknown[]): void {
    port.getResponses.set(defA, { key: "P.A", options });
    port.getResponses.set(defB, { key: "P.B", options });
  }

  /**
   * A washer-dryer that is on, with P.A (no temperature) selected at the first pass; from then on the appliance
   * answers as if P.B (with temperature) were selected.
   *
   * @returns the port and the sync after the first pass
   */
  async function washerWithA(): Promise<{ port: FakePort; sync: ApplianceSync }> {
    const port = new FakePort();
    appliance(port, "HA-1", "WT", { type: "WasherDryer", status: [opState("Ready")], available: ["P.A", "P.B"] });
    port.getResponses.set(`${base}/programs/selected`, { key: "P.A", options: [] });
    answerAs(port, [spin]);
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.syncAppliances();
    answerAs(port, [spin, temperature]);
    return { port, sync };
  }

  const reads = (port: FakePort, path: string): number => port.getCalls.filter(p => p === path).length;
  const select = (sync: ApplianceSync, key: string): Promise<void> =>
    notify(sync, [{ key: "BSH.Common.Root.SelectedProgram", value: key }]);

  it("reads the newly selected program's definition while it is selected, and lets its own options be written", async () => {
    const { port, sync } = await washerWithA();
    expect(reads(port, defB)).toBe(1);
    await select(sync, "P.B");
    expect(reads(port, defB)).toBe(2);
    await sync.handleWrite(`${NS}.wt-1.options.temperature`, 40);
    expect(port.writes).toHaveLength(1);
  });

  it("reads a program's definition only once while it is selected — selecting it again asks nothing", async () => {
    const { port, sync } = await washerWithA();
    // The first pass read every definition, then the selected P.A once more as the selected one.
    expect(reads(port, defA)).toBe(2);
    await select(sync, "P.B");
    await select(sync, "P.A");
    await select(sync, "P.B");
    await sync.syncAppliances();
    expect(reads(port, defA)).toBe(2);
    expect(reads(port, defB)).toBe(2);
  });

  it("keeps the mark across a restart", async () => {
    const { port, sync } = await washerWithA();
    await select(sync, "P.B");
    const next = await restart(port);
    await notify(next, [opState("Ready")]);
    await select(next, "P.B");
    expect(reads(port, defB)).toBe(2);
    await next.handleWrite(`${NS}.wt-1.options.temperature`, 40);
    expect(port.writes).toHaveLength(1);
  });

  it("waits while the appliance is off, and reads once it is on", async () => {
    const { port, sync } = await washerWithA();
    await notify(sync, [opState("Inactive")]);
    await select(sync, "P.B");
    expect(reads(port, defB)).toBe(1);
    await notify(sync, [opState("Ready")]);
    expect(reads(port, defB)).toBe(2);
  });

  it("reads the selected program's definition of an older version once more", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "WT", { type: "WasherDryer", status: [opState("Ready")], available: ["P.A"] });
    port.getResponses.set(`${base}/programs/selected`, { key: "P.A", options: [] });
    answerAs(port, [spin, temperature]);
    const cache = { "P.A": { ids: ["spinSpeed"], keys: { spinSpeed: spin.key }, v: 7, off: false } };
    port.primeDevices = {
      [`${NS}.wt-1`]: {
        _id: "",
        type: "device",
        common: {},
        native: { haId: "HA-1", type: "WasherDryer", programOptions: cache },
      } as unknown as ioBroker.Object,
    };
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.syncAppliances();
    await sync.syncAppliances();
    expect(reads(port, defA)).toBe(1);
    await sync.handleWrite(`${NS}.wt-1.options.temperature`, 40);
    expect(port.writes).toHaveLength(1);
  });
});

describe("ApplianceSync option a program only reports", () => {
  const base = "/api/homeappliances/HA-1";
  const READS = { options: [{ key: "X.Option.Speed", type: "Int", constraints: { access: "read" } }] };
  const SETS = {
    options: [{ key: "X.Option.Speed", type: "Int", constraints: { min: 0, max: 9, access: "readWrite" } }],
  };

  for (const order of [
    ["P.Reads", "P.Sets"],
    ["P.Sets", "P.Reads"],
  ]) {
    it(`stays writable when any program lets it be set (definitions ${order.join(" → ")})`, async () => {
      const port = new FakePort();
      const device = { _id: `${NS}.w`, type: "device", common: {}, native: { haId: "HA-1" } };
      port.primeDevices = { [`${NS}.w`]: device as unknown as ioBroker.Object };
      port.objects.set("w", structuredClone(device) as ioBroker.PartialObject);
      port.getResponses.set(`${base}/programs/available/P.Reads`, READS);
      port.getResponses.set(`${base}/programs/available/P.Sets`, SETS);
      const sync = new ApplianceSync(port);
      await sync.primeFromObjects();
      for (const program of order) {
        await sync.programOptions.activateProgramOptions("w", "HA-1", program);
      }
      // One program reports the option, another lets it be set: the datapoint offers it as a control.
      expect(port.objects.get("w.options.speed")?.common).toMatchObject({ write: true, role: "level" });

      // Under the program that only reports it, a write is not sent.
      await sync.programOptions.activateProgramOptions("w", "HA-1", "P.Reads");
      await sync.handleWrite(`${NS}.w.options.speed`, 3);
      expect(port.writes).toEqual([]);
      // Under the program that lets it be set, it goes out.
      await sync.programOptions.activateProgramOptions("w", "HA-1", "P.Sets");
      await sync.handleWrite(`${NS}.w.options.speed`, 3);
      expect(port.writes).toHaveLength(1);
    });
  }

  it("never sends an option the selected program only reports with the start", async () => {
    const port = new FakePort();
    port.objects.set("w", { type: "device", common: {}, native: { haId: "HA-1" } });
    port.getResponses.set(`${base}/programs/available/P.Reads`, READS);
    const sync = new ApplianceSync(port);
    await sync.programOptions.activateProgramOptions("w", "HA-1", "P.Reads");
    const cache = (port.objects.get("w")?.native as { programOptions: Record<string, { ids: string[] }> })
      .programOptions;
    expect(cache["P.Reads"].ids).toEqual([]);
  });
});

describe("ApplianceSync.migrateRenamedStates", () => {
  /**
   * Devices + states as an earlier adapter version left them in the DB.
   *
   * @param port Fake adapter port whose object store is primed
   */
  function legacyDb(port: FakePort): void {
    port.primeDevices = {
      [`${NS}.fridge`]: {
        _id: "",
        type: "device",
        common: {},
        native: { haId: "HA-F", type: "FridgeFreezer" },
      } as unknown as ioBroker.Object,
      [`${NS}.washer`]: {
        _id: "",
        type: "device",
        common: {},
        native: { haId: "HA-W", type: "WasherDryer" },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      // Mis-channeled nested setting, read-only by accident, with history config.
      [`${NS}.fridge.misc.brightness`]: {
        _id: "",
        type: "state",
        common: {
          name: "brightness",
          type: "number",
          role: "value",
          unit: "%",
          write: false,
          custom: { "influxdb.0": { enabled: true } },
        },
        native: { bshKey: "Refrigeration.Common.Setting.Light.Internal.Brightness" },
      } as unknown as ioBroker.Object,
      // Mis-channeled per-compartment door (text) → boolean under status.
      [`${NS}.fridge.misc.freezer`]: {
        _id: "",
        type: "state",
        common: { name: "freezer", type: "string", role: "text", write: false },
        native: { bshKey: "Refrigeration.Common.Status.Door.Freezer" },
      } as unknown as ioBroker.Object,
      // A fridge has no programs — the whole channel goes.
      [`${NS}.fridge.programs.activeProgram`]: {
        _id: "",
        type: "state",
        common: { name: "activeProgram", type: "string", role: "text", write: false },
        native: { bshKey: "BSH.Common.Root.ActiveProgram" },
      } as unknown as ioBroker.Object,
      // Door text state of a lockable type → doorOpen + doorLocked booleans.
      [`${NS}.washer.status.doorState`]: {
        _id: "",
        type: "state",
        common: { name: "doorState", type: "string", role: "text", write: false },
        native: { bshKey: "BSH.Common.Status.DoorState" },
      } as unknown as ioBroker.Object,
      // Already in its right place — must stay untouched.
      [`${NS}.washer.status.operationState`]: {
        _id: "",
        type: "state",
        common: { name: "operationState", type: "string", role: "text", write: false },
        native: { bshKey: "BSH.Common.Status.OperationState" },
      } as unknown as ioBroker.Object,
    };
    for (const [fullId, obj] of Object.entries(port.primeStates)) {
      port.objects.set(fullId.slice(`${NS}.`.length), obj);
    }
    port.objects.set("fridge.misc", { type: "channel", common: { name: "misc" }, native: {} });
    port.states.set("fridge.misc.brightness", 70);
    port.states.set("washer.status.doorState", "locked");
  }

  it("moves mis-channeled states to their real place, carrying the value, the metadata and the recording", async () => {
    const port = new FakePort();
    legacyDb(port);
    const sync = new ApplianceSync(port);
    await sync.migrateRenamedStates();

    const migrated = port.objects.get("fridge.settings.lightInternalBrightness");
    expect(migrated).toBeDefined();
    expect(migrated?.common).toMatchObject({ unit: "%", write: true, custom: { "influxdb.0": { enabled: true } } });
    expect(port.states.get("fridge.settings.lightInternalBrightness")).toBe(70);
    expect(port.objects.has("fridge.misc.brightness")).toBe(false);
    // The drained misc channel object is gone too.
    expect(port.objects.has("fridge.misc")).toBe(false);
  });

  it("reshapes a door text state into the boolean pair", async () => {
    const port = new FakePort();
    legacyDb(port);
    const sync = new ApplianceSync(port);
    await sync.migrateRenamedStates();

    expect(port.states.get("washer.doors.door")).toBe(false);
    expect(port.states.get("washer.doors.doorLocked")).toBe(true);
    expect(port.objects.has("washer.status.doorState")).toBe(false);
    // The freezer door had no stored value: the datapoint moves, but no value
    // is invented for it — "false" would claim a closed door nobody reported.
    expect(port.objects.has("fridge.doors.freezer")).toBe(true);
    expect(port.states.has("fridge.doors.freezer")).toBe(false);
  });

  it("removes the programs channel of a program-less appliance type", async () => {
    const port = new FakePort();
    legacyDb(port);
    const sync = new ApplianceSync(port);
    await sync.migrateRenamedStates();
    expect(port.objects.has("fridge.programs.activeProgram")).toBe(false);
  });

  it("leaves states alone that are already in their place", async () => {
    const port = new FakePort();
    legacyDb(port);
    const sync = new ApplianceSync(port);
    await sync.migrateRenamedStates();
    expect(port.objects.has("washer.status.operationState")).toBe(true);
    expect(port.deleted).not.toContain("washer.status.operationState");
  });

  it("reads the value only of the datapoints that move (2026-09-15, F9)", async () => {
    const port = new FakePort();
    legacyDb(port);
    await new ApplianceSync(port).migrateRenamedStates();
    // The three that move are read once each; the one already in place never.
    expect([...port.getStateCalls].sort()).toEqual([
      "fridge.misc.brightness",
      "fridge.misc.freezer",
      "washer.status.doorState",
    ]);
    // And the moved number is still a number with its value — the expansion that
    // decides the type ran with the real value, not the value-less placement check.
    expect(port.states.get("fridge.settings.lightInternalBrightness")).toBe(70);
    expect((port.objects.get("fridge.settings.lightInternalBrightness")?.common as { type?: string }).type).toBe(
      "number",
    );
  });

  it("reports a summary instead of one line per datapoint", async () => {
    const port = new FakePort();
    legacyDb(port);
    const sync = new ApplianceSync(port);
    await sync.migrateRenamedStates();
    // The building block names each datapoint that moved; what was replaced or removed is one line.
    expect(port.logs.filter(l => l.startsWith("info") && !l.startsWith("info: Moved "))).toEqual([
      "info: Replaced or removed 3 datapoint(s) of an earlier tree layout.",
    ]);
  });

  it("leaves a datapoint alone whose move of an earlier start is still open", async () => {
    const port = new FakePort();
    legacyDb(port);
    port.open.set("fridge.misc.brightness", "source");
    await new ApplianceSync(port).migrateRenamedStates();
    expect(port.objects.has("fridge.misc.brightness")).toBe(true);
    expect(port.objects.has("fridge.settings.lightInternalBrightness")).toBe(false);
    expect(port.moves).toEqual([]);
  });

  it("leaves a successor that is there already with its own form and value", async () => {
    const port = new FakePort();
    legacyDb(port);
    const door = {
      _id: "",
      type: "state",
      common: { name: "Door", type: "boolean", role: "sensor.door", read: true, write: false },
      native: { bshKey: "BSH.Common.Status.DoorState" },
    } as unknown as ioBroker.Object;
    port.primeStates[`${NS}.washer.doors.door`] = door;
    port.objects.set("washer.doors.door", door);
    port.states.set("washer.doors.door", true);
    await new ApplianceSync(port).migrateRenamedStates();
    // The old text said "locked": it fills the one that is missing, never the one that stands.
    expect(port.states.get("washer.doors.doorLocked")).toBe(true);
    expect(port.states.get("washer.doors.door")).toBe(true);
    expect(port.extendCalls).not.toContain("washer.doors.door");
  });

  it("keeps the channel of a datapoint that stays, and does not count it as replaced", async () => {
    const port = new FakePort();
    legacyDb(port);
    port.objects.set("fridge.programs", { type: "channel", common: { name: "Programs" }, native: {} });
    // What the user's deletion options do: the old datapoint is kept.
    port.replaceDatapoints = () => Promise.resolve(0);
    await new ApplianceSync(port).migrateRenamedStates();
    expect(port.objects.has("fridge.programs.activeProgram")).toBe(true);
    expect(port.objects.has("fridge.programs")).toBe(true);
    expect(port.logs.filter(l => l.includes("Replaced or removed"))).toEqual([]);
  });

  it("does nothing on a tree that is already current", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    await sync.migrateRenamedStates();
    expect(port.deleted).toEqual([]);
    expect(port.logs.filter(l => l.startsWith("info"))).toEqual([]);
  });
});

describe("ApplianceSync definition-cache robustness", () => {
  it("does not cache a half-shaped definition response as 'no options'", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    const base = "/api/homeappliances/HA-1";
    // A record that carries neither an options list nor the program key — a shape
    // we do not understand must be retried, not remembered as an empty program.
    port.getResponses.set(`${base}/programs/available/P.A`, { unexpected: true });
    await sync.programOptions.activateProgramOptions("w", "HA-1", "P.A");
    // The endpoint recovers → the option appears (a cached failure would block this).
    port.getResponses.set(`${base}/programs/available/P.A`, { options: [{ key: "X.Option.One", type: "Int" }] });
    await sync.programOptions.activateProgramOptions("w", "HA-1", "P.A");
    expect(port.objects.has("w.options.one")).toBe(true);
  });

  it("caches a well-formed program without options as empty", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    const base = "/api/homeappliances/HA-1";
    port.getResponses.set(`${base}/programs/available/P.A`, { key: "P.A" });
    await sync.programOptions.activateProgramOptions("w", "HA-1", "P.A");
    port.getCalls.length = 0;
    await sync.programOptions.activateProgramOptions("w", "HA-1", "P.A");
    expect(port.getCalls).toHaveLength(0);
  });
});

describe("parseAppliancePath", () => {
  it("splits an appliance path into the decoded haId and the rest", () => {
    expect(parseAppliancePath("/api/homeappliances/BOSCH-HCS06COM1-A%2FB/programs/available/P.X")).toEqual({
      haId: "BOSCH-HCS06COM1-A/B",
      subpath: "/programs/available/P.X",
    });
    expect(parseAppliancePath("/api/homeappliances/012345678901005775")).toEqual({
      haId: "012345678901005775",
      subpath: "",
    });
  });
  it("answers nothing for a path that names no appliance or cannot be decoded", () => {
    expect(parseAppliancePath("/api/homeappliances")).toBeUndefined();
    expect(parseAppliancePath("/api/other/HA-1/status")).toBeUndefined();
    expect(parseAppliancePath("/api/homeappliances/%E0%A4%A/status")).toBeUndefined();
  });
});

describe("ApplianceSync appliance still initializing", () => {
  const base = "/api/homeappliances/HA-1";
  /**
   * A connected dishwasher whose status read answers "not ready yet".
   *
   * @returns the port and the sync, wired like main wires them
   */
  function initializing(): { port: FakePort; sync: ApplianceSync } {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    port.sync = sync;
    appliance(port, "HA-1", "Spueler", { status: [], settings: [], commands: [] });
    port.notReadyPaths.add(`${base}/status`);
    return { port, sync };
  }

  it("stops the pass at 'not ready' and reads the appliance again after 30 s", async () => {
    // Measured live (2026-09-18/20/23): the CONNECTED sync of an appliance that
    // was just switched on hit six "Connection.Initialization.Failed" answers in
    // a row, and nothing but a second online edge ever read it again.
    const { port, sync } = initializing();
    await sync.syncAppliances();
    expect(port.getCalls.filter(p => p.startsWith(base))).toEqual([`${base}/status`]);
    expect(port.pendingTimers().map(t => t.ms)).toEqual([30_000]);

    port.notReadyPaths.clear();
    port.fire();
    await flush();
    expect(port.getCalls).toContain(`${base}/settings`);
    expect(port.getCalls).toContain(`${base}/commands`);
    expect(port.pendingTimers()).toHaveLength(0);
  });

  it("backs off 30 → 60 → 120 s and then gives up quietly until the next reconnect", async () => {
    const { port, sync } = initializing();
    await sync.syncAppliances();
    const before = port.logs.length;
    const delays: number[] = [];
    for (let i = 0; i < 4; i++) {
      delays.push(...port.pendingTimers().map(t => t.ms));
      port.fire();
      await flush();
    }
    expect(delays).toEqual([30_000, 60_000, 120_000]);
    expect(port.pendingTimers()).toHaveLength(0);
    // An appliance that is not ready is a state, not a log line (fleet rule).
    expect(port.logs.slice(before).filter(l => !l.startsWith("debug"))).toEqual([]);
  });

  it("starts the back-off afresh after a successful read", async () => {
    const { port, sync } = initializing();
    await sync.syncAppliances();
    port.fire(); // 30 s: still not ready → 60 s armed
    await flush();
    port.notReadyPaths.clear();
    port.fire(); // ready now
    await flush();
    // Not ready again on a pass that is NOT a CONNECTED (the outage re-read):
    // only the successful read itself can have reset the back-off.
    port.notReadyPaths.add(`${base}/status`);
    await sync.syncAppliances();
    expect(port.pendingTimers().map(t => t.ms)).toEqual([30_000]);
  });

  it("keeps a single re-read per appliance when another pass meets 'not ready' meanwhile", async () => {
    const { port, sync } = initializing();
    await sync.syncAppliances();
    await sync.syncAppliances();
    expect(port.pendingTimers().map(t => t.ms)).toEqual([30_000]);
  });

  it("arms no re-read for a pass that meets 'not ready' after the stop", async () => {
    const { port, sync } = initializing();
    // The stop lands while the status read is in flight.
    port.onGet = path => {
      if (path === `${base}/status`) {
        sync.stop();
      }
    };
    await sync.syncAppliances();
    expect(port.timers).toHaveLength(0);
  });

  it("drops the pending re-read on CONNECTED, DISCONNECTED, DEPAIRED and stop", async () => {
    for (const end of ["CONNECTED", "DISCONNECTED", "DEPAIRED", "stop"]) {
      const { port, sync } = initializing();
      await sync.syncAppliances();
      const [armed] = port.pendingTimers();
      if (end === "stop") {
        sync.stop();
      } else {
        sync.handleStreamEvent({ event: end, id: "HA-1", data: JSON.stringify({ haId: "HA-1" }) });
      }
      await flush();
      expect(armed.cleared).toBe(true);
      // CONNECTED runs a fresh pass that meets "not ready" again: a NEW first stage.
      expect(port.pendingTimers().map(t => t.ms)).toEqual(end === "CONNECTED" ? [30_000] : []);
    }
  });

  it("ignores a report for a path that names no appliance, or a malformed one", async () => {
    const { port, sync } = initializing();
    await sync.syncAppliances();
    const armed = port.pendingTimers().length;
    // The appliance list itself, a foreign path and a broken escape: none may throw
    // out of the transport's report, none may touch a known appliance.
    expect(() => sync.noteNotReady("/api/homeappliances")).not.toThrow();
    expect(() => sync.noteNotReady("/api/other/HA-1/status")).not.toThrow();
    expect(() => sync.noteNotReady("/api/homeappliances/%E0%A4%A/status")).not.toThrow();
    expect(() => sync.noteUnsupportedProgram("/api/homeappliances")).not.toThrow();
    expect(port.pendingTimers()).toHaveLength(armed);
  });

  it("reads nothing once stopped, even when a re-read fires in the same moment", async () => {
    const { port, sync } = initializing();
    await sync.syncAppliances();
    const [armed] = port.pendingTimers();
    port.notReadyPaths.clear();
    sync.stop();
    port.getCalls.length = 0;
    armed.cb();
    await flush();
    expect(port.getCalls).toEqual([]);
  });
});

describe("ApplianceSync programs the API does not describe", () => {
  const base = "/api/homeappliances/HA-1";
  const auto30 = `${base}/programs/available/${encodeURIComponent("LaundryCare.WasherDryer.Program.Auto30")}`;

  it("asks for a refused program definition once per run, not on every selection", async () => {
    // Measured live (2026-09-16 → 2026-09-22): every turn of the dial to a program
    // the API does not know cost a definition request answered UnsupportedProgram.
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    port.sync = sync;
    port.unsupportedPaths.add(auto30);
    await sync.programOptions.activateProgramOptions("w", "HA-1", "LaundryCare.WasherDryer.Program.Auto30");
    port.getResponses.set(`${base}/programs/available/P.Cotton`, { key: "P.Cotton", options: [] });
    await sync.programOptions.activateProgramOptions("w", "HA-1", "P.Cotton");
    await sync.programOptions.activateProgramOptions("w", "HA-1", "LaundryCare.WasherDryer.Program.Auto30");
    expect(port.getCalls.filter(p => p === auto30)).toHaveLength(1);
  });

  it("skips a refused program in the program-list sync as well", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    port.sync = sync;
    port.unsupportedPaths.add(auto30);
    appliance(port, "HA-1", "Waschtrockner", {
      type: "WasherDryer",
      available: ["LaundryCare.WasherDryer.Program.Auto30"],
    });
    await sync.syncAppliances();
    await sync.syncAppliances();
    expect(port.getCalls.filter(p => p === auto30)).toHaveLength(1);
  });

  it("forgets the refusals of an appliance that leaves the account", async () => {
    // A re-paired appliance may run other firmware; what was refused before is asked again.
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    port.sync = sync;
    port.unsupportedPaths.add(auto30);
    appliance(port, "HA-1", "Waschtrockner", {
      type: "WasherDryer",
      available: ["LaundryCare.WasherDryer.Program.Auto30"],
    });
    await sync.syncAppliances();
    sync.handleStreamEvent({ event: "DEPAIRED", data: JSON.stringify({ haId: "HA-1" }), id: "HA-1" });
    await flush();
    await sync.syncAppliances();
    expect(port.getCalls.filter(p => p === auto30)).toHaveLength(2);
  });
});

/**
 * Put objects into the fake database the way the real one holds them: by type for the typed
 * listings, all of them in the live store, rooms/functions and aliases outside the namespace.
 *
 * @param port the fake port
 * @param objects the objects, by full id
 */
function seed(port: FakePort, objects: Record<string, unknown>): void {
  for (const [fullId, raw] of Object.entries(objects)) {
    const obj = { _id: fullId, ...(raw as object) } as unknown as ioBroker.Object;
    if (!fullId.startsWith(`${NS}.`)) {
      port.foreign.set(fullId, obj);
      continue;
    }
    const rel = fullId.slice(NS.length + 1);
    port.objects.set(rel, structuredClone(obj));
    if (obj.type === "device") {
      port.primeDevices[fullId] = obj;
    } else if (obj.type === "channel") {
      port.primeChannels[fullId] = obj;
    } else if (obj.type === "state") {
      port.primeStates[fullId] = obj;
    }
  }
}

describe("ApplianceSync device ids — the model and four characters of the appliance's own number", () => {
  it("names the device folder after the model code and the haId's last four characters, the app name stays the name", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "012345678901005775", "Geschirrspüler", { enumber: "SX87TX02CE/60", vib: "SX87TX02CE" });
    await sync.syncAppliances();

    // The E-number names the MODEL — every machine of that model carries it. The last
    // four characters of the haId name THIS machine; the mutable app name stays the name.
    expect(port.objects.has("sx87tx02ce-5775")).toBe(true);
    expect(port.objects.get("sx87tx02ce-5775")?.common?.name).toBe("Geschirrspüler");
    // Decided under the current rule — the mark rides in the same write as the device object.
    expect(port.objects.get("sx87tx02ce-5775")?.native).toMatchObject({ idScheme: 3, haId: "012345678901005775" });
    expect(port.objects.has("sx87tx02ce-60")).toBe(false);
  });

  it("takes the E-number without its variant when the record has no model code", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "876543210900001079", "Waschtrockner", { type: "WasherDryer", enumber: "WN54C2A40/05" });
    await sync.syncAppliances();
    expect(port.objects.has("wn54c2a40-1079")).toBe(true);
  });

  it("gives two appliances of the identical model two trees, each named by its own number", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-AAAA1111", "Geschirrspüler", { enumber: "SX87TX02CE/60" });
    appliance(port, "HA-BBBB2222", "Geschirrspüler unten", { enumber: "SX87TX02CE/60" });
    await sync.syncAppliances();

    // Neither is "the first one" with a bare id: both carry their number.
    expect(port.objects.has("sx87tx02ce-1111")).toBe(true);
    expect(port.objects.has("sx87tx02ce-2222")).toBe(true);
    expect(port.objects.get("sx87tx02ce-2222")?.common?.name).toBe("Geschirrspüler unten");
  });

  it("gives the whole number to an appliance whose four characters another one of the model already holds", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    seed(port, {
      [`${NS}.sx87tx02ce-5775`]: {
        type: "device",
        common: { name: "Spüler oben" },
        native: { haId: "012345678901005775", vib: "SX87TX02CE", idScheme: 3 },
      },
    });
    await sync.primeFromObjects();
    appliance(port, "012345678901005775", "Spüler oben", { vib: "SX87TX02CE" });
    appliance(port, "012345678901015775", "Spüler unten", { vib: "SX87TX02CE" });
    await sync.syncAppliances();

    // The pinned one keeps its id; the newcomer gets the long form — never the same tree.
    expect(port.objects.get("sx87tx02ce-5775")?.common?.name).toBe("Spüler oben");
    expect(port.objects.get("sx87tx02ce-012345678901015775")?.common?.name).toBe("Spüler unten");
  });

  it("keeps the id when the appliance is renamed in the app — only the name follows", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "012345678901005775", "Geschirrspüler", { vib: "SX87TX02CE" });
    await sync.syncAppliances();
    port.getResponses.set("/api/homeappliances", {
      homeappliances: [{ haId: "012345678901005775", name: "Spüler Küche", connected: true, vib: "SX87TX02CE" }],
    });
    await sync.syncAppliances();
    expect([...port.objects.keys()].filter(k => !k.includes("."))).toEqual(["sx87tx02ce-5775"]);
    expect(port.objects.get("sx87tx02ce-5775")?.common?.name).toBe("Spüler Küche");
  });
});

describe("ApplianceSync.migrateDeviceIds", () => {
  const OLD = `${NS}.sx87tx02ce-60`;
  const NEW = `${NS}.sx87tx02ce-5775`;

  /**
   * The dishwasher's tree as 1.23.x left it: named after the E-number, with a recording, a room,
   * an alias and a value.
   *
   * @param port the fake port to fill
   * @param root the old device id
   */
  function eNumberTree(port: FakePort, root = "sx87tx02ce-60"): void {
    const full = `${NS}.${root}`;
    seed(port, {
      [full]: {
        type: "device",
        common: { name: "Geschirrspüler", statusStates: { onlineId: `${full}.info.reachable` } },
        native: { haId: "012345678901005775", type: "Dishwasher", enumber: "SX87TX02CE/60", vib: "SX87TX02CE" },
      },
      [`${full}.settings`]: { type: "channel", common: { name: "Settings" }, native: {} },
      [`${full}.settings.childLock`]: {
        type: "state",
        common: {
          name: "Kindersicherung",
          type: "boolean",
          role: "switch",
          read: true,
          write: true,
          custom: { "influxdb.0": { enabled: true } },
        },
        native: { bshKey: "BSH.Common.Setting.ChildLock" },
      },
      "enum.rooms.kitchen": { type: "enum", common: { name: "Kitchen", members: [full, "hm-rpc.0.X.1"] }, native: {} },
      "alias.0.kitchen.childLock": {
        type: "state",
        common: { name: "Lock", alias: { id: `${full}.settings.childLock` } },
        native: {},
      },
    });
    port.states.set(`${root}.settings.childLock`, true);
    port.stateMeta.set(`${root}.settings.childLock`, { ts: 1000, lc: 900, q: 0 });
  }

  it("moves an E-number tree to the model and the number's last four characters, carrying everything attached", async () => {
    const port = new FakePort();
    eNumberTree(port);
    const sync = new ApplianceSync(port);
    await sync.migrateDeviceIds();

    // The journal goes on the OLD device object first — an interrupted move is finished next start.
    expect(port.extendCalls[0]).toBe("sx87tx02ce-60");
    const device = port.objects.get("sx87tx02ce-5775") as ioBroker.Object;
    expect(device.common.name).toBe("Geschirrspüler");
    expect(device.common.statusStates?.onlineId).toBe(`${NEW}.info.reachable`);
    expect(device.native).toMatchObject({ idScheme: 3, haId: "012345678901005775" });
    expect(device.native.movingTo).toBeUndefined();
    // The recording goes on in its series under the old id.
    expect(port.objects.get("sx87tx02ce-5775.settings.childLock")?.common).toMatchObject({
      name: "Kindersicherung",
      custom: { "influxdb.0": { enabled: true, aliasId: `${OLD}.settings.childLock` } },
    });
    expect(port.states.get("sx87tx02ce-5775.settings.childLock")).toBe(true);
    expect(port.stateMeta.get("sx87tx02ce-5775.settings.childLock")).toEqual({ ts: 1000, lc: 900, q: 0 });
    // Rooms and aliases follow.
    expect((port.foreign.get("enum.rooms.kitchen")?.common as { members: string[] }).members).toEqual([
      "hm-rpc.0.X.1",
      NEW,
    ]);
    expect((port.foreign.get("alias.0.kitchen.childLock")?.common as { alias: unknown }).alias).toEqual({
      id: `${NEW}.settings.childLock`,
    });
    expect([...port.objects.keys()].filter(k => k.startsWith("sx87tx02ce-60"))).toEqual([]);
    expect(port.logs.filter(l => l.startsWith("info"))).toEqual([`info: Moved ${OLD} → ${NEW}`]);
  });

  it("moves a name-based tree of 1.12 the same way", async () => {
    const port = new FakePort();
    eNumberTree(port, "geschirrspueler");
    const sync = new ApplianceSync(port);
    await sync.migrateDeviceIds();
    expect(port.objects.has("sx87tx02ce-5775.settings.childLock")).toBe(true);
    expect(port.objects.has("geschirrspueler")).toBe(false);
  });

  it("leaves a tree alone that carries the mark", async () => {
    const port = new FakePort();
    seed(port, {
      [`${NS}.anything-else`]: {
        type: "device",
        common: { name: "Geschirrspüler" },
        native: { haId: "012345678901005775", vib: "SX87TX02CE", idScheme: 3 },
      },
    });
    const sync = new ApplianceSync(port);
    await sync.migrateDeviceIds();
    expect(port.deleted).toEqual([]);
    expect(port.extendCalls).toEqual([]);
    expect(port.logs.filter(l => l.startsWith("info"))).toEqual([]);
  });

  it("only marks a tree whose id already follows the rule", async () => {
    const port = new FakePort();
    seed(port, {
      [NEW]: { type: "device", common: { name: "Spüler" }, native: { haId: "012345678901005775", vib: "SX87TX02CE" } },
    });
    const sync = new ApplianceSync(port);
    await sync.migrateDeviceIds();
    expect(port.deleted).toEqual([]);
    expect(port.objects.get("sx87tx02ce-5775")?.native).toMatchObject({ idScheme: 3 });
    expect(port.moves).toEqual([]);
  });

  it("keeps a tree whose stored native has no plate data yet (moves on a later start)", async () => {
    const port = new FakePort();
    seed(port, {
      [`${NS}.geschirrspueler`]: { type: "device", common: { name: "Geschirrspüler" }, native: { haId: "HA-1" } },
    });
    const sync = new ApplianceSync(port);
    await sync.migrateDeviceIds();
    // Guessing an id here would move the tree twice (once now, once when the model arrives).
    expect(port.deleted).toEqual([]);
    expect(port.extendCalls).toEqual([]);
  });

  it("never merges into an id another appliance holds — this one gets its whole number", async () => {
    const port = new FakePort();
    seed(port, {
      [`${NS}.geschirrspueler`]: {
        type: "device",
        common: { name: "Geschirrspüler" },
        native: { haId: "012345678901005775", enumber: "SX87TX02CE/60" },
      },
      // Another appliance a user happened to NAME like the dishwasher's new id.
      [NEW]: { type: "device", common: { name: "Fridge" }, native: { haId: "HA-BBBB2222", enumber: "KG49NSBBF/03" } },
    });
    const sync = new ApplianceSync(port);
    await sync.migrateDeviceIds();

    expect(port.objects.get("sx87tx02ce-012345678901005775")?.common?.name).toBe("Geschirrspüler");
    expect(port.objects.get("kg49nsbbf-2222")?.common?.name).toBe("Fridge");
    expect(port.objects.has("geschirrspueler")).toBe(false);
    expect(port.objects.has("sx87tx02ce-5775")).toBe(false);
  });

  it("hands out the ids in haId order, whatever order the database lists the trees in", async () => {
    const port = new FakePort();
    seed(port, {
      [`${NS}.sx87tx02ce-60`]: {
        type: "device",
        common: { name: "Unten" },
        native: { haId: "012345678901015775", enumber: "SX87TX02CE/60" },
      },
      [`${NS}.sx87tx02ce-60-5775`]: {
        type: "device",
        common: { name: "Oben" },
        native: { haId: "012345678901005775", enumber: "SX87TX02CE/60" },
      },
    });
    const sync = new ApplianceSync(port);
    await sync.migrateDeviceIds();
    expect(port.objects.get("sx87tx02ce-5775")?.common?.name).toBe("Oben");
    expect(port.objects.get("sx87tx02ce-012345678901015775")?.common?.name).toBe("Unten");
  });

  it("finishes a journaled move whose copy was complete, and keeps the newer value", async () => {
    const port = new FakePort();
    eNumberTree(port);
    const old = port.objects.get("sx87tx02ce-60") as ioBroker.Object;
    old.native.movingTo = "sx87tx02ce-5775";
    port.primeDevices[OLD] = structuredClone(old);
    seed(port, {
      [NEW]: {
        type: "device",
        common: { name: "Geschirrspüler" },
        native: { haId: "012345678901005775", vib: "SX87TX02CE", idScheme: 3 },
      },
      [`${NEW}.settings.childLock`]: { type: "state", common: { name: "Moved" }, native: {} },
    });
    port.states.set("sx87tx02ce-5775.settings.childLock", false);
    port.stateMeta.set("sx87tx02ce-5775.settings.childLock", { ts: 2000, lc: 2000, q: 0 });
    await port.resume();
    const sync = new ApplianceSync(port);
    await sync.migrateDeviceIds();
    expect(port.objects.get("sx87tx02ce-5775.settings.childLock")?.common?.name).toBe("Moved");
    expect(port.states.get("sx87tx02ce-5775.settings.childLock")).toBe(false);
    expect(port.objects.has("sx87tx02ce-60")).toBe(false);
    // The room follows at the delete, even on the resumed run.
    expect((port.foreign.get("enum.rooms.kitchen")?.common as { members: string[] }).members).toContain(NEW);
  });

  it("finishes a journaled move first, then gives the tree the id of today's rule", async () => {
    const port = new FakePort();
    eNumberTree(port);
    // Decided in a run where another dishwasher of the model held the short id — that one is gone.
    const old = port.objects.get("sx87tx02ce-60") as ioBroker.Object;
    old.native.movingTo = "sx87tx02ce-012345678901005775";
    port.primeDevices[OLD] = structuredClone(old);
    await port.resume();
    expect(port.objects.has("sx87tx02ce-012345678901005775.settings.childLock")).toBe(true);
    const sync = new ApplianceSync(port);
    await sync.migrateDeviceIds();
    // Everything is still there, and the recording goes on in its first series.
    expect(port.states.get("sx87tx02ce-5775.settings.childLock")).toBe(true);
    expect(port.objects.get("sx87tx02ce-5775.settings.childLock")?.common?.custom).toEqual({
      "influxdb.0": { enabled: true, aliasId: `${OLD}.settings.childLock` },
    });
    expect([...port.objects.keys()].filter(id => !id.startsWith("sx87tx02ce-5775"))).toEqual([]);
  });

  it("keeps the journal and the old tree when the copy fails — the next start tries again", async () => {
    const port = new FakePort();
    eNumberTree(port);
    port.failingWrites.add("sx87tx02ce-5775.settings.childLock");
    await new ApplianceSync(port).migrateDeviceIds();
    expect(port.objects.get("sx87tx02ce-60")?.native).toMatchObject({ movingTo: NEW });
    expect(port.objects.has("sx87tx02ce-60.settings.childLock")).toBe(true);
    expect(port.logs.filter(l => l.startsWith("warn"))).toEqual([
      "warn: moving sx87tx02ce-60 to sx87tx02ce-5775 failed: the database is gone — tried again on the next start",
    ]);
    // The mark says the id is final: a tree that did not get there carries none.
    expect(port.objects.get("sx87tx02ce-5775")?.native).not.toHaveProperty("idScheme");

    port.failingWrites.clear();
    await port.resume();
    await new ApplianceSync(port).migrateDeviceIds();
    expect(port.states.get("sx87tx02ce-5775.settings.childLock")).toBe(true);
    expect(port.objects.get("sx87tx02ce-5775")?.native).toMatchObject({ idScheme: 3 });
    expect([...port.objects.keys()].filter(id => id.startsWith("sx87tx02ce-60"))).toEqual([]);
  });

  it("leaves both trees of a move alone that is still open", async () => {
    const port = new FakePort();
    eNumberTree(port);
    port.open.set("sx87tx02ce-60", "source").set("sx87tx02ce-5775", "closed");
    await new ApplianceSync(port).migrateDeviceIds();
    expect(port.moves).toEqual([]);
    expect(port.extendCalls).toEqual([]);
  });

  it("lets the tree live on under its id when a foreign object stands at the target", async () => {
    const port = new FakePort();
    eNumberTree(port);
    seed(port, { [NEW]: { type: "folder", common: { name: "Somebody else's" }, native: {} } });
    await new ApplianceSync(port).migrateDeviceIds();
    expect(port.objects.has("sx87tx02ce-60.settings.childLock")).toBe(true);
    expect(port.objects.get("sx87tx02ce-5775")?.native).toEqual({});
    expect(port.objects.get("sx87tx02ce-60")?.native).not.toHaveProperty("idScheme");
    expect(port.logs.filter(l => l.startsWith("warn"))).toHaveLength(1);
  });
});

describe("ApplianceSync priming around an unfinished move", () => {
  const HA = "012345678901005775";
  /** Both trees of an appliance whose move stopped in the middle. */
  const halfMoved = (): FakePort => {
    const port = new FakePort();
    seed(port, {
      [`${NS}.sx87tx02ce-60`]: { type: "device", common: { name: "Old" }, native: { haId: HA } },
      [`${NS}.sx87tx02ce-5775`]: { type: "device", common: { name: "New" }, native: { haId: HA } },
    });
    return port;
  };

  it("runs under the old id while the datapoints still live there", async () => {
    const port = halfMoved();
    port.open.set("sx87tx02ce-60", "source").set("sx87tx02ce-5775", "closed");
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    sync.handleStreamEvent({ event: "DISCONNECTED", id: HA, data: "{}" });
    await flush();
    expect(port.states.get("sx87tx02ce-60.info.reachable")).toBe(false);
    expect(port.states.has("sx87tx02ce-5775.info.reachable")).toBe(false);
  });

  it("makes nothing for an appliance whose datapoints are between two ids", async () => {
    const port = halfMoved();
    port.open.set("sx87tx02ce-60", "closed").set("sx87tx02ce-5775", "closed");
    appliance(port, HA, "Spüler", { vib: "SX87TX02CE", status: [], settings: [], commands: [] });
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    const before = [...port.objects.keys()];
    port.extendCalls.length = 0;
    await sync.syncAppliances();
    sync.handleStreamEvent({ event: "DISCONNECTED", id: HA, data: "{}" });
    await flush();
    // Another id for it would be a third tree of one appliance.
    expect([...port.objects.keys()].filter(id => !before.includes(id) && !id.startsWith("info"))).toEqual([]);
    expect(port.extendCalls.filter(id => id.startsWith("sx87tx02ce"))).toEqual([]);
    expect([...port.states.keys()].filter(id => id.startsWith("sx87tx02ce"))).toEqual([]);
  });
});

describe("ApplianceSync display names", () => {
  it("gives channels, the marker and the buttons translated names", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Washer", {
      type: "Washer",
      status: [],
      available: ["LaundryCare.Washer.Program.Cotton"],
      commands: [
        { key: "BSH.Common.Command.PauseProgram", name: "Programm pausieren" },
        { key: "BSH.Common.Command.AcknowledgeEvent", name: "OK" },
      ],
    });
    await sync.syncAppliances();
    // The adapter's own structure is translated; Admin renders the viewer's language.
    expect(port.objects.get("washer-1.events")?.common?.name).toMatchObject({ en: "Events", de: "Ereignisse" });
    expect(port.objects.get("washer-1.info")?.common?.name).toMatchObject({ en: "Information", de: "Informationen" });
    expect(port.objects.get("washer-1.programs")?.common?.name).toMatchObject({ en: "Programs", de: "Programme" });
    expect(port.objects.get("washer-1.info.reachable")?.common?.name).toMatchObject({
      en: "Connected to Home Connect",
    });
    expect(port.objects.get("washer-1.programs.start")?.common?.name).toMatchObject({ en: "Start selected program" });
    // Our own name wins over the cloud's single-language one, and the
    // EXPLANATION belongs to the BSH key either way.
    const pause = port.objects.get("washer-1.commands.pauseProgram");
    expect(pause?.common?.name).toMatchObject({ de: "Programm anhalten" });
    expect(pause?.common?.desc).toEqual(tName("cmdPauseProgramDesc"));
    // One the adapter does have texts for gets ours, not the terse cloud "OK".
    const ack = port.objects.get("washer-1.commands.acknowledgeEvent");
    expect(ack?.common?.name).toMatchObject({ de: "Meldung quittieren", en: "Acknowledge message" });
    expect(ack?.common?.desc).toMatchObject({ de: "Bestätigt eine Meldung am Gerät, wie der OK-Knopf dort." });
    expect(ack?.native).toMatchObject({ nameSource: "i18n" });
  });

  it("names every item itself, with an explanation, and remembers the name source", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", {
      status: [
        { key: "BSH.Common.Status.OperationState", name: "Betriebszustand", value: "x.EnumType.OperationState.Ready" },
      ],
      settings: [{ key: "BSH.Common.Setting.ChildLock", value: false }],
    });
    await sync.syncAppliances();
    const op = port.objects.get("oven-1.status.operationState");
    expect(op?.common?.name).toMatchObject({ de: "Betriebszustand", en: "Operating state" });
    expect(op?.common?.desc).toMatchObject({ de: "Betriebszustand: aus, bereit, läuft, pausiert, fertig, Störung." });
    // No name from the cloud → the adapter's own translated fallback, never the
    // bare id and never an English label in a German tree.
    expect(port.objects.get("oven-1.settings.childLock")?.common?.name).toEqual(tName("setChildLock"));
    // Where the name came from is remembered, so no later label replaces it.
    expect(op?.native).toMatchObject({ nameSource: "i18n" });
  });

  it("upgrades an older object that still carries the id as its name — once", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.oven`]: { _id: "", type: "device", common: {}, native: { haId: "HA-1" } } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.oven.settings.childLock`]: {
        _id: "",
        type: "state",
        common: { name: "childLock", type: "boolean", role: "switch", read: true, write: true, def: false },
        native: { bshKey: "BSH.Common.Setting.ChildLock" },
      } as unknown as ioBroker.Object,
    };
    for (const [fullId, obj] of Object.entries(port.primeStates)) {
      port.objects.set(fullId.slice(`${NS}.`.length), obj);
    }
    appliance(port, "HA-1", "Oven", {
      settings: [{ key: "BSH.Common.Setting.ChildLock", name: "Kindersicherung", value: false }],
      status: [],
    });
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.syncAppliances();
    const obj = port.objects.get("oven.settings.childLock");
    expect(obj?.common?.name).toMatchObject({ de: "Kindersicherung" });
    expect(obj?.common?.desc).toMatchObject({ de: "Kindersicherung: Tasten am Gerät gesperrt." });

    // The second sync finds nothing to change — no object write per sync.
    port.extendCalls.length = 0;
    await sync.syncAppliances();
    expect(port.extendCalls).not.toContain("oven.settings.childLock");
  });

  it("replaces a name typed in the object browser, and never downgrades a cloud name to a derived one", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.oven`]: { _id: "", type: "device", common: {}, native: { haId: "HA-1" } } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.oven.settings.childLock`]: {
        _id: "",
        type: "state",
        common: { name: "Mein Schloss", type: "boolean", role: "switch", read: true, write: true, def: false },
        native: { bshKey: "BSH.Common.Setting.ChildLock", nameSource: "derived" },
      } as unknown as ioBroker.Object,
      [`${NS}.oven.settings.powerState`]: {
        _id: "",
        type: "state",
        common: { name: "Betriebsart", type: "string", role: "text", read: true, write: true },
        native: { bshKey: "BSH.Common.Setting.PowerState", nameSource: "api" },
      } as unknown as ioBroker.Object,
    };
    for (const [fullId, obj] of Object.entries(port.primeStates)) {
      port.objects.set(fullId.slice(`${NS}.`.length), obj);
    }
    appliance(port, "HA-1", "Oven", {
      settings: [
        { key: "BSH.Common.Setting.ChildLock", name: "Kindersicherung", value: false },
        // This sync carries no name for powerState (a value-only shape).
        { key: "BSH.Common.Setting.PowerState", value: "x.EnumType.PowerState.On" },
      ],
      status: [],
    });
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.syncAppliances();
    // "Mein Schloss" was typed into the adapter's datapoint — the adapter's name wins.
    expect(port.objects.get("oven.settings.childLock")?.common?.name).toMatchObject({ de: "Kindersicherung" });
    // powerState has a table entry, so our own translated name wins over the
    // cloud's "Betriebsart" — one text in eleven languages instead of one.
    expect(port.objects.get("oven.settings.powerState")?.common?.name).toEqual(tName("setPowerState"));
  });

  it("keeps its own event name when the appliance sends its text over the stream", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Geschirrspüler", { status: [] });
    await sync.syncAppliances();
    const id = "geschirrspueler-1.events.saltNearlyEmpty";
    expect(port.objects.get(id)?.common?.name).toMatchObject({ de: "Salz fast leer" });
    port.extendCalls.length = 0;

    const frame = JSON.stringify({
      items: [
        {
          key: "Dishcare.Dishwasher.Event.SaltNearlyEmpty",
          name: "Salz fast leer",
          value: "BSH.Common.EnumType.EventPresentState.Present",
        },
      ],
    });
    sync.handleStreamEvent({ event: "EVENT", id: "HA-1", data: frame });
    await flush();
    // The appliance sends its own text in ONE language; ours covers eleven, so
    // ours stays (krobi 2026-09-02).
    expect(port.objects.get(id)?.common?.name).toMatchObject({ de: "Salz fast leer", en: "Salt nearly empty" });
    expect(port.states.get(id)).toBe(true);
    // The same frame again writes the value only — no object churn (#387).
    port.extendCalls.length = 0;
    sync.handleStreamEvent({ event: "EVENT", id: "HA-1", data: frame });
    await flush();
    expect(port.extendCalls).toEqual([]);
  });

  it("cleans the appliance name before it becomes the device name and the log label", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    port.getResponses.set("/api/homeappliances", {
      homeappliances: [{ haId: "HA-1", name: "Back\nofen", connected: false, type: { evil: true }, enumber: "HBG1" }],
    });
    await sync.syncAppliances();
    const device = port.objects.get("hbg1-1");
    expect(device?.common?.name).toBe("Back ofen");
    // Only strings reach native — the cloud's odd type object is not stored.
    expect((device?.native as { type?: unknown }).type).toBeUndefined();
    expect(port.logs.some(l => l.includes("\n"))).toBe(false);
  });
});

describe("ApplianceSync typed writes", () => {
  /** An oven primed with a boolean setting and a numeric option. */
  function oven(): { port: FakePort; sync: ApplianceSync } {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.oven`]: {
        _id: "",
        type: "device",
        common: {},
        native: {
          haId: "HA-1",
          settingDefs: {
            "BSH.Common.Setting.ChildLock": { constraints: { access: "readWrite" } },
            "Cooking.Oven.Setting.SetpointTemperature": { constraints: { access: "readWrite" } },
          },
        },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.oven.settings.childLock`]: {
        _id: "",
        type: "state",
        common: { type: "boolean", write: true },
        native: { bshKey: "BSH.Common.Setting.ChildLock" },
      } as unknown as ioBroker.Object,
      [`${NS}.oven.settings.setpointTemperature`]: {
        _id: "",
        type: "state",
        common: { type: "number", write: true },
        native: { bshKey: "Cooking.Oven.Setting.SetpointTemperature" },
      } as unknown as ioBroker.Object,
    };
    return { port, sync: new ApplianceSync(port) };
  }

  it("sends the typed value, not the script's text, and the appliance confirms it typed", async () => {
    const { port, sync } = oven();
    await sync.primeFromObjects();
    port.userWrite("oven.settings.childLock", "true");
    await sync.handleWrite(`${NS}.oven.settings.childLock`, "true");
    expect(port.writes[0]?.body).toEqual({ key: "BSH.Common.Setting.ChildLock", value: true });
    expect(port.acks.get("oven.settings.childLock")).toBe(false);

    port.userWrite("oven.settings.setpointTemperature", "180");
    await sync.handleWrite(`${NS}.oven.settings.setpointTemperature`, "180");
    expect(port.writes[1]?.body).toEqual({ key: "Cooking.Oven.Setting.SetpointTemperature", value: 180 });
    expect(port.acks.get("oven.settings.setpointTemperature")).toBe(false);

    // The confirmation carries the appliance's value in the datapoint's type — a
    // string in a boolean state would be a type violation the next reader trips over.
    await notify(sync, [
      { key: "BSH.Common.Setting.ChildLock", value: true },
      { key: "Cooking.Oven.Setting.SetpointTemperature", value: 180 },
    ]);
    expect(port.states.get("oven.settings.childLock")).toBe(true);
    expect(port.acks.get("oven.settings.childLock")).toBe(true);
    expect(port.states.get("oven.settings.setpointTemperature")).toBe(180);
    expect(port.acks.get("oven.settings.setpointTemperature")).toBe(true);
  });

  it("does not send a value that cannot be read as the state's type", async () => {
    const { port, sync } = oven();
    await sync.primeFromObjects();
    await sync.handleWrite(`${NS}.oven.settings.setpointTemperature`, "hot");
    // "hot" would only produce a server-side error — and an ack of nonsense.
    expect(port.writes).toEqual([]);
    expect(port.states.has("oven.settings.setpointTemperature")).toBe(false);
    expect(port.logs.some(l => l.startsWith("debug") && l.includes("is not a number"))).toBe(true);
  });
});

describe("ApplianceSync.migrateRenamedStates names", () => {
  it("gives a moved state the adapter's current label, whatever stood on the old object", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.fridge`]: {
        _id: "",
        type: "device",
        common: {},
        native: { haId: "HA-F", type: "FridgeFreezer" },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.fridge.misc.brightness`]: {
        _id: "",
        type: "state",
        common: { name: "Innenlicht", type: "number", role: "value", write: false },
        native: { bshKey: "Refrigeration.Common.Setting.Light.Internal.Brightness" },
      } as unknown as ioBroker.Object,
      [`${NS}.fridge.misc.freezerdoor`]: {
        _id: "",
        type: "state",
        common: { name: "freezerdoor", type: "string", role: "text", write: false },
        native: { bshKey: "Refrigeration.Common.Status.Door.Freezer" },
      } as unknown as ioBroker.Object,
    };
    for (const [fullId, obj] of Object.entries(port.primeStates)) {
      port.objects.set(fullId.slice(`${NS}.`.length), obj);
    }
    // A value makes this a same-shape (1:1) move — the path that copies the old metadata.
    port.states.set("fridge.misc.brightness", 70);
    const sync = new ApplianceSync(port);
    await sync.migrateRenamedStates();
    // "Innenlicht" was typed into the adapter's datapoint; the adapter owns the name —
    // and its own name reaches every language, which a hand-typed one never does.
    expect(port.objects.get("fridge.settings.lightInternalBrightness")?.common?.name).toEqual(
      tName("setLightInternalBrightness"),
    );
    // The old id as a name is replaced as well.
    expect(port.objects.get("fridge.doors.freezer")?.common?.name).toMatchObject({ en: "Freezer door open" });
    expect(port.objects.get("fridge.doors.freezer")?.common?.desc).toMatchObject({
      de: "Eigene Tür je Fach, zum Beispiel Kühlteil und Gefrierteil.",
    });
  });
});

describe("ApplianceSync gaps found by the 2026-09-02 mutation audit", () => {
  it("arms the write gate for the selected program during the sync itself", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    const base = "/api/homeappliances/HA-1";
    appliance(port, "HA-1", "Washer", { type: "Washer", status: [], available: ["P.Cotton"] });
    port.getResponses.set(`${base}/programs/selected`, { key: "P.Cotton" });
    port.getResponses.set(`${base}/programs/available/P.Cotton`, {
      options: [{ key: "LaundryCare.Washer.Option.SpinSpeed", type: "Int" }],
    });
    await sync.syncAppliances();
    // The option object exists either way (union of all programs). Only the gate
    // decides whether a write is SENT — without arming it on sync, every write
    // after a restart is silently dropped until the user changes the program.
    await sync.handleWrite(`${NS}.washer-1.options.spinSpeed`, 800);
    expect(port.writes).toHaveLength(1);
  });

  it("creates the catalog events once — a re-sync rewrites no event object", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Geschirrspüler", { status: [] });
    await sync.syncAppliances();
    port.extendCalls.length = 0;
    await sync.syncAppliances();
    // Eleven event objects per dishwasher, rewritten on every CONNECTED, is the
    // object-tree churn this generation exists to avoid (#387).
    expect(port.extendCalls.filter(id => id.includes(".events."))).toEqual([]);
  });

  it("creates no further event once the adapter stops", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Spueler", { status: [] });
    const sync = new ApplianceSync(port);
    const extend = port.extendObject.bind(port);
    port.extendObject = async (id, obj) => {
      await extend(id, obj);
      if (/\.events\./.test(id)) {
        sync.stop();
      }
    };
    await sync.syncAppliances();
    await flush();
    expect(port.stateWrites.filter(w => /\.events\./.test(w.id))).toHaveLength(1);
  });

  it("builds the program dropdown and the buttons from the cache when the list is refused", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.washer`]: {
        _id: "",
        type: "device",
        common: {},
        native: {
          haId: "HA-1",
          type: "Washer",
          enumber: "WASHER",
          programOptions: { "LaundryCare.Washer.Program.Cotton": ["spinSpeed"] },
        },
      } as unknown as ioBroker.Object,
    };
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    // A running washer: the API refuses /programs/available ("wrong operation
    // state") — the persisted cache knows the programs from an earlier run.
    port.getResponses.set("/api/homeappliances", {
      homeappliances: [{ haId: "HA-1", name: "Washer", connected: true, type: "Washer", enumber: "WASHER" }],
    });
    port.getResponses.set("/api/homeappliances/HA-1/status", { status: [] });
    port.getResponses.set("/api/homeappliances/HA-1/programs/selected", {});
    port.getResponses.set("/api/homeappliances/HA-1/programs/active", {});
    await sync.syncAppliances();
    const selected = port.objects.get("washer.programs.selectedProgram");
    expect((selected?.native as { bshValues?: string[] })?.bshValues).toEqual(["LaundryCare.Washer.Program.Cotton"]);
    expect(port.objects.has("washer.programs.start")).toBe(true);
  });
});

describe("ApplianceSync metadata refresh without deleting (shelly model)", () => {
  it("drops a program that vanished from the dropdown and from the write candidates", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Dishwasher", { status: [] });
    port.getResponses.set("/api/homeappliances/HA-1/programs/available", {
      programs: [{ key: "Dishcare.Dishwasher.Program.Eco50" }, { key: "Dishcare.Dishwasher.Program.Auto2" }],
    });
    await sync.syncAppliances();
    const id = "dishwasher-1.programs.selectedProgram";
    expect((port.objects.get(id)?.common as ioBroker.StateCommon).states).toMatchObject({
      eco50: "Eco 50 °C",
      auto2: "Auto 45-65 °C",
    });

    // A firmware update removes a program. extendObject merges key by key and
    // element by element, so without clearing first the gone program would stay
    // in the dropdown and stay resolvable on write.
    port.getResponses.set("/api/homeappliances/HA-1/programs/available", {
      programs: [{ key: "Dishcare.Dishwasher.Program.Eco50" }],
    });
    await sync.syncAppliances();

    const after = port.objects.get(id);
    expect((after?.common as ioBroker.StateCommon).states).toEqual({ "": "No program", eco50: "Eco 50 °C" });
    expect((after?.native as { bshValues: string[] }).bshValues).toEqual(["Dishcare.Dishwasher.Program.Eco50"]);
    // And still no delete anywhere on the way.
    expect(port.deleted).not.toContain(id);
  });

  it("keeps knowing the object carries a dropdown when a later answer brings none", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    const key = "Dishcare.Dishwasher.Status.ProgramPhase";
    const phase = (v: string): string => `Dishcare.Dishwasher.EnumType.ProgramPhase.${v}`;
    appliance(port, "HA-1", "Dishwasher", {
      status: [{ key, value: phase("Drying"), constraints: { allowedvalues: [phase("Drying"), phase("Cleaning")] } }],
    });
    await sync.syncAppliances();
    const id = "dishwasher-1.run.programPhase";
    expect((port.objects.get(id)?.common as ioBroker.StateCommon).states).toEqual({
      drying: "Drying",
      cleaning: "Cleaning",
    });

    // The SAME status, delivered WITHOUT its constraints — a response carries
    // the subset the appliance reports right now (decision 6), and a single
    // failed `/settings/{key}` read has the same effect. The transform then has
    // no list at all: nothing is cleared, the object keeps the list it has.
    port.getResponses.set("/api/homeappliances/HA-1/status", { status: [{ key, value: phase("Drying") }] });
    await sync.syncAppliances();
    expect((port.objects.get(id)?.common as ioBroker.StateCommon).states).toEqual({
      drying: "Drying",
      cleaning: "Cleaning",
    });

    // …and when a real list comes back SHORTER, the clearing pass must still
    // run. Remembering "this one has no list" for the round above disarmed it:
    // the short list merged OVER the stale entries and a phase the appliance no
    // longer reports stayed in the dropdown for good.
    port.getResponses.set("/api/homeappliances/HA-1/status", {
      status: [{ key, value: phase("Drying"), constraints: { allowedvalues: [phase("Drying")] } }],
    });
    await sync.syncAppliances();
    expect((port.objects.get(id)?.common as ioBroker.StateCommon).states).toEqual({ drying: "Drying" });
    expect(port.deleted).toEqual([]);
  });

  it("keeps knowing the object carries write candidates when a refresh brings none", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    const power = (v: string): string => `BSH.Common.EnumType.PowerState.${v}`;
    const setting = (access: string, values: string[]): unknown[] => [
      {
        key: "BSH.Common.Setting.PowerState",
        value: power("On"),
        constraints: { access, allowedvalues: values },
      },
    ];
    appliance(port, "HA-1", "Dishwasher", {
      status: [],
      settings: setting("readWrite", [power("On"), power("Off"), power("Standby")]),
    });
    // The changing shape travels in the list here: no single definition is
    // cached, so each sync reads the access the list declares.
    port.getResponses.delete("/api/homeappliances/HA-1/settings/BSH.Common.Setting.PowerState");
    await sync.syncAppliances();
    const id = "dishwasher-1.settings.powerState";

    // Read-only now: the transform writes no candidates, and a merge removes
    // nothing — they stand in the object untouched.
    port.getResponses.set("/api/homeappliances/HA-1/settings", {
      settings: setting("read", [power("On"), power("Off"), power("Standby")]),
    });
    await sync.syncAppliances();
    expect((port.objects.get(id)?.native as { bshValues: string[] }).bshValues).toHaveLength(3);

    // Writable again with one value gone: the clearing pass has to run, or the
    // shorter list merges over the stale one and a value the appliance no
    // longer offers stays resolvable on write.
    port.getResponses.set("/api/homeappliances/HA-1/settings", {
      settings: setting("readWrite", [power("On"), power("Off")]),
    });
    await sync.syncAppliances();
    expect((port.objects.get(id)?.native as { bshValues: string[] }).bshValues).toEqual([power("On"), power("Off")]);
  });

  it("does not forget the write candidates when only the dropdown was cleared", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    const power = (v: string): string => `BSH.Common.EnumType.PowerState.${v}`;
    const setting = (access: string, values: string[]): unknown[] => [
      {
        key: "BSH.Common.Setting.PowerState",
        value: power("On"),
        constraints: { access, allowedvalues: values },
      },
    ];
    appliance(port, "HA-1", "Dishwasher", {
      status: [],
      settings: setting("readWrite", [power("On"), power("Off"), power("Standby")]),
    });
    // The changing shape travels in the list here: no single definition is
    // cached, so each sync reads the access the list declares.
    port.getResponses.delete("/api/homeappliances/HA-1/settings/BSH.Common.Setting.PowerState");
    await sync.syncAppliances();
    const id = "dishwasher-1.settings.powerState";
    expect((port.objects.get(id)?.native as { bshValues: string[] }).bshValues).toHaveLength(3);

    // The setting turns read-only: the dropdown is replaced (cleared first),
    // the write candidates are simply not written — nothing removed them, they
    // stand in the object. The second write fails, so the refresh is not done.
    port.getResponses.set("/api/homeappliances/HA-1/settings", {
      settings: setting("read", [power("On"), power("Off"), power("Standby")]),
    });
    const real = port.extendObject.bind(port);
    port.extendObject = (oid: string, obj: ioBroker.PartialObject): Promise<unknown> => {
      const common = (obj as { common?: Record<string, unknown> }).common;
      if (oid === id && common?.states !== null && common?.type !== undefined) {
        return Promise.reject(new Error("objects db down"));
      }
      return real(oid, obj);
    };
    await sync.syncAppliances();
    port.extendObject = real;

    // Writable again, and the appliance dropped one value. Recording "no write
    // candidates" for the failed round above disarmed the clearing pass: the
    // shorter list merged over the stale one and left a value the appliance no
    // longer offers resolvable on write.
    port.getResponses.set("/api/homeappliances/HA-1/settings", {
      settings: setting("readWrite", [power("On"), power("Off")]),
    });
    await sync.syncAppliances();
    expect((port.objects.get(id)?.native as { bshValues: string[] }).bshValues).toEqual([power("On"), power("Off")]);
  });

  it("never deletes a state object to change its metadata", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", {
      status: [],
      settings: [{ key: "BSH.Common.Setting.ChildLock", value: false, constraints: { access: "readWrite" } }],
    });
    // The changing shape travels in the list here: no single definition is cached.
    port.getResponses.delete("/api/homeappliances/HA-1/settings/BSH.Common.Setting.ChildLock");
    await sync.syncAppliances();
    expect(port.objects.get("oven-1.settings.childLock")?.common).toMatchObject({ write: true });
    // A later sync brings a changed shape (the API now marks it read-only).
    port.getResponses.set("/api/homeappliances/HA-1/settings", {
      settings: [{ key: "BSH.Common.Setting.ChildLock", value: false, constraints: { access: "read" } }],
    });
    await sync.syncAppliances();
    expect(port.objects.get("oven-1.settings.childLock")?.common).toMatchObject({ write: false });
    // Deleting and re-creating loses everything the object carries and leaves a
    // window in which it does not exist — the adapter merges instead.
    expect(port.deleted).toEqual([]);
  });
});

describe("ApplianceSync upgrade of a tree an older version left behind", () => {
  /**
   * The datapoints exactly as v1.13.0 wrote them, in both stores: the bare id as
   * name, no desc, no name source — and the user's recording configuration on
   * them, which no repair is allowed to touch.
   *
   * @param port the fake adapter port to seed
   */
  function legacyTree(port: FakePort): void {
    const custom = { "influxdb.0": { enabled: true } };
    const device = {
      _id: "",
      type: "device",
      common: { name: "Waschtrockner" },
      native: { haId: "HA-W", type: "WasherDryer", programOptions: { "P.A": ["one"] } },
    } as unknown as ioBroker.Object;
    port.primeDevices = { [`${NS}.washer`]: device };
    port.objects.set("washer", device);
    const states: Record<string, ioBroker.Object> = {
      // A catalog event: created upfront, never part of a REST answer.
      [`${NS}.washer.events.programFinished`]: {
        _id: "",
        type: "state",
        common: { name: "programFinished", type: "boolean", role: "indicator.alarm", read: true, write: false, custom },
        native: { bshKey: "BSH.Common.Event.ProgramFinished" },
      } as unknown as ioBroker.Object,
      // An option of a program that is not selected — the appliance does not
      // report it, so no sync ever passes by it again.
      [`${NS}.washer.options.spinSpeed`]: {
        _id: "",
        type: "state",
        common: { name: "spinSpeed", type: "string", role: "text", read: true, write: false, custom },
        native: { bshKey: "LaundryCare.Washer.Option.SpinSpeed" },
      } as unknown as ioBroker.Object,
      // An option the cloud had already named back then.
      [`${NS}.washer.options.intensivePlus`]: {
        _id: "",
        type: "state",
        common: { name: "Intensiv Plus", type: "boolean", role: "switch", read: true, write: true },
        native: { bshKey: "LaundryCare.Washer.Option.IntensivePlus" },
      } as unknown as ioBroker.Object,
      // The online marker: the adapter's own datapoint, without a BSH key.
      [`${NS}.washer.info.reachable`]: {
        _id: "",
        type: "state",
        common: { name: "reachable", type: "boolean", role: "indicator.reachable", read: true, write: false },
        native: {},
      } as unknown as ioBroker.Object,
    };
    port.primeStates = states;
    for (const [full, obj] of Object.entries(states)) {
      port.objects.set(full.slice(`${NS}.`.length), obj);
    }
    const channels: Record<string, ioBroker.Object> = {
      // The instance's own channels from the manifest stand FIRST, as they do in
      // the database: a repair that does not skip them stumbles over them before
      // it ever reaches the appliance's channels.
      [`${NS}.auth`]: {
        _id: "",
        type: "channel",
        common: { name: "Auth Information" },
        native: {},
      } as unknown as ioBroker.Object,
      [`${NS}.washer.events`]: {
        _id: "",
        type: "channel",
        common: { name: "events" },
        native: {},
      } as unknown as ioBroker.Object,
      [`${NS}.washer.options`]: {
        _id: "",
        type: "channel",
        common: { name: "options" },
        native: {},
      } as unknown as ioBroker.Object,
      // The instance's own channel from the manifest — must stay untouched.
      [`${NS}.info`]: {
        _id: "",
        type: "channel",
        common: { name: "Information" },
        native: {},
      } as unknown as ioBroker.Object,
    };
    port.primeChannels = channels;
    for (const [full, obj] of Object.entries(channels)) {
      port.objects.set(full.slice(`${NS}.`.length), obj);
    }
  }

  it("gives every stale datapoint a readable name and explanation, without a cloud request", async () => {
    const port = new FakePort();
    legacyTree(port);
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();

    expect(port.getCalls).toEqual([]);
    expect(port.objects.get("washer.events.programFinished")?.common).toMatchObject({
      name: { de: "Programm beendet", en: "Program finished" },
      desc: { de: "Das laufende Programm ist fertig." },
    });
    // An option the cloud never named (the appliance was off when the tree was
    // built): the adapter's own translated name, not an English auto-label,
    // and its own explanation next to it.
    expect(port.objects.get("washer.options.spinSpeed")?.common).toMatchObject({
      name: { de: "Schleuderdrehzahl", en: "Spin speed" },
    });
    expect(port.objects.get("washer.options.spinSpeed")?.common?.desc).toMatchObject({
      en: "How fast the drum spins at the end — faster leaves the laundry drier.",
    });
    expect(port.objects.get("washer.events.programFinished")?.native).toMatchObject({ nameSource: "i18n" });
  });

  it("replaces a legacy cloud label with our own, and keeps the explanation", async () => {
    const port = new FakePort();
    legacyTree(port);
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();

    const obj = port.objects.get("washer.options.intensivePlus");
    // The old tree carried the cloud's single-language text; ours reaches eleven.
    expect(obj?.common?.name).toEqual(tName("optIntensivePlus"));
    expect(obj?.common?.desc).toMatchObject({ en: "Washes longer and harder for heavily soiled laundry." });
    expect(obj?.native).toMatchObject({ nameSource: "i18n" });
  });

  it("still never downgrades a cloud name to a derived one, where we have no text", async () => {
    // The rule from decision 12 is unchanged for every key the text table does
    // NOT cover: there the cloud's name is the best there is, and the English
    // label `humanizeId` derives must not push it out.
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.washer`]: {
        _id: `${NS}.washer`,
        type: "device",
        common: { name: "Washer" },
        native: { haId: "HA-W", type: "Washer", enumber: "washer" },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.washer.status.someKeyNoSourceDocuments`]: {
        _id: `${NS}.washer.status.someKeyNoSourceDocuments`,
        type: "state",
        common: { name: "Trommelauswuchtung", type: "string", role: "text", read: true, write: false },
        native: { bshKey: "LaundryCare.Washer.Status.SomeKeyNoSourceDocuments", nameSource: "api" },
      } as unknown as ioBroker.Object,
    };
    await new ApplianceSync(port).primeFromObjects();
    // Untouched: the label repair wrote nothing at all, so the cloud name and its
    // "api" stamp stand exactly as they were.
    expect(port.extendCalls).not.toContain("washer.status.someKeyNoSourceDocuments");
  });

  it("keeps the cloud's name of a datapoint written before the names had a source, and marks it", async () => {
    const port = new FakePort();
    const id = "washer.status.someKeyNoSourceDocuments";
    seed(port, {
      [`${NS}.washer`]: {
        type: "device",
        common: { name: "Washer" },
        native: { haId: "HA-W", type: "Washer", enumber: "washer" },
      },
      [`${NS}.${id}`]: {
        type: "state",
        common: { name: "Trommelauswuchtung", type: "string", role: "text", read: true, write: false },
        native: { bshKey: "LaundryCare.Washer.Status.SomeKeyNoSourceDocuments" },
      },
    });
    await new ApplianceSync(port).primeFromObjects();
    expect(port.objects.get(id)?.common?.name).toBe("Trommelauswuchtung");
    expect(port.objects.get(id)?.native).toMatchObject({ nameSource: "api" });
  });

  it("replaces a label derived from the id once the catalog learns the key", async () => {
    // Measured on a live tree (2026-09-12): a dishwasher reports
    // `BSH.Common.Status.Program.All.Count.Started`, no cloud source documents it,
    // and a status never carries a name over REST — so the datapoint wore the
    // English label `humanizeId` derives, in every language. A derived name is
    // silent by design: no static gate sees it, only the real tree does.
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.dishwasher`]: {
        _id: `${NS}.dishwasher`,
        type: "device",
        common: { name: "Geschirrspüler" },
        native: { haId: "HA-D", type: "Dishwasher", enumber: "dishwasher" },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.dishwasher.counters.programAllCountStarted`]: {
        _id: `${NS}.dishwasher.counters.programAllCountStarted`,
        type: "state",
        common: {
          name: "Program all count started",
          type: "number",
          role: "value",
          read: true,
          write: false,
          custom: { "influxdb.0": { enabled: true } },
        },
        native: { bshKey: "BSH.Common.Status.Program.All.Count.Started", nameSource: "derived" },
      } as unknown as ioBroker.Object,
    };
    for (const [full, obj] of Object.entries(port.primeStates)) {
      port.objects.set(full.slice(`${NS}.`.length), obj);
    }
    await new ApplianceSync(port).primeFromObjects();

    const obj = port.objects.get("dishwasher.counters.programAllCountStarted");
    // The catalog entry wins over the derived string — in all eleven languages,
    // with the explanation next to it and the recording configuration untouched.
    expect(obj?.common?.name).toEqual(tName("stProgramAllCountStarted"));
    expect(obj?.common?.desc).toMatchObject({ de: expect.stringContaining("Programme") });
    expect(obj?.native).toMatchObject({ nameSource: "i18n" });
    expect(obj?.common).toMatchObject({ custom: { "influxdb.0": { enabled: true } } });
    // Repairing a label is a merge, never a delete — and it costs no request.
    expect(port.deleted).toEqual([]);
    expect(port.getCalls).toEqual([]);
  });

  it("keeps the user's recording configuration through the repair", async () => {
    const port = new FakePort();
    legacyTree(port);
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();

    expect(port.objects.get("washer.events.programFinished")?.common).toMatchObject({
      custom: { "influxdb.0": { enabled: true } },
    });
    expect(port.objects.get("washer.options.spinSpeed")?.common).toMatchObject({
      custom: { "influxdb.0": { enabled: true } },
    });
    expect(port.deleted).toEqual([]);
  });

  it("names the appliance channels and leaves the instance's own alone", async () => {
    const port = new FakePort();
    legacyTree(port);
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();

    expect((port.objects.get("washer.events")?.common as { name: Record<string, string> }).name.en).toBe("Events");
    expect((port.objects.get("washer.options")?.common as { name: Record<string, string> }).name.en).toBe(
      "Program options",
    );
    expect(port.objects.get("info")?.common).toMatchObject({ name: "Information" });
    expect(port.objects.get("auth")?.common).toMatchObject({ name: "Auth Information" });
    // Only the two appliance channels were written at all.
    expect(port.extendCalls.filter(id => id.endsWith("events") || id.endsWith("options"))).toEqual([
      "washer.events",
      "washer.options",
    ]);
  });

  it("names an event datapoint that has no technical key stored on it either", async () => {
    const port = new FakePort();
    legacyTree(port);
    // A version old enough that it did not even remember the BSH key: the label
    // repair has nothing to go by, the type catalog is the only source left.
    const stale = {
      _id: "",
      type: "state",
      common: { name: "programAborted", type: "boolean", role: "indicator.alarm", read: true, write: false },
      native: {},
    } as unknown as ioBroker.Object;
    port.primeStates[`${NS}.washer.events.programAborted`] = stale;
    port.objects.set("washer.events.programAborted", stale);
    appliance(port, "HA-W", "Waschtrockner", { type: "WasherDryer", connected: true });
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.syncAppliances();

    expect(port.objects.get("washer.events.programAborted")?.common).toMatchObject({
      name: { de: "Programm abgebrochen" },
      desc: { de: "Das Programm wurde vorzeitig beendet." },
    });
  });

  it('does not freeze an already translated name as a cloud name ("api")', async () => {
    const port = new FakePort();
    legacyTree(port);
    // Carries OUR translated name with a stamp from an older version.
    const stamped = {
      _id: "",
      type: "state",
      common: {
        name: { de: "Schleuderdrehzahl", en: "Spin speed" },
        type: "string",
        role: "text",
        read: true,
        write: false,
      },
      native: { bshKey: "LaundryCare.Washer.Option.SpinSpeed", nameSource: "derived" },
    } as unknown as ioBroker.Object;
    port.primeStates[`${NS}.washer.options.spinSpeed`] = stamped;
    port.objects.set("washer.options.spinSpeed", stamped);
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();

    // Without the "already stamped" branch the pre-1.15 path runs again: it reads
    // the translated name as one the cloud once delivered and freezes it as "api",
    // so no later name of ours could ever replace it.
    expect(port.objects.get("washer.options.spinSpeed")?.native).toMatchObject({ nameSource: "i18n" });
  });

  it("removes a technical description an older version left behind", async () => {
    const port = new FakePort();
    legacyTree(port);
    // v1.14.0 wrote the manufacturer's key into desc; for an option the adapter
    // does not know, nothing at all may stand there — an invented sentence would
    // be worse than none.
    const stale = {
      _id: "",
      type: "state",
      common: {
        name: "Sensitive",
        type: "string",
        role: "text",
        read: true,
        write: false,
        desc: "LaundryCare.Washer.Option.Sensitive",
      },
      native: { bshKey: "LaundryCare.Washer.Option.Sensitive", nameSource: "api" },
    } as unknown as ioBroker.Object;
    port.primeStates[`${NS}.washer.options.sensitive`] = stale;
    port.objects.set("washer.options.sensitive", stale);
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();

    const obj = port.objects.get("washer.options.sensitive");
    expect(obj?.common?.desc ?? undefined).toBeUndefined();
    // The cloud name stays — only the key goes.
    expect(obj?.common?.name).toBe("Sensitive");
  });

  it("replaces a technical description with the adapter's explanation", async () => {
    const port = new FakePort();
    legacyTree(port);
    const stale = {
      _id: "",
      type: "state",
      common: {
        name: "Betriebszustand",
        type: "string",
        role: "text",
        read: true,
        write: false,
        desc: "BSH.Common.Status.OperationState",
      },
      native: { bshKey: "BSH.Common.Status.OperationState", nameSource: "api" },
    } as unknown as ioBroker.Object;
    port.primeStates[`${NS}.washer.status.operationState`] = stale;
    port.objects.set("washer.status.operationState", stale);
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();

    const obj = port.objects.get("washer.status.operationState");
    expect(obj?.common?.desc).toMatchObject({
      de: "Betriebszustand: aus, bereit, läuft, pausiert, fertig, Störung.",
    });
    expect(obj?.common?.name).toEqual(tName("stOperationState"));
  });

  it("puts its own event name over one the cloud left on an older tree", async () => {
    const port = new FakePort();
    legacyTree(port);
    const stale = {
      _id: "",
      type: "state",
      common: { name: "Programm beendet!", type: "boolean", role: "indicator.alarm", read: true, write: false },
      native: { bshKey: "BSH.Common.Event.ProgramFinished" },
    } as unknown as ioBroker.Object;
    port.primeStates[`${NS}.washer.events.programFinished`] = stale;
    port.objects.set("washer.events.programFinished", stale);
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();

    // Ours covers eleven languages, the old cloud text only one.
    expect(port.objects.get("washer.events.programFinished")?.common?.name).toMatchObject({
      de: "Programm beendet",
      en: "Program finished",
    });
  });

  it("names the online marker, which carries no technical key of its own", async () => {
    const port = new FakePort();
    legacyTree(port);
    appliance(port, "HA-W", "Waschtrockner", { type: "WasherDryer", connected: true });
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.syncAppliances();

    const common = port.objects.get("washer.info.reachable")?.common as {
      name: Record<string, string>;
      desc: Record<string, string>;
    };
    expect(common.name.en).toBe("Connected to Home Connect");
    expect(common.desc.de).toBe("Falsch, wenn das Gerät aus oder vom Netz getrennt ist.");
    expect(port.states.get("washer.info.reachable")).toBe(true);
  });

  it("repairs once and stays quiet on the next start", async () => {
    const port = new FakePort();
    legacyTree(port);
    await new ApplianceSync(port).primeFromObjects();
    // Second start on the now repaired tree: the objects are the primed ones.
    port.primeStates = Object.fromEntries(
      Object.keys(port.primeStates).map(id => [id, port.objects.get(id.slice(`${NS}.`.length)) as ioBroker.Object]),
    );
    // A channel view lists channels only: the events channel turned into a folder on the first start.
    port.primeChannels = Object.fromEntries(
      Object.keys(port.primeChannels)
        .map(id => [id, port.objects.get(id.slice(`${NS}.`.length)) as ioBroker.Object] as const)
        .filter(([, obj]) => obj.type === "channel"),
    );
    port.extendCalls.length = 0;
    await new ApplianceSync(port).primeFromObjects();
    expect(port.extendCalls).toEqual([]);
  });
});

describe("ApplianceSync findings of the 2026-09-04 audit", () => {
  /**
   * One appliance whose tree carries the datapoints a BSH key EXPANDS into:
   * a door status becomes `doorOpen` + `doorLocked`, the operation state
   * additionally feeds `programRunning`. All three store the key of the source
   * item, so a repair that assumes one key = one datapoint mislabels them.
   *
   * @param port the fake adapter port to seed
   * @param opts what the fixture should look like
   * @param opts.type the appliance type stored in the device native ("" = none yet)
   * @param opts.damaged seed the WRONG labels the previous version wrote
   */
  function expandedTree(port: FakePort, opts: { type?: string; damaged?: boolean } = {}): void {
    const type = opts.type ?? "WasherDryer";
    const device = {
      _id: "",
      type: "device",
      common: { name: "Waschtrockner" },
      native: { haId: "HA-W", ...(type ? { type } : {}), enumber: "washer" },
    } as unknown as ioBroker.Object;
    port.primeDevices = { [`${NS}.washer`]: device };
    port.objects.set("washer", device);
    const state = (id: string, common: Record<string, unknown>, bshKey: string): ioBroker.Object =>
      ({
        _id: "",
        type: "state",
        common: { type: "boolean", role: "indicator", read: true, write: false, ...common },
        native: { bshKey, nameSource: opts.damaged ? "derived" : "i18n" },
      }) as unknown as ioBroker.Object;
    // Damaged = what the label repair wrote before this fix: the name of the
    // SOURCE item on every expanded datapoint, and no explanation left.
    const states: Record<string, ioBroker.Object> = {
      [`${NS}.washer.doors.door`]: state(
        "doorOpen",
        opts.damaged ? { name: "Door state" } : { name: tName("doorOpen"), desc: tName("doorOpenDesc") },
        "BSH.Common.Status.DoorState",
      ),
      [`${NS}.washer.doors.doorLocked`]: state(
        "doorLocked",
        opts.damaged ? { name: "Door state" } : { name: tName("doorLocked"), desc: tName("doorLockedDesc") },
        "BSH.Common.Status.DoorState",
      ),
      [`${NS}.washer.status.programRunning`]: state(
        "programRunning",
        opts.damaged
          ? { name: "Operation state" }
          : { name: tName("programRunning"), desc: tName("programRunningDesc") },
        "BSH.Common.Status.OperationState",
      ),
      [`${NS}.washer.status.operationState`]: {
        _id: "",
        type: "state",
        common: { name: "Betriebszustand", desc: tName("operationStateDesc"), type: "string", role: "text" },
        native: { bshKey: "BSH.Common.Status.OperationState", nameSource: "api" },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = states;
    for (const [full, obj] of Object.entries(states)) {
      port.objects.set(full.slice(`${NS}.`.length), obj);
    }
  }

  /**
   * The English rendering of a name/desc, whichever form it is stored in.
   *
   * @param value a plain string or a translation object
   * @returns the English text
   */
  function en(value: unknown): unknown {
    return value !== null && typeof value === "object" ? (value as Record<string, string>).en : value;
  }

  it("keeps every expanded datapoint's own name — one BSH key, several datapoints", async () => {
    const port = new FakePort();
    expandedTree(port);
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();

    // Going through the 1:1 transform gave all three the source item's label:
    // doorOpen AND doorLocked both became "Door state", programRunning became
    // "Operation state" — and their explanations were removed as unexplainable.
    expect(en(port.objects.get("washer.doors.door")?.common?.name)).toBe("Door open");
    expect(en(port.objects.get("washer.doors.doorLocked")?.common?.name)).toBe("Door locked");
    expect(en(port.objects.get("washer.status.programRunning")?.common?.name)).toBe("Program running");
    expect(en(port.objects.get("washer.doors.door")?.common?.desc)).toBe("True while the door stands open.");
    // operationState carried the cloud's single-language "Betriebszustand"; our
    // own text replaces it ONCE — every key we have a name for reaches all eleven
    // languages, and the cloud answers the same key differently per appliance.
    expect(port.objects.get("washer.status.operationState")?.common?.name).toEqual(tName("stOperationState"));
    // The second write is its list: the old tree stored the enum without one, and the catalogue knows it.
    expect(port.extendCalls).toEqual(["washer.status.operationState", "washer.status.operationState"]);
    expect((port.objects.get("washer.status.operationState")?.common as ioBroker.StateCommon).states).toMatchObject({
      run: "Running",
    });

    // And it really is once. A RESTART primes from the repaired objects, so there
    // must be nothing left to write — otherwise every start would rewrite every
    // datapoint that has a table entry.
    const restarted = new FakePort();
    restarted.primeDevices = { [`${NS}.washer`]: port.objects.get("washer") as ioBroker.Object };
    restarted.primeChannels = { [`${NS}.washer.status`]: port.objects.get("washer.status") as ioBroker.Object };
    restarted.primeStates = Object.fromEntries(
      [...port.objects.entries()]
        .filter(([id, o]) => id.startsWith("washer.status.") && o.type === "state")
        .map(([id, o]) => [`${NS}.${id}`, { ...o, _id: `${NS}.${id}` } as ioBroker.Object]),
    );
    await new ApplianceSync(restarted).primeFromObjects();
    expect(restarted.extendCalls).toEqual([]);
  });

  it("heals a tree the previous version mislabelled — once", async () => {
    const port = new FakePort();
    expandedTree(port, { damaged: true });
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();

    expect(en(port.objects.get("washer.doors.door")?.common?.name)).toBe("Door open");
    expect(en(port.objects.get("washer.doors.doorLocked")?.common?.name)).toBe("Door locked");
    expect(en(port.objects.get("washer.status.programRunning")?.common?.name)).toBe("Program running");
    expect(en(port.objects.get("washer.status.programRunning")?.common?.desc)).toBe(
      "Derived from the operation state, for scripts and visualisation.",
    );
    expect(port.objects.get("washer.doors.door")?.native).toMatchObject({ nameSource: "i18n" });
    const repairs = port.extendCalls.length;
    expect(repairs).toBeGreaterThan(0);

    // Second start on the repaired tree: the objects are the primed ones, and
    // not a single object write is left — the repair is memory-guarded, so an
    // installation does not rewrite the same labels on every start.
    port.primeStates = Object.fromEntries(
      Object.keys(port.primeStates).map(id => [id, port.objects.get(id.slice(`${NS}.`.length)) as ioBroker.Object]),
    );
    port.extendCalls.length = 0;
    await new ApplianceSync(port).primeFromObjects();
    expect(port.extendCalls).toEqual([]);
  });

  it("leaves a datapoint alone when the device does not know its appliance type yet", async () => {
    const port = new FakePort();
    // No type in the device native (an early tree whose appliance has been
    // offline since): without it the adapter cannot know the door locks, so
    // doorLocked is not among the expanded states and must not be relabelled
    // with the source item's name.
    expandedTree(port, { type: "", damaged: true });
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();

    expect(port.objects.get("washer.doors.doorLocked")?.common?.name).toBe("Door state");
    expect(port.extendCalls).not.toContain("washer.doors.doorLocked");
    // The door itself and programRunning need no type — they are repaired.
    expect(en(port.objects.get("washer.doors.door")?.common?.name)).toBe("Door open");
    expect(en(port.objects.get("washer.status.programRunning")?.common?.name)).toBe("Program running");
  });

  it("does not remember a metadata refresh that failed halfway", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "FridgeFreezer", {
      settings: [
        {
          key: "Refrigeration.Common.Setting.Door.AssistantTriggerFridge",
          name: "Door assistant",
          value: "Refrigeration.Common.EnumType.Door.AssistantTrigger.Push",
          constraints: {
            access: "readWrite",
            allowedvalues: [
              "Refrigeration.Common.EnumType.Door.AssistantTrigger.Push",
              "Refrigeration.Common.EnumType.Door.AssistantTrigger.Pull",
            ],
          },
        },
      ],
      status: [],
    });
    // The changing shape travels in the list here: no single definition is cached.
    port.getResponses.delete(
      "/api/homeappliances/HA-1/settings/Refrigeration.Common.Setting.Door.AssistantTriggerFridge",
    );
    await sync.syncAppliances();

    // A wider set of allowed values arrives → the refresh clears the two
    // merge-proof fields and writes them back. Let the WRITE-BACK fail.
    port.getResponses.set("/api/homeappliances/HA-1/settings", {
      settings: [
        {
          key: "Refrigeration.Common.Setting.Door.AssistantTriggerFridge",
          name: "Door assistant",
          value: "Refrigeration.Common.EnumType.Door.AssistantTrigger.Push",
          constraints: {
            access: "readWrite",
            allowedvalues: [
              "Refrigeration.Common.EnumType.Door.AssistantTrigger.Push",
              "Refrigeration.Common.EnumType.Door.AssistantTrigger.Pull",
              "Refrigeration.Common.EnumType.Door.AssistantTrigger.PushPull",
            ],
          },
        },
      ],
    });
    const real = port.extendObject.bind(port);
    port.extendObject = (id: string, obj: ioBroker.PartialObject): Promise<unknown> => {
      const common = (obj as { common?: Record<string, unknown> }).common;
      if (
        id === "fridgefreezer-1.settings.doorAssistantTriggerFridge" &&
        common?.states !== null &&
        common?.type !== undefined
      ) {
        return Promise.reject(new Error("objects db down"));
      }
      return real(id, obj);
    };
    await sync.syncAppliances();

    // Halfway: the selection list and the write candidates are gone.
    expect(
      (port.objects.get("fridgefreezer-1.settings.doorAssistantTriggerFridge")?.common as ioBroker.StateCommon).states,
    ).toBeNull();

    // The next sync of the SAME run must put them back — remembering the new
    // signature for a failed refresh left the datapoint unusable until a restart.
    port.extendObject = real;
    await sync.syncAppliances();
    expect(
      (port.objects.get("fridgefreezer-1.settings.doorAssistantTriggerFridge")?.common as ioBroker.StateCommon).states,
    ).toMatchObject({
      push: "Push",
      pull: "Pull",
      pushpull: "Push and pull",
    });
    expect(
      (port.objects.get("fridgefreezer-1.settings.doorAssistantTriggerFridge")?.native as { bshValues: string[] })
        .bshValues,
    ).toContain("Refrigeration.Common.EnumType.Door.AssistantTrigger.PushPull");
  });

  it("does not remember a failed refresh of an option definition either", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Dishwasher", { status: [], available: ["Dishcare.Dishwasher.Program.Eco50"] });
    const definition = (values: string[]): unknown => ({
      key: "Dishcare.Dishwasher.Program.Eco50",
      options: [
        {
          key: "Dishcare.Dishwasher.Option.IntensivZone",
          name: "Intensive zone",
          type: "Dishcare.Dishwasher.EnumType.IntensivZone",
          constraints: { allowedvalues: values },
        },
      ],
    });
    port.getResponses.set(
      "/api/homeappliances/HA-1/programs/available/Dishcare.Dishwasher.Program.Eco50",
      definition(["Dishcare.Dishwasher.EnumType.IntensivZone.Off"]),
    );
    await sync.syncAppliances();
    const id = "dishwasher-1.options.intensivZone";
    expect((port.objects.get(id)?.common as ioBroker.StateCommon).states).toMatchObject({ off: "Off" });

    // A newer definition generation brings a second allowed value; let the
    // write-back of the two merge-proof fields fail.
    port.getResponses.set(
      "/api/homeappliances/HA-1/programs/available/Dishcare.Dishwasher.Program.Eco50",
      definition(["Dishcare.Dishwasher.EnumType.IntensivZone.Off", "Dishcare.Dishwasher.EnumType.IntensivZone.On"]),
    );
    const device = port.objects.get("dishwasher-1") as { native?: Record<string, unknown> };
    device.native = { ...device.native, programOptions: {} };
    port.primeDevices = { [`${NS}.dishwasher-1`]: device as unknown as ioBroker.Object };
    const real = port.extendObject.bind(port);
    port.extendObject = (oid: string, obj: ioBroker.PartialObject): Promise<unknown> => {
      const common = (obj as { common?: Record<string, unknown> }).common;
      if (oid === id && common?.states !== null && common?.type !== undefined) {
        return Promise.reject(new Error("objects db down"));
      }
      return real(oid, obj);
    };
    await sync.primeFromObjects();
    await sync.syncAppliances();
    expect((port.objects.get(id)?.common as ioBroker.StateCommon).states).toBeNull();

    // The next sync must put the selection list back instead of treating the
    // half-done refresh as the current state.
    port.extendObject = real;
    device.native = { ...device.native, programOptions: {} };
    port.primeDevices = { [`${NS}.dishwasher-1`]: device as unknown as ioBroker.Object };
    await sync.primeFromObjects();
    await sync.syncAppliances();
    expect((port.objects.get(id)?.common as ioBroker.StateCommon).states).toMatchObject({ off: "Off", on: "On" });
  });

  it("keeps every tree when the account answers with no appliance at all", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { status: [] });
    appliance(port, "HA-2", "Dishwasher", { status: [] });
    await sync.syncAppliances();

    // HTTP 200 with an empty list takes the same path as "an appliance was
    // removed" — but a token that lost its appliance scope, an account move or a
    // cloud hiccup look exactly like this, and it would delete everything at once.
    port.getResponses.set("/api/homeappliances", { homeappliances: [] });
    await sync.syncAppliances();

    expect(port.objects.has("oven-1")).toBe(true);
    expect(port.objects.has("dishwasher-2")).toBe(true);
    expect(port.logs.some(l => l.startsWith("warn") && l.includes("no appliances at all"))).toBe(true);
  });
});

describe("ApplianceSync findings of the 2026-09-07 audit", () => {
  /**
   * Set up one dishwasher with two programs that each declare a DIFFERENT option,
   * program A selected in the cloud.
   *
   * @param port the fake adapter port to prime
   */
  function twoProgramDishwasher(port: FakePort): { haId: string; deviceId: string; a: string; b: string } {
    const haId = "HA-1";
    const base = `/api/homeappliances/${haId}`;
    const a = "Dishcare.Dishwasher.Program.Eco50";
    const b = "Dishcare.Dishwasher.Program.Intensiv70";
    port.getResponses.set("/api/homeappliances", {
      homeappliances: [{ haId, name: "Geschirrspüler", connected: true, type: "Dishwasher", enumber: "SX87/60" }],
    });
    port.getResponses.set(`${base}/status`, { status: [] });
    port.getResponses.set(`${base}/settings`, { settings: [] });
    port.getResponses.set(`${base}/commands`, { commands: [] });
    port.getResponses.set(`${base}/programs/available`, { programs: [{ key: a }, { key: b }] });
    port.getResponses.set(`${base}/programs/available/${encodeURIComponent(a)}`, {
      key: a,
      options: [
        { key: "BSH.Common.Option.StartInRelative", type: "Int", unit: "seconds", constraints: { min: 0, max: 86400 } },
      ],
    });
    port.getResponses.set(`${base}/programs/available/${encodeURIComponent(b)}`, {
      key: b,
      options: [{ key: "Dishcare.Dishwasher.Option.IntensivZone", type: "Boolean", constraints: {} }],
    });
    port.getResponses.set(`${base}/programs/selected`, { key: a, options: [] });
    port.getResponses.set(`${base}/programs/active`, {});
    return { haId, deviceId: "sx87-1", a, b };
  }

  it("re-arms the option gate for a program selected AT THE APPLIANCE", async () => {
    const port = new FakePort();
    const { deviceId, b } = twoProgramDishwasher(port);
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();

    // The user turns the knob on the machine: the selection arrives over the
    // stream, which carries the FULL program key.
    sync.handleStreamEvent({
      event: "NOTIFY",
      data: JSON.stringify({ haId: "HA-1", items: [{ key: "BSH.Common.Root.SelectedProgram", value: b }] }),
      id: undefined,
    });
    await flush();
    expect(port.states.get(`${deviceId}.programs.selectedProgram`)).toBe("intensiv70");

    // The gate must now belong to program B: its own option is writable …
    port.writes.length = 0;
    port.userWrite(`${deviceId}.options.intensivZone`, true);
    await sync.handleWrite(`${NS}.${deviceId}.options.intensivZone`, true);
    expect(port.writes.map(w => w.path)).toEqual([
      "/api/homeappliances/HA-1/programs/selected/options/Dishcare.Dishwasher.Option.IntensivZone",
    ]);

    // … and a start carries B's options, not the ones of the program that was
    // selected before (the appliance rejects those, and the retry-with-defaults
    // silently drops whatever the user had configured).
    port.writes.length = 0;
    await sync.handleWrite(`${NS}.${deviceId}.programs.start`, true);
    const start = port.writes.at(-1);
    expect(start?.body?.key).toBe(b);
    expect((start?.body?.options ?? []).map(o => o.key)).toEqual(["Dishcare.Dishwasher.Option.IntensivZone"]);
  });

  it("reads a program chosen at the appliance from the offered list, without writing it into the list again", async () => {
    const port = new FakePort();
    const { deviceId, b } = twoProgramDishwasher(port);
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    port.extendCalls.length = 0;

    // The stream carries the selection without a list — the program is in the offered one all the same.
    sync.handleStreamEvent({
      event: "NOTIFY",
      data: JSON.stringify({ haId: "HA-1", items: [{ key: "BSH.Common.Root.SelectedProgram", value: b }] }),
      id: undefined,
    });
    await flush();
    expect(port.states.get(`${deviceId}.programs.selectedProgram`)).toBe("intensiv70");
    expect(port.extendCalls.filter(id => id === `${deviceId}.programs.selectedProgram`)).toEqual([]);
    expect(port.logs.filter(l => l.includes("to its list of values"))).toEqual([]);
    const native = port.objects.get(`${deviceId}.programs.selectedProgram`)?.native as { seenValues?: string[] };
    expect(native.seenValues ?? []).not.toContain(b);
  });

  describe("start values (krobi 2026-11-05: StartInRelative and FinishInRelative go with the start)", () => {
    const START = "BSH.Common.Option.StartInRelative";
    const notify = (sync: ApplianceSync, items: unknown[]): void =>
      sync.handleStreamEvent({ event: "NOTIFY", data: JSON.stringify({ haId: "HA-1", items }), id: undefined });

    /**
     * A synced dishwasher with program A selected and a start delay of 30 min written before the start.
     *
     * @returns the port, the sync, the device, the start value's full id and the other program
     */
    async function wished(): Promise<{ port: FakePort; sync: ApplianceSync; deviceId: string; id: string; b: string }> {
      const port = new FakePort();
      const { deviceId, b } = twoProgramDishwasher(port);
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      const id = `${deviceId}.options.startInRelative`;
      // What #322 measured: the selected program refuses the option, and it reports 0 for it.
      port.getResponses.set("/api/homeappliances/HA-1/programs/selected", {
        key: "Dishcare.Dishwasher.Program.Eco50",
        options: [{ key: START, value: 0, unit: "seconds" }],
      });
      const accepted = port.writeResult;
      port.writeResult = { status: 409, ok: false, data: undefined, error: "SDK.Error.OptionNotSelectable" };
      port.writes.length = 0;
      port.userWrite(id, 30);
      await sync.handleWrite(`${NS}.${id}`, 30);
      port.writeResult = accepted;
      return { port, sync, deviceId, id, b };
    }

    it("sends no request for a start value written before the start", async () => {
      const { port, id } = await wished();
      expect(port.writes).toEqual([]);
      expect(port.states.get(id)).toBe(30);
      expect(port.acks.get(id)).toBe(false);
    });

    it("sends the start value with the program start, in the appliance's unit", async () => {
      const { port, sync, deviceId } = await wished();
      await sync.handleWrite(`${NS}.${deviceId}.programs.start`, true);
      expect(port.writes.at(-1)?.path).toBe("/api/homeappliances/HA-1/programs/active");
      expect(port.writes.at(-1)?.body?.options).toContainEqual({ key: START, value: 1800 });
    });

    for (const state of ["Run", "Pause"]) {
      it(`never sends a start value to the running program (${state})`, async () => {
        const { port, sync, id } = await wished();
        notify(sync, [
          { key: "BSH.Common.Status.OperationState", value: `BSH.Common.EnumType.OperationState.${state}` },
          { key: "BSH.Common.Root.ActiveProgram", value: "Dishcare.Dishwasher.Program.Eco50" },
        ]);
        await flush();
        port.userWrite(id, 45);
        await sync.handleWrite(`${NS}.${id}`, 45);
        expect(port.writes).toEqual([]);
        expect(port.acks.get(id)).toBe(false);
      });
    }

    it("keeps the start value against the appliance's 0 until the start", async () => {
      const { port, sync, deviceId, id } = await wished();
      notify(sync, [{ key: START, value: 0, unit: "seconds" }]);
      await flush();
      expect(port.states.get(id)).toBe(30);
      await sync.handleWrite(`${NS}.${deviceId}.programs.start`, true);
      expect(port.writes.at(-1)?.body?.options).toContainEqual({ key: START, value: 1800 });
      // The start is taken: from now on the appliance's value shows again.
      notify(sync, [{ key: START, value: 1740, unit: "seconds" }]);
      await flush();
      expect(port.states.get(id)).toBe(29);
    });

    it("does not retry a refused start without its options while a delay is set", async () => {
      const { port, sync, deviceId } = await wished();
      port.writeResult = { status: 409, ok: false, data: undefined, error: "SDK.Error.InvalidOptionState" };
      await sync.handleWrite(`${NS}.${deviceId}.programs.start`, true);
      expect(port.writes).toHaveLength(1);
      expect(port.logs.some(l => l.startsWith("info") && l.includes("not retried without them"))).toBe(true);
    });

    it("never starts without the delay when the refusal names the delay itself", async () => {
      const { port, sync, deviceId } = await wished();
      port.writeResult = {
        status: 409,
        ok: false,
        data: undefined,
        error: "SDK.Error.InvalidOptionState",
        description: `${START} currently not available or writable`,
      };
      await sync.handleWrite(`${NS}.${deviceId}.programs.start`, true);
      expect(port.writes).toHaveLength(1);
      expect(port.logs.some(l => l.startsWith("info") && l.includes("not retried without them"))).toBe(true);
    });

    it("retries a refused start with the defaults when the start value is 0, and then shows the appliance's value", async () => {
      const { port, sync, deviceId, id } = await wished();
      port.userWrite(id, 0);
      await sync.handleWrite(`${NS}.${id}`, 0);
      port.writes.length = 0;
      port.writeResults = [{ status: 409, ok: false, data: undefined, error: "SDK.Error.InvalidOptionState" }];
      await sync.handleWrite(`${NS}.${deviceId}.programs.start`, true);
      // 0 is no delay: a start with the defaults loses nothing.
      expect(port.writes.map(w => w.body)).toEqual([
        { key: "Dishcare.Dishwasher.Program.Eco50", options: [{ key: START, value: 0 }] },
        { key: "Dishcare.Dishwasher.Program.Eco50" },
      ]);
      notify(sync, [{ key: START, value: 1740, unit: "seconds" }]);
      await flush();
      expect(port.states.get(id)).toBe(29);
    });

    it("changes the start value of the active program in DelayedStart", async () => {
      const { port, sync, deviceId, id } = await wished();
      await sync.handleWrite(`${NS}.${deviceId}.programs.start`, true);
      notify(sync, [
        { key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.DelayedStart" },
      ]);
      await flush();
      port.writes.length = 0;
      port.userWrite(id, 20);
      await sync.handleWrite(`${NS}.${id}`, 20);
      expect(port.writes).toEqual([
        {
          method: "PUT",
          path: `/api/homeappliances/HA-1/programs/active/options/${START}`,
          body: { key: START, value: 1200 },
        },
      ]);
    });

    it("drops the start value when another program is selected", async () => {
      const { port, sync, id, b } = await wished();
      notify(sync, [{ key: "BSH.Common.Root.SelectedProgram", value: b }]);
      await flush();
      notify(sync, [{ key: START, value: 0, unit: "seconds" }]);
      await flush();
      expect(port.states.get(id)).toBe(0);
    });

    it("lets the appliance's value replace the start value after a restart before the start, as the docs say", async () => {
      const { port, id } = await wished();
      await (await restart(port)).syncAppliances();
      expect(port.states.get(id)).toBe(0);
      expect(port.acks.get(id)).toBe(true);
    });

    it("keeps the start value over a restart when the appliance reports none for it, and sends it with the start", async () => {
      const { port, deviceId, id } = await wished();
      port.getResponses.set("/api/homeappliances/HA-1/programs/selected", {
        key: "Dishcare.Dishwasher.Program.Eco50",
        options: [],
      });
      const sync = await restart(port);
      await sync.syncAppliances();
      expect(port.states.get(id)).toBe(30);
      expect(port.acks.get(id)).toBe(false);
      await sync.handleWrite(`${NS}.${deviceId}.programs.start`, true);
      expect(port.writes.at(-1)?.body?.options).toContainEqual({ key: START, value: 1800 });
    });
  });

  describe("an option while a program runs (krobi 2026-12-26: it goes to the running program)", () => {
    const BASE = "/api/homeappliances/HA-1";
    const VENTING = "Cooking.Common.Program.Hood.Venting";
    const AUTOMATIC = "Cooking.Common.Program.Hood.Automatic";
    const LEVEL = "Cooking.Common.Option.Hood.VentingLevel";
    const COLOR = "Cooking.Common.Option.Hood.ColorTemperature";
    const LEVELS = [1, 2, 3].map(n => `Cooking.Hood.EnumType.Stage.FanStage0${n}`);
    const NO_PROGRAM = { status: 409, ok: false, data: undefined, error: "SDK.Error.NoProgramActive" };
    const REFUSED = { status: 409, ok: false, data: undefined, error: "SDK.Error.InvalidOptionState" };
    const notify = (sync: ApplianceSync, items: unknown[]): void =>
      sync.handleStreamEvent({ event: "NOTIFY", data: JSON.stringify({ haId: "HA-1", items }), id: undefined });

    /**
     * A synced hood: the venting program has the fan level, the automatic one the colour temperature.
     *
     * @param state the operation state it reports
     * @param selected the selected program (`null` = none, the hood's own answer while its fan runs)
     * @param extra a further option of the automatic program
     * @returns the port, the sync and the two options' ids
     */
    async function hood(
      state: string,
      selected: string | null,
      extra?: Record<string, unknown>,
    ): Promise<{ port: FakePort; sync: ApplianceSync; level: string; color: string }> {
      const port = new FakePort();
      port.getResponses.set("/api/homeappliances", {
        homeappliances: [{ haId: "HA-1", name: "Haube", connected: true, type: "Hood", enumber: "LD88/1" }],
      });
      port.getResponses.set(`${BASE}/status`, {
        status: [{ key: "BSH.Common.Status.OperationState", value: `BSH.Common.EnumType.OperationState.${state}` }],
      });
      port.getResponses.set(`${BASE}/settings`, { settings: [] });
      port.getResponses.set(`${BASE}/commands`, { commands: [] });
      port.getResponses.set(`${BASE}/programs/available`, { programs: [{ key: VENTING }, { key: AUTOMATIC }] });
      port.getResponses.set(`${BASE}/programs/available/${VENTING}`, {
        key: VENTING,
        options: [{ key: LEVEL, type: "Cooking.Hood.EnumType.Stage", constraints: { allowedvalues: LEVELS } }],
      });
      port.getResponses.set(`${BASE}/programs/available/${AUTOMATIC}`, {
        key: AUTOMATIC,
        options: [{ key: COLOR, type: "Int", constraints: { min: 0, max: 100 } }, ...(extra ? [extra] : [])],
      });
      port.getResponses.set(`${BASE}/programs/selected`, selected === null ? null : { key: selected, options: [] });
      port.getResponses.set(`${BASE}/programs/active`, {
        key: VENTING,
        options: [{ key: LEVEL, value: LEVELS[0] }],
      });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      port.writes.length = 0;
      port.goesOnFrom.length = 0;
      port.getCalls.length = 0;
      return { port, sync, level: "ld88-1.options.hoodVentingLevel", color: "ld88-1.options.hoodColorTemperature" };
    }

    /**
     * A user writes an option.
     *
     * @param port the port
     * @param sync the sync
     * @param id the option's id
     * @param value the value
     */
    async function write(port: FakePort, sync: ApplianceSync, id: string, value: ioBroker.StateValue): Promise<void> {
      port.userWrite(id, value);
      await sync.handleWrite(`${NS}.${id}`, value);
    }

    for (const state of ["Run", "Pause"]) {
      it(`goes to the running program in ${state}, also when no program is selected`, async () => {
        const { port, sync, level } = await hood(state, null);
        await write(port, sync, level, "fanstage03");
        expect(port.writes).toEqual([
          { method: "PUT", path: `${BASE}/programs/active/options/${LEVEL}`, body: { key: LEVEL, value: LEVELS[2] } },
        ]);
      });
    }

    it("goes to the running program when the same program is selected too", async () => {
      const { port, sync, level } = await hood("Run", VENTING);
      await write(port, sync, level, "fanstage02");
      expect(port.writes.map(w => w.path)).toEqual([`${BASE}/programs/active/options/${LEVEL}`]);
    });

    it("goes to the running program the stream named, not to the one read at the start", async () => {
      const { port, sync, color } = await hood("Run", null);
      notify(sync, [{ key: "BSH.Common.Root.ActiveProgram", value: AUTOMATIC }]);
      await flush();
      await write(port, sync, color, 40);
      expect(port.writes.map(w => w.path)).toEqual([`${BASE}/programs/active/options/${COLOR}`]);
    });

    it("goes to the selected program when only that one has the option", async () => {
      const { port, sync, color } = await hood("Run", AUTOMATIC);
      await write(port, sync, color, 40);
      expect(port.writes.map(w => w.path)).toEqual([`${BASE}/programs/selected/options/${COLOR}`]);
    });

    it("is not sent when neither the running nor the selected program has it", async () => {
      const { port, sync, color } = await hood("Run", null);
      await write(port, sync, color, 40);
      expect(port.writes).toEqual([]);
    });

    for (const state of ["Ready", "Finished", "DelayedStart"]) {
      it(`goes to the selected program in ${state}`, async () => {
        const { port, sync, level } = await hood(state, VENTING);
        await write(port, sync, level, "fanstage02");
        expect(port.writes.map(w => w.path)).toEqual([`${BASE}/programs/selected/options/${LEVEL}`]);
      });
    }

    it("goes to the selected program once Home Connect answers that no program is active", async () => {
      const { port, sync, level } = await hood("Run", VENTING);
      port.writeResults = [NO_PROGRAM];
      await write(port, sync, level, "fanstage02");
      expect(port.writes.map(w => w.path)).toEqual([
        `${BASE}/programs/active/options/${LEVEL}`,
        `${BASE}/programs/selected/options/${LEVEL}`,
      ]);
      // Only the first refusal costs the user nothing; a refusal of the second one is a lost command.
      expect(port.goesOnFrom).toEqual(["SDK.Error.NoProgramActive", undefined]);
      expect(port.getCalls).toEqual([]);
    });

    it("sends nothing to a selected program that lacks the option", async () => {
      const { port, sync, level } = await hood("Run", null);
      port.writeResults = [NO_PROGRAM];
      await write(port, sync, level, "fanstage02");
      expect(port.writes.map(w => w.path)).toEqual([`${BASE}/programs/active/options/${LEVEL}`]);
      // The command is lost: its refusal is reported.
      expect(port.goesOnFrom).toEqual([undefined]);
    });

    it("sends nothing to a selected program that lacks the value, and the refusal is reported", async () => {
      const { port, sync, level } = await hood("Run", AUTOMATIC, {
        key: "Cooking.Oven.Option.Hood.VentingLevel",
        type: "Cooking.Oven.EnumType.Stage",
        constraints: { allowedvalues: ["Cooking.Oven.EnumType.Stage.FanStage01"] },
      });
      port.writeResults = [NO_PROGRAM, REFUSED];
      await write(port, sync, level, "fanstage01");
      expect(port.goesOnFrom).toEqual(["SDK.Error.NoProgramActive", undefined]);
      // The second request speaks the selected program's own key and values, and its refusal is read back there.
      const own = "Cooking.Oven.Option.Hood.VentingLevel";
      expect(port.writes[1]).toEqual({
        method: "PUT",
        path: `${BASE}/programs/selected/options/${own}`,
        body: { key: own, value: "Cooking.Oven.EnumType.Stage.FanStage01" },
      });
      expect(port.getCalls).toEqual([`${BASE}/programs/selected`]);
      port.writes.length = 0;
      port.goesOnFrom.length = 0;
      port.writeResults = [NO_PROGRAM];
      await write(port, sync, level, "fanstage03");
      expect(port.writes.map(w => w.path)).toEqual([`${BASE}/programs/active/options/${LEVEL}`]);
      expect(port.goesOnFrom).toEqual([undefined]);
    });

    for (const selected of [null, VENTING]) {
      it(`ignores a start value only the running program knows (selected: ${selected ?? "none"})`, async () => {
        const START = "BSH.Common.Option.StartInRelative";
        const { port, sync } = await hood("Run", selected, {
          key: START,
          type: "Int",
          unit: "seconds",
          constraints: { min: 0, max: 86400 },
        });
        notify(sync, [{ key: "BSH.Common.Root.ActiveProgram", value: AUTOMATIC }]);
        await flush();
        const id = "ld88-1.options.startInRelative";
        await write(port, sync, id, 30);
        expect(port.writes).toEqual([]);
        // No wish is kept: no start would send it, and it would hide what the appliance reports.
        expect(port.logs.filter(l => l.includes("kept and sent with the next program start"))).toEqual([]);
        notify(sync, [{ key: START, value: 600, unit: "seconds" }]);
        await flush();
        expect(port.states.get(id)).toBe(10);
        expect(port.acks.get(id)).toBe(true);
      });
    }

    it("restores the running program's value after a refusal, without asking the selected program", async () => {
      const { port, sync, level } = await hood("Run", VENTING);
      port.writeResults = [REFUSED];
      await write(port, sync, level, "fanstage03");
      expect(port.writes.map(w => w.path)).toEqual([`${BASE}/programs/active/options/${LEVEL}`]);
      expect(port.getCalls).toEqual([`${BASE}/programs/active`]);
      expect(port.states.get(level)).toBe("fanstage01");
      expect(port.acks.get(level)).toBe(true);
    });
  });

  it("costs nothing when the same program is reported again", async () => {
    const port = new FakePort();
    const { a } = twoProgramDishwasher(port);
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    port.getCalls.length = 0;

    for (let i = 0; i < 3; i++) {
      sync.handleStreamEvent({
        event: "NOTIFY",
        data: JSON.stringify({ haId: "HA-1", items: [{ key: "BSH.Common.Root.SelectedProgram", value: a }] }),
        id: undefined,
      });
      await flush();
    }
    // The daily request quota is 1000 — a repeated NOTIFY must not spend any of it.
    expect(port.getCalls.filter(p => p.includes("/programs/available/"))).toEqual([]);
  });

  it("retries a label write that failed, in the same run", async () => {
    const port = new FakePort();
    const haId = "HA-1";
    const base = `/api/homeappliances/${haId}`;
    port.getResponses.set("/api/homeappliances", {
      homeappliances: [{ haId, name: "Geschirrspüler", connected: false, type: "Dishwasher", enumber: "SX87/60" }],
    });
    const deviceId = "sx87-60";
    const eventId = `${deviceId}.events.programFinished`;
    port.getResponses.set(`${base}/programs/available`, { programs: [] });

    // A tree an older version left behind: the datapoint carries the bare id.
    const legacy = {
      type: "state",
      common: { name: "programFinished", type: "boolean", role: "indicator.alarm", read: true, write: false },
      native: { bshKey: "BSH.Common.Event.ProgramFinished" },
    } as unknown as ioBroker.Object;
    port.primeDevices = {
      [`${NS}.${deviceId}`]: {
        type: "device",
        common: { name: "Geschirrspüler" },
        native: { haId, type: "Dishwasher", enumber: "SX87/60" },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = { [`${NS}.${eventId}`]: legacy };
    port.objects.set(eventId, legacy);

    // The repair at priming fails: only this datapoint, only while the flag is on.
    const realExtend = port.extendObject.bind(port);
    let extendBroken = true;
    port.extendObject = (objId: string, obj: ioBroker.PartialObject): Promise<unknown> =>
      extendBroken && objId === eventId ? Promise.reject(new Error("objects db down")) : realExtend(objId, obj);
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    expect((port.objects.get(eventId)?.common as { name?: unknown })?.name).toBe("programFinished");

    // The database recovers. The same run reaches this datapoint again through
    // ensureEventStates — and it must actually write, not skip it because the
    // in-memory record was left claiming the failed write had landed.
    extendBroken = false;
    await sync.syncAppliances();
    const repaired = port.objects.get(eventId)?.common as { name?: Record<string, string>; desc?: unknown };
    expect(repaired?.name).toEqual(tName("evProgramFinished"));
    expect(repaired?.desc).toEqual(tName("evProgramFinishedDesc"));
  });
});

describe("ApplianceSync command descriptions", () => {
  it("keeps the explanation whatever path the command's NAME took", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Geschirrspüler", {
      status: [],
      settings: [],
      commands: [
        // Named from the cloud …
        { key: "BSH.Common.Command.PauseProgram", name: "Pause" },
        // … and named from the adapter's own fallback table.
        { key: "BSH.Common.Command.ResumeProgram" },
      ],
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    // The explanation belongs to the BSH key, not to where the name came from —
    // it sits next to that name in the very same table.
    expect(port.objects.get("geschirrspueler-1.commands.pauseProgram")?.common?.desc).toEqual(
      tName("cmdPauseProgramDesc"),
    );
    expect(port.objects.get("geschirrspueler-1.commands.resumeProgram")?.common?.desc).toEqual(
      tName("cmdResumeProgramDesc"),
    );
    // And our own name wins over the terse cloud "Pause".
    expect(port.objects.get("geschirrspueler-1.commands.pauseProgram")?.common?.name).toEqual(tName("cmdPauseProgram"));
  });
});

describe("ApplianceSync settings definitions (the single-setting endpoint)", () => {
  const POWER = "BSH.Common.Setting.PowerState";
  const TEMP = "Refrigeration.FridgeFreezer.Setting.SetpointTemperatureFreezer";

  /**
   * A fridge whose settings LIST answers the way the cloud really does — values
   * and units, no constraints — while the single-setting endpoint carries the
   * type, the allowed values and the bounds.
   *
   * @param port the recording port to arm
   */
  function fridge(port: FakePort): void {
    appliance(port, "HA-1", "Kuehlschrank", {
      type: "FridgeFreezer",
      // Measured list shape: {key, name, value, unit} — NO constraints.
      settings: [
        { key: POWER, value: "BSH.Common.EnumType.PowerState.Off" },
        { key: TEMP, value: -18, unit: "°C" },
      ],
    });
    port.getResponses.set(`/api/homeappliances/HA-1/settings/${encodeURIComponent(POWER)}`, {
      key: POWER,
      value: "BSH.Common.EnumType.PowerState.Off",
      type: "String",
      constraints: {
        allowedvalues: ["BSH.Common.EnumType.PowerState.Off", "BSH.Common.EnumType.PowerState.On"],
        access: "readWrite",
      },
    });
    port.getResponses.set(`/api/homeappliances/HA-1/settings/${encodeURIComponent(TEMP)}`, {
      key: TEMP,
      value: -18,
      unit: "°C",
      type: "Int",
      constraints: { min: -24, max: -16, stepsize: 1, access: "readWrite" },
    });
  }

  it("makes an appliance sitting at 'off' switchable — the list alone cannot", async () => {
    const port = new FakePort();
    fridge(port);
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();

    // Without the single-setting fetch the ONLY write candidate is the current
    // value, so `off` would be the only resolvable one and the appliance could
    // never be turned on through the adapter.
    expect(
      (port.objects.get("kuehlschrank-1.settings.powerState")?.native as { bshValues?: string[] }).bshValues,
    ).toEqual(["BSH.Common.EnumType.PowerState.Off", "BSH.Common.EnumType.PowerState.On"]);

    // And the write really leaves as the full BSH value.
    await sync.handleWrite(`${NS}.kuehlschrank-1.settings.powerState`, "on");
    expect(port.writes).toEqual([
      {
        method: "PUT",
        path: "/api/homeappliances/HA-1/settings/BSH.Common.Setting.PowerState",
        body: { key: POWER, value: "BSH.Common.EnumType.PowerState.On" },
      },
    ]);
  });

  it("gives a numeric setting the bounds the device declares", async () => {
    const port = new FakePort();
    fridge(port);
    await new ApplianceSync(port).syncAppliances();
    const common = port.objects.get("kuehlschrank-1.settings.setpointTemperatureFreezer")?.common;
    expect(common).toMatchObject({ type: "number", unit: "°C", min: -24, max: -16, step: 1 });
  });

  it("fetches each definition once and never again, across restarts", async () => {
    const port = new FakePort();
    fridge(port);
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const single = (p: FakePort): string[] => p.getCalls.filter(c => c.includes("/settings/"));
    expect(single(port)).toHaveLength(2);

    // Second sync of the SAME run: served from memory.
    await sync.syncAppliances();
    expect(single(port)).toHaveLength(2);

    // The cache is persisted on the device object, so it survives a restart.
    const persisted = port.objects.get("kuehlschrank-1")?.native as { settingDefs?: Record<string, unknown> };
    expect(Object.keys(persisted.settingDefs ?? {})).toEqual([POWER, TEMP]);

    const restarted = new FakePort();
    fridge(restarted);
    restarted.primeDevices = { [`${NS}.kuehlschrank-1`]: port.objects.get("kuehlschrank-1") as ioBroker.Object };
    const after = new ApplianceSync(restarted);
    await after.primeFromObjects();
    await after.syncAppliances();
    expect(single(restarted)).toHaveLength(0);
  });

  /**
   * The fridge as an older version left it: its definitions without a generation, the temperature with another range.
   *
   * @param port the port to seed
   */
  function fridgeOfAnOlderVersion(port: FakePort): void {
    fridge(port);
    const device = {
      _id: `${NS}.kuehlschrank-1`,
      type: "device",
      common: { name: "Kuehlschrank" },
      native: {
        haId: "HA-1",
        settingDefs: {
          [POWER]: { type: "String", constraints: { access: "readWrite" } },
          [TEMP]: { type: "Int", constraints: { min: 0, max: 200, stepsize: 1, access: "readWrite" } },
        },
      },
    } as unknown as ioBroker.Object;
    port.primeDevices = { [`${NS}.kuehlschrank-1`]: device };
    port.objects.set("kuehlschrank-1", structuredClone(device));
    const state = {
      _id: `${NS}.kuehlschrank-1.settings.setpointTemperatureFreezer`,
      type: "state",
      common: {
        name: "Freezer",
        type: "number",
        role: "level.temperature",
        unit: "°C",
        read: true,
        write: true,
        min: 0,
        max: 200,
        step: 1,
        custom: { "influxdb.0": { enabled: true } },
      },
      native: { bshKey: TEMP },
    } as unknown as ioBroker.Object;
    const power = {
      _id: `${NS}.kuehlschrank-1.settings.powerState`,
      type: "state",
      common: { name: "Power", type: "boolean", role: "switch", read: true, write: true },
      native: { bshKey: POWER },
    } as unknown as ioBroker.Object;
    port.primeStates = { [state._id]: state, [power._id]: power };
    port.objects.set("kuehlschrank-1.settings.setpointTemperatureFreezer", structuredClone(state));
    port.objects.set("kuehlschrank-1.settings.powerState", structuredClone(power));
  }

  it("reads the definitions of an older version once more, and takes a bound away that Home Connect no longer names", async () => {
    const port = new FakePort();
    fridgeOfAnOlderVersion(port);
    port.getResponses.set(`/api/homeappliances/HA-1/settings/${encodeURIComponent(TEMP)}`, {
      key: TEMP,
      value: -18,
      unit: "°C",
      type: "Int",
      constraints: { min: -24, access: "readWrite" },
    });
    const whole = vi.spyOn(port, "setForeignObject");
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.syncAppliances();
    const common = port.objects.get("kuehlschrank-1.settings.setpointTemperatureFreezer")
      ?.common as ioBroker.StateCommon;
    expect(common.min).toBe(-24);
    // not as a stored null either: a fresh installation has no such field
    expect(Object.keys(common)).not.toContain("max");
    expect(Object.keys(common)).not.toContain("step");
    // what the user hung on the datapoint stays
    expect(common.custom).toEqual({ "influxdb.0": { enabled: true } });
    const single = (): string[] => port.getCalls.filter(c => c.includes("/settings/"));
    expect(single()).toHaveLength(2);
    // a datapoint that never had a range is not written whole for it
    expect(whole.mock.calls.map(([id]) => id)).toEqual([`${NS}.kuehlschrank-1.settings.setpointTemperatureFreezer`]);
    // once: neither the next pass nor the next start asks again
    await sync.syncAppliances();
    const again = await restart(port);
    await again.syncAppliances();
    expect(single()).toHaveLength(2);
  });

  it("takes no bound away on the word of the settings list alone", async () => {
    const port = new FakePort();
    fridgeOfAnOlderVersion(port);
    port.getResponses.delete(`/api/homeappliances/HA-1/settings/${encodeURIComponent(TEMP)}`);
    delete (port.primeDevices[`${NS}.kuehlschrank-1`].native as { settingDefs: Record<string, unknown> }).settingDefs[
      TEMP
    ];
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.syncAppliances();
    expect(port.objects.get("kuehlschrank-1.settings.setpointTemperatureFreezer")?.common).toMatchObject({
      min: 0,
      max: 200,
      step: 1,
    });
  });

  it("goes on with the stored definition while Home Connect does not answer the new reading", async () => {
    const port = new FakePort();
    fridgeOfAnOlderVersion(port);
    port.getResponses.delete(`/api/homeappliances/HA-1/settings/${encodeURIComponent(TEMP)}`);
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.syncAppliances();
    expect(port.objects.get("kuehlschrank-1.settings.setpointTemperatureFreezer")?.common).toMatchObject({
      write: true,
      min: 0,
      max: 200,
      step: 1,
    });
  });

  it("retries a definition the cloud did not answer, instead of caching 'has none'", async () => {
    const port = new FakePort();
    fridge(port);
    port.getResponses.delete(`/api/homeappliances/HA-1/settings/${encodeURIComponent(POWER)}`);
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    // The datapoint exists and still works on its current value — just without candidates.
    expect(port.objects.has("kuehlschrank-1.settings.powerState")).toBe(true);

    fridge(port); // the endpoint answers again
    await sync.syncAppliances();
    expect(
      (port.objects.get("kuehlschrank-1.settings.powerState")?.native as { bshValues?: string[] }).bshValues,
    ).toHaveLength(2);
  });

  it("keeps a setting read-only until Home Connect delivered its definition (decision 27)", async () => {
    const port = new FakePort();
    fridge(port);
    port.getResponses.delete(`/api/homeappliances/HA-1/settings/${encodeURIComponent(TEMP)}`);
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    // Only the definition says whether a setting may be written — without it the
    // adapter does not assume "writable".
    expect(port.objects.get("kuehlschrank-1.settings.setpointTemperatureFreezer")?.common).toMatchObject({
      write: false,
    });

    fridge(port); // the endpoint answers again
    await sync.syncAppliances();
    expect(port.objects.get("kuehlschrank-1.settings.setpointTemperatureFreezer")?.common).toMatchObject({
      write: true,
    });
  });

  it("keeps a setting read-only while its definition waits after a refusal", async () => {
    const port = new FakePort();
    fridge(port);
    const sync = new ApplianceSync(port);
    port.sync = sync;
    port.refusedPaths.add(`/api/homeappliances/HA-1/settings/${encodeURIComponent(TEMP)}`);
    await sync.syncAppliances();
    expect(port.objects.get("kuehlschrank-1.settings.setpointTemperatureFreezer")?.common).toMatchObject({
      write: false,
    });
  });

  it("creates a setting the stream reports before any definition as read-only", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Kuehlschrank", { type: "FridgeFreezer", settings: [], status: [] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    await notify(sync, [{ key: TEMP, value: -20 }]);
    expect(port.states.get("kuehlschrank-1.settings.setpointTemperatureFreezer")).toBe(-20);
    expect(port.objects.get("kuehlschrank-1.settings.setpointTemperatureFreezer")?.common).toMatchObject({
      write: false,
    });
  });

  /**
   * A fridge tree an older version left: two settings stored as writable, of which only the power state has a
   * definition from Home Connect.
   *
   * @param port the recording port to seed
   */
  function storedFridge(port: FakePort): void {
    port.primeDevices = {
      [`${NS}.kuehlschrank-1`]: {
        _id: `${NS}.kuehlschrank-1`,
        type: "device",
        common: { name: "Kuehlschrank" },
        native: {
          haId: "HA-1",
          settingDefs: {
            [POWER]: { type: "String", constraints: { access: "readWrite" } },
          },
        },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.kuehlschrank-1.settings.powerState`]: {
        _id: `${NS}.kuehlschrank-1.settings.powerState`,
        type: "state",
        common: { name: "Power", type: "boolean", role: "switch.power", read: true, write: true },
        native: { bshKey: POWER },
      } as unknown as ioBroker.Object,
      [`${NS}.kuehlschrank-1.settings.setpointTemperatureFreezer`]: {
        _id: `${NS}.kuehlschrank-1.settings.setpointTemperatureFreezer`,
        type: "state",
        common: {
          name: "Freezer",
          type: "number",
          role: "level.temperature",
          unit: "°C",
          read: true,
          write: true,
        },
        native: { bshKey: TEMP },
      } as unknown as ioBroker.Object,
    };
  }

  it("turns a stored setting without a definition read-only at start (decision 27)", async () => {
    const port = new FakePort();
    storedFridge(port);
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    // Home Connect never described it: the tree an older version wrote as writable says what the API says now.
    expect(port.objects.get("kuehlschrank-1.settings.setpointTemperatureFreezer")?.common).toMatchObject({
      write: false,
      role: "value.temperature",
    });
    // A setting Home Connect described as writable stays writable.
    expect(
      (port.objects.get("kuehlschrank-1.settings.powerState")?.common as ioBroker.StateCommon | undefined)?.write,
    ).not.toBe(false);
  });

  it("gives a stored setting that turns read-only the role of its display", async () => {
    const port = new FakePort();
    storedFridge(port);
    const stored = (id: string, common: object): void => {
      port.primeStates[`${NS}.kuehlschrank-1.settings.${id}`] = {
        _id: "",
        type: "state",
        common: { name: id, read: true, write: true, ...common },
        native: { bshKey: `Refrigeration.Common.Setting.Test.${id}` },
      } as unknown as ioBroker.Object;
    };
    stored("noRole", { type: "boolean" });
    stored("lamp", { type: "boolean", role: "switch.light" });
    stored("colour", { type: "string", role: "level.color.rgb" });
    await new ApplianceSync(port).primeFromObjects();
    const common = (id: string): unknown => port.objects.get(`kuehlschrank-1.settings.${id}`)?.common;
    expect(common("noRole")).toMatchObject({ write: false });
    expect(common("noRole")).not.toHaveProperty("role", expect.any(String));
    expect(common("lamp")).toMatchObject({ write: false, role: "indicator" });
    expect(common("colour")).toMatchObject({ write: false, role: "text" });
  });

  it("sends no write for a setting Home Connect never described as writable", async () => {
    const port = new FakePort();
    storedFridge(port);
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.handleWrite(`${NS}.kuehlschrank-1.settings.setpointTemperatureFreezer`, -20);
    expect(port.writes).toEqual([]);
    await sync.handleWrite(`${NS}.kuehlschrank-1.settings.powerState`, true);
    expect(port.writes).toHaveLength(1);
  });

  it("lets the write gate follow what the datapoint says, also for access a list entry declares", async () => {
    for (const access of ["readWrite", "read"]) {
      const port = new FakePort();
      appliance(port, "HA-1", "Kuehlschrank", {
        type: "FridgeFreezer",
        status: [],
        settings: [{ key: TEMP, value: -18, unit: "°C", constraints: { access } }],
      });
      port.getResponses.delete(`/api/homeappliances/HA-1/settings/${encodeURIComponent(TEMP)}`);
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      const writable = (
        port.objects.get("kuehlschrank-1.settings.setpointTemperatureFreezer")?.common as
          ioBroker.StateCommon | undefined
      )?.write;
      await sync.handleWrite(`${NS}.kuehlschrank-1.settings.setpointTemperatureFreezer`, -20);
      // A datapoint that reads writable is written; one that reads read-only is not — never the one without the other.
      expect(port.writes.length > 0).toBe(writable === true);
    }
  });

  it("sends no write for a setting its definition marks read-only", async () => {
    const port = new FakePort();
    storedFridge(port);
    (port.primeDevices[`${NS}.kuehlschrank-1`].native as { settingDefs: Record<string, unknown> }).settingDefs[TEMP] = {
      type: "Int",
      constraints: { access: "read" },
    };
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.handleWrite(`${NS}.kuehlschrank-1.settings.setpointTemperatureFreezer`, -20);
    expect(port.writes).toEqual([]);
  });
});

describe("ApplianceSync metadata refresh that fails halfway", () => {
  it("writes nothing fresh over a list the clearing pass failed to clear", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Geschirrspueler", {
      available: ["Dishcare.Dishwasher.Program.Eco50", "Dishcare.Dishwasher.Program.Auto2"],
    });
    port.getResponses.set("/api/homeappliances/HA-1/programs/selected", {
      key: "Dishcare.Dishwasher.Program.Eco50",
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const id = "geschirrspueler-1.programs.selectedProgram";
    expect((port.objects.get(id)?.native as { bshValues?: string[] }).bshValues).toHaveLength(2);

    // A program DISAPPEARS. This is the case the clearing pass exists for: the
    // deep merge can only add, never remove, so without a successful clearing
    // the gone program stays selectable and stays resolvable on a write.
    // (A program being ADDED would not prove anything — there the merge happens
    // to produce the right list on its own.)
    port.getResponses.set("/api/homeappliances/HA-1/programs/available", {
      programs: [{ key: "Dishcare.Dishwasher.Program.Eco50" }],
    });
    const real = port.extendObject.bind(port);
    let failures = 0;
    let writesWhileStale = 0;
    port.extendObject = (oid: string, obj: ioBroker.PartialObject): Promise<unknown> => {
      const asRec = obj as unknown as { common?: { states?: unknown }; native?: { bshValues?: unknown } };
      const isClearing = asRec.common?.states === null || asRec.native?.bshValues === null;
      if (oid.endsWith("selectedProgram") && isClearing) {
        failures++;
        return Promise.reject(new Error("db refused"));
      }
      if (oid.endsWith("selectedProgram") && !isClearing) {
        writesWhileStale++;
      }
      return real(oid, obj);
    };
    await sync.syncAppliances();
    // More than once is CORRECT and is half the point: an incomplete refresh is
    // not remembered as done, so every later pass of the same run tries again.
    expect(failures).toBeGreaterThan(0);
    // And NOT ONE fresh write went out while the stale list was still standing.
    // That write is the actual damage: extendObject can only merge, so writing
    // the new list over an uncleared one leaves a removed program selectable AND
    // resolvable on a write. Measured: the fix turns "clear, write" into
    // "clear, clear" — the refresh is retried, never half-applied.
    expect(writesWhileStale).toBe(0);

    // The refresh did not complete, so it must NOT count as done: the retry in the
    // same run has to clear the stale list again and put the fresh one in. A
    // swallowed failure left the datapoint offering a program the appliance no
    // longer has — and nothing tried again until the next adapter start.
    port.extendObject = real;
    await sync.syncAppliances();
    expect((port.objects.get(id)?.native as { bshValues?: string[] }).bshValues).toEqual([
      "Dishcare.Dishwasher.Program.Eco50",
    ]);
  });
});

describe("ApplianceSync value-less items", () => {
  it("leaves the stored reading alone when an item carries no value", async () => {
    const port = new FakePort();
    const KEY = "Dishcare.Dishwasher.Status.ProgramPhase";
    appliance(port, "HA-1", "Geschirrspueler", { status: [{ key: KEY, value: "Drying" }] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const id = "geschirrspueler-1.run.programPhase";
    expect(port.states.get(id)).toBe("Drying");

    // The cloud sends key-only items: a response carries only the subset the
    // appliance reports right now (decision 6), and an undocumented key can
    // arrive with no value at all. Writing that emptied the datapoint —
    // `JSON.stringify(undefined)` is `undefined`, which went straight through.
    const writesBefore = port.stateWrites.length;
    port.getResponses.set("/api/homeappliances/HA-1/status", { status: [{ key: KEY }] });
    await sync.syncAppliances();
    expect(port.states.get(id)).toBe("Drying");
    expect(port.stateWrites.slice(writesBefore).filter(w => w.id === id)).toEqual([]);
  });

  it("does not turn a null value into the text 'null'", async () => {
    const port = new FakePort();
    const KEY = "Dishcare.Dishwasher.Status.ProgramPhase";
    appliance(port, "HA-1", "Geschirrspueler", { status: [{ key: KEY, value: "Drying" }] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const id = "geschirrspueler-1.run.programPhase";

    // An explicit null is "no reading", not the four-letter word: JSON.stringify
    // turned it into the TEXT "null", which then sat in the tree as a value.
    port.getResponses.set("/api/homeappliances/HA-1/status", { status: [{ key: KEY, value: null }] });
    await sync.syncAppliances();
    expect(port.states.get(id)).toBe("Drying");
  });
});

describe("ApplianceSync rollup, gate and device object", () => {
  it("never publishes a devicesAllOnline that was not true", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Spueler", { connected: true });
    appliance(port, "HA-2", "Trockner", { connected: false, type: "Dryer", enumber: "dryer-2" });
    appliance(port, "HA-3", "Kuehler", { connected: true, type: "FridgeFreezer", enumber: "fridge-3" });
    await new ApplianceSync(port).syncAppliances();

    const sums = (id: string): ioBroker.StateValue[] => port.stateWrites.filter(w => w.id === id).map(w => w.val);
    // Flushed once at the end of the pass. Per appliance, the first (online) one
    // made "all connected" true — a value that never held, and a script watching
    // it fired on it.
    expect(sums("info.devicesAllOnline")).toEqual([false]);
    expect(sums("info.devicesTotal")).toEqual([3]);
    expect(sums("info.devicesOnline")).toEqual([2]);
  });

  it("disarms the option gate when the program is deselected at the appliance", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Spueler", { available: ["Dishcare.Dishwasher.Program.Eco50"] });
    port.getResponses.set("/api/homeappliances/HA-1/programs/available/Dishcare.Dishwasher.Program.Eco50", {
      key: "Dishcare.Dishwasher.Program.Eco50",
      options: [
        {
          key: "Cooking.Oven.Option.SetpointTemperature",
          type: "Int",
          unit: "°C",
          constraints: { min: 0, max: 86400 },
        },
      ],
    });
    port.getResponses.set("/api/homeappliances/HA-1/programs/selected", {
      key: "Dishcare.Dishwasher.Program.Eco50",
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    // Armed: the option is writable.
    await sync.handleWrite(`${NS}.spueler-1.options.setpointTemperature`, 600);
    expect(port.writes).toHaveLength(1);

    // Deselected AT THE APPLIANCE — arrives as a value item with an empty key.
    sync.handleStreamEvent({
      event: "NOTIFY",
      id: "HA-1",
      data: JSON.stringify({ items: [{ key: "BSH.Common.Root.SelectedProgram", value: "" }] }),
    });
    await flush();

    // With no program selected, sending its options is a wasted request that the
    // cloud answers `SDK.Error.NoProgramSelected` — and apiWrite reports that as
    // a warning for a situation the adapter could have known itself.
    await sync.handleWrite(`${NS}.spueler-1.options.setpointTemperature`, 900);
    expect(port.writes).toHaveLength(1);
  });

  it("writes the device object once, not on every pass", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Spueler");
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    expect(port.extendCalls.filter(c => c === "spueler-1")).toHaveLength(1);

    // An identical extendObject is a real write plus an objectChange to every
    // subscriber — js-controller stamps obj.ts and never short-circuits.
    await sync.syncAppliances();
    expect(port.extendCalls.filter(c => c === "spueler-1")).toHaveLength(1);

    // A rename in the Home Connect app must still come through.
    port.getResponses.set("/api/homeappliances", {
      homeappliances: [{ haId: "HA-1", name: "Kueche", connected: true, type: "Dishwasher", enumber: "Spueler" }],
    });
    await sync.syncAppliances();
    expect(port.extendCalls.filter(c => c === "spueler-1")).toHaveLength(2);
    expect(port.objects.get("spueler-1")?.common?.name).toBe("Kueche");
  });
});

describe("ApplianceSync markAllUnreachable", () => {
  it("resets every appliance marker and the three sums", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Spueler", { connected: true });
    appliance(port, "HA-2", "Trockner", { connected: true, type: "Dryer", enumber: "DRYER" });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    expect(port.states.get("spueler-1.info.reachable")).toBe(true);
    expect(port.states.get("info.devicesOnline")).toBe(2);

    // The ONLY writer of every appliance marker at start-up and at shutdown
    // (decisions 9 + 11). Without it the whole tree stays green while the adapter
    // is off — the incident that v1.11.0 was built for. The host does not help:
    // its own `info.connection` reset writes to the wrong id (js-controller#3472).
    await sync.markAllUnreachable();
    expect(port.states.get("spueler-1.info.reachable")).toBe(false);
    expect(port.states.get("dryer-2.info.reachable")).toBe(false);
    expect(port.states.get("info.devicesOnline")).toBe(0);
    // devicesTotal survives a stop: how many appliances are paired does not
    // change because the adapter is off, and a 0 would read as "none paired".
    expect(port.states.get("info.devicesTotal")).toBe(2);
    expect(port.states.get("info.devicesAllOnline")).toBe(false);
  });
});

describe("ApplianceSync option definition union", () => {
  /**
   * Two programs of one appliance declaring the SAME option differently — the
   * object has to carry the union, so an option keeps working whichever program
   * is selected (decision 7).
   *
   * @param port the recording port to arm
   */
  function twoPrograms(port: FakePort): void {
    const A = "LaundryCare.Washer.Program.Cotton";
    const B = "LaundryCare.Washer.Program.Delicate";
    // The COLD program is read FIRST, the hot one second: only then does widening
    // the lower bound show up. With the wide range first, the union and a plain
    // last-one-wins build the same object and nothing is proven.
    appliance(port, "HA-1", "Waschmaschine", { type: "Washer", available: [B, A], enumber: "WASHER" });
    port.getResponses.set(`/api/homeappliances/HA-1/programs/available/${B}`, {
      key: B,
      options: [
        {
          key: "LaundryCare.Washer.Option.Temperature",
          type: "Int",
          unit: "°C",
          constraints: { min: 20, max: 60, stepsize: 10 },
        },
      ],
    });
    port.getResponses.set(`/api/homeappliances/HA-1/programs/available/${A}`, {
      key: A,
      // Hotter program: HIGHER bounds, and this definition carries NO unit.
      options: [{ key: "LaundryCare.Washer.Option.Temperature", type: "Int", constraints: { min: 40, max: 90 } }],
    });
  }

  it("widens the bounds across programs and keeps a unit a later definition omits", async () => {
    const port = new FakePort();
    twoPrograms(port);
    await new ApplianceSync(port).syncAppliances();
    const common = port.objects.get("washer-1.options.temperature")?.common as ioBroker.StateCommon | undefined;
    // Union, not last-one-wins: writing 20 °C for the delicate program must stay
    // possible, and so must 90 °C for cotton.
    expect(common).toMatchObject({ min: 20, max: 90 });
    // The unit stands even though the second definition carried none. Belt AND
    // braces, measured: `extendObject` skips `undefined`, so the stored unit would
    // survive the merge anyway — this assertion does not catch its removal. It
    // holds the object the adapter BUILDS correct, which the signature depends on.
    expect(common?.unit).toBe("°C");
    // And the step size of a numeric option survives.
    expect(common?.step).toBe(10);
  });
});

describe("ApplianceSync reports whether a sync reached the cloud", () => {
  it("says the list arrived before it reads any appliance, and only when it arrived", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Spueler", {});
    const sync = new ApplianceSync(port);
    const readsAtList: string[][] = [];
    await sync.syncAppliances(() => readsAtList.push([...port.getCalls]));
    expect(readsAtList).toEqual([["/api/homeappliances"]]);
    expect(port.getCalls.length).toBeGreaterThan(1);

    port.getResponses.delete("/api/homeappliances");
    const noList: string[][] = [];
    await sync.syncAppliances(() => noList.push([...port.getCalls]));
    expect(noList).toEqual([]);
  });

  it("returns false when the appliance list does not arrive", async () => {
    const port = new FakePort();
    // No response armed at all ⇒ apiGet resolves undefined, which is what a
    // failed request looks like. Nothing was learned, so the outage catch-up
    // must not announce a re-read nor start its one-hour cooldown on it.
    await expect(new ApplianceSync(port).syncAppliances()).resolves.toBe(false);
  });

  it("returns true for an empty account — the cloud did answer", async () => {
    const port = new FakePort();
    port.getResponses.set("/api/homeappliances", { homeappliances: [] });
    await expect(new ApplianceSync(port).syncAppliances()).resolves.toBe(true);
  });
});

describe("ApplianceSync findings of the 2026-09-15 audit", () => {
  const ECO = "Dishcare.Dishwasher.Program.Eco50";
  const BASE = "/api/homeappliances/HA-1";

  /** A dishwasher with one program whose option is armed after the first sync. */
  async function armedDishwasher(): Promise<{ port: FakePort; sync: ApplianceSync }> {
    const port = new FakePort();
    appliance(port, "HA-1", "Spueler", { available: [ECO] });
    port.getResponses.set(`${BASE}/programs/available/${ECO}`, {
      key: ECO,
      options: [
        {
          key: "Cooking.Oven.Option.SetpointTemperature",
          type: "Int",
          unit: "°C",
          constraints: { min: 0, max: 86400 },
        },
      ],
    });
    port.getResponses.set(`${BASE}/programs/selected`, { key: ECO });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    expect(port.states.get("spueler-1.programs.selectedProgram")).toBe("eco50");
    return { port, sync };
  }

  it("keeps the selected program and its option gate when /programs/selected does not answer", async () => {
    const { port, sync } = await armedDishwasher();
    // The answer does not arrive — a timeout, a 5xx, the rate-limit pause, a busy
    // appliance: apiGet resolves undefined. Nothing is known, so nothing may be
    // written: the previous code wrote "" over the running program and disarmed
    // the gate, and no stream event corrects that (the stream reports changes).
    port.getResponses.delete(`${BASE}/programs/selected`);
    port.getResponses.delete(`${BASE}/programs/active`);
    port.stateWrites.length = 0;
    await sync.syncAppliances();
    expect(port.stateWrites.filter(w => w.id.startsWith("spueler-1.programs."))).toEqual([]);
    expect(port.states.get("spueler-1.programs.selectedProgram")).toBe("eco50");
    // The gate still lets the option through.
    await sync.handleWrite(`${NS}.spueler-1.options.setpointTemperature`, 600);
    expect(port.writes).toHaveLength(1);
  });

  it("writes an idle program and disarms the gate when the cloud says there is none", async () => {
    const { port, sync } = await armedDishwasher();
    // `null` is the cloud's "no program selected" (SDK.Error.NoProgramSelected).
    port.getResponses.set(`${BASE}/programs/selected`, null);
    await sync.syncAppliances();
    expect(port.states.get("spueler-1.programs.selectedProgram")).toBe("");
    await sync.handleWrite(`${NS}.spueler-1.options.setpointTemperature`, 600);
    expect(port.writes).toHaveLength(0);
  });

  it("clears a stale active program on the cloud's 'none', and keeps it when nothing is known", async () => {
    const { port, sync } = await armedDishwasher();
    port.getResponses.set(`${BASE}/programs/active`, { key: ECO });
    await sync.syncAppliances();
    expect(port.states.get("spueler-1.programs.activeProgram")).toBe("eco50");

    port.getResponses.delete(`${BASE}/programs/active`);
    await sync.syncAppliances();
    expect(port.states.get("spueler-1.programs.activeProgram")).toBe("eco50");

    port.getResponses.set(`${BASE}/programs/active`, null);
    await sync.syncAppliances();
    expect(port.states.get("spueler-1.programs.activeProgram")).toBe("");
  });

  it("maps a null program value from the stream to idle and disarms the gate", async () => {
    const { port, sync } = await armedDishwasher();
    port.getResponses.set(`${BASE}/programs/active`, { key: ECO });
    await sync.syncAppliances();
    // The type source declares both program roots as `ProgramKey | null`: null
    // IS "no program". Since the null-guard of 1.18.0 it was swallowed instead —
    // the datapoint kept the old name and the gate stayed armed.
    sync.handleStreamEvent({
      event: "NOTIFY",
      id: "HA-1",
      data: JSON.stringify({
        items: [
          { key: "BSH.Common.Root.SelectedProgram", value: null },
          { key: "BSH.Common.Root.ActiveProgram", value: null },
        ],
      }),
    });
    await flush();
    expect(port.states.get("spueler-1.programs.selectedProgram")).toBe("");
    expect(port.states.get("spueler-1.programs.activeProgram")).toBe("");
    await sync.handleWrite(`${NS}.spueler-1.options.setpointTemperature`, 600);
    expect(port.writes).toHaveLength(0);
  });

  it("leaves no marker green when the adapter stops in the middle of a pass", async () => {
    const port = new FakePort();
    for (const [haId, name] of [
      ["HA-1", "A"],
      ["HA-2", "B"],
      ["HA-3", "C"],
      ["HA-4", "D"],
    ]) {
      appliance(port, haId, name, { status: [] });
    }
    // The third appliance's status read hangs until released — the pass is
    // mid-flight when onUnload runs (stop, then the offline stamp).
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const original = port.apiGet.bind(port);
    port.apiGet = async (path: string): Promise<unknown> => {
      if (path === "/api/homeappliances/HA-3/status") {
        await gate;
      }
      return original(path);
    };
    const sync = new ApplianceSync(port);
    const pass = sync.syncAppliances();
    await flush();
    sync.stop();
    await sync.markAllUnreachable();
    const objectsAtStop = port.objects.size;
    const writesAtStop = port.stateWrites.length;
    release();
    await pass;

    // Measured before the fix: the pass kept writing after the stamp — two of
    // four markers true, devicesOnline 2 with connection false.
    const marker = (id: string): ioBroker.StateValue[] =>
      port.stateWrites.filter(w => w.id === `${id}.info.reachable`).map(w => w.val);
    for (const id of ["a-1", "b-2", "c-3"]) {
      expect(marker(id).at(-1)).toBe(false);
    }
    expect(
      port.stateWrites.slice(writesAtStop).filter(w => w.id.endsWith(".info.reachable") && w.val === true),
    ).toEqual([]);
    expect(port.stateWrites.filter(w => w.id === "info.devicesOnline").at(-1)?.val).toBe(0);
    // Nothing is created after the stop either — the fourth appliance never appears.
    expect(port.objects.size).toBe(objectsAtStop);
    expect(port.objects.has("d-4")).toBe(false);
  });

  it("refuses an 'online' that lands after the offline stamp", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "A", { status: [] });
    appliance(port, "HA-2", "C", { status: [] });
    // The stop hits while appliance C is still creating its catalog events —
    // BEFORE its online marker is written. Without the refusal, that marker
    // then lands on top of the offline stamp and C stays green.
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const original = port.extendObject.bind(port);
    port.extendObject = async (id: string, obj: ioBroker.PartialObject): Promise<unknown> => {
      if (id.startsWith("c-2.events.")) {
        await gate;
      }
      return original(id, obj);
    };
    const sync = new ApplianceSync(port);
    const pass = sync.syncAppliances();
    await flush();
    sync.stop();
    await sync.markAllUnreachable();
    release();
    await pass;
    expect(port.stateWrites.filter(w => w.id === "c-2.info.reachable" && w.val === true)).toEqual([]);
    expect(port.states.get("c-2.info.reachable")).toBe(false);
  });

  it("applies no further item of a step that was in flight when the adapter stopped", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "A", {
      status: [
        { key: "BSH.Common.Status.RemoteControlActive", value: true },
        { key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Run" },
      ],
    });
    // The stop hits while the first status item is being written; the second
    // item of the same response must not follow it into the tree.
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const original = port.setStateChanged.bind(port);
    port.setStateChanged = async (id: string, state: ioBroker.SettableState): Promise<unknown> => {
      if (id === "a-1.status.remoteControlActive") {
        await gate;
      }
      return original(id, state);
    };
    const sync = new ApplianceSync(port);
    const pass = sync.syncAppliances();
    await flush();
    sync.stop();
    await sync.markAllUnreachable();
    release();
    await pass;
    expect(port.states.has("a-1.status.operationState")).toBe(false);
    expect(port.objects.has("a-1.status.operationState")).toBe(false);
  });

  it("routes no stream event after stop()", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "A", { status: [] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    sync.stop();
    const before = port.stateWrites.length;
    sync.handleStreamEvent({
      event: "STATUS",
      id: "HA-1",
      data: JSON.stringify({
        items: [{ key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Run" }],
      }),
    });
    sync.handleStreamEvent({ event: "CONNECTED", id: "HA-1", data: JSON.stringify({ haId: "HA-1" }) });
    await flush();
    expect(port.stateWrites.length).toBe(before);
  });

  it("writes no false for a door, the running flag or an event when the item carries no value", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Waescher", { type: "Washer", status: [] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const send = (items: unknown[]): void =>
      sync.handleStreamEvent({ event: "STATUS", id: "HA-1", data: JSON.stringify({ items }) });
    send([
      { key: "BSH.Common.Status.DoorState", value: "BSH.Common.EnumType.DoorState.Open" },
      { key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Run" },
      { key: "LaundryCare.Washer.Event.IDos1FillLevelPoor", value: "BSH.Common.EnumType.EventPresentState.Present" },
    ]);
    await flush();
    expect(port.states.get("waescher-1.doors.door")).toBe(true);
    expect(port.states.get("waescher-1.status.programRunning")).toBe(true);
    expect(port.states.get("waescher-1.events.iDos1FillLevelPoor")).toBe(true);

    // The same keys without a value: measured before the fix, doorOpen and
    // programRunning went false and the alarm was cleared by an empty frame.
    port.stateWrites.length = 0;
    send([
      { key: "BSH.Common.Status.DoorState" },
      { key: "BSH.Common.Status.OperationState" },
      { key: "LaundryCare.Washer.Event.IDos1FillLevelPoor" },
    ]);
    await flush();
    expect(port.stateWrites).toEqual([]);
    expect(port.states.get("waescher-1.doors.door")).toBe(true);
    expect(port.states.get("waescher-1.status.programRunning")).toBe(true);
    expect(port.states.get("waescher-1.events.iDos1FillLevelPoor")).toBe(true);
  });

  it("reads no state value for datapoints that already sit in their place", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Waescher", {
      type: "Washer",
      status: [
        { key: "BSH.Common.Status.DoorState", value: "BSH.Common.EnumType.DoorState.Closed" },
        { key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Ready" },
        { key: "BSH.Common.Status.RemoteControlActive", value: true },
      ],
      settings: [{ key: "BSH.Common.Setting.PowerState", value: "BSH.Common.EnumType.PowerState.On" }],
    });
    await new ApplianceSync(port).syncAppliances();
    // A second start over that tree: nothing moves, so nothing is read.
    // Measured before the fix: one getState per datapoint per start (929 on
    // the full inventory) to find out that nothing was to be migrated.
    const restarted = new ApplianceSync(port);
    const deviceId = [...port.objects.entries()].find(([, o]) => (o as { type?: string }).type === "device")?.[0];
    expect(deviceId).toBe("waescher-1");
    port.primeDevices = { [`${NS}.waescher-1`]: port.objects.get("waescher-1") as ioBroker.Object };
    port.primeStates = Object.fromEntries(
      [...port.objects.entries()]
        .filter(([, o]) => (o as { type?: string }).type === "state")
        .map(([id, o]) => [`${NS}.${id}`, o as ioBroker.Object]),
    );
    port.getStateCalls.length = 0;
    port.logs.length = 0;
    await restarted.migrateRenamedStates();
    expect(port.getStateCalls).toEqual([]);
    // A crash in the migration reads nothing either — it must not pass for "nothing to move".
    expect(port.logs.filter(l => l.startsWith("warn"))).toEqual([]);
  });

  it("still writes nothing for a null value of any other key", async () => {
    const { port, sync } = await armedDishwasher();
    sync.handleStreamEvent({
      event: "STATUS",
      id: "HA-1",
      data: JSON.stringify({
        items: [{ key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Run" }],
      }),
    });
    await flush();
    expect(port.states.get("spueler-1.status.operationState")).toBe("run");
    sync.handleStreamEvent({
      event: "STATUS",
      id: "HA-1",
      data: JSON.stringify({ items: [{ key: "BSH.Common.Status.OperationState", value: null }] }),
    });
    await flush();
    expect(port.states.get("spueler-1.status.operationState")).toBe("run");
  });
});

describe("ApplianceSync read-back after a rejected write (2026-09-15, F8)", () => {
  const ECO = "Dishcare.Dishwasher.Program.Eco50";
  const BASE = "/api/homeappliances/HA-1";
  async function dishwasher(): Promise<{ port: FakePort; sync: ApplianceSync }> {
    const port = new FakePort();
    appliance(port, "HA-1", "Spueler", { available: [ECO] });
    port.getResponses.set(`${BASE}/programs/available/${ECO}`, {
      key: ECO,
      options: [
        {
          key: "Cooking.Oven.Option.SetpointTemperature",
          type: "Int",
          unit: "°C",
          constraints: { min: 0, max: 86400 },
        },
      ],
    });
    port.getResponses.set(`${BASE}/programs/selected`, {
      key: ECO,
      options: [{ key: "Cooking.Oven.Option.SetpointTemperature", value: 600 }],
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    expect(port.states.get("spueler-1.options.setpointTemperature")).toBe(600);
    return { port, sync };
  }

  it("re-reads the selected program once and restores a rejected option", async () => {
    const { port, sync } = await dishwasher();
    port.writeResult = { status: 409, ok: false, data: undefined, error: "SDK.Error.WrongOperationState" };
    port.getCalls.length = 0;
    await sync.handleWrite(`${NS}.spueler-1.options.setpointTemperature`, 900);
    expect(port.getCalls).toEqual([`${BASE}/programs/selected`]);
    expect(port.states.get("spueler-1.options.setpointTemperature")).toBe(600);
    expect(port.states.get("spueler-1.programs.selectedProgram")).toBe("eco50");
  });

  it("makes no read-back for a program start the appliance rejected (retried with defaults)", async () => {
    const { port, sync } = await dishwasher();
    port.writeResult = { status: 409, ok: false, data: undefined, error: "SDK.Error.WrongOperationState" };
    port.getCalls.length = 0;
    await sync.handleWrite(`${NS}.spueler-1.programs.start`, true);
    expect(port.getCalls).toEqual([]);
    expect(port.writes).toHaveLength(2); // the start and its retry with defaults
  });

  it("makes no read-back for a write that was never sent", async () => {
    const { port, sync } = await dishwasher();
    port.writeResult = undefined; // rate pause / not signed in
    port.getCalls.length = 0;
    await sync.handleWrite(`${NS}.spueler-1.options.setpointTemperature`, 900);
    expect(port.getCalls).toEqual([]);
  });
});

describe("findings of the 2026-09-24 audit", () => {
  it("F2: one appliance whose objects cannot be written does not cost the others", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Oven", { status: [] });
    appliance(port, "HA-2", "Dishwasher", { status: [] });
    const real = port.extendObject.bind(port);
    let failed = false;
    port.extendObject = (id: string, obj: ioBroker.PartialObject): Promise<unknown> => {
      if (!failed && id === "oven-1") {
        failed = true;
        return Promise.reject(new Error("objects db refused"));
      }
      return real(id, obj);
    };
    await expect(sync.syncAppliances()).resolves.toBe(true);
    // The second appliance is still read and built, and the pass completes.
    expect(port.getCalls).toContain("/api/homeappliances/HA-2/status");
    expect(port.objects.has("dishwasher-2")).toBe(true);
    // The sums are flushed (the pass completed); they count what was set up.
    expect(port.states.get("info.devicesTotal")).toBe(1);
    expect(port.logs).toContain("warn: Could not set up HA-1: objects db refused — the other appliances go on.");
  });
});

describe("findings of the 2026-09-24 audit — write path", () => {
  const base = "/api/homeappliances/HA-1";
  const dryerKey = "LaundryCare.Dryer.Option.DryingTarget";
  const wdKey = "LaundryCare.WasherDryer.Option.DryingTarget";
  const A = "LaundryCare.WasherDryer.Program.Cotton";
  const B = "LaundryCare.WasherDryer.Program.Mix";
  const dryerValues = ["IronDry", "CupboardDry"].map(v => `LaundryCare.Dryer.EnumType.DryingTarget.${v}`);
  const wdValues = ["IronDry", "CupboardDry"].map(v => `LaundryCare.WasherDryer.EnumType.DryingTargetWD.${v}`);

  /**
   * A washer-dryer whose two programs name the same option with different keys
   * (both families exist in the type source) — they share one state id.
   *
   * @param port the fake port
   */
  function washerDryer(port: FakePort): void {
    port.getResponses.set("/api/homeappliances", {
      homeappliances: [{ haId: "HA-1", name: "WD", connected: true, type: "WasherDryer", enumber: "WD" }],
    });
    port.getResponses.set(`${base}/status`, { status: [] });
    port.getResponses.set(`${base}/settings`, { settings: [] });
    port.getResponses.set(`${base}/commands`, { commands: [] });
    port.getResponses.set(`${base}/programs/available`, { programs: [{ key: A }, { key: B }] });
    port.getResponses.set(`${base}/programs/available/${encodeURIComponent(A)}`, {
      key: A,
      options: [{ key: dryerKey, type: "Enum", constraints: { allowedvalues: dryerValues } }],
    });
    port.getResponses.set(`${base}/programs/available/${encodeURIComponent(B)}`, {
      key: B,
      options: [{ key: wdKey, type: "Enum", constraints: { allowedvalues: wdValues } }],
    });
    port.getResponses.set(`${base}/programs/selected`, { key: A, options: [] });
    port.getResponses.set(`${base}/programs/active`, {});
  }

  it("F4: a tolerant spelling goes out with the next start and the appliance confirms it in the datapoint's form", async () => {
    const port = new FakePort();
    washerDryer(port);
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    port.writes.length = 0;
    port.userWrite("wd-1.options.dryingTarget", "IRONDRY");
    await sync.handleWrite(`${NS}.wd-1.options.dryingTarget`, "IRONDRY");
    expect(port.writes.at(-1)?.body).toEqual({ key: dryerKey, value: dryerValues[0] });
    // Unconfirmed, the start still finds the option in the user's spelling.
    await sync.handleWrite(`${NS}.wd-1.programs.start`, true);
    expect(port.writes.at(-1)?.body).toEqual({ key: A, options: [{ key: dryerKey, value: dryerValues[0] }] });
    // Confirmed as "irondry", not verbatim.
    await notify(sync, [{ key: dryerKey, value: dryerValues[0] }]);
    expect(port.states.get("wd-1.options.dryingTarget")).toBe("irondry");
    expect(port.acks.get("wd-1.options.dryingTarget")).toBe(true);
  });

  it("F4: a full program key goes out with the start and the appliance confirms it as the short value", async () => {
    const port = new FakePort();
    washerDryer(port);
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    port.userWrite("wd-1.programs.selectedProgram", B);
    await sync.handleWrite(`${NS}.wd-1.programs.selectedProgram`, B);
    port.writes.length = 0;
    await sync.handleWrite(`${NS}.wd-1.programs.start`, true);
    expect(port.writes.at(-1)?.body?.key).toBe(B);
    await notify(sync, [{ key: "BSH.Common.Root.SelectedProgram", value: B }]);
    expect(port.states.get("wd-1.programs.selectedProgram")).toBe("mix");
    expect(port.acks.get("wd-1.programs.selectedProgram")).toBe(true);
  });

  it("keeps the options of the selected program when the appliance refuses another one and nothing answers the read after it", async () => {
    const port = new FakePort();
    washerDryer(port);
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    port.writeResults = [{ status: 409, ok: false, data: undefined, error: "SDK.Error.WrongOperationState" }];
    port.getResponses.delete(`${base}/programs/selected`);
    await sync.handleWrite(`${NS}.wd-1.programs.selectedProgram`, B);
    expect(port.writes.at(-1)?.body?.key).toBe(B);
    await sync.handleWrite(`${NS}.wd-1.options.dryingTarget`, "irondry");
    expect(port.writes.at(-1)?.body).toEqual({ key: dryerKey, value: dryerValues[0] });
  });

  it("F6: an option goes out with the selected program's own key and value family", async () => {
    const port = new FakePort();
    washerDryer(port);
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    // Program B is chosen at the appliance — it names the option with the WasherDryer key.
    sync.handleStreamEvent({
      event: "NOTIFY",
      data: JSON.stringify({ haId: "HA-1", items: [{ key: "BSH.Common.Root.SelectedProgram", value: B }] }),
      id: undefined,
    });
    await flush();
    port.writes.length = 0;
    port.userWrite("wd-1.options.dryingTarget", "irondry");
    await sync.handleWrite(`${NS}.wd-1.options.dryingTarget`, "irondry");
    // Measured before: the WasherDryer key with the Dryer family's value.
    expect(port.writes.at(-1)?.path).toBe(`${base}/programs/selected/options/${wdKey}`);
    expect(port.writes.at(-1)?.body).toEqual({ key: wdKey, value: wdValues[0] });
    await sync.handleWrite(`${NS}.wd-1.programs.start`, true);
    expect(port.writes.at(-1)?.body?.options).toEqual([{ key: wdKey, value: wdValues[0] }]);
  });

  it("F7: two programs ending in the same word stay two entries, both selectable", async () => {
    const port = new FakePort();
    const heat = "Cooking.Oven.Program.HeatingMode.DoughProving";
    const steam = "Cooking.Oven.Program.SteamModes.DoughProving";
    port.getResponses.set("/api/homeappliances", {
      homeappliances: [{ haId: "HA-1", name: "Oven", connected: true, type: "Oven", enumber: "OV" }],
    });
    port.getResponses.set(`${base}/status`, { status: [] });
    port.getResponses.set(`${base}/settings`, { settings: [] });
    port.getResponses.set(`${base}/commands`, { commands: [] });
    port.getResponses.set(`${base}/programs/available`, { programs: [{ key: heat }, { key: steam }] });
    port.getResponses.set(`${base}/programs/available/${encodeURIComponent(heat)}`, { key: heat, options: [] });
    port.getResponses.set(`${base}/programs/available/${encodeURIComponent(steam)}`, { key: steam, options: [] });
    port.getResponses.set(`${base}/programs/selected`, null);
    port.getResponses.set(`${base}/programs/active`, null);
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const states = port.objects.get("ov-1.programs.selectedProgram")?.common as { states: Record<string, string> };
    expect(Object.keys(states.states)).toEqual(["", "heatingmode.doughproving", "steammodes.doughproving"]);

    port.writes.length = 0;
    await sync.handleWrite(`${NS}.ov-1.programs.selectedProgram`, "steammodes.doughproving");
    expect(port.writes.at(-1)?.body).toEqual({ key: steam });

    // Chosen at the appliance: the stream's value lands in the list-unique form.
    sync.handleStreamEvent({
      event: "NOTIFY",
      data: JSON.stringify({ haId: "HA-1", items: [{ key: "BSH.Common.Root.SelectedProgram", value: heat }] }),
      id: undefined,
    });
    await flush();
    expect(port.states.get("ov-1.programs.selectedProgram")).toBe("heatingmode.doughproving");

    // The bare word names neither program: not sent, and the user is told what to write.
    port.writes.length = 0;
    await sync.handleWrite(`${NS}.ov-1.programs.selectedProgram`, "doughproving");
    expect(port.writes).toEqual([]);
    expect(
      port.logs.some(l => l.startsWith("warn:") && l.includes("heatingmode.doughproving, steammodes.doughproving")),
    ).toBe(true);
  });
});

describe("a program list that changes", () => {
  it("shows the program under the name the new list gives it", async () => {
    const port = new FakePort();
    const heat = "Cooking.Oven.Program.HeatingMode.DoughProving";
    const steam = "Cooking.Oven.Program.SteamModes.DoughProving";
    appliance(port, "HA-1", "Ov", { type: "Oven", available: [heat, steam] });
    port.getResponses.set("/api/homeappliances/HA-1/programs/selected", { key: heat });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    expect(port.states.get("ov-1.programs.selectedProgram")).toBe("heatingmode.doughproving");
    // The second program of that name is gone: the plain name is unique again.
    port.getResponses.set("/api/homeappliances/HA-1/programs/available", { programs: [{ key: heat }] });
    await sync.syncAppliances();
    const list = (port.objects.get("ov-1.programs.selectedProgram")?.common as ioBroker.StateCommon).states;
    expect(Object.keys(list as object)).toEqual(["", "doughproving"]);
    expect(port.states.get("ov-1.programs.selectedProgram")).toBe("doughproving");
  });
});

describe("findings of the 2026-09-24 audit — re-reads", () => {
  const base = "/api/homeappliances/HA-1";
  const connected = (sync: ApplianceSync, ev = "CONNECTED"): void =>
    sync.handleStreamEvent({ event: ev, data: JSON.stringify({ haId: "HA-1" }), id: undefined });

  /**
   * Hold one path's answer until released — a read in flight.
   *
   * @param port the fake port
   * @param path the path to hold
   * @returns release() to let the held answer through
   */
  function hold(port: FakePort, path: string): { release: () => void } {
    const real = port.apiGet.bind(port);
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let held = false;
    port.apiGet = (p: string): Promise<unknown> => {
      if (p === path && !held) {
        held = true;
        port.getCalls.push(p);
        return gate.then(() => {
          port.getCalls.pop();
          return real(p);
        });
      }
      return real(p);
    };
    return { release: () => release() };
  }

  /**
   * A dishwasher with an empty tree, synced once, wired like main wires the sync.
   *
   * @returns the port and the sync
   */
  async function ready(): Promise<{ port: FakePort; sync: ApplianceSync }> {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    port.sync = sync;
    appliance(port, "HA-1", "Spueler", {
      status: [{ key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Run" }],
      settings: [],
      commands: [],
    });
    await sync.syncAppliances();
    port.getCalls.length = 0;
    return { port, sync };
  }

  it("A1: a full read cancels a 'not ready' re-read that is still armed", async () => {
    const { port, sync } = await ready();
    port.notReadyPaths.add(`${base}/status`);
    connected(sync);
    await flush();
    expect(port.pendingTimers().map(t => t.ms)).toEqual([30_000]);
    port.notReadyPaths.clear();
    // Another pass (the outage re-read) reads the appliance fully in the meantime.
    await sync.syncAppliances();
    // Before: the timer fired anyway and cost a second full pass.
    expect(port.pendingTimers()).toEqual([]);
  });

  it("A2: going offline while the read is on its way arms no re-read", async () => {
    const { port, sync } = await ready();
    port.notReadyPaths.add(`${base}/status`);
    const held = hold(port, `${base}/status`);
    connected(sync);
    await flush();
    connected(sync, "DISCONNECTED");
    await flush();
    held.release();
    await flush();
    expect(port.pendingTimers()).toEqual([]);
  });

  it("A3/B7: a reconnect during a running pass is followed by one more pass", async () => {
    const { port, sync } = await ready();
    const held = hold(port, `${base}/status`);
    connected(sync);
    await flush();
    connected(sync, "DISCONNECTED");
    connected(sync);
    await flush();
    held.release();
    await flush();
    await flush();
    // Before: the second CONNECTED was dropped by the serialisation — one read only.
    expect(port.getCalls.filter(p => p === `${base}/status`)).toHaveLength(2);
  });

  it("F16: an older REST answer does not put back a value the stream already replaced", async () => {
    const { port, sync } = await ready();
    const held = hold(port, `${base}/status`);
    connected(sync);
    await flush();
    sync.handleStreamEvent({
      event: "STATUS",
      data: JSON.stringify({
        haId: "HA-1",
        items: [{ key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Finished" }],
      }),
      id: undefined,
    });
    await flush();
    expect(port.states.get("spueler-1.status.operationState")).toBe("finished");
    held.release(); // the /status answer from before the stream event: "run"
    await flush();
    expect(port.states.get("spueler-1.status.operationState")).toBe("finished");
  });

  it("A6: 'not ready' on the program list costs no request for the selected and active program", async () => {
    const { port, sync } = await ready();
    port.notReadyPaths.add(`${base}/programs/available`);
    connected(sync);
    await flush();
    expect(port.getCalls).not.toContain(`${base}/programs/selected`);
    expect(port.getCalls).not.toContain(`${base}/programs/active`);
  });
});

describe("findings of the 2026-09-24 audit — sync edges", () => {
  const base = "/api/homeappliances/HA-1";
  const connected = (sync: ApplianceSync, ev = "CONNECTED"): void =>
    sync.handleStreamEvent({ event: ev, data: JSON.stringify({ haId: "HA-1" }), id: undefined });

  it("F10: a value-less setting keeps its number type and its reading", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    port.sync = sync;
    const key = "BSH.Common.Setting.AmbientLightBrightness";
    appliance(port, "HA-1", "Spueler", { status: [], settings: [{ key, value: 40, type: "Double" }], commands: [] });
    port.getResponses.set(`${base}/settings/${encodeURIComponent(key)}`, { key, type: "Double", constraints: {} });
    await sync.syncAppliances();
    expect(port.objects.get("spueler-1.settings.ambientLightBrightness")?.common).toMatchObject({ type: "number" });
    // The next read carries the key only.
    port.getResponses.set(`${base}/settings`, { settings: [{ key }] });
    connected(sync);
    await flush();
    expect(port.objects.get("spueler-1.settings.ambientLightBrightness")?.common).toMatchObject({ type: "number" });
    expect(port.states.get("spueler-1.settings.ambientLightBrightness")).toBe(40);
  });

  it("F11: a re-paired appliance gets its device object again", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Spueler", { status: [], settings: [], commands: [] });
    await sync.syncAppliances();
    connected(sync, "DEPAIRED");
    await flush();
    expect(port.objects.has("spueler-1")).toBe(false);
    connected(sync, "PAIRED");
    await flush();
    await flush();
    expect(port.objects.get("spueler-1")?.type).toBe("device");
  });

  it("B9: a migration within one channel keeps the channel it moved into", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.fridge`]: {
        _id: "",
        type: "device",
        common: {},
        native: { haId: "HA-1", type: "FridgeFreezer" },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.fridge.status.state`]: {
        _id: "",
        type: "state",
        common: { name: "State", type: "string", role: "text", read: true, write: false },
        native: { bshKey: "BSH.Common.Status.OperationState" },
      } as unknown as ioBroker.Object,
    };
    port.objects.set("fridge.status", { type: "channel", common: { name: "status" }, native: {} });
    port.states.set("fridge.status.state", "run");
    const sync = new ApplianceSync(port);
    await sync.migrateRenamedStates();
    expect(port.objects.has("fridge.status.operationState")).toBe(true);
    // Before: the old id was the channel's only state, so the channel was deleted
    // — with the new datapoint inside it.
    expect(port.objects.has("fridge.status")).toBe(true);
  });

  it("B11: a stop while a definition read is on its way writes nothing after it", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    const programKey = "Dishcare.Dishwasher.Program.Eco50";
    port.getResponses.set(`${base}/programs/available/${encodeURIComponent(programKey)}`, {
      key: programKey,
      options: [{ key: "BSH.Common.Option.StartInRelative", type: "Int", constraints: { min: 0, max: 100 } }],
    });
    port.onGet = path => {
      if (path.includes("/programs/available/")) {
        sync.stop();
      }
    };
    port.extendCalls.length = 0;
    await sync.programOptions.activateProgramOptions("spueler", "HA-1", programKey);
    expect(port.extendCalls).toEqual([]);
  });

  it("B12: an appliance removed during its pass leaves no orphans", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Spueler", { status: [], settings: [], commands: [] });
    await sync.syncAppliances();
    port.getResponses.set(`${base}/settings`, {
      settings: [{ key: "BSH.Common.Setting.ChildLock", value: true, type: "Boolean" }],
    });
    port.onGet = path => {
      if (path === `${base}/status`) {
        connected(sync, "DEPAIRED");
      }
    };
    connected(sync);
    await flush();
    await flush();
    expect(port.objects.has("spueler-1.settings.childLock")).toBe(false);
    expect([...port.objects.keys()].filter(k => k.startsWith("spueler-1"))).toEqual([]);
  });

  it("B13: a definition refused for good is not asked again on every reconnect; a transient one is", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    port.sync = sync;
    const refused = "BSH.Common.Setting.Refused";
    const flaky = "BSH.Common.Setting.Flaky";
    appliance(port, "HA-1", "Spueler", {
      status: [],
      settings: [
        { key: refused, value: true },
        { key: flaky, value: true },
      ],
      commands: [],
    });
    port.refusedPaths.add(`${base}/settings/${encodeURIComponent(refused)}`);
    // No answer at all for the flaky one — a transient miss.
    port.getResponses.delete(`${base}/settings/${encodeURIComponent(flaky)}`);
    await sync.syncAppliances();
    port.getCalls.length = 0;
    connected(sync);
    await flush();
    expect(port.getCalls).not.toContain(`${base}/settings/${encodeURIComponent(refused)}`);
    // A transient failure (no answer, no refusal) is asked again next time.
    expect(port.getCalls).toContain(`${base}/settings/${encodeURIComponent(flaky)}`);
  });
});

describe("findings of the 2026-09-24 audit — interrupted tree move (B8)", () => {
  it("resumes a move that was interrupted instead of moving to a third id", async () => {
    const port = new FakePort();
    const legacyId = "geschirrspueler";
    const schemeId = "sx87tx02ce-60";
    const native = { haId: "HA-1", type: "Dishwasher", enumber: "SX87TX02CE/60", vib: "SX87TX02CE" };
    port.primeDevices = {
      [`${NS}.${legacyId}`]: {
        _id: "",
        type: "device",
        common: { name: "Spüler" },
        native,
      } as unknown as ioBroker.Object,
      [`${NS}.${schemeId}`]: {
        _id: "",
        type: "device",
        common: { name: "Spüler" },
        native,
      } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.${legacyId}.settings.childLock`]: {
        _id: "",
        type: "state",
        common: { name: "Kindersicherung", type: "boolean", role: "switch", read: true, write: true },
        native: { bshKey: "BSH.Common.Setting.ChildLock" },
      } as unknown as ioBroker.Object,
    };
    for (const map of [port.primeDevices, port.primeStates]) {
      for (const [fullId, obj] of Object.entries(map)) {
        port.objects.set(fullId.slice(`${NS}.`.length), obj);
      }
    }
    port.states.set(`${legacyId}.settings.childLock`, true);
    const sync = new ApplianceSync(port);
    await sync.migrateDeviceIds();
    // The tree the interrupted 1.23 move went to is the one kept; it moves on to the current
    // rule, and what only the leftover held arrives there too.
    const finalId = "sx87tx02ce-1";
    expect(port.objects.has(`${finalId}.settings.childLock`)).toBe(true);
    expect(port.states.get(`${finalId}.settings.childLock`)).toBe(true);
    expect(port.objects.has(legacyId)).toBe(false);
    expect(port.objects.has(schemeId)).toBe(false);
    // Before: a third tree under a suffixed id — a phantom appliance offline forever.
    expect([...port.objects.keys()].filter(k => !k.includes("."))).toEqual([finalId]);
  });
});

describe("findings of the 2026-09-24 audit — program list (B10)", () => {
  it("a refused list does not widen the dropdown with programs the appliance no longer offers", async () => {
    const port = new FakePort();
    const a = "Dishcare.Dishwasher.Program.Eco50";
    const b = "Dishcare.Dishwasher.Program.Auto2";
    const gone = "Dishcare.Dishwasher.Program.Quick45";
    port.primeDevices = {
      [`${NS}.spueler`]: {
        _id: "",
        type: "device",
        common: {},
        native: {
          haId: "HA-1",
          type: "Dishwasher",
          enumber: "Spueler",
          // The cache still knows a program from an earlier firmware.
          programOptions: Object.fromEntries([a, b, gone].map(k => [k, { ids: [], keys: {}, v: 7 }])),
        },
      } as unknown as ioBroker.Object,
    };
    const sync = new ApplianceSync(port);
    port.sync = sync;
    await sync.primeFromObjects();
    appliance(port, "HA-1", "Spueler", { status: [], settings: [], commands: [], available: [a, b] });
    await sync.syncAppliances();
    const states = (): string[] =>
      Object.keys((port.objects.get("spueler.programs.selectedProgram")?.common as { states: object }).states);
    expect(states()).toEqual(["", "eco50", "auto2"]);
    // A program runs: the list is refused, the selected program is read.
    port.getResponses.delete("/api/homeappliances/HA-1/programs/available");
    sync.handleStreamEvent({ event: "CONNECTED", data: JSON.stringify({ haId: "HA-1" }), id: undefined });
    await flush();
    expect(states()).toEqual(["", "eco50", "auto2"]);
  });
});

describe("findings of the 2026-09-24 audit — stream and catalog (D6, D7)", () => {
  it("D6: a CONNECTED without a JSON body still reads the appliance its SSE id names", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Spueler", { status: [], settings: [], commands: [] });
    await sync.syncAppliances();
    port.getCalls.length = 0;
    sync.handleStreamEvent({ event: "CONNECTED", data: "", id: "HA-1" });
    await flush();
    expect(port.getCalls).toContain("/api/homeappliances/HA-1/status");
  });

  it("D7: an existing misc.eventPresentState moves to events.unnamedEvent on its own", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.spueler`]: {
        _id: "",
        type: "device",
        common: {},
        native: { haId: "HA-1", type: "Dishwasher" },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.spueler.misc.eventPresentState`]: {
        _id: "",
        type: "state",
        common: { name: "Misc", type: "string", role: "text", read: true, write: false },
        native: { bshKey: "BSH.Common.EnumType.EventPresentState" },
      } as unknown as ioBroker.Object,
    };
    port.objects.set("spueler.misc", { type: "channel", common: { name: "misc" }, native: {} });
    port.states.set("spueler.misc.eventPresentState", "present");
    const sync = new ApplianceSync(port);
    await sync.migrateRenamedStates();
    expect(port.objects.get("spueler.events.unnamedEvent")?.common).toMatchObject({ type: "boolean" });
    expect(port.objects.has("spueler.misc.eventPresentState")).toBe(false);
    expect(port.objects.has("spueler.misc")).toBe(false);
  });

  it("an existing status.wiFiSignalStrength moves to info.wifiSignal with its value (krobi 2026-12-17)", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.spueler`]: {
        _id: "",
        type: "device",
        common: {},
        native: { haId: "HA-1", type: "Dishwasher" },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.spueler.status.wiFiSignalStrength`]: {
        _id: "",
        type: "state",
        common: { name: "WiFi signal strength", type: "number", role: "value", read: true, write: false },
        native: { bshKey: "BSH.Common.Status.WiFiSignalStrength" },
      } as unknown as ioBroker.Object,
    };
    port.objects.set("spueler.status", { type: "channel", common: { name: "status" }, native: {} });
    port.states.set("spueler.status.wiFiSignalStrength", -58);
    const sync = new ApplianceSync(port);
    await sync.migrateRenamedStates();
    expect(port.objects.get("spueler.info.wifiSignal")?.common).toMatchObject({ role: "value.rssi", unit: "dBm" });
    expect(port.states.get("spueler.info.wifiSignal")).toBe(-58);
    expect(port.objects.has("spueler.status.wiFiSignalStrength")).toBe(false);
  });
});

describe("findings of the 2026-09-24 audit — rules the needle run showed untested", () => {
  const base = "/api/homeappliances/HA-1";
  const connected = (sync: ApplianceSync, ev = "CONNECTED"): void =>
    sync.handleStreamEvent({ event: ev, data: JSON.stringify({ haId: "HA-1" }), id: undefined });

  /**
   * Hold one path's answer until released — a read in flight.
   *
   * @param port the fake port
   * @param path the path to hold
   * @returns release() to let the held answer through
   */
  function hold(port: FakePort, path: string): { release: () => void } {
    const real = port.apiGet.bind(port);
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let held = false;
    port.apiGet = (p: string): Promise<unknown> => {
      if (p === path && !held) {
        held = true;
        const answer = real(p);
        return gate.then(() => answer);
      }
      return real(p);
    };
    return { release: () => release() };
  }

  it("A2: a due re-read skips an appliance the account list meanwhile reported offline", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    port.sync = sync;
    appliance(port, "HA-1", "Spueler", { status: [], settings: [], commands: [] });
    await sync.syncAppliances();
    port.notReadyPaths.add(`${base}/status`);
    connected(sync);
    await flush();
    expect(port.pendingTimers().map(t => t.ms)).toEqual([30_000]);
    // The outage re-read lists it as switched off — no read, no cancel.
    port.getResponses.set("/api/homeappliances", {
      homeappliances: [{ haId: "HA-1", name: "Spueler", connected: false, type: "Dishwasher", enumber: "Spueler" }],
    });
    await sync.syncAppliances();
    port.notReadyPaths.clear();
    port.getCalls.length = 0;
    port.fire();
    await flush();
    expect(port.getCalls).not.toContain(`${base}/status`);
  });

  it("A6: 'not ready' on one setting's definition ends the settings loop", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    port.sync = sync;
    const first = "BSH.Common.Setting.ChildLock";
    const second = "BSH.Common.Setting.PowerState";
    appliance(port, "HA-1", "Spueler", {
      status: [],
      settings: [
        { key: first, value: true },
        { key: second, value: "BSH.Common.EnumType.PowerState.On" },
      ],
      commands: [],
    });
    port.notReadyPaths.add(`${base}/settings/${encodeURIComponent(first)}`);
    await sync.syncAppliances();
    expect(port.getCalls).not.toContain(`${base}/settings/${encodeURIComponent(second)}`);
  });

  it("A6: 'not ready' on one program's definition ends the definition loop", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    port.sync = sync;
    const a = "Dishcare.Dishwasher.Program.Eco50";
    const b = "Dishcare.Dishwasher.Program.Auto2";
    appliance(port, "HA-1", "Spueler", { status: [], settings: [], commands: [], available: [a, b] });
    port.notReadyPaths.add(`${base}/programs/available/${encodeURIComponent(a)}`);
    await sync.syncAppliances();
    expect(port.getCalls).not.toContain(`${base}/programs/available/${encodeURIComponent(b)}`);
  });

  it("B13: a program definition refused for good is not asked again on every reconnect", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    port.sync = sync;
    const refused = "Dishcare.Dishwasher.Program.Refused";
    appliance(port, "HA-1", "Spueler", { status: [], settings: [], commands: [], available: [refused] });
    const defPath = `${base}/programs/available/${encodeURIComponent(refused)}`;
    port.refusedPaths.add(defPath);
    await sync.syncAppliances();
    expect(port.getCalls).toContain(defPath);
    port.getCalls.length = 0;
    connected(sync);
    await flush();
    expect(port.getCalls).toContain(`${base}/programs/available`);
    expect(port.getCalls).not.toContain(defPath);
  });

  it("F16: an older REST answer does not move the option gate back to the program it names", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    port.sync = sync;
    const dryerKey = "LaundryCare.Dryer.Option.DryingTarget";
    const wdKey = "LaundryCare.WasherDryer.Option.DryingTarget";
    const A = "LaundryCare.WasherDryer.Program.Cotton";
    const B = "LaundryCare.WasherDryer.Program.Mix";
    const dryerValues = ["IronDry"].map(v => `LaundryCare.Dryer.EnumType.DryingTarget.${v}`);
    const wdValues = ["IronDry"].map(v => `LaundryCare.WasherDryer.EnumType.DryingTargetWD.${v}`);
    port.getResponses.set("/api/homeappliances", {
      homeappliances: [{ haId: "HA-1", name: "WD", connected: true, type: "WasherDryer", enumber: "WD" }],
    });
    port.getResponses.set(`${base}/status`, { status: [] });
    port.getResponses.set(`${base}/settings`, { settings: [] });
    port.getResponses.set(`${base}/commands`, { commands: [] });
    port.getResponses.set(`${base}/programs/available`, { programs: [{ key: A }, { key: B }] });
    port.getResponses.set(`${base}/programs/available/${encodeURIComponent(A)}`, {
      key: A,
      options: [{ key: dryerKey, type: "Enum", constraints: { allowedvalues: dryerValues } }],
    });
    port.getResponses.set(`${base}/programs/available/${encodeURIComponent(B)}`, {
      key: B,
      options: [{ key: wdKey, type: "Enum", constraints: { allowedvalues: wdValues } }],
    });
    port.getResponses.set(`${base}/programs/selected`, { key: A, options: [] });
    port.getResponses.set(`${base}/programs/active`, {});
    await sync.syncAppliances();
    // A reconnect reads /programs/selected (still "A") while the stream reports B.
    const held = hold(port, `${base}/programs/selected`);
    connected(sync);
    await flush();
    sync.handleStreamEvent({
      event: "NOTIFY",
      data: JSON.stringify({ haId: "HA-1", items: [{ key: "BSH.Common.Root.SelectedProgram", value: B }] }),
      id: undefined,
    });
    await flush();
    held.release();
    await flush();
    port.writes.length = 0;
    await sync.handleWrite(`${NS}.wd-1.options.dryingTarget`, "irondry");
    expect(port.writes.at(-1)?.body).toEqual({ key: wdKey, value: wdValues[0] });
  });

  it("B10: a refused program list still shows that nothing is selected any more", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    port.sync = sync;
    const a = "Dishcare.Dishwasher.Program.Eco50";
    appliance(port, "HA-1", "Spueler", { status: [], settings: [], commands: [], available: [a] });
    port.getResponses.set(`${base}/programs/available/${encodeURIComponent(a)}`, { key: a, options: [] });
    port.getResponses.set(`${base}/programs/selected`, { key: a, options: [] });
    await sync.syncAppliances();
    expect(port.states.get("spueler-1.programs.selectedProgram")).toBe("eco50");
    // The list is refused (the list keeps its entries), and nothing is selected any more.
    port.getResponses.delete(`${base}/programs/available`);
    port.getResponses.set(`${base}/programs/selected`, null);
    connected(sync);
    await flush();
    expect(port.states.get("spueler-1.programs.selectedProgram")).toBe("");
    // … and the dropdown keeps what the last list offered.
    const common = port.objects.get("spueler-1.programs.selectedProgram")?.common as { states?: object; type?: string };
    expect(Object.keys(common.states ?? {})).toEqual(["", "eco50"]);
  });

  it("a program chosen at the appliance stands against an older answer, also when the list is refused", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    port.sync = sync;
    const [a, b] = ["Dishcare.Dishwasher.Program.Eco50", "Dishcare.Dishwasher.Program.Quick45"];
    appliance(port, "HA-1", "Spueler", { status: [], settings: [], commands: [], available: [a, b] });
    port.getResponses.set(`${base}/programs/selected`, { key: a, options: [] });
    await sync.syncAppliances();
    expect(port.states.get("spueler-1.programs.selectedProgram")).toBe("eco50");

    // The next pass asks, somebody turns the dial, and only then the older answer arrives.
    port.getResponses.delete(`${base}/programs/available`);
    const held = hold(port, `${base}/programs/selected`);
    connected(sync);
    await flush();
    await notify(sync, [{ key: "BSH.Common.Root.SelectedProgram", value: b }]);
    expect(port.states.get("spueler-1.programs.selectedProgram")).toBe("quick45");
    held.release();
    await flush();
    expect(port.states.get("spueler-1.programs.selectedProgram")).toBe("quick45");
  });

  it("B8: resuming an interrupted move keeps what already arrived, with its value", async () => {
    const port = new FakePort();
    const legacyId = "geschirrspueler";
    const schemeId = "sx87tx02ce-60";
    const native = { haId: "HA-1", type: "Dishwasher", enumber: "SX87TX02CE/60", vib: "SX87TX02CE" };
    const childLock = {
      _id: "",
      type: "state",
      common: { name: "Kindersicherung", type: "boolean", role: "switch", read: true, write: true },
      native: { bshKey: "BSH.Common.Setting.ChildLock" },
    } as unknown as ioBroker.Object;
    port.primeDevices = {
      [`${NS}.${legacyId}`]: { _id: "", type: "device", common: {}, native } as unknown as ioBroker.Object,
      [`${NS}.${schemeId}`]: { _id: "", type: "device", common: {}, native } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.${legacyId}.settings.childLock`]: childLock,
      [`${NS}.${schemeId}.settings.childLock`]: childLock,
    };
    for (const map of [port.primeDevices, port.primeStates]) {
      for (const [fullId, obj] of Object.entries(map)) {
        port.objects.set(fullId.slice(`${NS}.`.length), obj);
      }
    }
    // Moved before the interruption and changed since; the leftover holds the old value.
    port.states.set(`${schemeId}.settings.childLock`, false);
    port.states.set(`${legacyId}.settings.childLock`, true);
    const sync = new ApplianceSync(port);
    await sync.migrateDeviceIds();
    const finalId = "sx87tx02ce-1";
    expect(port.states.get(`${finalId}.settings.childLock`)).toBe(false);
    expect(port.objects.has(legacyId)).toBe(false);
    expect([...port.objects.keys()].filter(k => !k.includes("."))).toEqual([finalId]);
  });

  it("B11: a stop while the first of two expanded states is written creates no second one", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, "HA-1", "Ofen", {
      type: "Oven",
      status: [{ key: "BSH.Common.Status.DoorState", value: "BSH.Common.EnumType.DoorState.Locked" }],
      settings: [],
      commands: [],
    });
    const real = port.extendObject.bind(port);
    port.extendObject = (id: string, obj: ioBroker.PartialObject): Promise<unknown> => {
      if (id === "ofen-1.doors.door") {
        sync.stop();
      }
      return real(id, obj);
    };
    await sync.syncAppliances();
    expect(port.objects.has("ofen-1.doors.door")).toBe(true);
    expect(port.objects.has("ofen-1.doors.doorLocked")).toBe(false);
  });

  it("B11: a stop while a setting definition is read does not persist the definition cache", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    const key = "BSH.Common.Setting.ChildLock";
    appliance(port, "HA-1", "Spueler", { status: [], settings: [{ key, value: true }], commands: [] });
    port.getResponses.set(`${base}/settings/${encodeURIComponent(key)}`, { key, type: "Boolean", constraints: {} });
    const persisted: unknown[] = [];
    const real = port.extendObject.bind(port);
    port.extendObject = (id: string, obj: ioBroker.PartialObject): Promise<unknown> => {
      if ((obj.native as { settingDefs?: unknown } | undefined)?.settingDefs !== undefined) {
        persisted.push(obj.native);
      }
      return real(id, obj);
    };
    port.onGet = path => {
      if (path === `${base}/settings/${encodeURIComponent(key)}`) {
        sync.stop();
      }
    };
    await sync.syncAppliances();
    expect(persisted).toEqual([]);
  });

  it("B11: a stop while a program definition is read seeds no option value", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    const programKey = "Dishcare.Dishwasher.Program.Eco50";
    port.getResponses.set(`${base}/programs/available/${encodeURIComponent(programKey)}`, {
      key: programKey,
      options: [
        { key: "BSH.Common.Option.StartInRelative", type: "Int", constraints: { min: 0, max: 100, default: 30 } },
      ],
    });
    port.onGet = path => {
      if (path.includes("/programs/available/")) {
        sync.stop();
      }
    };
    await sync.programOptions.activateProgramOptions("spueler", "HA-1", programKey);
    expect([...port.states.keys()].filter(k => k.includes(".options."))).toEqual([]);
  });

  it("B11: a stop while the commands are read relabels no existing button", async () => {
    const key = "Cooking.Oven.Command.Unlisted";
    const id = "geschirrspueler.commands.unlisted";
    /**
     * A synced appliance whose command button carries the cloud's older name.
     *
     * @param stopOnCommands whether the stop comes while the command list is read
     * @returns the ids the sync wrote objects for
     */
    const run = async (stopOnCommands: boolean): Promise<string[]> => {
      const port = new FakePort();
      const sync = new ApplianceSync(port);
      const stale = {
        _id: "",
        type: "state",
        common: { name: "Old cloud name", type: "boolean", role: "button", read: false, write: true },
        native: { bshKey: key, nameSource: "api" },
      } as unknown as ioBroker.Object;
      port.primeDevices = {
        [`${NS}.geschirrspueler`]: {
          _id: "",
          type: "device",
          common: {},
          native: { haId: "HA-1" },
        } as unknown as ioBroker.Object,
      };
      port.primeStates = { [`${NS}.${id}`]: stale };
      port.objects.set(id, stale);
      await sync.primeFromObjects();
      appliance(port, "HA-1", "Geschirrspüler", {
        status: [],
        settings: [],
        commands: [{ key, name: "New cloud name" }],
      });
      port.onGet = path => {
        if (stopOnCommands && path === "/api/homeappliances/HA-1/commands") {
          sync.stop();
        }
      };
      port.extendCalls.length = 0;
      await sync.syncAppliances();
      return port.extendCalls;
    };
    // Without a stop the new cloud name reaches the button …
    expect(await run(false)).toContain(id);
    // … after a stop nothing is written any more.
    expect(await run(true)).not.toContain(id);
  });
});

describe("ApplianceSync trees of the previous adapter generation (community 1.6.x)", () => {
  const ROOT = "012345678901005775";
  const OLD = `${NS}.${ROOT}`;

  /**
   * The dishwasher as the community adapter 1.6.x left it: the haId as root, raw BSH keys with
   * underscores as leaves, and what a user attached to it.
   *
   * @param port the fake port
   * @param attach whether a recording, a room and an alias point into the tree
   */
  function communityTree(port: FakePort, attach = true): void {
    const recording = attach ? { custom: { "influxdb.0": { enabled: true } } } : {};
    seed(port, {
      [OLD]: { type: "device", common: { name: "Geschirrspüler" }, native: {} },
      [`${OLD}.general.connected`]: { type: "state", common: { name: "connected", type: "boolean" }, native: {} },
      [`${OLD}.status.BSH_Common_Status_OperationState`]: {
        type: "state",
        common: { name: "Operation State", type: "string", ...recording },
        native: {},
      },
      [`${OLD}.status.BSH_Common_Status_DoorState`]: {
        type: "state",
        common: { name: "Door State", type: "string", ...recording },
        native: {},
      },
      [`${OLD}.own_request.BSH_Common_Setting_Custom`]: {
        type: "state",
        common: { name: "Own", type: "string", ...recording },
        native: {},
      },
      [`${OLD}.commands.BSH_Common_Command_StopProgram`]: {
        type: "state",
        common: { name: "TRUE = Stop", type: "boolean" },
        native: {},
      },
    });
    if (attach) {
      seed(port, {
        "enum.rooms.kitchen": {
          type: "enum",
          common: { name: "Kitchen", members: [`${OLD}.status.BSH_Common_Status_DoorState`, "hm-rpc.0.X"] },
          native: {},
        },
        "alias.0.kitchen.online": {
          type: "state",
          common: { name: "Online", alias: { id: `${OLD}.general.connected` } },
          native: {},
        },
      });
    }
  }

  /**
   * The same dishwasher on the Home Connect account, read in full.
   *
   * @param port the fake port
   * @param connected whether it is switched on
   */
  function onAccount(port: FakePort, connected = true): void {
    appliance(port, ROOT, "Geschirrspüler", {
      vib: "SX87TX02CE",
      enumber: "SX87TX02CE/60",
      connected,
      status: [
        { key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Ready" },
        { key: "BSH.Common.Status.DoorState", value: "BSH.Common.EnumType.DoorState.Closed" },
      ],
      settings: [],
      commands: [],
    });
  }

  it("removes a tree nobody attached anything to right away", async () => {
    const port = new FakePort();
    communityTree(port, false);
    const sync = new ApplianceSync(port);
    await sync.sortOutLegacyTrees();
    expect([...port.objects.keys()].filter(k => k.startsWith(ROOT))).toEqual([]);
    expect(port.logs.filter(l => l.startsWith("info"))).toEqual([
      "info: Removed 1 object tree(s) of the previous adapter generation — the new device tree replaces them; your sign-in is kept.",
    ]);
  });

  it("never touches the sign-in or this adapter's own trees, and says nothing when there is nothing to do", async () => {
    const port = new FakePort();
    seed(port, {
      [`${NS}.auth.session`]: { type: "state", common: {}, native: {} },
      [`${NS}.sx87tx02ce-5775`]: { type: "device", common: {}, native: { haId: ROOT, idScheme: 3 } },
      [`${NS}.sx87tx02ce-5775.status.operationState`]: { type: "state", common: {}, native: {} },
    });
    const sync = new ApplianceSync(port);
    await sync.sortOutLegacyTrees();
    expect(port.deleted).toEqual([]);
    expect(port.logs).toEqual([]);
  });

  it("plans only from this instance's own objects", async () => {
    const port = new FakePort();
    port.getAdapterObjects = (): Promise<Record<string, ioBroker.Object>> =>
      // A mis-scoped listing: planning from the raw id would aim a recursive delete at another adapter.
      Promise.resolve({
        "other.0.SIEMENS-X.status.BSH_Common_Status_DoorState": { type: "state", common: {}, native: {} },
      } as unknown as Record<string, ioBroker.Object>);
    const sync = new ApplianceSync(port);
    await sync.sortOutLegacyTrees();
    expect(port.deleted).toEqual([]);
  });

  it("keeps going when one legacy tree cannot be deleted", async () => {
    const port = new FakePort();
    seed(port, {
      [`${NS}.SIEMENS-A-0011`]: { type: "folder", common: {}, native: {} },
      [`${NS}.SIEMENS-B-0022`]: { type: "folder", common: {}, native: {} },
    });
    const real = port.delObjectRecursive.bind(port);
    port.delObjectRecursive = (id: string): Promise<void> =>
      id.startsWith("SIEMENS-A") ? Promise.reject(new Error("locked")) : real(id);
    const sync = new ApplianceSync(port);
    await sync.sortOutLegacyTrees();
    expect(port.objects.has("SIEMENS-B-0022")).toBe(false);
    expect(port.logs).toContain("debug: legacy cleanup: could not delete SIEMENS-A-0011: locked");
  });

  it("does not call a tree removed that a kept datapoint holds", async () => {
    const port = new FakePort();
    communityTree(port, false);
    port.delObjectRecursive = (id: string): Promise<void> => {
      port.deleted.push(id);
      return Promise.resolve();
    };
    await new ApplianceSync(port).sortOutLegacyTrees();
    expect(port.deleted).toEqual([ROOT]);
    expect(port.logs.filter(l => l.startsWith("info"))).toEqual([]);
  });

  it("holds a tree with a room or an alias until its appliance has been read in full", async () => {
    const port = new FakePort();
    communityTree(port);
    const sync = new ApplianceSync(port);
    await sync.sortOutLegacyTrees();
    expect(port.deleted).toEqual([]);
    expect(port.logs.filter(l => l.startsWith("info"))).toEqual([
      "info: 1 object tree(s) of the previous adapter generation carry rooms or aliases — they move to the new datapoints once the appliance has been read.",
    ]);
    // Switched off: no full read, so the old tree still waits.
    onAccount(port, false);
    await sync.syncAppliances();
    expect(port.objects.has(ROOT)).toBe(true);
  });

  it("carries rooms and aliases to the new datapoints and removes the old tree", async () => {
    const port = new FakePort();
    communityTree(port);
    const sync = new ApplianceSync(port);
    await sync.sortOutLegacyTrees();
    onAccount(port);
    port.logs.length = 0;
    await sync.syncAppliances();

    const NEW = `${NS}.sx87tx02ce-5775`;
    // The operation state became two datapoints and the door text a yes/no: new datapoints, which
    // start without the user's recording settings (krobi 2026-09-29).
    for (const id of ["status.operationState", "status.programRunning", "status.doorOpen"]) {
      expect(port.objects.get(`sx87tx02ce-5775.${id}`)?.common?.custom).toBeUndefined();
    }
    // The room follows the door to its successor; the alias on the old online flag to the marker.
    expect((port.foreign.get("enum.rooms.kitchen")?.common as { members: string[] }).members).toEqual([
      "hm-rpc.0.X",
      `${NEW}.doors.door`,
    ]);
    expect((port.foreign.get("alias.0.kitchen.online")?.common as { alias: unknown }).alias).toEqual({
      id: `${NEW}.info.reachable`,
    });
    expect([...port.objects.keys()].filter(k => k.startsWith(ROOT))).toEqual([]);
    expect(port.logs.filter(l => l.includes("previous adapter generation"))).toEqual([
      "info: Geschirrspüler (sx87tx02ce-5775): took over the object tree 012345678901005775 of the previous adapter generation" +
        " — 1 room/function entry carried to the new datapoints.",
    ]);
  });

  it("keeps the old tree while a read of its appliance is missing, and takes it over once that came", async () => {
    const port = new FakePort();
    communityTree(port);
    const sync = new ApplianceSync(port);
    port.sync = sync;
    await sync.sortOutLegacyTrees();
    onAccount(port);
    // A block in the middle of the first pass: the door datapoint the room goes to does not exist yet.
    port.missedPaths.add(`/api/homeappliances/${ROOT}/status`);
    await sync.syncAppliances();
    expect(port.objects.has(ROOT)).toBe(true);
    port.missedPaths.clear();
    await sync.readMissed();
    expect((port.foreign.get("enum.rooms.kitchen")?.common as { members: string[] }).members).toEqual([
      "hm-rpc.0.X",
      `${NS}.sx87tx02ce-5775.doors.door`,
    ]);
    expect(port.objects.has(ROOT)).toBe(false);
  });

  it("carries a room and an alias on the old stop button to the program stop button", async () => {
    // Every 1.6.x appliance had commands.BSH_Common_Command_StopProgram; Home Connect lists no such
    // command, so the raw-key expansion names a datapoint that never exists — the button lives on
    // as programs.stop.
    const port = new FakePort();
    seed(port, {
      [OLD]: { type: "device", common: { name: "Spüler" }, native: {} },
      [`${OLD}.commands.BSH_Common_Command_StopProgram`]: {
        type: "state",
        common: { name: "TRUE = Stop", type: "boolean" },
        native: {},
      },
      "enum.functions.buttons": {
        type: "enum",
        common: { name: "Buttons", members: [`${OLD}.commands.BSH_Common_Command_StopProgram`] },
        native: {},
      },
      "alias.0.kitchen.stop": {
        type: "state",
        common: { name: "Stop", alias: { id: `${OLD}.commands.BSH_Common_Command_StopProgram` } },
        native: {},
      },
    });
    const sync = new ApplianceSync(port);
    await sync.sortOutLegacyTrees();
    appliance(port, ROOT, "Spüler", {
      vib: "SX87TX02CE",
      status: [],
      settings: [],
      commands: [],
      available: ["Dishcare.Dishwasher.Program.Eco50"],
    });
    port.logs.length = 0;
    await sync.syncAppliances();

    const STOP = `${NS}.sx87tx02ce-5775.programs.stop`;
    expect(port.objects.get("sx87tx02ce-5775.programs.stop")?.type).toBe("state");
    expect((port.foreign.get("enum.functions.buttons")?.common as { members: string[] }).members).toEqual([STOP]);
    expect((port.foreign.get("alias.0.kitchen.stop")?.common as { alias: unknown }).alias).toEqual({ id: STOP });
    expect(port.logs.filter(l => l.includes("previous adapter generation"))).toEqual([
      "info: Spüler (sx87tx02ce-5775): took over the object tree 012345678901005775 of the previous adapter generation" +
        " — 1 room/function entry carried to the new datapoints.",
    ]);
  });

  it("carries a room and an alias on the old install buttons to the update button under info", async () => {
    // 1.6.x made a datapoint of every command Home Connect listed.
    const port = new FakePort();
    const names = ["AllowSoftwareUpdate", "AllowSoftwareUpdateLocalWiFi"].map(n => `BSH_Common_Command_${n}`);
    const state = (common: Record<string, unknown>): unknown => ({ type: "state", common, native: {} });
    seed(port, {
      [OLD]: { type: "device", common: { name: "Spüler" }, native: {} },
      ...Object.fromEntries(
        names.flatMap(n => [
          [`${OLD}.commands.${n}`, state({ name: n, type: "boolean" })],
          [`alias.0.kitchen.${n}`, state({ name: n, alias: { id: `${OLD}.commands.${n}` } })],
        ]),
      ),
      "enum.functions.buttons": {
        type: "enum",
        common: { name: "Buttons", members: names.map(n => `${OLD}.commands.${n}`) },
        native: {},
      },
    });
    const sync = new ApplianceSync(port);
    await sync.sortOutLegacyTrees();
    appliance(port, ROOT, "Spüler", {
      vib: "SX87TX02CE",
      status: [],
      settings: [],
      commands: names.map(n => ({ key: n.replace(/_/g, ".") })),
    });
    await sync.syncAppliances();

    const UPDATE = `${NS}.sx87tx02ce-5775.info.firmwareUpdate`;
    expect((port.foreign.get("enum.functions.buttons")?.common as { members: string[] }).members).toEqual([UPDATE]);
    for (const n of names) {
      expect((port.foreign.get(`alias.0.kitchen.${n}`)?.common as { alias: unknown }).alias).toEqual({ id: UPDATE });
    }
    expect([...port.objects.keys()].filter(k => k.startsWith(ROOT) || k.includes(".commands."))).toEqual([]);
  });

  it("continues a recording only where the same datapoint lives on — one successor of the same type", async () => {
    const port = new FakePort();
    seed(port, {
      [OLD]: { type: "device", common: { name: "Spüler" }, native: {} },
      [`${OLD}.status.BSH_Common_Status_RemoteControlActive`]: {
        type: "state",
        common: { name: "Remote", type: "boolean", custom: { "influxdb.0": { enabled: true } } },
        native: {},
      },
      "alias.0.kitchen.remote": {
        type: "state",
        common: { name: "Remote", alias: { id: `${OLD}.status.BSH_Common_Status_RemoteControlActive` } },
        native: {},
      },
    });
    const sync = new ApplianceSync(port);
    await sync.sortOutLegacyTrees();
    appliance(port, ROOT, "Spüler", {
      vib: "SX87TX02CE",
      status: [{ key: "BSH.Common.Status.RemoteControlActive", value: true }],
      settings: [],
      commands: [],
    });
    await sync.syncAppliances();
    expect(port.objects.get("sx87tx02ce-5775.status.remoteControlActive")?.common?.custom).toEqual({
      "influxdb.0": { enabled: true, aliasId: `${OLD}.status.BSH_Common_Status_RemoteControlActive` },
    });
    // The log reports what the adapter carried of its own — never a recording.
    expect(port.logs.some(l => /recording/i.test(l))).toBe(false);
  });

  it("leaves a recording alone that the new datapoint already has, and adds the one it lacks", async () => {
    // The same datapoint lives on (one successor, same type) — but the user already set up the new one.
    const port = new FakePort();
    seed(port, {
      [OLD]: { type: "device", common: { name: "Spüler" }, native: {} },
      [`${OLD}.status.BSH_Common_Status_RemoteControlActive`]: {
        type: "state",
        common: {
          name: "Remote",
          type: "boolean",
          custom: { "influxdb.0": { enabled: true }, "history.0": { enabled: false } },
        },
        native: {},
      },
      "alias.0.kitchen.remote": {
        type: "state",
        common: { name: "Remote", alias: { id: `${OLD}.status.BSH_Common_Status_RemoteControlActive` } },
        native: {},
      },
    });
    const sync = new ApplianceSync(port);
    await sync.sortOutLegacyTrees();
    appliance(port, ROOT, "Spüler", {
      vib: "SX87TX02CE",
      status: [{ key: "BSH.Common.Status.RemoteControlActive", value: true }],
      settings: [],
      commands: [],
    });
    const real = port.extendObject.bind(port);
    // The new datapoint was set up for recording by hand before the old tree was taken over. Only
    // the adapter's own metadata writes restore it — a carry that writes `custom` must stay visible.
    port.extendObject = (id: string, obj: ioBroker.PartialObject): Promise<unknown> => {
      const result = real(id, obj);
      if (id === "sx87tx02ce-5775.status.remoteControlActive" && obj.common?.custom === undefined) {
        const stored = port.objects.get(id) as { common: Record<string, unknown> };
        stored.common.custom = { "history.0": { enabled: true } };
      }
      return result;
    };
    await sync.syncAppliances();
    expect(port.objects.get("sx87tx02ce-5775.status.remoteControlActive")?.common?.custom).toEqual({
      "history.0": { enabled: true },
      "influxdb.0": { enabled: true, aliasId: `${OLD}.status.BSH_Common_Status_RemoteControlActive` },
    });
  });

  it("removes a waiting tree whose appliance is not on the account", async () => {
    const port = new FakePort();
    communityTree(port);
    const sync = new ApplianceSync(port);
    await sync.sortOutLegacyTrees();
    appliance(port, "HA-OTHER", "Oven", { type: "Oven", status: [], settings: [], commands: [] });
    await sync.syncAppliances();
    expect(port.objects.has(ROOT)).toBe(false);
    expect(port.logs).toContain(
      "info: Removed the object tree 012345678901005775 of the previous adapter generation — its appliance is not on the Home Connect account.",
    );
  });

  it("never hands a waiting legacy root to a new appliance, and no tree pass touches it", async () => {
    const port = new FakePort();
    communityTree(port);
    const sync = new ApplianceSync(port);
    await sync.sortOutLegacyTrees();
    await sync.primeFromObjects();
    // Priming and the channel naming pass over the legacy tree: it is nobody's appliance yet.
    expect(port.extendCalls.filter(id => id.startsWith(ROOT))).toEqual([]);
  });
});

describe("ApplianceSync.migrateRenamedStates carries what is attached", () => {
  it("continues the recording, and moves the room and the alias to the datapoint's new place", async () => {
    const port = new FakePort();
    const OLD = `${NS}.washer-1.misc.childLock`;
    const NEW = `${NS}.washer-1.settings.childLock`;
    seed(port, {
      [`${NS}.washer-1`]: { type: "device", common: { name: "Washer" }, native: { haId: "HA-1", type: "Washer" } },
      [`${NS}.washer-1.misc`]: { type: "channel", common: { name: "misc" }, native: {} },
      [OLD]: {
        type: "state",
        common: {
          name: "Child lock",
          type: "boolean",
          role: "switch",
          read: true,
          write: false,
          custom: { "influxdb.0": { enabled: true }, "history.0": { enabled: true, aliasId: "my.series" } },
        },
        native: { bshKey: "BSH.Common.Setting.ChildLock" },
      },
      "enum.functions.safety": { type: "enum", common: { name: "Safety", members: [OLD] }, native: {} },
      "alias.0.washer.lock": { type: "state", common: { name: "Lock", alias: { id: OLD } }, native: {} },
    });
    port.states.set("washer-1.misc.childLock", true);
    const sync = new ApplianceSync(port);
    await sync.migrateRenamedStates();

    expect(port.objects.get("washer-1.settings.childLock")?.common?.custom).toEqual({
      "influxdb.0": { enabled: true, aliasId: OLD },
      // An alias id the user chose stays.
      "history.0": { enabled: true, aliasId: "my.series" },
    });
    expect(port.states.get("washer-1.settings.childLock")).toBe(true);
    expect((port.foreign.get("enum.functions.safety")?.common as { members: string[] }).members).toEqual([NEW]);
    expect((port.foreign.get("alias.0.washer.lock")?.common as { alias: unknown }).alias).toEqual({ id: NEW });
    expect(port.objects.has("washer-1.misc.childLock")).toBe(false);
    expect(port.logs.filter(l => l.startsWith("info"))).toEqual([`info: Moved ${OLD} → ${NEW}`]);
  });

  it("gives a reshaped datapoint's room to every successor", async () => {
    const port = new FakePort();
    const OLD = `${NS}.oven-1.status.doorState`;
    seed(port, {
      [`${NS}.oven-1`]: { type: "device", common: { name: "Oven" }, native: { haId: "HA-1", type: "Oven" } },
      [OLD]: {
        type: "state",
        common: { name: "Door", type: "string", role: "text", read: true, write: false },
        native: { bshKey: "BSH.Common.Status.DoorState" },
      },
      "enum.rooms.kitchen": { type: "enum", common: { name: "Kitchen", members: [OLD] }, native: {} },
    });
    port.states.set("oven-1.status.doorState", "locked");
    const sync = new ApplianceSync(port);
    await sync.migrateRenamedStates();
    // An oven door locks: the text became two yes/no datapoints, both in the kitchen.
    expect((port.foreign.get("enum.rooms.kitchen")?.common as { members: string[] }).members).toEqual([
      `${NS}.oven-1.doors.door`,
      `${NS}.oven-1.doors.doorLocked`,
    ]);
  });
});

describe("ApplianceSync rules the needle run of 2026-09-26 isolates", () => {
  const ROOT = "012345678901005775";
  const OLD = `${NS}.${ROOT}`;

  it("removes a legacy tree right away whose recording settings are empty", async () => {
    const port = new FakePort();
    seed(port, {
      [OLD]: { type: "device", common: { name: "Spüler" }, native: {} },
      [`${OLD}.status.BSH_Common_Status_OperationState`]: {
        type: "state",
        common: { name: "Operation State", type: "string", custom: {} },
        native: {},
      },
    });
    const sync = new ApplianceSync(port);
    await sync.sortOutLegacyTrees();
    expect(port.objects.has(ROOT)).toBe(false);
  });

  it("holds a legacy tree that only a room points into", async () => {
    const port = new FakePort();
    seed(port, {
      [OLD]: { type: "device", common: { name: "Spüler" }, native: {} },
      [`${OLD}.status.BSH_Common_Status_DoorState`]: {
        type: "state",
        common: { name: "Door State", type: "string" },
        native: {},
      },
      "enum.rooms.kitchen": {
        type: "enum",
        common: { name: "Kitchen", members: [`${OLD}.status.BSH_Common_Status_DoorState`] },
        native: {},
      },
    });
    const sync = new ApplianceSync(port);
    await sync.sortOutLegacyTrees();
    expect(port.objects.has(ROOT)).toBe(true);
  });

  it("creates nothing for a legacy datapoint whose successor the appliance did not report", async () => {
    const port = new FakePort();
    seed(port, {
      [OLD]: { type: "device", common: { name: "Spüler" }, native: {} },
      [`${OLD}.status.BSH_Common_Status_RemoteControlActive`]: {
        type: "state",
        common: { name: "Remote", type: "boolean", custom: { "influxdb.0": { enabled: true } } },
        native: {},
      },
    });
    const sync = new ApplianceSync(port);
    await sync.sortOutLegacyTrees();
    // A recording alone holds nothing back — the tree goes right away.
    expect(port.objects.has(ROOT)).toBe(false);
    appliance(port, ROOT, "Spüler", { vib: "SX87TX02CE", status: [], settings: [], commands: [] });
    await sync.syncAppliances();
    // No hull of a datapoint the sync never built; a recording alone holds nothing back and is not reported.
    expect(port.objects.has("sx87tx02ce-5775.status.remoteControlActive")).toBe(false);
    expect(port.objects.has(ROOT)).toBe(false);
    expect(port.logs.some(l => /recording/i.test(l))).toBe(false);
  });

  it("reports no take-over for an appliance without a legacy tree", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, ROOT, "Spüler", { vib: "SX87TX02CE", status: [], settings: [], commands: [] });
    await sync.syncAppliances();
    expect(port.logs.filter(l => l.includes("previous adapter generation"))).toEqual([]);
    expect(port.replaced).toEqual([]);
  });

  it("writes a decided device object not again after a restart", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    appliance(port, ROOT, "Spüler", { vib: "SX87TX02CE", connected: false });
    await sync.syncAppliances();
    const stored = port.objects.get("sx87tx02ce-5775") as ioBroker.Object;
    expect(stored.native.idScheme).toBe(3);

    const restarted = new FakePort();
    seed(restarted, { [`${NS}.sx87tx02ce-5775`]: structuredClone(stored) });
    restarted.getResponses.set("/api/homeappliances", port.getResponses.get("/api/homeappliances"));
    const again = new ApplianceSync(restarted);
    await again.primeFromObjects();
    restarted.extendCalls.length = 0;
    await again.syncAppliances();
    expect(restarted.extendCalls.filter(id => id === "sx87tx02ce-5775")).toEqual([]);
  });

  it("does not name the datapoints of the old half of an unfinished move", async () => {
    const port = new FakePort();
    seed(port, {
      [`${NS}.sx87tx02ce-60`]: {
        type: "device",
        common: { name: "Old" },
        native: { haId: ROOT },
      },
      [`${NS}.sx87tx02ce-60.status.operationState`]: {
        type: "state",
        common: { name: "operationState", type: "string" },
        native: { bshKey: "BSH.Common.Status.OperationState" },
      },
      [`${NS}.sx87tx02ce-5775`]: { type: "device", common: { name: "New" }, native: { haId: ROOT, idScheme: 3 } },
    });
    port.open.set("sx87tx02ce-60", "closed").set("sx87tx02ce-5775", "closed");
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    expect(port.extendCalls.filter(id => id.startsWith("sx87tx02ce-60"))).toEqual([]);
  });
});

describe("readable values (2026-09-28)", () => {
  const base = "/api/homeappliances/HA-1";
  const wd = (v: string): string => `LaundryCare.WasherDryer.Program.${v}`;

  it("keeps an on/off option a plain switch across the definitions of several programs, written once", async () => {
    // Measured on the inventory run: the oven's steam assist came out a boolean carrying an on/off list, and the
    // second program's definition rewrote it on a fresh installation.
    const port = new FakePort();
    const programs = ["Cooking.Oven.Program.HeatingMode.HotAir", "Cooking.Oven.Program.HeatingMode.PizzaSetting"];
    appliance(port, "HA-1", "Oven", { type: "Oven", status: [], available: programs });
    const steam = "Cooking.Oven.EnumType.AddedSteam";
    for (const [i, p] of programs.entries()) {
      port.getResponses.set(`${base}/programs/available/${p}`, {
        key: p,
        options: [
          {
            key: "Cooking.Oven.Option.SteamAssistLevel",
            type: "Cooking.Oven.EnumType.AddedSteam",
            constraints: { allowedvalues: i === 0 ? [`${steam}.Off`, `${steam}.On`] : [`${steam}.On`, `${steam}.Off`] },
          },
        ],
      });
    }
    await new ApplianceSync(port).syncAppliances();
    const id = "oven-1.options.steamAssistLevel";
    const obj = port.objects.get(id);
    expect(obj?.common).toMatchObject({ type: "boolean", role: "switch" });
    expect((obj?.common as ioBroker.StateCommon).states).toBeUndefined();
    expect((obj?.native as { bshValues: string[] }).bshValues).toHaveLength(2);
    expect(port.extendCalls.filter(c => c === id)).toHaveLength(1);
  });

  it("writes value labels in the system language", async () => {
    const port = new FakePort();
    port.language = "de";
    appliance(port, "HA-1", "Spueler", {
      status: [{ key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Ready" }],
      available: ["Dishcare.Dishwasher.Program.Auto2", "Dishcare.Dishwasher.Program.Eco50"],
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const op = port.objects.get("spueler-1.status.operationState")?.common as ioBroker.StateCommon;
    expect(op.states).toMatchObject({ ready: "Bereit", run: "Läuft", finished: "Beendet" });
    const sel = port.objects.get("spueler-1.programs.selectedProgram")?.common as ioBroker.StateCommon;
    expect(sel.states).toEqual({ "": "Kein Programm", auto2: "Auto 45-65 °C", eco50: "Eco 50 °C" });
  });

  it("gives the running program the list of the selection", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Spueler", { status: [], available: ["Dishcare.Dishwasher.Program.Auto2"] });
    port.getResponses.set(`${base}/programs/active`, { key: "Dishcare.Dishwasher.Program.Auto2" });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const active = port.objects.get("spueler-1.programs.activeProgram")?.common as ioBroker.StateCommon;
    expect(active.states).toEqual({ "": "No program", auto2: "Auto 45-65 °C" });
    expect(port.states.get("spueler-1.programs.activeProgram")).toBe("auto2");
  });

  // krobi 2026-12-15 15:57/15:59: "we have 2 of them! one shows what runs and with the other one you choose the
  // programs" · "that is untrue when I have programs to choose that cannot be chosen" (decision 31).
  it("adds a program chosen at the appliance to the running program's list only — once, however often it streams", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Wt", { type: "WasherDryer", status: [], available: [wd("Cotton")] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    port.extendCalls.length = 0;
    for (let i = 0; i < 5; i++) {
      sync.handleStreamEvent({
        event: "NOTIFY",
        id: "HA-1",
        data: JSON.stringify({
          items: [
            { key: "BSH.Common.Root.SelectedProgram", value: wd("Spin") },
            { key: "BSH.Common.Root.ActiveProgram", value: wd("Spin") },
          ],
        }),
      });
      await flush();
    }
    expect(port.extendCalls.filter(id => id === "wt-1.programs.selectedProgram")).toEqual([]);
    expect(port.extendCalls.filter(id => id === "wt-1.programs.activeProgram")).toHaveLength(1);
    const sel = port.objects.get("wt-1.programs.selectedProgram") as ioBroker.StateObject;
    expect(sel.common.states).toEqual({ "": "No program", cotton: "Cotton" });
    expect(sel.native.seenValues).toBeUndefined();
    expect(sel.native.bshValues).toEqual([wd("Cotton")]);
    // The selection cannot name it: no value, not "no program".
    expect(port.states.get("wt-1.programs.selectedProgram")).toBeNull();
    const act = port.objects.get("wt-1.programs.activeProgram") as ioBroker.StateObject;
    expect(act.common.states).toMatchObject({ cotton: "Cotton", spin: "Spin" });
    expect(act.native.seenValues).toEqual([wd("Spin")]);
    expect(port.states.get("wt-1.programs.activeProgram")).toBe("spin");
  });

  it("shows no selection for a program the cloud answers as selected but does not offer", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Wt", { type: "WasherDryer", status: [], available: [wd("Cotton")] });
    port.getResponses.set(`${base}/programs/selected`, { key: wd("Spin") });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const sel = port.objects.get("wt-1.programs.selectedProgram") as ioBroker.StateObject;
    expect(sel.common.states).toEqual({ "": "No program", cotton: "Cotton" });
    expect(port.states.get("wt-1.programs.selectedProgram")).toBeNull();
    // An offered program chosen at the appliance reads as itself.
    sync.handleStreamEvent({
      event: "NOTIFY",
      id: "HA-1",
      data: JSON.stringify({ items: [{ key: "BSH.Common.Root.SelectedProgram", value: wd("Cotton") }] }),
    });
    await flush();
    expect(port.states.get("wt-1.programs.selectedProgram")).toBe("cotton");
  });

  it("shrinks a selection list an older version widened to the offered programs, the running program keeps them", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.wt-1`]: {
        _id: `${NS}.wt-1`,
        type: "device",
        common: { name: "Wt" },
        native: { haId: "HA-1", type: "WasherDryer", enumber: "Wt", idScheme: 3 },
      } as unknown as ioBroker.Object,
    };
    const stored = {
      _id: `${NS}.wt-1.programs.selectedProgram`,
      type: "state",
      common: {
        name: "Selected program",
        type: "string",
        role: "text",
        read: true,
        write: true,
        states: { "": "No program", cotton: "Cotton", spin: "Spin" },
      },
      native: {
        nameSource: "i18n",
        bshKey: "BSH.Common.Root.SelectedProgram",
        bshValues: [wd("Cotton")],
        seenValues: [wd("Spin")],
      },
    } as unknown as ioBroker.Object;
    port.primeStates = { [stored._id]: stored };
    port.objects.set("wt-1.programs.selectedProgram", structuredClone(stored));
    appliance(port, "HA-1", "Wt", { type: "WasherDryer", status: [], available: [wd("Cotton")] });
    port.getResponses.set(`${base}/programs/active`, { key: wd("Cotton") });
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.syncAppliances();
    const sel = port.objects.get("wt-1.programs.selectedProgram")?.common as ioBroker.StateCommon;
    expect(sel.states).toEqual({ "": "No program", cotton: "Cotton" });
    const act = port.objects.get("wt-1.programs.activeProgram")?.common as ioBroker.StateCommon;
    expect(act.states).toMatchObject({ cotton: "Cotton", spin: "Spin" });
  });

  it("keeps a seen program across a restart without rewriting the object", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Wt", { type: "WasherDryer", status: [], available: [wd("Cotton")] });
    port.getResponses.set(`${base}/programs/selected`, { key: wd("Spin") });
    port.getResponses.set(`${base}/programs/active`, { key: wd("Spin") });
    const first = new ApplianceSync(port);
    await first.syncAppliances();
    const act = port.objects.get("wt-1.programs.activeProgram") as ioBroker.StateObject;
    expect(act.common.states).toMatchObject({ spin: "Spin" });

    // Restart: the objects are what the database holds; a sync must not rewrite them.
    for (const [id, obj] of port.objects) {
      const full = { ...(obj as object), _id: `${NS}.${id}` } as unknown as ioBroker.Object;
      if (obj.type === "device") {
        port.primeDevices[`${NS}.${id}`] = full;
      } else if (obj.type === "state") {
        port.primeStates[`${NS}.${id}`] = full;
      }
    }
    const second = new ApplianceSync(port);
    await second.primeFromObjects();
    port.extendCalls.length = 0;
    await second.syncAppliances();
    expect(port.extendCalls.filter(id => id.includes(".programs."))).toEqual([]);
  });

  it("answers a write of a program the appliance only ran on info, and sends nothing", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Wt", { type: "WasherDryer", status: [], available: [wd("Cotton")] });
    port.getResponses.set(`${base}/programs/active`, { key: wd("Spin") });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    port.writes.length = 0;
    await sync.handleWrite(`${NS}.wt-1.programs.selectedProgram`, "spin");
    expect(port.writes).toEqual([]);
    expect(port.logs.some(l => l.startsWith("info: ") && l.includes("can only be chosen at the appliance"))).toBe(true);
    // An offered program still goes out.
    await sync.handleWrite(`${NS}.wt-1.programs.selectedProgram`, "cotton");
    expect(port.writes).toHaveLength(1);
  });

  it("does not rewrite an option that two appliance families define under one id", async () => {
    // `LaundryCare.Washer.Option.IDos1.Active` and `…IDos1Active` both land on
    // options.iDos1Active; taking each definition's key flipped the signature and
    // rewrote the object once per definition (401 times per start, measured).
    const port = new FakePort();
    const programs = [wd("Cotton"), wd("Wool"), wd("Spin")];
    appliance(port, "HA-1", "Wt", { type: "WasherDryer", status: [], available: programs });
    for (const p of programs) {
      port.getResponses.set(`${base}/programs/available/${p}`, {
        key: p,
        options: [
          { key: "LaundryCare.Washer.Option.IDos1.Active", type: "Boolean", constraints: { default: true } },
          { key: "LaundryCare.Washer.Option.IDos1Active", type: "Boolean", constraints: { default: true } },
        ],
      });
    }
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const writes = port.extendCalls.filter(id => id === "wt-1.options.iDos1Active");
    expect(writes).toHaveLength(1);
    port.extendCalls.length = 0;
    await sync.syncAppliances();
    expect(port.extendCalls.filter(id => id === "wt-1.options.iDos1Active")).toEqual([]);
  });

  it("replaces a stored cloud label with the adapter's own when an option definition merges", async () => {
    const port = new FakePort();
    port.language = "de";
    const p = "LaundryCare.Washer.Program.Cotton";
    appliance(port, "HA-1", "Wm", { type: "Washer", status: [], available: [p] });
    port.getResponses.set(`${base}/programs/available/${p}`, {
      key: p,
      options: [
        {
          key: "LaundryCare.Washer.Option.SpinSpeed",
          type: "LaundryCare.Washer.EnumType.SpinSpeed",
          constraints: {
            allowedvalues: ["LaundryCare.Washer.EnumType.SpinSpeed.RPM1400"],
            displayvalues: ["1400 rpm"],
          },
        },
      ],
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const spin = port.objects.get("wm-1.options.spinSpeed")?.common as ioBroker.StateCommon;
    expect(spin.states).toEqual({ rpm1400: "1400 U/min" });
  });

  it("reloads a definition cached by 1.24.0 once, so its options get the adapter's labels", async () => {
    // Generation 3 stood on every installation before 1.25.0: its option objects carried the cloud's labels
    // and are written only when a definition loads — without the raise they kept them for good.
    const port = new FakePort();
    port.language = "de";
    const p = "LaundryCare.Washer.Program.Cotton";
    const id = "wm-1.options.spinSpeed";
    const device = {
      _id: `${NS}.wm-1`,
      type: "device",
      common: { name: "Wm" },
      native: {
        haId: "HA-1",
        type: "Washer",
        enumber: "Wm",
        idScheme: 3,
        programOptions: {
          [p]: { ids: ["spinSpeed"], keys: { spinSpeed: "LaundryCare.Washer.Option.SpinSpeed" }, v: 3 },
        },
      },
    } as unknown as ioBroker.Object;
    port.primeDevices = { [`${NS}.wm-1`]: device };
    port.objects.set("wm-1", structuredClone(device));
    const stored = {
      _id: `${NS}.${id}`,
      type: "state",
      common: { name: "Spin", type: "string", role: "text", read: true, write: true, states: { rpm1400: "1400 rpm" } },
      native: {
        bshKey: "LaundryCare.Washer.Option.SpinSpeed",
        bshValues: ["LaundryCare.Washer.EnumType.SpinSpeed.RPM1400"],
      },
    } as unknown as ioBroker.Object;
    port.primeStates = { [`${NS}.${id}`]: stored };
    port.objects.set(id, structuredClone(stored));
    appliance(port, "HA-1", "Wm", { type: "Washer", status: [], available: [p] });
    const defPath = `${base}/programs/available/${p}`;
    port.getResponses.set(defPath, {
      key: p,
      options: [
        {
          key: "LaundryCare.Washer.Option.SpinSpeed",
          type: "LaundryCare.Washer.EnumType.SpinSpeed",
          constraints: {
            allowedvalues: ["LaundryCare.Washer.EnumType.SpinSpeed.RPM1400"],
            displayvalues: ["1400 rpm"],
          },
        },
      ],
    });
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.syncAppliances();
    expect(port.getCalls.filter(c => c === defPath)).toHaveLength(1);
    expect((port.objects.get(id)?.common as ioBroker.StateCommon).states).toEqual({ rpm1400: "1400 U/min" });
    // Reloaded once: the next pass answers from the cache again.
    await sync.syncAppliances();
    expect(port.getCalls.filter(c => c === defPath)).toHaveLength(1);
  });

  it.each([
    ["once the start relabelled it", false],
    ["even when the start could not write it", true],
  ])("relabels a stored cloud label of a value the definition no longer lists, %s", async (_case, startFails) => {
    // Another program of this generation brought the speed with the cloud's English label; this
    // definition brings a different one, so the union keeps the stored value — with the adapter's label.
    const port = new FakePort();
    port.language = "de";
    const p = "LaundryCare.Washer.Program.Cotton";
    const id = "wm-1.options.spinSpeed";
    port.primeDevices = {
      [`${NS}.wm-1`]: {
        _id: `${NS}.wm-1`,
        type: "device",
        common: { name: "Wm" },
        native: { haId: "HA-1", type: "Washer", enumber: "Wm", idScheme: 3 },
      } as unknown as ioBroker.Object,
    };
    const stored = {
      _id: `${NS}.${id}`,
      type: "state",
      common: { name: "Spin", type: "string", role: "text", read: true, write: true, states: { rpm1400: "1400 rpm" } },
      native: {
        bshKey: "LaundryCare.Washer.Option.SpinSpeed",
        bshValues: ["LaundryCare.Washer.EnumType.SpinSpeed.RPM1400"],
        defGeneration: 7,
      },
    } as unknown as ioBroker.Object;
    port.primeStates = { [`${NS}.${id}`]: stored };
    port.objects.set(id, structuredClone(stored));
    appliance(port, "HA-1", "Wm", { type: "Washer", status: [], available: [p] });
    port.getResponses.set(`${base}/programs/available/${p}`, {
      key: p,
      options: [
        {
          key: "LaundryCare.Washer.Option.SpinSpeed",
          type: "LaundryCare.Washer.EnumType.SpinSpeed",
          constraints: { allowedvalues: ["LaundryCare.Washer.EnumType.SpinSpeed.RPM1200"] },
        },
      ],
    });
    const sync = new ApplianceSync(port);
    const extendObject = port.extendObject.bind(port);
    if (startFails) {
      port.extendObject = (rel, obj) =>
        rel === id ? Promise.reject(new Error("the database is gone")) : extendObject(rel, obj);
    }
    await sync.primeFromObjects();
    port.extendObject = extendObject;
    await sync.syncAppliances();
    const spin = port.objects.get(id)?.common as ioBroker.StateCommon;
    expect(spin.states).toEqual({ rpm1400: "1400 U/min", rpm1200: "1200 U/min" });
  });

  it("gives a stored value list its own labels at start, without the cloud and only once", async () => {
    // Measured 2026-09-29 on a washer-dryer: no current definition carried the temperature, so
    // the labels 1.24.0 stored ("Cold") stood on a German installation after the update.
    const port = new FakePort();
    port.language = "de";
    const id = "wm-1.options.temperature";
    const t = "LaundryCare.Washer.EnumType.Temperature";
    port.primeDevices = {
      [`${NS}.wm-1`]: {
        _id: `${NS}.wm-1`,
        type: "device",
        common: { name: "Wm" },
        native: { haId: "HA-1", type: "Washer", enumber: "Wm", idScheme: 3 },
      } as unknown as ioBroker.Object,
    };
    const stored = {
      _id: `${NS}.${id}`,
      type: "state",
      common: {
        name: "Temperature",
        type: "string",
        role: "text",
        read: true,
        write: true,
        states: { cold: "Cold", gc20: "20°C", mysteryvalue: "mysteryvalue", othervalue: "Cloud text" },
      },
      native: {
        bshKey: "LaundryCare.Washer.Option.Temperature",
        bshValues: [`${t}.Cold`, `${t}.GC20`, `${t}.MysteryValue`, `${t}.OtherValue`],
        defGeneration: 7,
      },
    } as unknown as ioBroker.Object;
    port.primeStates = { [`${NS}.${id}`]: stored };
    port.objects.set(id, structuredClone(stored));
    await new ApplianceSync(port).primeFromObjects();
    expect(port.getCalls).toEqual([]);
    // Own label where the table has one; a cloud text the table lacks stays; a bare short value never is a label.
    expect((port.objects.get(id)?.common as ioBroker.StateCommon).states).toEqual({
      cold: "Kalt",
      gc20: "20 °C",
      mysteryvalue: "Mystery value",
      othervalue: "Cloud text",
    });
    // The next start finds the labels in place and writes nothing.
    port.primeStates = { [`${NS}.${id}`]: structuredClone(port.objects.get(id)!) as ioBroker.Object };
    const before = port.extendCalls.length;
    await new ApplianceSync(port).primeFromObjects();
    expect(port.extendCalls.slice(before)).not.toContain(id);
  });

  it("the label repair at start never adds a value and leaves a label the table lacks", async () => {
    // Which values a list holds is the definitions' business: a value only the stored full values
    // name gets no label here, and a read-only list keeps what the table cannot improve.
    const port = new FakePort();
    port.language = "de";
    const t = "LaundryCare.Washer.EnumType.Temperature";
    port.primeDevices = {
      [`${NS}.wm-1`]: {
        _id: `${NS}.wm-1`,
        type: "device",
        common: { name: "Wm" },
        native: { haId: "HA-1", type: "Washer", enumber: "Wm", idScheme: 3 },
      } as unknown as ioBroker.Object,
    };
    const option = {
      _id: `${NS}.wm-1.options.temperature`,
      type: "state",
      common: { name: "T", type: "string", role: "text", read: true, write: true, states: { cold: "Kalt" } },
      native: {
        bshKey: "LaundryCare.Washer.Option.Temperature",
        bshValues: [`${t}.Cold`, `${t}.GC40`],
        nameSource: "api",
        defGeneration: 7,
      },
    } as unknown as ioBroker.Object;
    const status = {
      _id: `${NS}.wm-1.status.somePhase`,
      type: "state",
      common: {
        name: "P",
        type: "string",
        role: "text",
        read: true,
        write: false,
        states: { ready: "Bereit", weirdphase: "Seltsam" },
      },
      native: { bshKey: "LaundryCare.Washer.Status.SomePhase", nameSource: "api" },
    } as unknown as ioBroker.Object;
    port.primeStates = { [option._id]: option, [status._id]: status };
    port.objects.set("wm-1.options.temperature", structuredClone(option));
    port.objects.set("wm-1.status.somePhase", structuredClone(status));
    await new ApplianceSync(port).primeFromObjects();
    // The option's name is repaired at start as well, so only its list is looked at here.
    expect(port.extendCalls).not.toContain("wm-1.status.somePhase");
    expect((port.objects.get("wm-1.options.temperature")?.common as ioBroker.StateCommon).states).toEqual({
      cold: "Kalt",
    });
    expect((port.objects.get("wm-1.status.somePhase")?.common as ioBroker.StateCommon).states).toEqual({
      ready: "Bereit",
      weirdphase: "Seltsam",
    });
  });

  it("gives an enum an older version stored without a list the catalogue's list at start", async () => {
    // Measured 2026-09-29: eight enums of krobi's appliances carried no list after the update to
    // 1.25.0 — the definitions that would rebuild them did not name them while the appliances idled.
    const port = new FakePort();
    port.language = "de";
    port.primeDevices = {
      [`${NS}.wd-1`]: {
        _id: `${NS}.wd-1`,
        type: "device",
        common: { name: "Wd" },
        native: { haId: "HA-1", type: "WasherDryer", enumber: "Wd", idScheme: 3 },
      } as unknown as ioBroker.Object,
    };
    const text = (id: string, native: Record<string, unknown>, write = true): ioBroker.Object =>
      ({
        _id: `${NS}.${id}`,
        type: "state",
        common: { name: "X", type: "string", role: "text", read: true, write },
        native: { nameSource: "api", ...native },
      }) as unknown as ioBroker.Object;
    const objects: Record<string, ioBroker.Object> = {
      // The catalogue knows the key; a value of the other family with the same tail stays one entry,
      // and a value the catalogue lacks joins the list.
      "wd-1.options.dryingTarget": text("wd-1.options.dryingTarget", {
        bshKey: "LaundryCare.WasherDryer.Option.DryingTarget",
        seenValues: [
          "LaundryCare.Dryer.EnumType.DryingTarget.CupboardDry",
          "LaundryCare.WasherDryer.EnumType.DryingTargetWD.SuperDry",
        ],
      }),
      // Known only from the appliance descriptions: the stored value lends the prefix.
      "wd-1.settings.sensitivityTurbidity": text("wd-1.settings.sensitivityTurbidity", {
        bshKey: "Dishcare.Dishwasher.Setting.SensitivityTurbidity",
        bshValues: ["Dishcare.Dishwasher.EnumType.SensitivityTurbidity.Standard"],
      }),
      // No value to lend a prefix: waits for its next value.
      "wd-1.run.programPhase": text(
        "wd-1.run.programPhase",
        { bshKey: "Dishcare.Dishwasher.Status.ProgramPhase" },
        false,
      ),
      // A plain text of a BSH key the catalogue does not know stays a plain text.
      "wd-1.status.someText": text("wd-1.status.someText", { bshKey: "LaundryCare.Washer.Status.SomeText" }, false),
    };
    port.primeStates = Object.fromEntries(Object.values(objects).map(o => [o._id, o]));
    for (const [id, o] of Object.entries(objects)) {
      port.objects.set(id, structuredClone(o));
    }
    await new ApplianceSync(port).primeFromObjects();
    expect(port.getCalls).toEqual([]);
    const states = (id: string): unknown => (port.objects.get(id)?.common as ioBroker.StateCommon).states;
    expect(states("wd-1.options.dryingTarget")).toEqual({
      irondry: "Bügeltrocken",
      gentledry: "Schonend trocken",
      cupboarddry: "Schranktrocken",
      cupboarddryplus: "Schranktrocken plus",
      extradry: "Extra trocken",
      superdry: "Super dry",
    });
    expect(states("wd-1.settings.sensitivityTurbidity")).toEqual({
      standard: "Standard",
      sensitive: "Sensitiv",
      verysensitive: "Sehr empfindlich",
    });
    expect(states("wd-1.run.programPhase")).toBeUndefined();
    expect(states("wd-1.status.someText")).toBeUndefined();
    // The next start finds the lists in place.
    const again = new FakePort();
    again.language = "de";
    again.primeDevices = port.primeDevices;
    again.primeStates = Object.fromEntries(
      Object.keys(objects).map(id => [
        `${NS}.${id}`,
        { ...port.objects.get(id)!, _id: `${NS}.${id}` } as ioBroker.Object,
      ]),
    );
    for (const id of Object.keys(objects)) {
      again.objects.set(id, structuredClone(port.objects.get(id)!));
    }
    await new ApplianceSync(again).primeFromObjects();
    expect(again.extendCalls).toEqual([]);
  });

  it("brings datapoints an older version stored in another form to the current one at start, once", async () => {
    // Decision 47 on an existing installation: the object and its stored value change form, the datapoint stays.
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.wd-1`]: {
        _id: `${NS}.wd-1`,
        type: "device",
        common: { name: "Wd" },
        native: {
          haId: "HA-1",
          type: "WasherDryer",
          enumber: "Wd",
          idScheme: 3,
          settingDefs: { "BSH.Common.Setting.PowerState": { constraints: { access: "readWrite" } } },
        },
      } as unknown as ioBroker.Object,
    };
    const P = "BSH.Common.EnumType.PowerState";
    const objects: Record<string, ioBroker.Object> = {
      "wd-1.settings.powerState": {
        _id: `${NS}.wd-1.settings.powerState`,
        type: "state",
        common: {
          name: "Power",
          type: "string",
          role: "text",
          read: true,
          write: true,
          states: { off: "Aus", on: "Ein" },
          custom: { "influxdb.0": { enabled: true } },
        },
        native: { bshKey: "BSH.Common.Setting.PowerState", bshValues: [`${P}.Off`, `${P}.On`], nameSource: "i18n" },
      } as unknown as ioBroker.Object,
      "wd-1.counters.programAllTimeEffective": {
        _id: `${NS}.wd-1.counters.programAllTimeEffective`,
        type: "state",
        common: { name: "Runtime", type: "number", role: "value", read: true, write: false, unit: "seconds" },
        native: { bshKey: "BSH.Common.Status.Program.All.Time.Effective", nameSource: "i18n" },
      } as unknown as ioBroker.Object,
      "wd-1.options.finishInRelative": {
        _id: `${NS}.wd-1.options.finishInRelative`,
        type: "state",
        common: {
          name: "Finish in",
          type: "number",
          role: "level",
          read: true,
          write: true,
          unit: "seconds",
          min: 0,
          max: 86400,
          step: 60,
        },
        native: { bshKey: "BSH.Common.Option.FinishInRelative", nameSource: "i18n", defGeneration: 7 },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = Object.fromEntries(Object.values(objects).map(o => [o._id, o]));
    for (const [id, o] of Object.entries(objects)) {
      port.objects.set(id, structuredClone(o));
    }
    objects["wd-1.history.latest.energy"] = {
      _id: `${NS}.wd-1.history.latest.energy`,
      type: "state",
      common: { name: "Energy", type: "number", role: "value.energy.consumed", read: true, write: false, unit: "Wh" },
      native: {},
    } as unknown as ioBroker.Object;
    port.primeStates[objects["wd-1.history.latest.energy"]._id] = objects["wd-1.history.latest.energy"];
    port.objects.set("wd-1.history.latest.energy", structuredClone(objects["wd-1.history.latest.energy"]));
    port.states.set("wd-1.history.latest.energy", 412);
    port.states.set("wd-1.settings.powerState", "on");
    port.states.set("wd-1.counters.programAllTimeEffective", 2011440);
    port.states.set("wd-1.options.finishInRelative", 14160);
    await new ApplianceSync(port).primeFromObjects();
    expect(port.getCalls).toEqual([]);
    const power = port.objects.get("wd-1.settings.powerState")?.common as ioBroker.StateCommon;
    expect(power).toMatchObject({ type: "boolean", role: "switch.power", def: false });
    expect("states" in power).toBe(false);
    // What hangs on the datapoint is the user's — it stays with it.
    expect(power.custom).toEqual({ "influxdb.0": { enabled: true } });
    expect(port.states.get("wd-1.settings.powerState")).toBe(true);
    expect(port.objects.get("wd-1.counters.programAllTimeEffective")?.common).toMatchObject({ unit: "h" });
    expect(port.states.get("wd-1.counters.programAllTimeEffective")).toBe(558.7);
    expect(port.objects.get("wd-1.options.finishInRelative")?.common).toMatchObject({
      unit: "min",
      min: 0,
      max: 1440,
      step: 1,
    });
    expect(port.states.get("wd-1.options.finishInRelative")).toBe(236);
    // The run summary's energy carries no key — its id says what it is.
    expect((port.objects.get("wd-1.history.latest.energy")?.common as ioBroker.StateCommon | undefined)?.unit).toBe(
      "kWh",
    );
    expect(port.states.get("wd-1.history.latest.energy")).toBe(0.41);
    // The next start finds everything in its current form.
    const again = new FakePort();
    again.primeDevices = port.primeDevices;
    again.primeStates = Object.fromEntries(
      Object.keys(objects).map(id => [
        `${NS}.${id}`,
        { ...port.objects.get(id)!, _id: `${NS}.${id}` } as ioBroker.Object,
      ]),
    );
    for (const id of Object.keys(objects)) {
      again.objects.set(id, structuredClone(port.objects.get(id)!));
      again.states.set(id, port.states.get(id)!);
    }
    await new ApplianceSync(again).primeFromObjects();
    expect(again.extendCalls).toEqual([]);
    expect(again.stateWrites).toEqual([]);
  });

  it("drops the on/off list when a switch reaches the sync still stored as text", async () => {
    // The change of form at start failed (objects db) — the metadata refresh of the next sync must not merge the
    // boolean over the old list and leave "on"/"off" labels on a switch.
    const port = new FakePort();
    const P = "BSH.Common.EnumType.PowerState";
    port.primeDevices = {
      [`${NS}.wm-1`]: {
        _id: `${NS}.wm-1`,
        type: "device",
        common: { name: "Wm" },
        native: { haId: "HA-1", type: "Washer", enumber: "Wm", idScheme: 3 },
      } as unknown as ioBroker.Object,
    };
    const stored = {
      _id: `${NS}.wm-1.settings.powerState`,
      type: "state",
      common: {
        name: "Power",
        type: "string",
        role: "text",
        read: true,
        write: true,
        states: { off: "Off", on: "On" },
      },
      native: { bshKey: "BSH.Common.Setting.PowerState", bshValues: [`${P}.Off`, `${P}.On`], nameSource: "i18n" },
    } as unknown as ioBroker.Object;
    port.primeStates = { [stored._id]: stored };
    port.objects.set("wm-1.settings.powerState", structuredClone(stored));
    appliance(port, "HA-1", "Wm", {
      type: "Washer",
      status: [],
      settings: [
        {
          key: "BSH.Common.Setting.PowerState",
          value: `${P}.On`,
          constraints: { allowedvalues: [`${P}.Off`, `${P}.On`] },
        },
      ],
    });
    let failed = false;
    const realSet = port.setForeignObject.bind(port);
    port.setForeignObject = (id: string, obj: ioBroker.SettableObject): Promise<unknown> => {
      // Only the change of form at start fails — the write that makes the text a switch.
      if (id === `${NS}.wm-1.settings.powerState`) {
        failed = true;
        return Promise.reject(new Error("objects db down"));
      }
      return realSet(id, obj);
    };
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    expect(failed).toBe(true);
    expect((port.objects.get("wm-1.settings.powerState")?.common as ioBroker.StateCommon).type).toBe("string");
    port.setForeignObject = realSet;
    await sync.syncAppliances();
    const common = port.objects.get("wm-1.settings.powerState")?.common as ioBroker.StateCommon;
    expect(common).toMatchObject({ type: "boolean", role: "switch.power" });
    // Gone, not a stored null — the object equals the one a fresh installation creates.
    expect("states" in common).toBe(false);
  });

  it("a relabelled value list is no change for the next sync", async () => {
    // The relabelling at start keeps the remembered signature in step with the object, so the
    // first answer that carries the datapoint does not write the same labels a second time.
    const port = new FakePort();
    port.language = "de";
    const id = "wm-1.status.operationState";
    const o = "BSH.Common.EnumType.OperationState";
    port.primeDevices = {
      [`${NS}.wm-1`]: {
        _id: `${NS}.wm-1`,
        type: "device",
        common: { name: "Wm" },
        native: { haId: "HA-1", type: "Washer", enumber: "Wm", idScheme: 3 },
      } as unknown as ioBroker.Object,
    };
    appliance(port, "HA-1", "Wm", {
      type: "Washer",
      status: [{ key: "BSH.Common.Status.OperationState", value: `${o}.Ready` }],
    });
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.syncAppliances();
    const built = structuredClone(port.objects.get(id)!);
    const english = structuredClone(built);
    const states = (english.common as ioBroker.StateCommon).states as Record<string, string>;
    for (const k of Object.keys(states)) {
      states[k] = `${k} (en)`;
    }
    const again = new FakePort();
    again.language = "de";
    again.primeDevices = port.primeDevices;
    again.primeStates = { [`${NS}.${id}`]: { ...english, _id: `${NS}.${id}` } as ioBroker.Object };
    again.objects.set(id, structuredClone(english));
    appliance(again, "HA-1", "Wm", {
      type: "Washer",
      status: [{ key: "BSH.Common.Status.OperationState", value: `${o}.Ready` }],
    });
    const next = new ApplianceSync(again);
    await next.primeFromObjects();
    expect(again.objects.get(id)?.common).toEqual(built.common);
    await next.syncAppliances();
    expect(again.extendCalls.filter(c => c === id)).toHaveLength(1);
  });

  describe("an option list of an older definition generation is rebuilt once", () => {
    const programA = "Cooking.Oven.Program.HeatingMode.HotAir";
    const programB = "Cooking.Oven.Program.HeatingMode.PizzaSetting";
    const levelKey = "Cooking.Oven.Option.Level";
    const id = "ov-1.options.level";

    /**
     * An oven whose level option an older version built with values no program offers.
     *
     * @param programs the programs the appliance lists
     * @returns the port
     */
    function oven(programs: string[]): FakePort {
      const port = new FakePort();
      port.language = "de";
      const device = {
        _id: `${NS}.ov-1`,
        type: "device",
        common: { name: "Ov" },
        native: {
          haId: "HA-O",
          type: "Oven",
          enumber: "Ov",
          idScheme: 3,
          programOptions: Object.fromEntries(
            programs.map(k => [k, { ids: ["level"], keys: { level: levelKey }, v: 3 }]),
          ),
        },
      } as unknown as ioBroker.Object;
      port.primeDevices = { [`${NS}.ov-1`]: device };
      port.objects.set("ov-1", structuredClone(device));
      const stored = {
        _id: `${NS}.${id}`,
        type: "state",
        common: {
          name: "Level",
          type: "string",
          role: "text",
          read: true,
          write: true,
          states: { level01: "Level 1", whitetea: "White tea", greentea: "Green tea" },
        },
        native: {
          bshKey: levelKey,
          bshValues: [
            "Cooking.Oven.EnumType.Level.Level01",
            "Cooking.Hob.EnumType.HotWaterTemperature.WhiteTea",
            "Cooking.Hob.EnumType.HotWaterTemperature.GreenTea",
          ],
        },
      } as unknown as ioBroker.Object;
      port.primeStates = { [`${NS}.${id}`]: stored };
      port.objects.set(id, structuredClone(stored));
      appliance(port, "HA-O", "Ov", { type: "Oven", status: [], available: programs });
      return port;
    }

    /**
     * A level definition offering the given levels.
     *
     * @param program the program key
     * @param levels the level names
     * @returns the definition
     */
    function levelDef(program: string, levels: string[]): Record<string, unknown> {
      return {
        key: program,
        options: [
          {
            key: levelKey,
            type: "Cooking.Oven.EnumType.Level",
            constraints: { allowedvalues: levels.map(l => `Cooking.Oven.EnumType.Level.${l}`) },
          },
        ],
      };
    }

    it("ends with exactly the fresh union, in the dropdown and in the resolvable values", async () => {
      const port = oven([programA, programB]);
      port.getResponses.set(`/api/homeappliances/HA-O/programs/available/${programA}`, levelDef(programA, ["Level01"]));
      port.getResponses.set(`/api/homeappliances/HA-O/programs/available/${programB}`, levelDef(programB, ["Level02"]));
      const sync = new ApplianceSync(port);
      await sync.primeFromObjects();
      await sync.syncAppliances();
      const obj = port.objects.get(id) as ioBroker.StateObject;
      expect(Object.keys(obj.common.states as Record<string, string>).sort()).toEqual(["level01", "level02"]);
      expect(obj.native.bshValues).toEqual([
        "Cooking.Oven.EnumType.Level.Level01",
        "Cooking.Oven.EnumType.Level.Level02",
      ]);
      expect(obj.native.defGeneration).toBe(7);
    });

    /**
     * The level option as a first pass over program A leaves it: rebuilt and stamped.
     *
     * @returns the stored option object
     */
    async function rebuiltByA(): Promise<ioBroker.Object> {
      const port = oven([programA]);
      port.getResponses.set(`/api/homeappliances/HA-O/programs/available/${programA}`, levelDef(programA, ["Level01"]));
      const sync = new ApplianceSync(port);
      await sync.primeFromObjects();
      await sync.syncAppliances();
      return structuredClone(port.objects.get(id) as ioBroker.Object);
    }

    /**
     * Put an option object in place of the stale one of {@link oven}.
     *
     * @param port the port of {@link oven}
     * @param obj the option object
     * @param cached the programs whose cache entry is already at the current generation
     */
    function withOption(port: FakePort, obj: ioBroker.Object, cached: string[]): void {
      port.primeStates = { [`${NS}.${id}`]: obj };
      port.objects.set(id, structuredClone(obj));
      const device = port.primeDevices?.[`${NS}.ov-1`];
      const options = (device.native as { programOptions: Record<string, { v: number }> }).programOptions;
      for (const k of cached) {
        options[k] = { ...options[k], v: 7 };
      }
    }

    it("takes a step away that the definitions of this generation no longer name", async () => {
      const port = oven([programA]);
      const number = {
        _id: `${NS}.ov-1.options.setpointTemperature`,
        type: "state",
        common: { name: "T", type: "number", role: "level.temperature", unit: "°C", read: true, write: true, step: 1 },
        native: { bshKey: "Cooking.Oven.Option.SetpointTemperature", defGeneration: 5 },
      } as unknown as ioBroker.Object;
      port.primeStates[number._id] = number;
      port.objects.set("ov-1.options.setpointTemperature", structuredClone(number));
      port.getResponses.set(`/api/homeappliances/HA-O/programs/available/${programA}`, {
        key: programA,
        options: [
          {
            key: "Cooking.Oven.Option.SetpointTemperature",
            type: "Double",
            unit: "°C",
            constraints: { min: 30, max: 250 },
          },
        ],
      });
      const sync = new ApplianceSync(port);
      await sync.primeFromObjects();
      await sync.syncAppliances();
      const common = port.objects.get("ov-1.options.setpointTemperature")?.common as ioBroker.StateCommon;
      expect(common).toMatchObject({ min: 30, max: 250, unit: "°C" });
      expect(Object.keys(common)).not.toContain("step");
    });

    it("writes the stamp even when the rebuilt list equals the stored one", async () => {
      // The same list as a rebuild brings, but from before the stamp existed: without the stamp written now,
      // the next program's definition would rebuild once more and drop program A's level.
      const unstamped = await rebuiltByA();
      delete (unstamped.native as Record<string, unknown>).defGeneration;
      const port = oven([programA, programB]);
      withOption(port, unstamped, []);
      const pathB = `/api/homeappliances/HA-O/programs/available/${programB}`;
      port.getResponses.set(`/api/homeappliances/HA-O/programs/available/${programA}`, levelDef(programA, ["Level01"]));
      const sync = new ApplianceSync(port);
      await sync.primeFromObjects();
      await sync.syncAppliances();
      // A restart: the next instance knows only what the database holds.
      port.primeStates = { [`${NS}.${id}`]: structuredClone(port.objects.get(id) as ioBroker.Object) };
      port.primeDevices = { [`${NS}.ov-1`]: structuredClone(port.objects.get("ov-1") as ioBroker.Object) };
      port.getResponses.set(pathB, levelDef(programB, ["Level02"]));
      const next = new ApplianceSync(port);
      await next.primeFromObjects();
      await next.syncAppliances();
      expect((port.objects.get(id) as ioBroker.StateObject).native.bshValues).toEqual([
        "Cooking.Oven.EnumType.Level.Level01",
        "Cooking.Oven.EnumType.Level.Level02",
      ]);
    });

    it("keeps the stamp over a restart, so a new program adds to the list", async () => {
      const stamped = await rebuiltByA();
      const port = oven([programA, programB]);
      withOption(port, stamped, [programA]);
      port.getResponses.set(`/api/homeappliances/HA-O/programs/available/${programB}`, levelDef(programB, ["Level02"]));
      const sync = new ApplianceSync(port);
      await sync.primeFromObjects();
      await sync.syncAppliances();
      expect((port.objects.get(id) as ioBroker.StateObject).native.bshValues).toEqual([
        "Cooking.Oven.EnumType.Level.Level01",
        "Cooking.Oven.EnumType.Level.Level02",
      ]);
    });

    it("takes the fresh bounds of a numeric option, not the widened ones an older generation kept", async () => {
      const port = oven([programA]);
      const tempId = "ov-1.options.setpointTemperature";
      const tempKey = "Cooking.Oven.Option.SetpointTemperature";
      const stored = {
        _id: `${NS}.${tempId}`,
        type: "state",
        common: { name: "Temperature", type: "number", role: "level", read: true, write: true, min: 0, max: 500 },
        native: { bshKey: tempKey },
      } as unknown as ioBroker.Object;
      port.primeStates = { ...port.primeStates, [`${NS}.${tempId}`]: stored };
      port.objects.set(tempId, structuredClone(stored));
      port.getResponses.set(`/api/homeappliances/HA-O/programs/available/${programA}`, {
        key: programA,
        options: [
          ...(levelDef(programA, ["Level01"]).options as unknown[]),
          { key: tempKey, type: "Double", unit: "°C", constraints: { min: 30, max: 250 } },
        ],
      });
      const sync = new ApplianceSync(port);
      await sync.primeFromObjects();
      await sync.syncAppliances();
      expect(port.objects.get(tempId)?.common).toMatchObject({ min: 30, max: 250 });
    });

    it("keeps what an earlier pass rebuilt when a later pass loads the next program", async () => {
      const port = oven([programA, programB]);
      const pathA = `/api/homeappliances/HA-O/programs/available/${programA}`;
      const pathB = `/api/homeappliances/HA-O/programs/available/${programB}`;
      port.getResponses.set(pathA, levelDef(programA, ["Level01"]));
      // Program B cannot be read in the first pass.
      const sync = new ApplianceSync(port);
      await sync.primeFromObjects();
      await sync.syncAppliances();
      expect((port.objects.get(id) as ioBroker.StateObject).native.bshValues).toEqual([
        "Cooking.Oven.EnumType.Level.Level01",
      ]);
      port.getResponses.set(pathB, levelDef(programB, ["Level02"]));
      await sync.syncAppliances();
      const obj = port.objects.get(id) as ioBroker.StateObject;
      expect(obj.native.bshValues).toEqual([
        "Cooking.Oven.EnumType.Level.Level01",
        "Cooking.Oven.EnumType.Level.Level02",
      ]);
      expect(Object.keys(obj.common.states as Record<string, string>).sort()).toEqual(["level01", "level02"]);
      expect(port.getCalls.filter(c => c === pathA)).toHaveLength(1);
    });
  });
});

describe("encoded program records (2026-09-28)", () => {
  it("removes the raw datapoints an older version created for the encoded records", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.wt`]: {
        _id: `${NS}.wt`,
        type: "device",
        common: { name: "Waschtrockner" },
        native: { haId: "HA-W", type: "WasherDryer", enumber: "wt" },
      } as unknown as ioBroker.Object,
    };
    const raw = (id: string, bshKey: string): ioBroker.Object =>
      ({
        _id: `${NS}.wt.status.${id}`,
        type: "state",
        common: { name: id, type: "string", role: "text", read: true, write: false },
        native: { bshKey },
      }) as unknown as ioBroker.Object;
    port.primeStates = {
      [`${NS}.wt.status.programHistoryUid`]: raw("programHistoryUid", "LaundryCare.Common.Status.Program.History.Uid"),
      [`${NS}.wt.status.programDetailsProgram02`]: raw(
        "programDetailsProgram02",
        "LaundryCare.Common.Status.Program.Details.Program02",
      ),
      [`${NS}.wt.status.programSessionSummaryLatest`]: raw(
        "programSessionSummaryLatest",
        "BSH.Common.Status.ProgramSessionSummary.Latest",
      ),
      [`${NS}.wt.status.errorCodesList`]: raw("errorCodesList", "BSH.Common.Status.ErrorCodesList"),
    };
    const sync = new ApplianceSync(port);
    await sync.migrateRenamedStates();
    expect(port.deleted).toEqual(
      expect.arrayContaining([
        "wt.status.programHistoryUid",
        "wt.status.programDetailsProgram02",
        "wt.status.programSessionSummaryLatest",
        "wt.status.errorCodesList",
      ]),
    );
  });
});

describe("decoded program records (decision 40)", () => {
  const base = "/api/homeappliances/HA-1";
  const wd = (v: string): string => `LaundryCare.WasherDryer.Program.${v}`;
  // Real values of krobi's washer-dryer (2026-09-27); the last run: spin, 31670.
  const SUMMARY =
    '{"counter":359,"end":"2026-09-27T14:47:59.859Z","sequence":[{"configuration":{"options":[],"program":31670},"details":[{"uid":623,"value":35900},{"uid":626,"value":1},{"uid":628,"value":40},{"uid":8198,"value":21}]}],"start":"2026-09-27T14:35:55.271Z"}';
  const status = (): unknown[] => [
    { key: "LaundryCare.Common.Status.Program.History.Uid", value: "ewN7B3u2e7Y" },
    { key: "LaundryCare.Common.Status.Program.History.EffectiveTime", value: "AL0A-QAMAAw" },
    { key: "LaundryCare.Common.Status.Program.Details.Program08", value: "D3u2AAYABgAAEkg" },
    { key: "LaundryCare.Common.Status.Program.Details.Program02", value: "D3sHAF0AXwANqOA" },
    // 31699: in no program table — stays a number until learned.
    { key: "LaundryCare.Common.Status.Program.Details.Program20", value: "D3vTAAEAAQAAFGQ" },
    { key: "BSH.Common.Status.ProgramSessionSummary.Latest", value: SUMMARY },
    { key: "BSH.Common.Status.ErrorCodesList", value: "[]" },
  ];

  it("forgets every in-memory trace of an appliance removed from the account", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Wt", {
      type: "WasherDryer",
      status: [
        ...status(),
        { key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Ready" },
        // A record in a form nobody can read yet: noted once a run.
        { key: "LaundryCare.Common.Status.Program.Details.Program03", value: "zz" },
      ],
      available: [wd("Cotton")],
    });
    const sync = new ApplianceSync(port);
    port.sync = sync;
    // A read the cloud refuses for good.
    port.refusedPaths.add(`${base}/commands`);
    await sync.syncAppliances();
    // Every Map and Set of the sync, with the keys that belong to this appliance.
    const traces = (): Record<string, unknown[]> => {
      const found: Record<string, unknown[]> = {};
      const own = Object.entries(sync as unknown as Record<string, unknown>);
      const parts = own.filter(([name, v]) => name !== "port" && typeof v === "object" && v !== null && "host" in v);
      expect(parts).toHaveLength(12);
      for (const [field, v] of [...own, ...parts.flatMap(([, part]) => Object.entries(part as object))]) {
        if (!(v instanceof Map) && !(v instanceof Set)) {
          continue;
        }
        const keys = (v instanceof Map ? [...v.keys()] : [...v]).filter(
          k => typeof k === "string" && (/^wt-1($|[.|])/.test(k) || k.includes("HA-1")),
        );
        if (keys.length > 0) {
          found[field] = keys;
        }
      }
      return found;
    };
    // The pass left traces in the per-appliance memory (decoded records, the resting state …).
    expect(Object.keys(traces())).toEqual(
      expect.arrayContaining(["records", "atRest", "unreadableRecords", "refusedPaths", "knownStates"]),
    );

    sync.handleStreamEvent({ event: "DEPAIRED", id: "HA-1", data: "{}" });
    await flush();
    // A re-pairing in the same run must start clean: nothing of the removed appliance stays.
    expect(traces()).toEqual({});
  });

  it("turns the encoded records into readable datapoints and never shows the raw ones", async () => {
    const port = new FakePort();
    port.language = "de";
    // Wool is offered but not in the history: the program list the pass reads AFTER the status
    // adds it to the history's selection list — drawn before that, the history is written twice.
    appliance(port, "HA-1", "Wt", {
      type: "WasherDryer",
      status: status(),
      available: [wd("Cotton"), wd("Wool")],
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    // Drawn once, after the program list of the pass is complete — not once before it and again after.
    expect(port.extendCalls.filter(id => id === "wt-1.history.latest.program")).toHaveLength(1);
    // The last run is part of the history (krobi 2026-10-20): no channel of its own.
    expect([...port.objects.keys()].filter(id => id.includes("lastRun"))).toEqual([]);
    // Numbers the appliances' own descriptions name are programs right away: 31670 is
    // spin, 31495 cotton — and cotton takes the cloud's key the program list carries.
    expect(port.states.get("wt-1.history.latest.program")).toBe("spin");
    const h1 = port.objects.get("wt-1.history.latest.program")?.common as ioBroker.StateCommon;
    expect(h1.states).toMatchObject({ spin: "Schleudern", cotton: "Baumwolle" });
    expect(h1.name).toEqual(tName("histProgram1"));
    expect(port.states.get("wt-1.history.thirdLatest.program")).toBe("cotton");
    expect(port.states.get("wt-1.history.latest.duration")).toBe(12);
    expect(port.states.get("wt-1.history.thirdLatest.duration")).toBe(249);
    expect(port.objects.get("wt-1.history.thirdLatest.duration")?.common).toMatchObject({
      role: "time.span",
      unit: "min",
    });
    // A duration carries the catalogue's duration role (round 123, D08 duration-role).
    expect(port.objects.get("wt-1.history.latest.duration")?.common).toMatchObject({ role: "time.span", unit: "min" });
    // Each run is a channel with a name that says which run it is, in a history folder (decision 48).
    expect(port.objects.get("wt-1.history")).toMatchObject({
      type: "folder",
      common: { name: tName("channelHistory") },
    });
    expect(port.objects.get("wt-1.history.latest")).toMatchObject({
      type: "channel",
      common: { name: tName("histRun1") },
    });
    expect(port.objects.get("wt-1.history.previous")).toMatchObject({ common: { name: tName("histRun2") } });
    expect([...port.objects.keys()].some(id => /\.history\.(program|duration)\d/.test(id))).toBe(false);
    expect(port.states.get("wt-1.statistics.cotton.completed")).toBe(93);
    expect(port.states.get("wt-1.statistics.cotton.started")).toBe(95);
    expect(port.states.get("wt-1.statistics.cotton.runtime")).toBe(248.7);
    expect(port.objects.get("wt-1.statistics.cotton.runtime")?.common).toMatchObject({ role: "time.span", unit: "h" });
    // A counter has no unit and keeps the plain role.
    expect(port.objects.get("wt-1.statistics.cotton.completed")?.common?.role).toBe("value");
    expect(port.states.get("wt-1.statistics.spin.completed")).toBe(6);
    // A number no description names stays a number, readably labelled.
    expect(port.states.get("wt-1.statistics.program31699.completed")).toBe(1);
    expect(port.objects.get("wt-1.statistics.program31699")?.common?.name).toEqual(tName("unknownProgram", 31699));
    expect(port.objects.get("wt-1.statistics")?.type).toBe("folder");
    expect(port.states.get("wt-1.history.latest.start")).toBe(Date.parse("2026-09-27T14:35:55.271Z"));
    expect(port.states.get("wt-1.history.latest.duration")).toBe(12);
    expect(port.objects.get("wt-1.history.latest.duration")?.common).toMatchObject({ role: "time.span", unit: "min" });
    // The run's own figures — water in litres, not the millilitres the appliance counts.
    expect(port.states.get("wt-1.history.latest.water")).toBe(35.9);
    expect(port.states.get("wt-1.history.latest.energy")).toBe(0.04);
    expect((port.objects.get("wt-1.history.latest.energy")?.common as ioBroker.StateCommon | undefined)?.unit).toBe(
      "kWh",
    );
    expect(port.states.get("wt-1.history.latest.detergent")).toBe(21);
    expect(port.objects.has("wt-1.history.latest.softener")).toBe(false);
    expect(port.states.get("wt-1.history.latest.endTrigger")).toBe("programabortedbyuser");
    const trigger = port.objects.get("wt-1.history.latest.endTrigger")?.common as ioBroker.StateCommon;
    expect(trigger.states).toMatchObject({ programfinished: "Programm beendet" });
    expect(port.states.get("wt-1.status.errorCodes")).toBe("");
    // The adapter's own name in every language, never an English label derived from the id.
    expect(port.objects.get("wt-1.status.errorCodes")?.common?.name).toEqual(tName("stErrorCodes"));
    expect(port.states.get("wt-1.status.faultActive")).toBe(false);
    for (const raw of [
      "programHistoryUid",
      "programHistoryEffectiveTime",
      "programSessionSummaryLatest",
      "errorCodesList",
    ]) {
      expect(port.objects.has(`wt-1.status.${raw}`)).toBe(false);
    }
    expect([...port.objects.keys()].some(id => id.includes("programDetails"))).toBe(false);
    // A decoded datapoint carries no BSH key: the start-up repairs must not take it for a mapped one.
    expect((port.objects.get("wt-1.history.latest.program")?.native as { bshKey?: string }).bshKey).toBeUndefined();

    // A second pass with the same records writes no object at all.
    port.extendCalls.length = 0;
    await sync.syncAppliances();
    expect(port.extendCalls.filter(id => /\.(history|statistics|lastRun)\b|errorCodes/.test(id))).toEqual([]);
  });

  it("keeps a learned program number over a restart", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.wt-1`]: {
        _id: `${NS}.wt-1`,
        type: "device",
        common: { name: "Wt" },
        native: {
          haId: "HA-1",
          type: "WasherDryer",
          enumber: "Wt",
          idScheme: 3,
          programUids: { 31699: wd("SportShoes.SportShoes.SportShoes") },
        },
      } as unknown as ioBroker.Object,
    };
    appliance(port, "HA-1", "Wt", { type: "WasherDryer", status: [], available: [wd("Cotton")] });
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.syncAppliances();
    sync.handleStreamEvent({
      event: "STATUS",
      id: "HA-1",
      data: JSON.stringify({
        items: [{ key: "LaundryCare.Common.Status.Program.Details.Program20", value: "D3vTAAEAAQAAFGQ" }],
      }),
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(port.objects.has("wt-1.statistics.sportshoes.completed")).toBe(true);
    expect(port.objects.has("wt-1.statistics.program31699.completed")).toBe(false);
  });

  it("moves the statistics of a number the program table names now, with the recording", async () => {
    // An older version could not name 31673 and drew it as `program31673`; the table names it since decision 49.
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.wt-1`]: {
        _id: `${NS}.wt-1`,
        type: "device",
        common: { name: "Wt" },
        native: { haId: "HA-1", type: "WasherDryer", enumber: "Wt", idScheme: 3 },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.wt-1.statistics.program31673.completed`]: {
        _id: `${NS}.wt-1.statistics.program31673.completed`,
        type: "state",
        common: {
          name: "Program 31673 · Runs completed",
          type: "number",
          role: "value",
          read: true,
          write: false,
          custom: { "influxdb.0": { enabled: true } },
        },
        native: {},
      } as unknown as ioBroker.Object,
    };
    // The stored tree as the database holds it (the priming reads the list, a move copies the objects).
    const stored = port.primeStates[`${NS}.wt-1.statistics.program31673.completed`];
    await port.extendObject("wt-1.statistics.program31673.completed", {
      type: "state",
      common: stored.common as ioBroker.StateCommon,
      native: {},
    });
    appliance(port, "HA-1", "Wt", { type: "WasherDryer", status: [], available: [wd("Cotton")] });
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.syncAppliances();
    sync.handleStreamEvent({
      event: "STATUS",
      id: "HA-1",
      data: JSON.stringify({
        items: [{ key: "LaundryCare.Common.Status.Program.Details.Program20", value: "D3u5AAEAAQAAFGQ" }],
      }),
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(port.objects.has("wt-1.statistics.program31673.completed")).toBe(false);
    const moved = port.objects.get("wt-1.statistics.sportshoes.completed")?.common as ioBroker.StateCommon;
    expect(moved.custom).toMatchObject({ "influxdb.0": { enabled: true } });
    expect(moved.name).toMatchObject({ en: "Sports shoes · Runs completed" });
    expect(port.states.get("wt-1.statistics.sportshoes.completed")).toBe(1);
  });

  it("moves the statistics of a number the program table names now at start, before the appliance reports them", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.wt-1`]: {
        _id: `${NS}.wt-1`,
        type: "device",
        common: { name: "Wt" },
        native: { haId: "HA-1", type: "WasherDryer", enumber: "Wt", idScheme: 3 },
      } as unknown as ioBroker.Object,
    };
    const stored = {
      _id: `${NS}.wt-1.statistics.program31673.completed`,
      type: "state",
      common: {
        name: "Program 31673 · Runs completed",
        type: "number",
        role: "value",
        read: true,
        write: false,
        custom: { "influxdb.0": { enabled: true } },
      },
      native: {},
    } as unknown as ioBroker.Object;
    port.primeStates = { [`${NS}.wt-1.statistics.program31673.completed`]: stored };
    await port.extendObject("wt-1.statistics.program31673", { type: "channel", common: { name: "Program 31673" } });
    await port.extendObject("wt-1.statistics.program31673.completed", {
      type: "state",
      common: stored.common as ioBroker.StateCommon,
      native: {},
    });
    port.states.set("wt-1.statistics.program31673.completed", 1);
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    expect(port.objects.has("wt-1.statistics.program31673.completed")).toBe(false);
    const moved = port.objects.get("wt-1.statistics.sportshoes.completed")?.common as ioBroker.StateCommon;
    expect(moved.custom).toMatchObject({ "influxdb.0": { enabled: true } });
    expect(moved.name).toMatchObject({ en: "Sports shoes · Runs completed" });
    expect(port.objects.get("wt-1.statistics.sportshoes")?.common?.name).toMatchObject({ en: "Sports shoes" });
  });

  it("leaves the statistics of a number no table names where they stand", async () => {
    const port = new FakePort();
    seed(port, {
      [`${NS}.wt-1`]: {
        type: "device",
        common: { name: "Wt" },
        native: { haId: "HA-1", type: "WasherDryer", enumber: "Wt", idScheme: 3 },
      },
      [`${NS}.wt-1.statistics.program99999.completed`]: {
        type: "state",
        common: { name: "Runs", type: "number", role: "value", read: true, write: false },
        native: {},
      },
    });
    await new ApplianceSync(port).primeFromObjects();
    expect(port.moves).toEqual([]);
    expect(port.objects.has("wt-1.statistics.program99999.completed")).toBe(true);
    expect(port.extendCalls.filter(id => id.startsWith("wt-1.statistics"))).toEqual([]);
  });

  it("names the channels of the runs and of the programs at start, before the appliance reports them", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.wt-1`]: {
        _id: `${NS}.wt-1`,
        type: "device",
        common: { name: "Wt" },
        native: {
          haId: "HA-1",
          type: "WasherDryer",
          enumber: "Wt",
          idScheme: 3,
          programUids: { 555: wd("Mix.HHMix") },
        },
      } as unknown as ioBroker.Object,
    };
    const old = ["history.latest", "history.thirdLatest", "history.run120Latest"];
    old.push("statistics.program99999", "statistics.sportshoes", "statistics.hhmix", "statistics.hhmix555");
    // a program and a run nothing names, a channel of another kind and one deeper keep the name they have
    const kept = ["wt-1.statistics.nothingweknow", "wt-1.history.run5Latest", "wt-1.other.program5"];
    kept.push("wt-1.history.latest.deeper", "elsewhere.history.latest");
    port.primeChannels = Object.fromEntries(
      [...old.map(id => `wt-1.${id}`), ...kept].map(id => [
        `${NS}.${id}`,
        { _id: `${NS}.${id}`, type: "channel", common: { name: "old" }, native: {} } as unknown as ioBroker.Object,
      ]),
    );
    // one that carries its name already is not written again
    port.primeChannels[`${NS}.wt-1.history.previous`] = {
      _id: `${NS}.wt-1.history.previous`,
      type: "channel",
      common: { name: tName("histRun2") },
      native: {},
    } as unknown as ioBroker.Object;
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    const name = (id: string): unknown => port.objects.get(`wt-1.${id}`)?.common?.name;
    expect(name("history.latest")).toEqual(tName("histRun1"));
    expect(name("history.thirdLatest")).toEqual(tName("histRun3"));
    expect(name("history.run120Latest")).toEqual(tName("histRunN", 120));
    expect(name("statistics.program99999")).toEqual(tName("unknownProgram", 99999));
    expect(name("statistics.sportshoes")).toMatchObject({ en: "Sports shoes" });
    expect(name("statistics.hhmix")).toEqual(programLabels(wd("Mix.HHMix")));
    expect(name("statistics.hhmix555")).toEqual(programLabels(wd("Mix.HHMix")));
    for (const id of [...kept, "wt-1.history.previous"]) {
      expect(port.extendCalls).not.toContain(id);
    }
  });

  it("learns a program number from the run it saw, and moves its statistics with the recording", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.parse("2026-09-27T14:36:10Z"));
      const port = new FakePort();
      appliance(port, "HA-1", "Wt", { type: "WasherDryer", status: [], available: [wd("Cotton")] });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      // Numbers first, while nothing is learned; the user records one of them.
      sync.handleStreamEvent({
        event: "STATUS",
        id: "HA-1",
        data: JSON.stringify({
          items: [{ key: "LaundryCare.Common.Status.Program.Details.Program20", value: "D3vTAAEAAQAAFGQ" }],
        }),
      });
      await vi.advanceTimersByTimeAsync(10);
      await port.extendObject("wt-1.statistics.program31699.completed", {
        common: { custom: { "influxdb.0": { enabled: true } } },
      });
      // The sports-shoes program runs (seen at 14:36:10, inside the run) …
      sync.handleStreamEvent({
        event: "NOTIFY",
        id: "HA-1",
        data: JSON.stringify({
          items: [{ key: "BSH.Common.Root.ActiveProgram", value: wd("SportShoes.SportShoes.SportShoes") }],
        }),
      });
      await vi.advanceTimersByTimeAsync(10);
      // … and ends: the summary names number 31699.
      vi.setSystemTime(Date.parse("2026-09-27T14:48:10Z"));
      sync.handleStreamEvent({
        event: "STATUS",
        id: "HA-1",
        data: JSON.stringify({
          items: [
            {
              key: "BSH.Common.Status.ProgramSessionSummary.Latest",
              value: SUMMARY.replace('"program":31670', '"program":31699'),
            },
          ],
        }),
      });
      await vi.advanceTimersByTimeAsync(50);
      expect((port.objects.get("wt-1")?.native as { programUids?: object }).programUids).toEqual({
        31699: wd("SportShoes.SportShoes.SportShoes"),
      });
      expect(port.states.get("wt-1.history.latest.program")).toBe("sportshoes");
      expect(port.objects.has("wt-1.statistics.program31699.completed")).toBe(false);
      const moved = port.objects.get("wt-1.statistics.sportshoes.completed")?.common as ioBroker.StateCommon;
      expect(moved.custom).toMatchObject({ "influxdb.0": { enabled: true } });
      expect(port.states.get("wt-1.statistics.sportshoes.completed")).toBe(1);
      expect(port.objects.get("wt-1.statistics.sportshoes")?.common?.name).toMatchObject({
        en: "Sports shoes",
        de: "Sportschuhe",
      });
      // Every program has the same three counters — the name says which program.
      expect(moved.name).toMatchObject({
        en: "Sports shoes · Runs completed",
        de: "Sportschuhe · Abgeschlossene Läufe",
      });
      // A number keeps the program it was learned with: a later run of another
      // program under the same number teaches nothing (seen INSIDE that run's window).
      vi.setSystemTime(Date.parse("2026-09-27T15:35:00Z"));
      sync.handleStreamEvent({
        event: "NOTIFY",
        id: "HA-1",
        data: JSON.stringify({ items: [{ key: "BSH.Common.Root.ActiveProgram", value: wd("Wool") }] }),
      });
      await vi.advanceTimersByTimeAsync(10);
      vi.setSystemTime(Date.parse("2026-09-27T16:00:00Z"));
      sync.handleStreamEvent({
        event: "STATUS",
        id: "HA-1",
        data: JSON.stringify({
          items: [
            {
              key: "BSH.Common.Status.ProgramSessionSummary.Latest",
              value: SUMMARY.replace('"program":31670', '"program":31699')
                .replace("2026-09-27T14:35:55.271Z", "2026-09-27T15:30:00Z")
                .replace("2026-09-27T14:47:59.859Z", "2026-09-27T16:10:00Z"),
            },
          ],
        }),
      });
      await vi.advanceTimersByTimeAsync(50);
      expect((port.objects.get("wt-1")?.native as { programUids?: object }).programUids).toEqual({
        31699: wd("SportShoes.SportShoes.SportShoes"),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("moves statistics named from the descriptions when the appliance reports the program by another key", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.parse("2026-09-27T14:36:10Z"));
      const port = new FakePort();
      appliance(port, "HA-1", "Wt", { type: "WasherDryer", status: [], available: [wd("Cotton")] });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      // 31617 is "…HygieneDryLaundry.FastHygiene.FastHygiene" in the descriptions.
      sync.handleStreamEvent({
        event: "STATUS",
        id: "HA-1",
        data: JSON.stringify({
          items: [{ key: "LaundryCare.Common.Status.Program.Details.Program05", value: "D3uBAAIAAwAADhA" }],
        }),
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(port.states.get("wt-1.statistics.fasthygiene.completed")).toBe(2);
      // The appliance runs it as "…HygienePlus": that is the program the number stands for here.
      sync.handleStreamEvent({
        event: "NOTIFY",
        id: "HA-1",
        data: JSON.stringify({ items: [{ key: "BSH.Common.Root.ActiveProgram", value: wd("HygienePlus") }] }),
      });
      await vi.advanceTimersByTimeAsync(10);
      vi.setSystemTime(Date.parse("2026-09-27T14:48:10Z"));
      sync.handleStreamEvent({
        event: "STATUS",
        id: "HA-1",
        data: JSON.stringify({
          items: [
            {
              key: "BSH.Common.Status.ProgramSessionSummary.Latest",
              value: SUMMARY.replace('"program":31670', '"program":31617'),
            },
          ],
        }),
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(port.objects.has("wt-1.statistics.fasthygiene.completed")).toBe(false);
      expect(port.states.get("wt-1.statistics.hygieneplus.completed")).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("learns nothing from a summary read again while another program runs", async () => {
    vi.useFakeTimers();
    try {
      // A reconnect an hour after the spin run: cotton runs now, the summary is the old one.
      vi.setSystemTime(Date.parse("2026-09-27T15:50:00Z"));
      const port = new FakePort();
      appliance(port, "HA-1", "Wt", { type: "WasherDryer", status: [], available: [wd("Cotton")] });
      port.getResponses.set(`${base}/programs/active`, { key: wd("Cotton") });
      port.getResponses.set(`${base}/status`, {
        status: [{ key: "BSH.Common.Status.ProgramSessionSummary.Latest", value: SUMMARY }],
      });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      // The second pass reads the summary again while cotton — seen running since
      // 15:50, long after that run ended — is still the running program.
      await sync.syncAppliances();
      expect((port.objects.get("wt-1")?.native as { programUids?: object }).programUids).toBeUndefined();
      // (31670 is spin by the appliances' descriptions — named, but nothing LEARNED.)
      expect(port.states.get("wt-1.history.latest.program")).toBe("spin");
    } finally {
      vi.useRealTimers();
    }
  });

  it("names the program of a favourite slot instead of showing its raw record", async () => {
    const port = new FakePort();
    port.language = "de";
    appliance(port, "HA-1", "Spueler", {
      type: "Dishwasher",
      status: [],
      settings: [
        {
          key: "BSH.Common.Setting.Favorite.001.Program",
          value: '{"length":1,"list":[{"program":8200,"options":[{"uid":5136,"value":false}]}]}',
        },
      ],
      available: ["Dishcare.Dishwasher.Program.Eco50"],
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    // 8200 is pre-rinse by the dishwashers' own descriptions.
    expect(port.states.get("spueler-1.favorites.001.program")).toBe("prerinse");
    const fav = port.objects.get("spueler-1.favorites.001.program")?.common as ioBroker.StateCommon;
    expect(fav.states).toMatchObject({ prerinse: "Vorspülen" });
    expect(fav.write).toBe(false);
  });

  it("names the program a hob suggests for a favourite, each under a name of its own", async () => {
    const port = new FakePort();
    const suggestion = (name: string): object => ({
      key: `Cooking.Hob.Status.Favorite.Suggestion.Program.${name}`,
      value: '{"length":1,"list":[{"program":12289,"options":[{"uid":5123,"value":20}]}]}',
    });
    appliance(port, "HA-1", "Hob", { type: "Hob", status: [suggestion("PanBoost"), suggestion("KeepWarm")] });
    await new ApplianceSync(port).syncAppliances();
    const ids = [...port.objects.keys()].filter(id => id.includes("uggestion"));
    expect(ids.sort()).toEqual([
      "hob-1.status.favoriteSuggestionProgramKeepWarm",
      "hob-1.status.favoriteSuggestionProgramPanBoost",
    ]);
    for (const id of ids) {
      expect(port.states.get(id)).toMatch(/^[a-z0-9.]+$/);
    }
    expect(sharedNames(port, "hob-1")).toEqual([]);
    expect(unexplainedPartValues(port, "hob-1")).toEqual([]);
  });

  it("names the program of a favourite slot the cloud sends as a program record", async () => {
    const port = new FakePort();
    port.language = "de";
    appliance(port, "HA-1", "Spueler", {
      type: "Dishwasher",
      status: [],
      settings: [
        {
          key: "BSH.Common.Setting.Favorite.001.Program",
          value: [
            {
              key: "Dishcare.Dishwasher.Program.PreRinse",
              options: [{ key: "BSH.Common.Option.StartInRelative", value: 0, unit: "seconds", name: "Startzeit" }],
              name: "Vorspülen",
            },
          ],
        },
      ],
      available: ["Dishcare.Dishwasher.Program.Eco50"],
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    expect(port.states.get("spueler-1.favorites.001.program")).toBe("prerinse");
    const fav = port.objects.get("spueler-1.favorites.001.program")?.common as ioBroker.StateCommon;
    expect(fav.states).toMatchObject({ prerinse: "Vorspülen" });
    expect(fav.write).toBe(false);
    expect(port.logs.filter(l => l.includes("cannot read yet"))).toEqual([]);
  });

  it("keeps a program's statistics under one id whether the program list is known before or after", async () => {
    // On an upgrade the program list stands in the database before the status is
    // read; two programs ending in "Cotton" then make the list's short value two
    // segments — the statistics id must not follow it.
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.wt-1`]: {
        _id: `${NS}.wt-1`,
        type: "device",
        common: { name: "Wt" },
        native: { haId: "HA-1", type: "WasherDryer", enumber: "Wt", idScheme: 3 },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.wt-1.programs.selectedProgram`]: {
        _id: `${NS}.wt-1.programs.selectedProgram`,
        type: "state",
        common: { name: "Program", type: "string", role: "text", read: true, write: true, states: {} },
        native: {
          bshKey: "BSH.Common.Root.SelectedProgram",
          bshValues: [wd("Cotton"), wd("Cotton.Cotton.Cotton")],
        },
      } as unknown as ioBroker.Object,
    };
    appliance(port, "HA-1", "Wt", {
      type: "WasherDryer",
      status: [{ key: "LaundryCare.Common.Status.Program.Details.Program02", value: "D3sHAF0AXwANqOA" }],
      available: [wd("Cotton"), wd("Cotton.Cotton.Cotton")],
    });
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.syncAppliances();
    expect(port.states.get("wt-1.statistics.cotton.completed")).toBe(93);
    expect([...port.objects.keys()].filter(id => id.startsWith("wt-1.statistics.") && !id.includes(".cotton"))).toEqual(
      [],
    );
  });

  it("names 31637 of a washer-dryer mix, the program its cloud runs, whatever the program list", async () => {
    // krobi's washer-dryer (2026-12-15): the API access learned 31637 as "…Program.Mix", the
    // descriptions name it "…Program.Mix.HHMix.HHMix" — the app access drew `statistics.hhmix`.
    for (const available of [[wd("Mix")], []]) {
      const port = new FakePort();
      appliance(port, "HA-1", "Wt", {
        type: "WasherDryer",
        status: [{ key: "LaundryCare.Common.Status.Program.Details.Program05", value: "D3uVAAMAAwAADhA" }],
        available,
      });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      expect(port.states.get("wt-1.statistics.mix.completed")).toBe(3);
      expect([...port.objects.keys()].filter(id => id.includes("statistics.hhmix"))).toEqual([]);
    }
  });

  it("moves the statistics an older table drew as hhmix to mix at start, with the recording", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.wt-1`]: {
        _id: `${NS}.wt-1`,
        type: "device",
        common: { name: "Wt" },
        native: { haId: "HA-1", type: "WasherDryer", enumber: "Wt", idScheme: 3 },
      } as unknown as ioBroker.Object,
    };
    const stored = {
      _id: `${NS}.wt-1.statistics.hhmix.completed`,
      type: "state",
      common: {
        name: "Mix · Runs completed",
        type: "number",
        role: "value",
        read: true,
        write: false,
        custom: { "influxdb.0": { enabled: true } },
      },
      native: {},
    } as unknown as ioBroker.Object;
    port.primeStates = { [`${NS}.wt-1.statistics.hhmix.completed`]: stored };
    await port.extendObject("wt-1.statistics.hhmix", { type: "channel", common: { name: "Mix" } });
    await port.extendObject("wt-1.statistics.hhmix.completed", {
      type: "state",
      common: stored.common as ioBroker.StateCommon,
      native: {},
    });
    port.states.set("wt-1.statistics.hhmix.completed", 3);
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    expect(port.objects.has("wt-1.statistics.hhmix.completed")).toBe(false);
    const moved = port.objects.get("wt-1.statistics.mix.completed")?.common as ioBroker.StateCommon;
    expect(moved.custom).toMatchObject({ "influxdb.0": { enabled: true } });
    expect(port.states.get("wt-1.statistics.mix.completed")).toBe(3);
  });

  it("draws the last run from a summary the stream hands over as an object", async () => {
    // krobi's washer-dryer (2026-10-10): the run summary came through the stream
    // already parsed, and no last-run datapoint was ever drawn.
    const port = new FakePort();
    appliance(port, "HA-1", "Wt", { type: "WasherDryer", status: [], available: [wd("Cotton")] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    sync.handleStreamEvent({
      event: "STATUS",
      id: "HA-1",
      data: JSON.stringify({
        items: [{ key: "BSH.Common.Status.ProgramSessionSummary.Latest", value: JSON.parse(SUMMARY) as unknown }],
      }),
    });
    await flush();
    expect(port.states.get("wt-1.history.latest.program")).toBe("spin");
    expect(port.states.get("wt-1.history.latest.duration")).toBe(12);
    expect(port.states.get("wt-1.history.latest.water")).toBe(35.9);
    expect(port.logs.filter(l => l.includes("cannot read yet"))).toEqual([]);
  });

  it("shows the last run's water in litres with one decimal, like the lifetime total", async () => {
    const port = new FakePort();
    const summary = JSON.parse(SUMMARY) as { sequence: Array<{ details: Array<{ uid: number; value: number }> }> };
    const water = summary.sequence[0].details.find(d => d.uid === 623);
    if (water === undefined) {
      throw new Error("the summary carries no water");
    }
    water.value = 35_940;
    appliance(port, "HA-1", "Wt", {
      type: "WasherDryer",
      status: [{ key: "BSH.Common.Status.ProgramSessionSummary.Latest", value: JSON.stringify(summary) }],
    });
    await new ApplianceSync(port).syncAppliances();
    expect(port.states.get("wt-1.history.latest.water")).toBe(35.9);
  });

  it("shows nothing for a record of a shape it cannot read, and says so once", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Wt", {
      type: "WasherDryer",
      status: [
        { key: "BSH.Common.Status.ProgramSessionSummary.Latest", value: "ewN7e3sDewc" },
        { key: "LaundryCare.Common.Status.Program.Details.Program03", value: "AEQAGABFAAA" },
        { key: "LaundryCare.Common.Status.Program.Details.Program04", value: "AEQAGABFAAA" },
      ],
      settings: [{ key: "BSH.Common.Setting.Favorite.001.Program", value: '[{"slot":1}]' }],
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    await sync.syncAppliances();
    expect(
      [...port.objects.keys()].filter(id =>
        /history|lastRun|statistics|programDetails|SessionSummary|favorites\.001\.program/.test(id),
      ),
    ).toEqual([]);
    const lines = port.logs.filter(l => l.startsWith("info: ") && l.includes("cannot read yet"));
    expect(lines).toHaveLength(3);
  });
});

describe("object writes per start (every fixture appliance)", () => {
  // The fleet measured at most three writes per object and start (tooling round 60):
  // create, and at most two metadata refreshes while the pass learns lists. This
  // replays each inventory fixture the way the fixture server answers it.
  const DIR = join(__dirname, "../../test/fixtures/inventory");
  const MAX_OBJECT_WRITES = 3;
  for (const file of readdirSync(DIR).filter(f => f.endsWith(".json"))) {
    const name = file.replace(/\.json$/, "");
    it(`writes no object of a ${name} more than ${MAX_OBJECT_WRITES} times, and gives no two datapoints one name`, async () => {
      const fixture = JSON.parse(readFileSync(join(DIR, file), "utf8")) as {
        type: string;
        status: Array<Record<string, unknown>>;
        settings: Array<Record<string, unknown>>;
        programs: string[];
        programOptions: unknown[];
        commands: unknown[];
      };
      const port = new FakePort();
      port.language = "de";
      const base = "/api/homeappliances/HA-1";
      appliance(port, "HA-1", name, {
        type: fixture.type,
        status: fixture.status,
        settings: fixture.settings.map(({ constraints: _drop, ...rest }) => rest),
        available: fixture.programs,
        commands: fixture.commands,
      });
      for (const setting of fixture.settings) {
        port.getResponses.set(`${base}/settings/${String(setting.key)}`, setting);
      }
      for (const program of fixture.programs) {
        port.getResponses.set(`${base}/programs/available/${program}`, {
          key: program,
          options: fixture.programOptions,
        });
      }
      if (fixture.programs.length > 0) {
        port.getResponses.set(`${base}/programs/selected`, { key: fixture.programs[0], options: [] });
      }
      port.getResponses.set(`${base}/programs/active`, null);
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      const counts = new Map<string, number>();
      for (const id of port.extendCalls) {
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
      const over = [...counts].filter(([, n]) => n > MAX_OBJECT_WRITES).map(([id, n]) => `${id}: ${n}`);
      expect(over).toEqual([]);
      const [deviceId] = [...port.objects.keys()].filter(id => !id.includes(".") && id !== "info");
      expect(sharedNames(port, deviceId)).toEqual([]);
    });
  }
});

describe("a tree that makes sense on every appliance type (decision 48)", () => {
  it("creates no datapoint for the appliance's own connection and firmware, and reads no definition for them", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Wt", {
      type: "WasherDryer",
      status: [
        { key: "BSH.Common.Status.BackendConnected", value: true },
        { key: "LaundryCare.Common.Status.Version.Smm.DomainFw", value: "2.5.0 17.10.2024 07:55:52" },
        { key: "BSH.Common.Status.SoftwareUpdateTransactionID", value: 0 },
        { key: "BSH.Common.Status.WiFiSignalStrength", value: -61 },
      ],
      settings: [
        { key: "BSH.Common.Setting.AllowBackendConnection", value: true },
        {
          key: "BSH.Common.Setting.Timezone",
          value: '{"tz":"CET-1CEST,M3.5.0/2,M10.5.0/3","tzName":"Europe/Vienna"}',
        },
        { key: "BSH.Common.Setting.ChildLock", value: false },
      ],
      commands: [
        { key: "BSH.Common.Command.DeactivateWiFi" },
        { key: "BSH.Common.Command.ApplyNetworkReset" },
        { key: "BSH.Common.Command.ApplyFactoryReset" },
        { key: "BSH.Common.Command.SetWaterHardness" },
        { key: "BSH.Common.Command.AllowSoftwareUpdate" },
        { key: "BSH.Common.Command.AllowCustomerServiceConnectionLocalWiFi" },
        { key: "BSH.Common.Command.DisallowCustomerServiceConnection" },
        { key: "BSH.Common.Command.DisconnectCustomerService" },
        { key: "BSH.Common.Command.ConnectLocalCustomerService" },
      ],
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const ids = [...port.objects.keys()];
    expect(
      ids.filter(id =>
        /backendConnected|allowBackendConnection|version|deactivateWiFi|Reset|transaction|timezone|waterHardness/i.test(
          id,
        ),
      ),
    ).toEqual([]);
    expect(port.getCalls.filter(p => /AllowBackendConnection|Timezone/.test(p))).toEqual([]);
    // What a user reads or uses stays.
    // The Wi-Fi reception stands under info (krobi 2026-12-17 11:39).
    expect(port.objects.has("wt-1.info.wifiSignal")).toBe(true);
    expect(port.objects.has("wt-1.status.wiFiSignalStrength")).toBe(false);
    // The customer service commands are buttons with the adapter's own names (krobi 2026-12-17 11:39).
    for (const [id, name] of [
      ["allowCustomerServiceConnectionLocalWiFi", "cmdAllowCustomerService"],
      ["disallowCustomerServiceConnection", "cmdDisallowCustomerService"],
      ["disconnectCustomerService", "cmdDisconnectCustomerService"],
      ["connectLocalCustomerService", "cmdConnectLocalCustomerService"],
    ] as const) {
      const common = port.objects.get(`wt-1.commands.${id}`)?.common as ioBroker.StateCommon | undefined;
      expect(common?.role, id).toBe("button");
      expect(common?.name, id).toEqual(tName(name));
    }
    expect(port.objects.has("wt-1.settings.childLock")).toBe(true);
    // The install command is the button under info, never a second one under commands.
    expect(port.objects.has("wt-1.commands.allowSoftwareUpdate")).toBe(false);
    expect(port.objects.get("wt-1.info.firmwareUpdate")?.common).toMatchObject({ role: "button", write: true });
    // The stream brings them too — and is left out the same way.
    sync.handleStreamEvent({
      event: "STATUS",
      id: "HA-1",
      data: JSON.stringify({ items: [{ key: "BSH.Common.Status.BackendConnected", value: true }] }),
    });
    await flush();
    expect(port.objects.has("wt-1.status.backendConnected")).toBe(false);
  });

  it("removes the ones an earlier version created — a button too — handing rooms and functions on", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.wt-1`]: {
        _id: "",
        type: "device",
        common: {},
        native: { haId: "HA-1", type: "WasherDryer" },
      } as unknown as ioBroker.Object,
    };
    const state = (bshKey: string, type: string, role: string): ioBroker.Object =>
      ({ _id: "", type: "state", common: { name: "x", type, role }, native: { bshKey } }) as unknown as ioBroker.Object;
    port.primeStates = {
      [`${NS}.wt-1.status.backendConnected`]: state("BSH.Common.Status.BackendConnected", "boolean", "indicator"),
      [`${NS}.wt-1.status.versionSmmDomainFw`]: state(
        "LaundryCare.Common.Status.Version.Smm.DomainFw",
        "string",
        "text",
      ),
      [`${NS}.wt-1.settings.allowBackendConnection`]: state(
        "BSH.Common.Setting.AllowBackendConnection",
        "boolean",
        "switch",
      ),
      [`${NS}.wt-1.settings.timezone`]: state("BSH.Common.Setting.Timezone", "string", "text"),
      [`${NS}.wt-1.commands.deactivateWiFi`]: state("BSH.Common.Command.DeactivateWiFi", "boolean", "button"),
      [`${NS}.wt-1.commands.applyNetworkReset`]: state("BSH.Common.Command.ApplyNetworkReset", "boolean", "button"),
      [`${NS}.wt-1.commands.applyFactoryReset`]: state("BSH.Common.Command.ApplyFactoryReset", "boolean", "button"),
      [`${NS}.wt-1.commands.setWaterHardness`]: state("BSH.Common.Command.SetWaterHardness", "boolean", "button"),
      [`${NS}.wt-1.commands.acknowledgeEvent`]: state("BSH.Common.Command.AcknowledgeEvent", "boolean", "button"),
      [`${NS}.wt-1.status.operationState`]: state("BSH.Common.Status.OperationState", "string", "text"),
      // krobi 2026-12-17 11:55/12:01: energy manager unpairing, the Bluetooth presence check, the demo mode.
      [`${NS}.wt-1.commands.depairCustomerEnergyManager`]: state(
        "BSH.Common.Command.DepairCustomerEnergyManager",
        "boolean",
        "button",
      ),
      [`${NS}.wt-1.options.bluetoothPresenceToken`]: state(
        "BSH.Common.Option.BluetoothPresenceToken",
        "string",
        "text",
      ),
      [`${NS}.wt-1.status.bluetoothPresenceDetection`]: state(
        "BSH.Common.Status.BluetoothPresenceDetection",
        "string",
        "text",
      ),
      [`${NS}.wt-1.events.demoModeRunning`]: state("BSH.Common.Event.DemoModeRunning", "boolean", "indicator"),
    };
    for (const [fullId, obj] of Object.entries(port.primeStates)) {
      port.objects.set(fullId.slice(`${NS}.`.length), obj);
    }
    port.objects.set("wt-1.status", { type: "channel", common: { name: "Status" }, native: {} });
    port.objects.set("wt-1.settings", { type: "channel", common: { name: "Settings" }, native: {} });
    port.foreign.set("enum.rooms.laundry", {
      type: "enum",
      common: { name: "Laundry", members: [`${NS}.wt-1.status.backendConnected`, `${NS}.wt-1.status.operationState`] },
      native: {},
    } as unknown as ioBroker.Object);
    const sync = new ApplianceSync(port);
    await sync.migrateRenamedStates();
    for (const id of [
      "wt-1.status.backendConnected",
      "wt-1.status.versionSmmDomainFw",
      "wt-1.settings.allowBackendConnection",
      "wt-1.settings.timezone",
      "wt-1.commands.deactivateWiFi",
      "wt-1.commands.applyNetworkReset",
      "wt-1.commands.applyFactoryReset",
      "wt-1.commands.setWaterHardness",
      "wt-1.commands.depairCustomerEnergyManager",
      "wt-1.options.bluetoothPresenceToken",
      "wt-1.status.bluetoothPresenceDetection",
      "wt-1.events.demoModeRunning",
    ]) {
      expect(port.objects.has(id), id).toBe(false);
    }
    // The other button and the other status stay where they are.
    expect(port.objects.has("wt-1.commands.acknowledgeEvent")).toBe(true);
    expect(port.objects.has("wt-1.status.operationState")).toBe(true);
    // The settings channel held only the removed one — it goes; the status channel stays.
    expect(port.objects.has("wt-1.settings")).toBe(false);
    expect(port.objects.has("wt-1.status")).toBe(true);
    // The room keeps its other member and lists no removed datapoint.
    const members = (port.foreign.get("enum.rooms.laundry")?.common as { members: string[] }).members;
    expect(members).toEqual([`${NS}.wt-1.status.operationState`]);
  });

  it("moves the numbered history datapoints to named runs, carrying value, recording, alias and room", async () => {
    const port = new FakePort();
    port.objects.set("wt-1", { type: "device", common: { name: "Wt" }, native: { haId: "HA-1" } });
    port.objects.set("wt-1.history", { type: "channel", common: { name: "History" }, native: {} });
    const custom = { "influxdb.0": { enabled: true } };
    port.objects.set("wt-1.history.program1", {
      type: "state",
      common: { name: tName("histProgram1"), type: "string", role: "text", write: false, custom },
      native: {},
    });
    port.objects.set("wt-1.history.duration3", {
      type: "state",
      common: { name: tName("histDuration3"), type: "number", role: "value", unit: "min", write: false },
      native: {},
    });
    port.states.set("wt-1.history.program1", "spin");
    port.stateMeta.set("wt-1.history.program1", { ts: 1000, lc: 900 });
    port.states.set("wt-1.history.duration3", 249);
    port.foreign.set("alias.0.lastProgram", {
      type: "state",
      common: { name: "Last", alias: { id: `${NS}.wt-1.history.program1` } },
      native: {},
    } as unknown as ioBroker.Object);
    port.foreign.set("enum.functions.laundry", {
      type: "enum",
      common: { name: "Laundry", members: [`${NS}.wt-1.history.duration3`] },
      native: {},
    } as unknown as ioBroker.Object);
    port.foreign.set("alias.0.door", {
      type: "state",
      common: { name: "Door", alias: { id: `${NS}.wt-1.doors.door` } },
      native: {},
    } as unknown as ioBroker.Object);
    const sync = new ApplianceSync(port);
    await sync.migrateHistoryRuns();
    // An alias on anything else is left alone.
    expect((port.foreign.get("alias.0.door")?.common as { alias: { id: string } }).alias.id).toBe(
      `${NS}.wt-1.doors.door`,
    );

    expect(port.objects.get("wt-1.history")).toMatchObject({
      type: "folder",
      common: { name: tName("channelHistory") },
    });
    expect(port.objects.get("wt-1.history.latest")).toMatchObject({
      type: "channel",
      common: { name: tName("histRun1") },
    });
    expect(port.objects.get("wt-1.history.thirdLatest")).toMatchObject({
      type: "channel",
      common: { name: tName("histRun3") },
    });
    expect(port.states.get("wt-1.history.latest.program")).toBe("spin");
    expect(port.stateMeta.get("wt-1.history.latest.program")).toMatchObject({ ts: 1000, lc: 900 });
    expect(port.states.get("wt-1.history.thirdLatest.duration")).toBe(249);
    // The same datapoint lives on: its recording goes on in its series.
    expect(port.objects.get("wt-1.history.latest.program")?.common).toMatchObject({
      custom: { "influxdb.0": { enabled: true, aliasId: `${NS}.wt-1.history.program1` } },
    });
    expect(port.objects.has("wt-1.history.program1")).toBe(false);
    expect(port.objects.has("wt-1.history.duration3")).toBe(false);
    expect((port.foreign.get("alias.0.lastProgram")?.common as { alias: { id: string } }).alias.id).toBe(
      `${NS}.wt-1.history.latest.program`,
    );
    expect((port.foreign.get("enum.functions.laundry")?.common as { members: string[] }).members).toEqual([
      `${NS}.wt-1.history.thirdLatest.duration`,
    ]);
    expect(port.logs.filter(l => l.startsWith("info"))).toEqual([
      `info: Moved ${NS}.wt-1.history.program1 → ${NS}.wt-1.history.latest.program`,
      `info: Moved ${NS}.wt-1.history.duration3 → ${NS}.wt-1.history.thirdLatest.duration`,
    ]);

    // Nothing numbered left: a second start moves nothing and says nothing.
    port.logs.length = 0;
    await sync.migrateHistoryRuns();
    expect(port.logs.filter(l => l.includes("history"))).toEqual([]);
  });

  it("moves the last run into the history, merging what the history already has (krobi 2026-10-20)", async () => {
    const port = new FakePort();
    const custom = { "influxdb.0": { enabled: true } };
    for (const dev of ["wt-1", "dw-1"]) {
      port.objects.set(dev, { type: "device", common: { name: dev }, native: { haId: dev } });
      port.objects.set(`${dev}.lastRun`, { type: "channel", common: { name: "Last run" }, native: {} });
      port.objects.set(`${dev}.lastRun.program`, {
        type: "state",
        common: { name: "Program of the last run", type: "string", role: "text", write: false },
        native: {},
      });
      port.objects.set(`${dev}.lastRun.start`, {
        type: "state",
        common: { name: tName("lrStart"), type: "number", role: "date.start", write: false, custom },
        native: {},
      });
      port.states.set(`${dev}.lastRun.program`, "wd45");
      port.states.set(`${dev}.lastRun.start`, 1792302577899);
    }
    // The washer-dryer's history already names the newest run's program.
    port.objects.set("wt-1.history", { type: "folder", common: { name: tName("channelHistory") }, native: {} });
    port.objects.set("wt-1.history.latest", { type: "channel", common: { name: tName("histRun1") }, native: {} });
    port.objects.set("wt-1.history.latest.program", {
      type: "state",
      common: { name: tName("histProgram1"), type: "string", role: "text", write: false, custom },
      native: {},
    });
    port.states.set("wt-1.history.latest.program", "wd45");
    port.foreign.set("alias.0.lastProgram", {
      type: "state",
      common: { name: "Last", alias: { id: `${NS}.wt-1.lastRun.program` } },
      native: {},
    } as unknown as ioBroker.Object);
    port.foreign.set("alias.0.started", {
      type: "state",
      common: { name: "Started", alias: { id: `${NS}.dw-1.lastRun.start` } },
      native: {},
    } as unknown as ioBroker.Object);
    const sync = new ApplianceSync(port);
    await sync.migrateHistoryRuns();

    // The same datapoint lives on in the history: value and recording go along.
    expect(port.states.get("dw-1.history.latest.start")).toBe(1792302577899);
    expect(port.objects.get("dw-1.history.latest.start")?.common).toMatchObject({
      custom: { "influxdb.0": { enabled: true, aliasId: `${NS}.dw-1.lastRun.start` } },
    });
    expect(port.states.get("dw-1.history.latest.program")).toBe("wd45");
    expect(port.objects.get("dw-1.history")?.type).toBe("folder");
    expect(port.objects.get("dw-1.history.latest")).toMatchObject({
      type: "channel",
      common: { name: tName("histRun1") },
    });
    // Where the history has the datapoint already, that one stays as it is and takes what hung on the old one.
    expect(port.objects.get("wt-1.history.latest.program")?.common).toMatchObject({
      name: tName("histProgram1"),
      custom,
    });
    expect((port.foreign.get("alias.0.lastProgram")?.common as { alias: { id: string } }).alias.id).toBe(
      `${NS}.wt-1.history.latest.program`,
    );
    expect((port.foreign.get("alias.0.started")?.common as { alias: { id: string } }).alias.id).toBe(
      `${NS}.dw-1.history.latest.start`,
    );
    // Nothing of the old channel is left.
    expect([...port.objects.keys()].filter(id => id.includes("lastRun"))).toEqual([]);
    expect(port.logs.filter(l => l.startsWith("info: Moved "))).toHaveLength(4);
  });

  it("gives program and duration of the newest run one writer, whichever record comes first", async () => {
    const port = new FakePort();
    // 12 min by the summary (14:35:55 – 14:47:59), 11 min by the history list
    const summary = (program: number): string =>
      `{"counter":3,"end":"2026-09-27T14:47:59.859Z","sequence":[{"configuration":{"options":[],"program":${program}},"details":[]}],"start":"2026-09-27T14:35:55.271Z"}`;
    appliance(port, "HA-1", "Wt", { type: "WasherDryer", status: [] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const send = (items: unknown[]): void =>
      sync.handleStreamEvent({ event: "STATUS", id: "HA-1", data: JSON.stringify({ items }) });
    // The summary first, the list (spin 31670 newest, 11 min) after it.
    send([{ key: "BSH.Common.Status.ProgramSessionSummary.Latest", value: summary(31670) }]);
    await flush();
    const list = [
      { key: "LaundryCare.Common.Status.Program.History.Uid", value: "e7Y" },
      { key: "LaundryCare.Common.Status.Program.History.EffectiveTime", value: "AAs" },
    ];
    send(list);
    await flush();
    expect(port.states.get("wt-1.history.latest.program")).toBe("spin");
    expect(port.states.get("wt-1.history.latest.duration")).toBe(12);
    // The list again (every reconnect sends it), its durations last: the summary still speaks for that run.
    send([list[0]]);
    await flush();
    send([list[1]]);
    await flush();
    expect(port.states.get("wt-1.history.latest.duration")).toBe(12);
    // One writer: the list's 11 min never stood there in between.
    expect(port.stateWrites.filter(w => w.id === "wt-1.history.latest.duration").map(w => w.val)).toEqual([12]);
    // A summary of another program than the list's newest is not that run: the list draws the newest run.
    send([{ key: "BSH.Common.Status.ProgramSessionSummary.Latest", value: summary(31495) }]);
    await flush();
    send(list);
    await flush();
    expect(port.states.get("wt-1.history.latest.program")).toBe("spin");
    expect(port.states.get("wt-1.history.latest.duration")).toBe(11);
    // That summary (cotton 31495) waited for its run; the list that names it newest brings it in (oldest first on the
    // wire: spin 11 min, then cotton 14 min).
    send([
      { key: "LaundryCare.Common.Status.Program.History.Uid", value: "e7Z7Bw" },
      { key: "LaundryCare.Common.Status.Program.History.EffectiveTime", value: "AAsADg" },
    ]);
    await flush();
    expect(port.states.get("wt-1.history.latest.program")).toBe("cotton");
    expect(port.states.get("wt-1.history.latest.duration")).toBe(12);
    expect(port.states.get("wt-1.history.previous.duration")).toBe(11);
  });

  it("keeps the run in progress out of the history, whichever list the message holds first", async () => {
    // Measured 2026-12-17 08:56 on a washer-dryer: the moment a run starts, Home Connect lists it newest with 0 min;
    // history.latest showed that run's program beside the start, end and figures of the run before it.
    const summary = `{"counter":3,"end":"2026-09-27T14:47:59.859Z","sequence":[{"configuration":{"options":[],"program":31670},"details":[]}],"start":"2026-09-27T14:35:55.271Z"}`;
    const uids = (value: string): unknown => ({ key: "LaundryCare.Common.Status.Program.History.Uid", value });
    const minutes = (value: string): unknown => ({
      key: "LaundryCare.Common.Status.Program.History.EffectiveTime",
      value,
    });
    for (const startOrder of [
      [uids("e7Z7Bw"), minutes("AAsAAA")],
      [minutes("AAsAAA"), uids("e7Z7Bw")],
    ]) {
      const port = new FakePort();
      appliance(port, "HA-1", "Wt", { type: "WasherDryer", status: [] });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      const send = (items: unknown[]): void =>
        sync.handleStreamEvent({ event: "STATUS", id: "HA-1", data: JSON.stringify({ items }) });
      // The spin run ended (12 min by the summary, 11 by the list) …
      send([{ key: "BSH.Common.Status.ProgramSessionSummary.Latest", value: summary }, uids("e7Y"), minutes("AAs")]);
      await flush();
      // … and cotton starts: both lists name it newest, with 0 min, in one message.
      send(startOrder);
      await flush();
      expect(port.states.get("wt-1.history.latest.program")).toBe("spin");
      expect(port.states.get("wt-1.history.latest.duration")).toBe(12);
      expect(port.states.get("wt-1.history.latest.start")).toBe(Date.parse("2026-09-27T14:35:55.271Z"));
      expect(port.objects.has("wt-1.history.previous.program")).toBe(false);
      expect(port.objects.has("wt-1.history.previous.duration")).toBe(false);
      // Cotton ends after 14 min: now it is the newest run, spin the one before.
      send([
        {
          key: "BSH.Common.Status.ProgramSessionSummary.Latest",
          value: summary.replace('"program":31670', '"program":31495'),
        },
        uids("e7Z7Bw"),
        minutes("AAsADg"),
      ]);
      await flush();
      expect(port.states.get("wt-1.history.latest.program")).toBe("cotton");
      expect(port.states.get("wt-1.history.previous.program")).toBe("spin");
      expect(port.states.get("wt-1.history.previous.duration")).toBe(11);
    }
  });

  it("draws the history from a message with the durations alone, and once from one with both lists", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Wt", { type: "WasherDryer", status: [] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const uids = { key: "LaundryCare.Common.Status.Program.History.Uid", value: "e7Z7Bw" };
    const minutes = (value: string): { key: string; value: string } => ({
      key: "LaundryCare.Common.Status.Program.History.EffectiveTime",
      value,
    });
    port.extendCalls.length = 0;
    await notify(sync, [uids, minutes("AAsAAA")]);
    const drawn = port.extendCalls.filter(id => id.startsWith("wt-1.history."));
    expect(drawn.length).toBeGreaterThan(0);
    expect(drawn).toEqual([...new Set(drawn)]);
    expect(port.objects.has("wt-1.history.previous.duration")).toBe(false);
    // The run in progress ends: only its minutes are news.
    await notify(sync, [minutes("AAsADg")]);
    expect(port.states.get("wt-1.history.latest.duration")).toBe(14);
    expect(port.states.get("wt-1.history.previous.duration")).toBe(11);
  });

  it("leaves a counter stored in the unit it shows as it is at start (12,905 l stays 12,905 l)", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.wd-1`]: {
        _id: `${NS}.wd-1`,
        type: "device",
        common: { name: "Wd" },
        native: { haId: "HA-1", type: "WasherDryer", enumber: "Wd", idScheme: 3 },
      } as unknown as ioBroker.Object,
    };
    const water: ioBroker.Object = {
      _id: `${NS}.wd-1.counters.programAllWaterConsumed`,
      type: "state",
      common: { name: "Water", type: "number", role: "value", read: true, write: false, unit: "l" },
      native: { bshKey: "BSH.Common.Status.Program.All.Water.Consumed", nameSource: "i18n" },
    } as unknown as ioBroker.Object;
    port.primeStates = { [water._id]: water };
    port.objects.set("wd-1.counters.programAllWaterConsumed", structuredClone(water));
    port.states.set("wd-1.counters.programAllWaterConsumed", 12905);
    await new ApplianceSync(port).primeFromObjects();
    await new ApplianceSync(port).primeFromObjects();
    expect(port.states.get("wd-1.counters.programAllWaterConsumed")).toBe(12905);
    expect(port.objects.get("wd-1.counters.programAllWaterConsumed")?.common).toMatchObject({ unit: "l" });
  });

  it("empties the remaining time and progress while no program is under way", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Wt", {
      type: "WasherDryer",
      status: [{ key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Run" }],
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const send = (items: unknown[]): void =>
      sync.handleStreamEvent({ event: "NOTIFY", id: "HA-1", data: JSON.stringify({ items }) });
    send([
      { key: "BSH.Common.Option.RemainingProgramTime", value: 60, unit: "seconds" },
      { key: "BSH.Common.Option.ProgramProgress", value: 99, unit: "%" },
    ]);
    await flush();
    expect(port.states.get("wt-1.run.remainingProgramTime")).toBe(1);
    expect(port.states.get("wt-1.run.programProgress")).toBe(99);

    // Finished still counts as a run: its figures stay.
    send([{ key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Finished" }]);
    await flush();
    expect(port.states.get("wt-1.run.programProgress")).toBe(99);

    // At rest: both are emptied, and a late leftover value is not shown again.
    send([{ key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Inactive" }]);
    await flush();
    expect(port.states.get("wt-1.run.remainingProgramTime")).toBeNull();
    expect(port.states.get("wt-1.run.programProgress")).toBeNull();
    send([{ key: "BSH.Common.Option.ProgramProgress", value: 100, unit: "%" }]);
    await flush();
    expect(port.states.get("wt-1.run.programProgress")).toBeNull();

    // A new run shows its figures again — another text value (the door) says nothing about rest.
    send([{ key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Run" }]);
    send([{ key: "BSH.Common.Status.DoorState", value: "BSH.Common.EnumType.DoorState.Closed" }]);
    send([{ key: "BSH.Common.Option.ProgramProgress", value: 5, unit: "%" }]);
    await flush();
    expect(port.states.get("wt-1.run.programProgress")).toBe(5);
  });

  it("empties them at the start for an appliance that was left at rest", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.wt-1`]: {
        _id: "",
        type: "device",
        common: {},
        native: { haId: "HA-1", type: "WasherDryer" },
      } as unknown as ioBroker.Object,
    };
    const state = (bshKey: string, type: string, unit?: string): ioBroker.Object =>
      ({
        _id: "",
        type: "state",
        common: { name: "x", type, role: "value", write: false, ...(unit ? { unit } : {}) },
        native: { bshKey },
      }) as unknown as ioBroker.Object;
    port.primeStates = {
      [`${NS}.wt-1.status.operationState`]: state("BSH.Common.Status.OperationState", "string"),
      [`${NS}.wt-1.run.remainingProgramTime`]: state("BSH.Common.Option.RemainingProgramTime", "number", "min"),
      [`${NS}.wt-1.run.programProgress`]: state("BSH.Common.Option.ProgramProgress", "number", "%"),
    };
    for (const [fullId, obj] of Object.entries(port.primeStates)) {
      port.objects.set(fullId.slice(`${NS}.`.length), obj);
    }
    port.states.set("wt-1.status.operationState", "inactive");
    port.states.set("wt-1.run.remainingProgramTime", 1);
    port.states.set("wt-1.run.programProgress", 100);
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    expect(port.states.get("wt-1.run.remainingProgramTime")).toBeNull();
    expect(port.states.get("wt-1.run.programProgress")).toBeNull();

    // A running appliance keeps its figures.
    const running = new FakePort();
    running.primeDevices = port.primeDevices;
    running.primeStates = port.primeStates;
    for (const [fullId, obj] of Object.entries(port.primeStates)) {
      running.objects.set(fullId.slice(`${NS}.`.length), obj);
    }
    running.states.set("wt-1.status.operationState", "run");
    running.states.set("wt-1.run.programProgress", 40);
    await new ApplianceSync(running).primeFromObjects();
    expect(running.states.get("wt-1.run.programProgress")).toBe(40);

    // An operation state nobody reported yet ("") says nothing: the figures stay.
    const unknown = new FakePort();
    unknown.primeDevices = port.primeDevices;
    unknown.primeStates = port.primeStates;
    for (const [fullId, obj] of Object.entries(port.primeStates)) {
      unknown.objects.set(fullId.slice(`${NS}.`.length), obj);
    }
    unknown.states.set("wt-1.status.operationState", "");
    unknown.states.set("wt-1.run.programProgress", 40);
    await new ApplianceSync(unknown).primeFromObjects();
    expect(unknown.states.get("wt-1.run.programProgress")).toBe(40);
  });

  it("writes no run value of an appliance that has none", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Fridge", {
      type: "FridgeFreezer",
      status: [{ key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Inactive" }],
    });
    await new ApplianceSync(port).syncAppliances();
    expect([...port.states.keys()].filter(id => id.includes(".options."))).toEqual([]);
  });

  it("draws only the last run for an appliance whose records carry only the run summary (a dishwasher)", async () => {
    const port = new FakePort();
    const summary =
      '{"counter":3,"end":"2026-09-27T14:47:59.859Z","sequence":[{"configuration":{"options":[],"program":31670},"details":[]}],"start":"2026-09-27T14:35:55.271Z"}';
    appliance(port, "HA-1", "Wt", {
      type: "WasherDryer",
      status: [{ key: "BSH.Common.Status.ProgramSessionSummary.Latest", value: summary }],
    });
    await new ApplianceSync(port).syncAppliances();
    expect(port.objects.get("wt-1.history")?.type).toBe("folder");
    expect(port.objects.get("wt-1.history.latest")?.type).toBe("channel");
    expect(port.states.get("wt-1.history.latest.duration")).toBe(12);
    // Without a history list the selection list still names the summary's program.
    expect((port.objects.get("wt-1.history.latest.program")?.common as ioBroker.StateCommon).states).toHaveProperty(
      "spin",
    );
    expect(port.objects.has("wt-1.history.previous")).toBe(false);
    expect([...port.objects.keys()].filter(id => id.includes("lastRun"))).toEqual([]);
  });

  it("draws the history folder again for an appliance paired again in the same run", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Wt", {
      type: "WasherDryer",
      status: [
        { key: "LaundryCare.Common.Status.Program.History.Uid", value: "ewN7B3u2e7Y" },
        { key: "LaundryCare.Common.Status.Program.History.EffectiveTime", value: "AL0A-QAMAAw" },
      ],
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    expect(port.objects.get("wt-1.history")?.type).toBe("folder");
    sync.handleStreamEvent({ event: "DEPAIRED", id: "HA-1", data: "{}" });
    await flush();
    expect(port.objects.has("wt-1.history")).toBe(false);
    sync.handleStreamEvent({ event: "PAIRED", id: "", data: JSON.stringify({ haId: "HA-1" }) });
    await flush();
    expect(port.objects.get("wt-1.history")?.type).toBe("folder");
    expect(port.objects.has("wt-1.history.latest.program")).toBe(true);
  });
});

describe("run values the cloud delivers as options (decision 49)", () => {
  const COTTON = "LaundryCare.Washer.Program.Cotton";
  const deviceOf = (port: FakePort): string =>
    [...port.objects.keys()].find(id => !id.includes(".") && port.objects.get(id)?.type === "device") ?? "";

  it("takes no run value from a program definition into options, and shows it under status", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Washer", { type: "Washer", status: [], available: [COTTON] });
    port.getResponses.set(`/api/homeappliances/HA-1/programs/available/${COTTON}`, {
      key: COTTON,
      options: [
        {
          key: "LaundryCare.Washer.Option.SpinSpeed",
          type: "LaundryCare.Washer.EnumType.SpinSpeed",
          constraints: { allowedvalues: ["LaundryCare.Washer.EnumType.SpinSpeed.RPM1200"] },
        },
        {
          key: "BSH.Common.Option.RemainingProgramTime",
          type: "Int",
          unit: "seconds",
          constraints: { min: 0, max: 86400, access: "readWrite" },
        },
      ],
    });
    port.getResponses.set("/api/homeappliances/HA-1/programs/selected", {
      key: COTTON,
      options: [{ key: "BSH.Common.Option.RemainingProgramTime", value: 5400, unit: "seconds" }],
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const dev = deviceOf(port);
    expect(port.objects.has(`${dev}.options.spinSpeed`)).toBe(true);
    expect(port.objects.has(`${dev}.options.remainingProgramTime`)).toBe(false);
    expect(port.objects.get(`${dev}.run.remainingProgramTime`)?.common).toMatchObject({ write: false, unit: "min" });
    expect(port.states.get(`${dev}.run.remainingProgramTime`)).toBe(90);
    const stored = (port.objects.get(dev)?.native as { programOptions: Record<string, { ids: string[] }> })
      .programOptions;
    expect(stored[COTTON].ids).toEqual(["spinSpeed"]);
  });

  // Nothing but the answers says the unit of a number the appliance reports, and the number stands in the unit the
  // datapoint names.
  const STEP = "BSH.Common.Option.CurrentStepRemainingTime";
  const FILL = "ConsumerProducts.CoffeeMaker.Option.FillQuantity.Recommendation";
  const STOPWATCH = "BSH.Common.Status.StopWatchTime";

  /**
   * An installation with one appliance, read once.
   *
   * @param type the appliance's type
   * @returns the fake port and the sync
   */
  const installed = async (type: string): Promise<{ port: FakePort; sync: ApplianceSync }> => {
    const port = new FakePort();
    appliance(port, "HA-1", "Geraet", { type, status: [] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    return { port, sync };
  };

  it.each([
    ["a run value", STEP, "geraet-1.run.currentStepRemainingTime"],
    ["a status", STOPWATCH, "geraet-1.status.stopWatchTime"],
  ])("lets the unit of %s follow the appliance's answer, both ways", async (_what, key, id) => {
    const { port, sync } = await installed("Hob");
    await notify(sync, [{ key, value: 0 }]);
    expect(port.objects.get(id)?.common).toMatchObject({ role: "value" });
    expect(port.objects.get(id)?.common).not.toHaveProperty("unit");

    await notify(sync, [{ key, value: 540, unit: "seconds" }]);
    expect(port.states.get(id)).toBe(9);
    expect(port.objects.get(id)?.common).toMatchObject({ role: "time.span", unit: "min" });

    await notify(sync, [{ key, value: 540 }]);
    expect(port.states.get(id)).toBe(540);
    expect(port.objects.get(id)?.common).toMatchObject({ role: "value" });
    expect(port.objects.get(id)?.common).not.toHaveProperty("unit");
  });

  it("takes a unit away that the status read no longer names", async () => {
    const { port, sync } = await installed("Hob");
    const id = "geraet-1.status.stopWatchTime";
    await notify(sync, [{ key: STOPWATCH, value: 540, unit: "seconds" }]);
    await new Promise(resolve => setTimeout(resolve, 2)); // a read asked in the same millisecond counts as older
    port.getResponses.set("/api/homeappliances/HA-1/status", { status: [{ key: STOPWATCH, value: 540 }] });
    await sync.syncAppliances();
    expect(port.states.get(id)).toBe(540);
    expect(port.objects.get(id)?.common).not.toHaveProperty("unit");
  });

  it("leaves the unit alone when a status read brings an older number than the stream", async () => {
    const { port, sync } = await installed("Hob");
    const id = "geraet-1.status.stopWatchTime";
    const status = "/api/homeappliances/HA-1/status";
    port.getResponses.set(status, { status: [{ key: STOPWATCH, value: 480 }] });
    // The stream speaks while the read is on its way.
    port.onGet = path => {
      if (path === status) {
        sync.handleStreamEvent({
          event: "NOTIFY",
          data: JSON.stringify({ haId: "HA-1", items: [{ key: STOPWATCH, value: 540, unit: "seconds" }] }),
          id: undefined,
        });
      }
    };
    await sync.syncAppliances();
    await flush();
    expect(port.states.get(id)).toBe(9);
    expect(port.objects.get(id)?.common).toMatchObject({ role: "time.span", unit: "min" });
  });

  it("empties a run value at the end of a run after a number that is still being written", async () => {
    const port = new FakePort();
    const state = (tail: string): { key: string; value: string } => ({
      key: "BSH.Common.Status.OperationState",
      value: `BSH.Common.EnumType.OperationState.${tail}`,
    });
    appliance(port, "HA-1", "Geraet", { type: "WasherDryer", status: [state("Run")] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const REMAINING = "BSH.Common.Option.RemainingProgramTime";
    const id = "geraet-1.run.remainingProgramTime";
    await notify(sync, [{ key: REMAINING, value: 540, unit: "seconds" }]);
    expect(port.states.get(id)).toBe(9);
    const setObject = port.setForeignObject.bind(port);
    port.setForeignObject = async (full, obj) => {
      await new Promise(resolve => setTimeout(resolve, 10));
      return setObject(full, obj);
    };
    const written: unknown[] = [];
    const setValue = port.setStateChanged.bind(port);
    port.setStateChanged = (rel, value) => {
      if (rel === id) {
        written.push((value as { val: unknown }).val);
      }
      return setValue(rel, value);
    };
    await notify(sync, [{ key: REMAINING, value: 480 }]);
    await notify(sync, [state("Ready")]);
    await vi.waitFor(() => expect(written).toHaveLength(2));
    expect(written).toEqual([480, null]);
  });

  it("brings a stored run value to the unit of the first answer after an update, and writes it once", async () => {
    const { port } = await installed("CoffeeMaker");
    const id = "geraet-1.run.fillQuantityRecommendation";
    const stored = {
      type: "state",
      common: {
        name: "renamed by a user",
        type: "number",
        role: "value",
        read: true,
        write: false,
        unit: "ml",
        min: 0,
        max: 400,
        custom: { "influxdb.0": { enabled: true } },
      },
      native: { bshKey: FILL, nameSource: "i18n" },
    } as unknown as ioBroker.Object;
    port.objects.set(id, stored);
    port.primeDevices = {
      [`${NS}.geraet-1`]: { ...port.objects.get("geraet-1"), _id: `${NS}.geraet-1` } as ioBroker.Object,
    };
    port.primeStates = { [`${NS}.${id}`]: { ...structuredClone(stored), _id: `${NS}.${id}` } as ioBroker.Object };
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.syncAppliances();
    await notify(sync, [{ key: FILL, value: 0 }]);
    const common = port.objects.get(id)?.common;
    // Gone, not null — and the bounds of the old unit with it.
    expect(["unit", "min", "max"].filter(field => field in (common ?? {}))).toEqual([]);
    // What hangs on the datapoint is the user's — it stays with it.
    expect(common).toMatchObject({ custom: { "influxdb.0": { enabled: true } } });

    const written = port.extendCalls.length;
    await notify(sync, [{ key: FILL, value: 0 }]);
    await notify(sync, [{ key: FILL, value: 10 }]);
    expect(port.states.get(id)).toBe(10);
    expect(port.extendCalls).toHaveLength(written);
  });

  it("writes the object first, then the value, and no second answer in between", async () => {
    const { port, sync } = await installed("Hob");
    const id = "geraet-1.run.currentStepRemainingTime";
    await notify(sync, [{ key: STEP, value: 540, unit: "seconds" }]);
    const order: string[] = [];
    // A slow database: every write lands later than the next answer comes.
    const later = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 2));
    const unitNow = (): unknown => (port.objects.get(id)?.common as ioBroker.StateCommon).unit;
    const setObject = port.setForeignObject.bind(port);
    port.setForeignObject = async (full, obj) => {
      await later();
      await setObject(full, obj);
      order.push(`object ${unitNow() as string}`);
    };
    const setValue = port.setStateChanged.bind(port);
    port.setStateChanged = async (rel, state) => {
      await later();
      if (rel === id) {
        order.push(`value ${(state as { val: number }).val}`);
      }
      return setValue(rel, state);
    };
    const items = (value: number, unit?: string): string =>
      JSON.stringify({ haId: "HA-1", items: [{ key: STEP, value, unit }] });
    sync.handleStreamEvent({ event: "NOTIFY", data: items(480), id: undefined });
    sync.handleStreamEvent({ event: "NOTIFY", data: items(420, "seconds"), id: undefined });
    await vi.waitFor(() => expect(order).toHaveLength(4));
    expect(order).toEqual(["object undefined", "value 480", "object min", "value 7"]);
  });

  it("writes no number whose unit could not be written, and tries both with the next answer", async () => {
    const { port, sync } = await installed("Hob");
    const id = "geraet-1.run.currentStepRemainingTime";
    await notify(sync, [{ key: STEP, value: 0 }]);
    const { extendObject, setForeignObject } = port;
    port.extendObject = port.setForeignObject = () => Promise.reject(new Error("the database is gone"));
    await notify(sync, [{ key: STEP, value: 540, unit: "seconds" }]);
    expect(port.states.get(id)).toBe(0);
    Object.assign(port, { extendObject, setForeignObject });
    await notify(sync, [{ key: STEP, value: 480, unit: "seconds" }]);
    expect(port.states.get(id)).toBe(8);
    expect(port.objects.get(id)?.common).toMatchObject({ role: "time.span", unit: "min" });
    expect(port.logs.filter(line => /^(warn|error)/.test(line))).toEqual([]);
  });

  it("moves an older option-shaped run value to status, read-only, with its value and recording", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.washer`]: {
        _id: "",
        type: "device",
        common: {},
        native: { haId: "HA-W", type: "Washer" },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      // As an option definition of an older version made it: writable, a level.
      [`${NS}.washer.options.remainingProgramTime`]: {
        _id: "",
        type: "state",
        common: {
          name: "Remaining program time",
          type: "number",
          role: "level",
          unit: "min",
          read: true,
          write: true,
          custom: { "influxdb.0": { enabled: true } },
        },
        native: { bshKey: "BSH.Common.Option.RemainingProgramTime" },
      } as unknown as ioBroker.Object,
      [`${NS}.washer.options.baseProgram`]: {
        _id: "",
        type: "state",
        common: { name: "Base program", type: "string", role: "text", read: true, write: false },
        native: { bshKey: "BSH.Common.Option.BaseProgram" },
      } as unknown as ioBroker.Object,
      // Emptied at rest (decision 48): no value to shape it — it stays a number.
      [`${NS}.washer.options.programProgress`]: {
        _id: "",
        type: "state",
        common: {
          name: "Program progress",
          type: "number",
          role: "level",
          unit: "%",
          min: 0,
          max: 200,
          step: 1,
          read: true,
          write: true,
        },
        native: { bshKey: "BSH.Common.Option.ProgramProgress" },
      } as unknown as ioBroker.Object,
      // A list an option definition gave is not the run value's list.
      [`${NS}.washer.options.processPhase`]: {
        _id: "",
        type: "state",
        common: { name: "Process phase", type: "string", role: "text", read: true, write: true, states: { x: "X" } },
        native: { bshKey: "LaundryCare.Common.Option.ProcessPhase" },
      } as unknown as ioBroker.Object,
      // A settable option stays where it is.
      [`${NS}.washer.options.spinSpeed`]: {
        _id: "",
        type: "state",
        common: { name: "Spin speed", type: "string", role: "text", read: true, write: true },
        native: { bshKey: "LaundryCare.Washer.Option.SpinSpeed" },
      } as unknown as ioBroker.Object,
    };
    for (const [fullId, obj] of Object.entries(port.primeStates)) {
      port.objects.set(fullId.slice(`${NS}.`.length), obj);
    }
    port.states.set("washer.options.remainingProgramTime", 42);
    const sync = new ApplianceSync(port);
    await sync.migrateRenamedStates();

    const moved = port.objects.get("washer.run.remainingProgramTime")?.common as ioBroker.StateCommon;
    expect(moved).toMatchObject({ write: false, role: "value", unit: "min" });
    expect(moved.custom).toMatchObject({
      "influxdb.0": { enabled: true, aliasId: `${NS}.washer.options.remainingProgramTime` },
    });
    expect(port.states.get("washer.run.remainingProgramTime")).toBe(42);
    expect(port.objects.has("washer.options.remainingProgramTime")).toBe(false);
    expect(port.objects.has("washer.programs.baseProgram")).toBe(true);
    expect(port.objects.has("washer.options.baseProgram")).toBe(false);
    expect(port.objects.has("washer.options.spinSpeed")).toBe(true);
    expect(port.objects.get("washer.run.programProgress")?.common).toMatchObject({
      type: "number",
      role: "value",
      unit: "%",
      write: false,
    });
    expect((port.objects.get("washer.run.programProgress")?.common as ioBroker.StateCommon).max).toBeUndefined();
    expect(port.states.has("washer.run.programProgress")).toBe(false);
    const phase = port.objects.get("washer.run.processPhase")?.common as ioBroker.StateCommon;
    expect(phase.states).not.toHaveProperty("x");
  });

  it("moves a counter and a status flag without a value to their new channel with type and recording", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.coffee`]: {
        _id: "",
        type: "device",
        common: {},
        native: { haId: "HA-C", type: "CoffeeMaker" },
      } as unknown as ioBroker.Object,
      [`${NS}.dish`]: {
        _id: "",
        type: "device",
        common: {},
        native: { haId: "HA-D", type: "Dishwasher" },
      } as unknown as ioBroker.Object,
    };
    // Never reported yet: the datapoint exists, its value does not (measured in the upgrade from 1.25.2, 18 of them).
    port.primeStates = {
      [`${NS}.coffee.status.beverageCounterCoffee`]: {
        _id: "",
        type: "state",
        common: {
          name: "Coffee",
          type: "number",
          role: "value",
          read: true,
          write: false,
          custom: { "influxdb.0": { enabled: true } },
        },
        native: { bshKey: "ConsumerProducts.CoffeeMaker.Status.BeverageCounterCoffee" },
      } as unknown as ioBroker.Object,
      [`${NS}.dish.status.ecoDryActive`]: {
        _id: "",
        type: "state",
        common: {
          name: "Eco dry",
          type: "boolean",
          role: "indicator",
          read: true,
          write: false,
          custom: { "history.0": { enabled: true } },
        },
        native: { bshKey: "Dishcare.Dishwasher.Status.EcoDryActive" },
      } as unknown as ioBroker.Object,
    };
    for (const [fullId, obj] of Object.entries(port.primeStates)) {
      port.objects.set(fullId.slice(`${NS}.`.length), obj);
    }
    const sync = new ApplianceSync(port);
    await sync.migrateRenamedStates();

    const counter = port.objects.get("coffee.counters.beverageCounterCoffee")?.common as ioBroker.StateCommon;
    expect(counter.type).toBe("number");
    expect(counter.custom).toMatchObject({
      "influxdb.0": { enabled: true, aliasId: `${NS}.coffee.status.beverageCounterCoffee` },
    });
    expect(port.objects.has("coffee.status.beverageCounterCoffee")).toBe(false);
    const flag = port.objects.get("dish.run.ecoDryActive")?.common as ioBroker.StateCommon;
    expect(flag.type).toBe("boolean");
    expect(flag.custom).toMatchObject({ "history.0": { enabled: true, aliasId: `${NS}.dish.status.ecoDryActive` } });
    // The shape only decides the type — no value is made up.
    expect(port.states.has("coffee.counters.beverageCounterCoffee")).toBe(false);
    expect(port.states.has("dish.run.ecoDryActive")).toBe(false);
  });

  it("keeps a streamed run value on its plain short value, like the option it was", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.washer`]: {
        _id: "",
        type: "device",
        common: {},
        native: { haId: "HA-1", type: "Washer", enumber: "Washer", idScheme: 3 },
      } as unknown as ioBroker.Object,
    };
    // A list with Drying of two families — the list-unique form would be "dryer.drying".
    port.primeStates = {
      [`${NS}.washer.run.processPhase`]: {
        _id: "",
        type: "state",
        common: { name: "Process phase", type: "string", role: "text", read: true, write: false },
        native: {
          bshKey: "LaundryCare.Common.Option.ProcessPhase",
          bshValues: [
            "LaundryCare.Common.EnumType.ProcessPhase.Drying",
            "LaundryCare.Dryer.EnumType.ProcessPhase.Drying",
          ],
        },
      } as unknown as ioBroker.Object,
    };
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    sync.handleStreamEvent({
      event: "NOTIFY",
      id: "HA-1",
      data: JSON.stringify({
        items: [
          { key: "LaundryCare.Common.Option.ProcessPhase", value: "LaundryCare.Dryer.EnumType.ProcessPhase.Drying" },
        ],
      }),
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(port.states.get("washer.run.processPhase")).toBe("drying");
  });

  it("never arms a run value an older definition cache still lists", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.washer`]: {
        _id: "",
        type: "device",
        common: {},
        native: {
          haId: "HA-1",
          type: "Washer",
          enumber: "Washer",
          idScheme: 3,
          programOptions: {
            [COTTON]: {
              ids: ["spinSpeed", "remainingProgramTime"],
              keys: {
                spinSpeed: "LaundryCare.Washer.Option.SpinSpeed",
                remainingProgramTime: "BSH.Common.Option.RemainingProgramTime",
              },
              v: 7,
            },
          },
        },
      } as unknown as ioBroker.Object,
    };
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.programOptions.activateProgramOptions("washer", "HA-1", COTTON);
    await sync.handleWrite(`${NS}.washer.options.remainingProgramTime`, 10);
    expect(port.writes).toHaveLength(0);
  });
});

describe("ApplianceSync: every event and every door is a datapoint of one channel (krobi 2026-10-16)", () => {
  const boolean = (name: string, role: string, bshKey: string, extra: Record<string, unknown> = {}): ioBroker.Object =>
    ({
      _id: "",
      type: "state",
      common: { name, type: "boolean", role, read: true, write: false, ...extra },
      native: { bshKey },
    }) as unknown as ioBroker.Object;
  const device = (port: FakePort, haId: string): void => {
    port.primeDevices = {
      [`${NS}.fridge`]: {
        _id: "",
        type: "device",
        common: {},
        native: { haId, type: "FridgeFreezer" },
      } as unknown as ioBroker.Object,
    };
  };
  const seed = (port: FakePort): void => {
    for (const [fullId, obj] of Object.entries({
      ...port.primeDevices,
      ...port.primeStates,
      ...port.primeChannels,
      ...port.primeFolders,
    })) {
      port.objects.set(fullId.slice(`${NS}.`.length), obj);
    }
  };

  it("moves the doors of a 1.x tree out of status into the doors channel, with value, recording and room", async () => {
    const port = new FakePort();
    device(port, "HA-F");
    port.primeStates = {
      [`${NS}.fridge.status.doorFreezerOpen`]: boolean(
        "Freezer door open",
        "sensor.door",
        "Refrigeration.Common.Status.Door.Freezer",
        { custom: { "influxdb.0": { enabled: true } } },
      ),
      [`${NS}.fridge.status.doorOpen`]: boolean("Door open", "sensor.door", "BSH.Common.Status.DoorState"),
      [`${NS}.fridge.events.doorAlarmFreezer`]: boolean(
        "Door alarm",
        "indicator.alarm",
        "Refrigeration.FridgeFreezer.Event.DoorAlarmFreezer",
      ),
    };
    port.primeChannels = {
      [`${NS}.fridge.events`]: { _id: "", type: "channel", common: { name: "Events" }, native: {} },
      [`${NS}.fridge.status`]: { _id: "", type: "channel", common: { name: "Status" }, native: {} },
    };
    seed(port);
    port.states.set("fridge.status.doorFreezerOpen", true);
    port.states.set("fridge.status.doorOpen", false);
    port.foreign.set("enum.rooms.kitchen", {
      type: "enum",
      common: { name: "Kitchen", members: [`${NS}.fridge.status.doorFreezerOpen`] },
      native: {},
    } as unknown as ioBroker.Object);
    await new ApplianceSync(port).migrateRenamedStates();

    expect(port.objects.has("fridge.status.doorFreezerOpen")).toBe(false);
    expect(port.objects.has("fridge.status.doorOpen")).toBe(false);
    expect(port.objects.get("fridge.doors")?.type).toBe("channel");
    expect(port.objects.get("fridge.doors.freezer")).toMatchObject({
      type: "state",
      common: {
        type: "boolean",
        role: "sensor.door",
        custom: { "influxdb.0": { enabled: true, aliasId: `${NS}.fridge.status.doorFreezerOpen` } },
      },
    });
    expect(port.states.get("fridge.doors.freezer")).toBe(true);
    expect(port.states.get("fridge.doors.door")).toBe(false);
    expect((port.foreign.get("enum.rooms.kitchen")?.common as { members: string[] }).members).toEqual([
      `${NS}.fridge.doors.freezer`,
    ]);
    // An event of a 1.x tree is already where it belongs.
    expect(port.objects.get("fridge.events.doorAlarmFreezer")?.type).toBe("state");
  });

  it("keeps the 1:1 door rule to doors — a moved run flag (operation state) still finds its place", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.wd`]: {
        _id: "",
        type: "device",
        common: {},
        native: { haId: "HA-W", type: "WasherDryer" },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.wd.misc.programRunning`]: boolean("Running", "indicator.working", "BSH.Common.Status.OperationState"),
    };
    seed(port);
    port.states.set("wd.misc.programRunning", true);
    await new ApplianceSync(port).migrateRenamedStates();
    expect(port.objects.get("wd.status.programRunning")?.type).toBe("state");
    expect(port.objects.has("wd.misc.programRunning")).toBe(false);
  });

  it("moves each door boolean of a lockable door to its own successor, 1:1, with recording and alias", async () => {
    // Measured 2026-10-20 on a washer-dryer: both status booleans went to both door datapoints, the lock's alias
    // followed to `doors.door` and no recording came along.
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.wd`]: {
        _id: "",
        type: "device",
        common: {},
        native: { haId: "HA-W", type: "WasherDryer" },
      } as unknown as ioBroker.Object,
    };
    const recording = { custom: { "influxdb.0": { enabled: true } } };
    port.primeStates = {
      [`${NS}.wd.status.doorOpen`]: boolean("Door open", "sensor.door", "BSH.Common.Status.DoorState", recording),
      [`${NS}.wd.status.doorLocked`]: boolean("Door locked", "indicator", "BSH.Common.Status.DoorState", recording),
    };
    port.primeChannels = {
      [`${NS}.wd.status`]: { _id: "", type: "channel", common: { name: "Status" }, native: {} },
    };
    seed(port);
    port.states.set("wd.status.doorOpen", true);
    port.states.set("wd.status.doorLocked", false);
    port.foreign.set("alias.0.laundry.locked", {
      type: "state",
      common: { name: "Locked", alias: { id: `${NS}.wd.status.doorLocked` } },
      native: {},
    } as unknown as ioBroker.Object);
    await new ApplianceSync(port).migrateRenamedStates();

    expect(port.states.get("wd.doors.door")).toBe(true);
    expect(port.states.get("wd.doors.doorLocked")).toBe(false);
    expect(port.objects.get("wd.doors.door")?.common).toMatchObject({
      custom: { "influxdb.0": { enabled: true, aliasId: `${NS}.wd.status.doorOpen` } },
    });
    expect(port.objects.get("wd.doors.doorLocked")?.common).toMatchObject({
      custom: { "influxdb.0": { enabled: true, aliasId: `${NS}.wd.status.doorLocked` } },
    });
    expect((port.foreign.get("alias.0.laundry.locked")?.common as { alias: { id: string } }).alias.id).toBe(
      `${NS}.wd.doors.doorLocked`,
    );
    expect(port.logs.filter(l => l.startsWith("info: Moved "))).toEqual([
      `info: Moved ${NS}.wd.status.doorOpen → ${NS}.wd.doors.door`,
      `info: Moved ${NS}.wd.status.doorLocked → ${NS}.wd.doors.doorLocked`,
    ]);
  });

  it("turns the event and door channels of the 2026-10-15 test build back into datapoints, alias and room with them", async () => {
    const port = new FakePort();
    device(port, "HA-F");
    port.primeStates = {
      [`${NS}.fridge.events.doorAlarmFreezer.active`]: boolean(
        "Door alarm",
        "indicator.alarm",
        "Refrigeration.FridgeFreezer.Event.DoorAlarmFreezer",
      ),
      [`${NS}.fridge.doors.freezer.open`]: boolean(
        "Freezer door open",
        "sensor.door",
        "Refrigeration.Common.Status.Door.Freezer",
      ),
    };
    port.primeChannels = {
      [`${NS}.fridge.events.doorAlarmFreezer`]: { _id: "", type: "channel", common: { name: "Alarm" }, native: {} },
      [`${NS}.fridge.doors.freezer`]: { _id: "", type: "channel", common: { name: "Freezer" }, native: {} },
    };
    port.primeFolders = {
      [`${NS}.fridge.events`]: { _id: "", type: "folder", common: { name: "Events" }, native: {} },
      [`${NS}.fridge.doors`]: { _id: "", type: "folder", common: { name: "Doors" }, native: {} },
    };
    seed(port);
    port.states.set("fridge.events.doorAlarmFreezer.active", true);
    port.states.set("fridge.doors.freezer.open", true);
    port.foreign.set("enum.rooms.kitchen", {
      type: "enum",
      common: { name: "Kitchen", members: [`${NS}.fridge.events.doorAlarmFreezer.active`] },
      native: {},
    } as unknown as ioBroker.Object);
    port.foreign.set("alias.0.kitchen.freezerAlarm", {
      type: "state",
      common: { name: "Alarm", alias: { id: `${NS}.fridge.events.doorAlarmFreezer.active` } },
      native: {},
    } as unknown as ioBroker.Object);
    const sync = new ApplianceSync(port);
    await sync.migrateRenamedStates();

    expect(port.objects.get("fridge.events.doorAlarmFreezer")?.type).toBe("state");
    expect(port.objects.get("fridge.events.doorAlarmFreezer")?.common).toMatchObject({
      type: "boolean",
      role: "indicator.alarm",
    });
    expect(port.states.get("fridge.events.doorAlarmFreezer")).toBe(true);
    expect(port.objects.has("fridge.events.doorAlarmFreezer.active")).toBe(false);
    expect(port.objects.get("fridge.doors.freezer")?.type).toBe("state");
    expect(port.states.get("fridge.doors.freezer")).toBe(true);
    expect(port.objects.has("fridge.doors.freezer.open")).toBe(false);
    expect((port.foreign.get("alias.0.kitchen.freezerAlarm")?.common as { alias: unknown }).alias).toEqual({
      id: `${NS}.fridge.events.doorAlarmFreezer`,
    });
    expect((port.foreign.get("enum.rooms.kitchen")?.common as { members: string[] }).members).toEqual([
      `${NS}.fridge.events.doorAlarmFreezer`,
    ]);
    // The folders above them are channels again.
    await sync.primeFromObjects();
    expect(port.objects.get("fridge.events")?.type).toBe("channel");
    expect(port.objects.get("fridge.doors")?.type).toBe("channel");
  });

  it("builds a fresh appliance with an events and a doors channel holding plain datapoints", async () => {
    const port = new FakePort();
    appliance(port, "HA-K", "Kühlschrank", {
      type: "FridgeFreezer",
      connected: true,
      status: [
        { key: "Refrigeration.Common.Status.Door.Freezer", value: "BSH.Common.EnumType.DoorState.Open" },
        { key: "BSH.Common.Status.DoorState", value: "BSH.Common.EnumType.DoorState.Closed" },
      ],
    });
    await new ApplianceSync(port).syncAppliances();

    const id = [...port.objects.keys()].find(k => !k.includes(".") && port.objects.get(k)?.type === "device");
    expect(port.objects.get(`${id}.doors`)?.type).toBe("channel");
    expect(port.objects.get(`${id}.doors.freezer`)?.type).toBe("state");
    expect(port.states.get(`${id}.doors.freezer`)).toBe(true);
    expect(port.states.get(`${id}.doors.door`)).toBe(false);
    expect(port.objects.get(`${id}.events`)?.type).toBe("channel");
    expect(port.objects.get(`${id}.events.doorAlarmFreezer`)?.type).toBe("state");
    expect(port.states.get(`${id}.events.doorAlarmFreezer`)).toBe(false);
  });
});

describe("ApplianceSync: a duration or temperature takes its detailed role on an existing tree", () => {
  it("gives a stored option and run value their role at start, without a cloud request", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.wt`]: {
        _id: "",
        type: "device",
        common: {},
        native: { haId: "HA-W", type: "WasherDryer", idScheme: 3 },
      } as unknown as ioBroker.Object,
    };
    const number = (role: string, unit: string, write: boolean, bshKey: string): ioBroker.Object =>
      ({
        _id: "",
        type: "state",
        common: { name: "x", type: "number", role, unit, read: true, write },
        native: { bshKey },
      }) as unknown as ioBroker.Object;
    port.primeStates = {
      [`${NS}.wt.options.duration`]: number("level", "min", true, "BSH.Common.Option.Duration"),
      [`${NS}.wt.run.remainingProgramTime`]: number("value", "min", false, "BSH.Common.Option.RemainingProgramTime"),
      // Still in the appliance's unit (an older version): the unit changes, and the role with it.
      [`${NS}.wt.run.elapsedProgramTime`]: number("value", "seconds", false, "BSH.Common.Option.ElapsedProgramTime"),
      [`${NS}.wt.run.programProgress`]: number("value", "%", false, "BSH.Common.Option.ProgramProgress"),
    };
    for (const [fullId, obj] of Object.entries({ ...port.primeDevices, ...port.primeStates })) {
      port.objects.set(fullId.slice(`${NS}.`.length), obj);
    }
    await new ApplianceSync(port).primeFromObjects();
    expect(port.getCalls).toEqual([]);
    expect(port.objects.get("wt.options.duration")?.common?.role).toBe("level.timer");
    expect(port.objects.get("wt.run.remainingProgramTime")?.common?.role).toBe("time.span");
    expect(port.objects.get("wt.run.elapsedProgramTime")?.common).toMatchObject({ unit: "min", role: "time.span" });
    // A number without a detailed role for its unit keeps the plain one.
    expect(port.objects.get("wt.run.programProgress")?.common?.role).toBe("value");
  });

  it("rewrites the role of a stored remaining time and setpoint, keeping id, value and recording", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.fridge`]: {
        _id: "",
        type: "device",
        common: {},
        native: { haId: "HA-R", type: "FridgeFreezer", idScheme: 3 },
      } as unknown as ioBroker.Object,
    };
    const stored = (role: string, unit: string, write: boolean, bshKey: string): ioBroker.Object =>
      ({
        _id: "",
        type: "state",
        common: {
          name: "x",
          type: "number",
          role,
          unit,
          read: true,
          write,
          custom: { "influxdb.0": { enabled: true } },
        },
        native: { bshKey },
      }) as unknown as ioBroker.Object;
    port.primeStates = {
      [`${NS}.fridge.settings.setpointTemperatureFreezer`]: stored(
        "level",
        "°C",
        true,
        "Refrigeration.FridgeFreezer.Setting.SetpointTemperatureFreezer",
      ),
    };
    for (const [fullId, obj] of Object.entries({ ...port.primeDevices, ...port.primeStates })) {
      port.objects.set(fullId.slice(`${NS}.`.length), obj);
    }
    appliance(port, "HA-R", "fridge", {
      type: "FridgeFreezer",
      connected: true,
      settings: [
        {
          key: "Refrigeration.FridgeFreezer.Setting.SetpointTemperatureFreezer",
          value: -18,
          unit: "°C",
          constraints: { min: -24, max: -16 },
        },
      ],
    });
    const sync = new ApplianceSync(port);
    await sync.primeFromObjects();
    await sync.syncAppliances();

    const device = [...port.objects.keys()].find(k => !k.includes(".") && port.objects.get(k)?.type === "device");
    expect(device).toBe("fridge");
    expect(port.objects.get("fridge.settings.setpointTemperatureFreezer")?.common).toMatchObject({
      role: "level.temperature",
      unit: "°C",
      custom: { "influxdb.0": { enabled: true } },
    });
    expect(port.states.get("fridge.settings.setpointTemperatureFreezer")).toBe(-18);
  });
});

describe("ApplianceSync: a re-read after an outage is routine", () => {
  it("says on info once a run how many appliances it sets up, later passes on debug", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Spueler", { status: [], settings: [], commands: [] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    await sync.syncAppliances();
    const lines = port.logs.filter(l => l.includes("Setting up 1 appliance(s)"));
    expect(lines.map(l => l.split(":")[0])).toEqual(["info", "debug"]);
  });
});

/** The languages the adapter names its datapoints in. */
const NAME_LANGUAGES = readdirSync(join(__dirname, "../../admin/i18n"))
  .filter(f => f.endsWith(".json"))
  .map(f => f.replace(".json", ""));

/**
 * The names two datapoints of one appliance share, in any language, compared the way the admin shows them (a missing
 * language in English, no upper or lower case, single blanks).
 *
 * @param port the port with the tree
 * @param deviceId the appliance
 * @returns one line per name that stands twice
 */
function sharedNames(port: FakePort, deviceId: string): string[] {
  const out: string[] = [];
  for (const lang of NAME_LANGUAGES) {
    const byName = new Map<string, string[]>();
    for (const [id, obj] of port.objects) {
      if (obj.type !== "state" || !id.startsWith(`${deviceId}.`)) {
        continue;
      }
      const name = obj.common?.name as string | Record<string, string> | undefined;
      const shown = (typeof name === "string" ? name : (name?.[lang] ?? name?.en ?? ""))
        .toLowerCase()
        .replace(/\s+/g, " ")
        .trim();
      byName.set(shown, [...(byName.get(shown) ?? []), id]);
    }
    for (const [name, ids] of byName) {
      if (ids.length > 1) {
        out.push(`${lang} "${name}": ${ids.join(", ")}`);
      }
    }
  }
  return out;
}

/**
 * The values in the folders of an appliance's numbered parts that lack a name or an explanation in one of the languages.
 *
 * @param port the port with the tree
 * @param deviceId the appliance
 * @returns their ids
 */
function unexplainedPartValues(port: FakePort, deviceId: string): string[] {
  return [...port.objects]
    .filter(([id, obj]) => obj.type === "state" && id.startsWith(`${deviceId}.`) && /\.\d{3}\.[^.]+$/.test(id))
    .filter(([, { common }]) =>
      [common?.name, common?.desc].some(text =>
        NAME_LANGUAGES.some(lang => !(text as Record<string, string> | undefined)?.[lang]),
      ),
    )
    .map(([id]) => id);
}

describe("ApplianceSync account services of the app access (2026-12-17)", () => {
  const ECO = "Dishcare.Dishwasher.Program.Eco50";
  const QUICK = "Dishcare.Dishwasher.Program.Quick45";
  const START = "BSH.Common.Option.StartInRelative";
  const READY = "BSH.Common.EnumType.OperationState.Ready";

  /** The account services as the app reaches them, answering what the test sets. */
  class FakeServices implements AccountServiceCalls {
    readonly starts: Array<{ haId: string; durationS: number; range?: ShiftRange }> = [];
    readonly dryAsked: string[] = [];
    start: number | null | undefined = null;
    dry: string | null | undefined = null;
    list: AppFavorite[] | undefined = [];
    favorites(): Promise<AppFavorite[] | undefined> {
      return Promise.resolve(this.list);
    }
    recommendedStart(haId: string, durationS: number, range?: ShiftRange): Promise<number | null | undefined> {
      this.starts.push({ haId, durationS, ...(range ? { range } : {}) });
      return Promise.resolve(this.start);
    }
    dryRecommendation(haId: string): Promise<string | null | undefined> {
      this.dryAsked.push(haId);
      return Promise.resolve(this.dry);
    }
    /** The message center's entries; undefined = no answer. */
    messages: ServiceNotification[] | undefined = [];
    /** Runs while the message center's answer is on its way. */
    whileAsked: (() => void) | undefined = undefined;
    notifications(): Promise<ServiceNotification[] | undefined> {
      this.whileAsked?.();
      return Promise.resolve(this.messages);
    }
    readonly describedAsked: string[] = [];
    described: string[] | undefined = undefined;
    /** The feature keys of the description besides its events. */
    describedKeys: string[] = [];
    description(haId: string): Promise<ApplianceDescription | undefined> {
      this.describedAsked.push(haId);
      return Promise.resolve(
        this.described === undefined
          ? undefined
          : { events: this.described, keys: new Set([...this.described, ...this.describedKeys]) },
      );
    }
    readonly picturesAsked: Array<{ haId: string; type: string; kind: CameraKind }> = [];
    /** The pictures the account lists, one answer after the other (the last one stays). */
    pictureLists: Array<MediaItem[] | undefined> = [];
    pictures(haId: string, type: string, kind: CameraKind): Promise<MediaItem[] | undefined> {
      this.picturesAsked.push({ haId, type, kind });
      return Promise.resolve(this.pictureLists.length > 1 ? this.pictureLists.shift() : this.pictureLists[0]);
    }
    readonly pictureAsked: string[] = [];
    picture(haId: string, identifier: string): Promise<Uint8Array | undefined> {
      this.pictureAsked.push(identifier);
      return Promise.resolve(new Uint8Array(Buffer.from(`jpeg ${identifier}`)));
    }
  }

  /** A port in the app access: it hands the sync the account services and keeps the instance's files. */
  class AppPort extends FakePort {
    readonly fake = new FakeServices();
    readonly files = new Map<string, string>();
    services(): AccountServiceCalls | undefined {
      return this.fake;
    }
    writeOwnFile(name: string, data: Uint8Array): Promise<boolean> {
      this.files.set(name, Buffer.from(data).toString());
      return Promise.resolve(true);
    }
    removeOwnFiles(folder: string): Promise<void> {
      for (const name of [...this.files.keys()]) {
        if (name.startsWith(`${folder}/`)) {
          this.files.delete(name);
        }
      }
      return Promise.resolve();
    }
  }

  /**
   * A ready dishwasher with Eco selected, two hours to go and a start delay of up to a day.
   *
   * @param port the port to prime
   * @param extra options Eco describes besides the start delay
   */
  function readyDishwasher(port: FakePort, extra: unknown[] = []): void {
    const base = "/api/homeappliances/HA-1";
    port.getResponses.set("/api/homeappliances", {
      homeappliances: [
        { haId: "HA-1", name: "Geschirrspüler", connected: true, type: "Dishwasher", enumber: "SX87/60" },
      ],
    });
    port.getResponses.set(`${base}/status`, { status: [{ key: "BSH.Common.Status.OperationState", value: READY }] });
    port.getResponses.set(`${base}/settings`, { settings: [] });
    port.getResponses.set(`${base}/commands`, { commands: [] });
    port.getResponses.set(`${base}/programs/available`, { programs: [{ key: ECO }, { key: QUICK }] });
    port.getResponses.set(`${base}/programs/available/${encodeURIComponent(ECO)}`, {
      key: ECO,
      options: [{ key: START, type: "Int", unit: "seconds", constraints: { min: 0, max: 86400 } }, ...extra],
    });
    port.getResponses.set(`${base}/programs/available/${encodeURIComponent(QUICK)}`, { key: QUICK, options: [] });
    port.getResponses.set(`${base}/programs/selected`, {
      key: ECO,
      options: [{ key: "BSH.Common.Option.RemainingProgramTime", value: 7200, unit: "seconds" }],
    });
    port.getResponses.set(`${base}/programs/active`, {});
  }

  /**
   * Let the settle timer of the recommendation run and its chain land.
   *
   * @param port the port whose timers fire
   */
  async function settle(port: FakePort): Promise<void> {
    port.fire();
    await flush();
  }

  const favorite = (over: Partial<AppFavorite> = {}): AppFavorite => ({
    id: "3f2a9c1e-0b7d-4e55-9a10-2c3d4e5f6a7b",
    name: "Quick wash",
    haId: "HA-1",
    program: ECO,
    options: [
      { key: START, value: 3600 },
      { key: "BSH.Common.Option.SmartEnergyService.SmartStartEnabled", value: false },
    ],
    ...over,
  });

  describe("the recommended start (Smart Start)", () => {
    it("asks for the selected program with its duration and the start delay's range, and shows the moment", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      const at = Date.now() + 3_600_000;
      port.fake.start = at;
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await settle(port);
      expect(port.fake.starts).toEqual([{ haId: "HA-1", durationS: 7200, range: { min: 0, max: 86400 } }]);
      const id = "sx87-1.programs.recommendedStart";
      expect(port.states.get(id)).toBe(at);
      expect(port.acks.get(id)).toBe(true);
      expect(port.objects.get(id)?.common).toMatchObject({ type: "number", role: "date", read: true, write: false });
    });

    it("stays empty when the account recommends nothing — the measured answer", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await settle(port);
      expect(port.fake.starts).toHaveLength(1);
      expect(port.states.get("sx87-1.programs.recommendedStart")).toBeNull();
    });

    it("asks once per program and duration, again for another duration", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await settle(port);
      await notify(sync, [{ key: "BSH.Common.Status.OperationState", value: READY }]);
      await settle(port);
      expect(port.fake.starts).toHaveLength(1);
      await notify(sync, [{ key: "BSH.Common.Option.RemainingProgramTime", value: 5400 }]);
      await settle(port);
      expect(port.fake.starts.map(s => s.durationS)).toEqual([7200, 5400]);
    });

    it("empties the moment while a program runs and asks nothing", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.fake.start = Date.now() + 3_600_000;
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await settle(port);
      await notify(sync, [
        { key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Run" },
      ]);
      await settle(port);
      expect(port.states.get("sx87-1.programs.recommendedStart")).toBeNull();
      expect(port.fake.starts).toHaveLength(1);
    });

    it("asks nothing for an appliance that plans its start itself, as the app does", async () => {
      const port = new AppPort();
      readyDishwasher(port, [
        { key: "BSH.Common.Option.SmartEnergyService.SmartStartEnabled", type: "Boolean", constraints: {} },
      ]);
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await settle(port);
      expect(port.fake.starts).toEqual([]);
      expect(port.objects.has("sx87-1.programs.recommendedStart")).toBe(false);
    });

    it("asks again once the recommended start has passed", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.fake.start = Date.now() + 3_600_000;
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await settle(port);
      // the timer armed for the moment, plus the settle time
      expect(port.pendingTimers().map(t => t.ms)[0]).toBeGreaterThan(3_600_000);
      port.fake.start = Date.now() + 7_200_000;
      await settle(port);
      expect(port.fake.starts).toHaveLength(2);
      expect(port.states.get("sx87-1.programs.recommendedStart")).toBe(port.fake.start);
    });

    it("waits once for the last change, however many came", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await notify(sync, [{ key: "BSH.Common.Option.RemainingProgramTime", value: 5400 }]);
      await notify(sync, [{ key: "BSH.Common.Option.RemainingProgramTime", value: 3600 }]);
      expect(port.pendingTimers()).toHaveLength(1);
      await settle(port);
      expect(port.fake.starts.map(s => s.durationS)).toEqual([3600]);
    });

    it("asks nothing and creates nothing for an appliance without a start delay", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.getResponses.set(`/api/homeappliances/HA-1/programs/available/${encodeURIComponent(ECO)}`, {
        key: ECO,
        options: [],
      });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await settle(port);
      expect(port.fake.starts).toEqual([]);
      expect(port.objects.has("sx87-1.programs.recommendedStart")).toBe(false);
    });

    it("names no bound of the start delay the appliance does not name", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.getResponses.set(`/api/homeappliances/HA-1/programs/available/${encodeURIComponent(ECO)}`, {
        key: ECO,
        options: [{ key: START, type: "Int", unit: "seconds", constraints: { max: 86400 } }],
      });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await settle(port);
      expect(port.fake.starts).toEqual([{ haId: "HA-1", durationS: 7200, range: { max: 86400 } }]);
    });

    it("shows no recommendation that arrives after the program began", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      let answer: (at: number) => void = () => undefined;
      port.fake.recommendedStart = () =>
        new Promise(resolve => {
          answer = resolve;
        });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await settle(port);
      await notify(sync, [
        { key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Run" },
      ]);
      await settle(port);
      answer(Date.now() + 3_600_000);
      await flush();
      expect(port.states.get("sx87-1.programs.recommendedStart")).toBeNull();
      expect(port.pendingTimers()).toEqual([]);
    });

    it("asks again at the next change when no answer came", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.fake.start = undefined;
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await settle(port);
      await notify(sync, [{ key: "BSH.Common.Status.OperationState", value: READY }]);
      await settle(port);
      expect(port.fake.starts).toHaveLength(2);
    });

    it("arms no timer once the adapter stopped while the moment was written", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.fake.start = Date.now() + 3_600_000;
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      const write = port.setStateChanged.bind(port);
      port.setStateChanged = async (id, state) => {
        await write(id, state);
        if (id === "sx87-1.programs.recommendedStart") {
          sync.stop();
        }
      };
      await settle(port);
      expect(port.states.get("sx87-1.programs.recommendedStart")).toBe(port.fake.start);
      expect(port.pendingTimers()).toEqual([]);
    });

    it("drops the waiting question of an appliance that leaves the account", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      expect(port.pendingTimers()).toHaveLength(1);
      sync.handleStreamEvent({ event: "DEPAIRED", data: JSON.stringify({ haId: "HA-1" }), id: undefined });
      await flush();
      expect(port.pendingTimers()).toEqual([]);
    });

    it("shows a moment already past as no recommendation and asks no more", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.fake.start = Date.now() - 60_000;
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await settle(port);
      expect(port.states.get("sx87-1.programs.recommendedStart")).toBeNull();
      expect(port.pendingTimers()).toEqual([]);
    });

    // The datapoint waits for the selected program and its duration: before that nobody knows whether the appliance
    // plans its start itself, because it tells that only with the options of the selected program.
    const OWN_START_SELECTION = {
      key: ECO,
      options: [
        { key: "BSH.Common.Option.RemainingProgramTime", value: 7200, unit: "seconds" },
        { key: "BSH.Common.Option.SmartEnergyService.SmartStartEnabled", value: false },
      ],
    };

    it("knows an own Smart Start from the stored tree after a restart", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.getResponses.set("/api/homeappliances/HA-1/programs/selected", OWN_START_SELECTION);
      await new ApplianceSync(port).syncAppliances();
      await flush();
      // From now on the appliance names the duration alone.
      port.getResponses.set("/api/homeappliances/HA-1/programs/selected", {
        key: ECO,
        options: [OWN_START_SELECTION.options[0]],
      });
      const sync = await restart(port);
      await sync.syncAppliances();
      await settle(port);
      expect(port.fake.starts).toEqual([]);
      expect(port.objects.has("sx87-1.programs.recommendedStart")).toBe(false);
    });

    // Only the program's definition names the option here, never a value of the appliance.
    const OWN_START_OPTION = {
      key: "BSH.Common.Option.SmartEnergyService.SmartStartEnabled",
      type: "Boolean",
      constraints: {},
    };
    const ECO_DEFINITION = `/api/homeappliances/HA-1/programs/available/${encodeURIComponent(ECO)}`;

    /**
     * What the device object keeps about the definition of Eco.
     *
     * @param port the port that holds the tree
     * @returns the stored entry
     */
    function storedEco(port: FakePort): Record<string, unknown> {
      const native = port.objects.get("sx87-1")?.native as { programOptions: Record<string, Record<string, unknown>> };
      return native.programOptions[ECO];
    }

    /**
     * The run before the restart: read everything once, then stop.
     *
     * @param port the port to run on
     */
    async function firstRun(port: AppPort): Promise<void> {
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      sync.stop();
    }

    /**
     * Restart on the stored tree, read everything once and let the settle timer run.
     *
     * @param port the port that holds the tree
     * @returns the definitions asked for
     */
    async function definitionsAskedAfterRestart(port: FakePort): Promise<string[]> {
      port.getCalls.length = 0;
      const sync = await restart(port);
      await sync.syncAppliances();
      await settle(port);
      sync.stop();
      return port.getCalls.filter(path => path.includes("/programs/available/"));
    }

    it("knows an own Smart Start only the definition named after a restart, without reading it again", async () => {
      const port = new AppPort();
      readyDishwasher(port, [OWN_START_OPTION]);
      await firstRun(port);
      expect(storedEco(port).ownStart).toBe(true);
      expect(await definitionsAskedAfterRestart(port)).toEqual([]);
      expect(port.fake.starts).toEqual([]);
      expect(port.objects.has("sx87-1.programs.recommendedStart")).toBe(false);
    });

    it("reads the selected program's definition once more when the stored one does not say who plans the start", async () => {
      const port = new AppPort();
      readyDishwasher(port, [OWN_START_OPTION]);
      await firstRun(port);
      delete storedEco(port).ownStart;
      expect(await definitionsAskedAfterRestart(port)).toEqual([ECO_DEFINITION]);
      expect(port.fake.starts).toEqual([]);
      expect(port.objects.has("sx87-1.programs.recommendedStart")).toBe(false);
      expect(await definitionsAskedAfterRestart(port)).toEqual([]);
      expect(port.objects.has("sx87-1.programs.recommendedStart")).toBe(false);
    });

    it("keeps asking the recommendation after a restart when no definition names an own Smart Start", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      await firstRun(port);
      expect(storedEco(port).ownStart).toBe(false);
      expect(await definitionsAskedAfterRestart(port)).toEqual([]);
      expect(port.fake.starts).toHaveLength(1);
      expect(port.objects.has("sx87-1.programs.recommendedStart")).toBe(true);
    });

    it("creates nothing for an own Smart Start when the timer runs out while the appliance is still read", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.getResponses.set("/api/homeappliances/HA-1/programs/selected", OWN_START_SELECTION);
      const get = port.apiGet.bind(port);
      let early = 0;
      port.apiGet = async (path: string): Promise<unknown> => {
        if (path.endsWith("/programs/selected")) {
          early += port.pendingTimers().length;
          port.fire();
          await flush();
        }
        return get(path);
      };
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await settle(port);
      expect(early).toBeGreaterThan(0);
      expect(port.objects.has("sx87-1.programs.recommendedStart")).toBe(false);
    });

    it("creates nothing for an own Smart Start when no program is selected at the first start", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.getResponses.set("/api/homeappliances/HA-1/status", {
        status: [{ key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Inactive" }],
      });
      port.getResponses.set("/api/homeappliances/HA-1/programs/selected", null);
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await settle(port);
      expect(port.objects.has("sx87-1.programs.recommendedStart")).toBe(false);
      await notify(sync, [
        { key: "BSH.Common.Status.OperationState", value: READY },
        { key: "BSH.Common.Root.SelectedProgram", value: ECO },
        ...OWN_START_SELECTION.options,
      ]);
      await settle(port);
      expect(port.objects.has("sx87-1.programs.recommendedStart")).toBe(false);
    });

    it("creates nothing for an own Smart Start while the selected program's definition is read before its options", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      // the account lists another program, so the selected one is read on its own
      port.getResponses.set("/api/homeappliances/HA-1/programs/available", { programs: [{ key: QUICK }] });
      port.getResponses.set(`/api/homeappliances/HA-1/programs/available/${encodeURIComponent(QUICK)}`, {
        key: QUICK,
        options: [{ key: START, type: "Int", unit: "seconds", constraints: { min: 0, max: 86400 } }],
      });
      port.getResponses.set("/api/homeappliances/HA-1/programs/selected", OWN_START_SELECTION);
      const get = port.apiGet.bind(port);
      let selectedRead = false;
      let early = 0;
      port.apiGet = async (path: string): Promise<unknown> => {
        selectedRead ||= path.endsWith("/programs/selected");
        if (selectedRead && path.includes("/programs/available/")) {
          early += port.pendingTimers().length;
          port.fire();
          await flush();
        }
        return get(path);
      };
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await settle(port);
      expect(early).toBeGreaterThan(0);
      expect(port.objects.has("sx87-1.programs.recommendedStart")).toBe(false);
    });

    /**
     * Let the settle timer run out at every write from `path` on — the slow database between two values of one answer.
     *
     * @param port the port whose writes are slow
     * @param path the answer from which on they are
     * @returns how many armed timers ran out during a write
     */
    function timerRunsOutWhileWriting(port: AppPort, path?: string): () => number {
      let slow = path === undefined;
      let ranOut = 0;
      port.onGet = asked => {
        slow ||= path !== undefined && asked.endsWith(path);
      };
      const runOut = async (): Promise<void> => {
        if (slow) {
          // a timer never runs out inside a call, only once the loop is free again
          await flush();
          ranOut += port.pendingTimers().length;
          port.fire();
          await flush();
        }
      };
      const write = port.setStateChanged.bind(port);
      port.setStateChanged = async (id: string, state: ioBroker.SettableState): Promise<unknown> => {
        await runOut();
        return write(id, state);
      };
      const create = port.extendObject.bind(port);
      port.extendObject = async (id: string, obj: ioBroker.PartialObject): Promise<unknown> => {
        await runOut();
        return create(id, obj);
      };
      return () => ranOut;
    }

    for (const [which, selected, active] of [
      ["selected", OWN_START_SELECTION, null],
      ["running", { key: ECO, options: [] }, OWN_START_SELECTION],
    ] as const) {
      it(`creates nothing when the timer runs out between the duration and the own Smart Start of the ${which} program`, async () => {
        const port = new AppPort();
        readyDishwasher(port);
        port.getResponses.set("/api/homeappliances/HA-1/programs/selected", selected);
        port.getResponses.set("/api/homeappliances/HA-1/programs/active", active);
        const ranOut = timerRunsOutWhileWriting(port, "/programs/selected");
        const sync = new ApplianceSync(port);
        await sync.syncAppliances();
        await settle(port);
        await sync.settled();
        expect(ranOut()).toBeGreaterThan(0);
        expect(port.objects.has("sx87-1.programs.recommendedStart")).toBe(false);
      });
    }

    it("creates nothing when one event brings the program, its duration and the own Smart Start last", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.getResponses.set("/api/homeappliances/HA-1/programs/selected", null);
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await settle(port);
      const ranOut = timerRunsOutWhileWriting(port);
      await notify(sync, [
        { key: "BSH.Common.Root.SelectedProgram", value: ECO },
        { key: "BSH.Common.Option.RemainingProgramTime", value: 7200 },
        { key: "BSH.Common.Option.SmartEnergyService.SmartStartEnabled", value: false },
      ]);
      await sync.settled();
      await settle(port);
      await sync.settled();
      expect(ranOut()).toBeGreaterThan(0);
      expect(port.objects.has("sx87-1.programs.recommendedStart")).toBe(false);
    });

    it("brings the datapoint with the first program selected after the start", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.getResponses.set("/api/homeappliances/HA-1/programs/selected", null);
      port.fake.start = Date.now() + 3_600_000;
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await settle(port);
      expect(port.objects.has("sx87-1.programs.recommendedStart")).toBe(false);
      await notify(sync, [
        { key: "BSH.Common.Root.SelectedProgram", value: ECO },
        { key: "BSH.Common.Option.RemainingProgramTime", value: 7200 },
      ]);
      await settle(port);
      expect(port.states.get("sx87-1.programs.recommendedStart")).toBe(port.fake.start);
    });

    it("shows the datapoint empty and asks nothing while the selected program is paused", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.getResponses.set("/api/homeappliances/HA-1/status", {
        status: [{ key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Pause" }],
      });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await settle(port);
      expect(port.objects.has("sx87-1.programs.recommendedStart")).toBe(true);
      expect(port.states.get("sx87-1.programs.recommendedStart")).toBeNull();
      expect(port.fake.starts).toEqual([]);
    });

    it("asks nothing once the appliance reports the Smart Start option itself", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.getResponses.set("/api/homeappliances/HA-1/programs/selected", {
        key: ECO,
        options: [
          { key: "BSH.Common.Option.RemainingProgramTime", value: 7200, unit: "seconds" },
          { key: "BSH.Common.Option.SmartEnergyService.SmartStartEnabled", value: false },
        ],
      });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await settle(port);
      expect(port.fake.starts).toEqual([]);
    });

    it("asks nothing and creates nothing in the developer access", async () => {
      const port = new FakePort();
      readyDishwasher(port);
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await settle(port);
      expect([...port.objects.keys()].some(id => /recommendedStart|appFavorites|dryRecommendation/.test(id))).toBe(
        false,
      );
    });
  });

  describe("the message center (#66: an event whose end the stream never brought)", () => {
    const UPDATED = "BSH.Common.Event.SoftwareUpdateSuccessful";
    const ID = "sx87-1.events.softwareUpdateSuccessful";
    const SINCE = Date.parse("2026-12-10T22:57:18Z");
    const message = (over: Partial<ServiceNotification> = {}): ServiceNotification => ({
      haId: "HA-1",
      key: UPDATED,
      at: SINCE - 700,
      standing: false,
      ...over,
    });

    /**
     * An appliance whose event stands as `value` since a moment; then one pass reads the message center.
     *
     * @param value what the datapoint shows
     * @param lc since when
     * @param messages what the message center lists
     * @param q the state's quality
     * @param whileAsked runs while the answer is on its way
     */
    async function afterPass(
      value: boolean,
      lc: number,
      messages: ServiceNotification[] | undefined,
      q = 0,
      whileAsked?: (sync: ApplianceSync) => void,
    ): Promise<AppPort> {
      const port = new AppPort();
      readyDishwasher(port);
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await notify(sync, [
        { key: UPDATED, value: `BSH.Common.EnumType.EventPresentState.${value ? "Present" : "Off"}` },
      ]);
      await settle(port);
      const read = port.getState.bind(port);
      port.getState = async id => {
        const st = await read(id);
        return st && id === ID ? { ...st, lc, q: q as ioBroker.State["q"] } : st;
      };
      // the stream's word above is older than the pass that follows
      await new Promise(resolve => setTimeout(resolve, 5));
      port.fake.messages = messages;
      port.fake.whileAsked = whileAsked && (() => whileAsked(sync));
      port.stateWrites.length = 0;
      await sync.syncAppliances();
      await settle(port);
      return port;
    }

    it("ends an event the center lists as over", async () => {
      expect((await afterPass(true, SINCE, [message()])).states.get(ID)).toBe(false);
    });

    it("keeps an event that began after the center's last entry about it", async () => {
      const port = await afterPass(true, SINCE, [message({ at: SINCE - 86_400_000 })]);
      expect(port.states.get(ID)).toBe(true);
    });

    it("lets the newest entry decide, whatever the list's order", async () => {
      const old = message({ at: SINCE - 60_000 });
      const now = message({ at: SINCE, standing: true });
      expect((await afterPass(true, SINCE, [old, now])).states.get(ID)).toBe(true);
      expect((await afterPass(true, SINCE, [now, old])).states.get(ID)).toBe(true);
    });

    it("shows an event that began while nobody listened, since its own moment", async () => {
      const shown = await afterPass(false, SINCE - 3_600_000, [message({ standing: true })]);
      expect(shown.states.get(ID)).toBe(true);
      expect(shown.changedAt.get(ID)).toBe(SINCE - 700);
    });

    it("does not bring back an event the appliance ended later, but fills a datapoint no value ever reached", async () => {
      expect((await afterPass(false, SINCE, [message({ standing: true })])).states.get(ID)).toBe(false);
      // quality 0x20: js-controller's start value, not a reading
      expect((await afterPass(false, SINCE, [message({ standing: true })], 0x20)).states.get(ID)).toBe(true);
    });

    it("says nothing without an entry, with an unknown state, or without an answer", async () => {
      expect((await afterPass(true, SINCE, [])).states.get(ID)).toBe(true);
      expect((await afterPass(true, SINCE, [message({ standing: undefined })])).states.get(ID)).toBe(true);
      expect((await afterPass(true, SINCE, undefined)).states.get(ID)).toBe(true);
      expect((await afterPass(true, SINCE, [message({ haId: "HA-2" })])).states.get(ID)).toBe(true);
    });

    it("loses against what the stream brings while the answer is on its way", async () => {
      const port = await afterPass(true, SINCE, [message()], 0, sync => {
        void notify(sync, [{ key: UPDATED, value: "BSH.Common.EnumType.EventPresentState.Present" }]);
      });
      expect(port.states.get(ID)).toBe(true);
    });

    it("creates no datapoint for a message that is no known event", async () => {
      const port = await afterPass(true, SINCE, [
        message({ key: "Services.FirmwareUpdate.Event.Downloading", standing: true }),
      ]);
      expect([...port.objects.keys()].some(id => id.includes("ownloading"))).toBe(false);
    });
  });

  describe("the favourites saved in the app", () => {
    it("shows one channel per favourite under a folder, with its name and a start button", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.fake.list = [favorite()];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      expect(port.objects.get("sx87-1.appFavorites")?.type).toBe("folder");
      const channel = port.objects.get("sx87-1.appFavorites.f3f2a9c1e");
      expect(channel?.type).toBe("channel");
      expect(channel?.common?.name).toBe("Quick wash");
      expect(port.states.get("sx87-1.appFavorites.f3f2a9c1e.name")).toBe("Quick wash");
      expect(port.objects.get("sx87-1.appFavorites.f3f2a9c1e.start")?.common).toMatchObject({
        type: "boolean",
        write: true,
      });
      // the same list again writes no datapoint anew
      port.extendCalls.length = 0;
      await sync.syncAppliances();
      await flush();
      expect(port.extendCalls.filter(id => /\.f3f2a9c1e\./.test(id))).toEqual([]);
    });

    it("starts the program with the options the program describes and lets the button go", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.fake.list = [favorite()];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      port.writes.length = 0;
      const id = "sx87-1.appFavorites.f3f2a9c1e.start";
      port.userWrite(id, true);
      await sync.handleWrite(`${NS}.${id}`, true);
      expect(port.writes).toEqual([
        {
          method: "PUT",
          path: "/api/homeappliances/HA-1/programs/active",
          body: { key: ECO, options: [{ key: START, value: 3600 }] },
        },
      ]);
      expect(port.states.get(id)).toBe(false);
      expect(port.acks.get(id)).toBe(true);
    });

    it("starts a favourite after a restart from what its channel carries", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.fake.list = [favorite()];
      await new ApplianceSync(port).syncAppliances();
      await flush();
      const sync = await restart(port);
      port.writes.length = 0;
      await sync.handleWrite(`${NS}.sx87-1.appFavorites.f3f2a9c1e.start`, true);
      // the definitions come back from the stored cache, so the start still carries only what the program describes
      expect(port.writes.at(-1)?.body).toEqual({ key: ECO, options: [{ key: START, value: 3600 }] });
    });

    it("starts without an option the favourite lost, also after a restart", async () => {
      const port = new AppPort();
      readyDishwasher(port, [{ key: "Dishcare.Dishwasher.Option.SilenceOnDemand", type: "Boolean", constraints: {} }]);
      port.fake.list = [
        favorite({
          options: [
            { key: START, value: 3600 },
            { key: "Dishcare.Dishwasher.Option.SilenceOnDemand", value: true },
          ],
        }),
      ];
      await new ApplianceSync(port).syncAppliances();
      await flush();
      port.fake.list = [favorite({ options: [{ key: START, value: 3600 }] })];
      await new ApplianceSync(port).syncAppliances();
      await flush();
      const sync = await restart(port);
      port.writes.length = 0;
      await sync.handleWrite(`${NS}.sx87-1.appFavorites.f3f2a9c1e.start`, true);
      expect(port.writes.at(-1)?.body).toEqual({ key: ECO, options: [{ key: START, value: 3600 }] });
    });

    it("starts without the option a refusal names, like the start button (#373)", async () => {
      const port = new AppPort();
      const SILENCE = "Dishcare.Dishwasher.Option.SilenceOnDemand";
      readyDishwasher(port, [{ key: SILENCE, type: "Boolean", constraints: {} }]);
      port.fake.list = [
        favorite({
          options: [
            { key: START, value: 3600 },
            { key: SILENCE, value: true },
          ],
        }),
      ];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      port.writes.length = 0;
      port.apiWrite = req => {
        port.writes.push(req);
        return Promise.resolve(
          port.writes.length > 1
            ? ok
            : {
                status: 409,
                ok: false,
                data: undefined,
                error: "SDK.Error.InvalidOptionState",
                description: `${SILENCE} currently not available or writable`,
              },
        );
      };
      await sync.handleWrite(`${NS}.sx87-1.appFavorites.f3f2a9c1e.start`, true);
      // the set delay stays with the second start
      expect(port.writes.map(w => w.body?.options)).toEqual([
        [
          { key: START, value: 3600 },
          { key: SILENCE, value: true },
        ],
        [{ key: START, value: 3600 }],
      ]);
    });

    it("says on info when Home Connect refuses the start", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.fake.list = [favorite()];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      port.writeResult = { status: 409, ok: false, data: undefined, error: "SDK.Error.WrongOperationState" };
      await sync.handleWrite(`${NS}.sx87-1.appFavorites.f3f2a9c1e.start`, true);
      expect(port.logs.some(l => l.startsWith("info") && l.includes("SDK.Error.WrongOperationState"))).toBe(true);
    });

    it("removes a favourite the list no longer names, keeps it while the list did not come", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.fake.list = [favorite()];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      port.fake.list = undefined;
      await sync.syncAppliances();
      await flush();
      expect(port.objects.has("sx87-1.appFavorites.f3f2a9c1e.start")).toBe(true);
      port.fake.list = [];
      await sync.syncAppliances();
      await flush();
      expect(port.objects.has("sx87-1.appFavorites.f3f2a9c1e")).toBe(false);
      expect(port.objects.has("sx87-1.appFavorites.f3f2a9c1e.start")).toBe(false);
    });

    it("names every value by its favourite, two of the same name by a number, and follows a new name", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      const base = "/api/homeappliances/HA-1";
      const slot = (n: number, field: string, value: string): object => ({
        key: `BSH.Common.Setting.Favorite.00${n}.${field}`,
        value,
      });
      port.getResponses.set(`${base}/settings`, {
        settings: [1, 2].flatMap(n => [
          slot(n, "Name", ""),
          slot(n, "Functionality", "BSH.Common.EnumType.Favorite.Functionality.Off"),
          slot(n, "Program", '{"length":1,"list":[{"program":8200}]}'),
        ]),
      });
      const [first, second, third] = ["1111aaaa", "2222bbbb", "3333cccc"].map(
        id => `${id}-0b7d-4e55-9a10-2c3d4e5f6a7b`,
      );
      // the user's own text may look like a placeholder, like a favourite of the appliance, or like the number given here
      port.fake.list = [
        favorite({ id: second, name: "pots  $& %s" }),
        favorite({ id: first, name: "Pots $& %s" }),
        favorite({ id: third, name: "Favorit 1" }),
      ];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      const de = (id: string): unknown =>
        (port.objects.get(`sx87-1.appFavorites.${id}`)?.common?.name as Record<string, string>).de;
      expect(de("f1111aaaa.name")).toBe("App-Favorit Pots $& %s: Name");
      expect(de("f2222bbbb.name")).toBe("App-Favorit pots $& %s (2): Name");
      expect(de("f2222bbbb.start")).toBe("App-Favorit pots $& %s (2): Starten");
      expect(sharedNames(port, "sx87-1")).toEqual([]);

      port.fake.list = [favorite({ id: second, name: "Glasses" }), favorite({ id: first, name: "Glasses (2)" })];
      port.fake.list.push(favorite({ id: third, name: "Glasses" }));
      await sync.syncAppliances();
      await flush();
      expect(de("f1111aaaa.start")).toBe("App-Favorit Glasses (2): Starten");
      expect(de("f2222bbbb.name")).toBe("App-Favorit Glasses: Name");
      expect(de("f3333cccc.name")).toBe("App-Favorit Glasses (3): Name");
      expect(sharedNames(port, "sx87-1")).toEqual([]);

      // a favourite without a name is told by its id
      port.fake.list = [favorite({ id: first, name: " " })];
      await sync.syncAppliances();
      await flush();
      expect(de("f1111aaaa.name")).toBe("App-Favorit f1111aaaa: Name");
      expect(port.states.get("sx87-1.appFavorites.f1111aaaa.name")).toBe("");
    });

    it("changes nothing and reports nothing when the list does not come, or comes after the stop", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.fake.list = undefined;
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      expect(port.logs.filter(l => l.startsWith("warn"))).toEqual([]);
      port.fake.favorites = () => {
        sync.stop();
        return Promise.resolve([favorite()]);
      };
      await sync.syncAppliances();
      await flush();
      expect([...port.objects.keys()].some(id => id.includes("appFavorites"))).toBe(false);
    });

    it("builds a favourite again that comes back into the list", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      const sync = new ApplianceSync(port);
      for (const list of [[favorite()], [], [favorite()]]) {
        port.fake.list = list;
        await sync.syncAppliances();
        await flush();
        for (const id of ["name", "start"]) {
          expect(port.objects.has(`sx87-1.appFavorites.f3f2a9c1e.${id}`)).toBe(list.length > 0);
        }
      }
    });

    it("starts only on a press, and nothing for a favourite it does not know", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.fake.list = [favorite()];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      port.writes.length = 0;
      await sync.handleWrite(`${NS}.sx87-1.appFavorites.f3f2a9c1e.start`, false);
      await sync.handleWrite(`${NS}.sx87-1.appFavorites.f00000000.start`, true);
      expect(port.writes).toEqual([]);
      expect(port.logs).toContain(
        "debug: Write to sx87-1.appFavorites.f00000000.start ignored (the favourite is not known).",
      );
      expect(port.logs.filter(l => l.startsWith("warn"))).toEqual([]);
    });

    it("leaves the press unconfirmed while Home Connect does not answer", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.fake.list = [favorite()];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      port.writeResult = { status: 0, ok: false, data: undefined, error: undefined };
      const id = "sx87-1.appFavorites.f3f2a9c1e.start";
      port.userWrite(id, true);
      await sync.handleWrite(`${NS}.${id}`, true);
      expect(port.states.get(id)).toBe(true);
      expect(port.acks.get(id)).toBe(false);
    });

    it("forgets the favourites of an appliance that left the account, also when it is paired again", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.fake.list = [favorite()];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      const say = async (event: string): Promise<void> => {
        sync.handleStreamEvent({ event, data: JSON.stringify({ haId: "HA-1" }), id: undefined });
        await flush();
        await flush();
      };
      await say("DEPAIRED");
      port.fake.list = undefined;
      await say("PAIRED");
      expect(port.objects.has("sx87-1")).toBe(true);
      port.writes.length = 0;
      await sync.handleWrite(`${NS}.sx87-1.appFavorites.f3f2a9c1e.start`, true);
      expect(port.writes).toEqual([]);
    });

    it("shows no favourite of an appliance the account does not list", async () => {
      const port = new AppPort();
      readyDishwasher(port);
      port.fake.list = [favorite({ haId: "HA-OTHER" })];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      expect([...port.objects.keys()].some(id => id.includes("appFavorites"))).toBe(false);
    });
  });

  describe("the dryer recommendation (ConnectedDry)", () => {
    const COTTON = "LaundryCare.Dryer.Program.Cotton";

    /**
     * A dryer and a washer in one account.
     *
     * @param port the port to prime
     */
    function laundry(port: FakePort): void {
      appliance(port, "HA-D", "Trockner", {
        type: "Dryer",
        available: [COTTON, "LaundryCare.Dryer.Program.Synthetic"],
      });
      appliance(port, "HA-W", "Waschmaschine", { type: "Washer", available: ["LaundryCare.Washer.Program.Cotton"] });
    }

    it("shows the program the account recommends for the dryer", async () => {
      const port = new AppPort();
      laundry(port);
      port.fake.dry = COTTON;
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      await flush();
      expect(port.fake.dryAsked).toEqual(["HA-D"]);
      const id = [...port.objects.keys()].find(k => k.endsWith(".programs.dryRecommendation"));
      expect(id).toBeDefined();
      expect(port.states.get(id ?? "")).toBe("cotton");
      expect(port.objects.get(id ?? "")?.common).toMatchObject({ type: "string", role: "text", write: false });
    });

    /**
     * The selection list of the recommendation as the database holds it.
     *
     * @param port the port
     * @returns the list
     */
    function listOf(port: FakePort): Record<string, string> {
      const id = [...port.objects.keys()].find(k => k.endsWith(".programs.dryRecommendation")) ?? "";
      return (port.objects.get(id)?.common as { states?: Record<string, string> } | undefined)?.states ?? {};
    }

    it("lists a recommended program the appliance does not offer for selection, with its label", async () => {
      const port = new AppPort();
      laundry(port);
      port.fake.dry = "LaundryCare.Dryer.Program.Wool";
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      await flush();
      const id = [...port.objects.keys()].find(k => k.endsWith(".programs.dryRecommendation")) ?? "";
      expect(port.states.get(id)).toBe("wool");
      expect(Object.keys(listOf(port))).toEqual(expect.arrayContaining(["cotton", "synthetic", "wool"]));
      expect(listOf(port).wool).toMatch(/^Wool/);
    });

    it("takes a program off the list once it is neither offered nor recommended", async () => {
      const port = new AppPort();
      laundry(port);
      port.fake.dry = "LaundryCare.Dryer.Program.Wool";
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      await flush();
      port.fake.dry = COTTON;
      await notify(
        sync,
        [{ key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Finished" }],
        "HA-W",
      );
      await flush();
      expect(Object.keys(listOf(port))).not.toContain("wool");
      expect(listOf(port).cotton).toBeDefined();
    });

    it("asks for no recommendation when only a missing part of the dryer is read", async () => {
      const port = new AppPort();
      laundry(port);
      const sync = new ApplianceSync(port);
      port.sync = sync;
      port.missedPaths.add("/api/homeappliances/HA-D/status");
      await sync.syncAppliances();
      await flush();
      expect(port.fake.dryAsked).toEqual(["HA-D"]);
      port.missedPaths.clear();
      await sync.readMissed();
      await flush();
      expect(sync.missesReads()).toBe(false);
      expect(port.fake.dryAsked).toEqual(["HA-D"]);
    });

    it("stays empty without a recommendation and asks again when a wash finishes", async () => {
      const port = new AppPort();
      laundry(port);
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      await flush();
      const id = [...port.objects.keys()].find(k => k.endsWith(".programs.dryRecommendation")) ?? "";
      expect(port.states.get(id)).toBeNull();
      port.fake.dry = COTTON;
      await notify(
        sync,
        [{ key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Finished" }],
        "HA-W",
      );
      expect(port.fake.dryAsked).toEqual(["HA-D", "HA-D"]);
      expect(port.states.get(id)).toBe("cotton");
    });

    it("creates nothing while the account does not answer", async () => {
      const port = new AppPort();
      laundry(port);
      port.fake.dry = undefined;
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      await flush();
      expect(port.fake.dryAsked).toEqual(["HA-D"]);
      expect([...port.objects.keys()].filter(k => k.endsWith(".programs.dryRecommendation"))).toEqual([]);
      expect(port.logs.filter(l => l.startsWith("warn"))).toEqual([]);
    });

    it.each([
      [
        "the dryer is removed from the account",
        (sync: ApplianceSync): void => {
          sync.handleStreamEvent({ event: "DEPAIRED", id: "HA-D", data: "{}" });
        },
      ],
      ["the adapter stops", (sync: ApplianceSync): void => sync.stop()],
    ])("creates nothing when %s before the answer comes", async (_case, happens) => {
      const port = new AppPort();
      laundry(port);
      let answer!: (program: string) => void;
      port.fake.dryRecommendation = () =>
        new Promise(resolve => {
          answer = resolve;
        });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      happens(sync);
      await flush();
      answer(COTTON);
      await flush();
      expect([...port.objects.keys()].filter(k => k.endsWith(".programs.dryRecommendation"))).toEqual([]);
    });

    it("asks only for a dryer", async () => {
      const port = new AppPort();
      appliance(port, "HA-W", "Waschmaschine", { type: "Washer" });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      await flush();
      expect(port.fake.dryAsked).toEqual([]);
    });
  });

  describe("the events of the appliance's own description (H-08)", () => {
    const eventIds = (port: FakePort): string[] =>
      [...port.objects.keys()].filter(id => id.includes(".events.") && port.objects.get(id)?.type === "state").sort();

    it("creates the described events under their documented names, not the catalog's, and asks once per run", async () => {
      const port = new AppPort();
      appliance(port, "HA-K", "Kuehl", { type: "FridgeFreezer", connected: false });
      // As the KG49NSBBF describes them (measured 2026-12-17): the newer names.
      port.fake.described = [
        "Refrigeration.Common.Event.Door.AlarmFreezer",
        "Refrigeration.Common.Event.Freezer.TemperatureAlarm",
        "Refrigeration.Common.Event.LowVoltageHint",
      ];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      await sync.syncAppliances();
      await flush();
      expect(port.fake.describedAsked).toEqual(["HA-K"]);
      // The catalog's third fridge-freezer event (door alarm refrigerator) is not in this description.
      expect(eventIds(port)).toEqual([
        "kuehl-k.events.doorAlarmFreezer",
        "kuehl-k.events.lowVoltageHint",
        "kuehl-k.events.temperatureAlarmFreezer",
      ]);
      expect(port.states.get("kuehl-k.events.temperatureAlarmFreezer")).toBe(false);
      expect(port.objects.get("kuehl-k.events.temperatureAlarmFreezer")?.common).toMatchObject({
        type: "boolean",
        role: "indicator.alarm",
        write: false,
      });
      expect(port.objects.get("kuehl-k.events.temperatureAlarmFreezer")?.native).toMatchObject({
        bshKey: "Refrigeration.FridgeFreezer.Event.TemperatureAlarmFreezer",
      });
    });

    it("creates nothing ahead without a description — no catalog — and asks again on the next pass", async () => {
      const port = new AppPort();
      appliance(port, "HA-K", "Kuehl", { type: "FridgeFreezer", connected: false });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      expect(eventIds(port)).toEqual([]);
      await sync.syncAppliances();
      await flush();
      expect(port.fake.describedAsked).toEqual(["HA-K", "HA-K"]);
    });

    it("puts an event under the newer name on the datapoint of its documented name", async () => {
      const port = new AppPort();
      appliance(port, "HA-K", "Kuehl", { type: "FridgeFreezer", connected: false });
      port.fake.described = ["Refrigeration.Common.Event.Freezer.TemperatureAlarm"];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      // The diagnostics report shows the name as the description has it.
      expect(sync.reportState("kuehl-k").describedEvents).toEqual([
        "Refrigeration.Common.Event.Freezer.TemperatureAlarm",
      ]);
      sync.handleStreamEvent({
        event: "EVENT",
        data: JSON.stringify({
          haId: "HA-K",
          items: [
            {
              key: "Refrigeration.Common.Event.Freezer.TemperatureAlarm",
              value: "BSH.Common.EnumType.EventPresentState.Present",
            },
          ],
        }),
        id: undefined,
      });
      await flush();
      expect(port.states.get("kuehl-k.events.temperatureAlarmFreezer")).toBe(true);
      expect(eventIds(port)).toEqual(["kuehl-k.events.temperatureAlarmFreezer"]);
    });

    const CAVITY = "Cooking.Oven.Event.Cavity";
    const send = async (sync: ApplianceSync, haId: string, value: string, ...keys: string[]): Promise<void> => {
      sync.handleStreamEvent({
        event: "EVENT",
        data: JSON.stringify({
          haId,
          items: keys.map(key => ({ key, value: `BSH.Common.EnumType.EventPresentState.${value}` })),
        }),
        id: undefined,
      });
      await flush();
    };

    it("creates an oven's first cavity events without its number, a second cavity's with it", async () => {
      const port = new AppPort();
      appliance(port, "HA-O", "Ofen", { type: "Oven", connected: false });
      port.fake.described = [
        `${CAVITY}.001.ProgramFinished`,
        `${CAVITY}.001.CloseDoor`,
        `${CAVITY}.002.ProgramFinished`,
      ];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      const all = [
        "ofen-o.events.cavity001CloseDoor",
        "ofen-o.events.cavity002ProgramFinished",
        "ofen-o.events.programFinished",
      ];
      expect(eventIds(port)).toEqual(all);
      const names = all.map(id => (port.objects.get(id)?.common?.name as { de: string }).de);
      expect(names).toEqual(["Garraum 1: Tür schließen", "Garraum 2: Programm beendet", "Programm beendet"]);
      // The name without a cavity is the first cavity's.
      await send(sync, "HA-O", "Present", "BSH.Common.Event.ProgramFinished");
      expect(all.map(id => port.states.get(id))).toEqual([false, false, true]);
      await send(sync, "HA-O", "Off", `${CAVITY}.001.ProgramFinished`);
      await send(sync, "HA-O", "Present", `${CAVITY}.002.ProgramFinished`);
      expect(all.map(id => port.states.get(id))).toEqual([false, true, false]);
      expect(eventIds(port)).toEqual(all);
    });

    it("has the event's one datapoint also when a message names the cavity before the description came", async () => {
      const port = new AppPort();
      appliance(port, "HA-O", "Ofen", { type: "Oven", connected: false });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      await send(sync, "HA-O", "Present", `${CAVITY}.001.ProgramFinished`);
      expect(eventIds(port)).toEqual(["ofen-o.events.programFinished"]);
      expect(port.states.get("ofen-o.events.programFinished")).toBe(true);
      // The description comes only now.
      port.fake.described = [`${CAVITY}.001.ProgramFinished`];
      await sync.syncAppliances();
      await flush();
      expect(eventIds(port)).toEqual(["ofen-o.events.programFinished"]);
      expect(port.states.get("ofen-o.events.programFinished")).toBe(true);
      await send(sync, "HA-O", "Off", "BSH.Common.Event.ProgramFinished");
      expect(port.states.get("ofen-o.events.programFinished")).toBe(false);
    });

    it("creates one datapoint when both names of an event come in the same message", async () => {
      const port = new AppPort();
      appliance(port, "HA-O", "Ofen", { type: "Oven", connected: false });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      await send(sync, "HA-O", "Present", `${CAVITY}.001.ForceFlushing`, "Cooking.Oven.Event.ForceFlushing");
      expect(eventIds(port)).toEqual(["ofen-o.events.forceFlushing"]);
      expect(port.states.get("ofen-o.events.forceFlushing")).toBe(true);
    });

    it("puts the hood's name of the carbon filter on the hob's datapoint, and leaves the hood its own", async () => {
      const HOOD = "Cooking.Common.Event.Hood.CarbonFilterMaxSaturationReached";
      const port = new AppPort();
      appliance(port, "HA-F", "Feld", { type: "Hob", connected: false });
      port.fake.described = ["Cooking.Hob.Event.CarbonFilterMaxSaturationReached"];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      await send(sync, "HA-F", "Present", HOOD);
      expect(eventIds(port)).toEqual(["feld-f.events.carbonFilterMaxSaturationReached"]);
      expect(port.states.get("feld-f.events.carbonFilterMaxSaturationReached")).toBe(true);

      const hood = new AppPort();
      appliance(hood, "HA-H", "Haube", { type: "Hood", connected: false });
      hood.fake.described = [HOOD];
      const hoodSync = new ApplianceSync(hood);
      await hoodSync.syncAppliances();
      await flush();
      await send(hoodSync, "HA-H", "Present", HOOD);
      expect(eventIds(hood)).toEqual(["haube-h.events.hoodCarbonFilterMaxSaturationReached"]);
      expect(hood.states.get("haube-h.events.hoodCarbonFilterMaxSaturationReached")).toBe(true);
    });

    it("puts the preheat message of a hob on its one datapoint, under either name (H-08)", async () => {
      const port = new FakePort();
      appliance(port, "HA-F", "Feld", { type: "Hob", connected: false });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      const preheat = (): string[] => [...port.objects.keys()].filter(id => /preheat/i.test(id));
      expect(preheat()).toEqual(["feld-f.events.preheatFinished"]);
      for (const key of ["Cooking.Common.Event.PreheatFinished", "Cooking.Oven.Event.PreheatFinished"]) {
        await send(sync, "HA-F", "Present", key);
        expect(port.states.get("feld-f.events.preheatFinished"), key).toBe(true);
        await send(sync, "HA-F", "Off", key);
        expect(port.states.get("feld-f.events.preheatFinished"), key).toBe(false);
      }
      expect(preheat()).toEqual(["feld-f.events.preheatFinished"]);
    });

    it("puts a message that names the first cavity on the catalogue's event without it (H-08)", async () => {
      const port = new FakePort();
      appliance(port, "HA-O", "Ofen", { type: "Oven", connected: false });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      const before = [...port.objects.keys()].sort();
      expect(before).toContain("ofen-o.events.forceFlushing");
      await send(sync, "HA-O", "Present", `${CAVITY}.001.ForceFlushing`);
      expect(port.states.get("ofen-o.events.forceFlushing")).toBe(true);
      expect([...port.objects.keys()].sort()).toEqual(before);
    });

    /**
     * An appliance as an older version left it.
     *
     * @param type the appliance type
     * @param events datapoint id → its key, value and the moment it was written
     * @returns the port, and a room and an alias on the first of the events
     */
    const olderTree = (type: string, events: Record<string, { key: string; val: boolean; ts: number }>): AppPort => {
      const port = new AppPort();
      port.primeDevices = {
        [`${NS}.ofen-o`]: {
          _id: "",
          type: "device",
          common: { name: "Ofen" },
          native: { haId: "HA-O", type, idScheme: 2 },
        } as unknown as ioBroker.Object,
      };
      port.primeStates = {};
      for (const [id, { key, val, ts }] of Object.entries(events)) {
        port.primeStates[`${NS}.ofen-o.events.${id}`] = {
          type: "state",
          common: {
            name: "Old",
            type: "boolean",
            role: "indicator",
            read: true,
            write: false,
            custom: { "influxdb.0": { enabled: true, aliasId: id } },
          },
          native: { bshKey: key },
        } as unknown as ioBroker.Object;
        port.states.set(`ofen-o.events.${id}`, val);
        port.stateMeta.set(`ofen-o.events.${id}`, { ts, lc: ts });
      }
      for (const [fullId, obj] of Object.entries({ ...port.primeDevices, ...port.primeStates })) {
        port.objects.set(fullId.slice(`${NS}.`.length), obj);
      }
      const first = Object.keys(port.primeStates)[0];
      port.foreign.set("enum.rooms.kitchen", {
        type: "enum",
        common: { name: "Kitchen", members: [first] },
        native: {},
      } as unknown as ioBroker.Object);
      port.foreign.set("alias.0.done", {
        type: "state",
        common: { name: "Done", alias: { id: first } },
        native: {},
      } as unknown as ioBroker.Object);
      return port;
    };
    const hangsOn = (port: AppPort): unknown[] => [
      (port.foreign.get("enum.rooms.kitchen")?.common as { members: string[] }).members,
      (port.foreign.get("alias.0.done")?.common as { alias: unknown }).alias,
    ];

    it("moves a first cavity's event an older version made to the name without the cavity, with all that hangs on it", async () => {
      const port = olderTree("Oven", {
        cavity001ProgramFinished: { key: `${CAVITY}.001.ProgramFinished`, val: true, ts: 2000 },
        cavity001CloseDoor: { key: `${CAVITY}.001.CloseDoor`, val: true, ts: 2000 },
        cavity002ProgramFinished: { key: `${CAVITY}.002.ProgramFinished`, val: true, ts: 2000 },
      });

      await new ApplianceSync(port).migrateRenamedStates();

      expect(eventIds(port)).toEqual([
        "ofen-o.events.cavity001CloseDoor",
        "ofen-o.events.cavity002ProgramFinished",
        "ofen-o.events.programFinished",
      ]);
      const moved = port.objects.get("ofen-o.events.programFinished");
      expect((moved?.common?.name as { de: string }).de).toBe("Programm beendet");
      expect((moved?.native as { bshKey?: unknown }).bshKey).toBe("BSH.Common.Event.ProgramFinished");
      expect(moved?.common?.custom?.["influxdb.0"]).toMatchObject({ enabled: true });
      expect(port.states.get("ofen-o.events.programFinished")).toBe(true);
      expect(port.stateMeta.get("ofen-o.events.programFinished")).toMatchObject({ ts: 2000 });
      const stays = `${NS}.ofen-o.events.programFinished`;
      expect(hangsOn(port)).toEqual([[stays], { id: stays }]);
    });

    it.each([
      ["the newer value of the one that goes", 2000, true],
      ["its own newer value", 500, false],
    ])(
      "joins two datapoints an older version made for one event, with room, alias and %s",
      async (_what, ts, value) => {
        const port = olderTree("Oven", {
          cavity001ProgramFinished: { key: `${CAVITY}.001.ProgramFinished`, val: true, ts },
          cavity002ProgramFinished: { key: `${CAVITY}.002.ProgramFinished`, val: false, ts },
          programFinished: { key: "BSH.Common.Event.ProgramFinished", val: false, ts: 1000 },
        });

        await new ApplianceSync(port).migrateRenamedStates();

        expect(eventIds(port)).toEqual(["ofen-o.events.cavity002ProgramFinished", "ofen-o.events.programFinished"]);
        expect(port.states.get("ofen-o.events.programFinished")).toBe(value);
        const stays = `${NS}.ofen-o.events.programFinished`;
        expect(hangsOn(port)).toEqual([[stays], { id: stays }]);
      },
    );

    it("leaves the value of a datapoint alone whose old copy only stood in another place", async () => {
      const port = olderTree("Oven", {});
      const at = (id: string, val: boolean, ts: number): void => {
        const obj = {
          type: "state",
          common: { name: "Old", type: "boolean", role: "indicator", read: true, write: false },
          native: { bshKey: "BSH.Common.Status.LocalControlActive" },
        } as unknown as ioBroker.Object;
        port.primeStates[`${NS}.${id}`] = obj;
        port.objects.set(id, obj);
        port.states.set(id, val);
        port.stateMeta.set(id, { ts, lc: ts });
      };
      at("ofen-o.misc.localControlActive", true, 2000);
      at("ofen-o.status.localControlActive", false, 1000);

      await new ApplianceSync(port).migrateRenamedStates();

      expect(port.objects.has("ofen-o.misc.localControlActive")).toBe(false);
      expect(port.states.get("ofen-o.status.localControlActive")).toBe(false);
    });

    it("moves the carbon filter a hob had under the hood's name to the hob's, and leaves a hood its own", async () => {
      const events = {
        hoodCarbonFilterMaxSaturationReached: {
          key: "Cooking.Common.Event.Hood.CarbonFilterMaxSaturationReached",
          val: true,
          ts: 2000,
        },
      };
      const hob = olderTree("Hob", events);
      await new ApplianceSync(hob).migrateRenamedStates();
      expect(eventIds(hob)).toEqual(["ofen-o.events.carbonFilterMaxSaturationReached"]);
      expect(hob.states.get("ofen-o.events.carbonFilterMaxSaturationReached")).toBe(true);
      const hood = olderTree("Hood", events);
      await new ApplianceSync(hood).migrateRenamedStates();
      expect(eventIds(hood)).toEqual(["ofen-o.events.hoodCarbonFilterMaxSaturationReached"]);
    });

    it("settles a missed end of an event under its second name on the one datapoint", async () => {
      const port = new AppPort();
      appliance(port, "HA-O", "Ofen", { type: "Oven", connected: false });
      port.fake.described = [`${CAVITY}.001.ProgramFinished`];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      await send(sync, "HA-O", "Present", `${CAVITY}.001.ProgramFinished`);
      expect(port.states.get("ofen-o.events.programFinished")).toBe(true);
      port.fake.messages = [
        { haId: "HA-O", key: `${CAVITY}.001.ProgramFinished`, at: Date.now() + 60_000, standing: false },
      ] as ServiceNotification[];
      await sync.syncAppliances();
      await flush();
      await flush();
      expect(port.states.get("ofen-o.events.programFinished")).toBe(false);
    });
  });

  describe("the camera (plan Baustein 7, krobi 2026-12-17 11:00/11:03)", () => {
    // The positions here (Cavity001, DoorLeft, Inside) are chosen test values: no real `position` of a media answer is
    // known — the app only passes the value through, and the foreign oven project shows it raw (2026-12-21).
    const OVEN_CAMERA = "BSH.Common.Status.Camera.001.State";
    const SNAPSHOT = "BSH.Common.Command.Camera.001.TakeSnapshot";
    const cameraIds = (port: FakePort): string[] =>
      [...port.objects.keys()].filter(id => id.includes(".camera.") && port.objects.get(id)?.type === "state").sort();

    it("gives an oven whose description lists a camera the button, and a picture its file and time on a press", async () => {
      const port = new AppPort();
      appliance(port, "HA-O", "Ofen", { type: "Oven", connected: false });
      port.fake.described = [];
      port.fake.describedKeys = [OVEN_CAMERA];
      port.fake.pictureLists = [
        [
          { identifier: "old", timestamp: 1000, position: "Cavity001" },
          { identifier: "new", timestamp: 2000, position: "Cavity001" },
        ],
      ];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      // Nothing before a picture came: only the button.
      expect(cameraIds(port)).toEqual(["ofen-o.camera.fetchPicture"]);
      expect(port.fake.picturesAsked).toEqual([]);
      // The diagnostics report asks the picture list by what stands here.
      expect(sync.reportAppliances()).toEqual([
        { id: "ofen-o", haId: "HA-O", name: "Ofen", reachable: false, type: "Oven", camera: "oven" },
      ]);
      await sync.handleWrite(`${NS}.ofen-o.camera.fetchPicture`, true);
      expect(port.fake.picturesAsked).toEqual([{ haId: "HA-O", type: "Oven", kind: "oven" }]);
      expect(port.fake.pictureAsked).toEqual(["new"]);
      expect(port.files.get("ofen-o/camera/cavity001.jpg")).toBe("jpeg new");
      expect(port.states.get("ofen-o.camera.cavity001PictureTime")).toBe(2000);
      expect(port.objects.get("ofen-o.camera.cavity001PictureTime")?.common).toMatchObject({
        type: "number",
        role: "date",
        write: false,
      });
      // A point in time carries no unit — "ms" would make it a duration (Werkbank lead 2026-12-21 20:56: no number
      // with role date* in the fleet has one; stateroles.md: `date` is epoch seconds * 1000).
      expect(port.objects.get("ofen-o.camera.cavity001PictureTime")?.common).not.toHaveProperty("unit");
      expect(port.states.get("ofen-o.camera.fetchPicture")).toBe(false);
      // The same picture is not loaded again.
      await sync.handleWrite(`${NS}.ofen-o.camera.fetchPicture`, true);
      expect(port.fake.pictureAsked).toEqual(["new"]);
    });

    it("leaves the press unconfirmed while the account does not answer, and confirms an answer without a picture", async () => {
      const port = new AppPort();
      appliance(port, "HA-O", "Ofen", { type: "Oven", connected: false });
      port.fake.described = [];
      port.fake.describedKeys = [OVEN_CAMERA];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      // A command is confirmed only by its counterpart (fleet rule, krobi 2026-10-07): no list, no confirmation.
      port.fake.pictureLists = [undefined];
      port.states.set("ofen-o.camera.fetchPicture", true);
      await sync.handleWrite(`${NS}.ofen-o.camera.fetchPicture`, true);
      expect(port.fake.picturesAsked).toHaveLength(1);
      expect(port.states.get("ofen-o.camera.fetchPicture")).toBe(true);
      // The account answered with no picture: the press is answered.
      port.fake.pictureLists = [[]];
      await sync.handleWrite(`${NS}.ofen-o.camera.fetchPicture`, true);
      expect(port.states.get("ofen-o.camera.fetchPicture")).toBe(false);
      expect(cameraIds(port)).toEqual(["ofen-o.camera.fetchPicture"]);
    });

    it("creates nothing for an appliance whose description lists no camera, nor for a camera on a type the app does not ask", async () => {
      const port = new AppPort();
      appliance(port, "HA-O", "Ofen", { type: "Oven", connected: false });
      appliance(port, "HA-D", "Spueler", { type: "Dishwasher", connected: false });
      port.fake.described = [];
      port.fake.describedKeys = ["BSH.Common.Status.OperationState", "Refrigeration.Common.StatusList.CameraList"];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      expect(cameraIds(port)).toEqual([]);
      expect([...port.objects.keys()].some(id => id.endsWith(".camera"))).toBe(false);
    });

    it("reads the pictures after an accepted snapshot, again while none is newer, and stops once one is", async () => {
      const port = new AppPort();
      appliance(port, "HA-O", "Ofen", {
        type: "Oven",
        status: [],
        settings: [],
        available: [],
        commands: [{ key: SNAPSHOT, name: "Take snapshot" }],
      });
      port.fake.described = [];
      port.fake.describedKeys = [OVEN_CAMERA];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      const button = [...port.objects.entries()].find(
        ([, o]) => (o.native as { bshKey?: string })?.bshKey === SNAPSHOT,
      );
      expect(button).toBeDefined();
      port.fake.pictureLists = [
        [{ identifier: "before", timestamp: 1, position: "Cavity001" }],
        [{ identifier: "after", timestamp: Date.now() + 60_000, position: "Cavity001" }],
      ];
      await sync.handleWrite(`${NS}.${button![0]}`, true);
      expect(port.fake.picturesAsked).toEqual([]);
      expect(port.pendingTimers().map(t => t.ms)).toContain(10_000);
      port.fire();
      await flush();
      expect(port.fake.picturesAsked).toHaveLength(1);
      // The picture listed is older than the snapshot: read again later.
      expect(port.pendingTimers().map(t => t.ms)).toContain(20_000);
      port.fire();
      await flush();
      expect(port.fake.picturesAsked).toHaveLength(2);
      expect(port.files.get("ofen-o/camera/cavity001.jpg")).toBe("jpeg after");
      expect(port.pendingTimers().filter(t => t.ms === 40_000)).toEqual([]);
    });

    it("reads a cooling appliance's gallery only on a press, never when it reports an upload — one file per camera", async () => {
      const port = new AppPort();
      appliance(port, "HA-K", "Kuehl", { type: "FridgeFreezer", connected: false });
      port.fake.described = [];
      port.fake.describedKeys = ["Refrigeration.Common.StatusList.CameraList"];
      port.fake.pictureLists = [
        [
          { identifier: "door", timestamp: 5000, position: "DoorLeft" },
          { identifier: "inside", timestamp: 6000, position: "Inside" },
        ],
      ];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      sync.handleStreamEvent({
        event: "STATUS",
        data: JSON.stringify({
          haId: "HA-K",
          items: [
            {
              key: "Refrigeration.Common.Status.ImageUploadStatus",
              value: "Refrigeration.Common.EnumType.ImageUploadStatus.Successful",
            },
          ],
        }),
        id: undefined,
      });
      await flush();
      await flush();
      // krobi 2026-12-17 11:00 on "only on a press of the button and never on a cycle", in English: "2 of course in".
      expect(port.fake.picturesAsked).toEqual([]);
      await sync.handleWrite(`${NS}.kuehl-k.camera.fetchPicture`, true);
      expect(port.fake.picturesAsked).toEqual([{ haId: "HA-K", type: "FridgeFreezer", kind: "cooling" }]);
      expect(port.files.get("kuehl-k/camera/doorLeft.jpg")).toBe("jpeg door");
      expect(port.files.get("kuehl-k/camera/inside.jpg")).toBe("jpeg inside");
      expect(port.states.get("kuehl-k.camera.doorLeftPictureTime")).toBe(5000);
      expect(port.states.get("kuehl-k.camera.insidePictureTime")).toBe(6000);
    });

    /** An oven with a camera that takes a snapshot on a command, read once. */
    async function snapshotOven(): Promise<{ port: AppPort; sync: ApplianceSync; button: string }> {
      const port = new AppPort();
      appliance(port, "HA-O", "Ofen", {
        type: "Oven",
        status: [],
        settings: [],
        available: [],
        commands: [{ key: SNAPSHOT, name: "Take snapshot" }],
      });
      port.fake.described = [];
      port.fake.describedKeys = [OVEN_CAMERA];
      port.fake.pictureLists = [[{ identifier: "p", timestamp: 1, position: "Cavity001" }]];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      const button = [...port.objects].find(([, o]) => (o.native as { bshKey?: string })?.bshKey === SNAPSHOT)?.[0];
      return { port, sync, button: `${NS}.${button}` };
    }

    it("gives up after the third read when no newer picture comes", async () => {
      const { port, sync, button } = await snapshotOven();
      await sync.handleWrite(button, true);
      const waits: number[] = [];
      for (let i = 0; i < 5; i++) {
        waits.push(...port.pendingTimers().map(t => t.ms));
        port.fire();
        await flush();
      }
      expect(waits).toEqual([10_000, 20_000, 40_000]);
      expect(port.fake.picturesAsked).toHaveLength(3);
    });

    it("waits once after two snapshots, and not at all once the appliance left or the adapter stopped", async () => {
      for (const end of ["DEPAIRED", "stop"]) {
        const { port, sync, button } = await snapshotOven();
        await sync.handleWrite(button, true);
        await sync.handleWrite(button, true);
        expect(port.pendingTimers()).toHaveLength(1);
        if (end === "stop") {
          sync.stop();
        } else {
          sync.handleStreamEvent({ event: end, data: JSON.stringify({ haId: "HA-O" }), id: undefined });
          await flush();
        }
        expect(port.pendingTimers()).toEqual([]);
      }
    });

    it("asks once while a list is on its way, and confirms no press the stop overtook", async () => {
      const { port, sync } = await snapshotOven();
      const press = "ofen-o.camera.fetchPicture";
      let answer: (list: MediaItem[]) => void = () => undefined;
      let asked = 0;
      port.fake.pictures = () => {
        asked++;
        return new Promise(resolve => {
          answer = resolve;
        });
      };
      port.userWrite(press, true);
      const first = sync.handleWrite(`${NS}.${press}`, true);
      const second = sync.handleWrite(`${NS}.${press}`, true);
      await flush();
      expect(asked).toBe(1);
      sync.stop();
      answer([{ identifier: "p", timestamp: 1, position: "Cavity001" }]);
      await Promise.all([first, second]);
      expect(port.states.get(press)).toBe(true);
      expect(port.files.size).toBe(0);
    });

    it("loads the picture again for an appliance that is paired again", async () => {
      const { port, sync } = await snapshotOven();
      const press = `${NS}.ofen-o.camera.fetchPicture`;
      await sync.handleWrite(press, true);
      for (const event of ["DEPAIRED", "PAIRED"]) {
        sync.handleStreamEvent({ event, data: JSON.stringify({ haId: "HA-O" }), id: undefined });
        await flush();
        await flush();
      }
      expect(port.files.size).toBe(0);
      await sync.handleWrite(press, true);
      expect(port.fake.pictureAsked).toEqual(["p", "p"]);
      expect(port.files.get("ofen-o/camera/cavity001.jpg")).toBe("jpeg p");
      expect(port.states.get("ofen-o.camera.cavity001PictureTime")).toBe(1);
    });

    it("removes the pictures with an appliance that left the account", async () => {
      const port = new AppPort();
      appliance(port, "HA-O", "Ofen", { type: "Oven", connected: false });
      port.fake.described = [];
      port.fake.describedKeys = [OVEN_CAMERA];
      port.fake.pictureLists = [[{ identifier: "p", timestamp: 1, position: "Cavity001" }]];
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await flush();
      await sync.handleWrite(`${NS}.ofen-o.camera.fetchPicture`, true);
      expect(port.files.size).toBe(1);
      sync.handleStreamEvent({ event: "DEPAIRED", data: JSON.stringify({ haId: "HA-O" }), id: undefined });
      await flush();
      await flush();
      expect(port.files.size).toBe(0);
    });
  });
});

describe("ApplianceSync: numbered parts have a folder of their own (H-15)", () => {
  const ZONE = "Cooking.Hob.Status.Zone.500";
  const FAV = "BSH.Common.Setting.Favorite.001";
  const run = (state: string): { key: string; value: string } => ({
    key: `${ZONE}.OperationState`,
    value: `BSH.Common.EnumType.OperationState.${state}`,
  });
  const de = (port: FakePort, id: string): unknown => (port.objects.get(id)?.common?.name as { de?: string })?.de;

  /**
   * What a start finds: every object the last run wrote.
   *
   * @param port the port
   */
  function restart(port: FakePort): void {
    const of = (type: string): Record<string, ioBroker.Object> =>
      Object.fromEntries(
        [...port.objects].filter(([, o]) => o.type === type).map(([id, o]) => [`${NS}.${id}`, o as ioBroker.Object]),
      );
    port.primeDevices = of("device");
    port.primeChannels = of("channel");
    port.primeStates = of("state");
  }

  /**
   * A dishwasher with one favourite.
   *
   * @param port the port
   * @param label the favourite's name
   */
  function favourite(port: FakePort, label: string): void {
    appliance(port, "HA-1", "Spueler", {
      type: "Dishwasher",
      status: [],
      settings: [
        { key: `${FAV}.Name`, value: label, constraints: { access: "readWrite" } },
        {
          key: `${FAV}.Functionality`,
          value: "BSH.Common.EnumType.Favorite.Functionality.Program",
          constraints: {
            access: "readWrite",
            allowedvalues: [
              "BSH.Common.EnumType.Favorite.Functionality.Off",
              "BSH.Common.EnumType.Favorite.Functionality.Program",
            ],
          },
        },
      ],
      available: [],
    });
  }

  it("gives no two datapoints of a hob with two zones one name, in any language", async () => {
    const port = new FakePort();
    const shared = [
      ["OperationState", "BSH.Common.EnumType.OperationState.Run"],
      ["ActiveProgram", "Cooking.Hob.Program.PowerLevelMode"],
      ["SelectedProgram", "Cooking.Hob.Program.PowerLevelMode"],
      ["BaseProgram", "Cooking.Hob.Program.PowerLevelMode"],
      ["ProgramName", "Soup"],
      ["Duration", 600],
      ["ElapsedProgramTime", 180],
      ["ElapsedProgramTime.AutoCounting", true],
      ["RemainingProgramTime", 420],
      ["RemainingProgramTime.AutoCounting", true],
      ["ProgramProgress", 40],
    ];
    const own = [
      ["State", "Cooking.Hob.EnumType.ZoneState.Active"],
      ["PowerLevel", "Cooking.Hob.EnumType.PowerLevel.70"],
      ["FryingSensorLevel", "Cooking.Hob.EnumType.FryingSensorLevel.Off"],
      ["CookingSensorLevel", "Cooking.Hob.EnumType.CookingSensorLevel.Off"],
      ["CurrentTemperature", 80],
      ["HeatupProgress", 10],
      ["Type", "Cooking.Hob.EnumType.ZoneType.Cooking"],
    ];
    appliance(port, "HA-1", "Hob", {
      type: "Hob",
      status: [
        { key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Run" },
        ...["100", "500"].flatMap(n => [
          ...[...shared, ...own].map(([field, value]) => ({ key: `Cooking.Hob.Status.Zone.${n}.${field}`, value })),
          // two zones of the same position: the number tells their values apart
          { key: `Cooking.Hob.Status.Zone.${n}.ZoneSelector`, value: "Cooking.Hob.EnumType.ZoneSelector.Center" },
        ]),
      ],
      settings: [{ key: "BSH.Common.Setting.AlarmClock", value: 0 }],
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    await notify(
      sync,
      shared.slice(3).map(([field, value]) => ({ key: `BSH.Common.Option.${field}`, value })),
    );
    expect([...port.objects.keys()].filter(id => id.startsWith("hob-1.zones.500."))).toHaveLength(18);
    expect(de(port, "hob-1.zones.500")).toBe("Kochzone Mitte");
    expect(de(port, "hob-1.zones.500.powerLevel")).toBe("Kochzone 500: Leistungsstufe");
    expect(de(port, "hob-1.zones.100.operationState")).toBe("Kochzone 100: Betriebszustand");
    expect(de(port, "hob-1.status.operationState")).toBe("Betriebszustand");
    expect(sharedNames(port, "hob-1")).toEqual([]);
    expect(unexplainedPartValues(port, "hob-1")).toEqual([]);
  });

  it("gives no two datapoints of an oven with a second cavity, a door light and a camera one name", async () => {
    const port = new FakePort();
    const status = ["001", "002"].flatMap(n => [
      ...["CurrentTemperature", "CurrentTemperatureFahrenheit", "ElapsedProgramTime", "SetpointTemperature"].map(
        field => ({ key: `Cooking.Oven.Status.Cavity.${n}.${field}`, value: 80 }),
      ),
      { key: `Cooking.Oven.Status.Cavity.${n}.DoorState`, value: "BSH.Common.EnumType.DoorState.Closed" },
      { key: `Cooking.Oven.Status.Cavity.${n}.OperationState`, value: "BSH.Common.EnumType.OperationState.Run" },
      // the server's own reading of the same value is no second door state
      { key: `Cooking.Oven.Status.Server.Cavity.${n}.DoorState`, value: "BSH.Common.EnumType.DoorState.Closed" },
      { key: `Cooking.Oven.Status.Server.Cavity.${n}.OperationState`, value: "BSH.Common.EnumType.OperationState.Run" },
      { key: `BSH.Common.Status.Camera.${n}.State`, value: "BSH.Common.EnumType.Camera.State.Available" },
    ]);
    appliance(port, "HA-1", "Oven", {
      type: "Oven",
      status: [{ key: "BSH.Common.Status.DoorState", value: "BSH.Common.EnumType.DoorState.Closed" }, ...status],
      settings: ["001", "002"].flatMap(n => [
        { key: `Cooking.Oven.Setting.Light.Cavity.${n}.Power`, value: true },
        { key: `Cooking.Oven.Setting.Light.CavityDoor.${n}.Power`, value: true },
        { key: `Cooking.Oven.Setting.Cavity.${n}.AlarmClock`, value: 0 },
      ]),
    });
    await new ApplianceSync(port).syncAppliances();
    expect(de(port, "oven-1.cavityDoors")).toBe("Garraumtüren");
    expect(de(port, "oven-1.cavityDoors.001")).toBe("Garraumtür 1");
    expect(de(port, "oven-1.camera")).toBe("Kamera");
    expect(de(port, "oven-1.camera.001")).toBe("Kamera 1");
    expect(port.states.get("oven-1.camera.001.state")).toBe("available");
    expect(de(port, "oven-1.cavities.002.currentTemperature")).toMatch(/^Garraum 2: /);
    expect(sharedNames(port, "oven-1")).toEqual([]);
    expect(unexplainedPartValues(port, "oven-1")).toEqual([]);
  });

  it("names the folder of a favourite group, a preset and a scheduled task, with the user's name where it has one", async () => {
    const port = new FakePort();
    port.language = "de";
    const TASK = "BSH.Common.Setting.ScheduledTask";
    appliance(port, "HA-1", "Robot", {
      type: "CleaningRobot",
      settings: [
        { key: "BSH.Common.Setting.Favorite.Group.001.Name", value: "Morning" },
        { key: "BSH.Common.Setting.Favorite.Group.002.Used", value: false },
        { key: `${TASK}.001.Enabled`, value: true },
        { key: `${TASK}.001.ScheduledStartTime`, value: 28800 },
        { key: "Refrigeration.Common.Setting.Preset.003.TemperatureCelsius", value: 2 },
        { key: "Refrigeration.Common.Setting.Preset.003.TemperatureFahrenheit", value: 36 },
        { key: "Refrigeration.Common.Setting.Preset.003.Name", value: "Fish" },
        { key: `${TASK}.001.Name`, value: "" },
        { key: `${TASK}.001.Program`, value: '{"length":1,"list":[{"program":8200,"options":[]}]}' },
        {
          key: `${TASK}.001.ScheduledWeekDays`,
          value: ["BSH.Common.EnumType.Weekdays.Monday", "BSH.Common.EnumType.Weekdays.Friday"],
          constraints: { access: "readWrite" },
        },
        {
          key: `${TASK}.002.Program`,
          value: [{ key: "ConsumerProducts.CleaningRobot.Program.Cleaning.CleanAll", options: [] }],
        },
        { key: `${TASK}.002.ScheduledWeekDays`, value: '{"length":1,"list":["BSH.Common.EnumType.Weekdays.Sunday"]}' },
        { key: `${TASK}.003.Program`, value: '{"unknown":"form"}' },
      ],
    });
    await new ApplianceSync(port).syncAppliances();
    expect(de(port, "robot-1.favoriteGroups")).toBe("Favoritengruppen");
    expect(port.objects.get("robot-1.favoriteGroups.001")?.common?.name).toBe("Morning");
    expect(port.objects.get("robot-1.favoriteGroups.001")?.native).toEqual({ favoriteGroup: "001" });
    expect(port.states.get("robot-1.favoriteGroups.001.name")).toBe("Morning");
    expect(de(port, "robot-1.favoriteGroups.002")).toBe("Favoritengruppe 2");
    expect([...port.objects.keys()].filter(id => /\.(groups|favorites)\b/.test(id))).toEqual([]);
    expect(port.objects.get("robot-1.presets.003")?.common?.name).toBe("Fish");
    expect(de(port, "robot-1.scheduledTasks")).toBe("Geplante Aufgaben");
    expect(de(port, "robot-1.scheduledTasks.001")).toBe("Geplante Aufgabe 1");
    // the program and the days are read, never shown as the block they come in
    expect(port.states.get("robot-1.scheduledTasks.001.program")).toBe("program8200");
    expect(port.states.get("robot-1.scheduledTasks.002.program")).toBe("cleanall");
    expect(port.states.get("robot-1.scheduledTasks.003.program")).toBeUndefined();
    expect(de(port, "robot-1.scheduledTasks.001.program")).toBe("Geplante Aufgabe 1: Programm");
    expect((port.objects.get("robot-1.scheduledTasks.001.program")?.common?.desc as Record<string, string>).de).toMatch(
      /geplante Aufgabe/,
    );
    expect(de(port, "robot-1.scheduledTasks.001.scheduledWeekDays")).toBe("Geplante Aufgabe 1: Wochentage");
    expect(port.states.get("robot-1.scheduledTasks.001.scheduledWeekDays")).toBe("Montag, Freitag");
    expect(port.states.get("robot-1.scheduledTasks.002.scheduledWeekDays")).toBe("Sonntag");
    expect(
      (port.objects.get("robot-1.scheduledTasks.001.scheduledWeekDays")?.common as ioBroker.StateCommon).write,
    ).toBe(false);
    expect(sharedNames(port, "robot-1")).toEqual([]);
    expect(unexplainedPartValues(port, "robot-1")).toEqual([]);
  });

  it("brings the name with the number to a zone and a favourite that stand already", async () => {
    const port = new FakePort();
    favourite(port, "Gläser");
    await new ApplianceSync(port).syncAppliances();
    const id = "spueler-1.favorites.001.action";
    const stored = port.objects.get(id) as { common: { name: unknown } };
    stored.common.name = { de: "Aktion beim Drücken", en: "Action on press" };
    restart(port);
    const again = new ApplianceSync(port);
    await again.primeFromObjects();
    expect(de(port, id)).toBe("Favorit 1: Aktion beim Drücken");
    // and once only
    port.extendCalls.length = 0;
    restart(port);
    await new ApplianceSync(port).primeFromObjects();
    expect(port.extendCalls.filter(call => call.startsWith("spueler-1.favorites"))).toEqual([]);
  });

  it("creates the channel, the folder with number and position, and names it by the position", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Hob", {
      type: "Hob",
      status: [
        { key: `${ZONE}.State`, value: "Cooking.Hob.EnumType.ZoneState.Active" },
        { key: `${ZONE}.ZoneSelector`, value: "Cooking.Hob.EnumType.ZoneSelector.Center" },
        { key: `${ZONE}.Shape`, value: "Cooking.Hob.EnumType.Shape.Round" },
        { key: "Cooking.Hob.Status.Zone.120.State", value: "Cooking.Hob.EnumType.ZoneState.Off" },
      ],
    });
    await new ApplianceSync(port).syncAppliances();
    expect(port.objects.get("hob-1.zones")).toMatchObject({ type: "channel", native: {} });
    expect(de(port, "hob-1.zones")).toBe("Kochzonen");
    expect(port.objects.get("hob-1.zones.500")).toMatchObject({
      type: "channel",
      native: { zone: "500", zoneSelector: "Cooking.Hob.EnumType.ZoneSelector.Center" },
    });
    expect(de(port, "hob-1.zones.500")).toBe("Kochzone Mitte");
    expect(de(port, "hob-1.zones.120")).toBe("Kochzone 120");
    expect(port.objects.get("hob-1.zones.120")?.native).toEqual({ zone: "120" });
    expect([...port.objects.keys()].filter(id => id.startsWith("hob-1.zones.500."))).toEqual(["hob-1.zones.500.state"]);
    expect(port.states.get("hob-1.zones.500.state")).toBe("active");
    // the parent is written before its child, and each once more at most: for the position that came after
    const written = port.extendCalls.filter(id => /^hob-1\.zones(\.500)?$/.test(id));
    expect(written).toEqual(["hob-1.zones", "hob-1.zones.500", "hob-1.zones.500"]);
  });

  it("creates no folder for a position alone, but remembers it", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Hob", {
      type: "Hob",
      status: [{ key: `${ZONE}.ZoneSelector`, value: "Cooking.Hob.EnumType.ZoneSelector.FrontLeft" }],
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    expect([...port.objects.keys()].filter(id => id.includes("zones"))).toEqual([]);
    await notify(sync, [{ key: `${ZONE}.State`, value: "Cooking.Hob.EnumType.ZoneState.Off" }]);
    expect(de(port, "hob-1.zones.500")).toBe("Kochzone vorne links");
  });

  it("takes a position that arrives while the folder is being written", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Hob", { type: "Hob", status: [] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const write = port.extendObject.bind(port);
    let first = true;
    port.extendObject = async (id, obj) => {
      await write(id, obj);
      if (id === "hob-1.zones.500" && first) {
        first = false;
        await notify(sync, [{ key: `${ZONE}.ZoneSelector`, value: "Cooking.Hob.EnumType.ZoneSelector.Center" }]);
      }
    };
    await notify(sync, [{ key: `${ZONE}.State`, value: "Cooking.Hob.EnumType.ZoneState.Off" }]);
    await flush();
    await flush();
    expect(de(port, "hob-1.zones.500")).toBe("Kochzone Mitte");
  });

  it("names a favourite by its label and by its number without one", async () => {
    const port = new FakePort();
    favourite(port, "");
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    expect(port.objects.get("spueler-1.favorites.001")).toMatchObject({ type: "channel", native: { favorite: "001" } });
    expect(de(port, "spueler-1.favorites.001")).toBe("Favorit 1");
    await notify(sync, [{ key: `${FAV}.Name`, value: "Gläser" }]);
    expect(port.objects.get("spueler-1.favorites.001")?.common?.name).toBe("Gläser");
    await notify(sync, [{ key: `${FAV}.Functionality`, value: "BSH.Common.EnumType.Favorite.Functionality.Off" }]);
    expect(port.objects.get("spueler-1.favorites.001")?.common?.name).toBe("Gläser");
    await notify(sync, [{ key: `${FAV}.Name`, value: "" }]);
    expect(de(port, "spueler-1.favorites.001")).toBe("Favorit 1");
  });

  it("keeps both names over a restart: the label as it stands, the position from the folder's own note", async () => {
    const port = new FakePort();
    seed(port, {
      [`${NS}.hob-1`]: { type: "device", common: { name: "Hob" }, native: { haId: "HA-1", type: "Hob" } },
      [`${NS}.hob-1.zones`]: { type: "channel", common: { name: "zones" }, native: {} },
      [`${NS}.hob-1.zones.500`]: {
        type: "channel",
        common: { name: "500" },
        native: { zone: "500", zoneSelector: "Cooking.Hob.EnumType.ZoneSelector.RearRight" },
      },
      [`${NS}.hob-1.favorites`]: { type: "channel", common: { name: "favorites" }, native: {} },
      [`${NS}.hob-1.favorites.001`]: {
        type: "channel",
        common: { name: "Milchreis" },
        native: { favorite: "001" },
      },
    });
    await new ApplianceSync(port).primeFromObjects();
    expect(de(port, "hob-1.zones.500")).toBe("Kochzone hinten rechts");
    expect(port.objects.get("hob-1.favorites.001")?.common?.name).toBe("Milchreis");
  });

  it("writes a favourite's name and action like every setting", async () => {
    const port = new FakePort();
    favourite(port, "");
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    port.userWrite("spueler-1.favorites.001.name", "Töpfe");
    await sync.handleWrite(`${NS}.spueler-1.favorites.001.name`, "Töpfe");
    port.userWrite("spueler-1.favorites.001.action", "off");
    await sync.handleWrite(`${NS}.spueler-1.favorites.001.action`, "off");
    expect(port.writes.map(w => [w.path, w.body])).toEqual([
      [`/api/homeappliances/HA-1/settings/${FAV}.Name`, { key: `${FAV}.Name`, value: "Töpfe" }],
      [
        `/api/homeappliances/HA-1/settings/${FAV}.Functionality`,
        { key: `${FAV}.Functionality`, value: "BSH.Common.EnumType.Favorite.Functionality.Off" },
      ],
    ]);
  });

  it("lets a favourite be written only once its own definition says so", async () => {
    const port = new FakePort();
    favourite(port, "");
    port.getResponses.delete(`/api/homeappliances/HA-1/settings/${encodeURIComponent(`${FAV}.Name`)}`);
    const list = port.getResponses.get("/api/homeappliances/HA-1/settings") as { settings: object[] };
    list.settings[0] = { key: `${FAV}.Name`, value: "" };
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    expect((port.objects.get("spueler-1.favorites.001.name")?.common as ioBroker.StateCommon).write).toBe(false);
    await sync.handleWrite(`${NS}.spueler-1.favorites.001.name`, "Töpfe");
    expect(port.writes).toEqual([]);
  });

  it("lists for a favourite's program the stored one alone", async () => {
    const port = new FakePort();
    port.language = "de";
    appliance(port, "HA-1", "Spueler", {
      type: "Dishwasher",
      status: [],
      settings: [{ key: `${FAV}.Program`, value: [{ key: "Dishcare.Dishwasher.Program.PreRinse", options: [] }] }],
      available: ["Dishcare.Dishwasher.Program.Eco50"],
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    await sync.syncAppliances();
    const list = (): unknown =>
      (port.objects.get("spueler-1.favorites.001.program")?.common as ioBroker.StateCommon | undefined)?.states;
    expect(list()).toEqual({ prerinse: "Vorspülen" });
    const before = structuredClone([...port.objects].filter(([id]) => id.includes("favorites")));
    restart(port);
    const again = new ApplianceSync(port);
    await again.migrateRenamedStates();
    await again.primeFromObjects();
    expect([...port.objects].filter(([id]) => id.includes("favorites"))).toEqual(before);
    await notify(again, [
      { key: `${FAV}.Program`, value: [{ key: "Dishcare.Dishwasher.Program.Eco50", options: [] }] },
    ]);
    expect(port.states.get("spueler-1.favorites.001.program")).toBe("eco50");
    expect(list()).toMatchObject({ eco50: "Eco 50 °C" });
    expect(port.objects.get("spueler-1.favorites.001.program")?.native).toMatchObject({ bshKey: `${FAV}.Program` });
  });

  it("shows no time left and no progress for a zone at rest, whatever arrives, and none of a run the start finds over", async () => {
    const port = new FakePort();
    const times = [
      { key: `${ZONE}.RemainingProgramTime`, value: 600, unit: "seconds" },
      { key: `${ZONE}.ProgramProgress`, value: 40, unit: "%" },
      { key: `${ZONE}.ElapsedProgramTime`, value: 60, unit: "seconds" },
    ];
    appliance(port, "HA-1", "Hob", { type: "Hob", status: [run("Run"), ...times] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    expect(port.states.get("hob-1.zones.500.remainingProgramTime")).toBe(10);
    await notify(sync, [run("Inactive")]);
    expect(port.states.get("hob-1.zones.500.remainingProgramTime")).toBeNull();
    expect(port.states.get("hob-1.zones.500.programProgress")).toBeNull();
    expect(port.states.get("hob-1.zones.500.elapsedProgramTime")).toBe(1);
    await notify(sync, times);
    expect(port.states.get("hob-1.zones.500.remainingProgramTime")).toBeNull();
    // another zone and the next run are untouched by it
    await notify(sync, [
      { key: "Cooking.Hob.Status.Zone.100.RemainingProgramTime", value: 300, unit: "seconds" },
      run("Run"),
      { key: `${ZONE}.RemainingProgramTime`, value: 1200, unit: "seconds" },
    ]);
    expect(port.states.get("hob-1.zones.100.remainingProgramTime")).toBe(5);
    expect(port.states.get("hob-1.zones.500.remainingProgramTime")).toBe(20);

    restart(port);
    port.states.set("hob-1.zones.500.operationState", "finished");
    port.states.set("hob-1.zones.500.programProgress", 90);
    await new ApplianceSync(port).primeFromObjects();
    expect(port.states.get("hob-1.zones.500.programProgress")).toBe(90);
    port.states.set("hob-1.zones.500.operationState", "inactive");
    await new ApplianceSync(port).primeFromObjects();
    expect(port.states.get("hob-1.zones.500.programProgress")).toBeNull();
  });

  it("takes only the zone's own operation state for its rest, and no empty one", async () => {
    const port = new FakePort();
    const left = { key: `${ZONE}.RemainingProgramTime`, value: 600, unit: "seconds" };
    appliance(port, "HA-1", "Hob", { type: "Hob", status: [run("Run"), left] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    await notify(sync, [{ key: `${ZONE}.State`, value: "Cooking.Hob.EnumType.ZoneState.Active" }]);
    expect(port.states.get("hob-1.zones.500.remainingProgramTime")).toBe(10);
    await notify(sync, [{ key: `${ZONE}.OperationState`, value: "" }]);
    expect(port.states.get("hob-1.zones.500.remainingProgramTime")).toBe(10);
  });

  it("empties only the times a resting hob and its zone have, and still shows their other values", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "Hob", {
      type: "Hob",
      status: [
        { key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Inactive" },
        run("Inactive"),
        { key: `${ZONE}.State`, value: "Cooking.Hob.EnumType.ZoneState.ResiduelHeat" },
      ],
    });
    await new ApplianceSync(port).syncAppliances();
    expect(port.states.get("hob-1.zones.500.state")).toBe("residuelheat");
    expect([...port.states.keys()].filter(id => id.startsWith("hob-1.") && !port.objects.has(id))).toEqual([]);
  });

  it("lets a read asked for before the stream spoke neither end a zone's run nor name its folder", async () => {
    const port = new FakePort();
    const position = (value: string): { key: string; value: string } => ({
      key: `${ZONE}.ZoneSelector`,
      value: `Cooking.Hob.EnumType.ZoneSelector.${value}`,
    });
    const left = { key: `${ZONE}.RemainingProgramTime`, value: 600, unit: "seconds" };
    appliance(port, "HA-1", "Hob", { type: "Hob", status: [run("Run"), position("Left"), left] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    expect(de(port, "hob-1.zones.500")).toBe("Kochzone links");
    port.getResponses.set("/api/homeappliances/HA-1/status", { status: [run("Inactive"), position("Left")] });
    port.onGet = path => {
      if (path === "/api/homeappliances/HA-1/status") {
        const items = [run("Run"), position("Center")];
        sync.handleStreamEvent({ event: "NOTIFY", id: "HA-1", data: JSON.stringify({ items }) });
      }
    };
    await sync.syncAppliances();
    await flush();
    expect(de(port, "hob-1.zones.500")).toBe("Kochzone Mitte");
    expect(port.states.get("hob-1.zones.500.remainingProgramTime")).toBe(10);
  });

  it("keeps the position when an empty one arrives, and writes a folder again only for news", async () => {
    const port = new FakePort();
    const center = { key: `${ZONE}.ZoneSelector`, value: "Cooking.Hob.EnumType.ZoneSelector.Center" };
    appliance(port, "HA-1", "Hob", { type: "Hob", status: [run("Run"), center] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    port.extendCalls.length = 0;
    await sync.syncAppliances();
    await notify(sync, [center, { key: `${ZONE}.ZoneSelector`, value: "" }]);
    expect(port.extendCalls.filter(id => id === "hob-1.zones.500")).toEqual([]);
    expect(de(port, "hob-1.zones.500")).toBe("Kochzone Mitte");
  });

  it("cleans the name a user gave a favourite before the folder takes it", async () => {
    const port = new FakePort();
    favourite(port, " Gläser\n und  Tassen ");
    await new ApplianceSync(port).syncAppliances();
    expect(port.objects.get("spueler-1.favorites.001")?.common?.name).toBe("Gläser und Tassen");
  });

  it("forgets the folders of an appliance that left the account", async () => {
    const port = new FakePort();
    const status = [
      { key: `${ZONE}.ZoneSelector`, value: "Cooking.Hob.EnumType.ZoneSelector.Center" },
      { key: `${ZONE}.ProgramProgress`, value: 40 },
      run("Inactive"),
    ];
    appliance(port, "HA-1", "Hob", { type: "Hob", status });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    expect(port.states.get("hob-1.zones.500.programProgress")).toBeNull();
    sync.handleStreamEvent({ event: "DEPAIRED", data: JSON.stringify({ haId: "HA-1" }), id: "HA-1" });
    await flush();
    expect(port.objects.has("hob-1.zones.500")).toBe(false);
    port.getResponses.set("/api/homeappliances/HA-1/status", { status: [status[1]] });
    await sync.syncAppliances();
    expect(de(port, "hob-1.zones.500")).toBe("Kochzone 500");
    expect(port.states.get("hob-1.zones.500.programProgress")).toBe(40);
  });

  describe("an older tree", () => {
    /**
     * A tree with the numbered parts where they stood before.
     *
     * @param port the port
     */
    function old(port: FakePort): void {
      const state = (bshKey: string | undefined, common: object): object => ({
        type: "state",
        common: { name: "x", role: "text", read: true, write: false, type: "string", ...common },
        native: bshKey === undefined ? {} : { bshKey },
      });
      seed(port, {
        [`${NS}.d`]: { type: "device", common: { name: "D" }, native: { haId: "HA-1", type: "Hob" } },
        [`${NS}.d.settings`]: { type: "channel", common: { name: "settings" }, native: {} },
        [`${NS}.d.settings.favorite001Name`]: state(`${FAV}.Name`, { write: true }),
        [`${NS}.d.settings.favorite001Functionality`]: state(`${FAV}.Functionality`, {
          write: true,
          custom: { "influxdb.0": { enabled: true } },
        }),
        [`${NS}.d.settings.favorite001Program`]: state(undefined, { states: { eco50: "Eco" } }),
        [`${NS}.d.settings.favorite002Program`]: state("BSH.Common.Setting.Favorite.002.Program", {}),
        [`${NS}.d.status`]: { type: "channel", common: { name: "status" }, native: {} },
        [`${NS}.d.status.zone500PowerLevel`]: state(`${ZONE}.PowerLevel`, {}),
        [`${NS}.d.status.zone500ZoneSelector`]: state(`${ZONE}.ZoneSelector`, {}),
        [`${NS}.d.status.zone500LengthX`]: state(`${ZONE}.LengthX`, { type: "number" }),
        "enum.rooms.kitchen": {
          type: "enum",
          common: { name: "Kitchen", members: [`${NS}.d.settings.favorite001Functionality`] },
          native: {},
        },
      });
      port.states.set("d.settings.favorite001Name", "Gläser");
      port.states.set("d.settings.favorite001Functionality", "program");
      port.states.set("d.settings.favorite001Program", "eco50");
      port.states.set("d.settings.favorite002Program", '{"raw":1}');
      port.states.set("d.status.zone500PowerLevel", "70");
    }

    it("moves the favourite and the zone with value, room and recording; the emptied channels go", async () => {
      const port = new FakePort();
      old(port);
      await new ApplianceSync(port).migrateRenamedStates();
      expect(port.states.get("d.favorites.001.name")).toBe("Gläser");
      expect(port.states.get("d.favorites.001.action")).toBe("program");
      expect(port.states.get("d.favorites.001.program")).toBe("eco50");
      expect(port.states.get("d.zones.500.powerLevel")).toBe("70");
      expect((port.objects.get("d.favorites.001.name")?.common as ioBroker.StateCommon).write).toBe(true);
      expect((port.objects.get("d.favorites.001.program")?.common as ioBroker.StateCommon).write).toBe(false);
      expect(port.objects.get("d.favorites.001.program")?.native).toMatchObject({ bshKey: `${FAV}.Program` });
      expect(port.objects.get("d.favorites.001.action")?.common?.custom).toEqual({
        "influxdb.0": { enabled: true, aliasId: `${NS}.d.settings.favorite001Functionality` },
      });
      expect((port.foreign.get("enum.rooms.kitchen")?.common as { members: string[] }).members).toEqual([
        `${NS}.d.favorites.001.action`,
      ]);
      expect(port.objects.get("d.favorites.001")).toMatchObject({ type: "channel", native: { favorite: "001" } });
      expect(port.objects.get("d.zones")).toMatchObject({ type: "channel" });
      expect(port.objects.has("d.settings")).toBe(false);
      expect(port.objects.has("d.status")).toBe(false);
      expect(port.objects.has("d.zones.500")).toBe(true);
    });

    it("replaces a favourite's program that stood as a raw record, and drops what only draws the cooktop", async () => {
      const port = new FakePort();
      old(port);
      await new ApplianceSync(port).migrateRenamedStates();
      expect([...port.replaced].sort()).toEqual([
        "d.settings.favorite002Program",
        "d.status.zone500LengthX",
        "d.status.zone500ZoneSelector",
      ]);
      expect(port.states.has("d.favorites.002.program")).toBe(false);
      expect([...port.objects.keys()].filter(id => /zone500|lengthX|zoneSelector/i.test(id))).toEqual([]);
    });

    it("keeps the channel of the favourites when a value changes its id within it", async () => {
      const port = new FakePort();
      seed(port, {
        [`${NS}.d`]: { type: "device", common: { name: "D" }, native: { haId: "HA-1", type: "Dishwasher" } },
        [`${NS}.d.favorites`]: { type: "channel", common: { name: "Favorites" }, native: {} },
        [`${NS}.d.favorites.001`]: { type: "channel", common: { name: "x" }, native: { favorite: "001" } },
        [`${NS}.d.favorites.001.functionality`]: {
          type: "state",
          common: { name: "x", role: "text", type: "string", read: true, write: true },
          native: { bshKey: `${FAV}.Functionality` },
        },
      });
      await new ApplianceSync(port).migrateRenamedStates();
      expect(port.objects.has("d.favorites.001.functionality")).toBe(false);
      expect(port.objects.has("d.favorites.001.action")).toBe(true);
      expect(port.objects.has("d.favorites")).toBe(true);
    });

    it("touches a tree that already has the folders no more", async () => {
      const port = new FakePort();
      old(port);
      await new ApplianceSync(port).migrateRenamedStates();
      const [moves, replaced] = [port.moves.length, port.replaced.length];
      await new ApplianceSync(port).migrateRenamedStates();
      expect([port.moves.length, port.replaced.length]).toEqual([moves, replaced]);
    });
  });
});

describe("ApplianceSync reads later what it missed", () => {
  const PART = (haId: string, name: string): string => `/api/homeappliances/${haId}/${name}`;
  const ECO = "Dishcare.Dishwasher.Program.Eco50";

  /**
   * Two dishwashers on the account.
   *
   * @returns the port and the sync
   */
  function two(): { port: FakePort; sync: ApplianceSync } {
    const port = new FakePort();
    for (const id of ["HA-1", "HA-2"]) {
      appliance(port, id, `Spüler ${id}`, { status: [], settings: [], commands: [], available: [ECO] });
      port.getResponses.set(`${PART(id, "programs/available")}/${ECO}`, { key: ECO, options: [] });
    }
    const sync = new ApplianceSync(port);
    port.sync = sync;
    return { port, sync };
  }

  it("knows nothing missing after a full pass, and reads nothing then", async () => {
    const { port, sync } = two();
    await sync.syncAppliances();
    expect(sync.missesReads()).toBe(false);
    port.getCalls.length = 0;
    await sync.readMissed();
    expect(port.getCalls).toEqual([]);
  });

  it.each([
    ["status", ["status"]],
    ["settings", ["settings"]],
    ["programs/available", ["programs/available", `programs/available/${ECO}`, "programs/selected", "programs/active"]],
    ["programs/selected", ["programs/available", "programs/selected", "programs/active"]],
    [
      `programs/available/${ECO}`,
      ["programs/available", `programs/available/${ECO}`, "programs/selected", "programs/active"],
    ],
    ["commands", ["commands"]],
  ])("reads the part %s belongs to, of the one appliance, and no list", async (path, again) => {
    const { port, sync } = two();
    port.missedPaths.add(PART("HA-2", path));
    await sync.syncAppliances();
    expect(sync.missesReads()).toBe(true);
    port.missedPaths.clear();
    port.getCalls.length = 0;
    await sync.readMissed();
    expect(port.getCalls).toEqual(again.map(name => PART("HA-2", name)));
    expect(sync.missesReads()).toBe(false);
  });

  it("stops at a read that fails again, and the next time begins behind it", async () => {
    const { port, sync } = two();
    port.missedPaths.add(PART("HA-1", "status")).add(PART("HA-1", "commands")).add(PART("HA-2", "status"));
    await sync.syncAppliances();
    port.missedPaths.clear();
    port.missedPaths.add(PART("HA-1", "status"));
    port.getCalls.length = 0;
    await sync.readMissed();
    expect(port.getCalls).toEqual([PART("HA-1", "status")]);
    await sync.readMissed();
    expect(port.getCalls.slice(1)).toEqual([PART("HA-1", "commands"), PART("HA-2", "status"), PART("HA-1", "status")]);
    expect(sync.missesReads()).toBe(true);
  });

  it("forgets what is missing of an appliance that went offline or left the account", async () => {
    for (const event of ["DISCONNECTED", "DEPAIRED"]) {
      const { port, sync } = two();
      port.missedPaths.add(PART("HA-1", "status"));
      await sync.syncAppliances();
      sync.handleStreamEvent({ event, id: "HA-1", data: JSON.stringify({ haId: "HA-1" }) });
      await flush();
      expect(sync.missesReads()).toBe(false);
    }
  });

  it("a whole pass of the appliance settles what was missing", async () => {
    const { port, sync } = two();
    port.missedPaths.add(PART("HA-1", "status"));
    await sync.syncAppliances();
    port.missedPaths.clear();
    sync.handleStreamEvent({ event: "CONNECTED", id: "HA-1", data: JSON.stringify({ haId: "HA-1" }) });
    await flush();
    expect(sync.missesReads()).toBe(false);
  });

  it("asks for an appliance it does not know yet, whose record did not come", async () => {
    const { port, sync } = two();
    await sync.syncAppliances();
    const record = { haId: "HA-3", name: "Neu", type: "Dishwasher", enumber: "NEU", connected: false };
    port.getResponses.set("/api/homeappliances/HA-3", record);
    port.missedPaths.add("/api/homeappliances/HA-3");
    sync.noteMissed("/api/homeappliances/HA-3");
    port.getCalls.length = 0;
    await sync.readMissed();
    expect(sync.missesReads()).toBe(true);
    port.missedPaths.clear();
    await sync.readMissed();
    expect(port.getCalls).toEqual(["/api/homeappliances/HA-3", "/api/homeappliances/HA-3"]);
    expect(sync.missesReads()).toBe(false);
    expect([...port.objects.values()].map(obj => (obj.native as { haId?: string } | undefined)?.haId)).toContain(
      "HA-3",
    );
  });

  it("keeps noted what the running pass of the appliance missed", async () => {
    const { port, sync } = two();
    let inside: Promise<void> | undefined;
    port.onGet = path => {
      if (path === PART("HA-1", "commands")) {
        sync.noteMissed(PART("HA-1", "status"));
        inside = sync.readMissed();
      }
    };
    await sync.syncAppliances();
    await inside;
    expect(port.getCalls.filter(path => path === PART("HA-1", "status"))).toHaveLength(1);
    expect(sync.missesReads()).toBe(true);
  });

  it("asks once more for an appliance Home Connect then says it does not have", async () => {
    const { port, sync } = two();
    await sync.syncAppliances();
    sync.noteMissed("/api/homeappliances/HA-3");
    port.refusedPaths.add("/api/homeappliances/HA-3");
    await sync.readMissed();
    expect(sync.missesReads()).toBe(false);
  });

  it("notes nothing for the list or a path that names no part of an appliance", () => {
    const { sync } = two();
    for (const path of [
      "/api/homeappliances",
      "/api/other/HA-1/status",
      PART("HA-1", "images"),
      PART("HA-1", "statusx"),
    ]) {
      sync.noteMissed(path);
    }
    expect(sync.missesReads()).toBe(false);
  });
});

// What the tree looks like around krobi's core decisions, beyond what their sentences say.
describe("the shape of single datapoints around the core decisions", () => {
  const shape = (port: FakePort, id: string): Partial<ioBroker.StateCommon> | undefined =>
    port.objects.get(id)?.common as Partial<ioBroker.StateCommon> | undefined;
  /**
   * The ids below a folder of the appliance `app-1`.
   *
   * @param port the port
   * @param folder the folder
   * @returns the ids, relative to the folder
   */
  const below = (port: FakePort, folder: string): string[] =>
    [...port.objects.keys()]
      .filter(id => id.startsWith(`app-1.${folder}.`))
      .map(id => id.slice(`app-1.${folder}.`.length))
      .sort();

  it("shows a disconnected appliance as not reachable (beside B-02)", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "App", { status: [] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    expect(port.states.get("app-1.info.reachable")).toBe(true);
    sync.handleStreamEvent({ event: "DISCONNECTED", id: "HA-1", data: JSON.stringify({ haId: "HA-1" }) });
    await flush();
    expect(port.states.get("app-1.info.reachable")).toBe(false);
  });

  it("switches an appliance on with On (beside H-02)", async () => {
    const POWER = "BSH.Common.Setting.PowerState";
    const power = (tail: string): string => `BSH.Common.EnumType.PowerState.${tail}`;
    const port = new FakePort();
    const setting = {
      key: POWER,
      value: power("Standby"),
      type: "BSH.Common.EnumType.PowerState",
      constraints: { allowedvalues: ["MainsOff", "Off", "On", "Standby"].map(power), access: "readWrite" },
    };
    appliance(port, "HA-1", "App", { type: "Oven", status: [], settings: [setting] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    expect(shape(port, "app-1.settings.powerState")).toMatchObject({ role: "switch.power", write: true });
    await sync.handleWrite(`${NS}.app-1.settings.powerState`, true);
    expect(port.writes.at(-1)?.body).toEqual({ key: POWER, value: power("On") });
  });

  it("rounds a duration to the nearest minute (beside H-03)", async () => {
    const port = new FakePort();
    const summary = {
      counter: 359,
      start: "2026-09-27T14:35:00.000Z",
      end: "2026-09-27T14:47:34.000Z",
      sequence: [{ configuration: { options: [], program: 31670 }, details: [] }],
    };
    appliance(port, "HA-1", "App", {
      type: "WasherDryer",
      status: [
        { key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Run" },
        { key: "BSH.Common.Option.RemainingProgramTime", value: 9_100, unit: "seconds" },
        { key: "BSH.Common.Status.ProgramSessionSummary.Latest", value: JSON.stringify(summary) },
      ],
    });
    await new ApplianceSync(port).syncAppliances();
    expect(port.states.get("app-1.run.remainingProgramTime")).toBe(152);
    expect(port.states.get("app-1.history.latest.duration")).toBe(13);
  });

  it("shows nothing else under info than the firmware and the reachability of a washer-dryer (beside H-04)", async () => {
    const port = new FakePort();
    const VERSION = "LaundryCare.Common.Status.Version.Smm";
    appliance(port, "HA-1", "App", {
      type: "WasherDryer",
      status: [
        { key: "BSH.Common.Status.BackendConnected", value: true },
        { key: "BSH.Common.Status.SoftwareUpdateTransactionID", value: 7 },
        { key: `${VERSION}.DomainFw`, value: "2.5.0 17.10.2024 07:55:52" },
        { key: `${VERSION}.HcFw`, value: "2.2.0" },
      ],
    });
    await new ApplianceSync(port).syncAppliances();
    expect(below(port, "info")).toEqual(["firmware", "reachable"]);
    expect(shape(port, "app-1.info.firmware")).toMatchObject({ type: "string", role: "info.firmware", write: false });
  });

  it("makes no option of a run value a program definition names, and one of a start time (beside H-07)", async () => {
    const program = "Dishcare.Dishwasher.Program.Eco50";
    const port = new FakePort();
    appliance(port, "HA-1", "App", { status: [], available: [program] });
    port.getResponses.set(`/api/homeappliances/HA-1/programs/available/${program}`, {
      key: program,
      options: [
        { key: "BSH.Common.Option.RemainingProgramTime", type: "Int", unit: "seconds" },
        { key: "BSH.Common.Option.StartInRelative", type: "Int", unit: "seconds", constraints: { min: 0, max: 86400 } },
      ],
    });
    await new ApplianceSync(port).syncAppliances();
    expect(below(port, "options")).toEqual(["startInRelative"]);
    expect(shape(port, "app-1.options.startInRelative")).toMatchObject({ write: true });
  });

  it("creates an event read-only as an alarm that is off, for a switched-off appliance too (beside H-08)", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "App", { connected: false });
    await new ApplianceSync(port).syncAppliances();
    expect(port.objects.get("app-1.events")?.type).toBe("channel");
    for (const id of ["saltNearlyEmpty", "rinseAidNearlyEmpty", "programFinished"]) {
      expect(shape(port, `app-1.events.${id}`)).toMatchObject({
        type: "boolean",
        role: "indicator.alarm",
        write: false,
      });
      expect(port.states.get(`app-1.events.${id}`)).toBe(false);
    }
  });

  it("reads an appliance in full once it is ready (beside H-13)", async () => {
    const port = new FakePort();
    const status = "/api/homeappliances/HA-1/status";
    const ready = { key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Ready" };
    appliance(port, "HA-1", "App", { status: [ready] });
    port.notReadyPaths.add(status);
    const sync = new ApplianceSync(port);
    port.sync = sync;
    await sync.syncAppliances();
    expect(port.states.has("app-1.status.operationState")).toBe(false);
    port.notReadyPaths.clear();
    port.fire();
    await flush();
    expect(port.states.get("app-1.status.operationState")).toBe("ready");
  });

  it("shows the 18 values of a cooking zone read-only, and nothing of what only draws the cooktop (beside H-15)", async () => {
    const ZONE = "Cooking.Hob.Status.Zone.500";
    const values: Array<[string, unknown, string?]> = [
      ["State", "Cooking.Hob.EnumType.ZoneState.Active"],
      ["OperationState", "BSH.Common.EnumType.OperationState.Run"],
      ["PowerLevel", "Cooking.Hob.EnumType.PowerLevel.70"],
      ["ActiveProgram", "Cooking.Hob.Program.PowerLevelMode"],
      ["SelectedProgram", "Cooking.Hob.Program.PowerLevelMode"],
      ["BaseProgram", "Cooking.Hob.Program.PowerLevelMode"],
      ["ProgramName", ""],
      ["Duration", 600, "seconds"],
      ["ElapsedProgramTime", 180, "seconds"],
      ["ElapsedProgramTime.AutoCounting", true],
      ["RemainingProgramTime", 420, "seconds"],
      ["RemainingProgramTime.AutoCounting", true],
      ["ProgramProgress", 40, "%"],
      ["FryingSensorLevel", "Cooking.Hob.EnumType.FryingSensorLevel.Off"],
      ["CookingSensorLevel", "Cooking.Hob.EnumType.CookingSensorLevel.Off"],
      ["CurrentTemperature", 0, "°C"],
      ["HeatupProgress", 0, "%"],
      ["Type", "Cooking.Hob.EnumType.ZoneType.Cooking"],
    ];
    const drawing: Array<[string, unknown]> = [
      ["ZoneSelector", "Cooking.Hob.EnumType.ZoneSelector.Center"],
      ["Shape", "Cooking.Hob.EnumType.Shape.Round"],
      ["Position", { x: 45.4, y: 34.115, angleX: 0 }],
      ["LengthX", 240],
      ["LengthY", 240],
    ];
    const port = new FakePort();
    appliance(port, "HA-1", "App", {
      type: "Hob",
      status: [...values, ...drawing].map(([field, value, unit]) => ({ key: `${ZONE}.${field}`, value, unit })),
    });
    await new ApplianceSync(port).syncAppliances();
    const idOf = (field: string): string =>
      field.charAt(0).toLowerCase() + field.slice(1).replace(".AutoCounting", "AutoCounting");
    expect(below(port, "zones.500")).toEqual(values.map(([field]) => idOf(field)).sort());
    for (const id of below(port, "zones.500")) {
      expect(shape(port, `app-1.zones.500.${id}`)).toMatchObject({ read: true, write: false });
    }
    expect(port.objects.get("app-1.zones")?.type).toBe("channel");
    expect(port.objects.get("app-1.zones.500")?.type).toBe("channel");
    expect(port.states.get("app-1.zones.500.powerLevel")).toBe("70");
    expect(below(port, "status").filter(id => /zone/i.test(id))).toEqual([]);
  });

  it("lets a user write the name and the action of a favourite, never its program (beside H-15)", async () => {
    const FAVOURITE = "BSH.Common.Setting.Favorite.001";
    const access = { access: "readWrite" };
    const action = (tail: string): string => `BSH.Common.EnumType.Favorite.Functionality.${tail}`;
    const port = new FakePort();
    appliance(port, "HA-1", "App", {
      status: [],
      settings: [
        { key: `${FAVOURITE}.Name`, value: "", constraints: access },
        {
          key: `${FAVOURITE}.Functionality`,
          value: action("Program"),
          constraints: { ...access, allowedvalues: ["Off", "Program"].map(action) },
        },
        {
          key: `${FAVOURITE}.Program`,
          value: [{ key: "Dishcare.Dishwasher.Program.Eco50", options: [] }],
          constraints: access,
        },
      ],
    });
    await new ApplianceSync(port).syncAppliances();
    expect(below(port, "favorites.001")).toEqual(["action", "name", "program"]);
    expect(shape(port, "app-1.favorites.001.name")).toMatchObject({ type: "string", write: true });
    expect(shape(port, "app-1.favorites.001.action")).toMatchObject({ type: "string", write: true });
    expect(shape(port, "app-1.favorites.001.program")).toMatchObject({ type: "string", write: false });
    expect(port.states.get("app-1.favorites.001.program")).toBe("eco50");
    expect(below(port, "settings")).toEqual([]);
  });

  it("names a part without position and label by its number (beside H-15)", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "App", {
      type: "Hob",
      status: [{ key: "Cooking.Hob.Status.Zone.120.State", value: "Cooking.Hob.EnumType.ZoneState.Off" }],
    });
    await new ApplianceSync(port).syncAppliances();
    expect(shape(port, "app-1.zones.120")?.name).toMatchObject({ de: "Kochzone 120" });
  });

  it.each(["DelayedStart", "Run", "Pause", "Finished"])(
    "shows the remaining time in minutes and the progress in the operation state %s (beside C-01)",
    async operation => {
      const port = new FakePort();
      appliance(port, "HA-1", "App", {
        type: "WasherDryer",
        status: [{ key: "BSH.Common.Status.OperationState", value: `BSH.Common.EnumType.OperationState.${operation}` }],
      });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await notify(sync, [
        { key: "BSH.Common.Option.RemainingProgramTime", value: 600, unit: "seconds" },
        { key: "BSH.Common.Option.ProgramProgress", value: 40, unit: "%" },
      ]);
      expect(port.states.get("app-1.run.remainingProgramTime")).toBe(10);
      expect(port.states.get("app-1.run.programProgress")).toBe(40);
    },
  );

  it("shows the fault codes as one text, and a stored program by its number and by its key (beside H-01)", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "App", {
      type: "WasherDryer",
      status: [{ key: "BSH.Common.Status.ErrorCodesList", value: '{"length":2,"list":["E18","F21"]}' }],
      settings: [
        { key: "BSH.Common.Setting.Favorite.001.Program", value: '{"length":1,"list":[{"program":31670}]}' },
        {
          key: "BSH.Common.Setting.Favorite.002.Program",
          value: '[{"key":"LaundryCare.Washer.Program.Cotton","options":[]}]',
        },
      ],
    });
    await new ApplianceSync(port).syncAppliances();
    expect(port.states.get("app-1.status.errorCodes")).toBe("E18, F21");
    expect(port.states.get("app-1.favorites.001.program")).toBe("spin");
    expect(port.states.get("app-1.favorites.002.program")).toBe("cotton");
  });

  describe("an encoded list under a key the adapter does not know (H-01)", () => {
    const LISTS: Array<[string, unknown, string]> = [
      ["plain texts", ["E18", "F21"], "E18, F21"],
      ["plain texts, as the appliance keeps them", { length: 2, list: ["E18", "F21"] }, "E18, F21"],
      ["program keys", ["LaundryCare.Washer.Program.Cotton"], "Cotton"],
      [
        "programs by their number",
        { length: 2, list: [{ program: 31670 }, { program: 4242 }] },
        "Spin, Program 4242 (not identified yet)",
      ],
      ["programs by their key", [{ key: "LaundryCare.Washer.Program.Cotton", options: [] }], "Cotton"],
    ];

    it.each(
      LISTS.flatMap(([what, list, text]) => [
        [what, "status", JSON.stringify(list), text] as const,
        [what, "status", list, text] as const,
        [what, "settings", JSON.stringify(list), text] as const,
        [what, "settings", list, text] as const,
      ]),
    )("shows %s of the %s as one text: %j", async (_what, part, value, text) => {
      const port = new FakePort();
      const item = { key: `BSH.Common.${part === "status" ? "Status" : "Setting"}.BrandNewList`, value };
      appliance(port, "HA-1", "App", { type: "WasherDryer", status: [], settings: [], [part]: [item] });
      await new ApplianceSync(port).syncAppliances();
      expect(port.states.get(`app-1.${part}.brandNewList`)).toBe(text);
      // Nothing can be chosen in it.
      expect(port.objects.get(`app-1.${part}.brandNewList`)?.common).toMatchObject({ type: "string", write: false });
    });

    it("shows one the stream sends, too", async () => {
      const port = new FakePort();
      appliance(port, "HA-1", "App", { type: "WasherDryer", status: [] });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await notify(sync, [{ key: "BSH.Common.Status.BrandNewList", value: [{ program: 31670 }] }]);
      expect(port.states.get("app-1.status.brandNewList")).toBe("Spin");
    });

    it.each([
      '[{"code":1}]',
      '[{"next":"LaundryCare.Washer.Program.Cotton"}]',
      '{"day":"BSH.Common.EnumType.WeekDay.Monday"}',
    ])("keeps a form nobody knows as its text: %s", async value => {
      const port = new FakePort();
      appliance(port, "HA-1", "App", {
        type: "WasherDryer",
        status: [{ key: "BSH.Common.Status.BrandNewList", value }],
      });
      await new ApplianceSync(port).syncAppliances();
      expect(port.states.get("app-1.status.brandNewList")).toBe(value);
    });
  });

  it("shows the weekdays of a cleaning robot's scheduled task as one text (beside H-01)", async () => {
    const port = new FakePort();
    const days = '["BSH.Common.EnumType.WeekDay.Monday","BSH.Common.EnumType.WeekDay.Friday"]';
    appliance(port, "HA-1", "App", {
      type: "CleaningRobot",
      status: [],
      settings: [{ key: "BSH.Common.Setting.ScheduledTask.001.ScheduledWeekDays", value: days }],
    });
    await new ApplianceSync(port).syncAppliances();
    expect(port.states.get("app-1.scheduledTasks.001.scheduledWeekDays")).toBe("Monday, Friday");
  });

  it("reads a run summary the stream hands over as an object (beside H-01)", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "App", { type: "WasherDryer", status: [] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const summary = {
      counter: 359,
      start: "2026-09-27T14:35:55.271Z",
      end: "2026-09-27T14:47:59.859Z",
      sequence: [{ configuration: { options: [], program: 31670 }, details: [{ uid: 623, value: 35900 }] }],
    };
    await notify(sync, [{ key: "BSH.Common.Status.ProgramSessionSummary.Latest", value: summary }]);
    expect(port.states.get("app-1.history.latest.duration")).toBe(12);
  });

  it("keeps every run the appliance lists, with its duration and no digit in any id (beside H-05)", async () => {
    const port = new FakePort();
    const record = (runs: number[]): string => Buffer.from(runs.flatMap(n => [n >> 8, n & 0xff])).toString("base64url");
    appliance(port, "HA-1", "App", {
      type: "WasherDryer",
      status: [
        { key: "LaundryCare.Common.Status.Program.History.Uid", value: record([31670, 31670, 31670, 31670, 31670]) },
        { key: "LaundryCare.Common.Status.Program.History.EffectiveTime", value: record([50, 40, 30, 20, 10]) },
      ],
    });
    await new ApplianceSync(port).syncAppliances();
    const ids = below(port, "history");
    const runs = ids.filter(id => !id.includes("."));
    expect(runs).toHaveLength(5);
    expect(Object.fromEntries(runs.map(run => [run, port.states.get(`app-1.history.${run}.duration`)]))).toEqual({
      latest: 10,
      previous: 20,
      thirdLatest: 30,
      fourthLatest: 40,
      fifthLatest: 50,
    });
    expect(ids.filter(id => /\d/.test(id))).toEqual([]);
  });

  it.each<[string, string, { key: string; value: unknown; unit?: string }]>([
    ["remainingProgramTime", "Washer", { key: "BSH.Common.Option.RemainingProgramTime", value: 600, unit: "seconds" }],
    ["programProgress", "Washer", { key: "BSH.Common.Option.ProgramProgress", value: 40, unit: "%" }],
    [
      "processPhase",
      "Washer",
      { key: "LaundryCare.Washer.Option.ProcessPhase", value: "LaundryCare.Washer.EnumType.ProcessPhase.Rinsing" },
    ],
    ["elapsedProgramTime", "Oven", { key: "BSH.Common.Option.ElapsedProgramTime", value: 60, unit: "seconds" }],
  ])("makes the one datapoint run.%s of a run value (beside H-07)", async (id, type, item) => {
    const read = async (items: Array<typeof item>): Promise<FakePort> => {
      const port = new FakePort();
      appliance(port, "HA-1", "App", {
        type,
        status: [{ key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Run" }],
      });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      await notify(sync, items);
      return port;
    };
    const without = await read([]);
    const port = await read([item]);
    expect(
      [...port.objects].filter(([key, obj]) => obj.type === "state" && !without.objects.has(key)).map(([key]) => key),
    ).toEqual([`app-1.run.${id}`]);
  });

  it("puts the values of each kind of numbered part under one id of its own (beside H-15)", async () => {
    const all = async (type: string, status: unknown[], settings: unknown[], folder: string): Promise<string[]> => {
      const port = new FakePort();
      appliance(port, "HA-1", "App", { type, status, settings });
      await new ApplianceSync(port).syncAppliances();
      return below(port, folder);
    };
    const zone = (n: string, field: string, value: string): object => ({
      key: `Cooking.Hob.Status.Zone.${n}.${field}`,
      value,
    });
    const setting = (key: string, value: unknown): object => ({ key, value });
    const FAVOURITE = "BSH.Common.Setting.Favorite";
    const PRESET = "Refrigeration.Common.Setting.Preset.003";
    const TASK = "BSH.Common.Setting.ScheduledTask.001";
    const zones = [
      zone("500", "State", "Cooking.Hob.EnumType.ZoneState.Active"),
      zone("500", "OperationState", "BSH.Common.EnumType.OperationState.Run"),
      zone("100", "State", "Cooking.Hob.EnumType.ZoneState.Off"),
    ];
    const cavity = [
      { key: "Cooking.Oven.Status.Cavity.002.CurrentTemperature", value: 80 },
      { key: "Cooking.Oven.Status.Cavity.002.DoorState", value: "BSH.Common.EnumType.DoorState.Closed" },
    ];
    const names = [setting(`${FAVOURITE}.001.Name`, "Glasses"), setting(`${FAVOURITE}.002.Name`, "Pots")];
    const preset = [setting(`${PRESET}.Name`, "Fish"), setting(`${PRESET}.Humidity`, 80)];
    const task = [setting(`${TASK}.Name`, "Kitchen"), setting(`${TASK}.Enabled`, true)];
    expect(await all("Hob", zones, [], "zones")).toEqual([
      "100",
      "100.state",
      "500",
      "500.operationState",
      "500.state",
    ]);
    expect(await all("Dishwasher", [], names, "favorites")).toEqual(["001", "001.name", "002", "002.name"]);
    expect(await all("Oven", cavity, [], "cavities")).toEqual(["002", "002.currentTemperature", "002.doorState"]);
    expect(await all("Refrigerator", [], preset, "presets")).toEqual(["003", "003.humidity", "003.name"]);
    expect(await all("CleaningRobot", [], task, "scheduledTasks")).toEqual(["001", "001.enabled", "001.name"]);
  });

  it("gives a numbered part with a single value no folder (beside H-15)", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "App", {
      type: "Freezer",
      status: [],
      settings: [{ key: "Refrigeration.Common.Setting.IceMaker.001.Enabled", value: true }],
    });
    await new ApplianceSync(port).syncAppliances();
    expect(below(port, "iceMakers")).toEqual([]);
    expect(below(port, "settings").filter(id => /icemaker/i.test(id))).toHaveLength(1);
  });

  it("creates the two favourite events of a hood, and no folder for them (beside H-15)", async () => {
    const port = new FakePort();
    appliance(port, "HA-1", "App", { type: "Hood", status: [] });
    await new ApplianceSync(port).syncAppliances();
    expect(below(port, "events").filter(id => /favorite/i.test(id))).toEqual([
      "favorite001ExternalTrigger",
      "favorite002ExternalTrigger",
    ]);
    expect(below(port, "favorites")).toEqual([]);
  });

  it.each(["Washer", "WasherDryer"])("makes one setting of each dosing tank of a %s (beside H-15)", async type => {
    const port = new FakePort();
    appliance(port, "HA-1", "App", {
      type,
      status: [],
      settings: [
        { key: "LaundryCare.Washer.Setting.IDos1BaseLevel", value: 40 },
        { key: "LaundryCare.Washer.Setting.IDos2BaseLevel", value: 40 },
      ],
    });
    await new ApplianceSync(port).syncAppliances();
    expect(below(port, "settings")).toEqual(["iDos1BaseLevel", "iDos2BaseLevel"]);
  });
});

describe("ApplianceSync: what a list, a name and a first value may overwrite", () => {
  const base = "/api/homeappliances/HA-1";
  const PHASE = "Dishcare.Dishwasher.Status.SomethingNew";
  const phase = (v: string): string => `Dishcare.Dishwasher.EnumType.SomethingNew.${v}`;
  const ID = "dishwasher-1.status.somethingNew";
  const statesOf = (port: FakePort, id: string): unknown =>
    (port.objects.get(id)?.common as ioBroker.StateCommon | undefined)?.states;

  it("keeps every program in the selection when the list is refused and a program is selected", async () => {
    const port = new FakePort();
    const [a, b] = ["Dishcare.Dishwasher.Program.Eco50", "Dishcare.Dishwasher.Program.Quick45"];
    appliance(port, "HA-1", "Dishwasher", { status: [], settings: [], commands: [], available: [a, b] });
    port.getResponses.set(`${base}/programs/selected`, { key: a, options: [] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    const id = "dishwasher-1.programs.selectedProgram";
    expect(Object.keys(statesOf(port, id) as object)).toEqual(["", "eco50", "quick45"]);

    port.getResponses.delete(`${base}/programs/available`);
    port.getResponses.set(`${base}/programs/selected`, { key: b, options: [] });
    await sync.syncAppliances();
    expect(port.states.get(id)).toBe("quick45");
    expect(Object.keys(statesOf(port, id) as object)).toEqual(["", "eco50", "quick45"]);
  });

  it("drops a value the appliance no longer names, also when a list of texts came in between", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    const status = (value: unknown, allowed?: string[]): unknown[] => [
      { key: PHASE, value, ...(allowed ? { constraints: { allowedvalues: allowed } } : {}) },
    ];
    appliance(port, "HA-1", "Dishwasher", { status: status(phase("One"), [phase("One"), phase("Two")]) });
    await sync.syncAppliances();
    expect(Object.keys(statesOf(port, ID) as object)).toEqual(["one", "two"]);

    port.getResponses.set(`${base}/status`, { status: status(["first", "second"]) });
    await sync.syncAppliances();
    expect(port.states.get(ID)).toBe("first, second");

    port.getResponses.set(`${base}/status`, { status: status(phase("One"), [phase("One")]) });
    await sync.syncAppliances();
    expect(Object.keys(statesOf(port, ID) as object)).toEqual(["one"]);
  });

  it("empties no list on an object whose list already went with the type", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    const status = (value: unknown): unknown => ({ status: [{ key: PHASE, value }] });
    appliance(port, "HA-1", "Dishwasher", { status: [{ key: PHASE, value: phase("One") }] });
    await sync.syncAppliances();
    expect(Object.keys(statesOf(port, ID) as object)).toEqual(["one"]);

    port.getResponses.set(`${base}/status`, status(true));
    await sync.syncAppliances();
    expect(port.objects.get(ID)?.common).toMatchObject({ type: "boolean" });
    expect(port.objects.get(ID)?.common).not.toHaveProperty("states");

    const patches: ioBroker.PartialObject[] = [];
    const real = port.extendObject.bind(port);
    port.extendObject = (id, obj) => {
      if (id === ID) {
        patches.push(obj);
      }
      return real(id, obj);
    };
    port.getResponses.set(`${base}/status`, status(phase("One")));
    await sync.syncAppliances();
    expect(Object.keys(statesOf(port, ID) as object)).toEqual(["one"]);
    // One write brings the list; there was none to clear first.
    expect(patches).toHaveLength(1);
  });

  it("lets a derived name follow the adapter, it never passes for a name of the cloud", async () => {
    const port = new FakePort();
    port.primeDevices = {
      [`${NS}.dishwasher-1`]: {
        _id: "",
        type: "device",
        common: { name: "Dishwasher" },
        native: { haId: "HA-1", type: "Dishwasher" },
      } as unknown as ioBroker.Object,
    };
    port.primeStates = {
      [`${NS}.${ID}`]: {
        _id: "",
        type: "state",
        common: { name: "Label of an earlier version", type: "string", role: "text", read: true, write: false },
        native: { bshKey: PHASE, nameSource: "derived" },
      } as unknown as ioBroker.Object,
    };
    port.objects.set(ID, structuredClone(port.primeStates[`${NS}.${ID}`]));
    await new ApplianceSync(port).primeFromObjects();
    expect(port.objects.get(ID)?.common?.name).toBe("Something new");
    expect(port.objects.get(ID)?.native).toMatchObject({ nameSource: "derived" });
  });

  it("writes the default of a new option only when it changes the value that stands", async () => {
    const port = new FakePort();
    const sync = new ApplianceSync(port);
    // The object is gone, its value still stands and is the default already.
    port.states.set("w.options.one", 3);
    port.acks.set("w.options.one", true);
    port.getResponses.set(`${base}/programs/available/P.A`, {
      key: "P.A",
      options: [
        { key: "X.Option.One", type: "Int", constraints: { default: 3 } },
        { key: "X.Option.Two", type: "Int", constraints: { default: 5 } },
      ],
    });
    await sync.programOptions.activateProgramOptions("w", "HA-1", "P.A");
    expect(port.objects.has("w.options.one")).toBe(true);
    expect(port.stateWrites).toEqual([{ id: "w.options.two", val: 5 }]);
  });
});

describe("ApplianceSync: the unit of a reported number and the order of its writes", () => {
  const unitOf = (port: FakePort, id: string): string | undefined =>
    (port.objects.get(id)?.common as ioBroker.StateCommon | undefined)?.unit;

  it("keeps the unit of a setting when an event names none", async () => {
    const port = new FakePort();
    const key = "Refrigeration.FridgeFreezer.Setting.SetpointTemperatureRefrigerator";
    appliance(port, "HA-1", "Kuehl", { type: "FridgeFreezer", status: [], settings: [{ key, value: 4, unit: "°C" }] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    await notify(sync, [{ key, value: 5 }]);
    const id = "kuehl-1.settings.setpointTemperatureRefrigerator";
    expect(port.states.get(id)).toBe(5);
    expect(unitOf(port, id)).toBe("°C");
  });

  it("keeps the unit of an option when an event names none", async () => {
    const port = new FakePort();
    const key = "Cooking.Oven.Option.SetpointTemperature";
    appliance(port, "HA-1", "Ofen", { type: "Oven", status: [], available: ["P.A"] });
    port.getResponses.set("/api/homeappliances/HA-1/programs/selected", { key: "P.A", options: [] });
    port.getResponses.set("/api/homeappliances/HA-1/programs/available/P.A", {
      key: "P.A",
      options: [{ key, type: "Double", unit: "°C", constraints: { min: 30, max: 250 } }],
    });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    await notify(sync, [{ key, value: 180 }]);
    const id = "ofen-1.options.setpointTemperature";
    expect(port.states.get(id)).toBe(180);
    expect(unitOf(port, id)).toBe("°C");
  });

  it("writes the object once when the answer names another unit", async () => {
    const port = new FakePort();
    const key = "Cooking.Oven.Status.SomethingNew";
    const id = "ofen-1.status.somethingNew";
    appliance(port, "HA-1", "Ofen", { type: "Oven", status: [{ key, value: 5, unit: "°C" }] });
    const sync = new ApplianceSync(port);
    await sync.syncAppliances();
    port.getResponses.set("/api/homeappliances/HA-1/status", { status: [{ key, value: 41, unit: "°F" }] });
    port.extendCalls.length = 0;
    await sync.syncAppliances();
    expect(unitOf(port, id)).toBe("°F");
    expect(port.states.get(id)).toBe(41);
    expect(port.extendCalls.filter(x => x === id)).toHaveLength(1);
  });

  it("a third write waits for the second, also when the first ends in between", async () => {
    const sync = new ApplianceSync(new FakePort()) as unknown as {
      oneAfterAnother(id: string, write: () => Promise<unknown>): Promise<unknown>;
    };
    const order: string[] = [];
    const ends: Array<() => void> = [];
    const write = (name: string) => (): Promise<void> => {
      order.push(name);
      return new Promise(resolve => ends.push(resolve));
    };
    const first = sync.oneAfterAnother("x", write("first"));
    void sync.oneAfterAnother("x", write("second"));
    await flush();
    ends[0]();
    await first;
    await flush();
    void sync.oneAfterAnother("x", write("third"));
    await flush();
    expect(order).toEqual(["first", "second"]);
    ends[1]();
    await flush();
    expect(order).toEqual(["first", "second", "third"]);
    ends[2]();
  });
});

describe("ApplianceSync rules the needle run of 2026-12-31 isolates", () => {
  const base = "/api/homeappliances/HA-1";
  const READY = "BSH.Common.EnumType.OperationState.Ready";
  const wd = (v: string): string => `LaundryCare.WasherDryer.Program.${v}`;
  const warnings = (port: FakePort): string[] => port.logs.filter(l => l.startsWith("warn") || l.startsWith("error"));
  const send = (sync: ApplianceSync, event: string, haId: string | undefined, payload: unknown = {}): void =>
    sync.handleStreamEvent({ event, id: haId, data: JSON.stringify(payload) });
  /**
   * The lifetime counters of one program as the appliance encodes them.
   *
   * @param uid the appliance's program number
   * @param completed how many runs were completed
   * @returns the encoded record
   */
  const counters = (uid: number, completed: number): string =>
    Buffer.from([0x0f, uid >> 8, uid & 0xff, 0, completed, 0, completed, 0, 0, 0x14, 0x64]).toString("base64url");

  describe("stream events", () => {
    it("reads nothing for an appliance it does not know once stopped", async () => {
      const port = new FakePort();
      const sync = new ApplianceSync(port);
      sync.stop();
      send(sync, "CONNECTED", "HA-9");
      send(sync, "PAIRED", "HA-9");
      await flush();
      expect(port.getCalls).toEqual([]);
    });

    it.each(["CONNECTED", "PAIRED"])("reads nothing for a %s that names no appliance", async event => {
      const port = new FakePort();
      const sync = new ApplianceSync(port);
      send(sync, event, undefined);
      await flush();
      expect(port.getCalls).toEqual([]);
    });

    it("says nothing when the read of an appliance it does not know brings no answer", async () => {
      const port = new FakePort();
      const sync = new ApplianceSync(port);
      send(sync, "CONNECTED", "HA-9");
      await flush();
      expect(port.getCalls).toEqual(["/api/homeappliances/HA-9"]);
      expect(warnings(port)).toEqual([]);
    });

    it("keeps what it knows of an appliance whose id only begins like the removed one's", async () => {
      const port = new FakePort();
      const status = [{ key: "BSH.Common.Status.OperationState", value: READY }];
      appliance(port, "HA-1", "Wm", { type: "Washer", status });
      appliance(port, "HA-10", "Wm", { type: "Washer", status });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      expect(port.objects.has("wm-10.status.operationState")).toBe(true);
      send(sync, "DEPAIRED", "HA-1");
      await flush();
      expect(port.objects.has("wm-1")).toBe(false);
      port.extendCalls.length = 0;
      await notify(
        sync,
        [
          { key: "BSH.Common.Status.OperationState", value: READY },
          { key: "BSH.Common.Status.RemoteControlActive", value: true },
        ],
        "HA-10",
      );
      // The known datapoint is not built again, and the new one finds its channel already written.
      expect(port.extendCalls).toEqual(["wm-10.status.remoteControlActive"]);
    });
  });

  describe("the appliance list", () => {
    it("says nothing about an appliance whose objects cannot be written any more while the adapter stops", async () => {
      const port = new FakePort();
      appliance(port, "HA-1", "Oven", { status: [] });
      const sync = new ApplianceSync(port);
      port.extendObject = () => {
        sync.stop();
        return Promise.reject(new Error("the database is closed"));
      };
      await expect(sync.syncAppliances()).resolves.toBe(false);
      expect(warnings(port)).toEqual([]);
    });

    it("reports a pass the stop cut short as not complete and writes no sums for it", async () => {
      const port = new FakePort();
      appliance(port, "HA-1", "Oven", { status: [] });
      const sync = new ApplianceSync(port);
      port.onGet = path => {
        if (path === `${base}/status`) {
          sync.stop();
        }
      };
      await expect(sync.syncAppliances()).resolves.toBe(false);
      expect(port.stateWrites.filter(w => w.id.startsWith("info.devices"))).toEqual([]);
    });

    it.each([
      ["a number for its id", { haId: 4711, name: "Oven", type: "Oven", enumber: "Oven", connected: true }],
      ["no id at all", { name: "Oven", type: "Oven", enumber: "Oven", connected: true }],
    ])("builds nothing for a record that carries %s, and says nothing", async (_case, record) => {
      const port = new FakePort();
      port.getResponses.set("/api/homeappliances", { homeappliances: [record] });
      await expect(new ApplianceSync(port).syncAppliances()).resolves.toBe(true);
      expect([...port.objects.keys()]).toEqual([]);
      expect(warnings(port)).toEqual([]);
    });
  });

  describe("datapoints", () => {
    it("stores that a name comes from the adapter's texts now", async () => {
      const port = new FakePort();
      seed(port, {
        [`${NS}.wm-1`]: {
          type: "device",
          common: { name: "Wm" },
          native: { haId: "HA-1", type: "Washer", enumber: "Wm", idScheme: 3 },
        },
        [`${NS}.wm-1.status.remoteControlActive`]: {
          type: "state",
          common: { name: "Remote control active", type: "boolean", role: "indicator", read: true, write: false },
          native: { bshKey: "BSH.Common.Status.RemoteControlActive", nameSource: "derived" },
        },
      });
      await new ApplianceSync(port).primeFromObjects();
      expect(port.objects.get("wm-1.status.remoteControlActive")?.native).toMatchObject({ nameSource: "i18n" });
    });

    it("keeps the value list of a datapoint when a later answer names none", async () => {
      const port = new FakePort();
      const key = "BSH.Common.Status.OperationState";
      const values = ["BSH.Common.EnumType.OperationState.Ready", "BSH.Common.EnumType.OperationState.Run"];
      appliance(port, "HA-1", "Wm", {
        type: "Washer",
        status: [{ key, value: values[0], constraints: { allowedvalues: values } }],
      });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      const id = "wm-1.status.operationState";
      const shown = (): string[] =>
        Object.keys((port.objects.get(id)?.common as ioBroker.StateCommon).states ?? {}).sort();
      expect(shown()).toEqual(["ready", "run"]);
      port.getResponses.set(`${base}/status`, { status: [{ key, value: values[1] }] });
      await sync.syncAppliances();
      expect(port.states.get(id)).toBe("run");
      expect(shown()).toEqual(["ready", "run"]);
    });

    it("keeps a number a number when an answer carries null for it", async () => {
      const port = new FakePort();
      const key = "LaundryCare.Washer.Status.SomeNumberNoSourceDocuments";
      appliance(port, "HA-1", "Wm", { type: "Washer", status: [{ key, value: 40 }] });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      const id = "wm-1.status.someNumberNoSourceDocuments";
      expect(port.objects.get(id)?.common).toMatchObject({ type: "number" });
      port.getResponses.set(`${base}/status`, { status: [{ key, value: null }] });
      await sync.syncAppliances();
      expect(port.objects.get(id)?.common).toMatchObject({ type: "number" });
    });

    it("asks for no definition of a setting that carries no key", async () => {
      const port = new FakePort();
      appliance(port, "HA-1", "Wm", { type: "Washer", status: [], settings: [{ value: 1 }] });
      await new ApplianceSync(port).syncAppliances();
      expect(port.getCalls.filter(p => p.startsWith(`${base}/settings/`))).toEqual([]);
      expect(warnings(port)).toEqual([]);
    });
  });

  describe("commands and writes", () => {
    it("goes on when the commands come without a list", async () => {
      const port = new FakePort();
      appliance(port, "HA-1", "Oven", { type: "Oven", status: [], available: ["Cooking.Oven.Program.HotAir"] });
      port.getResponses.set(`${base}/commands`, {});
      await new ApplianceSync(port).syncAppliances();
      expect(warnings(port)).toEqual([]);
    });

    it("takes a write to a channel for nothing, without a word", async () => {
      const port = new FakePort();
      appliance(port, "HA-1", "Oven", { type: "Oven", status: [] });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      port.logs.length = 0;
      await sync.handleWrite(`${NS}.oven-1.commands`, true);
      await sync.handleWrite(`${NS}.oven-1.options`, true);
      expect(port.writes).toEqual([]);
      expect(port.logs).toEqual([]);
    });

    it("sends nothing for an appliance it does not know", async () => {
      const port = new FakePort();
      await new ApplianceSync(port).handleWrite(`${NS}.ghost.programs.stop`, true);
      expect(port.writes).toEqual([]);
    });

    it("shows the program that is really selected again after a refused selection", async () => {
      const port = new FakePort();
      const [eco, auto] = ["Eco50", "Auto2"].map(p => `Dishcare.Dishwasher.Program.${p}`);
      appliance(port, "HA-1", "Spueler", { status: [], available: [eco, auto] });
      port.getResponses.set(`${base}/programs/selected`, { key: eco });
      port.getResponses.set(`${base}/programs/available/${eco}`, { key: eco, options: [] });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      port.writeResult = { status: 409, ok: false, data: undefined, error: "SDK.Error.WrongOperationState" };
      port.getCalls.length = 0;
      port.userWrite("spueler-1.programs.selectedProgram", "auto2");
      await sync.handleWrite(`${NS}.spueler-1.programs.selectedProgram`, "auto2");
      expect(port.getCalls).toEqual([`${base}/programs/selected`]);
      expect(port.states.get("spueler-1.programs.selectedProgram")).toBe("eco50");
      expect(port.acks.get("spueler-1.programs.selectedProgram")).toBe(true);
    });

    it("starts without an option whose value is not in its list, and without one that carries no key", async () => {
      const port = new FakePort();
      const option = (native: object): object => ({ type: "state", common: { write: true }, native });
      seed(port, {
        [`${NS}.wm-1`]: { type: "device", common: {}, native: { haId: "HA-1", type: "Washer" } },
        [`${NS}.wm-1.programs.selectedProgram`]: {
          type: "state",
          common: { write: true },
          native: { bshKey: "BSH.Common.Root.SelectedProgram", bshValues: ["LaundryCare.Washer.Program.Cotton"] },
        },
        [`${NS}.wm-1.options.good`]: option({ bshKey: "X.Option.Good" }),
        [`${NS}.wm-1.options.listed`]: option({ bshKey: "X.Option.Listed", bshValues: ["X.EnumType.Listed.One"] }),
        [`${NS}.wm-1.options.noKey`]: option({}),
      });
      port.states.set("wm-1.programs.selectedProgram", "cotton");
      port.states.set("wm-1.options.good", 40);
      port.states.set("wm-1.options.listed", "nine");
      port.states.set("wm-1.options.noKey", 5);
      const sync = new ApplianceSync(port);
      await sync.primeFromObjects();
      await sync.handleWrite(`${NS}.wm-1.programs.start`, true);
      expect(port.writes[0].body?.options).toEqual([{ key: "X.Option.Good", value: 40 }]);
    });
  });

  describe("trees of earlier versions", () => {
    const HA = "012345678901005775";
    const plate = { haId: HA, enumber: "SX87TX02CE/60" };

    it("moves neither an object below an appliance nor a device that names no appliance", async () => {
      const port = new FakePort();
      seed(port, {
        [`${NS}.part.inner`]: { type: "device", common: { name: "Inner" }, native: plate },
        [`${NS}.stranger`]: { type: "device", common: { name: "Stranger" }, native: { enumber: "KG49NSBBF/03" } },
      });
      await new ApplianceSync(port).migrateDeviceIds();
      expect(port.moves).toEqual([]);
      expect(port.extendCalls).toEqual([]);
      expect(warnings(port)).toEqual([]);
    });

    it.each(["sx87tx02ce-60", "sx87tx02ce-60-2"])(
      "keeps the tree named after the E-number (%s) of an appliance's two, the other one only fills in",
      async kept => {
        const port = new FakePort();
        const to = "sx87tx02ce-5775";
        const device = { type: "device", common: { name: "Spüler" }, native: plate };
        seed(port, { [`${NS}.a-dishwasher`]: device, [`${NS}.${kept}`]: device });
        await new ApplianceSync(port).migrateDeviceIds();
        expect(port.moves).toEqual([
          { from: kept, to, fill: false },
          { from: "a-dishwasher", to, fill: true },
        ]);
      },
    );

    it("moves no further tree once the adapter stops", async () => {
      const port = new FakePort();
      seed(port, {
        [`${NS}.oven`]: { type: "device", common: {}, native: { haId: "HA-AAAA1111", enumber: "HB1/01" } },
        [`${NS}.washer`]: { type: "device", common: {}, native: { haId: "HA-BBBB2222", enumber: "WM1/01" } },
      });
      const sync = new ApplianceSync(port);
      const real = port.moveDatapoints.bind(port);
      port.moveDatapoints = (from, to, options) => {
        sync.stop();
        return real(from, to, options);
      };
      await sync.migrateDeviceIds();
      expect(port.moves).toHaveLength(1);
    });

    it("keeps a channel that still holds a datapoint after another one left it", async () => {
      const port = new FakePort();
      const state = (id: string): object => ({
        type: "state",
        common: { name: id, type: "string", role: "text", read: true, write: false },
        native: { bshKey: `BSH.Common.Status.${id}` },
      });
      seed(port, {
        [`${NS}.oven-1`]: { type: "device", common: {}, native: { haId: "HA-1", type: "Oven" } },
        [`${NS}.oven-1.status`]: { type: "channel", common: { name: "Status" }, native: {} },
        [`${NS}.oven-1.status.doorState`]: state("DoorState"),
        [`${NS}.oven-1.status.operationState`]: state("OperationState"),
      });
      await new ApplianceSync(port).migrateRenamedStates();
      expect(port.objects.has("oven-1.status.doorState")).toBe(false);
      expect(port.objects.has("oven-1.status")).toBe(true);
    });

    /**
     * The tree of the previous adapter generation with a room on one of its datapoints, taken over by the new one.
     *
     * @param leaf the old datapoint the room is on
     * @param enums further rooms or functions
     * @returns the port after the take-over
     */
    async function takenOver(leaf: string, enums: Record<string, unknown> = {}): Promise<FakePort> {
      const port = new FakePort();
      const old = `${NS}.${HA}`;
      const state = { type: "state", common: { name: "Old", type: "boolean" }, native: {} };
      seed(port, {
        [old]: { type: "device", common: { name: "Spüler" }, native: {} },
        [`${old}.status.BSH_Common_Status_OperationState`]: state,
        [`${old}.status.${leaf}`]: state,
        ...enums,
        "enum.rooms.kitchen": {
          type: "enum",
          common: { name: "Kitchen", members: [`${old}.status.${leaf}`] },
          native: {},
        },
      });
      const sync = new ApplianceSync(port);
      await sync.sortOutLegacyTrees();
      appliance(port, HA, "Spüler", {
        vib: "SX87TX02CE",
        status: [{ key: "BSH.Common.Status.RemoteControlActive", value: true }],
        settings: [],
        commands: [],
      });
      await sync.syncAppliances();
      return port;
    }
    const room = (port: FakePort): string[] =>
      (port.foreign.get("enum.rooms.kitchen")?.common as { members: string[] }).members;

    it("goes past a room without members when it looks for what hangs on an old tree", async () => {
      const port = await takenOver("BSH_Common_Status_RemoteControlActive", {
        "enum.rooms.attic": { type: "enum", common: { name: "Attic" }, native: {} },
      });
      expect(warnings(port)).toEqual([]);
      expect(room(port)).toEqual([`${NS}.sx87tx02ce-5775.status.remoteControlActive`]);
    });

    it("takes a name that is no key of the old generation for no old datapoint, and says that its room is gone", async () => {
      const port = await takenOver("own_Common_Status_RemoteControlActive");
      expect(room(port)).toEqual([]);
      expect(port.logs.filter(l => l.includes("no counterpart"))).toEqual([
        "info: Spüler (sx87tx02ce-5775): took over the object tree 012345678901005775 of the previous adapter generation" +
          "; 1 datapoint(s) with a room or alias have no counterpart and are gone.",
      ]);
    });
  });

  describe("stored forms", () => {
    const device = {
      type: "device",
      common: { name: "Wd" },
      native: {
        haId: "HA-1",
        type: "WasherDryer",
        enumber: "Wd",
        idScheme: 3,
        settingDefs: { "BSH.Common.Setting.PowerState": { constraints: { access: "readWrite" }, v: 99 } },
      },
    };
    const P = "BSH.Common.EnumType.PowerState";
    const power = {
      type: "state",
      common: {
        name: "Power",
        type: "string",
        role: "text",
        read: true,
        write: true,
        states: { off: "Off", on: "On" },
      },
      native: { bshKey: "BSH.Common.Setting.PowerState", bshValues: [`${P}.Off`, `${P}.On`], nameSource: "i18n" },
    };

    it("brings the lower bound of a stored time to the shown unit, and invents no value where there is none", async () => {
      const port = new FakePort();
      seed(port, {
        [`${NS}.wd-1`]: device,
        [`${NS}.wd-1.options.finishInRelative`]: {
          type: "state",
          common: { type: "number", role: "level", read: true, write: true, unit: "seconds", min: 1800, max: 86400 },
          native: { bshKey: "BSH.Common.Option.FinishInRelative", nameSource: "i18n" },
        },
      });
      await new ApplianceSync(port).primeFromObjects();
      expect(port.objects.get("wd-1.options.finishInRelative")?.common).toMatchObject({
        unit: "min",
        min: 30,
        max: 1440,
      });
      expect(port.stateWrites).toEqual([]);
    });

    it("builds a text that became a switch at start not a second time with the next answer", async () => {
      const port = new FakePort();
      const id = "wd-1.settings.powerState";
      seed(port, { [`${NS}.wd-1`]: device, [`${NS}.${id}`]: power });
      port.states.set(id, "on");
      appliance(port, "HA-1", "Wd", {
        type: "WasherDryer",
        status: [],
        settings: [
          {
            key: "BSH.Common.Setting.PowerState",
            value: `${P}.On`,
            constraints: { allowedvalues: [`${P}.Off`, `${P}.On`], access: "readWrite" },
          },
        ],
      });
      const sync = new ApplianceSync(port);
      await sync.primeFromObjects();
      expect(port.objects.get(id)?.common).toMatchObject({ type: "boolean" });
      port.extendCalls.length = 0;
      await sync.syncAppliances();
      expect(port.extendCalls).not.toContain(id);
    });

    it("goes past a datapoint whose object is gone meanwhile", async () => {
      const port = new FakePort();
      seed(port, { [`${NS}.wd-1`]: device, [`${NS}.wd-1.settings.powerState`]: power });
      port.getObject = () => Promise.resolve(null);
      await new ApplianceSync(port).primeFromObjects();
      expect(port.logs.filter(l => l.includes("to its current form failed"))).toEqual([]);
    });
  });

  describe("programs and their options", () => {
    const TEMPERATURE = "LaundryCare.Washer.Option.Temperature";
    const LEVEL = "LaundryCare.Washer.Option.SomeLevelNoSourceDocuments";
    /**
     * A washer whose programs carry the given option definitions, read once.
     *
     * @param definitions the options of each program, in the order the appliance lists them
     * @returns the port after the pass
     */
    async function washer(definitions: unknown[][]): Promise<FakePort> {
      const port = new FakePort();
      const programs = definitions.map((_, n) => `LaundryCare.Washer.Program.P${n}`);
      appliance(port, "HA-1", "Wm", { type: "Washer", status: [], available: programs });
      programs.forEach((key, n) =>
        port.getResponses.set(`${base}/programs/available/${key}`, { key, options: definitions[n] }),
      );
      await new ApplianceSync(port).syncAppliances();
      return port;
    }
    const temperature = (constraints: object, unit?: string): object => ({
      key: TEMPERATURE,
      type: "Int",
      ...(unit === undefined ? {} : { unit }),
      constraints,
    });

    it("keeps the wider bounds when a later program allows less", async () => {
      const port = await washer([[temperature({ min: 20, max: 90 })], [temperature({ min: 40, max: 60 })]]);
      expect(port.objects.get("wm-1.options.temperature")?.common).toMatchObject({ min: 20, max: 90 });
    });

    it("widens both bounds when a later program allows more", async () => {
      const port = await washer([[temperature({ min: 40, max: 60 })], [temperature({ min: 20, max: 90 })]]);
      expect(port.objects.get("wm-1.options.temperature")?.common).toMatchObject({ min: 20, max: 90 });
    });

    it.each([
      ["unit", { constraints: { min: 20, max: 90, stepsize: 10 } }],
      ["step", { unit: "rpm", constraints: { min: 20, max: 90 } }],
    ])("writes nothing for a later definition that only leaves out the %s", async (_field, later) => {
      const speed = { key: "LaundryCare.Washer.Option.SomeSpeedNoSourceDocuments", type: "Int" };
      const first = { ...speed, unit: "rpm", constraints: { min: 20, max: 90, stepsize: 10 } };
      const port = await washer([[first], [{ ...speed, ...later }]]);
      const id = "wm-1.options.someSpeedNoSourceDocuments";
      expect(port.extendCalls.filter(call => call === id)).toHaveLength(1);
      expect(port.objects.get(id)?.common).toMatchObject({ unit: "rpm", step: 10 });
    });

    it("keeps the cloud's label of a value only an earlier program offers", async () => {
      const level = (name: string, label: string): object => ({
        key: LEVEL,
        type: "LaundryCare.Washer.EnumType.SomeLevel",
        constraints: { allowedvalues: [`LaundryCare.Washer.EnumType.SomeLevel.${name}`], displayvalues: [label] },
      });
      const port = await washer([[level("Alpha", "The first one")], [level("Beta", "The second one")]]);
      expect(
        (port.objects.get("wm-1.options.someLevelNoSourceDocuments")?.common as ioBroker.StateCommon).states,
      ).toEqual({ alpha: "The first one", beta: "The second one" });
    });

    it("goes past a broken entry in a program's options", async () => {
      const port = await washer([[null, temperature({ min: 20, max: 90 }, "°C")]]);
      expect(port.objects.has("wm-1.options.temperature")).toBe(true);
      expect(warnings(port)).toEqual([]);
    });

    it("goes on after a selected program that names no options", async () => {
      const port = new FakePort();
      const eco = "Dishcare.Dishwasher.Program.Eco50";
      appliance(port, "HA-1", "Spueler", { status: [], available: [eco] });
      port.getResponses.set(`${base}/programs/selected`, { key: eco });
      port.getResponses.set(`${base}/programs/active`, { key: eco });
      await new ApplianceSync(port).syncAppliances();
      expect(port.states.get("spueler-1.programs.activeProgram")).toBe("eco50");
      expect(warnings(port)).toEqual([]);
    });

    it("remembers every program Home Connect does not describe, not only the last one", async () => {
      const port = new FakePort();
      const sync = new ApplianceSync(port);
      port.sync = sync;
      const path = (program: string): string => `${base}/programs/available/${encodeURIComponent(program)}`;
      port.unsupportedPaths.add(path("P.One")).add(path("P.Two"));
      for (const program of ["P.One", "P.Two", "P.One", "P.Two"]) {
        await sync.programOptions.activateProgramOptions("wm-1", "HA-1", program);
      }
      expect(port.getCalls).toEqual([path("P.One"), path("P.Two")]);
    });

    it("asks a fridge for no programs", async () => {
      const port = new FakePort();
      appliance(port, "HA-1", "Fridge", { type: "FridgeFreezer", status: [], settings: [] });
      await new ApplianceSync(port).syncAppliances();
      expect(port.getCalls).toContain(`${base}/status`);
      expect(port.getCalls.filter(p => p.includes("/programs"))).toEqual([]);
    });
  });

  describe("decoded program records", () => {
    const DETAILS = "LaundryCare.Common.Status.Program.Details.Program";
    const SUMMARY_KEY = "BSH.Common.Status.ProgramSessionSummary.Latest";
    /**
     * The summary of a finished run.
     *
     * @param program the appliance's number of the program
     * @param start when it began
     * @param end when it ended
     * @returns the summary as the stream hands it over
     */
    const run = (program: number, start: string, end: string): object => ({
      key: SUMMARY_KEY,
      value: JSON.stringify({
        counter: 1,
        start: `2026-09-27T${start}:00.000Z`,
        end: `2026-09-27T${end}:00.000Z`,
        sequence: [{ configuration: { options: [], program }, details: [] }],
      }),
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /**
     * A washer-dryer read in full at 14:00, and what the stream brings it at a given time.
     *
     * @param status what the appliance reports with the first read
     * @returns the port and the stream
     */
    async function washerDryer(
      status: unknown[] = [],
    ): Promise<{ port: FakePort; at: (time: string, ...items: object[]) => Promise<void> }> {
      vi.useFakeTimers();
      vi.setSystemTime(Date.parse("2026-09-27T14:00:00Z"));
      const port = new FakePort();
      appliance(port, "HA-1", "Wt", { type: "WasherDryer", status, available: [wd("Cotton")] });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      const at = async (time: string, ...items: object[]): Promise<void> => {
        vi.setSystemTime(Date.parse(`2026-09-27T${time}:00Z`));
        send(sync, "NOTIFY", "HA-1", { items });
        await vi.advanceTimersByTimeAsync(50);
      };
      return { port, at };
    }
    const active = (program: string): object => ({ key: "BSH.Common.Root.ActiveProgram", value: wd(program) });
    const learned = (port: FakePort): unknown =>
      (port.objects.get("wt-1")?.native as { programUids?: object }).programUids;

    it("holds since when a program runs, however often the appliance names it", async () => {
      const { port, at } = await washerDryer();
      await at("14:36", active("SportShoes"));
      // Named once more long after the run: it still began at 14:36.
      await at("15:30", active("SportShoes"));
      await at("15:31", run(40_001, "14:35", "14:48"));
      expect(learned(port)).toEqual({ 40001: wd("SportShoes") });
    });

    it("says on debug that a number ran as another program than the known one", async () => {
      const { port, at } = await washerDryer();
      await at("14:36", active("SportShoes"));
      await at("14:48", run(40_001, "14:35", "14:48"));
      await at("15:10", active("Wool"));
      await at("15:30", run(40_001, "15:05", "15:30"));
      expect(port.logs).toContain(
        `debug: wt-1: program number 40001 ran as ${wd("Wool")}, but is known as ${wd("SportShoes")} — kept`,
      );
    });

    it("takes a record without a value for nothing it could not read", async () => {
      const { port } = await washerDryer([
        { key: `${DETAILS}01`, value: null },
        { key: SUMMARY_KEY },
        { key: "LaundryCare.Common.Status.Program.History.Uid", value: null },
      ]);
      expect(port.logs.filter(l => l.includes("cannot read yet"))).toEqual([]);
    });

    it("shows at most 200 characters of a record it cannot read", async () => {
      const { port } = await washerDryer([{ key: SUMMARY_KEY, value: "x".repeat(300) }]);
      const line = port.logs.find(l => l.includes("cannot read yet")) ?? "";
      expect(line).toContain(`so it is not shown: ${"x".repeat(200)} — `);
    });

    it("goes on with the settings when the status comes without a list", async () => {
      const port = new FakePort();
      appliance(port, "HA-1", "Wm", {
        type: "Washer",
        settings: [{ key: "BSH.Common.Setting.ChildLock", value: true, constraints: { access: "readWrite" } }],
      });
      port.getResponses.set("/api/homeappliances/HA-1/status", {});
      await new ApplianceSync(port).syncAppliances();
      expect(port.states.get("wm-1.settings.childLock")).toBe(true);
      expect(warnings(port)).toEqual([]);
    });

    it("takes a number written to the selection of an appliance without programs for no program", async () => {
      const port = new FakePort();
      appliance(port, "HA-1", "Kuehl", { type: "FridgeFreezer" });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      port.logs.length = 0;
      await sync.handleWrite(`${NS}.kuehl-1.programs.selectedProgram`, 5);
      expect(port.writes).toEqual([]);
      expect(port.logs).toEqual([
        "debug: Write to kuehl-1.programs.selectedProgram ignored (no matching Home Connect command).",
      ]);
    });

    it("leaves out the explanation of a derived datapoint that has none", async () => {
      const port = new FakePort();
      const key = "Cooking.Hob.Status.Favorite.Suggestion.Program.PanBoost";
      const value = '{"length":1,"list":[{"program":12289,"options":[]}]}';
      appliance(port, "HA-1", "Hob", { type: "Hob", status: [{ key, value }] });
      await new ApplianceSync(port).syncAppliances();
      const common = port.objects.get("hob-1.status.favoriteSuggestionProgramPanBoost")?.common;
      expect(common).toMatchObject({ type: "string", role: "text" });
      expect(common).not.toHaveProperty("desc");
    });

    it("gives two programs of one name two folders — the lower number keeps the plain name", async () => {
      const port = new FakePort();
      seed(port, {
        [`${NS}.wt-1`]: {
          type: "device",
          common: { name: "Wt" },
          native: {
            haId: "HA-1",
            type: "WasherDryer",
            enumber: "Wt",
            idScheme: 3,
            programUids: { 40001: wd("Mix"), 40002: "LaundryCare.Washer.Program.Mix" },
          },
        },
      });
      const status = [
        { key: `${DETAILS}01`, value: counters(40_001, 1) },
        { key: `${DETAILS}02`, value: counters(40_002, 2) },
      ];
      appliance(port, "HA-1", "Wt", { type: "WasherDryer", status });
      const sync = new ApplianceSync(port);
      await sync.primeFromObjects();
      await sync.syncAppliances();
      // Once more, now that both are known: neither changes its folder.
      await sync.syncAppliances();
      expect([...port.objects.keys()].filter(id => /^wt-1\.statistics\.[^.]+$/.test(id)).sort()).toEqual([
        "wt-1.statistics.mix",
        "wt-1.statistics.mix40002",
      ]);
      expect(port.states.get("wt-1.statistics.mix.completed")).toBe(1);
      expect(port.states.get("wt-1.statistics.mix40002.completed")).toBe(2);
    });

    it("builds the statistics folder again for an appliance that is paired again in the same run", async () => {
      const port = new FakePort();
      const status = [{ key: `${DETAILS}01`, value: counters(40_001, 3) }];
      appliance(port, "HA-1", "Wt", { type: "WasherDryer", status });
      const sync = new ApplianceSync(port);
      await sync.syncAppliances();
      send(sync, "DEPAIRED", "HA-1");
      await flush();
      expect(port.objects.has("wt-1.statistics")).toBe(false);
      send(sync, "PAIRED", "HA-1");
      await flush();
      expect(port.objects.get("wt-1.statistics")?.type).toBe("folder");
    });
  });
});
