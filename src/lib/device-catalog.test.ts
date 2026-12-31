import { readFileSync } from "node:fs";
import { join } from "node:path";
import { vi, describe, it, expect } from "vitest";

// value-transformer pulls in the adapter-core I18n for the adapter's own state
// names; loading the real module outside an adapter process exits Node.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: { getTranslatedObject: (key: string) => ({ en: key }), translate: (key: string) => key },
}));

import { EVENT_CATALOG, eventKeysForType, LOCKABLE_DOOR_TYPES, PROGRAMLESS_TYPES } from "./device-catalog";
import { announcedEventKeys } from "./device-description";
import { ICON_BY_TYPE } from "./device-icons";
import { isDeviceInternalKey } from "./device-internal";
import deviceTypes from "./device-types.json";
import { EVENT_WITHOUT_CAVITY, lookupKeys } from "./numbered-parts";
import { STATE_TEXTS, stateText } from "./state-texts";
import { stateIdForKey } from "./value-transformer";

describe("device catalog integrity", () => {
  it("covers every appliance type of the API", () => {
    // The 17 types the Home Connect API knows (device-type-catalog-2026-09-01.md), and "Cooktop", the older name of
    // the hob a type source still lists (aiohomeconnect PR #212).
    expect(Object.keys(EVENT_CATALOG).sort()).toEqual(
      [
        "AirConditioner",
        "CleaningRobot",
        "CoffeeMaker",
        "CookProcessor",
        "Cooktop",
        "Dishwasher",
        "Dryer",
        "Freezer",
        "FridgeFreezer",
        "Hob",
        "Hood",
        "Microwave",
        "Oven",
        "Refrigerator",
        "WarmingDrawer",
        "Washer",
        "WasherDryer",
        "WineCooler",
      ].sort(),
    );
  });

  it("treats a Cooktop as the hob it is", () => {
    expect(eventKeysForType("Cooktop")).toEqual(eventKeysForType("Hob"));
    expect(ICON_BY_TYPE.Cooktop).toBe(ICON_BY_TYPE.Hob);
  });

  it("lists the same types in device-types.json, the catalogue the release checks the sources against", () => {
    // device-sources.json points the release gate A15 at this list: a type a source knows and the list does not is red.
    expect(deviceTypes).toEqual(Object.keys(EVENT_CATALOG).sort());
  });

  it("every catalog entry is an Event key that routes into the events channel", () => {
    for (const keys of Object.values(EVENT_CATALOG)) {
      for (const key of keys) {
        expect(key).toContain(".Event.");
        expect(stateIdForKey(key).channel).toBe("events");
      }
    }
  });

  it("holds the full per-type counts of the source catalog", () => {
    // Cross-checked against thoukydides' class registrations AND the 49 keys of
    // api-value-types.ts — a silently shrunken catalog would fail here.
    // The 49 keys of the type source plus the 271 the appliances' own descriptions and a live washer-dryer name.
    expect(eventKeysForType("CoffeeMaker")).toHaveLength(131);
    expect(eventKeysForType("Dishwasher")).toHaveLength(36);
    expect(eventKeysForType("Washer")).toHaveLength(34);
    expect(eventKeysForType("Dryer")).toHaveLength(39);
    expect(eventKeysForType("WasherDryer")).toHaveLength(38);
    expect(eventKeysForType("Oven")).toHaveLength(78);
    expect(eventKeysForType("Hob")).toHaveLength(24);
    expect(eventKeysForType("CookProcessor")).toHaveLength(8);
    expect(eventKeysForType("CleaningRobot")).toHaveLength(7);
    expect(eventKeysForType("FridgeFreezer")).toHaveLength(7);
    expect(eventKeysForType("Hood")).toHaveLength(12);
    expect(eventKeysForType("Freezer")).toHaveLength(7);
    expect(eventKeysForType("Refrigerator")).toHaveLength(6);
    expect(eventKeysForType("WarmingDrawer")).toHaveLength(10);
    const union = new Set(Object.values(EVENT_CATALOG).flat());
    expect(union.size).toBe(320);
  });

  it("creates the laundry events a live washer-dryer sends, beyond the type source (H-08)", () => {
    // Measured: krobi's WN54C2A40 sent them over the API (2026-09-30) and its description names them (2026-12-21).
    const washerDryer = eventKeysForType("WasherDryer");
    for (const key of [
      "LaundryCare.Washer.Event.Spin.SpinAbort",
      "LaundryCare.Common.Event.SupplyPower.BlackedOut",
      "LaundryCare.Common.Event.DelayedShutdown",
      "LaundryCare.Washer.Event.WaterSupply.WarmWaterAbsent",
      "BSH.Common.Event.AquaStopOccured",
      "BSH.Common.Event.CustomerServiceRequest",
    ]) {
      expect(washerDryer).toContain(key);
    }
    // Only a description of the type names it: no dryer's description names foam detection or the i-DOS tray, four
    // washer-dryers' (WNC254A0BY, WDU28513, WDU8H540IT, WNC25410GB) and the washers' name the tray.
    expect(eventKeysForType("Dryer")).not.toContain("LaundryCare.Common.Event.FoamDetection");
    expect(eventKeysForType("Dryer")).not.toContain("LaundryCare.Washer.Event.IDos.IDosOpenTray");
    expect(washerDryer).toContain("LaundryCare.Washer.Event.IDos.IDosOpenTray");
    expect(eventKeysForType("Washer")).toContain("LaundryCare.Washer.Event.IDos.IDosOpenTray");
  });

  it("creates the events a type's own description names, and only for that type (H-08)", () => {
    const named: Record<string, string> = {
      CoffeeMaker: "ConsumerProducts.CoffeeMaker.Event.WaterTankNearlyEmpty",
      Dishwasher: "Dishcare.Dishwasher.Event.DrainPumpBlocked",
      Washer: "LaundryCare.Washer.Event.Impregnation.ResumePending",
      Dryer: "LaundryCare.Dryer.Event.ProgramFeedback.IronDry.Request",
      WasherDryer: "LaundryCare.WasherDryer.Event.MissingCoolingWaterFlow",
      Oven: "Cooking.Oven.Event.CavityTemperatureTooHigh",
      Hob: "Cooking.Common.Event.ApplianceOverheated",
      CookProcessor: "ConsumerProducts.CookProcessor.Event.StepFinished",
      FridgeFreezer: "Refrigeration.FridgeFreezer.Event.ApplianceError",
      Hood: "Cooking.Common.Event.Hood.RegenerativeCarbonFilterMaxSaturationReached",
      Freezer: "Refrigeration.FridgeFreezer.Event.LowVoltageHint",
      Refrigerator: "Refrigeration.FridgeFreezer.Event.LowVoltageHint",
      WarmingDrawer: "Cooking.Oven.Event.CavityHeatup",
    };
    for (const [type, key] of Object.entries(named)) {
      expect(eventKeysForType(type), type).toContain(key);
    }
    // The soak pause both a washer (WG44B2A40) and washer-dryers name, no dryer; the dryer's maintenance and drying
    // feedback no washer-dryer's description names.
    expect(eventKeysForType("Washer")).toContain("LaundryCare.Washer.Event.Soak.PauseEntered");
    expect(eventKeysForType("Dryer")).not.toContain("LaundryCare.Washer.Event.Soak.PauseEntered");
    expect(eventKeysForType("WasherDryer")).not.toContain("LaundryCare.Dryer.Event.Maintenance.Remind");
    expect(eventKeysForType("WasherDryer")).not.toContain("LaundryCare.Dryer.Event.ProgramFeedback.IronDry.Request");
    // No description of a robot, a microwave, a wine cooler or an air conditioner was read: nothing names the update offer.
    for (const type of ["CleaningRobot", "Microwave", "WineCooler", "AirConditioner"]) {
      expect(eventKeysForType(type), type).not.toContain("BSH.Common.Event.SoftwareUpdateAvailable");
    }
  });

  it("holds no device-internal key (createEventStates does not filter them)", () => {
    for (const [type, keys] of Object.entries(EVENT_CATALOG)) {
      expect(keys.filter(isDeviceInternalKey), type).toEqual([]);
    }
  });

  it("names every event of a type differently in every language, apart from the firmware datapoint too", () => {
    const languages = ["en", "de", "es", "fr", "it", "nl", "pl", "pt", "ru", "uk", "zh-cn"];
    for (const language of languages) {
      const texts = JSON.parse(
        readFileSync(join(__dirname, "..", "..", "admin", "i18n", `${language}.json`), "utf8"),
      ) as Record<string, string>;
      for (const [type, keys] of Object.entries(EVENT_CATALOG)) {
        const names = keys.map(key => texts[stateText(key)?.name ?? ""]?.toLowerCase() ?? key);
        expect(new Set(names).size, `${type} ${language}`).toBe(names.length);
        expect(names, `${type} ${language}`).not.toContain(texts.firmwareUpdateAvailable.toLowerCase());
      }
    }
  });

  it("knows every event the adapter has a name for (H-08: an event with a text belongs to a type)", () => {
    // A cavity's event finds its text without the number, or under the name the app gives it besides.
    const union = new Set(Object.values(EVENT_CATALOG).flat().flatMap(lookupKeys));
    const named = Object.keys(STATE_TEXTS).filter(key => key.includes(".Event."));
    expect(named.filter(key => !union.has(key))).toEqual([]);
  });

  it("names every command it explains, so no explanation is lost to a name of the cloud", () => {
    const commands = Object.entries(STATE_TEXTS).filter(([key]) => key.includes(".Command."));
    expect(commands.length).toBeGreaterThan(0);
    expect(commands.filter(([, text]) => !text.name || !text.desc)).toEqual([]);
  });

  it("gives every event of a type its own datapoint id", () => {
    for (const [type, keys] of Object.entries(EVENT_CATALOG)) {
      const ids = keys.map(key => stateIdForKey(key).id);
      expect(new Set(ids).size, type).toBe(ids.length);
    }
  });

  it("names every event of a type by its one name (H-08: one datapoint per event, the same in both accesses)", () => {
    for (const [type, keys] of Object.entries(EVENT_CATALOG)) {
      expect(announcedEventKeys(keys, type), type).toEqual(keys);
    }
  });

  it("holds all 18 events of the first cavity under the name without one", () => {
    const oven = eventKeysForType("Oven");
    const plain = Object.values(EVENT_WITHOUT_CAVITY);
    expect(plain.filter(key => !oven.includes(key))).toEqual([]);
    expect(oven.filter(key => key.includes(".Cavity.002."))).toEqual([]);
    expect(oven.filter(key => key.includes(".Cavity.001."))).toHaveLength(50);
  });

  it("keeps the carbon filter of a hood under the hood's name and of a hob under the hob's (H-08)", () => {
    for (const event of ["CarbonFilterMaxSaturationNearlyReached", "CarbonFilterMaxSaturationReached"]) {
      expect(eventKeysForType("Hood")).toContain(`Cooking.Common.Event.Hood.${event}`);
      expect(eventKeysForType("Hob")).not.toContain(`Cooking.Common.Event.Hood.${event}`);
      expect(eventKeysForType("Hob")).toContain(`Cooking.Hob.Event.${event}`);
    }
  });

  it("holds every event the description of an oven and of a hob names (Kessel oven-tls, hob-aes)", () => {
    const { events } = JSON.parse(
      readFileSync(join(__dirname, "..", "..", "test", "fixtures", "app-services.json"), "utf8"),
    ) as { events: Record<string, string[]> };
    expect(events.Oven).toHaveLength(63);
    for (const type of ["Oven", "Hob"]) {
      expect(
        announcedEventKeys(events[type], type).filter(key => !eventKeysForType(type).includes(key)),
        type,
      ).toEqual([]);
    }
  });

  it("gives an unknown type no events (they still arrive via the stream)", () => {
    expect(eventKeysForType("SomethingNew")).toEqual([]);
    expect(eventKeysForType(undefined)).toEqual([]);
  });

  it("knows the door and program forms per type", () => {
    expect([...LOCKABLE_DOOR_TYPES].sort()).toEqual(["Dryer", "Microwave", "Oven", "Washer", "WasherDryer"]);
    expect(PROGRAMLESS_TYPES.has("FridgeFreezer")).toBe(true);
    expect(PROGRAMLESS_TYPES.has("WarmingDrawer")).toBe(false);
    expect(PROGRAMLESS_TYPES.has("Dishwasher")).toBe(false);
    // The official API lists six air-conditioner programs (key research 2026-09-30).
    expect(PROGRAMLESS_TYPES.has("AirConditioner")).toBe(false);
  });
});
