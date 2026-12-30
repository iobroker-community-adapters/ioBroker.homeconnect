// The programs an appliance offers and their options: the selected and the running program, the definition of every
// program (read once, cached in the device object) and the gate that says which options can be written (decisions 7, 21
// and 31).

import type { AccountDatapoints } from "./account-datapoints";
import { OWN_SMART_START_KEY } from "./account-services";
import {
  ACTIVE_PROGRAM_KEY,
  type BshNative,
  type KnownState,
  SELECTED_PROGRAM_KEY,
  appliancePath,
  metaSignature,
  parseAppliancePath,
} from "./appliance-model";
import type { AdapterPort } from "./appliance-sync";
import { resolveEnum } from "./command-dispatch";
import { PROGRAMLESS_TYPES } from "./device-catalog";
import type { DeviceCommands } from "./device-commands";
import { isDeviceInternalKey } from "./device-internal";
import { errText } from "./err-text";
import { tName } from "./i18n";
import type { NotReady } from "./not-ready";
import { isRecord } from "./pure-helpers";
import { PROGRAM_UNDER_WAY } from "./run-state";
import { isRunValueKey } from "./run-values";
import { DEFAULT_LABEL_LANGUAGE, ownValueLabel, valueLabel } from "./value-labels";
import {
  type BshOptionDefinition,
  type NameSource,
  type TransformedState,
  parseConstraints,
  shortEnum,
  shortEnumIn,
  transformOptionDefinition,
} from "./value-transformer";

/**
 * One cached program definition: the option state ids it declares, plus the
 * adapter generation that fetched it. An entry from an older generation is
 * fetched once more, because the objects it created back then miss what the
 * current version puts on them (the cloud's localized option name).
 */
export interface ProgramDef {
  /** The option state ids the definition declares. */
  ids: string[];
  /**
   * Option state id → the BSH key THIS program uses for it. Two appliance
   * families can name the same option differently (`LaundryCare.Dryer.Option.
   * DryingTarget` / `LaundryCare.WasherDryer.Option.DryingTarget`), and both land
   * on one state id; a write must go out with the key of the selected program.
   */
  keys?: Record<string, string>;
  /** The generation it was read in (see {@link PROGRAM_DEF_GENERATION}). */
  v: number;
  /**
   * Read while the appliance was switched off (operation state Inactive). A washer-dryer that is off
   * describes every program with a single option (FinishInRelative, measured 2026-12-15) — such a
   * definition is read once more as soon as the appliance is on, then it counts like any other. Always written
   * as true or false: the device object is merged, a left-out field would keep an old `true` for good.
   */
  off?: boolean;
  /**
   * Read while this program was the selected one. A washer-dryer answers the definition of ANY program with the
   * options of the selected one (measured 2026-12-16 on both accesses: with Eco 40-60 selected every program lacked
   * the temperature, with Cotton selected every program had it), so only a definition read while its program is
   * selected tells what that program lets be set — the selected program's is read once more when it is not. An
   * entry of an older version carries no field and counts as not read while selected; no generation raise, which
   * would rebuild the option lists from the selected program alone. Always written as true or false (see `off`).
   */
  sel?: boolean;
  /**
   * Whether the definition names the Smart Start option: the appliance plans its start itself (decision 51). It is a
   * run value and leaves no datapoint, so after a restart only this says so. An entry without the field does not
   * know it; the selected program's is then read once more, as for `sel`. Always written as true or false (see `off`).
   */
  ownStart?: boolean;
}

/**
 * How long a definition read that was REFUSED for good (a 4xx that is no
 * appliance state) waits before it is asked again. Such a definition otherwise
 * cost one request on every reconnect, with no end.
 */
const FAILED_DEF_RETRY_MS = 6 * 60 * 60_000;

/**
 * The current definition-cache generation — raise it when option objects or the
 * cache gain a field. 3: the per-program option keys (`keys`). 4: the option
 * value labels from the own table in the system language (decision 41) — an
 * option object is written only when its program's definition loads, so without
 * the raise an existing installation kept its old labels for good. An option
 * object carries the generation that built its list (`native.defGeneration`):
 * the first definition of a newer generation rebuilds the list from scratch, the
 * following ones add to it — a list only ever grew before, so no update could
 * take a value out that no program offers. 5: options in the shown unit and on/off
 * options as switches (decision 47) — without the raise the union kept bounds in
 * seconds next to bounds in minutes (max(86400, 1440)). 6: a program lists only the
 * options it lets be set, and an option is writable when any program lets it be
 * set — before, the last definition read decided, and a program that only reports
 * an option put it into its write gate and start values. 7: a definition read while the appliance
 * was off is marked and read again once it is on — the generation-6 entries do not say how they were read,
 * and one read while off kept a washer-dryer's options at one for good (measured 2026-12-15).
 */
const PROGRAM_DEF_GENERATION = 7;

/** What ProgramOptions needs of the appliance sync. */
export interface ProgramOptionsHost {
  /** device id → haId, for routing writes back to the appliance. */
  readonly haIdByDeviceId: Map<string, string>;
  /** Namespace-relative state id → its BSH key + candidate values; also gates object creation. */
  readonly knownStates: Map<string, KnownState>;
  /** device id → its appliance type ("WasherDryer", …) — drives the catalog (events, door form, programs). */
  readonly typeByDeviceId: Map<string, string>;
  /** Each appliance's operation state as last noted (short value, lower case) — a start value goes by it. */
  readonly operationStateByDeviceId: Map<string, string>;
  /** Set by `stop`: the adapter is shutting down. */
  readonly stopped: boolean;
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
  /**
   * Transform one raw BSH item and write it under the device's speaking tree (usually one state; a door status or the
   * operation state expand to several).
   */
  applyBshItem(deviceId: string, raw: Record<string, unknown>, source: "sync" | "values"): Promise<void>;
  /**
   * Refresh a state object whose owned metadata changed — by MERGING, never by deleting and re-creating it (the shelly
   * adapter's model, krobi 2026-09-02: "we follow the Shelly adapter").
   */
  refreshStateObject(
    fullId: string,
    common: ioBroker.StateCommon,
    native: BshNative,
    known: KnownState,
    nameSource: NameSource,
    defined: boolean,
  ): Promise<boolean>;
  /** What the services of the Home Connect account feed: start-time recommendation, app favourites, camera. */
  readonly accountDatapoints: Pick<AccountDatapoints, "noteOwnSmartStart" | "ownSmartStart">;
  /** The re-reads of an appliance that answered "not ready". */
  readonly initializing: Pick<NotReady, "notReady">;
  /** The way of a user's write to Home Connect, and the buttons. */
  readonly commands: Pick<DeviceCommands, "ensureButton" | "startWishes">;
}

/** The programs of the appliances, their definitions and the options that can be written. */
export class ProgramOptions {
  /** device id → the option ids from the selected program's definition (writable, sent on start). */
  readonly optionKeys = new Map<string, Set<string>>();
  /**
   * device id → program key → its cached definition (option ids, per-program keys,
   * generation). The definition cache: each program definition is fetched once per
   * cache generation, then remembered here and persisted in the
   * device object's native (an internal attribute, not a datapoint) — so a program
   * change or re-sync costs no definition request at all, which keeps the daily
   * request budget untouched and sidesteps the "wrong operation state" refusal
   * while a program runs.
   */
  readonly programDefs = new Map<string, Record<string, ProgramDef>>();
  /**
   * haId → program keys Home Connect refuses to describe (`UnsupportedProgram`):
   * programs chosen at the appliance that the API does not offer. Remembered for
   * this run only — every turn of the dial to one of them cost a definition
   * request (measured live 2026-09-16 → 2026-09-22), and a firmware update may
   * make one supported, so a restart asks once more.
   */
  readonly unsupportedPrograms = new Map<string, Set<string>>();
  /** Request paths the transport just reported as refused for good (a 4xx that is no appliance state). */
  readonly refusedPaths = new Set<string>();
  /**
   * `deviceId|definition key` → epoch-ms a definition read was REFUSED for good.
   * Without it such a definition cost one request on every CONNECTED, with no
   * end. A transient failure (5xx, network, rate limit) is not booked: it is
   * asked again next time, or a short outage would leave a program's options
   * unwritable for hours.
   */
  readonly failedDefs = new Map<string, number>();
  /**
   * device id → the full program key the write gate is currently armed for. The
   * gate itself only holds option ids, which cannot say WHICH program they came
   * from — so a selection arriving over the stream had no way to notice that the
   * gate belongs to a different program. Keeping the key here makes
   * {@link activateProgramOptions} idempotent (a repeated NOTIFY with the same
   * program costs nothing) and lets a genuine change re-arm it.
   */
  readonly armedProgramByDeviceId = new Map<string, string>();
  /** `deviceId|program key` of every definition read on its way — two paths (a pass, a switch-on) never ask twice. */
  private readonly defsFetching = new Set<string>();

  /**
   * @param port what it uses of the injected adapter capabilities
   * @param host what it uses of the appliance sync
   */
  constructor(
    private readonly port: Pick<
      AdapterPort,
      "apiGet" | "errorBudgetLeft" | "extendObject" | "getObject" | "getState" | "language" | "log" | "setStateChanged"
    >,
    private readonly host: ProgramOptionsHost,
  ) {}

  /**
   * Whether a definition read may go out: not while its last failure is younger
   * than {@link FAILED_DEF_RETRY_MS}.
   *
   * @param deviceId the id-safe device path segment
   * @param key the setting or program key
   * @returns whether to fetch it now
   */
  mayFetchDef(deviceId: string, key: string): boolean {
    const failedAt = this.failedDefs.get(`${deviceId}|${key}`);
    return failedAt === undefined || Date.now() - failedAt >= FAILED_DEF_RETRY_MS;
  }

  /**
   * Book a definition read that brought nothing: only a refusal for good waits
   * {@link FAILED_DEF_RETRY_MS}; everything else is asked again next time.
   *
   * @param deviceId the id-safe device path segment
   * @param key the setting or program key
   * @param path the request path
   */
  noteDefMiss(deviceId: string, key: string, path: string): void {
    if (this.refusedPaths.delete(path)) {
      this.failedDefs.set(`${deviceId}|${key}`, Date.now());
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
    const parsed = parseAppliancePath(path);
    const prefix = "/programs/available/";
    if (!parsed?.subpath.startsWith(prefix)) {
      return;
    }
    let programKey: string;
    try {
      programKey = decodeURIComponent(parsed.subpath.slice(prefix.length));
    } catch {
      return;
    }
    let refused = this.unsupportedPrograms.get(parsed.haId);
    if (!refused) {
      refused = new Set();
      this.unsupportedPrograms.set(parsed.haId, refused);
    }
    refused.add(programKey);
  }

  /**
   * Whether a written value names a program the appliance only RAN — one in the
   * list, but not among the programs the cloud offers for selection.
   *
   * @param deviceId the id-safe device path segment
   * @param value the written value
   * @returns whether it is such a program
   */
  isSeenOnlyProgram(deviceId: string, value: ioBroker.StateValue): boolean {
    if (typeof value !== "string") {
      return false;
    }
    const offered = this.host.knownStates.get(`${deviceId}.programs.selectedProgram`)?.bshValues ?? [];
    const seen = this.seenPrograms(deviceId).filter(v => !offered.includes(v));
    const full = [...offered, ...seen];
    const wanted = value.toLowerCase();
    return seen.some(v => v.toLowerCase() === wanted || shortEnumIn(v, full) === wanted || shortEnum(v) === wanted);
  }

  /**
   * The programs an appliance ran that its selection list did not name — the
   * running program's list carries them (decision 31). The selection no longer
   * records any; a record an older version kept on it still counts here.
   *
   * @param deviceId the id-safe device path segment
   * @returns the full program keys, in the order they were first seen
   */
  seenPrograms(deviceId: string): string[] {
    const selected = this.host.knownStates.get(`${deviceId}.programs.selectedProgram`)?.seenValues ?? [];
    const active = this.host.knownStates.get(`${deviceId}.programs.activeProgram`)?.seenValues ?? [];
    return [...new Set([...selected, ...active])];
  }

  /**
   * Apply a `/programs/selected` answer: the selected program (idle = "") into
   * its datapoint — which arms the option write gate — and the option values it
   * carries. Shared by the sync and by the read-back after a rejected write, so
   * both take exactly the same path.
   *
   * @param deviceId the id-safe device path segment
   * @param selected the answer: `null` (nothing selected) or the program record
   * @param knownKeys every program the appliance offers (from the list or the cache)
   */
  async applySelectedProgram(deviceId: string, selected: unknown, knownKeys: string[]): Promise<void> {
    this.host.accountDatapoints.noteOwnSmartStart(deviceId, selected);
    const selectedKey = isRecord(selected) && typeof selected.key === "string" ? selected.key : "";
    if (
      selectedKey.length > 0 ||
      knownKeys.length > 0 ||
      this.host.knownStates.has(`${deviceId}.programs.selectedProgram`)
    ) {
      // Without a usable program list the selection keeps the list it has: applyBshItem
      // reads it from the datapoint. As a REST answer it never puts a program back over
      // one the stream delivered meanwhile.
      await this.host.applyBshItem(
        deviceId,
        {
          key: SELECTED_PROGRAM_KEY,
          value: selectedKey,
          ...(knownKeys.length > 0 ? { constraints: { allowedvalues: knownKeys } } : {}),
        },
        "sync",
      );
    }
    // The write gate for the selected program is armed inside applyBshItem above:
    // it sees the SELECTED_PROGRAM_KEY item and arms from its value, so a program
    // chosen at the appliance and one read here take exactly the same path. That
    // call happens before any value touches options.* below.
    if (isRecord(selected)) {
      await this.applyProgramOptions(deviceId, selected.options);
    }
  }

  /**
   * Read active + selected + available programs into the tree, and load any
   * not-yet-cached program option definitions (union of ALL programs → every
   * option datapoint exists upfront, none appears only when its program is used).
   *
   * @param deviceId the id-safe device path segment
   * @param haId the appliance's haId
   */
  async syncPrograms(deviceId: string, haId: string): Promise<void> {
    // Appliance types without programs (refrigeration family, air conditioner)
    // get no programs channel at all.
    if (PROGRAMLESS_TYPES.has(this.host.typeByDeviceId.get(deviceId) ?? "")) {
      return;
    }
    const avail = await this.port.apiGet(appliancePath(haId, "/programs/available"));
    const fetchedKeys =
      isRecord(avail) && Array.isArray(avail.programs)
        ? avail.programs
            .filter(isRecord)
            .map(p => p.key)
            .filter((k): k is string => typeof k === "string")
        : undefined;
    if (fetchedKeys) {
      await this.syncProgramDefs(deviceId, haId, fetchedKeys);
    }
    // "Not ready" on the list: the selected and the active program would only
    // get the same answer.
    if (this.host.initializing.notReady.has(deviceId)) {
      return;
    }
    // Flicker guard: a failed/refused list (the API answers "wrong operation
    // state" while a program runs) must not shrink the program list — fall back
    // to every program the definition cache knows. That fallback only decides
    // whether the appliance HAS programs; it never becomes the datapoint's value
    // list: the cache is never pruned, and a program the appliance no longer
    // offers came back into the dropdown with every refused list.
    const liveKeys = fetchedKeys && fetchedKeys.length > 0 ? fetchedKeys : [];
    const knownKeys = liveKeys.length > 0 ? liveKeys : Object.keys(this.programDefs.get(deviceId) ?? {});
    // Only a datapoint WITHOUT a list yet takes the cache as its list (first start
    // while a program runs); an existing list is widened by no cache.
    const hasList = this.host.knownStates.get(`${deviceId}.programs.selectedProgram`)?.hasStates === true;
    const listKeys = liveKeys.length > 0 ? liveKeys : hasList ? [] : knownKeys;

    // `undefined` means the answer did not arrive (outage, rate pause, busy
    // appliance) — nothing is known, so nothing is written and the option gate
    // keeps its program. Only `null` ("nothing selected") or a record may say
    // "idle": a single timeout used to write "" over a running program and
    // disarm the gate with it, and nothing corrected that until the next full
    // sync — the stream only reports changes.
    const selected = await this.port.apiGet(appliancePath(haId, "/programs/selected"));
    if (selected !== undefined) {
      await this.applySelectedProgram(deviceId, selected, listKeys);
    }

    const active = await this.port.apiGet(appliancePath(haId, "/programs/active"));
    await this.applyActiveProgram(deviceId, active, knownKeys.length > 0);

    // Start/stop only make sense for an appliance that actually has programs.
    if (knownKeys.length > 0) {
      await this.host.commands.ensureButton(
        deviceId,
        "programs",
        "start",
        tName("startProgram"),
        "i18n",
        undefined,
        tName("startProgramDesc"),
      );
      await this.host.commands.ensureButton(
        deviceId,
        "programs",
        "stop",
        tName("stopProgram"),
        "i18n",
        undefined,
        tName("stopProgramDesc"),
      );
    }
  }

  /**
   * Apply the answer of `/programs/active`: which program runs, and its options.
   *
   * @param deviceId the id-safe device path segment
   * @param active the answer (`null` = none runs, `undefined` = it did not arrive: nothing is known)
   * @param hasPrograms whether the appliance has programs
   */
  async applyActiveProgram(deviceId: string, active: unknown, hasPrograms: boolean): Promise<void> {
    if (active === undefined) {
      return;
    }
    this.host.accountDatapoints.noteOwnSmartStart(deviceId, active);
    const activeKey = isRecord(active) && typeof active.key === "string" ? active.key : "";
    // Written when there is a value, when the appliance has programs — or when the
    // state already exists: then an "idle" ("") must still overwrite a stale name.
    if (activeKey.length > 0 || hasPrograms || this.host.knownStates.has(`${deviceId}.programs.activeProgram`)) {
      await this.host.applyBshItem(deviceId, { key: ACTIVE_PROGRAM_KEY, value: activeKey }, "sync");
    }
    if (isRecord(active)) {
      await this.applyProgramOptions(deviceId, active.options);
    }
  }

  /**
   * Apply a program's `options[]` array under `options.*`. Value-only: the
   * object shape of a writable option is owned by its *definition*
   * ({@link applyOptionDefinition}) — a value item must not overwrite it.
   *
   * @param deviceId the id-safe device path segment
   * @param options the options array from a program response
   */
  private async applyProgramOptions(deviceId: string, options: unknown): Promise<void> {
    if (!Array.isArray(options)) {
      return;
    }
    for (const raw of options) {
      if (isRecord(raw)) {
        await this.host.applyBshItem(deviceId, raw, "values");
      }
    }
  }

  /**
   * Whether the appliance is switched off as far as its last operation state says (Inactive).
   *
   * @param deviceId the id-safe device path segment
   * @returns whether it is off
   */
  private applianceOff(deviceId: string): boolean {
    return this.host.operationStateByDeviceId.get(deviceId) === "inactive";
  }

  /**
   * Whether a definition read while the appliance was off may be read again now: the appliance is on and no
   * program is under way.
   *
   * @param deviceId the id-safe device path segment
   * @returns whether to read it again
   */
  offDefRereadable(deviceId: string): boolean {
    const state = this.host.operationStateByDeviceId.get(deviceId);
    return state !== undefined && state !== "inactive" && !PROGRAM_UNDER_WAY.has(state);
  }

  /**
   * Whether the selected program's definition still has to be read while it is the selected one: its cached
   * definition was read while another program was selected (or before the cache recorded it), or does not say
   * whether the appliance plans its start itself, and the appliance can answer now. A washer-dryer describes
   * EVERY program with the options of the selected one (measured 2026-12-16 on both accesses), so only that read
   * tells what the program lets be set.
   *
   * @param deviceId the id-safe device path segment
   * @param programKey the full program key of the cached definition
   * @param entry the cached definition
   * @returns whether to read it again
   */
  private selectedDefDue(deviceId: string, programKey: string, entry: ProgramDef): boolean {
    return (
      (entry.sel !== true || entry.ownStart === undefined) &&
      this.armedProgramByDeviceId.get(deviceId) === programKey &&
      this.offDefRereadable(deviceId)
    );
  }

  /**
   * Whether a cached definition needs no read now: of the current generation; when it was read while the
   * appliance was off, the appliance is still off (the same answer again) or busy with a program (the appliance
   * answers "busy"; a series of those runs into Home Connect's error limit); and for the selected program, it was
   * read while that program was selected and says who plans the start (or the appliance cannot answer now).
   *
   * @param deviceId the id-safe device path segment
   * @param programKey the full program key of the cached definition
   * @param entry the cached definition
   * @returns whether it needs no new read
   */
  private defFinal(deviceId: string, programKey: string, entry: ProgramDef | undefined): boolean {
    return (
      entry !== undefined &&
      entry.v >= PROGRAM_DEF_GENERATION &&
      !(entry.off === true && this.offDefRereadable(deviceId)) &&
      !this.selectedDefDue(deviceId, programKey, entry)
    );
  }

  /**
   * The appliance was switched on: read again the program definitions it gave while it was off, and the selected
   * program's when it was not read while selected. A pass that runs meanwhile reads them itself (its status comes
   * before its programs), the second asker skips what is on its way.
   *
   * @param deviceId the id-safe device path segment
   */
  async rereadDefsReadWhileOff(deviceId: string): Promise<void> {
    const haId = this.host.haIdByDeviceId.get(deviceId);
    const offKeys = Object.entries(this.programDefs.get(deviceId) ?? {})
      .filter(([key, entry]) => entry.off === true || this.selectedDefDue(deviceId, key, entry))
      .map(([key]) => key);
    if (!haId || offKeys.length === 0 || this.host.stopped || !this.offDefRereadable(deviceId)) {
      return;
    }
    await this.syncProgramDefs(deviceId, haId, offKeys);
  }

  /**
   * Fetch the option definitions of programs the cache does not know yet —
   * each program is fetched once per cache generation (the cache persists in the
   * device object's native and is restored at start). A transient failure is
   * retried on a later sync; a refusal for good waits FAILED_DEF_RETRY_MS, an
   * unsupported program is not asked again this run. Nothing is removed.
   *
   * @param deviceId the id-safe device path segment
   * @param haId the appliance's haId
   * @param programKeys the full program keys that should be cached
   */
  private async syncProgramDefs(deviceId: string, haId: string, programKeys: readonly string[]): Promise<void> {
    const cached = this.programDefs.get(deviceId) ?? {};
    this.programDefs.set(deviceId, cached);
    let changed = false;
    const refused = this.unsupportedPrograms.get(haId);
    for (const programKey of programKeys) {
      // Near Home Connect's error limit the remaining definitions wait: a later pass asks again, and a selected
      // program fetches its own.
      if (this.host.initializing.notReady.has(deviceId) || !this.port.errorBudgetLeft()) {
        break;
      }
      const entry = cached[programKey];
      if (this.defFinal(deviceId, programKey, entry) || refused?.has(programKey)) {
        continue;
      }
      const fetchKey = `${deviceId}|${programKey}`;
      if (!this.mayFetchDef(deviceId, programKey) || this.defsFetching.has(fetchKey)) {
        continue;
      }
      const defPath = appliancePath(haId, `/programs/available/${encodeURIComponent(programKey)}`);
      const off = this.applianceOff(deviceId);
      const sel = this.armedProgramByDeviceId.get(deviceId) === programKey;
      this.defsFetching.add(fetchKey);
      let def: unknown;
      try {
        def = await this.port.apiGet(defPath);
      } finally {
        this.defsFetching.delete(fetchKey);
      }
      // A record without an options list AND without the program key is a shape
      // we don't understand — do not cache it as "no options" (that would stick
      // forever); skipping means it is retried on a later sync. A well-formed
      // no-options program carries its key and is cached as [] correctly.
      if (!isRecord(def) || (!Array.isArray(def.options) && typeof def.key !== "string")) {
        // An unsupported program is remembered on its own (noteUnsupportedProgram).
        if (!this.unsupportedPrograms.get(haId)?.has(programKey)) {
          this.noteDefMiss(deviceId, programKey, defPath);
        }
        continue;
      }
      const options = Array.isArray(def.options) ? def.options : [];
      const ids: string[] = [];
      const keys: Record<string, string> = {};
      const ownStart = options.some(raw => isRecord(raw) && raw.key === OWN_SMART_START_KEY);
      for (const raw of options) {
        if (isRecord(raw)) {
          const id = await this.applyOptionDefinition(deviceId, raw);
          if (id) {
            ids.push(id);
            if (typeof raw.key === "string") {
              keys[id] = raw.key;
            }
          }
        }
      }
      cached[programKey] = { ids, keys, v: PROGRAM_DEF_GENERATION, off, sel, ownStart };
      changed = true;
      if (this.armedProgramByDeviceId.get(deviceId) === programKey) {
        // The selected program's gate takes the new definition at once, not only at the next selection.
        this.optionKeys.set(deviceId, new Set(ids));
      }
    }
    if (changed && !this.host.stopped) {
      try {
        // The pre-generation shape (a bare id list) needs no clearing first: the
        // deep merge only unites two lists — a record written over a list replaces
        // it (node.extend, `clone = src && is.hash(src) ? src : {}`).
        // Internal attribute on the device object (not a datapoint): survives restarts.
        await this.port.extendObject(deviceId, { native: { programOptions: cached } });
      } catch (e) {
        this.port.log.debug(`persisting the program definition cache of ${deviceId} failed: ${errText(e)}`);
      }
    }
  }

  /**
   * Arm the write gate with the selected program's option ids — from the cache;
   * only a program the cache lacks, or holds from an older generation, costs a
   * definition request.
   * Option states of other programs stay untouched (their objects are the
   * union across all programs and never disappear).
   *
   * Idempotent: re-arming for the program the gate already holds does nothing,
   * so the REST sync and a stream-borne selection can both call this without
   * costing anything twice.
   *
   * @param deviceId the id-safe device path segment
   * @param haId the appliance's haId
   * @param programKey the full key of the now-selected program
   */
  async activateProgramOptions(deviceId: string, haId: string, programKey: string): Promise<void> {
    // Already armed for exactly this program AND its definition is cached ⇒
    // nothing to do. The cache half of the condition matters: a definition fetch
    // that failed leaves the gate empty, and that attempt must stay repeatable.
    if (
      this.armedProgramByDeviceId.get(deviceId) === programKey &&
      this.defFinal(deviceId, programKey, this.programDefs.get(deviceId)?.[programKey])
    ) {
      return;
    }
    if (this.armedProgramByDeviceId.get(deviceId) !== programKey) {
      // Another program: the start values set for the previous one do not carry over.
      this.host.commands.startWishes.delete(deviceId);
    }
    // Armed BEFORE the read: the definition read now is the selected program's own (`sel`), and the gate holds the
    // cached ids of this program, not the previous one's, while the read is on its way.
    let cached = this.programDefs.get(deviceId);
    this.armedProgramByDeviceId.set(deviceId, programKey);
    this.optionKeys.set(deviceId, new Set(cached?.[programKey]?.ids ?? []));
    if (!this.defFinal(deviceId, programKey, cached?.[programKey])) {
      await this.syncProgramDefs(deviceId, haId, [programKey]);
      cached = this.programDefs.get(deviceId);
    }
    this.optionKeys.set(deviceId, new Set(cached?.[programKey]?.ids ?? []));
  }

  /**
   * Create one writable option state from its definition — or, if it already
   * exists (from another program of the same appliance), merge the definitions
   * into a UNION: allowed values united, numeric bounds widened, writable as soon
   * as one program lets it be set. The union keeps the object stable across
   * program switches (no rewrite ping-pong); which values the currently selected
   * program really accepts is the write gate's business, not the object's.
   *
   * @param deviceId the id-safe device path segment
   * @param raw the raw option definition
   * @returns the option's state id when this program lets it be set — the id
   *   enters the program's write gate and start values; undefined for an option
   *   the program only reports, or one without a key
   */
  private async applyOptionDefinition(deviceId: string, raw: Record<string, unknown>): Promise<string | undefined> {
    // A run value a definition happens to name is still no option (decision 49): its datapoint comes from the
    // program's values under `status`, it never enters the write gate.
    // An appliance-internal option (the app's Bluetooth presence token) never becomes a datapoint (decision 48).
    if (raw.key === OWN_SMART_START_KEY) {
      this.host.accountDatapoints.ownSmartStart.add(deviceId);
    }
    if (this.host.stopped || typeof raw.key !== "string" || isRunValueKey(raw.key) || isDeviceInternalKey(raw.key)) {
      return undefined;
    }
    const opt: BshOptionDefinition = {
      key: raw.key,
      name: typeof raw.name === "string" ? raw.name : undefined,
      type: typeof raw.type === "string" ? raw.type : undefined,
      unit: typeof raw.unit === "string" ? raw.unit : undefined,
      constraints: parseConstraints(raw.constraints),
      lang: this.port.language,
    };
    const t = transformOptionDefinition(opt);
    const fullId = `${deviceId}.options.${t.id}`;
    const known = this.host.knownStates.get(fullId);
    if (!known) {
      await this.host.createState(
        deviceId,
        "options",
        t.id,
        t.common,
        { bshKey: opt.key, bshValues: t.bshValues, defGeneration: PROGRAM_DEF_GENERATION },
        t.nameSource,
      );
      const created = this.host.knownStates.get(fullId);
      if (created) {
        created.defGeneration = PROGRAM_DEF_GENERATION;
      }
      // The definition's default only seeds a brand-new state; a known one keeps
      // its value (the `known` check above is what does that — setStateChanged is
      // used for consistency with the rest of the value path, not as the gate).
      if (t.value !== undefined) {
        await this.port.setStateChanged(fullId, { val: t.value, ack: true });
      }
      return t.common.write ? t.id : undefined;
    }
    // The first definition of a newer generation rebuilds the list; the stored union of an older
    // one may hold values no program offers any more (1.24.0 fixtures: tea sorts on an oven level).
    const rebuild = (known.defGeneration ?? 0) < PROGRAM_DEF_GENERATION;
    const merged = await this.mergeOptionDefinition(fullId, known, t, rebuild);
    // The object keeps the key it was created with. Two appliance families can
    // name one option differently (`…IDos1.Active` / `…IDos1Active`, even inside
    // ONE program definition), and both land on this state id: taking each
    // definition's key flipped the signature on every definition and rewrote the
    // object each time (up to 401 rewrites of one option per start, measured on
    // the fixture washer-dryer 2026-09-28). A write never needs this key — it
    // goes out with the key of the armed program (decision 34).
    const objectKey = known.bshKey ?? opt.key;
    const sig = metaSignature(merged.common, { bshKey: objectKey, bshValues: merged.bshValues });
    // Same rule as in the item path: a refresh that failed halfway must not be
    // remembered as done, or the option keeps an empty selection list until the
    // next adapter start.
    // A rebuild is written even when the signature matches: the stamp has to reach the object, or
    // the next definition would rebuild once more and drop what this one's siblings added.
    const refreshed =
      (!rebuild && known.metaSig === sig) ||
      (await this.host.refreshStateObject(
        fullId,
        merged.common,
        {
          bshKey: objectKey,
          bshValues: merged.bshValues,
          ...(rebuild ? { defGeneration: PROGRAM_DEF_GENERATION } : {}),
        },
        known,
        t.nameSource,
        true,
      ));
    if (refreshed) {
      known.bshKey = objectKey;
      known.bshValues = merged.bshValues;
      known.metaSig = sig;
      known.type = merged.common.type;
      known.unit = merged.common.unit ?? known.unit;
      known.write = merged.common.write === true;
      known.defGeneration = PROGRAM_DEF_GENERATION;
    }
    await this.host.refreshLabel(fullId, known, t.common, t.nameSource);
    // Only an option this program lets be set enters its write gate and its start values.
    return t.common.write ? t.id : undefined;
  }

  /**
   * The union of an existing option state and a fresh definition of the same
   * option (from another program): allowed values united (the adapter's own
   * label first, then the fresh definition's, then a stored one), numeric bounds widened, unit/step kept when the fresh
   * definition lacks them.
   *
   * @param fullId the option's namespace-relative state id
   * @param known its in-memory entry (accumulated allowed values)
   * @param t the freshly transformed definition
   * @param rebuild start from this definition alone — the stored list and bounds are of an older generation
   * @returns the merged common + allowed values
   */
  private async mergeOptionDefinition(
    fullId: string,
    known: KnownState,
    t: TransformedState,
    rebuild: boolean,
  ): Promise<{ common: ioBroker.StateCommon; bshValues?: string[] }> {
    const common: ioBroker.StateCommon = { ...t.common };
    let exCommon: Partial<ioBroker.StateCommon> = {};
    try {
      exCommon = ((await this.port.getObject(fullId))?.common ?? {}) as Partial<ioBroker.StateCommon>;
    } catch (e) {
      this.port.log.debug(`reading ${fullId} for the definition merge failed: ${errText(e)}`);
    }
    if (rebuild) {
      // Labels a stored value may lend stay usable; its bounds and list do not.
      exCommon = { states: exCommon.states };
    }
    if (exCommon.write === true && common.write === false && !rebuild) {
      // An option is a control as soon as any program lets it be set; a program that only reports it does not take
      // that away. Under that program the write gate refuses it — its id is not in that program's list.
      common.write = true;
      if (typeof exCommon.role === "string") {
        common.role = exCommon.role;
      }
    }
    let bshValues = t.bshValues;
    const base = rebuild ? [] : (known.bshValues ?? []);
    if (base.length > 0 || (t.bshValues?.length ?? 0) > 0) {
      const union = [...base];
      for (const v of t.bshValues ?? []) {
        if (!union.includes(v)) {
          union.push(v);
        }
      }
      bshValues = union;
    }
    // A switch keeps its On/Off values for the write path, but shows no list (decision 47).
    if (bshValues && bshValues.length > 0 && common.type === "string") {
      const union = bshValues;
      const exStates = isRecord(exCommon.states) ? exCommon.states : {};
      const newStates = isRecord(common.states) ? common.states : {};
      const lang = this.port.language ?? DEFAULT_LABEL_LANGUAGE;
      const states: Record<string, string> = {};
      for (const v of union) {
        const short = shortEnum(v);
        // The adapter's own label, in the system language, beats whatever stands:
        // a stored label is the cloud's (English on a German installation — "1400
        // rpm") or an older adapter's bare short value. A value the table does not
        // know takes the fresh definition's label, else keeps the one it has.
        const stored = exStates[short];
        states[short] =
          ownValueLabel(v, lang) ??
          newStates[short] ??
          (typeof stored === "string" && stored !== short ? stored : undefined) ??
          valueLabel(v, lang, undefined, known.bshKey);
      }
      common.states = states;
    }
    if (typeof exCommon.min === "number") {
      common.min = typeof common.min === "number" ? Math.min(common.min, exCommon.min) : exCommon.min;
    }
    if (typeof exCommon.max === "number") {
      common.max = typeof common.max === "number" ? Math.max(common.max, exCommon.max) : exCommon.max;
    }
    if (common.step === undefined && typeof exCommon.step === "number") {
      common.step = exCommon.step;
    }
    if (common.unit === undefined && typeof exCommon.unit === "string") {
      common.unit = exCommon.unit;
    }
    return { common, bshValues };
  }

  /**
   * Resolve the full BSH key of the currently selected program.
   *
   * @param deviceId the id-safe device path segment
   * @returns the full program key, or undefined
   */
  async resolveSelectedProgramKey(deviceId: string): Promise<string | undefined> {
    const st = await this.port.getState(`${deviceId}.programs.selectedProgram`);
    const short = typeof st?.val === "string" ? st.val : "";
    if (short.length === 0) {
      return undefined;
    }
    return resolveEnum(short, this.host.knownStates.get(`${deviceId}.programs.selectedProgram`)?.bshValues);
  }
}
