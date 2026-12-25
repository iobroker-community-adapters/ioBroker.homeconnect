// Keys that describe the appliance's own connection or firmware, not what it does (decision 48) — except the
// firmware version itself, which `info.firmware` shows (FIRMWARE_KEY). They never
// become a datapoint on any appliance type: the extended data access delivers them undocumented, and some of
// them cut the adapter off. Sources, across appliance types (not one household): the appliance descriptions
// of openHAB homeconnectdirect and chris-mc1/homeconnect_local_hass (SMH4ECX14E, WQ46B2C40), hcpy, and
// Home Assistant `home_connect`, which creates entities from a fixed key list that names none of them.
// The same list leaves out two keys krobi chose to drop on 2026-12-16 that are no connection internals (decision 48,
// not H-04): the time zone of the appliance's clock and a command a button cannot serve — see their entries.

/** The single keys of the class. */
const DEVICE_INTERNAL_KEYS: ReadonlySet<string> = new Set([
  // Always true over the cloud — a disconnected appliance reports nothing; reachability is `info.reachable`.
  "BSH.Common.Status.BackendConnected",
  // Writable: false cuts the appliance off the cloud, and with it the adapter, which can then no longer reach it to
  // switch it back; the appliance's own description marks it readwrite over the local connection
  // (chris-mc1/homeconnect_websocket testutils.py, uid 3).
  "BSH.Common.Setting.AllowBackendConnection",
  // One press switches the appliance's Wi-Fi off — the adapter is gone.
  "BSH.Common.Command.DeactivateWiFi",
  // One press resets the appliance's network settings, or the whole appliance with its Wi-Fi and its Home Connect
  // pairing — the adapter is gone the same way (decision H-04, krobi 2026-12-15 22:58, in English: "dangerous ones
  // like switching Wi-Fi off or resetting"). Offered by the app client's commands list (FridgeFreezer KG49NSBBF, Dishwasher
  // SX87TX02CE, measured 2026-12-15).
  "BSH.Common.Command.ApplyNetworkReset",
  "BSH.Common.Command.ApplyFactoryReset",
  // The appliance's internal number of an update transaction.
  "BSH.Common.Status.SoftwareUpdateTransactionID",
  // The time zone of the appliance's own clock, a raw JSON text (`{"tz":"CET-1CEST,…","tzName":"Europe/Vienna"}`)
  // that only the app client delivers (Dishwasher SX87TX02CE, measured 2026-12-15); the Home Connect app sets it, and
  // a user of ioBroker has no use for it (krobi 2026-12-16 12:44, in English: "so away with it", on the question whether the time
  // zone should go entirely).
  "BSH.Common.Setting.Timezone",
  // A command that takes the level as a number (content type waterHardness, UInt16, in the local appliance descriptions
  // of openHAB homeconnectdirect, SN658X06TE) and would become a button that can only send "pressed"; only the app
  // client offers it (Dishwasher SX87TX02CE, measured 2026-12-15). Every description that carries the command also
  // carries a setting for the same level — `Dishcare.Dishwasher.Setting.WaterHardness` (steps 0–7, both accesses) on
  // the dishwasher, `ConsumerProducts.CoffeeMaker.Setting.WaterHardness` on the coffee machine TI9555X1DE (krobi
  // 2026-12-16 12:48, in English: "according to your analysis the button has no reason to exist, so away").
  "BSH.Common.Command.SetWaterHardness",
  // One press undoes the appliance's pairing with a home energy manager, and no command pairs it again — the pairing
  // stays visible as `status.customerEnergyManagerPaired` (krobi 2026-12-17 11:55, in English: "then I follow your
  // recommendations", on "leave it out: pairing again is not possible from ioBroker").
  "BSH.Common.Command.DepairCustomerEnergyManager",
  // The Home Connect app's check whether a phone lies next to the hob or oven: a status, the command that starts the
  // check and the token option the app sends with it — a tool of the app, ioBroker has no phone at the appliance
  // (krobi 2026-12-17 11:55, the same answer, on "leave it out").
  "BSH.Common.Status.BluetoothPresenceDetection",
  "BSH.Common.Command.StartBluetoothPresenceDetection",
  "BSH.Common.Option.BluetoothPresenceToken",
  // The shop demo mode, every part of it: the command that switches a fridge into it (it then lights but does not
  // cool), its status on fridge and coffee machine, and the event that it runs. The Home Connect app uses none of them;
  // the dealer sets the mode at the appliance
  // (krobi 2026-12-17 12:01, in English: "demo we leave out completely").
  "Refrigeration.FridgeFreezer.Command.DemoModeActivation",
  "Refrigeration.FridgeFreezer.Status.DemoMode",
  "ConsumerProducts.CoffeeMaker.Status.DemoModeActive",
  "BSH.Common.Event.DemoModeRunning",
]);

/** Firmware identifiers: `LaundryCare.Common.Status.Version.Smm.HcFw`, `…Version.E2e.Scope` … */
const FIRMWARE_VERSION = /\.Status\.Version\./;

/**
 * The one version part that becomes a datapoint: the appliance's domain firmware, shown as `info.firmware`
 * (krobi 2026-10-15, chosen on his washer-dryer's values). Every other version part stays out.
 */
export const FIRMWARE_KEY = "LaundryCare.Common.Status.Version.Smm.DomainFw";

/**
 * Whether a BSH key is one of the appliance-internal keys that never become a datapoint.
 *
 * @param key the fully-qualified BSH key
 * @returns whether the key is left out
 */
export function isDeviceInternalKey(key: string): boolean {
  return DEVICE_INTERNAL_KEYS.has(key) || (FIRMWARE_VERSION.test(key) && key !== FIRMWARE_KEY);
}
