import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  announcedEventKeys,
  cloudEventKey,
  describedEvents,
  eventKeysOf,
  featureKeysOf,
  readDescription,
  unzip,
} from "./device-description";
import { AccountServices } from "./account-services";
import { EVENT_WITHOUT_CAVITY } from "./numbered-parts";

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

  it("names nothing for a number it cannot read", () => {
    const unreadable = `<eventList><event uid="none"/></eventList>`;
    expect(eventKeysOf(MAPPING, unreadable)).toEqual([]);
    expect([...featureKeysOf(MAPPING, unreadable)]).toEqual([]);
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

  it("knows no archive in bytes without the end record, or with another record where a member should stand", () => {
    expect(unzip(new Uint8Array(64))).toBeUndefined();
    const zip = zipOf([{ name: "a.xml", text: "A" }]);
    expect(unzip(zip)?.get("a.xml")?.toString()).toBe("A");
    const directory = new DataView(zip.buffer).getUint32(zip.length - 22 + 16, true);
    zip[directory] ^= 0xff;
    expect(unzip(zip)).toBeUndefined();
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

  it("gives all 18 events of an oven's first cavity the app also names without one that name", () => {
    const pairs = Object.entries(EVENT_WITHOUT_CAVITY);
    expect(pairs).toHaveLength(18);
    for (const [event, plain] of pairs) {
      expect(cloudEventKey(`Cooking.Oven.Event.Cavity.001.${event}`, "Oven")).toBe(plain);
      expect(cloudEventKey(plain, "Oven")).toBe(plain);
    }
    expect(cloudEventKey("Cooking.Oven.Event.Cavity.001.ProgramFinished")).toBe("BSH.Common.Event.ProgramFinished");
  });

  it("keeps the cavity in the name of another cavity's event, and of an event the app names only with one", () => {
    for (const key of [
      "Cooking.Oven.Event.Cavity.002.ProgramFinished",
      "Cooking.Oven.Event.Cavity.230.ProgramFinished",
      "Cooking.Oven.Event.Cavity.001.CloseDoor",
    ]) {
      expect(cloudEventKey(key, "Oven")).toBe(key);
    }
  });

  it("gives a hob's carbon filter the hob's name, and leaves a hood its own", () => {
    for (const event of ["CarbonFilterMaxSaturationNearlyReached", "CarbonFilterMaxSaturationReached"]) {
      const hood = `Cooking.Common.Event.Hood.${event}`;
      for (const type of ["Hob", "Cooktop"]) {
        expect(cloudEventKey(hood, type)).toBe(`Cooking.Hob.Event.${event}`);
        expect(cloudEventKey(`Cooking.Hob.Event.${event}`, type)).toBe(`Cooking.Hob.Event.${event}`);
      }
      expect(cloudEventKey(hood, "Hood")).toBe(hood);
      expect(cloudEventKey(hood)).toBe(hood);
    }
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

  it("creates every described event, the first cavity's without its number, a second cavity's with it", () => {
    expect(
      announcedEventKeys([
        "Cooking.Oven.Event.Cavity.001.ProgramFinished",
        "Cooking.Oven.Event.Cavity.001.CloseDoor",
        "Cooking.Oven.Event.Cavity.230.ProgramFinished",
        "Cooking.Hob.Event.CarbonFilterMaxSaturationReached",
        "Cooking.Common.Event.Hood.GreaseFilterMaxSaturationReached",
        "Cooking.Oven.Event.PreheatFinished",
      ]),
    ).toEqual([
      "BSH.Common.Event.ProgramFinished",
      "Cooking.Oven.Event.Cavity.001.CloseDoor",
      "Cooking.Oven.Event.Cavity.230.ProgramFinished",
      "Cooking.Hob.Event.CarbonFilterMaxSaturationReached",
      "Cooking.Common.Event.Hood.GreaseFilterMaxSaturationReached",
      "Cooking.Oven.Event.PreheatFinished",
    ]);
  });

  it("creates an event a description lists under both of its names once", () => {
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
      "BSH.Common.Event.ProgramAborted",
    ]);
  });

  it("creates a hob's carbon filter under the hob's name", () => {
    const hood = "Cooking.Common.Event.Hood.CarbonFilterMaxSaturationReached";
    expect(announcedEventKeys([hood], "Hob")).toEqual(["Cooking.Hob.Event.CarbonFilterMaxSaturationReached"]);
    expect(announcedEventKeys([hood], "Hood")).toEqual([hood]);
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

  it("comes out of the archive the account answers with, and out of no other answer", async () => {
    const zip = zipOf([
      { name: "x_FeatureMapping.xml", text: MAPPING },
      { name: "x_DeviceDescription.xml", text: DESCRIPTION },
    ]);
    const answers = [
      { status: 200, body: zip },
      { status: 500, body: zip },
      { status: 200, body: "text" },
    ];
    const services = new AccountServices(() => Promise.resolve(answers.shift() ?? { status: 0 }));
    expect((await services.description("KG-1"))?.events).toHaveLength(2);
    expect(await services.description("KG-1")).toBeUndefined();
    expect(await services.description("KG-1")).toBeUndefined();
  });
});
