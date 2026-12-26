// Home Connect event stream — one persistent Server-Sent-Events connection that
// replaces the old adapter's per-appliance polling and its leaky `eventsource`
// listeners. Uses Node 22 `fetch` streaming + the pure SseParser; timers are
// injected so the adapter owns them (managed, cleared on unload).

import { SseParser, type SseEvent } from "./sse-parser";
import { errText } from "./err-text";
import { isRecord } from "./pure-helpers";
import { errorDescription, errorKey, rateLimitText, readBodyCapped, retryAfterMs } from "./http";

/** SSE endpoint for all appliances (the "all" stream also carries PAIRED/DEPAIRED). */
export const EVENTS_PATH = "/api/homeappliances/events";
/**
 * Consider the connection dead if no traffic (incl. KEEP-ALIVE) arrives within
 * this window. The heartbeat comes every ~55 s; 90 s did not survive a single
 * missed one (the next arrives after ~110 s), and every miss cost a reconnect
 * plus a request. Two heartbeats and a margin — the research's proven "2 min".
 */
const KEEPALIVE_TIMEOUT_MS = 130_000;
/** Pause after a 429 on the stream that carries no Retry-After. */
const RATE_LIMIT_FALLBACK_MS = 60_000;
/** How much of a refused connect's body is read for its error key. */
const REFUSED_BODY_BYTES = 16 * 1024;
/** How long reading a refused connect's body may take — a body that never ends must not stall the stream. */
const REFUSED_BODY_TIMEOUT_MS = 5_000;
/** Reconnect backoff bounds. */
const RECONNECT_MIN_MS = 5_000;
const RECONNECT_MAX_MS = 5 * 60_000;
/** A connection that stayed up at least this long counts as healthy → reset the backoff. */
const STABLE_CONNECTION_MS = 60_000;
/**
 * Give up on a connect attempt that produced no response headers within this
 * window. The keep-alive watchdog only exists once the body streams — a
 * connect that hangs before that (TCP up, no answer) would otherwise never end,
 * and with it the whole live-update path.
 */
const CONNECT_TIMEOUT_MS = 30_000;

/**
 * Whether a refused connect is Home Connect being away rather than refusing the adapter: a 5xx, or a 404 on the fixed
 * stream endpoint (the cloud's doing as much as a 5xx).
 *
 * @param status the HTTP status of the refused connect
 * @returns whether the stream connect failed because Home Connect is away
 */
function awayStatus(status: number): boolean {
  return status >= 500 || status === 404;
}

/**
 * The reason of a refused connect, with its likely cause as a half sentence —
 * the fleet rule for a warning. The stream endpoint is fixed, so a 404 is the
 * cloud's doing as much as a 5xx (measured live 2026-09-23: 503, 504 and 404 in
 * one morning, each warned as a bare "status 503").
 *
 * The body's BSH error key is named too when there is one: a 403 is often a
 * missing scope, not a rejected login — only the key tells. So is Home Connect's
 * own description: on a 429 it alone names the limit and how long it blocks.
 *
 * @param status the HTTP status of the refused connect
 * @param refusal the BSH error key and description of the answer, if any
 * @param refusal.key the BSH error key
 * @param refusal.description Home Connect's description
 * @param retryMs on a 429, the Retry-After window in ms
 * @returns the reason for the log line and the connection test
 */
function refusedReason(status: number, refusal: { key?: string; description?: string } = {}, retryMs?: number): string {
  if (status === 429) {
    return rateLimitText(refusal.description, retryMs);
  }
  const said = [refusal.key, refusal.description].filter(Boolean).join(": ");
  const detail = said ? ` (${said})` : "";
  if (awayStatus(status)) {
    return `HTTP ${status}${detail}, a problem on the Home Connect side`;
  }
  if (status === 401 || status === 403) {
    return `HTTP ${status}${detail}, the login was rejected`;
  }
  return `HTTP ${status}${detail}`;
}

/**
 * The BSH error key and description of a refused answer — read capped, never
 * throwing. Reading the body also frees the connection (undici keeps an unread
 * body until GC).
 *
 * @param res the refused response
 * @returns the error key and description, as far as the body carries them
 */
async function refusedKey(res: Response): Promise<{ key?: string; description?: string }> {
  try {
    const text = await readBodyCapped(res, REFUSED_BODY_BYTES);
    if (!text) {
      return {};
    }
    const body: unknown = JSON.parse(text);
    return isRecord(body) ? { key: errorKey(body), description: errorDescription(body) } : {};
  } catch {
    return {};
  }
}

/**
 * The place a connect holds in the adapter's request budget (Home Connect counts opening the stream as a request): held
 * while the connect is on its way, then a window's length after the answer — or after the send, when none came.
 */
export interface StreamPlace {
  /** The connect just went out — called right after fetch was invoked, in the same synchronous step (tooling round 140). */
  sent(): void;
  /**
   * Home Connect answered the connect with `status` — the headers arrived (tooling round 170); on a 429 with the pause
   * they asked for in ms, if any.
   */
  answered(status: number, retryAfterMs?: number): void;
  /**
   * The attempt is over — the stream closed, or the connect failed: one of Home Connect's event monitoring channels is
   * free again; without an answer the place counts from its send; one that never went out is given back.
   */
  ended(): void;
}

/** Everything the stream needs from the adapter, injected for testability + managed timers. */
export interface EventStreamDeps {
  /** Region base URL. */
  baseUrl: string;
  /** The current access token, or undefined if not signed in yet. */
  getAccessToken: () => string | undefined;
  /** Called with every piece the open connection delivers, a KEEP-ALIVE too, before its events: it is alive. */
  onTraffic?: () => void;
  /** Called with each non-KEEP-ALIVE event. */
  onEvent: (event: SseEvent) => void;
  /**
   * Called when the connection goes up (true) or down (false). On a down-report after the keep-alive watchdog
   * fired, `quietSince` is the epoch-ms of the last traffic — the stream was dead from then on, not only from the
   * abort.
   */
  onConnected: (connected: boolean, quietSince?: number) => void;
  /**
   * Called when the stream endpoint rejects the token (401). The adapter
   * refreshes the token; the next attempt then carries the fresh one. Without
   * this, a token revoked server-side would keep the stream dead until the
   * periodic refresh notices the expiry — up to a day later.
   */
  onUnauthorized?: () => Promise<boolean>;
  /**
   * Called when the stream endpoint answers 429, with the pause in ms and Home Connect's words. The daily
   * quota is shared with REST, so the adapter pauses REST too — and says the block in its one line (H-14).
   */
  onRateLimited?: (ms: number, description?: string) => void;
  /**
   * Wait for a place in the adapter's request budget (Home Connect counts opening the stream as a request), which there
   * is none of while Home Connect blocks; resolves undefined when the adapter is shutting down.
   */
  takeSlot?: () => Promise<StreamPlace | undefined>;
  /** Log sink. */
  log: (level: "debug" | "info" | "warn", msg: string) => void;
  /** Schedule a callback (the adapter's managed setTimeout). */
  setTimer: (cb: () => void, ms: number) => unknown;
  /** Cancel a scheduled callback (the adapter's managed clearTimeout). */
  clearTimer: (handle: unknown) => void;
  /** Clock, injectable for deterministic tests (defaults to Date.now). */
  now?: () => number;
}

/** A persistent, self-reconnecting Home Connect event-stream connection. */
export class EventStream {
  private stopped = true;
  private abort: AbortController | undefined;
  private keepAliveTimer: unknown;
  private reconnectTimer: unknown;
  private connectTimer: unknown;
  private failures = 0;
  /** Whether the "connected" info line was already logged this session (reconnects stay on debug). */
  private loggedConnected = false;
  /** Whether the current failing spell was already warned about (repeats → debug, recovery → info). */
  private failureWarned = false;
  /** The reason of the last failed connect attempt, cleared once the stream is up (for the connection test). */
  private lastFailure: string | undefined;
  /** Epoch-ms before which no reconnect may go out (a 429 on the stream). */
  private rateLimitedUntil = 0;
  /** Epoch-ms of the last traffic on the open connection (every chunk re-arms the keep-alive watchdog). */
  private lastTrafficAt: number | undefined;
  /** Set when the keep-alive watchdog aborted a silent connection: when the silence began. */
  private quietSince: number | undefined;

  /**
   * @param deps adapter-provided transport, callbacks, log and managed timers
   */
  constructor(private readonly deps: EventStreamDeps) {}

  /** Current epoch-ms (injected clock in tests, Date.now otherwise). */
  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** The reason the last connect attempt failed, or undefined while the stream is up / never failed. */
  get lastError(): string | undefined {
    return this.lastFailure;
  }

  /** Open the stream and keep it open (reconnecting on drop) until {@link stop}. */
  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.failures = 0;
    this.loggedConnected = false;
    this.connect();
  }

  /** Stop the stream and cancel all pending timers (synchronous, for onUnload). */
  stop(): void {
    this.stopped = true;
    this.abort?.abort();
    this.abort = undefined;
    this.clearKeepAlive();
    this.clearConnectTimer();
    if (this.reconnectTimer) {
      this.deps.clearTimer(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  /**
   * Connect right now instead of waiting out a pending backoff — for a fresh
   * token after a re-sign-in at runtime. Without a token every attempt counts
   * as a failure and the backoff grows (measured: 10, 20, 40, 80, 160, 300 s);
   * the token then arrived into a pending 300 s timer, and live updates stayed
   * off for up to five minutes although the stream could have connected at
   * once. Acts ONLY while a reconnect is pending: with a connection in flight
   * a second attempt would open a second event channel (the API caps them).
   */
  reconnectNow(): void {
    if (this.stopped || !this.reconnectTimer) {
      return;
    }
    this.deps.clearTimer(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.connect();
  }

  /** Run one connection attempt, then schedule a reconnect when it ends. */
  private connect(): void {
    if (this.stopped) {
      return;
    }
    void this.streamOnce().then(
      () => this.scheduleReconnect(),
      () => this.scheduleReconnect(),
    );
  }

  /** Wait out the backoff, then connect again. */
  private scheduleReconnect(): void {
    if (this.stopped) {
      return;
    }
    const quietSince = this.quietSince;
    this.quietSince = undefined;
    this.deps.onConnected(false, quietSince);
    // A 429 carries the pause the cloud asks for; retrying sooner counts against
    // the same daily quota (every request counts, refused ones too).
    const delay = Math.max(
      Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** this.failures),
      this.rateLimitedUntil - this.now(),
    );
    this.reconnectTimer = this.deps.setTimer(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
  }

  /** One connection: stream frames to the parser until it closes or errors. */
  private async streamOnce(): Promise<void> {
    // Opening the stream is a request like any other: it takes its place in the adapter's request budget.
    const place = this.deps.takeSlot ? await this.deps.takeSlot() : undefined;
    if (this.deps.takeSlot && !place) {
      return;
    }
    const token = this.stopped ? undefined : this.deps.getAccessToken();
    if (!token) {
      // nothing went out: the place goes back
      place?.ended();
      if (!this.stopped) {
        this.failures++;
      }
      return;
    }
    const abort = new AbortController();
    this.abort = abort;
    let connectedAt: number | undefined;
    let timedOut = false;
    // Bound the connect phase: no headers within the window → abort → retry.
    this.connectTimer = this.deps.setTimer(() => {
      this.deps.log("debug", "event stream connect timed out.");
      timedOut = true;
      abort.abort();
    }, CONNECT_TIMEOUT_MS);
    try {
      const opening = fetch(new URL(EVENTS_PATH, this.deps.baseUrl), {
        headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
        signal: abort.signal,
      });
      place?.sent();
      const res = await opening;
      // The headers are here: Home Connect counted the connect, its place frees a window's length after now.
      const retryMs = res.status === 429 ? retryAfterMs(res.headers.get("retry-after")) : undefined;
      place?.answered(res.status, retryMs);
      this.clearConnectTimer();
      if (!res.ok) {
        // Reading the (small, capped) body frees the connection too — undici
        // holds on to one whose body is neither read nor cancelled until the
        // garbage collector finds it, once per retry of a failing spell.
        const refusal = await this.readRefusedKey(res, abort);
        // A problem on the Home Connect side (5xx, 404) is Home Connect being away, a 429 is said by the adapter, once
        // for the stream and REST alike (H-14); the other refusals are ones the user can act on (login).
        const quiet = awayStatus(res.status) || res.status === 429;
        this.noteConnectFailure(refusedReason(res.status, refusal, retryMs), quiet);
        if (res.status === 429) {
          const pause = retryMs ?? RATE_LIMIT_FALLBACK_MS;
          this.rateLimitedUntil = this.now() + pause;
          this.deps.onRateLimited?.(pause, refusal.description);
        }
        if (res.status === 401 && this.deps.onUnauthorized) {
          // A rejected token: refresh it now so the retry can succeed, instead of
          // backing off against a token the server will never accept again.
          await this.deps.onUnauthorized();
        }
        return;
      }
      if (!res.body) {
        this.noteConnectFailure(`HTTP ${res.status}, connected without a body`, true);
        return;
      }
      connectedAt = this.now();
      this.lastFailure = undefined;
      this.deps.onConnected(true);
      if (this.failureWarned) {
        // The user saw the warning; without this they cannot tell it recovered.
        this.deps.log("info", "Home Connect event stream connected again.");
        this.failureWarned = false;
      } else {
        // First connect of the session gets an info line; reconnects stay on
        // debug so a flapping stream can't spam the log.
        this.deps.log(this.loggedConnected ? "debug" : "info", "Home Connect event stream connected.");
      }
      this.loggedConnected = true;
      await this.pump(res.body);
    } catch (e) {
      this.clearConnectTimer();
      if (!this.stopped) {
        if (connectedAt === undefined) {
          // The watchdog's abort surfaces as "This operation was aborted" — say what happened.
          this.noteConnectFailure(timedOut ? `no answer within ${CONNECT_TIMEOUT_MS / 1000} s` : errText(e), true);
        } else {
          this.deps.log("debug", `event stream ended: ${errText(e)}`);
        }
      }
    } finally {
      // A connection that stayed up a while is healthy → reset the backoff. A
      // connect that never came up, or dropped almost immediately (flapping),
      // grows it — so a broken stream backs off instead of reconnecting every 5 s.
      if (connectedAt !== undefined && this.now() - connectedAt >= STABLE_CONNECTION_MS) {
        this.failures = 0;
      } else {
        this.failures++;
      }
      this.clearKeepAlive();
      this.clearConnectTimer();
      this.abort = undefined;
      // A connect without an answer (transport error, watchdog, stop) frees its place a window after its send.
      place?.ended();
    }
  }

  /**
   * Report a failed connect attempt. Home Connect being away (no answer, a transport error, a 5xx) is a state —
   * `info.connection` shows it — and stays on debug, its return too (the fleet rule "offline is a state, not a log
   * line"). So does a 429, whose one line the adapter writes ({@link EventStreamDeps.onRateLimited}). A refusal the user
   * can act on (login) warns once per spell, and the next successful connect announces the recovery.
   *
   * @param reason what went wrong ({@link refusedReason}, a transport error)
   * @param quiet whether it is no news for the user: Home Connect is just not there right now, or the adapter says it
   */
  private noteConnectFailure(reason: string, quiet: boolean): void {
    this.lastFailure = reason;
    const level = quiet || this.failureWarned ? "debug" : "warn";
    this.deps.log(level, `event stream connect failed: ${reason} — live updates are paused until it reconnects.`);
    this.failureWarned ||= !quiet;
  }

  /**
   * The error key of a refused connect, read within {@link REFUSED_BODY_TIMEOUT_MS}
   * (a body that never ends is aborted), and the body released either way.
   *
   * @param res the refused response
   * @param abort the attempt's abort controller (aborting it ends the body read)
   * @returns the BSH error key and description, as far as they arrived in time
   */
  private readRefusedKey(res: Response, abort: AbortController): Promise<{ key?: string; description?: string }> {
    return new Promise<{ key?: string; description?: string }>(resolve => {
      let settled = false;
      const timer = this.deps.setTimer(() => {
        if (!settled) {
          settled = true;
          abort.abort();
          resolve({});
        }
      }, REFUSED_BODY_TIMEOUT_MS);
      void refusedKey(res).then(async refusal => {
        // A body the reader could not take (no stream API) is still released.
        try {
          await res.body?.cancel();
        } catch {
          // Already read to the end, or locked by the reader — nothing left to free.
        }
        if (!settled) {
          settled = true;
          this.deps.clearTimer(timer);
          resolve(refusal);
        }
      });
    });
  }

  /** Cancel the connect-phase watchdog. */
  private clearConnectTimer(): void {
    if (this.connectTimer) {
      this.deps.clearTimer(this.connectTimer);
      this.connectTimer = undefined;
    }
  }

  /**
   * Read the response body to completion, decoding + parsing SSE frames and
   * dispatching every non-KEEP-ALIVE event; a stalled stream is aborted by the
   * keep-alive timer.
   *
   * @param body the fetch response body stream
   */
  private async pump(body: ReadableStream<Uint8Array>): Promise<void> {
    const parser = new SseParser();
    const decoder = new TextDecoder();
    const reader = body.getReader();
    this.armKeepAlive();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        return;
      }
      this.armKeepAlive();
      this.deps.onTraffic?.();
      for (const ev of parser.push(decoder.decode(value, { stream: true }))) {
        if (ev.event !== "KEEP-ALIVE") {
          this.deps.onEvent(ev);
        }
      }
    }
  }

  /** (Re)start the keep-alive watchdog — abort the connection if it fires. */
  private armKeepAlive(): void {
    this.clearKeepAlive();
    this.lastTrafficAt = this.now();
    this.keepAliveTimer = this.deps.setTimer(() => {
      this.deps.log("debug", "event stream keep-alive timed out — reconnecting.");
      // The outage began with the silence, not with this abort — the caller measures it from here.
      this.quietSince = this.lastTrafficAt;
      this.abort?.abort();
    }, KEEPALIVE_TIMEOUT_MS);
  }

  /** Cancel the keep-alive watchdog. */
  private clearKeepAlive(): void {
    if (this.keepAliveTimer) {
      this.deps.clearTimer(this.keepAliveTimer);
      this.keepAliveTimer = undefined;
    }
  }
}
