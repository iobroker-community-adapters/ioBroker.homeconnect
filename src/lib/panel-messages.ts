// The answers to the buttons of the settings page: the sign-in steps and the connection test.

import { NOTHING_PASTED } from "./app-client";
import { AppSignInError, type AuthController } from "./auth-controller";
import type { EventStream } from "./event-stream";
import { getJson, rateLimitText } from "./http";
import { type TextRef, tText } from "./i18n";
import type { TokenMode } from "./oauth";
import { isRecord } from "./pure-helpers";
import { API_HOST, DEFAULT_BASE_URL, type RequestGate, restRead } from "./request-gate";
import type { RestTransport } from "./rest-transport";

/** What PanelMessages needs of the adapter. */
export interface PanelMessagesHost extends Pick<ioBroker.Adapter, "getStateAsync"> {
  /** The sign-in, once the start made it. */
  readonly authCtl: AuthController | undefined;
  /** The live event stream, once it is opened. */
  readonly eventStream: EventStream | undefined;
  /** Set the moment onUnload runs. */
  readonly terminating: boolean;
  /** Whether the live event stream is up. */
  readonly streamUp: boolean;
  /**
   * The way this instance signs in: only the setting `app` chooses the app access (beta); anything else, also a missing
   * or mistyped value, is the developer access.
   */
  accessMode(): TokenMode;
  /** The Client ID the user entered (developer access). */
  ownClientId(): string;
  /**
   * The Accept-Language to request localized names with — the ioBroker system language mapped to a Home Connect locale.
   */
  acceptLanguage(): string | undefined;
  /** The REST calls to Home Connect: token, 401 refresh, classified answers. */
  readonly rest: Pick<RestTransport, "ask" | "record">;
  /** The place every request to Home Connect passes: the limits and the blocks. */
  readonly gate: Pick<RequestGate, "blockedFor" | "longHoldUntil">;
}

/** The answers to the buttons of the settings page. */
export class PanelMessages {
  /**
   * @param host what it uses of the adapter
   */
  constructor(private readonly host: PanelMessagesHost) {}

  /**
   * One sign-in step the settings panel asked for. A step that cannot go on answers with its reason and writes no
   * error line — the panel shows it; the pasted address reaches no log line at all.
   *
   * @param command the panel's command (one of {@link SIGN_IN_COMMANDS})
   * @param message the message body (unchecked)
   * @returns `{ result }` or `{ error }` (the admin's sendTo contract)
   */
  async answerSignIn(command: string, message: unknown): Promise<{ result: string } | { error: string }> {
    const inWords = (text: TextRef): string => tText(text.key, ...(text.args ?? []));
    const authCtl = this.host.authCtl;
    if (!authCtl) {
      if (this.host.accessMode() === "app") {
        return { error: tText("siNotStarted") };
      }
      return command === "appSignInLink" || command === "appSignInComplete"
        ? { error: tText("siDeveloperAccess") }
        : { error: tText("ctNoClientId") };
    }
    try {
      switch (command) {
        case "resetLogin":
          return { result: inWords(await authCtl.resetLogin()) };
        case "appSignInLink":
          return { result: await authCtl.appSignInLink() };
        case "appSignInComplete": {
          const address = isRecord(message) ? message.address : undefined;
          if (typeof address !== "string") {
            return { error: inWords(NOTHING_PASTED) };
          }
          return { result: inWords(await authCtl.completeAppSignIn(address)) };
        }
        default:
          return { result: inWords(await authCtl.requestSignIn()) };
      }
    } catch (e) {
      if (e instanceof AppSignInError) {
        return { error: inWords(e.text) };
      }
      throw e;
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
  async checkConnection(): Promise<{ result: string } | { error: string }> {
    const app = this.host.accessMode() === "app";
    if (!app && !this.host.ownClientId()) {
      return { error: tText("ctNoClientId") };
    }
    if (!this.host.authCtl?.accessToken) {
      const url = (await this.host.getStateAsync("auth.verificationUrl"))?.val;
      const linkOpen = typeof url === "string" && url.length > 0;
      if (app) {
        return { error: linkOpen ? tText("ctAppNotSignedInLink") : tText("ctAppNotSignedIn") };
      }
      return { error: linkOpen ? tText("ctNotSignedInLink") : tText("ctNotSignedIn") };
    }
    const res = await this.host.rest.ask("write", restRead(), this.host.authCtl.accessToken, token =>
      getJson(DEFAULT_BASE_URL, "/api/homeappliances", token, this.host.acceptLanguage()),
    );
    if (!res) {
      // refused while Home Connect blocks or a spent limit holds (pumpSlots) — the wait until that is over
      const left = Math.max(this.host.gate.blockedFor(API_HOST), this.host.gate.longHoldUntil - Date.now());
      return this.host.terminating
        ? { error: tText("ctShuttingDown") }
        : { error: tText("ctRatePaused", Math.max(1, Math.ceil(left / 1000))) };
    }
    this.host.rest.record("GET", "/api/homeappliances", res);
    if (res.status === 429) {
      return { error: tText("ctRateLimited", rateLimitText(res.description, res.retryAfterMs)) };
    }
    if (res.status === 401 || res.status === 403) {
      return { error: tText("ctLoginRejected", res.status) };
    }
    if (res.status === 0) {
      return { error: tText("ctUnreachable", res.error ?? "network error") };
    }
    if (!res.ok) {
      return {
        error: tText(
          "ctHttpError",
          res.status,
          `${res.error ?? "unknown error"}${res.description ? ` (${res.description})` : ""}`,
        ),
      };
    }
    const list = isRecord(res.data) && Array.isArray(res.data.homeappliances) ? res.data.homeappliances : undefined;
    if (!list) {
      return { error: tText("ctNoList") };
    }
    const online = list.filter(a => isRecord(a) && a.connected === true).length;
    const stream = this.host.streamUp
      ? tText("ctStreamUp")
      : tText("ctStreamDown", this.host.eventStream?.lastError ? ` (${this.host.eventStream.lastError})` : "");
    return { result: tText("ctResult", list.length, online, stream) };
  }
}
