import { join } from "node:path";
import * as utils from "@iobroker/adapter-core";
import { I18n } from "@iobroker/adapter-core";
import { AccountServices } from "./lib/account-services";
import { APP_CLIENT_ID } from "./lib/app-client";
import { type AdapterPort, ApplianceSync } from "./lib/appliance-sync";
import { AuthController, type AuthOptions, type AuthPort } from "./lib/auth-controller";
import type { WriteRequest } from "./lib/command-dispatch";
import { writeDataFile } from "./lib/data-file";
import { replaceDatapoints, resumeMoves } from "./lib/datapoint-move";
import { LogRing } from "./lib/diagnostics/log-ring";
import { ReportAccess } from "./lib/diagnostics/report-host";
import { ReportJobs } from "./lib/diagnostics/report-jobs";
import { HomeConnectReportSource } from "./lib/diagnostics/report-source";
import { TrafficRecorder } from "./lib/diagnostics/traffic-recorder";
import { errText } from "./lib/err-text";
import { EventStream } from "./lib/event-stream";
import type { JsonResult } from "./lib/http";
import type { I18nKey } from "./lib/i18n";
import { KnownObjects, coveredBy } from "./lib/known-objects";
import { LiveUpdates } from "./lib/live-updates";
import { LoginStore } from "./lib/login-store";
import { migrateNativeKeys } from "./lib/native-key-migration";
import { HomeConnectAuth, type TokenMode } from "./lib/oauth";
import { OwnTree } from "./lib/own-tree";
import { PanelMessages } from "./lib/panel-messages";
import { PendingWork } from "./lib/pending-work";
import { DEFAULT_BASE_URL, REQUEST_TIMES_FILE, RequestGate } from "./lib/request-gate";
import { RestTransport } from "./lib/rest-transport";
import { SETTINGS_MIGRATIONS } from "./lib/settings-migrations";
import { looksLikeClientId } from "./lib/sign-in-help";
import { SettingsError, failStart } from "./lib/start-failure";
import { StateMirror } from "./lib/state-mirror";

/** ioBroker system language → Home Connect locale for the Accept-Language header. */
const SYSTEM_TO_BSH_LOCALE: Partial<Record<string, string>> = {
  de: "de-DE",
  en: "en-GB",
  ru: "ru-RU",
  pt: "pt-PT",
  nl: "nl-NL",
  fr: "fr-FR",
  it: "it-IT",
  es: "es-ES",
  pl: "pl-PL",
  uk: "uk-UA",
  "zh-cn": "zh-CN",
};

/** Notification scope + category (declared in io-package.json `notifications`). */
const NOTIFY_SCOPE = "homeconnect";

const NOTIFY_CATEGORY = "userActionRequired";

/** The settings panel's sign-in commands — both accesses' steps, each answered by {@link PanelMessages.answerSignIn}. */
const SIGN_IN_COMMANDS: ReadonlySet<string> = new Set([
  "requestSignIn",
  "resetLogin",
  "appSignInLink",
  "appSignInComplete",
]);

/**
 * ioBroker.homeconnect — Home Connect / BSH home appliances (Bosch, Siemens,
 * NEFF, Gaggenau) via the Home Connect cloud API. Greenfield TypeScript rewrite:
 * OAuth device flow, a clean device tree (folders named by the model and the
 * appliance's own number, speaking state ids below), a single live event stream, and a
 * write path that turns state changes back into Home Connect commands.
 */
class Homeconnect extends utils.Adapter {
  // Construction seams for the three collaborators. Production uses the real
  // classes; the orchestration tests swap them for fakes so onReady's wiring, the
  // REST paths and the teardown are testable without a network. Behaviour is
  // unchanged — same constructors, same arguments.
  private makeSync: (port: AdapterPort) => ApplianceSync = port => new ApplianceSync(port);
  private makeAuthController: (auth: HomeConnectAuth, port: AuthPort, options: AuthOptions) => AuthController = (
    auth,
    port,
    options,
  ) => new AuthController(auth, port, options);
  makeEventStream: (deps: ConstructorParameters<typeof EventStream>[0]) => EventStream = deps => new EventStream(deps);

  authCtl: AuthController | undefined;
  eventStream: EventStream | undefined;
  sync: ApplianceSync | undefined;
  /**
   * The services of the Home Connect account the app uses (recommended start, favourites, dryer recommendation) — only
   * in the app access, whose token they accept.
   */
  accountServices: AccountServices | undefined;
  /**
   * The ioBroker system language (`system.config.language`), read once in onReady.
   * `this.language` stays empty for an adapter that does not declare
   * `useFormatDate` (js-controller 7.2.2) — reading it left every value label
   * English and never sent an Accept-Language to the cloud.
   */
  systemLanguage: string | undefined;
  /**
   * The own objects as the database holds them, read once in onReady (fleet master): a write that would change nothing
   * is left out, and overlapping writes of one object follow each other.
   */
  readonly known = new KnownObjects(this);
  /**
   * The own states' last values, read once in onReady: a read-only state is compared
   * here instead of in the database (tooling round 62 — `setStateChangedAsync` reads
   * the state on every call).
   */
  readonly stateMirror = new StateMirror();
  /** The start has read its own objects and states: from here on a marker write compares in memory. */
  private ownStatesRead = false;
  /**
   * The instance's data folder ("" until onReady knows it): the login file and the places of the last day, which outlive
   * a restart there (request-budget.ts).
   */
  dataDir = "";
  /**
   * Set the moment onUnload runs. The sign-in/sync chain is fire-and-forget; on
   * a stop right after start it would otherwise keep syncing past the teardown
   * and even re-open the event stream — whose timer the host then refuses with
   * "setTimeout called, but adapter is shutting down".
   */
  terminating = false;
  /**
   * What still writes when a stop comes: the start itself, and the appliance reads that run on behind a sign-in or an
   * outage. The stop waits for them before it reports done — a write that lands later meets a closed database.
   */
  readonly underway = new PendingWork();
  /** Reports the start as over to {@link underway}, whichever way it ended. */
  private startEnded = (): void => undefined;
  /**
   * The two halves of `info.connection`, owned here so the flag has ONE writer:
   * the sign-in (a usable token) and the live event stream. Either half alone
   * used to write the flag — a routine token refresh flipped it green while the
   * stream was down, and the next reconnect attempt flipped it back.
   */
  signedIn = false;
  streamUp = false;
  /** The adapter's last log lines at every level — what a diagnostics report shows of the past. */
  readonly logRing = new LogRing();
  /** Every answer Home Connect gave, per appliance and for the account, for the diagnostics report (memory only). */
  readonly recorder = new TrafficRecorder();

  /** The place every request to Home Connect passes: the limits and the blocks. */
  readonly gate = new RequestGate(this);
  /** The REST calls to Home Connect: token, 401 refresh, classified answers. */
  readonly rest = new RestTransport(this);
  /** The stored login. */
  readonly login = new LoginStore(this);
  /** The own objects and states: read once, written only on a change. */
  readonly tree = new OwnTree(this);
  /** The answers to the buttons of the settings page. */
  readonly panel = new PanelMessages(this);
  /** What the diagnostics report reads of the running adapter. */
  readonly report = new ReportAccess(this);
  /** The event stream, and the re-read of what it or a pass missed. */
  readonly live = new LiveUpdates(this);

  /** Answers the admin's diagnostics card (list the appliances, read one and hand back its report). */
  private readonly diagnostics = new ReportJobs(new HomeConnectReportSource(this.report.reportHost()));

  /**
   * @param options adapter options passed through by js-controller
   */
  public constructor(options: Partial<utils.AdapterOptions> = {}) {
    super({
      ...options,
      name: "homeconnect",
    });

    this.on("ready", this.onReady.bind(this));
    this.on("stateChange", this.onStateChange.bind(this));
    this.on("unload", this.onUnload.bind(this));
  }

  /** Adapter start. Async body with a top-level try/catch (never a call-site .catch). */
  private async onReady(): Promise<void> {
    try {
      // Translated texts (object names, connection test answers) come from admin/i18n. First, before anything can
      // translate: js-controller delivers messages before onReady has finished, so the message handler comes after.
      await I18n.init(join(this.adapterDir, "admin"), this);
      // From here on a stop waits for this start; one that came during the translations ends it now.
      void this.underway.follow(new Promise<void>(resolve => (this.startEnded = resolve)));
      if (this.terminating) {
        return;
      }
      // From here on the diagnostics report's log ring hears every line, debug included.
      this.logRing.hook(this.log);
      this.on("message", this.onMessage.bind(this));
      // Obsolete instance keys are nulled once; that write restarts the instance, so this
      // run stops here and the next one starts with the cleaned settings.
      if (await migrateNativeKeys(this, SETTINGS_MIGRATIONS, errText)) {
        return;
      }
      // An interrupted move goes on before anything reads the tree; one that stays open is left alone in this run.
      for (const move of (await resumeMoves(this, errText, {})).values()) {
        if (move.open) {
          this.tree.openMoves.push(move);
        }
      }
      if (this.terminating) {
        return;
      }
      // The own objects and states, read once before anything is written: every later
      // write is compared against them.
      await this.tree.readOwnObjects();
      await this.tree.readOwnStates();
      this.ownStatesRead = true;
      if (this.terminating) {
        return;
      }
      this.dataDir = this.findDataFolder();
      // Before the first request: the day a previous process spent still counts — Home Connect counts per account.
      this.gate.takeOverRequestBudget();
      // The login and the request budget live there — a folder the adapter cannot use ends the start (exit code 6).
      this.checkDataFolder();
      // Before the sign-in: a login still in the datapoint auth.session moves into its file, once.
      await this.login.moveSessionToFile();
      if (this.terminating) {
        return;
      }
      // Whatever goes offline at a stop goes offline at the start too: after a
      // crash, a kill or a power cut the teardown never ran, and nothing else
      // would correct a green marker until a sign-in succeeds — which can take
      // days while a device flow waits for the user, and never happens without
      // credentials.
      await this.tree.setStateIfChanged("info.connection", { val: false, ack: true });
      await this.tree.setStateIfChanged("auth.signedIn", { val: false, ack: true });
      // Nothing asked Home Connect yet this run — the fleet's word for "nothing to report".
      await this.tree.setStateIfChanged("auth.lastError", { val: "Unknown", ack: true });

      // Before the credential check, so an instance that is not configured yet still gets its manifest objects named.
      await this.refreshManifestObjects();

      // The local start-up steps run ONCE per run, here — none of them talks to
      // the cloud. In the sign-in callback they ran again on every runtime
      // re-sign-in: priming added every writable option back into the armed
      // option gate (writes to other programs' options went out), and the
      // reachable stamp flipped every online appliance to offline. The previous
      // adapter generation's trees are sorted out first (removed, or held for
      // their appliance when something is attached to them), then device trees
      // move to the current id rule, then renamed datapoints WITHIN a device,
      // then the history runs and the untyped leftovers (decision 48) —
      // all BEFORE priming, so the in-memory maps only ever see current ids; the
      // unreachable stamp comes last: the previous run's values survive in the
      // database, and nothing else corrects a stale "reachable".
      this.systemLanguage = await this.readSystemLanguage();
      const sync = this.makeSync(this.makePort());
      this.sync = sync;
      const steps: Array<[string, () => Promise<unknown>]> = [
        ["legacy cleanup", () => sync.sortOutLegacyTrees()],
        ["device id migration", () => sync.migrateDeviceIds()],
        ["datapoint migration", () => sync.migrateRenamedStates()],
        ["history migration", () => sync.migrateHistoryRuns()],
        ["leftover cleanup", () => this.dropUntypedObjects()],
        ["priming", () => sync.primeFromObjects()],
        ["reachable stamp", () => sync.markAllUnreachable()],
      ];
      for (const [name, step] of steps) {
        if (this.terminating) {
          this.log.debug(`start-up stopped before the ${name} — the adapter is shutting down.`);
          return;
        }
        try {
          await step();
        } catch (e) {
          // A start that failed here ends (failStart below) — it never runs on as an empty shell.
          throw new Error(`${name}: ${errText(e)}`);
        }
      }

      if (this.accessMode() === "app") {
        // The app access (beta): the Home Connect app's public client, no Client ID of the user (H-11).
        this.log.debug("sign-in through the Home Connect app's client (app access, beta)");
        const auth = new HomeConnectAuth(
          { clientId: APP_CLIENT_ID, baseUrl: DEFAULT_BASE_URL, flow: "app" },
          (path, form) => this.rest.sendForm(path, form),
        );
        this.accountServices = new AccountServices((url, binary) => this.rest.serviceGet(url, binary));
        this.authCtl = this.makeAuthController(auth, this.makeAuthPort(), { mode: "app", baseUrl: DEFAULT_BASE_URL });
        await this.authCtl.start();
        return;
      }
      const clientId = this.ownClientId();
      const clientSecret = typeof this.config.clientSecret === "string" ? this.config.clientSecret.trim() : "";
      if (!clientId) {
        throw new SettingsError(
          "No Home Connect Client ID configured — open the adapter settings and enter the Client ID of your developer application.",
        );
      }
      if (!looksLikeClientId(clientId)) {
        // Only a warning: Home Connect decides, and says so if it does not know the id.
        this.log.warn(
          `The Client ID does not look like one of Home Connect (64 hexadecimal characters, this one has ${clientId.length} characters) — copy it again from the developer portal.`,
        );
      }

      const auth = new HomeConnectAuth({ clientId, clientSecret, baseUrl: DEFAULT_BASE_URL }, (path, form) =>
        this.rest.sendForm(path, form),
      );
      this.authCtl = this.makeAuthController(auth, this.makeAuthPort(), { mode: "api", baseUrl: DEFAULT_BASE_URL });
      await this.authCtl.start();
    } catch (e) {
      // The fleet's start failure: one error line, the same cleanup as a stop, then the exit code (11 for a setting the
      // user has to change, with a notification; 6 otherwise). A stop during the start is no failure.
      await failStart(this, e, {
        stopping: this.terminating,
        // Without waiting for what is underway: the start itself is, and it waits for this cleanup.
        cleanup: () => {
          this.diagnostics.stop();
          return new Promise<void>(resolve => this.shutDown(resolve, false));
        },
      });
    } finally {
      this.startEnded();
    }
  }

  /**
   * Give the instance's own objects (the manifest's `instanceObjects`) their
   * current name and explanation on EVERY start.
   *
   * js-controller does apply the manifest at each start, but with
   * `preserve: { common: ["name"] }` — so a renamed datapoint reaches new
   * installations only, while an existing tree keeps whatever the version that
   * first created it wrote. Neither the manifest, nor a test, nor a gate shows
   * that; only the real tree of an updated installation does. The adapter owns
   * its datapoints, so it writes them itself.
   *
   * The ids stand at the call, spelled out, instead of in a loop over a table:
   * that is what makes the connection to the manifest greppable — and it is what
   * the fleet's consistency gate reads to prove every manifest object is
   * actually reached.
   *
   * Texts come from `admin/i18n`, the same source the manifest is generated
   * from, so the two can never drift apart. The two channels have nothing to
   * explain and get no description.
   */
  private async refreshManifestObjects(): Promise<void> {
    const t = (key: I18nKey): ioBroker.StringOrTranslated => I18n.getTranslatedObject(key);
    const text = (name: I18nKey, desc?: I18nKey): ioBroker.PartialObject => ({
      common: desc === undefined ? { name: t(name) } : { name: t(name), desc: t(desc) },
    });
    // js-controller extends every manifest object itself before onReady; a refresh
    // that matches what it left is not written again.
    try {
      let patch = text("authChannel");
      if (!coveredBy(patch, this.known.get("auth"))) {
        await this.extendObject("auth", patch);
      }
      patch = text("verificationUrl", "verificationUrlDesc");
      if (!coveredBy(patch, this.known.get("auth.verificationUrl"))) {
        await this.extendObject("auth.verificationUrl", patch);
      }
      patch = text("signedIn", "signedInDesc");
      if (!coveredBy(patch, this.known.get("auth.signedIn"))) {
        await this.extendObject("auth.signedIn", patch);
      }
      patch = text("lastError", "lastErrorDesc");
      if (!coveredBy(patch, this.known.get("auth.lastError"))) {
        await this.extendObject("auth.lastError", patch);
      }
      patch = text("channelInfo");
      if (!coveredBy(patch, this.known.get("info"))) {
        await this.extendObject("info", patch);
      }
      patch = text("connection", "connectionDesc");
      if (!coveredBy(patch, this.known.get("info.connection"))) {
        await this.extendObject("info.connection", patch);
      }
      patch = text("devicesTotal", "devicesTotalDesc");
      if (!coveredBy(patch, this.known.get("info.devicesTotal"))) {
        await this.extendObject("info.devicesTotal", patch);
      }
      patch = text("devicesOnline", "devicesOnlineDesc");
      if (!coveredBy(patch, this.known.get("info.devicesOnline"))) {
        await this.extendObject("info.devicesOnline", patch);
      }
      patch = text("devicesAllOnline", "devicesAllOnlineDesc");
      if (!coveredBy(patch, this.known.get("info.devicesAllOnline"))) {
        await this.extendObject("info.devicesAllOnline", patch);
      }
    } catch (e) {
      // Naming is not worth failing a start over — the adapter works either way.
      this.log.debug(`Could not refresh the manifest object names: ${errText(e)}`);
    }
  }

  /**
   * Delete the objects without an object type in the own namespace (decision 48). The adapter never writes
   * one; they are leftovers another writer created by extending an id that did not exist — e.g. under the
   * device id an appliance had before 1.24.0. The object is only deleted, nothing on it is read.
   */
  private async dropUntypedObjects(): Promise<void> {
    let dropped = 0;
    for (const id of this.tree.untypedAtStart) {
      dropped += await this.tree.removeOwn(id, false);
    }
    if (dropped > 0) {
      this.log.info(`Removed ${dropped} leftover object(s) without an object type.`);
    }
  }

  /**
   * The instance's data folder (`common.dataFolder`, so a backup carries it).
   *
   * @returns its absolute path, or "" when it cannot be found
   */
  private findDataFolder(): string {
    try {
      return utils.getAbsoluteInstanceDataDir(this);
    } catch (e) {
      this.log.debug(`Could not find the instance's data folder: ${errText(e)}`);
      return "";
    }
  }

  /**
   * Make sure the instance's data folder can be used: the places just taken over are written back through the master,
   * which creates the folder on the first start. The start-failure standard: a data file that cannot be read or written
   * ends the start with one error line and exit code 6 — the controller tries again — instead of running on without
   * its stored login.
   *
   * @throws {Error} when the folder cannot be created or written
   */
  private checkDataFolder(): void {
    if (!this.dataDir) {
      return;
    }
    try {
      writeDataFile(this.dataDir, REQUEST_TIMES_FILE, { windows: this.gate.budget.heldPlaces(Date.now()) });
    } catch (e) {
      throw new Error(`the instance's data folder cannot be used: ${errText(e)}`);
    }
  }

  /** Build the port ApplianceSync talks to the adapter through. */
  private makePort(): AdapterPort {
    const unlessClosed = async (id: string, write: () => Promise<unknown>): Promise<unknown> =>
      this.tree.openMove(id) === "closed" ? undefined : write();
    return {
      namespace: this.namespace,
      log: this.log,
      language: this.systemLanguage,
      extendObject: (id, obj) => unlessClosed(id, () => this.known.extend(id, obj)),
      setState: (id, state) => unlessClosed(id, () => this.tree.setStateRemembered(id, state)),
      setStateChanged: (id, state) => unlessClosed(id, () => this.tree.setStateIfChanged(id, state)),
      getState: id => this.tree.readState(id),
      getObject: id => this.getObjectAsync(id),
      removeObject: async id => {
        if (!this.tree.holdsOpenMove(id)) {
          await this.tree.removeOwn(id, false);
        }
      },
      delState: async id => {
        await unlessClosed(id, () => this.delStateAsync(id));
        this.stateMirror.forget(this.tree.fullId(id), false);
      },
      delObjectRecursive: async id => {
        if (this.tree.holdsOpenMove(id)) {
          this.log.debug(`${id} is not removed — a move in it is not complete yet, the next start completes it first`);
          return;
        }
        await this.tree.removeOwn(id, true);
      },
      getForeignObjects: (pattern, type) => this.getForeignObjectsAsync(pattern, type),
      getAdapterObjects: () => this.getAdapterObjectsAsync(),
      setForeignObject: (id, obj) => unlessClosed(id, () => this.known.replace(id, obj)),
      getAliases: () => this.getForeignObjectsAsync("alias.*", "state"),
      getEnums: async () => (await this.getForeignObjectsAsync("enum.*", "enum")) ?? {},
      moveDatapoints: (from, to, options) => this.tree.moveOwn(from, to, options?.fill === true),
      replaceDatapoints: (from, successors) =>
        replaceDatapoints(this, this.tree.fullId(from), oldId => successors.get(oldId) ?? [], errText, {
          write: (id, obj) => this.known.replace(id, obj),
          remove: root => this.tree.removeOwn(root, true),
        }),
      openMove: id => this.tree.openMove(id),
      apiGet: path => this.apiGet(path),
      errorBudgetLeft: () => this.gate.errorBudgetLeft(Date.now()),
      apiWrite: (req, goesOnFrom) => this.apiWrite(req, goesOnFrom),
      services: () => this.accountServices,
      writeOwnFile: (name, data) => this.tree.writeOwnFile(name, data),
      // `fileExists` answers for a file only, never for a folder (js-controller 7.2.5, both object databases), so the
      // folder is deleted straight away; a missing one rejects "Not exists" in Redis and is no error.
      removeOwnFiles: folder =>
        this.delFileAsync(this.namespace, folder).catch((e: unknown) => {
          if (errText(e) !== "Not exists") {
            throw e;
          }
        }),
      setTimer: (cb, ms) => this.setTimeout(cb, ms),
      clearTimer: handle => this.clearTimeout(handle as ioBroker.Timeout),
    };
  }

  /**
   * The way this instance signs in: only the setting `app` chooses the app access (beta); anything else, also a missing
   * or mistyped value, is the developer access.
   *
   * @returns the access mode
   */
  accessMode(): TokenMode {
    return this.config.accessMode === "app" ? "app" : "api";
  }

  /**
   * The Client ID the user entered (developer access). Pasted from the portal it often carries a space or a line break
   * at an end.
   *
   * @returns the id, "" when none is set
   */
  ownClientId(): string {
    const clientId = typeof this.config.clientID === "string" ? this.config.clientID.trim() : "";
    return clientId;
  }

  /** Build the port the AuthController drives the sign-in lifecycle through. */
  private makeAuthPort(): AuthPort {
    return {
      log: this.log,
      loadRefreshToken: () => this.login.loadRefreshToken(),
      saveToken: token => Promise.resolve().then(() => this.login.saveToken(token)),
      setVerificationUrl: async url => {
        await this.tree.setStateIfChanged("auth.verificationUrl", { val: url, ack: true });
      },
      setConnected: async connected => {
        // A sign-in that ends during a stop turns nothing green any more.
        this.signedIn = connected && !this.terminating;
        await this.publishConnection();
      },
      setProblem: async text => {
        await this.tree.setStateIfChanged("auth.lastError", { val: text, ack: true });
      },
      clearStoredLogin: () => this.login.clearStoredLogin(),
      notify: message => this.notifyUser(message),
      onSignedIn: () => this.underway.follow(this.onAuthenticated()),
      setTimer: (cb, ms) => this.setTimeout(cb, ms),
      clearTimer: handle => this.clearTimeout(handle as ioBroker.Timeout),
      setIntervalTimer: (cb, ms) => this.setInterval(cb, ms),
      clearIntervalTimer: handle => this.clearInterval(handle as ioBroker.Interval),
    };
  }

  /**
   * After a successful sign-in (the first one, and every re-sign-in at runtime):
   * read the appliances, subscribe, open the stream. The local steps (migrations,
   * priming, the unreachable stamp) ran once in onReady.
   *
   * Every step is gated on `terminating`. The chain is fire-and-forget, each of
   * its steps takes a while, and a stop right after start would otherwise let
   * the sync keep WRITING OBJECTS after onUnload already reported done — the
   * class of defect observed live on v1.12.0 (host warning "setTimeout called,
   * but adapter is shutting down", online markers written after the teardown).
   */
  private async onAuthenticated(): Promise<void> {
    const sync = this.sync;
    // This is the auth controller's sign-in callback. An error thrown out of it
    // lands in the controller's catch, which can only read it as a failed
    // sign-in: at start-up "Stored login could not be refreshed … retrying"
    // (with a token request every retry). The chain reports its own failures.
    let current = "appliance sync";
    try {
      if (this.terminating) {
        return;
      }
      // The event stream opens right after the appliance list, before the appliances
      // are read (krobi 2026-11-05 18:50, "Strom zuerst"): an event cannot be read
      // afterwards, and the first read of four appliances took a minute (tester
      // report 2026-10-23). Without a list it opens after the subscription below.
      let streamOpened = false;
      const openStream = (): void => {
        if (!streamOpened && !this.terminating) {
          streamOpened = true;
          this.live.startEventStream();
        }
      };
      // The appliance read gets its own catch: a failure there must not cost the
      // write path and the live updates. Before, a single broken response ended
      // the chain right here — the instance stayed signed in, with no event
      // stream and no state subscription, until the next restart.
      if (sync) {
        try {
          await this.live.readAppliances(sync, openStream);
        } catch (e) {
          if (this.terminating) {
            this.log.debug(`start-up chain stopped at the ${current}: ${errText(e)}`);
            return;
          }
          this.log.error(`Setting up the appliances failed: ${errText(e)} — live updates start anyway.`);
        }
        if (this.terminating) {
          return;
        }
        this.live.scheduleReconnectSync();
      }
      current = "state subscription";
      await this.subscribeStatesAsync("*");
      openStream();
    } catch (e) {
      if (this.terminating) {
        this.log.debug(`start-up chain stopped at the ${current}: ${errText(e)}`);
        return;
      }
      this.log.error(`Start-up failed at the ${current}: ${errText(e)}`);
    }
  }

  /**
   * Write `info.connection` from its two halves: signed in AND the live stream
   * up. Only then do values actually flow; a valid token with a dead stream is
   * an instance that shows stale data.
   */
  async publishConnection(): Promise<void> {
    try {
      // The sign-in half on its own, so the settings panel can tell "signed in,
      // live updates down" from "not signed in" — info.connection alone cannot.
      await this.tree.setStateIfChanged("auth.signedIn", { val: this.signedIn, ack: true });
      await this.tree.setStateIfChanged("info.connection", { val: this.signedIn && this.streamUp, ack: true });
    } catch (e) {
      this.log.debug(`Could not write info.connection: ${errText(e)}`);
    }
  }

  /**
   * Messages from the settings panel: "Test connection" (`checkConnection`),
   * "Request a new sign-in link" (`requestSignIn`), "Reset sign-in" (`resetLogin`) and, in the app access (beta),
   * "Open the sign-in page" (`appSignInLink`) and "Finish the sign-in" (`appSignInComplete` with `{ address }`).
   * Async body with a top-level try/catch; every command answers, so the panel
   * never waits on a message that fell through.
   *
   * @param obj the incoming message
   */
  private async onMessage(obj: ioBroker.Message): Promise<void> {
    try {
      if (obj.command === "diagnostics") {
        const answer = await this.diagnostics.handle(obj.message);
        if (obj.callback) {
          this.sendTo(obj.from, obj.command, answer as Record<string, unknown>, obj.callback);
        }
        return;
      }
      if (obj.command === "checkConnection") {
        const answer = await this.checkConnection();
        if (obj.callback) {
          this.sendTo(obj.from, obj.command, answer, obj.callback);
        }
        return;
      }
      if (SIGN_IN_COMMANDS.has(obj.command)) {
        const answer = await this.underway.follow(this.panel.answerSignIn(obj.command, obj.message));
        if (obj.callback) {
          this.sendTo(obj.from, obj.command, answer, obj.callback);
        }
        return;
      }
      if (obj.callback) {
        this.sendTo(obj.from, obj.command, { error: `Unknown command: ${String(obj.command)}` }, obj.callback);
      }
    } catch (e) {
      this.log.error(`onMessage failed: ${errText(e)}`);
      if (obj.callback) {
        this.sendTo(obj.from, obj.command, { error: errText(e) }, obj.callback);
      }
    }
  }

  /**
   * The connection test behind the settings panel's button. Every word of the
   * answer is backed by something actually checked right now: a real request
   * to Home Connect with the current token (refreshed once on a 401), the
   * appliance count from THAT answer, and the live state of the event stream.
   * What cannot be checked is said, not assumed — a rate-limit pause is
   * reported as such instead of spending a call the quota does not have.
   *
   * @returns `{ result }` on success, `{ error }` otherwise (the admin's sendTo contract)
   */
  private checkConnection(): Promise<{ result: string } | { error: string }> {
    return this.panel.checkConnection();
  }

  /**
   * GET a Home Connect resource with the current access token. Retries once after
   * a 401 (token refreshed), honours a 429 Retry-After pause, and dedups failure
   * logging (first per category → warn, repeats → debug, recovery → info).
   *
   * @param path the endpoint path
   * @returns the unwrapped data; `null` when the appliance answered that there is
   *   none (no program selected / active); `undefined` when nothing is known —
   *   a failure, the rate-limit pause, or a busy appliance
   */
  private apiGet(path: string): Promise<unknown> {
    return this.rest.apiGet(path);
  }

  /**
   * Send a resolved write to the Home Connect API (PUT/DELETE), with the same
   * 401-refresh + 429-pause + dedup handling as {@link RestTransport.apiGet}. Unlike the
   * routine sync reads, a write that is dropped is a lost user action — the one
   * line of the block that drops it says so ({@link RequestGate.noteBlock}, H-14).
   *
   * @param req the resolved request
   * @param goesOnFrom the one error key the caller goes on from with another request: no command is lost, no warning
   * @returns the JSON result, or undefined if not signed in / paused
   */
  private apiWrite(req: WriteRequest, goesOnFrom?: string): Promise<JsonResult | undefined> {
    return this.rest.apiWrite(req, goesOnFrom);
  }

  /**
   * Handle a state change: ignore our own confirmed (ack) updates, else route the
   * user's write to the Home Connect API (ApplianceSync owns the try/catch).
   *
   * @param id the full state id
   * @param state the new state (null on deletion)
   */
  private onStateChange(id: string, state: ioBroker.State | null | undefined): void {
    if (!state || state.ack) {
      return;
    }
    if (this.sync) {
      void this.underway.follow(this.sync.handleWrite(id, state.val));
    }
  }

  /**
   * The Accept-Language to request localized names with — the ioBroker system
   * language mapped to a Home Connect locale.
   *
   * @returns a BSH locale like "de-DE", or undefined to let the API default
   */
  acceptLanguage(): string | undefined {
    return SYSTEM_TO_BSH_LOCALE[this.systemLanguage ?? ""];
  }

  /**
   * The system language from `system.config` — the fleet pattern (CLAUDE_PATTERNS.md,
   * "User-Texte lokalisieren"). Unreadable: none — the labels fall back to English
   * and the cloud picks its language itself.
   *
   * @returns an ioBroker language code, or undefined
   */
  private async readSystemLanguage(): Promise<string | undefined> {
    try {
      const config = await this.getForeignObjectAsync("system.config");
      const language = (config?.common as { language?: unknown } | undefined)?.language;
      return typeof language === "string" && language.length > 0 ? language : undefined;
    } catch (e) {
      this.log.debug(`reading the system language failed: ${errText(e)} — labels in English`);
      return undefined;
    }
  }

  /**
   * Raise a persistent user-actionable notification (best effort — a missing
   * notification subsystem must never take the adapter down). js-controller has
   * no adapter API to clear a raised notification; a completed sign-in simply
   * stops re-raising it.
   *
   * @param message the user-facing message
   */
  private notifyUser(message: string): void {
    this.registerNotification(NOTIFY_SCOPE, NOTIFY_CATEGORY, message).catch(e =>
      this.log.debug(`Could not raise notification: ${errText(e)}`),
    );
  }

  /**
   * The adapter stops: close down, and wait for what is still underway.
   *
   * @param callback function to invoke once teardown is complete
   */
  private onUnload(callback: () => void): void {
    // A report still being made ends after its current step, and no message starts a new one (round 165).
    this.diagnostics.stop();
    this.shutDown(callback, true);
  }

  /**
   * Turn every marker off that is still on once nothing is underway any more: one whose "on" was on its way to the
   * database when the stop came, and an appliance's marker a crash left on that the start had not reached yet. The
   * values are the held ones — before the start read them it knows none, and the next start turns them off.
   */
  private async stampOffline(): Promise<void> {
    const { namespace } = this;
    for (const id of this.stateMirror.on()) {
      if (
        id === `${namespace}.info.connection` ||
        id === `${namespace}.auth.signedIn` ||
        id.endsWith(".info.reachable")
      ) {
        await this.tree.setStateIfChanged(id, { val: false, ack: true });
      }
    }
  }

  /**
   * Teardown: stop the collaborators synchronously, then report done only once
   * the final marker writes have landed (the host grants the full stopTimeout;
   * a callback fired before the writes would lose them).
   *
   * @param callback function to invoke once teardown is complete
   * @param waitForWork whether to wait for {@link underway} too — a failed start closes down from within itself
   */
  private shutDown(callback: () => void, waitForWork: boolean): void {
    try {
      this.terminating = true;
      // Before the pause waits end below: an account-service request waiting for its gap sends nothing after it.
      this.accountServices?.stop();
      // No request goes out from here on. The adapter's wait never ends during a stop (js-controller resolves no
      // `delay` then), so the requests waiting for a place hear "no" now — a token request that went on waiting would
      // hold `authCtl.settle()` below, and with it the callback. The day
      // spent so far goes to the next process — now, in case the host ends this process before the callback; again for
      // every request that ends after this (`settlePlace`) and once more right before the callback.
      this.gate.refuseWaiting();
      if (this.gate.handOverTimer !== undefined) {
        this.clearTimeout(this.gate.handOverTimer);
        this.gate.handOverTimer = undefined;
      }
      this.gate.handOverRequestBudget();
      this.signedIn = false;
      this.streamUp = false;
      const authCtl = this.authCtl;
      authCtl?.stop();
      this.authCtl = undefined;
      this.eventStream?.stop();
      this.eventStream = undefined;
      // Before the markers go offline: a sync pass still in flight must not mark
      // an appliance online or create objects after the stamp below has run.
      this.sync?.stop();
      if (this.live.resyncTimer) {
        this.clearTimeout(this.live.resyncTimer);
        this.live.resyncTimer = undefined;
      }
      // Report done only once the last writes have landed. Every appliance carries
      // an online marker behind `statusStates`, and nothing else resets it — the
      // host's own reset of `info.connection` even writes to the wrong id
      // (js-controller#3472). A lost write leaves the whole tree green while the
      // adapter is off. Waiting is safe: the manifest declares no
      // `supportedMessages.stopInstance`, so the host grants the full stopTimeout.
      // BOTH markers, not just the connection: at runtime `auth.signedIn` is written
      // only by `publishConnection`, which never runs during teardown — so it stayed on
      // `true` after every signed-in stop and the sign-in panel reported
      // "signed in" for an instance that was not running. Same rule as the
      // appliance markers: whatever is set at runtime is reset on the way out.
      // A stop before the start read its own states (a host restart in the first moments) set no marker — the start
      // writes them only after that read, and the next start does it again. Writing them here would read each one back
      // from the database, because the mirrors know nothing yet (inventory run 2026-10-20: three single reads).
      const writes: Promise<unknown>[] = this.ownStatesRead
        ? [
            this.tree.setStateIfChanged("info.connection", { val: false, ack: true }),
            this.tree.setStateIfChanged("auth.signedIn", { val: false, ack: true }),
            // Off: nothing to report (the fleet's reason-text rule) — the next start asks again.
            this.tree.setStateIfChanged("auth.lastError", { val: "Unknown", ack: true }),
          ]
        : [];
      // A rotated refresh token the object database refused earlier gets its last
      // chance here: Home Connect kills the previous one the moment it hands out
      // a new one, so losing it costs the user a fresh device-flow sign-in.
      // A token request still in flight gets its answer stored first — Home
      // Connect rotated the refresh token the moment it answered, so dropping the
      // answer on the floor costs the user a fresh sign-in at the next start.
      if (authCtl) {
        writes.push(authCtl.settle().then(() => authCtl.persistPendingToken()));
      }
      if (this.sync) {
        writes.push(this.sync.markAllUnreachable());
      }
      // allSettled, not all: `all` gave up at the first rejected write and let the
      // callback fire while the other writes were still on their way.
      void Promise.allSettled(writes)
        .then(results => {
          for (const r of results) {
            if (r.status === "rejected") {
              // The trace explains a stale green tree.
              this.log.debug(`Final shutdown write failed: ${errText(r.reason)}`);
            }
          }
          // The markers stand first: should the work take longer than the host waits, they are already right.
          return waitForWork
            ? Promise.all([this.underway.settled(), this.sync?.settled(), authCtl?.settled()])
            : undefined;
        })
        .then(() => this.stampOffline())
        .catch(e => this.log.debug(`Final shutdown write failed: ${errText(e)}`))
        .finally(() => {
          // a request still on its way counts from now; one that ends later hands over again (`settlePlace`)
          this.gate.handOverRequestBudget();
          callback();
        });
      return;
    } catch {
      callback();
    }
  }
}

if (require.main !== module) {
  // Export the constructor in compact mode; the class rides on the factory for the tests (an `export` keyword next to
  // `module.exports` makes esbuild warn commonjs-variable-in-esm)
  module.exports = Object.assign((options: Partial<utils.AdapterOptions> | undefined) => new Homeconnect(options), {
    Homeconnect,
  });
} else {
  // Start the instance directly
  (() => new Homeconnect())();
}
