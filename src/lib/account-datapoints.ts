// The datapoints the services of the Home Connect account feed — only in the app access (decisions 51 and 52): the
// recommended start, the dryer's recommendation, the favourites saved in the app, the camera's pictures, and the end of
// an event nobody heard.

import {
  type AppFavorite,
  OWN_SMART_START_KEY,
  type ServiceNotification,
  type ShiftRange,
  bareId,
  favoriteNames,
  favoriteSegment,
} from "./account-services";
import { type BshNative, type KnownState, OPERATION_STATE_KEY, SELECTED_PROGRAM_KEY } from "./appliance-model";
import type { AdapterPort } from "./appliance-sync";
import { type CameraKind, type MediaItem, SNAPSHOT_READS_MS, newestPerCamera } from "./camera";
import type { Channels } from "./channels";
import type { WriteRequest } from "./command-dispatch";
import { PROGRAMLESS_TYPES } from "./device-catalog";
import type { DeviceCommands } from "./device-commands";
import type { EventStates } from "./event-states";
import { namedInPart, tName } from "./i18n";
import type { ProgramHistory } from "./program-history";
import type { ProgramOptions } from "./program-options";
import { cleanLabel, isRecord } from "./pure-helpers";
import type { StoredObjects } from "./stored-objects";
import {
  type NameSource,
  UNNAMED_EVENT_KEY,
  expandBshItem,
  shortEnum,
  shortEnumIn,
  statePathForKey,
} from "./value-transformer";
import { fromShown, shownPresentation } from "./value-units";

/**
 * The start-time recommendation is asked with the remaining time of the selected program, else its estimated total
 * (as the Home Connect app does), and with the range of the start
 * delay — StartInRelative, else FinishInRelative, where the appliance lets it be set.
 */
const REMAINING_TIME_KEY = "BSH.Common.Option.RemainingProgramTime";

const ESTIMATED_TIME_KEY = "BSH.Common.Option.EstimatedTotalProgramTime";

const START_DELAY_KEYS = ["BSH.Common.Option.StartInRelative", "BSH.Common.Option.FinishInRelative"] as const;

/** How long a selection must stay before the recommendation is asked — a program change brings its options after it. */
const SMART_START_SETTLE_MS = 2000;

/** The longest a timer can wait (a 32-bit signed count of ms). */
const MAX_TIMER_MS = 2_147_483_647;

/** The appliance types whose finished run gives the dryer a recommendation (ConnectedDry pairs a washer and a dryer). */
const WASHING_TYPES: ReadonlySet<string> = new Set(["Washer", "WasherDryer"]);

/** How long after its beginning an event may reach the datapoint over the stream, clocks apart included. */
const EVENT_ARRIVES_WITHIN_MS = 300_000;

/** What AccountDatapoints needs of the appliance sync. */
export interface AccountDatapointsHost {
  /** haId → device id (model + number, see device-id.ts), for routing stream events. */
  readonly deviceIdByHaId: Map<string, string>;
  /** device id → haId, for routing writes back to the appliance. */
  readonly haIdByDeviceId: Map<string, string>;
  /** Namespace-relative state id → its BSH key + candidate values; also gates object creation. */
  readonly knownStates: Map<string, KnownState>;
  /** `deviceId|bshKey` → epoch-ms the stream last delivered that key. */
  readonly lastStreamAt: Map<string, number>;
  /** device id → its appliance type ("WasherDryer", …) — drives the catalog (events, door form, programs). */
  readonly typeByDeviceId: Map<string, string>;
  /** Each appliance's operation state as last noted (short value, lower case) — a start value goes by it. */
  readonly operationStateByDeviceId: Map<string, string>;
  /** Set by `stop`: the adapter is shutting down. */
  readonly stopped: boolean;
  /** Run a fire-and-forget async unit with a top-level catch (no unhandled rejection). */
  guarded(fn: () => Promise<unknown>): Promise<void>;
  /**
   * Create one state object (with its channel) and register it in the in-memory map — the one shared shape behind every
   * state-creating path (items, events, options, buttons, the reachable marker).
   */
  createState(
    deviceId: string,
    channel: string,
    id: string,
    common: ioBroker.StateCommon,
    native: BshNative,
    nameSource: NameSource,
    channelLabel?: ioBroker.StringOrTranslated,
  ): Promise<string>;
  /**
   * Bring a known state's display name and desc up to date — once, guarded by the in-memory record, so it never turns
   * into per-event object churn.
   */
  refreshLabel(fullId: string, known: KnownState, common: ioBroker.StateCommon, nameSource: NameSource): Promise<void>;
  /** Forget every remembered state below a removed channel. */
  forgetBelow(base: string): void;
  /** The decoded program records: history, statistics, last run. */
  readonly history: Pick<ProgramHistory, "programLabel">;
  /** What the start brings up to date on the stored objects. */
  readonly stored: Pick<StoredObjects, "replaceWithout">;
  /** The event datapoints every appliance has from the start. */
  readonly eventStates: Pick<EventStates, "describedAsked" | "describedEvents" | "eventKeyFor">;
  /** The channels of a device tree and the folders of its numbered parts. */
  readonly channels: Pick<Channels, "writtenChannels">;
  /** The way of a user's write to Home Connect, and the buttons. */
  readonly commands: Pick<DeviceCommands, "ensureButton" | "retryWithoutRefused">;
  /** The programs of the appliances, their definitions and the options that can be written. */
  readonly programOptions: Pick<ProgramOptions, "programDefs">;
}

/** What the services of the Home Connect account feed: start-time recommendation, app favourites, camera. */
export class AccountDatapoints {
  /** Per appliance, what the start-time recommendation is asked with: the selected program and its durations (s). */
  private readonly smartStartInput = new Map<string, { program?: string; remaining?: number; estimated?: number }>();
  /** Per appliance, the program and duration the shown recommendation was asked for — asked once per change. */
  private readonly smartStartAsked = new Map<string, string>();
  /**
   * The appliances that offer the Smart Start option themselves — seen in a program definition or a reported value; it
   * counts as a run value (decision 49), so no option datapoint shows it.
   */
  readonly ownSmartStart = new Set<string>();
  /** Per appliance, the timer that asks the recommendation once the selection settled. */
  readonly smartStartTimers = new Map<string, unknown>();
  /** The camera of each appliance that has one, by its own description (`camera.ts`). */
  readonly cameraByDeviceId = new Map<string, CameraKind>();
  /** Per picture datapoint (`<device>.camera.<camera>PictureTime`) the time of the picture in the files, ms. */
  private readonly pictureTimes = new Map<string, number>();
  /** Appliances whose pictures are being read: a second ask meanwhile is dropped. */
  private readonly picturesReading = new Set<string>();
  /** The re-read after a snapshot, per appliance. */
  readonly snapshotTimers = new Map<string, unknown>();
  /** The favourites saved in the app, by their channel below the device (`<device>.appFavorites.<segment>`). */
  private readonly appFavorites = new Map<string, AppFavorite>();
  /** Appliances whose `appFavorites` folder was written in this run. */
  private readonly appFavoriteFolders = new Set<string>();

  /**
   * @param port what it uses of the injected adapter capabilities
   * @param host what it uses of the appliance sync
   */
  constructor(
    private readonly port: Pick<
      AdapterPort,
      | "apiWrite"
      | "clearTimer"
      | "delObjectRecursive"
      | "extendObject"
      | "getObject"
      | "getState"
      | "log"
      | "services"
      | "setStateChanged"
      | "setTimer"
      | "writeOwnFile"
    >,
    private readonly host: AccountDatapointsHost,
  ) {}

  // ── The app's account services (app access only): Smart Start, the app's favourites, ConnectedDry ──────────────

  /**
   * What an incoming value means for the account services: the selection, its durations and the operation state
   * decide the start-time recommendation; a finished wash asks the dryers of the account for theirs.
   *
   * @param deviceId the id-safe device path segment
   * @param key the BSH key
   * @param value the value
   */
  noteForAccountServices(deviceId: string, key: string, value: unknown): void {
    if (!this.port.services?.()) {
      return;
    }
    if (key === OWN_SMART_START_KEY) {
      this.ownSmartStart.add(deviceId);
      return;
    }
    const input = this.smartStartInput.get(deviceId) ?? {};
    if (key === SELECTED_PROGRAM_KEY && typeof value === "string") {
      if (input.program !== value) {
        // another program brings its own durations
        this.smartStartInput.set(deviceId, { program: value });
      }
    } else if (key === REMAINING_TIME_KEY && typeof value === "number") {
      this.smartStartInput.set(deviceId, { ...input, remaining: value });
    } else if (key === ESTIMATED_TIME_KEY && typeof value === "number") {
      this.smartStartInput.set(deviceId, { ...input, estimated: value });
    } else if (key === OPERATION_STATE_KEY && typeof value === "string") {
      if (
        shortEnum(value).toLowerCase() === "finished" &&
        WASHING_TYPES.has(this.host.typeByDeviceId.get(deviceId) ?? "")
      ) {
        for (const [dryer, type] of this.host.typeByDeviceId) {
          if (type === "Dryer") {
            void this.host.guarded(() => this.refreshDryRecommendation(dryer));
          }
        }
      }
    } else {
      return;
    }
    this.scheduleSmartStart(deviceId);
  }

  /**
   * Ask the start-time recommendation once the selection settled — a program change brings its options after it.
   *
   * @param deviceId the id-safe device path segment
   */
  private scheduleSmartStart(deviceId: string): void {
    this.armSmartStartTimer(deviceId, SMART_START_SETTLE_MS);
  }

  /**
   * The one timer per appliance that asks the start-time recommendation; a new one replaces the armed one.
   *
   * @param deviceId the id-safe device path segment
   * @param ms when
   * @param before what to do first when it fires
   */
  private armSmartStartTimer(deviceId: string, ms: number, before?: () => void): void {
    if (this.host.stopped) {
      return;
    }
    const armed = this.smartStartTimers.get(deviceId);
    if (armed !== undefined) {
      this.port.clearTimer(armed);
    }
    this.smartStartTimers.set(
      deviceId,
      this.port.setTimer(() => {
        this.smartStartTimers.delete(deviceId);
        before?.();
        void this.host.guarded(() => this.refreshRecommendedStart(deviceId));
      }, ms),
    );
  }

  /**
   * The range by which the appliance lets the start move, in seconds: the bounds of its StartInRelative, else its
   * FinishInRelative — only where the appliance lets it be set, as the app asks.
   *
   * @param deviceId the id-safe device path segment
   * @returns the range, or undefined when the appliance has no start delay to set
   */
  private async startShiftRange(deviceId: string): Promise<ShiftRange | undefined> {
    for (const key of START_DELAY_KEYS) {
      const id = [...this.host.knownStates.entries()].find(
        ([fullId, meta]) => fullId.startsWith(`${deviceId}.options.`) && meta.bshKey === key && meta.write === true,
      )?.[0];
      if (id === undefined) {
        continue;
      }
      const common = (await this.port.getObject(id))?.common as { min?: unknown; max?: unknown } | undefined;
      const p = shownPresentation(key);
      const seconds = (v: unknown): number | undefined => (typeof v !== "number" ? undefined : p ? fromShown(v, p) : v);
      const min = seconds(common?.min);
      const max = seconds(common?.max);
      return { ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) };
    }
    return undefined;
  }

  /**
   * Note before the first value of a program answer is written that the appliance plans its start itself: the answer
   * names the duration before the Smart Start option, and the recommendation must not be asked in between.
   *
   * @param deviceId the id-safe device path segment
   * @param program the answer of `/programs/selected` or `/programs/active`
   */
  noteOwnSmartStart(deviceId: string, program: unknown): void {
    const options = isRecord(program) && Array.isArray(program.options) ? program.options : [];
    if (options.some(option => isRecord(option) && option.key === OWN_SMART_START_KEY)) {
      this.ownSmartStart.add(deviceId);
    }
  }

  /**
   * Whether the appliance plans its start itself — it offers the Smart Start option, and the app then asks no
   * recommendation.
   *
   * @param deviceId the id-safe device path segment
   * @returns whether it does
   */
  private plansOwnStart(deviceId: string): boolean {
    if (this.ownSmartStart.has(deviceId)) {
      return true;
    }
    for (const [fullId, meta] of this.host.knownStates) {
      if (meta.bshKey === OWN_SMART_START_KEY && fullId.startsWith(`${deviceId}.`)) {
        return true;
      }
    }
    return false;
  }

  /**
   * `programs.recommendedStart`: the start the account recommends for the selected program, by the share of
   * renewable power in the grid — asked like the app asks it, only while the appliance is ready, once per program and
   * duration; empty without a program, while a program runs, and when the account recommends nothing. It is created
   * with the first selected program whose duration is known.
   *
   * @param deviceId the id-safe device path segment
   */
  private async refreshRecommendedStart(deviceId: string): Promise<void> {
    const services = this.port.services?.();
    const haId = this.host.haIdByDeviceId.get(deviceId);
    if (this.host.stopped || !services || !haId || this.plansOwnStart(deviceId)) {
      return;
    }
    const range = await this.startShiftRange(deviceId);
    if (range === undefined) {
      return;
    }
    const input = this.smartStartInput.get(deviceId);
    const duration = input?.remaining ?? input?.estimated;
    const id = `${deviceId}.programs.recommendedStart`;
    if (!this.host.knownStates.has(id)) {
      if (!input?.program || duration === undefined) {
        // Whether the appliance plans its start itself comes only with the options of the selected program.
        return;
      }
      await this.host.createState(
        deviceId,
        "programs",
        "recommendedStart",
        {
          name: tName("recommendedStart"),
          desc: tName("recommendedStartDesc"),
          type: "number",
          role: "date",
          read: true,
          write: false,
        },
        {},
        "i18n",
      );
    }
    if (!input?.program || duration === undefined || this.host.operationStateByDeviceId.get(deviceId) !== "ready") {
      this.smartStartAsked.delete(deviceId);
      await this.port.setStateChanged(id, { val: null, ack: true });
      return;
    }
    const asked = `${input.program}|${duration}`;
    if (this.smartStartAsked.get(deviceId) === asked) {
      return;
    }
    this.smartStartAsked.set(deviceId, asked);
    const at = await services.recommendedStart(haId, duration, range);
    if (at === undefined || this.host.stopped || this.smartStartAsked.get(deviceId) !== asked) {
      if (at === undefined && this.smartStartAsked.get(deviceId) === asked) {
        // no usable answer — the next change asks again
        this.smartStartAsked.delete(deviceId);
      }
      return;
    }
    // a moment already past is no recommendation (and asking again at once would ask in a loop)
    const now = Date.now();
    const shown = at !== null && at > now ? at : null;
    await this.port.setStateChanged(id, { val: shown, ack: true });
    if (shown !== null) {
      // a recommended start counts until it has passed — then the account is asked again
      const askAgainMs = Math.min(shown - now + SMART_START_SETTLE_MS, MAX_TIMER_MS);
      this.armSmartStartTimer(deviceId, askAgainMs, () => this.smartStartAsked.delete(deviceId));
    }
  }

  /**
   * `programs.dryRecommendation` of a dryer: the program the account recommends after the last wash in a washer of
   * the same account (ConnectedDry) — read, never bound. Empty when there is none.
   *
   * @param deviceId the dryer's id-safe device path segment
   */
  async refreshDryRecommendation(deviceId: string): Promise<void> {
    const services = this.port.services?.();
    const haId = this.host.haIdByDeviceId.get(deviceId);
    if (this.host.stopped || !services || !haId || this.host.typeByDeviceId.get(deviceId) !== "Dryer") {
      return;
    }
    const program = await services.dryRecommendation(haId);
    if (program === undefined || this.host.stopped || this.host.haIdByDeviceId.get(deviceId) !== haId) {
      return;
    }
    const id = `${deviceId}.programs.dryRecommendation`;
    const offered = this.host.knownStates.get(`${deviceId}.programs.selectedProgram`)?.bshValues ?? [];
    const selectable = (
      (await this.port.getObject(`${deviceId}.programs.selectedProgram`))?.common as { states?: unknown } | undefined
    )?.states;
    // The account can recommend a program the appliance does not offer for selection: the list names it all the same.
    const shown =
      program === null ? null : shortEnumIn(program, offered.includes(program) ? offered : [...offered, program]);
    const states: Record<string, string> = { ...(isRecord(selectable) ? (selectable as Record<string, string>) : {}) };
    if (program !== null && shown !== null) {
      states[shown] ??= this.host.history.programLabel(deviceId, program);
    }
    const listed = Object.keys(states).length > 0;
    const common: ioBroker.StateCommon = {
      name: tName("dryRecommendation"),
      desc: tName("dryRecommendationDesc"),
      type: "string",
      role: "text",
      read: true,
      write: false,
      ...(listed ? { states } : {}),
    };
    if (!this.host.knownStates.get(id)) {
      await this.host.createState(deviceId, "programs", "dryRecommendation", common, {}, "i18n");
    } else if (listed) {
      // The whole list takes the place of the old one: a merge would keep a program that is gone.
      await this.host.stored.replaceWithout(id, [], { states });
    }
    await this.port.setStateChanged(id, { val: shown, ack: true });
  }

  /**
   * Put the events right after a time nobody listened (start, gap of the stream): Home Connect has no way to read an
   * event, so one whose end fell into the gap stood for good (#66). The app's message center lists every occurrence
   * with its state; the newest one decides — unless the datapoint changed after it, or the stream spoke meanwhile.
   * No entry says nothing, and an entry creates no datapoint.
   */
  async settleEvents(): Promise<void> {
    const services = this.port.services?.();
    if (this.host.stopped || !services) {
      return;
    }
    const askedAt = Date.now();
    const list = await services.notifications();
    const newest = new Map<string, ServiceNotification & { deviceId: string }>();
    for (const entry of list ?? []) {
      const deviceId = [...this.host.deviceIdByHaId].find(
        ([id]) => id === entry.haId || bareId(id) === entry.haId,
      )?.[1];
      if (!deviceId) {
        continue;
      }
      const key = this.host.eventStates.eventKeyFor(deviceId, entry.key);
      const place = `${deviceId}|${key}`;
      if (entry.at > (newest.get(place)?.at ?? Number.NEGATIVE_INFINITY)) {
        newest.set(place, { ...entry, key, deviceId });
      }
    }
    for (const [place, { deviceId, key, at, standing }] of newest) {
      const { channel, id } = statePathForKey(key);
      const rel = `${deviceId}.${channel}.${id}`;
      if (standing === undefined || channel !== "events" || !this.host.knownStates.has(rel)) {
        continue;
      }
      const held = await this.port.getState(rel);
      // a start value (quality 0x20) is no reading: it changed at no moment
      const read = held && typeof held.val === "boolean" && !held.q ? held : undefined;
      const changed = read?.lc ?? 0;
      if (
        this.host.stopped ||
        (this.host.lastStreamAt.get(place) ?? -1) >= askedAt ||
        read?.val === standing ||
        // the datapoint turned true with the stream, a moment after the event began
        changed > (standing ? at : at + EVENT_ARRIVES_WITHIN_MS)
      ) {
        continue;
      }
      this.port.log.debug(
        `${rel}: the message center of the account says the event ${standing ? "stands" : "is over"}.`,
      );
      const value = `${UNNAMED_EVENT_KEY}.${standing ? "Present" : "Off"}`;
      for (const t of expandBshItem({ key, value }, false)) {
        const target = `${deviceId}.${t.channel}.${t.id}`;
        if (this.host.knownStates.has(target) && t.value !== undefined) {
          // an event stands since it began, not since the adapter learned of it — its end is judged by that moment
          await this.port.setStateChanged(target, { val: t.value, ack: true, ...(standing ? { lc: at } : {}) });
        }
      }
    }
  }

  /**
   * `<device>.appFavorites.<segment>`: one channel per favourite saved in the app only, with its name and a button
   * that starts its program with its options. A favourite the complete list no longer names is removed (through the
   * user's deletion options), as is one whose appliance left the account.
   */
  async syncAppFavorites(): Promise<void> {
    const services = this.port.services?.();
    if (this.host.stopped || !services) {
      return;
    }
    const list = await services.favorites();
    if (list === undefined || this.host.stopped) {
      return;
    }
    const keep = new Set<string>();
    const names = favoriteNames(list);
    for (const favorite of list) {
      const deviceId = this.host.deviceIdByHaId.get(favorite.haId);
      const segment = favoriteSegment(favorite.id);
      if (!deviceId || !segment || PROGRAMLESS_TYPES.has(this.host.typeByDeviceId.get(deviceId) ?? "")) {
        continue;
      }
      const base = `${deviceId}.appFavorites.${segment}`;
      keep.add(base);
      this.appFavorites.set(base, favorite);
      const label = cleanLabel(favorite.name);
      const part = tName("partAppFavorite", names.get(favorite.id) ?? segment);
      if (!this.appFavoriteFolders.has(deviceId)) {
        await this.port.extendObject(`${deviceId}.appFavorites`, {
          type: "folder",
          common: { name: tName("appFavorites") },
          native: {},
        });
        this.appFavoriteFolders.add(deviceId);
      }
      // the channel carries what the button starts, so a press after a restart starts it before the list came again
      await this.port.extendObject(base, {
        type: "channel",
        common: { name: label },
        // the options as one text: a merge keeps the rest of a longer stored list, a favourite that lost an option would
        // start with it after a restart
        native: { favoriteId: favorite.id, program: favorite.program, options: JSON.stringify(favorite.options) },
      });
      this.host.channels.writtenChannels.add(base);
      const nameCommon: ioBroker.StateCommon = {
        name: namedInPart(part, tName("appFavoriteName")),
        desc: tName("appFavoriteNameDesc"),
        type: "string",
        role: "text",
        read: true,
        write: false,
      };
      const known = this.host.knownStates.get(`${base}.name`);
      if (known) {
        await this.host.refreshLabel(`${base}.name`, known, nameCommon, "i18n");
      } else {
        await this.host.createState(deviceId, `appFavorites.${segment}`, "name", nameCommon, {}, "i18n");
      }
      await this.port.setStateChanged(`${base}.name`, { val: label, ack: true });
      await this.host.commands.ensureButton(
        deviceId,
        `appFavorites.${segment}`,
        "start",
        namedInPart(part, tName("appFavoriteStart")),
        "i18n",
        undefined,
        tName("appFavoriteStartDesc"),
      );
    }
    const shown = new Set<string>();
    for (const fullId of this.host.knownStates.keys()) {
      const m = /^([^.]+\.appFavorites\.f[0-9a-f]{8})\./.exec(fullId);
      if (m) {
        shown.add(m[1]);
      }
    }
    for (const base of shown) {
      if (!keep.has(base) && !this.host.stopped) {
        await this.port.delObjectRecursive(base);
        this.host.forgetBelow(base);
        this.appFavorites.delete(base);
      }
    }
  }

  /**
   * `<device>.camera.fetchPicture`: the button that reads the newest pictures of an appliance whose own description
   * lists a camera (`camera.ts`). Nothing is created for an appliance without one.
   *
   * @param deviceId the id-safe device path segment
   * @param kind the camera the description lists
   */
  async ensureCamera(deviceId: string, kind: CameraKind | undefined): Promise<void> {
    if (!kind || this.host.stopped) {
      return;
    }
    this.cameraByDeviceId.set(deviceId, kind);
    await this.host.commands.ensureButton(
      deviceId,
      "camera",
      "fetchPicture",
      tName("cameraFetchPicture"),
      "i18n",
      undefined,
      tName("cameraFetchPictureDesc"),
    );
  }

  /**
   * After a snapshot was taken: read the newest pictures, and again after {@link SNAPSHOT_READS_MS} while the
   * account holds none taken since — the picture is uploaded after the command. Never on a cycle.
   *
   * @param deviceId the id-safe device path segment
   * @param haId the appliance id
   * @param since when the snapshot was sent, ms
   * @param round how many reads were made already
   */
  readAfterSnapshot(deviceId: string, haId: string, since: number, round: number): void {
    const delayMs = SNAPSHOT_READS_MS[round];
    if (this.host.stopped || delayMs === undefined || !this.cameraByDeviceId.has(deviceId)) {
      return;
    }
    const armed = this.snapshotTimers.get(deviceId);
    if (armed !== undefined) {
      this.port.clearTimer(armed);
    }
    this.snapshotTimers.set(
      deviceId,
      this.port.setTimer(() => {
        this.snapshotTimers.delete(deviceId);
        void this.host.guarded(async () => {
          const newest = await this.readPictures(deviceId, haId);
          if ((newest ?? 0) < since) {
            this.readAfterSnapshot(deviceId, haId, since, round + 1);
          }
        });
      }, delayMs),
    );
  }

  /**
   * Read the newest picture of each camera of an appliance: a picture newer than the one in the files is loaded,
   * written as `<device>/camera/<camera>.jpg` into the instance's files, and its time goes into
   * `<device>.camera.<camera>PictureTime`. A datapoint exists only once a picture came.
   *
   * @param deviceId the id-safe device path segment
   * @param haId the appliance id
   * @returns the time of the newest picture the account holds; null when the account answered without a picture,
   *   undefined when it did not answer (or a read is already running)
   */
  async readPictures(deviceId: string, haId: string): Promise<number | null | undefined> {
    const services = this.port.services?.();
    const kind = this.cameraByDeviceId.get(deviceId);
    const type = this.host.typeByDeviceId.get(deviceId);
    if (this.host.stopped || !services || !kind || !type || this.picturesReading.has(deviceId)) {
      return undefined;
    }
    this.picturesReading.add(deviceId);
    try {
      const items: MediaItem[] | undefined = await services.pictures(haId, type, kind);
      if (!items || this.host.stopped) {
        return undefined;
      }
      let newest: number | null = null;
      for (const [camera, item] of newestPerCamera(items)) {
        newest = Math.max(newest ?? item.timestamp, item.timestamp);
        const id = `${/^[a-z]/.test(camera) ? camera : `camera${camera}`}PictureTime`;
        const fullId = `${deviceId}.camera.${id}`;
        const shown = this.pictureTimes.get(fullId);
        if ((shown !== undefined && item.timestamp <= shown) || this.host.stopped) {
          continue;
        }
        const bytes = await services.picture(haId, item.identifier);
        if (
          !bytes ||
          this.host.stopped ||
          !(await this.port.writeOwnFile?.(`${deviceId}/camera/${camera}.jpg`, bytes))
        ) {
          continue;
        }
        if (!this.host.knownStates.has(fullId)) {
          await this.host.createState(
            deviceId,
            "camera",
            id,
            {
              name: tName("cameraPictureTime", item.position || camera),
              desc: tName("cameraPictureTimeDesc"),
              type: "number",
              role: "date",
              read: true,
              write: false,
            },
            {},
            "i18n",
          );
        }
        await this.port.setStateChanged(fullId, { val: item.timestamp, ack: true });
        this.pictureTimes.set(fullId, item.timestamp);
      }
      return newest;
    } finally {
      this.picturesReading.delete(deviceId);
    }
  }

  /**
   * Forget what the account services hold for an appliance (removed, or the adapter stops).
   *
   * @param deviceId the id-safe device path segment
   */
  forgetAccountServices(deviceId: string): void {
    const armed = this.smartStartTimers.get(deviceId);
    if (armed !== undefined) {
      this.port.clearTimer(armed);
    }
    this.smartStartTimers.delete(deviceId);
    this.smartStartInput.delete(deviceId);
    this.smartStartAsked.delete(deviceId);
    this.ownSmartStart.delete(deviceId);
    this.host.eventStates.describedAsked.delete(deviceId);
    this.host.eventStates.describedEvents.delete(deviceId);
    this.appFavoriteFolders.delete(deviceId);
    const snapshot = this.snapshotTimers.get(deviceId);
    if (snapshot !== undefined) {
      this.port.clearTimer(snapshot);
    }
    this.snapshotTimers.delete(deviceId);
    this.cameraByDeviceId.delete(deviceId);
    this.picturesReading.delete(deviceId);
    for (const fullId of [...this.pictureTimes.keys()]) {
      if (fullId.startsWith(`${deviceId}.`)) {
        this.pictureTimes.delete(fullId);
      }
    }
    for (const base of [...this.appFavorites.keys()]) {
      if (base.startsWith(`${deviceId}.`)) {
        this.appFavorites.delete(base);
      }
    }
  }

  /**
   * Start a favourite saved in the app: its program with its options, through the same request as the start button —
   * an option the program does not describe is left out, the appliance would refuse the start for it.
   *
   * @param deviceId the id-safe device path segment
   * @param haId the appliance's haId
   * @param rel the button's namespace-relative id
   * @param value the written value — only `true` starts
   * @returns whether Home Connect answered the press
   */
  async startAppFavorite(deviceId: string, haId: string, rel: string, value: ioBroker.StateValue): Promise<boolean> {
    if (value !== true) {
      return false;
    }
    const base = rel.slice(0, -".start".length);
    let favorite: Pick<AppFavorite, "program" | "options"> | undefined = this.appFavorites.get(base);
    if (!favorite) {
      const native = (await this.port.getObject(base))?.native as { program?: unknown; options?: unknown } | undefined;
      let stored: unknown;
      try {
        stored = typeof native?.options === "string" ? JSON.parse(native.options) : undefined;
      } catch {
        stored = undefined;
      }
      if (typeof native?.program === "string" && Array.isArray(stored)) {
        favorite = {
          program: native.program,
          options: stored.filter(
            (o): o is { key: string; value: unknown } => isRecord(o) && typeof o.key === "string" && "value" in o,
          ),
        };
      }
    }
    if (!favorite) {
      this.port.log.debug(`Write to ${rel} ignored (the favourite is not known).`);
      return false;
    }
    const keys = this.host.programOptions.programDefs.get(deviceId)?.[favorite.program]?.keys;
    const described = keys ? new Set(Object.values(keys)) : undefined;
    const options = favorite.options
      .filter(o => described === undefined || described.has(o.key))
      .filter(
        (o): o is { key: string; value: string | number | boolean } =>
          typeof o.value === "string" || typeof o.value === "number" || typeof o.value === "boolean",
      )
      .map(o => ({ key: o.key, value: o.value }));
    const req: WriteRequest = {
      method: "PUT",
      path: `/api/homeappliances/${encodeURIComponent(haId)}/programs/active`,
      body: { key: favorite.program, ...(options.length > 0 ? { options } : {}) },
    };
    const { res } = await this.host.commands.retryWithoutRefused(req, await this.port.apiWrite(req));
    if (res && !res.ok && res.status !== 0) {
      this.port.log.info(`Starting the app favourite ${rel}: Home Connect refused it (${res.error ?? res.status}).`);
    }
    return res !== undefined && res.status !== 0;
  }
}
