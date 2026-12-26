// Device-type catalog — which events exist per appliance type, which door form a
// type has, and which types have no programs at all. Events never appear in any
// REST response (they only ever arrive over the stream), so creating them upfront
// — every datapoint exists from the first sync, none appears only on first use —
// requires this catalog. First source, verbatim and cross-checked against the full type
// list in src/api-value-types.ts: the appliance classes of thoukydides/homebridge-homeconnect
// (the most complete typed API mapping; upstream.json names the version checked). Second source,
// for the events that type source does not know: a type gets such an event only where an
// appliance of that type names it — its own description (DeviceDescription/FeatureMapping of a
// real appliance) or a live appliance. The descriptions read: the openHAB homeconnectdirect test
// data (WM16XE91, SN658X06TE, TI9555X1DE, MCC9555DWC), the test fixtures of ediiiz/Kessel at
// 4918682 (dishwasher-tls, oven-tls, hob-aes = NEFF T58TL6EN2, fridge-tls), the hcpy dumps
// (WM14VEH7NL, WT8HXE70NL, B47CS22G0, S155EB800E, SMV4HCX48E), descriptions users attached to
// public issues (WG44B2A40 and WQ46B2C40: chris-mc1/homeconnect_websocket#14; WNC25410GB #201;
// WDU28513 #179; WDU8H540IT #104; WNC254A0BY: vemboy200/homeconnect_local_hass#9; SMH4ECX14E) and
// krobi's three appliances (WN54C2A40 live over the API 2026-09-30; with SX87TX02CE and KG49NSBBF
// their descriptions 2026-12-21).
//
// Every Home Connect appliance type is first-class here — the adapter is built
// for the whole community of users and whatever appliances they own.

const PROGRAM_FINISHED = "BSH.Common.Event.ProgramFinished";
const PROGRAM_ABORTED = "BSH.Common.Event.ProgramAborted";
const ALARM_CLOCK_ELAPSED = "BSH.Common.Event.AlarmClockElapsed";
const FAVORITE_1 = "BSH.Common.Event.Favorite.001.ExternalTrigger";
const FAVORITE_2 = "BSH.Common.Event.Favorite.002.ExternalTrigger";
const AQUA_STOP = "BSH.Common.Event.AquaStopOccured";
const LOW_WATER_PRESSURE = "BSH.Common.Event.LowWaterPressure";
const CUSTOMER_SERVICE_REQUEST = "BSH.Common.Event.CustomerServiceRequest";
const SOFTWARE_UPDATE_SUCCESSFUL = "BSH.Common.Event.SoftwareUpdateSuccessful";
const SOFTWARE_UPDATE_AVAILABLE = "BSH.Common.Event.SoftwareUpdateAvailable";
const SOFTWARE_DOWNLOAD_AVAILABLE = "BSH.Common.Event.SoftwareDownloadAvailable";
const CONFIRM_PERMANENT_REMOTE_START = "BSH.Common.Event.ConfirmPermanentRemoteStart";
const CONNECT_LOCAL_WIFI = "BSH.Common.Event.ConnectLocalWiFi";
const APPLIANCE_DATA_MISSING = "BSH.Common.Event.HomeConnectApplianceDataMissing";

/** The laundry events descriptions of washers, of dryers and of washer-dryers all name. */
const LAUNDRY_EVENTS: readonly string[] = [
  "LaundryCare.Common.Event.DelayedShutdown",
  "LaundryCare.Common.Event.DelayedShutdownCanceled",
  "LaundryCare.Common.Event.DoorOpen",
  "LaundryCare.Common.Event.FatalErrorOccured",
  "LaundryCare.Common.Event.SupplyPower.SupplyVoltageTooLow",
  CUSTOMER_SERVICE_REQUEST,
  APPLIANCE_DATA_MISSING,
  SOFTWARE_UPDATE_AVAILABLE,
  SOFTWARE_DOWNLOAD_AVAILABLE,
  SOFTWARE_UPDATE_SUCCESSFUL,
  "LaundryCare.Common.Event.SupplyPower.BlackedOut",
];

/** The events of the washing part: named by descriptions of washers and of washer-dryers, never of a dryer. */
const WASHING_EVENTS: readonly string[] = [
  AQUA_STOP,
  LOW_WATER_PRESSURE,
  "LaundryCare.Common.Event.DoorNotLockable",
  "LaundryCare.Common.Event.DoorNotUnlockable",
  "LaundryCare.Common.Event.FoamDetection",
  "LaundryCare.Washer.Event.Circulation.Pump.ErrorLockedRotor",
  "LaundryCare.Washer.Event.Circulation.Pump.ErrorMaxTorque",
  "LaundryCare.Washer.Event.IDosUnitDefect",
  "LaundryCare.Washer.Event.PumpError",
  "LaundryCare.Washer.Event.Spin.SpinAbort",
  "LaundryCare.Common.Event.DoorLock.WaterLevelTooHigh",
  "LaundryCare.Washer.Event.DrumCleanReminder",
  "LaundryCare.Washer.Event.ReleaseRinseHoldPending",
  "LaundryCare.Washer.Event.WaterSupply.WarmWaterAbsent",
  "LaundryCare.Washer.Event.Soak.PauseEntered",
  "LaundryCare.Washer.Event.Soak.PauseLeft",
  "LaundryCare.Washer.Event.Impregnation.ProgramStarted",
  "LaundryCare.Washer.Event.Impregnation.ResumePending",
  "LaundryCare.Washer.Event.IDos.IDosOpenTray",
];

/** The events of a hob — one list for both names Home Connect sources use for it. */
const HOB_EVENTS: readonly string[] = [
  PROGRAM_FINISHED,
  ALARM_CLOCK_ELAPSED,
  "Cooking.Oven.Event.PreheatFinished",
  FAVORITE_1,
  FAVORITE_2,
  // Description of a hob (Kessel hob-aes, NEFF T58TL6EN2).
  CONNECT_LOCAL_WIFI,
  CUSTOMER_SERVICE_REQUEST,
  SOFTWARE_DOWNLOAD_AVAILABLE,
  SOFTWARE_UPDATE_AVAILABLE,
  SOFTWARE_UPDATE_SUCCESSFUL,
  "Cooking.Common.Event.ApplianceModuleError",
  "Cooking.Common.Event.ApplianceOverheated",
  "Cooking.Common.Event.ConfirmActionAtAppliance",
  "Cooking.Hob.Event.CarbonFilterMaxSaturationNearlyReached",
  "Cooking.Hob.Event.CarbonFilterMaxSaturationReached",
];

/** The catalog of event keys per appliance type (`homeappliances[].type`). */
export const EVENT_CATALOG: Readonly<Record<string, readonly string[]>> = {
  Dishwasher: [
    PROGRAM_FINISHED,
    PROGRAM_ABORTED,
    "Dishcare.Dishwasher.Event.SaltNearlyEmpty",
    "Dishcare.Dishwasher.Event.SaltLack",
    "Dishcare.Dishwasher.Event.ProgramBlockedSaltLack",
    "Dishcare.Dishwasher.Event.RinseAidNearlyEmpty",
    "Dishcare.Dishwasher.Event.RinseAidLack",
    "Dishcare.Dishwasher.Event.MachineCareReminder",
    "Dishcare.Dishwasher.Event.MachineCareAndFilterCleaningReminder",
    "Dishcare.Dishwasher.Event.MachineCareAndLowMaintenanceFilterCleaningReminder",
    "Dishcare.Dishwasher.Event.SmartFilterCleaningReminder",
    // Descriptions S155EB800E, SMV4HCX48E, SMH4ECX14E, Kessel dishwasher-tls and krobi's SX87TX02CE; SN658X06TE
    // names the water events, the update offer and the faults, and alone the customer service request.
    AQUA_STOP,
    LOW_WATER_PRESSURE,
    CUSTOMER_SERVICE_REQUEST,
    SOFTWARE_UPDATE_SUCCESSFUL,
    CONFIRM_PERMANENT_REMOTE_START,
    CONNECT_LOCAL_WIFI,
    SOFTWARE_DOWNLOAD_AVAILABLE,
    SOFTWARE_UPDATE_AVAILABLE,
    "Dishcare.Dishwasher.Event.CheckFilterSystem",
    "Dishcare.Dishwasher.Event.DrainPumpBlocked",
    "Dishcare.Dishwasher.Event.DrainingNotPossible",
    "Dishcare.Dishwasher.Event.InternalError",
    "Dishcare.Dishwasher.Event.LowVoltage",
    "Dishcare.Dishwasher.Event.WaterheaterCalcified",
    // The rating of the Intelligent program: krobi's SX87TX02CE and Kessel dishwasher-tls.
    "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.NotPossible.BottleWashEnabledLastProgramRun",
    "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.NotPossible.CLSModeEnabledLastProgramRun",
    "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.NotPossible.LastProgramRunNotFinishedSuccessfully",
    "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.NotPossible.PretreatmentEnabledLastProgramRun",
    "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.NotPossible.SpeedModeEnabledLastProgramRun",
    "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.Requested",
    "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.RequestedStillSatisfied",
    "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.WillNotBePossible.BottleWashEnabled",
    "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.WillNotBePossible.CLSModeEnabled",
    "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.WillNotBePossible.PretreatmentEnabled",
    "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.WillNotBePossible.SpeedModeEnabled",
  ],
  Washer: [
    PROGRAM_FINISHED,
    PROGRAM_ABORTED,
    "LaundryCare.Washer.Event.IDos1FillLevelPoor",
    "LaundryCare.Washer.Event.IDos2FillLevelPoor",
    ...LAUNDRY_EVENTS,
    ...WASHING_EVENTS,
  ],
  Dryer: [
    PROGRAM_FINISHED,
    PROGRAM_ABORTED,
    "LaundryCare.Dryer.Event.DryingProcessFinished",
    ...LAUNDRY_EVENTS,
    // Description WT8HXE70NL.
    "LaundryCare.Dryer.Event.CondensateContainerFull",
    "LaundryCare.Dryer.Event.CondensateTray.TrayOpen",
    "LaundryCare.Dryer.Event.ConnectedDry.DontDry",
    "LaundryCare.Dryer.Event.ConnectedDry.DontDrySilk",
    "LaundryCare.Dryer.Event.ConnectedDry.LaundryTooMoist",
    "LaundryCare.Dryer.Event.ConnectedDry.NoDryingProgram",
    "LaundryCare.Dryer.Event.ConnectedDry.SingleDryLargeItems",
    "LaundryCare.Dryer.Event.ConnectedDry.UseBasket",
    "LaundryCare.Dryer.Event.ConnectedDry.WasherTooLoaded",
    "LaundryCare.Dryer.Event.CoolDownPhaseRunning",
    "LaundryCare.Dryer.Event.DryerSelfCleaning.CleanLintFilter",
    "LaundryCare.Dryer.Event.DryerSelfCleaning.CleanSelfCleaningModule",
    "LaundryCare.Dryer.Event.EvaporatorFrozen",
    "LaundryCare.Dryer.Event.LintFilterFull",
    "LaundryCare.Dryer.Event.Maintenance.DepthFillAgent",
    "LaundryCare.Dryer.Event.Maintenance.DepthFillWater",
    "LaundryCare.Dryer.Event.Maintenance.DrainSet",
    "LaundryCare.Dryer.Event.Maintenance.QuickFillWater",
    "LaundryCare.Dryer.Event.Maintenance.Remind",
    "LaundryCare.Dryer.Event.RefresherContainerEmpty",
    // Description WQ46B2C40.
    "LaundryCare.Common.Event.DoorNotLockable",
    "LaundryCare.Common.Event.DoorNotUnlockable",
    "LaundryCare.Dryer.Event.ProgramFeedback.CupboardDry.Request",
    "LaundryCare.Dryer.Event.ProgramFeedback.CupboardDryPlus.Request",
    "LaundryCare.Dryer.Event.ProgramFeedback.IronDry.Request",
  ],
  WasherDryer: [
    PROGRAM_FINISHED,
    PROGRAM_ABORTED,
    "LaundryCare.Washer.Event.IDos1FillLevelPoor",
    "LaundryCare.Washer.Event.IDos2FillLevelPoor",
    "LaundryCare.Dryer.Event.DryingProcessFinished",
    ...LAUNDRY_EVENTS,
    ...WASHING_EVENTS,
    // The drying part: WDU28513, WDU8H540IT; the cooling water: WNC25410GB.
    "LaundryCare.Dryer.Event.CoolDownPhaseRunning",
    "LaundryCare.Dryer.Event.EvaporatorFrozen",
    "LaundryCare.WasherDryer.Event.MissingCoolingWaterFlow",
  ],
  CleaningRobot: [
    PROGRAM_FINISHED,
    PROGRAM_ABORTED,
    "ConsumerProducts.CleaningRobot.Event.EmptyDustBoxAndCleanFilter",
    "ConsumerProducts.CleaningRobot.Event.RobotIsStuck",
    "ConsumerProducts.CleaningRobot.Event.DockingStationNotFound",
    "ConsumerProducts.CleaningRobot.Event.DustBin.NotInstalled",
    "ConsumerProducts.CleaningRobot.Event.Robot.Lifted",
  ],
  CoffeeMaker: [
    "ConsumerProducts.CoffeeMaker.Event.BeanContainerEmpty",
    "ConsumerProducts.CoffeeMaker.Event.WaterTankEmpty",
    "ConsumerProducts.CoffeeMaker.Event.DripTrayFull",
    "ConsumerProducts.CoffeeMaker.Event.DescalingIn20Cups",
    "ConsumerProducts.CoffeeMaker.Event.DescalingIn15Cups",
    "ConsumerProducts.CoffeeMaker.Event.DescalingIn10Cups",
    "ConsumerProducts.CoffeeMaker.Event.DescalingIn5Cups",
    "ConsumerProducts.CoffeeMaker.Event.DeviceShouldBeDescaled",
    "ConsumerProducts.CoffeeMaker.Event.DeviceDescalingOverdue",
    "ConsumerProducts.CoffeeMaker.Event.DeviceDescalingBlockage",
    "ConsumerProducts.CoffeeMaker.Event.DeviceShouldBeCleaned",
    "ConsumerProducts.CoffeeMaker.Event.DeviceCleaningOverdue",
    "ConsumerProducts.CoffeeMaker.Event.CalcNCleanIn20Cups",
    "ConsumerProducts.CoffeeMaker.Event.CalcNCleanIn15Cups",
    "ConsumerProducts.CoffeeMaker.Event.CalcNCleanIn10Cups",
    "ConsumerProducts.CoffeeMaker.Event.CalcNCleanIn5Cups",
    "ConsumerProducts.CoffeeMaker.Event.DeviceShouldBeCalcNCleaned",
    "ConsumerProducts.CoffeeMaker.Event.DeviceCalcNCleanOverdue",
    "ConsumerProducts.CoffeeMaker.Event.DeviceCalcNCleanBlockage",
    "ConsumerProducts.CoffeeMaker.Event.KeepMilkTankCool",
    // Description TI9555X1DE.
    CUSTOMER_SERVICE_REQUEST,
    SOFTWARE_UPDATE_SUCCESSFUL,
    PROGRAM_FINISHED,
    SOFTWARE_UPDATE_AVAILABLE,
    "ConsumerProducts.CoffeeMaker.Event.AdjustGrindSetting",
    "ConsumerProducts.CoffeeMaker.Event.BrewingUnitIsMissing",
    "ConsumerProducts.CoffeeMaker.Event.CallHotline",
    "ConsumerProducts.CoffeeMaker.Event.CleanBrewingUnit",
    "ConsumerProducts.CoffeeMaker.Event.CleanFillWaterTank",
    "ConsumerProducts.CoffeeMaker.Event.CleanMilkTank",
    "ConsumerProducts.CoffeeMaker.Event.CloseDoor",
    "ConsumerProducts.CoffeeMaker.Event.CoffeeOutletMissing",
    "ConsumerProducts.CoffeeMaker.Event.DeactivatePlaylist",
    "ConsumerProducts.CoffeeMaker.Event.DeviceIsToCold4C",
    "ConsumerProducts.CoffeeMaker.Event.DripTrayNotInserted",
    "ConsumerProducts.CoffeeMaker.Event.EmptyDripTray",
    "ConsumerProducts.CoffeeMaker.Event.EmptyDripTrayRemoveContainer",
    "ConsumerProducts.CoffeeMaker.Event.EmptyMilkTank",
    "ConsumerProducts.CoffeeMaker.Event.EmptyWaterTank",
    "ConsumerProducts.CoffeeMaker.Event.Enjoy",
    "ConsumerProducts.CoffeeMaker.Event.FillDescaler",
    "ConsumerProducts.CoffeeMaker.Event.InsertWaterFilter",
    "ConsumerProducts.CoffeeMaker.Event.MilkContainerConnected",
    "ConsumerProducts.CoffeeMaker.Event.MilkContainerRemoved",
    "ConsumerProducts.CoffeeMaker.Event.MilkReminder",
    "ConsumerProducts.CoffeeMaker.Event.MilkStillOK",
    "ConsumerProducts.CoffeeMaker.Event.MilkTubeRemoved",
    "ConsumerProducts.CoffeeMaker.Event.NotEnoughPomaceCapacityForThisKindOfBeverage",
    "ConsumerProducts.CoffeeMaker.Event.NotEnoughWaterForThisKindOfBeverage",
    "ConsumerProducts.CoffeeMaker.Event.PlaceContainerUnderOutlet",
    "ConsumerProducts.CoffeeMaker.Event.PlaceEmptyGlassUnderOutlet",
    "ConsumerProducts.CoffeeMaker.Event.PowerSupplyError",
    "ConsumerProducts.CoffeeMaker.Event.PressOnOff",
    "ConsumerProducts.CoffeeMaker.Event.RefillEmptyBeanContainer",
    "ConsumerProducts.CoffeeMaker.Event.RefillEmptyWaterTank",
    "ConsumerProducts.CoffeeMaker.Event.RefillRemovedMilkContainer",
    "ConsumerProducts.CoffeeMaker.Event.RemoveContainerUnderOutlet",
    "ConsumerProducts.CoffeeMaker.Event.RemoveMilkContainer",
    "ConsumerProducts.CoffeeMaker.Event.RemoveWaterFilter",
    "ConsumerProducts.CoffeeMaker.Event.RestartAppliance",
    "ConsumerProducts.CoffeeMaker.Event.ServiceProgramFinished",
    "ConsumerProducts.CoffeeMaker.Event.SpecialRinsing",
    "ConsumerProducts.CoffeeMaker.Event.SwitchOffPower30sekBackOn",
    "ConsumerProducts.CoffeeMaker.Event.SystemHasRunDry",
    "ConsumerProducts.CoffeeMaker.Event.ThrowCleaningDiscInTheDrawer",
    "ConsumerProducts.CoffeeMaker.Event.UnderOverVoltage",
    "ConsumerProducts.CoffeeMaker.Event.WaterFilterShouldBeChanged",
    "ConsumerProducts.CoffeeMaker.Event.WaterTankNearlyEmpty",
    "ConsumerProducts.CoffeeMaker.Event.WaterTankNotInserted",
  ],
  Oven: [
    PROGRAM_FINISHED,
    PROGRAM_ABORTED,
    ALARM_CLOCK_ELAPSED,
    "Cooking.Oven.Event.PreheatFinished",
    "Cooking.Oven.Event.RegularPreheatFinished",
    // Description B47CS22G0.
    CUSTOMER_SERVICE_REQUEST,
    SOFTWARE_UPDATE_AVAILABLE,
    "Cooking.Oven.Event.ApplianceModuleError",
    "Cooking.Oven.Event.CavityHeatup",
    "Cooking.Oven.Event.CavityTemperatureTooHigh",
    "Cooking.Oven.Event.OperatingTimeLimitReached",
    "Cooking.Oven.Event.SubsequentCookingRequest",
    "Cooking.Oven.Event.UserInteractionRequired",
    // Kessel oven-tls.
    CONFIRM_PERMANENT_REMOTE_START,
    SOFTWARE_DOWNLOAD_AVAILABLE,
    SOFTWARE_UPDATE_SUCCESSFUL,
    // The same description, of its cavity. Nine more it names there stand above without the cavity (eventNames).
    "Cooking.Oven.Event.Cavity.001.AfterPyrolysisCleaning",
    "Cooking.Oven.Event.Cavity.001.ApplySteamShot",
    "Cooking.Oven.Event.Cavity.001.BakingSensorProgramAborted",
    "Cooking.Oven.Event.Cavity.001.CavityTemperatureTooHighInfo",
    "Cooking.Oven.Event.Cavity.001.ClockPermanentOn",
    "Cooking.Oven.Event.Cavity.001.CloseDoor",
    "Cooking.Oven.Event.Cavity.001.CloseFrontPanel",
    "Cooking.Oven.Event.Cavity.001.CutNow",
    "Cooking.Oven.Event.Cavity.001.CutOpenLater",
    "Cooking.Oven.Event.Cavity.001.DescaleBeforeSteam",
    "Cooking.Oven.Event.Cavity.001.DescalingCompleted",
    "Cooking.Oven.Event.Cavity.001.DescalingReminder",
    "Cooking.Oven.Event.Cavity.001.DescalingRequest",
    "Cooking.Oven.Event.Cavity.001.DryCompartment",
    "Cooking.Oven.Event.Cavity.001.EasyClean",
    "Cooking.Oven.Event.Cavity.001.EmptyWaterContainer",
    "Cooking.Oven.Event.Cavity.001.ErrorBakingSensor",
    "Cooking.Oven.Event.Cavity.001.ErrorCodeE0502",
    "Cooking.Oven.Event.Cavity.001.ErrorDoorLatch",
    "Cooking.Oven.Event.Cavity.001.ErrorPermanentButtonPressing",
    "Cooking.Oven.Event.Cavity.001.ErrorSteamSystem",
    "Cooking.Oven.Event.Cavity.001.EstimationTimedOut",
    "Cooking.Oven.Event.Cavity.001.FastPreheatFinished",
    "Cooking.Oven.Event.Cavity.001.FillWaterContainer",
    "Cooking.Oven.Event.Cavity.001.ForceFlushing",
    "Cooking.Oven.Event.Cavity.001.InsertFoodLater",
    "Cooking.Oven.Event.Cavity.001.InsertFoodNow",
    "Cooking.Oven.Event.Cavity.001.InsertWaterContainer",
    "Cooking.Oven.Event.Cavity.001.IsNotShownAgain",
    "Cooking.Oven.Event.Cavity.001.LeaveDoorOpen",
    "Cooking.Oven.Event.Cavity.001.MaxMeatprobeTemperatureExceeded",
    "Cooking.Oven.Event.Cavity.001.MeatprobeContinueCooking",
    "Cooking.Oven.Event.Cavity.001.MeatprobeIncompatibleOperation",
    "Cooking.Oven.Event.Cavity.001.MeatprobeNecessary",
    "Cooking.Oven.Event.Cavity.001.MeatprobeTemperatureReached",
    "Cooking.Oven.Event.Cavity.001.OpenDoor",
    "Cooking.Oven.Event.Cavity.001.OpenDoorInfrequently",
    "Cooking.Oven.Event.Cavity.001.OvenLockWhileCoolingDown",
    "Cooking.Oven.Event.Cavity.001.PrepareDescaling",
    "Cooking.Oven.Event.Cavity.001.PrepareDrying",
    "Cooking.Oven.Event.Cavity.001.PyroRemoveAccessory",
    "Cooking.Oven.Event.Cavity.001.PyrolysisRemoveTank",
    "Cooking.Oven.Event.Cavity.001.RinseWaterTank",
    "Cooking.Oven.Event.Cavity.001.ToColdForSteamBoost",
    "Cooking.Oven.Event.Cavity.001.TurnFoodLater",
    "Cooking.Oven.Event.Cavity.001.TurnFoodNow",
    "Cooking.Oven.Event.Cavity.001.TurnFoodNowMeatprobe",
    "Cooking.Oven.Event.Cavity.001.TurnJointNow",
    "Cooking.Oven.Event.Cavity.001.UnplugMeatprobe",
    "Cooking.Oven.Event.Cavity.001.WipeOutCavityEasyClean",
  ],
  Microwave: [PROGRAM_FINISHED, PROGRAM_ABORTED],
  // No ProgramAborted on a hob — verified against the class registrations.
  Hob: HOB_EVENTS,
  // "Cooktop" is another name of the hob: the Home Connect team says the API knows only Hob, the generalisation of
  // both (aiohomeconnect PR #212, merged 2026-11-06); homebridge-homeconnect still lists the old name.
  Cooktop: HOB_EVENTS,
  Hood: [
    PROGRAM_FINISHED,
    "Cooking.Common.Event.Hood.GreaseFilterMaxSaturationNearlyReached",
    "Cooking.Common.Event.Hood.GreaseFilterMaxSaturationReached",
    FAVORITE_1,
    FAVORITE_2,
  ],
  CookProcessor: [
    PROGRAM_FINISHED,
    PROGRAM_ABORTED,
    // Description MCC9555DWC.
    SOFTWARE_UPDATE_SUCCESSFUL,
    SOFTWARE_UPDATE_AVAILABLE,
    SOFTWARE_DOWNLOAD_AVAILABLE,
    "BSH.Common.Event.Content.DownloadError",
    "ConsumerProducts.CookProcessor.Event.ResumingRecipe",
    "ConsumerProducts.CookProcessor.Event.StepFinished",
  ],
  WarmingDrawer: [],
  FridgeFreezer: [
    "Refrigeration.FridgeFreezer.Event.DoorAlarmFreezer",
    "Refrigeration.FridgeFreezer.Event.DoorAlarmRefrigerator",
    "Refrigeration.FridgeFreezer.Event.TemperatureAlarmFreezer",
    // krobi's KG49NSBBF and Kessel fridge-tls.
    SOFTWARE_UPDATE_SUCCESSFUL,
    SOFTWARE_UPDATE_AVAILABLE,
    SOFTWARE_DOWNLOAD_AVAILABLE,
    "Refrigeration.FridgeFreezer.Event.ApplianceError",
  ],
  Freezer: [
    "Refrigeration.FridgeFreezer.Event.DoorAlarmFreezer",
    "Refrigeration.FridgeFreezer.Event.TemperatureAlarmFreezer",
  ],
  Refrigerator: ["Refrigeration.FridgeFreezer.Event.DoorAlarmRefrigerator"],
  WineCooler: [],
  AirConditioner: [],
};

/**
 * The event keys to create upfront for an appliance type. An unknown type gets
 * none — events for it are still created the moment they first arrive over the
 * stream (nothing is lost, just not pre-created; the catalog is then extended).
 *
 * @param haType the appliance type from the API (e.g. "WasherDryer")
 * @returns the catalog event keys, or an empty list for an unknown type
 */
export function eventKeysForType(haType: string | undefined): readonly string[] {
  return (haType && EVENT_CATALOG[haType]) || [];
}

/** Types whose door can be locked → they get `doors.doorLocked` next to `doors.door`. */
export const LOCKABLE_DOOR_TYPES: ReadonlySet<string> = new Set([
  "Oven",
  "Microwave",
  "Washer",
  "Dryer",
  "WasherDryer",
]);

/**
 * Types without any programs → no `programs.*` channel is created (an existing one is migrated away). The air
 * conditioner is not one of them: the official API lists six programs and three options for it (Active clean,
 * Auto, Cool, Dry, Fan, Heat; key research 2026-09-30) — the type source's class only lacks the mixin.
 */
export const PROGRAMLESS_TYPES: ReadonlySet<string> = new Set([
  "Freezer",
  "FridgeFreezer",
  "Refrigerator",
  "WineCooler",
]);
