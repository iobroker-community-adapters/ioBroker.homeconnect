// Appliance sync + write routing — extracted from main.ts so the device-tree
// building and the write path are a testable unit (a fake AdapterPort stands in
// for the adapter). main.ts keeps the lifecycle, OAuth, event-stream wiring and
// the REST transport (apiGet/apiWrite, which own the token + 401-refresh);
// ApplianceSync holds the object-tree state and turns BSH data ↔ ioBroker states.

import { AccountDatapoints } from "./account-datapoints";
import type { AppFavorite, ServiceNotification, ShiftRange } from "./account-services";
import {
  ACTIVE_PROGRAM_KEY,
  type BshNative,
  type KnownState,
  OPERATION_STATE_KEY,
  RANGE_KEYS,
  READ_STEPS,
  type ReadStep,
  SELECTED_PROGRAM_KEY,
  appliancePath,
  metaSignature,
  parseAppliancePath,
  sameName,
  stringOrUndef,
} from "./appliance-model";
import type { CameraKind, MediaItem } from "./camera";
import { Channels } from "./channels";
import type { WriteRequest } from "./command-dispatch";
import type { MoveOptions, MoveResult } from "./datapoint-move";
import { LOCKABLE_DOOR_TYPES } from "./device-catalog";
import { DeviceCommands, START_VALUE_KEYS } from "./device-commands";
import type { ApplianceDescription } from "./device-description";
import { deviceIcon } from "./device-icons";
import { ID_SCHEME, deviceIdFor } from "./device-id";
import { isDeviceInternalKey } from "./device-internal";
import { errText } from "./err-text";
import { EventStates } from "./event-states";
import type { JsonResult } from "./http";
import { tName } from "./i18n";
import { LegacyAdoption } from "./legacy-adoption";
import { NotReady } from "./not-ready";
import { partValue } from "./numbered-parts";
import { OwnMoves } from "./own-moves";
import { PendingWork } from "./pending-work";
import { ProgramHistory } from "./program-history";
import { type ProgramDef, ProgramOptions } from "./program-options";
import { decodeProgramList, isProgramRecordKey } from "./program-records";
import { cleanLabel, isRecord } from "./pure-helpers";
import { PART_RUN_FIELDS, RUN_VALUE_KEYS, RunState } from "./run-state";
import { isRunValueKey } from "./run-values";
import { type SettingDef, SettingDefinitions } from "./setting-definitions";
import type { SseEvent } from "./sse-parser";
import { StoredObjects, shownRole, storedForm } from "./stored-objects";
import { POWER_STATE_KEY, switchState } from "./switch-values";
import {
  type NameSource,
  type TransformedState,
  expandBshItem,
  isSettingKey,
  numberRole,
  parseConstraints,
  sharesShortValue,
  shortEnum,
  shortEnumIn,
  statePathForKey,
} from "./value-transformer";

export { parseAppliancePath } from "./appliance-model";

/** The slice of the adapter ApplianceSync needs — injected so it can be faked in tests. */
export interface AdapterPort {
  /** The adapter namespace, e.g. "homeconnect.0". */
  readonly namespace: string;
  /** The adapter logger. */
  readonly log: ioBroker.Logger;
  /** The ioBroker system language — the language of every value label the adapter writes. */
  readonly language?: string;
  /** Create/extend an object (idempotent). */
  extendObject(id: string, obj: ioBroker.PartialObject): Promise<unknown>;
  /** Set a state value. */
  setState(id: string, state: ioBroker.SettableState): Promise<unknown>;
  /** Set a state value only if it changed. */
  setStateChanged(id: string, state: ioBroker.SettableState): Promise<unknown>;
  /** Read a state. */
  getState(id: string): Promise<ioBroker.State | null | undefined>;
  /** Read an object. */
  getObject(id: string): Promise<ioBroker.Object | null | undefined>;
  /** Remove an object the adapter no longer provides (a leaf), the way the user's deletion options say. */
  removeObject(id: string): Promise<void>;
  /** Delete the value of a state whose object turned into another kind (namespace-relative id). */
  delState(id: string): Promise<void>;
  /** Delete an object and everything below it (a whole appliance tree). */
  delObjectRecursive(id: string): Promise<void>;
  /** Enumerate this instance's objects of a type (for start-up priming and tree moves). */
  getForeignObjects(
    pattern: string,
    type: "state" | "device" | "channel" | "folder",
  ): Promise<Record<string, ioBroker.Object>>;
  /** Every object of this instance, of every type, keyed by full id — a tree move copies them all. */
  getAdapterObjects(): Promise<Record<string, ioBroker.Object | null | undefined>>;
  /** Write an own object whole, by full id. */
  setForeignObject(id: string, obj: ioBroker.SettableObject): Promise<unknown>;
  /** Every alias state object (`alias.*`). */
  getAliases(): Promise<Record<string, ioBroker.Object | null | undefined>>;
  /** Every room and function (`enum.*`) — to see which objects of a tree are assigned. */
  getEnums(): Promise<Record<string, unknown>>;
  /**
   * Move one datapoint, or a root with everything below it, to a new id through the fleet's building block
   * (`datapoint-move.ts`): objects, values, recordings, rooms, functions and aliases. Both ids are relative to the
   * namespace.
   *
   * @param from the old id
   * @param to the new id
   * @param options `fill` for a target the adapter made itself: what lives there stays, what it lacks is added
   * @returns what was carried over, or that nothing moved because the target is not free — the old id lives on then
   */
  moveDatapoints(from: string, to: string, options?: Pick<MoveOptions, "fill">): Promise<MoveResult>;
  /**
   * Remove a datapoint or a tree (relative root) that new ones took the place of — or none: its rooms, functions and
   * aliases go to the successors, nothing else does (`replaceDatapoints` of the same building block). A datapoint the
   * user's deletion options keep stays.
   *
   * @param from the old id
   * @param successors old full id → the full ids that take its place
   * @returns how many room and function entries now list one of the new ids
   */
  replaceDatapoints(from: string, successors: ReadonlyMap<string, readonly string[]>): Promise<number>;
  /**
   * Whether an id belongs to a move that did not finish and goes on at the next start.
   *
   * @returns `"source"` for the old id while the datapoints still live there, `"closed"` for an id nothing is made,
   *   moved or deleted under in this run, undefined for every other id
   */
  openMove(id: string): "source" | "closed" | undefined;
  /**
   * GET a Home Connect resource (token + 401-refresh handled by main).
   * `null` = the appliance answered that there is none (no program selected /
   * active); `undefined` = nothing is known (failure, rate pause, busy appliance).
   */
  apiGet(path: string): Promise<unknown>;
  /**
   * Whether an optional read may still risk an error answer: Home Connect blocks for ten minutes after ten
   * successive requests that end in one, so definition reads stop short of it.
   */
  errorBudgetLeft(): boolean;
  /**
   * Send a Home Connect write (token + 401-refresh handled by main). A refusal is a lost command and is reported —
   * except the one error key the caller goes on from (`goesOnFrom`).
   */
  apiWrite(req: WriteRequest, goesOnFrom?: string): Promise<JsonResult | undefined>;
  /** Arm a managed timeout (the adapter's `setTimeout`, never the native one). */
  setTimer(cb: () => void, ms: number): unknown;
  /** Cancel a timeout armed through {@link setTimer}. */
  clearTimer(handle: unknown): void;
  /**
   * The Home Connect app's own account services — there only in the app access (their token is the app's); undefined
   * in the developer access, which leaves out the three datapoints they feed.
   */
  services?(): AccountServiceCalls | undefined;
  /**
   * Write a file of the instance (its ioBroker file storage, where a dashboard shows it). Optional like
   * {@link services}: only the camera of the app access writes one.
   *
   * @returns whether it was written
   */
  writeOwnFile?(name: string, data: Uint8Array): Promise<boolean>;
  /** Remove a folder of the instance's files with everything in it; a missing one is no error. */
  removeOwnFiles?(folder: string): Promise<void>;
}

/** What the sync asks of the account services (`account-services.ts`). */
export interface AccountServiceCalls {
  /** The favourites saved in the app only; undefined when the list did not come. */
  favorites(): Promise<AppFavorite[] | undefined>;
  /** Which events of the appliances stand and which are over; undefined when the list did not come. */
  notifications(): Promise<ServiceNotification[] | undefined>;
  /** The recommended start in ms; null without a recommendation, undefined when no usable answer came. */
  recommendedStart(haId: string, durationS: number, range?: ShiftRange): Promise<number | null | undefined>;
  /** The program recommended for the dryer after the last wash; null without one, undefined without an answer. */
  dryRecommendation(haId: string): Promise<string | null | undefined>;
  /** The appliance's own description (H-08): its events and feature keys; undefined when no readable one came. */
  description(haId: string): Promise<ApplianceDescription | undefined>;
  /** The pictures the account holds for an appliance's camera; undefined when no usable answer came. */
  pictures(haId: string, type: string, kind: CameraKind): Promise<MediaItem[] | undefined>;
  /** One picture's bytes; undefined when they did not come. */
  picture(haId: string, identifier: string): Promise<Uint8Array | undefined>;
}

/**
 * The `native` field that remembers where a state's name came from, read back
 * at priming (so a derived label never replaces a cloud name after a restart).
 *
 * @param native a state object's native
 * @returns the name source, when stored
 */
function storedNameSource(native: Record<string, unknown>): NameSource | undefined {
  const source = native.nameSource;
  return source === "api" || source === "derived" || source === "i18n" ? source : undefined;
}

/**
 * The role a stored datapoint takes when it turns read-only: the display role of its writable one (a switch shows as
 * an indicator, a timer as a time span, a colour as text) — the same choice the transformer makes for a read-only item.
 *
 * @param common the stored `common` of the writable datapoint
 * @returns the role of its read-only form
 */
function readOnlyRole(common: Partial<ioBroker.StateCommon>): string | undefined {
  const role = common.role;
  if (typeof role !== "string") {
    return role;
  }
  if (common.type === "boolean" && role.startsWith("switch")) {
    return "indicator";
  }
  if (common.type === "number" && (role === "level" || role.startsWith("level."))) {
    return numberRole(common.unit, false);
  }
  return role === "level.color.rgb" ? "text" : role;
}

/**
 * The name an appliance is shown by when the app gives none: its E-number, else its model code.
 *
 * @param a the appliance record
 * @returns the fallback name, or undefined
 */
function fallbackName(a: Record<string, unknown>): string | undefined {
  for (const field of [a.enumber, a.vib]) {
    if (typeof field === "string" && field.trim().length > 0) {
      return field;
    }
  }
  return undefined;
}

/** Builds + updates the appliance object tree and routes writes back to the Home Connect API. */
export class ApplianceSync {
  /** haId → device id (model + number, see device-id.ts), for routing stream events. */
  readonly deviceIdByHaId = new Map<string, string>();
  /** device id → haId, for routing writes back to the appliance. */
  readonly haIdByDeviceId = new Map<string, string>();
  /** Namespace-relative state id → its BSH key + candidate values; also gates object creation. */
  readonly knownStates = new Map<string, KnownState>();
  /** device ids with an in-flight data sync — serialises concurrent CONNECTED/re-sync events. */
  readonly syncing = new Set<string>();
  /**
   * device ids that reconnected WHILE their pass was running: that pass may have
   * read the appliance before the reconnect, so one more pass follows it. A
   * CONNECTED dropped by the serialisation left the appliance unread until its
   * next reconnect or the re-read after an event-stream outage (at most one per hour).
   */
  private readonly resyncPending = new Set<string>();
  /**
   * The appliances a running pass has listed and not reached yet (haId → how many passes wait for it), and what
   * their own connection events said since. The list tells whether an appliance was connected when the list was
   * read; an event after it is newer. Since the stream opens right after the list (krobi 2026-11-05 18:50, "Strom
   * zuerst"), such an event can come before the pass reaches its appliance — the pass then goes by the event: one
   * read instead of a second one alongside, no "offline" from the list after a CONNECTED, no read of an appliance
   * that went away, and no tree built again for one that was removed.
   */
  private readonly listedNotReached = new Map<string, number>();
  private readonly connectionSinceList = new Map<string, "connected" | "disconnected" | "removed">();
  /** device id → epoch-ms the running (or last) data pass started. */
  readonly passStartedAt = new Map<string, number>();
  /**
   * `deviceId|bshKey` → epoch-ms the stream last delivered that key. A REST read
   * issued before the stream's newer value must not overwrite it.
   */
  readonly lastStreamAt = new Map<string, number>();
  /** State id → the last writes of a reported number that are still on their way ({@link oneAfterAnother}). */
  private readonly valueTurns = new Map<string, Promise<unknown>>();
  /** device id → its last written reachable value, the single source for the instance summary. */
  readonly reachableByDeviceId = new Map<string, boolean>();
  /** device id → its appliance type ("WasherDryer", …) — drives the catalog (events, door form, programs). */
  readonly typeByDeviceId = new Map<string, string>();
  /** The off value each appliance last reported for its power (Off, Standby …) — a switch-off of the microwave sends it (H-02). */
  readonly reportedPowerOff = new Map<string, string>();
  /** device id → the appliance's display name (from the app) — for readable log lines. */
  private readonly nameByDeviceId = new Map<string, string>();
  /**
   * What a pass or a single read did not get because Home Connect blocked, failed or did not answer, oldest first
   * ({@link noteMissed}): one part of an appliance's pass, or — without `step` — the record of an appliance not known yet.
   */
  private readonly missedReads = new Map<string, { haId: string; step?: ReadStep }>();
  /** Whether this run already said on info how many appliances it sets up. */
  private setupAnnounced = false;
  /** Appliances whose last operation state says no program is under way (decision 48). */
  readonly atRest = new Set<string>();
  /** Each appliance's operation state as last noted (short value, lower case) — a start value goes by it. */
  readonly operationStateByDeviceId = new Map<string, string>();
  /** The folders of numbered parts whose own operation state leaves no program under way. */
  readonly partsAtRest = new Set<string>();
  /**
   * While a pass walks several appliances, the three `info.devices*` sums are
   * flushed once at its END instead of after every appliance. On a fresh tree the
   * per-appliance flush published values that never held: with the first (online)
   * appliance known, "all connected" was true — then false as the second, offline
   * one arrived. A value that was never true must not reach a subscriber.
   *
   * The derivation itself stays in `writeDeviceRollup`, fed by `setReachable`
   * (decision 11: one counting place, a second one would drift).
   */
  private rollupBatched = false;
  /**
   * Set by {@link stop}: the adapter is shutting down. A sync pass that is in
   * flight when onUnload runs used to keep going — it marked appliances online
   * and created objects AFTER `markAllUnreachable` had run, so a stopped
   * adapter left half its appliances green (measured 2026-09-15: two of four).
   */
  stopped = false;
  /** The fire-and-forget tasks still running. */
  private readonly underway = new PendingWork();
  /**
   * device id → signature of the device object as it stands in the database.
   * Primed from the stored object, so a start that changes nothing writes nothing
   * (decision 18: after the one-off repair no start writes an object any more).
   */
  private readonly deviceObjSig = new Map<string, string>();
  /**
   * device ids decided under the current rule ({@link ID_SCHEME}) — their device object carries the
   * mark. A tree without it still has an older id; the sync must not stamp one on it.
   */
  private readonly idDecided = new Set<string>();
  /** The haIds whose move did not finish and has no old tree to go on in: nothing is written for them in this run. */
  private readonly onTheWay = new Set<string>();

  /** What the services of the Home Connect account feed: start-time recommendation, app favourites, camera. */
  readonly accountDatapoints: AccountDatapoints;
  /** The programs of the appliances, their definitions and the options that can be written. */
  readonly programOptions: ProgramOptions;
  /** The way of a user's write to Home Connect, and the buttons. */
  readonly commands: DeviceCommands;
  /** The moves of the adapter's own datapoints to their present ids. */
  readonly ownMoves: OwnMoves;
  /** The trees of the previous adapter generation (community 1.6.x). */
  readonly legacy: LegacyAdoption;
  /** What the start brings up to date on the stored objects. */
  readonly stored: StoredObjects;
  /** The channels of a device tree and the folders of its numbered parts. */
  readonly channels: Channels;
  /** The decoded program records: history, statistics, last run. */
  readonly history: ProgramHistory;
  /** Whether a program is under way, and the run values that go by it. */
  readonly runState: RunState;
  /** The re-reads of an appliance that answered "not ready". */
  readonly initializing: NotReady;
  /** The event datapoints every appliance has from the start. */
  readonly eventStates: EventStates;
  /** Whether and how a setting can be written. */
  readonly settings: SettingDefinitions;

  /**
   * @param port the injected adapter capabilities
   */
  constructor(private readonly port: AdapterPort) {
    this.accountDatapoints = new AccountDatapoints(port, this);
    this.programOptions = new ProgramOptions(port, this);
    this.commands = new DeviceCommands(port, this);
    this.ownMoves = new OwnMoves(port, this);
    this.legacy = new LegacyAdoption(port, this);
    this.stored = new StoredObjects(port, this);
    this.channels = new Channels(port, this);
    this.history = new ProgramHistory(port, this);
    this.runState = new RunState(port, this);
    this.initializing = new NotReady(port, this);
    this.eventStates = new EventStates(port, this);
    this.settings = new SettingDefinitions(port, this);
  }

  /** The event stream gave a sign of life: only then a counted time moves on (decision 53). */
  noteTraffic(): void {
    this.runState.runClock.heard();
  }

  /**
   * Stop all further tree work: no appliance is marked online, no item is
   * applied, no stream event is routed from now on. Called by onUnload BEFORE
   * `markAllUnreachable` — the offline stamp itself (`setReachable(false)`) stays
   * allowed, it is the shutdown write of decision 9.
   */
  stop(): void {
    this.stopped = true;
    this.runState.runClock.stop();
    for (const deviceId of [...this.initializing.retryTimers.keys()]) {
      this.cancelNotReadyRetry(deviceId);
    }
    for (const deviceId of [...this.runState.stateQuestions.keys()]) {
      this.runState.cancelStateQuestion(deviceId);
    }
    for (const deviceId of new Set([
      ...this.accountDatapoints.smartStartTimers.keys(),
      ...this.accountDatapoints.snapshotTimers.keys(),
    ])) {
      this.accountDatapoints.forgetAccountServices(deviceId);
    }
  }

  /**
   * The transport's report that an appliance answered "connection still
   * initializing" (`SDK.Error.HomeAppliance.Connection.Initialization.Failed`) —
   * its running pass stops after the current step and a re-read is armed.
   *
   * @param path the request path the answer came for
   */
  noteNotReady(path: string): void {
    this.initializing.noteNotReady(path);
  }

  /**
   * The transport's report that a read was refused for good — a 4xx that is
   * neither an appliance state (busy, none, not ready, unsupported) nor a login
   * or rate problem. Asking again changes nothing.
   *
   * @param path the request path the answer came for
   */
  noteRefused(path: string): void {
    this.programOptions.refusedPaths.add(path);
  }

  /**
   * The transport's report that a read got no answer of its own: Home Connect blocks, failed or did not answer. The
   * part of the appliance's pass it belongs to is read again later ({@link readMissed}). The appliance list is not
   * noted here — {@link syncAppliances} says itself whether it came.
   *
   * @param path the request path
   */
  noteMissed(path: string): void {
    const parsed = parseAppliancePath(path);
    if (!parsed) {
      return;
    }
    const { haId, subpath } = parsed;
    const step = READ_STEPS.find(name => subpath === `/${name}` || subpath.startsWith(`/${name}/`));
    if (step === undefined && subpath !== "") {
      return;
    }
    // to the end: one read that keeps failing does not hold back the others
    const key = `${haId}|${step ?? ""}`;
    this.missedReads.delete(key);
    this.missedReads.set(key, { haId, step });
  }

  /**
   * Whether anything is still to be read ({@link noteMissed}). What belongs to an appliance that went offline is
   * forgotten: its next CONNECTED reads it whole.
   *
   * @returns whether something is missing
   */
  missesReads(): boolean {
    for (const [key, { haId }] of [...this.missedReads]) {
      const deviceId = this.deviceIdByHaId.get(haId);
      if (deviceId !== undefined && this.reachableByDeviceId.get(deviceId) === false) {
        this.missedReads.delete(key);
      }
    }
    return this.missedReads.size > 0;
  }

  /**
   * Read what is missing and nothing else, part by part. It ends at the first part that gets no answer again: the rest
   * would only meet the same, and every request counts in the daily quota.
   */
  async readMissed(): Promise<void> {
    for (const { haId, step } of this.missesReads() ? [...this.missedReads.values()] : []) {
      const deviceId = this.deviceIdByHaId.get(haId);
      if (deviceId !== undefined && this.syncing.has(deviceId)) {
        continue; // a pass of its own is reading it: what that one misses too stays noted
      }
      this.forgetMissed(haId, step ?? "");
      if (step === undefined) {
        await this.syncSingleAppliance(haId);
      } else if (deviceId !== undefined) {
        await this.syncApplianceData(deviceId, haId, step);
      }
      if (this.missedReads.has(`${haId}|${step ?? ""}`)) {
        return;
      }
    }
  }

  /**
   * Take an appliance's missing reads off the list.
   *
   * @param haId the appliance
   * @param step one part, "" for the appliance's record; all of them without it
   */
  private forgetMissed(haId: string, step?: ReadStep | ""): void {
    for (const name of step === undefined ? ["", ...READ_STEPS] : [step]) {
      this.missedReads.delete(`${haId}|${name}`);
    }
  }

  /**
   * The transport's report that Home Connect refused to describe a program
   * (`SDK.Error.UnsupportedProgram` on `…/programs/available/{key}`) — remember
   * it, so the next selection of that program costs no request.
   *
   * @param path the request path the answer came for
   */
  noteUnsupportedProgram(path: string): void {
    this.programOptions.noteUnsupportedProgram(path);
  }

  /**
   * The appliances this run knows, for the diagnostics report — read only.
   *
   * @returns device id, haId, app name, last reachable value, type and camera of each
   */
  reportAppliances(): Array<{
    id: string;
    haId: string;
    name?: string;
    reachable: boolean;
    type?: string;
    camera?: CameraKind;
  }> {
    return [...this.haIdByDeviceId].map(([id, haId]) => ({
      id,
      haId,
      name: this.nameByDeviceId.get(id),
      reachable: this.reachableByDeviceId.get(id) === true,
      type: this.typeByDeviceId.get(id),
      camera: this.accountDatapoints.cameraByDeviceId.get(id),
    }));
  }

  /**
   * What the sync holds about one appliance beyond its tree, for the diagnostics report — read only.
   *
   * @param deviceId the device id
   * @returns the appliance's bookkeeping
   */
  reportState(deviceId: string): Record<string, unknown> {
    const haId = this.haIdByDeviceId.get(deviceId) ?? "";
    const own = (key: string): boolean => key.startsWith(`${deviceId}|`);
    return {
      type: this.typeByDeviceId.get(deviceId),
      syncing: this.syncing.has(deviceId),
      notReady: this.initializing.notReady.has(deviceId),
      notReadyRetries: this.initializing.retryAttempts.get(deviceId) ?? 0,
      unsupportedPrograms: [...(this.programOptions.unsupportedPrograms.get(haId) ?? [])],
      refusedDefinitions: [...this.programOptions.failedDefs.keys()]
        .filter(own)
        .map(key => key.slice(deviceId.length + 1)),
      definedPrograms: Object.keys(this.programOptions.programDefs.get(deviceId) ?? {}),
      definedSettings: Object.keys(this.settings.settingDefs.get(deviceId) ?? {}),
      optionGate: {
        program: this.programOptions.armedProgramByDeviceId.get(deviceId),
        options: [...(this.programOptions.optionKeys.get(deviceId) ?? [])],
      },
      runningProgram: this.history.runningProgram.get(deviceId),
      atRest: this.atRest.has(deviceId),
      describedEvents: this.eventStates.describedEvents.get(deviceId),
    };
  }

  /**
   * Strip the instance namespace off a full id (`homeconnect.0.dev.channel.state`
   * → `dev.channel.state`). Ids that already are relative pass through.
   *
   * @param fullId a full or relative id
   * @returns the id relative to the instance
   */
  relId(fullId: string): string {
    const prefix = `${this.port.namespace}.`;
    return fullId.startsWith(prefix) ? fullId.slice(prefix.length) : fullId;
  }

  /**
   * The log label for a device: `Name (id)` — the name for the human, the id to
   * find the folder in the tree (fleet convention, mirrors govee's deviceLabel).
   *
   * @param deviceId the id-safe device path segment
   * @returns the label, or just the id when no distinct name is known
   */
  label(deviceId: string): string {
    const name = this.nameByDeviceId.get(deviceId)?.trim() ?? "";
    return name.length > 0 && name !== deviceId ? `${name} (${deviceId})` : deviceId;
  }

  /**
   * Prime the in-memory maps from the objects already in the DB, so writes work
   * for an appliance that is offline at start (its objects exist from a previous
   * run but no REST re-sync populated the maps this run). Covers all four write
   * readers: knownStates + optionKeys + the deviceId↔haId maps.
   */
  async primeFromObjects(): Promise<void> {
    try {
      // Device objects carry the haId in native — without the deviceId↔haId maps
      // the write path can't resolve a target, so this must run before the state pass.
      const devices = await this.port.getForeignObjects(`${this.port.namespace}.*`, "device");
      for (const [fullId, obj] of Object.entries(devices)) {
        const deviceId = this.relId(fullId);
        const native = (obj.native ?? {}) as {
          haId?: unknown;
          type?: unknown;
          programOptions?: unknown;
          programUids?: unknown;
          settingDefs?: unknown;
          idScheme?: unknown;
        };
        // A move that did not finish leaves two trees of one appliance. It lives in the one the move started from; the
        // other one is only its beginning, and the next start completes it.
        const closed = this.port.openMove(deviceId) === "closed";
        if (closed && typeof native.haId === "string") {
          this.onTheWay.add(native.haId);
        }
        if (deviceId.length > 0 && !deviceId.includes(".") && typeof native.haId === "string" && !closed) {
          this.deviceIdByHaId.set(native.haId, deviceId);
          this.haIdByDeviceId.set(deviceId, native.haId);
          const idScheme = native.idScheme === ID_SCHEME ? ID_SCHEME : undefined;
          if (idScheme) {
            this.idDecided.add(deviceId);
          }
          if (typeof native.type === "string") {
            this.typeByDeviceId.set(deviceId, native.type);
          }
          if (typeof obj.common?.name === "string") {
            this.nameByDeviceId.set(deviceId, obj.common.name);
            // Signature of the STORED object, formed through the same builder as
            // the sync's — so an unchanged appliance costs no object write at all,
            // not even one per start.
            this.deviceObjSig.set(
              deviceId,
              JSON.stringify(
                this.deviceObject(
                  deviceId,
                  obj.common.name,
                  {
                    haId: native.haId,
                    type: stringOrUndef(native.type),
                    brand: stringOrUndef((native as { brand?: unknown }).brand),
                    vib: stringOrUndef((native as { vib?: unknown }).vib),
                    enumber: stringOrUndef((native as { enumber?: unknown }).enumber),
                    idScheme,
                  },
                  // The icon AS STORED, not the one the map would give: an object
                  // written before the adapter had pictograms carries none, and
                  // that difference is exactly what makes the sync write it once.
                  stringOrUndef(obj.common.icon),
                ),
              ),
            );
          }
          // Restore the persisted definition cache — across restarts no program
          // definition is fetched again unless a new program appears or the cache
          // generation was raised.
          if (isRecord(native.programOptions)) {
            const defs: Record<string, ProgramDef> = {};
            for (const [program, entry] of Object.entries(native.programOptions)) {
              // A bare array is the pre-generation shape (v1): kept, so the write
              // gate stays armed, but re-fetched once for the newer object fields.
              const ids = Array.isArray(entry)
                ? entry
                : isRecord(entry) && Array.isArray(entry.ids)
                  ? entry.ids
                  : undefined;
              if (ids) {
                const v = isRecord(entry) && typeof entry.v === "number" ? entry.v : 1;
                const keys =
                  isRecord(entry) && isRecord(entry.keys)
                    ? Object.fromEntries(
                        Object.entries(entry.keys).filter((kv): kv is [string, string] => typeof kv[1] === "string"),
                      )
                    : undefined;
                defs[program] = {
                  // A run value an older version took from a definition is no option any more (decision 49).
                  ids: ids.filter(
                    (id): id is string => typeof id === "string" && !(keys?.[id] && isRunValueKey(keys[id])),
                  ),
                  v,
                  ...(keys ? { keys } : {}),
                  ...(isRecord(entry) && entry.off === true ? { off: true } : {}),
                  ...(isRecord(entry) && entry.sel === true ? { sel: true } : {}),
                  ...(isRecord(entry) && typeof entry.ownStart === "boolean" ? { ownStart: entry.ownStart } : {}),
                };
                if (defs[program].ownStart) {
                  this.accountDatapoints.ownSmartStart.add(deviceId);
                }
              }
            }
            this.programOptions.programDefs.set(deviceId, defs);
          }
          if (isRecord(native.programUids)) {
            this.history.programUids.set(
              deviceId,
              Object.fromEntries(
                Object.entries(native.programUids).filter((kv): kv is [string, string] => typeof kv[1] === "string"),
              ),
            );
          }
          // Same for the setting definitions: restored here, so a restart fetches
          // no single-setting endpoint again.
          if (isRecord(native.settingDefs)) {
            const defs: Record<string, SettingDef> = {};
            for (const [key, entry] of Object.entries(native.settingDefs)) {
              if (isRecord(entry)) {
                defs[key] = {
                  constraints: isRecord(entry.constraints) ? entry.constraints : undefined,
                  type: typeof entry.type === "string" ? entry.type : undefined,
                  v: typeof entry.v === "number" ? entry.v : undefined,
                };
              }
            }
            this.settings.settingDefs.set(deviceId, defs);
          }
        }
      }
      for (const haId of this.deviceIdByHaId.keys()) {
        this.onTheWay.delete(haId);
      }
    } catch (e) {
      this.port.log.debug(`priming devices from objects failed: ${errText(e)}`);
    }
    /** Every text datapoint of a BSH key: its stored `common` and what is known about it, for the list repair. */
    const storedLists = new Map<string, { common: Partial<ioBroker.StateCommon>; known: KnownState }>();
    /** Every datapoint an older version stored in another form: an on/off text, a number in the appliance's unit. */
    const oldForms = new Map<string, { common: Partial<ioBroker.StateCommon>; known: KnownState }>();
    /** Every number an older version stored with the plain role where its unit has a detailed one (round 123). */
    const plainRoles = new Map<string, Partial<ioBroker.StateCommon>>();
    /** Every setting an older version stored as writable although Home Connect never described it so (decision 27). */
    const ungrantedSettings = new Map<string, Partial<ioBroker.StateCommon>>();
    try {
      const objects = await this.port.getForeignObjects(`${this.port.namespace}.*`, "state");
      for (const [fullId, obj] of Object.entries(objects)) {
        const rel = this.relId(fullId);
        if (!this.haIdByDeviceId.has(rel.split(".")[0] ?? "")) {
          // Not an appliance tree of this run: the instance's own states, a tree of the previous
          // adapter generation waiting to be adopted, or the old half of an unfinished move.
          continue;
        }
        const native = (obj.native ?? {}) as Record<string, unknown>;
        const bshKey = typeof native.bshKey === "string" ? native.bshKey : undefined;
        const bshValues = Array.isArray(native.bshValues)
          ? native.bshValues.filter((v): v is string => typeof v === "string")
          : undefined;
        const seenValues = Array.isArray(native.seenValues)
          ? native.seenValues.filter((v): v is string => typeof v === "string")
          : undefined;
        const defGeneration = typeof native.defGeneration === "number" ? native.defGeneration : undefined;
        // The pattern is type-filtered to states, so common is a StateCommon.
        let common = (obj.common ?? {}) as Partial<ioBroker.StateCommon>;
        const [stateDevice] = rel.split(".");
        if (
          bshKey !== undefined &&
          isSettingKey(bshKey) &&
          common.write === true &&
          !this.settings.settingGranted(stateDevice ?? "", bshKey)
        ) {
          // Whether a setting may be written says only its definition (decision 27): a datapoint an older version
          // stored as writable — a stream value that came before any definition — reads as what Home Connect says.
          common = { ...common, write: false, role: readOnlyRole(common) };
          ungrantedSettings.set(rel, { write: false, role: common.role });
        }
        const known: KnownState = {
          bshKey,
          bshValues,
          metaSig: metaSignature(common, { bshKey, bshValues }),
          type: common.type,
          write: common.write === true,
          unit: common.unit,
          name: common.name,
          desc: common.desc,
          hasStates: common.states !== undefined,
          hasValues: bshValues !== undefined,
          seenValues,
          defGeneration,
          nameSource: storedNameSource(native),
        };
        this.knownStates.set(rel, known);
        if (common.type === "number" && shownRole(common, common.unit) !== common.role) {
          plainRoles.set(rel, common);
        }
        if (storedForm(bshKey, common, rel) !== undefined) {
          oldForms.set(rel, { common, known });
        } else if (isRecord(common.states) || (common.type === "string" && bshKey !== undefined)) {
          storedLists.set(rel, { common, known });
        }
        const parts = rel.split(".");
        // Writable options.* belong to the start-payload set (optionKeys); read-only
        // display options (RemainingProgramTime, …) must not.
        if (parts.length === 3 && parts[1] === "options" && obj.common?.write === true) {
          const deviceId = parts[0];
          const set = this.programOptions.optionKeys.get(deviceId) ?? new Set<string>();
          set.add(parts[2]);
          this.programOptions.optionKeys.set(deviceId, set);
        }
      }
    } catch (e) {
      this.port.log.debug(`priming known states from objects failed: ${errText(e)}`);
    }
    await this.stored.refreshLegacyLabels();
    await this.stored.makeUngrantedSettingsReadOnly(ungrantedSettings);
    await this.stored.bringOldFormsUpToDate(oldForms);
    await this.stored.bringRolesUpToDate(plainRoles, oldForms);
    await this.stored.refreshValueLabels(storedLists);
    await this.stored.refreshChannelNames();
    await this.restRunValuesAtStart();
    await this.stored.nameNumberedStatistics();
  }

  /**
   * At the start, an appliance that was left at rest gets the same treatment as one that just came to rest —
   * its stored operation state decides; the first sync or event corrects it either way.
   */
  private restRunValuesAtStart(): Promise<void> {
    return this.runState.restRunValuesAtStart();
  }

  /**
   * Sort out the trees the previous adapter generation (community 1.6.x) left behind — an update
   * cleans up after itself, the user never deletes objects by hand. A tree without a room or function
   * assignment and without an alias pointing into it goes right away. A tree with one waits for its
   * appliance: once the appliance list has created the new tree and the appliance has been read in
   * full, {@link LegacyAdoption.adoptLegacyTree} carries those over and deletes the old tree. A recording decides
   * nothing here — it belongs to the user and goes on only with the same datapoint. Runs first at
   * start, so no tree pass ever sees a legacy state.
   */
  sortOutLegacyTrees(): Promise<void> {
    return this.legacy.sortOutLegacyTrees();
  }

  /**
   * The one-time move of every appliance tree an earlier version created under an older id rule —
   * the app name (up to 1.12.x) or the E-number from the type plate (1.13.0 to 1.23.x), both of which
   * name the MODEL only — to its model and the last four characters of its own number
   * ({@link deviceIdFor}, `sx87tx02ce-5775`). Runs on every start, BEFORE the datapoint migration and
   * priming, so the maps only ever see current ids; a tree whose id is final carries
   * `native.idScheme` and costs one comparison.
   *
   * The move itself is the fleet's building block (`datapoint-move.ts`): it notes where a tree goes before it writes
   * anything, and the start completes an interrupted one before this runs. The mark comes after the move; a stop
   * between the two costs nothing, the rule gives the moved tree the id it already has.
   *
   * A tree whose stored native carries neither a model code nor an E-number yet keeps its id this
   * run; the next sync persists those fields and the next start moves it. The trees are handled in
   * haId order, so two appliances of one model whose numbers end alike get the same ids on every
   * start and every installation.
   */
  migrateDeviceIds(): Promise<void> {
    return this.ownMoves.migrateDeviceIds();
  }

  /**
   * Move the numbered history datapoints of an older version (`history.program3`, `history.duration3`) to the
   * run they describe (`history.thirdLatest.program`), decision 48. It is the same datapoint with the same
   * value type, so its object, value, recording, aliases, rooms and functions move along; `history` becomes the
   * folder the run channels sit in. Runs before priming, like every other migration.
   *
   * The same for the old `lastRun` channel (krobi 2026-10-20): the last run is `history.latest`. Where the history
   * already has the datapoint (program, duration of a laundry appliance), the old one goes and what hangs on it
   * follows to the one that stays; the channel goes with its last datapoint.
   */
  migrateHistoryRuns(): Promise<void> {
    return this.ownMoves.migrateHistoryRuns();
  }

  /**
   * Migrate datapoints whose id changed with a newer adapter version to their
   * corrected place — the update cleans up after itself, the user never deletes
   * objects by hand. Runs BEFORE priming, so the maps only ever see current ids.
   *
   * Covered: every state whose stored BSH key now routes to a different
   * channel/id (the old "misc" mis-channeling, nested keys), the door text
   * states that became booleans, and the whole `programs` channel of appliance
   * types that have no programs. An event under a name that is not its one name any more
   * ({@link cloudEventKey}) moves to that one. A 1:1 rename moves with value and recording;
   * a reshaped state (text → boolean pair) starts fresh and gets its live value
   * from the next sync. Rooms, functions and aliases follow to the new place either way.
   * The datapoints of keys that no longer become one (encoded program records,
   * decision 40; appliance-internal keys, decision 48) are deleted.
   */
  migrateRenamedStates(): Promise<void> {
    return this.ownMoves.migrateRenamedStates();
  }

  /**
   * Route a stream event to its device's states.
   *
   * @param event the parsed SSE event
   */
  handleStreamEvent(event: SseEvent): void {
    if (this.stopped) {
      return;
    }
    try {
      // A frame without a JSON body (CONNECTED/DISCONNECTED can come with an empty
      // `data`) still names its appliance in the SSE id — it is not thrown away.
      let parsed: unknown;
      try {
        parsed = event.data.length > 0 ? JSON.parse(event.data) : {};
      } catch {
        parsed = {};
      }
      const payload: Record<string, unknown> = isRecord(parsed) ? parsed : {};
      // The payload haId is authoritative. The SSE id only serves as a fallback
      // (issue #88: sometimes one of the two is missing) — it persists across
      // events per the SSE spec, so a stale id must never override the payload.
      const payloadHaId = typeof payload.haId === "string" && payload.haId.length > 0 ? payload.haId : undefined;
      const haId = payloadHaId ?? (event.id || undefined);
      if (!haId) {
        return;
      }
      const deviceId = this.deviceIdByHaId.get(haId);

      // An appliance a running pass has listed and not reached yet: the pass reads it by this event's word
      // instead of the older list's (see listedNotReached). A removal still takes away what is known at once.
      if (this.listedNotReached.has(haId)) {
        const word =
          event.event === "CONNECTED" || event.event === "PAIRED"
            ? "connected"
            : event.event === "DISCONNECTED"
              ? "disconnected"
              : event.event === "DEPAIRED"
                ? "removed"
                : undefined;
        if (word) {
          this.connectionSinceList.set(haId, word);
          if (word !== "removed") {
            if (deviceId) {
              this.cancelNotReadyRetry(deviceId);
            }
            return;
          }
        }
      }

      // A device coming (back) online, or a newly paired one: (re)build its data tree.
      if (event.event === "CONNECTED" || event.event === "PAIRED") {
        if (deviceId) {
          // The fresh pass takes over from a pending "not ready" re-read, with a
          // fresh back-off.
          this.cancelNotReadyRetry(deviceId);
          if (this.syncing.has(deviceId)) {
            this.resyncPending.add(deviceId);
          }
          void this.guarded(async () => {
            await this.setReachable(deviceId, true);
            await this.syncApplianceData(deviceId, haId);
          });
        } else if (event.event === "PAIRED") {
          // A genuinely new appliance — fetch the full list once.
          void this.guarded(() => this.syncAppliances());
        } else {
          // CONNECTED for an unknown haId — fetch just that appliance, not a full re-sync.
          void this.guarded(() => this.syncSingleAppliance(haId));
        }
        return;
      }

      if (!deviceId) {
        return;
      }

      // Merely offline: the appliance is switched off but still on the account.
      if (event.event === "DISCONNECTED") {
        // Switched off again before it was ready: its next CONNECTED reads it.
        this.cancelNotReadyRetry(deviceId);
        void this.guarded(() => this.setReachable(deviceId, false));
        return;
      }

      // Removed from the account: what is not there any more does not stay in the
      // tree. Keeping it would leave datapoints that can never update again and an
      // entry that counts as permanently offline in the instance summary.
      if (event.event === "DEPAIRED") {
        this.port.log.info(
          `Appliance ${this.label(deviceId)} was removed from the Home Connect account — removing its objects.`,
        );
        void this.guarded(() => this.removeAppliance(deviceId, haId));
        return;
      }

      const items = Array.isArray(payload.items) ? payload.items : [];
      const now = Date.now();
      for (const raw of items) {
        if (isRecord(raw)) {
          if (typeof raw.key === "string") {
            this.lastStreamAt.set(`${deviceId}|${this.eventKeyFor(deviceId, raw.key)}`, now);
            this.runState.runClock.announce(deviceId, raw.key);
          }
          void this.guarded(() => this.applyBshItem(deviceId, raw, "values"));
        }
      }
    } catch (e) {
      this.port.log.warn(`handling stream event failed: ${errText(e)}`);
    }
  }

  /**
   * Run a fire-and-forget async unit with a top-level catch (no unhandled rejection).
   *
   * @param fn the async unit to run
   */
  guarded(fn: () => Promise<unknown>): Promise<void> {
    const run = async (): Promise<void> => {
      try {
        await fn();
      } catch (e) {
        this.port.log.warn(`appliance sync task failed: ${errText(e)}`);
      }
    };
    return this.underway.follow(run());
  }

  /** Wait until no task of {@link guarded} is underway — the stop calls back only then. */
  settled(): Promise<void> {
    return this.underway.settled();
  }

  /**
   * Fetch the paired appliances and build/update their object tree.
   *
   * @param onList called once the appliance list has arrived, before any appliance is read — the start opens the event
   *   stream there, so nothing an appliance reports during the first read is lost (krobi 2026-11-05 18:50, "Strom zuerst")
   * @returns whether the appliance list arrived
   */
  async syncAppliances(onList?: () => void): Promise<boolean> {
    const data = await this.port.apiGet("/api/homeappliances");
    // A failed or malformed fetch must not report "0 appliances" — nothing was learned.
    if (!isRecord(data) || !Array.isArray(data.homeappliances)) {
      this.port.log.debug("appliance list not available — keeping the current tree.");
      // Reported to the caller: the outage catch-up must not announce a re-read
      // that never happened, nor start its cooldown on it.
      return false;
    }
    const list = data.homeappliances;
    // The summary comes FIRST — before any per-device work writes its lines
    // (fleet convention; the old trailing "N found" read like an afterthought).
    // Once a run on info; a later pass (a reconnect, a catch-up after an outage) is routine.
    this.port.log[this.setupAnnounced ? "debug" : "info"](
      `Setting up ${list.length} appliance(s) from the Home Connect account...`,
    );
    this.setupAnnounced = true;
    const seen = new Set<string>();
    // One flush of the three sums at the end of the pass, not after every
    // appliance — see {@link rollupBatched}.
    this.rollupBatched = true;
    const waiting = this.markListed(list);
    try {
      onList?.();
      for (const raw of list) {
        if (this.stopped) {
          break;
        }
        if (isRecord(raw)) {
          const since = typeof raw.haId === "string" ? this.reachListed(raw.haId, waiting) : undefined;
          if (since === "removed") {
            // Its DEPAIRED already removed what was known; the list read before it does not build it again.
            continue;
          }
          if (typeof raw.haId === "string") {
            seen.add(raw.haId);
          }
          // One appliance whose objects cannot be written must not cost the
          // others, the removal pass and the sums: the failure stays with it.
          try {
            await this.syncAppliance(since === undefined ? raw : { ...raw, connected: since === "connected" });
          } catch (e) {
            if (this.stopped) {
              break;
            }
            const who = typeof raw.haId === "string" ? raw.haId : "an appliance";
            this.port.log.warn(`Could not set up ${who}: ${errText(e)} — the other appliances go on.`);
          }
        }
      }
    } finally {
      this.rollupBatched = false;
      for (const haId of waiting) {
        this.releaseListed(haId);
      }
    }
    if (this.stopped) {
      // Stopped mid-pass: the rollup and the removal pass below belong to a
      // completed read — markAllUnreachable writes the final sums.
      return false;
    }
    await this.writeDeviceRollup();
    // The second way an appliance disappears: not through a DEPAIRED event but by
    // simply no longer being in the list — removed while the adapter was off. Only
    // reached on a SUCCESSFUL fetch (the guard above returns early otherwise), so a
    // failed request can never wipe the tree.
    //
    // An EMPTY list is not that case. It answers with HTTP 200 and takes the same
    // path, but "the account lists nothing at all" is what a token that lost its
    // appliance scope, an account move or a cloud-side hiccup looks like — and it
    // would delete every tree at once. An appliance that really is gone still goes
    // through its DEPAIRED event, which needs no list at all.
    if (list.length === 0) {
      if (this.deviceIdByHaId.size > 0) {
        this.port.log.warn(
          `Home Connect listed no appliances at all while ${this.deviceIdByHaId.size} are known — keeping their objects. ` +
            `An appliance removed from the account is dropped on its removal event.`,
        );
      }
      // The cloud DID answer — this is a reached sync, just an empty account.
      // The suspicious case (appliances known, none listed) is carried by the
      // warning above, not by hammering the endpoint on every stream flap.
      return true;
    }
    await this.legacy.dropOrphanLegacyTrees(seen);
    for (const [haId, deviceId] of [...this.deviceIdByHaId]) {
      if (!seen.has(haId)) {
        this.port.log.info(
          `Appliance ${this.label(deviceId)} is no longer on the Home Connect account — removing its objects.`,
        );
        await this.removeAppliance(deviceId, haId);
      }
    }
    // The favourites saved in the app are one list for the whole account — read once per pass, after the appliances.
    // off the pass: a slow services host holds no subscription and no live update
    void this.guarded(() => this.accountDatapoints.syncAppFavorites());
    void this.guarded(() => this.accountDatapoints.settleEvents());
    return true;
  }

  /**
   * Note every appliance of a fresh list as waiting for this pass (see {@link listedNotReached}).
   *
   * @param list the appliance list as it arrived
   * @returns the haIds this pass has still to reach
   */
  private markListed(list: readonly unknown[]): Set<string> {
    const waiting = new Set<string>();
    for (const raw of list) {
      if (isRecord(raw) && typeof raw.haId === "string" && !waiting.has(raw.haId)) {
        waiting.add(raw.haId);
        this.listedNotReached.set(raw.haId, (this.listedNotReached.get(raw.haId) ?? 0) + 1);
      }
    }
    return waiting;
  }

  /**
   * The pass reaches an appliance of its list: what the appliance's own events said since the list, if anything.
   *
   * @param haId the appliance
   * @param waiting the haIds this pass has still to reach
   * @returns the newest word of its connection events, or undefined when the list is still the newest
   */
  private reachListed(haId: string, waiting: Set<string>): "connected" | "disconnected" | "removed" | undefined {
    const since = this.connectionSinceList.get(haId);
    if (waiting.delete(haId)) {
      this.releaseListed(haId);
    }
    return since;
  }

  /**
   * One pass no longer waits for an appliance; the last one to let go forgets what its events said.
   *
   * @param haId the appliance
   */
  private releaseListed(haId: string): void {
    const left = (this.listedNotReached.get(haId) ?? 1) - 1;
    if (left > 0) {
      this.listedNotReached.set(haId, left);
    } else {
      this.listedNotReached.delete(haId);
      this.connectionSinceList.delete(haId);
    }
  }

  /**
   * Fetch a single appliance (used for a CONNECTED event whose haId we don't know yet).
   *
   * @param haId the appliance's haId
   */
  private async syncSingleAppliance(haId: string): Promise<void> {
    const data = await this.port.apiGet(appliancePath(haId));
    if (isRecord(data)) {
      await this.syncAppliance(data);
    }
  }

  /**
   * The device object the adapter owns — built in ONE place, so the signature
   * taken at priming (from the stored object) and the one taken at sync (from the
   * cloud record) are formed identically. Two hand-rolled shapes would differ in
   * key order alone and make every start rewrite every device object.
   *
   * @param deviceId the id-safe device path segment
   * @param name the appliance's display name (cleaned cloud text)
   * @param native the appliance's own fields, the ones the adapter owns
   * @param native.haId the appliance's haId (the cloud's own identifier)
   * @param native.type the appliance type, e.g. "Dishwasher"
   * @param native.brand the brand from the type plate
   * @param native.vib the model code (VIB)
   * @param native.enumber the E-number from the type plate
   * @param native.idScheme the id-rule generation the device id was decided under (`ID_SCHEME`), or
   *   undefined for a tree that still carries an older id — the mark is part of the object, so a
   *   decided id is written with it and a stored one compared with it
   * @param icon the pictogram for the appliance type, or `undefined` for a type
   *   we have none for. Passed IN rather than derived here for the same reason
   *   the name is: priming has to be able to form the signature of what is
   *   actually STORED. Deriving it inside would make a brand-new field match
   *   itself, and no existing device would ever be given its icon.
   * @returns the partial object to compare and, on a difference, to write
   */
  private deviceObject(
    deviceId: string,
    name: string,
    native: { haId: string; type?: string; brand?: string; vib?: string; enumber?: string; idScheme?: number },
    icon: string | undefined,
  ): ioBroker.PartialObject {
    return {
      type: "device",
      // statusStates is what puts the green/grey dot on the device node — the
      // `info.reachable` state alone is just a value nobody links to the icon.
      // The id has to be the full path, not the device-relative one.
      common: { name, icon, statusStates: { onlineId: `${this.port.namespace}.${deviceId}.info.reachable` } },
      native: {
        haId: native.haId,
        type: native.type,
        brand: native.brand,
        vib: native.vib,
        enumber: native.enumber,
        idScheme: native.idScheme,
      },
    };
  }

  /**
   * Build the object tree for one appliance under its device id and sync its data
   * (only when currently connected).
   *
   * @param a the appliance record from /api/homeappliances
   */
  private async syncAppliance(a: Record<string, unknown>): Promise<void> {
    const haId = typeof a.haId === "string" ? a.haId : undefined;
    if (!haId) {
      return;
    }
    if (this.onTheWay.has(haId)) {
      this.port.log.debug(`${haId}: its tree is between two ids — the next start completes the move first`);
      return;
    }
    // The app name is cloud text: cleaned before it becomes an object name and a
    // log label (a line break in it would split both).
    const name = cleanLabel(a.name, fallbackName(a) ?? haId);
    const deviceId = this.deviceIdByHaId.get(haId) ?? this.assignDeviceId(a, haId, name);
    this.forgetMissed(haId, "");
    this.nameByDeviceId.set(deviceId, name);
    const deviceObj = this.deviceObject(
      deviceId,
      name,
      {
        haId,
        type: stringOrUndef(a.type),
        brand: stringOrUndef(a.brand),
        vib: stringOrUndef(a.vib),
        enumber: stringOrUndef(a.enumber),
        idScheme: this.idDecided.has(deviceId) ? ID_SCHEME : undefined,
      },
      deviceIcon(stringOrUndef(a.type)),
    );
    // Memory-guarded, like every other object write here. An identical
    // `extendObject` is a REAL write plus an `objectChange` to every subscriber
    // (js-controller 7.2.2 stamps `obj.ts` and never short-circuits), so writing
    // this unconditionally cost one object write per appliance per pass — and per
    // CONNECTED event. Comparing rather than freezing: the app name must keep
    // following a rename in the Home Connect app.
    const sig = JSON.stringify(deviceObj);
    if (this.deviceObjSig.get(deviceId) !== sig) {
      await this.port.extendObject(deviceId, deviceObj);
      this.deviceObjSig.set(deviceId, sig);
    }
    if (typeof a.type === "string") {
      this.typeByDeviceId.set(deviceId, a.type);
    }
    // The events exist from the first sync on — even for an appliance that is
    // currently switched off (they need no data from the appliance itself).
    await this.eventStates.ensureEventStates(deviceId, haId);
    await this.setReachable(deviceId, a.connected === true);
    if (a.connected === true) {
      await this.syncApplianceData(deviceId, haId);
    }
  }

  /**
   * The key an event has its datapoint under ({@link cloudEventKey}): whichever of its names a message carries, it
   * lands there (H-08).
   *
   * @param deviceId the id-safe device path segment
   * @param key the event key as the appliance or the cloud names it
   * @returns the key of the datapoint
   */
  private eventKeyFor(deviceId: string, key: string): string {
    return this.eventStates.eventKeyFor(deviceId, key);
  }

  /**
   * Create one state object (with its channel) and register it in the in-memory
   * map — the one shared shape behind every state-creating path (items, events,
   * options, buttons, the reachable marker).
   *
   * @param deviceId the id-safe device path segment
   * @param channel the channel the state lives under
   * @param id the within-channel state id
   * @param common the state's `common`
   * @param native the BSH parts for the state's `native`
   * @param native.bshKey the fully-qualified BSH key, when there is one
   * @param native.bshValues the full BSH candidate values of a writable enum
   * @param nameSource where `common.name` came from (remembered in native, so
   *   after a restart a derived label still never replaces a cloud name)
   * @param channelLabel the channel's name when it is none of the fixed channels (a program's statistics)
   * @returns the namespace-relative state id
   */
  async createState(
    deviceId: string,
    channel: string,
    id: string,
    common: ioBroker.StateCommon,
    native: BshNative,
    nameSource: NameSource,
    channelLabel?: ioBroker.StringOrTranslated,
  ): Promise<string> {
    const fullId = `${deviceId}.${channel}.${id}`;
    // A stop while the definition or list read was on its way: nothing is written
    // past the teardown (the step boundaries alone left the step's own writes).
    if (this.stopped) {
      return fullId;
    }
    // A channel is written once per run, not once per datapoint created in it
    // (the status channel of a fresh appliance was written dozens of times).
    // Its name is kept current at start (refreshChannelNames).
    await this.channels.writeChannel(deviceId, channel, native.bshKey, channelLabel);
    await this.port.extendObject(fullId, {
      type: "state",
      common,
      native: { ...native, nameSource },
    });
    this.knownStates.set(fullId, {
      bshKey: native.bshKey,
      bshValues: native.bshValues,
      metaSig: metaSignature(common, native),
      type: common.type,
      write: common.write === true,
      unit: common.unit,
      name: common.name,
      nameSource,
      desc: common.desc,
      hasStates: common.states !== undefined,
      hasValues: native.bshValues !== undefined,
      seenValues: native.seenValues,
    });
    return fullId;
  }

  /**
   * Bring a known state's display name and desc up to date — once, guarded by
   * the in-memory record, so it never turns into per-event object churn.
   *
   * The adapter owns its datapoints: whatever stands in the DB, the current
   * label wins (a user's own datapoints live under 0_userdata). The only
   * precedence is the adapter's own: a label derived from the id never
   * replaces the cloud's localized text.
   *
   * @param fullId the namespace-relative state id
   * @param known its in-memory record (updated in place)
   * @param common the freshly transformed `common` (name + desc)
   * @param nameSource where the fresh name came from
   */
  async refreshLabel(
    fullId: string,
    known: KnownState,
    common: ioBroker.StateCommon,
    nameSource: NameSource,
  ): Promise<void> {
    const fresh = common.name;
    // What the record says BEFORE this attempt — the state the database is still
    // in if the write below does not land. Taken here, before the patch is built:
    // the record is updated as the patch grows.
    const previousName = known.name;
    const previousDesc = known.desc;
    const previousSource = known.nameSource;
    // A derived label never replaces a name the cloud gave — but the
    // EXPLANATION belongs to the adapter either way, so the guard covers the
    // name only (an object of an older version carries the cloud name plus the
    // manufacturer's key as desc; the key has to go).
    const nameWins = !(nameSource === "derived" && known.nameSource === "api");
    const patch: { common?: Partial<ioBroker.StateCommon>; native?: Record<string, unknown> } = {};
    if (nameWins && !sameName(known.name, fresh)) {
      patch.common = { name: fresh };
      known.name = fresh;
    }
    // The adapter owns the explanation: whatever stands in the DB, the current
    // text wins — that is how a tree written by an older version loses the
    // manufacturer's key and gets a readable sentence instead.
    if (common.desc !== undefined && !sameName(known.desc, common.desc)) {
      patch.common = { ...patch.common, desc: common.desc };
      known.desc = common.desc;
    } else if (common.desc === undefined && known.desc !== undefined) {
      // Nothing to explain about this one — then nothing may stand there. An
      // older version left the manufacturer's key behind; `null` removes it
      // (a merge never drops a field on its own).
      patch.common = { ...patch.common, desc: null } as unknown as Partial<ioBroker.StateCommon>;
      known.desc = undefined;
    }
    if (nameWins && known.nameSource !== nameSource) {
      patch.native = { nameSource };
      known.nameSource = nameSource;
    }
    if (patch.common || patch.native) {
      try {
        await this.port.extendObject(fullId, patch);
      } catch (e) {
        // A write that failed must not be remembered as done. The record is the
        // only guard against per-start object churn, so leaving it on the fresh
        // value made every later pass of the SAME run skip the datapoint — it
        // kept the bare id and lost its explanation until the next adapter
        // start. Rolling the record back to the database's state is what arms
        // the retry; same rule as the metadata refresh in applyTransformedState.
        known.name = previousName;
        known.desc = previousDesc;
        known.nameSource = previousSource;
        this.port.log.debug(`updating the label of ${fullId} failed: ${errText(e)}`);
      }
    }
  }

  /**
   * Create (once) and set the per-device online indicator, fed by the appliance
   * list's `connected` flag and the CONNECTED / PAIRED / DISCONNECTED stream
   * events (DEPAIRED removes the tree, marker included) — so stale values are
   * distinguishable from live ones.
   *
   * @param deviceId the id-safe device path segment
   * @param reachable whether the appliance is currently connected to Home Connect
   */
  private async setReachable(deviceId: string, reachable: boolean): Promise<void> {
    if (reachable && this.stopped) {
      // An "online" that lands after the teardown's offline stamp would leave
      // the appliance green while the adapter is off. Offline stays allowed.
      return;
    }
    if (!reachable) {
      // Nobody can say how its run goes on: the times stand until it reports again.
      this.runState.runClock.forget(deviceId);
      this.runState.cancelStateQuestion(deviceId);
    }
    const fullId = `${deviceId}.info.reachable`;
    const common: ioBroker.StateCommon = {
      name: tName("reachable"),
      desc: tName("reachableDesc"),
      type: "boolean",
      role: "indicator.reachable",
      read: true,
      write: false,
      def: false,
    };
    const known = this.knownStates.get(fullId);
    if (known) {
      // The marker carries no BSH key, so the label repair at priming skips it —
      // a tree from an older version has the bare id standing here.
      await this.refreshLabel(fullId, known, common, "i18n");
    } else {
      await this.createState(deviceId, "info", "reachable", common, {}, "i18n");
    }
    // An online/offline transition logs at debug (fleet convention: routine
    // per-device connectivity is not info material — the tree's green/grey dot
    // and info.devicesOnline carry it; debug keeps it traceable in bug reports).
    const previous = this.reachableByDeviceId.get(deviceId);
    if (previous !== undefined && previous !== reachable) {
      this.port.log.debug(`Appliance ${this.label(deviceId)} is now ${reachable ? "online" : "offline"}.`);
    }
    await this.port.setStateChanged(fullId, { val: reachable, ack: true });
    this.reachableByDeviceId.set(deviceId, reachable);
    if (!this.rollupBatched) {
      await this.writeDeviceRollup();
    }
  }

  /**
   * Write the instance-level summary of how many appliances there are and how
   * many of them are connected to Home Connect.
   *
   * Derived here because every marker write goes through `setReachable` — a
   * second place doing the counting would drift away from the per-device values.
   *
   * `devicesTotal` deliberately keeps its value while the adapter is stopped: how
   * many appliances are paired does not change because the adapter is off, and a
   * `0` there would read as "nothing paired". `devicesAllOnline` needs at least
   * one appliance, otherwise an account without a single one would report that
   * all of them are connected.
   */
  private async writeDeviceRollup(): Promise<void> {
    const values = [...this.reachableByDeviceId.values()];
    const online = values.filter(Boolean).length;
    await this.port.setStateChanged("info.devicesTotal", { val: values.length, ack: true });
    await this.port.setStateChanged("info.devicesOnline", { val: online, ack: true });
    await this.port.setStateChanged("info.devicesAllOnline", {
      val: values.length > 0 && online === values.length,
      ack: true,
    });
  }

  /**
   * Mark every known appliance as not reachable.
   *
   * Two moments need this and neither may wait for the cloud: start-up (the
   * previous run's values survive in the database, and the appliance list can
   * fail to arrive — an expired token, no internet — in which case nothing would
   * ever correct a stale "reachable") and shutdown (nothing else resets them).
   */
  async markAllUnreachable(): Promise<void> {
    this.rollupBatched = true;
    try {
      for (const deviceId of this.haIdByDeviceId.keys()) {
        await this.setReachable(deviceId, false);
      }
    } finally {
      this.rollupBatched = false;
    }
    await this.writeDeviceRollup();
  }

  /**
   * Drop an appliance that is no longer in the Home Connect account: its whole
   * object tree goes, along with every in-memory trace of it.
   *
   * What is not on the account is not there any more (krobi 2026-08-27) — keeping
   * the tree would leave datapoints that can never update again, and would keep
   * the appliance in the instance summary as permanently offline.
   *
   * @param deviceId the device id to remove
   * @param haId its Home Connect appliance id
   */
  private async removeAppliance(deviceId: string, haId: string): Promise<void> {
    try {
      await this.port.delObjectRecursive(deviceId);
      this.history.forgetWritten(deviceId);
    } catch (e) {
      this.port.log.debug(`removing the object tree of ${deviceId} failed: ${errText(e)}`);
    }
    if (this.accountDatapoints.cameraByDeviceId.has(deviceId)) {
      // The pictures go with the appliance.
      await this.port.removeOwnFiles?.(deviceId).catch((e: unknown) => {
        this.port.log.debug(`removing the pictures of ${deviceId} failed: ${errText(e)}`);
      });
    }
    this.deviceIdByHaId.delete(haId);
    this.haIdByDeviceId.delete(deviceId);
    this.programOptions.optionKeys.delete(deviceId);
    this.reachableByDeviceId.delete(deviceId);
    this.typeByDeviceId.delete(deviceId);
    this.reportedPowerOff.delete(deviceId);
    this.operationStateByDeviceId.delete(deviceId);
    this.commands.startWishes.delete(deviceId);
    this.nameByDeviceId.delete(deviceId);
    this.programOptions.programDefs.delete(deviceId);
    this.accountDatapoints.forgetAccountServices(deviceId);
    this.runState.runClock.forget(deviceId);
    for (const parts of [this.channels.partFolders, this.partsAtRest]) {
      for (const rel of [...parts.keys()]) {
        if (rel.startsWith(`${deviceId}.`)) {
          parts.delete(rel);
        }
      }
    }
    this.runState.cancelStateQuestion(deviceId);
    this.programOptions.unsupportedPrograms.delete(haId);
    this.cancelNotReadyRetry(deviceId);
    this.initializing.notReady.delete(deviceId);
    this.forgetMissed(haId);
    this.resyncPending.delete(deviceId);
    this.passStartedAt.delete(deviceId);
    for (const key of [...this.programOptions.failedDefs.keys()]) {
      if (key.startsWith(`${deviceId}|`)) {
        this.programOptions.failedDefs.delete(key);
      }
    }
    // Without this a re-paired appliance matched its old signature and its device
    // object was never written again: channels and states under a missing parent,
    // no online marker link — until the next adapter start.
    this.deviceObjSig.delete(deviceId);
    for (const key of [...this.lastStreamAt.keys()]) {
      if (key.startsWith(`${deviceId}|`)) {
        this.lastStreamAt.delete(key);
      }
    }
    this.settings.settingDefs.delete(deviceId);
    this.settings.settingDefsDirty.delete(deviceId);
    this.programOptions.armedProgramByDeviceId.delete(deviceId);
    this.idDecided.delete(deviceId);
    this.history.programUids.delete(deviceId);
    this.history.runningProgram.delete(deviceId);
    this.history.records.delete(deviceId);
    this.atRest.delete(deviceId);
    for (const key of [...this.history.unreadableRecords]) {
      if (key.startsWith(`${deviceId}|`)) {
        this.history.unreadableRecords.delete(key);
      }
    }
    for (const path of [...this.programOptions.refusedPaths]) {
      if (path.startsWith(`/api/homeappliances/${haId}/`)) {
        this.programOptions.refusedPaths.delete(path);
      }
    }
    for (const rel of [...this.knownStates.keys()]) {
      if (rel === deviceId || rel.startsWith(`${deviceId}.`)) {
        this.knownStates.delete(rel);
      }
    }
    await this.writeDeviceRollup();
  }

  /**
   * Assign the device id of an appliance seen for the first time: its model and the last four
   * characters of its own number ({@link deviceIdFor}); an appliance of the same model whose number
   * ends alike already holds that id, so this one gets the whole number. Decided once — the device
   * object carries it with the mark `native.idScheme`, priming pins it, and a later rename in the app
   * changes only the display name, never the folder.
   *
   * @param a the appliance record
   * @param haId its haId
   * @param name its display name (for the one-time log line)
   * @returns the assigned device id
   */
  private assignDeviceId(a: Record<string, unknown>, haId: string, name: string): string {
    const deviceId = deviceIdFor({ haId, vib: a.vib, enumber: a.enumber, type: a.type }, this.takenDeviceIds());
    this.deviceIdByHaId.set(haId, deviceId);
    this.haIdByDeviceId.set(deviceId, haId);
    this.nameByDeviceId.set(deviceId, name);
    this.idDecided.add(deviceId);
    this.port.log.info(`New appliance ${this.label(deviceId)} — creating its tree.`);
    return deviceId;
  }

  /**
   * Every device id that is in use or reserved: the appliances known to this run, and the trees of
   * the previous adapter generation that still wait for their appliance.
   *
   * @returns the ids a new appliance must not take
   */
  private takenDeviceIds(): Set<string> {
    return new Set([...this.haIdByDeviceId.keys(), ...this.legacy.pendingLegacyRoots]);
  }

  /**
   * Sync a connected appliance's full data tree. Serialised per device so
   * overlapping CONNECTED / re-sync events don't double-fetch or race the maps.
   *
   * @param deviceId the id-safe device path segment
   * @param haId the appliance's haId
   * @param only the one part to read — what an earlier pass missed ({@link readMissed}); the whole pass without it
   */
  async syncApplianceData(deviceId: string, haId: string, only?: ReadStep): Promise<void> {
    if (this.syncing.has(deviceId)) {
      return;
    }
    this.syncing.add(deviceId);
    this.forgetMissed(haId, only);
    this.initializing.notReady.delete(deviceId);
    this.passStartedAt.set(deviceId, Date.now());
    try {
      const steps: Array<[ReadStep, () => Promise<void>]> = [
        ["status", () => this.syncItems(deviceId, haId, "/status", "status")],
        ["settings", () => this.syncItems(deviceId, haId, "/settings", "settings")],
        ["programs", () => this.programOptions.syncPrograms(deviceId, haId)],
        // The status came before the program list: the history and last-run
        // datapoints that name a program by its number are drawn again against the
        // list now complete (a favourite program is drawn again on the next pass).
        ["programs", () => this.history.drawHistory(deviceId)],
        ["commands", () => this.commands.ensureCommands(deviceId, haId)],
      ];
      for (const [name, step] of steps) {
        if (only !== undefined && name !== only) {
          continue;
        }
        // Mirrors the start-up chain in main: a stop between two cloud reads
        // ends the pass here instead of writing on past the teardown. Same for an
        // appliance removed from the account meanwhile (DEPAIRED): writing on
        // left orphans without a device object that nothing ever removed.
        if (this.stopped || this.haIdByDeviceId.get(deviceId) !== haId) {
          return;
        }
        await step();
        // An appliance still initializing answers every read the same way — the
        // rest of the pass would only repeat it. It is read again on its own.
        if (this.initializing.notReady.has(deviceId)) {
          this.initializing.scheduleNotReadyRetry(deviceId, haId);
          return;
        }
      }
      // A full read: a "not ready" re-read still armed from an earlier pass has
      // nothing left to do (it cost a second full pass of six requests).
      this.cancelNotReadyRetry(deviceId);
      // Every datapoint the appliance has exists now — the tree the previous adapter
      // generation built for it can hand over what the user attached to it. Not while
      // a read is missing: what has no counterpart yet would go with the old tree.
      if (!READ_STEPS.some(name => this.missedReads.has(`${haId}|${name}`))) {
        await this.legacy.adoptLegacyTree(deviceId, haId);
      }
      if (only !== undefined) {
        return;
      }
      // A dryer's recommendation after the last wash — once per pass, and again when a washer of the account finishes;
      // off the pass, so a slow services host holds no subscription and no live update.
      void this.guarded(() => this.accountDatapoints.refreshDryRecommendation(deviceId));
    } finally {
      this.syncing.delete(deviceId);
      if (this.resyncPending.delete(deviceId) && !this.stopped && this.haIdByDeviceId.get(deviceId) === haId) {
        void this.guarded(() => this.syncApplianceData(deviceId, haId));
      }
    }
  }

  /**
   * Drop an appliance's pending "not ready" re-read and its back-off.
   *
   * @param deviceId the id-safe device path segment
   */
  private cancelNotReadyRetry(deviceId: string): void {
    this.initializing.cancelNotReadyRetry(deviceId);
  }

  /**
   * Fetch a status/settings list, transform each item, and create the object +
   * set the value under the speaking channel/id.
   *
   * Deliberately NO pruning of states missing from the response: the cloud
   * reports a state-dependent SUBSET (a switched-off washer in network standby
   * answers with `powerState` only), so "not in this response" never means "the
   * appliance does not have it". Appliance capabilities do not change — every
   * datapoint stays once created; only removing an appliance from the account
   * deletes its tree.
   *
   * @param deviceId the id-safe device path segment
   * @param haId the appliance's haId
   * @param subpath the endpoint sub-path, e.g. "/status"
   * @param arrayKey the array field in the response body, e.g. "status"
   */
  private async syncItems(deviceId: string, haId: string, subpath: string, arrayKey: string): Promise<void> {
    const data = await this.port.apiGet(appliancePath(haId, subpath));
    if (!isRecord(data) || !Array.isArray(data[arrayKey])) {
      return;
    }
    const isSettings = arrayKey === "settings";
    for (const raw of data[arrayKey]) {
      // A single-setting read that met "not ready" ends the loop — every further
      // one would only get the same answer.
      if (this.initializing.notReady.has(deviceId)) {
        break;
      }
      // An appliance-internal key never becomes a datapoint — not even its definition is read (decision 48).
      if (isRecord(raw) && !(typeof raw.key === "string" && isDeviceInternalKey(raw.key))) {
        await this.applyBshItem(
          deviceId,
          isSettings ? await this.settings.withSettingDef(deviceId, haId, raw) : raw,
          "sync",
        );
      }
    }
    if (isSettings) {
      await this.settings.persistSettingDefs(deviceId);
    }
  }

  /**
   * Transform one raw BSH item and write it under the device's speaking tree
   * (usually one state; a door status or the operation state expand to several).
   * A new state creates the channel + object; a known one normally only updates
   * the value. A REST-sourced item additionally refreshes the object's metadata
   * when it changed (new allowed values, changed bounds, improved transform in a
   * newer adapter version) — stream events never refresh an object's metadata
   * (they may create a missing datapoint, add a newly seen value to its list
   * once, and update its label once), so the old adapter's object-tree flood
   * (#387) stays impossible.
   *
   * @param deviceId the id-safe device path segment
   * @param raw the raw status / setting / event item
   * @param source "sync" for a REST sync that owns the metadata; "values" for
   *   value-only items (stream events, and a program's option values — whose
   *   object shape is owned by the option *definition*, not the value item)
   */
  async applyBshItem(deviceId: string, raw: Record<string, unknown>, source: "sync" | "values"): Promise<void> {
    if (this.stopped || typeof raw.key !== "string") {
      return;
    }
    // An event the newer refrigerators or the app name otherwise lands on its one datapoint.
    const cloudKey = this.eventKeyFor(deviceId, raw.key);
    if (cloudKey !== raw.key) {
      await this.applyBshItem(deviceId, { ...raw, key: cloudKey }, source);
      return;
    }
    // The type source declares both program roots as `ProgramKey | null`: for
    // them `null` IS the value "no program" and becomes the idle "" — resolved
    // ONCE here, so the datapoint below and the gate branch further down see the
    // same value. Every other key keeps the general rule: `null` is not a value
    // and writes nothing (see the transformer's fallback).
    const value =
      (raw.key === SELECTED_PROGRAM_KEY || raw.key === ACTIVE_PROGRAM_KEY) && raw.value === null ? "" : raw.value;
    const lockableDoor = LOCKABLE_DOOR_TYPES.has(this.typeByDeviceId.get(deviceId) ?? "");
    // A REST answer that was requested before the stream delivered a newer value
    // for the same key must not put the older one back (a CONNECTED runs both
    // side by side). Its metadata still counts; its value does not.
    const staleRead =
      source === "sync" &&
      (this.lastStreamAt.get(`${deviceId}|${raw.key}`) ?? -1) >= (this.passStartedAt.get(deviceId) ?? Infinity);
    if (isProgramRecordKey(raw.key)) {
      // An encoded record never becomes a datapoint of its own: it is decoded
      // into readable ones (decision 40).
      await this.history.applyProgramRecord(deviceId, raw.key, value);
      return;
    }
    const programs = decodeProgramList(value);
    if (programs) {
      // A list of programs under any other key reads as their names (H-01); only here the appliance's numbers are known.
      const names = programs.map(program => this.history.programLabel(deviceId, program));
      await this.applyBshItem(deviceId, { ...raw, value: names }, source);
      return;
    }
    // The operation state decides at once whether a program is under way — before any await, so a run value
    // the stream sends right after it is judged by the new state (decision 48).
    const couldNotReread = !this.programOptions.offDefRereadable(deviceId);
    const restingNow =
      raw.key === OPERATION_STATE_KEY &&
      typeof value === "string" &&
      !staleRead &&
      this.runState.noteOperationState(deviceId, value);
    if (raw.key === OPERATION_STATE_KEY && couldNotReread && this.programOptions.offDefRereadable(deviceId)) {
      // Switched on (or a run ended): the definitions read while it was off described the programs without their
      // options.
      void this.guarded(() => this.programOptions.rereadDefsReadWhileOff(deviceId));
    }
    if (raw.key === ACTIVE_PROGRAM_KEY && typeof value === "string" && !staleRead) {
      this.history.noteRunningProgram(deviceId, value);
      if (source === "values") {
        this.runState.questionState(deviceId, value);
      }
    }
    if (raw.key === POWER_STATE_KEY && typeof value === "string" && !staleRead && switchState(value) === false) {
      this.reportedPowerOff.set(deviceId, value);
    }
    if (!staleRead) {
      this.accountDatapoints.noteForAccountServices(deviceId, raw.key, value);
    }
    const shownValue = staleRead ? value : this.runState.countedOn(deviceId, raw.key, value, raw.unit);
    const { channel: itemChannel, id: itemId } = statePathForKey(raw.key);
    const part = partValue(raw.key);
    if (part && !staleRead) {
      await this.channels.namePart(deviceId, part, value);
    }
    const partResting = part !== undefined && !staleRead && this.runState.notePartState(deviceId, part, value);
    const programRoot = raw.key === SELECTED_PROGRAM_KEY || raw.key === ACTIVE_PROGRAM_KEY;
    let constraints = parseConstraints(raw.constraints);
    if (!programRoot && !constraints?.allowedvalues) {
      // An answer without the list (a response carries only what the appliance
      // reports right now; a single-setting read can fail) keeps the list the
      // cloud gave before — neither the catalogue nor the bare value replaces it.
      const kept = this.knownStates.get(`${deviceId}.${itemChannel}.${itemId}`)?.bshValues;
      if (kept && kept.length > 0) {
        constraints = { ...constraints, allowedvalues: kept };
      }
    }
    if (
      isSettingKey(raw.key) &&
      constraints?.access === undefined &&
      !this.settings.settingDefs.get(deviceId)?.[raw.key]
    ) {
      // Whether a setting may be written says only its definition (decision 27): until Home Connect
      // delivered it — the single-setting read failed, waits after a refusal, or a stream value came
      // first — the setting reads as read-only, never as writable on the adapter's own assumption.
      constraints = { ...constraints, access: "read" };
    }
    if (programRoot && !constraints?.allowedvalues) {
      // Both program roots read from the list the selection offers, or the running
      // program would show as a bare short value. The stream sends either without a
      // list: an offered program would count as never seen and be written into the
      // running program's list again (decision 42 adds only a NEW value).
      const offered = this.knownStates.get(`${deviceId}.programs.selectedProgram`)?.bshValues;
      if (offered && offered.length > 0) {
        constraints = { ...constraints, allowedvalues: offered };
      }
    }
    // The selection lists only what Home Connect offers for remote selection (decision 31,
    // krobi 2026-12-15): a program chosen at the appliance outside that offer is no value of
    // its list — the selection shows no value, the running program shows the program.
    const selection = raw.key === SELECTED_PROGRAM_KEY;
    const notOffered =
      selection && typeof value === "string" && value.length > 0 && !(constraints?.allowedvalues ?? []).includes(value);
    const states = expandBshItem(
      {
        key: raw.key,
        name: typeof raw.name === "string" ? raw.name : undefined,
        value: notOffered ? undefined : shownValue,
        unit: typeof raw.unit === "string" ? raw.unit : undefined,
        constraints,
        lang: this.port.language,
        seen: selection
          ? undefined
          : programRoot
            ? this.programOptions.seenPrograms(deviceId)
            : this.knownStates.get(`${deviceId}.${itemChannel}.${itemId}`)?.seenValues,
      },
      lockableDoor,
    );
    for (const t of states) {
      // A value from the stream (or without a list) comes as the bare last
      // segment; within the datapoint's own list that segment may name two
      // programs. The list-unique form keeps the value in the dropdown and the
      // write path unambiguous (see shortEnumIn). Options keep the bare segment.
      if (notOffered) {
        t.value = null;
      }
      if (staleRead) {
        t.value = undefined;
      }
      if (
        !sharesShortValue(raw.key) &&
        typeof value === "string" &&
        t.value === shortEnum(value) &&
        value.includes(".")
      ) {
        // The datapoint's list first: a value-only item brings no list, and the
        // transformer's fallback candidate set is just the value itself.
        const known = this.knownStates.get(`${deviceId}.${t.channel}.${t.id}`);
        const candidates = [
          ...(known?.bshValues ??
            t.bshValues ??
            (raw.key === ACTIVE_PROGRAM_KEY
              ? this.knownStates.get(`${deviceId}.programs.selectedProgram`)?.bshValues
              : undefined) ??
            []),
          ...(raw.key === ACTIVE_PROGRAM_KEY
            ? this.programOptions.seenPrograms(deviceId)
            : selection
              ? []
              : (known?.seenValues ?? [])),
        ];
        if (candidates.length > 0) {
          t.value = shortEnumIn(value, [...new Set([...candidates, value])]);
        }
      }
      // A value-less item (key only, or `null` outside the program roots) cannot
      // say what type its datapoint has — the transformer falls back to text. Its
      // metadata would turn a number or a switch into a string (and a write of
      // 40 would go out as "40"), and the next item with a value would turn it
      // back: one object write per alternation. It refreshes nothing.
      const valueless = value === undefined || value === null;
      if (START_VALUE_KEYS.has(raw.key) && this.commands.startWishes.get(deviceId)?.has(t.id)) {
        // The user's start value waits for the start: the appliance's own (0 before a start) does not replace it.
        t.value = undefined;
      }
      if (RUN_VALUE_KEYS.has(raw.key) && this.atRest.has(deviceId)) {
        // A value left over from the last run: the metadata still counts, the value is not shown (decision 48).
        t.value = undefined;
      }
      if (
        part &&
        PART_RUN_FIELDS.some(field => field === part.field) &&
        this.partsAtRest.has(`${deviceId}.${part.channel}`)
      ) {
        // The same for a part with a program of its own: a cooking zone that is off has no time left (C-01).
        t.value = undefined;
      }
      await this.applyTransformedState(deviceId, raw.key, t, valueless ? "values" : source);
    }
    if (part && partResting) {
      await this.runState.emptyPartRunValues(deviceId, part.channel);
    }
    if (restingNow) {
      await this.runState.emptyRunValues(deviceId);
    }
    // A program the user chose AT THE APPLIANCE arrives here as a plain value
    // item — and only here is the FULL program key still available: the state it
    // becomes carries the short value ("intensiv70"), which the write gate
    // cannot use. Without re-arming, the gate stays on the previously selected
    // program: its options would be refused as "not writable" while the old
    // program's options are sent along with a start of the new one.
    if (raw.key === SELECTED_PROGRAM_KEY && typeof value === "string" && !staleRead) {
      if (value.length === 0) {
        // DESELECTED at the appliance — the mirror image of arming. The gate used
        // to stay armed for the program that was just dropped, so the adapter
        // sent its options to the cloud with no program selected at all: one
        // wasted request answered `SDK.Error.NoProgramSelected`, which `apiWrite`
        // reports as a warning for a situation the adapter could have known.
        this.programOptions.optionKeys.delete(deviceId);
        this.programOptions.armedProgramByDeviceId.delete(deviceId);
        this.commands.startWishes.delete(deviceId);
      } else {
        const haId = this.haIdByDeviceId.get(deviceId);
        if (haId) {
          await this.programOptions.activateProgramOptions(deviceId, haId, value);
        }
      }
    }
  }

  /**
   * A value arrived that the datapoint's list does not name (a program chosen at
   * the appliance, a process phase no source lists). Its label is ADDED to the
   * object once — a merge adds keys, so nothing is cleared and nothing else is
   * touched — and the value joins `native.seenValues`, so every later transform
   * keeps it in the list. Apart from creating a missing datapoint and the
   * one-time label update, this is the only object write a value item can cause,
   * and it happens once per new value, never per event.
   *
   * @param fullId the namespace-relative state id
   * @param known its in-memory record
   * @param t the transformed state carrying the grown `seenValues`
   */
  private async addSeenValue(fullId: string, known: KnownState, t: TransformedState): Promise<void> {
    const before = known.seenValues ?? [];
    const grown = t.seenValues ?? [];
    const added = grown.filter(v => !before.includes(v));
    const states = t.common.states;
    if (added.length === 0 || typeof t.value !== "string" || !isRecord(states)) {
      return;
    }
    const label = states[t.value];
    if (typeof label !== "string") {
      return;
    }
    try {
      await this.port.extendObject(fullId, {
        common: { states: { [t.value]: label } },
        native: { seenValues: [...before, ...added] },
      });
      known.seenValues = [...before, ...added];
      known.hasStates = true;
      this.port.log.debug(`${fullId}: added "${t.value}" to its list of values`);
    } catch (e) {
      this.port.log.debug(`adding "${t.value}" to the list of ${fullId} failed: ${errText(e)}`);
    }
  }

  /**
   * Whether a datapoint is a number the appliance reports and nothing describes but its answers — a run value or a
   * status. A setting and an option have a definition, which says their unit.
   *
   * @param bshKey the source BSH key
   * @param t the transformed state
   * @returns whether its unit is known from the answers alone
   */
  private unitFromAnswers(bshKey: string | undefined, t: TransformedState): boolean {
    return bshKey !== undefined && t.common.type === "number" && t.channel !== "options" && !isSettingKey(bshKey);
  }

  /**
   * Bring the unit of a reported number to what the answer names, with the role and the bounds that go with it: the
   * number that comes next stands in that unit. Otherwise it would stand under a unit it is not in — seconds under
   * "min" — or, converted, without any. Written whole, because a merge cannot take a unit away.
   *
   * @param fullId the namespace-relative state id
   * @param known its in-memory record (updated once the object carries the unit)
   * @param common the freshly transformed `common`
   * @returns whether the object carries the unit now
   */
  private async followUnit(fullId: string, known: KnownState, common: ioBroker.StateCommon): Promise<boolean> {
    const shape: Partial<ioBroker.StateCommon> = { role: common.role };
    const gone: ("unit" | (typeof RANGE_KEYS)[number])[] = [];
    for (const field of ["unit", ...RANGE_KEYS] as const) {
      if (common[field] === undefined) {
        gone.push(field);
      } else {
        Object.assign(shape, { [field]: common[field] });
      }
    }
    try {
      const now = await this.stored.replaceWithout(fullId, gone, shape);
      known.unit = common.unit;
      if (now) {
        known.metaSig = metaSignature(now, { bshKey: known.bshKey, bshValues: known.bshValues });
      }
      return true;
    } catch (e) {
      this.port.log.debug(`giving ${fullId} the unit of its value failed: ${errText(e)}`);
      return false;
    }
  }

  /**
   * Run the writes of one datapoint one after the other: its object and its value change together, and no other way
   * (the clock, the end of a run, a second answer) writes in between.
   *
   * @param fullId the namespace-relative state id
   * @param write the writes
   */
  oneAfterAnother(fullId: string, write: () => Promise<unknown>): Promise<unknown> {
    const turn = (this.valueTurns.get(fullId) ?? Promise.resolve()).then(write, write);
    this.valueTurns.set(fullId, turn);
    const done = (): void => {
      if (this.valueTurns.get(fullId) === turn) {
        this.valueTurns.delete(fullId);
      }
    };
    turn.then(done, done);
    return turn;
  }

  /**
   * Create/refresh one transformed state and set its value (the per-state half
   * of {@link applyBshItem}).
   *
   * @param deviceId the id-safe device path segment
   * @param bshKey the source BSH key (shared by all states of an expanded item)
   * @param t the transformed state
   * @param source "sync" (owns metadata) or "values" (value-only)
   * @param channelLabel the channel's name when it is none of the fixed channels (a program's statistics)
   */
  async applyTransformedState(
    deviceId: string,
    bshKey: string | undefined,
    t: TransformedState,
    source: "sync" | "values",
    channelLabel?: ioBroker.StringOrTranslated,
  ): Promise<void> {
    const write = (): Promise<void> => this.writeTransformedState(deviceId, bshKey, t, source, channelLabel);
    await (this.unitFromAnswers(bshKey, t) ? this.oneAfterAnother(`${deviceId}.${t.channel}.${t.id}`, write) : write());
  }

  /**
   * The writes of {@link applyTransformedState}.
   *
   * @param deviceId the id-safe device path segment
   * @param bshKey the source BSH key
   * @param t the transformed state
   * @param source "sync" (owns metadata) or "values" (value-only)
   * @param channelLabel the channel's name when it is none of the fixed channels
   */
  private async writeTransformedState(
    deviceId: string,
    bshKey: string | undefined,
    t: TransformedState,
    source: "sync" | "values",
    channelLabel?: ioBroker.StringOrTranslated,
  ): Promise<void> {
    const fullId = `${deviceId}.${t.channel}.${t.id}`;
    const known = this.knownStates.get(fullId);
    if (!known) {
      await this.createState(
        deviceId,
        t.channel,
        t.id,
        t.common,
        { bshKey, bshValues: t.bshValues, ...(t.seenValues ? { seenValues: t.seenValues } : {}) },
        t.nameSource,
        channelLabel,
      );
    } else {
      if (source === "values") {
        await this.addSeenValue(fullId, known, t);
      }
      const otherUnit = known.type === "number" && known.unit !== t.common.unit && this.unitFromAnswers(bshKey, t);
      if (otherUnit && t.value !== undefined && !(await this.followUnit(fullId, known, t.common))) {
        return; // the number waits for its unit: the next answer brings both
      }
      // An answer whose number does not count (a newer one came meanwhile) changes no unit either.
      if (source === "sync" && !(otherUnit && t.value === undefined)) {
        const sig = metaSignature(t.common, { bshKey, bshValues: t.bshValues });
        // Only a SUCCESSFUL refresh may stamp the signature. The refresh clears
        // `common.states` / `native.bshValues` first (a merge cannot remove) and
        // writes them back in a second call — a failed second call leaves the
        // datapoint with an empty selection list and an unresolvable write path.
        // Stamping regardless declared that damage as the current state, so no
        // later sync of the same run retried it.
        if (
          known.metaSig !== sig &&
          (await this.refreshStateObject(
            fullId,
            t.common,
            { bshKey, bshValues: t.bshValues, ...(t.seenValues ? { seenValues: t.seenValues } : {}) },
            known,
            t.nameSource,
            // The settings list names no bounds: they are gone only when the setting's own definition says so.
            bshKey === undefined ||
              !isSettingKey(bshKey) ||
              this.settings.settingDefs.get(deviceId)?.[bshKey] !== undefined,
          ))
        ) {
          known.bshKey = bshKey;
          known.bshValues = t.bshValues;
          known.metaSig = sig;
          known.type = t.common.type;
          known.unit = t.common.unit ?? known.unit;
          known.write = t.common.write === true;
        }
      }
      // The name may come with a value item too (an event's first arrival over the
      // stream carries its localized name) — this is a once-only label update, not
      // the metadata refresh above, and it is memory-guarded against churn.
      await this.refreshLabel(fullId, known, t.common, t.nameSource);
    }
    if (t.value === undefined) {
      // No value in this item — the metadata above may still refresh, but the
      // reading must not be touched. Writing `undefined` replaced a good value
      // with nothing, and the cloud legitimately sends key-only items: a
      // response carries only the SUBSET the appliance reports right now
      // (decision 6), so "missing" never means "cleared".
      return;
    }
    await this.port.setStateChanged(fullId, { val: t.value, ack: true });
  }

  /**
   * Refresh a state object whose owned metadata changed — by MERGING, never by
   * deleting and re-creating it (the shelly adapter's model, krobi 2026-09-02:
   * "we follow the Shelly adapter"). A merge cannot lose anything the
   * object carries beyond our own fields: a recording configuration, an alias
   * and the state value all stay untouched, and there is no window in which the
   * object does not exist.
   *
   * What a merge cannot do is REMOVE: `common.states` is merged key by key and
   * `native.bshValues` element by element (js-controller 7.2.2 → `node.extend(true, …)`),
   * so a program the appliance no longer offers would linger in the dropdown and
   * stay resolvable on write. Those two are therefore cleared first (`null`) and
   * written fresh in the second pass. A bound the full definition no longer names
   * goes too ({@link RANGE_KEYS}) — it would offer a range the appliance does not
   * have. The remaining owned fields (unit, def) are overwritten but never cleared.
   *
   * @param fullId the namespace-relative state id
   * @param common the fresh `common` from the transformer
   * @param native the fresh BSH native data
   * @param native.bshKey the fully-qualified BSH key
   * @param native.bshValues the full BSH candidate values of a writable enum
   * @param known the state's in-memory record (updated in place)
   * @param nameSource where the fresh name came from
   * @param defined whether `common` comes from the datapoint's full definition — only that says a bound is gone
   * @returns whether the object now carries the fresh metadata — a caller must
   *   not remember the new signature for a refresh that failed halfway
   */
  async refreshStateObject(
    fullId: string,
    common: ioBroker.StateCommon,
    native: BshNative,
    known: KnownState,
    nameSource: NameSource,
    defined: boolean,
  ): Promise<boolean> {
    const fresh: ioBroker.StateCommon = { ...common };
    // WHICH of the two merge-proof fields the clearing pass actually removed. It
    // decides what the record may claim afterwards and what the catch below may
    // claim: only a clearing that SUCCEEDED removed a field, and one call can
    // carry one of the two without the other.
    let clearedStates = false;
    let clearedValues = false;
    try {
      if (nameSource === "derived" && known.nameSource === "api" && known.name !== undefined) {
        fresh.name = known.name;
        nameSource = "api";
      }
      // Clear the two merge-proof fields first, so no stale entry survives.
      // A list goes when a new one comes, and when the value type changes — an on/off text that became a switch
      // (decision 47) keeps no list of "on"/"off" a merge would leave standing.
      const clearCommon = known.hasStates === true && fresh.states !== undefined;
      const clearNative = known.hasValues === true && native.bshValues !== undefined;
      if (
        known.hasStates === true &&
        known.type !== undefined &&
        fresh.type !== known.type &&
        fresh.states === undefined
      ) {
        // An on/off text that became a switch (decision 47): its list goes with the key, not as a stored null.
        await this.stored.replaceWithout(fullId, ["states"]);
        clearedStates = true;
      }
      if (clearCommon || clearNative) {
        // A failure here must NOT be swallowed. Swallowing it let the second pass
        // merge the fresh values OVER the stale ones — a removed program stayed
        // selectable and resolvable — and still reported success, so the caller
        // stamped the signature and no later sync of this run tried again.
        await this.port.extendObject(fullId, {
          ...(clearCommon ? { common: { states: null } } : {}),
          ...(clearNative ? { native: { bshValues: null } } : {}),
        });
        clearedStates = clearCommon;
        clearedValues = clearNative;
      }
      const unnamed = defined ? RANGE_KEYS.filter(field => fresh[field] === undefined) : [];
      if (unnamed.length > 0) {
        await this.stored.replaceWithout(fullId, unnamed);
      }
      await this.port.extendObject(fullId, { type: "state", common: fresh, native: { ...native, nameSource } });
      known.name = fresh.name;
      known.nameSource = nameSource;
      known.desc = fresh.desc;
      // What the OBJECT carries now — not what this refresh brought. A fresh
      // transform WITHOUT a selection list removes nothing (a merge keeps what
      // stands), so remembering "none" for it would disarm the clearing pass the
      // next time a real list arrives: that list would merge OVER the stale
      // entries, and a value the appliance no longer offers would stay in the
      // dropdown and resolvable on write. Reachable whenever the single-setting
      // read fails and the list entry alone carries no `allowedvalues`.
      known.hasStates = fresh.states !== undefined || (known.hasStates === true && !clearedStates);
      known.hasValues = native.bshValues !== undefined || known.hasValues === true;
      known.seenValues = native.seenValues ?? known.seenValues;
      this.port.log.debug(`refreshed object metadata of ${fullId}`);
      return true;
    } catch (e) {
      this.port.log.warn(`refreshing object metadata of ${fullId} failed: ${errText(e)}`);
      // What the object carries after a FAILED refresh: everything it had, minus
      // what the clearing pass actually removed. Only a clearing that SUCCEEDED
      // removed a field — then the retry must not clear it twice; if the
      // clearing itself was what failed, both still stand, and saying otherwise
      // would disarm the retry for good. Per field, because one call can carry
      // the one without the other.
      known.hasStates = known.hasStates === true && !clearedStates;
      known.hasValues = known.hasValues === true && !clearedValues;
      return false;
    }
  }

  /**
   * Handle a user write (ack:false already filtered by main): resolve it into a
   * Home Connect request and send it, with a top-level catch (fire-and-forget safe).
   *
   * @param id the full (namespace-qualified) state id
   * @param value the written value
   */
  handleWrite(id: string, value: ioBroker.StateValue): Promise<void> {
    return this.commands.handleWrite(id, value);
  }

  /**
   * Forget every remembered state below a removed channel.
   *
   * @param base the channel's namespace-relative id
   */
  forgetBelow(base: string): void {
    for (const fullId of [...this.knownStates.keys()]) {
      if (fullId.startsWith(`${base}.`)) {
        this.knownStates.delete(fullId);
      }
    }
    this.channels.writtenChannels.delete(base);
  }
}
