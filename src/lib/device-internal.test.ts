import { describe, it, expect } from "vitest";
import { isDeviceInternalKey } from "./device-internal";

describe("appliance-internal keys (decision 48)", () => {
  it("names the connection and firmware keys of every appliance type, the time zone and the water hardness command", () => {
    expect(isDeviceInternalKey("BSH.Common.Status.BackendConnected")).toBe(true);
    expect(isDeviceInternalKey("BSH.Common.Setting.AllowBackendConnection")).toBe(true);
    expect(isDeviceInternalKey("BSH.Common.Command.DeactivateWiFi")).toBe(true);
    expect(isDeviceInternalKey("BSH.Common.Command.ApplyNetworkReset")).toBe(true);
    expect(isDeviceInternalKey("BSH.Common.Command.ApplyFactoryReset")).toBe(true);
    expect(isDeviceInternalKey("BSH.Common.Status.SoftwareUpdateTransactionID")).toBe(true);
    expect(isDeviceInternalKey("BSH.Common.Setting.Timezone")).toBe(true);
    expect(isDeviceInternalKey("BSH.Common.Command.SetWaterHardness")).toBe(true);
    // krobi 2026-12-17 11:55: no button that undoes the energy manager pairing, no Bluetooth presence check of the app.
    expect(isDeviceInternalKey("BSH.Common.Command.DepairCustomerEnergyManager")).toBe(true);
    expect(isDeviceInternalKey("BSH.Common.Status.BluetoothPresenceDetection")).toBe(true);
    expect(isDeviceInternalKey("BSH.Common.Command.StartBluetoothPresenceDetection")).toBe(true);
    expect(isDeviceInternalKey("BSH.Common.Option.BluetoothPresenceToken")).toBe(true);
    // krobi 2026-12-17 12:01: the shop demo mode is left out completely.
    expect(isDeviceInternalKey("Refrigeration.FridgeFreezer.Command.DemoModeActivation")).toBe(true);
    expect(isDeviceInternalKey("Refrigeration.FridgeFreezer.Status.DemoMode")).toBe(true);
    expect(isDeviceInternalKey("ConsumerProducts.CoffeeMaker.Status.DemoModeActive")).toBe(true);
    expect(isDeviceInternalKey("BSH.Common.Event.DemoModeRunning")).toBe(true);
    expect(isDeviceInternalKey("Dishcare.Dishwasher.Setting.WaterHardness")).toBe(false);
    expect(isDeviceInternalKey("LaundryCare.Common.Status.Version.Smm.HcFw")).toBe(true);
    expect(isDeviceInternalKey("LaundryCare.Common.Status.Version.Smm.UiLogicFw")).toBe(true);
    expect(isDeviceInternalKey("LaundryCare.Common.Status.Version.E2e.Scope")).toBe(true);
    expect(isDeviceInternalKey("Dishcare.Dishwasher.Status.Version.Anything")).toBe(true);
  });

  it("keeps what a user reads or uses", () => {
    // A measured value, the update hints and the commands that release an update.
    expect(isDeviceInternalKey("BSH.Common.Status.WiFiSignalStrength")).toBe(false);
    expect(isDeviceInternalKey("BSH.Common.Event.SoftwareUpdateAvailable")).toBe(false);
    expect(isDeviceInternalKey("BSH.Common.Event.SoftwareUpdateSuccessful")).toBe(false);
    expect(isDeviceInternalKey("BSH.Common.Command.AllowSoftwareUpdate")).toBe(false);
    expect(isDeviceInternalKey("BSH.Common.Command.AllowSoftwareDownload")).toBe(false);
    // The user's own control over the service access.
    expect(isDeviceInternalKey("BSH.Common.Status.CustomerServiceConnectionAllowed")).toBe(false);
    // The pairings a user reads (krobi 2026-12-17 11:55).
    expect(isDeviceInternalKey("BSH.Common.Status.CustomerEnergyManagerPaired")).toBe(false);
    expect(isDeviceInternalKey("Cooking.Hood.Status.BLECooktopConnection")).toBe(false);
    // Its content is not documented anywhere — the rule does not guess.
    expect(isDeviceInternalKey("LaundryCare.Dryer.Status.ConnectedDry.Version")).toBe(false);
    expect(isDeviceInternalKey("BSH.Common.Status.OperationState")).toBe(false);
    expect(isDeviceInternalKey("BSH.Common.Setting.PowerState")).toBe(false);
  });

  it("keeps the domain firmware, which info.firmware shows (krobi 2026-10-15)", () => {
    expect(isDeviceInternalKey("LaundryCare.Common.Status.Version.Smm.DomainFw")).toBe(false);
  });
});
