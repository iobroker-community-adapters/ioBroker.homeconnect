import { beforeEach, describe, expect, it } from "vitest";
import { countedTimeOf, RunClock, STOPWATCH_TIME } from "./run-clock";

const ELAPSED = "BSH.Common.Option.ElapsedProgramTime";
const REMAINING = "BSH.Common.Option.RemainingProgramTime";

describe("RunClock", () => {
  let now = 0;
  let timers: Array<{ at: number; cb: () => void }> = [];
  let shown: Array<[string, number]> = [];
  let clock: RunClock;

  beforeEach(() => {
    now = 1_000_000;
    timers = [];
    shown = [];
    clock = new RunClock({
      now: () => now,
      setTimer: (cb, ms) => {
        const timer = { at: now + ms, cb };
        timers.push(timer);
        return timer;
      },
      clearTimer: handle => {
        timers = timers.filter(t => t !== handle);
      },
      show: (_device, key, seconds) => shown.push([key.slice(key.lastIndexOf(".") + 1), seconds]),
    });
  });

  /**
   * Let time pass and fire what is due on the way.
   *
   * @param seconds how much
   */
  function pass(seconds: number): void {
    const end = now + seconds * 1000;
    for (;;) {
      const due = timers.filter(t => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) {
        break;
      }
      timers = timers.filter(t => t !== due);
      now = due.at;
      due.cb();
    }
    now = end;
  }

  it("counts the remaining time of an oven down and the elapsed one up while it runs", () => {
    clock.state("oven", "Oven", "run", false);
    expect(clock.value("oven", REMAINING, 3600)).toBe(3600);
    expect(clock.value("oven", ELAPSED, 0)).toBe(0);
    pass(125);
    expect(shown).toEqual([
      ["RemainingProgramTime", 3540],
      ["ElapsedProgramTime", 60],
      ["RemainingProgramTime", 3480],
      ["ElapsedProgramTime", 120],
    ]);
  });

  it("starts with the state when the value came first", () => {
    clock.value("oven", REMAINING, 600);
    pass(60);
    expect(shown).toEqual([]);
    clock.state("oven", "Oven", "run", false);
    pass(60);
    expect(shown).toEqual([["RemainingProgramTime", 540]]);
  });

  it("counts hob, cooktop and hood up only, and no appliance that sends its times itself", () => {
    for (const type of ["Hob", "Cooktop", "Hood"]) {
      shown = [];
      clock.state(type, type, "run", false);
      clock.value(type, ELAPSED, 0);
      clock.value(type, REMAINING, 600);
      pass(60);
      expect(shown).toEqual([["ElapsedProgramTime", 60]]);
      clock.forget(type);
    }
    shown = [];
    for (const type of ["Washer", "WasherDryer", "Dishwasher", "Dryer"]) {
      clock.state(type, type, "run", false);
      clock.value(type, ELAPSED, 0);
      clock.value(type, REMAINING, 600);
    }
    pass(600);
    expect(shown).toEqual([]);
    expect(timers).toEqual([]);
  });

  it("halts in a pause and goes on from there", () => {
    clock.state("oven", "Oven", "run", false);
    clock.value("oven", REMAINING, 600);
    pass(90);
    clock.state("oven", "Oven", "pause", false);
    shown = [];
    pass(600);
    expect(shown).toEqual([]);
    clock.state("oven", "Oven", "run", false);
    pass(60);
    expect(shown).toEqual([["RemainingProgramTime", 450]]);
  });

  it("ends at 0 and never goes below", () => {
    clock.state("oven", "Oven", "run", false);
    clock.value("oven", REMAINING, 90);
    pass(600);
    expect(shown).toEqual([
      ["RemainingProgramTime", 30],
      ["RemainingProgramTime", 0],
    ]);
    expect(timers).toEqual([]);
  });

  it("counts on when a read repeats the last value, starts anew with one the stream brings", () => {
    clock.state("oven", "Oven", "run", false);
    clock.value("oven", REMAINING, 600);
    pass(120);
    expect(clock.value("oven", REMAINING, 600)).toBe(480);
    clock.announce("oven", REMAINING);
    expect(clock.value("oven", REMAINING, 600)).toBe(600);
    shown = [];
    pass(60);
    // one timer, not the old one beside it
    expect(shown).toEqual([["RemainingProgramTime", 540]]);
  });

  it("follows the appliance's own word where it has one, whatever the type or state", () => {
    const zone = "Cooking.Hob.Status.Zone.100.RemainingProgramTime";
    clock.value("hob", zone, 600);
    clock.flag("hob", zone, true);
    pass(60);
    expect(shown).toEqual([["RemainingProgramTime", 540]]);
    clock.flag("hob", zone, false);
    pass(60);
    expect(shown).toHaveLength(1);
    // the feature says no: the rule by type does not overrule it
    clock.flag("oven", ELAPSED, false);
    clock.state("oven", "Oven", "run", false);
    clock.value("oven", ELAPSED, 0);
    pass(60);
    expect(shown).toHaveLength(1);
  });

  it("forgets the run when the appliance comes to rest, and everything when it stops", () => {
    clock.state("oven", "Oven", "run", false);
    clock.value("oven", REMAINING, 600);
    clock.state("oven", "Oven", "ready", true);
    expect(timers).toEqual([]);
    clock.state("oven", "Oven", "run", false);
    clock.value("oven", REMAINING, 600);
    clock.stop();
    expect(timers).toEqual([]);
  });

  it("keeps the appliance's own word over the rest between two runs, and counts nothing in it", () => {
    clock.flag("oven", ELAPSED, false);
    clock.flag("oven", REMAINING, true);
    clock.state("oven", "Oven", "ready", true);
    clock.value("oven", REMAINING, 600);
    pass(60);
    expect(shown).toEqual([]);
    clock.state("oven", "Oven", "run", false);
    clock.value("oven", ELAPSED, 0);
    pass(60);
    expect(shown).toEqual([["RemainingProgramTime", 540]]);
  });

  it("counts the stopwatch while it runs, also without a program under way", () => {
    clock.state("hob", "Hob", "ready", true);
    clock.value("hob", STOPWATCH_TIME, 30);
    clock.flag("hob", STOPWATCH_TIME, true);
    pass(60);
    clock.state("hob", "Hob", "inactive", true);
    pass(60);
    expect(shown).toEqual([
      ["StopWatchTime", 90],
      ["StopWatchTime", 150],
    ]);
    clock.flag("hob", STOPWATCH_TIME, false);
    pass(60);
    expect(shown).toHaveLength(2);
    clock.flag("hob", STOPWATCH_TIME, true);
    clock.forget("hob");
    expect(timers).toEqual([]);
  });

  it("shows nothing while the live connection is gone, and the time that really passed once it is back", () => {
    clock.state("oven", "Oven", "run", false);
    clock.value("oven", REMAINING, 600);
    clock.value("washer", REMAINING, 900);
    pass(60);
    expect(shown).toEqual([["RemainingProgramTime", 540]]);
    clock.hold(true);
    // the stream says so before every attempt to come back
    clock.hold(true);
    pass(150);
    expect(shown).toHaveLength(1);
    clock.hold(false);
    // only the counting time, and at once
    expect(shown.slice(1)).toEqual([["RemainingProgramTime", 390]]);
    clock.hold(false);
    expect(shown).toHaveLength(2);
    pass(30);
    expect(shown.slice(2)).toEqual([["RemainingProgramTime", 360]]);
  });

  it("leaves every other number alone", () => {
    clock.state("oven", "Oven", "run", false);
    expect(clock.value("oven", "Cooking.Oven.Option.SetpointTemperature", 200)).toBe(200);
    expect(timers).toEqual([]);
  });
});

describe("countedTimeOf", () => {
  it("names the time a feature speaks of", () => {
    expect(countedTimeOf(`${ELAPSED}.AutoCounting`)).toBe(ELAPSED);
    expect(countedTimeOf(ELAPSED)).toBeUndefined();
  });
});
