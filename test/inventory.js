/* global describe, it, before, after */
"use strict";
// test/inventory.js — the adapter's part of the object inventory (round 203, R203-1). The fixed part — every helper,
// every suite, the root hook — is the fleet master test/inventory-core.js, byte-identical in every adapter; this file
// holds only what the adapter knows: the places below, each with its contract, and suites of its own. It calls the
// fixed part once, at its end. Suites of its own go into `suites(suite)` of that call, with `suiteState`/`restoreState`
// for the bindings they write outside a suite (the D06 contract); a helper of the fixed part is read by name —
// `const { NS, dumpObjects } = require("./inventory-core.js");`.
const inventory = require("./inventory-core.js");
// Round 165: every wait of this file through the master's one helper — each is its own line in the D06 protocol
const { waitWindow } = require("./fleet-suites.js");
// Round 165: the hook waitForAdapterWork through the master's measurement — every call is one "work-wait" line of the
// D06 protocol with its seconds
const { workWaitOf } = require("./fleet-suites.js");
const fs = require("node:fs");
const path = require("node:path");
// R203-3: what the adapter's code reads of the fixed part
const { ADAPTER, NS, RESOURCE_DIR, dumpObjects, internals } = require("./inventory-core.js");

/**
 * Round 173: adapter-specific like FIXTURE_NATIVE — the native fields the adapter stores encrypted with its installation's
 * secret (encrypt(); a test writes that form with harness.encryptValue()). Their cipher differs from controller to controller; dumpObjects writes
 * ENCRYPTED_MARKER in their place (maskEncrypted). Empty where the adapter encrypts nothing. What goes into a file in
 * the instance data folder instead says CLAUDE_PATTERNS.md, section native „Wohin“.
 *
 * @type {string[]}
 */
const ENCRYPTED_NATIVE = [];

/**
 * Round 189 (R189-33): adapter-specific like fixtureNative — the native the PREVIOUS release stored for the fixture
 * setup, in the form that release wrote it (its keys and value types: a key this release renames under its old name,
 * a key this release adds left out), so the upgrade suite starts on the settings of an existing installation and this
 * release's settings move (`migrateNativeKeys`, master native-key-migration.ts) runs on them. resetInstanceNative nulls
 * every key it does not name. Where the release moves no setting it is the fixture native; where it moves one, B02
 * (`audit_inventory_plays_the_host`) refuses that default.
 *
 * @returns {Promise<Record<string, unknown>>} the native for the upgrade suite's resetInstanceNative
 */
async function previousNative() {
  // homeconnect: an installation that came from 1.6.x through 2.0.0-alpha.0 still holds the keys 1.6.1 declared, with
  // their value types — js-controller deletes no native key on an update; SETTINGS_MIGRATIONS drops them in the start.
  return fixtureNative({
    username: "fixture-user",
    password: "fixture-password",
    language: "de-DE",
    resetAccess: false,
    disableFetchConnect: false,
    ownRequest: false,
  });
}

/**
 * Adapter-specific: make the adapter create every object it can create.
 * A catalog-driven adapter needs nothing here (its objects appear at start).
 * A device/API-driven adapter feeds fixtures for EVERY device type here — a fake
 * device/cloud endpoint on localhost, MQTT messages, or a message via sendTo —
 * never only the maintainer's own devices.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function feedFixtures(harness) {
  const instance = await harness.objects.getObjectAsync(`system.adapter.${ADAPTER}.0`);
  const app = instance?.native?.accessMode === "app";
  if (app) {
    await signInThroughTheApp(harness);
  }
  await waitForEveryAppliance(harness);
  if (app) {
    await fetchEveryPicture(harness);
  }
}

/**
 * The app access signs in through a page the user opens: ask the adapter for its link, then hand it the address the
 * page would have led to. A login the adapter kept from an earlier start needs neither.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function signInThroughTheApp(harness) {
  /**
   * One message to the adapter — before the end of its start nobody answers, so no answer within two seconds is none.
   *
   * @param {string} command the panel's command
   * @param {object} message its body
   * @returns {Promise<{ result?: string, error?: string }>} the answer
   */
  const ask = (command, message) =>
    Promise.race([
      new Promise(resolve => harness.sendTo(`${ADAPTER}.0`, command, message, resolve)),
      new Promise(resolve => setTimeout(() => resolve({ error: "no answer" }), 2000)),
    ]);
  let last = "no answer";
  let signedIn = false;
  const linkOpen = async () => {
    const answer = await ask("appSignInLink", {});
    last = answer?.error ?? "";
    signedIn = ALREADY_SIGNED_IN.includes(last);
    return signedIn || Boolean(answer?.result);
  };
  if (!(await waitWindow("the app access's sign-in link", 60000, linkOpen, 250))) {
    throw new Error(`the app access gave no sign-in link: ${last}`);
  }
  if (signedIn) {
    return;
  }
  const address = "https://qr.home-connect.com/authorize/prod/?code=FIXTURE-CODE";
  const answer = await ask("appSignInComplete", { address });
  if (!answer?.result) {
    throw new Error(`the app access did not sign in: ${answer?.error}`);
  }
}

/**
 * Press the camera button of every appliance that has one: a picture's datapoint exists only once a picture came.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function fetchEveryPicture(harness) {
  const wanted = Object.keys(APP_SERVICES.cameras).filter(
    type => !inventory.counting || LIMIT_ACCOUNT_TYPES.includes(type),
  ).length;
  const idsOf = async pattern => Object.keys(await dumpObjects(harness)).filter(id => pattern.test(id));
  let buttons = [];
  const offered = async () => {
    buttons = await idsOf(/\.camera\.fetchPicture$/);
    return buttons.length >= wanted;
  };
  if (!(await waitWindow("a button for every camera", 120000, offered, 500))) {
    throw new Error(`only ${buttons.length} of ${wanted} cameras have their button`);
  }
  for (const id of buttons) {
    await harness.states.setStateAsync(id, { val: true, ack: false, from: "system.adapter.admin.0" });
  }
  const pictured = async () => {
    const shown = await idsOf(/\.camera\.[^.]+PictureTime$/);
    return buttons.every(id => shown.some(time => time.startsWith(id.replace(/fetchPicture$/, ""))));
  };
  if (!(await waitWindow("a picture of every camera", 60000, pictured, 500))) {
    throw new Error("a camera brought no picture");
  }
}

const FIXTURE_DIR = path.join(__dirname, "fixtures", "inventory");

/** The adapter's answer that it is signed in already, in every language it speaks (it answers in the system language). */
const I18N_DIR = path.join(__dirname, "..", "admin", "i18n");
const ALREADY_SIGNED_IN = fs
  .readdirSync(I18N_DIR)
  .map(file => JSON.parse(fs.readFileSync(path.join(I18N_DIR, file), "utf8")).siAlreadySignedIn);

// What the account services answer in the app access — the same file the fixture hook reads.
const APP_SERVICES = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "app-services.json"), "utf8"));

const APPLIANCE_COUNT = fs.readdirSync(FIXTURE_DIR).filter(f => f.endsWith(".json")).length;

// Round 123: the smaller account the fixture hook lists in an installation the limit tests judge (INVENTORY_COUNTED) —
// the same file the hook reads.
const LIMIT_ACCOUNT_TYPES = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "limit-account.json"), "utf8"));

/**
 * The appliances this installation's account lists: the smaller account while the limit tests count it, every fixture
 * otherwise.
 */
function accountSize() {
  return inventory.counting ? LIMIT_ACCOUNT_TYPES.length : APPLIANCE_COUNT;
}

/**
 * The appliances that come online in this run: the account's, less the one the fixture hook lists as not connected
 * while the fleet suite "one device gone while the channel lives" sets INVENTORY_DROP_DEVICE. Counting the whole account
 * there left both waits in their deadline (Werkbank, round 132, measured 2026-10-20).
 */
function onlineTarget() {
  return accountSize() - (process.env.INVENTORY_DROP_DEVICE === "1" ? 1 : 0);
}

// The flag that makes the fixture hook list one more appliance, whose model is `info` (feedReservedNames). The adapter
// keeps it once set up, so the waits count at least every fixture appliance.
const RESERVED_FLAG = path.join(RESOURCE_DIR, "reserved-names");

/**
 * Wait for a STATE of the adapter, never for "the tree stopped growing": the per-appliance syncs are staggered, so a
 * quiet moment can mean "four appliances still only have their skeleton". The criterion is devicesOnline, not
 * devicesTotal: a start stamps every known appliance offline, and only THIS run's pass brings them online (devicesTotal is
 * written at start from the device objects already in the database). Since 1.20.0 the adapter spaces its requests 100 ms
 * apart (the API's 10/s) — against the instant fixture server that spacing IS the pass.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function waitForEveryAppliance(harness) {
  // the last count read, for the failure message
  let shown = 0;
  const everyOnline = async () => {
    const online = await harness.states.getStateAsync(`${NS}info.devicesOnline`);
    shown = online ? online.val : 0;
    return Boolean(online && online.val >= onlineTarget());
  };
  if (!(await waitWindow("every appliance online", 300000, everyOnline, 250))) {
    throw new Error(`only ${shown} of ${onlineTarget()} appliances came online in this run`);
  }
  // Every appliance is known; now let the per-appliance resources settle: the tree counts the same twice a second apart.
  // No cap of its own, as before — the suite's timeout bounds it.
  let previous = -1;
  const settled = async () => {
    const count = Object.keys(await dumpObjects(harness)).length;
    const same = count === previous;
    previous = count;
    return same;
  };
  await waitWindow("the appliance trees settle", Infinity, settled, 1000);
}

// The options that let an appliance's start be moved (START_DELAY_KEYS in src/lib/account-datapoints.ts).
const START_DELAY_KEYS = ["BSH.Common.Option.StartInRelative", "BSH.Common.Option.FinishInRelative"];

// The values that tell how long the selected program takes (noteForAccountServices there).
const DURATION_KEYS = ["BSH.Common.Option.RemainingProgramTime", "BSH.Common.Option.EstimatedTotalProgramTime"];

/**
 * What the app access still has to write. The appliance pass does not wait for the services of the account, so their
 * datapoints may come after `info.devicesOnline`: the events and the camera button of each appliance's own description,
 * the dryer's recommendation, the favourites saved in the app, and the recommended start (its timer runs out 2 s after
 * the last value that decides it). Each is named by what the adapter writes last there. Which ones come is read from the
 * fixtures and from what the appliance shows, never from a list of ids. Of the other calls the pass does not wait for,
 * the message center writes nothing: the fixture's is empty.
 *
 * A start on a tree of an earlier one finds them there and ends at once, rightly: the fixtures answer the same every
 * time, and the adapter writes only what changes.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 * @returns {Promise<string[]>} the datapoints still missing, empty once the work is done
 */
async function missingAccountWork(harness) {
  const { announcedEventKeys } = /** @type {typeof import("../src/lib/device-description.js")} */ (
    require("../build/lib/device-description.js")
  );
  const { OWN_SMART_START_KEY, favoriteSegment } = /** @type {typeof import("../src/lib/account-services.js")} */ (
    require("../build/lib/account-services.js")
  );
  const objects = await dumpObjects(harness);
  const states = new Set(await harness.states.getKeys(`${NS}*`));
  const missing = [];
  for (const [device, { type, native }] of Object.entries(objects)) {
    if (type !== "device") {
      continue;
    }
    const below = Object.entries(objects).filter(([id]) => id.startsWith(`${device}.`));
    const withKey = key => below.filter(([, o]) => o.native?.bshKey === key);
    for (const key of announcedEventKeys(APP_SERVICES.events[native.type] ?? [])) {
      if (!withKey(key).some(([id]) => states.has(id))) {
        missing.push(`${device}.events (${key})`);
      }
    }
    // A button carries no value, so the object has to do. It proves this start wrote it: an account with a camera is
    // started in the app access once, on an empty installation (the suite "every other value of its settings"); the
    // press suite starts it again on its own tree, with the smaller account, which has no camera (limit-account.json).
    if (APP_SERVICES.cameras[native.type] && !objects[`${device}.camera.fetchPicture`]) {
      missing.push(`${device}.camera.fetchPicture`);
    }
    for (const favorite of APP_SERVICES.favorites.filter(f => !f.haFavorite && f.type === native.type)) {
      // the name's value proves this start wrote it, the button comes after it
      const saved = `${device}.appFavorites.${favoriteSegment(favorite.favoriteId)}`;
      if (!states.has(`${saved}.name`) || !objects[`${saved}.start`]) {
        missing.push(saved);
      }
    }
    // the two recommendations are asked only for an appliance this start reached
    const reachable = await harness.states.getStateAsync(`${device}.info.reachable`);
    if (reachable?.val !== true) {
      continue;
    }
    const movable = START_DELAY_KEYS.some(key =>
      withKey(key).some(([id, o]) => id.startsWith(`${device}.options.`) && o.common.write === true),
    );
    // the adapter creates the recommended start only once the selected program names its duration (shown empty while no
    // program is under way, so the state counts, not its value)
    const timed = DURATION_KEYS.some(key => withKey(key).some(([id]) => states.has(id)));
    const wanted = [
      ...(native.type === "Dryer" ? ["dryRecommendation"] : []),
      ...(movable && timed && withKey(OWN_SMART_START_KEY).length === 0 ? ["recommendedStart"] : []),
    ];
    missing.push(...wanted.map(id => `${device}.programs.${id}`).filter(id => !states.has(id)));
  }
  return missing;
}

/**
 * Adapter-specific: wait until the adapter has really DONE its work on top of the SEEDED tree.
 * Suite 2 only — suite 1 needs nothing beyond feedFixtures. Name it after the adapter's own cycle
 * (parcelapp: `waitForCompletedPoll`); what matters is the criterion, not the name.
 *
 * Suite 2 seeds the previous release's OBJECTS before the start, so a wait that looks for objects
 * — which is exactly what feedFixtures does in suite 1 — is satisfied on its first look, and the
 * assertions run before the adapter has written anything. Suite 1 has the same blind spot wherever
 * ALL objects come from `instanceObjects`: js-controller creates them before `ready` fires, so an
 * object wait proves nothing about the adapter; there suite 1 also waits for a value the adapter
 * itself writes (for example `info.connection`, acknowledged). Measured public-holidays 2026-09-25:
 * with the ready handler never registered, suite 1 stayed green on the object wait alone. Measured parcelapp
 * 2026-09-07 (its first upgrade run): the assertion fired 13 ms after `onReady`, and the adapter's
 * only poll attempt hit the fixture server AFTER `after()` had already closed it. The suite then
 * reported "desc still undefined" for the three datapoints whose description was new — which reads
 * exactly like an adapter that fails to reach existing objects, while in truth nothing had run yet.
 * A catalog adapter, whose feedFixtures is `void harness`, has NO wait here at all.
 *
 * The seed uses `setObjectAsync` — objects only, never a VALUE. State values are therefore the one
 * signal it cannot fake.
 *
 * ⚠️ Cover EVERY object area the suites check, and wait there for the value the cycle writes LAST.
 * The wait ends as soon as every id below has a state; whatever the cycle writes after the last waited
 * id is checked unwaited. Measured on parcelapp 2026-09-25 (CI run 36123917452): the wait watched
 * `.carrier` (written early, per package), `updateSummary` wrote the three `summary.*` values a few
 * milliseconds after the check, and the suite reported "desc still …" only there — green locally,
 * red in CI. A value counts as written once its state exists (`""` included where the adapter really
 * writes it — the seed never writes values).
 *
 * ⚠️ Pick ids the adapter writes UNCONDITIONALLY on every cycle. A value behind a condition hangs
 * the wait until the deadline: parcelapp's `lastUpdated` writes only when the tracking data really
 * changed, and `info.connection` is no substitute either — it flips right after the API call and
 * before the per-device states are written.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
const waitForAdapterWork = workWaitOf(async function (harness) {
  // homeconnect: `info.devicesOnline` is flushed once at the end of the whole appliance pass (the start stamps every
  // appliance offline first) — the last value the pass writes, and in the developer access the last of the start: only
  // the state subscription follows, which writes nothing. In the app access the services of the account still write after
  // it (missingAccountWork). `info.connection` turns true once signed in and the event stream is up, which opens right
  // after the appliance list, before the appliances are read (decision 32, krobi 2026-11-05 18:50 „Strom zuerst“), so it
  // is no end marker on its own. The fixture stream sends one keep-alive and nothing else, so no event writes later.
  // the last values read, for the failure message
  let shownOnline = 0;
  let shownConnection = "unset";
  const chainDone = async () => {
    const online = await harness.states.getStateAsync(`${NS}info.devicesOnline`);
    const connection = await harness.states.getStateAsync(`${NS}info.connection`);
    shownOnline = online ? online.val : 0;
    shownConnection = connection ? connection.val : "unset";
    return Boolean(online && online.val >= onlineTarget() && connection && connection.val === true);
  };
  if (!(await waitWindow("a completed start chain", 300000, chainDone, 250))) {
    throw new Error(
      `no completed start chain — ${shownOnline} of ${onlineTarget()} appliances online, ` +
        `connection ${shownConnection}`,
    );
  }
  const instance = await harness.objects.getObjectAsync(`system.adapter.${ADAPTER}.0`);
  if (instance?.native?.accessMode !== "app") {
    return;
  }
  // the last look, for the failure message
  let missing = [];
  const accountDone = async () => {
    missing = await missingAccountWork(harness);
    return missing.length === 0;
  };
  if (!(await waitWindow("the services of the account answered", 300000, accountDone, 250))) {
    throw new Error(`the services of the account left ${missing.length} datapoint(s) out: ${missing.join(", ")}`);
  }
});

/**
 * Adapter-specific config the fixtures need. The values only ever reach the fake endpoint; the Client ID has the
 * portal's form (64 hexadecimal characters) — any other form draws a warning.
 */
const FIXTURE_NATIVE = {
  clientID: "F1C7F1C7F1C7F1C7F1C7F1C7F1C7F1C7F1C7F1C7F1C7F1C7F1C7F1C7F1C7F1C7",
  clientSecret: "fixture-client-secret",
};

/**
 * Round 113 (krobi 2026-10-14 11:28, every copy improvised its own hook names before): adapter-specific — the `--require`
 * hooks that route the adapter to its fixtures inside its own process (a host, a device address or `fetch` sent to the
 * fixture; a DNS answer), each `path.join(__dirname, "<file>")`. adapterEnv puts them into EVERY start; no suite names
 * a hook of its own. Empty where the adapter reaches its fixtures through its settings alone.
 */
const FIXTURE_HOOKS = [path.join(__dirname, "inventory-fetch-hook.cjs")];

/**
 * Round 123 (homeconnect 2026-10-15: the fetch hook widened the request budget in every start, so the limit suites judged
 * a limiter that was switched off): adapter-specific — the `--require` hooks that change only the adapter's own pace (a
 * budget widened so a thousand fixture calls take seconds, not twenty minutes), each `path.join(__dirname, "<file>")`.
 * adapterEnv drops them from the installations the limit tests judge (countThisInstallation); the limit tests then judge
 * only those. B02 holds a fixture hook that sets an environment variable `src/` reads: it belongs here.
 */
const PACING_HOOKS = [path.join(__dirname, "inventory-pacing-hook.cjs")];

/**
 * Round 113: adapter-specific — the instance's native for one start: FIXTURE_NATIVE, or what this run computes (fixture
 * servers on ports chosen now, a device table built from them), plus what a suite asks for in `extra` (the chosen
 * address, an adapter's own knob). Every suite sets its native through this, nothing else.
 *
 * @param {Record<string, unknown>} [extra] what this suite sets on top
 * @returns {Promise<Record<string, unknown>>} the native for resetInstanceNative
 */
async function fixtureNative(extra = {}) {
  return { ...FIXTURE_NATIVE, ...extra };
}

/**
 * Round 66 (reported by dl-manager): every datapoint of the previous release this release moves under a new id —
 * previous full id → current full id (adapter-specific like FIXTURE_NATIVE, may be computed). The recording is the
 * user's and goes on with the moved datapoint (krobi 2026-09-02); the upgrade suite checks that it arrived there.
 */
// homeconnect: derived from the previous release's inventory with the adapter's own layout rules, so no id list is kept
// by hand — a run value under `options` (before decision 49) goes to its channel by `runValueChannel` + `layoutChannel`
// (`run`, `counters`; krobi 2026-10-16), a total or run value under `status` the same way, each door boolean to its own
// datapoint in `doors` (`doorOpen` → `door`, `doorLocked` → `doorLocked`, `door<Compartment>Open` → `<compartment>`), and
// the last run into the history (`lastRun.<x>` → `history.latest.<x>`, krobi 2026-10-20) — except where the history
// already had that datapoint (program, duration of a laundry appliance): there the old one goes and hands nothing on.
const MOVES = previousMoves(process.env.INVENTORY_PREVIOUS);

/**
 * homeconnect's moves from the previous release's inventory (see MOVES).
 *
 * @param {string | undefined} previousFile the previous release's inventory
 * @returns {Record<string, string>} previous full id → current full id
 */
function previousMoves(previousFile) {
  if (!previousFile || !fs.existsSync(previousFile)) {
    return {};
  }
  const { runValueChannel } = /** @type {typeof import("../src/lib/run-values.js")} */ (
    require("../build/lib/run-values.js")
  );
  const { layoutChannel } = /** @type {typeof import("../src/lib/tree-layout.js")} */ (
    require("../build/lib/tree-layout.js")
  );
  const previous = JSON.parse(fs.readFileSync(previousFile, "utf8"));
  /** @type {Record<string, string>} */
  const moves = {};
  for (const [id, obj] of Object.entries(previous)) {
    const parts = id.split(".");
    if (obj.type !== "state" || parts.length !== 5) {
      continue;
    }
    const [, , device, channel, leaf] = parts;
    const at = (to, toLeaf = leaf) => `${parts[0]}.${parts[1]}.${device}.${to}.${toLeaf}`;
    const key = obj.native && typeof obj.native.bshKey === "string" ? obj.native.bshKey : undefined;
    const runChannel = channel === "options" && key ? runValueChannel(key) : undefined;
    let to;
    if (channel === "lastRun") {
      to = at("history.latest");
      if (to in previous) {
        continue;
      }
    } else if (channel === "status" && /^door(Open|Locked)$/.test(leaf)) {
      to = at("doors", leaf === "doorOpen" ? "door" : "doorLocked");
    } else if (channel === "status" && /^door[A-Z]\w*Open$/.test(leaf)) {
      const compartment = leaf.slice(4, -4);
      to = at("doors", compartment.charAt(0).toLowerCase() + compartment.slice(1));
    } else if (runChannel) {
      to = at(layoutChannel(runChannel, leaf));
    } else if (channel === "status") {
      to = at(layoutChannel("status", leaf));
    }
    if (to && to !== id) {
      moves[id] = to;
    }
  }
  return moves;
}

/**
 * Round 87: adapter-specific like FIXTURE_NATIVE — the states that show an outage of EVERY counterpart, each with the
 * value it takes then (ids without the namespace, e.g. `{ "info.connection": false }` plus each device's reachability).
 * The return is shown once each has its value from before the cut again. Keep the fixture's cycles short through
 * FIXTURE_NATIVE: the outage holds for several of them. Round 96: these are the ONLY states whose value may change while
 * the counterpart is gone — every state that shows the outage belongs here (each device's reachability, a rollup such as
 * `devicesOnline`, a cloud flag); every other value stays as it was.
 */
/** @type {Record<string, unknown>} */
const OUTAGE_SHOWN = { "info.connection": false };

/**
 * Round 104: adapter-specific like FIXTURE_NATIVE — for an adapter with a diagnostics report, every value the fixtures
 * give that is the user's own and must never stand in a report in plain text: the names a user gives (DB-05, krobi
 * 2026-10-06 15:20: replace the input names a user sets, 17:21: the newer decision holds), account names, tokens and
 * serial numbers (DB-04, krobi 2026-09-22 19:42: the report keeps the privacy it promises). Each value stands in a fixture
 * file under test/ (B02 checks it), so the list cannot name something the run never sees.
 */
// homeconnect: the head of every fixture haId (SIEMENS-HCFIX<type>-0001 — the serial a real haId carries), the head of
// every appliance name the user gave in the app ("Fixture <type>"), and the account's tokens and sign-in code.
const REPORT_PERSONAL = [
  "SIEMENS-HCFIX",
  "Fixture ",
  "FIXTURE-ACCESS-TOKEN",
  "FIXTURE-REFRESH-TOKEN",
  "FIXTURE-DEVICE-CODE",
];

/**
 * Round 104: adapter-specific like FIXTURE_NATIVE — the writable states (ids below the namespace) that are the adapter's
 * own setting and never go to a counterpart, so `ack: true` right away is right for them. Every other writable state
 * stays unconfirmed while no counterpart answers (krobi 2026-10-07 15:54: never `ack: true` unless the device confirmed).
 * B02 checks each id is a writable state of the inventory.
 */
const LOCAL_STATES = [];

/**
 * Round 107 (krobi 2026-10-08 09:31, an exception to the fleet rule for one adapter: "in this particular case a small
 * exception"): adapter-specific like LOCAL_STATES — the writable states (ids below the namespace, `*` for one
 * segment) whose protocol has no answer from the device at all, so a command that went out without waiting for an answer
 * may be confirmed. Only what krobi granted: B02 checks every pattern against `commandConfirmation.sendOnly.states` in the
 * adapter's decision register (gate A14) and that it matches a writable state of the inventory; without that grant the
 * list stays empty.
 */
const SEND_CONFIRMED = [];

/**
 * Round 87 (krobi 2026-10-03 00:04: "KEIN adapter jemals darf info schreiben"): adapter-specific like feedFixtures —
 * make the adapter meet a device, account or entry whose name is `info`, and wherever the adapter builds an id from
 * something a device or service reports (a model, a type, a host), one that reports `info` there; the same way
 * feedFixtures feeds, and wait until the adapter has handled it. The suite "a name that is the adapter's own" then
 * checks that `info` and everything below it are still the adapter's own objects. Required wherever the manifest declares
 * an `info` object.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function feedReservedNames(harness) {
  // homeconnect builds an appliance's id from its model (vib) and the last characters of its haId. An appliance whose
  // model is `info` and whose haId carries no letter or digit would get exactly `info` without the adapter's guard. The
  // flag makes the fixture hook list it and send its PAIRED event on the open stream — the adapter reads the list again,
  // as for any newly paired appliance.
  fs.writeFileSync(RESERVED_FLAG, "");
  try {
    // the last values read, for the failure message
    let shownDevices = 0;
    let shownOnline;
    const setUp = async () => {
      const devices = Object.values(await dumpObjects(harness)).filter(
        o => o.type === "device" && o.native?.haId === "--",
      );
      const online = await harness.states.getStateAsync(`${NS}info.devicesOnline`);
      shownDevices = devices.length;
      shownOnline = online?.val;
      return devices.length === 1 && online?.val === APPLIANCE_COUNT + 1;
    };
    if (!(await waitWindow("the appliance named info set up", 120000, setUp, 250))) {
      throw new Error(
        `the appliance named info was not set up (${shownDevices} device object(s), ${shownOnline} online)`,
      );
    }
  } finally {
    fs.rmSync(RESERVED_FLAG, { force: true });
  }
}

/**
 * Round 67 (reported by dl-manager): adapter-specific like feedFixtures. The previous release's dump carries
 * ENCRYPTED_MARKER wherever the adapter stored a secret encrypted with its installation's secret — no other controller
 * can read that cipher. Put a working secret back into every such seeded object, the fixture's value in the form the
 * adapter stores it (encrypted like the adapter does, e.g. with encryptPassword), so the upgrade starts on objects the
 * adapter can use. Empty where the dump masks nothing.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function restoreMaskedSecrets(harness) {}

/**
 * Round 75 (reported by dl-manager): adapter-specific like feedFixtures. The previous release's dump carries objects
 * only; what that release kept in the instance data folder (utils.getAbsoluteInstanceDataDir — a store file, a cache,
 * a credential file) is not in it, and clearInstanceData has just emptied the folder. Write here what the previous
 * release left there for the fixture setup, in its format, into the instance data folder under the harness test
 * directory (the same folder clearInstanceData empties), so the upgrade starts where a real installation stands.
 * Empty only where the adapter declares no common.dataFolder (it writes nothing there); with the declaration B02
 * requires a body.
 * homeconnect: 2.0.0-alpha.0 keeps one file there, `request-times.json` — `takeOverRequestBudget` names it
 * (`git show v2.0.0-alpha.0:src/main.ts`, the one `getAbsoluteInstanceDataDir` of that tag), and `onUnload` writes it
 * through `handOverRequestBudget` → `writeSentTimes` (`src/lib/request-budget.ts` of the tag), which keeps only the send
 * times within the minute before the stop: unindented `{"sentAt":[<epoch ms>, …]}`. No other file of that tag writes
 * into the data folder. An update stops the old process and starts the new one, so the file holds the last requests of
 * the stopped process — a few seconds old here, so they still fall inside the minute the old reader counted and every
 * longer window the adapter declares — in the old form exactly.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 * @param {object} previous the previous release's dump
 */
async function seedInstanceData(harness, previous) {
  const dataDir = path.join(internals(harness).testDir, "iobroker-data", `${ADAPTER}.0`);
  fs.mkdirSync(dataDir, { recursive: true });
  const now = Date.now();
  const sentAt = [5000, 4000, 3000, 2000, 1000].map(ago => now - ago);
  fs.writeFileSync(path.join(dataDir, "request-times.json"), JSON.stringify({ sentAt }));
}

/**
 * Round 171 (reported by yamaha): adapter-specific like feedFixtures. Since round 170 a configured installation holds
 * its devices as own objects, not in the instance native (CLAUDE_PATTERNS.md § native „Wohin“) — the fixture native
 * alone starts an adapter without devices, or on the migration path of an older release. Write here the objects the
 * fixture setup holds before its first start (the device objects in the form this release stores them, e.g. with
 * harness.objects.setObjectAsync), so every fresh suite starts where a configured installation stands. Called right
 * after resetInstanceNative before every fresh start — never in the upgrade suite (seedPrevious lays its state) and
 * never on a running installation. Empty where the adapter's configuration is its native.
 * homeconnect: the configuration is the instance native (the Client ID, FIXTURE_NATIVE); the appliances come from the
 * account at run time (the fixture hook's appliance list), so a fresh installation holds no object of its own before its
 * first start.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function seedInstanceObjects(harness) {}

/**
 * Adapter-specific: every object id the fixtures produce (parcelapp derives them from its fixture packages).
 *
 * @returns {string[]} the ids
 */
function expectedObjectIds() {
  return [];
}

inventory({
  ENCRYPTED_NATIVE,
  FIXTURE_HOOKS,
  FIXTURE_NATIVE,
  LOCAL_STATES,
  MOVES,
  OUTAGE_SHOWN,
  PACING_HOOKS,
  REPORT_PERSONAL,
  SEND_CONFIRMED,
  expectedObjectIds,
  feedFixtures,
  feedReservedNames,
  fixtureNative,
  previousNative,
  restoreMaskedSecrets,
  seedInstanceData,
  seedInstanceObjects,
  waitForAdapterWork,
});
