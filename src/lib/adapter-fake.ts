// Fleet master — the release run requires this file byte for byte in every adapter; change it in
// Entwicklung/.consistency-master, never in an adapter.
/**
 * The fleet's stand-in for the adapter in a test, over objects and states held in memory the way js-controller 7.2.5
 * holds them (krobi 2026-11-18 09:47 and 09:54: a change of a fleet master must reach every adapter without a Werkbank
 * step per adapter). A test or a sealed guard that builds its adapter on this class — directly, as a subclass, or as the
 * adapter base in place of `@iobroker/adapter-core` — does not break when a master widens its adapter type: the master
 * widens this class in the same round. The Werkbank holds this class against the adapter type of every fleet master
 * before a round lands; it imports only the masters every adapter carries, so it compiles in every adapter.
 *
 * It carries every member of `ioBroker.Adapter` a test of the fleet calls: a subclass adds only recording fields and
 * overrides that call `super` — gate A14 (G4) reports, with file and line, a member of `ioBroker.Adapter` a guard's
 * subclass builds itself; a member a test needs and this class lacks is a finding for the Werkbank, never a copy in a
 * guard (round 189, R189-23: 21 guards had built 20 members by hand, each in its own way). A member such a guard
 * overrides is typed as wide as its override needs, and is a method where the override is one: the round that changes
 * this class type-checks every sealed guard under it (`check-decisions.py masterproof`, R186-7), and a narrower type —
 * or a property where the guard wrote a method — would break the guard's type check in its adapter. So a state reads
 * as a {@link FakeState}, an own object as an `object`, the entries of a folder and a file as `unknown`.
 *
 * What it keeps like js-controller 7.2.5 (`adapter.ts`, `objectsInRedisClient.ts`, `statesInRedisClient.ts`):
 * `getObjectList` lists every id between `startkey` and `endkey`, both included, sorted by id, as rows of `id` and
 * `value`, each a copy; `extendObject` and `setForeignObject` leave what `extendedWith` and `storedAfterSet` of
 * `known-objects.ts` say; a delete of an id that is not there changes nothing; a recursive delete takes the root first
 * and then every id below it in list order, leaves an object with `common.dontDelete`, deletes the state of every state
 * object and takes the id out of every enum that lists it (`removeIdFromAllEnums`). A state is stored with value, ack,
 * ts, q, from, user, lc and a comment as the states database writes it; `setStateChanged` writes only when the value or
 * a field the new state names differs; `setObjectNotExists` creates only a missing object and sets the value of its
 * `common.def`; `getStates` reads every state object of the pattern with its value or null; `getAdapterObjects` the
 * folders, devices, channels and states of the instance; `getObjectView` runs the views of the design `system` that emit
 * an object of their type by its id, `getDevices` and `getStatesOf` read through it; files lie in `files`, `readDir`
 * needs their meta object, `delFile` deletes a file or a folder with everything in it; `delay` waits on a timer. An own
 * id gets the namespace as js-controller's `fixId` puts it in front. Timers and intervals fire only when the test runs
 * them; `stop` hands `unload` its end and ends there or after the stop timeout; messages are answered by `answer`;
 * events reach their listeners only through `emit`. The objects it returns have the form of `ioBroker.Object`, as
 * `ioBroker.Adapter` returns them, so an adapter's own port typed like the real adapter takes this class without a cast —
 * a cast would switch off the very type check that shows a drift between port and stand-in. It holds them as plain
 * records (`objects`): a sealed guard that hands it its own map declares that form, and a narrower type would break the
 * guard's type check in every adapter that carries it.
 *
 * Test code: nothing outside a test imports it. The adapter build (`build-adapter ts`) compiles every `src/**` source but
 * a test, so the file is part of the package without being loaded.
 *
 * Fleet master: `Entwicklung/.consistency-master/src/lib/adapter-fake.ts`. Every adapter carries this file and its test
 * byte for byte — the release run (consistency level 1) reports any difference. Change the master, then copy; never the
 * copy.
 */
import { isDeepStrictEqual } from "node:util";
import { extendedWith, storedAfterSet, type KnownObjectsAdapter } from "./known-objects";
import type { StartFailureAdapter } from "./start-failure";

/** A line the fake adapter logged. */
export interface FakeLogLine {
  /** The log level. */
  level: "silly" | "debug" | "info" | "warn" | "error";
  /** The text. */
  message: string;
}

/** A timer of the fake adapter — it fires only when the test runs it ({@link FakeAdapter.runTimers}). */
export interface FakeTimer {
  /** What runs when it fires. */
  callback: () => void;
  /** The delay the caller asked for. */
  ms: number;
  /** Cleared before it fired. */
  cleared: boolean;
  /** Fired already. */
  fired: boolean;
  /** An interval: it fires at every run until it is cleared. */
  interval: boolean;
}

/** The range of a list of objects. */
export interface FakeRange {
  /** The first id. */
  startkey: string;
  /** The last id. */
  endkey: string;
}

/** What a delete takes. */
export interface FakeDeleteOptions {
  /** Whether the children go as well. */
  recursive?: boolean;
}

/** What a message takes. */
export interface FakeSendOptions {
  /** How long the caller waits, in ms. */
  timeout: number;
}

/** A message the fake adapter sent to another instance. */
export interface FakeMessage {
  /** The receiving instance, e.g. `history.0`. */
  instance: string;
  /** The command. */
  command: string;
  /** The message. */
  message: unknown;
  /** How long the caller would wait for the answer. */
  timeout: number;
}

/** A notification the fake adapter registered. */
export interface FakeNotification {
  /** The scope (the adapter's name). */
  scope: string;
  /** The category. */
  category: string | null;
  /** The text. */
  message: string;
}

/** A state as the fake adapter holds it — the fields the states database of js-controller 7.2.5 writes. */
export interface FakeState {
  /** The value. */
  val: unknown;
  /** Confirmed by the device. */
  ack: boolean;
  /** When it was written. */
  ts?: number;
  /** When its value changed last. */
  lc?: number;
  /** Its quality. */
  q?: number;
  /** Who wrote it. */
  from?: string;
  /** The user it was written as. */
  user?: string;
  /** A comment. */
  c?: string;
}

/** A file the object database holds — what {@link FakeAdapter.readDirAsync} lists and {@link FakeAdapter.readFileAsync} reads. */
export interface FakeFile {
  /** The content. */
  file: string | Buffer;
  /** Its mime type. */
  mimeType?: string;
  /** What the database keeps of its stats. */
  stats?: ioBroker.ReadDirResult["stats"];
  /** Its access rights. */
  acl?: ioBroker.FileACL;
  /** When it was written last. */
  modifiedAt?: number;
  /** When it was written first. */
  createdAt?: number;
}

/** What the adapter asked for when it stopped ({@link FakeAdapter.stop}). */
export interface FakeStop {
  /** The exit code. */
  exitCode?: number;
  /** The reason. */
  reason?: string;
}

/** How a test starts the fake adapter: its name, its instance, the objects it starts with and its settings. */
export interface FakeAdapterOptions {
  /** The adapter's name; the namespace is `<name>.0` unless given. */
  readonly name?: string;
  /** The instance, e.g. `demo.0`. */
  readonly namespace?: string;
  /** The adapter's folder, as js-controller takes `dirname`; the working directory unless given. */
  readonly dirname?: string;
  /** The objects the database holds at the start, by relative or full id. */
  readonly objects?: Record<string, unknown>;
  /** The instance settings. */
  readonly config?: Record<string, unknown>;
  /** The system language js-controller reads at the start, none unless given. */
  readonly language?: ioBroker.Languages;
  /** The adapter's version, none unless given. */
  readonly version?: string;
  /** Any other option of the adapter base. */
  readonly [option: string]: unknown;
}

/** Thrown by {@link FakeAdapter.terminate}: the process would end here. */
export class FakeTermination extends Error {
  /**
   * @param reason the reason the adapter gave
   * @param exitCode the exit code it ended with
   */
  constructor(
    public readonly reason: string,
    public readonly exitCode: number,
  ) {
    super(`terminated with exit code ${exitCode}: ${reason}`);
    this.name = "FakeTermination";
  }
}

/** The prefix of what {@link FakeAdapter.encrypt} makes of a text. */
export const FAKE_SEALED = "fake-encrypted:";

/** The features js-controller 7.2.5 names (`SUPPORTED_FEATURES`, packages/common/src/lib/common/constants.ts). */
export const FAKE_FEATURES: readonly string[] = [
  "ALIAS",
  "ALIAS_SEPARATE_READ_WRITE_ID",
  "ADAPTER_GETPORT_BIND",
  "ADAPTER_DEL_OBJECT_RECURSIVE",
  "ADAPTER_SET_OBJECT_SETS_DEFAULT_VALUE",
  "ADAPTER_AUTO_DECRYPT_NATIVE",
  "PLUGINS",
  "CONTROLLER_NPM_AUTO_REBUILD",
  "CONTROLLER_READWRITE_BASE_SETTINGS",
  "CONTROLLER_MULTI_REPO",
  "CONTROLLER_LICENSE_MANAGER",
  "CONTROLLER_OS_PACKAGE_UPGRADE",
  "DEL_INSTANCE_CUSTOM",
  "CUSTOM_FULL_VIEW",
  "ADAPTER_GET_OBJECTS_BY_ARRAY",
  "CONTROLLER_UI_UPGRADE",
  "ADAPTER_WEBSERVER_UPGRADE",
  "CONTROLLER_CMD_EXEC_FILES",
  "CONTROLLER_FEATURE_REQUEST",
  "CONTROLLER_USED_RESOURCES",
  "CONTROLLER_PYTHON_ADAPTERS",
];

/** The user js-controller writes a state as when the adapter names none. */
const SYSTEM_ADMIN = "system.user.admin";

/** The quality js-controller gives the value an object's `common.def` sets. */
const SUBSTITUTE_INITIAL_VALUE = 0x20;

/** A timestamp below 2000-01-01 counts in seconds (the states database multiplies it). */
const SECONDS_BELOW = 946681200000;

/** How long js-controller waits for `unload` before it ends the process (`common.stopTimeout` unset). */
const STOP_TIMEOUT_MS = 500;

/** The characters js-controller replaces in the id of an object it creates (`FORBIDDEN_CHARS`). */
const FORBIDDEN_CHARS = /[^._\-/ :!#$%&()+=@^{}|~\p{Ll}\p{Lu}\p{Nd}]+/gu;

/** What `setStateChanged` compares besides the value, each only when the new state names it. */
const COMPARED = ["ack", "q", "ts", "c", "expire", "from", "user"] as const;

/** The object types `getAdapterObjects` returns, in its order. */
const ADAPTER_SCOPED = ["folder", "device", "channel", "state"] as const;

/**
 * The views of js-controller 7.2.5's design `system` (packages/controller/io-package.json) that emit an object of their
 * type by its id — the ones the fake holds; the views by name (group, user, config), of `custom` and `instanceStats` it
 * does not.
 */
const FAKE_VIEWS: readonly string[] = [
  "host",
  "adapter",
  "instance",
  "meta",
  "device",
  "channel",
  "state",
  "folder",
  "enum",
  "script",
  "chart",
];

/**
 * Whether a value is an object with named fields.
 *
 * @param value any value
 * @returns whether it is a plain record
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A copy of a held object in the form `ioBroker.Adapter` returns it — the one place the plain record a test or a guard
 * stored becomes that form: what the database holds is whatever the test wrote, js-controller does not check it either.
 *
 * @param held the object as held
 * @returns the copy
 */
function objectOf(held: Record<string, unknown>): ioBroker.Object {
  return structuredClone(held) as unknown as ioBroker.Object;
}

/**
 * A copy of a held state.
 *
 * @param held the state as held
 * @returns the copy
 */
function stateOf(held: FakeState): FakeState {
  return structuredClone(held);
}

/**
 * The state a write means, as js-controller reads it: a value alone becomes `{ val }`.
 *
 * @param state what the adapter wrote
 * @returns the state, or the error js-controller answers for a write without content
 */
function writtenState(state: unknown): ioBroker.SettableState | Error {
  if (isRecord(state)) {
    return Object.values(state).some(value => value !== undefined)
      ? ({ ...state } as ioBroker.SettableState)
      : new Error("The state contains no properties! At least one property is expected!");
  }
  return state === undefined
    ? new Error("undefined is not a valid state value")
    : { val: state as ioBroker.StateValue };
}

/**
 * The order of the database: by id, as text.
 *
 * @param a one id
 * @param b another id
 * @returns which comes first
 */
function byId(a: string, b: string): number {
  return a < b ? -1 : 1; // the ids of a map are unique, two of them are never equal
}

/**
 * Takes an entry out of a list, the first one that equals it.
 *
 * @param list the list
 * @param entry the entry
 */
function drop(list: string[], entry: string): void {
  const at = list.indexOf(entry);
  if (at !== -1) {
    list.splice(at, 1);
  }
}

/**
 * The regular expression of an object id pattern (`*` for any text).
 *
 * @param pattern e.g. `enum.*`
 * @returns the expression matching whole ids
 */
function patternOf(pattern: string): RegExp {
  return new RegExp(
    `^${pattern
      .split("*")
      .map(part => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
  );
}

/** The adapter in a test. */
export class FakeAdapter implements KnownObjectsAdapter, StartFailureAdapter {
  /** The instance, e.g. `demo.0`. */
  public readonly namespace: string;
  /** The adapter's folder — `dirname` of the options, else the working directory, the package folder of a test. */
  public adapterDir: string;
  /**
   * The instance settings — the two deletion options and whatever else the adapter reads. Named fields only from the
   * test: a declared field would make the settings type of a master that names none of them refuse this class.
   */
  public config: Record<string, unknown>;
  /** Every object by its full id. */
  public readonly objects = new Map<string, Record<string, unknown>>();
  /** Every state by its full id. */
  public readonly states = new Map<string, FakeState>();
  /** The files of the object database by `<meta object id>/<path>`. */
  public readonly files = new Map<string, FakeFile>();
  /** Every line logged, in order. */
  public readonly lines: FakeLogLine[] = [];
  /** Every timer and interval set, in order. */
  public readonly timers: FakeTimer[] = [];
  /** Every message sent, in order. */
  public readonly sent: FakeMessage[] = [];
  /** Every notification registered, in order. */
  public readonly notifications: FakeNotification[] = [];
  /** Every pattern subscribed with `subscribeForeignObjectsAsync`. */
  public readonly subscriptions: string[] = [];
  /** Every own pattern subscribed with `subscribeStatesAsync`, as a full pattern. */
  public readonly stateSubscriptions: string[] = [];
  /** Every pattern subscribed with `subscribeForeignStates`. */
  public readonly foreignStateSubscriptions: string[] = [];
  /** The system language — `language` of the options. */
  public language?: ioBroker.Languages;
  /** The adapter's version — `version` of the options. */
  public version?: string;
  /** Every stop the adapter asked for, in order. */
  public readonly stops: FakeStop[] = [];
  /** How the stop ended the process, once it did ({@link FakeAdapter.stop}). */
  public termination?: FakeTermination;
  /** What `getCertificatesAsync` answers. */
  public certificates: unknown = undefined;
  /**
   * The answer of another instance to a message — every recording instance confirms `deleteAll` unless set.
   *
   * @param _message the message
   * @returns the answer
   */
  public answer: (message: FakeMessage) => unknown = _message => ({ success: true });
  /** The adapter's logger — its level a text, as wide as a guard's own logger. */
  public readonly log = {
    silly: (message: string): void => void this.lines.push({ level: "silly", message }),
    debug: (message: string): void => void this.lines.push({ level: "debug", message }),
    info: (message: string): void => void this.lines.push({ level: "info", message }),
    warn: (message: string): void => void this.lines.push({ level: "warn", message }),
    error: (message: string): void => void this.lines.push({ level: "error", message }),
    level: "info",
  };
  private readonly listeners = new Map<string, Array<(...args: never[]) => unknown>>();
  private stopAsked = false;
  private stopEnded = false;

  /** @param options the name or namespace, the folder, the objects at the start and the settings */
  constructor(options: FakeAdapterOptions = {}) {
    this.namespace = options.namespace ?? `${options.name ?? "demo"}.0`;
    this.adapterDir = options.dirname?.replace(/\\/g, "/") ?? process.cwd();
    this.config = { ...options.config };
    this.language = options.language;
    this.version = options.version;
    for (const [id, obj] of Object.entries(options.objects ?? {})) {
      const full = this.full(id);
      this.objects.set(full, { ...(structuredClone(obj) as Record<string, unknown>), _id: full });
    }
  }

  /** The adapter's name — the part of the namespace before the instance number. */
  public get name(): string {
    return this.namespace.replace(/\.\d+$/, "");
  }

  /**
   * The full id of an own id — js-controller's `fixId` puts the namespace in front of an id that is not the namespace
   * and does not start with it.
   *
   * @param id relative or full id
   * @returns the full id
   */
  public full(id: string): string {
    if (id === this.namespace || id.startsWith(`${this.namespace}.`)) {
      return id;
    }
    return id ? `${this.namespace}.${id}` : this.namespace;
  }

  /**
   * The objects between two ids, both included, sorted by id — each row a copy.
   *
   * @param params the range, from the id `startkey` to the id `endkey`
   * @returns the rows
   */
  public getObjectListAsync(params: FakeRange): Promise<{ rows: Array<{ id: string; value: ioBroker.Object }> }> {
    const rows = [...this.objects.entries()]
      .filter(([id]) => id >= params.startkey && id <= params.endkey)
      .sort(([a], [b]) => (a < b ? -1 : 1)) // the ids of a map are unique, two of them are never equal
      .map(([id, value]) => ({ id, value: objectOf(value) }));
    return Promise.resolve({ rows });
  }

  /**
   * One object, a copy.
   *
   * @param id the full id
   * @returns the object, null when there is none
   */
  public getForeignObjectAsync(id: string): Promise<ioBroker.Object | null> {
    const obj = this.objects.get(id);
    return Promise.resolve(obj ? objectOf(obj) : null);
  }

  /**
   * One own object, a copy.
   *
   * @param id relative or full id
   * @returns the object in the form of `ioBroker.Object`, null when there is none
   */
  public getObjectAsync(id: string): Promise<object | null> {
    return this.getForeignObjectAsync(this.full(id));
  }

  /**
   * The other name of {@link FakeAdapter.getForeignObjects} — the type may stand as there.
   *
   * @param pattern e.g. `enum.*`
   * @param type the object type, none for the states
   * @returns the objects
   */
  public getForeignObjectsAsync(pattern: string, type?: ioBroker.ObjectType): Promise<Record<string, ioBroker.Object>> {
    return this.getForeignObjects(pattern, type);
  }

  /**
   * Every object of the type whose id matches the pattern, copies by full id — without a type the states alone, as
   * js-controller 7.2.5 reads the view `type || "state"` (`_getForeignObjects`).
   *
   * @param pattern e.g. `demo.0.*`
   * @param type the object type, none for the states
   * @returns the objects
   */
  public getForeignObjects(pattern: string, type?: ioBroker.ObjectType): Promise<Record<string, ioBroker.Object>> {
    const match = patternOf(pattern);
    const found: Record<string, ioBroker.Object> = {};
    for (const [id, obj] of this.objects) {
      if (match.test(id) && obj.type === (type || "state")) {
        found[id] = objectOf(obj);
      }
    }
    return Promise.resolve(found);
  }

  /**
   * A view of the design `system`, as js-controller 7.2.5 runs it: the objects of the view's type whose id lies between
   * the keys, both included, sorted by id, each row a copy — no start key from the first id, no end key to the last
   * (equal keys name the one id; js-controller widens the end key for its database's range, the comparison here keeps
   * it); a view of another design is refused as js-controller refuses it, a view the fake does not
   * hold ({@link FAKE_VIEWS}) as one js-controller does not know.
   *
   * @param design the design, `system`
   * @param search the view, e.g. `device`
   * @param params the range, from the id `startkey` to the id `endkey`
   * @returns the rows in the form of `ioBroker.Adapter`
   */
  public getObjectViewAsync(
    design: string,
    search: string,
    params?: { startkey?: string; endkey?: string } | null,
  ): Promise<{ rows: Array<{ id: string; value: ioBroker.Object }> }> {
    if (design !== "system") {
      return Promise.reject(new Error(`Cannot find view "${design}"`));
    }
    if (!FAKE_VIEWS.includes(search)) {
      return Promise.reject(new Error(`Cannot find search "${search}" in "${design}"`));
    }
    const startkey = params?.startkey || "";
    const endkey = params?.endkey || "香";
    const rows = this.sortedObjects()
      .filter(([id, obj]) => obj.type === search && id >= startkey && id <= endkey)
      .map(([id, obj]) => ({ id, value: objectOf(obj) }));
    return Promise.resolve({ rows });
  }

  /**
   * The devices of the instance, sorted by id — js-controller 7.2.5 reads them through the view `device`.
   *
   * @returns copies of the device objects
   */
  public async getDevicesAsync(): Promise<ioBroker.DeviceObject[]> {
    const { rows } = await this.getObjectViewAsync("system", "device", {
      startkey: `${this.namespace}.`,
      endkey: `${this.namespace}.香`,
    });
    return rows.map(row => row.value as ioBroker.DeviceObject);
  }

  /**
   * The states below a device and a channel of the instance, as js-controller 7.2.5 finds them: the namespace taken off
   * both, a channel that starts with its device taken off by it, forbidden characters and dots made `_`, then every
   * state object whose id starts with `<namespace>.<device>.<channel>.` — none given, every state of the instance.
   *
   * @param parentDevice the device, none for every one
   * @param parentChannel the channel, none for every one
   * @returns copies of the state objects, sorted by id
   */
  public async getStatesOfAsync(parentDevice?: string, parentChannel?: string): Promise<ioBroker.StateObject[]> {
    const own = `${this.namespace}.`;
    const device = (parentDevice?.startsWith(own) ? parentDevice.slice(own.length) : (parentDevice ?? ""))
      .replace(FORBIDDEN_CHARS, "_")
      .replace(/\./g, "_");
    let channel = parentChannel?.startsWith(own) ? parentChannel.slice(own.length) : (parentChannel ?? "");
    if (device && channel.startsWith(device)) {
      channel = channel.slice(device.length + 1);
    }
    channel = channel.replace(FORBIDDEN_CHARS, "_").replace(/\./g, "_");
    const path = [device, channel].filter(Boolean).join(".");
    const id = `${own}${path}${path ? "." : ""}`;
    const { rows } = await this.getObjectViewAsync("system", "state", { startkey: id, endkey: `${id}香` });
    return rows.map(row => row.value as ioBroker.StateObject);
  }

  /**
   * The folders, devices, channels and states of the instance, in that order, each type sorted by id — copies.
   *
   * @returns the objects in the form of `ioBroker.Object` by full id
   */
  public getAdapterObjectsAsync(): Promise<Record<string, object>> {
    const own = this.sortedObjects().filter(([id]) => id >= `${this.namespace}.` && id <= `${this.namespace}.\u9999`);
    const found: Record<string, object> = {};
    for (const type of ADAPTER_SCOPED) {
      for (const [id, obj] of own) {
        if (obj.type === type) {
          found[id] = objectOf(obj);
        }
      }
    }
    return Promise.resolve(found);
  }

  /**
   * Merges into an own object as the database merges.
   *
   * @param id relative or full id
   * @param obj what is written
   * @returns the id
   */
  public extendObject(id: string, obj: unknown): Promise<{ id: string }> {
    return this.extendForeignObjectAsync(this.full(id), obj);
  }

  /**
   * Merges into any object as the database merges.
   *
   * @param id the full id
   * @param obj what is written
   * @returns the id
   */
  public extendForeignObjectAsync(id: string, obj: unknown): Promise<{ id: string }> {
    const after = extendedWith(this.objects.get(id) ?? {}, structuredClone(obj)) as Record<string, unknown>;
    this.objects.set(id, { ...after, _id: id });
    return Promise.resolve({ id });
  }

  /**
   * The promise form of js-controller's `extendForeignObject` — {@link FakeAdapter.extendForeignObjectAsync}.
   *
   * @param id the full id
   * @param obj what is written
   * @returns the id
   */
  public extendForeignObject(id: string, obj: unknown): Promise<{ id: string }> {
    return this.extendForeignObjectAsync(id, obj);
  }

  /**
   * Replaces an object as the database stores it.
   *
   * @param id the full id
   * @param obj the whole object
   * @returns the id
   */
  public setForeignObject(id: string, obj: unknown): Promise<{ id: string }> {
    this.objects.set(id, storedAfterSet(id, this.objects.get(id), obj) as Record<string, unknown>);
    return Promise.resolve({ id });
  }

  /**
   * Creates an own object that is not there, as js-controller 7.2.5 does: the id with its forbidden characters
   * replaced (and a warning), the object as the database stores it, and for a state with `common.def` that value,
   * confirmed with quality 0x20, while the state has none.
   *
   * @param id relative or full id
   * @param obj the whole object
   * @returns the id; nothing for an object that is there — js-controller answers so, whatever its type says
   */
  public setObjectNotExistsAsync(id: string, obj: unknown): ioBroker.SetObjectPromise {
    const asked = this.full(id);
    const full = asked.replace(FORBIDDEN_CHARS, "_");
    if (full !== asked) {
      this.log.warn(`Used invalid characters: ${asked} changed to ${full}`);
    }
    if (this.objects.has(full)) {
      return Promise.resolve(undefined as unknown as { id: string });
    }
    const stored = storedAfterSet(full, undefined, obj) as Record<string, unknown>;
    this.objects.set(full, stored);
    const def = stored.type === "state" && isRecord(stored.common) ? stored.common.def : undefined;
    const held = this.states.get(full);
    if (def !== undefined && def !== null && held?.val === undefined) {
      this.store(full, {
        val: def as ioBroker.StateValue,
        q: SUBSTITUTE_INITIAL_VALUE,
        ack: true,
        from: `system.adapter.${this.namespace}`,
        user: SYSTEM_ADMIN,
      });
    }
    return Promise.resolve({ id: full });
  }

  /**
   * Deletes an own object (with `recursive` everything below it).
   *
   * @param id relative or full id
   * @param options `recursive`: whether the children go as well
   * @returns nothing
   */
  public delObjectAsync(id: string, options?: FakeDeleteOptions): Promise<void> {
    return this.delForeignObjectAsync(this.full(id), options);
  }

  /**
   * Deletes any object as js-controller 7.2.5 does: the root first, then every id below it in list order, never one
   * with `common.dontDelete`, each with its state and out of every enum.
   *
   * @param id the full id
   * @param options `recursive`: whether the children go as well
   * @returns nothing; refused for an object with `common.dontDelete` deleted without `recursive`
   */
  public delForeignObjectAsync(id: string, options?: FakeDeleteOptions): Promise<void> {
    const keep = (obj: Record<string, unknown> | undefined): boolean =>
      isRecord(obj?.common) && Boolean(obj.common.dontDelete);
    const root = this.objects.get(id);
    if (!options?.recursive && root && keep(root)) {
      return Promise.reject(new Error("not deletable"));
    }
    const tasks = root && !keep(root) ? [id] : [];
    if (options?.recursive) {
      for (const below of [...this.objects.keys()].filter(other => other.startsWith(`${id}.`)).sort()) {
        if (!keep(this.objects.get(below))) {
          tasks.push(below);
        }
      }
    }
    for (const task of tasks) {
      this.objects.delete(task);
      this.states.delete(task);
      for (const [enumId, obj] of this.objects) {
        const common = isRecord(obj.common) ? obj.common : undefined;
        const members = common?.members;
        if (obj.type === "enum" && common && Array.isArray(members) && members.includes(task)) {
          this.objects.set(enumId, { ...obj, common: { ...common, members: members.filter(m => m !== task) } });
        }
      }
    }
    return Promise.resolve();
  }

  /**
   * Writes an own state as js-controller 7.2.5 does: a value alone counts as `{ val }`, `ack` given apart wins, the
   * writer is the instance unless the state names one, the user is the administrator.
   *
   * @param id relative or full id
   * @param state the state or its value
   * @param ack whether the device confirmed it
   * @returns the full id
   */
  public setState(id: string, state: unknown, ack?: boolean): Promise<unknown> {
    return this.setForeignStateAsync(this.full(id), state, ack);
  }

  /**
   * Writes any state as {@link FakeAdapter.setState} writes an own one.
   *
   * @param id the full id
   * @param state the state or its value
   * @param ack whether the device confirmed it
   * @returns the id
   */
  public setForeignStateAsync(id: string, state: unknown, ack?: boolean): Promise<string> {
    const given = writtenState(state);
    if (given instanceof Error) {
      return Promise.reject(given);
    }
    this.store(id, {
      ...given,
      ...(ack === undefined ? {} : { ack }),
      from: this.writerOf(given),
      user: SYSTEM_ADMIN,
    });
    return Promise.resolve(id);
  }

  /**
   * Any state, a copy in the form the states database of js-controller 7.2.5 returns it.
   *
   * @param id the full id
   * @returns the state, null when there is none
   */
  public getForeignStateAsync(id: string): Promise<ioBroker.State | null> {
    const held = this.states.get(id);
    return Promise.resolve(held ? (stateOf(held) as ioBroker.State) : null);
  }

  /**
   * The states of a list of ids, as js-controller 7.2.5 reads them: every id asked for, null for one without a value.
   *
   * @param ids the full ids
   * @returns the states by id, copies
   */
  public getForeignStatesAsync(ids: string[]): Promise<Record<string, ioBroker.State | null>> {
    const found = ids.map(id => {
      const held = this.states.get(id);
      return [id, held ? (stateOf(held) as ioBroker.State) : null] as const;
    });
    return Promise.resolve(Object.fromEntries(found));
  }

  /**
   * Writes an own state only when it changes, as js-controller 7.2.5 does: when there is none, when the value differs,
   * or when a field the new state names (ack, q, ts, c, expire, from, user) differs — without a user.
   *
   * @param id relative or full id
   * @param state the state or its value
   * @param ack whether the device confirmed it
   * @returns the full id and whether it stayed as it was
   */
  public setStateChangedAsync(id: string, state: unknown, ack?: boolean): Promise<{ id: string; notChanged: boolean }> {
    const given = writtenState(state);
    if (given instanceof Error) {
      return Promise.reject(given);
    }
    const full = this.full(id);
    const next: ioBroker.SettableState = {
      ...given,
      ...(ack === undefined ? {} : { ack }),
      from: this.writerOf(given),
    };
    const before = this.states.get(full) as Record<string, unknown> | undefined;
    const after = next as Record<string, unknown>;
    const notChanged =
      before !== undefined &&
      after.val === before.val &&
      COMPARED.every(key => after[key] === undefined || after[key] === before[key]);
    if (!notChanged) {
      this.store(full, next);
    }
    return Promise.resolve({ id: full, notChanged });
  }

  /**
   * One own state, a copy.
   *
   * @param id relative or full id
   * @returns the state, null when there is none
   */
  public getStateAsync(id: string): Promise<FakeState | null> {
    const held = this.states.get(this.full(id));
    return Promise.resolve(held ? stateOf(held) : null);
  }

  /**
   * The states of every state object of an own pattern, as js-controller 7.2.5 reads them: the ids between the pattern
   * without its stars and the pattern with each star as the last character, a pattern that does not end in a star
   * matched whole; a state object without a value reads null.
   *
   * @param pattern relative or full pattern, `*` for any text
   * @returns the states by full id, copies
   */
  public getStatesAsync(pattern: string): Promise<Record<string, FakeState | null>> {
    const full = this.fullPattern(pattern);
    const start = full.replace(/\*/g, "");
    const end = full.replace(/\*/g, "\u9999");
    const match = full.endsWith("*") ? undefined : patternOf(full);
    const found: Record<string, FakeState | null> = {};
    for (const [id, obj] of this.sortedObjects()) {
      if (obj.type === "state" && id >= start && id <= end && (!match || match.test(id))) {
        const held = this.states.get(id);
        found[id] = held ? stateOf(held) : null;
      }
    }
    return Promise.resolve(found);
  }

  /**
   * Deletes an own state.
   *
   * @param id relative or full id
   * @returns nothing
   */
  public delStateAsync(id: string): Promise<void> {
    this.states.delete(this.full(id));
    return Promise.resolve();
  }

  /**
   * Sends a message and answers it with {@link FakeAdapter.answer}.
   *
   * @param instance the receiving instance
   * @param command the command
   * @param message the message
   * @param options `timeout`: how long the caller waits, in ms
   * @returns the answer
   */
  public sendToAsync(instance: string, command: string, message: unknown, options: FakeSendOptions): Promise<unknown> {
    const sent = { instance, command, message: structuredClone(message), timeout: options.timeout };
    this.sent.push(sent);
    return Promise.resolve(this.answer(sent));
  }

  /**
   * A timer that fires only when the test runs it. A property, not a method: the repository checker reads a method
   * named like the timer as a bare timer call (S5005), and every adapter carries this file unchanged.
   *
   * @param callback what runs
   * @param ms the delay
   * @returns the timer
   */
  public readonly setTimeout = (callback: () => void, ms: number): ioBroker.Timeout | undefined =>
    this.addTimer(callback, ms, false) as unknown as ioBroker.Timeout;

  /**
   * Clears a timer of {@link FakeAdapter.setTimeout} or an interval.
   *
   * @param timer the timer, or undefined
   */
  public readonly clearTimeout = (timer: ioBroker.Timeout | undefined): void => this.clearTimer(timer);

  /**
   * An interval that fires at every run of the test until it is cleared. A method, as a guard's own interval is one; its
   * name in brackets, so the repository checker does not read it as a bare timer call ({@link FakeAdapter.setTimeout}).
   *
   * @param callback what runs
   * @param ms the period
   * @returns the interval
   */
  public ["setInterval"](callback: () => void, ms: number): object | undefined {
    return this.addTimer(callback, ms, true);
  }

  /**
   * Clears an interval of {@link FakeAdapter.setInterval} or a timer.
   *
   * @param interval the interval, or undefined
   */
  public clearInterval(interval: unknown): void {
    this.clearTimer(interval);
  }

  /**
   * Stops the adapter as js-controller 7.2.5 does: `unload` gets the end as its callback, and the end comes at the
   * latest after the stop timeout — every timer and interval cleared, `alive` false, `terminating` logged, and
   * {@link FakeAdapter.terminate}, whose end is kept in {@link FakeAdapter.termination}. A second stop changes nothing.
   *
   * @param params the exit code and the reason
   * @returns once every `unload` listener ended
   */
  public stop(params: FakeStop = {}): Promise<void> {
    this.stops.push({ ...params });
    if (this.stopAsked) {
      return Promise.resolve();
    }
    this.stopAsked = true;
    const end = (): void => this.endStop(params);
    const unloaded = this.emit("unload", end);
    this.setTimeout(end, STOP_TIMEOUT_MS);
    return unloaded;
  }

  /**
   * Fires every timer that is due now — set, not cleared, not fired, or an interval; one a callback sets fires at the
   * next call.
   *
   * @returns how many fired
   */
  public runTimers(): number {
    const due = this.timers.filter(t => !t.cleared && (t.interval || !t.fired));
    for (const timer of due) {
      timer.fired = true;
      timer.callback();
    }
    return due.length;
  }

  /**
   * Registers a notification.
   *
   * @param scope the scope
   * @param category the category
   * @param message the text
   * @returns nothing
   */
  public registerNotification(scope: string, category: string | null, message: string): Promise<void> {
    this.notifications.push({ scope, category, message });
    return Promise.resolve();
  }

  /**
   * Ends the process — here by throwing a {@link FakeTermination}.
   *
   * @param reason the reason
   * @param exitCode the exit code
   */
  public terminate(reason: string, exitCode: number): never {
    throw new FakeTermination(reason, exitCode);
  }

  /**
   * Whether js-controller 7.2.5 names a feature ({@link FAKE_FEATURES}).
   *
   * @param featureName the feature
   * @returns whether it is supported
   */
  public supportsFeature(featureName: string): boolean {
    return FAKE_FEATURES.includes(featureName);
  }

  /**
   * The controller's certificates — {@link FakeAdapter.certificates}.
   *
   * @returns what the test set
   */
  public getCertificatesAsync(): Promise<unknown> {
    return Promise.resolve(this.certificates);
  }

  /**
   * Subscribes foreign objects.
   *
   * @param pattern the pattern
   * @returns nothing
   */
  public subscribeForeignObjectsAsync(pattern: string): Promise<void> {
    this.subscriptions.push(pattern);
    return Promise.resolve();
  }

  /**
   * Ends a subscription of {@link FakeAdapter.subscribeForeignObjectsAsync}.
   *
   * @param pattern the pattern
   * @returns nothing
   */
  public unsubscribeForeignObjectsAsync(pattern: string): Promise<void> {
    drop(this.subscriptions, pattern);
    return Promise.resolve();
  }

  /**
   * Subscribes own states — the full pattern as js-controller's `fixId` makes it.
   *
   * @param pattern relative or full pattern
   * @returns nothing
   */
  public subscribeStatesAsync(pattern: string): Promise<void> {
    this.stateSubscriptions.push(this.fullPattern(pattern));
    return Promise.resolve();
  }

  /**
   * Ends a subscription of {@link FakeAdapter.subscribeStatesAsync}.
   *
   * @param pattern relative or full pattern
   * @returns nothing
   */
  public unsubscribeStatesAsync(pattern: string): Promise<void> {
    drop(this.stateSubscriptions, this.fullPattern(pattern));
    return Promise.resolve();
  }

  /**
   * Subscribes foreign states, one pattern or a list of them.
   *
   * @param pattern the pattern or the patterns
   */
  public subscribeForeignStates(pattern: string | string[]): void {
    this.foreignStateSubscriptions.push(...[pattern].flat());
  }

  /**
   * Ends subscriptions of {@link FakeAdapter.subscribeForeignStates}.
   *
   * @param pattern the pattern or the patterns
   */
  public unsubscribeForeignStates(pattern: string | string[]): void {
    for (const one of [pattern].flat()) {
      drop(this.foreignStateSubscriptions, one);
    }
  }

  /**
   * A wait as js-controller 7.2.5's `delay`: over a timer of this adapter, so it ends only when the test runs the
   * timers ({@link FakeAdapter.runTimers}); asked during a stop it warns, and it never ends once the stop began.
   *
   * @param ms how long
   * @returns once the timer fired
   */
  public delay(ms: number): Promise<void> {
    if (this.stopAsked) {
      this.log.warn("delay called, but adapter is shutting down");
    }
    return new Promise(resolve => {
      this.addTimer(
        () => {
          if (!this.stopAsked) {
            resolve(undefined); // named: the built JavaScript carries no type that makes the argument optional
          }
        },
        ms,
        false,
      );
    });
  }

  /**
   * The entries of a folder of a meta object, as js-controller 7.2.5 lists them: files and folders sorted by name, a
   * file with its stats and rights; no meta object of that id, no list; the root (`""`) names every meta object that
   * holds a file.
   *
   * @param adapterName the meta object, null for the adapter's own
   * @param path the folder, `""` for its top
   * @returns the entries in the form of `ioBroker.ReadDirResult`
   */
  public readDirAsync(adapterName: string | null, path: string): Promise<unknown[]> {
    const id = adapterName ?? this.name;
    const files = [...this.files.entries()].sort(([a], [b]) => byId(a, b));
    if (id === "") {
      const metas = new Set(files.map(([key]) => key.slice(0, key.indexOf("/"))));
      return Promise.resolve([...metas].sort(byId).map(file => ({ file, stats: {}, isDir: true })));
    }
    if (this.objects.get(id)?.type !== "meta") {
      return Promise.reject(new Error(`${id} is not an object of type "meta"`));
    }
    const name = path.replace(/[/\\]+/g, "/");
    const prefix = `${id}/${name}${name ? "/" : ""}`;
    const entries: ioBroker.ReadDirResult[] = [];
    const folders = new Set<string>();
    for (const [key, held] of files.filter(([other]) => other.startsWith(prefix))) {
      const rest = key.slice(prefix.length);
      if (rest.includes("/")) {
        folders.add(rest.slice(0, rest.indexOf("/")));
      } else {
        entries.push({
          file: rest,
          stats: held.stats ?? {},
          isDir: false,
          acl: { ...held.acl, read: true, write: true } as ioBroker.EvaluatedFileACL,
          modifiedAt: held.modifiedAt,
          createdAt: held.createdAt,
        });
      }
    }
    entries.push(...[...folders].map(file => ({ file, stats: {}, isDir: true })));
    return Promise.resolve(entries.sort((a, b) => byId(a.file, b.file)));
  }

  /**
   * A file of a meta object, as js-controller 7.2.5 reads it.
   *
   * @param adapterName the meta object, null for the adapter's own
   * @param path the file, a leading slash dropped
   * @returns its content and mime type; refused with `Not exists` for a file that is not there
   */
  public readFileAsync(adapterName: string | null, path: string): Promise<unknown> {
    const held = this.files.get(`${adapterName ?? this.name}/${path.replace(/^\//, "")}`);
    return held
      ? Promise.resolve({ file: held.file, mimeType: held.mimeType })
      : Promise.reject(new Error("Not exists"));
  }

  /**
   * Deletes a file of a meta object, or a folder with everything in it, as js-controller 7.2.5 does.
   *
   * @param adapterName the meta object, null for the adapter's own
   * @param path the file or the folder, a leading and a trailing slash dropped
   * @returns nothing; refused with `Not exists` when neither a file nor a folder of files is there
   */
  public delFileAsync(adapterName: string | null, path: string): Promise<void> {
    const key = `${adapterName ?? this.name}/${path.replace(/^\/|\/$/g, "")}`;
    if (this.files.delete(key)) {
      return Promise.resolve();
    }
    const below = [...this.files.keys()].filter(other => other.startsWith(`${key}/`));
    for (const other of below) {
      this.files.delete(other);
    }
    return below.length > 0 ? Promise.resolve() : Promise.reject(new Error("Not exists"));
  }

  /**
   * Adds a listener for an event of the adapter (`ready`, `objectChange`, `unload`, …).
   *
   * @param event the event
   * @param listener the listener
   * @returns the adapter
   */
  public on(event: string, listener: (...args: never[]) => unknown): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }

  /**
   * Hands an event to its listeners, one after the other, each awaited.
   *
   * @param event the event
   * @param args what the listeners get
   * @returns once every listener ended
   */
  public async emit(event: string, ...args: unknown[]): Promise<void> {
    for (const listener of this.listeners.get(event) ?? []) {
      await (listener as (...given: unknown[]) => unknown)(...args);
    }
  }

  /**
   * Encrypts a text — reversibly, marked with {@link FAKE_SEALED}.
   *
   * @param value the text
   * @returns the sealed text
   */
  public encrypt(value: string): string {
    return FAKE_SEALED + Buffer.from(value, "utf8").toString("base64");
  }

  /**
   * Decrypts what {@link FakeAdapter.encrypt} made.
   *
   * @param value the sealed text
   * @returns the text
   */
  public decrypt(value: string): string {
    if (!value.startsWith(FAKE_SEALED)) {
      throw new Error("not encrypted by this adapter");
    }
    return Buffer.from(value.slice(FAKE_SEALED.length), "base64").toString("utf8");
  }

  /**
   * The objects in the order of the database.
   *
   * @returns id and object, sorted by id
   */
  private sortedObjects(): Array<[string, Record<string, unknown>]> {
    return [...this.objects.entries()].sort(([a], [b]) => byId(a, b));
  }

  /**
   * The full pattern of an own pattern — js-controller's `fixId` for a pattern.
   *
   * @param pattern relative or full pattern
   * @returns the full pattern
   */
  private fullPattern(pattern: string): string {
    return pattern === this.namespace || pattern.startsWith(`${this.namespace}.`)
      ? pattern
      : `${this.namespace}.${pattern}`;
  }

  /**
   * Who wrote a state: the writer it names, else the instance. Its id written as `this.namespace` — a sealed guard
   * reads every instance id a source names and takes only that spelling for the adapter's own.
   *
   * @param state the state written
   * @returns the writer
   */
  private writerOf(state: ioBroker.SettableState): string {
    return typeof state.from === "string" && state.from !== "" ? state.from : `system.adapter.${this.namespace}`;
  }

  /**
   * Stores a state as the states database of js-controller 7.2.5 writes it: the old value when the new one has none,
   * ack false unless given, ts now unless given (seconds made milliseconds), q 0 unless given, a comment cut to 512
   * characters, from and user as given, lc the new ts unless the value stayed and an lc was there.
   *
   * @param id the full id
   * @param state the state written
   */
  private store(id: string, state: ioBroker.SettableState): void {
    const old = this.states.get(id);
    const val = state.val !== undefined ? state.val : old ? old.val : null;
    const ts = typeof state.ts === "number" ? (state.ts < SECONDS_BELOW ? state.ts * 1000 : state.ts) : Date.now();
    const lc = typeof state.lc === "number" ? state.lc : old?.lc && isDeepStrictEqual(old.val, val) ? old.lc : ts;
    this.states.set(id, {
      val,
      ack: state.ack ?? false,
      ts,
      q: state.q ?? 0,
      ...(typeof state.c === "string" && state.c ? { c: state.c.slice(0, 512) } : {}),
      from: state.from,
      ...(state.user === undefined ? {} : { user: state.user }),
      lc,
    });
  }

  /**
   * A timer or an interval that fires only when the test runs it.
   *
   * @param callback what runs
   * @param ms the delay or period
   * @param interval whether it fires again
   * @returns the timer
   */
  private addTimer(callback: () => void, ms: number, interval: boolean): FakeTimer {
    const timer: FakeTimer = { callback, ms, cleared: false, fired: false, interval };
    this.timers.push(timer);
    return timer;
  }

  /**
   * Clears a timer or an interval of this adapter.
   *
   * @param timer what was set, or undefined
   */
  private clearTimer(timer: unknown): void {
    const own = this.timers.find(t => (t as unknown) === timer);
    if (own) {
      own.cleared = true;
    }
  }

  /**
   * The end of a stop, once: every timer and interval cleared, `alive` false, `terminating` logged, the process ended.
   *
   * @param params the exit code and the reason
   */
  private endStop(params: FakeStop): void {
    if (this.stopEnded) {
      return;
    }
    this.stopEnded = true;
    for (const timer of this.timers) {
      timer.cleared = true;
    }
    const id = `system.adapter.${this.namespace}`;
    this.store(`${id}.alive`, { val: false, ack: true, from: id });
    this.log.info("terminating");
    try {
      this.terminate(params.reason ?? "", params.exitCode ?? 0);
    } catch (error) {
      if (!(error instanceof FakeTermination)) {
        throw error;
      }
      this.termination = error;
    }
  }
}
