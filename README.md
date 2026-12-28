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
- js-controller >= 7.2.5
- Admin >= 8.3.15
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

### **WORK IN PROGRESS**
- (copilot) Adapter requires node.js >= 22.19.0 now
- (krobipd) Fixed: switching off sends the off value Home Connect names for the appliance type — an oven is switched off with Standby
- (krobipd) Fixed: a program chosen at the appliance no longer rewrites the program list of the appliance
- (krobipd) Fixed: the program selection lists only the programs Home Connect offers for remote selection; a program chosen at the appliance outside that offer leaves the selection empty and shows under the active program
- (krobipd) Fixed: a setting is writable only once Home Connect has described it as writable; until then it is read-only — also for settings an earlier version created as writable, and a write to such a setting is not sent
- (krobipd) Fixed: an option is writable as soon as any program lets it be set; a program that only reports the option neither sends it nor takes the control away
- (krobipd) Fixed: a favourite program Home Connect sends as a program record is shown by its name
- (krobipd) Improved: a list of texts, values or programs an appliance sends under a name the adapter does not know yet is shown in readable words instead of its raw text
- (krobipd) Fixed: the washer-dryer's program counters of the program Mix stand under `statistics.mix` from the start; counters an earlier version kept under `statistics.hhmix` move there with everything attached
- (krobipd) Changed: progress and remaining time explain that they stay empty while the appliance reports none
- (krobipd) Fixed: a delayed start (start in / finished in) is sent with the program start
- (krobipd) Fixed: a refused start with a delayed start set is no longer retried without the options, which would start the program at once
- (krobipd) Fixed: live updates start right after the appliance list, so no event is lost while the appliances are read
- (krobipd) Fixed: an appliance that connects, disconnects or is removed while the appliances are being read is read and shown by that newer state
- (krobipd) Fixed: a request now holds its place in the Home Connect quota until a minute after its answer, so the 51st request of a minute no longer draws a 429
- (krobipd) Fixed: the 1000 requests Home Connect allows per day are now kept, across a restart, a crash and a power cut too; once spent, commands are dropped instead of sent hours later and reads wait
- (krobipd) Fixed: program starts and stops stay within the 5 per minute Home Connect allows each, and token refreshes within 10 per minute and 100 per day; the log says once which limit holds a request and for how long
- (krobipd) Fixed: ten error answers in a row hold further requests for up to ten minutes, as Home Connect itself would block them — across a restart too; an answer without an error ends the series
- (krobipd) Fixed: a sign-in that cannot reach Home Connect no longer tells you to check the Client ID
- (krobipd) Fixed: a value that ends in a number takes the adapter's own label only within its own family — a hob power level of 9.0 no longer shows "Wash & dry 90'"
- (krobipd) Fixed: the program statistics of an oven no longer name a dish another oven series numbers the same way — the adapter learns those programs from the finished run
- (krobipd) New: every cooking zone of a hob has a folder of its own under `zones`, named by its position, where the appliance reports its zones; the name of each value carries the zone's number; the zone's shape, size and position are no datapoints any more — not yet tested with such an appliance
- (krobipd) Changed: a favourite stored in the appliance has a folder of its own — `settings.favorite001Name` is now `favorites.001.name`, what a press does is `favorites.001.action`, its program `favorites.001.program`; existing ones move there with their rooms, aliases and recording
- (krobipd) Changed: a second cavity, the light at a cavity door, the presets of a cooling appliance, a group of favourites, a numbered camera and a scheduled task have a folder of their own the same way, the program and the weekdays of a task in readable words — not yet tested with such an appliance
- (krobipd) Improved: a hob's cooking zone, power level, joined zones, frying sensor level and PowerMove levels get their own names, explanations and value labels in every language
- (krobipd) Fixed: an ajar door counts as open, no longer as closed
- (krobipd) Fixed: the diagnostics report blanks the sign-in link and its code, and names Home Connect's last refusal of the sign-in
- (krobipd) Changed: the login is kept as an encrypted file in the instance's data folder; the datapoint auth.session is removed, an existing login moves along
- (krobipd) New: app access (beta) — sign in with the account of your Home Connect app instead of a developer account, chosen in the settings
- (krobipd) Changed: the adapter requires Admin 8.3.15 or newer now
- (krobipd) New: two settings decide what happens to a datapoint with a recording that the adapter no longer provides — keep it, delete it, or delete its recorded data too
- (krobipd) Fixed: an appliance Home Connect reports as Cooktop is handled as the hob it is
- (krobipd) Changed: a missing Client ID ends the start with a notification in the admin; the instance starts again once the settings are saved
- (krobipd) Fixed: the commands that reset the appliance or its network settings get no button, like switching its Wi-Fi off — one press would cut the appliance off
- (krobipd) Changed: the appliance's time zone is no datapoint any more — the Home Connect app sets it, and its raw text was of no use; an existing one is removed
- (krobipd) Fixed: the dishwasher's water hardness gets no button any more — the button could not send the level; set it in the setting water hardness
- (krobipd) Fixed: program options an appliance described while it was switched off are read again once it is on — a washer-dryer read while off had only its finish time
- (krobipd) Fixed: a program's options are read while it is the selected program — a washer-dryer describes every program by the selected one, so the temperature stayed read-only
- (krobipd) New: info shows whether a software update waits and offers a button that installs it, where the appliance offers the install command; an existing commands.allowSoftwareUpdate moves there with its rooms and aliases — not yet tested with a real update
- (krobipd) New: info shows the appliance's Wi-Fi signal strength in dBm (and the camera's of a cleaning robot), where the appliance reports it; an existing status.wiFiSignalStrength moves there
- (krobipd) Improved: the customer service values, its access request and the buttons to allow, disallow or end its access get readable names and explanations, as do the energy manager pairing and the hood's connection to the hob
- (krobipd) Changed: the button that undoes the pairing with an energy manager, the app's Bluetooth presence check and the shop demo mode get no datapoint; existing ones are removed
- (krobipd) New: with the app access (beta), programs.recommendedStart shows the start time the account recommends for the selected program — not yet tested with a recommendation
- (krobipd) New: with the app access (beta), the favourites saved in the Home Connect app appear under appFavorites with their name and a start button — not yet tested
- (krobipd) New: with the app access (beta), a dryer shows the program the account recommends after the last wash — not yet tested with a recommendation
- (krobipd) New: with the app access, the events are created from the appliance's own description instead of the catalogue of its type; an event Home Connect knows under two names (refrigerator, first cavity of an oven, carbon filter of a hob) has one data point for both, with the same name in both accesses
- (krobipd) New: with the app access, an oven or cooling appliance with a camera gets a button that loads the newest picture of each camera into the files of the instance, with the time it was taken; the picture is also fetched after a snapshot
- (krobipd) Improved: with the app access, the diagnostics report also names the events of the appliance's own description, the app features the account is unlocked for and the camera's picture list — never a picture
- (krobipd) New: a steamer, a range cooker, a handstick vacuum cleaner and a water station show a pictogram of their type in the object tree
- (krobipd) Fixed: 271 known events of washers, dryers, washer-dryers, dishwashers, ovens, warming drawers, hobs, hoods, coffee makers, cook processors, fridges, freezers and fridge-freezers (spin aborted, Aqua-Stop, lint filter full, core temperature reached, drain pump blocked, water tank nearly empty, software update offered …) were created only when they first happened, now they exist from the first start, each with its own name and explanation in all languages
- (krobipd) Fixed: a run in progress no longer shows in the program history — history.latest kept the program of the running run beside the start, end and consumption of the run before it
- (krobipd) Fixed: an event stays on when its message was confirmed at the appliance, until the appliance ends it
- (krobipd) Fixed: a program start the appliance refuses for one option goes out again without only that option, and the log names it — before, all chosen options were dropped
- (krobipd) Fixed: the run times of an oven, a hob and a hood no longer stand still — the adapter counts them on between two reports, as the Home Connect app does; not yet tested with such an appliance
- (krobipd) Fixed: with the app access, an event that ended while the adapter was not connected no longer stands forever
- (krobipd) New: the stopwatch of a hob gets readable names, explanations and buttons — not yet tested with such an appliance
- (krobipd) Fixed: progress and remaining time no longer stay empty during a run whose start Home Connect did not report — the adapter reads the operation state once when a program runs without it
- (krobipd) Fixed: an option changed while a program runs goes to the running program — the fan level of a running hood could not be changed; not yet tested with such an appliance
- (krobipd) Fixed: a reported number and its unit always belong together — a unit Home Connect no longer names disappears from the datapoint, also after an update
- (krobipd) Fixed: the water of the last run shows in litres with one decimal, like the water counters
- (krobipd) Fixed: when Home Connect blocks requests, the log says it in one line per block — with the limit, for how long, and that commands are dropped in that time — and nothing is sent until the block is over
- (krobipd) Fixed: an appliance list or a value Home Connect did not deliver, during a block or a failure, is read again by itself — before, it stayed missing until the next restart or interruption
- (krobipd) Fixed: the answer to a button on the sign-in part of the settings stands beside that button — before, the answer to a requested sign-in link stood at the bottom of the panel
- (krobipd) If you record with the sql adapter, restart it once after the update.

<!--
    Placeholder for the next version (at the beginning of the line): 
    ### **WORK IN PROGRESS**
-->

### 2.0.0-alpha.0 (2026-10-21)

- (krobipd) Changed: complete rewrite with a new object tree and new datapoint IDs — breaking for existing scripts and visualizations
- (krobipd) Changed: readable values with units and labels in the user's language
- (krobipd) New: program history and the consumption of the last run as readable datapoints
- (krobipd) Changed: the adapter requires js-controller 7.2.5 and Admin 8.2.0 or newer now
- (krobipd) New: sign-in panel in the instance settings with a connection test and a reset of the login
- (krobipd) Improved: an update from 1.x keeps rooms, functions, aliases and the Home Connect sign-in
- (krobipd) Fixed: the object database no longer grows with every value change (#387), and the start stays within the Home Connect request limits (#327, #58)
- (krobipd) New: diagnostics report on the Expert tab, with a 'Report a device' issue form for it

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
