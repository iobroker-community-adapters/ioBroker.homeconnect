import { beforeEach, describe, expect, it } from "vitest";
import { countedTimeOf, RunClock, STOPWATCH_TIME } from "./run-clock";

const ELAPSED = "BSH.Common.Option.ElapsedProgramTime";
const REMAINING = "BSH.Common.Option.RemainingProgramTime";

describe("RunClock", () => {
  let now = 0;
  let shown: Array<[string, number]> = [];
  let clock: RunClock;

  beforeEach(() => {
    now = 1_000_000;
    shown = [];
    clock = new RunClock({
      now: () => now,
      show: (_device, key, seconds) => shown.push([key.slice(key.lastIndexOf(".") + 1), seconds]),
    });
  });

  /**
   * Let time pass; the stream gives its sign of life at the end of every minute and of the rest.
   *
   * @param seconds how much
   */
  function pass(seconds: number): void {
    const end = now + seconds * 1000;
    while (now < end) {
      now = Math.min(now + 60_000, end);
      clock.heard();
    }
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

  describe("a numbered part with a program of its own (H-15)", () => {
    const zone = (n: number, time: string): string => `Cooking.Hob.Status.Zone.${n}.${time}`;

    it("counts by the part's own state, not by that of the appliance", () => {
      clock.state("hob", "Hob", "run", false);
      clock.value("hob", zone(100, "ElapsedProgramTime"), 0);
      clock.value("hob", zone(200, "ElapsedProgramTime"), 600);
      pass(60);
      expect(shown).toEqual([]);
      clock.state("hob", "Hob", "run", false, "zones.100");
      pass(60);
      expect(shown).toEqual([["ElapsedProgramTime", 60]]);
      clock.state("hob", "Hob", "pause", false, "zones.100");
      pass(60);
      expect(shown).toHaveLength(1);
    });

    it("drops the times of the part that comes to rest, no other", () => {
      for (const n of [100, 200]) {
        clock.state("hob", "Hob", "run", false, `zones.${n}`);
        clock.value("hob", zone(n, "ElapsedProgramTime"), n);
      }
      clock.value("hob", ELAPSED, 0);
      clock.flag("hob", ELAPSED, true);
      clock.state("hob", "Hob", "inactive", true, "zones.100");
      pass(60);
      expect(shown).toEqual([
        ["ElapsedProgramTime", 260],
        ["ElapsedProgramTime", 60],
      ]);
      // what is still reported of the resting part stands, even where the appliance lets it count
      shown = [];
      clock.flag("hob", zone(100, "ElapsedProgramTime"), true);
      clock.value("hob", zone(100, "ElapsedProgramTime"), 0);
      clock.state("hob", "Hob", "ready", true);
      pass(120);
      expect(shown).toEqual([]);
    });

    it("leaves the times of another appliance alone when a part comes to rest", () => {
      for (const device of ["hob", "hub"]) {
        clock.state(device, "Hob", "run", false, "zones.100");
        clock.value(device, zone(100, "ElapsedProgramTime"), 0);
      }
      clock.state("hob", "Hob", "inactive", true, "zones.100");
      pass(60);
      expect(shown).toEqual([["ElapsedProgramTime", 60]]);
    });

    it("counts nothing of a resting part, even where the appliance lets the time count", () => {
      clock.state("hob", "Hob", "run", false);
      clock.state("hob", "Hob", "inactive", true, "zones.100");
      clock.flag("hob", zone(100, "ElapsedProgramTime"), true);
      clock.value("hob", zone(100, "ElapsedProgramTime"), 0);
      pass(120);
      expect(shown).toEqual([]);
    });

    it("lets nothing count on a resting appliance, and forgets the part's state with the appliance", () => {
      clock.state("hob", "Hob", "run", false, "zones.100");
      clock.state("hob", "Hob", "ready", true);
      clock.value("hob", zone(100, "ElapsedProgramTime"), 0);
      pass(60);
      expect(shown).toEqual([]);
      clock.forget("hob");
      clock.value("hob", zone(100, "ElapsedProgramTime"), 0);
      pass(60);
      expect(shown).toEqual([]);
      clock.state("hob", "Hob", "inactive", true, "zones.100");
      clock.forget("hob");
      clock.flag("hob", zone(100, "ElapsedProgramTime"), true);
      clock.value("hob", zone(100, "ElapsedProgramTime"), 0);
      pass(60);
      expect(shown).toEqual([["ElapsedProgramTime", 60]]);
    });
  });

  it("forgets the run when the appliance comes to rest, and everything when it stops", () => {
    clock.state("oven", "Oven", "run", false);
    clock.value("oven", REMAINING, 600);
    clock.state("oven", "Oven", "ready", true);
    pass(60);
    expect(shown).toEqual([]);
    clock.state("oven", "Oven", "run", false);
    pass(60);
    expect(shown).toEqual([]);
    clock.value("oven", REMAINING, 600);
    clock.stop();
    pass(60);
    expect(shown).toEqual([]);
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
    pass(60);
    expect(shown).toHaveLength(2);
  });

  it("shows nothing while the stream is silent, and the time that really passed with its next sign of life", () => {
    clock.state("oven", "Oven", "run", false);
    clock.value("oven", REMAINING, 600);
    clock.value("washer", REMAINING, 900);
    pass(60);
    expect(shown).toEqual([["RemainingProgramTime", 540]]);
    // a broken connection is noticed after 130 s only
    now += 118_000;
    expect(shown).toHaveLength(1);
    clock.heard();
    // only the counting time
    expect(shown.slice(1)).toEqual([["RemainingProgramTime", 422]]);
  });

  it("writes once a minute at most, however much the stream delivers", () => {
    clock.state("oven", "Oven", "run", false);
    clock.value("oven", REMAINING, 600);
    for (let second = 0; second < 60; second++) {
      now += 1000;
      clock.heard();
      clock.heard();
    }
    // the shown minute turns once, where the datapoint rounds
    expect(shown).toEqual([["RemainingProgramTime", 569]]);
  });

  it("does not write the minute again that a read just showed", () => {
    clock.state("oven", "Oven", "run", false);
    clock.value("oven", REMAINING, 600);
    now += 118_000;
    expect(clock.value("oven", REMAINING, 600)).toBe(482);
    clock.heard();
    expect(shown).toEqual([]);
  });

  it("leaves every other number alone", () => {
    clock.state("oven", "Oven", "run", false);
    expect(clock.value("oven", "Cooking.Oven.Option.SetpointTemperature", 200)).toBe(200);
    pass(60);
    expect(shown).toEqual([]);
    // no time, so no end at 0 either — whatever the appliance says about its counting
    const freezer = "Refrigeration.FridgeFreezer.Setting.SetpointTemperatureFreezer";
    clock.flag("freezer", freezer, true);
    expect(clock.value("freezer", freezer, -18)).toBe(-18);
  });

  it("forgets what an appliance said about its counting together with the appliance, and nothing of another one", () => {
    for (const device of ["washer", "washer2"]) {
      clock.flag(device, ELAPSED, true);
    }
    clock.forget("washer");
    for (const device of ["washer", "washer2"]) {
      clock.value(device, ELAPSED, device === "washer" ? 0 : 600);
    }
    pass(60);
    expect(shown).toEqual([["ElapsedProgramTime", 660]]);
  });
});

describe("countedTimeOf", () => {
  it("names the time a feature speaks of", () => {
    expect(countedTimeOf(`${ELAPSED}.AutoCounting`)).toBe(ELAPSED);
    expect(countedTimeOf(ELAPSED)).toBeUndefined();
  });
});
