// Whether a program is under way on an appliance or one of its parts, and what goes by it: remaining time and progress
// are empty outside a run (C-01), and the times an appliance leaves to the receiver are counted on (decision 53).

import { type KnownState, OPERATION_STATE_KEY, appliancePath } from "./appliance-model";
import type { AdapterPort } from "./appliance-sync";
import { errText } from "./err-text";
import { type PartValue, partValue } from "./numbered-parts";
import { isRecord } from "./pure-helpers";
import { RunClock, STOPWATCH_STATE, STOPWATCH_TIME, countedTimeOf } from "./run-clock";
import { shortEnum, statePathForKey } from "./value-transformer";
import { presentationFor, shownUnit, toShown } from "./value-units";

/**
 * The operation states in which a program is under way. Outside them the appliance's remaining time and
 * progress are left over from the last run (a washer-dryer at rest: 1 min, 100 %) — Home Assistant empties
 * both there too ("Otherwise, some sensors report erroneous values", `sensor.py`), decision 48.
 */
export const PROGRAM_UNDER_WAY = new Set(["delayedstart", "run", "pause", "finished"]);

/**
 * How long the operation state may take to follow a program that runs. Measured at two starts: 1.1 s after the
 * program and 2.2 s before it; the fault this answers is that it never comes (decision 55).
 */
const STATE_FOLLOWS_WITHIN_MS = 10_000;

/** The fields of a numbered part that only mean something while its own program is under way (C-01). */
export const PART_RUN_FIELDS = ["RemainingProgramTime", "ProgramProgress"] as const;

/** The run values that only mean something while a program is under way (under `run`, tree-layout.ts). */
export const RUN_VALUE_KEYS: ReadonlyMap<string, string> = new Map([
  ["BSH.Common.Option.RemainingProgramTime", "run.remainingProgramTime"],
  ["BSH.Common.Option.ProgramProgress", "run.programProgress"],
]);

/** What RunState needs of the appliance sync. */
export interface RunStateHost {
  /** device id → haId, for routing writes back to the appliance. */
  readonly haIdByDeviceId: Map<string, string>;
  /** Namespace-relative state id → its BSH key + candidate values; also gates object creation. */
  readonly knownStates: Map<string, KnownState>;
  /** `deviceId|bshKey` → epoch-ms the stream last delivered that key. */
  readonly lastStreamAt: Map<string, number>;
  /** device id → its appliance type ("WasherDryer", …) — drives the catalog (events, door form, programs). */
  readonly typeByDeviceId: Map<string, string>;
  /** Appliances whose last operation state says no program is under way (decision 48). */
  readonly atRest: Set<string>;
  /** Each appliance's operation state as last noted (short value, lower case) — a start value goes by it. */
  readonly operationStateByDeviceId: Map<string, string>;
  /** The folders of numbered parts whose own operation state leaves no program under way. */
  readonly partsAtRest: Set<string>;
  /** Set by `stop`: the adapter is shutting down. */
  readonly stopped: boolean;
  /**
   * The log label for a device: `Name (id)` — the name for the human, the id to find the folder in the tree (fleet
   * convention, mirrors govee's deviceLabel).
   */
  label(deviceId: string): string;
  /** Run a fire-and-forget async unit with a top-level catch (no unhandled rejection). */
  guarded(fn: () => Promise<unknown>): Promise<void>;
  /**
   * Transform one raw BSH item and write it under the device's speaking tree (usually one state; a door status or the
   * operation state expand to several).
   */
  applyBshItem(deviceId: string, raw: Record<string, unknown>, source: "sync" | "values"): Promise<void>;
  /**
   * Run the writes of one datapoint one after the other: its object and its value change together, and no other way
   * (the clock, the end of a run, a second answer) writes in between.
   */
  oneAfterAnother(fullId: string, write: () => Promise<unknown>): Promise<unknown>;
}

/** Whether a program is under way, and the run values that go by it. */
export class RunState {
  /** Counts the run times on that an appliance leaves to the receiver (oven, hob, hood). */
  readonly runClock = new RunClock({
    now: () => Date.now(),
    show: (deviceId, key, seconds) => void this.host.guarded(() => this.showCounted(deviceId, key, seconds)),
  });
  /** device id → the armed question for the operation state of a program that runs (at most one per appliance). */
  readonly stateQuestions = new Map<string, unknown>();
  private readonly oneAfterAnother: RunStateHost["oneAfterAnother"];

  /**
   * @param port what it uses of the injected adapter capabilities
   * @param host what it uses of the appliance sync
   */
  constructor(
    private readonly port: Pick<
      AdapterPort,
      "apiGet" | "clearTimer" | "getState" | "log" | "setStateChanged" | "setTimer"
    >,
    private readonly host: RunStateHost,
  ) {
    this.oneAfterAnother = (...args) => host.oneAfterAnother(...args);
  }

  /**
   * Note an operation state (stream, sync or the stored one at the start): outside a program under way the
   * appliance is at rest, and its remaining time and progress are left over (decision 48).
   *
   * @param deviceId the id-safe device path segment
   * @param value the operation state as sent (full key or short value)
   * @returns whether the appliance is at rest now
   */
  noteOperationState(deviceId: string, value: string): boolean {
    const state = shortEnum(value).toLowerCase();
    const underWay = PROGRAM_UNDER_WAY.has(state);
    this.host.operationStateByDeviceId.set(deviceId, state);
    this.runClock.state(deviceId, this.host.typeByDeviceId.get(deviceId), state, !underWay);
    if (underWay) {
      this.host.atRest.delete(deviceId);
      return false;
    }
    this.host.atRest.add(deviceId);
    return true;
  }

  /**
   * Whether the noted operation state leaves no room for a running program.
   *
   * @param deviceId the id-safe device path segment
   * @returns true at rest and after a finished run
   */
  private stateDeniesRun(deviceId: string): boolean {
    return this.host.atRest.has(deviceId) || this.host.operationStateByDeviceId.get(deviceId) === "finished";
  }

  /**
   * The stream named the running program. Home Connect sometimes never sends the operation state that belongs to it
   * (home-assistant/core #173600: program, progress and remaining time arrive, "Run" does not, while `GET /status`
   * names it) — the run would show neither its progress nor its remaining time. When the state has not followed
   * after {@link STATE_FOLLOWS_WITHIN_MS}, it is read once (decision 55).
   *
   * @param deviceId the id-safe device path segment
   * @param program the full key of the running program, "" when none runs
   */
  questionState(deviceId: string, program: string): void {
    if (program.length === 0) {
      this.cancelStateQuestion(deviceId);
      return;
    }
    if (this.host.stopped || this.stateQuestions.has(deviceId) || !this.stateDeniesRun(deviceId)) {
      return;
    }
    this.stateQuestions.set(
      deviceId,
      this.port.setTimer(() => {
        this.stateQuestions.delete(deviceId);
        if (this.stateDeniesRun(deviceId)) {
          void this.host.guarded(() => this.readOperationState(deviceId));
        }
      }, STATE_FOLLOWS_WITHIN_MS),
    );
  }

  /**
   * Drop an appliance's pending question for its operation state.
   *
   * @param deviceId the id-safe device path segment
   */
  cancelStateQuestion(deviceId: string): void {
    const handle = this.stateQuestions.get(deviceId);
    if (handle !== undefined) {
      this.port.clearTimer(handle);
      this.stateQuestions.delete(deviceId);
    }
  }

  /**
   * Read the operation state once; a state the stream brings meanwhile wins.
   *
   * @param deviceId the id-safe device path segment
   */
  private async readOperationState(deviceId: string): Promise<void> {
    const haId = this.host.haIdByDeviceId.get(deviceId);
    if (this.host.stopped || haId === undefined) {
      return;
    }
    this.port.log.debug(
      `${this.host.label(deviceId)} runs a program, but its operation state did not follow — reading it.`,
    );
    const askedAt = Date.now();
    const data = await this.port.apiGet(appliancePath(haId, "/status"));
    if (
      !isRecord(data) ||
      !Array.isArray(data.status) ||
      this.host.haIdByDeviceId.get(deviceId) !== haId ||
      (this.host.lastStreamAt.get(`${deviceId}|${OPERATION_STATE_KEY}`) ?? -1) >= askedAt
    ) {
      return;
    }
    const item = data.status.find(raw => isRecord(raw) && raw.key === OPERATION_STATE_KEY);
    if (isRecord(item)) {
      await this.host.applyBshItem(deviceId, item, "values");
    }
  }

  /**
   * Write "no value" to the options that only mean something while a program is under way.
   *
   * @param deviceId the id-safe device path segment
   */
  async emptyRunValues(deviceId: string): Promise<void> {
    for (const id of RUN_VALUE_KEYS.values()) {
      const rel = `${deviceId}.${id}`;
      if (this.host.knownStates.has(rel)) {
        await this.oneAfterAnother(rel, () => this.port.setStateChanged(rel, { val: null, ack: true }));
      }
    }
  }

  /**
   * Note the operation state of a numbered part that has one (a cooking zone): its times count and mean something only
   * while its own program is under way.
   *
   * @param deviceId the id-safe device path segment
   * @param part the part's value
   * @param value what the appliance sent
   * @returns whether the value says that the part is at rest
   */
  notePartState(deviceId: string, part: PartValue, value: unknown): boolean {
    if (part.field !== "OperationState" || typeof value !== "string" || value.length === 0) {
      return false;
    }
    const state = shortEnum(value);
    const rest = !PROGRAM_UNDER_WAY.has(state);
    const rel = `${deviceId}.${part.channel}`;
    if (rest) {
      this.host.partsAtRest.add(rel);
    } else {
      this.host.partsAtRest.delete(rel);
    }
    this.runClock.state(deviceId, this.host.typeByDeviceId.get(deviceId), state, rest, part.channel);
    return rest;
  }

  /**
   * Write "no value" to the times of a numbered part whose program is over.
   *
   * @param deviceId the id-safe device path segment
   * @param channel the part's folder below the appliance
   */
  async emptyPartRunValues(deviceId: string, channel: string): Promise<void> {
    for (const field of PART_RUN_FIELDS) {
      const rel = `${deviceId}.${channel}.${field.charAt(0).toLowerCase()}${field.slice(1)}`;
      if (this.host.knownStates.has(rel)) {
        await this.oneAfterAnother(rel, () => this.port.setStateChanged(rel, { val: null, ack: true }));
      }
    }
  }

  /**
   * At the start, an appliance that was left at rest gets the same treatment as one that just came to rest —
   * its stored operation state decides; the first sync or event corrects it either way.
   */
  async restRunValuesAtStart(): Promise<void> {
    for (const rel of [...this.host.knownStates.keys()].filter(id => id.endsWith(".status.operationState"))) {
      try {
        const stored = (await this.port.getState(rel))?.val;
        const deviceId = rel.split(".")[0];
        if (typeof stored === "string" && stored.length > 0 && this.noteOperationState(deviceId, stored)) {
          await this.emptyRunValues(deviceId);
        }
      } catch (e) {
        this.port.log.debug(`reading the stored operation state of ${rel} failed: ${errText(e)}`);
      }
    }
    for (const [rel, { bshKey }] of [...this.host.knownStates]) {
      const part = bshKey === undefined ? undefined : partValue(bshKey);
      if (part?.field !== "OperationState") {
        continue;
      }
      try {
        const deviceId = rel.split(".")[0];
        if (this.notePartState(deviceId, part, (await this.port.getState(rel))?.val)) {
          await this.emptyPartRunValues(deviceId, part.channel);
        }
      } catch (e) {
        this.port.log.debug(`reading the stored operation state of ${rel} failed: ${errText(e)}`);
      }
    }
  }

  /**
   * Hand an incoming run time to the clock that counts it on where the appliance leaves that to the receiver
   * (`run-clock.ts`), and what the appliance says about counting.
   *
   * @param deviceId the id-safe device path segment
   * @param key the BSH key
   * @param value the value that came
   * @param unit its unit
   * @returns the value to show — the counted one where Home Connect only repeated the last it had
   */
  countedOn(deviceId: string, key: string, value: unknown, unit: unknown): unknown {
    if (key === STOPWATCH_STATE && typeof value === "string") {
      this.runClock.flag(deviceId, STOPWATCH_TIME, shortEnum(value) === "running");
      return value;
    }
    const flagged = countedTimeOf(key);
    if (flagged !== undefined && typeof value === "boolean") {
      this.runClock.flag(deviceId, flagged, value);
      return value;
    }
    if (typeof value !== "number" || (unit !== "seconds" && unit !== "s")) {
      return value;
    }
    return this.runClock.value(deviceId, key, value);
  }

  /**
   * Show a run time the clock counted on.
   *
   * @param deviceId the id-safe device path segment
   * @param key the BSH key
   * @param seconds the time
   */
  private async showCounted(deviceId: string, key: string, seconds: number): Promise<void> {
    const { channel, id } = statePathForKey(key);
    const rel = `${deviceId}.${channel}.${id}`;
    if (this.host.stopped || !this.host.knownStates.has(rel)) {
      return;
    }
    await this.oneAfterAnother(rel, async () => {
      if (this.host.knownStates.get(rel)?.unit !== shownUnit(key, "seconds")) {
        return; // the last answer named another unit: the counted time does not stand in it
      }
      const p = presentationFor(key, "seconds");
      await this.port.setStateChanged(rel, { val: p ? toShown(seconds, p) : seconds, ack: true });
    });
  }
}
