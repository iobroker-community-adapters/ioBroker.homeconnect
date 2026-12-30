// The way of a user's write to Home Connect — setting, option, program start and stop, button — and the button
// datapoints themselves (decisions 7, 8, 34 and 54).

import type { AccountDatapoints } from "./account-datapoints";
import { type BshNative, type KnownState, appliancePath } from "./appliance-model";
import type { AdapterPort } from "./appliance-sync";
import { SNAPSHOT_COMMAND } from "./camera";
import {
  type WriteContext,
  type WriteRequest,
  ambiguousCandidates,
  resolveValue,
  resolveWrite,
} from "./command-dispatch";
import { isDeviceInternalKey } from "./device-internal";
import { errText } from "./err-text";
import type { JsonResult } from "./http";
import { tName } from "./i18n";
import type { ProgramHistory } from "./program-history";
import type { ProgramOptions } from "./program-options";
import { cleanLabel, coerceForType, humanizeId, isRecord } from "./pure-helpers";
import { stateText } from "./state-texts";
import {
  FIRMWARE_UPDATE_COMMANDS,
  type NameSource,
  SOFTWARE_UPDATE_EVENT_KEY,
  firmwareUpdateAvailableState,
  firmwareUpdateButton,
  isSettingKey,
  shortEnumIn,
  stateIdForKey,
} from "./value-transformer";

/**
 * The candidates of one option that belong to the value family of its key:
 * `LaundryCare.WasherDryer.Option.DryingTarget` takes the `LaundryCare.WasherDryer.…`
 * values of a union that also holds the `LaundryCare.Dryer.…` ones. A key without
 * a recognisable domain, or no candidate of that domain, keeps the whole list.
 *
 * @param values the option's union of allowed values
 * @param key the BSH key the write goes out with
 * @returns the family's candidates
 */
function familyOf(values: string[] | undefined, key: string | undefined): string[] | undefined {
  if (!values || values.length === 0 || !key) {
    return values;
  }
  const cut = key.indexOf(".Option.");
  if (cut < 0) {
    return values;
  }
  const domain = key.slice(0, cut + 1);
  const own = values.filter(v => v.startsWith(domain));
  return own.length > 0 ? own : values;
}

/** The operation states in which an option goes to the running program (decision 7). */
const PROGRAM_RUNS = new Set(["run", "pause"]);

/**
 * The start values (krobi 2026-11-05 18:50, "Als Startwerte"): Home Connect takes them only with the program start
 * ("this option can't be used in a program selection command. This is only supported by the program start command",
 * api-docs /programs-and-options) and lets them change in DelayedStart only ("It can be updated in operation state
 * DelayedStart"). Before the start a write is the user's wish, sent with the start; in DelayedStart it goes to the
 * active program.
 */
export const START_VALUE_KEYS: ReadonlySet<string> = new Set([
  "BSH.Common.Option.StartInRelative",
  "BSH.Common.Option.FinishInRelative",
]);

/** How many options a refused start leaves out one after the other — Home Connect takes five starts in a minute. */
const MAX_OPTIONS_LEFT_OUT = 3;

/**
 * Whether a start option delays the start.
 *
 * @param option the option as it is sent
 * @param option.key its key
 * @param option.value its value
 * @returns whether it is a start or finish time ahead
 */
function isSetDelay(option: { key: string; value: ioBroker.StateValue }): boolean {
  return START_VALUE_KEYS.has(option.key) && typeof option.value === "number" && option.value > 0;
}

/** What Home Connect answers to an option of the active program when none is active. */
const NO_ACTIVE_PROGRAM = "SDK.Error.NoProgramActive";

/** What DeviceCommands needs of the appliance sync. */
export interface DeviceCommandsHost {
  /** device id → haId, for routing writes back to the appliance. */
  readonly haIdByDeviceId: Map<string, string>;
  /** Namespace-relative state id → its BSH key + candidate values; also gates object creation. */
  readonly knownStates: Map<string, KnownState>;
  /** device id → epoch-ms the running (or last) data pass started. */
  readonly passStartedAt: Map<string, number>;
  /** device id → its appliance type ("WasherDryer", …) — drives the catalog (events, door form, programs). */
  readonly typeByDeviceId: Map<string, string>;
  /**
   * The off value each appliance last reported for its power (Off, Standby …) — a switch-off of the microwave sends it
   * (H-02).
   */
  readonly reportedPowerOff: Map<string, string>;
  /** Each appliance's operation state as last noted (short value, lower case) — a start value goes by it. */
  readonly operationStateByDeviceId: Map<string, string>;
  /** Set by `stop`: the adapter is shutting down. */
  readonly stopped: boolean;
  /** Strip the instance namespace off a full id (`homeconnect.0.dev.channel.state` → `dev.channel.state`). */
  relId(fullId: string): string;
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
  /** What the services of the Home Connect account feed: start-time recommendation, app favourites, camera. */
  readonly accountDatapoints: Pick<AccountDatapoints, "readAfterSnapshot" | "readPictures" | "startAppFavorite">;
  /** The programs of the appliances, their definitions and the options that can be written. */
  readonly programOptions: Pick<
    ProgramOptions,
    | "activateProgramOptions"
    | "applyActiveProgram"
    | "applySelectedProgram"
    | "armedProgramByDeviceId"
    | "isSeenOnlyProgram"
    | "optionKeys"
    | "programDefs"
    | "resolveSelectedProgramKey"
  >;
  /** The decoded program records: history, statistics, last run. */
  readonly history: Pick<ProgramHistory, "runningProgram">;
}

/** The way of a user's write to Home Connect, and the buttons. */
export class DeviceCommands {
  /**
   * The start values a user set before the start, per appliance and option id: sent with the start, and no value of
   * the appliance replaces them until a start is taken or another program is selected.
   */
  readonly startWishes = new Map<string, Map<string, ioBroker.StateValue>>();

  /**
   * @param port what it uses of the injected adapter capabilities
   * @param host what it uses of the appliance sync
   */
  constructor(
    private readonly port: Pick<
      AdapterPort,
      "apiGet" | "apiWrite" | "extendObject" | "getState" | "log" | "setStateChanged"
    >,
    private readonly host: DeviceCommandsHost,
  ) {}

  /**
   * Create the available commands as momentary buttons under `commands.*`.
   *
   * @param deviceId the id-safe device path segment
   * @param haId the appliance's haId
   */
  async ensureCommands(deviceId: string, haId: string): Promise<void> {
    const data = await this.port.apiGet(appliancePath(haId, "/commands"));
    const commands = isRecord(data) && Array.isArray(data.commands) ? data.commands : [];
    await this.ensureFirmwareUpdate(
      deviceId,
      commands.filter(isRecord).map(raw => raw.key),
    );
    for (const raw of commands) {
      // A command of the appliance's own connection (switching its Wi-Fi off) is never offered (decision 48); the
      // install commands of a firmware update are the button under `info`.
      if (
        isRecord(raw) &&
        typeof raw.key === "string" &&
        !isDeviceInternalKey(raw.key) &&
        !FIRMWARE_UPDATE_COMMANDS.includes(raw.key)
      ) {
        const id = stateIdForKey(raw.key).id;
        const texts = stateText(raw.key);
        // The explanation belongs to the BSH key, not to the path the NAME took:
        // it is the adapter's own text either way. Computing it per branch meant a
        // command named from the cloud or from the fallback table silently lost
        // the description that stood right next to that name in the same table.
        const desc = texts?.desc ? tName(texts.desc) : undefined;
        if (texts?.name) {
          await this.ensureButton(deviceId, "commands", id, tName(texts.name), "i18n", raw.key, desc);
          continue;
        }
        const apiName = cleanLabel(raw.name);
        if (apiName.length > 0) {
          await this.ensureButton(deviceId, "commands", id, apiName, "api", raw.key, desc);
          continue;
        }
        // Neither ours nor the cloud's: the English label derived from the key.
        await this.ensureButton(deviceId, "commands", id, humanizeId(id), "derived", raw.key, desc);
      }
    }
  }

  /**
   * The firmware update under `info`, next to the firmware version (krobi 2026-12-15 23:32): where the appliance
   * offers the command that installs a waiting update, the button `info.firmwareUpdate` sends it, and
   * `info.firmwareUpdateAvailable` exists beside it — its value comes from the appliance's event. The install
   * command over the cloud (`AllowSoftwareUpdate`) is preferred; the Home Connect app sends the one for the home
   * network (`AllowSoftwareUpdateLocalWiFi`) only on a local connection, whether Home Connect takes it from the cloud
   * is not measured.
   *
   * @param deviceId the id-safe device path segment
   * @param offered the command keys the appliance offers right now
   */
  private async ensureFirmwareUpdate(deviceId: string, offered: readonly unknown[]): Promise<void> {
    const key = FIRMWARE_UPDATE_COMMANDS.find(k => offered.includes(k));
    if (!key || this.host.stopped) {
      return;
    }
    const { channel, id, common, nameSource } = firmwareUpdateButton();
    const { name, desc } = common;
    await this.ensureButton(deviceId, channel, id, name, nameSource, key, desc);
    const button = this.host.knownStates.get(`${deviceId}.info.firmwareUpdate`);
    if (button && button.bshKey !== key) {
      // The appliance now offers the preferred command (or only the other one): the button sends that.
      await this.port.extendObject(`${deviceId}.info.firmwareUpdate`, { native: { bshKey: key } });
      button.bshKey = key;
    }
    if (!this.host.knownStates.has(`${deviceId}.info.firmwareUpdateAvailable`)) {
      const s = firmwareUpdateAvailableState(undefined);
      await this.host.createState(
        deviceId,
        s.channel,
        s.id,
        s.common,
        { bshKey: SOFTWARE_UPDATE_EVENT_KEY },
        s.nameSource,
      );
    }
  }

  /**
   * Create a momentary button state (boolean, role "button", write-only) once —
   * and keep its label current afterwards (a command's localized name).
   *
   * @param deviceId the id-safe device path segment
   * @param channel the channel the button lives under (programs / commands)
   * @param id the button's state id
   * @param name the human-readable name
   * @param nameSource where that name came from
   * @param bshKey the BSH command key, for command buttons (omitted for start/stop)
   * @param desc the explanation to store, where the adapter has one
   */
  async ensureButton(
    deviceId: string,
    channel: string,
    id: string,
    name: ioBroker.StringOrTranslated,
    nameSource: NameSource,
    bshKey?: string,
    desc?: ioBroker.StringOrTranslated,
  ): Promise<void> {
    if (this.host.stopped) {
      return;
    }
    const fullId = `${deviceId}.${channel}.${id}`;
    const common: ioBroker.StateCommon = { name, type: "boolean", role: "button", read: false, write: true };
    if (desc !== undefined) {
      common.desc = desc;
    }
    const known = this.host.knownStates.get(fullId);
    if (known) {
      await this.host.refreshLabel(fullId, known, common, nameSource);
      return;
    }
    await this.host.createState(deviceId, channel, id, common, { bshKey }, nameSource);
  }

  /**
   * Handle a user write (ack:false already filtered by main): resolve it into a
   * Home Connect request and send it, with a top-level catch (fire-and-forget safe).
   *
   * @param id the full (namespace-qualified) state id
   * @param value the written value
   */
  async handleWrite(id: string, value: ioBroker.StateValue): Promise<void> {
    try {
      const rel = this.host.relId(id);
      const parts = rel.split(".");
      const deviceId = parts[0];
      const meta = this.host.knownStates.get(rel);
      // A setting is a setting wherever it stands — a favourite's name lives in the favourite's folder (H-15).
      const channel = meta?.bshKey !== undefined && isSettingKey(meta.bshKey) ? "settings" : parts[1];
      const stateId = parts.slice(2).join(".");
      if (!deviceId || !channel || stateId.length === 0) {
        return;
      }
      const haId = this.host.haIdByDeviceId.get(deviceId);
      if (!haId) {
        return;
      }
      if (channel === "camera" && stateId === "fetchPicture") {
        // The button reads the newest pictures; it goes back to false only once the account answered (a command is
        // confirmed by its counterpart alone).
        if ((await this.host.accountDatapoints.readPictures(deviceId, haId)) !== undefined) {
          await this.port.setStateChanged(rel, { val: false, ack: true });
        }
        return;
      }
      if (channel === "appFavorites" && this.isMomentaryButton(channel, stateId)) {
        // A favourite saved in the app: its button goes back to false once Home Connect answered the press.
        if (await this.host.accountDatapoints.startAppFavorite(deviceId, haId, rel, value)) {
          await this.port.setStateChanged(rel, { val: false, ack: true });
        }
        return;
      }
      // Only options from the running or the selected program's definition are writable — a
      // script write to a read-only display option (RemainingProgramTime, …)
      // would only produce a server-side error, so it is not sent at all.
      const runningKey = channel === "options" ? this.runningOptionKey(deviceId, stateId) : undefined;
      const selectable =
        channel === "options" && this.host.programOptions.optionKeys.get(deviceId)?.has(stateId) === true;
      if (channel === "options" && runningKey === undefined && !selectable) {
        this.port.log.debug(`Write to ${rel} ignored (not a writable option of the running or the selected program).`);
        return;
      }
      // A setting is written only where its datapoint is writable — that is, where Home Connect described it so
      // (decision 27). A script write to a read-only one would only produce a server-side error: it is not sent.
      if (channel === "settings" && meta?.write !== true) {
        this.port.log.debug(`Write to ${rel} ignored (Home Connect does not offer this setting for writing).`);
        return;
      }
      // A script may write "true" into a switch or "40" into a number: the
      // appliance gets the typed value, and so does the confirmation below.
      const typed = coerceForType(value, meta?.type);
      if (typed === undefined) {
        this.port.log.debug(`Write to ${rel} ignored (${JSON.stringify(value)} is not a ${meta?.type ?? "value"}).`);
        return;
      }
      value = typed;
      // An option goes out with the key the program it goes to uses for it, and its
      // value is resolved within that key's value family (see ProgramDef.keys).
      const selectedKey = channel === "options" ? this.optionKeyFor(deviceId, stateId, meta?.bshKey) : undefined;
      const optionKey = runningKey ?? selectedKey;
      const startValue = channel === "options" && START_VALUE_KEYS.has(optionKey ?? meta?.bshKey ?? "");
      const delayed = this.host.operationStateByDeviceId.get(deviceId) === "delayedstart";
      if (startValue && !delayed) {
        // Before the start a start value is the user's wish: Home Connect refuses it on the selected program
        // (SDK.Error.OptionNotSelectable, #322) and takes it only with the start, which sends it along.
        this.rememberStartWish(deviceId, stateId, value);
        this.port.log.debug(`${rel} = ${JSON.stringify(value)} is kept and sent with the next program start.`);
        return;
      }
      const ctx: WriteContext = {
        haId,
        channel,
        id: stateId,
        bshKey: optionKey ?? meta?.bshKey,
        bshValues: channel === "options" ? familyOf(meta?.bshValues, optionKey) : meta?.bshValues,
        collapseEnum: channel === "options",
        value,
        applianceType: this.host.typeByDeviceId.get(deviceId),
        reportedOff: this.host.reportedPowerOff.get(deviceId),
        toActiveProgram: runningKey !== undefined || (startValue && delayed),
      };
      if (channel === "programs" && stateId === "start") {
        ctx.selectedProgramKey = await this.host.programOptions.resolveSelectedProgramKey(deviceId);
        ctx.selectedOptions = await this.collectSelectedOptions(deviceId);
      }
      let req = resolveWrite(ctx);
      // Whether Home Connect answered the request at all (taken or refused) — a button press nobody answered stays
      // pressed and unconfirmed.
      let answered = false;
      if (req) {
        const sentAt = Date.now();
        // The run may have ended with its operation state still on its way: then the option belongs to the next start.
        // Without such a second way the refusal loses the command, and it is reported like every other one.
        const next =
          runningKey !== undefined && selectable
            ? resolveWrite({
                ...ctx,
                bshKey: selectedKey,
                bshValues: familyOf(meta?.bshValues, selectedKey),
                toActiveProgram: false,
              })
            : undefined;
        let res = await this.port.apiWrite(req, next ? NO_ACTIVE_PROGRAM : undefined);
        if (next && res?.error === NO_ACTIVE_PROGRAM) {
          req = next;
          ctx.toActiveProgram = false;
          res = await this.port.apiWrite(next);
        }
        answered = res !== undefined && res.status !== 0;
        if (res?.ok && channel === "commands" && SNAPSHOT_COMMAND.test(meta?.bshKey ?? "")) {
          this.host.accountDatapoints.readAfterSnapshot(deviceId, haId, sentAt, 0);
        }
        await this.postWrite(channel, stateId, deviceId, haId, req, res);
        // An accepted write is not confirmed here: Home Connect accepting the request
        // is not the appliance taking the value. The appliance confirms it with a
        // NOTIFY on the event stream, which writes the value in the datapoint's own
        // form (the fleet rule "a command is confirmed only by the device").
        if (!this.isMomentaryButton(channel, stateId) && res && !res.ok) {
          // Rejected (409 "wrong operation state", 4xx): the user's wish stayed in
          // the datapoint with ack:false and nothing corrected it — no poll, and
          // the stream reports changes at the appliance, where nothing changed.
          // One targeted read restores the real value. `undefined` = not sent.
          await this.readBackAfterRejection(
            deviceId,
            haId,
            channel,
            stateId,
            meta?.bshKey,
            ctx.toActiveProgram === true,
          );
        }
      } else if (
        channel === "programs" &&
        stateId === "selectedProgram" &&
        this.host.programOptions.isSeenOnlyProgram(deviceId, value)
      ) {
        // A program the appliance ran but the cloud does not offer: it is in the
        // list (so the value reads as a name), but Home Connect refuses to select
        // it remotely. The user asked for something — the answer goes to info,
        // and the datapoint goes back to what the appliance really has.
        this.port.log.info(
          `Write to ${rel} not sent: "${String(value)}" can only be chosen at the appliance — Home Connect does not offer it for remote selection.`,
        );
        await this.readBackAfterRejection(deviceId, haId, channel, stateId, meta?.bshKey);
      } else if (typeof value === "boolean" && ctx.bshValues && ctx.bshValues.length > 0) {
        // A switch the appliance cannot be set to remotely (no On to switch on, or none of Off, Standby, MainsOff to
        // switch off): the user asked for
        // something — the answer goes to info, and the datapoint goes back to what the appliance really has.
        this.port.log.info(
          `Write to ${rel} not sent: the appliance cannot be switched ${value ? "on" : "off"} remotely.`,
        );
        await this.readBackAfterRejection(deviceId, haId, channel, stateId, meta?.bshKey);
      } else {
        const both = ambiguousCandidates(value, ctx.bshValues);
        if (both.length > 0 && channel !== "options") {
          // Two different programs end in the same word: the bare word names neither.
          this.port.log.warn(
            `Write to ${rel} not sent: "${String(value)}" matches ${both.length} programs — write one of: ${both.map(v => shortEnumIn(v, ctx.bshValues)).join(", ")}.`,
          );
        } else {
          this.port.log.debug(`Write to ${rel} ignored (no matching Home Connect command).`);
        }
      }
      // A momentary button goes back to false once Home Connect answered the press, taken or refused (fleet suite D9);
      // without an answer nothing is acknowledged (the fleet rule "a command is confirmed only by its counterpart").
      if (this.isMomentaryButton(channel, stateId) && answered) {
        await this.port.setStateChanged(rel, { val: false, ack: true });
      }
    } catch (e) {
      this.port.log.warn(`handling write to ${id} failed: ${errText(e)}`);
    }
  }

  /**
   * The BSH key an option goes out with: the key the ARMED program's definition
   * uses for this state id; the key on the object otherwise (a cache entry from
   * before the per-program keys, or no program armed).
   *
   * @param deviceId the id-safe device path segment
   * @param stateId the option's state id
   * @param fallback the key stored on the object
   * @returns the key to write with
   */
  private optionKeyFor(deviceId: string, stateId: string, fallback: string | undefined): string | undefined {
    const armed = this.host.programOptions.armedProgramByDeviceId.get(deviceId);
    const key = armed ? this.host.programOptions.programDefs.get(deviceId)?.[armed]?.keys?.[stateId] : undefined;
    return key ?? fallback;
  }

  /**
   * The BSH key of an option of the program that runs right now: while it runs or pauses, a change goes to it
   * (decision 7) — a hood keeps no selected program while its fan runs, so its fan level could not be changed
   * otherwise. A start value is none of them: it goes with the next start, which sends only the selected program's
   * options — a wish kept for one that only the running program knows would never go out and hide the appliance's value.
   *
   * @param deviceId the id-safe device path segment
   * @param stateId the option's state id
   * @returns the key, or undefined when no program runs or the running one does not let the option be set
   */
  private runningOptionKey(deviceId: string, stateId: string): string | undefined {
    if (!PROGRAM_RUNS.has(this.host.operationStateByDeviceId.get(deviceId) ?? "")) {
      return undefined;
    }
    const program = this.host.history.runningProgram.get(deviceId)?.key;
    const key =
      program === undefined
        ? undefined
        : this.host.programOptions.programDefs.get(deviceId)?.[program]?.keys?.[stateId];
    return key !== undefined && !START_VALUE_KEYS.has(key) ? key : undefined;
  }

  /**
   * Whether a state is a momentary button (a press carrying no lasting value).
   *
   * @param channel the state's channel
   * @param stateId the within-channel id
   * @returns whether it is a command / program-start / program-stop button
   */
  private isMomentaryButton(channel: string, stateId: string): boolean {
    return (
      channel === "commands" ||
      (channel === "programs" && (stateId === "start" || stateId === "stop")) ||
      (channel === "info" && stateId === "firmwareUpdate") ||
      (channel === "appFavorites" && /^f[0-9a-f]{8}\.start$/.test(stateId))
    );
  }

  /**
   * After the appliance rejected a write: read the affected resource back once
   * so the datapoint shows what the appliance really has (decision 8). A
   * setting comes from its single-setting endpoint; the program selection and
   * its options from `/programs/selected`, an option sent to the running program
   * from `/programs/active`, through the same path the sync uses. Costs one request per rejection; a script that stubbornly repeats a
   * rejected write pays two per attempt.
   *
   * @param deviceId the id-safe device path segment
   * @param haId the appliance's haId
   * @param channel the written state's channel
   * @param stateId the within-channel id
   * @param bshKey the written state's BSH key, if known
   * @param toActiveProgram whether the write went to the active program
   */
  private async readBackAfterRejection(
    deviceId: string,
    haId: string,
    channel: string,
    stateId: string,
    bshKey: string | undefined,
    toActiveProgram = false,
  ): Promise<void> {
    if (channel === "settings" && bshKey !== undefined) {
      const item = await this.port.apiGet(appliancePath(haId, `/settings/${encodeURIComponent(bshKey)}`));
      if (isRecord(item)) {
        await this.host.applyBshItem(deviceId, item, "values");
      }
      return;
    }
    if (channel === "options" || (channel === "programs" && stateId === "selectedProgram")) {
      // This read is its own "pass" for the stale-value check: only a stream value
      // newer than THIS request may win over its answer.
      this.host.passStartedAt.set(deviceId, Date.now());
      if (toActiveProgram) {
        await this.host.programOptions.applyActiveProgram(
          deviceId,
          await this.port.apiGet(appliancePath(haId, "/programs/active")),
          true,
        );
        return;
      }
      const selected = await this.port.apiGet(appliancePath(haId, "/programs/selected"));
      if (selected !== undefined) {
        // Value only — the program list is the live list's business (see syncPrograms).
        await this.host.programOptions.applySelectedProgram(deviceId, selected, []);
      }
    }
  }

  /**
   * Follow-up after a write was sent: a program change re-arms the option write
   * gate (from the cache; a definition is fetched only when missing); a program start the appliance rejected (409) is
   * retried without the option the refusal names, else once with defaults.
   *
   * @param channel the written state's channel
   * @param stateId the within-channel id
   * @param deviceId the id-safe device path segment
   * @param haId the appliance's haId
   * @param req the request that was sent
   * @param res the result, or undefined if nothing was sent
   */
  private async postWrite(
    channel: string,
    stateId: string,
    deviceId: string,
    haId: string,
    req: WriteRequest,
    res: JsonResult | undefined,
  ): Promise<void> {
    if (!res) {
      return;
    }
    if (channel === "programs" && stateId === "selectedProgram" && res.ok) {
      // Re-arm the write gate for the new program — from the cache, so a program
      // change normally costs no definition request at all. resolveWrite sends a
      // selection only with its key, the fallback is for the type alone.
      await this.host.programOptions.activateProgramOptions(deviceId, haId, req.body?.key ?? "");
      return;
    }
    if (channel === "programs" && stateId === "start") {
      const last = await this.retryWithoutRefused(req, res);
      if (last.res?.ok) {
        this.startWishes.delete(deviceId);
        return;
      }
      const options = last.req.body?.options;
      if (last.res?.status !== 409 || !last.req.body || !options) {
        return;
      }
      if (options.some(isSetDelay)) {
        // The program's defaults carry no delay: a retry without the options would start it at once.
        this.port.log.info(
          "Program did not start with the selected options — not retried without them, because a delayed start is set. Check the options and start again.",
        );
        return;
      }
      this.port.log.info("Program did not start with the selected options — retrying with defaults.");
      const retry = await this.port.apiWrite({ method: "PUT", path: req.path, body: { key: last.req.body.key } });
      if (retry?.ok) {
        this.startWishes.delete(deviceId);
      }
    }
  }

  /**
   * A program start refused for one option (#373, "… currently not available or writable"): which options the appliance
   * takes depends on its state right now, and only the refusal names the one it does not take. The start goes out again
   * without exactly that one — the user's other options stay. A set delay is never left out: the program would start at
   * once.
   *
   * @param req the refused start
   * @param res its answer
   * @returns the last start sent and its answer
   */
  async retryWithoutRefused(
    req: WriteRequest,
    res: JsonResult | undefined,
  ): Promise<{ req: WriteRequest; res: JsonResult | undefined }> {
    const left: string[] = [];
    while (res?.status === 409 && req.body?.options && left.length < MAX_OPTIONS_LEFT_OUT) {
      const named = new Set((res.description ?? "").split(/[^\w.]+/).map(word => word.replace(/\.+$/, "")));
      const refused = req.body.options.filter(o => named.has(o.key));
      if (refused.length === 0 || refused.some(isSetDelay)) {
        break;
      }
      const options = req.body.options.filter(o => !named.has(o.key));
      left.push(...refused.map(o => o.key));
      req = { ...req, body: { key: req.body.key, ...(options.length > 0 ? { options } : {}) } };
      res = await this.port.apiWrite(req);
    }
    if (left.length > 0 && res?.ok) {
      this.port.log.info(
        `The program started without ${left.join(", ")} — the appliance does not accept ${left.length > 1 ? "them" : "it"} right now.`,
      );
    }
    return { req, res };
  }

  /**
   * Keep a start value the user set before the start (see {@link START_VALUE_KEYS}).
   *
   * @param deviceId the id-safe device path segment
   * @param stateId the option's id
   * @param value the written value, in the datapoint's own form
   */
  private rememberStartWish(deviceId: string, stateId: string, value: ioBroker.StateValue): void {
    const wishes = this.startWishes.get(deviceId) ?? new Map<string, ioBroker.StateValue>();
    wishes.set(stateId, value);
    this.startWishes.set(deviceId, wishes);
  }

  /**
   * Collect the selected program's option values, resolved back to their BSH
   * values, to send with a program start.
   *
   * @param deviceId the id-safe device path segment
   * @returns the option key/value pairs for the start body
   */
  private async collectSelectedOptions(deviceId: string): Promise<Array<{ key: string; value: ioBroker.StateValue }>> {
    const result: Array<{ key: string; value: ioBroker.StateValue }> = [];
    const ids = this.host.programOptions.optionKeys.get(deviceId);
    if (!ids) {
      return result;
    }
    for (const id of ids) {
      const relId = `${deviceId}.options.${id}`;
      const meta = this.host.knownStates.get(relId);
      const key = this.optionKeyFor(deviceId, id, meta?.bshKey);
      if (!key) {
        continue;
      }
      const wish = this.startWishes.get(deviceId)?.get(id);
      const val = wish ?? (await this.port.getState(relId))?.val;
      if (val === null || val === undefined) {
        continue;
      }
      const values = familyOf(meta?.bshValues, key);
      const value = resolveValue(val, values, true, key);
      if (value !== undefined && value !== null) {
        result.push({ key, value });
      }
    }
    return result;
  }
}
