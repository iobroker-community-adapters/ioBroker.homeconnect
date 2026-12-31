import { describe, expect, it } from "vitest";
import { StateMirror } from "./state-mirror";

const NS = "homeconnect.0";

describe("StateMirror", () => {
  it("holds since when a value stands: the stored moment, a new one only with a new value", () => {
    const mirror = new StateMirror();
    mirror.load({ "a.0.x": { val: true, ack: true, ts: 9, lc: 5, from: "" } });
    expect(mirror.held("a.0.x")?.lc).toBe(5);
    mirror.remember("a.0.x", { val: true, ack: true });
    expect(mirror.held("a.0.x")?.lc).toBe(5);
    const before = Date.now();
    mirror.remember("a.0.x", { val: false, ack: true });
    expect(mirror.held("a.0.x")?.lc).toBeGreaterThanOrEqual(before);
    mirror.remember("a.0.x", { val: true, ack: true, lc: 7 });
    expect(mirror.held("a.0.x")?.lc).toBe(7);
  });

  it("differs for an unknown state, and for another value, ack or quality", () => {
    const m = new StateMirror();
    m.load({ [`${NS}.a`]: { val: false, ack: true, q: 0 } as ioBroker.State, [`${NS}.b`]: null });
    expect(m.differs(`${NS}.a`, { val: false, ack: true })).toBe(false);
    expect(m.differs(`${NS}.a`, { val: 0, ack: true })).toBe(true);
    expect(m.differs(`${NS}.a`, { val: false, ack: false })).toBe(true);
    expect(m.differs(`${NS}.a`, { val: false, ack: true, q: 0x02 })).toBe(true);
    expect(m.differs(`${NS}.b`, { val: null, ack: true })).toBe(true);
  });

  it("knows after the start-up read that a state it did not bring does not exist", () => {
    const m = new StateMirror();
    // Nothing read yet: whether the state exists is open, so the caller asks the database.
    expect(m.held(`${NS}.a`)).toBeUndefined();
    m.load({ [`${NS}.b`]: { val: 1, ack: true } as ioBroker.State });
    expect(m.held(`${NS}.a`)).toBeNull();
  });

  it("names the states that are on", () => {
    const m = new StateMirror();
    m.load({
      [`${NS}.a`]: { val: true, ack: true } as ioBroker.State,
      [`${NS}.b`]: { val: 1, ack: true } as ioBroker.State,
      [`${NS}.c`]: { val: true, ack: true } as ioBroker.State,
    });
    m.remember(`${NS}.c`, { val: false, ack: true });
    expect(m.on()).toEqual([`${NS}.a`]);
  });

  it("holds what was written", () => {
    const m = new StateMirror();
    m.remember(`${NS}.a`, { val: "x", ack: true });
    expect(m.differs(`${NS}.a`, { val: "x", ack: true })).toBe(false);
  });

  it("forgets a deleted state, and with recursive everything below it but not a sibling", () => {
    const m = new StateMirror();
    for (const id of ["wm-1.a", "wm-1.b.c", "wm-10.a"]) {
      m.remember(`${NS}.${id}`, { val: 1, ack: true });
    }
    m.forget(`${NS}.wm-1.a`, false);
    expect(m.differs(`${NS}.wm-1.a`, { val: 1, ack: true })).toBe(true);
    expect(m.differs(`${NS}.wm-1.b.c`, { val: 1, ack: true })).toBe(false);
    m.forget(`${NS}.wm-1`, true);
    expect(m.differs(`${NS}.wm-1.b.c`, { val: 1, ack: true })).toBe(true);
    expect(m.differs(`${NS}.wm-10.a`, { val: 1, ack: true })).toBe(false);
  });
});
