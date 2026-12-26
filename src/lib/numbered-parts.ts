// The numbered parts of an appliance (core decision H-15): a part whose number is a segment of its own in the Home
// Connect key and that has several values gets a folder of its own in the channel of its kind — every cooking zone under
// `zones` (`Cooking.Hob.Status.Zone.500.PowerLevel` → `zones.500.powerLevel`), every favourite under `favorites`
// (`BSH.Common.Setting.Favorite.001.Name` → `favorites.001.name`), a second cavity, the presets of a refrigerator and
// scheduled tasks the same way. Its id is the appliance's number, its name the position or the label. Events stay single
// datapoints under `events` — an event key is no part value here; an oven's event of one cavity carries the cavity in
// its name and finds its texts without the number (cavityEvent). The dosing tanks of a washer carry their number inside
// a name (`…Setting.IDos1BaseLevel`), so they stay settings. Pure: which key belongs to which part, nothing else.

import type { I18nKey } from "./i18n";

/** Where a value of a numbered part lives, and what the value is. */
export interface PartValue {
  /** The channel path below the appliance, e.g. `zones.500`. */
  channel: string;
  /** The datapoint id within the part's folder, e.g. `powerLevel`. */
  id: string;
  /** The channel of the part's kind, e.g. `zones`. */
  folder: string;
  /** The part, e.g. `Zone`. */
  part: string;
  /** What stands before the part in the key, with a dot at its end (`Light.`, `Server.`), else empty. */
  group: string;
  /** The appliance's number of the part, e.g. `500`. */
  number: string;
  /** What the value is, below the part, e.g. `PowerLevel` or `RemainingProgramTime.AutoCounting`. */
  field: string;
  /** The key with the number replaced by `<n>` — under it the tables carry what holds for every number. */
  pattern: string;
}

/** `<family>.<Status|Setting>.[<group>.]<Part>.<number>.<field>`; a flex zone's surface has a number of its own kind. */
const PART_KEY = /^(.+\.(?:Status|Setting)\.((?:[A-Za-z]+\.)*?)([A-Za-z]+)\.)(\d{1,3}|F\d{2})\.(.+)$/;

/** The channel of the cavities — an event of one cavity is named by it, like a value in it. */
const CAVITIES = "cavities";

/**
 * The parts whose channel is not simply the part's name with an "s". The numbered cameras stand in the one channel
 * `camera`, next to what the adapter offers for all of them (the button that fetches their pictures).
 */
const FOLDERS: Readonly<Record<string, string>> = { Cavity: CAVITIES, Camera: "camera" };

/** The parts that only the word before them names: `Favorite.Group.001` is a group of favourites. */
const NAMED_WITH_GROUP: Readonly<Record<string, string>> = { "Favorite.Group": "FavoriteGroup" };

/** The name of a numbered part with its number in it, by the channel of its kind. */
export const PART_NAMES: Readonly<Record<string, I18nKey>> = {
  zones: "partZone",
  favorites: "partFavorite",
  favoriteGroups: "partFavoriteGroup",
  cavities: "partCavity",
  cavityDoors: "partCavityDoor",
  camera: "partCamera",
  presets: "partPreset",
  scheduledTasks: "partScheduledTask",
};

/** The parts that report a single value: one datapoint needs no folder, it stays where its kind puts it. */
const SINGLE_VALUE_PARTS: ReadonlySet<string> = new Set(["IceMaker"]);

/**
 * The value ids the adapter names itself: Home Connect calls what a favourite does at a press its "functionality"
 * (krobi 2026-12-16 10:51, in English: "something sensible", on the name of this datapoint).
 */
const OWN_IDS: Readonly<Record<string, string>> = { "Favorite.Functionality": "action" };

/** What only serves to draw a cooktop: a zone's shape, place and size. */
const DRAWING_FIELDS: ReadonlySet<string> = new Set(["Shape", "Position", "Length", "LengthX", "LengthY"]);

/**
 * The value that names the same thing for the whole appliance, by the field of a part's value: a zone's remaining time
 * is a remaining time. Texts, units and value lists of a part's value are that value's, unless the part has its own.
 */
const SAME_VALUE: Readonly<Record<string, string>> = {
  ActiveProgram: "BSH.Common.Root.ActiveProgram",
  AlarmClock: "BSH.Common.Setting.AlarmClock",
  BaseProgram: "BSH.Common.Option.BaseProgram",
  DoorState: "BSH.Common.Status.DoorState",
  Duration: "BSH.Common.Option.Duration",
  ElapsedProgramTime: "BSH.Common.Option.ElapsedProgramTime",
  "ElapsedProgramTime.AutoCounting": "BSH.Common.Option.ElapsedProgramTime.AutoCounting",
  HeatupProgress: "Cooking.Oven.Option.HeatupProgress",
  OperationState: "BSH.Common.Status.OperationState",
  ProgramName: "BSH.Common.Option.ProgramName",
  ProgramProgress: "BSH.Common.Option.ProgramProgress",
  RemainingProgramTime: "BSH.Common.Option.RemainingProgramTime",
  "RemainingProgramTime.AutoCounting": "BSH.Common.Option.RemainingProgramTime.AutoCounting",
  SelectedProgram: "BSH.Common.Root.SelectedProgram",
  SetpointTemperature: "Cooking.Oven.Option.SetpointTemperature",
  StartInRelative: "BSH.Common.Option.StartInRelative",
};

/** An oven's event of one cavity: `Cooking.Oven.Event.Cavity.001.ProgramFinished`. */
const CAVITY_EVENT = /^(.+\.Event\.Cavity\.)(\d{3})\.(.+)$/;

/**
 * The events of a cavity the Home Connect app also names without one, by what stands behind the cavity's number. The
 * other events of a cavity it names only this way.
 */
export const EVENT_WITHOUT_CAVITY: Readonly<Record<string, string>> = {
  AlarmClockElapsed: "BSH.Common.Event.AlarmClockElapsed",
  ApplianceModuleError: "Cooking.Oven.Event.ApplianceModuleError",
  BakingSensorProgramAborted: "Cooking.Oven.Event.BakingSensorProgramAborted",
  CavityHeatup: "Cooking.Oven.Event.CavityHeatup",
  CavityTemperatureTooHigh: "Cooking.Oven.Event.CavityTemperatureTooHigh",
  CloseFrontPanel: "Cooking.Oven.Event.CloseFrontPanel",
  DescalingRequest: "Cooking.Oven.Event.DescalingRequest",
  EmptyWaterContainer: "Cooking.Oven.Event.EmptyWaterContainer",
  FastPreheatFinished: "Cooking.Oven.Event.FastPreheatFinished",
  ForceFlushing: "Cooking.Oven.Event.ForceFlushing",
  InsertWaterContainer: "Cooking.Oven.Event.InsertWaterContainer",
  MeatprobeIncompatibleOperation: "Cooking.Oven.Event.MeatprobeIncompatibleOperation",
  OperatingTimeLimitReached: "Cooking.Oven.Event.OperatingTimeLimitReached",
  OvenLockWhileCoolingDown: "Cooking.Oven.Event.OvenLockWhileCoolingDown",
  ProgramAborted: "BSH.Common.Event.ProgramAborted",
  ProgramFinished: "BSH.Common.Event.ProgramFinished",
  RegularPreheatFinished: "Cooking.Oven.Event.RegularPreheatFinished",
  SubsequentCookingRequest: "Cooking.Oven.Event.SubsequentCookingRequest",
};

/**
 * Join key segments into one speaking camelCase id: ["Light", "Power"] → "lightPower".
 *
 * @param segments the key segments
 * @returns the id
 */
function camel(segments: readonly string[]): string {
  const joined = segments.map(s => s.charAt(0).toUpperCase() + s.slice(1)).join("");
  return joined.charAt(0).toLowerCase() + joined.slice(1);
}

/**
 * The numbered part a key's value belongs to.
 *
 * @param key the fully-qualified BSH key
 * @returns the part and the value's place in it, or undefined when the key belongs to no numbered part
 */
export function partValue(key: string): PartValue | undefined {
  const m = PART_KEY.exec(key);
  if (!m || SINGLE_VALUE_PARTS.has(m[3])) {
    return undefined;
  }
  const [, head, before, last, number, field] = m;
  const own = NAMED_WITH_GROUP[`${before}${last}`];
  const [group, part] = own === undefined ? [before, last] : ["", own];
  const folder = FOLDERS[part] ?? `${camel([part])}s`;
  return {
    channel: `${folder}.${number}`,
    id: OWN_IDS[`${part}.${field}`] ?? camel([...group.split("."), ...field.split(".")]),
    folder,
    part,
    group,
    number,
    field,
    pattern: `${head}<n>.${field}`,
  };
}

/**
 * The cavity an event belongs to.
 *
 * @param key the fully-qualified BSH key
 * @returns the cavity, the key without its number and the name the app gives the event besides, or undefined for every
 *   other key
 */
export function cavityEvent(
  key: string,
): { folder: string; number: string; pattern: string; same: string | undefined } | undefined {
  const m = CAVITY_EVENT.exec(key);
  return m
    ? { folder: CAVITIES, number: m[2], pattern: `${m[1]}<n>.${m[3]}`, same: EVENT_WITHOUT_CAVITY[m[3]] }
    : undefined;
}

/**
 * Whether a part's value is the position its folder is named by (`ZoneSelector`, `CavitySelector`) — it becomes the
 * folder's name and no datapoint.
 *
 * @param value the part's value
 * @returns whether it is the position
 */
export function isPartPosition(value: PartValue): boolean {
  return value.field === `${value.part}Selector`;
}

/**
 * Whether a part's value never becomes a datapoint: the position that names the folder, what only serves to draw a
 * cooktop, and everything of a flex zone's partial surfaces (F00 to F55), which report nothing but their drawing and
 * their state.
 *
 * @param value the part's value
 * @returns whether it is left out
 */
export function isPartValueLeftOut(value: PartValue): boolean {
  return (
    isPartPosition(value) || value.number.startsWith("F") || (value.part === "Zone" && DRAWING_FIELDS.has(value.field))
  );
}

/**
 * The keys a table is asked with for one key, the most telling first: the key itself, the key without its number, and
 * the value or event that names the same thing for the whole appliance.
 *
 * @param key the fully-qualified BSH key
 * @returns the keys to look up
 */
export function lookupKeys(key: string): readonly string[] {
  const value = partValue(key);
  if (!value) {
    const event = cavityEvent(key);
    return event ? [key, event.pattern, ...(event.same === undefined ? [] : [event.same])] : [key];
  }
  // A value of a group (`Server.Cavity.001.DoorState`) stands next to the part's own one and is named by its id.
  const same = value.group === "" ? SAME_VALUE[value.field] : undefined;
  return same === undefined ? [key, value.pattern] : [key, value.pattern, same];
}

/**
 * The entry a table keyed by BSH keys has for a key — for a numbered part also the one that holds for every number.
 *
 * @param table the table
 * @param key the fully-qualified BSH key
 * @returns the entry, or undefined
 */
export function lookUp<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  for (const k of lookupKeys(key)) {
    if (table[k] !== undefined) {
      return table[k];
    }
  }
  return undefined;
}
