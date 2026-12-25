// Fleet master — the release run requires this file byte for byte in every adapter; change it in
// Entwicklung/.consistency-master, never in an adapter.
import { FAKE_FEATURES, FAKE_SEALED, FakeAdapter, FakeTermination } from "./adapter-fake";
import { KnownObjects } from "./known-objects";
import { removeObject, REPORT_MS } from "./object-removal";
import { failStart, SETTINGS_CATEGORY, SettingsError } from "./start-failure";

/**
 * A state object.
 *
 * @param common more of its `common`
 * @returns the object
 */
function state(common: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "state", common: { name: "x", ...common }, native: {} };
}

/** A state a user records with history.0. */
const recorded = state({ custom: { "history.0": { enabled: true } } });

/**
 * The `common` of an object the fake holds.
 *
 * @param fake the adapter
 * @param id the full id
 * @returns its common
 */
function commonOf(fake: FakeAdapter, id: string): Record<string, unknown> | undefined {
  return fake.objects.get(id)?.common as Record<string, unknown> | undefined;
}

/** An adapter's own port to the object database, typed like `ioBroker.Adapter` returns objects. */
interface ObjectPort {
  /** One object. */
  getForeignObjectAsync(id: string): Promise<ioBroker.Object | null | undefined>;
  /** The objects of one type. */
  getForeignObjectsAsync(pattern: string, type: "enum"): Promise<Record<string, ioBroker.Object>>;
  /** The objects between two ids. */
  getObjectListAsync(params: {
    startkey: string;
    endkey: string;
  }): Promise<{ rows: Array<{ id: string; value: ioBroker.Object }> }>;
}

describe("FakeAdapter — start", () => {
  it("takes the namespace from the name, or as given, and copies the settings", () => {
    expect(new FakeAdapter().namespace).toBe("demo.0");
    const named = new FakeAdapter({ name: "other" });
    expect([named.namespace, named.name]).toEqual(["other.0", "other"]);
    expect(new FakeAdapter({ namespace: "lamp.3" }).name).toBe("lamp");
    const config = { deleteRecordedStates: false };
    const fake = new FakeAdapter({ config });
    expect(fake.config.deleteRecordedStates).toBe(false);
    config.deleteRecordedStates = true;
    expect(fake.config.deleteRecordedStates).toBe(false);
  });

  it("takes its folder from dirname with slashes, else the working directory", () => {
    expect(new FakeAdapter({ dirname: "C:\\adapters\\demo" }).adapterDir).toBe("C:/adapters/demo");
    expect(new FakeAdapter().adapterDir).toBe(process.cwd());
  });

  it("puts the namespace in front of an own id as js-controller's fixId does", () => {
    const fake = new FakeAdapter();
    expect([fake.full("a.b"), fake.full("demo.0.a"), fake.full("demo.0"), fake.full("")]).toEqual([
      "demo.0.a.b",
      "demo.0.a",
      "demo.0",
      "demo.0",
    ]);
  });

  it("holds the start objects under their full id, each a copy with its id", () => {
    const start = state();
    const fake = new FakeAdapter({ objects: { a: start, "demo.0.b": state() } });
    expect([...fake.objects.keys()]).toEqual(["demo.0.a", "demo.0.b"]);
    expect(fake.objects.get("demo.0.a")?._id).toBe("demo.0.a");
    (start.common as Record<string, unknown>).name = "changed";
    expect(commonOf(fake, "demo.0.a")?.name).toBe("x");
  });
});

describe("FakeAdapter — reading the database", () => {
  it("lists every id between the keys, both included, sorted, each row a copy", async () => {
    const fake = new FakeAdapter({ objects: { c: state(), b: state(), "a.x": state(), a: state(), ab: state() } });
    const { rows } = await fake.getObjectListAsync({ startkey: "demo.0.a", endkey: "demo.0.b" });
    expect(rows.map(row => row.id)).toEqual(["demo.0.a", "demo.0.a.x", "demo.0.ab", "demo.0.b"]);
    (rows[0].value.common as Record<string, unknown>).name = "changed";
    expect(commonOf(fake, "demo.0.a")?.name).toBe("x");
  });

  it("reads one object as a copy and answers null for a missing one", async () => {
    const fake = new FakeAdapter({ objects: { a: state() } });
    const read = await fake.getForeignObjectAsync("demo.0.a");
    expect(read?.type).toBe("state");
    (read?.common as Record<string, unknown>).name = "changed";
    expect(commonOf(fake, "demo.0.a")?.name).toBe("x");
    expect(await fake.getForeignObjectAsync("demo.0.missing")).toBeNull();
  });

  it("reads the objects of one type whose id matches the pattern, a dot only as a dot", async () => {
    const fake = new FakeAdapter({
      objects: {
        "enum.rooms.kitchen": { type: "enum", common: { members: [] } },
        "enum.rooms.hall": { type: "state", common: {} },
        enumX: { type: "enum", common: { members: [] } },
      },
    });
    const enums = await fake.getForeignObjectsAsync("demo.0.enum.*", "enum");
    expect(Object.keys(enums)).toEqual(["demo.0.enum.rooms.kitchen"]);
  });

  // Round 187 (R187-3, hueemu 2026-11-19 06:37): its own port, typed like ioBroker.Adapter, took the stand-in only through
  // a cast, which switches off the type check that shows a drift between port and stand-in — the form of ioBroker.Object
  it("is an own port typed like the real adapter, without a cast", async () => {
    const fake = new FakeAdapter({
      objects: { a: state(), "enum.x": { type: "enum", common: { name: "e", members: [] } } },
    });
    const port: ObjectPort = fake;
    expect((await port.getForeignObjectAsync("demo.0.a"))?.type).toBe("state");
    expect(Object.keys(await port.getForeignObjectsAsync("demo.0.enum.*", "enum"))).toEqual(["demo.0.enum.x"]);
    expect(
      (await port.getObjectListAsync({ startkey: "demo.0.a", endkey: "demo.0.a" })).rows[0].value.common.name,
    ).toBe("x");
  });

  // Round 187 (R187-3): sealed guards hand the stand-in their own map of plain records — a narrower type of `objects`
  // broke their type check in the pre-check of 2026-11-19 15:12, and a sealed guard never breaks under a round's master
  it("keeps the map of plain records a guard hands it, and returns those objects in the port's form", async () => {
    const shared = new Map<string, Record<string, unknown>>([["demo.0.a", { ...state(), _id: "demo.0.a" }]]);
    class GuardAdapter extends FakeAdapter {
      public override readonly objects = shared;
    }
    const port: ObjectPort = new GuardAdapter();
    expect((await port.getForeignObjectAsync("demo.0.a"))?.common.name).toBe("x");
    const copy = await port.getForeignObjectAsync("demo.0.a");
    (copy?.common as Record<string, unknown>).name = "changed";
    expect((shared.get("demo.0.a")?.common as Record<string, unknown>).name).toBe("x");
  });
});

describe("FakeAdapter — writing objects", () => {
  it("merges an extend into the stored object, or starts one", async () => {
    const fake = new FakeAdapter({ objects: { a: state() } });
    await fake.extendObject("a", { common: { role: "value" } });
    expect(commonOf(fake, "demo.0.a")).toEqual({ name: "x", role: "value" });
    await fake.extendObject("new", { type: "channel", common: { name: "n" } });
    expect(fake.objects.get("demo.0.new")).toEqual({ type: "channel", common: { name: "n" }, _id: "demo.0.new" });
  });

  it("keeps the user's recording when the whole object is replaced without it", async () => {
    const fake = new FakeAdapter({ objects: { a: recorded } });
    await fake.setForeignObject("demo.0.a", state({ role: "value" }));
    expect(commonOf(fake, "demo.0.a")).toEqual({
      name: "x",
      role: "value",
      custom: { "history.0": { enabled: true } },
    });
  });
});

describe("FakeAdapter — deleting as js-controller 7.2.5", () => {
  it("changes nothing for an id that is not there", async () => {
    const fake = new FakeAdapter({ objects: { a: state() } });
    await fake.delObjectAsync("missing");
    expect([...fake.objects.keys()]).toEqual(["demo.0.a"]);
  });

  it("refuses an object with dontDelete without recursive, and keeps it with recursive", async () => {
    const fake = new FakeAdapter({
      objects: { a: state({ dontDelete: true }), "a.x": state(), "a.y": state({ dontDelete: true }) },
    });
    await expect(fake.delObjectAsync("a")).rejects.toThrow("not deletable");
    expect([...fake.objects.keys()]).toEqual(["demo.0.a", "demo.0.a.x", "demo.0.a.y"]);
    await fake.delObjectAsync("a", { recursive: true });
    expect([...fake.objects.keys()]).toEqual(["demo.0.a", "demo.0.a.y"]);
  });

  it("takes only the root without recursive, and with it every id below — never a sibling with a longer name", async () => {
    const fake = new FakeAdapter({ objects: { a: state(), "a.x": state(), ab: state() } });
    await fake.delObjectAsync("a");
    expect([...fake.objects.keys()]).toEqual(["demo.0.a.x", "demo.0.ab"]);
    const again = new FakeAdapter({ objects: { a: state(), "a.x": state(), "a.x.y": state(), ab: state() } });
    await again.delObjectAsync("a", { recursive: true });
    expect([...again.objects.keys()]).toEqual(["demo.0.ab"]);
  });

  it("deletes the state of every deleted object and takes it out of every enum", async () => {
    const fake = new FakeAdapter({
      objects: {
        a: state(),
        "a.x": state(),
        b: state(),
        "enum.rooms.kitchen": { type: "enum", common: { members: ["demo.0.a.x", "demo.0.b"] } },
        "group.g": { type: "channel", common: { members: ["demo.0.a.x"] } },
        "meta.m": { type: "meta" },
      },
    });
    fake.states.set("demo.0.a.x", { val: 1, ack: true });
    fake.states.set("demo.0.b", { val: 2, ack: true });
    await fake.delForeignObjectAsync("demo.0.a", { recursive: true });
    expect([...fake.states.keys()]).toEqual(["demo.0.b"]);
    expect(commonOf(fake, "demo.0.enum.rooms.kitchen")?.members).toEqual(["demo.0.b"]);
    expect(commonOf(fake, "demo.0.group.g")?.members).toEqual(["demo.0.a.x"]);
    expect(fake.objects.get("demo.0.meta.m")).toEqual({ type: "meta", _id: "demo.0.meta.m" });
  });
});

describe("FakeAdapter — timers, messages, notifications, the end", () => {
  it("records every log line with its level, in order", () => {
    const fake = new FakeAdapter();
    expect(fake.log.level).toBe("info");
    fake.log.silly("s");
    fake.log.debug("d");
    fake.log.info("i");
    fake.log.warn("w");
    fake.log.error("e");
    expect(fake.lines).toEqual([
      { level: "silly", message: "s" },
      { level: "debug", message: "d" },
      { level: "info", message: "i" },
      { level: "warn", message: "w" },
      { level: "error", message: "e" },
    ]);
  });

  it("fires a timer only when the test runs it, a cleared one never, each once", () => {
    const fake = new FakeAdapter();
    const fired: string[] = [];
    fake.setTimeout(() => fired.push("a"), 10);
    const cleared = fake.setTimeout(() => fired.push("b"), 20);
    fake.setTimeout(() => {
      fired.push("c");
      fake.setTimeout(() => fired.push("d"), 5);
    }, 30);
    fake.clearTimeout(cleared);
    fake.clearTimeout(undefined);
    expect(fired).toEqual([]);
    expect(fake.runTimers()).toBe(2);
    expect(fired).toEqual(["a", "c"]);
    expect(fake.runTimers()).toBe(1);
    expect(fired).toEqual(["a", "c", "d"]);
    expect(fake.runTimers()).toBe(0);
    expect(fake.timers.map(timer => timer.ms)).toEqual([10, 20, 30, 5]);
  });

  it("records a message as sent and answers it — every recording instance confirms unless the test says otherwise", async () => {
    const fake = new FakeAdapter();
    const message = [{ id: "demo.0.a" }];
    expect(await fake.sendToAsync("history.0", "deleteAll", message, { timeout: 30 })).toEqual({ success: true });
    message[0].id = "changed";
    expect(fake.sent).toEqual([
      { instance: "history.0", command: "deleteAll", message: [{ id: "demo.0.a" }], timeout: 30 },
    ]);
    fake.answer = sent => ({ error: sent.instance });
    expect(await fake.sendToAsync("sql.0", "deleteAll", [], { timeout: 1 })).toEqual({ error: "sql.0" });
  });

  it("records notifications, subscriptions and certificates, and ends with the exit code", async () => {
    const fake = new FakeAdapter();
    await fake.registerNotification("demo", "userActionRequired", "text");
    await fake.subscribeForeignObjectsAsync("system.certificates");
    fake.certificates = { key: "k" };
    expect(fake.notifications).toEqual([{ scope: "demo", category: "userActionRequired", message: "text" }]);
    expect(fake.subscriptions).toEqual(["system.certificates"]);
    expect(await fake.getCertificatesAsync()).toEqual({ key: "k" });
    let ended: unknown;
    try {
      fake.terminate("why", 6);
    } catch (err) {
      ended = err;
    }
    expect(ended).toBeInstanceOf(FakeTermination);
    expect(ended).toMatchObject({ reason: "why", exitCode: 6 });
  });

  it("seals a text so that only it opens it again", () => {
    const fake = new FakeAdapter();
    const sealed = fake.encrypt("secret");
    expect(sealed.startsWith(FAKE_SEALED)).toBe(true);
    expect(sealed).not.toContain("secret");
    expect(fake.decrypt(sealed)).toBe("secret");
    expect(() => fake.decrypt("secret")).toThrow("not encrypted by this adapter");
  });
});

describe("FakeAdapter — events and the adapter base", () => {
  it("hands an event to its listeners in order, each awaited, and to no other event", async () => {
    const fake = new FakeAdapter();
    const heard: string[] = [];
    expect(
      fake.on("objectChange", async (id: string) => {
        await Promise.resolve();
        heard.push(`first ${id}`);
      }),
    ).toBe(fake);
    fake.on("objectChange", (id: string) => heard.push(`second ${id}`));
    fake.on("unload", () => heard.push("unload"));
    await fake.emit("objectChange", "system.certificates");
    await fake.emit("ready");
    expect(heard).toEqual(["first system.certificates", "second system.certificates"]);
  });

  it("serves as the base of the adapter class", async () => {
    class Demo extends FakeAdapter {
      public started = false;
      constructor() {
        super({ name: "demo", objects: { info: { type: "channel", common: { name: "i" } } } });
        this.on("ready", () => {
          this.started = true;
        });
      }
    }
    const demo = new Demo();
    await demo.emit("ready");
    expect([demo.started, demo.namespace, demo.objects.has("demo.0.info")]).toEqual([true, "demo.0", true]);
  });
});

describe("FakeAdapter — own objects as js-controller 7.2.5", () => {
  it("reads an own object as a copy and answers null for a missing one", async () => {
    const fake = new FakeAdapter({ objects: { a: state() } });
    const read = (await fake.getObjectAsync("a")) as ioBroker.Object | null;
    (read?.common as Record<string, unknown>).name = "changed";
    expect([read?._id, commonOf(fake, "demo.0.a")?.name]).toEqual(["demo.0.a", "x"]);
    expect(await fake.getObjectAsync("missing")).toBeNull();
  });

  it("reads the folders, devices, channels and states of the instance, in that order, each sorted", async () => {
    const fake = new FakeAdapter({
      objects: {
        "s.b": state(),
        "s.a": state(),
        c: { type: "channel", common: { name: "c" } },
        d: { type: "device", common: { name: "d" } },
        f: { type: "folder", common: { name: "f" } },
        "enum.x": { type: "enum", common: { members: [] } },
        m: { type: "meta" },
      },
    });
    fake.objects.set("other.0.s", { type: "state", _id: "other.0.s" });
    const own = await fake.getAdapterObjectsAsync();
    expect(Object.keys(own)).toEqual(["demo.0.f", "demo.0.d", "demo.0.c", "demo.0.s.a", "demo.0.s.b"]);
    ((own["demo.0.s.a"] as ioBroker.Object).common as Record<string, unknown>).name = "changed";
    expect(commonOf(fake, "demo.0.s.a")?.name).toBe("x");
  });

  it("creates only a missing object, its id without forbidden characters, and answers nothing for one there", async () => {
    const fake = new FakeAdapter({ objects: { a: state() } });
    expect(await fake.setObjectNotExistsAsync("a", state({ name: "other" }))).toBeUndefined();
    expect(commonOf(fake, "demo.0.a")?.name).toBe("x");
    expect(await fake.setObjectNotExistsAsync("bad*id", { type: "channel", common: { name: "c" } })).toEqual({
      id: "demo.0.bad_id",
    });
    expect(fake.objects.get("demo.0.bad_id")).toEqual({ type: "channel", common: { name: "c" }, _id: "demo.0.bad_id" });
    expect(fake.lines).toEqual([
      { level: "warn", message: "Used invalid characters: demo.0.bad*id changed to demo.0.bad_id" },
    ]);
  });

  it("sets the value of a new state's common.def, confirmed with quality 0x20, while the state has none", async () => {
    const fake = new FakeAdapter();
    await fake.setObjectNotExistsAsync("def", state({ def: 7 }));
    expect(fake.states.get("demo.0.def")).toMatchObject({
      val: 7,
      ack: true,
      q: 0x20,
      from: "system.adapter.demo.0",
      user: "system.user.admin",
    });
    fake.states.set("demo.0.held", { val: 1, ack: true });
    fake.states.set("demo.0.empty", { val: undefined, ack: false });
    await fake.setObjectNotExistsAsync("held", state({ def: 7 }));
    await fake.setObjectNotExistsAsync("empty", state({ def: 7 }));
    await fake.setObjectNotExistsAsync("null", state({ def: null }));
    await fake.setObjectNotExistsAsync("none", state());
    await fake.setObjectNotExistsAsync("bare", { type: "state" });
    await fake.setObjectNotExistsAsync("channel", { type: "channel", common: { name: "c", def: 7 } });
    expect(fake.states.get("demo.0.held")?.val).toBe(1);
    expect(fake.states.get("demo.0.empty")?.val).toBe(7);
    expect([...fake.states.keys()].sort()).toEqual(["demo.0.def", "demo.0.empty", "demo.0.held"]);
  });
});

describe("FakeAdapter — states as js-controller 7.2.5", () => {
  it("writes a value alone as { val }, ack apart, the instance as writer and the administrator as user", async () => {
    const fake = new FakeAdapter();
    expect(await fake.setState("a", 5, true)).toBe("demo.0.a");
    expect(fake.states.get("demo.0.a")).toMatchObject({
      val: 5,
      ack: true,
      q: 0,
      from: "system.adapter.demo.0",
      user: "system.user.admin",
    });
    await fake.setState("demo.0.b", { val: "x", from: "system.adapter.other.0", q: 1, user: "system.user.x" });
    expect(fake.states.get("demo.0.b")).toMatchObject({
      val: "x",
      ack: false,
      q: 1,
      from: "system.adapter.other.0",
      user: "system.user.admin",
    });
    await fake.setState("c", { val: 1, ack: true }, false);
    expect(fake.states.get("demo.0.c")?.ack).toBe(false);
    await fake.setState("d", { val: 1, from: "" });
    expect(fake.states.get("demo.0.d")?.from).toBe("system.adapter.demo.0");
  });

  it("keeps the old value for a state without one, counts a timestamp in seconds as milliseconds, cuts a comment", async () => {
    const fake = new FakeAdapter();
    await fake.setState("a", { ack: true });
    expect(fake.states.get("demo.0.a")?.val).toBeNull();
    await fake.setState("a", { val: 3, ts: 1_000_000_000, c: "y".repeat(600) });
    expect(fake.states.get("demo.0.a")?.ts).toBe(1_000_000_000_000);
    await fake.setState("a", { ack: true, ts: 1_700_000_000_000, c: "" });
    const held = fake.states.get("demo.0.a");
    expect([held?.val, held?.ts, held?.c]).toEqual([3, 1_700_000_000_000, undefined]);
    await fake.setState("b", { val: 1, c: "z".repeat(600) });
    expect(fake.states.get("demo.0.b")?.c).toHaveLength(512);
  });

  it("keeps lc while the value stays, sets it to the new ts when it changes or was not there", async () => {
    const fake = new FakeAdapter();
    fake.states.set("demo.0.a", { val: { n: 1 }, ack: true, lc: 5 });
    await fake.setState("a", { val: { n: 1 }, ts: 1_700_000_000_000 });
    expect(fake.states.get("demo.0.a")?.lc).toBe(5);
    await fake.setState("a", { val: { n: 2 }, ts: 1_700_000_000_001 });
    expect(fake.states.get("demo.0.a")?.lc).toBe(1_700_000_000_001);
    fake.states.set("demo.0.b", { val: 1, ack: true });
    await fake.setState("b", { val: 1, ts: 1_700_000_000_002 });
    expect(fake.states.get("demo.0.b")?.lc).toBe(1_700_000_000_002);
    await fake.setState("b", { val: 2, lc: 9 });
    expect(fake.states.get("demo.0.b")?.lc).toBe(9);
  });

  it("refuses a write without content as js-controller does", async () => {
    const fake = new FakeAdapter();
    await expect(fake.setState("a", undefined)).rejects.toThrow("undefined is not a valid state value");
    await expect(fake.setStateChangedAsync("a", { val: undefined })).rejects.toThrow(
      "The state contains no properties!",
    );
    expect(fake.states.size).toBe(0);
  });

  it("writes a changed state only — the value, or a field the new state names, without a user", async () => {
    const fake = new FakeAdapter();
    expect(await fake.setStateChangedAsync("a", 1, true)).toEqual({ id: "demo.0.a", notChanged: false });
    expect(fake.states.get("demo.0.a")).toMatchObject({ val: 1, ack: true, from: "system.adapter.demo.0" });
    expect(Object.keys(fake.states.get("demo.0.a") ?? {})).not.toContain("user");
    const held = fake.states.get("demo.0.a");
    expect(await fake.setStateChangedAsync("a", 1, true)).toEqual({ id: "demo.0.a", notChanged: true });
    expect(fake.states.get("demo.0.a")).toBe(held);
    expect(await fake.setStateChangedAsync("demo.0.a", { val: 1 })).toEqual({ id: "demo.0.a", notChanged: true });
    expect((await fake.setStateChangedAsync("a", 1, false)).notChanged).toBe(false);
    expect((await fake.setStateChangedAsync("a", { val: 1, q: 2 })).notChanged).toBe(false);
    expect((await fake.setStateChangedAsync("a", 2)).notChanged).toBe(false);
    expect(fake.states.get("demo.0.a")).toMatchObject({ val: 2, ack: false, q: 0 });
    await fake.setState("b", 1);
    expect((await fake.setStateChangedAsync("b", { val: 1, user: "system.user.admin" })).notChanged).toBe(true);
  });

  it("reads an own state as a copy, null for a missing one, and deletes it", async () => {
    const fake = new FakeAdapter();
    fake.states.set("demo.0.a", { val: { n: 1 }, ack: true });
    const read = await fake.getStateAsync("a");
    (read?.val as Record<string, unknown>).n = 2;
    expect(fake.states.get("demo.0.a")?.val).toEqual({ n: 1 });
    expect(await fake.getStateAsync("missing")).toBeNull();
    await fake.delStateAsync("a");
    expect(await fake.getStateAsync("demo.0.a")).toBeNull();
  });

  it("reads the states of every state object of a pattern, null for one without a value, a starless pattern whole", async () => {
    const fake = new FakeAdapter({
      objects: {
        "a.x": state(),
        "a.y": state(),
        ab: state(),
        b: state(),
        c: state(),
        "a.c": { type: "channel", common: {} },
      },
    });
    fake.objects.set("other.0.a", { type: "state", _id: "other.0.a" });
    await fake.setState("a.x", 1, true);
    fake.states.set("other.0.a", { val: 9, ack: true });
    expect(Object.keys(await fake.getStatesAsync("*"))).toEqual([
      "demo.0.a.x",
      "demo.0.a.y",
      "demo.0.ab",
      "demo.0.b",
      "demo.0.c",
    ]);
    expect(Object.keys(await fake.getStatesAsync("*b"))).toEqual(["demo.0.b"]);
    const below = await fake.getStatesAsync("a.*");
    expect(Object.keys(below)).toEqual(["demo.0.a.x", "demo.0.a.y"]);
    expect([below["demo.0.a.x"]?.val, below["demo.0.a.y"]]).toEqual([1, null]);
    expect(Object.keys(await fake.getStatesAsync("demo.0.a"))).toEqual([]);
    expect(Object.keys(await fake.getStatesAsync("demo.0.ab"))).toEqual(["demo.0.ab"]);
    expect(Object.keys(await fake.getStatesAsync("demo.0"))).toEqual([]);
  });

  it("reads the states of a list of ids as copies, null for one without a value", async () => {
    const fake = new FakeAdapter({ objects: { b: state() } });
    fake.states.set("demo.0.a", { val: { n: 1 }, ack: true });
    fake.states.set("other.0.a", { val: 9, ack: true });
    const read = await fake.getForeignStatesAsync(["demo.0.a", "demo.0.b", "other.0.a"]);
    expect(Object.keys(read)).toEqual(["demo.0.a", "demo.0.b", "other.0.a"]);
    expect([read["demo.0.b"], read["other.0.a"]?.val]).toEqual([null, 9]);
    (read["demo.0.a"]?.val as unknown as Record<string, unknown>).n = 2;
    expect(fake.states.get("demo.0.a")?.val).toEqual({ n: 1 });
  });

  it("records own state subscriptions as full patterns and ends them, and ends a foreign object subscription", async () => {
    const fake = new FakeAdapter();
    await fake.subscribeStatesAsync("a.*");
    await fake.subscribeStatesAsync("demo.0.b");
    await fake.subscribeStatesAsync("demo.0");
    await fake.subscribeStatesAsync("");
    expect(fake.stateSubscriptions).toEqual(["demo.0.a.*", "demo.0.b", "demo.0", "demo.0."]);
    await fake.unsubscribeStatesAsync("a.*");
    await fake.unsubscribeStatesAsync("never");
    expect(fake.stateSubscriptions).toEqual(["demo.0.b", "demo.0", "demo.0."]);
    await fake.subscribeForeignObjectsAsync("system.certificates");
    await fake.unsubscribeForeignObjectsAsync("never");
    expect(fake.subscriptions).toEqual(["system.certificates"]);
    await fake.unsubscribeForeignObjectsAsync("system.certificates");
    expect(fake.subscriptions).toEqual([]);
  });
});

describe("FakeAdapter — files, intervals, features and the stop", () => {
  /**
   * A fake with files of two meta objects.
   *
   * @returns the adapter
   */
  function withFiles(): FakeAdapter {
    const fake = new FakeAdapter();
    fake.objects.set("demo", { type: "meta", _id: "demo" });
    fake.objects.set("demo.admin", { type: "meta", _id: "demo.admin" });
    fake.files.set("demo.admin/z.txt", { file: "z" });
    fake.files.set("demo.admin/a.txt", {
      file: "a",
      mimeType: "text/plain",
      stats: { size: 1 },
      acl: { owner: "system.user.admin", ownerGroup: "system.group.administrator", permissions: 0x644 },
      modifiedAt: 2,
      createdAt: 1,
    });
    fake.files.set("demo.admin/sub/b.txt", { file: "b" });
    fake.files.set("demo.admin/sub/deeper/c.txt", { file: "c" });
    fake.files.set("demo/own.json", { file: "{}" });
    fake.files.set("other.admin/q.txt", { file: "q" });
    return fake;
  }

  it("lists the files and folders of a meta object sorted, a file with its stats and rights", async () => {
    const fake = withFiles();
    const top = (await fake.readDirAsync("demo.admin", "")) as ioBroker.ReadDirResult[];
    expect(top.map(entry => [entry.file, entry.isDir])).toEqual([
      ["a.txt", false],
      ["sub", true],
      ["z.txt", false],
    ]);
    expect(top[0]).toMatchObject({ stats: { size: 1 }, modifiedAt: 2, createdAt: 1 });
    expect(top[0].acl).toMatchObject({ permissions: 0x644, read: true, write: true });
    expect(top[2]).toMatchObject({ acl: { read: true, write: true } });
    expect(top[2].stats).toEqual({}); // a subset match passes an empty object for a missing value
    expect(await fake.readDirAsync("demo.admin", "sub")).toMatchObject([{ file: "b.txt" }, { file: "deeper" }]);
    expect(await fake.readDirAsync("demo.admin", "sub\\deeper")).toMatchObject([{ file: "c.txt" }]);
    expect(await fake.readDirAsync(null, "")).toMatchObject([{ file: "own.json" }]);
  });

  it("refuses a folder without its meta object and names every meta object with files at the root", async () => {
    const fake = withFiles();
    await expect(fake.readDirAsync("other.admin", "")).rejects.toThrow('other.admin is not an object of type "meta"');
    expect(await fake.readDirAsync("", "")).toEqual([
      { file: "demo", stats: {}, isDir: true },
      { file: "demo.admin", stats: {}, isDir: true },
      { file: "other.admin", stats: {}, isDir: true },
    ]);
  });

  it("reads a file with its mime type, a leading slash dropped, and refuses one that is not there", async () => {
    const fake = withFiles();
    expect(await fake.readFileAsync("demo.admin", "/a.txt")).toEqual({ file: "a", mimeType: "text/plain" });
    expect(await fake.readFileAsync(null, "own.json")).toEqual({ file: "{}", mimeType: undefined });
    for (const path of ["missing.txt", "", "/"]) {
      await expect(fake.readFileAsync("demo.admin", path)).rejects.toThrow("Not exists");
    }
  });

  it("fires an interval at every run until it is cleared", () => {
    const fake = new FakeAdapter();
    let count = 0;
    const interval = fake.setInterval(() => {
      count += 1;
    }, 100);
    expect([fake.runTimers(), fake.runTimers(), count]).toEqual([1, 1, 2]);
    fake.clearInterval(interval);
    fake.clearInterval(undefined);
    expect([fake.runTimers(), count]).toEqual([0, 2]);
    expect(fake.timers).toEqual([expect.objectContaining({ ms: 100, interval: true, cleared: true })]);
  });

  it("names the features of js-controller 7.2.5", () => {
    const fake = new FakeAdapter();
    expect([fake.supportsFeature("PLUGINS"), fake.supportsFeature("NOT_A_FEATURE")]).toEqual([true, false]);
    expect(FAKE_FEATURES).toContain("ADAPTER_AUTO_DECRYPT_NATIVE");
  });

  it("hands unload its end: timers cleared, alive false, terminating logged, the end kept — a second stop does nothing", async () => {
    const fake = new FakeAdapter();
    const timer = fake.setTimeout(() => undefined, 10);
    fake.on("unload", (done: () => void) => done());
    await fake.stop({ exitCode: 11, reason: "settings" });
    expect(fake.timers.find(t => (t as unknown) === timer)?.cleared).toBe(true);
    expect(fake.states.get("system.adapter.demo.0.alive")).toMatchObject({
      val: false,
      ack: true,
      from: "system.adapter.demo.0",
    });
    expect(fake.lines).toEqual([{ level: "info", message: "terminating" }]);
    expect(fake.termination).toMatchObject({ reason: "settings", exitCode: 11 });
    expect(fake.runTimers()).toBe(1);
    await fake.stop();
    expect([fake.stops, fake.lines.length, fake.timers.length]).toEqual([
      [{ exitCode: 11, reason: "settings" }, {}],
      1,
      2,
    ]);
  });

  it("ends after the stop timeout when unload does not call back", async () => {
    const fake = new FakeAdapter();
    await fake.stop();
    expect(fake.termination).toBeUndefined();
    expect(fake.timers.map(t => t.ms)).toEqual([500]);
    fake.runTimers();
    expect(fake.termination).toMatchObject({ reason: "", exitCode: 0 });
  });

  it("lets an end other than its own pass through a stop", async () => {
    class Odd extends FakeAdapter {
      public override terminate(): never {
        throw new Error("odd end");
      }
    }
    const odd = new Odd();
    odd.on("unload", (done: () => void) => done());
    await expect(odd.stop()).rejects.toThrow("odd end");
    expect(odd.termination).toBeUndefined();
  });
});

/**
 * The members of `ioBroker.Adapter` the ports of the fleet call, typed as the ports type them (round 204, finding
 * o4bf0405c01b: govee-smart's snapshot store needed the view and the file delete, the stand-in carried neither).
 */
interface FleetPort {
  /** A view of the design `system`. */
  getObjectViewAsync(
    design: "system",
    search: "device",
    params: { startkey: string; endkey: string },
  ): Promise<{ rows: Array<{ id: string; value: { native?: Record<string, unknown> } | null }> } | null | undefined>;
  /** A file or a folder deleted. */
  delFileAsync(meta: string, name: string): Promise<void>;
  /** The devices of the instance. */
  getDevicesAsync(): Promise<ioBroker.DeviceObject[]>;
  /** The states below a device and a channel. */
  getStatesOfAsync(parentDevice: string, parentChannel: string): Promise<ioBroker.StateObject[]>;
  /** One foreign state. */
  getForeignStateAsync(id: string): Promise<ioBroker.State | null | undefined>;
  /** One foreign state written. */
  setForeignStateAsync(id: string, state: ioBroker.SettableState): Promise<unknown>;
  /** A foreign object merged. */
  extendForeignObject(id: string, patch: ioBroker.PartialObject): Promise<unknown>;
  /** Foreign objects of one type. */
  getForeignObjects(pattern: string, type: ioBroker.ObjectType): Promise<Record<string, ioBroker.Object>>;
  /** A foreign state subscribed. */
  subscribeForeignStates(pattern: string): void;
  /** A foreign subscription ended. */
  unsubscribeForeignStates(pattern: string): void;
  /** A wait. */
  delay: (ms: number) => Promise<void>;
  /** The system language. */
  language?: ioBroker.Languages;
  /** The adapter's version. */
  readonly version?: string;
}

describe("FakeAdapter — what the ports of the fleet call", () => {
  /**
   * A fake with objects of every kind the views read, in and out of the instance.
   *
   * @returns the adapter
   */
  function tree(): FakeAdapter {
    const fake = new FakeAdapter({
      objects: {
        "lamp.one": { type: "device", common: { name: "1" }, native: { sku: "H1" } },
        "lamp.one.on": state(),
        "lamp.one.light.bri": state(),
        "lamp.one.light": { type: "channel", common: { name: "l" } },
        "lamp.two": { type: "device", common: { name: "2" } },
        "lamp.two.on": state(),
        "a_b.c_d.x": state(),
        top: state(),
      },
    });
    fake.objects.set("demo.1.lamp", { type: "device", common: { name: "other" }, _id: "demo.1.lamp" });
    return fake;
  }

  it("is a port typed like the fleet's ports, without a cast", async () => {
    const port: FleetPort = new FakeAdapter({ language: "de", version: "1.2.3" });
    expect([port.language, port.version]).toEqual(["de", "1.2.3"]);
    expect(await port.getDevicesAsync()).toEqual([]);
    expect([new FakeAdapter().language, new FakeAdapter().version]).toEqual([undefined, undefined]);
  });

  it("runs a view of the design system between the keys, both included, sorted, each row a copy", async () => {
    const fake = tree();
    const all = await fake.getObjectViewAsync("system", "device", null);
    expect(all.rows.map(row => row.id)).toEqual(["demo.0.lamp.one", "demo.0.lamp.two", "demo.1.lamp"]);
    const own = await fake.getObjectViewAsync("system", "device", { startkey: "demo.0.", endkey: "demo.0.香" });
    expect(own.rows.map(row => row.id)).toEqual(["demo.0.lamp.one", "demo.0.lamp.two"]);
    expect(own.rows[0].value.native).toEqual({ sku: "H1" });
    (own.rows[0].value.common as Record<string, unknown>).name = "changed";
    expect(commonOf(fake, "demo.0.lamp.one")?.name).toBe("1");
    const range = await fake.getObjectViewAsync("system", "state", {
      startkey: "demo.0.lamp.one.on",
      endkey: "demo.0.top",
    });
    expect(range.rows.map(row => row.id)).toEqual(["demo.0.lamp.one.on", "demo.0.lamp.two.on", "demo.0.top"]);
    const one = await fake.getObjectViewAsync("system", "state", { startkey: "demo.0.top", endkey: "demo.0.top" });
    expect(one.rows.map(row => row.id)).toEqual(["demo.0.top"]);
    const from = await fake.getObjectViewAsync("system", "channel", { startkey: "demo.0.lamp.one.light" });
    expect(from.rows.map(row => row.id)).toEqual(["demo.0.lamp.one.light"]);
  });

  it("refuses a view of another design and one it does not hold, as js-controller refuses one it does not know", async () => {
    const fake = tree();
    await expect(fake.getObjectViewAsync("custom", "state", {})).rejects.toThrow('Cannot find view "custom"');
    await expect(fake.getObjectViewAsync("system", "user", {})).rejects.toThrow(
      'Cannot find search "user" in "system"',
    );
  });

  it("reads the devices of the instance and the states below a device and a channel as js-controller does", async () => {
    const fake = tree();
    fake.objects.set("abc.0.dev", { type: "device", common: { name: "a" }, _id: "abc.0.dev" });
    expect((await fake.getDevicesAsync()).map(device => device._id)).toEqual(["demo.0.lamp.one", "demo.0.lamp.two"]);
    const ids = async (device?: string, channel?: string): Promise<string[]> =>
      (await fake.getStatesOfAsync(device, channel)).map(obj => obj._id);
    expect(await ids()).toEqual([
      "demo.0.a_b.c_d.x",
      "demo.0.lamp.one.light.bri",
      "demo.0.lamp.one.on",
      "demo.0.lamp.two.on",
      "demo.0.top",
    ]);
    expect(await ids("lamp")).toEqual(["demo.0.lamp.one.light.bri", "demo.0.lamp.one.on", "demo.0.lamp.two.on"]);
    expect(await ids("lamp.one")).toEqual([]); // the device's dot made `_`
    expect(await ids("a.b", "c.d")).toEqual(["demo.0.a_b.c_d.x"]);
    expect(await ids("demo.0.a?b", "demo.0.a_b.c.d")).toEqual(["demo.0.a_b.c_d.x"]);
    expect(await ids("", "a_b")).toEqual(["demo.0.a_b.c_d.x"]);
    expect(await ids(undefined, "top")).toEqual([]);
  });

  it("reads the objects of one type below a pattern, the states alone without a type", async () => {
    const fake = tree();
    const states = ["demo.0.lamp.one.on", "demo.0.lamp.one.light.bri"];
    expect(Object.keys(await fake.getForeignObjects("demo.0.lamp.one*"))).toEqual(states);
    expect(Object.keys(await fake.getForeignObjectsAsync("demo.0.lamp.one*"))).toEqual(states);
    expect(Object.keys(await fake.getForeignObjects("demo.0.lamp.one*", "channel"))).toEqual(["demo.0.lamp.one.light"]);
    expect(Object.keys(await fake.getForeignObjectsAsync("demo.0.lamp.one*", "device"))).toEqual(["demo.0.lamp.one"]);
  });

  it("writes and reads a foreign state as an own one, and merges into a foreign object", async () => {
    const fake = new FakeAdapter();
    expect(await fake.setForeignStateAsync("other.0.x", { val: 1, ack: true })).toBe("other.0.x");
    expect(await fake.getForeignStateAsync("other.0.x")).toMatchObject({
      val: 1,
      ack: true,
      from: "system.adapter.demo.0",
      user: "system.user.admin",
    });
    expect(await fake.getForeignStateAsync("other.0.none")).toBeNull();
    await expect(fake.setForeignStateAsync("other.0.x", {})).rejects.toThrow("contains no properties");
    expect(await fake.setForeignStateAsync("other.0.y", 2, true)).toBe("other.0.y");
    expect(fake.states.get("other.0.y")).toMatchObject({ val: 2, ack: true });
    expect(await fake.extendForeignObject("other.0.x", { common: { name: "n" } })).toEqual({ id: "other.0.x" });
    expect(commonOf(fake, "other.0.x")?.name).toBe("n");
  });

  it("records foreign state subscriptions, one or a list, and ends them", () => {
    const fake = new FakeAdapter();
    fake.subscribeForeignStates("alias.0.*");
    fake.subscribeForeignStates(["a.0.x", "b.0.y"]);
    fake.unsubscribeForeignStates("never");
    expect(fake.foreignStateSubscriptions).toEqual(["alias.0.*", "a.0.x", "b.0.y"]);
    fake.unsubscribeForeignStates(["a.0.x", "alias.0.*"]);
    expect(fake.foreignStateSubscriptions).toEqual(["b.0.y"]);
  });

  it("deletes a file or a folder with everything in it, a leading and a trailing slash dropped, and refuses nothing", async () => {
    const fake = new FakeAdapter();
    fake.files.set("demo/a.json", { file: "a" });
    fake.files.set("demo/snap/x.json", { file: "x" });
    fake.files.set("demo/snap/deeper/y.json", { file: "y" });
    fake.files.set("demo/snapshot.json", { file: "s" });
    fake.files.set("other/a.json", { file: "o" });
    await fake.delFileAsync(null, "/a.json");
    expect(fake.files.has("demo/a.json")).toBe(false);
    await fake.delFileAsync("demo", "snap/");
    expect([...fake.files.keys()]).toEqual(["demo/snapshot.json", "other/a.json"]);
    await expect(fake.delFileAsync("demo", "a.json")).rejects.toThrow("Not exists");
    await expect(fake.delFileAsync("demo", "snap")).rejects.toThrow("Not exists");
  });

  it("waits on a timer of its own, ends when the test runs it, and never once the stop began", async () => {
    const fake = new FakeAdapter();
    let waited = false;
    const wait = fake.delay(250).then(() => {
      waited = true;
    });
    expect(fake.timers).toEqual([expect.objectContaining({ ms: 250, interval: false })]);
    await Promise.resolve();
    expect(waited).toBe(false);
    fake.runTimers();
    await wait;
    expect(waited).toBe(true);
    let late = false;
    void fake.delay(10).then(() => {
      late = true;
    });
    fake.on("unload", () => fake.runTimers());
    await fake.stop();
    void fake.delay(5);
    await Promise.resolve();
    expect(late).toBe(false);
    expect(fake.lines).toContainEqual({ level: "warn", message: "delay called, but adapter is shutting down" });
  });
});

describe("the masters every adapter carries, on the FakeAdapter", () => {
  it("removeObject keeps a recorded datapoint while the first deletion option is off", async () => {
    const fake = new FakeAdapter({
      objects: { c: { type: "channel", common: { name: "c" } }, "c.s": recorded, "c.t": state() },
      config: { deleteRecordedStates: false },
    });
    const removal = await removeObject(fake, "c", { recursive: true });
    expect([...fake.objects.keys()]).toEqual(["demo.0.c", "demo.0.c.s"]);
    expect(removal.kept).toContain("demo.0.c.s");
    expect(fake.timers.map(timer => timer.ms)).toEqual([REPORT_MS]);
    fake.runTimers();
    expect(fake.lines.filter(line => line.level === "info")).toHaveLength(1);
  });

  it("removeObject has history.0 delete the recorded data first with the second option on", async () => {
    const fake = new FakeAdapter({
      objects: { s: recorded },
      config: { deleteRecordedStates: true, deleteRecordedHistory: true },
    });
    fake.objects.set("system.adapter.history.0", { type: "instance", common: { getHistory: true }, native: {} });
    fake.states.set("system.adapter.history.0.alive", { val: true, ack: true });
    await removeObject(fake, "s");
    expect(fake.sent.map(sent => [sent.instance, sent.command, sent.message])).toEqual([
      ["history.0", "deleteAll", { id: "demo.0.s" }],
    ]);
    expect(fake.objects.has("demo.0.s")).toBe(false);
  });

  it("KnownObjects loads, writes only a change, removes through the options and deletes a move past them", async () => {
    const fake = new FakeAdapter({ objects: { a: state(), b: recorded }, config: { deleteRecordedStates: false } });
    const known = new KnownObjects(fake);
    await known.load();
    expect(known.ids()).toEqual(["demo.0.a", "demo.0.b"]);
    expect(await known.extend("a", { common: { name: "x" } })).toBe(false);
    expect(await known.extend("a", { common: { name: "y" } })).toBe(true);
    await known.remove("b");
    expect(fake.objects.has("demo.0.b")).toBe(true);
    await known.deleteMoved("b");
    expect([fake.objects.has("demo.0.b"), known.get("b")]).toEqual([false, undefined]);
  });

  it("failStart ends a settings error with a notification and exit code 11", async () => {
    const fake = new FakeAdapter();
    const ended = await failStart(fake, new SettingsError("set the host"), { stopping: false }).catch(
      (err: unknown) => err,
    );
    expect(ended).toBeInstanceOf(FakeTermination);
    expect((ended as FakeTermination).exitCode).toBe(11);
    expect(fake.notifications).toEqual([{ scope: "demo", category: SETTINGS_CATEGORY, message: "set the host" }]);
    expect(fake.lines).toEqual([{ level: "error", message: "Settings: set the host" }]);
  });
});
