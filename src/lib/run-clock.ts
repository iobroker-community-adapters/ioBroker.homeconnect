// Run times the receiver has to count on itself. Most appliances send their remaining time about once a minute
// (measured at a washer-dryer and a dishwasher); an oven, a hob and a hood send a time once and let the receiver count —
// a datapoint that only shows what arrived stands still for the whole run (tester reports on hob and pyrolysis).
//
// Which times count, and in which direction, is the rule of the Home Connect app: where the appliance has the feature
// `<time>.AutoCounting`, that alone decides; else the elapsed time of hob, hood and oven and the remaining time of an
// oven, both only in the operation state Run. The calculation is the last value plus or minus the seconds since it
// came, never below 0. The stopwatch of a hob counts the same way while its state is
// Running; it is no part of a program and runs without one.

/** The suffix of the feature that says whether a time counts by itself. */
const FLAG_SUFFIX = ".AutoCounting";

/** The time of the appliance's stopwatch. */
export const STOPWATCH_TIME = "BSH.Common.Status.StopWatchTime";
/** The state of the stopwatch: it counts while this is Running. */
export const STOPWATCH_STATE = "BSH.Common.Status.StopWatchState";

/** The appliance types whose elapsed time counts by itself during a run (`Cooktop` is another name of the hob). */
const ELAPSED_TYPES: ReadonlySet<string> = new Set(["Hob", "Cooktop", "Hood", "Oven"]);
/** The appliance types whose remaining time counts by itself during a run. */
const REMAINING_TYPES: ReadonlySet<string> = new Set(["Oven"]);

/** How often a counting time is handed on: the datapoints show whole minutes. */
export const COUNT_STEP_MS = 60_000;

/** What the clock needs of its surroundings. */
export interface RunClockPort {
  /** The present, in ms. */
  now(): number;
  /** Arm a managed timeout. */
  setTimer(cb: () => void, ms: number): unknown;
  /** Cancel a timeout. */
  clearTimer(handle: unknown): void;
  /** A time counted on: show it. */
  show(deviceId: string, key: string, seconds: number): void;
}

/** One run time as it last came and how far it counted. */
interface Reading {
  /** The value Home Connect sent last; undefined once the stream announced a new one. */
  sent: number | undefined;
  /** The value counting starts from. */
  base: number;
  /** Since when it counts; undefined while it stands. */
  since: number | undefined;
  /** The armed step. */
  timer: unknown;
}

/**
 * The time a key's feature `<time>.AutoCounting` speaks of.
 *
 * @param key the fully-qualified BSH key
 * @returns the key of the time, or undefined when the key is no such feature
 */
export function countedTimeOf(key: string): string | undefined {
  return key.endsWith(FLAG_SUFFIX) ? key.slice(0, -FLAG_SUFFIX.length) : undefined;
}

/**
 * The direction a time counts in, by its name.
 *
 * @param key the fully-qualified BSH key
 * @returns 1 for an elapsed time and the stopwatch, -1 for a remaining one, undefined for every other key
 */
function directionOf(key: string): 1 | -1 | undefined {
  if (key === STOPWATCH_TIME) {
    return 1;
  }
  const name = key.slice(key.lastIndexOf(".") + 1).toLowerCase();
  return name.includes("elapsed") ? 1 : name.includes("remaining") ? -1 : undefined;
}

/** Counts the run times of all appliances on between two values Home Connect sends. */
export class RunClock {
  /** `<device>|<key>` → the time. */
  private readonly readings = new Map<string, Reading>();
  /** `<device>|<key>` → what the appliance's own feature says about the time. */
  private readonly flags = new Map<string, boolean>();
  /** The appliances with a running program, with their type. */
  private readonly running = new Map<string, string>();
  /** The appliances without a program under way — nothing counts there. */
  private readonly resting = new Set<string>();
  /** Whether the live connection is gone: then no counted time is shown. */
  private held = false;

  /** @param port what the clock needs of its surroundings */
  public constructor(private readonly port: RunClockPort) {}

  /**
   * A time arrived. The same value read a second time is no news — Home Connect repeats the last one the appliance sent
   * — and does not put a counted time back; one the stream brought is (see {@link announce}).
   *
   * @param deviceId the appliance
   * @param key the time's key
   * @param value the value in seconds
   * @returns the value to show
   */
  public value(deviceId: string, key: string, value: number): number {
    if (directionOf(key) === undefined) {
      return value;
    }
    const place = `${deviceId}|${key}`;
    let reading = this.readings.get(place);
    if (reading?.sent !== value) {
      this.port.clearTimer(reading?.timer);
      reading = { sent: value, base: value, since: undefined, timer: undefined };
      this.readings.set(place, reading);
    }
    this.judge(deviceId, key, reading);
    return this.counted(key, reading);
  }

  /**
   * The stream brings a new value for this time: it counts from it, even when it is the last one again.
   *
   * @param deviceId the appliance
   * @param key the time's key
   */
  public announce(deviceId: string, key: string): void {
    const reading = this.readings.get(`${deviceId}|${key}`);
    if (reading) {
      reading.sent = undefined;
    }
  }

  /**
   * The appliance says whether a time counts by itself.
   *
   * @param deviceId the appliance
   * @param key the time's key (see {@link countedTimeOf})
   * @param on what it says
   */
  public flag(deviceId: string, key: string, on: boolean): void {
    this.flags.set(`${deviceId}|${key}`, on);
    const reading = this.readings.get(`${deviceId}|${key}`);
    if (reading) {
      this.judge(deviceId, key, reading);
    }
  }

  /**
   * The appliance's operation state changed.
   *
   * @param deviceId the appliance
   * @param type its type
   * @param state the short, lower-case operation state
   * @param atRest whether no program is under way — then nothing of the last run counts any more
   */
  public state(deviceId: string, type: string | undefined, state: string, atRest: boolean): void {
    if (atRest) {
      this.resting.add(deviceId);
      this.running.delete(deviceId);
      this.dropReadings(deviceId, false);
      return;
    }
    this.resting.delete(deviceId);
    if (state === "run") {
      this.running.set(deviceId, type ?? "");
    } else {
      this.running.delete(deviceId);
    }
    for (const [place, reading] of this.readings) {
      if (place.startsWith(`${deviceId}|`)) {
        this.judge(deviceId, place.slice(deviceId.length + 1), reading);
      }
    }
  }

  /**
   * The live connection to Home Connect went or came back. While it is gone nobody hears a pause or an end, and an
   * outage changes no value but the reachability: the times stand. Once it is back they show the time that passed.
   *
   * @param on whether it is gone
   */
  public hold(on: boolean): void {
    if (this.held === on) {
      return;
    }
    this.held = on;
    if (on) {
      return;
    }
    for (const [place, reading] of this.readings) {
      if (reading.since !== undefined) {
        const at = place.indexOf("|");
        const key = place.slice(at + 1);
        this.port.show(place.slice(0, at), key, this.counted(key, reading));
      }
    }
  }

  /**
   * Nothing is known of the appliance any more: it went offline or left the account.
   *
   * @param deviceId the appliance
   */
  public forget(deviceId: string): void {
    this.running.delete(deviceId);
    this.resting.delete(deviceId);
    this.dropReadings(deviceId, true);
    for (const place of this.flags.keys()) {
      if (place.startsWith(`${deviceId}|`)) {
        this.flags.delete(place);
      }
    }
  }

  /**
   * Drop the times of the last run. What the appliance said about counting stays: Home Connect sends it on a change
   * only, not with every run.
   *
   * @param deviceId the appliance
   * @param all also the stopwatch, which belongs to no run
   */
  private dropReadings(deviceId: string, all: boolean): void {
    for (const [place, reading] of this.readings) {
      if (place.startsWith(`${deviceId}|`) && (all || !place.endsWith(`|${STOPWATCH_TIME}`))) {
        this.port.clearTimer(reading.timer);
        this.readings.delete(place);
      }
    }
  }

  /** Stop counting everywhere. */
  public stop(): void {
    for (const reading of this.readings.values()) {
      this.port.clearTimer(reading.timer);
    }
    this.readings.clear();
    this.flags.clear();
    this.running.clear();
    this.resting.clear();
  }

  /**
   * Whether a time counts by itself right now.
   *
   * @param deviceId the appliance
   * @param key the time's key
   * @returns whether it does
   */
  private counts(deviceId: string, key: string): boolean {
    if (key !== STOPWATCH_TIME && this.resting.has(deviceId)) {
      return false;
    }
    const flag = this.flags.get(`${deviceId}|${key}`);
    if (flag !== undefined) {
      return flag;
    }
    const type = this.running.get(deviceId);
    return (
      type !== undefined &&
      ((key.endsWith(".ElapsedProgramTime") && ELAPSED_TYPES.has(type)) ||
        (key.endsWith(".RemainingProgramTime") && REMAINING_TYPES.has(type)))
    );
  }

  /**
   * Start or halt a time by what is known now.
   *
   * @param deviceId the appliance
   * @param key the time's key
   * @param reading the time
   */
  private judge(deviceId: string, key: string, reading: Reading): void {
    const counts = this.counts(deviceId, key);
    if (counts && reading.since === undefined) {
      reading.since = this.port.now();
      this.arm(deviceId, key, reading);
    } else if (!counts && reading.since !== undefined) {
      reading.base = this.counted(key, reading);
      reading.since = undefined;
      this.port.clearTimer(reading.timer);
      reading.timer = undefined;
    }
  }

  /**
   * Hand the time on after the next step.
   *
   * @param deviceId the appliance
   * @param key the time's key
   * @param reading the time
   */
  private arm(deviceId: string, key: string, reading: Reading): void {
    const passed = this.port.now() - (reading.since ?? this.port.now());
    // steps from the moment the value came, so a late timer does not add up
    const next = COUNT_STEP_MS - (passed % COUNT_STEP_MS);
    reading.timer = this.port.setTimer(() => {
      const seconds = this.counted(key, reading);
      if (!this.held) {
        this.port.show(deviceId, key, seconds);
      }
      if (seconds > 0 || directionOf(key) === 1) {
        this.arm(deviceId, key, reading);
      }
    }, next);
  }

  /**
   * The time as it stands now.
   *
   * @param key the time's key
   * @param reading the time
   * @returns the seconds
   */
  private counted(key: string, reading: Reading): number {
    if (reading.since === undefined) {
      return reading.base;
    }
    const passed = Math.round((this.port.now() - reading.since) / 1000);
    return Math.max(0, reading.base + passed * (directionOf(key) ?? 0));
  }
}
