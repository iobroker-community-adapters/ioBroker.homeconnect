import {
  journalTarget,
  keepSeriesUnder,
  moveDatapoints,
  movedId,
  movedObject,
  movedValue,
  replaceDatapoints,
  resumeMoves,
  type DatapointMove,
  type DatapointMoveAdapter,
  type MovedValue,
  type MoveRemove,
  type MoveReport,
  type MoveResult,
} from "./datapoint-move";
import type { RemovalAdapter } from "./object-removal";

type Obj = Record<string, unknown> & {
  type?: string;
  common?: Record<string, unknown>;
  native?: Record<string, unknown>;
};

/**
 * A recorder as history, influxdb and sql run one (their `objectChange`, history 80911e8 `src/main.ts`): it holds a
 * recording under its alias id, and an object that ends — deleted, or its recording switched off — takes the entry of
 * its series away, whichever object wrote it last.
 *
 * @param instance the recorder's instance, its key in `common.custom`
 */
function fakeRecorder(instance: string): {
  change: (id: string, obj: Obj | undefined) => void;
  seriesOf: (id: string) => string[];
} {
  const alias = new Map<string, string>();
  const entries = new Set<string>();
  return {
    change: (id, obj): void => {
      const former = alias.get(id) ?? id;
      const custom = obj?.common?.custom as Record<string, { enabled?: boolean; aliasId?: string } | null> | undefined;
      const settings = custom?.[instance];
      alias.delete(id);
      if (!settings?.enabled) {
        entries.delete(former);
        return;
      }
      if (settings.aliasId) {
        alias.set(id, settings.aliasId);
      }
      entries.add(alias.get(id) ?? id);
    },
    seriesOf: (id): string[] => {
      const series = alias.get(id) ?? id;
      return entries.has(series) ? [`${instance} → ${series}`] : [];
    },
  };
}

/**
 * A fake object and state store that records every call in order — the controller's own part of a delete (the id
 * leaves every enum) and of an object write (js-controller 7.2.5 `_setObjectWithDefaultValue`: a state with
 * `common.def` and no value gets the default as a value of its own) included, so a test proves the journal comes first,
 * the old value before any default, the delete last. Every object change reaches two recorders; `records` names the
 * series a value under an id goes into now.
 *
 * @param objects the objects by id (enums and aliases among them)
 * @param states the values by id
 * @param opts failure switches
 * @param opts.failValueOf reject the value write of this new id
 * @param opts.stopAt reject the write of this number and every later one — the instance ended there
 * @param opts.failAt reject the write of this number alone
 */
function fakeStore(
  objects: Record<string, Obj>,
  states: Record<string, MovedValue> = {},
  opts: { failValueOf?: string; stopAt?: number; failAt?: number } = {},
): {
  adapter: DatapointMoveAdapter;
  info: ReturnType<typeof vi.fn<(msg: string) => void>>;
  writes: () => number;
  order: string[];
  reads: string[][];
  objects: Record<string, Obj>;
  states: Record<string, MovedValue>;
  warn: ReturnType<typeof vi.fn<(msg: string) => void>>;
  heal: () => void;
  records: (id: string) => string[];
} {
  const recorders = [fakeRecorder("influxdb.0"), fakeRecorder("sql.0")];
  const changed = (id: string): void => recorders.forEach(recorder => recorder.change(id, objects[id]));
  Object.keys(objects).forEach(changed);
  const order: string[] = [];
  const reads: string[][] = [];
  const warn = vi.fn<(msg: string) => void>();
  const info = vi.fn<(msg: string) => void>();
  const fail = { value: opts.failValueOf, stopAt: opts.stopAt ?? Infinity, failAt: opts.failAt };
  let count = 0;
  const written = (): void => {
    count++;
    if (count >= fail.stopAt || count === fail.failAt) {
      throw new Error(`write ${count} failed`);
    }
  };
  const adapter: DatapointMoveAdapter = {
    namespace: "a.0",
    getForeignObjectsAsync: (pattern: string, type: "enum" | "state"): Promise<Record<string, unknown>> => {
      const prefix = pattern.slice(0, -1);
      return Promise.resolve(
        structuredClone(
          Object.fromEntries(Object.entries(objects).filter(([id, o]) => id.startsWith(prefix) && o.type === type)),
        ),
      );
    },
    getForeignObjectAsync: (id: string): Promise<unknown> => Promise.resolve(structuredClone(objects[id] ?? null)),
    getObjectListAsync: ({ startkey, endkey }): Promise<{ rows: Array<{ id: string; value: unknown }> }> =>
      Promise.resolve({
        rows: Object.keys(objects)
          .filter(id => id >= startkey && id <= endkey)
          .sort()
          .map(id => ({ id, value: structuredClone(objects[id]) })),
      }),
    setForeignObject: async (id: string, obj: Record<string, unknown>): Promise<unknown> => {
      await Promise.resolve();
      written();
      order.push(`object ${id}`);
      objects[id] = structuredClone(obj);
      changed(id);
      const def = (obj as Obj).common?.def;
      if (obj.type === "state" && def !== undefined && def !== null && !states[id]) {
        order.push(`default ${id}`);
        states[id] = { val: def as ioBroker.StateValue, ack: true, q: 0x20 };
      }
      return {};
    },
    extendForeignObjectAsync: async (id: string, part: { native: Record<string, unknown> }): Promise<unknown> => {
      await Promise.resolve();
      written();
      const { movingTo, movingFill, movingAll } = part.native;
      const step = movingTo === undefined ? "list written" : `→ ${movingTo as string}${movingFill ? " (fill)" : ""}`;
      order.push(`journal ${id} ${step}${Array.isArray(movingAll) ? " (list)" : ""}`);
      objects[id] = { ...objects[id], native: { ...objects[id].native, ...structuredClone(part.native) } };
      changed(id);
      return {};
    },
    getForeignStatesAsync: (ids: string[]): Promise<Record<string, unknown>> => {
      reads.push(ids);
      return Promise.resolve(Object.fromEntries(ids.map(id => [id, structuredClone(states[id] ?? null)])));
    },
    setState: async (id: string, state: MovedValue): Promise<unknown> => {
      await Promise.resolve();
      written();
      order.push(`value ${id}`);
      if (fail.value === id) {
        throw new Error("db down");
      }
      states[id] = structuredClone(state);
      return {};
    },
    delForeignObjectAsync: async (id: string): Promise<unknown> => {
      await Promise.resolve();
      written();
      order.push(`delete ${id}`);
      delete objects[id];
      delete states[id];
      changed(id);
      // the object is gone before its id leaves the enums: a stop may come in between
      written();
      // the controller's removeIdFromAllEnums
      for (const o of Object.values(objects)) {
        const members = o.common?.members;
        if (o.type === "enum" && o.common && Array.isArray(members)) {
          o.common.members = (members as string[]).filter(m => m !== id);
        }
      }
      return undefined;
    },
    log: { warn, info },
  };
  const heal = (): void => {
    fail.value = undefined;
    fail.stopAt = Infinity;
    fail.failAt = undefined;
  };
  const records = (id: string): string[] => recorders.flatMap(recorder => recorder.seriesOf(id));
  return { adapter, order, reads, objects, states, warn, info, writes: () => count, heal, records };
}

/**
 * The store as a replacement needs it: the user's two deletion options, the recursive delete of the controller (each id
 * through the store's delete, so it leaves every enum) and an info line — the removal of `object-removal.ts` runs on it.
 *
 * @param objects the objects by id
 * @param states the values by id
 * @param config the user's two deletion options
 * @param opts what the store refuses
 */
function removalStore(
  objects: Record<string, Obj>,
  states: Record<string, MovedValue>,
  config: RemovalAdapter["config"] = {},
  opts: Parameters<typeof fakeStore>[2] = {},
): ReturnType<typeof fakeStore> & { adapter: DatapointMoveAdapter & RemovalAdapter } {
  const store = fakeStore(objects, states, opts);
  const adapter: DatapointMoveAdapter & RemovalAdapter = {
    ...store.adapter,
    config,
    log: { warn: store.warn, info: store.info, debug: vi.fn() },
    delObjectAsync: async (id: string, options?: { recursive?: boolean }): Promise<unknown> => {
      const full = id.startsWith("a.0.") ? id : `a.0.${id}`;
      const ids = Object.keys(objects).filter(
        o => o === full || (options?.recursive === true && o.startsWith(`${full}.`)),
      );
      for (const o of ids.sort((a, b) => b.split(".").length - a.split(".").length)) {
        await store.adapter.delForeignObjectAsync(o);
      }
      return undefined;
    },
    getForeignStateAsync: (): Promise<unknown> => Promise.resolve(null),
    sendToAsync: (): Promise<unknown> => Promise.resolve({ success: true }),
    setTimeout: (): undefined => undefined,
    clearTimeout: (): void => undefined,
  };
  return { ...store, adapter };
}

const errText = (e: unknown): string => `[via helper] ${e instanceof Error ? e.message : String(e)}`;

/** The report of a move that carried nothing over. */
const NOTHING: MoveReport = { objects: 0, values: 0, series: 0, enums: 0 };

/**
 * What a move carried over — a blocked one fails the test.
 *
 * @param move the move
 */
async function carried(move: Promise<MoveResult>): Promise<MoveReport> {
  const result = await move;
  if (result.blocked) {
    throw new Error("the move is blocked");
  }
  return result;
}

/** A device tree under `a.0.old`: device, channel, two states — one recorded, one recorded under its own alias id. */
function tree(): Record<string, Obj> {
  return {
    "a.0.old": {
      _id: "a.0.old",
      type: "device",
      common: { name: "Lamp", statusStates: { onlineId: "a.0.old.info.online", errorId: "other.0.x" } },
      native: { model: "L1" },
      from: "system.adapter.a.0",
      ts: 1,
    },
    "a.0.old.info": { type: "channel", common: { name: "Info" }, native: {} },
    "a.0.old.info.online": {
      type: "state",
      common: {
        name: "Online",
        type: "boolean",
        custom: {
          "influxdb.0": { enabled: true },
          "history.0": { enabled: false },
          "sql.0": { enabled: true, aliasId: "my.series" },
        },
      },
      native: {},
    },
    "a.0.old.power": { type: "state", common: { name: "Power", type: "number", def: 0 } },
    "a.0.other": { type: "state", common: { name: "Other" }, native: {} },
    "enum.rooms.living": { type: "enum", common: { members: ["a.0.old", "a.0.old.power", "a.0.other"] } },
    "alias.0.lamp": { type: "state", common: { name: "Lamp of the user", alias: { id: "a.0.old.power" } } },
  };
}

const VALUES = (): Record<string, MovedValue> => ({
  "a.0.old.info.online": { val: true, ack: true, ts: 1000, lc: 500, q: 0 },
  "a.0.old.power": { val: 42, ack: false, ts: 2000, lc: 1500, q: 0x40 },
});

describe("movedId", () => {
  it("maps the root and every id below it, and nothing else", () => {
    expect(movedId("a.0.old", "a.0.old", "a.0.new")).toBe("a.0.new");
    expect(movedId("a.0.old.x.y", "a.0.old", "a.0.new")).toBe("a.0.new.x.y");
    expect(movedId("a.0.older", "a.0.old", "a.0.new")).toBeUndefined();
  });
});

describe("journalTarget", () => {
  it("reads a full own id as it is and a relative one under the namespace", () => {
    expect(journalTarget("a.0", "a.0.devices.x")).toBe("a.0.devices.x");
    expect(journalTarget("a.0", "devices.x")).toBe("a.0.devices.x");
    expect(journalTarget("a.0", "a.01.x")).toBe("a.0.a.01.x");
  });
});

describe("keepSeriesUnder", () => {
  it("points every enabled recording without its own alias id at the old id", () => {
    const custom = {
      "influxdb.0": { enabled: true },
      "history.0": { enabled: false },
      "sql.0": { enabled: true, aliasId: "s" },
      "x.0": { enabled: true, aliasId: "" },
      "y.0": null,
    };
    expect(keepSeriesUnder(custom, "a.0.old")).toBe(2);
    expect(custom).toEqual({
      "influxdb.0": { enabled: true, aliasId: "a.0.old" },
      "history.0": { enabled: false },
      "sql.0": { enabled: true, aliasId: "s" },
      "x.0": { enabled: true, aliasId: "a.0.old" },
      "y.0": null,
    });
    expect(keepSeriesUnder(undefined, "a.0.old")).toBe(0);
  });
});

describe("movedObject", () => {
  it("copies every field but the store's own, drops the journal and moves the status ids along", () => {
    const old = tree()["a.0.old"];
    old.native = { model: "L1", movingTo: "a.0.new", movingFill: true, movedFrom: "a.0.older" };
    const { object, series } = movedObject("a.0.old", old, "a.0.old", "a.0.new");
    expect(object).toEqual({
      type: "device",
      common: { name: "Lamp", statusStates: { onlineId: "a.0.new.info.online", errorId: "other.0.x" } },
      native: { model: "L1" },
    });
    expect(series).toBe(0);
    expect(old.native).toEqual({ model: "L1", movingTo: "a.0.new", movingFill: true, movedFrom: "a.0.older" });
    expect(movedObject("a.0.old.power", { type: "state", common: {} }, "a.0.old", "a.0.new").object).toEqual({
      type: "state",
      common: {},
      native: {},
    });
    // a status entry that names no id stays as it is
    const odd = movedObject(
      "a.0.old",
      { type: "device", common: { statusStates: { onlineId: 7 } } },
      "a.0.old",
      "a.0.new",
    );
    expect(odd.object.common).toEqual({ statusStates: { onlineId: 7 } });
  });
});

describe("movedValue", () => {
  it("keeps every field it carries and writes a missing value as null, unconfirmed and of quality 0", () => {
    expect(movedValue({ val: 42, ack: false, ts: 2000, lc: 1500, q: 0x40 })).toEqual({
      val: 42,
      ack: false,
      ts: 2000,
      lc: 1500,
      q: 0x40,
    });
    expect(movedValue({ ts: 5 })).toEqual({ val: null, ack: false, ts: 5, q: 0 });
    expect(movedValue({ val: 1, ack: true })).toEqual({ val: 1, ack: true, q: 0 });
  });
});

describe("moveDatapoints", () => {
  it("carries the values of states only — a state without one and a leftover value of a device write none", async () => {
    const { adapter, states } = fakeStore(
      {
        "a.0.d": { type: "device", common: { name: "D" }, native: {} },
        "a.0.d.s": { type: "state", common: { name: "S" }, native: {} },
      },
      { "a.0.d": { val: 1, ack: true, ts: 1, lc: 1, q: 0 } },
    );
    expect(await moveDatapoints(adapter, "a.0.d", "a.0.e", errText, {})).toEqual({
      objects: 2,
      values: 0,
      series: 0,
      enums: 0,
    });
    expect(states["a.0.e"]).toBeUndefined();
    expect(states["a.0.e.s"]).toBeUndefined();
  });

  it("writes a value held without its fields as null, unconfirmed and of quality 0", async () => {
    const { adapter, states } = fakeStore(
      { "a.0.s": { type: "state", common: { name: "S" }, native: {} } },
      {
        "a.0.s": { ts: 5 } as unknown as MovedValue,
      },
    );
    expect(await moveDatapoints(adapter, "a.0.s", "a.0.t", errText, {})).toEqual({
      objects: 1,
      values: 1,
      series: 0,
      enums: 0,
    });
    expect(states["a.0.t"]).toEqual({ val: null, ack: false, ts: 5, q: 0 });
  });

  it("writes the journal first, then each object with its value — the old value before any default — and deletes the old ids last, leaves first, the root last", async () => {
    const { adapter, order, objects, states, info } = fakeStore(tree(), VALUES());
    const report = await moveDatapoints(adapter, "a.0.old", "a.0.new", errText, {});
    expect(order).toEqual([
      "journal a.0.old → a.0.new",
      "object a.0.new",
      "object a.0.new.info",
      "object a.0.new.power",
      "value a.0.new.power",
      "object a.0.new.power",
      "object a.0.new.info.online",
      "value a.0.new.info.online",
      "object a.0.new",
      "delete a.0.old.info.online",
      "delete a.0.old.info",
      "delete a.0.old.power",
      "delete a.0.old",
      "object enum.rooms.living",
      "object alias.0.lamp",
      "object a.0.new.info.online",
      "object a.0.new",
    ]);
    expect(info.mock.calls).toEqual([["Moved a.0.old → a.0.new"]]);
    expect(report).toEqual({ objects: 4, values: 2, series: 1, enums: 2 });
    expect(objects["a.0.new.info.online"].common?.custom).toEqual({
      "influxdb.0": { enabled: true, aliasId: "a.0.old.info.online" },
      "history.0": { enabled: false },
      "sql.0": { enabled: true, aliasId: "my.series" },
    });
    expect(objects["a.0.new.power"].common?.def).toBe(0);
    expect(objects["a.0.new"].native).toEqual({ model: "L1" });
    expect(states["a.0.new.power"]).toEqual({ val: 42, ack: false, ts: 2000, lc: 1500, q: 0x40 });
    expect(states["a.0.new.info.online"]).toEqual({ val: true, ack: true, ts: 1000, lc: 500, q: 0 });
    expect(Object.keys(objects).filter(id => id.startsWith("a.0.old"))).toEqual([]);
    expect(objects["enum.rooms.living"].common?.members).toEqual(["a.0.other", "a.0.new", "a.0.new.power"]);
    expect((objects["alias.0.lamp"].common?.alias as { id: unknown }).id).toBe("a.0.new.power");
  });

  it("writes a state with a default whole at once when it has no value to carry — its default is its first value", async () => {
    const { adapter, order, states } = fakeStore(tree());
    await moveDatapoints(adapter, "a.0.old.power", "a.0.watts", errText, {});
    expect(order.slice(0, 3)).toEqual(["journal a.0.old.power → a.0.watts", "object a.0.watts", "default a.0.watts"]);
    expect(order).not.toContain("value a.0.watts");
    expect(states["a.0.watts"]).toEqual({ val: 0, ack: true, q: 0x20 });
  });

  it("moves one state alone, journaled on itself, with a value that carries no quality as quality 0", async () => {
    const { adapter, order, states } = fakeStore(tree(), {
      "a.0.other": { val: "x", ack: true, ts: 5, lc: 4 },
    });
    expect(await moveDatapoints(adapter, "a.0.other", "a.0.moved", errText, {})).toEqual({
      objects: 1,
      values: 1,
      series: 0,
      enums: 1,
    });
    expect(order.slice(0, 5)).toEqual([
      "journal a.0.other → a.0.moved",
      "object a.0.moved",
      "value a.0.moved",
      "object a.0.moved",
      "delete a.0.other",
    ]);
    expect(states["a.0.moved"]).toEqual({ val: "x", ack: true, ts: 5, lc: 4, q: 0 });
  });

  it("gives the caller's delete the old ids, the deepest first and the root last", async () => {
    const { adapter } = fakeStore(tree(), VALUES());
    const remove = vi.fn(() => Promise.resolve());
    await moveDatapoints(adapter, "a.0.old", "a.0.new", errText, { remove });
    expect(remove).toHaveBeenCalledWith(["a.0.old.info.online", "a.0.old.info", "a.0.old.power", "a.0.old"]);
  });

  it("takes the caller's delete as a bare function too — in a move and in its resume", async () => {
    const old = ["a.0.old.info.online", "a.0.old.info", "a.0.old.power", "a.0.old"];
    const removed: string[][] = [];
    const remove = (ids: readonly string[]): Promise<void> => {
      removed.push([...ids]);
      return Promise.resolve();
    };
    const moved = fakeStore(tree(), VALUES());
    await moveDatapoints(moved.adapter, "a.0.old", "a.0.new", errText, remove);
    expect(removed).toEqual([old]);
    const objects = tree();
    objects["a.0.old"].native = { model: "L1", movingTo: "a.0.new" };
    const resumed = fakeStore(objects, VALUES());
    await resumeMoves(resumed.adapter, errText, remove);
    expect(removed).toEqual([old, old]);
    expect([...moved.order, ...resumed.order].filter(step => step.startsWith("delete"))).toEqual([]);
  });

  it("writes every object through the caller's write, never past it", async () => {
    const { adapter, order } = fakeStore(tree(), VALUES());
    const written: string[] = [];
    const write = vi.fn((id: string, obj: ioBroker.SettableObject) => {
      written.push(`${id}${(obj.common as { def?: unknown }).def === undefined ? "" : " with default"}`);
      return Promise.resolve(true);
    });
    await moveDatapoints(adapter, "a.0.old", "a.0.new", errText, { write });
    expect(written).toEqual([
      "a.0.new",
      "a.0.new.info",
      "a.0.new.power",
      "a.0.new.power with default",
      "a.0.new.info.online",
      "a.0.new",
    ]);
    expect(order.filter(step => step.startsWith("object a.0.new"))).toEqual([]);
  });

  it("gives an old id without an object of its own a folder first, which carries the journal and moves along", async () => {
    const objects = tree();
    delete objects["a.0.old"];
    const store = fakeStore(objects, VALUES());
    const seen: unknown[] = [];
    const write = (id: string, obj: ioBroker.SettableObject): Promise<unknown> => {
      seen.push(structuredClone(obj));
      return store.adapter.setForeignObject(id, obj);
    };
    const report = await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, { write });
    expect(report).toMatchObject({ objects: 4, values: 2 });
    expect(store.order[0]).toBe("object a.0.old");
    expect(seen[0]).toEqual({
      type: "folder",
      common: { name: "old" },
      native: { movingTo: "a.0.new", movingFill: false },
    });
    expect(store.objects["a.0.new"]).toEqual({ type: "folder", common: { name: "old" }, native: {} });
    expect(Object.keys(store.objects).filter(id => id.startsWith("a.0.old"))).toEqual([]);
    expect(store.states["a.0.new.power"].val).toBe(42);
  });

  it("writes nothing where nothing lives under the old id, and no value for a state that has none", async () => {
    const { adapter, order } = fakeStore(tree());
    expect(await moveDatapoints(adapter, "a.0.gone", "a.0.new", errText, {})).toEqual({
      objects: 0,
      values: 0,
      series: 0,
      enums: 0,
    });
    expect(order).toEqual([]);
    const report = await carried(moveDatapoints(adapter, "a.0.old", "a.0.new", errText, {}));
    expect(report.values).toBe(0);
    expect(order).not.toContain("value a.0.new.power");
  });

  it("never reads or writes outside the adapter's namespace — a move there throws before it writes", async () => {
    const { adapter, order } = fakeStore(tree(), VALUES());
    await expect(moveDatapoints(adapter, "a.0.old", "devices.new", errText, {})).rejects.toThrow(
      "devices.new is no datapoint of a.0",
    );
    await expect(moveDatapoints(adapter, "b.0.old", "a.0.new", errText, {})).rejects.toThrow("b.0.old is no datapoint");
    await expect(moveDatapoints(adapter, "a.0.old", "a.0.", errText, {})).rejects.toThrow("a.0. is no datapoint");
    expect(order).toEqual([]);
  });

  it("fills a kept target — an object only where none lives, a value only where the target holds none", async () => {
    const objects = tree();
    objects["a.0.new"] = { type: "device", common: { name: "Lamp, made anew" }, native: { model: "L2" } };
    objects["a.0.new.power"] = { type: "state", common: { name: "Power, made anew", type: "number" }, native: {} };
    objects["a.0.new.info"] = { type: "channel", common: { name: "Info" }, native: {} };
    objects["a.0.new.info.online"] = { type: "state", common: { name: "Online", type: "boolean" }, native: {} };
    const store = fakeStore(objects, {
      ...VALUES(),
      "a.0.new.power": { val: 7, ack: true, ts: 9000, lc: 9000, q: 0 },
      "a.0.new.info.online": { val: null, ack: true, ts: 9000, lc: 9000, q: 0 },
    });
    const report = await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, { fill: true });
    expect(store.order.slice(0, 4)).toEqual([
      "journal a.0.old → a.0.new (fill)",
      "object a.0.new",
      "object a.0.new.info.online",
      "value a.0.new.info.online",
    ]);
    expect(report).toEqual({ objects: 0, values: 1, series: 1, enums: 2 });
    expect(store.objects["a.0.new"].native).toEqual({ model: "L2" });
    expect(store.states["a.0.new.power"].val).toBe(7);
    expect(store.states["a.0.new.info.online"].val).toBe(true);
  });

  it("writes the journal again only when the target or the kind of the move changed", async () => {
    const plain = tree();
    plain["a.0.old"].native = { model: "L1", movingTo: "a.0.new" };
    const same = fakeStore(plain, VALUES());
    await moveDatapoints(same.adapter, "a.0.old", "a.0.new", errText, {});
    expect(same.order.filter(step => step.startsWith("journal"))).toEqual([]);
    const objects = tree();
    objects["a.0.old"].native = { model: "L1", movingTo: "a.0.new" };
    const store = fakeStore(objects, VALUES());
    await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, { fill: true });
    expect(store.order[0]).toBe("journal a.0.old → a.0.new (fill)");
    const again = tree();
    again["a.0.old"].native = { model: "L1", movingTo: "a.0.new", movingFill: true };
    const whole = fakeStore(again, VALUES(), { stopAt: 2 });
    await expect(moveDatapoints(whole.adapter, "a.0.old", "a.0.new", errText, {})).rejects.toThrow("write 2 failed");
    expect(whole.objects["a.0.old"].native).toEqual({ model: "L1", movingTo: "a.0.new", movingFill: false });
  });

  it("reads every value in one call — the old states, with fill the kept targets too, and nothing beside them", async () => {
    const plain = fakeStore(tree(), VALUES());
    await moveDatapoints(plain.adapter, "a.0.old", "a.0.new", errText, {});
    expect(plain.reads).toEqual([["a.0.old.power", "a.0.old.info.online"]]);
    const objects = tree();
    objects["a.0.new.power"] = { type: "state", common: { name: "Power, made anew", type: "number" }, native: {} };
    const filled = fakeStore(objects, VALUES());
    await moveDatapoints(filled.adapter, "a.0.old", "a.0.new", errText, { fill: true });
    expect(filled.reads).toEqual([["a.0.old.power", "a.0.old.info.online", "a.0.new.power"]]);
    const state = { type: "state", common: { name: "S" }, native: {} };
    const alone = fakeStore({ "a.0.s": state, "a.0.s2": state, "a.0.s-2": state });
    await moveDatapoints(alone.adapter, "a.0.s", "a.0.t", errText, {});
    expect(alone.reads).toEqual([["a.0.s"]]);
    const empty = fakeStore({ "a.0.d": { type: "device", common: { name: "D" }, native: {} } });
    expect((await carried(moveDatapoints(empty.adapter, "a.0.d", "a.0.e", errText, {}))).objects).toBe(1);
    expect(empty.reads).toEqual([]);
  });

  it("reads the values one by one from a port without the bulk read, and moves the same", async () => {
    const bulk = fakeStore(tree(), VALUES());
    await moveDatapoints(bulk.adapter, "a.0.old", "a.0.new", errText, {});
    const store = fakeStore(tree(), VALUES());
    const asked: string[] = [];
    delete store.adapter.getForeignStatesAsync;
    store.adapter.getStateAsync = (id: string): Promise<unknown> => {
      asked.push(id);
      return Promise.resolve(structuredClone(store.states[id] ?? null));
    };
    await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, {});
    expect(asked).toEqual(["a.0.old.power", "a.0.old.info.online"]);
    expect(store.states).toEqual(bulk.states);
    expect(store.objects).toEqual(bulk.objects);
    expect(store.order).toEqual(bulk.order);
  });

  it("throws from a port that reads no value, every old object and value still there", async () => {
    const store = fakeStore(tree(), VALUES());
    delete store.adapter.getForeignStatesAsync;
    await expect(moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, {})).rejects.toThrow(
      "the adapter hands the move no way to read a value",
    );
    expect(store.order).toEqual(["journal a.0.old → a.0.new"]);
    expect(store.states).toEqual(VALUES());
  });
});

describe("the recording of a moved datapoint", () => {
  const OLD = "a.0.old.info.online";
  const NEW = "a.0.new.info.online";
  /** The series of the recorded state in `tree()`: the old id, and the alias id the user chose himself. */
  const SERIES = [`influxdb.0 → ${OLD}`, "sql.0 → my.series"];

  /**
   * A write that leaves out what its store already holds, as `KnownObjects.replace` does.
   *
   * @param store the store it writes to, read whole before the move
   */
  function sparingWrite(
    store: ReturnType<typeof fakeStore>,
  ): (id: string, obj: ioBroker.SettableObject) => Promise<unknown> {
    const known = new Map(Object.entries(store.objects).map(([id, obj]) => [id, JSON.stringify(obj)]));
    return (id, obj) => {
      const text = JSON.stringify(obj);
      if (known.get(id) === text) {
        return Promise.resolve(false);
      }
      known.set(id, text);
      return store.adapter.setForeignObject(id, obj);
    };
  }

  it("goes on after the move and after a second one, each series under its id — the last write leaves no mark", async () => {
    const store = fakeStore(tree(), VALUES());
    expect(store.records(OLD)).toEqual(SERIES);
    await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, {});
    expect(store.records(NEW)).toEqual(SERIES);
    expect(store.objects[NEW].native).toEqual({});
    await moveDatapoints(store.adapter, "a.0.new", "a.0.newer", errText, {});
    expect(store.records("a.0.newer.info.online")).toEqual(SERIES);
    expect(store.objects["a.0.newer.info.online"].native).toEqual({});
  });

  it("goes on through a caller's write that leaves out what its store already holds", async () => {
    const store = fakeStore(tree(), VALUES());
    await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, { write: sparingWrite(store) });
    expect(store.records(NEW)).toEqual(SERIES);
    expect(store.objects[NEW].native).toEqual({});
  });

  it("goes on at a kept target that records under the old series — the mark goes through the caller's write", async () => {
    const objects = tree();
    objects[NEW] = {
      type: "state",
      common: { name: "Online, made anew", custom: { "influxdb.0": { enabled: true, aliasId: OLD } } },
      native: { own: 1 },
    };
    const store = fakeStore(objects, VALUES());
    await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, { fill: true, write: sparingWrite(store) });
    expect(store.records(NEW)).toEqual([`influxdb.0 → ${OLD}`, "sql.0 → my.series"]);
    expect(store.objects[NEW].common?.name).toBe("Online, made anew");
    expect(store.objects[NEW].native).toEqual({ own: 1 });
  });

  it("writes the root alone again without an enabled recording under an alias id — its note comes and goes", async () => {
    const custom = { "influxdb.0": { enabled: false, aliasId: "gone" }, "sql.0": null };
    const plain = fakeStore({ "a.0.s": { type: "state", common: { name: "S", custom }, native: {} } });
    await moveDatapoints(plain.adapter, "a.0.s", "a.0.t", errText, {});
    expect(plain.order).toEqual([
      "journal a.0.s → a.0.t",
      "object a.0.t",
      "object a.0.t",
      "delete a.0.s",
      "object a.0.t",
    ]);
    expect(plain.objects["a.0.t"].native).toEqual({});
    const own = { "influxdb.0": { enabled: true }, "sql.0": { enabled: true, aliasId: "" } };
    const kept = fakeStore({
      "a.0.s": { type: "state", common: { name: "S" }, native: {} },
      "a.0.t": { type: "state", common: { name: "T", custom: own }, native: {} },
    });
    await moveDatapoints(kept.adapter, "a.0.s", "a.0.t", errText, { fill: true });
    expect(kept.order).toEqual([
      "journal a.0.s → a.0.t (fill)",
      "object a.0.t",
      "object a.0.t",
      "delete a.0.s",
      "object a.0.t",
    ]);
    expect(kept.records("a.0.t")).toEqual(["influxdb.0 → a.0.t", "sql.0 → a.0.t"]);
  });

  it("is switched on again by the next start when the move stopped between the delete and its last write", async () => {
    const store = fakeStore(tree(), VALUES());
    const write = store.adapter.setForeignObject;
    store.adapter.setForeignObject = (id, obj): Promise<unknown> =>
      store.objects["a.0.old"] === undefined && id === NEW ? Promise.reject(new Error("db down")) : write(id, obj);
    await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, {});
    expect(store.info).not.toHaveBeenCalled();
    expect(store.warn.mock.calls.flat()).toEqual([
      `The recording of ${NEW} could not be switched on again: [via helper] db down`,
    ]);
    expect(store.objects[NEW].native).toEqual({ movedFrom: OLD });
    expect(store.records(NEW)).toEqual([]);
    store.adapter.setForeignObject = write;
    store.order.length = 0;
    expect([...(await resumeMoves(store.adapter, errText, {})).keys()]).toEqual(["a.0.old"]);
    expect(store.order).toEqual([`object ${NEW}`, "object a.0.new"]);
    expect(store.records(NEW)).toEqual(SERIES);
    expect(store.objects[NEW].native).toEqual({});
    await resumeMoves(store.adapter, errText, {});
    expect(store.order).toHaveLength(2);
  });

  it("is written once after the delete when a resumed move finds its own mark — never a third time", async () => {
    const store = fakeStore(tree(), VALUES(), { failValueOf: NEW });
    await expect(moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, {})).rejects.toThrow("db down");
    expect(store.objects[NEW].native).toEqual({ movedFrom: OLD });
    store.heal();
    store.order.length = 0;
    await resumeMoves(store.adapter, errText, {});
    expect(store.order.filter(step => step === `object ${NEW}`)).toHaveLength(2);
    expect(store.records(NEW)).toEqual(SERIES);
  });

  it("names a recording the next start cannot switch on, through the caller's write, and goes on with the others", async () => {
    const recorded = (from: string): Obj => ({
      type: "state",
      common: { name: "R", custom: { "influxdb.0": { enabled: true, aliasId: from } } },
      native: { movedFrom: from },
    });
    const note = { from: "a.0.m", copied: true, enums: {}, aliases: {} };
    const store = fakeStore({
      "a.0.n": { type: "device", common: {}, native: { movedCarry: note } },
      "a.0.n.r": recorded("a.0.m.r"),
      "a.0.n.s": recorded("a.0.m.s"),
    });
    const resumed = await resumeMoves(store.adapter, errText, {
      write: (id, obj) =>
        id === "a.0.n.r" ? Promise.reject(new Error("db down")) : store.adapter.setForeignObject(id, obj),
    });
    expect(store.warn.mock.calls).toEqual([
      ["The recording of a.0.n.r could not be switched on again: [via helper] db down"],
    ]);
    expect(resumed.size).toBe(0);
    expect(store.objects["a.0.n"].native).toEqual({ movedCarry: note });
    expect(store.objects["a.0.n.r"].native).toEqual({ movedFrom: "a.0.m.r" });
    expect(store.objects["a.0.n.s"].native).toEqual({});
  });

  it("writes only a recording that runs under an alias id once more — not one that is off, nor one of the target's own", async () => {
    const recorded = (settings: Record<string, unknown>): Obj => ({
      type: "state",
      common: { name: "Power", type: "number", custom: { "influxdb.0": settings } },
      native: {},
    });
    const store = fakeStore({
      "a.0.old": { type: "device", common: { name: "Lamp" }, native: {} },
      "a.0.old.off": recorded({ enabled: false, aliasId: "my.series" }),
      "a.0.old.own": { type: "state", common: { name: "Power", type: "number" }, native: {} },
      "a.0.new": { type: "device", common: { name: "Lamp, made anew" }, native: {} },
      "a.0.new.own": recorded({ enabled: true }),
    });
    await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, { fill: true });
    expect(store.order.filter(step => /^object a\.0\.new\./.test(step))).toEqual(["object a.0.new.off"]);
    expect(store.records("a.0.new.own")).toEqual(["influxdb.0 → a.0.new.own"]);
  });
});

describe("replaceDatapoints", () => {
  it("hands each old id's rooms, functions and aliases to its successors and deletes the old ids — nothing else", async () => {
    const objects = tree();
    objects["a.0.lamp.watts"] = { type: "state", common: { name: "Watts", type: "number" }, native: {} };
    objects["a.0.lamp.volts"] = { type: "state", common: { name: "Volts", type: "number" }, native: {} };
    const store = removalStore(objects, VALUES());
    const enums = await replaceDatapoints(
      store.adapter,
      "a.0.old",
      id => (id === "a.0.old.power" ? ["a.0.lamp.watts", "a.0.lamp.volts"] : []),
      errText,
    );
    expect(enums).toBe(2);
    expect(store.objects["enum.rooms.living"].common?.members).toEqual([
      "a.0.other",
      "a.0.lamp.watts",
      "a.0.lamp.volts",
    ]);
    expect((store.objects["alias.0.lamp"].common?.alias as { id: unknown }).id).toBe("a.0.lamp.watts");
    expect(Object.keys(store.objects).filter(id => id.startsWith("a.0.old"))).toEqual([]);
    // the first successor carries the note, and nothing but it is written
    expect(store.order.filter(step => step.startsWith("value") || step.startsWith("object a.0."))).toEqual([
      "object a.0.lamp.watts",
      "object a.0.lamp.watts",
    ]);
    expect(store.objects["a.0.lamp.watts"]).toEqual(objects["a.0.lamp.watts"]);
    expect(store.objects["a.0.lamp.watts"].native).toEqual({});
    expect(store.objects["a.0.lamp.watts"].common?.custom).toBeUndefined();
  });

  it("removes the old ids the way the user's deletion options say — a kept recording stays, its rooms move on", async () => {
    const objects = tree();
    objects["a.0.lamp.watts"] = { type: "state", common: { name: "Watts", type: "number" }, native: {} };
    const store = removalStore(objects, VALUES(), { deleteRecordedStates: false });
    await replaceDatapoints(
      store.adapter,
      "a.0.old",
      id => (id === "a.0.old.power" ? ["a.0.lamp.watts"] : []),
      errText,
    );
    expect(Object.keys(store.objects).filter(id => id.startsWith("a.0.old"))).toEqual([
      "a.0.old",
      "a.0.old.info",
      "a.0.old.info.online",
    ]);
    expect(store.order.filter(step => step.startsWith("delete"))).toEqual(["delete a.0.old.power"]);
    // the device above the kept recording lives on and has no successor: it stays in its room
    expect(store.objects["enum.rooms.living"].common?.members).toEqual(["a.0.old", "a.0.other", "a.0.lamp.watts"]);
    expect(store.info).toHaveBeenCalledTimes(1);
  });

  it("hands the removal to the caller's store when it passes one, with the root", async () => {
    const store = removalStore(tree(), VALUES());
    const removed: string[] = [];
    await replaceDatapoints(
      store.adapter,
      "a.0.old",
      () => ["a.0.other"],
      errText,
      root => {
        removed.push(root);
        return Promise.resolve();
      },
    );
    expect(removed).toEqual(["a.0.old"]);
    expect(store.order.filter(step => step.startsWith("delete"))).toEqual([]);
  });

  it("throws before it deletes when a successor lies outside the namespace, and does nothing where nothing lives", async () => {
    const store = removalStore(tree(), VALUES());
    await expect(replaceDatapoints(store.adapter, "a.0.old", () => ["b.0.x"], errText)).rejects.toThrow(
      "b.0.x is no datapoint of a.0",
    );
    expect(await replaceDatapoints(store.adapter, "a.0.gone", () => ["a.0.x"], errText)).toBe(0);
    expect(store.order).toEqual([]);
  });
});

describe("resumeMoves", () => {
  it("an interrupted move leaves every old id with its journal, and the next start completes it", async () => {
    const store = fakeStore(tree(), VALUES(), { failValueOf: "a.0.new.info.online" });
    await expect(moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, {})).rejects.toThrow("db down");
    expect(store.objects["a.0.old"].native).toEqual({ model: "L1", movingTo: "a.0.new", movingFill: false });
    expect(store.objects["a.0.old.info.online"].common?.custom).toEqual(tree()["a.0.old.info.online"].common?.custom);
    expect(store.objects["a.0.new.power"]).toBeDefined();
    store.heal();
    store.order.length = 0;
    const done = await resumeMoves(store.adapter, errText, {});
    expect([...done.keys()]).toEqual(["a.0.old"]);
    expect(store.order[0]).toBe("object a.0.new");
    expect(store.states["a.0.new.power"]).toEqual({ val: 42, ack: false, ts: 2000, lc: 1500, q: 0x40 });
    expect(store.objects["a.0.new.info.online"].common?.custom).toEqual({
      "influxdb.0": { enabled: true, aliasId: "a.0.old.info.online" },
      "history.0": { enabled: false },
      "sql.0": { enabled: true, aliasId: "my.series" },
    });
    expect(Object.keys(store.objects).filter(id => id.startsWith("a.0.old"))).toEqual([]);
    expect(store.objects["a.0.new"].native).toEqual({ model: "L1" });
  });

  it("leaves an instance without a journal alone and names a move that fails again — it stays journaled", async () => {
    const quiet = fakeStore(tree(), VALUES());
    expect((await resumeMoves(quiet.adapter, errText, {})).size).toBe(0);
    expect(quiet.order).toEqual([]);
    const objects = tree();
    objects["a.0.old"].native = { model: "L1", movingTo: "a.0.new" };
    objects["a.0.other"].native = { movingTo: "" };
    const store = fakeStore(objects, VALUES(), { failValueOf: "a.0.new.info.online" });
    expect([...(await resumeMoves(store.adapter, errText, {}))]).toEqual([
      ["a.0.old", { open: true, atOldId: true, ids: ["a.0.old", "a.0.new"] }],
    ]);
    expect(store.warn).toHaveBeenCalledWith(
      "The move of a.0.old to a.0.new could not be completed: [via helper] db down",
    );
    expect(store.objects["a.0.old"].native).toEqual({ model: "L1", movingTo: "a.0.new" });
    expect(store.order).not.toContain("journal a.0.old → a.0.new");
  });

  it("reads a relative journal under the namespace and a fill journal as a fill — it never writes outside", async () => {
    const objects = tree();
    objects["a.0.old"].native = { model: "L1", movingTo: "devices.lamp" };
    objects["a.0.other"].native = { movingTo: "a.0.kept", movingFill: true };
    objects["a.0.kept"] = { type: "state", common: { name: "Kept" }, native: {} };
    const store = fakeStore(objects, { ...VALUES(), "a.0.kept": { val: "mine", ack: true, q: 0 } });
    const done = await resumeMoves(store.adapter, errText, { remove: undefined });
    expect([...done.keys()].sort()).toEqual(["a.0.old", "a.0.other"]);
    expect(Object.keys(store.objects).filter(id => !/^(?:a\.0\.|enum\.|alias\.)/.test(id))).toEqual([]);
    expect(store.objects["a.0.devices.lamp.power"]).toBeDefined();
    expect(store.objects["a.0.kept"].common?.name).toBe("Kept");
    expect(store.states["a.0.kept"].val).toBe("mine");
    expect(store.order.filter(step => step.startsWith("journal"))).toEqual([]);
  });

  /**
   * Two lamps, each with a journal to the same new id — one written relative, one in full — and one value each.
   *
   * @param second what the second journal carries besides
   * @returns the objects and the values
   */
  function twoOnOne(second: Record<string, unknown> = {}): [Record<string, Obj>, Record<string, MovedValue>] {
    return [
      {
        "a.0.one": { type: "device", common: { name: "One" }, native: { movingTo: "devices.lamp" } },
        "a.0.one.power": { type: "state", common: { name: "Power" }, native: {} },
        "a.0.two": { type: "device", common: { name: "Two" }, native: { movingTo: "a.0.devices.lamp", ...second } },
        "a.0.two.level": { type: "state", common: { name: "Level" }, native: {} },
        "a.0.two.power": { type: "state", common: { name: "Power" }, native: {} },
      },
      {
        "a.0.one.power": { val: 1, ack: true, ts: 1, lc: 1, q: 0 },
        "a.0.two.level": { val: 20, ack: true, ts: 2, lc: 2, q: 0 },
        "a.0.two.power": { val: 2, ack: true, ts: 2, lc: 2, q: 0 },
      },
    ];
  }

  const KEPT_BACK = "a.0.two is not moved to a.0.devices.lamp, a.0.one already moves there — a.0.two stays as it is";

  it("gives a target to its first journal alone — the second is emptied before any move, its device stays", async () => {
    const store = fakeStore(...twoOnOne());
    expect([...(await resumeMoves(store.adapter, errText, {})).keys()]).toEqual(["a.0.one"]);
    expect(store.order[0]).toBe("journal a.0.two → ");
    expect(store.warn.mock.calls.flat()).toEqual([KEPT_BACK]);
    expect(store.objects["a.0.devices.lamp"].common?.name).toBe("One");
    expect(store.states["a.0.devices.lamp.power"].val).toBe(1);
    expect(store.objects["a.0.devices.lamp.level"]).toBeUndefined();
    expect(store.objects["a.0.two"].common?.name).toBe("Two");
    expect([store.states["a.0.two.level"].val, store.states["a.0.two.power"].val]).toEqual([20, 2]);
    store.order.length = 0;
    expect((await resumeMoves(store.adapter, errText, {})).size).toBe(0);
    expect(store.order).toEqual([]);
    expect(store.warn).toHaveBeenCalledTimes(1);
  });

  it("keeps the target for a first journal that fails — the second writes nothing, now or on the next start", async () => {
    const store = fakeStore(...twoOnOne(), { failValueOf: "a.0.devices.lamp.power" });
    expect([...(await resumeMoves(store.adapter, errText, {}))]).toEqual([
      ["a.0.one", { open: true, atOldId: true, ids: ["a.0.one", "a.0.devices.lamp"] }],
    ]);
    expect(store.warn.mock.calls).toEqual([
      [KEPT_BACK],
      ["The move of a.0.one to a.0.devices.lamp could not be completed: [via helper] db down"],
    ]);
    store.heal();
    expect([...(await resumeMoves(store.adapter, errText, {})).keys()]).toEqual(["a.0.one"]);
    expect(store.states["a.0.devices.lamp.power"].val).toBe(1);
    expect(store.states["a.0.two.power"].val).toBe(2);
  });

  it("lets a second journal that is a fill add what the first left out", async () => {
    const store = fakeStore(...twoOnOne({ movingFill: true }));
    expect([...(await resumeMoves(store.adapter, errText, {})).keys()]).toEqual(["a.0.one", "a.0.two"]);
    expect(store.warn).not.toHaveBeenCalled();
    expect(store.states["a.0.devices.lamp.power"].val).toBe(1);
    expect(store.states["a.0.devices.lamp.level"].val).toBe(20);
    expect(Object.keys(store.objects).filter(id => id.startsWith("a.0.two"))).toEqual([]);
  });

  it("moves nothing when a second journal cannot be emptied", async () => {
    const store = fakeStore(...twoOnOne());
    store.adapter.extendForeignObjectAsync = () => Promise.reject(new Error("db down"));
    await expect(resumeMoves(store.adapter, errText, {})).rejects.toThrow("db down");
    expect(store.order).toEqual([]);
  });
});

/**
 * Devices that swap their ids, each with a recorded state, a room, a function and an alias of the user.
 *
 * @param names the last segment of each device
 */
function devices(names: readonly string[]): [Record<string, Obj>, Record<string, MovedValue>] {
  const objects: Record<string, Obj> = {
    "enum.rooms.all": { type: "enum", common: { members: names.map(n => `a.0.${n}.power`) } },
  };
  const states: Record<string, MovedValue> = {};
  names.forEach((n, at) => {
    objects[`a.0.${n}`] = { type: "device", common: { name: `Device ${n}` }, native: { serial: n } };
    objects[`a.0.${n}.power`] = {
      type: "state",
      common: { name: "Power", type: "number", def: 0, custom: { "influxdb.0": { enabled: true } } },
      native: {},
    };
    objects[`enum.rooms.${n}`] = { type: "enum", common: { members: [`a.0.${n}`, `a.0.${n}.power`] } };
    objects[`alias.0.${n}`] = { type: "state", common: { name: `Alias ${n}`, alias: { id: `a.0.${n}.power` } } };
    states[`a.0.${n}.power`] = { val: at + 1, ack: true, ts: 1000 + at, lc: 500 + at, q: 0 };
  });
  return [objects, states];
}

/**
 * A ring of moves over the given devices: each takes the id of the next, the last one that of the first.
 *
 * @param names the devices
 */
const ring = (names: readonly string[]): DatapointMove[] =>
  names.map((n, at) => ({ from: `a.0.${n}`, to: `a.0.${names[(at + 1) % names.length]}` }));

/**
 * What a user sees of a store: objects, values and the running series — the members of an enum in no order.
 *
 * @param store the store
 */
function seen(store: ReturnType<typeof fakeStore>): unknown {
  const objects = structuredClone(store.objects);
  for (const obj of Object.values(objects)) {
    if (Array.isArray(obj.common?.members)) {
      obj.common.members.sort();
    }
  }
  const series = Object.fromEntries(Object.keys(objects).map(id => [id, store.records(id)]));
  return { objects, states: structuredClone(store.states), series };
}

/**
 * Makes the writes of one object fail.
 *
 * @param store the store
 * @param refused the full id
 * @param times how often
 */
function refuse(store: ReturnType<typeof fakeStore>, refused: string, times = Infinity): () => void {
  const write = store.adapter.setForeignObject;
  let left = times;
  store.adapter.setForeignObject = (id, obj): Promise<unknown> =>
    id === refused && left-- > 0 ? Promise.reject(new Error("db down")) : write(id, obj);
  return () => {
    store.adapter.setForeignObject = write;
  };
}

/**
 * What an adapter does after a move that did not run: it goes on under the old id and makes again what is missing
 * there — after a blocked one, and after a single move that threw. Of a list that threw it makes nothing.
 *
 * @param store the store
 * @param first the store before the move
 * @param old the old ids it goes on under
 */
function goOn(store: ReturnType<typeof fakeStore>, first: ReturnType<typeof fakeStore>, old: readonly string[]): void {
  for (const [id, obj] of Object.entries(first.objects)) {
    if (id in store.objects || !old.some(root => id === root || id.startsWith(`${root}.`))) {
      continue;
    }
    store.objects[id] = { type: obj.type, common: { name: "made anew" }, native: {} };
    if (id in first.states) {
      store.states[id] = structuredClone(first.states[id]);
    }
  }
}

describe("a stop at any point", () => {
  const CASES: Record<
    string,
    {
      store: (opts?: Parameters<typeof fakeStore>[2]) => ReturnType<typeof fakeStore>;
      run: (a: DatapointMoveAdapter) => Promise<MoveResult | Map<string, MoveResult>>;
    }
  > = {
    "a tree": {
      store: opts => fakeStore(tree(), VALUES(), opts),
      run: a => moveDatapoints(a, "a.0.old", "a.0.new", errText, {}),
    },
    "one state": {
      store: opts => fakeStore(...devices(["a"]), opts),
      run: a => moveDatapoints(a, "a.0.a.power", "a.0.watts", errText, {}),
    },
    "a tree without an object of its own": {
      store: opts => {
        const objects = tree();
        delete objects["a.0.old"];
        return fakeStore(objects, VALUES(), opts);
      },
      run: a => moveDatapoints(a, "a.0.old", "a.0.new", errText, {}),
    },
    "a fill": {
      store: opts => {
        const objects = tree();
        objects["a.0.new"] = { type: "device", common: { name: "Lamp, made anew" }, native: { model: "L2" } };
        return fakeStore(objects, VALUES(), opts);
      },
      run: a => moveDatapoints(a, "a.0.old", "a.0.new", errText, { fill: true }),
    },
    "a swap": {
      store: opts => fakeStore(...devices(["a", "b"]), opts),
      run: a => moveDatapoints(a, ring(["a", "b"]), errText),
    },
    "a ring of three": {
      store: opts => fakeStore(...devices(["a", "b", "c"]), opts),
      run: a => moveDatapoints(a, ring(["a", "b", "c"]), errText),
    },
    "a chain beside a swap": {
      store: opts => fakeStore(...devices(["x", "y", "a", "b"]), opts),
      run: a =>
        moveDatapoints(
          a,
          [{ from: "a.0.x", to: "a.0.y" }, { from: "a.0.y", to: "a.0.z" }, ...ring(["a", "b"])],
          errText,
        ),
    },
  };

  describe.each(Object.entries(CASES))("%s", (_name, { store: make, run }) => {
    it("ends as without it when the adapter goes on under the old id after a failed write", async () => {
      const whole = make();
      const moved = await run(whole.adapter);
      const single = moved instanceof Map ? [] : [whole.order[0].split(" ")[1]];
      for (let n = 2; n <= whole.writes(); n++) {
        const store = make({ failAt: n });
        const old = await run(store.adapter).then(
          result =>
            result instanceof Map
              ? [...result].filter(([, report]) => report.blocked).map(([id]) => id)
              : result.blocked
                ? single
                : [],
          () => single,
        );
        store.heal();
        goOn(store, make(), old);
        await resumeMoves(store.adapter, errText, {});
        expect(seen(store), `${n} of ${whole.writes()}`).toEqual(seen(whole));
      }
    });

    // `stopAt`: the instance ends, nothing is written any more; `failAt`: one write fails and the start goes on
    it.each(["stopAt", "failAt"] as const)("ends as without it once the next start resumed it (%s)", async how => {
      const start = seen(make());
      const whole = make();
      await run(whole.adapter);
      const wanted = seen(whole);
      expect(whole.writes()).toBeGreaterThan(5);
      for (let n = 1; n <= whole.writes(); n++) {
        const store = make({ [how]: n });
        await run(store.adapter).catch(() => undefined);
        store.heal();
        await resumeMoves(store.adapter, errText, {});
        // before the first write nothing says that something moves
        expect(seen(store), `${how} ${n} of ${whole.writes()}`).toEqual(n === 1 ? start : wanted);
        const { length } = store.order;
        await resumeMoves(store.adapter, errText, {});
        expect(store.order, `${how} ${n}: a second start writes nothing`).toHaveLength(length);
      }
    });

    it("ends as without it when the resumed start stops as well", async () => {
      const whole = make();
      await run(whole.adapter);
      const store = make({ stopAt: Math.ceil(whole.writes() / 2) });
      await run(store.adapter).catch(() => undefined);
      const [objects, states] = [structuredClone(store.objects), structuredClone(store.states)];
      for (let n = 1; n <= whole.writes(); n++) {
        const again = fakeStore(structuredClone(objects), structuredClone(states), { stopAt: n });
        await resumeMoves(again.adapter, errText, {}).catch(() => undefined);
        again.heal();
        await resumeMoves(again.adapter, errText, {});
        expect(seen(again), `second stop at ${n}`).toEqual(seen(whole));
      }
    });
  });

  it("of a fill completes the object it had begun, and keeps a value that came in the meantime", async () => {
    const objects = tree();
    objects["a.0.new"] = { type: "device", common: { name: "Lamp, made anew" }, native: {} };
    const make = (failAt: number): ReturnType<typeof fakeStore> =>
      fakeStore(structuredClone(objects), VALUES(), { failAt });
    const run = (store: ReturnType<typeof fakeStore>): Promise<MoveResult> =>
      moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, { fill: true });
    const probe = make(0);
    await run(probe);
    // the write that brings the default back is the one after the value
    const whole = probe.order.indexOf("value a.0.new.power") + 2;
    const store = make(whole);
    await expect(run(store)).rejects.toThrow(`write ${whole} failed`);
    expect(store.objects["a.0.new.power"].common).not.toHaveProperty("def");
    expect(store.objects["a.0.new.power"].native).toMatchObject({ movedDef: 0 });
    store.states["a.0.new.power"] = { val: 99, ack: true, q: 0 };
    store.heal();
    await resumeMoves(store.adapter, errText, {});
    expect(store.objects["a.0.new.power"].common).toMatchObject({ def: 0 });
    expect(store.objects["a.0.new.power"].native).not.toHaveProperty("movedDef");
    expect(store.states["a.0.new.power"].val).toBe(99);
  });

  it.each([{ fill: true as const }, undefined])(
    "into a datapoint that stands there without a value writes the old value first, never its default (%j)",
    async options => {
      const [objects, states] = devices(["old"]);
      const { custom: _custom, ...bare } = objects["a.0.old.power"].common as Record<string, unknown>;
      objects["a.0.new.power"] = { type: "state", common: bare, native: {} };
      const store = fakeStore(objects, states);
      const report = await (options
        ? moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, options)
        : moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText));
      expect(store.order).toContain("value a.0.new.power");
      expect(store.order).not.toContain("default a.0.new.power");
      expect(report).toMatchObject({ objects: 2, values: 1, series: 1 });
      expect(store.states["a.0.new.power"]).toEqual({ val: 1, ack: true, ts: 1000, lc: 500, q: 0 });
      expect(store.objects["a.0.new.power"]).toEqual({
        type: "state",
        common: { ...bare, custom: { "influxdb.0": { enabled: true, aliasId: "a.0.old.power" } } },
        native: {},
      });
    },
  );

  it("of a fill takes the default off a kept datapoint only where it writes it and no value stands there", async () => {
    const writes = async (recorded: boolean, value?: MovedValue): Promise<string[]> => {
      const [objects, states] = devices(["old"]);
      const { custom, ...bare } = objects["a.0.old.power"].common as Record<string, unknown>;
      objects["a.0.old.power"].common = recorded ? { ...bare, custom } : bare;
      objects["a.0.new.power"] = { type: "state", common: bare, native: {} };
      const store = fakeStore(objects, value ? { ...states, "a.0.new.power": value } : states);
      await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, { fill: true });
      return store.order.filter(line => line.endsWith(" a.0.new.power"));
    };
    const object = "object a.0.new.power";
    // nothing to add: the kept object is not written at all
    expect(await writes(false)).toEqual(["value a.0.new.power"]);
    // a value stands there, so no default can come: one write for the recording, one that ends the move
    expect(await writes(true, { val: 7, ack: true, ts: 2000, lc: 2000, q: 0 })).toEqual([object, object]);
  });

  it("of a replacement ends as without it once the next start resumed it and the adapter called it again", async () => {
    const make = (opts?: Parameters<typeof fakeStore>[2]): ReturnType<typeof removalStore> => {
      const objects = tree();
      objects["a.0.lamp.watts"] = { type: "state", common: { name: "Watts" }, native: { own: 1 } };
      objects["a.0.lamp.volts"] = { type: "state", common: { name: "Volts" }, native: {} };
      return removalStore(objects, VALUES(), {}, opts);
    };
    const run = (store: ReturnType<typeof removalStore>): Promise<number> =>
      replaceDatapoints(
        store.adapter,
        "a.0.old",
        id => (id === "a.0.old.power" ? ["a.0.lamp.watts", "a.0.lamp.volts"] : []),
        errText,
      );
    const whole = make();
    await run(whole);
    for (const how of ["stopAt", "failAt"]) {
      for (let n = 1; n <= whole.writes(); n++) {
        const store = make({ [how]: n });
        await run(store).catch(() => undefined);
        store.heal();
        await resumeMoves(store.adapter, errText, {});
        await run(store);
        // the controller deletes an object and only then takes its id out of the enums: between the two a room keeps the
        // id of an object that is gone and has no successor — it names nothing
        const { members } = store.objects["enum.rooms.living"].common as { members: string[] };
        members.splice(0, members.length, ...members.filter(id => id !== "a.0.old" || id in store.objects));
        expect(seen(store), `${how} ${n}`).toEqual(seen(whole));
      }
    }
  });
});

/**
 * dl-manager 0.3.0 to 0.5.0 and yamaha 3.0.0 to 3.4.0 moved a device with code of their own: the journal without
 * `movingFill` first (yamaha's without the namespace), every object under its new id — the device object first at
 * dl-manager, last at yamaha —, then every value, then the mark `idScheme`, then the delete. A stop in between leaves
 * the beginning of a move that carries no note.
 */
describe("a move an earlier version began with its own code", () => {
  const FORMS = {
    "dl-manager": { journal: "a.0.new", ids: ["a.0.old", "a.0.old.info", "a.0.old.info.online", "a.0.old.power"] },
    yamaha: { journal: "new", ids: ["a.0.old.info", "a.0.old.info.online", "a.0.old.power", "a.0.old"] },
  };
  /** The writes between the journal and the delete: four objects, two values, the mark. */
  const WRITES = 7;
  const HOWS: Record<string, (a: DatapointMoveAdapter) => Promise<unknown>> = {
    "the start, with options": a => resumeMoves(a, errText, {}),
    "the start, without": a => resumeMoves(a, errText),
    "the same call, with options": a => moveDatapoints(a, "a.0.old", "a.0.new", errText, {}),
    "the same call, without": a => moveDatapoints(a, "a.0.old", "a.0.new", errText),
  };
  const RUNS = Object.values(FORMS).flatMap((form, at) =>
    Object.entries(HOWS).map(([how, run]) => [`${Object.keys(FORMS)[at]}, ${how}`, form, run] as const),
  );

  /**
   * What the earlier version leaves when it ends after so many writes.
   *
   * @param form the order of its writes
   * @param writes how many of them were done
   * @param opts failure switches of the store
   */
  async function left(
    form: (typeof FORMS)[keyof typeof FORMS],
    writes: number,
    opts?: Parameters<typeof fakeStore>[2],
  ): Promise<ReturnType<typeof fakeStore>> {
    const { adapter, objects, states } = fakeStore(tree(), VALUES());
    const steps = [
      ...form.ids.map(id => (): Promise<unknown> => {
        const { object } = movedObject(id, objects[id], "a.0.old", "a.0.new");
        return adapter.setForeignObject(id.replace("a.0.old", "a.0.new"), object);
      }),
      ...Object.entries(VALUES()).map(
        ([id, value]) =>
          (): Promise<unknown> =>
            adapter.setState(id.replace("a.0.old", "a.0.new"), value),
      ),
      (): Promise<unknown> => adapter.extendForeignObjectAsync("a.0.new", { native: { idScheme: 2 } }),
    ];
    expect(steps).toHaveLength(WRITES);
    for (const step of steps.slice(0, writes)) {
      await step();
    }
    objects["a.0.old"].native = { model: "L1", movingTo: form.journal };
    return fakeStore(objects, states, opts);
  }

  /**
   * The end of the move: the one of a move nothing stopped, with the mark the earlier version had set.
   *
   * @param writes how many writes of the earlier version were done
   */
  async function ended(writes: number): Promise<unknown> {
    const whole = fakeStore(tree(), VALUES());
    await moveDatapoints(whole.adapter, "a.0.old", "a.0.new", errText, {});
    if (writes === WRITES) {
      whole.objects["a.0.new"].native = { model: "L1", idScheme: 2 };
    }
    return seen(whole);
  }

  it.each(RUNS)("is completed wherever it stopped (%s)", async (_name, form, run) => {
    for (let writes = 0; writes <= WRITES; writes++) {
      const store = await left(form, writes);
      await run(store.adapter);
      expect(seen(store), `${writes} writes`).toEqual(await ended(writes));
      expect(store.warn).not.toHaveBeenCalled();
      expect(store.info.mock.calls).toEqual([["Moved a.0.old → a.0.new"]]);
    }
  });

  it.each(RUNS)("is completed by the start after one that stopped as well (%s)", async (_name, form, run) => {
    for (const writes of [1, 3, 5, WRITES]) {
      const whole = await left(form, writes);
      await run(whole.adapter);
      for (let stopAt = 1; stopAt <= whole.writes(); stopAt++) {
        const store = await left(form, writes, { stopAt });
        await run(store.adapter).catch(() => undefined);
        // as long as the old root stands its journal says what it said: every start reads it the same way
        const old = store.objects["a.0.old"]?.native;
        expect([undefined, form.journal]).toContain(old?.movingTo);
        expect(old ?? {}).not.toHaveProperty("movingFill");
        store.heal();
        await run(store.adapter);
        expect(seen(store), `${writes} writes, stopped at ${stopAt}`).toEqual(await ended(writes));
      }
    }
  });

  it.each(RUNS)("takes the newer value, whichever side it stands on (%s)", async (_name, form, run) => {
    const newer: MovedValue = { val: 77, ack: true, ts: 9000, lc: 9000, q: 0 };
    for (const id of ["a.0.old.power", "a.0.new.power"]) {
      const store = await left(form, WRITES);
      store.states[id] = { ...newer };
      await run(store.adapter);
      expect(store.states["a.0.new.power"], id).toEqual(newer);
    }
  });

  it("keeps what stands there and adds the settings it lacks; the report counts the whole device", async () => {
    for (const form of Object.values(FORMS)) {
      const store = await left(form, 4);
      store.objects["a.0.new"].common = { name: "Renamed" };
      store.objects["a.0.old.power"].common = {
        ...store.objects["a.0.old.power"].common,
        custom: { "influxdb.0": { enabled: true } },
      };
      const resumed = await resumeMoves(store.adapter, errText, {});
      expect(resumed.get("a.0.old")).toEqual({ objects: 4, values: 2, series: 1, enums: 2 });
      expect(store.objects["a.0.new"].common).toEqual({ name: "Renamed" });
      expect(store.records("a.0.new.power")).toEqual(["influxdb.0 → a.0.old.power"]);
      expect(store.objects["a.0.new.power"].common).toMatchObject({ def: 0 });
    }
  });

  it("does not go into a device that has a journal of its own and stays", async () => {
    const store = fakeStore(...devices(["a", "b", "c"]));
    store.objects["a.0.a"].native = { serial: "a", movingTo: "a.0.b" };
    store.objects["a.0.b"].native = { serial: "b", movingTo: "a.0.c", movingFill: false };
    expect((await resumeMoves(store.adapter, errText, {})).size).toBe(0);
    expect(["a", "b", "c"].map(n => store.objects[`a.0.${n}`].native?.serial)).toEqual(["a", "b", "c"]);
    expect(store.states["a.0.b.power"].val).toBe(2);
  });

  it("is told apart by the journal alone: every journal of this file says whether it fills", async () => {
    const store = fakeStore(...devices(["a", "b"]));
    const write = store.adapter.setForeignObject;
    const journals: unknown[] = [];
    store.adapter.setForeignObject = (id, obj): Promise<unknown> => {
      const native = (obj as Obj).native;
      if (native?.movingTo !== undefined) {
        journals.push([id, native.movingTo, native.movingFill]);
      }
      return write(id, obj);
    };
    await moveDatapoints(store.adapter, ring(["a", "b"]), errText);
    expect(new Set(journals.map(journal => JSON.stringify(journal)))).toEqual(
      new Set([JSON.stringify(["a.0.a_moving", "a.0.b", false])]),
    );
  });
});

describe("a move the next start cannot complete", () => {
  /**
   * One start of an adapter that knows its devices by a mark in `native` and keeps one tree per device: it resumes, keeps
   * its hands off what is still open, takes a tree beside the one at the new id for a leftover, then moves what is left.
   *
   * @param store the store
   * @param names the devices, each moving to the id of the entry in `targets`
   * @param targets the new last segments
   */
  async function start(
    store: ReturnType<typeof fakeStore>,
    names: readonly string[],
    targets: readonly string[],
  ): Promise<void> {
    const open = [...(await resumeMoves(store.adapter, errText, {})).values()].filter(report => report.open === true);
    const hands = new Set(open.flatMap(({ ids }) => ids));
    const list: DatapointMove[] = [];
    names.forEach((serial, at) => {
      const to = `a.0.${targets[at]}`;
      const roots = Object.keys(store.objects).filter(id => store.objects[id].native?.serial === serial);
      if ([to, ...roots].some(id => hands.has(id))) {
        return;
      }
      if (!roots.includes(to)) {
        list.push({ from: `a.0.${serial}`, to });
        return;
      }
      for (const id of Object.keys(store.objects)) {
        if (roots.some(root => root !== to && (id === root || id.startsWith(`${root}.`)))) {
          delete store.objects[id];
          delete store.states[id];
        }
      }
    });
    await moveDatapoints(store.adapter, list, errText).catch(() => undefined);
    goOn(
      store,
      fakeStore(...devices(names)),
      open.filter(({ atOldId }) => atOldId).map(({ ids }) => ids[0]),
    );
  }

  const CASES: Record<string, [names: readonly string[], targets: readonly string[]]> = {
    "a move": [["a"], ["b"]],
    "a swap": [
      ["a", "b"],
      ["b", "a"],
    ],
    "a chain": [
      ["a", "b"],
      ["b", "c"],
    ],
  };

  describe.each(Object.entries(CASES))("%s", (_name, [names, targets]) => {
    it("loses nothing while one object can never be written, whichever it is", async () => {
      const whole = fakeStore(...devices(names));
      await start(whole, names, targets);
      const written = whole.order.filter(step => step.startsWith("object ")).map(step => step.slice("object ".length));
      expect(written).toContain(`a.0.${targets[0]}.power`);
      for (const id of new Set(written)) {
        const store = fakeStore(...devices(names));
        const heal = refuse(store, id);
        for (let n = 0; n < 3; n++) {
          await start(store, names, targets);
        }
        heal();
        await start(store, names, targets);
        await start(store, names, targets);
        expect(seen(store), id).toEqual(seen(whole));
      }
    });

    it("loses nothing when a write fails in the move and another one in the next start", async () => {
      const whole = fakeStore(...devices(names));
      await start(whole, names, targets);
      for (let first = 1; first <= whole.writes(); first++) {
        const broken = fakeStore(...devices(names), { failAt: first });
        await start(broken, names, targets);
        for (let second = 1; second <= whole.writes(); second++) {
          const store = fakeStore(structuredClone(broken.objects), structuredClone(broken.states), { failAt: second });
          await start(store, names, targets);
          store.heal();
          await start(store, names, targets);
          await start(store, names, targets);
          expect(seen(store), `${first}, then ${second}`).toEqual(seen(whole));
        }
      }
    });
  });

  it("is named with every id the device can stand under, the place in between of this very start too", async () => {
    const store = fakeStore(...devices(["a", "b"]), { stopAt: 4 });
    await expect(moveDatapoints(store.adapter, ring(["a", "b"]), errText)).rejects.toThrow("write 4");
    store.heal();
    expect(Object.keys(store.objects).filter(id => id.startsWith("a.0.a_moving"))).toEqual([]);
    const heal = refuse(store, "a.0.a_moving.power");
    // the other one is blocked: it waits under its old id, untouched
    expect([...(await resumeMoves(store.adapter, errText, {}))]).toEqual([
      ["a.0.a", { open: true, atOldId: true, ids: ["a.0.a", "a.0.a_moving", "a.0.b"] }],
    ]);
    heal();
    refuse(store, "a.0.a.power");
    expect([...(await resumeMoves(store.adapter, errText, {}))]).toEqual([
      ["a.0.a", { open: true, atOldId: false, ids: ["a.0.a", "a.0.a_moving", "a.0.b"] }],
      ["a.0.b", { open: true, atOldId: true, ids: ["a.0.b", "a.0.a"] }],
    ]);
  });
});

describe("a list of moves", () => {
  it("swaps two devices over a place in between — each keeps its value, series, room and alias, no line names the place", async () => {
    const store = fakeStore(...devices(["a", "b"]));
    const reports = await moveDatapoints(store.adapter, ring(["a", "b"]), errText);
    expect(store.order.slice(0, 5)).toEqual([
      "journal a.0.a → a.0.b (list)",
      "journal a.0.b → a.0.a",
      "journal a.0.a list written",
      "object a.0.a_moving",
      "object a.0.a_moving.power",
    ]);
    expect([...reports]).toEqual(
      [
        ["a.0.b", { objects: 2, values: 1, series: 1, enums: 3 }],
        ["a.0.a", { objects: 2, values: 1, series: 1, enums: 3 }],
      ].sort(),
    );
    expect(store.objects["a.0.b"]).toEqual({ type: "device", common: { name: "Device a" }, native: { serial: "a" } });
    expect(store.objects["a.0.a"]).toEqual({ type: "device", common: { name: "Device b" }, native: { serial: "b" } });
    expect(store.states["a.0.b.power"]).toEqual({ val: 1, ack: true, ts: 1000, lc: 500, q: 0 });
    expect(store.records("a.0.b.power")).toEqual(["influxdb.0 → a.0.a.power"]);
    expect(store.records("a.0.a.power")).toEqual(["influxdb.0 → a.0.b.power"]);
    expect(store.objects["enum.rooms.a"].common?.members).toEqual(["a.0.b", "a.0.b.power"]);
    expect((store.objects["alias.0.b"].common?.alias as { id: unknown }).id).toBe("a.0.a.power");
    expect(store.info.mock.calls).toEqual([["Moved a.0.b → a.0.a"], ["Moved a.0.a → a.0.b"]]);
    expect(store.warn).not.toHaveBeenCalled();
    expect(Object.keys(store.objects).filter(id => id.includes("_moving"))).toEqual([]);
  });

  it("steps aside only in a ring, once, and never onto a place something holds", async () => {
    const chain = fakeStore(...devices(["a", "b"]));
    await moveDatapoints(
      chain.adapter,
      [
        { from: "a.0.a", to: "a.0.b" },
        { from: "a.0.b", to: "a.0.c" },
      ],
      errText,
    );
    expect(chain.order.filter(step => step.includes("_moving"))).toEqual([]);
    expect(chain.objects["a.0.c"].native).toEqual({ serial: "b" });
    expect(chain.objects["a.0.b"].native).toEqual({ serial: "a" });
    const [objects, states] = devices(["a", "b", "c"]);
    objects["a.0.a_moving"] = { type: "folder", common: { name: "The user's" }, native: {} };
    objects["a.0.a_moving2.x"] = { type: "state", common: { name: "The user's" }, native: {} };
    const three = fakeStore(objects, states);
    await moveDatapoints(three.adapter, ring(["a", "b", "c"]), errText);
    expect(three.order.filter(step => step === "object a.0.a_moving3")).not.toEqual([]);
    expect(three.order.filter(step => step.includes("b_moving") || step.includes("c_moving"))).toEqual([]);
    expect(three.objects["a.0.a_moving"].common?.name).toBe("The user's");
    expect(["a", "b", "c"].map(n => three.objects[`a.0.${n}`].native?.serial)).toEqual(["c", "a", "b"]);
  });

  it("waits until a tree has left before it moves into the place inside it", async () => {
    const [objects, states] = devices(["a", "b"]);
    objects["a.0.b.inner"] = { type: "channel", common: { name: "Inner" }, native: { serial: "inner" } };
    const store = fakeStore(objects, states);
    const moves = [
      { from: "a.0.a", to: "a.0.b.inner" },
      { from: "a.0.b", to: "a.0.c" },
    ];
    await moveDatapoints(store.adapter, moves, errText);
    expect(store.objects["a.0.c.inner"].native).toEqual({ serial: "inner" });
    expect(store.objects["a.0.b.inner"].native).toEqual({ serial: "a" });
  });

  it("needs no list for one move, reports nothing moved for an id that is not there or stays, and refuses an id twice", async () => {
    const store = fakeStore(...devices(["a"]));
    const nothing = { objects: 0, values: 0, series: 0, enums: 0 };
    const same = [
      { from: "a.0.gone", to: "a.0.x" },
      { from: "a.0.a", to: "a.0.a" },
    ];
    expect([...(await moveDatapoints(store.adapter, same, errText)).values()]).toEqual([nothing, nothing]);
    expect(store.order).toEqual([]);
    const twice = [
      { from: "a.0.a", to: "a.0.x" },
      { from: "a.0.a", to: "a.0.y" },
    ];
    await expect(moveDatapoints(store.adapter, twice, errText)).rejects.toThrow("a.0.a is in the list of moves twice");
    await moveDatapoints(store.adapter, [{ from: "a.0.a", to: "a.0.x" }], errText);
    expect(store.order.filter(step => step.startsWith("journal"))).toEqual(["journal a.0.a → a.0.x"]);
  });

  it("goes on with the others when one fails, then throws its failure — what needs its place waits with its journal", async () => {
    const [objects, states] = devices(["a", "b", "x"]);
    const store = fakeStore(objects, states, { failValueOf: "a.0.c.power" });
    const moves = [
      { from: "a.0.a", to: "a.0.b" },
      { from: "a.0.b", to: "a.0.c" },
      { from: "a.0.x", to: "a.0.y" },
    ];
    await expect(moveDatapoints(store.adapter, moves, errText)).rejects.toThrow("db down");
    expect(store.objects["a.0.y"].native).toEqual({ serial: "x" });
    expect(store.objects["a.0.b"].native).toEqual({ serial: "b", movingTo: "a.0.c", movingFill: false });
    expect(store.objects["a.0.a"].native).toEqual({ serial: "a", movingTo: "a.0.b", movingFill: false, movingAll: "" });
    expect(store.warn.mock.calls.flat()).toEqual([
      "a.0.a is not moved to a.0.b, its place is not free yet, the next start tries again — a.0.a stays as it is",
    ]);
    store.heal();
    expect([...(await resumeMoves(store.adapter, errText, {})).keys()]).toEqual(["a.0.b", "a.0.a"]);
    expect(store.objects["a.0.b"].native).toEqual({ serial: "a" });
  });

  it("swaps as a fill too: the place in between carries the kind of the move", async () => {
    const whole = fakeStore(...devices(["a", "b"]));
    await moveDatapoints(whole.adapter, ring(["a", "b"]), errText);
    const store = fakeStore(...devices(["a", "b"]));
    await moveDatapoints(store.adapter, ring(["a", "b"]), errText, { fill: true });
    expect(seen(store)).toEqual(seen(whole));
    expect(store.order.filter(step => step.startsWith("journal a.0.b →"))).toEqual(["journal a.0.b → a.0.a (fill)"]);
  });

  it("leaves what lives under a target inside the old tree in its rooms and aliases", async () => {
    const [objects, states] = devices(["a"]);
    objects["a.0.a.inner.power"] = { type: "state", common: { name: "Own" }, native: {} };
    objects["enum.rooms.a"].common = { members: ["a.0.a.power", "a.0.a.inner.power"] };
    objects["alias.0.own"] = { type: "state", common: { name: "Own", alias: { id: "a.0.a.inner.power" } } };
    const store = fakeStore(objects, states);
    objects["a.0.a.watts"] = { type: "state", common: { name: "Watts" }, native: {} };
    objects["enum.functions.f"] = { type: "enum", common: { members: ["a.0.a.watts"] } };
    await moveDatapoints(store.adapter, "a.0.a", "a.0.a.inner", errText, { fill: true });
    expect(store.objects["enum.rooms.a"].common?.members).toEqual(["a.0.a.inner.power"]);
    expect(store.objects["enum.functions.f"].common?.members).toEqual(["a.0.a.inner.watts"]);
    expect(store.objects["alias.0.own"].common?.alias).toEqual({ id: "a.0.a.inner.power" });
    expect(
      Object.keys(store.objects)
        .filter(id => id.startsWith("a.0."))
        .sort(),
    ).toEqual(["a.0.a.inner", "a.0.a.inner.power", "a.0.a.inner.watts"]);
  });

  it("goes on with the start when the trees of the open moves cannot be read", async () => {
    const store = fakeStore(...devices(["a"]));
    store.objects["a.0.a"].native = { movingTo: "a.0.b" };
    const list = store.adapter.getObjectListAsync;
    store.adapter.getObjectListAsync = params =>
      params.startkey === "a.0." ? list(params) : Promise.reject(new Error("db down"));
    expect([...(await resumeMoves(store.adapter, errText, {}))]).toEqual([
      ["a.0.a", { open: true, atOldId: true, ids: ["a.0.a", "a.0.b"] }],
    ]);
    expect(store.warn.mock.calls.flat()).toEqual([
      "The interrupted moves could not be taken up again: [via helper] db down",
    ]);
    expect(store.order).toEqual([]);
  });

  it("moves without a line through a port that has no info", async () => {
    const store = fakeStore(...devices(["a"]));
    store.adapter.log = { warn: store.warn };
    expect((await carried(moveDatapoints(store.adapter, "a.0.a", "a.0.b", errText, {}))).objects).toBe(2);
  });
});

describe("a target that is taken", () => {
  const BLOCKED = { blocked: true };

  it("stays untouched, a device of the adapter as well as a folder of the user or a lone datapoint below it", async () => {
    const holders: Array<[string, Obj]> = [
      ["a.0.new", { type: "device", common: { name: "Another lamp" }, native: { model: "L9" } }],
      ["a.0.new", { type: "folder", common: { name: "The user's folder" }, native: {} }],
      ["a.0.new.power", { type: "state", common: { name: "The user's datapoint" }, native: {} }],
    ];
    for (const [id, obj] of holders) {
      const store = fakeStore({ ...tree(), [id]: obj }, VALUES());
      const before = seen(store);
      expect(await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, {})).toEqual(BLOCKED);
      expect(store.warn.mock.calls).toEqual([
        [`a.0.old is not moved to a.0.new, ${id} already lives there — a.0.old stays as it is`],
      ]);
      expect(store.info).not.toHaveBeenCalled();
      expect([store.order, seen(store)]).toEqual([[], before]);
    }
  });

  it("holds every move that needs the place of a blocked one, and the second of two moves to one id", async () => {
    const store = fakeStore(...devices(["a", "b", "c", "x"]));
    const moves = [
      { from: "a.0.a", to: "a.0.b" },
      { from: "a.0.b", to: "a.0.c" },
      { from: "a.0.x", to: "a.0.b" },
    ];
    expect([...(await moveDatapoints(store.adapter, moves, errText)).values()]).toEqual([BLOCKED, BLOCKED, BLOCKED]);
    expect(store.order).toEqual([]);
    expect(store.warn.mock.calls.flat()).toEqual([
      "a.0.x is not moved to a.0.b, a.0.a already moves there — a.0.x stays as it is",
      "a.0.b is not moved to a.0.c, a.0.c already lives there — a.0.b stays as it is",
      "a.0.a is not moved to a.0.b, a.0.b already lives there — a.0.a stays as it is",
    ]);
  });

  it("is not taken by the tree that moves there itself — up to its own parent or down below itself", async () => {
    const up = fakeStore({
      "a.0.d.sub": { type: "channel", common: { name: "Sub" }, native: {} },
      "a.0.d.sub.s": { type: "state", common: { name: "S" }, native: {} },
    });
    await moveDatapoints(up.adapter, "a.0.d.sub", "a.0.d", errText, {});
    expect(Object.keys(up.objects).sort()).toEqual(["a.0.d", "a.0.d.s"]);
    const down = (opts = {}): ReturnType<typeof fakeStore> =>
      fakeStore({ "a.0.s": { type: "state", common: { name: "S" }, native: {} } }, { "a.0.s": { val: 1 } }, opts);
    const whole = down();
    await moveDatapoints(whole.adapter, "a.0.s", "a.0.s.last", errText, {});
    expect(Object.keys(whole.objects)).toEqual(["a.0.s.last"]);
    const stopped = down({ stopAt: 4 });
    await expect(moveDatapoints(stopped.adapter, "a.0.s", "a.0.s.last", errText, {})).rejects.toThrow("write 4");
    stopped.heal();
    await resumeMoves(stopped.adapter, errText, {});
    expect(seen(stopped)).toEqual(seen(whole));
    const own = fakeStore({ ...tree(), "a.0.old.power.last": { type: "state", common: { name: "L" }, native: {} } });
    expect(await moveDatapoints(own.adapter, "a.0.old.power", "a.0.old.power.last", errText, {})).toEqual(BLOCKED);
  });
});

/**
 * The form of the callers before round 204 — no options, or the delete alone (`blocked` and `open` are not in its types).
 */
describe("a call without options", () => {
  // Nothing, and a delete of the caller's own.
  const HOWS: Array<(store: ReturnType<typeof fakeStore>) => MoveRemove | undefined> = [
    () => undefined,
    store => async ids => {
      for (const id of ids) {
        await store.adapter.delForeignObjectAsync(id);
      }
    },
  ];

  /** The lamp and, under its new id, what the adapter already made there — without a recording, one value of its own. */
  function made(): ReturnType<typeof fakeStore> {
    const objects = tree();
    objects["a.0.new"] = { type: "device", common: { name: "Made" }, native: { model: "L2" } };
    objects["a.0.new.info.online"] = { type: "state", common: { name: "Made", type: "boolean" }, native: {} };
    objects["a.0.new.power"] = { type: "state", common: { name: "Made", type: "number" }, native: {} };
    return fakeStore(objects, { ...VALUES(), "a.0.new.power": { val: 7, ack: true, ts: 9000, lc: 9000, q: 0 } });
  }

  it.each(HOWS)("keeps a target that is there and hands it the recording under the old id (%#)", async how => {
    const store = made();
    const report: MoveReport = await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, how(store));
    expect(report).toEqual({ objects: 1, values: 1, series: 1, enums: 2 });
    expect(store.objects["a.0.new"]).toEqual({ type: "device", common: { name: "Made" }, native: { model: "L2" } });
    expect(store.objects["a.0.new.info.online"].common).toMatchObject({
      name: "Made",
      custom: { "influxdb.0": { enabled: true, aliasId: "a.0.old.info.online" } },
    });
    expect(store.records("a.0.new.info.online")).toEqual(["influxdb.0 → a.0.old.info.online", "sql.0 → my.series"]);
    expect(Object.keys(store.objects).filter(id => id.startsWith("a.0.old"))).toEqual([]);
    expect(store.warn).not.toHaveBeenCalled();
  });

  it.each(HOWS)("leaves a value of its own at the target (%#)", async how => {
    const store = made();
    await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, how(store));
    expect(store.states["a.0.new.power"]).toEqual({ val: 7, ack: true, ts: 9000, lc: 9000, q: 0 });
    expect(store.states["a.0.new.info.online"].val).toBe(true);
  });

  it.each(HOWS)("throws when the move stays, the old tree whole, and the same call moves it later (%#)", async how => {
    const whole = fakeStore(...devices(["a", "b"]));
    await moveDatapoints(whole.adapter, "a.0.a", "a.0.c", errText);
    await moveDatapoints(whole.adapter, "a.0.b", "a.0.a", errText);

    const store = fakeStore(...devices(["a", "b"]));
    const heal = refuse(store, "enum.rooms.a");
    await moveDatapoints(store.adapter, "a.0.a", "a.0.c", errText, how(store));
    const [root, power, value] = [
      store.objects["a.0.b"],
      store.objects["a.0.b.power"],
      store.states["a.0.b.power"],
    ].map(part => structuredClone(part));
    await expect(moveDatapoints(store.adapter, "a.0.b", "a.0.a", errText, how(store))).rejects.toThrow(
      "a.0.b is not moved to a.0.a",
    );
    expect(store.warn.mock.calls.flat().at(-1)).toContain("still names it as an old id");
    // the target is free: this is a move, no fill
    expect(store.objects["a.0.b"]).toEqual({ ...root, native: { serial: "b", movingTo: "a.0.a", movingFill: false } });
    expect([store.objects["a.0.b.power"], store.states["a.0.b.power"]]).toEqual([power, value]);
    expect(store.objects["a.0.a"]).toBeUndefined();
    heal();
    expect(await moveDatapoints(store.adapter, "a.0.b", "a.0.a", errText, how(store))).toMatchObject({ objects: 2 });
    expect(seen(store)).toEqual(seen(whole));
  });

  /**
   * Moves the lamp until its delete fails: everything is copied, the old id is still there, and the device goes on
   * reporting under it.
   *
   * @param store the store
   */
  async function stopped(store: ReturnType<typeof fakeStore>): Promise<void> {
    vi.spyOn(store.adapter, "delForeignObjectAsync").mockRejectedValueOnce(new Error("db down"));
    await expect(moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText)).rejects.toThrow("db down");
    store.states["a.0.old.power"] = { val: 55, ack: true, ts: 10000, lc: 10000, q: 0 };
  }

  it.each(HOWS)("hands the target it began the newer value, by the next start and by the same call (%#)", async how => {
    const started = fakeStore(tree(), VALUES());
    await stopped(started);
    expect(started.states["a.0.new.power"].val).toBe(42);
    expect([...(await resumeMoves(started.adapter, errText, how(started))).keys()]).toEqual(["a.0.old"]);

    const called = fakeStore(tree(), VALUES());
    await stopped(called);
    await moveDatapoints(called.adapter, "a.0.old", "a.0.new", errText, how(called));

    for (const store of [started, called]) {
      expect(store.states["a.0.new.power"]).toMatchObject({ val: 55, ts: 10000 });
      expect(Object.keys(store.objects).filter(id => id.startsWith("a.0.old"))).toEqual([]);
      expect(store.warn).not.toHaveBeenCalled();
    }
  });

  it.each(HOWS)("goes on filling a target it began to fill: its own value stays (%#)", async how => {
    const store = made();
    await stopped(store);
    expect(store.objects["a.0.new"].native).toMatchObject({ movedCarry: { from: "a.0.old" } });
    await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, how(store));
    expect(store.states["a.0.new.power"]).toEqual({ val: 7, ack: true, ts: 9000, lc: 9000, q: 0 });
    expect(store.warn).not.toHaveBeenCalled();
  });

  it.each(HOWS)("fills a target that still carries the note of a completed move of the same old id (%#)", async how => {
    const store = fakeStore(tree(), VALUES());
    const heal = refuse(store, "enum.rooms.living");
    await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, how(store));
    expect(store.objects["a.0.new"].native).toMatchObject({ movedCarry: { from: "a.0.old" } });
    // the device was made again under its old id, and the room cannot be written yet
    store.objects["a.0.old"] = { type: "device", common: { name: "Again" }, native: {} };
    store.objects["a.0.old.power"] = { type: "state", common: { name: "Power", type: "number" }, native: {} };
    store.states["a.0.old.power"] = { val: 55, ack: true, ts: 10000, lc: 10000, q: 0 };
    await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, how(store));
    expect(store.objects["a.0.new"].common?.name).toBe("Lamp");
    expect(store.states["a.0.new.power"].val).toBe(42);
    expect(Object.keys(store.objects).filter(id => id.startsWith("a.0.old"))).toEqual([]);
    heal();
    await resumeMoves(store.adapter, errText, how(store));
    expect(store.objects["enum.rooms.living"].common?.members).toEqual(["a.0.other", "a.0.new", "a.0.new.power"]);
    expect(store.objects["a.0.new"].native).toEqual({ model: "L1" });
  });

  it.each(HOWS)("takes its own tree below the target for no device that is there (%#)", async how => {
    const below = (): ReturnType<typeof fakeStore> =>
      fakeStore({
        "a.0.dev.old": { type: "device", common: { name: "Lamp" }, native: {} },
        "a.0.dev.old.power": { type: "state", common: { name: "Power", type: "number" }, native: {} },
      });
    const [store, strict] = [below(), below()];
    await moveDatapoints(store.adapter, "a.0.dev.old", "a.0.dev", errText, how(store));
    await moveDatapoints(strict.adapter, "a.0.dev.old", "a.0.dev", errText, {});
    expect(store.order).toContain("journal a.0.dev.old → a.0.dev");
    expect([store.order, seen(store)]).toEqual([strict.order, seen(strict)]);
  });

  it("reads nothing outside its own tree", async () => {
    const store = made();
    const read = vi.spyOn(store.adapter, "getObjectListAsync");
    await expect(moveDatapoints(store.adapter, "a.0.old", "b.0.new", errText)).rejects.toThrow(
      "b.0.new is no datapoint",
    );
    expect(read).not.toHaveBeenCalled();
  });

  it.each(HOWS)("resumes with the completed moves alone, a failed one is named in a warning (%#)", async how => {
    const objects = tree();
    objects["a.0.old"].native = { model: "L1", movingTo: "a.0.new" };
    objects["a.0.other"].native = { movingTo: "a.0.moved" };
    const store = fakeStore(objects, VALUES(), { failValueOf: "a.0.new.info.online" });
    const done: Map<string, MoveReport> = await resumeMoves(store.adapter, errText, how(store));
    expect([...done]).toEqual([["a.0.other", { ...NOTHING, objects: 1, enums: 1 }]]);
    expect(store.warn.mock.calls.flat()).toEqual([
      "The move of a.0.old to a.0.new could not be completed: [via helper] db down",
    ]);
  });

  it("is no list and no empty options: a taken target blocks both, and nothing is written", async () => {
    const store = made();
    const before = seen(store);
    expect(await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, {})).toEqual({ blocked: true });
    const list = await moveDatapoints(store.adapter, [{ from: "a.0.old", to: "a.0.new" }], errText);
    expect([...list]).toEqual([["a.0.old", { blocked: true }]]);
    expect([store.order, seen(store)]).toEqual([[], before]);
  });
});

describe("a move under another target than an earlier one of the same old id", () => {
  it("runs when that move is through, although its note is still there", async () => {
    const store = fakeStore(tree(), VALUES());
    const heal = refuse(store, "enum.rooms.living");
    await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, {});
    heal();
    store.objects["a.0.old"] = { type: "device", common: { name: "Again" }, native: {} };
    const report = await moveDatapoints(store.adapter, "a.0.old", "a.0.next", errText, {});
    expect(report).toMatchObject({ objects: 1 });
    expect(store.objects["a.0.next"].common?.name).toBe("Again");
    expect(store.objects["a.0.new"].native).toEqual({ model: "L1" });
  });

  it("leaves the old id of a note held, also in a list that goes to the place of the note", async () => {
    const store = fakeStore(...devices(["a", "b", "d"]));
    refuse(store, "enum.rooms.a");
    await moveDatapoints(store.adapter, "a.0.a", "a.0.c", errText, {});
    const list = [
      { from: "a.0.b", to: "a.0.a" },
      { from: "a.0.d", to: "a.0.c" },
    ];
    expect([...(await moveDatapoints(store.adapter, list, errText, { fill: true }))]).toEqual([
      ["a.0.b", { blocked: true }],
      ["a.0.d", { blocked: true }],
    ]);
  });

  it("runs when that move has a journal alone: what lives at its target is another device", async () => {
    const store = fakeStore(tree(), VALUES());
    store.objects["a.0.old"].native = { model: "L1", movingTo: "a.0.other" };
    expect(await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, {})).toMatchObject({ objects: 4 });
    expect(store.objects["a.0.new"].native).toEqual({ model: "L1" });
  });
});

describe("a room, function or alias that cannot be written", () => {
  it("stays noted on the new root and is carried by the next start — the rest is not written again", async () => {
    const store = fakeStore(...devices(["a"]));
    const heal = refuse(store, "enum.rooms.a");
    expect((await carried(moveDatapoints(store.adapter, "a.0.a", "a.0.b", errText, {}))).enums).toBe(1);
    expect(store.objects["a.0.b"].native).toEqual({
      serial: "a",
      movedCarry: {
        from: "a.0.a",
        copied: true,
        enums: { "enum.rooms.a": { "a.0.a": ["a.0.b"], "a.0.a.power": ["a.0.b.power"] } },
        aliases: {},
      },
    });
    expect(store.warn).toHaveBeenCalledTimes(1);
    await resumeMoves(store.adapter, errText, {});
    expect(store.objects["enum.rooms.a"].common?.members).toEqual([]);
    heal();
    store.order.length = 0;
    expect([...(await resumeMoves(store.adapter, errText, {})).keys()]).toEqual(["a.0.a"]);
    expect(store.order).toEqual(["object enum.rooms.a", "object a.0.b"]);
    expect(store.objects["enum.rooms.a"].common?.members).toEqual(["a.0.b", "a.0.b.power"]);
    expect(store.objects["a.0.b"].native).toEqual({ serial: "a" });
  });

  it("a failed write after the delete ends no move — the device lives under its new id, and the next start completes it", async () => {
    const whole = fakeStore(...devices(["a"]));
    await moveDatapoints(whole.adapter, "a.0.a", "a.0.b", errText, {});
    const store = fakeStore(...devices(["a"]), { failAt: whole.writes() });
    expect(await moveDatapoints(store.adapter, "a.0.a", "a.0.b", errText, {})).toMatchObject({ objects: 2, values: 1 });
    expect(store.warn.mock.calls).toEqual([
      [
        `The move of a.0.a to a.0.b is not complete, the next start goes on: [via helper] write ${whole.writes()} failed`,
      ],
    ]);
    expect(store.info).not.toHaveBeenCalled();
    expect(store.objects["a.0.a"]).toBeUndefined();
    expect([...(await resumeMoves(store.adapter, errText, {})).keys()]).toEqual(["a.0.a"]);
    expect(seen(store)).toEqual(seen(whole));
  });

  it("is tried again by the same call as well — it reports the move once all of it is written", async () => {
    const store = fakeStore(...devices(["a"]));
    const heal = refuse(store, "enum.rooms.a");
    await moveDatapoints(store.adapter, "a.0.a", "a.0.b", errText, {});
    expect(await moveDatapoints(store.adapter, "a.0.a", "a.0.b", errText, {})).toEqual(NOTHING);
    expect(store.info).not.toHaveBeenCalled();
    heal();
    expect(await moveDatapoints(store.adapter, "a.0.a", "a.0.b", errText, {})).toEqual({ ...NOTHING, enums: 2 });
    expect(store.info.mock.calls).toEqual([["Moved a.0.a → a.0.b"]]);
  });

  it("is written before the device that carries it moves on", async () => {
    const store = fakeStore(...devices(["a"]));
    const heal = refuse(store, "enum.rooms.a");
    await moveDatapoints(store.adapter, "a.0.a", "a.0.b", errText, {});
    heal();
    await moveDatapoints(store.adapter, "a.0.b", "a.0.c", errText, {});
    expect(store.objects["enum.rooms.a"].common?.members).toEqual(["a.0.c", "a.0.c.power"]);
    expect(store.objects["a.0.c"].native).toEqual({ serial: "a" });
    expect(store.info.mock.calls).toEqual([["Moved a.0.a → a.0.b"], ["Moved a.0.b → a.0.c"]]);
  });

  it("is tried again before a move takes the id it names, and keeps that move waiting when it fails again", async () => {
    const once = fakeStore(...devices(["a", "b"]));
    refuse(once, "alias.0.a", 1);
    await moveDatapoints(once.adapter, ring(["a", "b"]), errText);
    const whole = fakeStore(...devices(["a", "b"]));
    await moveDatapoints(whole.adapter, ring(["a", "b"]), errText);
    expect(seen(once)).toEqual(seen(whole));

    const store = fakeStore(...devices(["a", "b"]));
    const heal = refuse(store, "alias.0.a");
    // neither lives under a place the report could name: the first one is on its way
    await expect(moveDatapoints(store.adapter, ring(["a", "b"]), errText)).rejects.toThrow(
      "a.0.a is on its way to a.0.b, its place is not free yet, the next start tries again",
    );
    expect(store.objects["a.0.b"].native).toMatchObject({ serial: "b", movingTo: "a.0.a" });
    expect(store.objects["a.0.a"]).toBeUndefined();
    expect((store.objects["alias.0.b"].common?.alias as { id: unknown }).id).toBe("a.0.b.power");
    const waits = store.warn.mock.calls.flat().filter((line: string) => line.includes("is not moved"));
    expect(waits).toEqual([
      "a.0.b is not moved to a.0.a, a room, function or alias still names it as an old id, the next start tries again — a.0.b stays as it is",
    ]);
    expect([...(await resumeMoves(store.adapter, errText, {}))]).toEqual([
      ["a.0.a", { open: true, atOldId: false, ids: ["a.0.a", "a.0.a_moving", "a.0.b"] }],
    ]);
    expect(store.warn.mock.calls.flat().at(-1)).toBe(
      "The move of a.0.a to a.0.b could not be completed: [via helper] a.0.a is on its way to a.0.b, its place is not free yet, the next start tries again",
    );
    expect(store.objects["a.0.b"].native).toMatchObject({ serial: "b", movingTo: "a.0.a" });
    heal();
    expect([...(await resumeMoves(store.adapter, errText, {})).keys()].sort()).toEqual(["a.0.a", "a.0.b"]);
    expect(seen(store)).toEqual(seen(whole));
  });

  it("keeps the tree that carries the note where it is, and a kept target whose own note is open", async () => {
    const store = fakeStore(...devices(["a"]));
    const heal = refuse(store, "alias.0.a");
    await moveDatapoints(store.adapter, "a.0.a", "a.0.b", errText, {});
    expect((await moveDatapoints(store.adapter, "a.0.b", "a.0.c", errText, {})).blocked).toBe(true);
    expect(store.warn.mock.calls.flat().at(-1)).toBe(
      "a.0.b is not moved to a.0.c, its rooms, functions and aliases are not complete yet, the next start tries again — a.0.b stays as it is",
    );
    expect(store.objects["a.0.b"].native).toMatchObject({ movingTo: "a.0.c", movedCarry: { from: "a.0.a" } });
    store.objects["a.0.x"] = { type: "device", common: { name: "X" }, native: {} };
    store.objects["enum.rooms.x"] = { type: "enum", common: { members: ["a.0.x"] } };
    expect((await moveDatapoints(store.adapter, "a.0.x", "a.0.b", errText, { fill: true })).blocked).toBe(true);
    expect(store.warn.mock.calls.flat().at(-1)).toContain(
      "the rooms, functions and aliases there are not complete yet",
    );
    expect(store.objects["a.0.b"].native).toMatchObject({ movedCarry: { from: "a.0.a" } });
    heal();
    expect((await carried(moveDatapoints(store.adapter, "a.0.x", "a.0.b", errText, { fill: true }))).enums).toBe(1);
    expect((store.objects["alias.0.a"].common?.alias as { id: unknown }).id).toBe("a.0.b.power");
    expect(store.objects["enum.rooms.x"].common?.members).toEqual(["a.0.b"]);
    await resumeMoves(store.adapter, errText, {});
    expect((store.objects["alias.0.a"].common?.alias as { id: unknown }).id).toBe("a.0.c.power");
  });

  it("ends the move before it deletes when the rooms or the aliases cannot be read — the next start completes it", async () => {
    for (const [pattern, what] of [
      ["enum.*", "Room and function assignments"],
      ["alias.*", "Aliases"],
    ]) {
      const store = fakeStore(tree(), VALUES());
      const read = store.adapter.getForeignObjectsAsync;
      store.adapter.getForeignObjectsAsync = (asked, type) =>
        asked === pattern ? Promise.reject(new Error("db down")) : read(asked, type);
      await expect(moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, {})).rejects.toThrow(
        `${what} could not be read: [via helper] db down`,
      );
      expect(store.order.filter(step => step.startsWith("delete"))).toEqual([]);
      expect((await resumeMoves(store.adapter, errText, {})).get("a.0.old")?.open).toBe(true);
      store.adapter.getForeignObjectsAsync = read;
      expect((await resumeMoves(store.adapter, errText, {})).get("a.0.old")?.open).toBeUndefined();
      expect(store.objects["enum.rooms.living"].common?.members).toEqual(["a.0.other", "a.0.new", "a.0.new.power"]);
    }
  });

  it("does not hold a tree whose note names no old id", async () => {
    const store = fakeStore({ "a.0.a": { type: "device", common: {}, native: { movedCarry: {} } } });
    expect((await carried(moveDatapoints(store.adapter, "a.0.a", "a.0.b", errText, {}))).objects).toBe(1);
    expect(store.objects["a.0.b"].native).toEqual({});
    expect(store.warn).not.toHaveBeenCalled();
  });

  it("is named, and the start goes on, when the note itself cannot be taken out", async () => {
    const store = fakeStore({
      "a.0.b": { type: "device", common: {}, native: { movedCarry: { from: "a.0.a", enums: {}, aliases: {} } } },
      "a.0.c": { type: "device", common: {}, native: { movedCarry: null } },
    });
    refuse(store, "a.0.b");
    await resumeMoves(store.adapter, errText, {});
    expect(store.warn.mock.calls).toEqual([
      ["The rooms, functions and aliases of a.0.b could not be completed: [via helper] db down"],
    ]);
  });
});

describe("a replacement and its note", () => {
  const state = (native: Record<string, unknown> = {}): Obj => ({ type: "state", common: { name: "N" }, native });

  it("stands on the first successor that exists, through the caller's write — and none at all throws before the removal", async () => {
    const objects = { ...tree(), "a.0.second": state() };
    const store = removalStore(objects, VALUES());
    const written: string[] = [];
    const write = (id: string, obj: ioBroker.SettableObject): Promise<unknown> => {
      written.push(`${id} ${Object.keys(obj.native ?? {}).join()}`);
      return store.adapter.setForeignObject(id, obj);
    };
    const next = (id: string): string[] => (id === "a.0.old.power" ? ["a.0.first", "a.0.second"] : []);
    await replaceDatapoints(store.adapter, "a.0.old", next, errText, { write });
    expect(written).toEqual(["a.0.second movedCarry", "a.0.second "]);
    const none = removalStore(tree(), VALUES());
    await expect(replaceDatapoints(none.adapter, "a.0.old", next, errText)).rejects.toThrow(
      "none of the datapoints that replace a.0.old is there",
    );
    expect(none.order).toEqual([]);
    expect(await replaceDatapoints(none.adapter, "a.0.old", () => [], errText)).toBe(0);
    expect(Object.keys(none.objects).filter(id => id.startsWith("a.0.old"))).toEqual([]);
  });

  it("completes an open note of another old id first, and takes the next successor when that fails", async () => {
    const open = {
      movedCarry: { from: "a.0.gone", enums: {}, aliases: { "alias.0.lamp": { "a.0.gone": "a.0.first" } } },
    };
    const make = (): ReturnType<typeof removalStore> => {
      const objects: Record<string, Obj> = { ...tree(), "a.0.first": state(open), "a.0.second": state() };
      objects["alias.0.lamp"] = { type: "state", common: { name: "L", alias: { id: "a.0.gone" } } };
      return removalStore(objects, VALUES());
    };
    const next = (id: string): string[] => (id === "a.0.old.power" ? ["a.0.first", "a.0.second"] : []);
    const store = make();
    await replaceDatapoints(store.adapter, "a.0.old", next, errText);
    expect((store.objects["alias.0.lamp"].common?.alias as { id: unknown }).id).toBe("a.0.first");
    expect(store.objects["a.0.first"].native).toEqual({});
    const failing = make();
    const write = failing.adapter.setForeignObject;
    failing.adapter.setForeignObject = (id, obj): Promise<unknown> =>
      id === "alias.0.lamp" ? Promise.reject(new Error("db down")) : write(id, obj);
    await replaceDatapoints(failing.adapter, "a.0.old", next, errText);
    expect(failing.objects["a.0.first"].native).toEqual(open);
    expect(failing.order).toContain("object a.0.second");
    expect(failing.objects["enum.rooms.living"].common?.members).toEqual(["a.0.other", "a.0.first", "a.0.second"]);
  });
});

describe("the new root says whose it is", () => {
  const state = (serial: string): Obj => ({ type: "state", common: { name: serial }, native: { serial } });

  it("a journal alone is no beginning — what lives at the target by then stays, a list blocked at its start too", async () => {
    const lone = fakeStore(...devices(["a"]), { stopAt: 2 });
    await expect(moveDatapoints(lone.adapter, "a.0.a", "a.0.b", errText, {})).rejects.toThrow("write 2");
    lone.heal();
    lone.objects["a.0.b"] = { type: "folder", common: { name: "The user's" }, native: {} };
    expect((await resumeMoves(lone.adapter, errText, {})).size).toBe(0);
    expect(lone.objects["a.0.b"].common?.name).toBe("The user's");
    expect(lone.objects["a.0.a"].native?.serial).toBe("a");

    const list = fakeStore(...devices(["a", "b"]), { stopAt: 2 });
    const chain = [
      { from: "a.0.a", to: "a.0.b" },
      { from: "a.0.b", to: "a.0.c" },
    ];
    await expect(moveDatapoints(list.adapter, chain, errText)).rejects.toThrow("write 2");
    list.heal();
    list.objects["a.0.c"] = { type: "folder", common: { name: "The user's" }, native: {} };
    for (let start = 0; start < 2; start++) {
      expect((await resumeMoves(list.adapter, errText, {})).size).toBe(0);
      expect(["a", "b"].map(n => list.objects[`a.0.${n}`].native?.serial)).toEqual(["a", "b"]);
    }
  });

  it("of two journals to one target the one that began there goes on, for a fill too", async () => {
    const store = fakeStore(...devices(["b", "c"]), { stopAt: 9 });
    await expect(moveDatapoints(store.adapter, "a.0.c", "a.0.t", errText, {})).rejects.toThrow("write 9");
    store.heal();
    store.objects["a.0.b"].native = { serial: "b", movingTo: "a.0.t" };
    await resumeMoves(store.adapter, errText, {});
    expect(store.objects["a.0.t"].native).toEqual({ serial: "c" });
    expect(store.states["a.0.t.power"].val).toBe(2);
    expect(store.objects["a.0.b"].native?.serial).toBe("b");

    for (let stopAt = 5; stopAt < 12; stopAt++) {
      const [objects, states] = devices(["b", "d"]);
      const fills = fakeStore(objects, states, { stopAt });
      const two = [
        { from: "a.0.d", to: "a.0.f" },
        { from: "a.0.b", to: "a.0.f" },
      ];
      await expect(moveDatapoints(fills.adapter, two, errText, { fill: true })).rejects.toThrow();
      fills.heal();
      await resumeMoves(fills.adapter, errText, {});
      expect([stopAt, fills.objects["a.0.f"].native?.serial, fills.states["a.0.f.power"].val]).toEqual([
        stopAt,
        "d",
        2,
      ]);
    }
  });

  it("takes no place of a device whose own journal was emptied", async () => {
    const store = fakeStore(...devices(["a", "aa", "b"]));
    for (const [id, to] of [
      ["a", "b"],
      ["aa", "c"],
      ["b", "c"],
    ]) {
      store.objects[`a.0.${id}`].native = { serial: id, movingTo: `a.0.${to}` };
    }
    await resumeMoves(store.adapter, errText, {});
    expect(["a", "b", "c"].map(n => store.objects[`a.0.${n}`]?.native?.serial)).toEqual(["a", "b", "aa"]);
  });

  it("keeps what is complete there when the delete stopped, and the newer value", async () => {
    const store = fakeStore(...devices(["a"]), { stopAt: 9 });
    await expect(moveDatapoints(store.adapter, "a.0.a", "a.0.b", errText, {})).rejects.toThrow("write 9");
    store.heal();
    expect(store.objects["a.0.a.power"]).toBeUndefined();
    // the adapter went on under the old id
    store.objects["a.0.a.power"] = { type: "state", common: { name: "New" }, native: {} };
    store.states["a.0.a.power"] = { val: 55, ack: true, ts: 9000, lc: 9000, q: 0 };
    await resumeMoves(store.adapter, errText, {});
    expect(store.records("a.0.b.power")).toEqual(["influxdb.0 → a.0.a.power"]);
    expect(store.states["a.0.b.power"].val).toBe(55);

    const early = fakeStore(...devices(["a"]), { stopAt: 6 });
    await expect(moveDatapoints(early.adapter, "a.0.a", "a.0.b", errText, {})).rejects.toThrow("write 6");
    early.heal();
    early.states["a.0.b.power"] = { val: 99, ack: true, ts: 9000, lc: 9000, q: 0 };
    await resumeMoves(early.adapter, errText, {});
    expect(early.states["a.0.b.power"].val).toBe(99);
  });

  it("tells every finished move in one line, wherever it stopped, and the start gets it reported", async () => {
    const whole = fakeStore(tree(), VALUES());
    await moveDatapoints(whole.adapter, "a.0.old", "a.0.new", errText, {});
    for (let stopAt = 2; stopAt <= whole.writes(); stopAt++) {
      const store = fakeStore(tree(), VALUES(), { stopAt });
      await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, {}).catch(() => undefined);
      store.heal();
      const resumed = await resumeMoves(store.adapter, errText, {});
      expect([stopAt, store.info.mock.calls]).toEqual([stopAt, [["Moved a.0.old → a.0.new"]]]);
      expect([stopAt, [...resumed.keys()]]).toEqual([stopAt, ["a.0.old"]]);
    }
  });

  it("is completed by the same call on the next start as well, for an adapter that only repeats it", async () => {
    const whole = fakeStore(tree(), VALUES());
    await moveDatapoints(whole.adapter, "a.0.old", "a.0.new", errText, {});
    for (let stopAt = 2; stopAt <= whole.writes(); stopAt++) {
      const store = fakeStore(tree(), VALUES(), { stopAt });
      await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, {}).catch(() => undefined);
      store.heal();
      await moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText, {});
      expect([stopAt, seen(store)]).toEqual([stopAt, seen(whole)]);
    }
  });

  it("does not start a second way while the first is under way", async () => {
    const store = fakeStore(...devices(["a", "b"]), { failAt: 6 });
    await expect(moveDatapoints(store.adapter, ring(["a", "b"]), errText)).rejects.toThrow("write 6");
    expect(await moveDatapoints(store.adapter, "a.0.a", "a.0.d", errText, {})).toMatchObject({ blocked: true });
    await resumeMoves(store.adapter, errText, {});
    expect(["a", "b", "d"].map(n => store.objects[`a.0.${n}`]?.native?.serial)).toEqual(["b", "a", undefined]);
  });

  it("a move of its own waits for the rooms and aliases another call left open", async () => {
    const [objects, states] = devices(["a", "c"]);
    const store = fakeStore(objects, states);
    const write = store.adapter.setForeignObject;
    store.adapter.setForeignObject = (id, obj): Promise<unknown> =>
      id === "enum.rooms.a" ? Promise.reject(new Error("db down")) : write(id, obj);
    await moveDatapoints(store.adapter, "a.0.a", "a.0.b", errText, {});
    expect(await moveDatapoints(store.adapter, "a.0.c", "a.0.a", errText, {})).toMatchObject({ blocked: true });
    store.adapter.setForeignObject = write;
    await moveDatapoints(store.adapter, "a.0.c", "a.0.a", errText, {});
    expect(store.objects["enum.rooms.a"].common?.members).toEqual(["a.0.b", "a.0.b.power"]);
    expect(store.objects["enum.rooms.c"].common?.members).toEqual(["a.0.a", "a.0.a.power"]);
  });

  it("keeps the open note of a child until it is written, then moves the tree", async () => {
    const store = fakeStore(...devices(["a"]));
    const write = store.adapter.setForeignObject;
    store.adapter.setForeignObject = (id, obj): Promise<unknown> =>
      id === "alias.0.a" ? Promise.reject(new Error("db down")) : write(id, obj);
    await moveDatapoints(store.adapter, "a.0.a.power", "a.0.a.watts", errText, {});
    expect(await moveDatapoints(store.adapter, "a.0.a", "a.0.b", errText, {})).toMatchObject({ blocked: true });
    store.adapter.setForeignObject = write;
    await resumeMoves(store.adapter, errText, {});
    expect(store.objects["alias.0.a"].common?.alias).toEqual({ id: "a.0.b.watts" });
    expect(store.objects["a.0.b.watts"]).toBeDefined();
  });

  it("waits for every open note of what came into the tree from elsewhere", async () => {
    const [objects, states] = devices(["a"]);
    for (const n of ["p", "q"]) {
      objects[`a.0.${n}`] = state(n);
      objects[`alias.0.${n}`] = { type: "state", common: { name: `Alias ${n}`, alias: { id: `a.0.${n}` } } };
    }
    const store = fakeStore(objects, states);
    const write = store.adapter.setForeignObject;
    const refused = new Set(["alias.0.p", "alias.0.q"]);
    store.adapter.setForeignObject = (id, obj): Promise<unknown> =>
      refused.has(id) ? Promise.reject(new Error("db down")) : write(id, obj);
    await moveDatapoints(store.adapter, "a.0.p", "a.0.a.p", errText, {});
    await moveDatapoints(store.adapter, "a.0.q", "a.0.a.q", errText, {});
    // the last one can be written by now, the first one cannot
    refused.delete("alias.0.q");
    expect(await moveDatapoints(store.adapter, "a.0.a", "a.0.b", errText, {})).toMatchObject({ blocked: true });
    refused.clear();
    await resumeMoves(store.adapter, errText, {});
    expect(["p", "q"].map(n => store.objects[`alias.0.${n}`].common?.alias)).toEqual([
      { id: "a.0.b.p" },
      { id: "a.0.b.q" },
    ]);
  });

  it("moves a part of a tree out before the tree, and keeps the tree while the part cannot leave", async () => {
    const [objects, states] = devices(["a"]);
    objects["a.0.a.x"] = state("ax");
    const list = [
      { from: "a.0.a", to: "a.0.b" },
      { from: "a.0.a.x", to: "a.0.c" },
    ];
    const store = fakeStore(objects, states);
    await moveDatapoints(store.adapter, list, errText);
    expect(store.objects["a.0.c"].native).toEqual({ serial: "ax" });
    expect(Object.keys(store.objects).filter(id => id.startsWith("a.0."))).toEqual(
      expect.arrayContaining(["a.0.b", "a.0.b.power", "a.0.c"]),
    );
    expect(store.objects["a.0.b.x"]).toBeUndefined();

    const [again, values] = devices(["a"]);
    again["a.0.a.x"] = state("ax");
    values["a.0.a.x"] = { val: 5, ack: true, ts: 1, lc: 1, q: 0 };
    const failing = fakeStore(again, values, { failValueOf: "a.0.c" });
    await expect(moveDatapoints(failing.adapter, list, errText)).rejects.toThrow("db down");
    expect(failing.objects["a.0.a"].native).toMatchObject({ serial: "a", movingTo: "a.0.b" });
    expect(failing.warn).toHaveBeenCalledWith(
      "a.0.a is not moved to a.0.b, a part of it is not moved yet, the next start tries again — a.0.a stays as it is",
    );
    failing.heal();
    await resumeMoves(failing.adapter, errText, {});
    expect(failing.objects["a.0.c"].native).toEqual({ serial: "ax" });
    expect(failing.objects["a.0.b.x"]).toBeUndefined();
    expect(failing.objects["a.0.b"].native).toEqual({ serial: "a" });

    const [stuck, there] = devices(["a", "c"]);
    stuck["a.0.a.x"] = state("ax");
    const stays = fakeStore(stuck, there);
    await moveDatapoints(stays.adapter, list, errText);
    expect(stays.order).toEqual([]);
  });

  it("writes no target over what another move brings below or above it", async () => {
    const [objects, states] = devices(["a", "b"]);
    objects["a.0.a.sub"] = state("sub");
    const store = fakeStore(objects, states);
    await moveDatapoints(
      store.adapter,
      [
        { from: "a.0.a", to: "a.0.t" },
        { from: "a.0.b", to: "a.0.t.sub" },
      ],
      errText,
    );
    expect(store.objects["a.0.t.sub"].native).toEqual({ serial: "sub" });
    expect(store.objects["a.0.b"].native).toEqual({ serial: "b" });
  });

  it("steps aside to no place whose old id a room still names", async () => {
    const store = fakeStore(...devices(["a", "b", "a_moving"]));
    const write = store.adapter.setForeignObject;
    store.adapter.setForeignObject = (id, obj): Promise<unknown> =>
      id === "enum.rooms.all" ? Promise.reject(new Error("db down")) : write(id, obj);
    await moveDatapoints(store.adapter, "a.0.a_moving", "a.0.c", errText, {});
    await expect(moveDatapoints(store.adapter, ring(["a", "b"]), errText)).rejects.toThrow("a.0.a is on its way");
    expect(store.objects["a.0.a_moving"]).toBeUndefined();
    expect(store.objects["a.0.a_moving2"].native).toMatchObject({ serial: "a" });
    store.adapter.setForeignObject = write;
    await resumeMoves(store.adapter, errText, {});
    expect((store.objects["enum.rooms.all"].common?.members as string[]).sort()).toEqual([
      "a.0.a.power",
      "a.0.b.power",
      "a.0.c.power",
    ]);
  });

  it("steps aside when a moved id is an old id of the same tree, and to a place outside every tree", async () => {
    const up = fakeStore(
      { "a.0.d.sub": state("root"), "a.0.d.sub.sub": state("inner"), "a.0.d.sub.sub.deep": state("deep") },
      { "a.0.d.sub.sub": { val: 7, ack: true, ts: 1, lc: 1, q: 0 } },
    );
    await moveDatapoints(up.adapter, "a.0.d.sub", "a.0.d", errText, {});
    expect(Object.entries(up.objects).map(([id, o]) => `${id} ${o.native?.serial as string}`)).toEqual([
      "a.0.d root",
      "a.0.d.sub inner",
      "a.0.d.sub.deep deep",
    ]);
    expect(up.states["a.0.d.sub"].val).toBe(7);

    const crossed = fakeStore({ "a.0.a.x": state("ax"), "a.0.b.y": state("by") });
    await moveDatapoints(
      crossed.adapter,
      [
        { from: "a.0.a.x", to: "a.0.b" },
        { from: "a.0.b.y", to: "a.0.a" },
      ],
      errText,
    );
    expect(["a", "b"].map(n => crossed.objects[`a.0.${n}`].native?.serial)).toEqual(["by", "ax"]);
    expect(Object.keys(crossed.objects).sort()).toEqual(["a.0.a", "a.0.b"]);
  });

  it("leaves a status id alone that lives under a target inside the old tree", async () => {
    const store = fakeStore({
      "a.0.a": { type: "device", common: { statusStates: { onlineId: "a.0.a.inner.online" } }, native: {} },
      "a.0.a.inner.online": state("online"),
    });
    await moveDatapoints(store.adapter, "a.0.a", "a.0.a.inner", errText, { fill: true });
    expect(store.objects["a.0.a.inner"].common?.statusStates).toEqual({ onlineId: "a.0.a.inner.online" });
  });

  it("fills a datapoint the adapter made itself with the user's settings, and its default value counts as none", async () => {
    const store = fakeStore(tree(), VALUES());
    store.objects["a.0.new"] = {
      type: "state",
      common: { name: "Made", custom: { "sql.0": null, "history.0": { enabled: false } } },
      native: {},
    };
    store.objects["a.0.old.info.online"].common = {
      name: "Online",
      custom: {
        "influxdb.0": { enabled: true },
        "sql.0": { enabled: true, aliasId: "s" },
        "history.0": { enabled: true },
      },
    };
    store.states["a.0.new"] = { val: "", ack: true, ts: 9000, lc: 9000, q: 0x20 };
    const report = await moveDatapoints(store.adapter, "a.0.old.info.online", "a.0.new", errText, { fill: true });
    expect(report).toMatchObject({ values: 1, series: 1 });
    expect(store.objects["a.0.new"].common).toEqual({
      name: "Made",
      custom: {
        "influxdb.0": { enabled: true, aliasId: "a.0.old.info.online" },
        "sql.0": { enabled: true, aliasId: "s" },
        "history.0": { enabled: false },
      },
    });
    expect(store.states["a.0.new"].val).toBe(true);
    expect(store.records("a.0.new")).toEqual(["influxdb.0 → a.0.old.info.online", "sql.0 → s"]);
  });
});
