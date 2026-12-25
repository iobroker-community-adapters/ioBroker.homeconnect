// Run times the receiver has to count on itself. Most appliances send their remaining time about once a minute
// (measured at a washer-dryer and a dishwasher); an oven, a hob and a hood send a time once and let the receiver count —
// a datapoint that only shows what arrived stands still for the whole run (tester reports on hob and pyrolysis).
//
// Which times count, and in which direction, is the rule of the Home Connect app: where the appliance has the feature
// `<time>.AutoCounting`, that alone decides; else the elapsed time of hob, hood and oven and the remaining time of an
// oven, both only in the operation state Run. The calculation is the last value plus or minus the seconds since it
// came, never below 0. It is handed on only when the event stream gives a sign of life: a connection that broke is
// noticed two minutes later, and until then nobody would hear a pause or an end. The stopwatch of a hob counts the same
// way while its state is Running; it is no part of a program and runs without one. A numbered part with a program of its
// own (a cooking zone) counts by its own operation state; without one only by the feature.

import { partValue } from "./numbered-parts";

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

/** The datapoints show whole minutes: a counting time is handed on when its minute changes. */
const MINUTE_S = 60;

/** What the clock needs of its surroundings. */
export interface RunClockPort {
  /** The present, in ms. */
  now(): number;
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
  /** The minute handed on last. */
  minute: number;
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

/**
 * The whole minute a time is shown as.
 *
 * @param seconds the time
 * @returns the minute
 */
function minuteOf(seconds: number): number {
  return Math.round(seconds / MINUTE_S);
}

/**
 * Whose operation state a time follows: the appliance's, or that of the numbered part it belongs to.
 *
 * @param deviceId the appliance
 * @param channel the part's folder, e.g. `zones.500`
 * @returns the owner
 */
function ownerOf(deviceId: string, channel: string | undefined): string {
  return channel === undefined ? deviceId : `${deviceId}|${channel}`;
}

/** Counts the run times of all appliances on between two values Home Connect sends. */
export class RunClock {
  /** `<device>|<key>` → the time. */
  private readonly readings = new Map<string, Reading>();
  /** `<device>|<key>` → what the appliance's own feature says about the time. */
  private readonly flags = new Map<string, boolean>();
  /** The appliances and numbered parts with a running program, with the appliance's type. */
  private readonly running = new Map<string, string>();
  /** The appliances and numbered parts without a program under way — nothing counts there. */
  private readonly resting = new Set<string>();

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
      reading = { sent: value, base: value, since: undefined, minute: 0 };
      this.readings.set(place, reading);
    }
    this.judge(deviceId, key, reading);
    const seconds = this.counted(key, reading);
    reading.minute = minuteOf(seconds);
    return seconds;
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
   * The operation state of the appliance, or of one of its numbered parts, changed.
   *
   * @param deviceId the appliance
   * @param type its type
   * @param state the short, lower-case operation state
   * @param atRest whether no program is under way — then nothing of the last run counts any more
   * @param part the numbered part's folder, when the state is that of a part
   */
  public state(deviceId: string, type: string | undefined, state: string, atRest: boolean, part?: string): void {
    const owner = ownerOf(deviceId, part);
    if (atRest) {
      this.resting.add(owner);
      this.running.delete(owner);
      this.dropReadings(deviceId, false, part);
      return;
    }
    this.resting.delete(owner);
    if (state === "run") {
      this.running.set(owner, type ?? "");
    } else {
      this.running.delete(owner);
    }
    for (const [place, reading] of this.readings) {
      if (place.startsWith(`${deviceId}|`)) {
        this.judge(deviceId, place.slice(deviceId.length + 1), reading);
      }
    }
  }

  /**
   * The event stream gave a sign of life: the counting times are shown as they stand now, each only when its minute
   * changed. Without one they stand by themselves — a silent stream may be a broken one, and an outage changes no value
   * but the reachability — and with the next one they show the time that really passed.
   */
  public heard(): void {
    for (const [place, reading] of this.readings) {
      const at = place.indexOf("|");
      const key = place.slice(at + 1);
      const seconds = this.counted(key, reading);
      const minute = minuteOf(seconds);
      if (minute !== reading.minute) {
        reading.minute = minute;
        this.port.show(place.slice(0, at), key, seconds);
      }
    }
  }

  /**
   * Nothing is known of the appliance any more: it went offline or left the account.
   *
   * @param deviceId the appliance
   */
  public forget(deviceId: string): void {
    for (const owners of [this.running, this.resting]) {
      for (const owner of owners.keys()) {
        if (owner === deviceId || owner.startsWith(`${deviceId}|`)) {
          owners.delete(owner);
        }
      }
    }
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
   * @param part only the times of this numbered part
   */
  private dropReadings(deviceId: string, all: boolean, part?: string): void {
    for (const place of this.readings.keys()) {
      if (!place.startsWith(`${deviceId}|`)) {
        continue;
      }
      const key = place.slice(deviceId.length + 1);
      if ((all || key !== STOPWATCH_TIME) && (part === undefined || partValue(key)?.channel === part)) {
        this.readings.delete(place);
      }
    }
  }

  /** Stop counting everywhere. */
  public stop(): void {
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
    const owner = ownerOf(deviceId, partValue(key)?.channel);
    if (key !== STOPWATCH_TIME && (this.resting.has(deviceId) || this.resting.has(owner))) {
      return false;
    }
    const flag = this.flags.get(`${deviceId}|${key}`);
    if (flag !== undefined) {
      return flag;
    }
    const type = this.running.get(owner);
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
    } else if (!counts && reading.since !== undefined) {
      reading.base = this.counted(key, reading);
      reading.since = undefined;
    }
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
