// The definition of each setting — whether and how it can be written (decision 27) —, read once and kept in the device
// object.

import { appliancePath } from "./appliance-model";
import type { AdapterPort } from "./appliance-sync";
import { errText } from "./err-text";
import type { ProgramOptions } from "./program-options";
import { isRecord } from "./pure-helpers";

/**
 * The generation of the cached setting definitions, as for the programs. A definition is read once and kept, so a range
 * Home Connect changes (a firmware update of the appliance) never reached an existing installation; an entry of an older
 * generation is read once more after an update and serves until then. 1: the first with a number.
 */
const SETTING_DEF_GENERATION = 1;

/**
 * The static half of one setting's definition — everything the settings LIST does
 * not carry. `GET /settings` answers `{key, name, value, unit}`; the type, the
 * allowed values and the numeric bounds live only in `GET /settings/{key}`
 * (measured at a live installation on 2026-09-12: all 17 settings datapoints had
 * a unit but no min/max/step, and each writable enum listed exactly one candidate
 * value — its own current one, which made switching it impossible).
 *
 * Only the static fields are cached: the VALUE always comes from the list, so a
 * restart never serves a stale reading.
 */
export interface SettingDef {
  /** The allowed values, the bounds and the access, as Home Connect sends them. */
  constraints?: Record<string, unknown>;
  /** The type Home Connect names. */
  type?: string;
  /** The generation it was read in (see {@link SETTING_DEF_GENERATION}); absent on an entry of an older version. */
  v?: number;
}

/** What SettingDefinitions needs of the appliance sync. */
export interface SettingDefinitionsHost {
  /** Set by `stop`: the adapter is shutting down. */
  readonly stopped: boolean;
  /** The programs of the appliances, their definitions and the options that can be written. */
  readonly programOptions: Pick<ProgramOptions, "mayFetchDef" | "noteDefMiss">;
}

/** Whether and how a setting can be written. */
export class SettingDefinitions {
  /**
   * device id → setting key → its static definition, persisted in the device
   * object's native. Fetched once per setting per appliance; every later start
   * and re-sync costs nothing, until {@link SETTING_DEF_GENERATION} counts up. The cache
   * stores the raw definition (type, constraints), not a transformed shape.
   */
  readonly settingDefs = new Map<string, Record<string, SettingDef>>();
  /** Appliances whose setting cache has unsaved entries — persisted once per sync, not per setting. */
  readonly settingDefsDirty = new Set<string>();

  /**
   * @param port what it uses of the injected adapter capabilities
   * @param host what it uses of the appliance sync
   */
  constructor(
    private readonly port: Pick<AdapterPort, "apiGet" | "errorBudgetLeft" | "extendObject" | "log">,
    private readonly host: SettingDefinitionsHost,
  ) {}

  /**
   * Whether Home Connect described a setting as writable: its definition is there and does not mark it read-only
   * (decision 27). Without a definition a setting is read-only.
   *
   * @param deviceId the id-safe device path segment
   * @param bshKey the setting's BSH key
   * @returns whether the setting may be written
   */
  settingGranted(deviceId: string, bshKey: string | undefined): boolean {
    const def = bshKey === undefined ? undefined : this.settingDefs.get(deviceId)?.[bshKey];
    return def !== undefined && def.constraints?.access !== "read";
  }

  /**
   * Complete one settings list entry with the fields only the single-setting
   * endpoint carries (type, allowed values, bounds) — see {@link SettingDef}.
   *
   * Without them a writable enum ends up with its own current value as the ONLY
   * write candidate, so the adapter cannot switch it (an appliance sitting at
   * `off` could not be turned on), and a numeric setting reaches Admin/VIS with
   * no range at all.
   *
   * One request per setting per appliance and generation ({@link SETTING_DEF_GENERATION}), then never again — the
   * cache lives in the device object's native. **Strictly sequential**, like
   * {@link ProgramOptions.syncProgramDefs}; the transport's 100 ms minimum gap keeps the burst
   * limit (10/s, whose 429 arrives with no `Retry-After`) out of reach, and a 429
   * would still land in the transport's existing rate pause. A transient failure
   * leaves the entry uncached and is retried on a later sync rather than being
   * remembered as "has none"; a refusal for good waits FAILED_DEF_RETRY_MS.
   *
   * @param deviceId the id-safe device path segment
   * @param haId the appliance's haId
   * @param raw the raw settings list entry
   * @returns the entry, with the definition fields merged in when available
   */
  async withSettingDef(deviceId: string, haId: string, raw: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (typeof raw.key !== "string") {
      return raw;
    }
    const cached = this.settingDefs.get(deviceId) ?? {};
    this.settingDefs.set(deviceId, cached);
    if (
      (cached[raw.key]?.v ?? 0) < SETTING_DEF_GENERATION &&
      this.host.programOptions.mayFetchDef(deviceId, raw.key) &&
      this.port.errorBudgetLeft()
    ) {
      const path = appliancePath(haId, `/settings/${encodeURIComponent(raw.key)}`);
      const single = await this.port.apiGet(path);
      if (isRecord(single)) {
        cached[raw.key] = {
          constraints: isRecord(single.constraints) ? single.constraints : undefined,
          type: typeof single.type === "string" ? single.type : undefined,
          v: SETTING_DEF_GENERATION,
        };
        this.settingDefsDirty.add(deviceId);
      } else {
        this.host.programOptions.noteDefMiss(deviceId, raw.key, path);
      }
    }
    // An entry of an older version serves until the new reading is in.
    const def = cached[raw.key];
    if (!def) {
      return raw;
    }
    // The list owns the value; the cache owns only the static fields.
    return { ...raw, ...(def.type === undefined ? {} : { type: def.type }), constraints: def.constraints };
  }

  /**
   * Persist the setting definitions of one appliance — once per sync, not per
   * setting, and only when something was actually fetched.
   *
   * @param deviceId the id-safe device path segment
   */
  async persistSettingDefs(deviceId: string): Promise<void> {
    if (this.host.stopped || !this.settingDefsDirty.delete(deviceId)) {
      return;
    }
    try {
      // Internal attribute on the device object (not a datapoint): survives restarts.
      await this.port.extendObject(deviceId, { native: { settingDefs: this.settingDefs.get(deviceId) ?? {} } });
    } catch (e) {
      // Keeping it uncached costs one fetch per setting on the next start — far
      // better than remembering a definition the database never accepted.
      this.settingDefsDirty.add(deviceId);
      this.port.log.debug(`persisting the setting definition cache of ${deviceId} failed: ${errText(e)}`);
    }
  }
}
