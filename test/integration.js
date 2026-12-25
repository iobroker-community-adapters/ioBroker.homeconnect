const fs = require("node:fs");
const path = require("node:path");
const { tests } = require("@iobroker/testing");

const adapterDir = path.join(__dirname, "..");
// An adapter whose default settings end the start with a settings error — code 11, the fleet's start-failure standard —
// names in its fleet.json `suites.startStopsOnDefaults` each setting left empty by default with the reason; only then
// the start may end with code 11, every other code stays red (round 204, finding obf94f8f5173).
const fleet = JSON.parse(fs.readFileSync(path.join(adapterDir, "fleet.json"), "utf8"));
const stops = fleet.suites && fleet.suites.startStopsOnDefaults;
const declared = stops && typeof stops === "object" && Object.keys(stops).some(key => !key.startsWith("_"));
const allowedExitCodes = declared ? [11] : [];

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(adapterDir, { allowedExitCodes });
