// The adapter's own texts for the datapoints it knows: a readable name in every
// language (it beats the cloud's, which comes in one language, and the catalog
// events never appear in a REST answer), and a short plain-language description for every datapoint whose meaning is
// the same on every appliance.
//
// Fleet rule (krobi 2026-09-02): the description is an explanation a user can
// read, never the manufacturer's key. And EVERY datapoint gets one — krobi
// 2026-09-07: "why can't you translate EVERYTHING, whether my machines use it or
// anybody else's". Where the manufacturer documents nothing and
// the value is opaque, the honest sentence says exactly that; what is never
// allowed is an invented meaning, and what is no longer allowed is silence.
//
// Every appliance type is first-class here, not only the ones we can test with.

import type { I18nKey } from "./i18n";
import { lookUp } from "./numbered-parts";

/** The texts for one BSH key: our own name and the explanation. */
export interface StateText {
  /**
   * Translation key for `common.name`. A name of OURS always wins over the
   * cloud's: it reaches all eleven languages, while the cloud sends one — and
   * measured at a live installation on 2026-09-12, not reliably the one that was
   * asked for. `Accept-Language: de-DE` still answered "Power status" and
   * "Childproof lock", and the very same key came back German on one appliance
   * and English on another. Where this table has no entry, the cloud name fills
   * the gap; `humanizeId` is the last resort.
   */
  name?: I18nKey;
  /** Translation key for `common.desc`. */
  desc?: I18nKey;
}

/**
 * The compartments a refrigeration appliance can have, each with a fully
 * translated door name. A placeholder would not do: `%s` is filled with the SAME
 * text in every language, so a German tree ended up with "Tür Freezer offen".
 * An unknown compartment still falls back to the placeholder form — a new one
 * arrives readable, just in English.
 *
 * Lives here and not next to the door expansion in `value-transformer`: a door
 * status is a TYPE special case (one enum key becomes one or two booleans with
 * their own ids), not a text one. The expansion stays where it is, the texts
 * belong where every other text is — otherwise a completeness check over
 * {@link STATE_TEXTS} reports eleven translated datapoints as unnamed.
 */
export const DOOR_COMPARTMENT_NAMES: Partial<Record<string, I18nKey>> = {
  Refrigerator: "doorOpenRefrigerator",
  Refrigerator2: "doorOpenRefrigerator2",
  Refrigerator3: "doorOpenRefrigerator3",
  Freezer: "doorOpenFreezer",
  BottleCooler: "doorOpenBottleCooler",
  Chiller: "doorOpenChiller",
  ChillerCommon: "doorOpenChillerCommon",
  ChillerLeft: "doorOpenChillerLeft",
  ChillerRight: "doorOpenChillerRight",
  FlexCompartment: "doorOpenFlexCompartment",
  WineCompartment: "doorOpenWineCompartment",
};

const DESCALING_ADVANCE: I18nKey = "evDescalingAdvanceDesc";
const CALC_N_CLEAN_ADVANCE: I18nKey = "evCalcNCleanAdvanceDesc";

/**
 * BSH key → the adapter's texts. Every entry carries its explanation and — except
 * the two program roots, named in value-transformer — the adapter's own name:
 * since 2026-09-12 the own name beats the cloud's (the cloud
 * answers in whatever language it likes, ours reaches eleven).
 */
export const STATE_TEXTS: Readonly<Record<string, StateText>> = {
  // ─── events: common ────────────────────────────────────────────────────────
  "BSH.Common.Event.ProgramFinished": { name: "evProgramFinished", desc: "evProgramFinishedDesc" },
  // Listed by the type source among the EVENT keys; it names only the value type.
  "BSH.Common.EnumType.EventPresentState": { name: "evUnnamed", desc: "evUnnamedDesc" },
  "BSH.Common.Event.ProgramAborted": { name: "evProgramAborted", desc: "evProgramAbortedDesc" },
  // Sent by a dishwasher after an update (measured 2026-10-20); until then it showed an English name and no explanation.
  "BSH.Common.Event.SoftwareUpdateSuccessful": {
    name: "evSoftwareUpdateSuccessful",
    desc: "evSoftwareUpdateSuccessfulDesc",
  },
  "BSH.Common.Event.AlarmClockElapsed": { name: "evAlarmClockElapsed", desc: "evAlarmClockElapsedDesc" },
  "BSH.Common.Event.Favorite.001.ExternalTrigger": { name: "evFavorite1", desc: "evFavorite1Desc" },
  "BSH.Common.Event.Favorite.002.ExternalTrigger": { name: "evFavorite2", desc: "evFavorite1Desc" },
  // ─── events: dishwasher ────────────────────────────────────────────────────
  "Dishcare.Dishwasher.Event.SaltNearlyEmpty": { name: "evSaltNearlyEmpty", desc: "evSaltNearlyEmptyDesc" },
  "Dishcare.Dishwasher.Event.SaltLack": { name: "evSaltLack", desc: "evSaltLackDesc" },
  "Dishcare.Dishwasher.Event.ProgramBlockedSaltLack": {
    name: "evProgramBlockedSaltLack",
    desc: "evProgramBlockedSaltLackDesc",
  },
  "Dishcare.Dishwasher.Event.RinseAidNearlyEmpty": {
    name: "evRinseAidNearlyEmpty",
    desc: "evRinseAidNearlyEmptyDesc",
  },
  "Dishcare.Dishwasher.Event.RinseAidLack": { name: "evRinseAidLack", desc: "evRinseAidLackDesc" },
  "Dishcare.Dishwasher.Event.MachineCareReminder": {
    name: "evMachineCareReminder",
    desc: "evMachineCareReminderDesc",
  },
  "Dishcare.Dishwasher.Event.MachineCareAndFilterCleaningReminder": {
    name: "evMachineCareAndFilterCleaningReminder",
    desc: "evMachineCareAndFilterCleaningReminderDesc",
  },
  "Dishcare.Dishwasher.Event.MachineCareAndLowMaintenanceFilterCleaningReminder": {
    name: "evMachineCareAndLowMaintenanceFilterCleaningReminder",
    desc: "evMachineCareAndLowMaintenanceFilterCleaningReminderDesc",
  },
  "Dishcare.Dishwasher.Event.SmartFilterCleaningReminder": {
    name: "evSmartFilterCleaningReminder",
    desc: "evSmartFilterCleaningReminderDesc",
  },
  // ─── events: laundry ───────────────────────────────────────────────────────
  "LaundryCare.Washer.Event.IDos1FillLevelPoor": { name: "evIDos1FillLevelPoor", desc: "evIDos1FillLevelPoorDesc" },
  "LaundryCare.Washer.Event.IDos2FillLevelPoor": { name: "evIDos2FillLevelPoor", desc: "evIDos2FillLevelPoorDesc" },
  "LaundryCare.Dryer.Event.DryingProcessFinished": {
    name: "evDryingProcessFinished",
    desc: "evDryingProcessFinishedDesc",
  },
  // Laundry events of a live washer-dryer (2026-09-30) that the type source does not list: the meaning is the
  // appliance's own cloud name (a single language) together with its key — nothing beyond what those two say.
  "BSH.Common.Event.AquaStopOccured": { name: "evAquaStop", desc: "evAquaStopDesc" },
  "BSH.Common.Event.LowWaterPressure": { name: "evLowWaterPressure", desc: "evLowWaterPressureDesc" },
  "LaundryCare.Common.Event.DelayedShutdown": { name: "evDelayedShutdown", desc: "evDelayedShutdownDesc" },
  "LaundryCare.Common.Event.DelayedShutdownCanceled": {
    name: "evDelayedShutdownCanceled",
    desc: "evDelayedShutdownCanceledDesc",
  },
  "LaundryCare.Common.Event.DoorNotLockable": { name: "evDoorNotLockable", desc: "evDoorNotLockableDesc" },
  "LaundryCare.Common.Event.DoorNotUnlockable": { name: "evDoorNotUnlockable", desc: "evDoorNotUnlockableDesc" },
  "LaundryCare.Common.Event.DoorOpen": { name: "evCloseDoor", desc: "evCloseDoorDesc" },
  "LaundryCare.Common.Event.FatalErrorOccured": { name: "evFatalError", desc: "evFatalErrorDesc" },
  "LaundryCare.Common.Event.FoamDetection": { name: "evFoamDetection", desc: "evFoamDetectionDesc" },
  "LaundryCare.Common.Event.SupplyPower.BlackedOut": { name: "evPowerBlackedOut", desc: "evPowerBlackedOutDesc" },
  "LaundryCare.Common.Event.SupplyPower.SupplyVoltageTooLow": {
    name: "evVoltageTooLow",
    desc: "evVoltageTooLowDesc",
  },
  // The cloud names both "Drain pump blocked"; the key names a circulation pump — the name says only what both
  // agree on, and the key's own words tell the two faults apart.
  "LaundryCare.Washer.Event.Circulation.Pump.ErrorLockedRotor": {
    name: "evPumpLockedRotor",
    desc: "evPumpLockedRotorDesc",
  },
  "LaundryCare.Washer.Event.Circulation.Pump.ErrorMaxTorque": { name: "evPumpMaxTorque", desc: "evPumpMaxTorqueDesc" },
  "LaundryCare.Washer.Event.IDosUnitDefect": { name: "evIDosUnitDefect", desc: "evIDosUnitDefectDesc" },
  "LaundryCare.Washer.Event.PumpError": { name: "evPumpError", desc: "evPumpErrorDesc" },
  "LaundryCare.Washer.Event.Spin.SpinAbort": { name: "evSpinAbort", desc: "evSpinAbortDesc" },
  "LaundryCare.Washer.Event.WaterSupply.WarmWaterAbsent": {
    name: "evWarmWaterAbsent",
    desc: "evWarmWaterAbsentDesc",
  },
  // Events named by the descriptions of real appliances that the type source does not list (the sources per type:
  // device-catalog.ts). The meaning comes from the manufacturer's own notification texts for the key; name and
  // explanation are ours.
  "BSH.Common.Event.ConfirmPermanentRemoteStart": {
    name: "evConfirmPermanentRemoteStart",
    desc: "evConfirmPermanentRemoteStartDesc",
  },
  "BSH.Common.Event.ConnectLocalWiFi": { name: "evConnectLocalWiFi", desc: "evConnectLocalWiFiDesc" },
  "BSH.Common.Event.Content.DownloadError": { name: "evContentDownloadError", desc: "evContentDownloadErrorDesc" },
  "BSH.Common.Event.HomeConnectApplianceDataMissing": {
    name: "evApplianceDataMissing",
    desc: "evApplianceDataMissingDesc",
  },
  "BSH.Common.Event.SoftwareDownloadAvailable": {
    name: "evSoftwareDownloadAvailable",
    desc: "evSoftwareDownloadAvailableDesc",
  },
  "BSH.Common.Event.SoftwareUpdateAvailable": {
    name: "evSoftwareUpdateAvailable",
    desc: "evSoftwareUpdateAvailableDesc",
  },
  "Cooking.Common.Event.ApplianceModuleError": { name: "evCookingModuleError", desc: "evCookingModuleErrorDesc" },
  "Cooking.Common.Event.ApplianceOverheated": { name: "evApplianceOverheated", desc: "evApplianceOverheatedDesc" },
  "Cooking.Common.Event.ConfirmActionAtAppliance": {
    name: "evConfirmActionAtAppliance",
    desc: "evConfirmActionAtApplianceDesc",
  },
  "ConsumerProducts.CookProcessor.Event.ResumingRecipe": { name: "evResumingRecipe", desc: "evResumingRecipeDesc" },
  "ConsumerProducts.CookProcessor.Event.StepFinished": {
    name: "evCookingStepFinished",
    desc: "evCookingStepFinishedDesc",
  },
  "Cooking.Oven.Event.ApplianceModuleError": { name: "evOvenModuleError", desc: "evOvenModuleErrorDesc" },
  "Cooking.Oven.Event.CavityHeatup": { name: "evCavityHeatup", desc: "evCavityHeatupDesc" },
  "Cooking.Oven.Event.CavityTemperatureTooHigh": { name: "evCavityTooHot", desc: "evCavityTooHotDesc" },
  "Cooking.Oven.Event.OperatingTimeLimitReached": {
    name: "evOperatingTimeLimitReached",
    desc: "evOperatingTimeLimitReachedDesc",
  },
  "Cooking.Oven.Event.SubsequentCookingRequest": {
    name: "evSubsequentCookingRequest",
    desc: "evSubsequentCookingRequestDesc",
  },
  "Cooking.Oven.Event.UserInteractionRequired": {
    name: "evUserInteractionRequired",
    desc: "evUserInteractionRequiredDesc",
  },
  // An event of one cavity: for every cavity, without its number. What the app also names without a cavity stands under
  // that name.
  "Cooking.Oven.Event.Cavity.<n>.AfterPyrolysisCleaning": {
    name: "evPyrolysisWipeOut",
    desc: "evPyrolysisWipeOutDesc",
  },
  "Cooking.Oven.Event.Cavity.<n>.ApplySteamShot": { name: "evApplySteamShot", desc: "evApplySteamShotDesc" },
  "Cooking.Oven.Event.Cavity.<n>.CavityTemperatureTooHighInfo": {
    name: "evCavityCoolForResult",
    desc: "evCavityCoolForResultDesc",
  },
  "Cooking.Oven.Event.Cavity.<n>.ClockPermanentOn": { name: "evClockPermanentOn", desc: "evClockPermanentOnDesc" },
  "Cooking.Oven.Event.Cavity.<n>.CloseDoor": { name: "evCloseDoor", desc: "evCloseDoorDesc" },
  "Cooking.Oven.Event.Cavity.<n>.CutNow": { name: "evCutNow", desc: "evCutNowDesc" },
  "Cooking.Oven.Event.Cavity.<n>.CutOpenLater": { name: "evCutOpenLater", desc: "evCutOpenLaterDesc" },
  "Cooking.Oven.Event.Cavity.<n>.DescaleBeforeSteam": {
    name: "evDescaleBeforeSteam",
    desc: "evDescaleBeforeSteamDesc",
  },
  "Cooking.Oven.Event.Cavity.<n>.DescalingCompleted": {
    name: "evOvenDescalingCompleted",
    desc: "evOvenDescalingCompletedDesc",
  },
  "Cooking.Oven.Event.Cavity.<n>.DescalingReminder": {
    name: "evOvenDescalingReminder",
    desc: "evOvenDescalingReminderDesc",
  },
  "Cooking.Oven.Event.Cavity.<n>.DryCompartment": { name: "evDryCompartment", desc: "evDryCompartmentDesc" },
  "Cooking.Oven.Event.Cavity.<n>.EasyClean": { name: "evEasyClean", desc: "evEasyCleanDesc" },
  "Cooking.Oven.Event.Cavity.<n>.ErrorBakingSensor": { name: "evErrorBakingSensor", desc: "evErrorBakingSensorDesc" },
  "Cooking.Oven.Event.Cavity.<n>.ErrorCodeE0502": { name: "evErrorE0502", desc: "evErrorE0502Desc" },
  "Cooking.Oven.Event.Cavity.<n>.ErrorDoorLatch": { name: "evErrorDoorLatch", desc: "evErrorDoorLatchDesc" },
  "Cooking.Oven.Event.Cavity.<n>.ErrorPermanentButtonPressing": {
    name: "evErrorButtonStuck",
    desc: "evErrorButtonStuckDesc",
  },
  "Cooking.Oven.Event.Cavity.<n>.ErrorSteamSystem": { name: "evErrorSteamSystem", desc: "evErrorSteamSystemDesc" },
  "Cooking.Oven.Event.Cavity.<n>.EstimationTimedOut": {
    name: "evEstimationTimedOut",
    desc: "evEstimationTimedOutDesc",
  },
  "Cooking.Oven.Event.Cavity.<n>.FillWaterContainer": { name: "evOvenFillTank", desc: "evOvenFillTankDesc" },
  "Cooking.Oven.Event.Cavity.<n>.InsertFoodLater": { name: "evInsertFoodLater", desc: "evInsertFoodLaterDesc" },
  "Cooking.Oven.Event.Cavity.<n>.InsertFoodNow": { name: "evInsertFoodNow", desc: "evInsertFoodNowDesc" },
  "Cooking.Oven.Event.Cavity.<n>.IsNotShownAgain": { name: "evNotShownAgain", desc: "evNotShownAgainDesc" },
  "Cooking.Oven.Event.Cavity.<n>.LeaveDoorOpen": { name: "evLeaveDoorOpen", desc: "evLeaveDoorOpenDesc" },
  "Cooking.Oven.Event.Cavity.<n>.MaxMeatprobeTemperatureExceeded": { name: "evProbeTooHot", desc: "evProbeTooHotDesc" },
  "Cooking.Oven.Event.Cavity.<n>.MeatprobeContinueCooking": {
    name: "evProbeKeepsHeating",
    desc: "evProbeKeepsHeatingDesc",
  },
  "Cooking.Oven.Event.Cavity.<n>.MeatprobeNecessary": { name: "evProbeNecessary", desc: "evProbeNecessaryDesc" },
  "Cooking.Oven.Event.Cavity.<n>.MeatprobeTemperatureReached": { name: "evProbeReached", desc: "evProbeReachedDesc" },
  "Cooking.Oven.Event.Cavity.<n>.OpenDoor": { name: "evOvenOpenDoor", desc: "evOvenOpenDoorDesc" },
  "Cooking.Oven.Event.Cavity.<n>.OpenDoorInfrequently": { name: "evOpenDoorRarely", desc: "evOpenDoorRarelyDesc" },
  "Cooking.Oven.Event.Cavity.<n>.PrepareDescaling": { name: "evPrepareDescaling", desc: "evPrepareDescalingDesc" },
  "Cooking.Oven.Event.Cavity.<n>.PrepareDrying": { name: "evCavityStillWet", desc: "evCavityStillWetDesc" },
  "Cooking.Oven.Event.Cavity.<n>.PyrolysisRemoveTank": {
    name: "evPyrolysisRemoveTank",
    desc: "evPyrolysisRemoveTankDesc",
  },
  "Cooking.Oven.Event.Cavity.<n>.PyroRemoveAccessory": { name: "evPyrolysisPrepare", desc: "evPyrolysisPrepareDesc" },
  "Cooking.Oven.Event.Cavity.<n>.RinseWaterTank": { name: "evRinseTank", desc: "evRinseTankDesc" },
  "Cooking.Oven.Event.Cavity.<n>.ToColdForSteamBoost": { name: "evTooColdForSteam", desc: "evTooColdForSteamDesc" },
  "Cooking.Oven.Event.Cavity.<n>.TurnFoodLater": { name: "evTurnFoodLater", desc: "evTurnFoodLaterDesc" },
  "Cooking.Oven.Event.Cavity.<n>.TurnFoodNow": { name: "evTurnFoodNow", desc: "evTurnFoodNowDesc" },
  "Cooking.Oven.Event.Cavity.<n>.TurnFoodNowMeatprobe": { name: "evTurnFoodNowProbe", desc: "evTurnFoodNowProbeDesc" },
  "Cooking.Oven.Event.Cavity.<n>.TurnJointNow": { name: "evTurnRoastNow", desc: "evTurnRoastNowDesc" },
  "Cooking.Oven.Event.Cavity.<n>.UnplugMeatprobe": { name: "evTooHotForProbe", desc: "evTooHotForProbeDesc" },
  "Cooking.Oven.Event.Cavity.<n>.WipeOutCavityEasyClean": {
    name: "evEasyCleanWipeOut",
    desc: "evEasyCleanWipeOutDesc",
  },
  "Cooking.Oven.Event.BakingSensorProgramAborted": { name: "evBakingSensorAborted", desc: "evBakingSensorAbortedDesc" },
  "Cooking.Oven.Event.CloseFrontPanel": { name: "evOvenCloseFrontPanel", desc: "evOvenCloseFrontPanelDesc" },
  "Cooking.Oven.Event.DescalingRequest": { name: "evOvenDescalingRequest", desc: "evOvenDescalingRequestDesc" },
  "Cooking.Oven.Event.EmptyWaterContainer": { name: "evOvenEmptyTank", desc: "evOvenEmptyTankDesc" },
  "Cooking.Oven.Event.FastPreheatFinished": { name: "evFastPreheatFinished", desc: "evFastPreheatFinishedDesc" },
  "Cooking.Oven.Event.ForceFlushing": { name: "evOvenForceFlushing", desc: "evOvenForceFlushingDesc" },
  "Cooking.Oven.Event.InsertWaterContainer": { name: "evWaterTankNotInserted", desc: "evWaterTankNotInsertedDesc" },
  "Cooking.Oven.Event.MeatprobeIncompatibleOperation": { name: "evProbeIncompatible", desc: "evProbeIncompatibleDesc" },
  "Cooking.Oven.Event.OvenLockWhileCoolingDown": { name: "evDoorLockedCooling", desc: "evDoorLockedCoolingDesc" },
  "Cooking.Hob.Event.CarbonFilterMaxSaturationNearlyReached": {
    name: "evCarbonFilterNearlySaturated",
    desc: "evCarbonFilterNearlySaturatedDesc",
  },
  "Cooking.Hob.Event.CarbonFilterMaxSaturationReached": {
    name: "evCarbonFilterSaturated",
    desc: "evCarbonFilterSaturatedDesc",
  },
  "Refrigeration.FridgeFreezer.Event.ApplianceError": {
    name: "evFridgeApplianceError",
    desc: "evFridgeApplianceErrorDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.AdjustGrindSetting": {
    name: "evAdjustGrindSetting",
    desc: "evAdjustGrindSettingDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.BrewingUnitIsMissing": {
    name: "evBrewingUnitMissing",
    desc: "evBrewingUnitMissingDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.CallHotline": { name: "evCallHotline", desc: "evCallHotlineDesc" },
  "ConsumerProducts.CoffeeMaker.Event.CleanBrewingUnit": { name: "evCleanBrewingUnit", desc: "evCleanBrewingUnitDesc" },
  "ConsumerProducts.CoffeeMaker.Event.CleanFillWaterTank": {
    name: "evCleanFillWaterTank",
    desc: "evCleanFillWaterTankDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.CleanMilkTank": { name: "evCleanMilkTank", desc: "evCleanMilkTankDesc" },
  "ConsumerProducts.CoffeeMaker.Event.CloseDoor": { name: "evCoffeeCloseDoor", desc: "evCoffeeCloseDoorDesc" },
  "ConsumerProducts.CoffeeMaker.Event.CoffeeOutletMissing": {
    name: "evCoffeeOutletMissing",
    desc: "evCoffeeOutletMissingDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.DeactivatePlaylist": {
    name: "evDeactivatePlaylist",
    desc: "evDeactivatePlaylistDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.DeviceIsToCold4C": {
    name: "evApplianceHeatingUp",
    desc: "evApplianceHeatingUpDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.DripTrayNotInserted": {
    name: "evDripTrayNotInserted",
    desc: "evDripTrayNotInsertedDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.EmptyDripTray": { name: "evEmptyDripTray", desc: "evEmptyDripTrayDesc" },
  "ConsumerProducts.CoffeeMaker.Event.EmptyDripTrayRemoveContainer": {
    name: "evEmptyDripTrayRemoveContainer",
    desc: "evEmptyDripTrayRemoveContainerDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.EmptyMilkTank": { name: "evEmptyMilkTank", desc: "evEmptyMilkTankDesc" },
  "ConsumerProducts.CoffeeMaker.Event.EmptyWaterTank": { name: "evEmptyWaterTank", desc: "evEmptyWaterTankDesc" },
  "ConsumerProducts.CoffeeMaker.Event.Enjoy": { name: "evDrinkReady", desc: "evDrinkReadyDesc" },
  "ConsumerProducts.CoffeeMaker.Event.FillDescaler": { name: "evFillDescaler", desc: "evFillDescalerDesc" },
  "ConsumerProducts.CoffeeMaker.Event.InsertWaterFilter": {
    name: "evInsertWaterFilter",
    desc: "evInsertWaterFilterDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.MilkContainerConnected": {
    name: "evMilkContainerConnected",
    desc: "evMilkContainerConnectedDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.MilkContainerRemoved": {
    name: "evMilkContainerRemoved",
    desc: "evMilkContainerRemovedDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.MilkReminder": { name: "evMilkReminder", desc: "evMilkReminderDesc" },
  "ConsumerProducts.CoffeeMaker.Event.MilkStillOK": { name: "evMilkStillOk", desc: "evMilkStillOkDesc" },
  "ConsumerProducts.CoffeeMaker.Event.MilkTubeRemoved": { name: "evMilkTubeRemoved", desc: "evMilkTubeRemovedDesc" },
  "ConsumerProducts.CoffeeMaker.Event.NotEnoughPomaceCapacityForThisKindOfBeverage": {
    name: "evGroundsContainerTooFull",
    desc: "evGroundsContainerTooFullDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.NotEnoughWaterForThisKindOfBeverage": {
    name: "evNotEnoughWaterForBeverage",
    desc: "evNotEnoughWaterForBeverageDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.PlaceContainerUnderOutlet": {
    name: "evPlaceContainerUnderOutlet",
    desc: "evPlaceContainerUnderOutletDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.PlaceEmptyGlassUnderOutlet": {
    name: "evPlaceEmptyVesselUnderOutlet",
    desc: "evPlaceEmptyVesselUnderOutletDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.PowerSupplyError": { name: "evPowerSupplyError", desc: "evPowerSupplyErrorDesc" },
  "ConsumerProducts.CoffeeMaker.Event.PressOnOff": { name: "evFaultPressOnOff", desc: "evFaultPressOnOffDesc" },
  "ConsumerProducts.CoffeeMaker.Event.RefillEmptyBeanContainer": { name: "evRefillBeans", desc: "evRefillBeansDesc" },
  "ConsumerProducts.CoffeeMaker.Event.RefillEmptyWaterTank": {
    name: "evRefillWaterTank",
    desc: "evRefillWaterTankDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.RefillRemovedMilkContainer": {
    name: "evReconnectMilkContainer",
    desc: "evReconnectMilkContainerDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.RemoveContainerUnderOutlet": {
    name: "evEmptyContainerUnderOutlet",
    desc: "evEmptyContainerUnderOutletDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.RemoveMilkContainer": {
    name: "evRemoveMilkContainer",
    desc: "evRemoveMilkContainerDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.RemoveWaterFilter": {
    name: "evRemoveWaterFilter",
    desc: "evRemoveWaterFilterDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.RestartAppliance": {
    name: "evFaultRestartAppliance",
    desc: "evFaultRestartApplianceDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.ServiceProgramFinished": {
    name: "evServiceProgramFinished",
    desc: "evServiceProgramFinishedDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.SpecialRinsing": { name: "evSpecialRinsing", desc: "evSpecialRinsingDesc" },
  "ConsumerProducts.CoffeeMaker.Event.SwitchOffPower30sekBackOn": {
    name: "evFaultPowerCycle",
    desc: "evFaultPowerCycleDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.SystemHasRunDry": {
    name: "evWaterSystemRanDry",
    desc: "evWaterSystemRanDryDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.ThrowCleaningDiscInTheDrawer": {
    name: "evInsertCleaningTablet",
    desc: "evInsertCleaningTabletDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.UnderOverVoltage": {
    name: "evMainsVoltageOutOfRange",
    desc: "evMainsVoltageOutOfRangeDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.WaterFilterShouldBeChanged": {
    name: "evChangeWaterFilter",
    desc: "evChangeWaterFilterDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.WaterTankNearlyEmpty": {
    name: "evWaterTankNearlyEmpty",
    desc: "evWaterTankNearlyEmptyDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.WaterTankNotInserted": {
    name: "evWaterTankNotInserted",
    desc: "evWaterTankNotInsertedDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.BeanContainerNearlyEmpty": {
    name: "evBeansNearlyEmpty",
    desc: "evBeansNearlyEmptyDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.BeanContainerIsNotPresent": {
    name: "evBeanContainerMissing",
    desc: "evBeanContainerMissingDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.MilkTankIsNotPresent": {
    name: "evMilkContainerMissing",
    desc: "evMilkContainerMissingDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.PowderDrawerIsOpen": {
    name: "evPowderDrawerOpen",
    desc: "evPowderDrawerOpenDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.PowderDrawerHasBeenClosed": {
    name: "evInsertGroundsContainer",
    desc: "evInsertGroundsContainerDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.HeaterError": { name: "evHeaterError", desc: "evHeaterErrorDesc" },
  "ConsumerProducts.CoffeeMaker.Event.TemperatureError": { name: "evTemperatureError", desc: "evTemperatureErrorDesc" },
  "ConsumerProducts.CoffeeMaker.Event.WaterDistribError": {
    name: "evWaterSystemError",
    desc: "evWaterSystemErrorDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.WaterCriticallyEmpty": {
    name: "evWaterCriticallyEmpty",
    desc: "evWaterCriticallyEmptyDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.PomaceCaveFull": {
    name: "evGroundsContainerFull",
    desc: "evGroundsContainerFullDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.PreparationResume": {
    name: "evPreparationInterrupted",
    desc: "evPreparationInterruptedDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.MaintenanceContinue": {
    name: "evMaintenanceContinues",
    desc: "evMaintenanceContinuesDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.InsertMilkTank": {
    name: "evInsertMilkContainer",
    desc: "evInsertMilkContainerDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.RemoveMilkTank": {
    name: "evRemoveMilkForHotWater",
    desc: "evRemoveMilkForHotWaterDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.RemoveMilkTube": {
    name: "evRemoveMilkTubeForHotWater",
    desc: "evRemoveMilkTubeForHotWaterDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.DripTrayTooFullForThisKindOfBeverage": {
    name: "evDripTraysTooFull",
    desc: "evDripTraysTooFullDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.GrinderError": { name: "evGrinderError", desc: "evGrinderErrorDesc" },
  "ConsumerProducts.CoffeeMaker.Event.ObserveLocalAdvice": {
    name: "evObserveLocalAdvice",
    desc: "evObserveLocalAdviceDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.BUCoverIsMissing": {
    name: "evBrewingCoverMissing",
    desc: "evBrewingCoverMissingDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.CleanBrewingUnitManually": {
    name: "evCleanBrewingUnitByHand",
    desc: "evCleanBrewingUnitByHandDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.PlaceMilkHoseInDripPan": {
    name: "evMilkTubeToRinsePosition",
    desc: "evMilkTubeToRinsePositionDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.DescalingSuccessfully": {
    name: "evCoffeeDescalingFinished",
    desc: "evCoffeeDescalingFinishedDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.FillWatertank": { name: "evTopUpWaterTank", desc: "evTopUpWaterTankDesc" },
  "ConsumerProducts.CoffeeMaker.Event.Place05lContainerUnderOutlet": {
    name: "evPlaceHalfLitreVessel",
    desc: "evPlaceHalfLitreVesselDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.CleaningSuccessfully": {
    name: "evCoffeeCleaningFinished",
    desc: "evCoffeeCleaningFinishedDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.Remove05lContainerUnderOutlet": {
    name: "evRemoveHalfLitreContainer",
    desc: "evRemoveHalfLitreContainerDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.CalcNCleanSuccessfully": {
    name: "evCalcNCleanFinished",
    desc: "evCalcNCleanFinishedDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.MilkSystemCleaningSuccessfully": {
    name: "evMilkSystemCleaningFinished",
    desc: "evMilkSystemCleaningFinishedDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.ApplianceSwitchesOff": {
    name: "evApplianceSwitchesOff",
    desc: "evApplianceSwitchesOffDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.InsertMilkContainerDuringMaintenance": {
    name: "evInsertMilkContainerService",
    desc: "evInsertMilkContainerServiceDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.RemoveContainerEmptyDripTray": {
    name: "evRemoveHalfLitreEmptyTrays",
    desc: "evRemoveHalfLitreEmptyTraysDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.SpecialRinsingSuccessfully": {
    name: "evSpecialRinsingFinished",
    desc: "evSpecialRinsingFinishedDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.TurnAromaRingToA": { name: "evAromaRingA", desc: "evAromaRingADesc" },
  "ConsumerProducts.CoffeeMaker.Event.TurnAromaRingToB": { name: "evAromaRingB", desc: "evAromaRingBDesc" },
  "ConsumerProducts.CoffeeMaker.Event.TurnAromaRingToC": { name: "evAromaRingC", desc: "evAromaRingCDesc" },
  "ConsumerProducts.CoffeeMaker.Event.CleanBrewingUnitStep1": {
    name: "evCleanBrewingUnitStep1",
    desc: "evCleanBrewingUnitStep1Desc",
  },
  "ConsumerProducts.CoffeeMaker.Event.CleanBrewingUnitStep2": {
    name: "evCleanBrewingUnitStep2",
    desc: "evCleanBrewingUnitStep2Desc",
  },
  "ConsumerProducts.CoffeeMaker.Event.CleanBrewingUnitStep3": {
    name: "evCleanBrewingUnitStep3",
    desc: "evCleanBrewingUnitStep3Desc",
  },
  "ConsumerProducts.CoffeeMaker.Event.CleanBrewingUnitStep4": {
    name: "evCleanBrewingUnitStep4",
    desc: "evCleanBrewingUnitStep4Desc",
  },
  "ConsumerProducts.CoffeeMaker.Event.CleanBrewingUnitStep5": {
    name: "evCleanBrewingUnitStep5",
    desc: "evCleanBrewingUnitStep5Desc",
  },
  "ConsumerProducts.CoffeeMaker.Event.CleanBrewingUnitStep6": {
    name: "evCleanBrewingUnitStep6",
    desc: "evCleanBrewingUnitStep6Desc",
  },
  "ConsumerProducts.CoffeeMaker.Event.CleanBrewingUnitStep7": {
    name: "evCleanBrewingUnitStep7",
    desc: "evCleanBrewingUnitStep7Desc",
  },
  "ConsumerProducts.CoffeeMaker.Event.CleanBrewingUnitStep8": {
    name: "evCleanBrewingUnitStep8",
    desc: "evCleanBrewingUnitStep8Desc",
  },
  "ConsumerProducts.CoffeeMaker.Event.CleanBrewingUnitStep9": {
    name: "evCleanBrewingUnitStep9",
    desc: "evCleanBrewingUnitStep9Desc",
  },
  "ConsumerProducts.CoffeeMaker.Event.CleanBrewingUnitStep10": {
    name: "evCleanBrewingUnitStep10",
    desc: "evCleanBrewingUnitStep10Desc",
  },
  "ConsumerProducts.CoffeeMaker.Event.CleanBrewingUnitStep11": {
    name: "evCleanBrewingUnitStep11",
    desc: "evCleanBrewingUnitStep11Desc",
  },
  "ConsumerProducts.CoffeeMaker.Event.CleanBrewingUnitStep12": {
    name: "evCleanBrewingUnitStep12",
    desc: "evCleanBrewingUnitStep12Desc",
  },
  "ConsumerProducts.CoffeeMaker.Event.CleanBrewingUnitStep13": {
    name: "evCleanBrewingUnitStep13",
    desc: "evCleanBrewingUnitStep13Desc",
  },
  "ConsumerProducts.CoffeeMaker.Event.BrewingUnitCleaningSuccessfully": {
    name: "evBrewingUnitCleaned",
    desc: "evBrewingUnitCleanedDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.CleanOutletStep1": { name: "evCleanOutletStep1", desc: "evCleanOutletStep1Desc" },
  "ConsumerProducts.CoffeeMaker.Event.CleanOutletStep2": { name: "evCleanOutletStep2", desc: "evCleanOutletStep2Desc" },
  "ConsumerProducts.CoffeeMaker.Event.CleanOutletStep3": { name: "evCleanOutletStep3", desc: "evCleanOutletStep3Desc" },
  "ConsumerProducts.CoffeeMaker.Event.CleanOutletStep4": { name: "evCleanOutletStep4", desc: "evCleanOutletStep4Desc" },
  "ConsumerProducts.CoffeeMaker.Event.CleanOutletStep5": { name: "evCleanOutletStep5", desc: "evCleanOutletStep5Desc" },
  "ConsumerProducts.CoffeeMaker.Event.CleanOutletStep6": { name: "evCleanOutletStep6", desc: "evCleanOutletStep6Desc" },
  "ConsumerProducts.CoffeeMaker.Event.CleanOutletStep7": { name: "evCleanOutletStep7", desc: "evCleanOutletStep7Desc" },
  "ConsumerProducts.CoffeeMaker.Event.CleanOutletSuccessfully": {
    name: "evOutletCleaned",
    desc: "evOutletCleanedDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.PrepareWaterFilterChange": {
    name: "evPrepareWaterFilter",
    desc: "evPrepareWaterFilterDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.InsertWaterFilterSuccessfully": {
    name: "evWaterFilterInserted",
    desc: "evWaterFilterInsertedDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.RemoveWaterFilterSuccessfully": {
    name: "evWaterFilterRemoved",
    desc: "evWaterFilterRemovedDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.ReplaceWaterFilterSuccessfully": {
    name: "evWaterFilterReplaced",
    desc: "evWaterFilterReplacedDesc",
  },
  "Cooking.Oven.Event.WaterContainerNearlyEmpty": {
    name: "evWaterTankNearlyEmpty",
    desc: "evWaterTankNearlyEmptyDesc",
  },
  "Cooking.Oven.Event.WaterContainerEmpty": { name: "evWaterTankEmpty", desc: "evWaterTankEmptyDesc" },
  "Cooking.Oven.Event.ForceDraining": { name: "evOvenForceDraining", desc: "evOvenForceDrainingDesc" },
  "Cooking.Hob.Event.Error.IABOTemperatureTooHigh": { name: "evHobElectronicsHot", desc: "evHobElectronicsHotDesc" },
  "Cooking.Hob.Event.Error.OperatingTimeLimitReached": { name: "evHobAutoSwitchOff", desc: "evHobAutoSwitchOffDesc" },
  "Cooking.Hob.Event.Error.OperatingVoltageError": { name: "evHobVoltageError", desc: "evHobVoltageErrorDesc" },
  "Cooking.Hob.Event.Error.MaxNumberBLEGadgets": { name: "evHobBluetoothFull", desc: "evHobBluetoothFullDesc" },
  "Cooking.Hob.Event.Error.BLEGadgetNeedsPairing": { name: "evHobBluetoothPairing", desc: "evHobBluetoothPairingDesc" },
  "Cooking.Hob.Event.CookingSensorDetected": { name: "evCookingSensorDetected", desc: "evCookingSensorDetectedDesc" },
  "Cooking.Hob.Event.CookingSensorRequired": { name: "evCookingSensorRequired", desc: "evCookingSensorRequiredDesc" },
  "Cooking.Hob.Event.CookingSensorBatteryEmpty": {
    name: "evCookingSensorBatteryEmpty",
    desc: "evCookingSensorBatteryEmptyDesc",
  },
  "Cooking.Hob.Event.CookingSensorPairingSuccessful": {
    name: "evCookingSensorPaired",
    desc: "evCookingSensorPairedDesc",
  },
  "Cooking.Common.Event.Hood.CarbonFilterMaxSaturationNearlyReached": {
    name: "evCarbonFilterNearlySaturated",
    desc: "evCarbonFilterNearlySaturatedDesc",
  },
  "Cooking.Common.Event.Hood.CarbonFilterMaxSaturationReached": {
    name: "evCarbonFilterSaturated",
    desc: "evCarbonFilterSaturatedDesc",
  },
  "Cooking.Common.Event.Hood.RegenerativeCarbonFilterMaxSaturationNearlyReached": {
    name: "evRegenerativeFilterNearlySaturated",
    desc: "evRegenerativeFilterNearlySaturatedDesc",
  },
  "Cooking.Common.Event.Hood.RegenerativeCarbonFilterMaxSaturationReached": {
    name: "evRegenerativeFilterSaturated",
    desc: "evRegenerativeFilterSaturatedDesc",
  },
  "Refrigeration.FridgeFreezer.Event.LowVoltageHint": { name: "evFridgeLowVoltage", desc: "evFridgeLowVoltageDesc" },
  "Cooking.Common.Event.PreheatFinished": { name: "evPreheatFinished", desc: "evPreheatFinishedDesc" },
  "Cooking.Oven.Event.Cavity.<n>.BakingTrayHintDeactivated": {
    name: "evBakingTrayHintOff",
    desc: "evBakingTrayHintOffDesc",
  },
  "Cooking.Oven.Event.Cavity.<n>.StirLater": { name: "evStirFoodLater", desc: "evStirFoodLaterDesc" },
  "Cooking.Oven.Event.Cavity.<n>.StirNow": { name: "evStirFoodNow", desc: "evStirFoodNowDesc" },
  "Cooking.Oven.Event.Cavity.<n>.TurnNowRemoveDefrostedParts": {
    name: "evTurnRemoveDefrosted",
    desc: "evTurnRemoveDefrostedDesc",
  },
  "Cooking.Oven.Event.Cavity.<n>.MicrowaveBakingTrayHint": {
    name: "evMicrowaveBakingTray",
    desc: "evMicrowaveBakingTrayDesc",
  },
  "Cooking.Oven.Event.Cavity.<n>.ErrorMicrowaveSystem": {
    name: "evErrorMicrowaveSystem",
    desc: "evErrorMicrowaveSystemDesc",
  },
  "Cooking.Oven.Event.Cavity.<n>.WipeOutCavity": {
    name: "evWipeOutCavityFillTank",
    desc: "evWipeOutCavityFillTankDesc",
  },
  "Cooking.Oven.Event.Cavity.<n>.PrepareDescalingPureSteam": {
    name: "evPrepareDescalingPureSteam",
    desc: "evPrepareDescalingPureSteamDesc",
  },
  "Cooking.Oven.Event.Cavity.<n>.ForceFlushingPureSteam": {
    name: "evForceFlushingPureSteam",
    desc: "evForceFlushingPureSteamDesc",
  },
  "Dishcare.Dishwasher.Event.CheckFilterSystem": { name: "evCheckFilterSystem", desc: "evCheckFilterSystemDesc" },
  "Dishcare.Dishwasher.Event.DrainPumpBlocked": { name: "evDrainPumpBlocked", desc: "evDrainPumpBlockedDesc" },
  "Dishcare.Dishwasher.Event.DrainingNotPossible": { name: "evDrainingNotPossible", desc: "evDrainingNotPossibleDesc" },
  "Dishcare.Dishwasher.Event.InternalError": {
    name: "evDishwasherInternalError",
    desc: "evDishwasherInternalErrorDesc",
  },
  "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.NotPossible.BottleWashEnabledLastProgramRun": {
    name: "evFeedbackNotPossibleBottleWash",
    desc: "evFeedbackNotPossibleBottleWashDesc",
  },
  "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.NotPossible.CLSModeEnabledLastProgramRun": {
    name: "evFeedbackNotPossiblePowerControl",
    desc: "evFeedbackNotPossiblePowerControlDesc",
  },
  "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.NotPossible.PretreatmentEnabledLastProgramRun": {
    name: "evFeedbackNotPossiblePretreatment",
    desc: "evFeedbackNotPossiblePretreatmentDesc",
  },
  "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.NotPossible.SpeedModeEnabledLastProgramRun": {
    name: "evFeedbackNotPossibleSpeed",
    desc: "evFeedbackNotPossibleSpeedDesc",
  },
  "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.NotPossible.LastProgramRunNotFinishedSuccessfully": {
    name: "evFeedbackNotPossibleInterrupted",
    desc: "evFeedbackNotPossibleInterruptedDesc",
  },
  "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.Requested": {
    name: "evFeedbackRequested",
    desc: "evFeedbackRequestedDesc",
  },
  "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.RequestedStillSatisfied": {
    name: "evFeedbackStillSatisfied",
    desc: "evFeedbackStillSatisfiedDesc",
  },
  "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.WillNotBePossible.BottleWashEnabled": {
    name: "evFeedbackRestrictedBottleWash",
    desc: "evFeedbackRestrictedBottleWashDesc",
  },
  "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.WillNotBePossible.CLSModeEnabled": {
    name: "evFeedbackRestrictedPowerControl",
    desc: "evFeedbackRestrictedPowerControlDesc",
  },
  "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.WillNotBePossible.PretreatmentEnabled": {
    name: "evFeedbackRestrictedPretreatment",
    desc: "evFeedbackRestrictedPretreatmentDesc",
  },
  "Dishcare.Dishwasher.Event.LearningDishwasher.Feedback.WillNotBePossible.SpeedModeEnabled": {
    name: "evFeedbackRestrictedSpeed",
    desc: "evFeedbackRestrictedSpeedDesc",
  },
  "Dishcare.Dishwasher.Event.LowVoltage": { name: "evDishwasherLowVoltage", desc: "evDishwasherLowVoltageDesc" },
  "Dishcare.Dishwasher.Event.WaterheaterCalcified": {
    name: "evWaterheaterCalcified",
    desc: "evWaterheaterCalcifiedDesc",
  },
  "LaundryCare.Common.Event.DoorLock.WaterLevelTooHigh": {
    name: "evDoorLockWaterLevelTooHigh",
    desc: "evDoorLockWaterLevelTooHighDesc",
  },
  "LaundryCare.Washer.Event.DrumCleanReminder": { name: "evDrumCleanReminder", desc: "evDrumCleanReminderDesc" },
  "LaundryCare.Washer.Event.ReleaseRinseHoldPending": { name: "evRinseHoldPending", desc: "evRinseHoldPendingDesc" },
  "LaundryCare.Washer.Event.Soak.PauseEntered": { name: "evSoakPauseEntered", desc: "evSoakPauseEnteredDesc" },
  "LaundryCare.Washer.Event.Soak.PauseLeft": { name: "evSoakPauseLeft", desc: "evSoakPauseLeftDesc" },
  "LaundryCare.Dryer.Event.CondensateContainerFull": {
    name: "evCondensateContainerFull",
    desc: "evCondensateContainerFullDesc",
  },
  "LaundryCare.Dryer.Event.CondensateTray.TrayOpen": { name: "evCondensateTrayOpen", desc: "evCondensateTrayOpenDesc" },
  "LaundryCare.Dryer.Event.ConnectedDry.DontDry": { name: "evConnectedDryDontDry", desc: "evConnectedDryDontDryDesc" },
  "LaundryCare.Dryer.Event.ConnectedDry.DontDrySilk": { name: "evConnectedDrySilk", desc: "evConnectedDrySilkDesc" },
  "LaundryCare.Dryer.Event.ConnectedDry.LaundryTooMoist": {
    name: "evConnectedDryTooMoist",
    desc: "evConnectedDryTooMoistDesc",
  },
  "LaundryCare.Dryer.Event.ConnectedDry.NoDryingProgram": {
    name: "evConnectedDryNoProgram",
    desc: "evConnectedDryNoProgramDesc",
  },
  "LaundryCare.Dryer.Event.ConnectedDry.SingleDryLargeItems": {
    name: "evConnectedDryLargeItems",
    desc: "evConnectedDryLargeItemsDesc",
  },
  "LaundryCare.Dryer.Event.ConnectedDry.UseBasket": {
    name: "evConnectedDryUseBasket",
    desc: "evConnectedDryUseBasketDesc",
  },
  "LaundryCare.Dryer.Event.ConnectedDry.WasherTooLoaded": {
    name: "evConnectedDryTooMuchLaundry",
    desc: "evConnectedDryTooMuchLaundryDesc",
  },
  "LaundryCare.Dryer.Event.CoolDownPhaseRunning": {
    name: "evCoolDownPhaseRunning",
    desc: "evCoolDownPhaseRunningDesc",
  },
  "LaundryCare.Dryer.Event.DryerSelfCleaning.CleanLintFilter": {
    name: "evSelfCleaningLintFilter",
    desc: "evSelfCleaningLintFilterDesc",
  },
  "LaundryCare.Dryer.Event.DryerSelfCleaning.CleanSelfCleaningModule": {
    name: "evSelfCleaningModule",
    desc: "evSelfCleaningModuleDesc",
  },
  "LaundryCare.Dryer.Event.EvaporatorFrozen": { name: "evEvaporatorFrozen", desc: "evEvaporatorFrozenDesc" },
  "LaundryCare.Dryer.Event.LintFilterFull": { name: "evLintFilterFull", desc: "evLintFilterFullDesc" },
  "LaundryCare.Dryer.Event.Maintenance.DepthFillAgent": {
    name: "evMaintenanceDepthFillAgent",
    desc: "evMaintenanceDepthFillAgentDesc",
  },
  "LaundryCare.Dryer.Event.Maintenance.DepthFillWater": {
    name: "evMaintenanceDepthFillWater",
    desc: "evMaintenanceDepthFillWaterDesc",
  },
  "LaundryCare.Dryer.Event.Maintenance.DrainSet": { name: "evMaintenancePrepare", desc: "evMaintenancePrepareDesc" },
  "LaundryCare.Dryer.Event.Maintenance.QuickFillWater": {
    name: "evMaintenanceQuickFillWater",
    desc: "evMaintenanceQuickFillWaterDesc",
  },
  "LaundryCare.Dryer.Event.Maintenance.Remind": { name: "evMaintenanceRemind", desc: "evMaintenanceRemindDesc" },
  "LaundryCare.Dryer.Event.RefresherContainerEmpty": {
    name: "evRefresherContainerEmpty",
    desc: "evRefresherContainerEmptyDesc",
  },
  "LaundryCare.Washer.Event.Impregnation.ProgramStarted": {
    name: "evImpregnationStarted",
    desc: "evImpregnationStartedDesc",
  },
  "LaundryCare.Washer.Event.Impregnation.ResumePending": {
    name: "evImpregnationResumePending",
    desc: "evImpregnationResumePendingDesc",
  },
  // The app has no text for it: name and explanation say only what the key says.
  "LaundryCare.WasherDryer.Event.MissingCoolingWaterFlow": {
    name: "evMissingCoolingWaterFlow",
    desc: "evMissingCoolingWaterFlowDesc",
  },
  "LaundryCare.Dryer.Event.ProgramFeedback.IronDry.Request": {
    name: "evDryFeedbackIronDry",
    desc: "evDryFeedbackIronDryDesc",
  },
  "LaundryCare.Dryer.Event.ProgramFeedback.CupboardDry.Request": {
    name: "evDryFeedbackCupboardDry",
    desc: "evDryFeedbackCupboardDryDesc",
  },
  "LaundryCare.Dryer.Event.ProgramFeedback.CupboardDryPlus.Request": {
    name: "evDryFeedbackCupboardDryPlus",
    desc: "evDryFeedbackCupboardDryPlusDesc",
  },
  // ─── events: cleaning robot ────────────────────────────────────────────────
  "ConsumerProducts.CleaningRobot.Event.EmptyDustBoxAndCleanFilter": {
    name: "evEmptyDustBoxAndCleanFilter",
    desc: "evEmptyDustBoxAndCleanFilterDesc",
  },
  "ConsumerProducts.CleaningRobot.Event.RobotIsStuck": { name: "evRobotIsStuck", desc: "evRobotIsStuckDesc" },
  "ConsumerProducts.CleaningRobot.Event.DockingStationNotFound": {
    name: "evDockingStationNotFound",
    desc: "evDockingStationNotFoundDesc",
  },
  "ConsumerProducts.CleaningRobot.Event.DustBin.NotInstalled": {
    name: "evDustBinNotInstalled",
    desc: "evDustBinNotInstalledDesc",
  },
  "ConsumerProducts.CleaningRobot.Event.Robot.Lifted": { name: "evRobotLifted", desc: "evRobotLiftedDesc" },
  // ─── events: coffee maker ──────────────────────────────────────────────────
  "ConsumerProducts.CoffeeMaker.Event.BeanContainerEmpty": {
    name: "evBeanContainerEmpty",
    desc: "evBeanContainerEmptyDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.WaterTankEmpty": { name: "evWaterTankEmpty", desc: "evWaterTankEmptyDesc" },
  "ConsumerProducts.CoffeeMaker.Event.DripTrayFull": { name: "evDripTrayFull", desc: "evDripTrayFullDesc" },
  "ConsumerProducts.CoffeeMaker.Event.DescalingIn20Cups": { name: "evDescalingIn20Cups", desc: DESCALING_ADVANCE },
  "ConsumerProducts.CoffeeMaker.Event.DescalingIn15Cups": { name: "evDescalingIn15Cups", desc: DESCALING_ADVANCE },
  "ConsumerProducts.CoffeeMaker.Event.DescalingIn10Cups": { name: "evDescalingIn10Cups", desc: DESCALING_ADVANCE },
  "ConsumerProducts.CoffeeMaker.Event.DescalingIn5Cups": { name: "evDescalingIn5Cups", desc: DESCALING_ADVANCE },
  "ConsumerProducts.CoffeeMaker.Event.DeviceShouldBeDescaled": {
    name: "evDeviceShouldBeDescaled",
    desc: "evDeviceShouldBeDescaledDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.DeviceDescalingOverdue": {
    name: "evDeviceDescalingOverdue",
    desc: "evDeviceDescalingOverdueDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.DeviceDescalingBlockage": {
    name: "evDeviceDescalingBlockage",
    desc: "evDeviceDescalingBlockageDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.DeviceShouldBeCleaned": {
    name: "evDeviceShouldBeCleaned",
    desc: "evDeviceShouldBeCleanedDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.DeviceCleaningOverdue": {
    name: "evDeviceCleaningOverdue",
    desc: "evDeviceCleaningOverdueDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.CalcNCleanIn20Cups": {
    name: "evCalcNCleanIn20Cups",
    desc: CALC_N_CLEAN_ADVANCE,
  },
  "ConsumerProducts.CoffeeMaker.Event.CalcNCleanIn15Cups": {
    name: "evCalcNCleanIn15Cups",
    desc: CALC_N_CLEAN_ADVANCE,
  },
  "ConsumerProducts.CoffeeMaker.Event.CalcNCleanIn10Cups": {
    name: "evCalcNCleanIn10Cups",
    desc: CALC_N_CLEAN_ADVANCE,
  },
  "ConsumerProducts.CoffeeMaker.Event.CalcNCleanIn5Cups": { name: "evCalcNCleanIn5Cups", desc: CALC_N_CLEAN_ADVANCE },
  "ConsumerProducts.CoffeeMaker.Event.DeviceShouldBeCalcNCleaned": {
    name: "evDeviceShouldBeCalcNCleaned",
    desc: "evDeviceShouldBeCalcNCleanedDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.DeviceCalcNCleanOverdue": {
    name: "evDeviceCalcNCleanOverdue",
    desc: "evDeviceCalcNCleanOverdueDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.DeviceCalcNCleanBlockage": {
    name: "evDeviceCalcNCleanBlockage",
    desc: "evDeviceCalcNCleanBlockageDesc",
  },
  "ConsumerProducts.CoffeeMaker.Event.KeepMilkTankCool": { name: "evKeepMilkTankCool", desc: "evKeepMilkTankCoolDesc" },
  // ─── events: cooking ───────────────────────────────────────────────────────
  "Cooking.Oven.Event.PreheatFinished": { name: "evPreheatFinished", desc: "evPreheatFinishedDesc" },
  "Cooking.Oven.Event.RegularPreheatFinished": {
    name: "evRegularPreheatFinished",
    desc: "evRegularPreheatFinishedDesc",
  },
  "Cooking.Common.Event.Hood.GreaseFilterMaxSaturationNearlyReached": {
    name: "evGreaseFilterNearlySaturated",
    desc: "evGreaseFilterNearlySaturatedDesc",
  },
  "Cooking.Common.Event.Hood.GreaseFilterMaxSaturationReached": {
    name: "evGreaseFilterSaturated",
    desc: "evGreaseFilterSaturatedDesc",
  },
  // ─── events: refrigeration ─────────────────────────────────────────────────
  "Refrigeration.FridgeFreezer.Event.DoorAlarmFreezer": { name: "evDoorAlarmFreezer", desc: "evDoorAlarmFreezerDesc" },
  "Refrigeration.FridgeFreezer.Event.DoorAlarmRefrigerator": {
    name: "evDoorAlarmRefrigerator",
    desc: "evDoorAlarmRefrigeratorDesc",
  },
  "Refrigeration.FridgeFreezer.Event.TemperatureAlarmFreezer": {
    name: "evTemperatureAlarmFreezer",
    desc: "evTemperatureAlarmFreezerDesc",
  },
  // ─── the common appliance data (the cloud names these too, but not reliably
  //     in the language that was asked for) ────────────────────────────────────
  "BSH.Common.Status.OperationState": { name: "stOperationState", desc: "operationStateDesc" },
  "BSH.Common.Status.RemoteControlActive": { name: "stRemoteControlActive", desc: "remoteControlActiveDesc" },
  "BSH.Common.Status.RemoteControlStartAllowed": {
    name: "stRemoteStartAllowed",
    desc: "remoteControlStartAllowedDesc",
  },
  "BSH.Common.Status.LocalControlActive": { name: "stLocalControlActive", desc: "localControlActiveDesc" },
  "BSH.Common.Status.InteriorIlluminationActive": {
    name: "stInteriorIlluminationActive",
    desc: "interiorIlluminationActiveDesc",
  },
  "BSH.Common.Setting.PowerState": { name: "setPowerState", desc: "powerStateDesc" },
  "BSH.Common.Setting.ChildLock": { name: "setChildLock", desc: "childLockDesc" },
  "BSH.Common.Option.RemainingProgramTime": {
    name: "optRemainingProgramTime",
    desc: "remainingProgramTimeDesc",
  },
  "BSH.Common.Option.RemainingProgramTimeIsEstimated": {
    name: "optRemainingProgramTimeIsEstimated",
    desc: "remainingProgramTimeIsEstimatedDesc",
  },
  "BSH.Common.Option.EstimatedTotalProgramTime": {
    name: "optEstimatedTotalProgramTime",
    desc: "estimatedTotalProgramTimeDesc",
  },
  "BSH.Common.Option.ProgramProgress": { name: "optProgramProgress", desc: "programProgressDesc" },
  "BSH.Common.Option.StartInRelative": { name: "optStartInRelative", desc: "startInRelativeDesc" },
  "BSH.Common.Option.FinishInRelative": { name: "optFinishInRelative", desc: "finishInRelativeDesc" },
  "BSH.Common.Root.SelectedProgram": { desc: "selectedProgramDesc" },
  "BSH.Common.Root.ActiveProgram": { desc: "activeProgramDesc" },
  "BSH.Common.Command.AcknowledgeEvent": { name: "acknowledgeEvent", desc: "acknowledgeEventDesc" },
  // ─── program options: our own name ────────────────────────────────────────
  // The cloud names an option only in a program definition, and those are only
  // fetchable while the appliance is ON. A dishwasher that spends the day
  // switched off would otherwise carry English auto-labels forever.
  // Every appliance type is first-class here, not only the ones we can test with.
  "BSH.Common.Option.BaseProgram": { name: "optBaseProgram", desc: "baseProgramDesc" },
  "BSH.Common.Option.CurrentStepRemainingTime": {
    name: "optCurrentStepRemainingTime",
    desc: "currentStepRemainingTimeDesc",
  },
  "BSH.Common.Option.Duration": { name: "optDuration", desc: "durationOptionDesc" },
  "BSH.Common.Option.ElapsedProgramTime": { name: "optElapsedProgramTime", desc: "elapsedProgramTimeDesc" },
  "BSH.Common.Option.EnergyForecast": { name: "optEnergyForecast", desc: "energyForecastDesc" },
  "BSH.Common.Option.ProgramName": { name: "optProgramName", desc: "programNameDesc" },
  "BSH.Common.Option.RemainingProgramTimeEstimationState": {
    name: "optRemainingProgramTimeEstimationState",
    desc: "remainingProgramTimeEstimationStateDesc",
  },
  "BSH.Common.Option.SmartEnergyService.SmartStartEnabled": {
    name: "optSmartStartEnabled",
    desc: "smartEnergyServiceSmartStartEnabledDesc",
  },
  "BSH.Common.Option.WaterForecast": { name: "optWaterForecast", desc: "waterForecastDesc" },
  "Dishcare.Dishwasher.Option.BrillianceDry": { name: "optBrillianceDry", desc: "brillianceDryDesc" },
  "Dishcare.Dishwasher.Option.DelicateBasket": { name: "optDelicateBasket", desc: "delicateBasketDesc" },
  "Dishcare.Dishwasher.Option.EcoDry": { name: "optEcoDry", desc: "ecoDryDesc" },
  "Dishcare.Dishwasher.Option.EnergySafe": { name: "optEnergySafe", desc: "energySafeDesc" },
  "Dishcare.Dishwasher.Option.ExtraDry": { name: "optExtraDry", desc: "extraDryDesc" },
  "Dishcare.Dishwasher.Option.ExtraRinse": { name: "optExtraRinse", desc: "extraRinseDesc" },
  "Dishcare.Dishwasher.Option.FixedZone": { name: "optFixedZone", desc: "fixedZoneDesc" },
  "Dishcare.Dishwasher.Option.FlexSpray.BackLeft": {
    name: "optFlexSprayBackLeft",
    desc: "flexSprayBackLeftDesc",
  },
  "Dishcare.Dishwasher.Option.FlexSpray.BackRight": {
    name: "optFlexSprayBackRight",
    desc: "flexSprayBackRightDesc",
  },
  "Dishcare.Dishwasher.Option.FlexSpray.FrontLeft": {
    name: "optFlexSprayFrontLeft",
    desc: "flexSprayFrontLeftDesc",
  },
  "Dishcare.Dishwasher.Option.FlexSpray.FrontRight": {
    name: "optFlexSprayFrontRight",
    desc: "flexSprayFrontRightDesc",
  },
  "Dishcare.Dishwasher.Option.FlexSpray.Type": { name: "optFlexSprayType", desc: "flexSprayTypeDesc" },
  "Dishcare.Dishwasher.Option.HalfLoad": { name: "optHalfLoad", desc: "halfLoadDesc" },
  "Dishcare.Dishwasher.Option.HolidayMode": { name: "optHolidayMode", desc: "holidayModeDesc" },
  "Dishcare.Dishwasher.Option.HygienePlus": { name: "optHygienePlus", desc: "hygienePlusDesc" },
  "Dishcare.Dishwasher.Option.IntensivZone": { name: "optIntensivZone", desc: "intensivZoneDesc" },
  "Dishcare.Dishwasher.Option.LearningDishwasher.CleaningLevel": {
    name: "optLearningCleaningLevel",
    desc: "learningDishwasherCleaningLevelDesc",
  },
  "Dishcare.Dishwasher.Option.LearningDishwasher.DryingLevel": {
    name: "optLearningDryingLevel",
    desc: "learningDishwasherDryingLevelDesc",
  },
  "Dishcare.Dishwasher.Option.LearningDishwasher.DurationLevel": {
    name: "optLearningDurationLevel",
    desc: "learningDishwasherDurationLevelDesc",
  },
  "Dishcare.Dishwasher.Option.Pretreatment": { name: "optPretreatment", desc: "pretreatmentDesc" },
  "Dishcare.Dishwasher.Option.SanitationUC": { name: "optSanitationUC", desc: "sanitationUCDesc" },
  "Dishcare.Dishwasher.Option.SilenceOnDemand": { name: "optSilenceOnDemand", desc: "silenceOnDemandDesc" },
  "Dishcare.Dishwasher.Option.StorageFunction": { name: "optStorageFunction", desc: "storageFunctionDesc" },
  "Dishcare.Dishwasher.Option.Turbo": { name: "optTurbo", desc: "turboDesc" },
  "Dishcare.Dishwasher.Option.VarioSpeed": { name: "optVarioSpeed", desc: "varioSpeedDesc" },
  "Dishcare.Dishwasher.Option.VarioSpeedPlus": { name: "optVarioSpeedPlus", desc: "varioSpeedPlusDesc" },
  "Dishcare.Dishwasher.Option.ZeoliteDry": { name: "optZeoliteDry", desc: "zeoliteDryDesc" },
  "LaundryCare.Common.Option.LoadRecommendation": {
    name: "optLoadRecommendation",
    desc: "loadRecommendationDesc",
  },
  "LaundryCare.Common.Option.LowTemperatureHygiene": {
    name: "optLowTemperatureHygiene",
    desc: "lowTemperatureHygieneDesc",
  },
  "LaundryCare.Common.Option.ProcessPhase": { name: "optProcessPhase", desc: "processPhaseDesc" },
  "LaundryCare.Common.Option.ReferToProgram": { name: "optReferToProgram", desc: "referToProgramDesc" },
  "LaundryCare.Common.Option.SilentMode": { name: "optSilentMode", desc: "silentModeDesc" },
  "LaundryCare.Common.Option.SpeedPerfect": { name: "optSpeedPerfect", desc: "speedPerfectDesc" },
  "LaundryCare.Common.Option.VarioPerfect": { name: "optVarioPerfect", desc: "varioPerfectDesc" },
  "LaundryCare.Dryer.Option.ConnectedDry.OriginalProgramTime": {
    name: "optOriginalProgramTime",
    desc: "connectedDryOriginalProgramTimeDesc",
  },
  "LaundryCare.Dryer.Option.DryingTarget": { name: "optDryingTarget", desc: "dryingTargetDesc" },
  "LaundryCare.Dryer.Option.DryingTargetAdjustment": {
    name: "optDryingTargetAdjustment",
    desc: "dryingTargetAdjustmentDesc",
  },
  "LaundryCare.Dryer.Option.Gentle": { name: "optGentle", desc: "gentleDesc" },
  "LaundryCare.Dryer.Option.HalfLoad": { name: "optDryerHalfLoad", desc: "dryerHalfLoadDesc" },
  "LaundryCare.Dryer.Option.ProcessPhase": { name: "optDryerProcessPhase", desc: "processPhaseDesc" },
  "LaundryCare.Dryer.Option.Refresher": { name: "optRefresher", desc: "refresherDesc" },
  "LaundryCare.Dryer.Option.WrinkleGuard": { name: "optWrinkleGuard", desc: "wrinkleGuardDesc" },
  "LaundryCare.Washer.Option.EISA": { name: "optEisa", desc: "eISADesc" },
  "LaundryCare.Washer.Option.IDos1.Active": { name: "optIDos1ActiveDotted", desc: "iDos1ActiveDesc" },
  "LaundryCare.Washer.Option.IDos1Active": { name: "optIDos1Active", desc: "iDos1ActiveDesc" },
  "LaundryCare.Washer.Option.IDos1DosingLevel": { name: "optIDos1DosingLevel", desc: "iDos1DosingLevelDesc" },
  "LaundryCare.Washer.Option.IDos2.Active": { name: "optIDos2ActiveDotted", desc: "iDos2ActiveDesc" },
  "LaundryCare.Washer.Option.IDos2Active": { name: "optIDos2Active", desc: "iDos2ActiveDesc" },
  "LaundryCare.Washer.Option.IDos2DosingLevel": { name: "optIDos2DosingLevel", desc: "iDos2DosingLevelDesc" },
  "LaundryCare.Washer.Option.IntensivePlus": { name: "optIntensivePlus", desc: "intensivePlusDesc" },
  "LaundryCare.Washer.Option.LessIroning": { name: "optLessIroning", desc: "lessIroningDesc" },
  "LaundryCare.Washer.Option.MiniLoad": { name: "optMiniLoad", desc: "miniLoadDesc" },
  "LaundryCare.Washer.Option.MultipleSoak": { name: "optMultipleSoak", desc: "multipleSoakDesc" },
  "LaundryCare.Washer.Option.Prewash": { name: "optPrewash", desc: "prewashDesc" },
  "LaundryCare.Washer.Option.ProcessPhase": { name: "optWasherProcessPhase", desc: "processPhaseDesc" },
  "LaundryCare.Washer.Option.RinseHold": { name: "optRinseHold", desc: "rinseHoldDesc" },
  "LaundryCare.Washer.Option.RinsePlus": { name: "optRinsePlus", desc: "rinsePlusDesc" },
  "LaundryCare.Washer.Option.RinsePlus1": { name: "optRinsePlus1", desc: "rinsePlus1Desc" },
  "LaundryCare.Washer.Option.SilentWash": { name: "optSilentWash", desc: "silentWashDesc" },
  "LaundryCare.Washer.Option.Soak": { name: "optSoak", desc: "soakDesc" },
  "LaundryCare.Washer.Option.SpeedPerfect": { name: "optWasherSpeedPerfect", desc: "speedPerfectDesc" },
  "LaundryCare.Washer.Option.SpinSpeed": { name: "optSpinSpeed", desc: "spinSpeedDesc" },
  "LaundryCare.Washer.Option.Stains": { name: "optStains", desc: "stainsDesc" },
  "LaundryCare.Washer.Option.Temperature": { name: "optWasherTemperature", desc: "washerTemperatureDesc" },
  "LaundryCare.Washer.Option.WaterAndRinsePlus1": {
    name: "optWaterAndRinsePlus1",
    desc: "waterAndRinsePlus1Desc",
  },
  "LaundryCare.Washer.Option.WaterPlus": { name: "optWaterPlus", desc: "waterPlusDesc" },
  "LaundryCare.WasherDryer.Option.DryingTarget": { name: "optWdDryingTarget", desc: "dryingTargetDesc" },
  "LaundryCare.WasherDryer.Option.LowTemperatureHygiene": {
    name: "optWdLowTemperatureHygiene",
    desc: "lowTemperatureHygieneDesc",
  },
  "LaundryCare.WasherDryer.Option.ProgramMode": { name: "optProgramMode", desc: "programModeDesc" },
  "LaundryCare.WasherDryer.Option.WrinkleGuardBoost": {
    name: "optWrinkleGuardBoost",
    desc: "wrinkleGuardBoostDesc",
  },
  "Cooking.Common.Option.Hood.Boost": { name: "optHoodBoost", desc: "hoodBoostDesc" },
  "Cooking.Common.Option.Hood.IntensiveLevel": {
    name: "optHoodIntensiveLevel",
    desc: "hoodIntensiveLevelDesc",
  },
  "Cooking.Common.Option.Hood.VentingLevel": { name: "optHoodVentingLevel", desc: "hoodVentingLevelDesc" },
  "Cooking.Oven.Option.AirExchange": { name: "optAirExchange", desc: "airExchangeDesc" },
  "Cooking.Oven.Option.CavitySelector": { name: "optCavitySelector", desc: "cavitySelectorDesc" },
  "Cooking.Oven.Option.FastPreHeat": { name: "optFastPreHeat", desc: "fastPreHeatDesc" },
  "Cooking.Oven.Option.HeatupProgress": { name: "optHeatupProgress", desc: "heatupProgressDesc" },
  "Cooking.Oven.Option.Level": { name: "optOvenLevel", desc: "levelDesc" },
  "Cooking.Oven.Option.MeatProbeTemperatureV2": {
    name: "optMeatProbeTemperature",
    desc: "meatProbeTemperatureV2Desc",
  },
  "Cooking.Oven.Option.MicrowavePower": { name: "optMicrowavePower", desc: "microwavePowerDesc" },
  "Cooking.Oven.Option.PyrolysisLevel": { name: "optPyrolysisLevel", desc: "pyrolysisLevelDesc" },
  "Cooking.Oven.Option.SetpointTemperature": {
    name: "optOvenSetpointTemperature",
    desc: "setpointTemperatureDesc",
  },
  "Cooking.Oven.Option.SteamAssistLevel": { name: "optSteamAssistLevel", desc: "steamAssistLevelDesc" },
  "Cooking.Oven.Option.SteamBoost": { name: "optSteamBoost", desc: "steamBoostDesc" },
  "Cooking.Oven.Option.WarmingLevel": { name: "optWarmingLevel", desc: "warmingLevelDesc" },
  "ConsumerProducts.CoffeeMaker.Option.AromaSelect": { name: "optAromaSelect", desc: "aromaSelectDesc" },
  "ConsumerProducts.CoffeeMaker.Option.BeanAmount": { name: "optBeanAmount", desc: "beanAmountDesc" },
  "ConsumerProducts.CoffeeMaker.Option.BeanContainerSelection": {
    name: "optBeanContainerSelection",
    desc: "beanContainerSelectionDesc",
  },
  "ConsumerProducts.CoffeeMaker.Option.BeverageSize": { name: "optBeverageSize", desc: "beverageSizeDesc" },
  "ConsumerProducts.CoffeeMaker.Option.BeveragesRemaining": {
    name: "optBeveragesRemaining",
    desc: "beveragesRemainingDesc",
  },
  "ConsumerProducts.CoffeeMaker.Option.Coarsness": { name: "optCoarseness", desc: "coarsnessDesc" },
  "ConsumerProducts.CoffeeMaker.Option.Coarsness.Recommendation": {
    name: "optCoarsenessRecommendation",
    desc: "coarsnessRecommendationDesc",
  },
  "ConsumerProducts.CoffeeMaker.Option.CoffeeMilkRatio": {
    name: "optCoffeeMilkRatio",
    desc: "coffeeMilkRatioDesc",
  },
  "ConsumerProducts.CoffeeMaker.Option.CoffeeStrength": {
    name: "optCoffeeStrength",
    desc: "coffeeStrengthDesc",
  },
  "ConsumerProducts.CoffeeMaker.Option.CoffeeStrength.Recommendation": {
    name: "optCoffeeStrengthRecommendation",
    desc: "coffeeStrengthRecommendationDesc",
  },
  "ConsumerProducts.CoffeeMaker.Option.CoffeeTemperature": {
    name: "optCoffeeTemperature",
    desc: "coffeeTemperatureDesc",
  },
  "ConsumerProducts.CoffeeMaker.Option.CoffeeTemperature.Recommendation": {
    name: "optCoffeeTemperatureRecommendation",
    desc: "coffeeTemperatureRecommendationDesc",
  },
  "ConsumerProducts.CoffeeMaker.Option.FillQuantity": { name: "optFillQuantity", desc: "fillQuantityDesc" },
  "ConsumerProducts.CoffeeMaker.Option.FillQuantity.Recommendation": {
    name: "optFillQuantityRecommendation",
    desc: "fillQuantityRecommendationDesc",
  },
  "ConsumerProducts.CoffeeMaker.Option.FlowRate": { name: "optFlowRate", desc: "flowRateDesc" },
  "ConsumerProducts.CoffeeMaker.Option.FlowRate.Recommendation": {
    name: "optFlowRateRecommendation",
    desc: "flowRateRecommendationDesc",
  },
  "ConsumerProducts.CoffeeMaker.Option.HotWaterTemperature": {
    name: "optHotWaterTemperature",
    desc: "hotWaterTemperatureDesc",
  },
  "ConsumerProducts.CoffeeMaker.Option.MultipleBeverages": {
    name: "optMultipleBeverages",
    desc: "multipleBeveragesDesc",
  },
  "ConsumerProducts.CoffeeMaker.Option.Shot.Count": { name: "optShotCount", desc: "shotCountDesc" },
  "ConsumerProducts.CleaningRobot.Option.CarpetBoostEnabled": {
    name: "optCarpetBoost",
    desc: "carpetBoostEnabledDesc",
  },
  "ConsumerProducts.CleaningRobot.Option.CleaningMode": { name: "optCleaningMode", desc: "cleaningModeDesc" },
  "ConsumerProducts.CleaningRobot.Option.CleaningPasses": {
    name: "optCleaningPasses",
    desc: "cleaningPassesDesc",
  },
  "ConsumerProducts.CleaningRobot.Option.CleaningSpeed": {
    name: "optCleaningSpeed",
    desc: "cleaningSpeedDesc",
  },
  "ConsumerProducts.CleaningRobot.Option.MopExtensionEnabled": {
    name: "optMopExtension",
    desc: "mopExtensionEnabledDesc",
  },
  "ConsumerProducts.CleaningRobot.Option.ProcessPhase": {
    name: "optRobotProcessPhase",
    desc: "processPhaseDesc",
  },
  // Newer robots report the same phase as a status (official "Program Progress Changes"); it lands on the
  // same datapoint as the option form (decision 49).
  "ConsumerProducts.CleaningRobot.Status.ProcessPhase": {
    name: "optRobotProcessPhase",
    desc: "processPhaseDesc",
  },
  "ConsumerProducts.CleaningRobot.Option.ReferenceMapId": {
    name: "optReferenceMapId",
    desc: "referenceMapIdDesc",
  },
  "ConsumerProducts.CleaningRobot.Option.SuctionPower": { name: "optSuctionPower", desc: "suctionPowerDesc" },
  "ConsumerProducts.CleaningRobot.Option.WaterFlowRate": {
    name: "optWaterFlowRate",
    desc: "waterFlowRateDesc",
  },
  "HeatingVentilationAirConditioning.AirConditioner.Option.FanSpeedMode": {
    name: "optFanSpeedMode",
    desc: "fanSpeedModeDesc",
  },
  "HeatingVentilationAirConditioning.AirConditioner.Option.FanSpeedPercentage": {
    name: "optFanSpeedPercentage",
    desc: "fanSpeedPercentageDesc",
  },
  "HeatingVentilationAirConditioning.AirConditioner.Option.SetpointTemperature": {
    name: "optAcSetpointTemperature",
    desc: "acSetpointTemperatureDesc",
  },

  // ─── status / settings / commands the cloud never names ───────────────────
  // The cloud's names for these are missing while the appliance is off and come
  // in whatever language the cloud picks; the adapter's own name wins (see
  // StateText.name).
  // Keys taken verbatim from the type source (thoukydides/homebridge-homeconnect src/api-value-types.ts).
  "BSH.Common.Command.OpenDoor": { name: "cmdOpenDoor", desc: "cmdOpenDoorDesc" },
  "BSH.Common.Command.PartlyOpenDoor": { name: "cmdPartlyOpenDoor", desc: "cmdPartlyOpenDoorDesc" },
  "BSH.Common.Command.PauseProgram": { name: "cmdPauseProgram", desc: "cmdPauseProgramDesc" },
  "BSH.Common.Command.ResumeProgram": { name: "cmdResumeProgram", desc: "cmdResumeProgramDesc" },
  // The manufacturer's customer service and its remote diagnosis (krobi 2026-12-17 11:38/11:39, in English: "isn't this
  // about the customer service, like points 3 and 4" — "then implement everything and build it clearly into the tree").
  // The Home Connect app's remote diagnosis screen sends AllowCustomerServiceConnectionLocalWiFi and
  // DisallowCustomerServiceConnection, its notifications DisallowCustomerServiceConnection and DisconnectCustomerService.
  // A button only exists where the appliance offers the command.
  "BSH.Common.Status.CustomerServiceConnectionAllowed": {
    name: "stCustomerServiceAllowed",
    desc: "stCustomerServiceAllowedDesc",
  },
  "BSH.Common.Status.CustomerServiceConnected": {
    name: "stCustomerServiceConnected",
    desc: "stCustomerServiceConnectedDesc",
  },
  "BSH.Common.Event.CustomerServiceRequest": {
    name: "evCustomerServiceRequest",
    desc: "evCustomerServiceRequestDesc",
  },
  "BSH.Common.Command.AllowCustomerServiceConnectionLocalWiFi": {
    name: "cmdAllowCustomerService",
    desc: "cmdAllowCustomerServiceDesc",
  },
  "BSH.Common.Command.DisallowCustomerServiceConnection": {
    name: "cmdDisallowCustomerService",
    desc: "cmdDisallowCustomerServiceDesc",
  },
  "BSH.Common.Command.DisconnectCustomerService": {
    name: "cmdDisconnectCustomerService",
    desc: "cmdDisconnectCustomerServiceDesc",
  },
  "BSH.Common.Command.ConnectLocalCustomerService": {
    name: "cmdConnectLocalCustomerService",
    desc: "cmdConnectLocalCustomerServiceDesc",
  },
  // Pairings the user reads (krobi 2026-12-17 11:55, in English: "then I follow your recommendations", on "show it").
  "BSH.Common.Status.CustomerEnergyManagerPaired": {
    name: "stEnergyManagerPaired",
    desc: "stEnergyManagerPairedDesc",
  },
  "Cooking.Hood.Status.BLECooktopConnection": {
    name: "stHoodCooktopConnection",
    desc: "stHoodCooktopConnectionDesc",
  },
  "BSH.Common.Option.ElapsedProgramTime.AutoCounting": {
    name: "optElapsedAutoCounting",
    desc: "optElapsedAutoCountingDesc",
  },
  "BSH.Common.Option.RemainingProgramTime.AutoCounting": {
    name: "optRemainingAutoCounting",
    desc: "optRemainingAutoCountingDesc",
  },
  // The stopwatch of a hob: keys, states and commands as the Home Connect app has them; no public source names them.
  "BSH.Common.Status.StopWatchTime": { name: "stStopWatchTime", desc: "stStopWatchTimeDesc" },
  "BSH.Common.Status.StopWatchState": { name: "stStopWatchState", desc: "stStopWatchStateDesc" },
  "BSH.Common.Command.StopWatchStartPauseResume": { name: "cmdStopWatchToggle", desc: "cmdStopWatchToggleDesc" },
  "BSH.Common.Command.StopWatchReset": { name: "cmdStopWatchReset", desc: "cmdStopWatchResetDesc" },
  "BSH.Common.Setting.AlarmClock": { name: "setAlarmClock", desc: "setAlarmClockDesc" },
  "BSH.Common.Setting.AmbientLightBrightness": {
    name: "setAmbientLightBrightness",
    desc: "ambientLightBrightnessDesc",
  },
  "BSH.Common.Setting.AmbientLightColor": { name: "setAmbientLightColor", desc: "ambientLightColorDesc" },
  "BSH.Common.Setting.AmbientLightCustomColor": {
    name: "setAmbientLightCustomColor",
    desc: "setAmbientLightCustomColorDesc",
  },
  "BSH.Common.Setting.AmbientLightEnabled": { name: "setAmbientLightEnabled", desc: "ambientLightEnabledDesc" },
  "BSH.Common.Setting.LiquidVolumeUnit": { name: "setLiquidVolumeUnit", desc: "setLiquidVolumeUnitDesc" },
  "BSH.Common.Setting.TemperatureUnit": { name: "setTemperatureUnit", desc: "setTemperatureUnitDesc" },
  "BSH.Common.Status.BatteryChargingState": {
    name: "stBatteryChargingState",
    desc: "stBatteryChargingStateDesc",
  },
  "BSH.Common.Status.BatteryLevel": { name: "stBatteryLevel", desc: "batteryLevelDesc" },
  "BSH.Common.Status.ChargingConnection": { name: "stChargingConnection", desc: "stChargingConnectionDesc" },
  "BSH.Common.Status.Video.CameraState": { name: "stCameraState", desc: "videoCameraStateDesc" },
  "ConsumerProducts.CleaningRobot.Setting.CurrentMap": { name: "setCurrentMap", desc: "setCurrentMapDesc" },
  "ConsumerProducts.CleaningRobot.Setting.NameOfMap1": { name: "setNameOfMap1", desc: "setNameOfMap1Desc" },
  "ConsumerProducts.CleaningRobot.Setting.NameOfMap2": { name: "setNameOfMap2", desc: "setNameOfMap2Desc" },
  "ConsumerProducts.CleaningRobot.Setting.NameOfMap3": { name: "setNameOfMap3", desc: "setNameOfMap3Desc" },
  "ConsumerProducts.CleaningRobot.Setting.NameOfMap4": { name: "setNameOfMap4", desc: "setNameOfMap4Desc" },
  "ConsumerProducts.CleaningRobot.Setting.NameOfMap5": { name: "setNameOfMap5", desc: "setNameOfMap5Desc" },
  "ConsumerProducts.CleaningRobot.Status.DustBoxInserted": {
    name: "stDustBoxInserted",
    desc: "dustBoxInsertedDesc",
  },
  "ConsumerProducts.CleaningRobot.Status.LastSelectedMap": {
    name: "stLastSelectedMap",
    desc: "lastSelectedMapDesc",
  },
  "ConsumerProducts.CleaningRobot.Status.Lifted": { name: "stRobotLifted", desc: "liftedDesc" },
  "ConsumerProducts.CleaningRobot.Status.Lost": { name: "stRobotLost", desc: "stRobotLostDesc" },
  "ConsumerProducts.CoffeeMaker.Setting.CupWarmer": { name: "setCupWarmer", desc: "cupWarmerDesc" },
  "ConsumerProducts.CoffeeMaker.Status.BeverageCounterCoffee": {
    name: "stCounterCoffee",
    desc: "stCounterCoffeeDesc",
  },
  "ConsumerProducts.CoffeeMaker.Status.BeverageCounterCoffeeAndMilk": {
    name: "stCounterCoffeeAndMilk",
    desc: "stCounterCoffeeAndMilkDesc",
  },
  "ConsumerProducts.CoffeeMaker.Status.BeverageCounterFrothyMilk": {
    name: "stCounterFrothyMilk",
    desc: "stCounterFrothyMilkDesc",
  },
  "ConsumerProducts.CoffeeMaker.Status.BeverageCounterHotMilk": {
    name: "stCounterHotMilk",
    desc: "stCounterHotMilkDesc",
  },
  "ConsumerProducts.CoffeeMaker.Status.BeverageCounterHotWater": {
    name: "stCounterHotWater",
    desc: "stCounterHotWaterDesc",
  },
  "ConsumerProducts.CoffeeMaker.Status.BeverageCounterHotWaterCups": {
    name: "stCounterHotWaterCups",
    desc: "stCounterHotWaterCupsDesc",
  },
  "ConsumerProducts.CoffeeMaker.Status.BeverageCounterMilk": {
    name: "stCounterMilk",
    desc: "stCounterMilkDesc",
  },
  "ConsumerProducts.CoffeeMaker.Status.BeverageCounterPowderCoffee": {
    name: "stCounterPowderCoffee",
    desc: "stCounterPowderCoffeeDesc",
  },
  "ConsumerProducts.CoffeeMaker.Status.BeverageCounterRistrettoEspresso": {
    name: "stCounterRistrettoEspresso",
    desc: "stCounterRistrettoEspressoDesc",
  },
  "Cooking.Common.Setting.Lighting": { name: "setCookingLighting", desc: "lightingDesc" },
  "Cooking.Common.Setting.LightingBrightness": {
    name: "setCookingLightingBrightness",
    desc: "lightingBrightnessDesc",
  },
  "Cooking.Hob.Option.FryingSensorLevel": { name: "optHobFryingSensorLevel", desc: "hobFryingSensorLevelDesc" },
  "Cooking.Hob.Option.JoinZone": { name: "optHobJoinZone", desc: "hobJoinZoneDesc" },
  "Cooking.Hob.Option.PowerLevel": { name: "optHobPowerLevel", desc: "hobPowerLevelDesc" },
  "Cooking.Hob.Option.PowerMoveModeValueFront": { name: "optHobPowerMoveFront", desc: "hobPowerMoveFrontDesc" },
  "Cooking.Hob.Option.PowerMoveModeValueMiddle": { name: "optHobPowerMoveMiddle", desc: "hobPowerMoveMiddleDesc" },
  "Cooking.Hob.Option.PowerMoveModeValueRear": { name: "optHobPowerMoveRear", desc: "hobPowerMoveRearDesc" },
  "Cooking.Hob.Option.ZoneSelector": { name: "optHobZoneSelector", desc: "hobZoneSelectorDesc" },
  "Cooking.Hob.Setting.Ventilation": { name: "setHobVentilation", desc: "setHobVentilationDesc" },
  "Cooking.Hood.Setting.ColorTemperature": { name: "setHoodColorTemperature", desc: "colorTemperatureDesc" },
  "Cooking.Hood.Setting.ColorTemperaturePercent": {
    name: "setHoodColorTemperaturePercent",
    desc: "setHoodColorTemperaturePercentDesc",
  },
  "Cooking.Oven.Setting.SabbathMode": { name: "setOvenSabbathMode", desc: "setOvenSabbathModeDesc" },
  "Cooking.Oven.Status.CurrentCavityTemperature": {
    name: "stCavityTemperature",
    desc: "currentCavityTemperatureDesc",
  },
  "LaundryCare.Washer.Setting.IDos1BaseLevel": { name: "setIDos1BaseLevel", desc: "setIDos1BaseLevelDesc" },
  "LaundryCare.Washer.Setting.IDos2BaseLevel": { name: "setIDos2BaseLevel", desc: "setIDos2BaseLevelDesc" },
  // Laundry settings of a live washer-dryer (2026-09-30) that no reference lists; meaning from the appliance's
  // own cloud name, its key and the values it offers.
  "LaundryCare.Common.Setting.Brightness": { name: "setLaundryBrightness", desc: "setLaundryBrightnessDesc" },
  "LaundryCare.Common.Setting.EndSignalVolume": { name: "setEndSignalVolume", desc: "setEndSignalVolumeDesc" },
  "LaundryCare.Common.Setting.KeySignalVolume": { name: "setKeySignalVolume", desc: "setKeySignalVolumeDesc" },
  "LaundryCare.Washer.Setting.EnableDrumCleanReminder": {
    name: "setDrumCleanReminder",
    desc: "setDrumCleanReminderDesc",
  },
  "LaundryCare.Washer.Setting.IDos1.ContentName": { name: "setIDos1ContentName", desc: "setIDosContentNameDesc" },
  "LaundryCare.Washer.Setting.IDos2.ContentName": { name: "setIDos2ContentName", desc: "setIDosContentNameDesc" },
  "LaundryCare.Washer.Setting.IDos2Content": { name: "setIDos2Content", desc: "setIDos2ContentDesc" },
  "Refrigeration.Common.Setting.BottleCooler.SetpointTemperature": {
    name: "setTempBottleCooler",
    desc: "setTempBottleCoolerDesc",
  },
  "Refrigeration.Common.Setting.ChillerCommon.SetpointTemperature": {
    name: "setTempChiller",
    desc: "setTempChillerDesc",
  },
  "Refrigeration.Common.Setting.ChillerLeft.SetpointTemperature": {
    name: "setTempChillerLeft",
    desc: "setTempChillerLeftDesc",
  },
  "Refrigeration.Common.Setting.ChillerRight.SetpointTemperature": {
    name: "setTempChillerRight",
    desc: "setTempChillerRightDesc",
  },
  "Refrigeration.Common.Setting.Dispenser.Enabled": {
    name: "setDispenserEnabled",
    desc: "dispenserEnabledDesc",
  },
  "Refrigeration.Common.Setting.Door.AssistantForceFreezer": {
    name: "setDoorAssistantForceFreezer",
    desc: "setDoorAssistantForceFreezerDesc",
  },
  "Refrigeration.Common.Setting.Door.AssistantForceFridge": {
    name: "setDoorAssistantForceFridge",
    desc: "setDoorAssistantForceFridgeDesc",
  },
  "Refrigeration.Common.Setting.Door.AssistantFreezer": {
    name: "setDoorAssistantFreezer",
    desc: "setDoorAssistantFreezerDesc",
  },
  "Refrigeration.Common.Setting.Door.AssistantFridge": {
    name: "setDoorAssistantFridge",
    desc: "setDoorAssistantFridgeDesc",
  },
  "Refrigeration.Common.Setting.Door.AssistantTimeoutFreezer": {
    name: "setDoorAssistantTimeoutFreezer",
    desc: "setDoorAssistantTimeoutFreezerDesc",
  },
  "Refrigeration.Common.Setting.Door.AssistantTimeoutFridge": {
    name: "setDoorAssistantTimeoutFridge",
    desc: "setDoorAssistantTimeoutFridgeDesc",
  },
  "Refrigeration.Common.Setting.Door.AssistantTriggerFreezer": {
    name: "setDoorAssistantTriggerFreezer",
    desc: "setDoorAssistantTriggerFreezerDesc",
  },
  "Refrigeration.Common.Setting.Door.AssistantTriggerFridge": {
    name: "setDoorAssistantTriggerFridge",
    desc: "setDoorAssistantTriggerFridgeDesc",
  },
  "Refrigeration.Common.Setting.EcoMode": { name: "setEcoMode", desc: "setEcoModeDesc" },
  "Refrigeration.Common.Setting.FreshMode": { name: "setFreshMode", desc: "setFreshModeDesc" },
  "Refrigeration.Common.Setting.Light.External.Brightness": {
    name: "setLightExternalBrightness",
    desc: "lightExternalBrightnessDesc",
  },
  "Refrigeration.Common.Setting.Light.External.Power": {
    name: "setLightExternalPower",
    desc: "lightExternalPowerDesc",
  },
  "Refrigeration.Common.Setting.Light.Internal.Brightness": {
    name: "setLightInternalBrightness",
    desc: "lightInternalBrightnessDesc",
  },
  "Refrigeration.Common.Setting.Light.Internal.Power": {
    name: "setLightInternalPower",
    desc: "lightInternalPowerDesc",
  },
  // Live on a fridge-freezer (2026-09-30), in no reference; meaning from the appliance's own cloud name.
  "Refrigeration.Common.Setting.Light.Internal.EnableTheaterMode": {
    name: "setTheaterMode",
    desc: "setTheaterModeDesc",
  },
  "Refrigeration.Common.Setting.SabbathMode": {
    name: "setFridgeSabbathMode",
    desc: "setFridgeSabbathModeDesc",
  },
  "Refrigeration.Common.Setting.VacationMode": { name: "setVacationMode", desc: "setVacationModeDesc" },
  "Refrigeration.Common.Setting.WineCompartment.SetpointTemperature": {
    name: "setTempWineCompartment",
    desc: "setTempWineCompartmentDesc",
  },
  "Refrigeration.Common.Setting.WineCompartment2.SetpointTemperature": {
    name: "setTempWineCompartment2",
    desc: "setTempWineCompartment2Desc",
  },
  "Refrigeration.Common.Setting.WineCompartment3.SetpointTemperature": {
    name: "setTempWineCompartment3",
    desc: "setTempWineCompartment3Desc",
  },
  "Refrigeration.FridgeFreezer.Setting.SetpointTemperatureFreezer": {
    name: "setTempFreezer",
    desc: "setTempFreezerDesc",
  },
  "Refrigeration.FridgeFreezer.Setting.SetpointTemperatureRefrigerator": {
    name: "setTempRefrigerator",
    desc: "setTempRefrigeratorDesc",
  },
  "Refrigeration.FridgeFreezer.Setting.SuperModeFreezer": {
    name: "setSuperModeFreezer",
    desc: "setSuperModeFreezerDesc",
  },
  "Refrigeration.FridgeFreezer.Setting.SuperModeRefrigerator": {
    name: "setSuperModeRefrigerator",
    desc: "setSuperModeRefrigeratorDesc",
  },
  // ─── extra data from the Home Connect opt-in ───────────────────────────────
  // These keys reach an account that has switched on the additional appliance
  // data in the developer portal (krobi 2026-09-07). None of them is documented:
  // neither api-docs.home-connect.com nor the 1020-key reference of
  // homebridge-homeconnect lists a single one, so the meaning below comes from
  // the values his three appliances actually deliver.
  "Dishcare.Dishwasher.Status.ProgramPhase": {
    name: "stDishwasherProgramPhase",
    desc: "dishwasherProgramPhaseDesc",
  },
  "Dishcare.Dishwasher.Status.EcoDryActive": { name: "stEcoDryActive", desc: "ecoDryActiveDesc" },
  // Opt-in key of a dishwasher (live 2026-09-27); its values (On/Off) come from the
  // appliance's own description (device-dumps-2026-09-07).
  "Dishcare.Dishwasher.Setting.TimeLight": { name: "setTimeLight", desc: "timeLightDesc" },
  "BSH.Common.Status.Program.All.Energy.Consumed": {
    name: "stProgramAllEnergy",
    desc: "programAllEnergyDesc",
  },
  "BSH.Common.Status.Program.All.Water.Consumed": {
    name: "stProgramAllWater",
    desc: "programAllWaterDesc",
  },
  "LaundryCare.Washer.Status.Detergent.All.Consumed": {
    name: "stDetergentAllConsumed",
    desc: "detergentAllConsumedDesc",
  },
  // Six siblings of the same family, found at krobi's installation on
  // 2026-09-12: they stood there with the English auto-label and NO explanation,
  // because no table entry covered them. At that time no fixture carried these
  // keys, so no gate could see it.
  "BSH.Common.Status.Program.All.Count.Started": {
    name: "stProgramAllCountStarted",
    desc: "programAllCountStartedDesc",
  },
  "BSH.Common.Status.Program.All.Count.Completed": {
    name: "stProgramAllCountCompleted",
    desc: "programAllCountCompletedDesc",
  },
  "BSH.Common.Status.Program.All.Time.Effective": {
    name: "stProgramAllTimeEffective",
    desc: "programAllTimeEffectiveDesc",
  },
  "BSH.Common.Status.RemoteControlStartAllowedSince": {
    name: "stRemoteStartAllowedSince",
    desc: "remoteStartAllowedSinceDesc",
  },
  "LaundryCare.Washer.Status.Softener.All.Consumed": {
    name: "stSoftenerAllConsumed",
    desc: "softenerAllConsumedDesc",
  },
  "LaundryCare.Washer.Event.IDos.IDosOpenTray": {
    name: "evIDosOpenTray",
    desc: "evIDosOpenTrayDesc",
  },
  // ─── the numbered parts: a cooking zone, a favourite (H-15). What such a value shares with the whole appliance
  // (operating state, program, times) takes that value's texts (numbered-parts.ts) ───
  "Cooking.Hob.Status.Zone.<n>.CookingSensorLevel": {
    name: "zoneCookingSensorLevel",
    desc: "zoneCookingSensorLevelDesc",
  },
  "Cooking.Hob.Status.Zone.<n>.CurrentTemperature": { name: "zoneTemperature", desc: "zoneTemperatureDesc" },
  "Cooking.Hob.Status.Zone.<n>.Duration": { name: "zoneDuration", desc: "zoneDurationDesc" },
  "Cooking.Hob.Status.Zone.<n>.FryingSensorLevel": {
    name: "optHobFryingSensorLevel",
    desc: "hobFryingSensorLevelDesc",
  },
  "Cooking.Hob.Status.Zone.<n>.HeatupProgress": { name: "zoneHeatup", desc: "zoneHeatupDesc" },
  "Cooking.Hob.Status.Zone.<n>.JoinZone": { name: "optHobJoinZone", desc: "hobJoinZoneDesc" },
  "Cooking.Hob.Status.Zone.<n>.PowerLevel": { name: "optHobPowerLevel", desc: "zonePowerLevelDesc" },
  "Cooking.Hob.Status.Zone.<n>.State": { name: "zoneState", desc: "zoneStateDesc" },
  "Cooking.Hob.Status.Zone.<n>.Type": { name: "zoneType", desc: "zoneTypeDesc" },
  "BSH.Common.Setting.Favorite.<n>.Functionality": { name: "favAction", desc: "favActionDesc" },
  "BSH.Common.Setting.Favorite.<n>.Name": { name: "favName", desc: "favNameDesc" },
  "BSH.Common.Setting.Favorite.<n>.Program": { name: "favProgram", desc: "favProgramDesc" },
  "BSH.Common.Setting.ScheduledTask.<n>.Program": { name: "favProgram", desc: "taskProgramDesc" },
  "BSH.Common.Setting.Favorite.<n>.Color": { name: "favColor", desc: "favColorDesc" },
  "BSH.Common.Setting.Favorite.<n>.Group": { name: "favGroup", desc: "favGroupDesc" },
  "BSH.Common.Setting.Favorite.Group.<n>.Name": { name: "favName", desc: "partNameDesc" },
  "BSH.Common.Setting.Favorite.Group.<n>.Used": { name: "partUsed", desc: "partUsedDesc" },
  "BSH.Common.Status.Favorite.Group.<n>.MaxNumberOfFavorites": { name: "groupMax", desc: "groupMaxDesc" },
  "BSH.Common.Setting.ScheduledTask.<n>.Enabled": { name: "partOn", desc: "taskOnDesc" },
  "BSH.Common.Setting.ScheduledTask.<n>.Functionality": { name: "taskAction", desc: "taskActionDesc" },
  "BSH.Common.Setting.ScheduledTask.<n>.Name": { name: "favName", desc: "partNameDesc" },
  "BSH.Common.Setting.ScheduledTask.<n>.ScheduledStartTime": { name: "taskStart", desc: "taskStartDesc" },
  "BSH.Common.Setting.ScheduledTask.<n>.ScheduledWeekDays": { name: "taskDays", desc: "taskDaysDesc" },
  "Refrigeration.Common.Setting.Preset.<n>.Humidity": { name: "presetHumidity", desc: "presetHumidityDesc" },
  "Refrigeration.Common.Setting.Preset.<n>.Name": { name: "favName", desc: "partNameDesc" },
  "Refrigeration.Common.Setting.Preset.<n>.PresetType": { name: "zoneType", desc: "presetTypeDesc" },
  "Refrigeration.Common.Setting.Preset.<n>.TemperatureCelsius": {
    name: "zoneTemperature",
    desc: "presetTemperatureDesc",
  },
  "Refrigeration.Common.Setting.Preset.<n>.TemperatureFahrenheit": {
    name: "partTemperatureF",
    desc: "presetTemperatureDesc",
  },
  "Refrigeration.Common.Setting.Preset.<n>.Used": { name: "partUsed", desc: "partUsedDesc" },
  "BSH.Common.Setting.Camera.<n>.Enabled": { name: "partOn", desc: "cameraOnDesc" },
  "BSH.Common.Setting.Camera.<n>.TimelapseVideoEnabled": { name: "cameraTimelapse", desc: "cameraTimelapseDesc" },
  "BSH.Common.Status.Camera.<n>.State": { name: "zoneState", desc: "cameraStateDesc" },
  "Cooking.Oven.Status.Camera.<n>.HigherFrequency": { name: "cameraFrequent", desc: "cameraFrequentDesc" },
  "Refrigeration.Common.Status.Camera.<n>.Enabled": { name: "partOn", desc: "cameraOnDesc" },
  "Refrigeration.Common.Status.Camera.<n>.State": { name: "zoneState", desc: "cameraStateDesc" },
  "Refrigeration.Common.Status.Camera.<n>.Target": { name: "cameraTarget", desc: "cameraTargetDesc" },
  "Cooking.Hob.Status.Zone.<n>.ActiveProgram": { name: "activeProgram", desc: "activeProgramDesc" },
  "Cooking.Hob.Status.Zone.<n>.PotIndicator": { name: "zonePot", desc: "zonePotDesc" },
  "Cooking.Hob.Status.Zone.<n>.SelectedProgram": { name: "selectedProgram", desc: "partSelectedProgramDesc" },
  "Cooking.Oven.Setting.Cavity.<n>.CatalyserHeating": { name: "cavityCatalyser", desc: "cavityCatalyserDesc" },
  "Cooking.Oven.Setting.Cavity.<n>.TemperatureOffsetCelsius": { name: "cavityOffsetC", desc: "cavityOffsetDesc" },
  "Cooking.Oven.Setting.Cavity.<n>.TemperatureOffsetFahrenheit": { name: "cavityOffsetF", desc: "cavityOffsetDesc" },
  "Cooking.Oven.Setting.Light.Cavity.<n>.Brightness": {
    name: "partLightBrightness",
    desc: "cavityLightBrightnessDesc",
  },
  "Cooking.Oven.Setting.Light.Cavity.<n>.Power": { name: "partLight", desc: "cavityLightDesc" },
  "Cooking.Oven.Setting.Light.Cavity.<n>.VisualFeedback": {
    name: "cavityLightSignals",
    desc: "cavityLightSignalsDesc",
  },
  "Cooking.Oven.Setting.Light.CavityDoor.<n>.Brightness": {
    name: "partLightBrightness",
    desc: "doorLightBrightnessDesc",
  },
  "Cooking.Oven.Setting.Light.CavityDoor.<n>.Power": { name: "partLight", desc: "doorLightDesc" },
  "Cooking.Oven.Status.Cavity.<n>.ActiveProgram": { name: "activeProgram", desc: "activeProgramDesc" },
  "Cooking.Oven.Status.Cavity.<n>.AddedGrill": { name: "cavityGrill", desc: "cavityGrillDesc" },
  "Cooking.Oven.Status.Cavity.<n>.AirExchange": { name: "optAirExchange", desc: "airExchangeDesc" },
  "Cooking.Oven.Status.Cavity.<n>.AutomaticDoorOpeningAfterCooking": {
    name: "cavityDoorOpening",
    desc: "cavityDoorOpeningDesc",
  },
  "Cooking.Oven.Status.Cavity.<n>.Browning": { name: "cavityBrowning", desc: "cavityBrowningDesc" },
  "Cooking.Oven.Status.Cavity.<n>.CavityType": { name: "zoneType", desc: "cavityTypeDesc" },
  "Cooking.Oven.Status.Cavity.<n>.CurrentBrowningLevel": { name: "cavityBrowningNow", desc: "cavityBrowningNowDesc" },
  "Cooking.Oven.Status.Cavity.<n>.CurrentMeatprobeTemperature": { name: "cavityCore", desc: "cavityCoreDesc" },
  "Cooking.Oven.Status.Cavity.<n>.CurrentMeatprobeTemperatureFahrenheit": {
    name: "cavityCoreF",
    desc: "cavityCoreDesc",
  },
  "Cooking.Oven.Status.Cavity.<n>.CurrentSmartAccessoryTemperature": {
    name: "cavityAccessory",
    desc: "cavityAccessoryDesc",
  },
  "Cooking.Oven.Status.Cavity.<n>.CurrentSmartAccessoryTemperatureFahrenheit": {
    name: "cavityAccessoryF",
    desc: "cavityAccessoryDesc",
  },
  "Cooking.Oven.Status.Cavity.<n>.CurrentTemperature": {
    name: "zoneTemperature",
    desc: "currentCavityTemperatureDesc",
  },
  "Cooking.Oven.Status.Cavity.<n>.CurrentTemperatureFahrenheit": {
    name: "partTemperatureF",
    desc: "currentCavityTemperatureDesc",
  },
  "Cooking.Oven.Status.Cavity.<n>.DoorState": { name: "partDoor", desc: "partDoorDesc" },
  "Cooking.Oven.Status.Cavity.<n>.FastPreHeat": { name: "optFastPreHeat", desc: "fastPreHeatDesc" },
  "Cooking.Oven.Status.Cavity.<n>.FrontPanelOpen": { name: "cavityPanel", desc: "cavityPanelDesc" },
  "Cooking.Oven.Status.Cavity.<n>.LengthX": { name: "cavityLengthX", desc: "cavityLengthDesc" },
  "Cooking.Oven.Status.Cavity.<n>.LengthY": { name: "cavityLengthY", desc: "cavityLengthDesc" },
  "Cooking.Oven.Status.Cavity.<n>.Level": { name: "optOvenLevel", desc: "levelDesc" },
  "Cooking.Oven.Status.Cavity.<n>.MeatProbeTemperature": {
    name: "cavityCoreTarget",
    desc: "meatProbeTemperatureV2Desc",
  },
  "Cooking.Oven.Status.Cavity.<n>.MeatProbeTemperatureFahrenheit": {
    name: "cavityCoreTargetF",
    desc: "meatProbeTemperatureV2Desc",
  },
  "Cooking.Oven.Status.Cavity.<n>.MeatProbeTemperatureV2": {
    name: "optMeatProbeTemperature",
    desc: "meatProbeTemperatureV2Desc",
  },
  "Cooking.Oven.Status.Cavity.<n>.MeatprobePlugged": { name: "cavityProbeIn", desc: "cavityProbeInDesc" },
  "Cooking.Oven.Status.Cavity.<n>.MicrowavePower": { name: "optMicrowavePower", desc: "microwavePowerDesc" },
  "Cooking.Oven.Status.Cavity.<n>.MistingRunTime": { name: "cavityMisting", desc: "cavityMistingDesc" },
  "Cooking.Oven.Status.Cavity.<n>.Position": { name: "cavityPosition", desc: "cavityPositionDesc" },
  "Cooking.Oven.Status.Cavity.<n>.PyrolysisLevel": { name: "optPyrolysisLevel", desc: "pyrolysisLevelDesc" },
  "Cooking.Oven.Status.Cavity.<n>.RemainingProgramTimeEstimatedMax": {
    name: "cavityRestMax",
    desc: "cavityRestMaxDesc",
  },
  "Cooking.Oven.Status.Cavity.<n>.RemainingProgramTimeEstimatedMin": {
    name: "cavityRestMin",
    desc: "cavityRestMinDesc",
  },
  "Cooking.Oven.Status.Cavity.<n>.RemainingProgramTimeEstimationState": {
    name: "optRemainingProgramTimeEstimationState",
    desc: "remainingProgramTimeEstimationStateDesc",
  },
  "Cooking.Oven.Status.Cavity.<n>.RemainingProgramTimeIsEstimated": {
    name: "optRemainingProgramTimeIsEstimated",
    desc: "remainingProgramTimeIsEstimatedDesc",
  },
  "Cooking.Oven.Status.Cavity.<n>.Rotisserie": { name: "cavityRotisserie", desc: "cavityRotisserieDesc" },
  "Cooking.Oven.Status.Cavity.<n>.SearingStep": { name: "cavitySearing", desc: "cavitySearingDesc" },
  "Cooking.Oven.Status.Cavity.<n>.Selectable": { name: "cavitySelectable", desc: "cavitySelectableDesc" },
  "Cooking.Oven.Status.Cavity.<n>.SelectedProgram": { name: "selectedProgram", desc: "partSelectedProgramDesc" },
  "Cooking.Oven.Status.Cavity.<n>.SetpointTemperatureFahrenheit": {
    name: "cavitySetpointF",
    desc: "setpointTemperatureDesc",
  },
  "Cooking.Oven.Status.Cavity.<n>.SmartAccessoryPlugged": { name: "cavityAccessoryIn", desc: "cavityAccessoryInDesc" },
  "Cooking.Oven.Status.Cavity.<n>.Startable": { name: "cavityStartable", desc: "cavityStartableDesc" },
  "Cooking.Oven.Status.Cavity.<n>.State": { name: "zoneState", desc: "zoneStateDesc" },
  "Cooking.Oven.Status.Cavity.<n>.SteamAssistLevel": { name: "optSteamAssistLevel", desc: "steamAssistLevelDesc" },
  "Cooking.Oven.Status.Cavity.<n>.SteamBoost": { name: "optSteamBoost", desc: "steamBoostDesc" },
  "Cooking.Oven.Status.Cavity.<n>.SteamRemoval": { name: "cavitySteamRemoval", desc: "cavitySteamRemovalDesc" },
  "Cooking.Oven.Status.Cavity.<n>.SubsequentCookingDuration": {
    name: "cavityAfterCooking",
    desc: "cavityAfterCookingDesc",
  },
  "Cooking.Oven.Status.Cavity.<n>.UsedHeatingMode": { name: "cavityMode", desc: "cavityModeDesc" },
  "Cooking.Oven.Status.Cavity.<n>.WarmingLevel": { name: "optWarmingLevel", desc: "warmingLevelDesc" },
  "Cooking.Oven.Status.Cavity.<n>.WasteWaterTankFull": { name: "wasteTankFull", desc: "wasteTankFullDesc" },
  "Cooking.Oven.Status.Cavity.<n>.WasteWaterTankUnplugged": { name: "wasteTankOut", desc: "wasteTankOutDesc" },
  "Cooking.Oven.Status.Cavity.<n>.WaterTankEmpty": { name: "evWaterTankEmpty", desc: "evWaterTankEmptyDesc" },
  "Cooking.Oven.Status.Cavity.<n>.WaterTankUnplugged": {
    name: "evWaterTankNotInserted",
    desc: "evWaterTankNotInsertedDesc",
  },
  "Cooking.Oven.Status.Cavity.<n>.Weight": { name: "cavityWeight", desc: "cavityWeightDesc" },
  "Cooking.Oven.Status.Cavity.<n>.WeightPounds": { name: "cavityWeightLb", desc: "cavityWeightDesc" },
  "Cooking.Oven.Status.Server.Cavity.<n>.BakingSensorFinishConditionCounter": {
    name: "sensorCounter",
    desc: "sensorCounterDesc",
  },
  "Cooking.Oven.Status.Server.Cavity.<n>.BakingSensorOxygen": { name: "sensorOxygen", desc: "sensorOxygenDesc" },
  "Cooking.Oven.Status.Server.Cavity.<n>.BakingSensorOxygenManipulated": {
    name: "sensorOxygenAdjusted",
    desc: "sensorOxygenAdjustedDesc",
  },
  "Cooking.Oven.Status.Server.Cavity.<n>.BakingSensorParameters": {
    name: "sensorParameters",
    desc: "sensorParametersDesc",
  },
  "Cooking.Oven.Status.Server.Cavity.<n>.BakingSensorStatus": { name: "sensorStatus", desc: "sensorStatusDesc" },
  "Cooking.Oven.Status.Server.Cavity.<n>.CurrentCavityTemperatureCelsius": {
    name: "partTemperatureServer",
    desc: "serverValueDesc",
  },
  "Cooking.Oven.Status.Server.Cavity.<n>.CurrentMeatProbeTemperatureCelsius": {
    name: "cavityCoreServer",
    desc: "serverValueDesc",
  },
  "Cooking.Oven.Status.Server.Cavity.<n>.CurrentMicrowavePower": {
    name: "cavityMicrowaveNow",
    desc: "cavityMicrowaveNowDesc",
  },
  "Cooking.Oven.Status.Server.Cavity.<n>.DoorState": { name: "partDoorServer", desc: "serverValueDesc" },
  "Cooking.Oven.Status.Server.Cavity.<n>.EstimatedMeatProbeTimeRequired": {
    name: "cavityCoreTime",
    desc: "cavityCoreTimeDesc",
  },
  "Cooking.Oven.Status.Server.Cavity.<n>.EstimatedTimeRequired": {
    name: "cavityTimeNeeded",
    desc: "cavityTimeNeededDesc",
  },
  "Cooking.Oven.Status.Server.Cavity.<n>.ForecastTimeStamp": { name: "cavityForecastAt", desc: "cavityForecastAtDesc" },
  "Cooking.Oven.Status.Server.Cavity.<n>.HeatingModeAddedSteamTime": {
    name: "cavitySteamTime",
    desc: "cavitySteamTimeDesc",
  },
  "Cooking.Oven.Status.Server.Cavity.<n>.HeatingModeFanDirection": {
    name: "cavityFanDirection",
    desc: "cavityFanDirectionDesc",
  },
  "Cooking.Oven.Status.Server.Cavity.<n>.HeatingModeFanSpeed": { name: "cavityFanSpeed", desc: "cavityFanSpeedDesc" },
  "Cooking.Oven.Status.Server.Cavity.<n>.MeatProbeSetpointTemperatureCelsius": {
    name: "cavityCoreTargetServer",
    desc: "serverValueDesc",
  },
  "Cooking.Oven.Status.Server.Cavity.<n>.MeatProbeType": { name: "cavityProbeType", desc: "cavityProbeTypeDesc" },
  "Cooking.Oven.Status.Server.Cavity.<n>.MicrowavePower": { name: "cavityMicrowaveServer", desc: "serverValueDesc" },
  "Cooking.Oven.Status.Server.Cavity.<n>.OperationState": { name: "cavityOperationServer", desc: "serverValueDesc" },
  "Cooking.Oven.Status.Server.Cavity.<n>.ProgramUid": { name: "cavityProgramNumber", desc: "cavityProgramNumberDesc" },
  "Cooking.Oven.Status.Server.Cavity.<n>.Pt500Temperature": { name: "cavityPt500", desc: "cavityPt500Desc" },
  "Cooking.Oven.Status.Server.Cavity.<n>.SensorForecastDataPackage": {
    name: "cavityForecastData",
    desc: "cavityForecastDataDesc",
  },
  "Cooking.Oven.Status.Server.Cavity.<n>.SetpointTemperatureCelsius": {
    name: "cavitySetpointServer",
    desc: "serverValueDesc",
  },
  "Cooking.Oven.Status.Server.Cavity.<n>.SteamAssistLevel": {
    name: "cavitySteamAssistServer",
    desc: "serverValueDesc",
  },
  "Cooking.Oven.Status.Server.Cavity.<n>.SteamBoost": { name: "cavitySteamBoostServer", desc: "serverValueDesc" },
  // The encoded program records (history, per-program details, the last run's
  // summary, the fault code list) never become datapoints of their own — they are
  // decoded into readable ones (program-records.ts), which carry their own texts.
};

/**
 * The adapter's texts for a BSH key.
 *
 * @param key the fully-qualified BSH key
 * @returns the texts, or undefined when the adapter has nothing to say about it
 */
export function stateText(key: string): StateText | undefined {
  return lookUp(STATE_TEXTS, key);
}
