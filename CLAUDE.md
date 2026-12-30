# CLAUDE.md — ioBroker.homeconnect

> Hier steht nur, was GILT, je Punkt ein Regel-Satz. Belege, Messungen, krobis Worte und der Verlauf je Nummer stehen in `.claude/dev-history.md` (lokal; voller Wortlaut des ausführlichen Stands: Eintrag „2026-12-23 12:58“). Generisches ioBroker-Wissen steht in der Flotten-Doku. Grenze der Datei: 46.000 Bytes (Gate A11).

## Projekt

**ioBroker Home Connect** — Bosch, Siemens, NEFF und Gaggenau Hausgeräte über die [Home Connect](https://www.home-connect.com/) Cloud-API (OAuth 2, REST + Server-Sent-Events).

- **GitHub:** https://github.com/iobroker-community-adapters/ioBroker.homeconnect — Community-Adapter (krobi Maintainer), Community-Standard wie yamaha/fakeroku: Arbeit auf `developing`, Release aus `master`, CI testet beide, npm über die Community-CI (Trusted Publisher).
- **Herkunft:** Greenfield-TS-Neubau, ersetzt den Alt-Code (TA2k + Lucky-ESA); Copyright volle Kette. Bis 1.25.2 im Fork `krobipd/ioBroker.homeconnect` gebaut (`CHANGELOG_OLD.md`), dann mit der Community-Historie überführt.
- **2.0.0 erscheint zuerst als Beta** (`2.0.0-beta.x`, npm-Tag `next`, `latest`/stable bleiben 1.6.1), wann das volle 2.0.0 kommt, entscheidet krobi; Update-Warnung in `common.messages` für `oldVersion<2.0.0`.
- **Runtime-Deps:** nur `@iobroker/adapter-core` — HTTP, OAuth und SSE laufen auf Node-`fetch`.
- **Zwei Zugänge** (`native.accessMode`): `api` = Entwicklerzugang mit eigener Client ID (Gerätefluss, Vorgabe), `app` = App-Zugang (Beta) mit der öffentlichen Kennung der App (Browser-Anmeldung mit PKCE).

## Architektur

`main.ts` verdrahtet drei Kollaborateure über Ports (AuthController, ApplianceSync, EventStream), damit jeder ohne Adapter testbar ist; alles darunter sind reine Bausteine. Die Adapterklasse und `ApplianceSync` halten nur, was mehrere Themen brauchen; jedes Thema ist eine eigene Klasse in eigener Datei und nennt in `<Klasse>Host`, was es von ihnen nutzt.

```
src/main.ts                     → Lebenszyklus, Ports, einziger Schreiber von `info.connection`, Startkette (Nr. 32/33); nimmt die Nachrichten des Panels an (`onMessage` bleibt hier, der Paket-Check `handler-guard` liest es dort)
src/lib/request-gate.ts         → der Begrenzer: die eine Stelle, die jede Anfrage passiert (`spaceRequests`/`pumpSlots`, Sperren, H-14)
src/lib/rest-transport.ts       → `apiGet`/`apiWrite`: Token, 401 → Refresh, 429 → Pause, Antwortklassen (Nr. 29)
src/lib/live-updates.ts         → Ereignisstrom öffnen, Nachlesen nach Ausfall, Sperre oder Fehler (Nr. 20)
src/lib/login-store.ts          → der gespeicherte Login (`login.json`, Nr. 3)
src/lib/own-tree.ts             → eigene Objekte, Werte und Dateien: einmal gelesen, nur Änderungen geschrieben, `removeOwn`, `moveOwn` (Nr. 46)
src/lib/panel-messages.ts       → Antworten auf die Knöpfe der Einstellungsseite
src/lib/auth-controller.ts      → Anmelde-Lebenszyklus: Gerätefluss samt Poll, App-Anmeldung, Refresh mit Backoff 30 s → 30 min, Neuanmeldung bei `isLoginOver`, `settle()` für `onUnload`; nach dem Zurücksetzen gilt keine ältere Antwort mehr (`login`), nach einem neuen Link vom alten nur noch ein Token (`attempt`); Antworten ans Panel sind Texte aus `admin/i18n` (`TextRef`)
src/lib/oauth.ts                → Gerätefluss, Code-Tausch, Refresh (rotierender Token); `OAuthError` trennt Ablehnung (Code, Wortlaut, Status) von Ausfall
src/lib/app-client.ts           → App-Zugang (H-11): öffentliche Client ID, Umleitungsadresse, Scopes, PKCE, Lesen der eingefügten Adresse
src/lib/sign-in-help.ts         → von Adapter UND Panel genutzt: Ablehnung → Art, Log-Hinweis, Form von `auth.lastError`
src/lib/http.ts                 → fetch-Transport: Zeitgrenze, Antwortdeckel 4 MiB, BSH-`error.key`, `answeredAt`; ein abreißender Körper ist Status 0 wie jeder Transportfehler
src/lib/event-stream.ts         → EINE dauerhafte SSE-Verbindung: Aufbau-Wächter 30 s, Keep-Alive 130 s, Backoff 5 s → 5 min (zurückgesetzt erst nach 60 s Stabilität), `reconnectNow()` nur bei anhängigem Timer
src/lib/sse-parser.ts           → inkrementeller SSE-Zeilen-Parser, Puffer gedeckelt (1 MB), trennt auch an einzelnem CR
src/lib/request-budget.ts       → die Plätze des Begrenzers je Fenster und Gegenstelle, überleben einen Neustart
src/lib/api-limits.ts           → liest `api-limits.json`, die eine Quelle aller Grenzen; `fits`/`limitKey` zählen wie der Richter `test/fleet-suites.js`
src/lib/appliance-sync.ts       → Durchgang über die Geräte, Datenpunkte anlegen und schreiben, Erreichbarkeit, Laufzeit-Zustand je Gerät (EIN Port, injizierte Timer)
src/lib/appliance-model.ts      → was mindestens zwei Teile von `appliance-sync` brauchen (`KnownState`, Pfade, Schlüssel)
src/lib/device-commands.ts      → Schreibpfad des Nutzers und die Knöpfe (Nr. 7, 8, 34, 54)
src/lib/program-options.ts      → Programme, ihre Definitionen, welche Optionen setzbar sind (Nr. 7, 21, 31)
src/lib/setting-definitions.ts  → ob und wie eine Einstellung schreibbar ist (Nr. 27)
src/lib/run-state.ts            → ob ein Programm läuft und was daran hängt: Restzeit, Fortschritt, Hochzählen (C-01, Nr. 53)
src/lib/program-history.ts      → Verlauf, Statistik, letzter Lauf (H-01, Nr. 40, 43, 48)
src/lib/channels.ts             → Kanäle und Ordner nummerierter Teile mit Namen (H-15)
src/lib/event-states.ts         → die Ereignis-Datenpunkte ab dem ersten Start (H-08)
src/lib/account-datapoints.ts   → nur App-Zugang: Datenpunkte der Kontodienste und der Kamera (Nr. 51/52)
src/lib/not-ready.ts            → erneutes Lesen eines Geräts, das noch startet (H-13)
src/lib/stored-objects.ts       → gespeicherte Objekte beim Start auf den heutigen Stand (Nr. 18, 47)
src/lib/own-moves.ts            → Umzüge eigener Datenpunkte beim Start (Geräte-Id, umbenannt, Verlauf)
src/lib/legacy-adoption.ts      → Bäume der Generation 1.6.x wegräumen oder übernehmen (H-09, Nr. 10/37)
src/lib/value-transformer.ts    → BSH-Schlüssel und -Wert → Datenpunkt (`expandBshItem`, `stateIdForKey`, Definitionen, Einheiten, Rollen)
src/lib/tree-layout.ts          → welcher Datenpunkt unter `run`, `counters` oder `status` steht
src/lib/numbered-parts.ts       → welcher Schlüssel zu einem nummerierten Geräteteil gehört (Nr. 56, H-15): Kanal, Id, Lage, was wegfällt; `lookUp` fragt die Tabellen auch ohne Nummer
src/lib/run-values.ts           → Laufwerte, die unter einem `.Option.`-Schlüssel kommen (Nr. 49); sein Kanal `status` wird über `tree-layout.ts` zu `run`
src/lib/run-clock.ts            → zählt Laufzeiten und die Stoppuhr weiter (Nr. 53)
src/lib/run-ordinal.ts          → Kanalnamen des Verlaufs: `latest`, `previous`, `thirdLatest` …, und zurück zur Zahl
src/lib/switch-values.ts        → An/Aus als Schalter, Aus-Wert je Gerätetyp (Nr. 47, H-02)
src/lib/value-units.ts          → Einheit je Datenpunkt, Umrechnung beider Richtungen (Nr. 47, H-03)
src/lib/value-labels.ts         → Beschriftung eines Werts (eigene Tabelle > Cloud > lesbares Englisch) und Katalog-Listen
src/lib/value-label-table.ts    → erzeugt: Wertende → elf Sprachen; einen neuen Wert als Zeile ergänzen
src/lib/enum-catalog.ts         → erzeugt: Wertelisten je Schlüssel aus Typquelle und Gerätebeschreibungen
src/lib/program-uids.ts         → erzeugt: Programmnummer → Programmschlüssel je Gerätetyp (Nr. 43)
src/lib/program-records.ts      → Decoder der kodierten Gerätedaten (Nr. 40)
src/lib/command-dispatch.ts     → State-Schreibung → PUT/DELETE, `resolveEnum` löst Kurzwerte auf
src/lib/state-texts.ts          → BSH-Schlüssel → eigener Name + Erklärung (elf Sprachen), auch die Türnamen; jeder Eintrag trägt eine Erklärung, erfunden wird nie eine
src/lib/device-catalog.ts       → Ereignisse, verriegelbare Türen und programlose Typen je Gerätetyp; jedes Ereignis mit eigenem Text steht darin, aber nur bei dem Typ, dessen Quelle es nennt
src/lib/device-internal.ts      → Schlüssel, die nie ein Datenpunkt werden (Nr. 48, H-04)
src/lib/device-icons.ts         → Piktogramm je Gerätetyp als Inline-Daten-URI (Nr. 28)
src/lib/device-id.ts            → Geräte-Id „Modell + letzte 4 Zeichen“, `ID_SCHEME` (Nr. 36)
src/lib/legacy-cleanup.ts       → erkennt Bäume der Generation 1.6.x (Nr. 10/37)
src/lib/settings-migrations.ts  → alte Instanz-Schlüssel, die beim Start geleert werden; `common.nogit` bleibt
src/lib/state-mirror.ts         → eigene Werte im Speicher, geschrieben wird nur eine Änderung (Nr. 46); die Objekte hält der Master `known-objects`
src/lib/pending-work.ts         → laufende Arbeit, auf die der Stopp wartet
src/lib/log-dedup.ts            → Schlüssel und Kategorie der REST-Fehler für `LogOnce`: je Endpunkt-ART, nie je Gerät
src/lib/pure-helpers.ts         → Typ-Wächter der API-Grenze, `cleanLabel`, `humanizeId`, `coerceForType`
src/lib/i18n.ts                 → `tName()` mit `I18nKey` aus `admin/i18n/en.json` (Tippfehler = Compile-Fehler)
src/lib/account-services.ts     → nur App-Zugang (Nr. 51/52): Dienste auf `{eu|na}.services.home-connect.com`, eine Anfrage zugleich, jede Formabweichung = nichts, bei 401 nie ein eigener Refresh
src/lib/device-description.ts   → nur App-Zugang: die eigene Gerätebeschreibung (iddf, ZIP mit XML) → Ereignisse und Merkmale; ohne Beschreibung nichts vorab, nie der Katalog; `cloudEventKey` = der eine Name eines Ereignisses, in beiden Zugängen gleich (erster Garraum ohne Nummer, jeder weitere mit)
src/lib/camera.ts               → nur App-Zugang: Kamerabild als Datei `<gerät>/camera/<kamera>.jpg` der Instanz, gelesen auf Knopfdruck und nach Schnappschuss (10/20/40 s), nie im Takt
src/lib/diagnostics/            → Diagnosebericht (Nr. 50): eigen `traffic-recorder.ts` (Mitschnitt nur im Speicher, nie Kopfzeilen oder Token), `report-host.ts` (was der Bericht vom laufenden Adapter liest) und `report-source.ts` (Live-Lesen, Platzhalter für Geheimnisse, haId, Namen), der Rest Flotten-Master
src-admin/                      → Anmelde-Panel (`SignIn.tsx`) und Diagnosekarte, React per Module Federation, Admin 8; Build → `admin/custom` (getrackt)
```

**Flotten-Master, byte-gleich samt Test, hier nie ändern:** `adapter-fake` (Test-Attrappe), `data-file`, `datapoint-move` (jeder Umzug und jede Ablösung läuft darüber: `moveOwn` in `own-tree.ts`, `replaceDatapoints` und `resumeMoves` (vor dem ersten Lesen) in `main.ts`; ein offener Umzug sperrt seine Ids bis zum nächsten Start, `openMove`), `enum-carry`, `err-text`, `known-objects`, `log-once`, `native-key-migration`, `object-removal`, `start-failure`; unter `diagnostics/` `byte-ring`, `log-ring`, `placeholders`, `report-file`, `report-jobs`; im Panel `DiagnosticsPanel`, `diagnosticsApi`, `diagnosticsTexts`.

**Dateien im Datenordner der Instanz:** `login.json` (Login, verschlüsselt; unlesbar → beiseite als `login.unreadable.json`, gilt als kein Login) und `request-times.json` (Plätze des Begrenzers, nie ein Pfad oder Körper).

<!-- core-decisions:begin (generated from the sealed register — change only through the Werkbank) -->

## Core decisions (sealed)

krobi's decisions for this adapter. The register with his verbatim words lives in the locked Werkbank tool tree; a change is a request to the Werkbank, never an edit here. Each guarded rule has a test under `src/decisions/`.

- **H-01** Encoded appliance data (program history, program details, run summary, error list) is decoded into readable datapoints, never left out — and new encoded values are decoded too.
- **H-02** On/off reported as On with Standby, Off or MainsOff is a boolean switch, like Home Assistant `home_connect`; switching off sends the off value Home Connect names for the appliance type — Standby for oven, air conditioner, warming drawer, coffee machine, cleaning robot and cook processor, Off for dishwasher, cooktop and hood; for the microwave, which Home Connect lists under both, the off value the appliance last reported; without a reported value and for every other type, Off where the appliance offers it, else Standby.
- **H-03** krobi's unit table: lifetime running time in h (1 decimal), energy in kWh (2), water in l and load in kg (1), durations in whole minutes, detergent and softener of the last run in ml; a write goes back in the appliance's unit.
- **H-04** The appliance's connection internals (BackendConnected, AllowBackendConnection, DeactivateWiFi, SoftwareUpdateTransactionID) never become a datapoint; the firmware is `info.firmware` with the version number of DomainFw, every other version part stays out.
- **H-05** The program history carries speaking names counted back from the newest run (latest, previous, thirdLatest …), never counting numbers.
- **H-06** An empty leftover object under an old appliance id (an object without a type) is removed by the adapter at start; this is no deletion because of an outage.
- **H-07** Run values the appliance reports during a run (remaining time, progress, program phase …) are no options — they stand read-only under `run`; those of a device part with a folder of its own (H-15) stand read-only in that folder.
- **H-08** Every known event exists from the first start on: in app access every event of the device's own description, in API access every known event of its appliance type from the catalogue (the cloud cannot list them); documented in README/docs; each event is a plain boolean datapoint `events.<event>` in the channel `events`, no channel per event.
- **H-09** Moving from community 1.6.x keeps rooms, functions and aliases — they move to the successor datapoint.
- **H-10** An unconfirmed sign-in link is renewed for at most one hour; then no new code is asked for until a new link is requested in the panel or the instance restarts.
- **H-11** In the developer access every user creates his own Client ID in the Home Connect developer portal; the app access (beta) uses the public client of the Home Connect app; there is no shared Client ID of the adapter, that is no developer account of its own at BSH.
- **H-12** The sign-in part of the settings stays a React panel (live with the sign-in state, feedback at the button); the other settings are jsonConfig.
- **H-13** An appliance answering 'not ready' after being switched on is read again by the adapter after 30, 60 and 120 s; giving up is logged on debug only.
- **H-14** When a Home Connect quota blocks, the log says which limit and for how long, in one line, without overdoing it.
- **B-02** An appliance Home Connect reports as removed from the account (DEPAIRED) has its tree deleted; an appliance that is merely switched off keeps its tree.
- **C-01** Outside a run (operation state not DelayedStart, Run, Pause or Finished) remaining time and progress show no value — not 0.
- **H-15** A part of a device whose number is a part of its own in the Home Connect key and that has several values gets a folder of its own in the channel of its kind: every cooking zone under zones, every favourite under favourites, likewise a second cavity, refrigerator presets and scheduled jobs; the id is the number of the device, the name its position or label; events stay single datapoints under events; the dosing tanks of a washer and a washer-dryer (IDos1, IDos2) stay settings under settings.

<!-- core-decisions:end -->

## Design-Entscheidungen

_Die Nummern stehen fest, Code und Verlauf verweisen auf sie._

1. **Node-`fetch` statt axios** — keine Extra-Dependency, Zeitgrenze über `AbortSignal.timeout`.
2. **Eigener SSE-Parser statt `eventsource`** — der Alt-Adapter hatte dort ein Listener-Leck.
3. **Der Login liegt verschlüsselt** in `login.json`, nie im Klartext und nicht mehr in einem Datenpunkt; ein alter `auth.session` zieht beim Start einmal um.
4. **Sprechende State-IDs, ein Kanal je Gruppe gleicher Art**, darin jeder Wert ein einfacher Datenpunkt: `status` (Gerät), `run` (laufendes Programm), `doors`, `events`, `counters`, dazu die Ordner der Geräteteile (Nr. 56); ein älterer Baum zieht beim Start um.
5. **Ein `applyBshItem`-Pfad für REST und Strom** — auch aktives und gewähltes Programm laufen als synthetische Items hindurch.
6. **Der Strom setzt nur Werte, REST besitzt die Metadaten** — der Strom legt ein Objekt höchstens neu an; Ausnahmen sind ein neu gesehener Listenwert (Nr. 42), die einmalige Namens-Auffrischung und die Einheit einer gemeldeten Zahl (Lauf- und Statuswert): Einheit, Rolle und Grenzen folgen der Antwort in beide Richtungen (`followUnit`), erst das Objekt, dann der Wert, je Datenpunkt nacheinander (`oneAfterAnother`). Aufgefrischt wird durch Zusammenführen (`metaSignature`), nie durch Löschen; ein Datenpunkt verschwindet nie, weil er in einer Antwort fehlt.
7. **Eine Option geht an das laufende Programm, sonst an das gewählte.**
   - In Run und Pause nimmt `programs/active/options` jede Option, die die Definition des laufenden Programms trägt (`runningOptionKey`); alles andere geht wie außerhalb eines Laufs an `selected/options`, und nur Optionen des gewählten Programms. Antwortet Home Connect `NoProgramActive`, geht sie einmal an das gewählte, wenn dieses Option und Wert kennt — nur dann warnt die Ablehnung nicht (`goesOnFrom`), jede andere abgelehnte Schreibung tut es; nach jeder anderen Ablehnung wird `/programs/active` nachgelesen.
   - Die Objekte tragen die Vereinigung aller Programme, je Programm eine Definition im Cache `native.programOptions` (`PROGRAM_DEF_GENERATION`); beschreibbar ist eine Option, sobald ein Programm sie ohne `access: "read"` anbietet.
   - Eine Definition gilt als vorläufig, wenn sie bei ausgeschaltetem Gerät (`ProgramDef.off`) oder ohne Wahl des Programms (`ProgramDef.sel`) gelesen wurde, und wird dann einmal neu gelesen — ein Gerät beschreibt jedes Programm mit den Optionen des gewählten.
   - **Startwerte** (StartInRelative/FinishInRelative) bleiben vor dem Start als Wunsch mit `ack:false` stehen (`startWishes`, nur im Speicher) und gehen mit `programs.start` hinaus; bei gesetztem Aufschub wird ein abgelehnter Start nie ohne Optionen wiederholt (sonst Sofortstart); in DelayedStart geht die Schreibung an `programs/active/options`.
8. **Nur das Gerät bestätigt eine Schreibung** — `ack:true` setzt erst die Meldung im Strom, nie die angenommene Anfrage; eine abgelehnte Schreibung liest die Ressource einmal nach; ein Knopf fällt auf `false`, sobald Home Connect antwortet.
9. **`info.reachable` je Gerät** aus der Geräteliste und CONNECTED/PAIRED/DISCONNECTED; `statusStates.onlineId` am Geräteobjekt (voller Pfad) macht daraus das Symbol im Objektbaum.
10. **Der Adapter räumt beim Update selbst auf** — alte Bäume verschwinden, was an ihnen hing, wird übernommen (Nr. 37).
11. **Die Summen `info.devices*` haben EINE Rechenstelle**, `writeDeviceRollup()`; im Durchgang einmal am Ende.
12. **Name = eigener Text > Cloud-Name > abgeleitetes Englisch** (`humanizeId`); die Beschreibung ist eine Erklärung aus `state-texts`, nie der BSH-Schlüssel, ohne Eintrag leer.
13. **`info.connection` hat EINEN Schreiber** — `main` schreibt „angemeldet UND Strom oben“.
14. **Der Schreibpfad ist typisiert** — `coerceForType` bringt den Wert in den `common.type`; was sich nicht wandeln lässt, geht nicht hinaus (debug).
15. **Cloud-Text wird gesäubert** (`cleanLabel`), bevor er Objektname oder Logtext wird; in `native` landen nur Strings.
16. **Der Transport ist gedeckelt und überwacht** — Antwort höchstens 4 MiB, Aufbau-Wächter und Keep-Alive am Strom; ein Ausfall von Home Connect steht nur auf debug, eine behebbare Ablehnung warnt einmal.
17. **Der Verbindungstest prüft wirklich** — eine echte Anfrage der Geräteliste, dazu Stromzustand und letzter Grund.
18. **Die Namensvergabe erreicht auch bestehende Bäume** — beim Priming, ohne Cloud-Aufruf (`refreshLegacyLabels`, `refreshValueLabels`, `refreshChannelNames`, auch die Kanäle der Läufe und der Programm-Statistik).
19. **Die Manifest-Objekte benennt der Adapter bei jedem Start selbst** (`refreshManifestObjects`), weil js-controller `common.name` im Bestand behält; die Ids stehen wörtlich am Aufruf, sonst sieht das Gate sie nicht.
20. **Nach einem Stromausfall ab 60 s werden die Geräte neu gelesen**, höchstens einmal je Stunde (ein fälliger Durchgang wartet auf das Ende des Fensters).
21. **Ein am GERÄT gewähltes Programm stellt das Options-Gatter neu.**
22. **Ein rotierender Token, der nicht gespeichert werden konnte, wird als das gemeldet, was er ist** — kein gescheiterter Refresh.
23. **Ein fehlgeschlagener Schreibvorgang gilt nicht als erledigt** — weder bei Namen noch bei Metadaten.
24. **Die Erklärung eines Befehls hängt am BSH-Schlüssel**, nicht am Weg, auf dem sein Name kam.
25. **Status und Einstellungen tragen eigene Namen** wie alles andere (Rangfolge Nr. 12).
26. **Die undokumentierten Zusatzdaten des erweiterten Zugriffs** haben eigenen Namen und Erklärung in `state-texts`.
27. **Ob und wie eine Einstellung stellbar ist, sagt nur `GET /settings/{key}`** (Cache `native.settingDefs`); solange diese Definition fehlt, ist die Einstellung nur lesbar. Eine dauerhaft abgelehnte Definition ruht 6 h. Ein Eintrag einer älteren Generation (`SETTING_DEF_GENERATION`) wird einmal neu gelesen und gilt bis dahin weiter; eine Grenze (`min`/`max`/`step`), die die Definition nicht mehr nennt, verschwindet vom Objekt.
28. **Jedes Gerät trägt ein Piktogramm** als `data:image/svg+xml;base64` in `common.icon`, gemalt nur in `currentColor` oder `none` — nur eine Inline-URI folgt der Farbe des Themes.
29. **Gerätezustände sind Antworten, keine Fehler** — „keins“ kommt als `null`, „beschäftigt“ und „nicht unterstützt“ als `undefined`; sie warnen nie und beenden eine Fehler-Episode der Endpunkt-Art.
30. **„Nicht bereit“ liest der Adapter nach 30/60/120 s selbst nach** und wartet dann auf das nächste CONNECTED, alles auf debug (H-13); ein unerreichbares Gerät bekommt keinen Neuversuch.
31. **`selectedProgram` listet nur, was Home Connect zur Wahl anbietet**, plus „Kein Programm“; ein nur gefahrenes Programm steht allein bei `activeProgram`, eine Schreibung darauf geht nicht hinaus und meldet sich auf info.
32. **Startkette: Liste → Strom → Geräte lesen → Abo**, Abo und Strom immer, auch wenn der Abgleich scheitert; ein Gerät, das scheitert, kostet die anderen nichts. Ein Verbindungsereignis für ein gelistetes, noch nicht erreichtes Gerät übernimmt der Durchgang (`listedNotReached`).
33. **Die lokalen Startschritte laufen einmal in `onReady`** vor der Zugangsdaten-Prüfung (Migrationen, Priming, Erreichbarkeit); der Anmelde-Rückruf übernimmt nur Geräte, Strom und Abo. `auth.signedIn` fällt beim Start wie beim Stopp auf false.
34. **Eine Option geht mit dem Schlüssel des gewählten Programms hinaus** (`ProgramDef.keys`), der Wert in dessen Wertfamilie — zwei Gerätefamilien benennen dieselbe Option verschieden.
35. **Programmlisten tragen listen-eindeutige Kurzwerte** — bei gleichem letztem Segment die letzten zwei (`heatingmode.doughproving`); das mehrdeutige nackte Segment wird nicht gesendet (warn mit den gültigen Werten).
36. **Die Geräte-Id ist Modell + die letzten vier Zeichen der Stücknummer**, einmal vergeben, mit `native.idScheme` markiert, nie neu abgeleitet; ein älterer Baum zieht einmal um.
37. **Ein 1.6.x-Baum gibt ab, was an ihm hängt** — Räume, Funktionen und Aliase ziehen zum Nachfolger, sobald das Gerät vollständig gelesen ist; eine Aufzeichnung nur, wo genau ein Nachfolger gleichen Typs lebt, sie entscheidet nie und steht in keiner Logzeile.
38. **Eine unbestätigte Anmeldung fragt höchstens eine Stunde nach Links** (`SIGN_IN_WINDOW_MS`, H-10).
39. **Eine abgelehnte Anmeldung sagt, was Home Connect geantwortet hat** — Wortlaut in `auth.lastError`, Hinweis in Log und Panel; ein Ausfall (Status 0, 5xx) ist keine Ablehnung und steht nur auf debug. Nötig ist nur die Client ID, das Secret geht nur mit, wenn eines eingetragen ist.
40. **Kodierte Gerätedaten werden entschlüsselt, nie roh gezeigt** (H-01: `history.*`, `statistics.<programm>.*`, `status.errorCodes`, das Programm eines Favoriten und einer geplanten Aufgabe, Listen wie deren Wochentage); eine unbekannte Form schreibt nichts und meldet sich einmal je Lauf auf info.
41. **Wertebeschriftungen kommen aus der eigenen Tabelle in Systemsprache**, die Cloud füllt nur Lücken, das Kürzel ist nie eine Beschriftung.
42. **Jede Aufzählung trägt eine Liste, die ihren Wert enthält** — Cloud-Liste > Katalog > gesehene Werte (`native.seenValues`, nur wachsend).
43. **Programmnummern: gelernt vor beschrieben vor Nummer** — das im Lauf gesehene Programm (`native.programUids`) schlägt die Starttabelle, sonst `program<nummer>`; die Statistik-Id ist das Wertende des Programmschlüssels und zieht beim Lernen um. Ein widerlegter Tabellen-Eintrag wird einzeln nach Messung korrigiert, der alte steht in `FORMER_PROGRAM_UIDS`.
44. **Ein Objekt wird je Start höchstens dreimal geschrieben** — ein Options-Objekt behält den Schlüssel, mit dem es angelegt wurde, ein Kanal wird einmal je Lauf geschrieben.
45. **Die Wasserzähler stehen in Litern** — die Cloud schickt Milliliter, auch wenn sie `l` als Einheit nennt.
46. **Geschrieben wird nur, was sich ändert** — Objekte über den Master `KnownObjects`, nur lesbare Zustände gegen `StateMirror`, beschreibbare per `setStateChangedAsync`; Löschungen vergessen, Raum- und Alias-Schreibungen gehen immer hinaus. Schreibvorgänge auf denselben Datenpunkt laufen nacheinander (`inTurn`), sonst fällt der zweite von zwei gegensätzlichen Werten im selben Moment weg.
47. **Ein Datenpunkt zeigt seinen Wert so, wie ein Nutzer ihn liest** (Vorbild Home Assistant) — An/Aus ist ein Schalter (H-02), eine Zahl steht in der Einheit aus krobis Tabelle (H-03), umgerechnet nur aus der erwarteten Geräteeinheit und Schreibungen zurück in sie; ein alter Datenpunkt wird beim Start genau einmal umgestellt.
48. **Der Baum ergibt auf jedem Gerätetyp Sinn.**
    - Verbindung und Firmware-Interna werden nie ein Datenpunkt (H-04); unter `info` stehen `firmware`, `firmwareUpdateAvailable`, der Knopf `firmwareUpdate` (der eine Platz beider Installationsbefehle, nie unter `commands`) und die Signalstärken `wifiSignal`/`cameraWifiSignal` (dBm).
    - Der Verlauf hat einen Kanal je Lauf, vom neuesten zurück (H-05); `history.latest` trägt auch die Laufzusammenfassung, je Datenpunkt EIN Schreiber; ein Lauf mit 0 min läuft noch und zählt nicht dazu (`finishedRuns`).
    - Restzeit und Fortschritt sind außerhalb eines Laufs leer (C-01); ein Objekt ohne `type` wird beim Start gelöscht (H-06).
49. **Ein Laufwert ist keine Option** (H-07) — die feste Liste in `run-values.ts` steht nur lesbar unter `run`, die eines Geräteteils nur lesbar in dessen Ordner (Nr. 56), Grundprogramm und Name eines Favoriten unter `programs`, nie im Schreibgatter oder Startauftrag.
50. **Der Diagnosebericht liest live, ohne den Baum zu ändern** — über `readRaw` mit demselben Budget, aber ohne Abgleich und Speicher; er fragt nicht bei Stopp, Sperre, fehlender Anmeldung oder zu langer Fehlerserie.
51. **Die Kontodienste der App erscheinen nur im App-Zugang und werden gefragt wie die App sie fragt** — `programs.recommendedStart` (nur bei Ready mit gewähltem Programm und Startaufschub, nie bei eigener Smart-Start-Option — sie steht mit der Programmdefinition im Cache (`ProgramDef.ownStart`), fehlt die Angabe, wird die des gewählten Programms einmal neu gelesen; angelegt erst mit Programm und bekannter Dauer), `programs.dryRecommendation` (Trockner), `appFavorites` (nur reine App-Favoriten, entfernt nur nach einer vollständigen Liste). Sie laufen neben dem Durchgang, nie in ihm.
52. **Ein Ereignis, dessen Ende niemand hörte, wird im App-Zugang nachgetragen** — `settleEvents` liest nach jedem Durchgang einmal die Meldezentrale; der neueste Eintrag entscheidet, außer der Datenpunkt änderte sich danach oder der Strom sprach inzwischen; ein fehlender Eintrag sagt nichts und legt nichts an.
53. **Was das Gerät den Empfänger zählen lässt, zählt der Adapter** — das Merkmal `<Zeit>.AutoCounting` entscheidet, sonst verstrichene Zeit an Kochfeld, Haube und Backofen und Restzeit am Backofen; nur im Lauf, nie für ein getrenntes Gerät, weitergezeigt nur mit einem Lebenszeichen des Ereignisstroms (`onTraffic` → `heard`, höchstens einmal je Minute) — schweigt er, steht die Zeit, danach steht die wirklich vergangene da, nie für Waschmaschine, Trockner und Geschirrspüler (sie schicken ihre Zeiten selbst).
54. **Ein abgelehnter Start lässt nur die Option weg, die die Ablehnung nennt** — `retryWithoutRefused`, höchstens drei nacheinander, nie eine Startzeitvorwahl; nennt die Ablehnung keine, bleibt der eine Versuch mit den Vorgaben.
55. **Läuft ein Programm und der Betriebszustand folgt nicht binnen 10 s, liest der Adapter ihn einmal nach** (`questionState`) — übernommen wird nur der Betriebszustand, ein Zustand aus dem Strom gewinnt, erst das nächste gemeldete Programm fragt wieder.
56. **Ein nummerierter Geräteteil mit mehreren Werten hat einen Ordner** (H-15) — `zones.<Nr>`, `favorites.<Nr>`, `favoriteGroups.<Nr>`, `cavities.<Nr>`, `cavityDoors.<Nr>`, `presets.<Nr>`, `scheduledTasks.<Nr>`, die Kameras unter `camera.<Nr>` neben dem Bild-Knopf, sonst der Name des Teils in der Mehrzahl; `partValue()` entscheidet allein am Schlüssel.
    - Jeder Wert trägt sein Teil im Namen („Kochzone 500: Leistungsstufe“, `namedInPart`), nie die Lage: sonst hießen zwei Datenpunkte eines Geräts gleich (D19). Ein App-Favorit trägt seinen Namen, der zweite gleichnamige eine Zahl (`favoriteNames`).
    - Die Nummer steht in `native.<teil>`, die Lage in `native.<teil>Selector`; sie benennt den Ordner und ist kein Datenpunkt, ebenso wenig Form, Größe und Platz einer Kochzone. Ein Teil mit eigenem Namen (Favorit, Gruppe, Voreinstellung, Aufgabe) heißt wie dieser, ohne ihn „Favorit 1“.
    - Ob ein Wert eine Einstellung ist, sagt der Schlüssel (`isSettingKey`), nie der Kanal — ein Favorit ist stellbar, obwohl er nicht unter `settings` steht.
    - Zeiten eines Teils zählen und leeren sich nach dem Betriebszustand des Teils (Nr. 53, C-01); ruht das ganze Gerät, zählt auch kein Teil.
    - Texte, Einheiten und Listen gelten je Teilart (`<n>` in den Tabellen), sonst die des gleichen Werts am ganzen Gerät. Jede Teilart hat Name und Erklärung in `state-texts.ts`; ein neuer Schlüssel kommt dort und in `FIELDS` (`value-transformer.test.ts`) dazu, ein reines Zeichenmaß des Kochfelds in `DRAWING_FIELDS`.

## Wertekonvertierung (value-transformer)

- **Ohne Wert kein Wert** — fehlt der Wert oder ist er `null`, entsteht keiner, an jeder Expansion (Ereignis, Tür, `programRunning`, Fallback).
- **Ereignis** → boolean: `Present` und `Confirmed` → `true`, nur `Off` beendet es (bestätigt heißt quittiert, die Ursache steht noch).
- **Enum** → Kurzwert (`…OperationState.Run` → `"run"`) + `common.states`, nur einfache Texte in Systemsprache; Programmlisten tragen `""` = „kein Programm“.
- **Beschreibbare Enums** tragen die vollen BSH-Werte in `native.bshValues`; der Schreibpfad löst `on`, `On`, `ON` und den vollen Wert gleich auf, ein nicht angebotener Wert geht nicht hinaus.
- **Zahl** → number + `unit` + `min`/`max`/`step`, Grenzen nach innen gerundet. **`access: "read"`** ⇒ `write:false`, auch bei Einstellungen.
- **Tür** → `doors.door`, bei verriegelbaren Typen dazu `doors.doorLocked`, Fächer als `doors.<fach>`.

## Quirks / Always-Rules

- **`onUnload`:** wartende Anfragen zuerst mit nein beantworten (während des Stopps läuft kein `delay` mehr), Budget übergeben, Timer und Diagnose stoppen, die Offline-Anzeigen schreiben, dann `authCtl.settle()`, den laufenden Start und alle angestoßenen Aufgaben abwarten (`PendingWork` in `main.ts`, `appliance-sync.ts` und `auth-controller.ts`), zuletzt noch einmal nachsehen, ob eine Anzeige an ist (`stampOffline`), `callback()` erst danach. Gewartet wird nur in `onUnload`, nie im `cleanup` von `failStart` (der Start wartete auf sich selbst). Jeder Schritt des Starts prüft `terminating`; neue Arbeit ohne `await` läuft über `guarded`, `guard` oder `underway.follow`, ein Wecker der Anmeldung über `later`.
- **Die Startkette fängt ihre Fehler selbst** — sie ist der Rückruf der Anmeldung, ein durchgereichter Fehler gälte dort als gescheiterte Anmeldung. Startfehler laufen über `failStart`: fehlende Client ID = `SettingsError` (Code 11), alles andere Code 6, auch ein unbrauchbarer Datenordner (`checkDataFolder`).
- **Gerätefluss:** nur ein OAuth-Fehlercode beendet den Code; ein Transportfehler, 5xx oder unbekannter Code fragt denselben Code weiter ab. Konfigurationsfehler warnen einmal und versuchen es nach 5 min erneut.
- **Schreibsperre:** eine Einstellung ohne `KnownState.write === true` schickt nichts — eine Regel mit dem Objekt, nie eine zweite Liste.
- **Löschen** geht über `removeOwn` → Master `removeObject`, vergessen wird nur wirklich Gelöschtes. Umzug und Ablösung laufen nur über `datapoint-move`: gleicher Datenpunkt → `moveDatapoints` (`fill`, wo der Adapter das Ziel selbst anlegt), ersetzt → `replaceDatapoints`.
- **DEPAIRED** entfernt Baum, Mitschnitt und Kameraordner; `Cooktop` ist ein anderer Name für `Hob`.
- **Die Cloud schickt kodierte Programmdaten erst nach einem Lauf**, nicht im Start-Abgleich — was beim Update umziehen soll, braucht einen Weg aus dem gespeicherten Baum.
- **API-Grenze:** `isRecord`/`numberOrUndef`/`stringArrayOrUndef` vor jedem Zugriff auf fremde Daten.

### Rate-Limits (amtlich, nie neu recherchieren)

- **Die Zahlen kommen allein aus `src/lib/api-limits.json`**, jedes Limit mit Quelle als eigene Gegenstelle: 1000 REST-Anfragen/Tag, 50/min, 10/s (Burst 20), 5 Programmstarts und 5 Stopps/min, Token-Refresh 10/min und 100/Tag, 10 Ereigniskanäle zugleich, 10 Fehlerantworten in Folge je 10 min → 10 min Sperre. Der Ereignisstrom ist der Update-Pfad (1 Anfrage), es gibt kein Polling.
- **Die Fehlerserie steht bei der REST API, nicht beim Host** — eine Wahl, keine Doku-Aussage: der Poll des Anmeldelinks antwortet alle 5 s mit einem Fehler und löst keine Sperre aus. `errorBudgetLeft()` hält die Definitions-Abrufe `ERROR_RESERVE` vor dem Maximum an.
- **Der Begrenzer** (`spaceRequests`/`pumpSlots`) zählt genau wie der Richter: jede Anfrage in jeder Gegenstelle, die sie fasst, auch die Wiederholung nach 401. Ein Platz hält, solange die Anfrage unterwegs ist, dann ab der ANTWORT, ohne Antwort ab dem Senden. Der Sendestempel kommt nach dem Transportaufruf, der Antwortstempel direkt nach den Kopfzeilen; eine nicht gesendete Anfrage gibt ihren Platz zurück.
- **Rangfolge:** Anmeldung, Befehle und Verbindungstest vor dem Strom-Aufbau vor dem Lesen; ein gehaltener Start hält keinen Stopp auf.
- **Halten (H-14):** bis eine Minute EINE info-Zeile mit Limit und Dauer; länger (Tagesfenster, Fehlerserie) eine Warnzeile je verbrauchtem Fenster, dann werden Befehle verworfen, Lese-Anfragen warten.
- **Nach einem 429 geht an dieselbe Gegenstelle bis zum Fristende nichts hinaus** (Retry-After, ohne Kopfzeile 60 s, `armRatePause` nimmt die längste Pause; jeder Host hat seine eigene Sperre in `blockedUntil`, die der Kontodienste steht nur auf debug) — geurteilt an der einen Stelle, die jede Anfrage passiert (`spaceRequests`/`pumpSlots`): Anmeldung und Strom warten, ein Befehl wird verworfen, eine Leseanfrage und der Bericht entfallen, der Verbindungstest nennt die Restzeit. `noteBlock` schreibt EINE Zeile je Sperre und Limit (`rateLimitName`, aus `error.description`), alles Weitere steht auf debug.
- **Was ein Durchgang nicht bekam, wird nachgelesen** (Sperre, Status 0, 5xx; ein Nein nicht): `apiGet` meldet den Pfad an `noteMissed`, ohne Liste kommt der ganze Durchgang, sonst liest `readMissed` nur den fehlenden Teil. EIN Zeitgeber für Ausfall und Nachlesen (`scheduleReconnectSync`): nach einer Sperre einmal nach der Frist, sonst 1 min, verdoppelt bis 1 h. Der alte 1.6.x-Baum geht erst, wenn kein Teil des Geräts fehlt.
- **Über den Neustart:** `request-times.json` spätestens 60 s nach einer Anfrage und beim Stopp — Home Connect zählt je Konto, nicht je Prozess.

## Tests

- **vitest neben dem Code** (`src/**/*.test.ts`), die drei Orchestratoren und `main.ts` über Ports und Attrappen mit eigener Uhr. Wer `value-transformer` lädt, braucht die adapter-core-Attrappe (I18n) — das echte Modul beendet den Prozess.
- **`src/decisions/`** hält die versiegelten Entscheidungen; geändert werden diese Wächter nur durch die Werkbank.
- **Panel:** `npm run test:admin` (Typprüfung, Lint, vitest + jsdom gegen die echte `ConfigGeneric`), CI-Job `admin-component`.
- **Objekt-Inventar:** `npm run test:inventory` baut NICHT, vorher `npm run build`. `test/inventory.js` startet den Adapter gegen `test/fixtures/inventory/*.json` (alle 17 Gerätetypen, nie nur krobis Geräte; der Dateiname gibt die Kennung, `type` in der Datei den Typ, `WasherDryerNoSmartStart` ist ein zweiter Waschtrockner ohne eigenen Smart Start); `inventory-fetch-hook.cjs` ersetzt `fetch` im Adapterprozess und weist jede unbekannte Adresse ab, der Adapter selbst hat keine Test-Naht.
  - Das Ende der Startkette zeigt `info.devicesOnline`, nicht `info.connection` (wird nach Nr. 32 früher wahr).
  - Fixtures dürfen nicht schrumpfen: die Aufstiegs-Suite verlangt für jedes fehlende Objekt eine Löschung, der Adapter löscht aber nie, was eine Antwort nicht nennt. Laufwerte (Nr. 49) kommen mit `/programs/selected`, nie in den Programmdefinitionen.
  - Der Tempo-Haken `inventory-pacing-hook.cjs` weitet die Grenzen ×1000, nie in den gezählten Installationen; `press-hook.js` senkt sie für die Druck-Suite.
- **`test/integration.js`, `test/inventory.js` und `test/fleet-suites.js`** sind Vorlagen der Flotte; eine neue Fassung kommt von der Werkbank.
