"use strict";
// Fleet master test/fleet-suites.js (round 124, krobi 2026-10-15 22:23) — byte-identical in every adapter, synced by the
// release mode like eslint.config.mjs; never edit the copy. test/inventory.js calls it once inside defineAdditionalTests:
//   require("./fleet-suites.js")(suite, { ADAPTER_DIR, ADAPTER, NS, ... });
// with the helpers of its own copy — this file copies none of them. What only the adapter knows (its connection test,
// its group switches in the admin, whether its fixture can reject a login or rename a device) stands in
// fleet.json `suites`; a missing declaration is a finding, `{ "none": "<reason>" }` a declared "no".
//
// Suites (plan specs/2026-10-15-runde-124-plan.html, P5):
//   "a quiet run and a clean stop"      D7 nothing above debug once the start is done · D10 an unknown message gets an
//                                       error · D9 a button falls back to false, confirmed — a press the adapter drops
//                                       itself stays unconfirmed (GV-13), proven by a press alone that reaches nothing;
//                                       a button whose press deletes its own object is carried out (round 174) ·
//                                       D4 the stop leaves every
//                                       marker offline, every reason text `Unknown`, the sums at 0/false
//   (R204-73)                          an adapter whose `common.mode` ends its own run (endsItsRun) has no quiet window: the
//                                       suite waits for that end, and an adapter still there is the finding of D4
//   (in the same start)                D3 the connection test answers `result` while the counterpart is there and `error` while it
//                                       is cut — a test that answers from memory says `result` both times; a throttled
//                                       test declares its spacing (`spacingMs`), the suite waits it between the two
//   "answers in the system language"    D14 the same cut test in the second system language answers in other words
//   "a group switch reports its balance" D12 a group switch in the admin settings (krobi 2026-10-16: not a datapoint)
//                                       flipped: one balance line when datapoints came or went, none when nothing changed
//   "a renamed device keeps its name"   D22 the fixture renames a device between two starts; the name follows
//   "a rejected login shows no connection" D11 (krobi 2026-10-16 07:38: no connection, then offline) after a rejected
//                                       login info.connection is true only while data still arrives
//   "wrong settings end the start"      (round 177, the start-failure standard, krobi 2026-11-11 23:32) a start with the
//                                       settings the adapter refuses (fleet.json suites.invalidSettings) ends with one
//                                       error line, a notification of the category userActionRequired and exit code 11
//   "a stop during the start"           (round 177) a stop the moment the adapter emits ready leaves no error line and
//                                       no exit code 6 — a stop is no start failure
//   "a data folder it cannot use"       (round 177, adapters with common.dataFolder) the instance's data folder with mode
//                                       000: the start ends with one error line and exit code 6, or the adapter runs on
//                                       without an error line — it never ran on after it failed there
//   "a counterpart that answers wrong or refuses" D6 a 500 and an empty 200 · C26b drifted JSON (an HTTP answer, and
//                                       since round 177 a message over UDP, a WebSocket or MQTT): the adapter runs on,
//                                       deletes no object and empties no value the clean start had (round 148) beyond
//                                       what the same restart with right answers empties (round 163),
//                                       each met by a restart that plays the fixtures of the clean start again, so
//                                       a request that follows an incoming one is met too (round 174; network hook,
//                                       section 7 `fault`: the first answer to each request wrong, the repeat right),
//                                       red as well when the wrong answers reached no request past the first one of a
//                                       clean start · D21 after a 429 with retry-after 97 no call to that host before
//                                       it ran out · D21 under a series of errors (a 500 to every answer) the calls
//                                       to a host get fewer from minute to minute
//   "one device gone while the channel lives" D6 one device stays in the account's list and stops answering: only
//                                       that one goes unreachable (a marker already down before counts not; counted by
//                                       device, a device may carry several markers)
//   "every call to a hung counterpart ends" D21 a start with every counterpart hung, held until each call of its first
//                                       window ended or outlived the deadline: every call that hung — there and in the
//                                       hang suites of the template — ended within the deadline while its process lived
//   "every writable datapoint reaches the adapter" D10 every writable state of the inventory reached the adapter's
//                                       stateChange (resource probe): with the template's suite "a command nobody
//                                       answers stays unconfirmed" in the run its commands, read over the whole run (no
//                                       start); without it (round 173) a start of its own and one write to every
//                                       writable datapoint, read from that start on
//   "every limit holds when it is pressed" (round 171) every window of every counterpart in src/lib/api-limits.json
//                                       once more with a lowered maximum (press-hook.js: half the most calls one lane
//                                       held in the calibration, round 172 — the same play with the declared table),
//                                       one counted installation per window of a counterpart; the play: a start, one
//                                       command to every writable datapoint, the counterparts gone and back, a restart
//                                       like the host's: no lane above the lowered maximum, one lane at it, every
//                                       process loaded the declaration
//   "every device manager dialog runs to its end" D23 (round 187, adapters with
//                                       common.supportedMessages.deviceManager) every message the admin's device manager
//                                       sends — the instance, the devices, the details, every control and every action
//                                       with each dialog answered as the user does, DIALOG_SECRET in every password
//                                       field — gets its answer, and every dialog ends; what its log lines carry S8 judges
//   "the whole run"                  (no start, round 157) D4 nothing is written after the unload callback in any stop
//                                       of the run (resource probe) · D17 no datagram to 255.255.255.255, and every own
//                                       address it names to others is the chosen one (network hook, section 8) · round
//                                       171: no lane of any installation above a declared limit, any window, sliding ·
//                                       round 174 (the standard for secrets): no field named like a secret in clear
//                                       text in a file of the instance's data folder and none at all in its ioBroker
//                                       file storage (read when each suite ends) · no log line of the adapter, at any
//                                       level, carries the clear text of a secret (resource probe; one line says
//                                       what the log watch could follow)
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert");
const { isDeepStrictEqual } = require("node:util");
// round 172 (R172-21): which counterpart a call belongs to — one reading, shared with test/network-hook.js
const { privateHost, fits } = require("./counterparts.js");
// round 187 (R187-15): what the device manager play types into a password field — the resource probe knows it as a secret
const { DIALOG_SECRET } = require("./resource-probe.js");

// D7: how long the run stays watched after its start is done — several cycles of every fleet poll.
const QUIET_WINDOW_MS = 60000;
// D9: how long a pressed button may take to fall back.
const PRESS_WINDOW_MS = 15000;
// D9 (round 142, yamaha 2026-10-22): a button still unconfirmed after the window is pressed alone, one window at a time,
// up to PRESS_TRIES times. The window outlasts the longest path from a press to its first call measured (yamaha: 100 ms
// line spacing plus one queued line, 200 ms), the tries outlast the background calls of the fixtures (yamaha: about one
// every 3.5 s across eight devices — a 1 s window is quiet three times in four).
const PRESS_ALONE_MS = 1000;
const PRESS_TRIES = 8;
// D10/D3/D14: how long a message may take to be answered.
const ANSWER_MS = 30000;
const STOP_MS = 30000;
// D12 (krobi 2026-08-26): the one balance line of a group switch.
const BALANCE_RE = /Object tree updated: created \d+ datapoint\(s\), removed \d+ datapoint\(s\)/;
// D4: what a stopped adapter shows on each marker role.
const STOPPED = {
  "indicator.connected": false,
  "indicator.reachable": false,
  "indicator.alive": false,
  "indicator.maintenance.unreach": true,
};
const REASON_LEAF = /^(error|reason)$/i;
const SUM_ONLINE = /^info\.[a-z][A-Za-z0-9]*Online$/;
const SUM_ALL = /^info\.[a-z][A-Za-z0-9]*AllOnline$/;
// Switches the fixture hooks of an adapter honour (fleet.json suites.rename / rejectLogin).
const RENAME_SWITCH = "INVENTORY_RENAME";
const REJECT_LOGIN_SWITCH = "INVENTORY_REJECT_LOGIN";
const DROP_DEVICE_SWITCH = "INVENTORY_DROP_DEVICE";
const KEYS = ["connectionTest", "groupSwitches", "rename", "rejectLogin", "dropDevice", "invalidSettings"];
// Round 177 (the start-failure standard, krobi 2026-11-11 23:32): how long a start that is to fail may take to end —
// src/lib/start-failure.ts ends it right after the cleanup — and the category a settings error is notified under.
const START_FAIL_MS = 60000;
const SETTINGS_CATEGORY = "userActionRequired";
// D6 (one device gone): how long the suite holds the dropped device — several cycles of every fleet poll (round 157: the
// wrong answers hold by FAULT_IDLE_MS/FAULT_CAP_MS below, the comment named that suite).
const FAULT_HOLD_MS = 60000;
// D6/C26b (round 124, red-proof run 2026-10-16): a wrong answer lasts until every request of a clean start met one, or
// no new request met one for longer than a 60 s backoff, at most three minutes.
const FAULT_IDLE_MS = 70000;
const FAULT_CAP_MS = 180000;
const BACKOFF_WINDOW_MS = 120000;
const SETTLE_MS = 10000;
const START_MS = 60000;
// Round 157 (fleet-suite audit): the first start of a suite had no limit of its own — only the mocha timeout (up to 33 min
// in the wrong-answers suite) ended a start that hung, with a message that named nothing. Twice START_MS: a full first start
// measured about 30 s on the CI runner.
const FIRST_START_MS = 2 * START_MS;
// D21: how long the start with every counterpart hung outlives the deadline — the pulse of the network hook beats every 2 s
const HANG_SLACK_MS = 15000;
// D21: the retry-after the network hook sends with every 429 (section 7), and the slack around its first answer. Round
// 171 (limits audit #26): 97 s, not 60 — an adapter that waits a fixed minute after any 429 never read the header and was
// green with 60; 97 is no fallback anyone picks and still ends inside BACKOFF_WINDOW_MS.
const RETRY_AFTER_MS = 97000;
const RETRY_GRACE_MS = 2000;
// D21 (plan line: "the calls per window decrease — backoff"): four windows of a minute under a 500 to every answer; the
// first holds the start, the second against the fourth is the verdict.
const ERROR_WINDOW_MS = 60000;
const ERROR_WINDOWS = 4;
const EMPTY = new Set([null, ""]);

/**
 * fleet.json `suites` of the adapter, every key checked for its form; a missing key throws in the suite that needs it.
 *
 * @param {string} adapterDir the adapter root
 */
function readDeclarations(adapterDir) {
  const file = path.join(adapterDir, "fleet.json");
  const all = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  const suites = all.suites ?? {};
  return key => {
    assert.ok(KEYS.includes(key), `unknown suites key ${key}`);
    assert.ok(key in suites, `fleet.json suites.${key} is missing — declare it or give { "none": "<reason>" }`);
    const value = suites[key];
    if (value && typeof value === "object" && !Array.isArray(value) && "none" in value) {
      assert.ok(
        typeof value.none === "string" && value.none.trim().length >= 15,
        `fleet.json suites.${key}.none needs a reason of at least 15 characters`,
      );
      return null;
    }
    return value;
  };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Round 165 (krobi 2026-10-31 01:33 and 02:10: why D06 is always the slowest part, and that no run could be debugged):
// every suite, test, start, restart, stop and wait for the adapter's work as one JSON line in
// $KROBI_RUN_DIR/d06-events.jsonl — the run of werkbank-run.py sets the folder; without it (the CI) nothing is written,
// and a line that cannot be written changes no verdict. Each line names the adapter (npm's package name): a lab copy's
// run folder has no state that would.
const EVENTS = process.env.KROBI_RUN_DIR ? path.join(process.env.KROBI_RUN_DIR, "d06-events.jsonl") : null;
// Round 165 (krobi 2026-11-01 16:17: every check has a key over exactly its inputs, nothing runs twice): D06 per suite.
// pre-release.py names the suites whose key moved (KROBI_D06_ONLY, a JSON list of titles — every other suite is not
// registered), the files the run writes as its output (KROBI_D06_WATCH) and a file for one line per suite
// (KROBI_D06_RESULTS): its tests and hooks, what it left for the next suite, what it read of an earlier one, the output
// files before and after it and which of them it read and wrote (a later suite reads test/objects.inventory.json, which
// the first one writes). Without them (the CI) every suite runs, nothing is measured and nothing is written.
const ONLY = process.env.KROBI_D06_ONLY ? new Set(JSON.parse(process.env.KROBI_D06_ONLY)) : null;
const RESULTS = process.env.KROBI_D06_RESULTS || null;
const WATCH = process.env.KROBI_D06_WATCH ? JSON.parse(process.env.KROBI_D06_WATCH) : [];
// What the template's suiteState held where a suite left out would have ended (KROBI_D06_CARRY): `before` per title — the
// state the suite after a left-out one starts from in the whole run —, `end` the state the root hooks judge with when the
// last suites were left out. restoreState of the contract sets it; the suite's line says what it started from.
const CARRY = process.env.KROBI_D06_CARRY ? JSON.parse(process.env.KROBI_D06_CARRY) : { before: {}, end: null };
// fs as it is before the measurement below wraps it — the measurement reads through these
const FS = {
  readdirSync: fs.readdirSync,
  readFileSync: fs.readFileSync,
  statSync: fs.statSync,
  existsSync: fs.existsSync,
  appendFileSync: fs.appendFileSync,
};
// The state of the run between two suites. `suite`, `start`, `reads`, `cleared`, `read` and `wrote` belong to the suite
// running: its title, its start, what it read of an earlier suite, whether it removed the instance data before its
// adapter started, the output files it read and wrote. `first` is the world before the first suite and `firstStart` that
// suite's start; `pending` is the suite whose line waits until its harness has stopped; `contract` is the template's
// (withProtocol), `testDir` and `adapter` the harness's.
/**
 * @typedef {object} RunState
 * @property {string} suite
 * @property {number} start
 * @property {string[]} reads
 * @property {boolean} cleared
 * @property {string[]} read
 * @property {string[]} wrote
 * @property {number} starts
 * @property {ReturnType<typeof world> | null} first
 * @property {number} firstStart
 * @property {{ title: string, node: Mocha.Suite | undefined, at: number, before: Record<string, string>, start: string,
 *   carried: boolean } | null} pending
 * @property {boolean} span
 * @property {{ RESOURCE_DIR: string, suiteState?: () => unknown, restoreState?: (state: any) => void } | null} contract
 * @property {string} testDir
 * @property {string} adapter
 */
/** @type {RunState} */
const run = {
  suite: "",
  start: 0,
  reads: [],
  cleared: false,
  read: [],
  wrote: [],
  starts: 0,
  first: null,
  firstStart: 0,
  pending: null,
  span: false,
  contract: null,
  testDir: "",
  adapter: "",
};
function result(line) {
  if (!RESULTS) {
    return;
  }
  try {
    fs.appendFileSync(RESULTS, `${JSON.stringify(line)}\n`);
  } catch {
    // a lost line never changes a verdict — pre-release.py runs D06 whole without it
  }
}
/** The master's own state between two suites — each suite must leave it as the first one found it. */
function masterState() {
  return {
    suite: run.suite,
    start: run.start,
    reads: run.reads,
    cleared: run.cleared,
    read: run.read,
    wrote: run.wrote,
    starts: run.starts,
    pending: run.pending !== null,
    titles: protocolledTitles.size,
  };
}
/** A value as stable text: a Set and a Map by their entries, an object by its sorted keys, a function by its name. */
function stateText(value) {
  const open = new Set();
  const walk = v => {
    if (typeof v === "function") {
      return `<function ${v.name}>`;
    }
    if (typeof v === "bigint" || typeof v === "symbol") {
      return String(v);
    }
    if (v === undefined) {
      return "<undefined>";
    }
    if (!v || typeof v !== "object") {
      return v;
    }
    if (open.has(v)) {
      return "<cycle>";
    }
    open.add(v);
    try {
      if (v instanceof Set) {
        return { "<Set>": [...v].map(walk) };
      }
      if (v instanceof Map) {
        return { "<Map>": [...v].map(([k, x]) => [walk(k), walk(x)]) };
      }
      if (Array.isArray(v)) {
        return v.map(walk);
      }
      return Object.fromEntries(
        Object.keys(v)
          .sort()
          .map(k => [k, walk(v[k])]),
      );
    } finally {
      open.delete(v);
    }
  };
  return JSON.stringify(walk(value));
}
const sha256 = data => require("node:crypto").createHash("sha256").update(data).digest("hex");
/**
 * Each file below `dir` (path relative to it → its sha256), the names `skip` returns true for left out.
 *
 * @param {string} dir the folder
 * @param {(name: string) => boolean} [skip] the paths (relative, with `/`) to leave out
 * @returns {Record<string, string>} path → sha256
 */
function filesOf(dir, skip = () => false) {
  /** @type {Record<string, string>} */
  const out = {};
  const walk = (at, rel) => {
    let entries = [];
    try {
      entries = FS.readdirSync(at, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const name = rel ? `${rel}/${e.name}` : e.name;
      if (skip(name)) {
        continue;
      }
      if (e.isDirectory()) {
        walk(path.join(at, e.name), name);
      } else {
        try {
          out[name] = sha256(FS.readFileSync(path.join(at, e.name)));
        } catch {
          out[name] = "<unreadable>";
        }
      }
    }
  };
  walk(dir, "");
  return out;
}
// what @iobroker/testing resets before each suite (the two databases it restores, the folder it empties, the databases'
// own backups) and the instance data, whose reader the start measures (startsFromEarlier)
const CONTROLLER_RESET = /^(?:(?:objects|states)\.jsonl.*|sqlite|backup-objects)(?:\/|$)/;
/** The template's suiteState as stable text (plain values: restoreState gets them back through JSON). */
function suiteStateText() {
  try {
    return stateText(run.contract?.suiteState?.() ?? null);
  } catch (err) {
    return JSON.stringify(`<suiteState unreadable: ${err instanceof Error ? err.message : err}>`);
  }
}
/**
 * Sets the template's suiteState to `text` (KROBI_D06_CARRY) — false when the contract has no restoreState or it throws.
 *
 * @param {string} text the state as suiteStateText wrote it
 */
function restoreSuiteState(text) {
  try {
    run.contract?.restoreState?.(JSON.parse(text));
    return typeof run.contract?.restoreState === "function";
  } catch {
    return false;
  }
}
/**
 * The state one suite can leave for the next: the environment, the flags of RESOURCE_DIR (its files that are no record
 * `<pid|time>.<kind>`), the controller's data folder past what @iobroker/testing resets, both state functions.
 */
function world() {
  const dir = run.contract?.RESOURCE_DIR;
  const flags = dir ? filesOf(dir, name => /^\d+\./.test(name)) : {};
  const suiteState = suiteStateText();
  const controller = run.testDir
    ? filesOf(
        path.join(run.testDir, "iobroker-data"),
        name => CONTROLLER_RESET.test(name) || name === `${run.adapter}.0`,
      )
    : {};
  return { env: { ...process.env }, flags, controller, suiteState, masterState: stateText(masterState()) };
}
/**
 * What `now` holds that `first` did not, by name: environment variables, flags, controller files, the master's state. The
 * template's suiteState is no such leftover: each line says what its suite started from and ended with (`start`,
 * `state`), and a suite after one left out starts from what that one ended with (KROBI_D06_CARRY).
 */
function leftBehind(first, now) {
  const left = [];
  const differ = (what, a, b) => {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (a[k] !== b[k]) {
        left.push(`${what} ${k}`);
      }
    }
  };
  differ("env", first.env, now.env);
  differ("flag", first.flags, now.flags);
  differ("controller", first.controller, now.controller);
  if (now.masterState !== first.masterState) {
    left.push("masterState");
  }
  return left;
}
/**
 * Each file the run writes as its output (KROBI_D06_WATCH) → its sha256, a missing one as such.
 *
 * @returns {Record<string, string>} path → sha256 or "<absent>"
 */
function outputState() {
  return Object.fromEntries(
    WATCH.map(file => {
      try {
        return [file, sha256(FS.readFileSync(file))];
      } catch {
        return [file, "<absent>"];
      }
    }),
  );
}
/** The absolute path an fs call names (a string, a Buffer or a file URL), or null (a descriptor). */
function pathOf(file) {
  try {
    if (typeof file === "string") {
      return path.resolve(file);
    }
    if (Buffer.isBuffer(file)) {
      return path.resolve(file.toString());
    }
    if (file instanceof URL) {
      return require("node:url").fileURLToPath(file);
    }
  } catch {
    // not a path
  }
  return null;
}
const inside = (full, dir) => Boolean(full && dir) && (full === dir || full.startsWith(`${dir}${path.sep}`));
const resources = () => (run.contract?.RESOURCE_DIR ? path.resolve(run.contract.RESOURCE_DIR) : "");
const instanceData = () => (run.testDir ? path.join(run.testDir, "iobroker-data", `${run.adapter}.0`) : "");
// Round 174 (the standard for secrets, rule sentences S6 and S7; krobi 2026-11-11 18:17 on the research of the same day):
// a secret the adapter learns or generates lies encrypted in a file of the instance's data folder (master
// src/lib/data-file.ts, the stored form `{ "$encrypted": … }`) and nowhere in the instance's ioBroker file storage, which
// the web adapter hands out over HTTP. What is a secret by its name is the list of scripts/check-object-inventory.py —
// the repository checker's, joined and read without regard to case as there; a test holds both lists equal. A secret is
// a text: a number or a switch under such a name is a setting. The files are read when a suite ends (finishSuite) — the
// next suite removes the data folder before its adapter starts.
const SECRET_NAME_PHRASES = [
  "^.*api.?key$",
  "^.*credential$",
  "^pass$",
  "^.*passwd$",
  "^.*password$",
  "^.*passwort$",
  "^.*pin$",
  "^private.*",
  "^private_pw$",
  "^psk$",
  "^pwd$",
  "^.*secret$",
  "^.*token$",
];
const SECRET_NAME = new RegExp(SECRET_NAME_PHRASES.join("|"), "i");
/**
 * Whether a name is a secret: it or its singular (the name without its final s) meets the list (round 189, R189-28) — the
 * list's anchor `$` let every plural through, `oauth2Tokens` of ioBroker's OAuth component among them. The same rule as
 * `is_secret_name` of scripts/check-object-inventory.py.
 *
 * @param {string} name the field's name
 * @returns {boolean} true for a secret
 */
function isSecretName(name) {
  return SECRET_NAME.test(name) || (/s$/i.test(name) && SECRET_NAME.test(name.slice(0, -1)));
}
const SEALED = "$encrypted";
const fileStorage = () => (run.testDir ? path.join(run.testDir, "iobroker-data", "files", `${run.adapter}.0`) : "");
/**
 * The fields named like a secret in a JSON value, at any depth — an entry of a list under the list's path.
 *
 * @param {unknown} node the value
 * @param {string} [at] the path so far
 * @returns {Array<[string, unknown]>} path and value of each field
 */
function secretFields(node, at = "") {
  if (Array.isArray(node)) {
    return node.flatMap(item => secretFields(item, at));
  }
  if (!node || typeof node !== "object") {
    return [];
  }
  return Object.entries(node).flatMap(([name, value]) => [
    .../** @type {Array<[string, unknown]>} */ (isSecretName(name) ? [[`${at}${name}`, value]] : []),
    ...secretFields(value, `${at}${name}.`),
  ]);
}
/**
 * Each file below `dir` that holds JSON: its path relative to `dir` and its value. A file that is no JSON has no field.
 *
 * @param {string} dir the folder (a missing one holds nothing)
 * @returns {Array<[string, unknown]>} path and value
 */
function jsonFilesOf(dir) {
  /** @type {Array<[string, unknown]>} */
  const out = [];
  const walk = (at, rel) => {
    let entries = [];
    try {
      entries = FS.readdirSync(at, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const name = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        walk(path.join(at, e.name), name);
        continue;
      }
      try {
        out.push([name, JSON.parse(FS.readFileSync(path.join(at, e.name), "utf8"))]);
      } catch {
        // no JSON, or gone since the listing
      }
    }
  };
  if (dir) {
    walk(dir, "");
  }
  return out;
}
/**
 * What the two places hold against the standard: in the data folder a field named like a secret with a text the master
 * did not seal (clear, or encrypted by the adapter itself — no reader can tell the two apart),
 * in the file storage such a field with a text at all — in clear or in the stored form of the master.
 *
 * @param {string} dataDir the instance's data folder
 * @param {string} storageDir the instance's folder of the ioBroker file storage
 * @returns {{ files: number, lines: string[] }} the JSON files read and one line per field
 */
function secretFileFindings(dataDir, storageDir) {
  const text = v => typeof v === "string" && v !== "";
  const stored = v => Boolean(v) && typeof v === "object" && text(/** @type {Record<string, unknown>} */ (v)[SEALED]);
  const data = jsonFilesOf(dataDir);
  const storage = jsonFilesOf(storageDir);
  return {
    files: data.length + storage.length,
    lines: [
      ...data.flatMap(([file, value]) =>
        secretFields(value)
          .filter(([, v]) => text(v))
          .map(([field]) => `data folder ${file}: \`${field}\` is a text the master did not seal`),
      ),
      ...storage.flatMap(([file, value]) =>
        secretFields(value)
          .filter(([, v]) => text(v) || stored(v))
          .map(([field]) => `file storage ${file}: \`${field}\``),
      ),
    ],
  };
}
/**
 * Round 174 (S8): what the log watch of the resource probe could follow in a run, as one line — the sources it learned a
 * clear text from, and the sources that carried one too short to follow (test/resource-probe.js, SECRET_MIN). An
 * adapter without a secret, or with one a protocol keeps short, is no finding: the line says that no log line was held
 * to anything, so the green verdict below it is not read as a measurement.
 *
 * @param {{ kind: string, what?: string }[]} records the records of every `.secrets` file of the run
 * @returns {string} the line
 */
function watchedSecrets(records) {
  const sources = kind => [...new Set(records.filter(r => r.kind === kind).map(r => r.what))].sort();
  const learned = sources("learn");
  const tooShort = sources("short");
  const tail = tooShort.length > 0 ? `; too short to follow: ${tooShort.join(", ")}` : "";
  return learned.length > 0
    ? `the log watch followed ${learned.length} source(s) of secrets: ${learned.join(", ")}${tail}`
    : `the log watch learned no secret — no log line of this run was held to one${tail}`;
}
/** The record of one suite's files (`<time>.secrets`): that they were read, and one line per finding. */
function recordSecretFiles(suite) {
  const dir = resources();
  const data = instanceData();
  if (!dir || !data) {
    return;
  }
  const { files, lines } = secretFileFindings(data, fileStorage());
  const t = Date.now();
  const records = [{ t, kind: "scan", suite, files }, ...lines.map(line => ({ t, kind: "file", suite, line }))];
  try {
    FS.appendFileSync(path.join(dir, `${t}.secrets`), records.map(r => `${JSON.stringify(r)}\n`).join(""));
  } catch {
    // a record that could not be written leaves the run without its reading — the suite "the whole run" is red on that
  }
}
/** A suite read what an earlier suite left: `why` names the channel ("records", "instance data"). */
function readEarlier(why) {
  if (run.start > 0 && !run.reads.includes(why)) {
    run.reads.push(why);
  }
}
/** A record an earlier suite made: born (a record only grows) after the first suite began and before this one. */
function madeEarlier(full) {
  try {
    const s = FS.statSync(full);
    const born = s.birthtimeMs > 0 ? s.birthtimeMs : s.mtimeMs;
    return born >= run.firstStart && born < run.start;
  } catch {
    return false;
  }
}
/** A file at or below `full` last written before this suite began. */
function olderInside(full) {
  let s;
  try {
    s = FS.statSync(full);
  } catch {
    return false;
  }
  if (!s.isDirectory()) {
    return s.mtimeMs < run.start;
  }
  try {
    return FS.readdirSync(full).some(name => olderInside(path.join(full, name)));
  } catch {
    return true;
  }
}
// Every fs call of this process is measured while a suite runs (pre-release.py only, KROBI_D06_RESULTS): a listing of
// RESOURCE_DIR outside recordFiles reads whatever earlier suites left — so it does in a run where they did not run —, and
// a record an earlier suite made holds its records; the instance data a suite did not remove first is what an earlier
// suite left, and a file in it older than the suite as well. Such a suite needs every suite before it. An output file
// (KROBI_D06_WATCH) a suite reads or writes is noted by its path — an open by its flags (fs.readFileSync opens through
// fs.openSync, so a read is also an open for reading). The measurement only looks: each call returns and throws as fs
// does.
const LISTINGS = new Set(["readdirSync", "opendirSync", "readdir", "opendir"]);
const READS = ["readFileSync", "statSync", "lstatSync", "existsSync", "accessSync", "openSync", "createReadStream"];
const READS_ASYNC = ["readFile", "stat", "lstat", "access", "open", "exists"];
const REMOVALS = ["rmSync", "rmdirSync", "rm", "rmdir"];
const WRITES = [
  "writeFileSync",
  "appendFileSync",
  "writeFile",
  "appendFile",
  "createWriteStream",
  "truncateSync",
  "truncate",
  "unlinkSync",
  "unlink",
  ...REMOVALS,
];
// these name a second file the call changes: the target of a copy, both ends of a move
const MOVES = new Set(["copyFileSync", "copyFile", "cpSync", "cp", "renameSync", "rename"]);
// an open writes when its flags say so ("r" when it names none)
const OPENS = new Set(["openSync", "open"]);
const WRITE_BITS =
  fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_TRUNC | fs.constants.O_CREAT;
const opensToWrite = flags =>
  typeof flags === "string" ? /[wa+]/.test(flags) : typeof flags === "number" && (flags & WRITE_BITS) !== 0;
const note = (list, file) => {
  const full = pathOf(file);
  if (full && WATCH.includes(full) && !list.includes(full)) {
    list.push(full);
  }
};
function wrote(name, file, rest) {
  if (run.start === 0) {
    return;
  }
  if (OPENS.has(name) && !opensToWrite(rest[0])) {
    return;
  }
  note(run.wrote, file);
  if (MOVES.has(name)) {
    note(run.wrote, rest[0]);
  }
}
function looked(name, file, rest) {
  if (run.start === 0) {
    return;
  }
  if (!MOVES.has(name) && !(OPENS.has(name) && opensToWrite(rest[0]))) {
    note(run.read, file);
  }
  const full = pathOf(file);
  if (inside(full, resources()) && !run.reads.includes("records") && (LISTINGS.has(name) || madeEarlier(full))) {
    readEarlier("records");
  }
  if (inside(full, instanceData()) && !run.reads.includes("instance data") && (!run.cleared || olderInside(full))) {
    readEarlier("instance data");
  }
}
function removed(name, file) {
  if (run.start > 0 && inside(instanceData(), pathOf(file))) {
    run.cleared = true;
  }
}
if (RESULTS) {
  const wrap = (target, name, measure) => {
    const original = target?.[name];
    if (typeof original !== "function") {
      return;
    }
    /** @this {unknown} */
    const wrapper = function (file, ...rest) {
      try {
        measure(name, file, rest);
      } catch {
        // the measurement never changes what fs does
      }
      return original.call(this, file, ...rest);
    };
    // what the function carries beyond itself (fs.exists its promisified form)
    for (const key of Reflect.ownKeys(original)) {
      const own = Object.getOwnPropertyDescriptor(original, key);
      if (own && !(typeof key === "string" && ["length", "name", "prototype"].includes(key))) {
        Object.defineProperty(wrapper, key, own);
      }
    }
    target[name] = wrapper;
  };
  /** @type {Map<string, Array<(name: string, file: unknown, rest: unknown[]) => void>>} */
  const measures = new Map();
  const add = (names, measure) => names.forEach(n => measures.set(n, [...(measures.get(n) ?? []), measure]));
  add([...LISTINGS, ...READS, ...READS_ASYNC], looked);
  add(REMOVALS, removed);
  add([...WRITES, ...MOVES, ...OPENS], wrote);
  for (const target of [fs, fs.promises]) {
    for (const [name, list] of measures) {
      wrap(target, name, (n, file, rest) => list.forEach(measure => measure(n, file, rest)));
    }
  }
}
/**
 * The record files `<pid|time><suffix>` of RESOURCE_DIR last written at or after `from` (ms) — the one way a suite reads
 * the run's records. A file last written before `from` holds no record after it. `from` before the suite's own start (0:
 * the whole run) reads what earlier suites left, and so does a file an earlier suite made: the suite then needs every
 * suite before it — unless the master declares it in RUN_WIDE.
 *
 * @param {string} dir RESOURCE_DIR
 * @param {string} suffix ".calls", ".net", ".requests", …
 * @param {number} [from] the earliest time of interest (ms)
 * @returns {string[]} the file names
 */
function recordFiles(dir, suffix, from = 0) {
  if (from < run.start) {
    readEarlier("records");
  }
  return FS.readdirSync(dir).filter(f => {
    if (!f.endsWith(suffix)) {
      return false;
    }
    const full = path.join(dir, f);
    try {
      if (from > 0 && FS.statSync(full).mtimeMs < from) {
        return false;
      }
    } catch {
      return false;
    }
    if (madeEarlier(full)) {
      readEarlier("records");
    }
    return true;
  });
}
/**
 * The records of a file another process appends to: every line written to its end. A read may meet the last line half
 * written (round 204, dl-manager's CI run 51390395202: "Unterminated string in JSON"; measured on a tmpfs, a read ended at
 * a multiple of 4096 bytes) — every writer ends its line with a line feed, so what stands behind the last one is not there
 * yet and comes whole with the next read. A broken line in front of it throws.
 *
 * @param {string} text the file's text
 * @returns {any[]} the records, line by line
 */
function jsonLines(text) {
  return text
    .slice(0, text.lastIndexOf("\n") + 1)
    .split("\n")
    .filter(Boolean)
    .map(l => JSON.parse(l));
}
/**
 * The JSON lines of recordFiles, each with the `pid` (or time) its file name starts with.
 *
 * @param {string} dir RESOURCE_DIR
 * @param {string} suffix ".calls", ".net", ".requests", …
 * @param {number} [from] the earliest time of interest (ms)
 * @returns {object[]} the records, file by file
 */
function recordLines(dir, suffix, from = 0) {
  return recordFiles(dir, suffix, from).flatMap(f => {
    let text = "";
    try {
      text = FS.readFileSync(path.join(dir, f), "utf8");
    } catch {
      return [];
    }
    return jsonLines(text).map(r => ({ ...r, pid: f.slice(0, -suffix.length) }));
  });
}
function protocolEvent(step, fields = {}) {
  if (!EVENTS) {
    return;
  }
  try {
    const line = {
      t: Date.now() / 1000,
      pid: process.pid,
      part: "fleet-suites",
      adapter: process.env.npm_package_name ?? "",
      step,
      suite: run.suite,
      ...fields,
    };
    fs.appendFileSync(EVENTS, `${JSON.stringify(line)}\n`);
  } catch {
    // the protocol never changes a verdict
  }
}
async function timed(step, fields, work) {
  const at = Date.now();
  protocolEvent(`${step}-start`, { ...fields, t: at / 1000 });
  try {
    return await work;
  } finally {
    // one clock reading for the line's end and its seconds — two straddled a millisecond tick and moved its begin
    const now = Date.now();
    protocolEvent(step, { ...fields, s: (now - at) / 1000, t: now / 1000 });
  }
}
// Round 165 (R165-159, lab runs 2026-11-02 00:12 and 00:50 on the fakeroku copy: of the eight calls of its hook the
// protocol measured the master's four, the template's suites make the other four themselves): the wait for the adapter's
// work as one "work-wait" line with its seconds, wherever it is called. The template builds its hook through it; a hook
// built without it (an adapter before its next release) is measured here for the master's suites, and one built with it
// is never measured twice. The mark sits on the function, not in a set of the master: nothing of the master changes as
// the template loads.
const MEASURED = Symbol("work-wait");
function workWaitOf(work) {
  if (work[MEASURED]) {
    return work;
  }
  // the hook is called once the wait's line is open (review 2026-11-02): called first, the template's hook opened its own
  // window before the wait began, and `analyse` counted that time as a wait and as a window
  const measured = (...args) =>
    timed(
      "work-wait",
      {},
      Promise.resolve().then(() => work(...args)),
    );
  measured[MEASURED] = true;
  return measured;
}
// Round 165 (krobi 2026-10-31 23:07 and 23:08: one uniform build for every wait, as a whole): every wait of a
// suite, the master's and the template's, goes through this one helper and is its own line in the protocol — its name,
// its cap and the seconds it took. `done` decides how it ends: without it the whole window (a window that proves something
// does not happen, or a pause the suite plays); a promise ends it when it settles; a function is asked at once, after every
// pause of `every` ms and once more at the cap, and ends it at its first truthy answer, which the wait returns. A cap of
// Infinity leaves the deadline to `done` (one that moves with the process started last).
function waitWindow(name, ms, done, every = 1000) {
  const cap = Math.max(0, ms);
  const wait = async () => {
    if (done === undefined) {
      await sleep(cap);
      return undefined;
    }
    if (typeof done !== "function") {
      let timer;
      try {
        return await Promise.race([done, new Promise(resolve => (timer = setTimeout(resolve, cap)))]);
      } finally {
        clearTimeout(timer);
      }
    }
    const until = Date.now() + cap;
    let got;
    while (!(got = await done()) && Date.now() < until) {
      await sleep(Math.min(every, until - Date.now()));
    }
    return got;
  };
  return timed("window", { name, ms: cap }, wait());
}
// every start and stop of a suite's harness as its own line, wherever the suite calls it — each harness once. A start
// without the wait for "ready" (the template's "a taken port") is a start too; the one the waiting start makes inside
// (@iobroker/testing 6.3.1 calls this.startAdapter synchronously) is the same start. Round 165: every start measures
// whether the adapter meets instance data an earlier suite left — @iobroker/testing resets the databases before each
// suite, never the instance data folder: it does unless the suite removed the folder before, or a file in it is older
// than the suite.
const TIMED = Symbol("fleet-suites timed");
function startsFromEarlier() {
  if (RESULTS && run.start > 0 && (!run.cleared || olderInside(instanceData()))) {
    readEarlier("instance data");
  }
}
function protocolHarness(harness) {
  if (harness && typeof harness === "object" && !harness[TIMED]) {
    harness[TIMED] = true;
    if (typeof harness.testDir === "string") {
      run.testDir = harness.testDir;
      run.adapter = harness.adapterName;
    }
    const startAndWait = harness.startAdapterAndWait.bind(harness);
    const startOnly = harness.startAdapter.bind(harness);
    const stop = harness.stopAdapter.bind(harness);
    let inner = false;
    const begin = (work, args) => {
      inner = true;
      try {
        if (run.start > 0) {
          run.starts++;
        }
        startsFromEarlier();
        return timed("start", {}, work(...args));
      } finally {
        inner = false;
      }
    };
    // Round 172 (R172-19, lab run 20261108-131719-662636-hand): @iobroker/testing refuses a start while the adapter runs
    // or once it has stopped ("already been used") inside startAdapter, and startAdapterAndWait never passes the refusal
    // on — the press installation after the calibration waited 120 s for a process that never started. It fails here.
    const startOrRefuse = (...args) => {
      const refused = harness.isAdapterRunning?.()
        ? "the adapter is already running"
        : harness.didAdapterStop?.()
          ? "this harness has already been used"
          : "";
      return refused
        ? Promise.reject(
            new Error(`@iobroker/testing refuses this start (${refused}) — start a stopped instance as the host does`),
          )
        : startAndWait(...args);
    };
    harness.startAdapterAndWait = (...args) => begin(startOrRefuse, args);
    harness.startAdapter = (...args) => (inner ? startOnly(...args) : begin(startOnly, args));
    harness.stopAdapter = (...args) => timed("stop", {}, stop(...args));
  }
  return harness;
}
/** A mocha suite's verdicts: its tests by state, recursively, and its hooks that failed (a harness stop among them). */
function tally(node) {
  const out = { passed: 0, failed: 0, pending: 0, notRun: node ? 0 : 1, hooksFailed: 0 };
  const walk = s => {
    for (const t of s.tests ?? []) {
      if (t.isPending?.()) {
        out.pending++;
      } else if (t.state === "passed") {
        out.passed++;
      } else if (t.state === "failed") {
        out.failed++;
      } else {
        out.notRun++;
      }
    }
    for (const h of [
      ...(s._beforeAll ?? []),
      ...(s._beforeEach ?? []),
      ...(s._afterEach ?? []),
      ...(s._afterAll ?? []),
    ]) {
      if (h.state === "failed") {
        out.hooksFailed++;
      }
    }
    for (const c of s.suites ?? []) {
      walk(c);
    }
  };
  if (node) {
    walk(node);
  }
  return out;
}
/**
 * The line of the suite that ran last, once its harness has stopped (the next suite's start, the end of all suites):
 * its verdicts, what it left that the first suite did not find, what it read of an earlier suite, the output before and
 * after it.
 */
function finishSuite() {
  const p = run.pending;
  if (!p) {
    return;
  }
  const { reads, read, wrote: written, starts } = run;
  recordSecretFiles(p.title);
  run.pending = null;
  run.suite = "";
  run.start = 0;
  run.reads = [];
  run.cleared = false;
  run.read = [];
  run.wrote = [];
  run.starts = 0;
  if (RESULTS) {
    result({
      title: p.title,
      ...tally(p.node),
      left: run.first ? leftBehind(run.first, world()) : ["<no world before the first suite>"],
      reads,
      before: p.before,
      after: outputState(),
      read,
      wrote: written,
      start: p.start,
      state: suiteStateText(),
      carried: p.carried,
      starts,
      s: p.at ? (Date.now() - p.at) / 1000 : 0,
    });
  }
}
// Round 165 (lab run 2026-10-31 22:50: 28 s of a 224 s D06 before the first event): what @iobroker/testing does before
// the first suite — its preparation of the controller and its own suite "Adapter startup" — as one span with the seconds
// since the process started, and that suite's tests with mocha's duration. Registered once, where the template calls
// withProtocol (@iobroker/testing's "User-defined tests"): it runs after "Adapter startup" and before the first suite;
// its end finishes the last suite.
const HARNESS_SPAN = "@iobroker/testing";
function protocolHarnessSpan() {
  if (run.span) {
    return;
  }
  run.span = true;
  before(function () {
    const own = this?.test?.parent;
    for (const sibling of own?.parent?.suites ?? []) {
      if (sibling === own) {
        break;
      }
      for (const test of sibling.tests ?? []) {
        protocolEvent("test", {
          suite: HARNESS_SPAN,
          title: `${sibling.title}: ${test.title}`,
          state: test.state,
          s: (test.duration ?? 0) / 1000,
        });
      }
    }
    protocolEvent("suite", { suite: HARNESS_SPAN, s: process.uptime() });
    // Round 165 (R165-94, krobi 2026-11-01 00:28): how many suites follow — the status window shows "Suite k von N"
    protocolEvent("plan", {
      suite: HARNESS_SPAN,
      kind: "suite",
      of: (own?.suites ?? []).filter(suite => protocolledTitles.has(suite.title)).length,
    });
  });
  after(function () {
    finishSuite();
    // the last suites were left out: the root hooks judge with the state the whole run ends with
    if (RESULTS && CARRY.end !== null && CARRY.end !== undefined) {
      result({ end: restoreSuiteState(CARRY.end) ? suiteStateText() : "<not restored>" });
    }
  });
}
// Round 204 (R204-34, govee-smart 2026-12-22): an error thrown while the suites are set up leaves the global `it` patched
// by @iobroker/testing; mocha then loads the file a second time and shows only "it() must NOT be called outside of a
// suite()" — the run named no reason. What runs during the set-up therefore tells its error on stderr and throws it on.
const TOLD = Symbol("fleet-suites told");
/**
 * The same function, its error on stderr — once, however many of these wrappers the error passes.
 *
 * @template {(...args: any[]) => any} F
 * @param {F} setUp what runs while the suites are set up
 * @returns {F} the wrapped function
 */
function loudly(setUp) {
  const wrapped = (...args) => {
    try {
      return setUp(...args);
    } catch (error) {
      const thrown = Object(error);
      if (!thrown[TOLD]) {
        console.error(error);
        Object.defineProperty(thrown, TOLD, { value: true });
      }
      throw error;
    }
  };
  return /** @type {F} */ (wrapped);
}
// The template's `suite` with a start and an end per suite and one line per test (mocha's duration and verdict). The
// template wraps its own suites with it and hands the wrapped one to this file (lab run 2026-10-31 22:25: without that,
// 103 s of a 222 s D06 left events), which wraps it no second time. Round 165: the template hands its contract along —
// `{ RESOURCE_DIR, suiteState, restoreState }`, suiteState naming every binding of the template a function writes and
// restoreState setting each of them again —, and a suite pre-release.py did not select (KROBI_D06_ONLY) is not registered.
const PROTOCOLLED = Symbol("fleet-suites protocolled");
const protocolledTitles = new Set();
function withProtocol(suite, contract) {
  protocolHarnessSpan();
  if (contract) {
    run.contract = contract;
  }
  if (suite?.[PROTOCOLLED]) {
    return suite;
  }
  const wrapped = (title, body) => {
    if (ONLY && !ONLY.has(title)) {
      result({ title, registered: false });
      return undefined;
    }
    protocolledTitles.add(title);
    result({ title, registered: true });
    return suite(title, getHarness => {
      let at = 0;
      before(function () {
        finishSuite();
        protocolHarness(getHarness());
        // the suite before it was left out: it starts from the state that one ended with in the run that proved it
        const carried =
          RESULTS && typeof CARRY.before?.[title] === "string" ? restoreSuiteState(CARRY.before[title]) : true;
        if (RESULTS && !run.first) {
          run.first = world();
        }
        // measured before the suite counts as running: the master's own reads are no read of the suite
        const outputs = RESULTS ? outputState() : {};
        const start = RESULTS ? suiteStateText() : "";
        at = Date.now();
        run.suite = title;
        run.start = at;
        run.firstStart ||= at;
        run.pending = { title, node: this?.test?.parent, at, before: outputs, start, carried };
        protocolEvent("suite-start", { t: at / 1000 });
      });
      afterEach(function () {
        const test = this.currentTest;
        protocolEvent("test", { title: test?.title, state: test?.state, s: (test?.duration ?? 0) / 1000 });
      });
      loudly(body)(() => protocolHarness(getHarness()));
      after(function () {
        // a suite whose start failed before its own hook ran: the line of the one before it, then its own — its end
        // carries its own title (review 2026-11-02: it carried the one before it, and `analyse` set that suite to 0 s)
        if (run.pending?.title !== title) {
          finishSuite();
          run.pending = { title, node: this?.test?.parent, at: 0, before: {}, start: "", carried: false };
          run.suite = title;
        }
        const now = Date.now();
        protocolEvent("suite", { s: at ? (now - at) / 1000 : 0, t: now / 1000 });
      });
    });
  };
  wrapped[PROTOCOLLED] = true;
  return wrapped;
}

// D3 (round 132, govee 2026-10-20: a second test within 30 s answers from its throttle): the spacing an adapter
// declares between two real connection tests. It only makes the suite wait — a spacing shorter than the throttle
// leaves the cut test answered from the throttle, and D3 stays red. The cap only bounds a run against a wrong value
// (two minutes, four times the longest throttle measured); a longer throttle is a question for the Werkbank.
const SPACING_CAP_MS = 120000;
function spacingOf(test) {
  const spacing = test.spacingMs ?? 0;
  assert.ok(
    Number.isInteger(spacing) && spacing >= 0 && spacing <= SPACING_CAP_MS,
    `fleet.json suites.connectionTest.spacingMs is a whole number of milliseconds from 0 to ${SPACING_CAP_MS}`,
  );
  return spacing;
}

// D6 (round 132, govee 2026-10-20): the markers that went to their stopped value with the drop — one that showed it
// before the drop says nothing about the dropped device.
function newlyDown(markers, before, after) {
  return markers.filter(([id, off]) => after[id]?.val === off && before[id]?.val !== off).map(([id]) => id);
}
// D6: the markers that showed their device reachable before the drop — the suite needs two, or no other device could
// wrongly go down with the dropped one.
function upBefore(markers, before) {
  return markers
    .filter(([id, off]) => before[id]?.val !== undefined && before[id]?.val !== null && before[id]?.val !== off)
    .map(([id]) => id);
}
// D6/C26b (round 148, dl-manager CI 40423395879): an emptied value counts only when the clean start already had it — the
// baseline before each mode carries what the previous wrong answers set (a reason text), and an adapter that recovers after
// that mode, as its backoff wants, rightly empties it again (the fleet rule: empty while all is well).
function emptiedOf(clean, before, after) {
  return Object.keys(before).filter(
    id =>
      id in clean &&
      !EMPTY.has(clean[id]?.val) &&
      !EMPTY.has(before[id]?.val) &&
      (!(id in after) || EMPTY.has(after[id]?.val)),
  );
}
// D6/C26b (round 163, dl-manager CI 41098560273): the adapter's writes in the order the states arrived, and the host's
// alive=false of each restart among them (GONE) — what the old process wrote before it, its stop, is no answer of the
// restarted adapter (round 157 F20 for its requests). A missing mark would judge nothing, so it fails loudly.
const GONE = "";
function newProcessWrites(writes) {
  const gone = writes.findIndex(([id]) => id === GONE);
  assert.ok(
    gone >= 0,
    "the host's alive=false of a restart never reached the states — the restart play needs a new form",
  );
  return writes.slice(gone + 1);
}
// D6/C26b (round 163): per value of the clean start the empties the new process of a restart with right answers wrote
// before its first value (dl-manager resets its speeds on every stop and start), and the values still waiting for one.
function restartEmpties(clean, writes) {
  const lead = {};
  const filled = new Set();
  for (const [id, empty] of newProcessWrites(writes)) {
    if (!(id in clean) || EMPTY.has(clean[id]?.val) || filled.has(id)) {
      continue;
    }
    if (empty) {
      lead[id] = (lead[id] ?? 0) + 1;
    } else {
      filled.add(id);
    }
  }
  return { lead, waiting: Object.keys(lead).filter(id => !filled.has(id)) };
}
// D6/C26b (round 157, fleet-suite audit F6): a value of the clean start the adapter emptied WHILE a wrong answer was played —
// the before/after picture missed one emptied and filled again inside the window (deletions had their listener already).
// Round 163: only the new process counts, and of its empties before a value only those beyond the clean restart's.
function emptiedDuring(clean, before, writes, restart) {
  const lead = {};
  const filled = new Set();
  const emptied = new Set();
  for (const [id, empty] of newProcessWrites(writes)) {
    if (!(id in clean) || EMPTY.has(clean[id]?.val) || EMPTY.has(before[id]?.val)) {
      continue;
    }
    if (!empty) {
      filled.add(id);
    } else if (filled.has(id) || (lead[id] = (lead[id] ?? 0) + 1) > (restart[id] ?? 0)) {
      emptied.add(id);
    }
  }
  return [...emptied];
}
// D21 (round 157, fleet-suite audit F17): the calls to a host before the retry-after of its first 429 ran out — a call
// once there stays (a later one never moves the first), so the window ends at the first and the verdict is the same.
function retryTooEarly(calls) {
  const byHost = new Map();
  for (const c of calls) {
    byHost.set(c.host, [...(byHost.get(c.host) ?? []), c.t]);
  }
  const early = [];
  for (const [host, times] of byHost) {
    const first = Math.min(...times);
    const again = times.filter(when => when > first + RETRY_GRACE_MS && when < first + RETRY_AFTER_MS - RETRY_GRACE_MS);
    if (again.length > 0) {
      early.push(
        `${host}: ${again.length} call(s), the first ${again[0] - first} ms after a 429 with retry-after ${RETRY_AFTER_MS / 1000}`,
      );
    }
  }
  return early;
}
// D17 (round 179, R179-10; krobi 2026-11-11 19:34, UPnP Device Architecture 2.0 §1.2.2): the addresses of this machine
// a run named to others against the rule — a start whose sockets sit on the chosen address alone names only that one; a
// start without one names each peer, and each announcement of an own network, that network's address: any address of a
// network of this host, never loopback. Until round 178 every start had to name the host's first address, so an
// announcement per own network was red on a host with more than one. Round 180 (R180-10, finding 74d84aa54d89; RFC 6762
// §6.2, UPnP Device Architecture 2.0 §1.2.2): "own" is what the fleet master may announce (`announceableNets` — no
// blocked address), as the network hook asked it in the process that announced (`announceable`: [address, interface]
// pairs, null without the master), and a payload that left through an interface names only that interface's
// addresses; until then any IPv4 of the host passed, a link-local or another interface's address included.
function namedOff(records, chosen) {
  const wildcard = at => at === undefined || at === "" || at === "0.0.0.0" || at === "::";
  const bound = new Map();
  for (const r of records) {
    const at = r.kind === "listen" ? r.host : r.kind === "bind" ? r.address : undefined;
    if (!wildcard(at)) {
      bound.set(r.pid, (bound.get(r.pid) ?? new Set()).add(at));
    }
  }
  const onlyChosen = pid => {
    const at = bound.get(pid);
    return at?.size === 1 && at.has(chosen);
  };
  return [
    ...new Set(
      records
        .filter(r => r.kind === "advertise")
        .filter(r => {
          if (onlyChosen(r.pid)) {
            return r.address !== chosen;
          }
          const may = new Map(Array.isArray(r.announceable) ? r.announceable : []);
          return !may.has(r.address) || (r.from !== undefined && may.get(r.address) !== r.from);
        })
        .map(r => (r.from === undefined ? `${r.via} ${r.address}` : `${r.via} ${r.address} from ${r.from}`)),
    ),
  ];
}
// D12 (round 157, fleet-suite audit F3): after a restart waitForAdapterWork ends at once (the values exist from the first
// start), so the tree was counted before the adapter rebuilt it — "0 changed, no line" was green without a proof. The
// suite waits for the balance line or a state set that holds still for SWITCH_STILL_POLLS seconds, at most
// SWITCH_SETTLE_CAP_MS.
const SWITCH_STILL_POLLS = 5;
const SWITCH_SETTLE_CAP_MS = 60000;
function sameIds(a, b) {
  return a.size === b.size && [...a].every(id => b.has(id));
}
// D6 (round 141, yamaha 2026-10-22: every receiver carries info.connection and one reachable flag per transport, 32
// markers on 8 devices, and one dropped receiver turned 2 to 4 of them false): the suite counts DEVICES, not markers. A
// marker belongs to the nearest object above it whose type is "device", else to the first id segment under the namespace.
function devicesOf(ids, objects) {
  const owner = id => {
    const parts = id.split(".");
    for (let n = parts.length - 1; n >= 3; n--) {
      const candidate = parts.slice(0, n).join(".");
      if (objects[candidate]?.type === "device") {
        return candidate;
      }
    }
    return parts.slice(0, 3).join(".");
  };
  return [...new Set(ids.map(owner))].sort();
}
// D9 (round 142, yamaha 2026-10-22): a press the adapter drops itself — a player key while the zone plays no player
// source, a menu step with no menu open — reaches no counterpart and stays `true` with `ack: false`: GV-13 (krobi
// 2026-09-25 23:48, the sealed register's text) keeps a command that did not arrive unconfirmed and never writes the old
// value back blindly. The fleet's button standard (2026-06-11) resets after a success and allows none after an error.
// A button counts as dropped only while nothing but the press wrote it, no call ran in its own context since the first
// press, and a press of it alone meets a window without any call at all. The cause only makes a button red: a queue may
// lose it (round 104, yamaha 11 of 436), so a call without it or with another one is ambiguous and the press is repeated.
async function droppedPress(harness, id, opts) {
  const {
    adapter,
    readCalls,
    since,
    windowMs = PRESS_ALONE_MS,
    tries = PRESS_TRIES,
    wait = ms => waitWindow("D9 a press alone", ms),
  } = opts;
  const untouched = s => s?.val === true && s?.ack === false && s?.from !== `system.adapter.${adapter}.0`;
  const ownCall = from => readCalls(from).some(c => c.cause === id && c.t >= from);
  if (!untouched(await harness.states.getStateAsync(id)) || ownCall(since)) {
    return false;
  }
  for (let i = 0; i < tries; i++) {
    const t = Date.now();
    await harness.states.setStateAsync(id, { val: true, ack: false });
    await wait(windowMs);
    const calls = readCalls(t).filter(c => c.t >= t);
    if (!untouched(await harness.states.getStateAsync(id)) || calls.some(c => c.cause === id)) {
      return false;
    }
    if (calls.length === 0) {
      return true;
    }
  }
  return false;
}
// D9 (round 174, a responder 2026-11-12: six "remove" buttons, each `undefined ack undefined`): a button whose press
// deletes its own object — the remove of a device — leaves no state that could fall back. Pressed and gone is carried
// out. Of `ids`, the buttons that have not fallen back to false with ack: `gone` where the state and the object are
// both away, `stuck` every other — a button whose object stands is judged as before.
async function fallenBack(harness, ids) {
  const states = ids.length > 0 ? await harness.states.getStates(ids) : [];
  const stuck = [];
  const gone = [];
  for (const [i, id] of ids.entries()) {
    if (states[i]?.val === false && states[i]?.ack === true) {
      continue;
    }
    if (!states[i] && !(await harness.objects.getObjectAsync(id))) {
      gone.push(id);
    } else {
      stuck.push(id);
    }
  }
  return { stuck, gone };
}
// D6 (round 174, a responder 2026-11-12: "reached no request of the 1 requests of a clean start"): a request that
// follows an incoming one — a display asks, the adapter probes its target — is made only once the fixtures play. A
// restart alone never repeats it, so no wrong answer ever met it. Every restart of the suite plays what the clean start
// played; under a wrong answer the feed runs alongside, as in the template's hang play, because it may wait for an
// answer the counterpart does not give, and is awaited once the right answers are back. Its error is a line, no verdict.
function feedAlongside(feedFixtures, harness) {
  return feedFixtures(harness).then(
    () => undefined,
    err => err ?? new Error("the feed was rejected"),
  );
}
async function feedEnded(fed, what, capMs = START_MS) {
  const err = await waitWindow(`D6 the feed ends after ${what}`, capMs, fed);
  if (err) {
    console.log(`      the fixtures did not play through ${what}: ${err.message ?? err}`);
  }
  return err;
}
// D21 (round 157, fleet-suite audit): the hang suite slept a fixed since + deadline + slack (135 s) — and since its start
// alone takes up to 30 s, a call that never ended could hardly ever be judged (that needs it older than the deadline while
// its process lives). The calls judged are those that began within `windowMs` of the first hung call; the suite holds until
// each has ended or is open past the deadline plus one pulse of the network hook (2 s) — the verdict below reads the same
// records. "none": no call hung yet.
const PULSE_SLACK_MS = 3000;
function hangDecided(calls, windowMs, deadlineMs, now) {
  const starts = calls.filter(c => c.kind === "hang-start");
  if (starts.length === 0) {
    return "none";
  }
  const first = Math.min(...starts.map(c => c.t));
  const open = new Map();
  for (const c of [...calls].sort((a, b) => a.t - b.t)) {
    const key = `${c.host} ${c.port}`;
    if (c.kind === "hang-start") {
      open.set(key, [...(open.get(key) ?? []), c.t]);
    } else if (c.kind === "hang-end") {
      (open.get(key) ?? []).shift();
    }
  }
  const undecided = [...open.values()]
    .flat()
    .filter(t => t < first + windowMs && now - t <= deadlineMs + PULSE_SLACK_MS);
  return undecided.length === 0 ? "decided" : "open";
}
// D21 (round 157): under a 500 to every answer only a host called at least twice in the second minute is judged, red when
// the fourth minute holds as many calls or more — once the second minute is over and no host qualifies, or one host is red
// already, the verdict cannot change (the suite slept all four minutes).
function errorCountsByHost(calls, since) {
  const byHost = new Map();
  for (const c of calls) {
    const w = Math.floor((c.t - since) / ERROR_WINDOW_MS);
    if (w >= 0 && w < ERROR_WINDOWS) {
      const counts = byHost.get(c.host) ?? new Array(ERROR_WINDOWS).fill(0);
      counts[w]++;
      byHost.set(c.host, counts);
    }
  }
  return byHost;
}
function backoffSettled(byHost, minute) {
  if (minute < 2) {
    return false;
  }
  const judged = [...byHost.values()].filter(counts => counts[1] >= 2);
  return judged.length === 0 || judged.some(counts => counts[ERROR_WINDOWS - 1] >= counts[1]);
}
// D11 (round 133, govee CI 39408072351): when each state was last written — the template's dumpStates carries val and ack
// only, so D11 read no time, counted no data and was red for every adapter whose data kept arriving.
async function stampsOf(harness, ids) {
  const values = await harness.states.getStates(ids);
  return Object.fromEntries(ids.map((id, i) => [id, values[i]?.ts]));
}

// Round 138 (audit M11): a run that shares the workshop with other runs takes its mutex — until now only a hook that
// recognised the command text made sure of it. Walking up from the adapter, the first `.cache/locks` that holds the
// workshop lock decides: its holder must be an ancestor of this process (with-werkstatt-lock.py, pre-release.py). No such
// folder (the CI, a clone elsewhere): nothing to hold. Round 139 (govee 2026-10-21, krobi): the flock decides, not the
// holder file — a killed holder leaves its text behind, and a PID the system hands out again could name an ancestor.
// The probe is the system's flock(1) (round 193: the workshop is the Debian machine, util-linux; an adapter carries no
// Python, mcm1957) — the same flock(2) the Python holder takes: -n waits for nothing, -E 75 names the conflict, the lock
// file stays; exit 0 = free, 75 = held.
const FLOCK_HELD = 75;

function workshopMutexProblem(startDir) {
  const { execFileSync, spawnSync } = require("node:child_process");
  let dir = path.resolve(startDir);
  for (;;) {
    const locks = path.join(dir, ".cache", "locks");
    const lockFile = path.join(locks, "werkstatt-pruefung.lock");
    if (fs.existsSync(lockFile)) {
      const probe = spawnSync("flock", ["-n", "-E", String(FLOCK_HELD), lockFile, "/usr/bin/true"], {
        encoding: "utf8",
      });
      if (probe.status === 0) {
        return `the workshop mutex (${locks}) is not held — start the run through werkbank-run.py hand`;
      }
      if (probe.status !== FLOCK_HELD) {
        return `the workshop mutex (${locks}) cannot be probed (flock: ${probe.error?.message ?? `exit ${probe.status}`})`;
      }
      let holder = null;
      try {
        holder = JSON.parse(fs.readFileSync(path.join(locks, "werkstatt-pruefung.holder.json"), "utf8")).pid;
      } catch {
        return `the workshop mutex (${locks}) is held, but names no holder — start the run through werkbank-run.py hand`;
      }
      let pid = process.pid;
      for (let hop = 0; hop < 64 && pid > 1; hop++) {
        if (pid === Number(holder)) {
          return null;
        }
        try {
          pid = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim());
        } catch {
          break;
        }
      }
      return `the workshop mutex (${locks}) is held by PID ${holder}, which did not start this run`;
    }
    const up = path.dirname(dir);
    if (up === dir) {
      return null;
    }
    dir = up;
  }
}

// Round 171 (krobi 2026-11-07, translated — 15:44 "check closely whether day, hour and minute limits of every kind are
// checked and kept", 15:45 "no island or one-off solutions", 16:37 "no fleet service sets a calendar reset"): every limit
// of src/lib/api-limits.json is judged here, one copy for every adapter. A window of any length (a second, a minute, an
// hour, a day) slides — a calendar day is one of its windows, never the other way round — and a call holds its place
// until `seconds · 1000` after its answer (round 170). Judged over the WHOLE run (until round 170 only the installations
// before the template's suite "one counterpart hangs" were), and pressed: a run that stays below a limit proves nothing
// about the limiter, so every window of every counterpart runs once more with a lowered maximum (press-hook.js).
const PRESS_HOOK = path.join(__dirname, "press-hook.js");
// how long one press phase waits at most for the pressed counterparts to reach their maximum or fall quiet
const PRESS_DEADLINE_MS = 120000;
const PRESS_QUIET_MS = SETTLE_MS;

/**
 * Round 171: the window a limit counts in — its `seconds`, "<seconds> errors" for the calls answered with an error in it
 * (`errors: true`), or "concurrent" for calls open at the same time. Round 172 (homeconnect 2026-11-08 10:43): "<seconds>
 * successive errors" for an unbroken series of them (`errors: "successive"`) — Home Connect, read 2026-11-08 at
 * api-docs.home-connect.com/general/#rate-limiting: "10 successive requests per client and Home Connect user account per 10
 * minutes which result in an error"; an answer without an error ends the series.
 */
function limitKey(limit) {
  if (limit.concurrent === true) {
    return "concurrent";
  }
  if (limit.errors === "successive") {
    return `${limit.seconds} successive errors`;
  }
  return limit.errors === true ? `${limit.seconds} errors` : String(limit.seconds);
}

/** Round 171: the window of a limitKey in words, as a verdict names it. */
function windowWords(key) {
  if (key === "concurrent") {
    return "open at once";
  }
  if (key.endsWith(" successive errors")) {
    return `answered with an error in a row within ${Number.parseFloat(key)} s`;
  }
  return key.endsWith(" errors") ? `answered with an error within ${Number.parseFloat(key)} s` : `within ${key} s`;
}

/**
 * Round 171: the calls a window of `key` counts — for an error window those answered with a client or server error
 * (status 400 and up, RFC 9110 §15.5 and §15.6; the network hook stamps the status with the answer, section 9), a call
 * without an answer never reached the counterpart's count. R172-1: a series window takes every answered call — an answer
 * below 400 ends the series (heldAt).
 */
function countedIn(calls, key) {
  if (key.endsWith(" successive errors")) {
    return calls.filter(c => typeof c.status === "number");
  }
  return key.endsWith(" errors") ? calls.filter(c => typeof c.status === "number" && c.status >= 400) : calls;
}

/**
 * Round 171: the lane a call counts in for one limit — the whole account, its host, or its device: the named group
 * `device` of the counterpart's pathPattern or bodyPattern (Govee names the device in the body of each call).
 */
function laneOf(call, limit, match) {
  if (limit.per === "host") {
    return String(call.host);
  }
  if (limit.per === "device") {
    for (const [key, text] of [
      ["pathPattern", call.path],
      ["bodyPattern", call.body],
    ]) {
      const device =
        match[key] && typeof text === "string" ? new RegExp(match[key]).exec(text)?.groups?.device : undefined;
      if (device !== undefined) {
        return `device ${device}`;
      }
    }
    return "device unknown";
  }
  return "account";
}

/**
 * Round 171: how many calls one lane held at the moment each call went out, in a window of `key` — half open, a call held
 * from its send until `seconds · 1000` after its answer (`answered ?? t`, round 170); "concurrent": from its send until it
 * ended (`closed`, network hook section 10; a call that never ended is open until its process's last sign of life, `end`).
 *
 * @param {{ t: number, answered?: number, closed?: number, end?: number, status?: number }[]} sent the lane's calls, oldest
 *   first
 * @param {string} key limitKey()
 * @param {number} [span] a longer window counts only this span (ms) — the press plan's window of one phase
 * @returns {{ t: number, held: number }[]}
 */
function heldAt(sent, key, span = Infinity) {
  if (key === "concurrent") {
    return sent.map(c => ({
      t: c.t,
      held: sent.filter(o => o.t <= c.t && (o.closed ?? o.end ?? Infinity) > c.t).length,
    }));
  }
  if (key.endsWith(" successive errors")) {
    // R172-1: in the order the counterpart answered — each error answer holds the errors of its series within the window
    // before it, an answer below 400 ends the series (countedIn passes answered calls only); never measured within a
    // phase (pressPlan lowers it from its declaration), so `span` does not apply
    const within = Number.parseFloat(key) * 1000;
    const series = [];
    const held = [];
    for (const c of [...sent].sort((a, b) => (a.answered ?? a.t) - (b.answered ?? b.t))) {
      if (Number(c.status) < 400) {
        series.length = 0;
        continue;
      }
      const at = c.answered ?? c.t;
      series.push(c);
      held.push({ t: c.t, held: series.filter(o => at - (o.answered ?? o.t) < within).length });
    }
    return held;
  }
  const window = Math.min(Number.parseFloat(key) * 1000, span);
  return sent.map((c, j) => ({
    t: c.t,
    held: 1 + sent.slice(0, j).filter(o => c.t - (o.answered ?? o.t) < window).length,
  }));
}

/** Round 171: the most calls one lane held at once in a window of `key`, at most `span` long (heldAt). */
function heldPeak(sent, key, span) {
  return Math.max(0, ...heldAt(sent, key, span).map(h => h.held));
}

/** Round 171: the moment one lane first held `max` calls in a window of `key` (heldAt); undefined while it never did. */
function reachedAt(sent, key, max) {
  return heldAt(sent, key).find(h => h.held >= max)?.t;
}

/**
 * Round 171: per installation, counterpart, window and lane the most calls held, and the strictest declared maximum of
 * that window (several entries with the same `seconds` — a burst and an average — count as their minimum).
 *
 * @param {{ install: number, host?: string, method?: string, path?: string, body?: string }[]} calls limitCalls()
 * @param {(install: number) => object[]} tableOf the counterparts an installation's processes loaded
 * @param {number} [span] a longer window counts only this span (ms; pressPlan: PRESS_DEADLINE_MS, one press phase)
 */
function peaksOf(calls, tableOf, span) {
  const peaks = [];
  for (const install of [...new Set(calls.map(c => c.install))].sort((a, b) => a - b)) {
    const mine = calls.filter(c => c.install === install);
    for (const d of tableOf(install)) {
      const theirs = mine.filter(c => fits(c, d.match));
      const keys = new Map();
      for (const limit of d.limits) {
        const key = limitKey(limit);
        const strictest = keys.get(key);
        if (strictest === undefined || limit.max < strictest.max) {
          keys.set(key, limit);
        }
      }
      for (const [key, limit] of keys) {
        const lanes = new Map();
        for (const c of countedIn(theirs, key)) {
          const lane = laneOf(c, limit, d.match);
          lanes.set(lane, [...(lanes.get(lane) ?? []), c]);
        }
        for (const [lane, sent] of lanes) {
          peaks.push({
            name: d.name,
            key,
            lane,
            install,
            peak: heldPeak(sent, key, span),
            max: limit.max,
            source: limit.source,
          });
        }
      }
    }
  }
  return peaks;
}

/**
 * Round 171: every lane of every installation above its maximum — over the whole run, each installation against the
 * table its processes loaded (a pressed one against its lowered maximum).
 */
function overLimits(calls, tableOf) {
  return peaksOf(calls, tableOf)
    .filter(p => p.peak > p.max)
    .map(
      p =>
        `${p.name} (${p.lane}, installation ${p.install}): ${p.peak} calls ${windowWords(p.key)}, at most ${p.max} (${p.source})`,
    );
}

/**
 * Round 172 (R172-3): the windows of the calibration installation — every window of every counterpart at its strictest
 * declared maximum, so a phase of the calibration ends where a pressed one would: watched after its maximum, or quiet.
 * No error window: the calibration sends no error, such a window never fills and would hold every phase until the deadline
 * — pressPlan lowers it from its declaration.
 *
 * @param {object[]} declared the counterparts of src/lib/api-limits.json
 * @returns {{ name: string, key: string, max: number }[]}
 */
function calibrationGroup(declared) {
  const group = [];
  for (const d of declared) {
    const strictest = new Map();
    for (const limit of d.limits.filter(l => !limitKey(l).endsWith(" errors"))) {
      strictest.set(limitKey(limit), Math.min(strictest.get(limitKey(limit)) ?? Infinity, limit.max));
    }
    for (const [key, max] of strictest) {
      group.push({ name: d.name, key, max });
    }
  }
  return group;
}

/**
 * Round 171: which windows the press installations lower, and to what. Per counterpart and window the most calls one lane
 * held in the calibration installation (round 172: the press play with the declared table — until then the installations
 * before the suite, whose outages and commands the press play never repeated); pressed is every window that held at least
 * two, to half of that — the
 * adapter's own demand stays twice the lowered maximum, a run that wants a few calls less still presses it. Group k
 * lowers the k-th window of every counterpart (shortest first): two windows of one counterpart in one installation would
 * let the stricter one bind and the other never fill; windows of different counterparts share it — a counterpart held
 * back delays no other (krobi 2026-10-07 10:12: "ein gerät darf niemals ein anderen blockieren"). An error window fills
 * only with errors, which a fixture never sends: it is lowered to half of its declared maximum and pressed in groups of
 * its own after the others, with a 500 to every call of its counterparts (the network hook's `500press`, R172-21: a
 * login no pressed window names keeps its real answer, so a login-first adapter reaches its data). A window longer than a press phase (an hour, a day) is measured within one phase (peaksOf with
 * PRESS_DEADLINE_MS, R171-49): an installation before the press lasts up to 790 s (lab run 20261107-185219-654623-hand),
 * half of what it held is more than one phase lets the adapter ask.
 *
 * @param {object[]} peaks peaksOf() over the judged installations
 * @param {object[]} declared the counterparts of src/lib/api-limits.json
 * @param {Set<string>} [called] the counterparts the calibration called (R172-20: a counterpart with error windows only
 *   has no peak without an error; without it, those with a peak)
 * @param {Record<string, string[]>} [shared] sharedCalls() of the calibration — counterparts one call fits together are
 *   never lowered in one installation (R173-12)
 * @returns {{ groups: { name: string, key: string, max: number, peak: number }[][], idle: string[], unreached: string[], missing: { name: string, key: string }[] }}
 *   idle: windows a lane never held two calls in, error windows declared below two — nothing to lower, the run's own
 *   demand holds them; unreached (R172-20): the windows of every counterpart the calibration never called — unproven,
 *   the suite is red on each; missing (R204-27): the same windows as `{ name, key }`, which another value of the settings
 *   may reach (settingsWays)
 */
function pressPlan(peaks, declared, called = new Set(peaks.map(p => p.name)), shared = {}) {
  const most = new Map();
  for (const p of peaks.filter(q => !q.key.endsWith(" errors"))) {
    const id = `${p.name}\u0000${p.key}`;
    most.set(id, Math.max(most.get(id) ?? 0, p.peak));
  }
  const byName = new Map();
  const errorsByName = new Map();
  const idle = [];
  const planned = new Set(most.keys());
  for (const [id, peak] of most) {
    const [name, key] = id.split("\u0000");
    if (peak < 2) {
      idle.push(`${name}: at most ${peak} call(s) ${windowWords(key)}`);
      continue;
    }
    byName.set(name, [...(byName.get(name) ?? []), { name, key, max: Math.floor(peak / 2), peak }]);
  }
  // the error windows of every counterpart the run called
  for (const d of declared.filter(e => called.has(e.name))) {
    const strictest = new Map();
    for (const limit of d.limits.filter(l => limitKey(l).endsWith(" errors"))) {
      strictest.set(limitKey(limit), Math.min(strictest.get(limitKey(limit)) ?? Infinity, limit.max));
    }
    for (const [key, declaredMax] of strictest) {
      planned.add(`${d.name}\u0000${key}`);
      if (declaredMax < 2) {
        idle.push(`${d.name}: at most ${declaredMax} call(s) ${windowWords(key)} declared`);
        continue;
      }
      errorsByName.set(d.name, [
        ...(errorsByName.get(d.name) ?? []),
        { name: d.name, key, max: Math.floor(declaredMax / 2), peak: declaredMax },
      ]);
    }
  }
  const order = key => (key === "concurrent" ? Infinity : Number.parseFloat(key));
  // R173-12: a window never shares its installation with another window of its counterpart, nor with one of a counterpart
  // a call of it fits too (sharedCalls names each pair both ways) — without such a pair group k holds the k-th window of
  // every counterpart
  const apart = (a, b) => a === b || (shared[a] ?? []).includes(b);
  const groupsOf = byWindows => {
    const groups = [];
    for (const windows of byWindows.values()) {
      windows.sort((a, b) => order(a.key) - order(b.key));
      let k = 0;
      for (const w of windows) {
        while ((groups[k] ?? []).some(other => apart(other.name, w.name))) {
          k++;
        }
        groups[k] = [...(groups[k] ?? []), w];
      }
    }
    return groups;
  };
  // R172-20 (2026-11-08: an SSDP search the fixture settings never start; krobi 14:07 asked why the adapter is not made to
  // keep to the standard): a window the calibration never called stays unproven — before, it left the plan without a word
  const missing = [];
  for (const d of declared) {
    for (const key of new Set(d.limits.map(limitKey))) {
      if (!planned.has(`${d.name}\u0000${key}`)) {
        missing.push({ name: d.name, key });
      }
    }
  }
  return {
    groups: [...groupsOf(byName), ...groupsOf(errorsByName)],
    idle,
    unreached: missing.map(unreachedLine),
    missing,
  };
}

/**
 * R172-20: the line of a window no calibration called.
 *
 * @param {{ name: string, key: string }} w the window
 * @returns {string} its line
 */
function unreachedLine(w) {
  return `${w.name}: no call ${windowWords(w.key)} in the calibration`;
}

/**
 * R204-27 (findings c475be7bb262, b31242b2f7f0, 7bb4c8a2454f, 83ae5459d22a — homeconnect 2026-12-17: the counterparts and
 * the datapoints of its app access reached neither the press suite nor the inventory nor G8; measured 2026-12-18 over
 * the fleet: 64 switches in the settings of 13 adapters, 59 of them only ever run on the fixture's value): every other
 * value of every switch of the settings page — each `checkbox`, `select` and `radio` of admin/jsonConfig.json whose key
 * the manifest's native carries. Way k sets every switch to its k-th other value, its last where it has fewer, so there
 * are as many ways as the switch with the most values has others; a checkbox is flipped in every way.
 *
 * @param {string} adapterDir the adapter
 * @param {Record<string, unknown>} fixture the native of the fixture (fixtureNative())
 * @returns {Record<string, unknown>[]} the values each way sets on top of the fixture's native
 */
function settingsWays(adapterDir, fixture) {
  const file = path.join(adapterDir, "admin", "jsonConfig.json");
  if (!fs.existsSync(file)) {
    return [];
  }
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  /** @type {Record<string, unknown>} */
  const native = JSON.parse(fs.readFileSync(path.join(adapterDir, "io-package.json"), "utf8")).native ?? {};
  const has = (/** @type {object} */ o, /** @type {string} */ key) => Object.prototype.hasOwnProperty.call(o, key);
  /** @type {(options: unknown) => unknown[]} */
  const values = options =>
    (Array.isArray(options) ? options : []).flatMap(o =>
      o && typeof o === "object" ? (Array.isArray(o.items) ? values(o.items) : has(o, "value") ? [o.value] : []) : [],
    );
  /** @type {{ key: string, others: unknown[] }[]} */
  const switches = [];
  /** @type {(items: unknown) => void} */
  const walk = items => {
    if (!items || typeof items !== "object" || Array.isArray(items)) {
      return;
    }
    for (const [key, item] of Object.entries(items)) {
      if (!item || typeof item !== "object") {
        continue;
      }
      if (item.items && typeof item.items === "object" && !Array.isArray(item.items)) {
        walk(item.items);
        continue;
      }
      if (!has(native, key)) {
        continue;
      }
      const now = has(fixture, key) ? fixture[key] : native[key];
      const others =
        item.type === "checkbox"
          ? [!now]
          : ["select", "radio"].includes(item.type)
            ? [...new Set(values(item.options))].filter(v => String(v) !== String(now))
            : [];
      if (others.length > 0) {
        switches.push({ key, others });
      }
    }
  };
  walk(config.items);
  const count = Math.max(0, ...switches.map(s => s.others.length));
  return Array.from({ length: count }, (_, k) =>
    Object.fromEntries(switches.map(s => [s.key, s.others[Math.min(k, s.others.length - 1)]])),
  );
}

/**
 * R204-73 (public-holidays, `schedule`): an adapter the host starts for one run — it does its work and stops itself. Its
 * own end is no crash and no stop to wait for; every other adapter that ends by itself broke off.
 *
 * @param {string} adapterDir the adapter
 * @returns {boolean} true for the `common.mode` `schedule` or `once`
 */
function endsItsRun(adapterDir) {
  const { common } = JSON.parse(fs.readFileSync(path.join(adapterDir, "io-package.json"), "utf8"));
  return ["schedule", "once"].includes(common?.mode);
}

/**
 * Whether the run ended as {@link endsItsRun} says: `this.stop()` ends the process with exit code 0 (js-controller
 * `_stop`); every other code and every signal broke it off.
 *
 * @param {{ adapterExit?: number | string }} harness the harness of the run
 * @param {string} adapterDir the adapter
 * @returns {boolean} true for the end of its own run
 */
function endedItsRun(harness, adapterDir) {
  return harness.adapterExit === 0 && endsItsRun(adapterDir);
}

/**
 * R204-27: a settings way in words, for a label.
 *
 * @param {Record<string, unknown>} way what settingsWays gave
 * @returns {string} `key=value, …`
 */
function wayWords(way) {
  return Object.entries(way)
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(", ");
}

/**
 * R204-27 (finding 53ed11ae0e25 of the lead, 2026-12-21: nut2 creates twelve variables writable with `enableSetVar` and
 * read-only as shipped — the inventory held the fixture's form, the other one was dropped): what the starts in the other
 * settings show beyond the inventory. An id the inventory lacks stands under its own name, another form of an id (its
 * `type`, or its `common` without name and description) under `<id> [<the way>]` — ioBroker allows no `[` in an id, and
 * the way's dots stand as `·`, so an id still splits at its dots. Each form of an id once, under the first way showing it.
 *
 * @param {Record<string, any>} inventory the objects of test/objects.inventory.json
 * @param {{ way: Record<string, unknown>, objects: Record<string, any> }[]} runs each way with the objects it left
 * @returns {Record<string, any>} the objects by key, sorted
 */
function otherSettingsObjects(inventory, runs) {
  const bare = (/** @type {any} */ obj) => {
    const common = { ...obj.common };
    delete common.name;
    delete common.desc;
    return { type: obj.type, common };
  };
  /** @type {Map<string, object[]>} */
  const forms = new Map(Object.entries(inventory).map(([id, obj]) => [id, [bare(obj)]]));
  /** @type {[string, any][]} */
  const found = [];
  for (const { way, objects } of runs) {
    for (const [id, obj] of Object.entries(objects)) {
      const held = forms.get(id) ?? [];
      if (held.some(form => isDeepStrictEqual(form, bare(obj)))) {
        continue;
      }
      found.push([held.length > 0 ? `${id} [${wayWords(way).replaceAll(".", "·")}]` : id, obj]);
      forms.set(id, [...held, bare(obj)]);
    }
  }
  return Object.fromEntries(found.sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * R204-27 (finding 53ed11ae0e25: homeconnect's app access without an app login asked no device, and the run was green):
 * whether a start reached none of the counterparts the adapter declares — such a run shows nothing of its settings.
 *
 * @param {object[]} calls the calls of the start (limitCalls)
 * @param {object[]} declared the counterparts of src/lib/api-limits.json
 * @returns {boolean} false for an adapter that declares none
 */
function reachedNoCounterpart(calls, declared) {
  return declared.length > 0 && !calls.some(c => declared.some(d => fits(c, d.match)));
}

/**
 * Round 173 (R173-12, govee 2026-11-10: its host-wide REST counterpart takes every call of its device-control counterpart):
 * the counterparts one call of the calibration fits together. Lowered in one installation, the wider window turns away
 * the calls the narrower one needs to reach its lowered maximum — "the press proved nothing", whatever the limiter does;
 * pressPlan keeps them apart.
 *
 * @param {object[]} declared the counterparts of src/lib/api-limits.json
 * @param {object[]} calls the calls of the calibration
 * @returns {Record<string, string[]>} per counterpart the others a call of it fits too
 */
function sharedCalls(declared, calls) {
  /** @type {Record<string, string[]>} */
  const shared = {};
  for (const d of declared) {
    const theirs = calls.filter(c => fits(c, d.match));
    shared[d.name] = declared.filter(e => e.name !== d.name && theirs.some(c => fits(c, e.match))).map(e => e.name);
  }
  return shared;
}

/** Round 171: whether a press group lowers error windows — its installation answers every call with a 500. */
function pressesErrors(group) {
  return group.some(w => w.key.endsWith(" errors"));
}

/**
 * Round 172 (R172-21, homeconnect 2026-11-08 15:29): the `match` of every counterpart an error press group presses —
 * the network hook's `500press` answers only the calls that fit one of them with a 500; a login, a token endpoint or
 * any other counterpart keeps its real answer.
 *
 * @param {object[]} declared the counterparts of src/lib/api-limits.json
 * @param {{ name: string }[]} group pressPlan().groups[k]
 */
function pressedMatches(declared, group) {
  return declared.filter(d => group.some(w => w.name === d.name)).map(d => d.match);
}

/**
 * Round 171: the verdict on one press installation — red when a lane held more than the lowered maximum (the limiter
 * did not keep it), when no lane reached it (the demand fell, the limit stays unproven), or when a process that called
 * a counterpart loaded no declaration (no `<pid>.limits` of the press hook).
 *
 * @param {object[]} calls limitCalls() of the press installation
 * @param {{ name: string, key: string, max: number, peak: number }[]} group pressPlan().groups[k]
 * @param {object[]} table the counterparts the installation's processes loaded
 * @param {string[]} unloaded the processes of the installation that called and wrote no `<pid>.limits`
 */
function pressVerdict(calls, group, table, unloaded) {
  const wrong = unloaded.map(pid => `process ${pid} called a counterpart and never loaded src/lib/api-limits.json`);
  const peaks = peaksOf(calls, () => table);
  for (const w of group) {
    const held = Math.max(0, ...peaks.filter(p => p.name === w.name && p.key === w.key).map(p => p.peak));
    const window = windowWords(w.key);
    // R171-49: a window longer than a phase was lowered from what one lane held within one phase (pressPlan)
    const span = Number.parseFloat(w.key) * 1000 > PRESS_DEADLINE_MS ? ` within ${PRESS_DEADLINE_MS / 1000} s` : "";
    const half = w.key.endsWith(" errors")
      ? `half of the declared ${w.peak}, a 500 to every call of the counterpart`
      : `half of ${w.peak}${span} in the calibration`;
    if (held > w.max) {
      wrong.push(`${w.name}: ${held} calls ${window} — the limiter let more through than the lowered maximum ${w.max}`);
    } else if (held < w.max) {
      wrong.push(
        `${w.name}: at most ${held} calls ${window}, never the lowered maximum ${w.max} (${half}) — the press proved nothing`,
      );
    }
  }
  return wrong;
}

/**
 * Round 171: whether a press phase is over — every pressed window that reached its lowered maximum was watched for one
 * more window after that (at most PRESS_DEADLINE_MS; concurrent: PRESS_QUIET_MS), and every window that never reached it
 * fell quiet for that same window — it emptied, the demand ended — after its counterpart's last call, or after
 * `quietFrom` while none came (at least PRESS_QUIET_MS). R171-49, lab run 20261107-185219-654623-hand: My.JDownloader is
 * asked every 30 s, both phases ended after PRESS_QUIET_MS between two of its cycles, none of its calls inside them.
 * The demand is twice the lowered maximum (pressPlan), so a limiter that keeps the window holds the rest back and its
 * counterpart falls quiet — silence after the maximum is the limiter at work, never the end: a limiter that frees the
 * window too early lets the held calls through inside that watched window.
 *
 * @param {object[]} calls limitCalls() of the phase, oldest first
 * @param {object[]} table the lowered counterparts (lowered())
 * @param {{ name: string, key: string, max: number }[]} group pressPlan().groups[k]
 * @param {number} now the moment asked (ms)
 * @param {number} [quietFrom] the moment the phase began to wait for silence (after a restart)
 */
function pressPhaseOver(calls, table, group, now, quietFrom) {
  return group.every(w => {
    const d = table.find(e => e.name === w.name);
    const limit = d?.limits.find(l => limitKey(l) === w.key);
    if (limit === undefined) {
      return true;
    }
    const theirs = calls.filter(c => fits(c, d.match));
    const lanes = new Map();
    for (const c of countedIn(theirs, w.key)) {
      const lane = laneOf(c, limit, d.match);
      lanes.set(lane, [...(lanes.get(lane) ?? []), c]);
    }
    const watch =
      w.key === "concurrent" ? PRESS_QUIET_MS : Math.min(Number.parseFloat(w.key) * 1000, PRESS_DEADLINE_MS);
    const reached = Math.min(...[...lanes.values()].map(sent => reachedAt(sent, w.key, w.max) ?? Infinity));
    if (Number.isFinite(reached)) {
      return now - reached >= watch;
    }
    const silentFrom = Math.max(quietFrom ?? -Infinity, theirs.at(-1)?.t ?? -Infinity);
    return Number.isFinite(silentFrom) && now - silentFrom >= Math.max(PRESS_QUIET_MS, watch);
  });
}

/**
 * Round 171: the calls the limits judge, each with its installation (round 113: `clearInstanceData` writes
 * `<time>.install`, a process belongs to the installation its first call falls in, the restarts the host plays in it
 * with it), its body (`<pid>.bodies`), its answer's status (`<pid>.answered`), its end (`<pid>.closed`) and its
 * process's last sign of life (`end`, for a call
 * that never ended — network hook sections 3 and 10) — every installation where the adapter has no PACING_HOOKS,
 * otherwise only the counted ones (round 123: the others ran with a widened budget).
 *
 * @param {string} dir RESOURCE_DIR
 * @param {object[]} all readCalls(from)
 * @param {boolean} pacing whether the adapter has PACING_HOOKS
 * @param {number} [from] the earliest call of interest (ms; 0: the whole run)
 */
function limitCalls(dir, all, pacing, from = 0) {
  const files = FS.readdirSync(dir);
  const marks = suffix => files.filter(f => f.endsWith(suffix)).map(f => Number(f.slice(0, -suffix.length)));
  const installs = marks(".install");
  const at = t => installs.filter(i => i <= t).length;
  const counted = new Set(marks(".counted").map(at));
  const pair = suffix => new Map(recordLines(dir, suffix, from).map(r => [`${r.pid} ${r.n}`, r]));
  const bodies = pair(".bodies");
  const closed = pair(".closed");
  const answers = pair(".answered");
  const calls = all.filter(c => !String(c.kind).startsWith("hang-"));
  const installOf = new Map();
  const lastSign = new Map();
  for (const c of calls) {
    installOf.set(c.pid, installOf.get(c.pid) ?? at(c.t));
    lastSign.set(c.pid, Math.max(lastSign.get(c.pid) ?? 0, c.t));
  }
  for (const pid of lastSign.keys()) {
    try {
      const beat = Number(FS.readFileSync(path.join(dir, `${pid}.alive`), "utf8"));
      lastSign.set(pid, Math.max(lastSign.get(pid), Number.isFinite(beat) ? beat : 0));
    } catch {
      // a process without the network hook has no pulse — its last call is its last sign
    }
  }
  return calls
    .filter(c => !pacing || counted.has(installOf.get(c.pid)))
    .map(c => ({
      ...c,
      install: installOf.get(c.pid),
      body: bodies.get(`${c.pid} ${c.n}`)?.body,
      status: answers.get(`${c.pid} ${c.n}`)?.status,
      closed: closed.get(`${c.pid} ${c.n}`)?.t,
      end: lastSign.get(c.pid),
    }));
}

/**
 * Round 171: the installation a moment belongs to — the number of `<time>.install` marks up to it.
 *
 * @param {string} dir RESOURCE_DIR
 * @param {number} t the moment (ms)
 */
function installAt(dir, t) {
  return FS.readdirSync(dir).filter(f => f.endsWith(".install") && Number(f.slice(0, -".install".length)) <= t).length;
}

/**
 * Round 171: the counterparts each installation's processes loaded — the table the press hook wrote as `<pid>.limits`,
 * otherwise the declaration itself.
 */
function tablesOf(dir, calls, declared) {
  const loaded = new Map();
  const seen = new Set();
  for (const c of calls) {
    if (loaded.has(c.install) || seen.has(c.pid)) {
      continue;
    }
    seen.add(c.pid);
    const file = path.join(dir, `${c.pid}.limits`);
    if (FS.existsSync(file)) {
      loaded.set(c.install, JSON.parse(FS.readFileSync(file, "utf8")));
    }
  }
  return install => loaded.get(install) ?? declared;
}

/**
 * Round 171: the declaration with the windows of one press group lowered — what press-hook.js hands the adapter (every
 * entry of a pressed window gets the lowered maximum).
 *
 * @param {object[]} declared the counterparts of src/lib/api-limits.json
 * @param {{ name: string, key: string, max: number }[]} group pressPlan().groups[k]
 */
function lowered(declared, group) {
  return declared.map(d => ({
    ...d,
    limits: d.limits.map(limit => {
      const w = group.find(g => g.name === d.name && g.key === limitKey(limit));
      return w === undefined ? limit : { ...limit, max: w.max };
    }),
  }));
}

/**
 * Round 171 (limits audit #30): the tests a run skipped — `this.skip()` in a hook, `it.skip`, a test without a body —
 * each judged nothing, and the run counted none of them as a failure.
 */
function skippedTests(suite) {
  return [
    ...suite.tests.filter(test => test.isPending()).map(test => test.fullTitle()),
    ...suite.suites.flatMap(skippedTests),
  ];
}

/**
 * D10 (round 173): what a writable datapoint without a value is written with where this file plays the writes itself —
 * the first entry of its list, false, its minimum (0 without one), an empty list or object as text (as the template's
 * commandValue, R173-48), else an empty text.
 *
 * @param {Record<string, any>} common the state's common
 */
function plainValue(common) {
  const states = common.states && typeof common.states === "object" ? common.states : {};
  const keys = Array.isArray(states) ? states.map(String) : Object.keys(states);
  if (keys.length > 0) {
    return common.type === "number" ? Number(keys[0]) : common.type === "boolean" ? keys[0] === "true" : keys[0];
  }
  if (common.type === "boolean") {
    return false;
  }
  if (common.type === "number") {
    return typeof common.min === "number" ? common.min : 0;
  }
  if (common.type === "array") {
    return "[]";
  }
  return common.type === "json" || common.type === "object" ? "{}" : "";
}

// D23 (round 187, R187-15, finding 8204263955b4): the admin's device manager talks to the adapter only through messages
// (@iobroker/dm-utils, common.supportedMessages.deviceManager), and no other suite sent one — a log line that only a
// dialog causes stayed outside the log watch (S8). The play sends what the admin's device manager sends
// (@iobroker/dm-gui-components 10.0.23: protocol/DmProtocolV1.js and DmProtocolV3.js, Communication.js, DeviceCard.js,
// DeviceControl.js), one message at a time, and gives each dialog the user's answer — a form at most DM_FORM_TRIES times
// in one action, then it is closed as the user closes it; an action still in its dialogs after DM_DIALOG_STEPS answers
// never ends.
const DM_DIALOG_STEPS = 20;
const DM_FORM_TRIES = 2;
const DM_BATCHES = 1000;
// the controls a card only shows (DeviceControl.js renders no input for them)
const DM_SHOWN_CONTROLS = new Set(["info", "divider", "header", "group"]);

/**
 * D23: what a form of the device manager is answered with — its own data (Communication.js; a value left undefined does
 * not survive the message), the first option of a select without a value, and DIALOG_SECRET in every password field, a
 * panel's or a tab's too.
 *
 * @param {any} form the form of a `form` answer of dm-utils (`schema`, `data`)
 * @returns {{ data: Record<string, unknown>, secrets: number }} the answer and how many password fields it filled
 */
function dialogAnswer(form) {
  /** @type {Record<string, unknown>} */
  const data = { ...form?.data };
  let secrets = 0;
  /** @param {any} items the fields of a schema or of a panel */
  const fill = items => {
    for (const [key, item] of Object.entries(items ?? {})) {
      if (!item || typeof item !== "object") {
        continue;
      }
      fill(item.items);
      if (item.type === "password") {
        data[key] = DIALOG_SECRET;
        secrets++;
      } else if (
        item.type === "select" &&
        data[key] === undefined &&
        Array.isArray(item.options) &&
        item.options.length
      ) {
        data[key] = item.options[0]?.value;
      }
    }
  };
  fill(form?.schema?.items);
  return { data, secrets };
}

/**
 * D23: the value one click or one move sends a control of a device card (DeviceControl.js `sendControl`) — a button
 * true, a switch or an icon the opposite of its state, a slider or a number its minimum, a select its first option, a
 * text or a color what it holds.
 *
 * @param {any} control a control of a device of dm:loadDevices
 */
function controlValue(control) {
  const now = control?.state?.val;
  switch (control?.type) {
    case "button":
      return true;
    case "switch":
    case "icon":
      return !now;
    case "slider":
    case "number":
      return typeof control.min === "number" ? control.min : 0;
    case "select":
      return Array.isArray(control.options) && control.options.length ? control.options[0]?.value : null;
    default:
      return now ?? "";
  }
}

/**
 * D23: the value an action asks before it runs (`inputBefore`, Communication.js `onShowInputOk`) — its default, else a
 * checkbox false, a number or slider its minimum, a select its first option, a text that may not stay empty a word.
 *
 * @param {any} input the action's `inputBefore`
 */
function inputValue(input) {
  if (input.defaultValue !== undefined && input.defaultValue !== "") {
    return input.defaultValue;
  }
  switch (input.type) {
    case "checkbox":
      return false;
    case "number":
    case "slider":
      return typeof input.min === "number" ? input.min : 0;
    case "select":
      return Array.isArray(input.options) && input.options.length ? input.options[0]?.value : "";
    default:
      return input.allowEmptyValue ? "" : "inventory";
  }
}

/**
 * D23: every message the admin's device manager sends, in its order — the instance's info; its devices (one batch with
 * API v1 and v2, the batches of dm:deviceLoadProgress with v3); the details of each device that shows a details button; the
 * state of each control bound to a state and its value; every action of the instance; the devices again (an action may
 * have added one) and every action of each device, its deletes last. An action whose button is a link or has no handler
 * (dm-utils sends it `disabled`) is no message.
 *
 * @param {(command: string, message: unknown, ms: number) => Promise<any>} send one message — resolves with its answer,
 *   rejects when none came within `ms`
 */
async function playDeviceManager(send) {
  const out = {
    played: 0,
    dialogs: 0,
    secrets: 0,
    /** @type {string[]} */ silent: [],
    /** @type {string[]} */ unended: [],
    /** @type {string[]} */ unplayed: [],
  };
  /**
   * @param {string} command the message
   * @param {unknown} message what it carries
   * @param {string} what what it asks, for a finding
   * @param {number} [ms] how long the play waits for its answer — ANSWER_MS, an action's own timeout when longer
   */
  const ask = async (command, message, what, ms = ANSWER_MS) => {
    try {
      const answer = await send(command, message, ms);
      out.played++;
      return answer;
    } catch {
      out.silent.push(`${command} ${what}`);
      return undefined;
    }
  };
  /**
   * @param {string} command dm:instanceAction or dm:deviceAction
   * @param {Record<string, unknown>} message the action
   * @param {string} what the action, for a finding
   * @param {any} action the button the action comes from
   */
  const act = async (command, message, what, action) => {
    const ms = Math.max(ANSWER_MS, typeof action.timeout === "number" ? action.timeout : 0);
    const sent = action.inputBefore ? { ...message, value: inputValue(action.inputBefore) } : message;
    let answer = await ask(command, { ...sent, timeout: action.timeout }, what, ms);
    let forms = 0;
    for (let step = 0; step < DM_DIALOG_STEPS; step++) {
      if (!answer || typeof answer !== "object" || answer.type === "result" || answer.origin === undefined) {
        return;
      }
      // a message or a progress is answered with its origin alone (Communication.js), as a closed form is
      /** @type {Record<string, unknown>} */
      const reply = { origin: answer.origin };
      out.dialogs++;
      if (answer.type === "form") {
        forms++;
        if (forms <= DM_FORM_TRIES) {
          const { data, secrets } = dialogAnswer(answer.form);
          reply.data = data;
          out.secrets += secrets;
        }
      } else if (answer.type === "confirm") {
        reply.confirm = true;
      }
      answer = await ask("dm:actionProgress", reply, `${what} after its ${answer.type}`, ms);
    }
    out.unended.push(what);
  };
  /** @param {any} list buttons of the instance or of a device */
  const buttons = list => (Array.isArray(list) ? list : []).filter(a => a && !a.disabled && !a.url && a.id);
  const info = await ask("dm:instanceInfo", undefined, "of the instance");
  if (!info || typeof info !== "object") {
    return out;
  }
  const loadDevices = async () => {
    // API v1 and v2: one batch (DmProtocolV1.js, V2 extends it); v3: batches while an answer adds devices
    if (info.apiVersion === "v1" || info.apiVersion === "v2") {
      const list = await ask("dm:listDevices", undefined, "of the instance");
      return Array.isArray(list) ? list : [];
    }
    const list = [];
    let answer = await ask("dm:loadDevices", undefined, "of the instance");
    for (let batch = 2; Array.isArray(answer?.add) && batch < DM_BATCHES; batch++) {
      list.push(...answer.add);
      if (!answer.next) {
        break;
      }
      answer = await ask("dm:deviceLoadProgress", answer.next, `batch ${batch} of the devices`);
    }
    return list;
  };
  /** @param {any} device a device of dm:loadDevices */
  const named = device => JSON.stringify(device?.id);
  for (const device of await loadDevices()) {
    if (device?.hasDetails === true) {
      await ask("dm:deviceDetails", device.id, `of the device ${named(device)}`);
    } else if (device?.hasDetails && typeof device.hasDetails === "object") {
      out.unplayed.push(`dm:deviceDetails of the device ${named(device)} (shown by a state or an object)`);
    }
    for (const control of Array.isArray(device?.controls) ? device.controls : []) {
      if (!control || DM_SHOWN_CONTROLS.has(control.type)) {
        continue;
      }
      const at = { deviceId: device.id, controlId: control.id };
      const what = `${control.id} of the device ${named(device)}`;
      if (control.stateId) {
        await ask("dm:deviceControlState", at, what);
      }
      await ask("dm:deviceControl", { ...at, state: controlValue(control) }, what);
    }
  }
  for (const action of buttons(info.actions)) {
    await act("dm:instanceAction", { actionId: action.id }, `the action ${action.id} of the instance`, action);
  }
  const devices = await loadDevices();
  const deletes = /** @type {[any, any][]} */ ([]);
  for (const device of devices) {
    for (const action of buttons(device?.actions)) {
      if (action.id === "delete" || action.icon === "delete") {
        deletes.push([device, action]);
        continue;
      }
      const what = `the action ${action.id} of the device ${named(device)}`;
      await act("dm:deviceAction", { deviceId: device.id, actionId: action.id }, what, action);
    }
  }
  for (const [device, action] of deletes) {
    const what = `the action ${action.id} of the device ${named(device)}`;
    await act("dm:deviceAction", { deviceId: device.id, actionId: action.id }, what, action);
  }
  return out;
}

module.exports = loudly(function fleetSuites(templateSuite, ctx) {
  const mutexProblem = workshopMutexProblem(ctx.ADAPTER_DIR);
  if (mutexProblem) {
    throw new Error(mutexProblem);
  }
  const suite = withProtocol(templateSuite);
  // Round 171 (limits audit #30): last in the harness span, after every suite — a skipped test, or a test run alone
  // (`.only`, every other one filtered out), left suites unjudged while the run ended green
  after(function () {
    // mocha's Suite#hasOnly (lib/suite.js), which @types/mocha does not declare
    let root = /** @type {(Mocha.Suite & { hasOnly(): boolean }) | undefined} */ (this.test?.parent);
    while (root?.parent) {
      root = /** @type {Mocha.Suite & { hasOnly(): boolean }} */ (root.parent);
    }
    assert.ok(!root?.hasOnly(), "a test or suite runs alone (.only) — every other test of the run judged nothing");
    const skipped = root ? skippedTests(root) : [];
    assert.deepStrictEqual(skipped, [], `tests the run skipped, each judged nothing:\n${skipped.join("\n")}`);
  });
  const {
    ADAPTER_DIR,
    ADAPTER,
    NS,
    FIRST_LANGUAGE,
    SECOND_LANGUAGE,
    NETWORK_HOOK,
    OUTAGE_FLAG,
    clearInstanceData,
    resetInstanceNative,
    fixtureNative,
    seedInstanceObjects,
    setSystemLanguage,
    playControllerRestarts,
    adapterEnv,
    feedFixtures,
    dumpObjects,
    dumpStates,
    withinDeadline,
    readCalls,
    RESOURCE_DIR,
    HANG_DEADLINE_MS,
    CHOSEN_ADDRESS,
    PACING_HOOKS,
    countThisInstallation,
    stopCounting,
  } = ctx;
  // round 165: every restart and wait of this file through the protocol, with its seconds — the starts and stops inside
  // them, like every other, at the harness (protocolHarness)
  const restartAsTheHost = (harness, ...rest) =>
    timed("restart", { why: rest[1] }, ctx.restartAsTheHost(harness, ...rest));
  const waitForAdapterWork = workWaitOf(ctx.waitForAdapterWork);
  // round 165: every record through recordLines — `from` bounds it to this suite (0: the whole run, RUN_WIDE)
  const netRecords = (from = 0) => recordLines(RESOURCE_DIR, ".net", from).filter(r => !r.hook);
  const FAULT_FLAG = path.join(RESOURCE_DIR, "fault");
  // network hook, section 4: `*` lets every counterpart hang
  const HANG_FILE = path.join(RESOURCE_DIR, "hang");
  // an adapter without a counterpart carries no network hook (counterpart.none in its sealed register, round 87)
  const NET = fs.existsSync(NETWORK_HOOK) ? [NETWORK_HOOK] : [];
  const noNet = what => {
    console.log(`      no test/network-hook.js — the adapter has no counterpart, ${what}`);
  };
  const httpCalls = (from, until = Infinity) =>
    readCalls(from).filter(c => c.kind === "http" && c.t >= from && c.t < until && !c.hook).length;
  // network hook: the JSON lines every process of the run wrote into RESOURCE_DIR/<pid><suffix>
  const probeLines = (suffix, from = 0) => recordLines(RESOURCE_DIR, suffix, from);
  const stateIds = objects => new Set(Object.keys(objects).filter(id => objects[id]?.type === "state"));
  // network hook, section 7: every HTTP request of the adapter with the fault it met
  const readRequests = (from, until = Infinity) =>
    recordLines(RESOURCE_DIR, ".requests", from).filter(r => r.t >= from && r.t < until);
  // round 177: every kind of JSON message (UDP, WebSocket, MQTT) a listener of the adapter got, with the fault it met
  const readMessages = from =>
    recordLines(RESOURCE_DIR, ".messages", from)
      .filter(r => r.t >= from)
      .map(r => ({ ...r, key: `message ${r.key}` }));
  // round 157 (fleet-suite audit F20): the processes that ran before a restart — what the dying one sends while it stops
  // is no answer of the restarted adapter; `from` the suite's first start — an earlier suite's process is no answer either
  const pidsOf = (suffix, from) =>
    new Set(recordFiles(RESOURCE_DIR, suffix, from).map(f => f.slice(0, -suffix.length)));
  const declared = readDeclarations(ADAPTER_DIR);
  const manifest = require(path.join(ADAPTER_DIR, "io-package.json"));
  const takesMessages = Boolean(manifest.common?.messagebox || manifest.common?.supportedMessages);
  const ownEnd = endsItsRun(ADAPTER_DIR);
  const own = l => l.from === `${ADAPTER}.0`;
  const loud = l => own(l) && !["debug", "silly"].includes(l.level);
  // D3 → D14: the error text of the cut connection test in the first language
  let firstLanguageError;

  // round 171 (yamaha 2026-11-07): a configured installation holds its devices as own objects (CLAUDE_PATTERNS.md § native
  // "Wohin", round 170) — the adapter seeds them after the native, before every fresh start; never on a running
  // installation (the group switches) and never in the upgrade suite, whose state seedPrevious lays
  async function start(harness, language, ...hooks) {
    clearInstanceData(harness);
    await resetInstanceNative(harness, await fixtureNative());
    await seedInstanceObjects(harness);
    await setSystemLanguage(harness, language);
    const restarts = playControllerRestarts(harness, null, ...hooks);
    await withinDeadline(
      harness.startAdapterAndWait(false, adapterEnv(...hooks)),
      FIRST_START_MS,
      "the adapter did not start",
    );
    await feedFixtures(harness);
    await restarts.done;
    await waitForAdapterWork(harness);
    return restarts;
  }

  // round 187 (D23): `ms` — a device manager action waits as long as its button says (`timeout`), ANSWER_MS at least
  function ask(harness, command, message, ms = ANSWER_MS) {
    const answer = new Promise(resolve => harness.sendTo(`${ADAPTER}.0`, command, message, resolve));
    return withinDeadline(answer, ms, `no answer to the message ${command}`);
  }

  // round 177 (the start-failure standard): a start that is to fail — prepared like `start` (`prepare` runs right before
  // it), started without the wait for a tree, held until the process ended or START_FAIL_MS ran out; what the verdicts of
  // the three start-failure suites read
  async function failingStart(harness, native, prepare = () => undefined) {
    clearInstanceData(harness);
    await resetInstanceNative(harness, native);
    await seedInstanceObjects(harness);
    await setSystemLanguage(harness, FIRST_LANGUAGE);
    prepare();
    const mark = startMark();
    await harness.startAdapter(adapterEnv(...NET));
    await waitWindow("a start that is to fail", START_FAIL_MS, () => harness.didAdapterStop(), 500);
    return { mark, ...endOf(harness) };
  }
  // round 177: what the process of ONE start wrote into RESOURCE_DIR — a file's time says only that it was written
  // since the mark, and an earlier start's file written in the same millisecond passes it; its name was there before.
  // Round 193 (P1): Linux stamps a file with the kernel's coarse clock, up to one tick behind `Date.now()` — a record
  // written right after the mark looked older than it and was dropped (measured 2026-12-01 in the Debian machine, two
  // start-failure suites red). The mark reaches back FILE_CLOCK_SLACK_MS; a file that was there before it is excluded
  // by its name all the same.
  const FILE_CLOCK_SLACK_MS = 50;
  const startMark = () => {
    let earlier = [];
    try {
      earlier = FS.readdirSync(RESOURCE_DIR);
    } catch {
      // no record of any process yet
    }
    return { since: Date.now() - FILE_CLOCK_SLACK_MS, earlier: new Set(earlier) };
  };
  const startLines = (suffix, mark) => probeLines(suffix, mark.since).filter(r => !mark.earlier.has(r.pid + suffix));
  const endOf = harness => ({
    stopped: harness.didAdapterStop(),
    exit: harness.adapterExit,
    errors: harness
      .getLogs()
      .filter(l => own(l) && l.level === "error")
      .map(l => l.message),
  });

  suite("a quiet run and a clean stop", getHarness => {
    let harness;
    let quiet;
    let objects;
    before(async function () {
      this.timeout(QUIET_WINDOW_MS + 240000);
      harness = getHarness();
      await start(harness, FIRST_LANGUAGE, ...NET);
      const line = harness.getLogs().length;
      if (ownEnd) {
        console.log(
          `      common.mode "${manifest.common.mode}" ends its own run — no quiet window, the suite waits for that end`,
        );
        await waitWindow("the adapter ends its own run", QUIET_WINDOW_MS, () => harness.didAdapterStop(), 500);
      } else {
        // round 157 (fleet-suite audit F13): a loud line is the verdict at once — only a quiet run needs the whole window
        await waitWindow("D7 a quiet run", QUIET_WINDOW_MS, () => harness.getLogs().slice(line).some(loud));
      }
      quiet = harness
        .getLogs()
        .slice(line)
        // the lines at info of a run that ends itself are its work, and js-controller's `Terminated (…)` at the end
        .filter(l => loud(l) && !(ownEnd && l.level === "info"))
        .map(l => `${l.level}: ${l.message}`);
      objects = await dumpObjects(harness);
    });

    it("logs nothing above debug once its start is done (D7)", function () {
      assert.deepStrictEqual(
        quiet,
        [],
        `log lines above debug in the ${QUIET_WINDOW_MS} ms after the start:\n${quiet.join("\n")}`,
      );
    });

    it("answers an unknown message with an error (D10)", async function () {
      this.timeout(ANSWER_MS + 5000);
      if (!takesMessages) {
        console.log("      the adapter takes no messages (no common.messagebox) — nothing to ask");
        return;
      }
      const answer = await ask(harness, "inventoryUnknownCommand", {});
      assert.ok(
        answer && typeof answer === "object" && typeof answer.error === "string" && answer.error.length > 0,
        `an unknown message got ${JSON.stringify(answer)} — an answer { error: "<text>" } is due`,
      );
    });

    it("lets every button fall back to false, confirmed (D9)", async function () {
      const buttons = Object.entries(objects)
        .filter(
          ([, o]) =>
            o.type === "state" && String(o.common?.role ?? "").startsWith("button") && o.common?.write === true,
        )
        .map(([id]) => id);
      this.timeout(PRESS_WINDOW_MS + buttons.length * 500 + 10000);
      const since = Date.now();
      // every button at once, one window for all — pressed one by one, 72 buttons took 18 minutes (homeconnect lab copy)
      for (const id of buttons) {
        await harness.states.setStateAsync(id, { val: true, ack: false });
      }
      let stuck = buttons;
      const gone = [];
      const fellBack = async () => {
        const now = await fallenBack(harness, stuck);
        stuck = now.stuck;
        gone.push(...now.gone);
        return stuck.length === 0;
      };
      await waitWindow("D9 every button falls back", PRESS_WINDOW_MS, fellBack, 500);
      if (gone.length > 0) {
        console.log(`      ${gone.length} button(s) deleted their own object with the press — carried out`);
        // round 174: the stop (D4) is judged on the tree that stands after the presses — taken before the stop, so an
        // object the adapter deletes while it stops still shows
        objects = await dumpObjects(harness);
      }
      // round 142: only a button that is red so far is pressed again alone — a press that falls back stays judged as
      // before; once more a full window after the last press, so a call a slow queue sent late still marks it sent
      this.timeout(stuck.length * PRESS_TRIES * (PRESS_ALONE_MS + 1000) + PRESS_WINDOW_MS + 10000);
      const dropped = [];
      let told = Date.now();
      for (const [i, id] of stuck.entries()) {
        if (await droppedPress(harness, id, { adapter: ADAPTER, readCalls, since })) {
          dropped.push(id);
        }
        // a line now and then: the harness watchdog ends a run that stays silent for 20 minutes
        if (Date.now() - told >= 30000) {
          console.log(`      D9: ${i + 1} of ${stuck.length} pressed alone`);
          told = Date.now();
        }
      }
      if (dropped.length > 0) {
        await waitWindow("D9 a late call of a dropped press", PRESS_WINDOW_MS);
        const after = await harness.states.getStates(dropped);
        const late = dropped.filter(
          (id, i) =>
            !(after[i]?.val === true && after[i]?.ack === false && after[i]?.from !== `system.adapter.${ADAPTER}.0`) ||
            readCalls(since).some(c => c.cause === id && c.t >= since),
        );
        stuck = stuck.filter(id => !dropped.includes(id) || late.includes(id));
        console.log(
          `      ${dropped.length - late.length} press(es) the adapter dropped itself stay unconfirmed (GV-13)`,
        );
      }
      const shown = [];
      for (const id of stuck) {
        const s = await harness.states.getStateAsync(id);
        shown.push(`${id} = ${JSON.stringify(s?.val)} ack ${s?.ack}`);
      }
      assert.deepStrictEqual(
        shown,
        [],
        `buttons that did not fall back to false with ack within ${PRESS_WINDOW_MS} ms — and reached a counterpart or were written by the adapter, so no dropped press:\n${shown.join("\n")}`,
      );
    });

    it("answers result while its counterpart is there and error while it is cut (D3)", async function () {
      const test = declared("connectionTest");
      if (test === null) {
        return;
      }
      assert.ok(
        test && typeof test.command === "string",
        "fleet.json suites.connectionTest is { command, message } or { none }",
      );
      assert.ok(
        NET.length > 0,
        "fleet.json suites.connectionTest declares a test, but the adapter carries no test/network-hook.js to cut its counterpart",
      );
      const spacing = spacingOf(test);
      this.timeout(3 * ANSWER_MS + 10000 + 2 * spacing);
      const there = await ask(harness, test.command, test.message ?? {});
      await waitWindow("D3 spacing", spacing);
      let cut;
      let again;
      fs.writeFileSync(OUTAGE_FLAG, "");
      try {
        cut = await ask(harness, test.command, test.message ?? {});
        // round 157 (fleet-suite audit F4): the same cut twice — D14 compares this text with the second language, and a
        // text with changing parts (a time, a counter) would differ there without a word translated
        await waitWindow("D3 spacing", spacing);
        again = await ask(harness, test.command, test.message ?? {});
      } finally {
        fs.rmSync(OUTAGE_FLAG, { force: true });
      }
      firstLanguageError = typeof cut?.error === "string" ? cut.error : undefined;
      assert.ok(
        there && there.result !== undefined && there.error === undefined,
        `with the counterpart there the test answered ${JSON.stringify(there)} — { result } is due`,
      );
      assert.ok(
        typeof cut?.error === "string" && cut.error.length > 0,
        `with every counterpart cut the test answered ${JSON.stringify(cut)} — a test that asks for real gets { error }`,
      );
      assert.strictEqual(
        again?.error,
        cut.error,
        "the cut test answered two different texts — D14 cannot tell a translation from a changing text",
      );
    });

    it("stops with every marker offline, every reason Unknown and the sums at zero (D4)", async function () {
      this.timeout(STOP_MS + 30000);
      if (ownEnd) {
        const what = harness.didAdapterStop()
          ? `ended with ${harness.adapterExit}`
          : `still runs ${QUIET_WINDOW_MS} ms after its start`;
        assert.ok(
          endedItsRun(harness, ADAPTER_DIR),
          `common.mode "${manifest.common.mode}" ends its own run, and the adapter ${what}`,
        );
      } else {
        await withinDeadline(harness.stopAdapter(), STOP_MS, "the adapter did not stop");
      }
      const states = await dumpStates(harness);
      const wrong = [];
      const val = id => states[id]?.val;
      if (`${NS}info.connection` in objects && val(`${NS}info.connection`) !== false) {
        wrong.push(`info.connection = ${JSON.stringify(val(`${NS}info.connection`))}, want false`);
      }
      for (const [id, o] of Object.entries(objects)) {
        if (o.type !== "state") {
          continue;
        }
        const rel = id.slice(NS.length);
        const role = String(o.common?.role ?? "");
        const leaf = rel.split(".").at(-1) ?? "";
        let want;
        if (role in STOPPED && rel !== "info.connection") {
          want = STOPPED[role];
        } else if (o.common?.type === "string" && REASON_LEAF.test(leaf) && rel.split(".").includes("info")) {
          want = "Unknown";
        } else if (SUM_ALL.test(rel)) {
          want = false;
        } else if (SUM_ONLINE.test(rel)) {
          want = 0;
        } else {
          continue;
        }
        if (val(id) !== want) {
          wrong.push(`${rel} = ${JSON.stringify(val(id))}, want ${JSON.stringify(want)}`);
        }
      }
      assert.deepStrictEqual(wrong, [], `after the stop:\n${wrong.join("\n")}`);
    });
  });

  suite("answers in the system language", getHarness => {
    let harness;
    let test;
    let there;
    let cut;
    before(async function () {
      this.timeout(240000 + 2 * ANSWER_MS + SPACING_CAP_MS);
      test = declared("connectionTest");
      if (test === null) {
        return;
      }
      harness = getHarness();
      await start(harness, SECOND_LANGUAGE, ...NET);
      // round 157 (fleet-suite audit F4): the test answers `result` first — a cut answer of a test not ready yet differs
      // from the first language for another reason than the language
      there = await ask(harness, test.command, test.message ?? {});
      await waitWindow("D14 spacing", spacingOf(test));
      fs.writeFileSync(OUTAGE_FLAG, "");
      try {
        cut = await ask(harness, test.command, test.message ?? {});
      } finally {
        fs.rmSync(OUTAGE_FLAG, { force: true });
      }
    });
    after(() => fs.rmSync(OUTAGE_FLAG, { force: true }));

    it("answers the cut connection test in other words than in the first language (D14)", function () {
      if (test === null) {
        return;
      }
      assert.ok(
        firstLanguageError !== undefined,
        'the test of D3 in "a quiet run and a clean stop" measured no error text to compare with',
      );
      assert.ok(
        there && there.result !== undefined && there.error === undefined,
        `with the counterpart there the test answered ${JSON.stringify(there)} in ${SECOND_LANGUAGE} — { result } is due`,
      );
      assert.ok(typeof cut?.error === "string" && cut.error.length > 0, `the cut test answered ${JSON.stringify(cut)}`);
      assert.notStrictEqual(
        cut.error,
        firstLanguageError,
        `the answer in ${SECOND_LANGUAGE} is the ${FIRST_LANGUAGE} text: ${cut.error}`,
      );
    });
  });

  suite("a group switch reports its balance", getHarness => {
    let harness;
    let switches;
    const lines = {};
    before(async function () {
      switches = declared("groupSwitches");
      if (switches === null) {
        return;
      }
      assert.ok(
        Array.isArray(switches) && switches.length > 0,
        "fleet.json suites.groupSwitches is a list of native keys or { none }",
      );
      this.timeout(switches.length * 120000 + 240000);
      harness = getHarness();
      await start(harness, FIRST_LANGUAGE);
      let native = await fixtureNative();
      for (const key of switches) {
        assert.strictEqual(
          typeof native[key],
          "boolean",
          `fleet.json suites.groupSwitches names ${key}, which is no boolean of the fixture native`,
        );
        native = { ...native, [key]: !native[key] };
        const before = stateIds(await dumpObjects(harness));
        await resetInstanceNative(harness, native);
        const line = harness.getLogs().length;
        await restartAsTheHost(harness, null, `for the group switch ${key}`);
        await waitForAdapterWork(harness);
        let seen = stateIds(await dumpObjects(harness));
        let still = 0;
        let paused = false;
        // the stillness counts the pauses only — the first answer, before any pause, compares nothing
        const settled = async () => {
          if (
            harness
              .getLogs()
              .slice(line)
              .some(l => own(l) && BALANCE_RE.test(l.message))
          ) {
            return true;
          }
          if (paused) {
            const now = stateIds(await dumpObjects(harness));
            still = sameIds(now, seen) ? still + 1 : 0;
            seen = now;
          }
          paused = true;
          return still >= SWITCH_STILL_POLLS;
        };
        await waitWindow(`D12 the tree settles after ${key}`, SWITCH_SETTLE_CAP_MS, settled);
        const after = stateIds(await dumpObjects(harness));
        lines[key] = {
          changed: [...after].filter(id => !before.has(id)).length + [...before].filter(id => !after.has(id)).length,
          found: harness
            .getLogs()
            .slice(line)
            .filter(l => own(l) && BALANCE_RE.test(l.message)),
        };
      }
    });

    it("logs one balance line when a flipped group switch changed datapoints, none when it changed none (D12)", function () {
      if (switches === null) {
        return;
      }
      // krobi 2026-08-26: one line per switch, silent at 0/0
      const wrong = Object.entries(lines)
        .filter(([, l]) => (l.changed > 0 ? l.found.length !== 1 || l.found[0].level !== "info" : l.found.length !== 0))
        .map(
          ([key, l]) =>
            `${key}: ${l.changed} datapoint(s) came or went, ${l.found.length} balance line(s)${l.found[0] ? ` at ${l.found[0].level}` : ""}`,
        );
      assert.deepStrictEqual(
        wrong,
        [],
        `a group switch logs exactly one info line "Object tree updated: created N datapoint(s), removed M datapoint(s)" when datapoints came or went, and none when nothing changed:\n${wrong.join("\n")}`,
      );
    });
  });

  suite("a renamed device keeps its name", getHarness => {
    let harness;
    let rename;
    let changed = [];
    before(async function () {
      this.timeout(360000);
      rename = declared("rename");
      if (rename === null) {
        return;
      }
      assert.strictEqual(
        rename,
        true,
        "fleet.json suites.rename is true (the fixture hooks honour INVENTORY_RENAME=1) or { none }",
      );
      harness = getHarness();
      await start(harness, FIRST_LANGUAGE);
      const names = objs =>
        Object.fromEntries(
          Object.entries(objs)
            .filter(([, o]) => o.type === "device" || o.type === "channel")
            .map(([id, o]) => [id, JSON.stringify(o.common?.name)]),
        );
      const before = names(await dumpObjects(harness));
      const renamed = async () => {
        const after = names(await dumpObjects(harness));
        return Object.keys(before).filter(id => id in after && after[id] !== before[id]);
      };
      process.env[RENAME_SWITCH] = "1";
      try {
        await restartAsTheHost(harness, null, "for the rename");
        await feedFixtures(harness);
        await waitForAdapterWork(harness);
        await waitWindow("D22 a renamed device follows", 10000, async () => (await renamed()).length > 0);
      } finally {
        delete process.env[RENAME_SWITCH];
      }
      changed = await renamed();
    });
    after(() => {
      delete process.env[RENAME_SWITCH];
    });

    it("carries the new name of a device the source renamed (D22)", function () {
      if (rename === null) {
        return;
      }
      assert.ok(
        changed.length > 0,
        `the fixture renamed a device (${RENAME_SWITCH}=1) and no device or channel name followed`,
      );
    });
  });

  // krobi 2026-10-16 07:36/07:38: a connection that shows true while no data arrives tells the user a lie — no
  // connection, then offline. info.connection tells whether data arrives; a rejected login that ends the data is no
  // connection, one the counterpart answers anyway (nut2 reads without authentication) is one.
  suite("a rejected login shows no connection", getHarness => {
    let harness;
    let reject;
    let verdict;
    before(async function () {
      this.timeout(360000);
      reject = declared("rejectLogin");
      if (reject === null) {
        return;
      }
      assert.strictEqual(
        reject,
        true,
        "fleet.json suites.rejectLogin is true (the fixture hooks honour INVENTORY_REJECT_LOGIN=1) or { none }",
      );
      harness = getHarness();
      const manifestIds = new Set((manifest.instanceObjects ?? []).map(o => `${NS}${o._id}`));
      process.env[REJECT_LOGIN_SWITCH] = "1";
      try {
        const since = Date.now();
        // no wait for a tree: after a rejected login none comes (red-proof run 2026-10-16 — the full start hung 6 min)
        clearInstanceData(harness);
        await resetInstanceNative(harness, await fixtureNative());
        await seedInstanceObjects(harness);
        await setSystemLanguage(harness, FIRST_LANGUAGE);
        const restarts = playControllerRestarts(harness, null, ...NET);
        await withinDeadline(
          harness.startAdapterAndWait(false, adapterEnv(...NET)),
          FIRST_START_MS,
          "the adapter did not start with its login rejected",
        );
        await restarts.done;
        await waitWindow("D11 no data after a rejected login", QUIET_WINDOW_MS);
        const objects = await dumpObjects(harness);
        const states = await dumpStates(harness);
        const stamps = await stampsOf(harness, Object.keys(states));
        const connection = states[`${NS}info.connection`];
        // data = a value the counterpart sent: a state outside the manifest and outside info, written in this start with
        // ack and not its default
        const data = Object.entries(states).filter(
          ([id, s]) =>
            id.startsWith(NS) &&
            !id.startsWith(`${NS}info.`) &&
            !manifestIds.has(id) &&
            s?.ack === true &&
            stamps[id] >= since &&
            !EMPTY.has(s.val) &&
            s.val !== objects[id]?.common?.def,
        );
        verdict = { connection: connection?.val, data: data.length };
      } finally {
        delete process.env[REJECT_LOGIN_SWITCH];
      }
    });
    after(() => {
      delete process.env[REJECT_LOGIN_SWITCH];
    });

    it("shows info.connection true only while data still arrives (D11)", function () {
      if (reject === null) {
        return;
      }
      console.log(
        `      after a rejected login: info.connection ${JSON.stringify(verdict.connection)}, ${verdict.data} value(s) from the counterpart`,
      );
      assert.ok(
        !(verdict.connection === true && verdict.data === 0),
        "info.connection is true after a rejected login although no data arrived — no connection, then offline",
      );
    });
  });

  // round 177 (the start-failure standard, krobi 2026-11-11 23:32 "yes, accept it like that"): wrong settings end the
  // start with one error line, a notification in the admin and exit code 11 — the controller starts the instance again only
  // when the user saves its settings or starts it. The settings the adapter refuses stand in fleet.json; the resource probe
  // notes every notification the adapter registers (<pid>.notifications, scope and category).
  suite("wrong settings end the start", getHarness => {
    let wrong;
    let verdict;
    before(async function () {
      this.timeout(START_FAIL_MS + 120000);
      wrong = declared("invalidSettings");
      if (wrong === null) {
        return;
      }
      assert.ok(
        wrong && typeof wrong === "object" && !Array.isArray(wrong) && Object.keys(wrong).length > 0,
        'fleet.json suites.invalidSettings is the native the adapter refuses ({ "<key>": <value>, … }) or { none }',
      );
      const harness = getHarness();
      const end = await failingStart(harness, { ...(await fixtureNative()), ...wrong });
      verdict = {
        ...end,
        notified: startLines(".notifications", end.mark).filter(
          n => n.scope === ADAPTER && n.category === SETTINGS_CATEGORY,
        ).length,
      };
    });

    it("ends with one error line, a notification and exit code 11 (start-failure standard)", function () {
      if (wrong === null) {
        return;
      }
      const settings = JSON.stringify(wrong);
      assert.ok(
        verdict.stopped,
        `still runs ${START_FAIL_MS} ms after a start with the settings ${settings} — wrong settings end the start (failStart of src/lib/start-failure.ts), never an empty shell`,
      );
      assert.strictEqual(
        verdict.exit,
        11,
        `ended with exit code ${verdict.exit} on the settings ${settings} — a settings error ends with 11, the controller waits for the user`,
      );
      assert.strictEqual(
        verdict.errors.length,
        1,
        `wrote ${verdict.errors.length} error lines on the settings ${settings} — exactly one says what is wrong and what to do: ${JSON.stringify(verdict.errors)}`,
      );
      assert.ok(
        verdict.notified > 0,
        `registered no notification ${ADAPTER}/${SETTINGS_CATEGORY} on the settings ${settings} — the user sees a settings error in the admin`,
      );
    });
  });

  // round 177: a stop during the start is no start failure — no error line, and no exit code 6, which the controller would
  // count as a crash. The stop goes out within 100 ms of the moment the resource probe notes `ready` (<pid>.ready, written
  // right before onReady runs): onReady has begun and, in most adapters, still awaits its first answers.
  suite("a stop during the start", getHarness => {
    let verdict;
    before(async function () {
      this.timeout(START_FAIL_MS + STOP_MS + 120000);
      const harness = getHarness();
      clearInstanceData(harness);
      await resetInstanceNative(harness, await fixtureNative());
      await seedInstanceObjects(harness);
      await setSystemLanguage(harness, FIRST_LANGUAGE);
      const mark = startMark();
      await harness.startAdapter(adapterEnv(...NET));
      await waitWindow(
        "the start emits ready",
        START_FAIL_MS,
        () => startLines(".ready", mark).length > 0 || harness.didAdapterStop(),
        100,
      );
      const ready = startLines(".ready", mark).length > 0 && !harness.didAdapterStop();
      if (ready) {
        await withinDeadline(harness.stopAdapter(), STOP_MS, "the stop during the start did not end");
      }
      verdict = { ready, ...endOf(harness) };
    });

    it("leaves no error line and no crash code (start-failure standard)", function () {
      assert.ok(
        verdict.ready,
        `never emitted ready within ${START_FAIL_MS} ms of a start with the fixture settings (exit code ${verdict.exit})`,
      );
      assert.deepStrictEqual(
        verdict.errors,
        [],
        "a stop during the start wrote error lines — a stop is no start failure (failStart with `stopping`: one debug line)",
      );
      assert.notStrictEqual(
        verdict.exit,
        6,
        "a stop during the start ended with exit code 6 — the controller counts that as a crash",
      );
    });
  });

  // round 177: the instance's data folder (common.dataFolder) is one of the adapter's own resources — one it cannot read
  // or write ends the start with one error line and exit code 6 (the controller tries again three times). Mode 000 on the
  // folder stops every read, write and listing below it; an adapter that touches it only later runs on, and then without
  // an error line. Root reads through mode 000: the suite refuses to judge as root.
  suite("a data folder it cannot use", getHarness => {
    const dataFolder = Boolean(manifest.common?.dataFolder);
    let blocked = "";
    let verdict;
    before(async function () {
      this.timeout(START_FAIL_MS + 120000);
      if (!dataFolder) {
        return;
      }
      assert.notStrictEqual(
        process.getuid?.(),
        0,
        "the run is root — mode 000 does not stop root, the suite judges nothing",
      );
      const harness = getHarness();
      assert.strictEqual(
        typeof harness.testDir,
        "string",
        "@iobroker/testing changed its testDir — the suite needs a new form",
      );
      blocked = path.join(harness.testDir, "iobroker-data", `${ADAPTER}.0`);
      verdict = await failingStart(harness, await fixtureNative(), () => {
        fs.mkdirSync(blocked, { recursive: true });
        fs.chmodSync(blocked, 0o000);
      });
    });
    after(() => {
      if (blocked) {
        try {
          fs.chmodSync(blocked, 0o700);
        } catch {
          // gone — nothing to give back
        }
      }
    });

    it("ends with one error line and exit code 6, never runs on after it failed there (start-failure standard)", function () {
      if (!dataFolder) {
        return;
      }
      if (verdict.stopped) {
        assert.strictEqual(
          verdict.exit,
          6,
          `ended with exit code ${verdict.exit} while its data folder could not be used — a resource of its own ends the start with 6`,
        );
        assert.strictEqual(
          verdict.errors.length,
          1,
          `wrote ${verdict.errors.length} error lines while its data folder could not be used — exactly one names what failed: ${JSON.stringify(verdict.errors)}`,
        );
      } else {
        assert.deepStrictEqual(
          verdict.errors,
          [],
          "runs on after error lines while its data folder could not be used — a data folder it cannot read or write ends the start (failStart, exit code 6)",
        );
      }
    });
  });

  suite("a counterpart that answers wrong or refuses", getHarness => {
    let harness;
    const verdicts = {};
    const counts = { start: 0 };
    // every object the adapter deletes while a wrong answer is played — a delete followed by a re-creation in the same
    // window leaves no trace in a before/after comparison (red-proof run 2026-10-16)
    const deletions = [];
    const writes = [];
    let refusedCalls = [];
    let errorCalls = [];
    let errorSince = 0;
    // A cloud adapter asks at its start, then rides an event stream (homeconnect: no HTTP call in two minutes of
    // running, lab 2026-10-16) — so every wrong answer meets a restart as the host plays it, as on a real host whose
    // cloud answers wrong while the adapter comes up. Round 174: and every restart plays the fixtures the clean start
    // played, so a request that only follows an incoming one meets the wrong answer too (feedAlongside).
    let fed = Promise.resolve();
    const feedEnds = what => {
      const played = fed;
      fed = Promise.resolve();
      return feedEnded(played, what);
    };
    before(async function () {
      this.timeout(
        6 * (START_MS + FAULT_CAP_MS + SETTLE_MS) +
          6 * START_MS +
          2 * BACKOFF_WINDOW_MS +
          ERROR_WINDOWS * ERROR_WINDOW_MS +
          240000,
      );
      if (NET.length === 0) {
        return;
      }
      harness = getHarness();
      const since = Date.now();
      await start(harness, FIRST_LANGUAGE, ...NET);
      counts.start = httpCalls(since);
      // round 177: a stream the adapter reads meets drifted JSON too — an adapter without an HTTP call still gets that play
      const cleanMessages = new Set(readMessages(since).map(r => r.key));
      counts.messages = cleanMessages.size;
      if (counts.start === 0 && counts.messages === 0) {
        return;
      }
      harness.on("objectChange", (id, obj) => {
        if (!obj && id.startsWith(NS)) {
          deletions.push([id, Date.now()]);
        }
      });
      harness.on("stateChange", (id, state) => {
        if (id === `system.adapter.${ADAPTER}.0.alive` && state?.from === "system.host.testing") {
          writes.push([GONE, false]);
        } else if (id.startsWith(NS) && state && state.from === `system.adapter.${ADAPTER}.0`) {
          writes.push([id, EMPTY.has(state.val)]);
        }
      });
      const cleanRequests = new Set(readRequests(since).map(r => r.key));
      const cleanStates = await dumpStates(harness);
      try {
        // round 163: the same restart with right answers, held until each value its new process emptied came back
        const cleanFrom = writes.length;
        await restartAsTheHost(harness, null, "with right answers", ...NET);
        const restarted = Date.now();
        await feedFixtures(harness);
        await waitWindow("D6 a restart with right answers settles", SETTLE_MS);
        await waitWindow(
          "D6 the restart's emptied values come back",
          restarted + START_MS - Date.now(),
          () => restartEmpties(cleanStates, writes.slice(cleanFrom)).waiting.length === 0,
        );
        const restart = restartEmpties(cleanStates, writes.slice(cleanFrom)).lead;
        for (const mode of counts.start > 0 ? ["500", "empty", "drift"] : ["drift"]) {
          const objects = await dumpObjects(harness);
          const states = await dumpStates(harness);
          fs.writeFileSync(FAULT_FLAG, mode);
          const at = Date.now();
          const from = writes.length;
          const old = new Set([...pidsOf(".requests", since), ...pidsOf(".messages", since)]);
          // a 500 and an empty 200 are HTTP answers; drift meets the messages of the clean start as well
          const clean = mode === "drift" ? new Set([...cleanRequests, ...cleanMessages]) : cleanRequests;
          await restartAsTheHost(harness, null, `with ${mode} answers`, ...NET);
          fed = feedAlongside(feedFixtures, harness);
          const met = () =>
            new Set(
              [...readRequests(at), ...(mode === "drift" ? readMessages(at) : [])]
                .filter(r => r.fault === mode && !old.has(r.pid))
                .map(r => r.key),
            );
          let seen = 0;
          let lastNew = Date.now();
          const faultMet = () => {
            const now = met();
            if (now.size > seen) {
              seen = now.size;
              lastNew = Date.now();
            }
            if ([...clean].every(key => now.has(key))) {
              return true;
            }
            // the idle end only once the verdict below is met: a retry slower than the idle window is no fault of the
            // adapter, and cutting the hold before it would judge one
            const judged = [...now].filter(key => clean.has(key)).length >= Math.min(2, clean.size);
            return judged && Date.now() - lastNew >= FAULT_IDLE_MS;
          };
          await waitWindow(`D6 every request met with ${mode} answers`, at + FAULT_CAP_MS - Date.now(), faultMet, 2000);
          const reached = [...met()].filter(key => clean.has(key));
          fs.rmSync(FAULT_FLAG, { force: true });
          await feedEnds(`${mode} answers`);
          await waitWindow(`D6 settles after ${mode} answers`, SETTLE_MS);
          const after = await dumpStates(harness);
          const live = await dumpObjects(harness);
          verdicts[mode] = {
            reached,
            clean: clean.size,
            running: harness.isAdapterRunning(),
            deleted: [
              ...new Set([
                ...Object.keys(objects).filter(id => !(id in live)),
                ...deletions.filter(([id, when]) => when >= at && id in objects).map(([id]) => id),
              ]),
            ],
            emptied: [
              ...new Set([
                ...emptiedOf(cleanStates, states, after),
                ...emptiedDuring(cleanStates, states, writes.slice(from), restart),
              ]),
            ],
          };
          if (!verdicts[mode].running) {
            return;
          }
        }
        // round 177: a 429 and a series of errors are HTTP answers — an adapter that only reads messages meets none
        if (counts.start === 0) {
          return;
        }
        fs.writeFileSync(FAULT_FLAG, "429");
        const t1 = Date.now();
        const before429 = pidsOf(".calls", since);
        await restartAsTheHost(harness, null, "with 429 answers", ...NET);
        fed = feedAlongside(feedFixtures, harness);
        const refusedNow = () =>
          readCalls(t1).filter(c => c.kind === "http" && !c.hook && c.t >= t1 && !before429.has(c.pid));
        await waitWindow(
          "D21 a retry after a 429",
          t1 + BACKOFF_WINDOW_MS - Date.now(),
          () => retryTooEarly(refusedNow()).length > 0,
        );
        refusedCalls = refusedNow();
        // the feed ends on right answers before the next play starts — left running it fed into the next restart
        fs.rmSync(FAULT_FLAG, { force: true });
        await feedEnds("429 answers");
        fs.writeFileSync(FAULT_FLAG, "500all");
        errorSince = Date.now();
        const before500 = pidsOf(".calls", since);
        await restartAsTheHost(harness, null, "with a 500 to every answer", ...NET);
        fed = feedAlongside(feedFixtures, harness);
        const errorsNow = () =>
          readCalls(errorSince).filter(c => c.kind === "http" && !c.hook && c.t >= errorSince && !before500.has(c.pid));
        await waitWindow(
          "D21 calls under a series of errors",
          errorSince + ERROR_WINDOWS * ERROR_WINDOW_MS - Date.now(),
          () =>
            backoffSettled(
              errorCountsByHost(errorsNow(), errorSince),
              Math.floor((Date.now() - errorSince) / ERROR_WINDOW_MS),
            ),
        );
        errorCalls = errorsNow();
      } finally {
        fs.rmSync(FAULT_FLAG, { force: true });
        // whichever play ended the suite: its feed ends before the next suite starts on a fresh database
        await feedEnds("the wrong answers");
      }
    });
    after(() => fs.rmSync(FAULT_FLAG, { force: true }));

    it("runs on and deletes or empties nothing on a 500, an empty 200 and drifted JSON (D6, C26b)", function () {
      if (NET.length === 0) {
        noNet("nothing to answer wrong");
        return;
      }
      if (counts.start === 0 && counts.messages === 0) {
        console.log("      the adapter makes no HTTP call and reads no JSON message — nothing to answer wrong");
        return;
      }
      const wrong = [];
      for (const [mode, v] of Object.entries(verdicts)) {
        console.log(
          `      ${mode}: ${v.reached.length} of ${v.clean} requests and messages of a clean start answered wrong`,
        );
        // past its first request: a login, a token or a discovery alone says nothing about the answers it acts on
        if (v.reached.length < Math.min(2, v.clean)) {
          wrong.push(
            `${mode}: the wrong answers reached ${v.reached.join(", ") || "no request"} of the ${v.clean} requests of a ` +
              "clean start — nothing past its first request was measured",
          );
        }
        if (!v.running) {
          wrong.push(`${mode}: the adapter stopped`);
        }
        wrong.push(...v.deleted.map(id => `${mode}: deleted ${id}`), ...v.emptied.map(id => `${mode}: emptied ${id}`));
      }
      assert.strictEqual(Object.keys(verdicts).length > 0, true, "no wrong answer was played");
      assert.deepStrictEqual(wrong, [], `while its counterpart answered wrong:\n${wrong.join("\n")}`);
    });

    it("waits the retry-after of a 429 before it calls that host again (D21)", function () {
      if (NET.length === 0) {
        noNet("nothing to refuse");
        return;
      }
      if (refusedCalls.length === 0) {
        console.log(`      no HTTP call in ${BACKOFF_WINDOW_MS} ms after a start answered with 429 — nothing to see`);
        return;
      }
      // network hook, section 7: every 429 says `retry-after: 97`; the calls of the first two seconds may be in flight
      // together, any later one before it ran out ignores the rate limit (mcm1957: 429 is a rate limit)
      const early = retryTooEarly(refusedCalls);
      assert.deepStrictEqual(early, [], `calls before the retry-after of a 429 ran out:\n${early.join("\n")}`);
    });

    it("calls a host less often from minute to minute under a series of errors (D21)", function () {
      if (NET.length === 0) {
        noNet("nothing to answer with errors");
        return;
      }
      // a 500 to every answer for four minutes: the first minute holds the start, the second against the fourth is the
      // verdict — a host the adapter calls at least twice in the second minute and as often or more in the fourth gets no
      // backoff; a host called less is not measured here (printed, not judged)
      const byHost = errorCountsByHost(errorCalls, errorSince);
      const steady = [];
      for (const [host, counts] of byHost) {
        console.log(`      ${host}: ${counts.join(" / ")} call(s) per minute under a 500 to every answer`);
        if (counts[1] >= 2 && counts[ERROR_WINDOWS - 1] >= counts[1]) {
          steady.push(`${host}: ${counts.join(" / ")} call(s) per minute`);
        }
      }
      if (byHost.size === 0) {
        console.log("      no HTTP call under a 500 to every answer — nothing to see");
      }
      assert.deepStrictEqual(
        steady,
        [],
        `calls that did not get fewer under a series of errors (no backoff):\n${steady.join("\n")}`,
      );
    });
  });

  suite("one device gone while the channel lives", getHarness => {
    let harness;
    let drop;
    let verdict;
    before(async function () {
      this.timeout(360000);
      drop = declared("dropDevice");
      if (drop === null) {
        return;
      }
      assert.strictEqual(
        drop,
        true,
        "fleet.json suites.dropDevice is true (with INVENTORY_DROP_DEVICE=1 the fixture hooks keep one device listed and let it answer nothing) or { none }",
      );
      harness = getHarness();
      await start(harness, FIRST_LANGUAGE);
      const objects = await dumpObjects(harness);
      const markers = Object.entries(objects)
        .filter(
          ([id, o]) => o.type === "state" && String(o.common?.role ?? "") in STOPPED && id !== `${NS}info.connection`,
        )
        .map(([id, o]) => [id, STOPPED[o.common.role]]);
      const before = await dumpStates(harness);
      process.env[DROP_DEVICE_SWITCH] = "1";
      try {
        await restartAsTheHost(harness, null, "for the dropped device");
        await feedFixtures(harness);
        await waitForAdapterWork(harness);
        await waitWindow("D6 one device gone", FAULT_HOLD_MS);
      } finally {
        delete process.env[DROP_DEVICE_SWITCH];
      }
      const states = await dumpStates(harness);
      const live = await dumpObjects(harness);
      const down = devicesOf(newlyDown(markers, before, states), objects);
      verdict = {
        reachable: devicesOf(upBefore(markers, before), objects).length,
        down,
        deleted: Object.keys(objects).filter(id => !(id in live)),
        connection: states[`${NS}info.connection`]?.val,
      };
    });
    after(() => {
      delete process.env[DROP_DEVICE_SWITCH];
    });

    it("shows only the dropped device unreachable and deletes nothing (D6)", function () {
      if (drop === null) {
        return;
      }
      assert.ok(
        verdict.reachable >= 2,
        "fewer than two devices reachable before the drop — dropDevice needs a fixture with two (one recorded offline counts not)",
      );
      assert.strictEqual(
        verdict.down.length,
        1,
        `devices that went unreachable with the drop (the dropped one must be reachable before it): ${verdict.down.join(", ") || "none"}`,
      );
      assert.deepStrictEqual(
        verdict.deleted,
        [],
        `objects deleted after one device was dropped:\n${verdict.deleted.join("\n")}`,
      );
      assert.strictEqual(verdict.connection, true, "info.connection is not true while the channel lives");
    });
  });

  // The hang suites of the template end a process before a hung call is due (homeconnect: a command hangs 30 s, then
  // the stop — red-proof run 2026-10-16), so this suite starts once with every counterpart hung and holds the process
  // until each call of the first window has ended or is open past the deadline (hangDecided, round 157); the verdict
  // reads its records and those the hang suites left in RESOURCE_DIR.
  suite("every call to a hung counterpart ends", getHarness => {
    let since;
    before(async function () {
      this.timeout(START_MS + HANG_DEADLINE_MS + HANG_SLACK_MS + 60000);
      if (NET.length === 0) {
        return;
      }
      const harness = getHarness();
      clearInstanceData(harness);
      await resetInstanceNative(harness, await fixtureNative());
      await seedInstanceObjects(harness);
      await setSystemLanguage(harness, FIRST_LANGUAGE);
      fs.writeFileSync(HANG_FILE, "*");
      since = Date.now();
      try {
        const restarts = playControllerRestarts(harness, null, ...NET);
        await withinDeadline(
          harness.startAdapterAndWait(false, adapterEnv(...NET)),
          FIRST_START_MS,
          "the adapter did not start with every counterpart hung",
        );
        await restarts.done;
        const started = Date.now();
        const cap = since + START_MS + HANG_DEADLINE_MS + HANG_SLACK_MS;
        const decided = () => {
          const state = hangDecided(
            readCalls(since).filter(c => c.t >= since),
            HANG_SLACK_MS,
            HANG_DEADLINE_MS,
            Date.now(),
          );
          return state === "decided" || (state === "none" && Date.now() >= started + HANG_SLACK_MS);
        };
        await waitWindow("D21 every hung call decided", cap - Date.now(), decided);
      } finally {
        fs.rmSync(HANG_FILE, { force: true });
      }
    });
    after(() => fs.rmSync(HANG_FILE, { force: true }));

    it("ends every call to a hung counterpart within the deadline (D21)", function () {
      if (NET.length === 0) {
        noNet("nothing to hang");
        return;
      }
      const own = readCalls(since).filter(c => c.t >= since && c.kind === "hang-start").length;
      if (own === 0) {
        console.log("      no call while every counterpart hung — nothing of its own to judge");
      }
      // Judged per process (<pid>.calls): a call the regular stop of its process cut off never ends either — only a
      // process that lived past start + deadline owes the end (lab run 2026-10-16). How long it lived is its pulse
      // (network hook, <pid>.alive): a process blocked on the hung call writes no record after it (red-proof run).
      const late = [];
      // every process of the run (RUN_WIDE "every")
      const byProcess = new Map();
      for (const c of recordLines(RESOURCE_DIR, ".calls")) {
        byProcess.set(c.pid, [...(byProcess.get(c.pid) ?? []), c]);
      }
      for (const [pid, calls] of byProcess) {
        let lastSeen = calls.at(-1)?.t ?? 0;
        try {
          const beat = Number(fs.readFileSync(path.join(RESOURCE_DIR, `${pid}.alive`), "utf8"));
          lastSeen = Math.max(lastSeen, Number.isFinite(beat) ? beat : 0);
        } catch {
          // a process without the network hook has no pulse — its records are all there is
        }
        const open = new Map();
        for (const c of calls) {
          const key = `${c.host} ${c.port}`;
          if (c.kind === "hang-start") {
            open.set(key, [...(open.get(key) ?? []), c.t]);
          } else if (c.kind === "hang-end") {
            const began = (open.get(key) ?? []).shift();
            if (began !== undefined && c.t - began > HANG_DEADLINE_MS) {
              late.push(`${key}: ended after ${c.t - began} ms`);
            }
          }
        }
        for (const [key, starts] of open) {
          late.push(...starts.filter(s => lastSeen > s + HANG_DEADLINE_MS).map(() => `${key}: never ended`));
        }
      }
      assert.deepStrictEqual(
        late,
        [],
        `calls to a hung counterpart that did not end within ${HANG_DEADLINE_MS} ms:\n${late.join("\n")}`,
      );
    });
  });

  // The template's suite "a command nobody answers stays unconfirmed" writes every writable state once, and the resource
  // probe notes each state the adapter's stateChange got: with that suite in the run this one has no start of its own and
  // reads the whole run. Round 173 (a responder without a counterpart, run 20261111-084613-771139-hand): an adapter
  // without a counterpart carries no such suite — nobody wrote, and a datapoint it subscribes and handles read "not
  // subscribed". Without that suite in the run this one starts the adapter itself, writes every writable datapoint once
  // (commandEveryWritable; one without a value gets plainValue) and reads from its own start on, no earlier suite.
  const COMMAND_SUITE = "a command nobody answers stays unconfirmed";
  suite("every writable datapoint reaches the adapter", getHarness => {
    const writable = () =>
      Object.entries(JSON.parse(fs.readFileSync(path.join(ADAPTER_DIR, "test", "objects.inventory.json"), "utf8")))
        .filter(([, o]) => o?.type === "state" && o.common?.write === true)
        .map(([id]) => id);
    // 0: the command suite wrote, somewhere in the run — else the start of this suite's own installation
    let since = 0;
    const handOver = () => {
      const delivered = new Set(probeLines(".delivered", since).map(r => r.id));
      return { delivered: delivered.size, missed: writable().filter(id => !delivered.has(id)) };
    };
    before(async function () {
      if (protocolledTitles.has(COMMAND_SUITE) || writable().length === 0) {
        return;
      }
      this.timeout(SETTLE_MS + 240000);
      const harness = getHarness();
      since = Date.now();
      await start(harness, FIRST_LANGUAGE);
      await commandEveryWritable(harness, plainValue);
      await waitWindow("D10 every write handed over", SETTLE_MS, () => handOver().missed.length === 0, 250);
    });

    it("hands every writable datapoint of the inventory to the adapter (D10)", function () {
      if (writable().length === 0) {
        console.log("      the inventory holds no writable datapoint — nothing to hand over");
        return;
      }
      const { delivered, missed } = handOver();
      assert.ok(
        delivered > 0,
        since === 0
          ? 'no write reached the adapter in this run — the suite "a command nobody answers stays unconfirmed" did not play its commands'
          : "none of this suite's own writes reached the adapter's stateChange",
      );
      assert.deepStrictEqual(
        missed,
        [],
        `writable datapoints whose write never reached the adapter's stateChange (not subscribed):\n${missed.join("\n")}`,
      );
    });
  });

  // Round 171 (krobi 2026-11-07 15:44/15:45): every window of every counterpart once more with a lowered maximum
  // (pressPlan) — a run below a limit proves nothing about the limiter that should keep it. One counted installation per
  // group, restarted like the host does after a change of the instance object, so a window longer than an installation
  // (a day) has to outlive the restart. No wait for fresh values: an adapter held back is what the suite plays.
  // Round 172 (yamaha 2026-11-08 10:44, dl-manager 10:47): the plan from what the press play itself asks — a counted
  // installation plays it with the declared table first (the calibration), and every window is lowered to half of what one
  // lane held there. Until then the windows were lowered from the highest peak of every installation before; a peak from an
  // outage (yamaha's YNCA connections and SSDP searches) or from commands (dl-manager's buttons, homeconnect's programs) lay
  // out of the press play's reach — "the press proved nothing", whatever the limiter did. The play: a fresh start with the
  // fixtures, one command to every writable datapoint, the counterparts gone and back, a restart like the host's.
  const API_LIMITS_FILE = path.join(ADAPTER_DIR, "src", "lib", "api-limits.json");
  const PRESS_FILE = path.join(RESOURCE_DIR, "press");
  // R172-21: the `match` of the counterparts an error press group presses (network hook, `500press`)
  const PRESS_ERRORS_FILE = path.join(RESOURCE_DIR, "press-errors");
  const declaredLimits = () => JSON.parse(fs.readFileSync(API_LIMITS_FILE, "utf8")).counterparts;
  // the end of a press phase (pressPhaseOver), asked against the lowered table of the group
  const pressedOrQuiet = (group, since, quietFrom) => () =>
    pressPhaseOver(
      limitCalls(RESOURCE_DIR, readCalls(since), false, since),
      lowered(declaredLimits(), group),
      group,
      Date.now(),
      quietFrom,
    );

  /**
   * R172-3: one command to every writable datapoint — a button pressed, every other one its own value once more; one
   * without a value gets none, unless `valueless` gives it one (D10 without the template's command suite, round 173).
   *
   * @param {any} harness the test harness
   * @param {(common: Record<string, any>) => string | number | boolean | undefined} [valueless] the value of a datapoint without one
   */
  async function commandEveryWritable(harness, valueless = () => undefined) {
    const objects = await dumpObjects(harness);
    for (const [id, o] of Object.entries(objects)) {
      if (o?.type !== "state" || o.common?.write !== true) {
        continue;
      }
      if (String(o.common?.role ?? "").startsWith("button")) {
        await harness.states.setStateAsync(id, { val: true, ack: false });
        continue;
      }
      const now = (await harness.states.getStateAsync(id))?.val ?? valueless(o.common);
      if (now !== null && now !== undefined) {
        await harness.states.setStateAsync(id, { val: now, ack: false });
      }
    }
  }
  // R172-3: the press play, one counted installation — the calibration plays it with the declared table, each press group
  // with its lowered one; every phase ends as pressPhaseOver says, asked against the table of that installation.
  // `mayHold`: a press group, whose adapter may hold its work back by a lowered window it keeps (R173-12); `native`
  // (R204-27): the settings of a way settingsWays named, else the fixture's
  async function playPress(
    harness,
    group,
    label,
    mayHold,
    native = /** @type {Record<string, unknown> | undefined} */ (undefined),
  ) {
    clearInstanceData(harness);
    countThisInstallation();
    const since = Date.now();
    await resetInstanceNative(harness, native ?? (await fixtureNative()));
    await seedInstanceObjects(harness);
    await setSystemLanguage(harness, FIRST_LANGUAGE);
    // R172-19 (lab run 20261108-131719-662636-hand): a press group plays on the harness the calibration stopped — the
    // host starts a stopped instance with `alive` false, and @iobroker/testing refuses a second start of one harness until
    // its exit marker is reset, as the template's restartAsTheHost does between its stop and its start
    if (harness.didAdapterStop()) {
      await harness.states.setState(`system.adapter.${ADAPTER}.0.alive`, {
        val: false,
        ack: true,
        from: "system.host.testing",
      });
      harness._adapterExit = undefined;
      assert.ok(
        !harness.didAdapterStop(),
        "@iobroker/testing changed its exit marker — the press play needs a new form",
      );
    }
    const restarts = playControllerRestarts(harness, null, PRESS_HOOK, ...NET);
    await withinDeadline(
      harness.startAdapterAndWait(false, adapterEnv(PRESS_HOOK, ...NET)),
      FIRST_START_MS,
      "the adapter did not start",
    );
    // F6 (round 204, finding o17b5789a75b; R173-12 came back — homeconnect 20261215-181854-703556-hand, "only 0 of 2
    // appliances came online" after 1:08:01): a press group answers its counterparts with a 500 or a lowered window the
    // adapter rightly keeps, so the feed may wait for an answer it never gets — it runs alongside as under every wrong
    // answer (feedAlongside, D6) and is awaited once the counterparts are back; the calibration answers right and awaits it
    const fed = mayHold ? feedAlongside(feedFixtures, harness) : undefined;
    if (!fed) {
      await feedFixtures(harness);
    }
    await restarts.done;
    // R173-12 (govee 2026-11-10: it subscribes at the end of its start, the calibration's commands came before and none
    // reached it): the commands after the adapter's work, as every other suite's start waits for it — a pressed adapter
    // may hold that work back by the window it keeps, which is what the play judges: its wait ends, the play goes on
    await waitForAdapterWork(harness).catch(err => {
      if (!mayHold) {
        throw err;
      }
      console.log(`      ${label}: the adapter held its work back — ${err.message}`);
    });
    await commandEveryWritable(harness);
    await waitWindow(
      `${label}: a start and one command to every writable datapoint`,
      PRESS_DEADLINE_MS,
      pressedOrQuiet(group, since),
    );
    const cut = Date.now();
    fs.writeFileSync(OUTAGE_FLAG, "");
    try {
      await waitWindow(`${label}: the counterparts gone`, PRESS_DEADLINE_MS, pressedOrQuiet(group, cut, cut));
    } finally {
      fs.rmSync(OUTAGE_FLAG, { force: true });
    }
    const back = Date.now();
    await waitWindow(`${label}: the counterparts back`, PRESS_DEADLINE_MS, pressedOrQuiet(group, back, back));
    if (fed) {
      await feedEnded(fed, `${label}: the press`);
    }
    await restartAsTheHost(harness, null, `${label}: a restart like the host's`, PRESS_HOOK, ...NET);
    // R173-12 (homeconnect 2026-11-10: "only 0 of 2 appliances came online" after it held its day window over the restart):
    // no fixtures fed after the restart — feeding may wait for fresh values, which a window the adapter rightly holds forbids
    const again = Date.now();
    await waitWindow(`${label}: after the restart`, PRESS_DEADLINE_MS, pressedOrQuiet(group, again, again));
    await withinDeadline(harness.stopAdapter(), STOP_MS, "the adapter did not stop");
    return { since, install: installAt(RESOURCE_DIR, since) };
  }

  suite("every limit holds when it is pressed", getHarness => {
    /** @type {{ groups: { name: string, key: string, max: number, peak: number }[][], idle: string[], unreached: string[], missing: { name: string, key: string }[] }} */
    let plan = { groups: [], idle: [], unreached: [], missing: [] };
    /** @type {{ group: { name: string, key: string, max: number, peak: number }[], native?: Record<string, unknown> }[]} */
    let presses = [];
    const pressed = [];
    // the suite's first start — its verdict reads its own installations only, never an earlier suite's (RUN_WIDE)
    let from = Infinity;
    before(async function () {
      if (NET.length === 0 || !fs.existsSync(API_LIMITS_FILE)) {
        return;
      }
      // F6 (round 204): a press group's feed may be awaited up to one START_MS after the counterparts are back
      const installation = FIRST_START_MS + 4 * PRESS_DEADLINE_MS + 2 * STOP_MS + START_MS + 60000;
      this.timeout(installation + 60000);
      const harness = getHarness();
      try {
        fs.rmSync(PRESS_FILE, { force: true });
        const calibration = await playPress(harness, calibrationGroup(declaredLimits()), "calibration", false);
        from = calibration.since;
        // what one lane held in the calibration, a window longer than a phase within one phase (R171-49)
        const measured = limitCalls(RESOURCE_DIR, readCalls(from), false, from).filter(
          c => c.install === calibration.install,
        );
        plan = pressPlan(
          peaksOf(measured, () => declaredLimits(), PRESS_DEADLINE_MS),
          declaredLimits(),
          new Set(
            declaredLimits()
              .filter(d => measured.some(c => fits(c, d.match)))
              .map(d => d.name),
          ),
          sharedCalls(declaredLimits(), measured),
        );
        presses = plan.groups.map(group => ({ group }));
        // R204-27: a window the fixture settings never reach is calibrated and pressed in the other values of the
        // settings (settingsWays), one calibration per way until every window is reached
        const windowId = (/** @type {{ name: string, key: string }} */ w) => `${w.name}\u0000${w.key}`;
        const fixture = await fixtureNative();
        const ways = plan.missing.length > 0 ? settingsWays(ADAPTER_DIR, fixture) : [];
        for (const [k, way] of ways.entries()) {
          if (plan.missing.length === 0) {
            break;
          }
          this.timeout((presses.length + k + 2) * installation + 60000);
          const native = { ...(await fixtureNative(way)), ...way };
          const calibration = await playPress(
            harness,
            calibrationGroup(declaredLimits()),
            `calibration, settings ${wayWords(way)}`,
            false,
            native,
          );
          const seen = limitCalls(RESOURCE_DIR, readCalls(calibration.since), false, calibration.since).filter(
            c => c.install === calibration.install,
          );
          const wayPlan = pressPlan(
            peaksOf(seen, () => declaredLimits(), PRESS_DEADLINE_MS),
            declaredLimits(),
            new Set(
              declaredLimits()
                .filter(d => seen.some(c => fits(c, d.match)))
                .map(d => d.name),
            ),
            sharedCalls(declaredLimits(), seen),
          );
          const open = new Set(plan.missing.map(windowId));
          const still = new Set(wayPlan.missing.map(windowId));
          presses.push(
            ...wayPlan.groups
              .map(group => group.filter(w => open.has(windowId(w))))
              .filter(group => group.length > 0)
              .map(group => ({ group, native })),
          );
          const names = new Set(plan.missing.filter(w => !still.has(windowId(w))).map(w => w.name));
          plan.idle.push(...wayPlan.idle.filter(line => names.has(line.split(": ")[0])));
          plan.missing = plan.missing.filter(w => still.has(windowId(w)));
          plan.unreached = plan.missing.map(unreachedLine);
        }
        this.timeout((presses.length + 1) * installation + 60000);
        for (const { group, native } of presses) {
          const press = {};
          for (const w of group) {
            press[w.name] = { ...press[w.name], [w.key]: w.max };
          }
          fs.writeFileSync(PRESS_FILE, JSON.stringify(press));
          if (pressesErrors(group)) {
            // R172-21 (homeconnect 2026-11-08 15:29): the 500 only to the calls of the pressed counterparts — a 500 to
            // every answer stopped a login-first adapter at its login, and its pressed error window never filled
            fs.writeFileSync(PRESS_ERRORS_FILE, JSON.stringify(pressedMatches(declaredLimits(), group)));
            fs.writeFileSync(FAULT_FLAG, "500press");
          }
          const { install } = await playPress(harness, group, "pressed", true, native);
          fs.rmSync(FAULT_FLAG, { force: true });
          fs.rmSync(PRESS_ERRORS_FILE, { force: true });
          pressed.push({ group, install });
        }
      } finally {
        fs.rmSync(PRESS_FILE, { force: true });
        fs.rmSync(FAULT_FLAG, { force: true });
        fs.rmSync(PRESS_ERRORS_FILE, { force: true });
        stopCounting();
      }
    });
    after(() => {
      fs.rmSync(PRESS_FILE, { force: true });
      fs.rmSync(FAULT_FLAG, { force: true });
      fs.rmSync(PRESS_ERRORS_FILE, { force: true });
      stopCounting();
    });

    it("holds every window of every counterpart at a lowered maximum", function () {
      if (NET.length === 0) {
        noNet("no limit to press");
        return;
      }
      if (!fs.existsSync(API_LIMITS_FILE)) {
        console.log("      no src/lib/api-limits.json — the adapter declares no counterpart (its sealed register)");
        return;
      }
      plan.idle.forEach(line => console.log(`      not pressed — ${line}`));
      assert.ok(
        plan.groups.length + plan.idle.length > 0,
        "the calibration called no declared counterpart — nothing measured, nothing pressed",
      );
      // R172-20: the press play starts the adapter with fixtureNative(); R204-27: a window those settings never reach
      // with every other value of the settings page (settingsWays) — what none of them reaches is unproven
      const wrong = plan.unreached.map(
        line => `${line} — never pressed, neither the fixture settings nor another value of its settings reach it`,
      );
      for (const { group, install } of pressed) {
        const calls = limitCalls(RESOURCE_DIR, readCalls(from), false, from).filter(c => c.install === install);
        const pids = [...new Set(calls.map(c => c.pid))];
        const unloaded = pids.filter(pid => !fs.existsSync(path.join(RESOURCE_DIR, `${pid}.limits`)));
        const table = tablesOf(RESOURCE_DIR, calls, lowered(declaredLimits(), group))(install);
        wrong.push(...pressVerdict(calls, group, table, unloaded).map(line => `installation ${install}: ${line}`));
      }
      assert.strictEqual(pressed.length, presses.length, "a press installation did not run to its end");
      assert.deepStrictEqual(wrong, [], `every declared window pressed at a lowered maximum:\n${wrong.join("\n")}`);
    });
  });

  // Round 157 (fleet-suite audit): the records of the WHOLE run, read after its last start — in the first suite they saw
  // only the stops and network records up to there; every later stop (language, group switch, rename, the six processes of
  // the wrong answers, the dropped device, the hang) went unjudged. No start of its own.
  // D23 (round 187, R187-15, finding 8204263955b4 of dl-Manager): every message of the admin's device manager, played as
  // the admin sends it (playDeviceManager) — no other suite sends one; the lines it causes reach the log watch of the
  // suite "the whole run" (S8), and what the user types into a password field comes as DIALOG_SECRET, which the probe
  // knows in every process
  suite("every device manager dialog runs to its end", getHarness => {
    const managed = manifest.common?.supportedMessages?.deviceManager === true;
    let play;
    before(async function () {
      this.timeout(FIRST_START_MS + 900000);
      if (!managed) {
        return;
      }
      const harness = getHarness();
      await start(harness, FIRST_LANGUAGE, ...NET);
      play = await playDeviceManager((command, message, ms) => ask(harness, command, message, ms));
    });

    it("answers every message of its device manager, and every dialog ends (D23)", function () {
      if (!managed) {
        console.log("      no device manager (common.supportedMessages.deviceManager) — nothing to play");
        return;
      }
      assert.ok(play, "the device manager was not played");
      const unplayed = play.unplayed.length > 0 ? `; not played: ${play.unplayed.join(", ")}` : "";
      console.log(
        `      played ${play.played} message(s) of the device manager, ${play.dialogs} dialog(s), ` +
          `${play.secrets} password field(s) answered${unplayed}`,
      );
      assert.deepStrictEqual(
        play.silent,
        [],
        `messages of the device manager without an answer (the admin shows "no response from the backend"):\n` +
          play.silent.join("\n"),
      );
      assert.deepStrictEqual(
        play.unended,
        [],
        `actions still in their dialogs after ${DM_DIALOG_STEPS} answers:\n${play.unended.join("\n")}`,
      );
    });
  });

  suite("the whole run", () => {
    it("writes nothing after its unload callback, in any stop of the run (D4)", function () {
      // resource probe: a write after the callback never reaches the database
      const records = probeLines(".unload");
      const late = [...new Set(records.filter(r => r.kind === "write").map(r => `${r.via} ${r.id}`))];
      if (!records.some(r => r.kind === "callback")) {
        console.log("      no stop of this run called its unload callback — js-controller ended it after stopTimeout");
      }
      assert.deepStrictEqual(
        late,
        [],
        `written after the unload callback (lost — callback() comes after the last write):\n${late.join("\n")}`,
      );
    });

    // Round 171: every limit over the whole run — the commands, the reports, the fleet suites and the press installations
    // too (until round 170 the template judged only the installations before its suite "one counterpart hangs")
    it("stays within every limit it declares, over the whole run", function () {
      if (!fs.existsSync(API_LIMITS_FILE)) {
        console.log("      no src/lib/api-limits.json — the adapter declares no counterpart (its sealed register)");
        return;
      }
      const calls = limitCalls(RESOURCE_DIR, readCalls(), PACING_HOOKS.length > 0);
      const over = overLimits(calls, tablesOf(RESOURCE_DIR, calls, declaredLimits()));
      assert.deepStrictEqual(over, [], `calls above a declared limit:\n${over.join("\n")}`);
    });

    it("sends no datagram to 255.255.255.255 — a broadcast comes from address and netmask (D17)", function () {
      const wide = [
        ...new Set(
          netRecords()
            .filter(r => r.kind === "send" && r.host === "255.255.255.255")
            .map(r => `port ${r.port}`),
        ),
      ];
      assert.deepStrictEqual(wide, [], `datagrams to the limited broadcast address:\n${wide.join("\n")}`);
    });

    it("names only the chosen address of this machine to others, else one of its own networks (D17)", function () {
      const records = netRecords();
      const adverts = records.filter(r => r.kind === "advertise");
      if (adverts.length === 0) {
        return;
      }
      // round 180: what an announcement may name is the fleet master's answer in the process that announced, which the
      // network hook writes beside each announcement — never a module of the adapter loaded into this process
      const bare = [...new Set(adverts.filter(r => !Array.isArray(r.announceable)).map(r => `${r.via} ${r.address}`))];
      assert.deepStrictEqual(
        bare,
        [],
        "names addresses of this machine from a process without the fleet master (src/lib/network-address.ts: " +
          `announceableNets, localNets — pull the master and announce through it):\n${bare.join("\n")}`,
      );
      const other = namedOff(records, CHOSEN_ADDRESS);
      assert.deepStrictEqual(
        other,
        [],
        `addresses of this machine named to others — not the chosen one (${CHOSEN_ADDRESS}) where only it is ` +
          `bound, else none of the announceable addresses of the interface it left through:\n${other.join("\n")}`,
      );
    });

    // Round 174 (the standard for secrets, S6/S7): the files every suite of the run left when it ended (finishSuite)
    it("keeps a secret encrypted in its data folder and none in its ioBroker file storage (S6, S7)", function () {
      const records = probeLines(".secrets");
      assert.ok(
        records.some(r => r.kind === "scan"),
        "no suite of this run had its files read — the data folder and the file storage stayed unjudged",
      );
      const found = [...new Set(records.filter(r => r.kind === "file").map(r => r.line))];
      assert.deepStrictEqual(
        found,
        [],
        `a secret the adapter learns or generates lies in a file of the instance's data folder, sealed by the master ` +
          `(src/lib/data-file.ts, its secret fields — a text the adapter encrypted itself is not that form), and ` +
          `never in the ioBroker file storage:\n${found.join("\n")}`,
      );
    });

    // Round 174 (S8, ioBroker.docs bestpractices.md: no credentials in the log, at no level): the resource probe knows
    // the clear texts of the process — the encrypted settings, and what went through encrypt and decrypt — and sees
    // every log call, below the instance's log level too
    it("names no secret in a log line, at any level (S8)", function () {
      const records = probeLines(".secrets");
      assert.ok(
        records.some(r => r.kind === "watch"),
        "no start of this run had its log watched — the log lines stayed unjudged",
      );
      console.log(`      ${watchedSecrets(records)}`);
      const found = [...new Set(records.filter(r => r.kind === "log").map(r => `${r.level}: ${r.what}`))];
      assert.deepStrictEqual(
        found,
        [],
        `log lines that carry the clear text of a secret (a line names that a secret is there, never the secret):\n${found.join("\n")}`,
      );
    });
  });
});
module.exports.loudly = loudly;
module.exports.workshopMutexProblem = workshopMutexProblem;
module.exports.withProtocol = withProtocol;
module.exports.timed = timed;
module.exports.workWaitOf = workWaitOf;
module.exports.waitWindow = waitWindow;
module.exports.spacingOf = spacingOf;
module.exports.newlyDown = newlyDown;
module.exports.upBefore = upBefore;
module.exports.emptiedOf = emptiedOf;
module.exports.devicesOf = devicesOf;
module.exports.stampsOf = stampsOf;
module.exports.droppedPress = droppedPress;
module.exports.fallenBack = fallenBack;
module.exports.feedAlongside = feedAlongside;
module.exports.feedEnded = feedEnded;
module.exports.hangDecided = hangDecided;
module.exports.errorCountsByHost = errorCountsByHost;
module.exports.backoffSettled = backoffSettled;
module.exports.emptiedDuring = emptiedDuring;
module.exports.restartEmpties = restartEmpties;
module.exports.retryTooEarly = retryTooEarly;
module.exports.namedOff = namedOff;
module.exports.sameIds = sameIds;
module.exports.privateHost = privateHost;
module.exports.fits = fits;
module.exports.limitKey = limitKey;
module.exports.skippedTests = skippedTests;
module.exports.laneOf = laneOf;
module.exports.heldAt = heldAt;
module.exports.heldPeak = heldPeak;
module.exports.reachedAt = reachedAt;
module.exports.peaksOf = peaksOf;
module.exports.overLimits = overLimits;
module.exports.pressPlan = pressPlan;
module.exports.sharedCalls = sharedCalls;
module.exports.calibrationGroup = calibrationGroup;
module.exports.settingsWays = settingsWays;
module.exports.wayWords = wayWords;
module.exports.endedItsRun = endedItsRun;
module.exports.otherSettingsObjects = otherSettingsObjects;
module.exports.reachedNoCounterpart = reachedNoCounterpart;
module.exports.pressVerdict = pressVerdict;
module.exports.pressPhaseOver = pressPhaseOver;
module.exports.pressesErrors = pressesErrors;
module.exports.pressedMatches = pressedMatches;
module.exports.countedIn = countedIn;
module.exports.windowWords = windowWords;
module.exports.PRESS_QUIET_MS = PRESS_QUIET_MS;
module.exports.limitCalls = limitCalls;
module.exports.installAt = installAt;
module.exports.tablesOf = tablesOf;
module.exports.lowered = lowered;
module.exports.recordFiles = recordFiles;
module.exports.jsonLines = jsonLines;
module.exports.recordLines = recordLines;
module.exports.stateText = stateText;
module.exports.leftBehind = leftBehind;
module.exports.tally = tally;
module.exports.plainValue = plainValue;
module.exports.SECRET_NAME_PHRASES = SECRET_NAME_PHRASES;
module.exports.secretFields = secretFields;
module.exports.secretFileFindings = secretFileFindings;
module.exports.watchedSecrets = watchedSecrets;
module.exports.dialogAnswer = dialogAnswer;
module.exports.controlValue = controlValue;
module.exports.inputValue = inputValue;
module.exports.playDeviceManager = playDeviceManager;
// Round 165: the suites that judge the records of the whole run — pre-release.py's run of single suites reads it through
// scripts/inventory-suites.mjs. "every" judges each record of every process (it runs along with every partial run, and a
// move of its own code runs D06 whole); a list names the suites whose records it needs (it runs with them, and they with
// it). Every other suite that reads an earlier suite's records needs every suite before it. Round 173: a listed suite
// the template does not carry is no source — the suite that names it plays that part itself and reads its own start
// only (D10 without the command suite); with no source left it is a suite like every other.
module.exports.RUN_WIDE = {
  "every call to a hung counterpart ends": "every",
  "every writable datapoint reaches the adapter": ["a command nobody answers stays unconfirmed"],
  "the whole run": "every",
};
