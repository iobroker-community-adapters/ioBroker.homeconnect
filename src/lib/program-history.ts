// The decoded program records of an appliance (H-01): the history, the statistics per program and the last run, with the
// program numbers learned from the runs the adapter saw (decisions 40, 43 and 48).

import { type KnownState, joinNames } from "./appliance-model";
import type { AdapterPort } from "./appliance-sync";
import type { Channels } from "./channels";
import { errText } from "./err-text";
import { type I18nKey, tName } from "./i18n";
import type { OwnMoves } from "./own-moves";
import type { ProgramOptions } from "./program-options";
import {
  ERROR_CODES_KEY,
  HISTORY_TIME_KEY,
  HISTORY_UID_KEY,
  PROGRAM_DETAILS_RE,
  type ProgramDetails,
  RUN_DETAIL,
  SESSION_SUMMARY_KEY,
  STORED_PROGRAM_RE,
  type SessionSummary,
  decodeHistoryMinutes,
  decodeHistoryUids,
  decodeProgramDetails,
  decodeProgramList,
  decodeSessionSummary,
  decodeTextList,
} from "./program-records";
import { PROGRAM_UIDS } from "./program-uids";
import { runSegment } from "./run-ordinal";
import { DEFAULT_LABEL_LANGUAGE, programLabels, unknownProgramLabel, valueLabel } from "./value-labels";
import { type TransformedState, expandBshItem, numberRole, shortEnum, shortEnumIn } from "./value-transformer";
import { RUN_ENERGY, RUN_WATER, toShown } from "./value-units";

/** The last decoded program records of one appliance. */
interface DeviceRecords {
  /** Program numbers of the last runs, newest first. */
  uids?: number[];
  /** Running minutes of the last runs, newest first. */
  minutes?: number[];
  /** Lifetime counters per program number. */
  details: Map<number, ProgramDetails>;
  /** The last finished run. */
  summary?: SessionSummary;
}

/** Names of the first history slots (the rest count on with a number). */
const HISTORY_PROGRAM_NAMES: readonly I18nKey[] = ["histProgram1", "histProgram2", "histProgram3", "histProgram4"];

const HISTORY_DURATION_NAMES: readonly I18nKey[] = ["histDuration1", "histDuration2", "histDuration3", "histDuration4"];

const HISTORY_RUN_NAMES: readonly I18nKey[] = ["histRun1", "histRun2", "histRun3", "histRun4"];

/**
 * `BSH.Common.Status.ProgramRunDetail.EndTrigger` by its number — the order of the
 * appliances' own description (device-dumps-2026-09-07, `devices.json`, uid 626).
 */
const END_TRIGGERS = [
  "ProgramFinished",
  "ProgramAbortedByUser",
  "ProgramAbortedByAppliance",
  "ProgramAbortedByApplianceCriticalError",
] as const;

/** How far the program seen running may lie outside a run's reported start and end (clock skew). */
const RUN_PAIRING_TOLERANCE_MS = 60_000;

/** What ProgramHistory needs of the appliance sync. */
export interface ProgramHistoryHost {
  /** Namespace-relative state id → its BSH key + candidate values; also gates object creation. */
  readonly knownStates: Map<string, KnownState>;
  /** device ids with an in-flight data sync — serialises concurrent CONNECTED/re-sync events. */
  readonly syncing: Set<string>;
  /** device id → its appliance type ("WasherDryer", …) — drives the catalog (events, door form, programs). */
  readonly typeByDeviceId: Map<string, string>;
  /** Create/refresh one transformed state and set its value (the per-state half of `applyBshItem`). */
  applyTransformedState(
    deviceId: string,
    bshKey: string | undefined,
    t: TransformedState,
    source: "sync" | "values",
    channelLabel?: ioBroker.StringOrTranslated,
  ): Promise<void>;
  /** The programs of the appliances, their definitions and the options that can be written. */
  readonly programOptions: Pick<ProgramOptions, "seenPrograms">;
  /** The moves of the adapter's own datapoints to their present ids. */
  readonly ownMoves: Pick<OwnMoves, "moveTree">;
  /** The channels of a device tree and the folders of its numbered parts. */
  readonly channels: Pick<Channels, "writtenChannels">;
}

/** The decoded program records: history, statistics, last run. */
export class ProgramHistory {
  /**
   * device id → the appliance's program number → the full program key. The
   * numbers belong to the appliance family and series (cotton is 28673 on a washer,
   * 31495 on some washer-dryers), so they are learned per appliance and kept in the device
   * object's `native.programUids`.
   */
  readonly programUids = new Map<string, Record<string, string>>();
  /** device id → the program seen running, and since when (epoch ms) — what a run summary is paired with. */
  readonly runningProgram = new Map<string, { key: string; since: number }>();
  /** device id → the last decoded program records, drawn again when a program number is learned. */
  readonly records = new Map<string, DeviceRecords>();
  /** `deviceId|key` of every record that arrived in a shape the adapter cannot read — reported once a run. */
  readonly unreadableRecords = new Set<string>();
  /** device ids whose `statistics` folder was written this run — once, not per record. */
  private readonly statisticsFolders = new Set<string>();
  /** Appliances whose `history` folder was written in this run. */
  private readonly historyFolders = new Set<string>();
  /** The appliances whose history is drawn once the stream message at hand is applied (drawHistorySoon). */
  private readonly historyDrawPending = new Set<string>();

  /**
   * @param port what it uses of the injected adapter capabilities
   * @param host what it uses of the appliance sync
   */
  constructor(
    private readonly port: Pick<AdapterPort, "extendObject" | "language" | "log">,
    private readonly host: ProgramHistoryHost,
  ) {}

  // ─── encoded program records → readable datapoints (decision 40) ───────────

  /**
   * Remember the program that is running — the anchor a run summary is paired
   * with to learn the appliance's number for it. "" (idle) keeps the last one:
   * the summary of a run arrives when the run is over.
   *
   * @param deviceId the id-safe device path segment
   * @param value the full program key of the active program, "" when idle
   */
  noteRunningProgram(deviceId: string, value: string): void {
    if (value.length === 0 || this.runningProgram.get(deviceId)?.key === value) {
      return;
    }
    this.runningProgram.set(deviceId, { key: value, since: Date.now() });
  }

  /**
   * The decoded records of one appliance.
   *
   * @param deviceId the id-safe device path segment
   * @returns its record store
   */
  private recordsOf(deviceId: string): DeviceRecords {
    let rec = this.records.get(deviceId);
    if (!rec) {
      rec = { details: new Map() };
      this.records.set(deviceId, rec);
    }
    return rec;
  }

  /**
   * Decode one encoded record and draw the readable datapoints it feeds. A value
   * of a shape the decoder does not know writes nothing — never the raw text —
   * and is reported once a run, so the format can be added.
   *
   * @param deviceId the id-safe device path segment
   * @param key the record's BSH key
   * @param value the raw value
   */
  async applyProgramRecord(deviceId: string, key: string, value: unknown): Promise<void> {
    if (value === undefined || value === null) {
      return;
    }
    const rec = this.recordsOf(deviceId);
    if (key === HISTORY_UID_KEY) {
      const uids = decodeHistoryUids(value);
      if (!uids) {
        return this.reportUnreadable(deviceId, key, value);
      }
      rec.uids = uids;
      // Inside a device pass the program list is read AFTER the status: the pass
      // draws the history once it is complete (drawHistory) — drawing here as
      // well cost every first start one extra object write per datapoint.
      if (!this.host.syncing.has(deviceId)) {
        await this.drawHistorySoon(deviceId);
      }
    } else if (key === HISTORY_TIME_KEY) {
      const minutes = decodeHistoryMinutes(value);
      if (!minutes) {
        return this.reportUnreadable(deviceId, key, value);
      }
      rec.minutes = minutes;
      // The minutes decide which runs are finished (finishedRuns), so the programs are drawn again with them.
      if (!this.host.syncing.has(deviceId)) {
        await this.drawHistorySoon(deviceId);
      }
    } else if (PROGRAM_DETAILS_RE.test(key)) {
      const details = decodeProgramDetails(value);
      if (!details) {
        return this.reportUnreadable(deviceId, key, value);
      }
      rec.details.set(details.uid, details);
      await this.drawStatistics(deviceId, details);
    } else if (key === SESSION_SUMMARY_KEY) {
      const summary = decodeSessionSummary(value);
      if (!summary) {
        return this.reportUnreadable(deviceId, key, value);
      }
      rec.summary = summary;
      await this.learnProgramUid(deviceId, summary);
      if (!this.host.syncing.has(deviceId)) {
        await this.drawHistorySoon(deviceId);
      }
    } else if (STORED_PROGRAM_RE.test(key)) {
      const program = decodeProgramList(value)?.[0];
      if (program === undefined) {
        return this.reportUnreadable(deviceId, key, value);
      }
      const [own] = expandBshItem({ key, value: undefined }, false);
      const { channel, id } = own;
      // Nobody chooses here: the list names the stored program, not every program of the appliance.
      const shown =
        typeof program === "number" ? this.programValue(deviceId, program) : this.programKeyValue(deviceId, program);
      await this.applyRecordState(
        deviceId,
        channel,
        id,
        { ...own.common, states: { [shown]: this.programLabel(deviceId, program) } },
        shown,
        undefined,
        key,
      );
    } else if (key === ERROR_CODES_KEY) {
      const codes = decodeTextList(value);
      if (codes === undefined) {
        return this.reportUnreadable(deviceId, key, value);
      }
      await this.applyRecordState(
        deviceId,
        "status",
        "errorCodes",
        { name: tName("stErrorCodes"), desc: tName("errorCodesDesc"), type: "string", role: "text" },
        codes,
      );
      // What a script reacts to is whether there IS a fault — its own datapoint,
      // never something to parse out of the code text.
      await this.applyRecordState(
        deviceId,
        "status",
        "faultActive",
        { name: tName("stFaultActive"), desc: tName("faultActiveDesc"), type: "boolean", role: "indicator.error" },
        codes.length > 0,
      );
    }
  }

  /**
   * One line, once a run and record, for a value the adapter cannot read — the
   * datapoint stays away rather than showing the raw text.
   *
   * @param deviceId the id-safe device path segment
   * @param key the record's BSH key
   * @param value the raw value
   */
  private reportUnreadable(deviceId: string, key: string, value: unknown): void {
    const family = PROGRAM_DETAILS_RE.test(key) ? "LaundryCare.Common.Status.Program.Details.*" : key;
    if (this.unreadableRecords.has(`${deviceId}|${family}`)) {
      return;
    }
    this.unreadableRecords.add(`${deviceId}|${family}`);
    const shown = typeof value === "string" ? value.slice(0, 200) : JSON.stringify(value);
    this.port.log.info(
      `${deviceId}: ${key} came in a form the adapter cannot read yet, so it is not shown: ${shown} — please report it at https://github.com/iobroker-community-adapters/ioBroker.homeconnect/issues`,
    );
  }

  /**
   * Create/refresh one datapoint the adapter derives itself (no BSH key of its
   * own — a decoded record must never look like a mapped key to the start-up
   * repairs) and set its value.
   *
   * @param deviceId the id-safe device path segment
   * @param channel the channel path (may be nested: `statistics.cotton`)
   * @param id the within-channel id
   * @param shape the name, desc, type, role and optional unit / list
   * @param value the value to set
   * @param channelLabel the channel's name, when it is not one of the fixed channels
   * @param bshKey the key, when the value has a place of its own by it (a favourite's program)
   */
  private async applyRecordState(
    deviceId: string,
    channel: string,
    id: string,
    shape: Pick<ioBroker.StateCommon, "name" | "desc" | "type" | "role" | "unit" | "states">,
    value: ioBroker.StateValue,
    channelLabel?: ioBroker.StringOrTranslated,
    bshKey?: string,
  ): Promise<void> {
    const common: ioBroker.StateCommon = { read: true, write: false, ...shape };
    for (const k of ["unit", "states", "desc"] as const) {
      if (common[k] === undefined) {
        delete common[k];
      }
    }
    await this.host.applyTransformedState(
      deviceId,
      bshKey,
      { channel, id, common, nameSource: "i18n", value },
      "sync",
      channelLabel,
    );
  }

  /**
   * Every program this appliance can be named with: the cloud's offer, the
   * programs it ran, and the ones learned from its program numbers.
   *
   * @param deviceId the id-safe device path segment
   * @returns the full program keys
   */
  private knownPrograms(deviceId: string): string[] {
    const offered = this.host.knownStates.get(`${deviceId}.programs.selectedProgram`)?.bshValues ?? [];
    return [
      ...new Set([
        ...offered,
        ...this.host.programOptions.seenPrograms(deviceId),
        ...Object.values(this.programUids.get(deviceId) ?? {}),
      ]),
    ];
  }

  /**
   * The value a program number stands for in a datapoint: the program's short
   * value once the number is learned, `program<number>` until then.
   *
   * @param deviceId the id-safe device path segment
   * @param uid the appliance's program number
   * @returns the short value
   */
  private programValue(deviceId: string, uid: number): string {
    const key = this.programKeyFor(deviceId, uid);
    return key ? this.programKeyValue(deviceId, key) : `program${uid}`;
  }

  /**
   * How a program an appliance names by its number or its full key reads in the system language.
   *
   * @param deviceId the id-safe device path segment
   * @param program the appliance's program number, or the full program key
   * @returns the program's name, "Program <number>" while the number is unknown
   */
  programLabel(deviceId: string, program: number | string): string {
    const lang = this.port.language ?? DEFAULT_LABEL_LANGUAGE;
    const key = typeof program === "number" ? this.programKeyFor(deviceId, program) : program;
    return key === undefined ? unknownProgramLabel(Number(program), lang) : valueLabel(key, lang);
  }

  /**
   * The value a full program key stands for in a datapoint: its short value within everything this appliance can be
   * named with.
   *
   * @param deviceId the id-safe device path segment
   * @param key the full program key
   * @returns the short value
   */
  private programKeyValue(deviceId: string, key: string): string {
    const all = this.knownPrograms(deviceId);
    return shortEnumIn(key, all.includes(key) ? all : [...all, key]);
  }

  /**
   * The program an appliance number stands for: the one learned on this appliance,
   * else the one the appliances' own descriptions give for its type (program-uids.ts).
   * A described program the cloud also names for this appliance by the same last
   * segment IS that program — the cloud's key is taken, so the value matches the
   * program lists ("…WasherDryer.Program.Cotton.Cotton.Cotton" is reported as
   * "…WasherDryer.Program.Cotton").
   *
   * @param deviceId the id-safe device path segment
   * @param uid the appliance's program number
   * @returns the full program key, or undefined while the number is unknown
   */
  programKeyFor(deviceId: string, uid: number): string | undefined {
    const learned = this.programUids.get(deviceId)?.[String(uid)];
    if (learned) {
      return learned;
    }
    const described = PROGRAM_UIDS[this.host.typeByDeviceId.get(deviceId) ?? ""]?.[uid];
    if (!described) {
      return undefined;
    }
    const same = this.knownPrograms(deviceId).filter(k => shortEnum(k) === shortEnum(described));
    return same.length === 1 ? same[0] : described;
  }

  /**
   * The selection list of a datapoint that names a program by its number.
   *
   * @param deviceId the id-safe device path segment
   * @param uids the numbers the datapoints show right now
   * @returns short value → label, in the system language
   */
  private programStates(deviceId: string, uids: readonly number[]): Record<string, string> {
    const lang = this.port.language ?? DEFAULT_LABEL_LANGUAGE;
    const all = this.knownPrograms(deviceId);
    const states: Record<string, string> = {};
    for (const key of all) {
      states[shortEnumIn(key, all)] = valueLabel(key, lang);
    }
    for (const uid of uids) {
      states[this.programValue(deviceId, uid)] ??= this.programLabel(deviceId, uid);
    }
    return states;
  }

  /**
   * The `history` folder of an appliance, written once per run — each run below it is a channel of its own.
   *
   * @param deviceId the id-safe device path segment
   */
  async ensureHistoryFolder(deviceId: string): Promise<void> {
    if (this.historyFolders.has(deviceId)) {
      return;
    }
    await this.port.extendObject(`${deviceId}.history`, {
      type: "folder",
      common: { name: tName("channelHistory") },
      native: {},
    });
    this.historyFolders.add(deviceId);
  }

  /**
   * The channel of the n-th run counted back from the newest, and its name (decision 48).
   *
   * @param n 1 for the newest run
   * @returns the channel path below the device and its label
   */
  historyRun(n: number): { channel: string; label: ioBroker.StringOrTranslated } {
    return {
      channel: `history.${runSegment(n)}`,
      label: n <= HISTORY_RUN_NAMES.length ? tName(HISTORY_RUN_NAMES[n - 1]) : tName("histRunN", n),
    };
  }

  /**
   * `history.<run>.program` — the programs of the last runs, newest first (`latest`, `previous`, …).
   *
   * @param deviceId the id-safe device path segment
   */
  private async drawHistoryPrograms(deviceId: string): Promise<void> {
    const { uids } = this.finishedRuns(deviceId);
    if (uids.length === 0) {
      return;
    }
    await this.ensureHistoryFolder(deviceId);
    // The newest run's program is the same from the list and from a summary that speaks for that run (summaryIsLatest),
    // with the same object — only its duration differs (drawHistoryDurations).
    const states = this.historyStates(deviceId);
    for (const [i, uid] of uids.entries()) {
      const n = i + 1;
      const run = this.historyRun(n);
      await this.applyRecordState(
        deviceId,
        run.channel,
        "program",
        {
          name: n <= HISTORY_PROGRAM_NAMES.length ? tName(HISTORY_PROGRAM_NAMES[i]) : tName("histProgramN", n),
          desc: tName("histProgramDesc"),
          type: "string",
          role: "text",
          states,
        },
        this.programValue(deviceId, uid),
        run.label,
      );
    }
  }

  /**
   * Draw the history: the programs and durations of the last runs and the newest run's summary. Program list,
   * minutes and summary come in one after the other, and each decides what the others show (finishedRuns,
   * summaryIsLatest) — whichever comes, the whole history is drawn again.
   *
   * @param deviceId the id-safe device path segment
   */
  async drawHistory(deviceId: string): Promise<void> {
    if (!this.records.has(deviceId)) {
      return;
    }
    await this.drawHistoryPrograms(deviceId);
    await this.drawHistoryDurations(deviceId);
    await this.drawLastRun(deviceId);
  }

  /**
   * Draw the history once the stream message at hand is applied. The items of one message are applied side by side,
   * each up to its first wait before the next one starts (handleStreamEvent): a run's start brings both lists in one
   * message, and drawn after the first of them, the older runs would show the new program list beside the old
   * minutes. Waiting one turn lets every record of the message in first; the draws it asks for become one.
   *
   * @param deviceId the id-safe device path segment
   */
  private async drawHistorySoon(deviceId: string): Promise<void> {
    if (this.historyDrawPending.has(deviceId)) {
      return;
    }
    this.historyDrawPending.add(deviceId);
    try {
      await Promise.resolve();
    } finally {
      this.historyDrawPending.delete(deviceId);
    }
    await this.drawHistory(deviceId);
  }

  /**
   * The runs of the history list that are finished, newest first. Home Connect lists a run from its start on, with
   * 0 minutes until it ends (measured 2026-12-17 on a washer-dryer) — that run is the present (`run`, H-07), not
   * the history, and its summary does not exist yet. The two lists come in one after the other: until both name the
   * new run, a run may show for a moment under the wrong place; once both are in, each run is in its place.
   *
   * @param deviceId the id-safe device path segment
   * @returns the program numbers and minutes of the finished runs
   */
  private finishedRuns(deviceId: string): { uids: number[]; minutes: number[] } {
    const rec = this.records.get(deviceId);
    const uids = rec?.uids ?? [];
    const minutes = rec?.minutes ?? [];
    const running = minutes[0] === 0 ? 1 : 0;
    return { uids: uids.slice(running), minutes: minutes.slice(running) };
  }

  /**
   * `history.<run>.duration` — how long the last runs took, newest first.
   *
   * @param deviceId the id-safe device path segment
   */
  private async drawHistoryDurations(deviceId: string): Promise<void> {
    const minutesList = this.finishedRuns(deviceId).minutes;
    if (minutesList.length === 0) {
      return;
    }
    await this.ensureHistoryFolder(deviceId);
    const summaryDraws = this.summaryIsLatest(deviceId);
    for (const [i, minutes] of minutesList.entries()) {
      const n = i + 1;
      if (n === 1 && summaryDraws) {
        continue; // the run summary draws the newest run's duration, in seconds (drawLastRun)
      }
      const run = this.historyRun(n);
      await this.applyRecordState(
        deviceId,
        run.channel,
        "duration",
        {
          name: n <= HISTORY_DURATION_NAMES.length ? tName(HISTORY_DURATION_NAMES[i]) : tName("histDurationN", n),
          desc: tName("histDurationDesc"),
          type: "number",
          role: numberRole("min", false),
          unit: "min",
        },
        minutes,
        run.label,
      );
    }
  }

  /**
   * The id segment of a program's statistics channel: the last segment of the
   * program's key, `program<number>` while the number is unknown. Never the
   * list-unique short value: that one depends on the program list at hand (two
   * programs ending in "Cotton" make it two segments), and a channel id must not
   * change with it — on an upgrade the list is known before the status is read,
   * on a fresh start after, and the same statistics landed under two ids.
   * Two programs of one appliance ending alike keep apart by their number.
   *
   * @param deviceId the id-safe device path segment
   * @param uid the appliance's program number
   * @returns the channel segment
   */
  statisticsSegment(deviceId: string, uid: number): string {
    const key = this.programKeyFor(deviceId, uid);
    if (!key) {
      return `program${uid}`;
    }
    const tail = shortEnum(key);
    const others = [...(this.records.get(deviceId)?.details.keys() ?? [])].filter(u => u !== uid);
    const clash = others.some(u => {
      const k = this.programKeyFor(deviceId, u);
      return k !== undefined && shortEnum(k) === tail && u < uid;
    });
    return clash ? `${tail}${uid}` : tail;
  }

  /**
   * `statistics.<program>.completed/started/runtime` — one program's lifetime counters.
   *
   * @param deviceId the id-safe device path segment
   * @param d the decoded counters
   */
  private async drawStatistics(deviceId: string, d: ProgramDetails): Promise<void> {
    const key = this.programKeyFor(deviceId, d.uid);
    const channel = `statistics.${this.statisticsSegment(deviceId, d.uid)}`;
    const label = key ? programLabels(key) : tName("unknownProgram", d.uid);
    if (!this.statisticsFolders.has(deviceId)) {
      await this.port.extendObject(`${deviceId}.statistics`, {
        type: "folder",
        common: { name: tName("channelStatistics") },
        native: {},
      });
      this.statisticsFolders.add(deviceId);
    }
    const counters: Array<[string, I18nKey, I18nKey, number, string | undefined]> = [
      ["completed", "statCompleted", "statCompletedDesc", d.completed, undefined],
      ["started", "statStarted", "statStartedDesc", d.started, undefined],
      ["runtime", "statRuntime", "statRuntimeDesc", Math.round(d.seconds / 360) / 10, "h"],
    ];
    for (const [id, name, desc, value, unit] of counters) {
      // The name carries the program: every program has the same three counters,
      // and two datapoints of one appliance never share a name.
      await this.applyRecordState(
        deviceId,
        channel,
        id,
        {
          name: joinNames(label, tName(name)),
          desc: tName(desc),
          type: "number",
          role: numberRole(unit, false),
          ...(unit ? { unit } : {}),
        },
        value,
        label,
      );
    }
  }

  /**
   * Whether the run summary speaks for the newest run of the history: always without a history list (a dishwasher
   * sends only the summary), else when it names the program the list has newest. Summary and list come in one after
   * the other at the end of a run; until both name the same run, each keeps to its own datapoints.
   *
   * @param deviceId the id-safe device path segment
   * @returns whether the summary draws `history.latest`
   */
  private summaryIsLatest(deviceId: string): boolean {
    const rec = this.records.get(deviceId);
    if (!rec?.summary) {
      return false;
    }
    const { uids } = this.finishedRuns(deviceId);
    return uids.length === 0 || uids[0] === rec.summary.programUid;
  }

  /**
   * The program list of the history datapoints: every program the list and the summary name, so the program and
   * duration of the newest run keep the same object whichever of the two drew them last.
   *
   * @param deviceId the id-safe device path segment
   * @returns the value labels
   */
  private historyStates(deviceId: string): Record<string, string> {
    const rec = this.records.get(deviceId);
    const uids = [...(rec?.uids ?? [])];
    if (rec?.summary && !uids.includes(rec.summary.programUid)) {
      uids.push(rec.summary.programUid);
    }
    return this.programStates(deviceId, uids);
  }

  /**
   * `history.latest.*` — the last finished run from the appliance's run summary (krobi 2026-10-20: the last run is
   * part of the history): program, start, end, duration and, where the appliance reports them, its consumption and
   * how it ended. The summary measures the duration in seconds, so it draws program and duration of the newest run;
   * the history list draws them only while no summary speaks for that run.
   *
   * @param deviceId the id-safe device path segment
   */
  private async drawLastRun(deviceId: string): Promise<void> {
    const s = this.records.get(deviceId)?.summary;
    if (!s || !this.summaryIsLatest(deviceId)) {
      return;
    }
    await this.ensureHistoryFolder(deviceId);
    const run = this.historyRun(1);
    await this.applyRecordState(
      deviceId,
      run.channel,
      "program",
      {
        name: tName(HISTORY_PROGRAM_NAMES[0]),
        desc: tName("histProgramDesc"),
        type: "string",
        role: "text",
        states: this.historyStates(deviceId),
      },
      this.programValue(deviceId, s.programUid),
      run.label,
    );
    await this.applyRecordState(
      deviceId,
      run.channel,
      "start",
      { name: tName("lrStart"), desc: tName("lrStartDesc"), type: "number", role: "date.start" },
      s.start,
      run.label,
    );
    await this.applyRecordState(
      deviceId,
      run.channel,
      "end",
      { name: tName("lrEnd"), desc: tName("lrEndDesc"), type: "number", role: "date.end" },
      s.end,
      run.label,
    );
    await this.applyRecordState(
      deviceId,
      run.channel,
      "duration",
      {
        name: tName(HISTORY_DURATION_NAMES[0]),
        desc: tName("histDurationDesc"),
        type: "number",
        role: numberRole("min", false),
        unit: "min",
      },
      Math.round((s.end - s.start) / 60_000),
      run.label,
    );
    // The run's own figures, where the appliance reports them (laundry appliances).
    const figures: Array<[string, number, I18nKey, I18nKey, string, string, (v: number) => number]> = [
      ["water", RUN_DETAIL.waterMl, "lrWater", "lrWaterDesc", "l", "value", v => toShown(v, RUN_WATER)],
      [
        "energy",
        RUN_DETAIL.energyWh,
        "lrEnergy",
        "lrEnergyDesc",
        "kWh",
        "value.energy.consumed",
        v => toShown(v, RUN_ENERGY),
      ],
      ["detergent", RUN_DETAIL.detergentMl, "lrDetergent", "lrDetergentDesc", "ml", "value", v => v],
      ["softener", RUN_DETAIL.softenerMl, "lrSoftener", "lrSoftenerDesc", "ml", "value", v => v],
    ];
    for (const [id, uid, name, desc, unit, role, scale] of figures) {
      const v = s.details[uid];
      if (v !== undefined) {
        await this.applyRecordState(
          deviceId,
          run.channel,
          id,
          { name: tName(name), desc: tName(desc), type: "number", role, unit },
          scale(v),
          run.label,
        );
      }
    }
    const trigger = s.details[RUN_DETAIL.endTrigger];
    const triggerNames = END_TRIGGERS;
    if (trigger !== undefined && triggerNames[trigger] !== undefined) {
      const lang = this.port.language ?? DEFAULT_LABEL_LANGUAGE;
      await this.applyRecordState(
        deviceId,
        run.channel,
        "endTrigger",
        {
          name: tName("lrEndTrigger"),
          desc: tName("lrEndTriggerDesc"),
          type: "string",
          role: "text",
          states: Object.fromEntries(triggerNames.map(n => [n.toLowerCase(), valueLabel(n, lang)])),
        },
        triggerNames[trigger].toLowerCase(),
      );
    }
  }

  /**
   * Learn which program an appliance number stands for: a run summary names the
   * number of the run that just ended, and the program seen RUNNING inside that
   * run's start and end is that program. Only that pairing counts — a summary read
   * again later (every reconnect reads it) while another program runs must not
   * teach anything, and a number keeps the program it was learned with.
   *
   * @param deviceId the id-safe device path segment
   * @param s the decoded summary
   */
  private async learnProgramUid(deviceId: string, s: SessionSummary): Promise<void> {
    const running = this.runningProgram.get(deviceId);
    if (
      !running ||
      running.since < s.start - RUN_PAIRING_TOLERANCE_MS ||
      running.since > s.end + RUN_PAIRING_TOLERANCE_MS
    ) {
      return;
    }
    const learned = { ...(this.programUids.get(deviceId) ?? {}) };
    const uid = String(s.programUid);
    if (learned[uid] !== undefined) {
      if (learned[uid] !== running.key) {
        this.port.log.debug(
          `${deviceId}: program number ${uid} ran as ${running.key}, but is known as ${learned[uid]} — kept`,
        );
      }
      return;
    }
    if (Object.values(learned).includes(running.key)) {
      this.port.log.debug(`${deviceId}: ${running.key} already has a program number — ${uid} not taken`);
      return;
    }
    // Where its statistics stand until now: `program<number>`, or the name the
    // appliances' descriptions gave — the move below starts from there.
    const before = this.statisticsSegment(deviceId, s.programUid);
    learned[uid] = running.key;
    this.programUids.set(deviceId, learned);
    try {
      await this.port.extendObject(deviceId, { native: { programUids: learned } });
    } catch (e) {
      this.port.log.debug(`storing the program numbers of ${deviceId} failed: ${errText(e)}`);
    }
    this.port.log.debug(`${deviceId}: program number ${uid} is ${running.key}`);
    await this.moveStatistics(deviceId, s.programUid, before);
    await this.drawHistoryPrograms(deviceId);
  }

  /**
   * A program number just got its program: its statistics channel moves from
   * where it stood (`program<number>`, or a described name the appliance reports
   * differently) to the program's name with all that hangs on it, and is drawn again.
   *
   * @param deviceId the id-safe device path segment
   * @param uid the appliance's program number
   * @param before the channel segment the statistics stood under until now
   */
  async moveStatistics(deviceId: string, uid: number, before: string): Promise<void> {
    const from = `${deviceId}.statistics.${before}`;
    const to = `${deviceId}.statistics.${this.statisticsSegment(deviceId, uid)}`;
    const details = this.records.get(deviceId)?.details.get(uid);
    const moving = [...this.host.knownStates.keys()].some(id => id.startsWith(`${from}.`));
    if (moving && from !== to) {
      // Drawing below writes the moved ones once more, by MERGE: what the user attached stays, the names become the
      // program's.
      if (await this.host.ownMoves.moveTree(from, to, true)) {
        for (const id of [...this.host.knownStates.keys()].filter(k => k.startsWith(`${from}.`))) {
          this.host.knownStates.delete(id);
        }
      }
    }
    if (details) {
      await this.drawStatistics(deviceId, details);
    }
  }

  /**
   * Forget the once-per-run write marks below a deleted tree: a tree built again
   * in the same run (an appliance paired again, a moved tree) needs its channels
   * and statistics folder written again.
   *
   * @param rel the namespace-relative root that was deleted
   */
  forgetWritten(rel: string): void {
    for (const path of [...this.host.channels.writtenChannels]) {
      if (path === rel || path.startsWith(`${rel}.`)) {
        this.host.channels.writtenChannels.delete(path);
      }
    }
    for (const deviceId of [...this.historyFolders]) {
      const folder = `${deviceId}.history`;
      if (folder === rel || folder.startsWith(`${rel}.`)) {
        this.historyFolders.delete(deviceId);
      }
    }
    for (const deviceId of [...this.statisticsFolders]) {
      const folder = `${deviceId}.statistics`;
      if (folder === rel || folder.startsWith(`${rel}.`)) {
        this.statisticsFolders.delete(deviceId);
      }
    }
  }
}
