import { describe, expect, it } from "vitest";
import {
  isPartPosition,
  isPartValueLeftOut,
  lookUp,
  lookupKeys,
  PART_NAMES,
  partValue,
  type PartValue,
} from "./numbered-parts";

/**
 * The part of a key that has to have one.
 *
 * @param key the key
 * @returns the part's value
 */
function part(key: string): PartValue {
  const value = partValue(key);
  if (!value) {
    throw new Error(`${key} is no value of a numbered part`);
  }
  return value;
}

describe("numbered parts (H-15)", () => {
  it("has a name with its number for every kind the keys can bring", () => {
    const keys = [
      "Cooking.Hob.Status.Zone.500.State",
      "BSH.Common.Setting.Favorite.001.Name",
      "BSH.Common.Setting.Favorite.Group.001.Name",
      "Cooking.Oven.Status.Cavity.001.State",
      "Cooking.Oven.Setting.Light.CavityDoor.001.Power",
      "BSH.Common.Status.Camera.001.State",
      "Refrigeration.Common.Setting.Preset.001.Name",
      "BSH.Common.Setting.ScheduledTask.001.Name",
    ];
    expect(keys.map(key => part(key).folder).sort()).toEqual(Object.keys(PART_NAMES).sort());
  });

  it.each([
    ["Cooking.Hob.Status.Zone.500.PowerLevel", "zones.500", "powerLevel"],
    ["Cooking.Hob.Status.Zone.500.RemainingProgramTime.AutoCounting", "zones.500", "remainingProgramTimeAutoCounting"],
    ["BSH.Common.Setting.Favorite.001.Name", "favorites.001", "name"],
    ["BSH.Common.Setting.Favorite.001.Functionality", "favorites.001", "action"],
    ["Cooking.Oven.Status.Cavity.002.CurrentTemperature", "cavities.002", "currentTemperature"],
    ["Cooking.Oven.Setting.Light.Cavity.001.Power", "cavities.001", "lightPower"],
    ["Refrigeration.Common.Setting.Preset.003.Humidity", "presets.003", "humidity"],
    ["BSH.Common.Setting.ScheduledTask.1.Enabled", "scheduledTasks.1", "enabled"],
    // a group of favourites says so; the word before it belongs to the part, not to the value
    ["BSH.Common.Setting.Favorite.Group.001.Name", "favoriteGroups.001", "name"],
    ["BSH.Common.Status.Favorite.Group.001.MaxNumberOfFavorites", "favoriteGroups.001", "maxNumberOfFavorites"],
    ["Cooking.Oven.Setting.Light.CavityDoor.001.Power", "cavityDoors.001", "lightPower"],
    // the cameras stand in the one channel the picture button stands in
    ["BSH.Common.Status.Camera.001.State", "camera.001", "state"],
    ["Refrigeration.Common.Status.Camera.002.Target", "camera.002", "target"],
  ])("%s lives at %s.%s", (key, channel, id) => {
    expect(partValue(key)).toMatchObject({ channel, id });
  });

  it.each([
    // an event stays one datapoint of the events
    "BSH.Common.Event.Favorite.001.ExternalTrigger",
    // the dosing tanks carry their number inside a name
    "LaundryCare.Washer.Setting.IDos1BaseLevel",
    // so does a second wine compartment, with a value below it
    "Refrigeration.Common.Setting.WineCompartment2.SetpointTemperature",
    // one value needs no folder
    "Refrigeration.Common.Setting.IceMaker.001.Enabled",
    "BSH.Common.Status.Program.All.Count.Started",
    "BSH.Common.Program.Favorite.001",
    "BSH.Common.Status.OperationState",
  ])("%s belongs to no part", key => {
    expect(partValue(key)).toBeUndefined();
  });

  it("knows the position, and what only draws a cooktop", () => {
    const zone = (field: string, number = "500"): PartValue => part(`Cooking.Hob.Status.Zone.${number}.${field}`);
    expect(isPartPosition(zone("ZoneSelector"))).toBe(true);
    expect(isPartPosition(zone("State"))).toBe(false);
    expect(isPartPosition(part("Cooking.Oven.Status.Cavity.001.CavitySelector"))).toBe(true);
    for (const field of ["ZoneSelector", "Shape", "Position", "Length", "LengthX", "LengthY"]) {
      expect(isPartValueLeftOut(zone(field))).toBe(true);
    }
    expect(isPartValueLeftOut(zone("State"))).toBe(false);
    expect(isPartValueLeftOut(zone("State", "F01"))).toBe(true);
    // the drawing fields are those of a cooking zone only
    expect(isPartValueLeftOut(part("Cooking.Oven.Status.Cavity.001.Position"))).toBe(false);
  });

  it("looks a text up by the key, then by the kind of part, then by the same value of the appliance", () => {
    const key = "Cooking.Hob.Status.Zone.500.RemainingProgramTime";
    expect(lookupKeys(key)).toEqual([
      key,
      "Cooking.Hob.Status.Zone.<n>.RemainingProgramTime",
      "BSH.Common.Option.RemainingProgramTime",
    ]);
    expect(lookupKeys("BSH.Common.Status.OperationState")).toEqual(["BSH.Common.Status.OperationState"]);
    // an event of a cavity: without its number, then the name the app gives it for the whole appliance
    expect(lookupKeys("Cooking.Oven.Event.Cavity.001.CavityHeatup")).toEqual([
      "Cooking.Oven.Event.Cavity.001.CavityHeatup",
      "Cooking.Oven.Event.Cavity.<n>.CavityHeatup",
      "Cooking.Oven.Event.CavityHeatup",
    ]);
    const appliance = { "BSH.Common.Option.RemainingProgramTime": "appliance" };
    expect(lookUp(appliance, key)).toBe("appliance");
    expect(lookUp({ ...appliance, "Cooking.Hob.Status.Zone.<n>.RemainingProgramTime": "kind" }, key)).toBe("kind");
    expect(lookUp({ "Cooking.Hob.Status.Zone.<n>.RemainingProgramTime": "kind", [key]: "own" }, key)).toBe("own");
    expect(lookUp({}, key)).toBeUndefined();
    // a value of a group stands next to the part's own one: it does not take the same text
    expect(lookupKeys("Cooking.Oven.Status.Cavity.001.DoorState")).toContain("BSH.Common.Status.DoorState");
    expect(lookupKeys("Cooking.Oven.Status.Server.Cavity.001.DoorState")).toEqual([
      "Cooking.Oven.Status.Server.Cavity.001.DoorState",
      "Cooking.Oven.Status.Server.Cavity.<n>.DoorState",
    ]);
  });
});
