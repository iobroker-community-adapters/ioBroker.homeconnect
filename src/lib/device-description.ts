// An appliance's own description, as the Home Connect app loads it from the account (`/api/iddf/v1/iddf/{haId}`):
// a ZIP holding `…_DeviceDescription.xml` (every numbered feature the
// appliance has — status, setting, event, command, option, program — by its number) and `…_FeatureMapping.xml` (the
// key of every number). The app counts the file as failed when one of the two is missing.
// Read here: the events (H-08, krobi 2026-12-17 12:57/12:58: through the app
// access the events of the appliance's own description) and whether it has a camera (`camera.ts`).

import { inflateRawSync } from "node:zlib";

import { EVENT_WITHOUT_CAVITY } from "./numbered-parts";

/** A ZIP's end-of-central-directory record. */
const END_RECORD = 0x06054b50;
/** A ZIP's central-directory entry. */
const DIRECTORY_ENTRY = 0x02014b50;
/** The largest a description member may unpack to. */
const MAX_MEMBER_BYTES = 8 * 1024 * 1024;

/**
 * The members of a ZIP archive (stored or deflated), read from its central directory.
 *
 * @param zip the archive
 * @returns name → content, or undefined when the bytes are no ZIP this reader knows
 */
export function unzip(zip: Uint8Array): Map<string, Buffer> | undefined {
  const buf = Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
  try {
    let end = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
      if (buf.readUInt32LE(i) === END_RECORD) {
        end = i;
        break;
      }
    }
    if (end < 0) {
      return undefined;
    }
    const count = buf.readUInt16LE(end + 10);
    let at = buf.readUInt32LE(end + 16);
    const out = new Map<string, Buffer>();
    for (let n = 0; n < count; n++) {
      if (buf.readUInt32LE(at) !== DIRECTORY_ENTRY) {
        return undefined;
      }
      const method = buf.readUInt16LE(at + 10);
      const packed = buf.readUInt32LE(at + 20);
      const nameLength = buf.readUInt16LE(at + 28);
      const extraLength = buf.readUInt16LE(at + 30);
      const commentLength = buf.readUInt16LE(at + 32);
      const local = buf.readUInt32LE(at + 42);
      const name = buf.toString("utf8", at + 46, at + 46 + nameLength);
      const dataAt = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(dataAt, dataAt + packed);
      if (method === 8) {
        out.set(name, inflateRawSync(data, { maxOutputLength: MAX_MEMBER_BYTES }));
      } else if (method === 0) {
        out.set(name, Buffer.from(data));
      }
      at += 46 + nameLength + extraLength + commentLength;
    }
    return out;
  } catch {
    return undefined;
  }
}

/**
 * A feature number as the files write it: hexadecimal, with or without `0x`.
 *
 * @param written the attribute's text
 * @returns the number, or undefined
 */
function featureNumber(written: string): number | undefined {
  const hex = written.trim().replace(/^0x/i, "");
  return /^[0-9a-f]+$/i.test(hex) ? parseInt(hex, 16) : undefined;
}

/**
 * The keys of the events a description lists, in its order. An event the mapping does not name, or whose name is no
 * event key, is left out: there is nothing to call it.
 *
 * @param mapping the text of `…_FeatureMapping.xml`
 * @param description the text of `…_DeviceDescription.xml`
 * @returns the event keys
 */
export function eventKeysOf(mapping: string, description: string): string[] {
  const keys = new Map<number, string>();
  for (const match of mapping.matchAll(/<feature\b[^>]*\brefUID="([^"]+)"[^>]*>([^<]+)<\/feature>/g)) {
    const uid = featureNumber(match[1]);
    if (uid !== undefined) {
      keys.set(uid, match[2].trim());
    }
  }
  const out: string[] = [];
  for (const match of description.matchAll(/<(?:[\w-]+:)?event\b[^>]*?\buid="([^"]+)"/g)) {
    const uid = featureNumber(match[1]);
    const key = uid === undefined ? undefined : keys.get(uid);
    if (key !== undefined && /\.Event\./.test(key) && !out.includes(key)) {
      out.push(key);
    }
  }
  return out;
}

/**
 * The newer refrigerators name some events otherwise than the cloud documents them (`Refrigeration.Common.Event.*`
 * against `Refrigeration.FridgeFreezer.Event.*`). The app holds one table between the two names, and this is its
 * event part. An event of either name lands on the documented name's datapoint.
 */
const CLOUD_EVENT_NAMES: ReadonlyMap<string, string> = new Map([
  ["Refrigeration.Common.Event.ApplianceError", "Refrigeration.FridgeFreezer.Event.ApplianceError"],
  [
    "Refrigeration.Common.Event.ChillerLeft.TemperatureAlarm",
    "Refrigeration.FridgeFreezer.Event.TemperatureAlarmChiller",
  ],
  ["Refrigeration.Common.Event.Door.AlarmChillerLeft", "Refrigeration.FridgeFreezer.Event.DoorAlarmChiller"],
  ["Refrigeration.Common.Event.Door.AlarmFreezer", "Refrigeration.FridgeFreezer.Event.DoorAlarmFreezer"],
  ["Refrigeration.Common.Event.Door.AlarmRefrigerator", "Refrigeration.FridgeFreezer.Event.DoorAlarmRefrigerator"],
  ["Refrigeration.Common.Event.Freezer.TemperatureAlarm", "Refrigeration.FridgeFreezer.Event.TemperatureAlarmFreezer"],
  ["Refrigeration.Common.Event.LowVoltageHint", "Refrigeration.FridgeFreezer.Event.LowVoltageHint"],
  [
    "Refrigeration.Common.Event.Refrigerator.TemperatureAlarm",
    "Refrigeration.FridgeFreezer.Event.TemperatureAlarmRefrigerator",
  ],
]);

/** Both names of an event, the one an appliance's own description gives it first. */
export type EventNames = readonly [described: string, other: string];

/**
 * Each pair under either of its names.
 *
 * @param pairs the pairs
 * @returns the pair by name
 */
function byName(pairs: readonly EventNames[]): ReadonlyMap<string, EventNames> {
  return new Map(pairs.flatMap(pair => pair.map(name => [name, pair] as const)));
}

/**
 * The events of an oven's first cavity the app also names without a cavity: the name without one is the first cavity's,
 * another cavity keeps its own. Which of the two Home Connect sends is not measured, so either lands on one datapoint.
 */
const CAVITY_EVENTS = byName(
  Object.entries(EVENT_WITHOUT_CAVITY).map(([event, other]) => [`Cooking.Oven.Event.Cavity.001.${event}`, other]),
);

/** The carbon filter of a hob with an extractor, which the app also names like a hood's. A hood has only that name. */
const HOB_EVENTS = byName(
  ["CarbonFilterMaxSaturationNearlyReached", "CarbonFilterMaxSaturationReached"].map(event => [
    `Cooking.Hob.Event.${event}`,
    `Cooking.Common.Event.Hood.${event}`,
  ]),
);

/**
 * Both names of an event the app knows under two.
 *
 * @param key the event key
 * @param type the appliance type
 * @returns the names, or undefined when the event has only this one
 */
export function eventNames(key: string, type?: string): EventNames | undefined {
  return CAVITY_EVENTS.get(key) ?? (type === "Hob" || type === "Cooktop" ? HOB_EVENTS.get(key) : undefined);
}

/**
 * The name the cloud documents for an event key.
 *
 * @param key an event key as the appliance or the cloud names it
 * @returns the documented name, or the key itself
 */
export function cloudEventKey(key: string): string {
  return CLOUD_EVENT_NAMES.get(key) ?? key;
}

/**
 * The events to create ahead from a description: every one it names, each once — under the name the cloud documents, and
 * of two names for one event the first.
 *
 * @param described the event keys of the description
 * @param type the appliance type
 * @returns the keys to create
 */
export function announcedEventKeys(described: readonly string[], type?: string): string[] {
  const out: string[] = [];
  for (const key of described) {
    const cloud = cloudEventKey(key);
    if (!(eventNames(cloud, type) ?? [cloud]).some(name => out.includes(name))) {
      out.push(cloud);
    }
  }
  return out;
}

/**
 * The keys of every feature a description lists — status, setting, event, command, option, program, list — whatever
 * its kind. A feature the mapping does not name is left out.
 *
 * @param mapping the text of `…_FeatureMapping.xml`
 * @param description the text of `…_DeviceDescription.xml`
 * @returns the keys
 */
export function featureKeysOf(mapping: string, description: string): Set<string> {
  const keys = new Map<number, string>();
  for (const match of mapping.matchAll(/<feature\b[^>]*\brefUID="([^"]+)"[^>]*>([^<]+)<\/feature>/g)) {
    const uid = featureNumber(match[1]);
    if (uid !== undefined) {
      keys.set(uid, match[2].trim());
    }
  }
  const out = new Set<string>();
  for (const match of description.matchAll(/<[\w:-]+\b[^>]*?\buid="([^"]+)"/g)) {
    const uid = featureNumber(match[1]);
    const key = uid === undefined ? undefined : keys.get(uid);
    if (key !== undefined) {
      out.add(key);
    }
  }
  return out;
}

/** What an appliance's own description tells the adapter. */
export interface ApplianceDescription {
  /** The event keys, in the description's order. */
  events: string[];
  /** The key of every feature the description lists. */
  keys: ReadonlySet<string>;
}

/**
 * Read an appliance's description archive.
 *
 * @param zip the archive as the account sent it
 * @returns its events and feature keys, or undefined when the archive lacks one of its two files or cannot be read
 */
export function readDescription(zip: Uint8Array): ApplianceDescription | undefined {
  const files = unzip(zip);
  if (!files) {
    return undefined;
  }
  const names = [...files.keys()];
  const mapping = names.find(name => name.endsWith("FeatureMapping.xml"));
  const description = names.find(name => name.endsWith("DeviceDescription.xml"));
  if (!mapping || !description) {
    return undefined;
  }
  const mappingText = files.get(mapping)!.toString("utf8");
  const descriptionText = files.get(description)!.toString("utf8");
  return {
    events: eventKeysOf(mappingText, descriptionText),
    keys: featureKeysOf(mappingText, descriptionText),
  };
}

/**
 * The keys of the events an appliance's description archive lists.
 *
 * @param zip the archive as the account sent it
 * @returns the event keys, or undefined when the archive lacks one of its two files or cannot be read
 */
export function describedEvents(zip: Uint8Array): string[] | undefined {
  return readDescription(zip)?.events;
}
