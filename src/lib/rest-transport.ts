// The REST calls to Home Connect: the token on each request, one refresh after a 401, and what an answer means — a
// failure, or a normal state of the appliance (decision 29).

import type { ServiceAnswer } from "./account-services";
import type { LimitedCall } from "./api-limits";
import type { ApplianceSync } from "./appliance-sync";
import type { AuthController } from "./auth-controller";
import type { WriteRequest } from "./command-dispatch";
import type { LiveAnswer } from "./diagnostics/report-source";
import type { TrafficRecorder } from "./diagnostics/traffic-recorder";
import { type JsonResult, deleteJson, getAccountBytes, getAccountJson, getJson, postForm, putJson } from "./http";
import type { LiveUpdates } from "./live-updates";
import { categorize, restLogKey } from "./log-dedup";
import { LogOnce } from "./log-once";
import type { FormPostResult } from "./oauth";
import { isRecord } from "./pure-helpers";
import { API_HOST, DEFAULT_BASE_URL, type RequestGate, type SlotKind, restRead } from "./request-gate";

/**
 * BSH answers that are normal appliance states, not failures. The API ships
 * them as HTTP errors; treating them through the failure path turned every
 * adapter start next to an idle dishwasher into a warning.
 *
 * Two kinds, and `apiGet` must tell them apart: an idle appliance has no
 * active/selected program — that is an ANSWER ("there is none"), and of the ten
 * GET paths the adapter builds only `/programs/selected` and `/programs/active`
 * can give it (Home Connect swagger, 404). A busy appliance refuses the program
 * list ("wrong operation state", 409 on `/programs/available`) — that is NOT an
 * answer, the definition cache covers it and nothing may be concluded from it.
 * `ProgramNotAvailable` belongs to the busy kind: the swagger names it for the
 * single-program path only, but a washer-dryer running a program the API does
 * not know refuses the LIST with it (measured live 2026-09-16 and 2026-09-20).
 */
const NO_PROGRAM_ANSWERS = new Set(["SDK.Error.NoProgramActive", "SDK.Error.NoProgramSelected"]);

const BUSY_ANSWERS = new Set(["SDK.Error.WrongOperationState", "SDK.Error.ProgramNotAvailable"]);

/**
 * A program chosen at the appliance that the API does not offer: Home Connect
 * refuses to describe it (`…/programs/available/{key}`). A permanent property of
 * the appliance, not a failure — and nothing is known about the program, so it
 * stays `undefined`; the sync remembers it for the run.
 */
const UNSUPPORTED_ANSWERS = new Set(["SDK.Error.UnsupportedProgram"]);

/**
 * An appliance just switched on sends CONNECTED before it can answer; until
 * then every read says its connection is still initializing (measured live
 * 2026-09-18/20/23). A state, not a failure — and no proof the endpoint works
 * either, so it neither arms nor clears the failure dedup. The sync stops the
 * pass and reads the appliance again on its own.
 */
const NOT_READY_ANSWERS = new Set(["SDK.Error.HomeAppliance.Connection.Initialization.Failed"]);

/** What RestTransport needs of the adapter. */
export interface RestTransportHost extends Pick<ioBroker.Adapter, "log"> {
  /** The sign-in, once the start made it. */
  readonly authCtl: AuthController | undefined;
  /** The appliance sync, once the start made it. */
  readonly sync: ApplianceSync | undefined;
  /** Set the moment onUnload runs. */
  readonly terminating: boolean;
  /** Every answer Home Connect gave, per appliance and for the account, for the diagnostics report (memory only). */
  readonly recorder: TrafficRecorder;
  /**
   * The Accept-Language to request localized names with — the ioBroker system language mapped to a Home Connect locale.
   */
  acceptLanguage(): string | undefined;
  /** The place every request to Home Connect passes: the limits and the blocks. */
  readonly gate: Pick<
    RequestGate,
    "blockedFor" | "giveBack" | "limitSpent" | "spaceRequests" | "spentLimitWords" | "tracked" | "writeCall"
  >;
  /** The event stream, and the re-read of what it or a pass missed. */
  readonly live: Pick<LiveUpdates, "noteMissed">;
}

/** The REST calls to Home Connect: token, 401 refresh, classified answers. */
export class RestTransport {
  /** REST failures: said once per endpoint kind and category, repeats on debug, the return once on info (fleet master). */
  private readonly restLog = new LogOnce({
    debug: message => this.log.debug(message),
    info: message => this.log.info(message),
    warn: message => this.log.warn(message),
    error: message => this.log.error(message),
  });

  /**
   * @param host what it uses of the adapter
   */
  constructor(private readonly host: RestTransportHost) {}

  /**
   * The adapter's logger, asked for at every line: js-controller sets it up after the adapter is constructed.
   *
   * @returns the logger
   */
  private get log(): RestTransportHost["log"] {
    return this.host.log;
  }

  /**
   * One sign-in request (device code, token poll, refresh): it goes to the same host Home Connect counts, so it takes a
   * place in the request budget — ahead of waiting reads, like a user's write — in every counterpart it fits: the
   * host's windows, and for a refresh the token endpoint's own (10 a minute, 100 a day). The REST API's day does not
   * count it (api-docs: "Every HTTPS request to the Home Connect REST API counts toward the daily limit").
   *
   * @param path the OAuth endpoint path
   * @param form the form fields
   * @returns the answer, or a transport failure when the adapter shut down while it waited
   */
  async sendForm(path: string, form: Record<string, string>): Promise<FormPostResult> {
    const call: LimitedCall = { host: API_HOST, method: "POST", path, body: new URLSearchParams(form).toString() };
    const place = await this.host.gate.spaceRequests("token", call);
    if (!place) {
      return {
        status: 0,
        ok: false,
        body: { error: "network_error", error_description: "the adapter is shutting down" },
      };
    }
    const res = await this.host.gate.tracked(place, postForm(DEFAULT_BASE_URL, path, form));
    // the body carries the tokens — the report gets the status and the OAuth code only
    const code = isRecord(res.body) && typeof res.body.error === "string" ? res.body.error : undefined;
    this.host.recorder.token(path, res.status, code);
    return res;
  }

  /**
   * Keep one REST answer for the diagnostics report.
   *
   * @param method the HTTP method
   * @param path the request path
   * @param res the answer
   * @param body what a write sent
   */
  record(method: string, path: string, res: JsonResult, body?: unknown): void {
    this.host.recorder.rest({
      method,
      path,
      status: res.status,
      ...(res.data !== undefined ? { data: res.data } : {}),
      ...(res.error !== undefined ? { error: res.error } : {}),
      ...(res.description !== undefined ? { description: res.description } : {}),
      ...(body !== undefined ? { body } : {}),
    });
  }

  /**
   * GET one resource for the diagnostics report's live read: through the request budget, the 401 refresh and the 429
   * pause like every request, but without a word to the sync (no "not ready" re-read, no refused-definition booking)
   * and without a log line of the REST dedup — a report changes nothing in the adapter (DB-02); a block it meets holds
   * every request and is said like any other ({@link RequestGate.noteBlock}).
   *
   * @param path the request path
   * @returns the answer; status 0 when none came or no request could go out
   */
  async readRaw(path: string): Promise<LiveAnswer> {
    const token = this.host.authCtl?.accessToken;
    // Never queued behind a spent limit: a read would wait minutes or hours for its place, the report must not (decision 50).
    const res =
      this.host.terminating || !token || this.host.gate.limitSpent(Date.now())
        ? undefined
        : await this.ask("read", restRead(path), token, t =>
            getJson(DEFAULT_BASE_URL, path, t, this.host.acceptLanguage()),
          );
    if (!res) {
      return { path, status: 0, error: "no request went out" };
    }
    return {
      path,
      status: res.status,
      ...(res.data !== undefined ? { data: res.data } : {}),
      ...(res.error !== undefined ? { error: res.error } : {}),
      ...(res.description !== undefined ? { description: res.description } : {}),
    };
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
  async apiGet(path: string): Promise<unknown> {
    const token = this.host.authCtl?.accessToken;
    if (!token) {
      return undefined;
    }
    const source = `GET ${path}`;
    const res = await this.ask("read", restRead(path), token, t =>
      getJson(DEFAULT_BASE_URL, path, t, this.host.acceptLanguage()),
    );
    if (!res) {
      if (!this.host.terminating) {
        this.log.debug(`REST paused (rate-limited) — skipping ${path}`);
        this.host.live.noteMissed(path);
      }
      return undefined;
    }
    this.record("GET", path, res);
    if (!res.ok) {
      // An expected answer ("no program active", "busy") is appliance state, not
      // a failure — it never warns. It IS proof that the endpoint answers, so it
      // clears a failing endpoint kind: an idle appliance only ever answers "no
      // program" on the two program paths, and a failure there used to stay armed
      // for days (measured live 2026-09-20 → 2026-09-23) — the recovery line came
      // for another appliance, and every failure of the kind in between was
      // debug-only. The price of the appliance-free key stays: an idle appliance
      // clears the kind while another one keeps failing on it (one warn plus one
      // recovery line per pass).
      // "There is none" is knowledge and comes back as `null`; a failure and a
      // busy appliance are not, and both stay `undefined`: a caller that took
      // `undefined` for "none" wrote an idle program over a running one after a
      // single timeout and disarmed the option gate with it.
      const answer = res.error;
      if (answer !== undefined && NOT_READY_ANSWERS.has(answer)) {
        this.log.debug(`${source}: ${answer} (the appliance is still initializing)`);
        this.host.sync?.noteNotReady(path);
        return undefined;
      }
      if (
        answer !== undefined &&
        (NO_PROGRAM_ANSWERS.has(answer) || BUSY_ANSWERS.has(answer) || UNSUPPORTED_ANSWERS.has(answer))
      ) {
        // one line: the answer proves the endpoint kind healthy (info after a reported failure, debug otherwise)
        this.restLog.recovered(restLogKey(source), `${source} succeeded: ${answer} (a normal appliance answer).`);
        if (UNSUPPORTED_ANSWERS.has(answer)) {
          this.host.sync?.noteUnsupportedProgram(path);
        }
        return NO_PROGRAM_ANSWERS.has(answer) ? null : undefined;
      }
      this.handleRestFailure(source, res);
      if (res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 429) {
        // Refused for good — the sync books it (a definition that keeps failing
        // otherwise cost one request on every reconnect).
        this.host.sync?.noteRefused(path);
      } else if (res.status === 0 || res.status === 429 || res.status >= 500) {
        this.host.live.noteMissed(path);
      }
      return undefined;
    }
    this.restLog.recovered(restLogKey(source), `${source} succeeded.`);
    return res.data;
  }

  /**
   * Send a resolved write to the Home Connect API (PUT/DELETE), with the same
   * 401-refresh + 429-pause + dedup handling as {@link apiGet}. Unlike the
   * routine sync reads, a write that is dropped is a lost user action — the one
   * line of the block that drops it says so ({@link RequestGate.noteBlock}, H-14).
   *
   * @param req the resolved request
   * @param goesOnFrom the one error key the caller goes on from with another request: no command is lost, no warning
   * @returns the JSON result, or undefined if not signed in / paused
   */
  async apiWrite(req: WriteRequest, goesOnFrom?: string): Promise<JsonResult | undefined> {
    if (this.host.terminating) {
      return undefined;
    }
    const source = `${req.method} ${req.path}`;
    const token = this.host.authCtl?.accessToken;
    if (!token) {
      // A user action that cannot go out says so — during a sign-in that waits for
      // the user (possibly days) every write was dropped without a word.
      this.restLog.report(
        restLogKey(source),
        `${source} dropped — not signed in to Home Connect (a new sign-in is pending).`,
        { kind: "auth" },
      );
      return undefined;
    }
    const res = await this.ask("write", this.host.gate.writeCall(req), token, t => this.sendWrite(req, t));
    if (!res) {
      // Refused while Home Connect blocks or a spent limit holds it (pumpSlots): the one warn line of either covers
      // every command it drops (H-14).
      if (!this.host.terminating) {
        const left = this.host.gate.blockedFor(API_HOST);
        const why =
          left > 0
            ? `Home Connect REST is paused (rate limit) for another ${Math.ceil(left / 1000)} s`
            : `the request quota is spent (${this.host.gate.spentLimitWords()})`;
        this.log.debug(`${source} dropped — ${why}.`);
      }
      return undefined;
    }
    this.record(req.method, req.path, res, req.body);
    if (res.ok) {
      this.restLog.recovered(restLogKey(source), `${source} succeeded.`);
    } else if (res.error !== undefined && res.error === goesOnFrom) {
      this.restLog.recovered(restLogKey(source), `${source} succeeded: ${res.error} (a normal appliance answer).`);
    } else {
      this.handleRestFailure(source, res);
    }
    return res;
  }

  /**
   * One request to the REST API: it waits for its place, and after a 401 it goes out once more with a fresh token — a
   * request of its own, which takes a place like every other one.
   *
   * @param kind what the request is (see {@link SlotKind})
   * @param call the request as the limits see it
   * @param token the access token to send first
   * @param send the transport call with a token
   * @returns the answer, or undefined when the request — or its retry — may not go out: the adapter is shutting down,
   *   Home Connect blocks, or a spent limit drops a command
   */
  async ask(
    kind: SlotKind,
    call: LimitedCall,
    token: string,
    send: (token: string) => Promise<JsonResult>,
  ): Promise<JsonResult | undefined> {
    const place = await this.host.gate.spaceRequests(kind, call);
    if (!place) {
      return undefined;
    }
    const res = await this.host.gate.tracked(place, send(token));
    const fresh = res.status === 401 ? await this.tokenAfter401(token) : undefined;
    if (!fresh) {
      return res;
    }
    const again = await this.host.gate.spaceRequests(kind, call);
    return again ? this.host.gate.tracked(again, send(fresh)) : undefined;
  }

  /**
   * The token to retry with after a 401. If another caller refreshed while this
   * request was on its way, the current token already is the fresh one — a
   * second refresh would only spend the token endpoint's own quota.
   *
   * @param sent the access token the rejected request carried
   * @returns the token to retry with, or undefined when there is none
   */
  private async tokenAfter401(sent: string): Promise<string | undefined> {
    const current = this.host.authCtl?.accessToken;
    if (current && current !== sent) {
      return current;
    }
    return (await this.host.authCtl?.refreshNow()) ? this.host.authCtl?.accessToken : undefined;
  }

  /**
   * GET one address of the account services with the app access's token — a 401 is retried once when the token changed
   * on the way, never with a refresh of its own. Each request waits for its place in the services' own window
   * (src/lib/api-limits.json), which holds back no request to the Home Connect API and is held back by none.
   *
   * @param url the full address
   * @param binary whether the answer is bytes (an appliance's description)
   * @returns the status and the body; status 0 when nothing went out or no answer came
   */
  async serviceGet(url: string, binary = false): Promise<ServiceAnswer> {
    const { host, pathname, search } = new URL(url);
    let token: string | undefined;
    const once = async (): Promise<{ status: number; data?: unknown }> => {
      const place = await this.host.gate.spaceRequests("read", { host, method: "GET", path: `${pathname}${search}` });
      token = this.host.authCtl?.accessToken;
      if (!place || this.host.terminating || !token) {
        this.host.gate.giveBack(place);
        return { status: 0 };
      }
      return this.host.gate.tracked<{ status: number; data?: unknown; answeredAt?: number; answeredStatus?: number }>(
        place,
        binary ? getAccountBytes(url, token) : getAccountJson(url, token, this.host.acceptLanguage()),
        host,
      );
    };
    let res = await once();
    // Only a token that changed meanwhile is tried again: a 401 of the services host does not prove the token stale (the
    // other region answers 401 too), and a refresh per request would spend the token endpoint's quota of the sign-in.
    const current = this.host.authCtl?.accessToken;
    if (res.status === 401 && current && current !== token) {
      res = await once();
    }
    this.log.debug(`account service ${pathname}: ${res.status}`);
    return res.data !== undefined ? { status: res.status, body: res.data } : { status: res.status };
  }

  /**
   * Perform the actual PUT/DELETE for a resolved request.
   *
   * @param req the resolved request
   * @param token the access token to send with
   * @returns the JSON result
   */
  private sendWrite(req: WriteRequest, token: string): Promise<JsonResult> {
    return req.method === "DELETE"
      ? deleteJson(DEFAULT_BASE_URL, req.path, token)
      : putJson(DEFAULT_BASE_URL, req.path, token, req.body);
  }

  /**
   * Log a REST failure (deduped). A 429 began a block, which has the one line
   * of its own ({@link RequestGate.noteBlock}).
   *
   * @param source the call source key ("GET /status")
   * @param res the failed result
   */
  private handleRestFailure(source: string, res: JsonResult): void {
    const why = `${res.error ?? "unknown"}${res.description ? ` (${res.description})` : ""}`;
    if (res.status === 429) {
      this.log.debug(`${source} failed: ${why}`);
      return;
    }
    this.restLog.report(restLogKey(source), `${source} failed: ${why}`, { kind: categorize(res.status) });
  }
}
