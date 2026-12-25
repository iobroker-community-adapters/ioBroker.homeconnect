// Fleet master — the release run requires this file byte for byte in every adapter; change it in
// Entwicklung/.consistency-master, never in an adapter.
import {
  ANSWER_MS,
  removeObject,
  reportRemovals,
  REPORT_MS,
  usersOf,
  type Removal,
  type RemovalAdapter,
} from "./object-removal";

/** How the fake answers `deleteAll` per instance: an answer, a rejection, or nothing it understands. */
type Answers = Record<string, unknown>;

/** An instance of another adapter: whether its object carries `common.getHistory`, and its `alive` (undefined: none). */
type Instance = { getHistory?: unknown; alive?: unknown };

const RECORDER: Instance = { getHistory: true, alive: true };
const TELEGRAM: Instance = { alive: true };

/** The other instances of the installation — telegram uses datapoints and records none. */
const INSTANCES: Record<string, Instance> = {
  "history.0": RECORDER,
  "history.1": RECORDER,
  "sql.0": RECORDER,
  "influxdb.0": RECORDER,
  "telegram.0": TELEGRAM,
};

/**
 * An adapter over an object database in memory that writes every call it gets, in order, into `calls`; its timer runs
 * only when the test fires it.
 *
 * @param objects full id → object
 * @param config the two deletion options
 * @param opts what the installation answers
 * @param opts.answers what each recording instance answers to `deleteAll`; an Error rejects
 * @param opts.instances the instances of the installation
 * @param opts.timers whether the adapter hands out timers (false: it stops)
 * @returns the adapter, its calls, the database and a way to fire the pending timer
 */
function fakeAdapter(
  objects: Record<string, unknown>,
  config: RemovalAdapter["config"] = {},
  opts: { answers?: Answers; instances?: Record<string, Instance>; timers?: boolean } = {},
): { adapter: RemovalAdapter; calls: string[]; db: Map<string, unknown>; fire: () => void } {
  const { answers = {}, instances = INSTANCES, timers = true } = opts;
  const calls: string[] = [];
  const db = new Map<string, unknown>(Object.entries(objects));
  let pending: (() => void) | undefined;
  let next = 0;
  const adapter: RemovalAdapter = {
    namespace: "demo.0",
    config,
    log: {
      info: message => calls.push(`info ${message}`),
      debug: message => calls.push(`debug ${message}`),
    },
    getObjectListAsync: params => {
      calls.push(`list ${params.startkey} ${params.endkey}`);
      // the database answers every id between the keys — a sibling with a longer name sorts in there too
      const rows = [...db]
        .filter(([id]) => id >= params.startkey && id <= params.endkey)
        .map(([id, value]) => ({ id, value: structuredClone(value) }));
      return Promise.resolve({ rows });
    },
    getForeignObjectAsync: id => {
      calls.push(`read ${id}`);
      const instance = instances[id.slice("system.adapter.".length)];
      const obj = instance ? { type: "instance", common: { getHistory: instance.getHistory }, native: {} } : null;
      return Promise.resolve(structuredClone(obj));
    },
    getForeignStateAsync: id => {
      calls.push(`read ${id}`);
      const alive = instances[id.slice("system.adapter.".length, -".alive".length)]?.alive;
      return Promise.resolve(alive === undefined ? null : { val: alive, ack: true });
    },
    delObjectAsync: (id, options) => {
      calls.push(`del ${id}${options?.recursive ? " recursive" : ""}`);
      const key = id.startsWith("demo.0.") ? id : `demo.0.${id}`;
      for (const known of [...db.keys()]) {
        if (known === key || (options?.recursive && known.startsWith(`${key}.`))) {
          db.delete(known);
        }
      }
      return Promise.resolve();
    },
    sendToAsync: (instance, command, message, options) => {
      calls.push(`send ${instance} ${command} ${JSON.stringify(message)} ${options.timeout}`);
      const answer = instance in answers ? answers[instance] : { success: true };
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
    setTimeout: (callback, ms) => {
      if (!timers) {
        return undefined;
      }
      next++;
      calls.push(`timer ${next} ${ms}`);
      pending = callback;
      return next as unknown as ioBroker.Timeout;
    },
    clearTimeout: timer => {
      if (timer !== undefined) {
        calls.push(`clear ${String(timer)}`);
      }
    },
  };
  const fire = (): void => {
    const run = pending;
    pending = undefined;
    run?.();
  };
  return { adapter, calls, db, fire };
}

const BOTH = { deleteRecordedStates: true, deleteRecordedHistory: true };
const KEEP = { deleteRecordedStates: false };

const used = (...instances: string[]): unknown => ({
  type: "state",
  common: { name: "x", custom: Object.fromEntries(instances.map(i => [i, { enabled: true, retention: 0 }])) },
});
const plain = { type: "state", common: { name: "x" } };
const device = { type: "device", common: { name: "Dev" } };
const channel = { type: "channel", common: { name: "Ch" } };

/**
 * A device with a channel, a used datapoint and a plain one, and a sibling whose id starts with the same text.
 *
 * @param datapoint the object of the used datapoint
 * @returns full id → object
 */
const tree = (datapoint: unknown): Record<string, unknown> => ({
  "demo.0.dev": device,
  "demo.0.dev.ch": channel,
  "demo.0.dev.ch.power": datapoint,
  "demo.0.dev.ch.name": plain,
  "demo.0.dev.on": plain,
  "demo.0.dev-2": device,
  "demo.0.dev2": device,
});

const nameOf = (i: number): string => `d.p${String(i + 1).padStart(2, "0")}`;
const names = (n: number): string => Array.from({ length: n }, (_, i) => nameOf(i)).join(", ");

/**
 * A device with this many datapoints `d.p01`, `d.p02`, …
 *
 * @param n how many
 * @param datapoint the object of each
 */
const many = (n: number, datapoint: unknown): Record<string, unknown> => ({
  "demo.0.d": device,
  ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`demo.0.${nameOf(i)}`, datapoint])),
});

const starting = (calls: string[], ...words: string[]): string[] =>
  calls.filter(call => words.some(word => call.startsWith(`${word} `)));
const infos = (calls: string[]): string[] => starting(calls, "info").map(call => call.slice("info ".length));
const debugs = (calls: string[]): string[] => starting(calls, "debug").map(call => call.slice("debug ".length));
/**
 * What a removal does to other instances and to its own objects, in order.
 *
 * @param calls every call
 * @returns the messages and the deletes
 */
const actions = (calls: string[]): string[] => starting(calls, "send", "del");

/**
 * Removes one root with everything below it and lets the pass end.
 *
 * @param fake the adapter with its calls
 * @param id the root
 */
async function removeAll(fake: ReturnType<typeof fakeAdapter>, id: string): Promise<Removal> {
  const removal = await removeObject(fake.adapter, id, { recursive: true });
  fake.fire();
  return removal;
}

describe("usersOf — the instances whose entry is switched on", () => {
  it("names every enabled entry of common.custom, sorted", () => {
    expect(usersOf(used("telegram.0", "history.0"))).toEqual(["history.0", "telegram.0"]);
  });

  it("leaves out a switched-off entry, an empty one and a value that is no entry", () => {
    const custom = {
      "history.0": { enabled: false },
      "sql.0": null,
      "influxdb.0": true,
      "history.1": { enabled: true },
    };
    expect(usersOf({ type: "state", common: { custom } })).toEqual(["history.1"]);
  });

  it("finds none without custom, without common, without an object, and on an object that is no datapoint", () => {
    expect(usersOf(plain)).toEqual([]);
    expect(usersOf({ type: "state", common: { custom: "history.0" } })).toEqual([]);
    expect(usersOf({ type: "state" })).toEqual([]);
    expect(usersOf(null)).toEqual([]);
    expect(usersOf(undefined)).toEqual([]);
    expect(usersOf({ type: "channel", common: { custom: { "history.0": { enabled: true } } } })).toEqual([]);
  });
});

describe("removeObject — the first option", () => {
  it("with the defaults deletes a used datapoint with its device in one call, the values stay", async () => {
    const fake = fakeAdapter(tree(used("history.0")));
    expect(await removeAll(fake, "dev")).toEqual({
      removed: ["demo.0.dev", "demo.0.dev.ch", "demo.0.dev.ch.power", "demo.0.dev.ch.name", "demo.0.dev.on"],
      kept: [],
    });
    expect(actions(fake.calls)).toEqual(["del dev recursive"]);
    expect(fake.calls[0]).toBe("list demo.0.dev demo.0.dev.香");
    expect([...fake.db.keys()]).toEqual(["demo.0.dev-2", "demo.0.dev2"]);
  });

  it("switched off keeps the used datapoint and every object above it, the rest goes deepest first", async () => {
    const fake = fakeAdapter(tree(used("history.0", "influxdb.0")), { ...KEEP, deleteRecordedHistory: true });
    expect(await removeAll(fake, "demo.0.dev")).toEqual({
      removed: ["demo.0.dev.ch.name", "demo.0.dev.on"],
      kept: ["demo.0.dev", "demo.0.dev.ch", "demo.0.dev.ch.power"],
      // only the datapoint has a reason: the objects above it stay because of it
      reasons: new Map([["demo.0.dev.ch.power", { users: ["history.0", "influxdb.0"] }]]),
    });
    expect(actions(fake.calls)).toEqual(["del demo.0.dev.ch.name", "del demo.0.dev.on"]);
    expect(fake.db.has("demo.0.dev.ch.power")).toBe(true);
  });

  it("switched off keeps a single used datapoint and deletes a plain one beside it", async () => {
    const { adapter, calls, db } = fakeAdapter(tree(used("history.0")), KEEP);
    expect(await removeObject(adapter, "dev.ch.power")).toEqual({
      removed: [],
      kept: ["demo.0.dev.ch.power"],
      reasons: new Map([["demo.0.dev.ch.power", { users: ["history.0"] }]]),
    });
    expect(await removeObject(adapter, "dev.ch.name")).toEqual({ removed: ["demo.0.dev.ch.name"], kept: [] });
    expect(actions(calls)).toEqual(["del dev.ch.name"]);
    expect(db.has("demo.0.dev.ch.power")).toBe(true);
  });
});

describe("removeObject — the second option", () => {
  it("asks each recorder for each datapoint, one after another, and deletes the objects after every answer", async () => {
    const objects = {
      "demo.0.d": device,
      "demo.0.d.a": used("history.0", "influxdb.0"),
      "demo.0.d.b": used("history.0"),
    };
    const fake = fakeAdapter(objects, BOTH, { answers: { "influxdb.0": { success: true, connection: true } } });
    expect((await removeAll(fake, "d")).kept).toEqual([]);
    expect(actions(fake.calls)).toEqual([
      `send history.0 deleteAll {"id":"demo.0.d.a"} ${ANSWER_MS}`,
      `send influxdb.0 deleteAll {"id":"demo.0.d.a"} ${ANSWER_MS}`,
      `send history.0 deleteAll {"id":"demo.0.d.b"} ${ANSWER_MS}`,
      "del d recursive",
    ]);
    expect(fake.db.size).toBe(0);
  });

  it("sends the next message only after the answer to the one before", async () => {
    const { adapter } = fakeAdapter(many(3, used("history.0")), BOTH);
    let waiting = 0;
    let most = 0;
    const slow: RemovalAdapter = {
      ...adapter,
      sendToAsync: async () => {
        most = Math.max(most, ++waiting);
        await Promise.resolve();
        waiting--;
        return { success: true };
      },
    };
    expect((await removeObject(slow, "d", { recursive: true })).kept).toEqual([]);
    expect(most).toBe(1);
  });

  it("reads the instance object and `alive` of each instance once, also for three datapoints", async () => {
    const fake = fakeAdapter(many(3, used("history.0", "telegram.0")), BOTH);
    await removeAll(fake, "d");
    expect(starting(fake.calls, "read")).toEqual([
      "read system.adapter.history.0",
      "read system.adapter.telegram.0",
      "read system.adapter.history.0.alive",
    ]);
    expect(starting(fake.calls, "send")).toHaveLength(3);
  });

  it("an entry of an adapter that records nothing holds nothing up — alone, beside a recorder, or uninstalled", async () => {
    const objects = {
      "demo.0.d": device,
      "demo.0.d.a": used("telegram.0"),
      "demo.0.d.b": used("history.0", "telegram.0"),
      "demo.0.d.c": used("statistics.0"),
    };
    const fake = fakeAdapter(objects, BOTH);
    expect((await removeAll(fake, "d")).kept).toEqual([]);
    expect(actions(fake.calls)).toEqual([
      `send history.0 deleteAll {"id":"demo.0.d.b"} ${ANSWER_MS}`,
      "del d recursive",
    ]);
    const off = fakeAdapter(objects, KEEP);
    expect((await removeAll(off, "d")).removed).toEqual([]);
    expect(actions(off.calls)).toEqual([]);
  });

  it("asks nobody for a datapoint while one of its recorders does not run", async () => {
    for (const alive of [false, undefined]) {
      const instances = { ...INSTANCES, "sql.0": { getHistory: true, alive } };
      const fake = fakeAdapter({ "demo.0.x": used("history.0", "sql.0") }, BOTH, { instances });
      expect((await removeAll(fake, "x")).kept).toEqual(["demo.0.x"]);
      expect(actions(fake.calls)).toEqual([]);
      expect(debugs(fake.calls)).toEqual(["demo.0.x: sql.0 did not delete its recorded values (not running)"]);
    }
  });

  it("asks every instance that uses a datapoint through a port that reads no object of another adapter", async () => {
    const objects = { "demo.0.x": used("history.0", "telegram.0") };
    const deleted = fakeAdapter(objects, BOTH);
    delete deleted.adapter.getForeignObjectAsync;
    delete deleted.adapter.getForeignStateAsync;
    expect((await removeAll(deleted, "x")).kept).toEqual([]);
    expect(starting(deleted.calls, "read")).toEqual([]);
    expect(actions(deleted.calls)).toEqual([
      `send history.0 deleteAll {"id":"demo.0.x"} ${ANSWER_MS}`,
      `send telegram.0 deleteAll {"id":"demo.0.x"} ${ANSWER_MS}`,
      "del x recursive",
    ]);
    const kept = fakeAdapter(objects, BOTH, { answers: { "telegram.0": new Error("timeout") } });
    delete kept.adapter.getForeignObjectAsync;
    delete kept.adapter.getForeignStateAsync;
    expect((await removeAll(kept, "x")).kept).toEqual(["demo.0.x"]);
  });

  it("asks a recorder through a port that cannot read whether it runs", async () => {
    const instances = { "history.0": { getHistory: true, alive: false } };
    const fake = fakeAdapter({ "demo.0.x": used("history.0") }, BOTH, { instances });
    delete fake.adapter.getForeignStateAsync;
    expect((await removeAll(fake, "x")).kept).toEqual([]);
    expect(starting(fake.calls, "send")).toHaveLength(1);
  });

  it("asks no further recorder of a datapoint once one failed", async () => {
    const fake = fakeAdapter({ "demo.0.x": used("history.0", "sql.0") }, BOTH, {
      answers: { "history.0": { success: false, error: "database is locked" } },
    });
    expect((await removeAll(fake, "x")).kept).toEqual(["demo.0.x"]);
    expect(actions(fake.calls)).toEqual([`send history.0 deleteAll {"id":"demo.0.x"} ${ANSWER_MS}`]);
  });

  it("asks an instance that gave no answer once in a removal; one that answers a failure is asked for each", async () => {
    const silent = fakeAdapter(many(3, used("sql.0")), BOTH, { answers: { "sql.0": new Error("timeout") } });
    expect((await removeAll(silent, "d")).removed).toEqual([]);
    expect(starting(silent.calls, "send")).toHaveLength(1);
    expect(debugs(silent.calls)).toEqual(
      [0, 1, 2].map(i => `demo.0.${nameOf(i)}: sql.0 did not delete its recorded values (timeout)`),
    );
    const failing = fakeAdapter(many(3, used("sql.0")), BOTH, { answers: { "sql.0": { error: "locked" } } });
    expect((await removeAll(failing, "d")).removed).toEqual([]);
    expect(starting(failing.calls, "send")).toHaveLength(3);
  });

  it("counts values as deleted only on a success of a recorder that is connected to its database", async () => {
    const cases: Array<[unknown, string]> = [
      [{ success: true, connected: false }, "not connected to its database"],
      [{ success: true, sqlConnected: false }, "not connected to its database"],
      [{ success: false, connected: false, error: "no pool" }, "no pool"],
      [{ error: 42 }, "no success in the answer"],
      [undefined, "no success in the answer"],
    ];
    for (const [answer, reason] of cases) {
      const fake = fakeAdapter({ "demo.0.x": used("sql.0") }, BOTH, { answers: { "sql.0": answer } });
      expect((await removeAll(fake, "x")).kept).toEqual(["demo.0.x"]);
      expect(debugs(fake.calls)).toEqual([`demo.0.x: sql.0 did not delete its recorded values (${reason})`]);
    }
    const fine = { success: true, connected: true, sqlConnected: true };
    const fake = fakeAdapter({ "demo.0.x": used("sql.0") }, BOTH, { answers: { "sql.0": fine } });
    expect((await removeAll(fake, "x")).removed).toEqual(["demo.0.x"]);
  });

  it("a datapoint that stays keeps every object above it, one whose values are gone goes", async () => {
    const objects = {
      "demo.0.a": used("history.0"),
      "demo.0.a.b": used("sql.0"),
      "demo.0.a.c": used("history.1"),
    };
    const fake = fakeAdapter(objects, BOTH, { answers: { "sql.0": new Error("timeout") } });
    expect(await removeAll(fake, "a")).toEqual({
      removed: ["demo.0.a.c"],
      kept: ["demo.0.a", "demo.0.a.b"],
      // the object above it stays without a reason of its own: its values are gone
      reasons: new Map([["demo.0.a.b", { users: ["sql.0"], refusal: { instance: "sql.0", reason: "timeout" } }]]),
    });
    expect(starting(fake.calls, "del")).toEqual(["del demo.0.a.c"]);
  });
});

describe("removeObject — what it reads and what it leaves alone", () => {
  it("without recursive takes only the object itself and leaves its children", async () => {
    const { adapter, calls, db } = fakeAdapter(tree(used("history.0")), KEEP);
    expect(await removeObject(adapter, "dev")).toEqual({ removed: ["demo.0.dev"], kept: [] });
    expect(actions(calls)).toEqual(["del dev"]);
    expect(db.has("demo.0.dev.ch.power")).toBe(true);
  });

  it("deletes nothing and sends nothing when nothing is there, and skips a row without an object", async () => {
    const { adapter, calls } = fakeAdapter({ "demo.0.gone": null, "demo.0.gone.child": plain });
    expect(await removeObject(adapter, "missing", { recursive: true })).toStrictEqual({ removed: [], kept: [] });
    expect(await removeObject(adapter, "gone")).toEqual({ removed: [], kept: [] });
    expect(actions(calls)).toEqual([]);
  });

  it("deletes what goes deepest first: a channel after its datapoints", async () => {
    const objects = {
      "demo.0.d": device,
      "demo.0.d.x": channel,
      "demo.0.d.x.y": plain,
      "demo.0.d.r": used("history.0"),
    };
    const { adapter, calls } = fakeAdapter(objects, KEEP);
    expect(await removeObject(adapter, "d", { recursive: true })).toEqual({
      removed: ["demo.0.d.x", "demo.0.d.x.y"],
      kept: ["demo.0.d", "demo.0.d.r"],
      reasons: new Map([["demo.0.d.r", { users: ["history.0"] }]]),
    });
    expect(actions(calls)).toEqual(["del demo.0.d.x.y", "del demo.0.d.x"]);
  });

  it("deletes the children of a root that has no object of its own in one recursive call", async () => {
    const { adapter, calls, db } = fakeAdapter({ "demo.0.gone": null, "demo.0.gone.child": plain });
    expect(await removeObject(adapter, "gone", { recursive: true })).toEqual({
      removed: ["demo.0.gone.child"],
      kept: [],
    });
    expect(actions(calls)).toEqual(["del gone recursive"]);
    expect(db.has("demo.0.gone.child")).toBe(false);
  });
});

describe("removeObject — the lines of a pass", () => {
  it("names the used datapoints it deleted, who used them and what became of the recorded values", async () => {
    const objects = {
      "demo.0.d": device,
      "demo.0.d.c": used("telegram.0"),
      "demo.0.d.a": used("history.0"),
      "demo.0.d.b": used("history.0"),
      "demo.0.d.quiet": plain,
    };
    const lead = "Deleted 3 datapoints the adapter no longer provides, used by history.0, telegram.0: d.a, d.b, d.c";
    const kept = fakeAdapter(objects);
    await removeAll(kept, "d");
    expect(infos(kept.calls)).toEqual([`${lead} — recorded values kept in history.0`]);
    const gone = fakeAdapter(objects, BOTH);
    await removeAll(gone, "d");
    expect(infos(gone.calls)).toEqual([`${lead} — recorded values deleted in history.0`]);
    const telegram = fakeAdapter({ "demo.0.x": used("telegram.0") }, BOTH);
    await removeAll(telegram, "x");
    expect(infos(telegram.calls)).toEqual([
      "Deleted 1 datapoint the adapter no longer provides, used by telegram.0: x",
    ]);
  });

  it("names the datapoints the first option keeps — a channel above them does not count", async () => {
    const fake = fakeAdapter({ ...tree(used("history.0")), "demo.0.dev.on": used("telegram.0") }, KEEP);
    await removeAll(fake, "dev");
    expect(infos(fake.calls)).toEqual([
      "Kept 2 datapoints the adapter no longer provides, used by history.0, telegram.0: dev.ch.power, dev.on " +
        "— please check them manually",
    ]);
    const one = fakeAdapter(tree(used("sql.0")), KEEP);
    await removeAll(one, "dev");
    expect(infos(one.calls)).toEqual([
      "Kept 1 datapoint the adapter no longer provides, used by sql.0: dev.ch.power — please check it manually",
    ]);
  });

  it("names the datapoints a recorder did not delete, one line per recorder with its first reason", async () => {
    const objects = {
      "demo.0.d": device,
      "demo.0.d.a": used("sql.0"),
      "demo.0.d.b": used("influxdb.0"),
      "demo.0.d.c": used("influxdb.0"),
      "demo.0.d.e": used("history.0"),
    };
    let asked = 0;
    const answers = {
      get "influxdb.0"(): unknown {
        return { error: `failure ${++asked}` };
      },
    };
    const instances = { ...INSTANCES, "sql.0": { getHistory: true, alive: false } };
    const fake = fakeAdapter(objects, BOTH, { answers, instances });
    await removeAll(fake, "d");
    expect(infos(fake.calls)).toEqual([
      "Deleted 1 datapoint the adapter no longer provides, used by history.0: d.e — recorded values deleted in history.0",
      "Kept 1 datapoint because sql.0 did not delete its recorded values (not running): d.a — please check it manually",
      "Kept 2 datapoints because influxdb.0 did not delete their recorded values (failure 1): d.b, d.c " +
        "— please check them manually",
    ]);
  });

  it("names at most 20 datapoints and all of them in a debug line then", async () => {
    const lead = (n: number): string => `Kept ${n} datapoints the adapter no longer provides, used by telegram.0`;
    const twenty = fakeAdapter(many(20, used("telegram.0")), KEEP);
    await removeAll(twenty, "d");
    expect(infos(twenty.calls)).toEqual([`${lead(20)}: ${names(20)} — please check them manually`]);
    expect(debugs(twenty.calls)).toEqual([]);
    const more = fakeAdapter(many(21, used("telegram.0")), KEEP);
    await removeAll(more, "d");
    expect(infos(more.calls)).toEqual([`${lead(21)}: ${names(20)} and 1 more — please check them manually`]);
    expect(debugs(more.calls)).toEqual([`${lead(21)}: ${names(21)}`]);
  });

  it("collects every removal of a pass into its lines, written when the pass ends", async () => {
    const { adapter, calls, fire } = fakeAdapter(
      { "demo.0.b": used("history.0"), "demo.0.a": used("sql.0"), "demo.0.loose": plain },
      KEEP,
    );
    await removeObject(adapter, "b");
    await removeObject(adapter, "loose");
    await removeObject(adapter, "a");
    expect(starting(calls, "timer", "clear")).toEqual([
      `timer 1 ${REPORT_MS}`,
      "clear 1",
      `timer 2 ${REPORT_MS}`,
      "clear 2",
      `timer 3 ${REPORT_MS}`,
    ]);
    expect(infos(calls)).toEqual([]);
    fire();
    expect(infos(calls)).toEqual([
      "Kept 2 datapoints the adapter no longer provides, used by history.0, sql.0: a, b — please check them manually",
    ]);
  });

  it("names a kept datapoint once per process: the next pass that keeps it again stays silent", async () => {
    const fake = fakeAdapter(tree(used("history.0")), KEEP);
    await removeAll(fake, "dev");
    await removeAll(fake, "dev");
    expect(infos(fake.calls)).toHaveLength(1);
    expect(starting(fake.calls, "timer")).toHaveLength(1);
    const refused = fakeAdapter({ "demo.0.x": used("sql.0") }, BOTH, { answers: { "sql.0": { error: "locked" } } });
    await removeAll(refused, "x");
    await removeAll(refused, "x");
    expect(infos(refused.calls)).toEqual([
      "Kept 1 datapoint because sql.0 did not delete its recorded values (locked): x — please check it manually",
    ]);
    expect(starting(refused.calls, "timer")).toHaveLength(1);
  });

  it("starts the next pass empty — what one line named stands in no later one", async () => {
    const fake = fakeAdapter({ "demo.0.a": used("telegram.0"), "demo.0.b": used("telegram.0") });
    await removeAll(fake, "a");
    await removeAll(fake, "b");
    expect(infos(fake.calls)).toEqual(
      ["a", "b"].map(id => `Deleted 1 datapoint the adapter no longer provides, used by telegram.0: ${id}`),
    );
  });

  // Round 187 (R187-4, hassemu 2026-11-19 06:52): a start that failed after removing a datapoint nobody recorded left
  // the pass's timer open — `terminate` skips the unload that clears it, and the fleet's resource probe reported it
  it("writes nothing and starts no timer when no used datapoint went or stayed", async () => {
    const fake = fakeAdapter(tree(plain), KEEP);
    await removeAll(fake, "dev");
    expect(starting(fake.calls, "timer", "clear", "info", "debug", "read")).toEqual([]);
  });

  it("writes the lines at once while the adapter stops and hands out no timer", async () => {
    const { adapter, calls } = fakeAdapter({ "demo.0.x": used("history.0") }, KEEP, { timers: false });
    await removeObject(adapter, "x");
    expect(infos(calls)).toEqual([
      "Kept 1 datapoint the adapter no longer provides, used by history.0: x — please check it manually",
    ]);
  });

  it("the limits are the fleet's", () => {
    expect(ANSWER_MS).toBe(30_000);
    expect(REPORT_MS).toBe(2_000);
  });
});

describe("reportRemovals — the end of a failed start", () => {
  it("writes the open pass of its instance at once and clears the timer, also of a removal on a port", async () => {
    const { adapter, calls } = fakeAdapter({ "demo.0.x": used("telegram.0") });
    await removeObject(adapter, "x");
    const other = fakeAdapter({ "demo.0.y": used("telegram.0") });
    const foreign: RemovalAdapter = { ...other.adapter, namespace: "demo.1" };
    other.db.set("demo.1.y", used("telegram.0"));
    await removeObject(foreign, "y");
    // not the object the removal ran on, only the same instance
    reportRemovals({ namespace: "demo.0" });
    expect(starting(calls, "timer", "clear", "info")).toEqual([
      `timer 1 ${REPORT_MS}`,
      "clear 1",
      "info Deleted 1 datapoint the adapter no longer provides, used by telegram.0: x",
    ]);
    expect(infos(other.calls)).toEqual([]);
    reportRemovals({ namespace: "demo.0" });
    expect(infos(calls)).toHaveLength(1);
    reportRemovals(foreign);
    expect(infos(other.calls)).toHaveLength(1);
  });

  it("writes nothing once the timer wrote the lines, and lets the adapter go", async () => {
    const fake = fakeAdapter({ "demo.0.x": used("telegram.0") });
    let reached = 0;
    const adapter: RemovalAdapter = {
      ...fake.adapter,
      clearTimeout: () => {
        reached++;
      },
    };
    await removeAll({ ...fake, adapter }, "x");
    reached = 0;
    reportRemovals(adapter);
    expect(infos(fake.calls)).toHaveLength(1);
    expect(reached).toBe(0);
  });
});
