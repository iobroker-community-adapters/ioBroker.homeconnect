import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  announcedEventKeys,
  cloudEventKey,
  describedEvents,
  eventNames,
  eventKeysOf,
  featureKeysOf,
  readDescription,
  unzip,
} from "./device-description";

/**
 * A ZIP archive as a description comes, its members deflated or stored.
 *
 * @param members name → text, and whether it is stored instead of deflated
 * @returns the archive
 */
function zipOf(members: Array<{ name: string; text: string; stored?: boolean }>): Uint8Array {
  const locals: Buffer[] = [];
  const entries: Buffer[] = [];
  let offset = 0;
  for (const m of members) {
    const name = Buffer.from(m.name, "utf8");
    const raw = Buffer.from(m.text, "utf8");
    const data = m.stored ? raw : deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(m.stored ? 0 : 8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(m.stored ? 0 : 8, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(raw.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    entries.push(entry, name);
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(entries);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

// The shape of the measured files (KG49NSBBF, 2026-12-17): numbers hexadecimal, in the mapping without `0x`.
const MAPPING = `<featureMappingFile>
  <featureDescription>
    <feature refUID="2001">Refrigeration.Common.Event.Door.AlarmFreezer</feature>
    <feature refUID="2002">Refrigeration.Common.Event.Freezer.TemperatureAlarm</feature>
    <feature refUID="2003">Refrigeration.Common.Status.Door.Freezer</feature>
    <feature refUID="2004">BSH.Common.Event.ProgramFinished</feature>
  </featureDescription>
</featureMappingFile>`;
const DESCRIPTION = `<device>
  <statusList><status uid="0x2003" access="read"/></statusList>
  <eventList>
    <event uid="0x2001" handling="acknowledge"/>
    <event uid="2002" handling="none"/>
    <event uid="0x2001" handling="acknowledge"/>
    <event uid="0x9999" handling="none"/>
  </eventList>
</device>`;

describe("eventKeysOf", () => {
  it("names the events of the description by the mapping, each once, with or without 0x", () => {
    expect(eventKeysOf(MAPPING, DESCRIPTION)).toEqual([
      "Refrigeration.Common.Event.Door.AlarmFreezer",
      "Refrigeration.Common.Event.Freezer.TemperatureAlarm",
    ]);
  });

  it("leaves out a numbered feature that is no event", () => {
    expect(eventKeysOf(MAPPING, `<eventList><event uid="0x2003"/></eventList>`)).toEqual([]);
  });
});

describe("describedEvents", () => {
  it("reads the events from the archive, deflated or stored", () => {
    for (const stored of [false, true]) {
      const zip = zipOf([
        { name: "SIEMENS_KG49NSBBF_FeatureMapping.xml", text: MAPPING, stored },
        { name: "SIEMENS_KG49NSBBF_DeviceDescription.xml", text: DESCRIPTION, stored },
      ]);
      expect(describedEvents(zip)).toEqual([
        "Refrigeration.Common.Event.Door.AlarmFreezer",
        "Refrigeration.Common.Event.Freezer.TemperatureAlarm",
      ]);
    }
  });

  it("knows nothing without both files, or from bytes that are no archive", () => {
    expect(describedEvents(zipOf([{ name: "x_FeatureMapping.xml", text: MAPPING }]))).toBeUndefined();
    expect(describedEvents(new Uint8Array([1, 2, 3]))).toBeUndefined();
    expect(unzip(new Uint8Array(0))).toBeUndefined();
  });
});

describe("cloudEventKey", () => {
  it("gives the documented name of an event the newer refrigerators name otherwise — the app's table", () => {
    expect(cloudEventKey("Refrigeration.Common.Event.Door.AlarmFreezer")).toBe(
      "Refrigeration.FridgeFreezer.Event.DoorAlarmFreezer",
    );
    expect(cloudEventKey("Refrigeration.Common.Event.Freezer.TemperatureAlarm")).toBe(
      "Refrigeration.FridgeFreezer.Event.TemperatureAlarmFreezer",
    );
    expect(cloudEventKey("Refrigeration.Common.Event.ChillerLeft.TemperatureAlarm")).toBe(
      "Refrigeration.FridgeFreezer.Event.TemperatureAlarmChiller",
    );
  });

  it("keeps every other key", () => {
    expect(cloudEventKey("BSH.Common.Event.ProgramFinished")).toBe("BSH.Common.Event.ProgramFinished");
    expect(cloudEventKey("Refrigeration.Common.Status.Door.Freezer")).toBe("Refrigeration.Common.Status.Door.Freezer");
  });
});

describe("announcedEventKeys", () => {
  it("creates each event once under its documented name", () => {
    expect(
      announcedEventKeys([
        "Refrigeration.Common.Event.Door.AlarmFreezer",
        "Refrigeration.FridgeFreezer.Event.DoorAlarmFreezer",
        "Dishcare.Dishwasher.Event.SaltNearlyEmpty",
      ]),
    ).toEqual(["Refrigeration.FridgeFreezer.Event.DoorAlarmFreezer", "Dishcare.Dishwasher.Event.SaltNearlyEmpty"]);
  });

  it("creates every described event under the name the description gives it, a second cavity's its own", () => {
    const described = [
      "Cooking.Oven.Event.Cavity.001.ProgramFinished",
      "Cooking.Oven.Event.Cavity.001.CloseDoor",
      "Cooking.Oven.Event.Cavity.230.ProgramFinished",
      "Cooking.Hob.Event.CarbonFilterMaxSaturationReached",
      "Cooking.Common.Event.Hood.GreaseFilterMaxSaturationReached",
      "Cooking.Oven.Event.PreheatFinished",
    ];
    expect(announcedEventKeys(described)).toEqual(described);
  });

  it("creates an event a description lists under both of its names once, under the first", () => {
    expect(
      announcedEventKeys([
        "Cooking.Oven.Event.EmptyWaterContainer",
        "Cooking.Oven.Event.Cavity.001.EmptyWaterContainer",
        "Cooking.Oven.Event.Cavity.002.EmptyWaterContainer",
        "Cooking.Oven.Event.Cavity.001.ProgramAborted",
        "BSH.Common.Event.ProgramAborted",
      ]),
    ).toEqual([
      "Cooking.Oven.Event.EmptyWaterContainer",
      "Cooking.Oven.Event.Cavity.002.EmptyWaterContainer",
      "Cooking.Oven.Event.Cavity.001.ProgramAborted",
    ]);
  });
});

describe("eventNames", () => {
  it("gives the two names of an event of the first cavity, whichever is asked", () => {
    const names = ["Cooking.Oven.Event.Cavity.001.ProgramFinished", "BSH.Common.Event.ProgramFinished"];
    expect(eventNames(names[0], "Oven")).toEqual(names);
    expect(eventNames(names[1], "Oven")).toEqual(names);
    expect(eventNames("Cooking.Oven.Event.ForceFlushing", "Oven")).toEqual([
      "Cooking.Oven.Event.Cavity.001.ForceFlushing",
      "Cooking.Oven.Event.ForceFlushing",
    ]);
  });

  it("knows no second name for another cavity, nor for an event the app names once", () => {
    expect(eventNames("Cooking.Oven.Event.Cavity.230.ProgramFinished", "Oven")).toBeUndefined();
    expect(eventNames("Cooking.Oven.Event.Cavity.001.CloseDoor", "Oven")).toBeUndefined();
    expect(eventNames("Cooking.Oven.Event.PreheatFinished", "Oven")).toBeUndefined();
  });

  it("knows the second name of the carbon filter on a hob only — a hood's own event is no hob's", () => {
    const names = [
      "Cooking.Hob.Event.CarbonFilterMaxSaturationReached",
      "Cooking.Common.Event.Hood.CarbonFilterMaxSaturationReached",
    ];
    for (const type of ["Hob", "Cooktop"]) {
      expect(eventNames(names[0], type)).toEqual(names);
      expect(eventNames(names[1], type)).toEqual(names);
    }
    expect(eventNames(names[1], "Hood")).toBeUndefined();
  });
});

describe("featureKeysOf / readDescription", () => {
  it("names every feature the description lists, whatever its kind, and none it does not", () => {
    expect([...featureKeysOf(MAPPING, DESCRIPTION)].sort()).toEqual([
      "Refrigeration.Common.Event.Door.AlarmFreezer",
      "Refrigeration.Common.Event.Freezer.TemperatureAlarm",
      "Refrigeration.Common.Status.Door.Freezer",
    ]);
  });

  it("reads events and keys from one archive, and nothing from an archive without both files", () => {
    const read = readDescription(
      zipOf([
        { name: "x_FeatureMapping.xml", text: MAPPING },
        { name: "x_DeviceDescription.xml", text: DESCRIPTION },
      ]),
    );
    expect(read?.events).toEqual([
      "Refrigeration.Common.Event.Door.AlarmFreezer",
      "Refrigeration.Common.Event.Freezer.TemperatureAlarm",
    ]);
    expect(read?.keys.has("Refrigeration.Common.Status.Door.Freezer")).toBe(true);
    expect(readDescription(zipOf([{ name: "x_DeviceDescription.xml", text: DESCRIPTION }]))).toBeUndefined();
  });
});
