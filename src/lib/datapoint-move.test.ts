import {
  keepSeriesUnder,
  moveDatapoints,
  movedId,
  movedObject,
  resumeMoves,
  type DatapointMoveAdapter,
  type MovedValue,
} from "./datapoint-move";

type Obj = Record<string, unknown> & {
  type?: string;
  common?: Record<string, unknown>;
  native?: Record<string, unknown>;
};

/**
 * A fake object and state store that records every call in order — the controller's own part of a delete (the id
 * leaves every enum) included, so a test proves the journal comes first, the delete last.
 *
 * @param objects the objects by id (enums and aliases among them)
 * @param states the values by id
 * @param opts failure switches
 * @param opts.failValueOf reject the value write of this new id
 */
function fakeStore(
  objects: Record<string, Obj>,
  states: Record<string, MovedValue> = {},
  opts: { failValueOf?: string } = {},
): {
  adapter: DatapointMoveAdapter;
  order: string[];
  objects: Record<string, Obj>;
  states: Record<string, MovedValue>;
  warn: ReturnType<typeof vi.fn>;
  heal: () => void;
} {
  const order: string[] = [];
  const warn = vi.fn();
  const fail = { value: opts.failValueOf };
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
    setForeignObject: (id: string, obj: Record<string, unknown>): Promise<unknown> => {
      order.push(`object ${id}`);
      objects[id] = structuredClone(obj);
      return Promise.resolve({});
    },
    extendForeignObjectAsync: (id: string, part: { native: { movingTo: string } }): Promise<unknown> => {
      order.push(`journal ${id} → ${part.native.movingTo}`);
      objects[id] = { ...objects[id], native: { ...objects[id].native, ...part.native } };
      return Promise.resolve({});
    },
    getStateAsync: (id: string): Promise<unknown> => Promise.resolve(structuredClone(states[id] ?? null)),
    setState: (id: string, state: MovedValue): Promise<unknown> => {
      order.push(`value ${id}`);
      if (fail.value === id) {
        return Promise.reject(new Error("db down"));
      }
      states[id] = structuredClone(state);
      return Promise.resolve({});
    },
    delForeignObjectAsync: (id: string): Promise<unknown> => {
      order.push(`delete ${id}`);
      delete objects[id];
      delete states[id];
      // the controller's removeIdFromAllEnums
      for (const o of Object.values(objects)) {
        const members = o.common?.members;
        if (o.type === "enum" && o.common && Array.isArray(members)) {
          o.common.members = (members as string[]).filter(m => m !== id);
        }
      }
      return Promise.resolve();
    },
    log: { warn },
  };
  const heal = (): void => {
    fail.value = undefined;
  };
  return { adapter, order, objects, states, warn, heal };
}

const errText = (e: unknown): string => `[via helper] ${e instanceof Error ? e.message : String(e)}`;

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
    "a.0.old.power": { type: "state", common: { name: "Power", type: "number" } },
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
    old.native = { model: "L1", movingTo: "a.0.new" };
    const { object, series } = movedObject("a.0.old", old, "a.0.old", "a.0.new");
    expect(object).toEqual({
      type: "device",
      common: { name: "Lamp", statusStates: { onlineId: "a.0.new.info.online", errorId: "other.0.x" } },
      native: { model: "L1" },
    });
    expect(series).toBe(0);
    expect(old.native).toEqual({ model: "L1", movingTo: "a.0.new" });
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

describe("moveDatapoints", () => {
  it("carries the values of states only — a state without one and a leftover value of a device write none", async () => {
    const { adapter, states } = fakeStore(
      {
        "a.0.d": { type: "device", common: { name: "D" }, native: {} },
        "a.0.d.s": { type: "state", common: { name: "S" }, native: {} },
      },
      { "a.0.d": { val: 1, ack: true, ts: 1, lc: 1, q: 0 } },
    );
    expect(await moveDatapoints(adapter, "a.0.d", "a.0.e", errText)).toEqual({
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
    expect(await moveDatapoints(adapter, "a.0.s", "a.0.t", errText)).toEqual({
      objects: 1,
      values: 1,
      series: 0,
      enums: 0,
    });
    expect(states["a.0.t"]).toEqual({ val: null, ack: false, ts: 5, q: 0 });
  });

  it("writes the journal first, then objects with their series, then values, and deletes the old ids last — leaves first, the root last", async () => {
    const { adapter, order, objects, states } = fakeStore(tree(), VALUES());
    const report = await moveDatapoints(adapter, "a.0.old", "a.0.new", errText);
    expect(order).toEqual([
      "journal a.0.old → a.0.new",
      "object a.0.new",
      "object a.0.new.info",
      "object a.0.new.power",
      "object a.0.new.info.online",
      "value a.0.new.power",
      "value a.0.new.info.online",
      "delete a.0.old.info.online",
      "delete a.0.old.info",
      "delete a.0.old.power",
      "delete a.0.old",
      "object enum.rooms.living",
      "object alias.0.lamp",
    ]);
    expect(report).toEqual({ objects: 4, values: 2, series: 1, enums: 2 });
    expect(objects["a.0.new.info.online"].common?.custom).toEqual({
      "influxdb.0": { enabled: true, aliasId: "a.0.old.info.online" },
      "history.0": { enabled: false },
      "sql.0": { enabled: true, aliasId: "my.series" },
    });
    expect(objects["a.0.new"].native).toEqual({ model: "L1" });
    expect(states["a.0.new.power"]).toEqual({ val: 42, ack: false, ts: 2000, lc: 1500, q: 0x40 });
    expect(states["a.0.new.info.online"]).toEqual({ val: true, ack: true, ts: 1000, lc: 500, q: 0 });
    expect(Object.keys(objects).filter(id => id.startsWith("a.0.old"))).toEqual([]);
    expect(objects["enum.rooms.living"].common?.members).toEqual(["a.0.other", "a.0.new", "a.0.new.power"]);
    expect((objects["alias.0.lamp"].common?.alias as { id: unknown }).id).toBe("a.0.new.power");
  });

  it("moves one state alone, journaled on itself, with a value that carries no quality as quality 0", async () => {
    const { adapter, order, states } = fakeStore(tree(), {
      "a.0.other": { val: "x", ack: true, ts: 5, lc: 4 } as MovedValue,
    });
    expect(await moveDatapoints(adapter, "a.0.other", "a.0.moved", errText)).toEqual({
      objects: 1,
      values: 1,
      series: 0,
      enums: 1,
    });
    expect(order.slice(0, 4)).toEqual([
      "journal a.0.other → a.0.moved",
      "object a.0.moved",
      "value a.0.moved",
      "delete a.0.other",
    ]);
    expect(states["a.0.moved"]).toEqual({ val: "x", ack: true, ts: 5, lc: 4, q: 0 });
  });

  it("gives the caller's delete the old ids, the deepest first and the root last", async () => {
    const { adapter } = fakeStore(tree(), VALUES());
    const remove = vi.fn(() => Promise.resolve());
    await moveDatapoints(adapter, "a.0.old", "a.0.new", errText, remove);
    expect(remove).toHaveBeenCalledWith(["a.0.old.info.online", "a.0.old.info", "a.0.old.power", "a.0.old"]);
  });

  it("writes nothing where nothing lives under the old id, and no value for a state that has none", async () => {
    const { adapter, order } = fakeStore(tree());
    expect(await moveDatapoints(adapter, "a.0.gone", "a.0.new", errText)).toEqual({
      objects: 0,
      values: 0,
      series: 0,
      enums: 0,
    });
    expect(order).toEqual([]);
    const report = await moveDatapoints(adapter, "a.0.old", "a.0.new", errText);
    expect(report.values).toBe(0);
    expect(order).not.toContain("value a.0.new.power");
  });

  it("an interrupted move leaves every old id with its journal, and the next start completes it", async () => {
    const store = fakeStore(tree(), VALUES(), { failValueOf: "a.0.new.power" });
    await expect(moveDatapoints(store.adapter, "a.0.old", "a.0.new", errText)).rejects.toThrow("db down");
    expect(store.objects["a.0.old"].native).toEqual({ model: "L1", movingTo: "a.0.new" });
    expect(store.objects["a.0.old.info.online"].common?.custom).toEqual(tree()["a.0.old.info.online"].common?.custom);
    expect(store.objects["a.0.new.power"]).toBeDefined();
    store.heal();
    store.order.length = 0;
    const done = await resumeMoves(store.adapter, errText);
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
});

describe("resumeMoves", () => {
  it("leaves an instance without a journal alone and names a move that fails again — it stays journaled", async () => {
    const quiet = fakeStore(tree(), VALUES());
    expect((await resumeMoves(quiet.adapter, errText)).size).toBe(0);
    expect(quiet.order).toEqual([]);
    const objects = tree();
    objects["a.0.old"].native = { model: "L1", movingTo: "a.0.new" };
    objects["a.0.other"].native = { movingTo: "" };
    const store = fakeStore(objects, VALUES(), { failValueOf: "a.0.new.info.online" });
    expect((await resumeMoves(store.adapter, errText)).size).toBe(0);
    expect(store.warn).toHaveBeenCalledWith(
      "The move of a.0.old to a.0.new could not be completed: [via helper] db down",
    );
    expect(store.objects["a.0.old"].native).toEqual({ model: "L1", movingTo: "a.0.new" });
    expect(store.order).not.toContain("journal a.0.old → a.0.new");
  });
});
