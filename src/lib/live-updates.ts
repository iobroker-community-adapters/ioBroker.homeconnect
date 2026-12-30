// The live event stream, and the re-read of what was missed: after an outage of the stream, a block or a failed read
// (decision 20).

import type { ApplianceSync } from "./appliance-sync";
import type { AuthController } from "./auth-controller";
import type { TrafficRecorder } from "./diagnostics/traffic-recorder";
import { errText } from "./err-text";
import { EVENTS_PATH, type EventStream } from "./event-stream";
import type { PendingWork } from "./pending-work";
import { API_HOST, DEFAULT_BASE_URL, type RequestGate, restRead } from "./request-gate";

/**
 * An event-stream outage at least this long makes the appliances worth re-reading.
 * Home Connect guarantees NO snapshot after a (re)connect (API research §4.5), so
 * everything that changed while the stream was down is simply missing — the tree
 * would keep showing pre-outage values while the instance reports itself green.
 *
 * Below this, only a clean transport drop after a healthy connection fits: the
 * stream's backoff starts at 5 s with no failures behind it, and practically
 * nothing is lost in that time. An outage the keep-alive watchdog notices is
 * measured from the last traffic, so it counts 130 s at least.
 */
const STREAM_OUTAGE_RESYNC_MS = 60_000;

/**
 * At most one re-read per this window. A re-read costs one request per appliance
 * resource (≈16 for three appliances); the stream's own backoff settles a
 * permanently flapping connection at one reconnect per 5 minutes = 288/day, which
 * unthrottled would be 4608 requests/day against a quota of 1000. An hour keeps
 * the worst case at ~384/day; a due re-read inside the window is DEFERRED to the
 * end of it, never dropped.
 */
const RECONNECT_SYNC_COOLDOWN_MS = 60 * 60_000;

/**
 * The first wait before a read Home Connect failed or did not answer is asked again; it doubles with every attempt that
 * leaves something missing, up to {@link RECONNECT_SYNC_COOLDOWN_MS}. A block names its own end, there it does not count.
 */
const CATCH_UP_MIN_MS = 60_000;

/** What LiveUpdates needs of the adapter. */
export interface LiveUpdatesHost extends Pick<ioBroker.Adapter, "clearTimeout" | "log" | "setTimeout"> {
  /** Makes the event stream; the orchestration tests put a fake here. */
  readonly makeEventStream: (deps: ConstructorParameters<typeof EventStream>[0]) => EventStream;
  /** The sign-in, once the start made it. */
  readonly authCtl: AuthController | undefined;
  /** The live event stream, once it is opened. */
  eventStream: EventStream | undefined;
  /** The appliance sync, once the start made it. */
  readonly sync: ApplianceSync | undefined;
  /** Set the moment onUnload runs. */
  readonly terminating: boolean;
  /**
   * What still writes when a stop comes: the start itself, and the appliance reads that run on behind a sign-in or an
   * outage.
   */
  readonly underway: PendingWork;
  /** Whether the live event stream is up — one half of `info.connection`. */
  streamUp: boolean;
  /** Every answer Home Connect gave, per appliance and for the account, for the diagnostics report (memory only). */
  readonly recorder: TrafficRecorder;
  /** Write `info.connection` from its two halves: signed in AND the live stream up. */
  publishConnection(): Promise<void>;
  /** The place every request to Home Connect passes: the limits and the blocks. */
  readonly gate: Pick<RequestGate, "blockedFor" | "noteBlock" | "spaceRequests" | "streamPlace">;
}

/** The event stream, and the re-read of what it or a pass missed. */
export class LiveUpdates {
  /** Epoch-ms the event stream went down, while it is down (undefined = up / never dropped). */
  streamDownSince: number | undefined;
  /** Whether the stream was up at least once this run — for the report. */
  streamEverUp = false;
  /** Epoch-ms of the last outage re-read, for the cooldown. */
  lastReconnectSync = 0;
  /** Epoch-ms the appliance list last came: what the stream missed before it is read. */
  private lastListAt = 0;
  /** The appliance list did not come: the whole pass is still to be read. */
  private listMissed = false;
  /** A stream outage whose re-read is due, from when on, and how long the cooldown holds it back. */
  private outage: { ms: number; due: number; heldBackMs: number } | undefined;
  /** A pass over the appliances, or a catch-up of what one missed, is on its way. */
  private readUnderWay = false;
  /** Catch-ups in a row that left something missing without a block. */
  private catchUpTries = 0;
  /** The next re-read or catch-up, while it waits, and when it is due (epoch ms). */
  resyncTimer: ioBroker.Timeout | undefined;
  private resyncAt = 0;

  /**
   * @param host what it uses of the adapter
   */
  constructor(private readonly host: LiveUpdatesHost) {}

  /**
   * The appliance sync, asked for each time: the start creates it after this class.
   *
   * @returns the sync, once the start made it
   */
  private get sync(): LiveUpdatesHost["sync"] {
    return this.host.sync;
  }

  /**
   * Open the single persistent event stream (live updates). If it already runs
   * — a re-sign-in at runtime comes through here again — a pending reconnect
   * backoff is cut short instead: the fresh token is what it was waiting for.
   */
  startEventStream(): void {
    if (this.host.terminating) {
      return;
    }
    if (this.host.eventStream) {
      this.host.eventStream.reconnectNow();
      return;
    }
    this.host.eventStream = this.host.makeEventStream({
      baseUrl: DEFAULT_BASE_URL,
      getAccessToken: () => this.host.authCtl?.accessToken,
      onTraffic: () => this.sync?.noteTraffic(),
      onEvent: ev => {
        this.host.recorder.stream(ev);
        this.sync?.handleStreamEvent(ev);
      },
      onConnected: (connected, quietSince) => {
        this.host.recorder.streamState(
          connected ? "opened" : "lost",
          connected ? undefined : this.host.eventStream?.lastError,
        );
        this.host.streamUp = connected;
        void this.host.publishConnection();
        this.noteStreamState(connected, quietSince);
      },
      onUnauthorized: () => this.host.authCtl?.refreshNow() ?? Promise.resolve(false),
      // One daily quota for the stream and REST: a 429 on the stream pauses REST too.
      onRateLimited: (ms, description) => this.host.gate.noteBlock(API_HOST, ms, description),
      takeSlot: () =>
        this.host.gate
          .spaceRequests("stream", restRead(EVENTS_PATH))
          .then(place => (place ? this.host.gate.streamPlace(place) : undefined)),
      log: (level, msg) => this.host.log[level](msg),
      setTimer: (cb, ms) => this.host.setTimeout(cb, ms),
      clearTimer: handle => this.host.clearTimeout(handle as ioBroker.Timeout),
    });
    this.host.eventStream.start();
  }

  /**
   * Track the event stream's up/down edges and re-read the appliances after an
   * outage that was long enough to have lost something.
   *
   * The stream is the update path, but Home Connect sends no snapshot when it
   * comes back (API research §4.5) — so without this the tree silently keeps its
   * pre-outage values while `info.connection` turns green again, and only a
   * `CONNECTED` event for that very appliance or an adapter restart would ever
   * correct it. An appliance that was online the whole time sends neither.
   *
   * @param connected whether the stream is up now
   * @param quietSince on a down-report after the keep-alive watchdog fired: when the stream went silent
   */
  private noteStreamState(connected: boolean, quietSince?: number): void {
    if (!connected) {
      // Only the first of a run of down-reports starts the clock — the stream
      // reports "down" again before every reconnect attempt. A silent connection
      // was dead from its last traffic on, not only from the watchdog's abort.
      this.streamDownSince ??= quietSince ?? Date.now();
      return;
    }
    const downSince = this.streamDownSince;
    this.streamDownSince = undefined;
    this.streamEverUp = true;
    if (downSince === undefined) {
      return;
    }
    // What the appliance list brought came after what the stream missed before it. That holds for the first connect of
    // a run too: the start read the appliances once, not what changed while the stream was still refused.
    const outageMs = Date.now() - Math.max(downSince, this.lastListAt);
    if (outageMs < STREAM_OUTAGE_RESYNC_MS) {
      this.host.log.debug(`event stream was down for ${Math.round(outageMs / 1000)} s — too short to re-read.`);
      return;
    }
    this.scheduleReconnectSync(outageMs);
  }

  /**
   * One pass over all appliances: the start's, or the re-read of an outage.
   *
   * @param sync the appliance sync
   * @param onList called once the appliance list has arrived
   * @returns whether the appliance list arrived
   */
  async readAppliances(sync: ApplianceSync, onList?: () => void): Promise<boolean> {
    this.readUnderWay = true;
    this.listMissed = true; // until it is there — a pass that breaks off before counts like one without an answer
    try {
      return await sync.syncAppliances(() => {
        this.lastListAt = Date.now();
        this.listMissed = false;
        this.outage = undefined;
        onList?.();
      });
    } finally {
      this.readUnderWay = false;
    }
  }

  /**
   * A read of the appliances got no answer of its own — Home Connect blocks, failed or did not answer. It is caught up
   * by itself; during a pass its end arranges that.
   *
   * @param path the request path
   */
  noteMissed(path: string): void {
    this.sync?.noteMissed(path);
    this.scheduleReconnectSync();
  }

  /**
   * Arrange the next read of the appliances, one timer for both reasons:
   * - a stream outage re-reads all of them, now or at the end of the cooldown window — the daily request quota is what
   *   the cooldown protects, and dropping the re-read instead of deferring it would leave the tree stale exactly when
   *   it must not be;
   * - what a pass missed is caught up: once when a block of Home Connect is over, otherwise after a wait that grows
   *   with every attempt ({@link CATCH_UP_MIN_MS}).
   *
   * @param outageMs how long the stream was down, when it just came back from an outage
   */
  scheduleReconnectSync(outageMs?: number): void {
    if (this.host.terminating) {
      return;
    }
    const now = Date.now();
    if (outageMs !== undefined && !this.outage) {
      const heldBackMs = Math.max(0, this.lastReconnectSync + RECONNECT_SYNC_COOLDOWN_MS - now);
      this.outage = { ms: outageMs, due: now + heldBackMs, heldBackMs };
      if (heldBackMs > 0) {
        this.host.log.debug(
          `re-read after the stream outage deferred by ${Math.round(heldBackMs / 1000)} s (request quota).`,
        );
      }
    }
    if (this.readUnderWay) {
      return; // its end comes back here
    }
    const free = now + this.host.gate.blockedFor(API_HOST);
    let at = Infinity;
    // A list that did not come waits like every missed read — unless the stream just came back: Home Connect answers.
    if (this.outage && (!this.listMissed || outageMs !== undefined)) {
      at = Math.max(this.outage.due, free);
    }
    if (this.listMissed || this.sync?.missesReads()) {
      const catchUpMs = Math.min(RECONNECT_SYNC_COOLDOWN_MS, CATCH_UP_MIN_MS * 2 ** this.catchUpTries);
      at = Math.min(at, free > now ? free : now + catchUpMs);
    }
    if (at === Infinity || (this.resyncTimer && this.resyncAt <= at && at > now)) {
      return;
    }
    if (this.resyncTimer) {
      this.host.clearTimeout(this.resyncTimer);
      this.resyncTimer = undefined;
    }
    if (at <= now) {
      void this.host.underway.follow(this.runReconnectSync());
      return;
    }
    this.resyncAt = at;
    this.resyncTimer = this.host.setTimeout(() => {
      this.resyncTimer = undefined;
      void this.host.underway.follow(this.runReconnectSync());
    }, at - now);
  }

  /**
   * Re-read every appliance when an outage is due or the list never came, else only what a pass missed (own try/catch —
   * fire-and-forget). Without a token — after a stop too — nothing goes out: the next sign-in reads everything.
   */
  private async runReconnectSync(): Promise<void> {
    const { sync, outage } = this;
    if (!sync || this.readUnderWay || !this.host.authCtl?.accessToken) {
      return;
    }
    await this.readAgain(sync, outage);
    if (this.host.gate.blockedFor(API_HOST) === 0) {
      this.catchUpTries = this.listMissed || sync.missesReads() ? this.catchUpTries + 1 : 0;
    }
    this.scheduleReconnectSync();
  }

  /**
   * The read of {@link runReconnectSync}.
   *
   * @param sync the appliance sync
   * @param outage the stream outage whose re-read is arranged, if any
   */
  private async readAgain(sync: ApplianceSync, outage: LiveUpdates["outage"]): Promise<void> {
    try {
      if (!this.listMissed && !(outage && outage.due <= Date.now())) {
        this.readUnderWay = true;
        try {
          await sync.readMissed();
        } finally {
          this.readUnderWay = false;
        }
        return;
      }
      // Stamp and announce only a catch-up that actually reached the cloud. Doing
      // it upfront logged "re-reading the appliances" for a sync that returned on
      // an unreachable appliance list — and started the one-hour cooldown on it,
      // so the tree stayed on its pre-outage state for another 57 minutes.
      if (await this.readAppliances(sync)) {
        this.lastReconnectSync = Date.now();
        if (!outage) {
          this.host.log.debug("The appliance list came on a later attempt — read the appliances.");
          return;
        }
        // On debug: an outage and its return are a state (`info.connection`), not a log line (the fleet rule,
        // inventory suite "counterpart gone and back"). A deferred catch-up says so — it came minutes after the
        // stream was back (measured live 2026-09-23: 21 minutes), which the line alone did not tell.
        // The hold-back is the adapter's own one-hour cooldown that PROTECTS the
        // daily quota — not an exhausted quota; below a minute it says seconds.
        const { ms, heldBackMs } = outage;
        const heldBack =
          heldBackMs <= 0
            ? ""
            : heldBackMs < 60_000
              ? ` (held back ${Math.max(1, Math.round(heldBackMs / 1000))} s to protect the daily request quota)`
              : ` (held back ${Math.round(heldBackMs / 60_000)} min to protect the daily request quota)`;
        this.host.log.debug(
          `Live updates were interrupted for ${Math.round(ms / 1000)} s — re-read the appliances${heldBack}.`,
        );
      }
    } catch (e) {
      this.host.log.warn(`re-reading the appliances after the stream outage failed: ${errText(e)}`);
    }
  }
}
