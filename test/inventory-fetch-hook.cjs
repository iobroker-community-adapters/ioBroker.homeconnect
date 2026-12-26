"use strict";
// Loaded into the ADAPTER process via NODE_OPTIONS=--require (test/inventory.js).
// Replaces global fetch with a routing table over test/fixtures/inventory/*.json and
// REFUSES every unknown address: no call leaves this machine, and a forgotten route
// surfaces as an error instead of silently going to the real Home Connect cloud.
// The adapter knows nothing about this hook; its pace is test/inventory-pacing-hook.cjs's business.
const fs = require("node:fs");
const path = require("node:path");

const BASE = "https://api.home-connect.com";
// The services of the Home Connect app, asked in the app access only (native.accessMode "app").
const SERVICES = "https://eu.services.home-connect.com";
const DIR = path.join(__dirname, "fixtures", "inventory");
// Round 123 (INVENTORY_COUNTED, set by adapterEnv in test/inventory.js): an installation the limit tests judge gets a
// smaller account — at Home Connect's own 50 per minute the full one needs over a thousand requests, more than a day allows.
const LIMIT_ACCOUNT = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "limit-account.json"), "utf8"));
const NAMES = fs
  .readdirSync(DIR)
  .filter(f => f.endsWith(".json"))
  .map(f => f.replace(".json", ""))
  .filter(name => process.env.INVENTORY_COUNTED !== "1" || LIMIT_ACCOUNT.includes(name))
  .sort();

// The switches of the fleet suites (test/fleet-suites.js, fleet.json `suites`): the account renames its appliances
// (INVENTORY_RENAME), one appliance drops off the account's connection (INVENTORY_DROP_DEVICE: listed, not connected —
// switched off or out of Wi-Fi), the token endpoint refuses the sign-in (INVENTORY_REJECT_LOGIN).
const RENAMED = process.env.INVENTORY_RENAME === "1";
const DROPPED = process.env.INVENTORY_DROP_DEVICE === "1";
const REJECTED = process.env.INVENTORY_REJECT_LOGIN === "1";

const OPERATION_STATE = "BSH.Common.Status.OperationState";

/**
 * haId → fixture, and the appliance record the account lists for it. The file name makes the identity, the fixture's
 * `type` the appliance type: a type may have a second appliance under another file name.
 */
const FIXTURES = new Map();
const APPLIANCES = [];
for (const name of NAMES) {
  const fixture = JSON.parse(fs.readFileSync(path.join(DIR, `${name}.json`), "utf8"));
  // Deterministic identity: the folder id is the model code (vib) plus the haId's last four characters.
  const haId = `SIEMENS-HCFIX${name.toUpperCase()}-0001`;
  FIXTURES.set(haId, fixture);
  APPLIANCES.push({
    haId,
    name: RENAMED ? `Renamed ${name}` : `Fixture ${name}`,
    type: fixture.type,
    brand: "Siemens",
    vib: `HCFIX${name}`,
    enumber: `HCFIX${name}/01`,
    connected: !(DROPPED && APPLIANCES.length === 0),
  });
}

/** What the app's services answer: descriptions, cameras, favourites and pictures. */
const APP = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "app-services.json"), "utf8"));

// test/inventory.js `feedReservedNames`: while this flag stands, the account lists one more appliance whose model is
// `info` and whose haId carries no letter or digit — without the adapter's guard its id would be exactly `info`. The
// open event stream announces it with a PAIRED event, as Home Connect does for a newly paired appliance.
const RESERVED_FLAG = path.join(process.env.RESOURCE_PROBE_DIR || __dirname, "reserved-names");
const RESERVED = {
  haId: "--",
  name: "info",
  type: "Washer",
  brand: "Siemens",
  vib: "info",
  enumber: "info/01",
  connected: true,
};
FIXTURES.set(RESERVED.haId, JSON.parse(fs.readFileSync(path.join(DIR, "Washer.json"), "utf8")));
const listed = () => (fs.existsSync(RESERVED_FLAG) ? [...APPLIANCES, RESERVED] : APPLIANCES);

const json = (data, status = 200) =>
  new Response(JSON.stringify({ data }), { status, headers: { "content-type": "application/vnd.bsh.sdk.v1+json" } });
const bshError = (key, status) =>
  new Response(JSON.stringify({ error: { key } }), { status, headers: { "content-type": "application/json" } });

/**
 * The endless event stream: one KEEP-ALIVE, then quiet until the adapter aborts (a PAIRED once the reserved flag stands).
 *
 * @param {AbortSignal | null | undefined} signal the adapter's abort signal of the request (fetch's init allows null)
 * @returns {Response} the streaming answer
 */
function eventStream(signal) {
  let watch;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("event:KEEP-ALIVE\ndata:\n\n"));
      watch = setInterval(() => {
        if (fs.existsSync(RESERVED_FLAG)) {
          clearInterval(watch);
          const data = JSON.stringify({ haId: RESERVED.haId, items: [] });
          controller.enqueue(new TextEncoder().encode(`event:PAIRED\nid:${RESERVED.haId}\ndata:${data}\n\n`));
        }
      }, 250);
      const close = () => {
        clearInterval(watch);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };
      if (signal) {
        signal.addEventListener("abort", close, { once: true });
      }
    },
    cancel() {
      clearInterval(watch);
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/**
 * Answer one request from the fixtures.
 *
 * @param {string} url the full request URL
 * @param {RequestInit} init the fetch init (method, signal)
 * @returns {Response|undefined} the answer, or undefined for an unknown route
 */
function route(url, init) {
  const { pathname } = new URL(url);
  const method = (init && init.method) || "GET";

  if (pathname === "/security/oauth/device_authorization") {
    // interval 0 → the adapter falls back to its 5 s default; the sign-in flow runs for real.
    return new Response(
      JSON.stringify({
        device_code: "FIXTURE-DEVICE-CODE",
        user_code: "FIX-1234",
        verification_uri: "https://fixture.invalid/pair",
        verification_uri_complete: "https://fixture.invalid/pair?code=FIX-1234",
        interval: 0,
        expires_in: 600,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (pathname === "/security/oauth/token") {
    if (REJECTED) {
      return new Response(
        JSON.stringify({ error: "access_denied", error_description: "The user denied the request" }),
        {
          status: 401,
          headers: { "content-type": "application/json" },
        },
      );
    }
    return new Response(
      JSON.stringify({
        access_token: "FIXTURE-ACCESS-TOKEN",
        refresh_token: "FIXTURE-REFRESH-TOKEN",
        expires_in: 86400,
        scope: "IdentifyAppliance Monitor Settings Control",
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (pathname === "/api/homeappliances/events") {
    return eventStream(init && init.signal);
  }
  if (pathname === "/api/homeappliances") {
    return json({ homeappliances: listed() });
  }

  const m = /^\/api\/homeappliances\/([^/]+)(\/.*)?$/.exec(pathname);
  if (!m) {
    return undefined;
  }
  const fixture = FIXTURES.get(decodeURIComponent(m[1]));
  if (!fixture) {
    return bshError("SDK.Error.HomeApplianceNotFound", 404);
  }
  const sub = m[2] || "";
  if (sub === "") {
    return json(listed().find(a => a.haId === decodeURIComponent(m[1])));
  }
  if (sub === "/status") {
    return json({ status: fixture.status });
  }
  if (sub === "/settings") {
    // The LIST carries no constraints — measured at a live installation on
    // 2026-09-12: every settings datapoint had `unit` but no min/max/step, and a
    // writable enum had exactly one candidate value (its own). Serving the full
    // entry here made the inventory look healthier than the cloud is, which is
    // what hid the missing single-endpoint fetch for eight releases. `unit` stays
    // (it IS in the list); the fixtures keep being the source for both answers.
    return json({ settings: fixture.settings.map(({ constraints: _drop, ...rest }) => rest) });
  }
  if (sub.startsWith("/settings/")) {
    const key = decodeURIComponent(sub.slice("/settings/".length));
    const setting = fixture.settings.find(s => s.key === key);
    if (!setting) {
      return bshError("SDK.Error.SettingNotFound", 404);
    }
    return json(setting);
  }
  if (sub === "/commands") {
    return json({ commands: fixture.commands });
  }
  if (sub === "/programs/available") {
    if (fixture.programs.length === 0) {
      return bshError("SDK.Error.UnsupportedOperation", 409);
    }
    return json({ programs: fixture.programs.map(key => ({ key })) });
  }
  if (sub.startsWith("/programs/available/")) {
    const key = decodeURIComponent(sub.slice("/programs/available/".length));
    if (!fixture.programs.includes(key)) {
      return bshError("SDK.Error.ProgramNotAvailable", 409);
    }
    // Every program of an appliance declares the same option set here — the
    // adapter builds the union across programs, which is what the tree shows.
    return json({ key, options: fixture.programOptions });
  }
  if (sub === "/programs/selected") {
    if (fixture.programs.length === 0) {
      return bshError("SDK.Error.NoProgramSelected", 404);
    }
    // The run values come with the selected program, as the real cloud sends them (decision 49) — never in a
    // program definition — and with them the value of every option the program is set to.
    return json({ key: fixture.programs[0], options: fixture.selectedOptions || [] });
  }
  if (method === "PUT" || method === "DELETE") {
    // Every write is taken, like the cloud does — starting and stopping a program included (PUT/DELETE on
    // /programs/active). A 204 carries no body: `new Response("", …)` throws "Invalid response status code 204".
    return new Response(null, { status: 204 });
  }
  if (sub === "/programs/active") {
    // An appliance with a program stands in Pause: only a program under way shows its remaining time and progress
    // (C-01), and in Pause no time counts by the appliance's type. Where a fixture says `<time>.AutoCounting`, that alone
    // decides (decision 53): there the adapter counts on in Pause too. Washer, washer-dryer, dryer and dishwasher send
    // their times themselves, their fixtures say false.
    if (fixture.status.some(s => s.key === OPERATION_STATE && s.value.endsWith(".Pause"))) {
      return json({ key: fixture.programs[0], options: fixture.selectedOptions || [] });
    }
    return bshError("SDK.Error.NoProgramActive", 404);
  }
  return undefined;
}

/**
 * A ZIP archive with its members stored, as far as the adapter's reader needs one (no checksums).
 *
 * @param {[string, string][]} members name and text of each member
 * @returns {Buffer} the archive
 */
function zipOf(members) {
  const locals = [];
  const entries = [];
  let offset = 0;
  for (const [name, text] of members) {
    const data = Buffer.from(text, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, Buffer.from(name), data);
    entries.push(entry, Buffer.from(name));
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(entries);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/**
 * An appliance's own description: every event of its type and, where the fixture gives it one, its camera.
 *
 * @param {string} type the appliance type
 * @returns {Buffer} the archive
 */
function descriptionOf(type) {
  const events = APP.events[type] || [];
  const uid = i => (0x2000 + i).toString(16);
  const features = [...events, ...(APP.cameras[type] || [])];
  return zipOf([
    [
      `${type}_FeatureMapping.xml`,
      `<featureMappingFile><featureDescription>${features
        .map((key, i) => `<feature refUID="${uid(i)}">${key}</feature>`)
        .join("")}</featureDescription></featureMappingFile>`,
    ],
    [
      `${type}_DeviceDescription.xml`,
      `<device>${features
        .map((_key, i) => `<${i < events.length ? "event" : "status"} uid="${uid(i)}"/>`)
        .join("")}</device>`,
    ],
  ]);
}

/**
 * Answer one request to the app's services from the fixtures.
 *
 * @param {string} url the full request URL
 * @returns {Response|undefined} the answer, or undefined for an unknown route
 */
function serviceRoute(url) {
  const { pathname } = new URL(url);
  const plain = body =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const bytes = data =>
    new Response(new Uint8Array(data), { status: 200, headers: { "content-type": "application/octet-stream" } });
  const haIdOf = type => listed().find(a => a.type === type)?.haId;

  if (pathname === "/api/favorites/v2/favorites") {
    return plain(
      APP.favorites.map(({ type, command, ...favorite }) => ({
        ...favorite,
        haId: haIdOf(type),
        commandString: JSON.stringify(command),
      })),
    );
  }
  if (pathname === "/accounts/self/notifications") {
    return plain([]);
  }
  if (pathname === "/account/assets/otherAssets") {
    return plain([{ key: "Feature.Fixture.Enabled", data: "true" }]);
  }
  const m =
    /^\/(api\/iddf\/v1\/iddf|services\/connectedDry|energy-scheduling-webapp\/api\/v1\/recommendation|api\/media\/v1|ui\/app\/v1\/appliances)\/([^/]+)(\/.*)?$/.exec(
      pathname,
    );
  const appliance = m && listed().find(a => a.haId === decodeURIComponent(m[2]));
  if (!m || !appliance) {
    return undefined;
  }
  switch (m[1]) {
    case "api/iddf/v1/iddf":
      return bytes(descriptionOf(appliance.type));
    case "services/connectedDry":
      return plain({ recommendedProgram: APP.dryRecommendation });
    case "energy-scheduling-webapp/api/v1/recommendation":
      // As measured: an account the service has nothing to recommend to. A moment would change with every run.
      return plain({ recommendedStartTime: null });
    case "api/media/v1":
      // The start and the end marker of a JPEG: the adapter writes the bytes as they come.
      return bytes([0xff, 0xd8, 0xff, 0xd9]);
    default:
      return plain({ items: APP.pictures[appliance.type] || [] });
  }
}

globalThis.fetch = function fixtureFetch(input, init) {
  const url = typeof input === "string" ? input : input && input.url ? input.url : String(input);
  const service = url.startsWith(`${SERVICES}/`);
  if (!service && !url.startsWith(`${BASE}/`)) {
    return Promise.reject(new Error(`inventory fixture: refusing a call outside the fixtures: ${url}`));
  }
  const res = service ? serviceRoute(url) : route(url, init);
  if (!res) {
    return Promise.reject(new Error(`inventory fixture: no route for ${url}`));
  }
  return Promise.resolve(res);
};
