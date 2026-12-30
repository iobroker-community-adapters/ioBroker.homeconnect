// What the start brings up to date on the objects an older version stored — roles, units, value lists and names —,
// without a request to Home Connect (decisions 18 and 47).

import { type KnownState, type RANGE_KEYS, joinNames, metaSignature, sameName, stringOrUndef } from "./appliance-model";
import type { AdapterPort } from "./appliance-sync";
import { type Channels, PART_POSITIONS, channelName, partName } from "./channels";
import { LOCKABLE_DOOR_TYPES } from "./device-catalog";
import { errText } from "./err-text";
import { type I18nKey, tName } from "./i18n";
import type { ProgramHistory } from "./program-history";
import { FORMER_PROGRAM_UIDS } from "./program-uids";
import { isRecord } from "./pure-helpers";
import { isSwitchKey, switchRole, switchState } from "./switch-values";
import { DEFAULT_LABEL_LANGUAGE, catalogValues, ownValueLabel, programLabels, valueLabel } from "./value-labels";
import {
  type NameSource,
  type TransformedState,
  expandBshItem,
  numberRole,
  sharesShortValue,
  shortEnum,
  shortEnumIn,
} from "./value-transformer";
import { type Presentation, RUN_ENERGY, boundShown, presentationFor, toShown } from "./value-units";

/** The three counters of a program's statistics and their names. */
const STATISTICS_NAMES: ReadonlyArray<[string, I18nKey]> = [
  ["completed", "statCompleted"],
  ["started", "statStarted"],
  ["runtime", "statRuntime"],
];

/**
 * The form an older version stored a datapoint in, when it is not the current one: an on/off text (the key is a switch
 * now) or a number in the appliance's unit (the key shows another unit now).
 *
 * @param key the stored BSH key
 * @param common the stored `common`
 * @param rel the namespace-relative state id (the run summary's datapoints carry no key)
 * @returns what changes, or undefined when the stored form is the current one
 */
export function storedForm(
  key: string | undefined,
  common: Partial<ioBroker.StateCommon>,
  rel: string,
): { kind: "switch" } | { kind: "unit"; p: Presentation } | undefined {
  if (
    rel.endsWith(".history.latest.energy") &&
    common.type === "number" &&
    RUN_ENERGY.from.includes(common.unit ?? "")
  ) {
    return { kind: "unit", p: RUN_ENERGY };
  }
  if (key === undefined) {
    return undefined;
  }
  if (common.type === "string" && isSwitchKey(key)) {
    return { kind: "switch" };
  }
  const p = common.type === "number" ? presentationFor(key, common.unit) : undefined;
  // A number already in the unit it shows is in its current form. The water counter also takes "l" in (decision 45):
  // without this every start divided a stored 12,905 l by 1000 again (12.9 "l", measured 2026-10-20 on a washer-dryer).
  return p && common.unit !== p.unit ? { kind: "unit", p } : undefined;
}

/**
 * The unit, bounds and step of a stored number in its shown unit.
 *
 * @param common the stored `common`
 * @param p the presentation
 * @returns the fields to write
 */
function shownBounds(common: Partial<ioBroker.StateCommon>, p: Presentation): Partial<ioBroker.StateCommon> {
  const patch: Partial<ioBroker.StateCommon> = { unit: p.unit, role: shownRole(common, p.unit) };
  if (typeof common.min === "number") {
    patch.min = boundShown(common.min, p, "min");
  }
  if (typeof common.max === "number") {
    patch.max = boundShown(common.max, p, "max");
  }
  if (typeof common.step === "number") {
    patch.step = boundShown(common.step, p, "step");
  }
  return patch;
}

/**
 * The role a stored number carries in the unit it shows: the detailed role of its unit (`numberRole`) where it still
 * carries the plain one, any other role as it stands.
 *
 * @param common the stored `common`
 * @param unit the unit it shows
 * @returns the role
 */
export function shownRole(common: Partial<ioBroker.StateCommon>, unit: string | undefined): string | undefined {
  return common.role === "value" || common.role === "level" ? numberRole(unit, common.write === true) : common.role;
}

/** What StoredObjects needs of the appliance sync. */
export interface StoredObjectsHost {
  /** device id → haId, for routing writes back to the appliance. */
  readonly haIdByDeviceId: Map<string, string>;
  /** Namespace-relative state id → its BSH key + candidate values; also gates object creation. */
  readonly knownStates: Map<string, KnownState>;
  /** device id → its appliance type ("WasherDryer", …) — drives the catalog (events, door form, programs). */
  readonly typeByDeviceId: Map<string, string>;
  /** Strip the instance namespace off a full id (`homeconnect.0.dev.channel.state` → `dev.channel.state`). */
  relId(fullId: string): string;
  /**
   * Bring a known state's display name and desc up to date — once, guarded by the in-memory record, so it never turns
   * into per-event object churn.
   */
  refreshLabel(fullId: string, known: KnownState, common: ioBroker.StateCommon, nameSource: NameSource): Promise<void>;
  /** The decoded program records: history, statistics, last run. */
  readonly history: Pick<ProgramHistory, "moveStatistics" | "programKeyFor" | "statisticsSegment">;
  /** The channels of a device tree and the folders of its numbered parts. */
  readonly channels: Pick<Channels, "nestedChannelName" | "partFolders">;
}

/** What the start brings up to date on the stored objects. */
export class StoredObjects {
  /**
   * @param port what it uses of the injected adapter capabilities
   * @param host what it uses of the appliance sync
   */
  constructor(
    private readonly port: Pick<
      AdapterPort,
      | "extendObject"
      | "getForeignObjects"
      | "getObject"
      | "getState"
      | "language"
      | "log"
      | "namespace"
      | "setForeignObject"
      | "setState"
    >,
    private readonly host: StoredObjectsHost,
  ) {}

  /**
   * Statistics an older version kept under `program<number>`, or under the name a corrected table entry gave
   * (FORMER_PROGRAM_UIDS), move to the program's name as soon as the program table names the number (decision 43)
   * — at start, from the stored tree: the appliance sends a program's counters again only when that program has
   * run, and until then the datapoints would stay where they were.
   */
  async nameNumberedStatistics(): Promise<void> {
    for (const id of [...this.host.knownStates.keys()]) {
      const match = /^([^.]+)\.statistics\.([a-z0-9]+)\.completed$/.exec(id);
      if (!match) {
        continue;
      }
      const [, deviceId, segment] = match;
      const numbered = /^program(\d+)$/.exec(segment);
      // A segment an older table named (FORMER_PROGRAM_UIDS) stands for its number, too.
      const former = Object.entries(FORMER_PROGRAM_UIDS[this.host.typeByDeviceId.get(deviceId) ?? ""] ?? {}).find(
        ([, key]) => shortEnum(key) === segment,
      );
      const uid = numbered ? Number(numbered[1]) : former ? Number(former[0]) : undefined;
      if (uid === undefined) {
        continue;
      }
      const key = this.host.history.programKeyFor(deviceId, uid);
      if (!key || this.host.history.statisticsSegment(deviceId, uid) === segment) {
        continue;
      }
      await this.host.history.moveStatistics(deviceId, uid, segment);
      const channel = `${deviceId}.statistics.${this.host.history.statisticsSegment(deviceId, uid)}`;
      const label = programLabels(key);
      try {
        await this.port.extendObject(channel, { common: { name: label } });
        for (const [counter, name] of STATISTICS_NAMES) {
          await this.port.extendObject(`${channel}.${counter}`, { common: { name: joinNames(label, tName(name)) } });
        }
      } catch (e) {
        this.port.log.debug(`naming the statistics of ${channel} failed: ${errText(e)}`);
      }
    }
  }

  /**
   * Turn every setting an older version stored as writable without a definition from Home Connect read-only — at
   * start, without a cloud request: a value the stream sent first never comes with a definition, so no sync would
   * ever touch its metadata again (decision 27, krobi 2026-12-15 16:15).
   *
   * @param ungranted relative id → the read-only fields of each such setting
   */
  async makeUngrantedSettingsReadOnly(ungranted: ReadonlyMap<string, Partial<ioBroker.StateCommon>>): Promise<void> {
    for (const [rel, patch] of ungranted) {
      try {
        await this.port.extendObject(rel, { common: patch });
      } catch (e) {
        this.port.log.debug(`making ${rel} read-only failed: ${errText(e)}`);
      }
    }
  }

  /**
   * Give every number an older version stored with the plain role (`value`, `level`) the detailed role of its unit
   * (round 123, D08 duration-role / quantity-role) — at start, without a cloud request: an option or a run value comes
   * from the stored program definitions, so no sync would ever touch its role again.
   *
   * @param plainRoles relative id → stored `common` of every number with a plain role its unit refines
   * @param oldForms the datapoints {@link bringOldFormsUpToDate} converts (they take their role there)
   */
  async bringRolesUpToDate(
    plainRoles: ReadonlyMap<string, Partial<ioBroker.StateCommon>>,
    oldForms: ReadonlyMap<string, unknown>,
  ): Promise<void> {
    for (const [rel, common] of plainRoles) {
      // A number that changes its unit takes its role with the new unit there.
      if (oldForms.has(rel)) {
        continue;
      }
      try {
        await this.port.extendObject(rel, { common: { role: shownRole(common, common.unit) } });
      } catch (e) {
        this.port.log.debug(`giving ${rel} its role failed: ${errText(e)}`);
      }
    }
  }

  /**
   * Bring every datapoint an older version stored in another form to the current one, object and value, without a
   * single cloud request (decision 47): an on/off text becomes a switch ("on" → true), a number in the appliance's
   * unit its shown unit (2,011,440 s → 558.7 h). The same datapoint lives on — its id, and what hangs on it, stay. An
   * appliance that is off reports nothing for hours; without this its tree would show the old number under the new
   * unit, or a text in a boolean, until it does.
   *
   * @param oldForms relative id → stored `common` and known state of every datapoint in an older form
   */
  async bringOldFormsUpToDate(
    oldForms: ReadonlyMap<string, { common: Partial<ioBroker.StateCommon>; known: KnownState }>,
  ): Promise<void> {
    for (const [rel, { common, known }] of oldForms) {
      const form = storedForm(known.bshKey, common, rel);
      if (form === undefined) {
        continue;
      }
      try {
        const patch: Partial<ioBroker.StateCommon> =
          form.kind === "switch"
            ? { type: "boolean", role: switchRole(known.bshKey ?? "", common.write === true), def: false }
            : shownBounds(common, form.p);
        if (form.kind === "switch") {
          await this.replaceWithout(rel, ["states"], patch);
        } else {
          await this.port.extendObject(rel, { common: patch });
        }
        const val = (await this.port.getState(rel))?.val;
        const shown =
          form.kind === "switch"
            ? typeof val === "string"
              ? switchState(val)
              : undefined
            : typeof val === "number"
              ? toShown(val, form.p)
              : undefined;
        if (shown !== undefined) {
          await this.port.setState(rel, { val: shown, ack: true });
        }
        const now: Partial<ioBroker.StateCommon> = { ...common, ...patch };
        if (form.kind === "switch") {
          delete now.states;
          known.hasStates = false;
        }
        known.type = now.type;
        known.unit = now.unit;
        known.metaSig = metaSignature(now, { bshKey: known.bshKey, bshValues: known.bshValues });
      } catch (e) {
        this.port.log.debug(`bringing ${rel} to its current form failed: ${errText(e)}`);
      }
    }
  }

  /**
   * Write an object once more, whole, without some of its `common` fields. A merge can only null a field, and
   * js-controller 7.2.2 keeps the `null` — an updated datapoint would then differ from the one a fresh installation
   * creates (the upgrade suite of the inventory run compares every field). Everything else on the object stays, what
   * hangs on it (`custom`) included; an object that carries none of them is not written.
   *
   * @param rel the namespace-relative state id
   * @param drop the `common` fields to take away
   * @param patch `common` fields to set in the same write
   * @returns the object's `common` as it stands now, undefined when there is no object
   */
  async replaceWithout(
    rel: string,
    drop: readonly ("states" | "unit" | (typeof RANGE_KEYS)[number])[],
    patch: Partial<ioBroker.StateCommon> = {},
  ): Promise<Partial<ioBroker.StateCommon> | undefined> {
    const obj = await this.port.getObject(rel);
    if (!obj) {
      return undefined;
    }
    const common: Partial<ioBroker.StateCommon> = { ...(obj.common as Partial<ioBroker.StateCommon>), ...patch };
    if (Object.keys(patch).length === 0 && drop.every(field => common[field] === undefined)) {
      return common;
    }
    for (const field of drop) {
      delete common[field];
    }
    await this.port.setForeignObject(`${this.port.namespace}.${rel}`, {
      ...obj,
      common,
    } as unknown as ioBroker.SettableObject);
    return common;
  }

  /**
   * Give every stored value list the adapter's own labels in the system language, and an enum an older
   * version stored without a list the catalogue's list — without a single cloud request (decisions 41, 42).
   * A list is otherwise rebuilt only when a definition or an answer carries its datapoint again, and Home
   * Connect sends an option only in the state and program it belongs to (measured 2026-09-29: the
   * washer-dryer's definitions carried no temperature at all while it was idle), so an update left such a
   * datapoint with the labels an older version stored ("Cold" on a German installation), or with no list,
   * for good. A value the table does not know keeps the label it has; an existing list keeps its set of
   * values — which values a list holds stays the definitions' business.
   *
   * @param storedLists relative id → stored `common` and known state of every text datapoint of a BSH key
   */
  async refreshValueLabels(
    storedLists: ReadonlyMap<string, { common: Partial<ioBroker.StateCommon>; known: KnownState }>,
  ): Promise<void> {
    const lang = this.port.language ?? DEFAULT_LABEL_LANGUAGE;
    for (const [rel, { common, known }] of storedLists) {
      if (!isRecord(common.states)) {
        await this.fillCatalogList(rel, common, known, lang);
        continue;
      }
      const stored = common.states;
      const states: Record<string, string> = { ...stored };
      let changed = false;
      const relabel = (short: string, wanted: string | undefined): void => {
        if (wanted !== undefined && typeof stored[short] === "string" && stored[short] !== wanted) {
          states[short] = wanted;
          changed = true;
        }
      };
      const values = known.bshValues ?? [];
      if (values.length > 0) {
        for (const v of values) {
          for (const short of new Set([shortEnumIn(v, values), shortEnum(v)])) {
            const label = stored[short];
            // The transformer's rule: own label, else the stored (cloud) one — never the bare short value.
            relabel(short, valueLabel(v, lang, label !== short ? label : undefined, known.bshKey));
          }
        }
      } else {
        // A read-only list stores no full values; its short value still ends like the full one,
        // which is all the own table looks at. Without a row the label stays as it is.
        for (const short of Object.keys(stored)) {
          relabel(short, ownValueLabel(short, lang));
        }
      }
      if (!changed) {
        continue;
      }
      try {
        await this.port.extendObject(rel, { common: { states } });
        // The stored object carries the new labels now: the next sync must not take them for a change.
        known.metaSig = metaSignature({ ...common, states }, { bshKey: known.bshKey, bshValues: known.bshValues });
      } catch (e) {
        this.port.log.debug(`relabelling the values of ${rel} failed: ${errText(e)}`);
      }
    }
  }

  /**
   * The catalogue's list for an enum an older version stored without one, built the way the transformer
   * builds it for a value without a cloud list (catalogue, then every value the datapoint carried). A key
   * the catalogue names only in the local appliance descriptions needs the prefix of a real value; the
   * stored full values lend it, and without one the datapoint waits for its next value.
   *
   * @param rel the namespace-relative state id
   * @param common the stored `common`
   * @param known its in-memory record
   * @param lang the system language
   */
  private async fillCatalogList(
    rel: string,
    common: Partial<ioBroker.StateCommon>,
    known: KnownState,
    lang: string,
  ): Promise<void> {
    const key = known.bshKey ?? "";
    const carried = [...(known.bshValues ?? []), ...(known.seenValues ?? [])];
    const catalogue = catalogValues(key, carried[0]);
    if (catalogue === undefined) {
      return;
    }
    const full = [...catalogue, ...carried.filter(v => !catalogue.includes(v))];
    // Options and run values stay on the plain tail, every other list is list-unique (as in the transformer).
    const shortOf = (v: string): string => (sharesShortValue(key) ? shortEnum(v) : shortEnumIn(v, full));
    const states = Object.fromEntries(full.map(v => [shortOf(v), valueLabel(v, lang, undefined, key)]));
    try {
      await this.port.extendObject(rel, { common: { states } });
      known.hasStates = true;
      known.metaSig = metaSignature({ ...common, states }, { bshKey: known.bshKey, bshValues: known.bshValues });
    } catch (e) {
      this.port.log.debug(`giving ${rel} its list of values failed: ${errText(e)}`);
    }
  }

  /**
   * Bring datapoints an older version created up to the current naming, without
   * a single cloud request: before v1.14.0 a state's name was the bare id and it
   * carried no desc, and only the datapoints the appliance happens to report
   * right now pass through the sync that would fix them. An appliance that is
   * switched off, and every event datapoint, would keep its bare id forever.
   *
   * A stored name that is NOT the bare id came from the cloud (older versions
   * had no derived labels at all) — it is kept and marked `api`, so a derived
   * label never replaces it later, unless the adapter has a name of its own,
   * which wins.
   *
   * The label is derived through {@link expandBshItem}, not `transformItem`: one
   * BSH key can carry SEVERAL datapoints (a door status becomes `doorOpen` +
   * `doorLocked`, the operation state additionally feeds `programRunning`), and
   * each of them owns its own name and explanation. Going through the 1:1
   * transform gave every one of them the label of the source item — two
   * datapoints of the same channel ended up with the same name and lost their
   * description (found and measured in the 2026-09-04 audit).
   */
  async refreshLegacyLabels(): Promise<void> {
    for (const [rel, known] of this.host.knownStates) {
      if (known.bshKey === undefined) {
        continue;
      }
      const t = this.expandedLabelFor(rel, known.bshKey);
      if (!t) {
        continue;
      }
      const stored = known.name;
      if (known.nameSource !== undefined) {
        // Already stamped by this version: the normal precedence decides, and a
        // repaired object finds nothing left to change (no write per start).
        await this.host.refreshLabel(rel, known, t.common, t.nameSource);
        continue;
      }
      // Written before v1.14.0: a name that is not the bare id came from the
      // cloud (older versions had no derived labels) — keep it and mark it, so
      // a derived label never replaces it.
      // A name of OURS wins over one the cloud once delivered: it reaches every
      // language, the cloud name only the one that was set back then. A fallback
      // name does NOT — it carries the source "derived" precisely so that this
      // rule keeps a cloud text in an existing tree.
      const fromCloud =
        t.nameSource !== "i18n" && typeof stored === "string" && stored !== rel.slice(rel.lastIndexOf(".") + 1);
      await this.host.refreshLabel(
        rel,
        known,
        fromCloud ? { ...t.common, name: stored } : t.common,
        fromCloud ? "api" : t.nameSource,
      );
    }
  }

  /**
   * The transformed state that belongs to THIS datapoint id — the piece the
   * label repair needs. A BSH key expands to one state most of the time, but a
   * door status and the operation state expand to several, each with its own
   * name and explanation; only the one whose `channel.id` matches may lend its
   * label to this datapoint.
   *
   * A device whose stored `native` carries no appliance type yet (an early tree
   * whose appliance has been offline since) cannot say whether its door locks,
   * so `doorLocked` is not among the expanded states and this returns nothing:
   * the datapoint is then left exactly as it stands. Repairing it needs the
   * type, and the next sync of a reachable appliance persists that.
   *
   * @param rel the namespace-relative state id (`<device>.<channel>.<id>`)
   * @param bshKey the BSH key stored in the datapoint's native
   * @returns the matching transformed state, or undefined when none matches
   */
  private expandedLabelFor(rel: string, bshKey: string): TransformedState | undefined {
    const parts = rel.split(".");
    if (parts.length < 3) {
      return undefined;
    }
    const lockableDoor = LOCKABLE_DOOR_TYPES.has(this.host.typeByDeviceId.get(parts[0] ?? "") ?? "");
    const within = parts.slice(1).join(".");
    return expandBshItem({ key: bshKey, value: undefined }, lockableDoor).find(t => `${t.channel}.${t.id}` === within);
  }

  /**
   * Give the appliance channels their translated names — the channels of a tree
   * built by an older version still carry the bare id ("events", "status"), and
   * nothing else ever revisits a channel object that exists. The channels of the runs
   * and of the programs' statistics too: the appliance reports them only after a run.
   */
  async refreshChannelNames(): Promise<void> {
    try {
      const channels = await this.port.getForeignObjects(`${this.port.namespace}.*`, "channel");
      for (const [fullId, obj] of Object.entries(channels)) {
        const rel = this.host.relId(fullId);
        const parts = rel.split(".");
        // Only the per-appliance channels: the instance's own (auth, info) come
        // from the manifest and are named there, and a tree that is no appliance
        // of this run (a legacy tree, the old half of a move) is not ours to name.
        if (!this.host.haIdByDeviceId.has(parts[0] ?? "")) {
          continue;
        }
        const fresh =
          parts.length === 2
            ? channelName(parts[1])
            : parts.length === 3
              ? (this.storedPartName(rel, obj) ?? this.host.channels.nestedChannelName(parts[0], parts[1], parts[2]))
              : undefined;
        if (fresh === undefined || sameName(obj.common?.name, fresh)) {
          continue;
        }
        await this.port.extendObject(rel, { type: "channel", common: { name: fresh }, native: {} });
      }
    } catch (e) {
      this.port.log.debug(`refreshing the channel names failed: ${errText(e)}`);
    }
  }

  /**
   * The name of a numbered part's folder from what its object remembers: the position in `native`, or the label the
   * user gave the part, which stands in the name itself (a plain text; every name of the adapter's is a translation).
   *
   * @param rel the namespace-relative channel id
   * @param obj the stored channel
   * @returns its name, or undefined when the channel is no part's folder
   */
  private storedPartName(rel: string, obj: ioBroker.Object): ioBroker.StringOrTranslated | undefined {
    const [, folder, number] = rel.split(".");
    const native = (obj.native ?? {}) as Record<string, unknown>;
    const field = Object.keys(native).find(k => native[k] === number);
    if (folder === undefined || field === undefined) {
      return undefined;
    }
    const position = stringOrUndef(native[`${field}Selector`]);
    // A part with a position (a zone, a cavity) has no name of the user's: a plain text there is an older version's.
    const label = PART_POSITIONS[folder] ? undefined : stringOrUndef(obj.common?.name);
    this.host.channels.partFolders.set(rel, { position, label });
    return label ?? partName(folder, number, position);
  }
}
