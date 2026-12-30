# <img src="https://cdn.jsdelivr.net/gh/iobroker-community-adapters/ioBroker.homeconnect@master/admin/homeconnect.svg" width="48" align="top" /> ioBroker.homeconnect

**Release:** [![npm version](https://img.shields.io/npm/v/iobroker.homeconnect)](https://www.npmjs.com/package/iobroker.homeconnect) ![stable](https://iobroker.live/badges/homeconnect-stable.svg) ![Installations](https://iobroker.live/badges/homeconnect-installed.svg) [![npm downloads](https://img.shields.io/npm/dt/iobroker.homeconnect)](https://www.npmjs.com/package/iobroker.homeconnect)

**Build:** [![Test and Release](https://github.com/iobroker-community-adapters/ioBroker.homeconnect/actions/workflows/test-and-release.yml/badge.svg)](https://github.com/iobroker-community-adapters/ioBroker.homeconnect/actions/workflows/test-and-release.yml) ![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen) ![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue) [![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)

**Support:** [![Ko-fi](https://img.shields.io/badge/Ko--fi-Support-ff5e5b?logo=ko-fi)](https://ko-fi.com/krobipd) [![PayPal](https://img.shields.io/badge/Donate-PayPal-blue.svg)](https://paypal.me/krobipd)

> [!IMPORTANT]
> This adapter cannot be installed from github

Control and monitor your Bosch, Siemens, NEFF and Gaggenau home appliances through the official [Home Connect](https://www.home-connect.com/) cloud API — dishwashers, washers, dryers, ovens, fridges, coffee makers and more. Every value comes through in a form you can use directly, updates live, and programs can be selected, configured and started from ioBroker.

---

## Features

- **All appliance data** — status, settings, events, the active and selected program, and program options.
- **A complete tree** — every data point is created upfront and stays while the appliance is switched off.
- **Live updates** through the Home Connect event stream — changes on the appliance show up within seconds.
- **Full control** — switch settings, select a program, set its options, and start, stop, pause or resume it.
- **Readable values** — on/off as switches, fixed choices as names in your ioBroker language, measurements as numbers with their unit.
- **Encrypted login** — the Client Secret and the login are stored encrypted, the login is refreshed automatically; you sign in once.

## Requirements

- Node.js >= 22
- js-controller >= 8.0.2
- Admin >= 8.3.31
- A free Home Connect developer account (for a Client ID and Client Secret) — or, with the app access (beta), the account of your Home Connect app

## Configuration

**Access to Home Connect** chooses how the adapter signs in: **Home Connect developer access** — an application of your own in the free Home Connect Developer Program, linked to the Home Connect account of your app (the steps below) — or **Home Connect app (beta)** (see below).

1. Create a free developer account at [developer.home-connect.com](https://developer.home-connect.com/user/register). As **Default Home Connect Account for Testing** enter the e-mail address of your Home Connect app account — exactly as in the app, in **lower case**. This links the two accounts.
2. [Register an application](https://developer.home-connect.com/applications/add):
   - **Application ID:** any name, e.g. `ioBroker`
   - **OAuth Flow:** `Device Flow` — it cannot be changed later; an application with another flow has to be registered anew
   - **Success Redirect:** leave empty
   - **One Time Token Mode:** off
3. **Wait 15 to 60 minutes.** A new or edited application only becomes active at Home Connect after that — a sign-in before then is refused.
4. Copy the **Client ID** (64 characters) and the **Client Secret** into the adapter settings and save.
5. A **sign-in link** appears in the settings, together with the code it carries. Open it, sign in with your Home Connect account and confirm the code — the panel switches to **signed in** once it is done.
6. **Test connection** in the same panel makes a real request to Home Connect and shows how many appliances are listed and connected, or why it failed.

The login is kept across adapter and version updates, so you sign in once. **Reset sign-in** in the panel forgets it and starts a new sign-in — for example to switch to another Home Connect account.

A sign-in link is renewed every five minutes while it waits. If nobody confirms one for an hour, the adapter stops asking Home Connect for new ones; **Request a new sign-in link** in the panel starts again (so does a restart).

### When the sign-in is refused

The panel shows what Home Connect answered and what to do about it; `auth.lastError` carries Home Connect's own words.

| Home Connect answers | What it means | What to do |
|---|---|---|
| `unauthorized_client: Invalid client id` | The Client ID is unknown | Copy it again from your application (64 characters) |
| `unauthorized_client: request rejected by client authorization authority (developer portal)` | The application is not active (yet) | Wait 15 to 60 minutes after registering or editing it; check that its status is **Enabled**; then request a new sign-in link |
| `unauthorized_client: client not authorized for this oauth flow (grant_type)` | The application uses another OAuth flow | Register a new application with **Device Flow** |
| `invalid_client` | The Client Secret was rejected | Check the Client Secret |
| `access_denied` | The account was refused | Check that the account works in the Home Connect app (SingleKey ID, accepted terms of use) and that it is the one entered in the developer portal |

After moving to a new ioBroker system the stored login cannot be read — sign in once more. Home Connect in China (`api.home-connect.cn`) is not supported.

### Home Connect app (beta)

With **Home Connect app (beta)** the adapter signs in the way the Home Connect app does, with the account you use in the app — no developer account, no Client ID. It uses the public sign-in of the Home Connect app, which Home Connect can change at any time; the developer access stays the documented way.

1. Choose **Home Connect app (beta)** under **Access to Home Connect** and save.
2. Press **Open sign-in page** in the panel and sign in with the account of your Home Connect app.
3. The browser ends on a Home Connect page that may show a QR code — copy the full address from the address bar into **Address of the page the sign-in ended on** and press **Finish sign-in**.

A sign-in page stays valid for an hour, and a restart forgets it. Switching the access needs a new sign-in. The values of the app sign-in (the app's public client, its return address, the permissions and the forms of the address) come from [Home Connect NG](https://github.com/renaudallard/homeassistant_homeconnect) (BSD-2-Clause). This is a beta — please attach the diagnostics report when you report a problem.

### Deleting datapoints

When the adapter no longer provides a datapoint, it deletes it. Two options decide what happens to one you record or another adapter uses:

- **Delete datapoints** (on by default) — off: a datapoint you record (history, sql, influxdb) or another adapter such as telegram uses stays, and the log names it.
- **Delete the history data too** (off by default, shown while the first option is on) — the values of the datapoint stored in history, sql or influxdb are deleted as well.

## Updating from 1.x

Version 2.0 is a new object tree: every appliance gets a readable device folder instead of the raw Home Connect tree of 1.6.x. Your sign-in and Client ID are kept, and rooms, functions and aliases move to the datapoint that takes the old one's place; recording settings only in some cases (see the documentation). Two things to know:

1. Make a backup before the update — going back to 1.x is not supported, the old tree is removed once it has been handed over.
2. Point your scripts and visualization at the new data points — the [documentation](docs/en/README.md#updating-from-1x) lists the new datapoint for every old ID.

## State Tree

```
homeconnect.0.
├── info.
│   ├── connection           — Signed in and live updates connected
│   ├── devicesTotal         — Appliances in your Home Connect account
│   ├── devicesOnline        — Appliances connected right now
│   └── devicesAllOnline     — Every appliance connected
├── auth.
│   ├── signedIn             — The adapter holds a usable login
│   └── lastError            — Home Connect's answer when a sign-in was refused
└── {model}-{last 4}.        — One device per appliance, e.g. sx87tx02ce-5775
    ├── info.
    │   ├── reachable        — Appliance connected to Home Connect
    │   └── firmware         — Firmware version (washer, dryer, washer-dryer)
    ├── status.              — Operation state, running, remote control, faults …
    ├── run.                 — The program under way: remaining time, progress, phase, forecasts
    ├── doors.               — Every door: door, doorLocked, freezer, refrigerator …
    ├── events.              — Every known event of the appliance, there from the first start on
    ├── counters.            — Totals: runs, energy, water, detergent, beverages
    ├── settings.            — Power, child lock, temperatures … (writable)
    ├── programs.
    │   ├── selectedProgram  — Program to start (writable)
    │   ├── activeProgram    — Running program
    │   ├── start            — Start the selected program (button)
    │   └── stop             — Stop the active program (button)
    ├── options.             — Program options: temperature, spin speed … (writable)
    ├── commands.            — Pause, resume, open door … (buttons)
    ├── history.             — Runs: latest (program, start, end, duration, consumption), previous, thirdLatest …
    └── statistics.          — Runs and running time per program
```

Which channels and data points an appliance gets depends on its type. Every channel in detail: [documentation](docs/en/README.md#the-object-tree) ([Deutsch](docs/de/README.md#der-objektbaum)).

## Usage

1. Choose a program under `programs.selectedProgram`.
2. Adjust any `options.*` you want (e.g. temperature or delayed start).
3. Write `true` to `programs.start` to start it.

A choice can be written as its short value (`eco50`), in any capitalisation, or as the full Home Connect key; the data point confirms it in its short form.

Stop with `programs.stop`, pause and resume through the `commands.*` buttons. Settings and options are written straight back to the appliance; if the appliance rejects the options for a start, the adapter retries the start once with the program's defaults.

## Troubleshooting

- **`info.connection` stays red:** use **Test connection** in the instance settings — it names the reason (not signed in, Home Connect refused the sign-in, or the event stream is down).
- **No appliances appear:** the developer account must be linked to your Home Connect app account, and the sign-in must be approved.

Every sign-in answer of Home Connect and its remedy: [documentation](docs/en/README.md#troubleshooting) ([Deutsch](docs/de/README.md#fehlersuche)).

## Changelog

<!--
    Placeholder for the next version (at the beginning of the line): 
    ### **WORK IN PROGRESS**
-->

### **WORK IN PROGRESS**

- (krobipd) Changed: complete rewrite with a new object tree and new datapoint IDs — breaking for existing scripts and visualizations
- (krobipd) Changed: the adapter requires Node.js 22.22.2, js-controller 8.0.2 and Admin 8.3.31 or newer now
- (krobipd) Changed: values appear as switches, numbers with units and translated lists
- (krobipd) Improved: an update from 1.x keeps rooms, functions, aliases and the Home Connect sign-in
- (krobipd) Changed: if you record with the sql adapter, restart it once after the update
- (krobipd) New: sign-in panel in the instance settings with a connection test and a reset of the login
- (krobipd) New: app access (beta) — sign in with the account of your Home Connect app instead of a developer account
- (krobipd) New: diagnostics report on the Expert tab, with a 'Report a device' issue form for it
- (krobipd) New: program history and the consumption of the last run as readable datapoints
- (krobipd) New: all known events of an appliance type exist from the first start, each with a name and an explanation
- (krobipd) New: two settings decide whether a datapoint with a recording that the adapter no longer provides is kept or deleted
- (krobipd) New: every cooking zone of a hob has its own folder under zones — not yet tested with such an appliance
- (krobipd) Changed: a favourite stored in the appliance has its own folder — settings.favorite001Name is now favorites.001.name
- (krobipd) Changed: a second cavity, cooling presets, favourite groups, numbered cameras and scheduled tasks have their own folders — not yet tested with such an appliance
- (krobipd) New: info shows whether a firmware update is waiting and offers the button that installs it; commands.allowSoftwareUpdate moves there
- (krobipd) New: info shows the appliance's Wi-Fi signal strength; status.wiFiSignalStrength moves there
- (krobipd) New: the stopwatch of a hob has readable datapoints and buttons — not yet tested with such an appliance
- (krobipd) New: a steamer, a range cooker, a handstick vacuum cleaner and a water station have their own pictogram in the object tree
- (krobipd) New: with the app access (beta), programs.recommendedStart shows the start time your account recommends — not yet tested
- (krobipd) New: with the app access (beta), the favourites of your Home Connect app appear under appFavorites with a start button — not yet tested
- (krobipd) New: with the app access (beta), a dryer shows the program recommended after the last wash — not yet tested
- (krobipd) New: with the app access (beta), a button loads the newest picture of an appliance's camera — not yet tested
- (krobipd) New: with the app access (beta), you see exactly the events your appliance can report
- (krobipd) Improved: the customer service, energy manager and hob values have readable names and explanations
- (krobipd) Improved: lists and programs the adapter does not know yet are shown in readable words
- (krobipd) Changed: the login is kept in an encrypted file; the datapoint auth.session is removed
- (krobipd) Changed: a missing Client ID ends the start with a notification in the admin
- (krobipd) Changed: progress and remaining time are empty while no program runs
- (krobipd) Changed: the program counters of a washer-dryer's program Mix move from statistics.hhmix to statistics.mix
- (krobipd) Changed: the demo mode, the app's Bluetooth presence check, the time zone and the button that unpairs an energy manager are no datapoints any more
- (krobipd) Changed: the buttons that reset an appliance or its network settings are gone
- (krobipd) Changed: the dishwasher's water hardness is set in the setting water hardness; its button is gone
- (krobipd) Fixed: switching off sends the off value the appliance type expects — an oven goes to standby
- (krobipd) Fixed: the program selection lists only the programs Home Connect offers for remote selection
- (krobipd) Fixed: a setting can be changed only where Home Connect allows it
- (krobipd) Fixed: a program option can be set as soon as a program allows it
- (krobipd) Fixed: a washer-dryer offers all options of its programs — the temperature could not be set
- (krobipd) Fixed: an option changed while a program runs goes to the running program — the fan level of a hood, for instance; not yet tested
- (krobipd) Fixed: a delayed start is sent together with the program start
- (krobipd) Fixed: a program start refused because of one option goes out again without only that option — not yet tested
- (krobipd) Fixed: Home Connect's request limits per minute and per day are kept, also across a restart (#327, #58)
- (krobipd) Fixed: while Home Connect blocks requests, you now see why commands do nothing and for how long
- (krobipd) Fixed: values missed during a block or an outage are read again automatically
- (krobipd) Fixed: no event is lost any more while the appliances are read at the start
- (krobipd) Fixed: with the app access (beta), an event that ended while the adapter was not connected no longer stays on
- (krobipd) Fixed: an event stays on after it was confirmed at the appliance, until the appliance ends it
- (krobipd) Fixed: the run times of an oven, a hob and a hood keep counting between two reports — not yet tested with such an appliance
- (krobipd) Fixed: progress and remaining time no longer stay empty during a run
- (krobipd) Fixed: a program that is still running no longer shows in the program history
- (krobipd) Fixed: when an appliance reports two opposite values in the same moment, the last one stays
- (krobipd) Fixed: an ajar door counts as open
- (krobipd) Fixed: a number is always shown with the unit the appliance reports for it
- (krobipd) Fixed: the water of the last run shows in litres
- (krobipd) Fixed: a hob's power level no longer shows a label of another appliance type
- (krobipd) Fixed: the program statistics of an oven no longer show the name of a different dish
- (krobipd) Fixed: a favourite program is shown by its name
- (krobipd) Fixed: an appliance Home Connect reports as Cooktop is handled as a hob
- (krobipd) Fixed: a sign-in that cannot reach Home Connect no longer tells you to check the Client ID
- (krobipd) Fixed: the answer to a button of the sign-in panel stands beside that button
- (krobipd) Fixed: the diagnostics report no longer contains the sign-in link and its code
- (krobipd) Fixed: the object database no longer grows with every value change (#387)

### 1.6.1 (2026-05-12) — stable

- (TA2k) Login/Refresh flow improved

### 1.6.0 (2026-05-11)

- (copilot) Adapter requires node.js >= 22 now
- (copilot) Adapter requires admin >= 7.7.22 now
- (Lucky-ESA) Fixed adapter crash if URI is empty
- (Lucky-ESA) Save remaining time in active folder
- (Lucky-ESA) Device monitoring starts only after the adapter has started (this may take up to 2 minutes)

### 1.5.2 (2025-12-14)

- (Lucky-ESA) Rate limit of 50 requests per minute intercepted at adapter startup
- (Lucky-ESA) Added custom request

### 1.5.1 (2025-09-20)

- (Lucky-ESA) Fixed: Name of the objects are deleted

[Older changelogs can be found there](CHANGELOG_OLD.md)

## Support

- [ioBroker Forum](https://forum.iobroker.net/)
- [GitHub Issues](https://github.com/iobroker-community-adapters/ioBroker.homeconnect/issues)

## License

The MIT License (MIT)

Copyright (c) 2019-2026 TA2k <tombox2020@gmail.com>  
Copyright (c) 2024-2026 iobroker-community-adapters <iobroker-community-adapters@gmx.de>  
Copyright (c) 2026 krobi <krobi@power-dreams.com>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
