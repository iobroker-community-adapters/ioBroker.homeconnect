// What the diagnostics report reads of the running adapter (decision 50).

import type { AccountServices } from "../account-services";
import type { ApplianceSync } from "../appliance-sync";
import type { AuthController } from "../auth-controller";
import type { EventStream } from "../event-stream";
import type { LiveUpdates } from "../live-updates";
import type { TokenMode } from "../oauth";
import type { OwnTree } from "../own-tree";
import { API_HOST, DAY_SECONDS, MINUTE_SECONDS, type RequestGate } from "../request-gate";
import type { RestTransport } from "../rest-transport";
import { looksLikeClientId } from "../sign-in-help";
import type { StateMirror } from "../state-mirror";
import type { LogRing } from "./log-ring";
import type { ReportHost } from "./report-source";
import type { TrafficRecorder } from "./traffic-recorder";

/** What ReportAccess needs of the adapter. */
export interface ReportAccessHost extends Pick<
  ioBroker.Adapter,
  | "config"
  | "getForeignObjectAsync"
  | "getForeignStatesAsync"
  | "getObjectViewAsync"
  | "host"
  | "log"
  | "namespace"
  | "version"
> {
  /** The sign-in, once the start made it. */
  readonly authCtl: AuthController | undefined;
  /** The live event stream, once it is opened. */
  readonly eventStream: EventStream | undefined;
  /** The appliance sync, once the start made it. */
  readonly sync: ApplianceSync | undefined;
  /**
   * The services of the Home Connect account the app uses (recommended start, favourites, dryer recommendation) — only
   * in the app access, whose token they accept.
   */
  readonly accountServices: AccountServices | undefined;
  /** The ioBroker system language (`system.config.language`), read once in onReady. */
  readonly systemLanguage: string | undefined;
  /**
   * The own states' last values, read once in onReady: a read-only state is compared here instead of in the database
   * (tooling round 62 — `setStateChangedAsync` reads the state on every call).
   */
  readonly stateMirror: StateMirror;
  /** Set the moment onUnload runs. */
  readonly terminating: boolean;
  /**
   * The two halves of `info.connection`, owned here so the flag has ONE writer: the sign-in (a usable token) and the
   * live event stream.
   */
  readonly signedIn: boolean;
  /** Whether the live event stream is up. */
  readonly streamUp: boolean;
  /** The adapter's last log lines at every level — what a diagnostics report shows of the past. */
  readonly logRing: LogRing;
  /** Every answer Home Connect gave, per appliance and for the account, for the diagnostics report (memory only). */
  readonly recorder: TrafficRecorder;
  /**
   * The way this instance signs in: only the setting `app` chooses the app access (beta); anything else, also a missing
   * or mistyped value, is the developer access.
   */
  accessMode(): TokenMode;
  /** The Client ID the user entered (developer access). */
  ownClientId(): string;
  /** The event stream, and the re-read of what it or a pass missed. */
  readonly live: Pick<LiveUpdates, "lastReconnectSync" | "streamDownSince" | "streamEverUp">;
  /** The place every request to Home Connect passes: the limits and the blocks. */
  readonly gate: Pick<
    RequestGate,
    "blockedFor" | "errorBudgetLeft" | "errorSeries" | "heldIn" | "limitSpent" | "longHoldUntil" | "spentLimitWords"
  >;
  /** The own objects and states: read once, written only on a change. */
  readonly tree: Pick<OwnTree, "fullId">;
  /** The REST calls to Home Connect: token, 401 refresh, classified answers. */
  readonly rest: Pick<RestTransport, "readRaw">;
}

/** What the diagnostics report reads of the running adapter. */
export class ReportAccess {
  /** When this run started — the diagnostics report says it. */
  private readonly startedAt = Date.now();

  /**
   * @param host what it uses of the adapter
   */
  constructor(private readonly host: ReportAccessHost) {}

  /**
   * What the diagnostics report reads of this adapter — live, so a report shows the state of the moment. Built in the
   * constructor, so everything that js-controller gives the adapter later (log, host, version) is read when asked.
   *
   * @returns the host surface
   */
  reportHost(): ReportHost {
    const adapter = this.host;
    return {
      get namespace() {
        return adapter.namespace;
      },
      get version() {
        return adapter.version ?? "unknown";
      },
      get hostName() {
        return adapter.host ?? "";
      },
      get systemLanguage() {
        return adapter.systemLanguage;
      },
      get log() {
        return adapter.log;
      },
      startedAt: this.startedAt,
      logRing: this.host.logRing,
      recorder: this.host.recorder,
      appliances: () =>
        (this.host.sync?.reportAppliances() ?? []).map(a => ({
          id: a.id,
          haId: a.haId,
          name: a.name,
          connected: a.reachable && this.host.signedIn && this.host.streamUp,
        })),
      config: () => ({
        accessMode: this.host.accessMode(),
        clientIdSet: this.host.ownClientId().length > 0,
        clientIdForm: looksLikeClientId(this.host.ownClientId()),
        clientSecretSet: typeof this.host.config.clientSecret === "string" && this.host.config.clientSecret.length > 0,
      }),
      adapterState: () => {
        const now = Date.now();
        return {
          signedIn: this.host.signedIn,
          streamUp: this.host.streamUp,
          streamEverUp: this.host.live.streamEverUp,
          streamDownSince:
            this.host.live.streamDownSince !== undefined
              ? new Date(this.host.live.streamDownSince).toISOString()
              : undefined,
          streamLastError: this.host.eventStream?.lastError,
          restPausedForS: Math.ceil(this.host.gate.blockedFor(API_HOST) / 1000),
          requestsLastMinute: this.host.gate.heldIn(now, MINUTE_SECONDS),
          requestsLastDay: this.host.gate.heldIn(now, DAY_SECONDS),
          limitSpent: this.host.gate.limitSpent(now),
          limitPlaceFreesInS:
            this.host.gate.longHoldUntil > now ? Math.ceil((this.host.gate.longHoldUntil - now) / 1000) : 0,
          errorStreak: this.host.gate.errorSeries(now).held,
          lastReconnectSync:
            this.host.live.lastReconnectSync > 0 ? new Date(this.host.live.lastReconnectSync).toISOString() : undefined,
          signInLastError: this.host.stateMirror.held(this.host.tree.fullId("auth.lastError"))?.val,
          // kind and times of the token, never a token; how the last pasted address carried its code, never the code
          token: this.host.authCtl?.tokenInfo(),
          pastedForm: this.host.authCtl?.lastPastedForm,
        };
      },
      applianceState: id => this.host.sync?.reportState(id) ?? {},
      secrets: () => {
        // the mirror holds the own states by full id
        const link = this.host.stateMirror.held(this.host.tree.fullId("auth.verificationUrl"))?.val;
        const userCode = typeof link === "string" ? /[?&](?:user_)?code=([^&]+)/.exec(link)?.[1] : undefined;
        return [
          this.host.authCtl?.accessToken ?? "",
          String(this.host.config.clientID ?? ""),
          String(this.host.config.clientSecret ?? ""),
          typeof link === "string" ? link : "",
          userCode ?? "",
        ];
      },
      liveReadBlocked: () => {
        const now = Date.now();
        if (this.host.terminating) {
          return "the adapter is shutting down";
        }
        if (!this.host.authCtl?.accessToken) {
          return "not signed in to Home Connect";
        }
        const blocked = this.host.gate.blockedFor(API_HOST);
        if (blocked > 0) {
          return `Home Connect blocks requests for another ${Math.ceil(blocked / 1000)} s`;
        }
        if (this.host.gate.limitSpent(now)) {
          return `a request limit is spent (${this.host.gate.spentLimitWords()}) — reads wait for their place`;
        }
        if (!this.host.gate.errorBudgetLeft(now)) {
          const { held, window } = this.host.gate.errorSeries(now);
          return `${held} error answers in a row — requests wait (Home Connect blocks after ${window?.max ?? held})`;
        }
        return undefined;
      },
      readRaw: path => this.host.rest.readRaw(path),
      readServices: async id => {
        const appliance = this.host.sync?.reportAppliances().find(a => a.id === id);
        return appliance && this.host.accountServices
          ? this.host.accountServices.reportAnswers(appliance.haId, appliance.type, appliance.camera)
          : [];
      },
      getForeignObjectAsync: id => this.host.getForeignObjectAsync(id),
      getForeignStatesAsync: pattern => this.host.getForeignStatesAsync(pattern),
      getObjectViewAsync: (design, search, params) => this.host.getObjectViewAsync(design, search, params),
    };
  }
}
