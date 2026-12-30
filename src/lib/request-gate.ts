// The one place every request to Home Connect passes: it hands out the places of the request limits
// (`api-limits.json`), holds requests back while a limit is spent or Home Connect blocks after a 429, and says so once
// (H-14).

import { type LimitedCall, counterparts, countsErrors, countsSeries, fits, limitFor } from "./api-limits";
import type { WriteRequest } from "./command-dispatch";
import { readDataFile, writeDataFile } from "./data-file";
import { errText } from "./err-text";
import type { StreamPlace } from "./event-stream";
import { rateLimitName, rateLimitText, spokenDuration } from "./http";
import { type CountedWindow, RequestBudget, type RequestPlace, heldPlacesOf } from "./request-budget";

/** Production API host (global EU/US region; China would be api.home-connect.cn). */
export const DEFAULT_BASE_URL = "https://api.home-connect.com";

/** Pause REST this long after a 429 that carries no Retry-After header. */
const RATE_PAUSE_FALLBACK_MS = 60_000;

/** The places of the last day in the instance's data folder (request-budget.ts). */
export const REQUEST_TIMES_FILE = "request-times.json";

/** The host every request goes to — the counterparts of src/lib/api-limits.json match it. */
export const API_HOST = new URL(DEFAULT_BASE_URL).host;

/**
 * A REST read as the limits see it: the kind of request most of the budget goes to, the one Home Connect's daily quota
 * counts (api-docs → Rate Limiting: "Every HTTPS request to the Home Connect REST API counts toward the daily limit").
 *
 * @param path the request path
 * @returns the call
 */
export function restRead(path = "/api/homeappliances"): LimitedCall {
  return { host: API_HOST, method: "GET", path };
}

/**
 * Whether a counterpart counts the reads too — its holds say the minute's line ({@link noteMinuteBudget}) and
 * the day's ({@link noteLongHold}); a counterpart of its own (token refresh, program starts and stops, event
 * channels) holds only its kind.
 *
 * @param name the counterpart's name
 * @returns whether a REST read counts in it
 */
function countsReads(name: string): boolean {
  return counterparts().some(c => c.name === name && fits(restRead(), c.match));
}

/** What a held request of a kind is, in the line that names its hold (decision H-14). */
const HELD_WORDS: Readonly<Record<SlotKind, string>> = {
  token: "its sign-in requests",
  write: "commands",
  stream: "the event stream's connect",
  read: "reads",
};

/** The window of Home Connect's 50 per minute, in seconds. */
export const MINUTE_SECONDS = 60;

/** The window of Home Connect's 1000 per day, in seconds. */
export const DAY_SECONDS = 86_400;

/**
 * Home Connect allows 50 requests per minute per application and account and blocks further ones for a minute
 * (api-docs → Rate Limiting, declared in src/lib/api-limits.json). A first read with empty definition caches — the
 * update from 1.x — asks dozens of requests per appliance; the transport holds every request to this budget, the event
 * stream's connect included. The inventory run's pacing hook widens the declaration as the adapter loads it
 * (`test/inventory-pacing-hook.cjs`, never in the installations its limit tests judge).
 *
 * @returns requests a REST read may make in any minute
 */
function requestsPerMinute(): number {
  return limitFor(restRead(), MINUTE_SECONDS);
}

/**
 * A limit is spent when its next place frees later than this: a command that cannot go out within it is dropped — one
 * that went out minutes or hours later would act at a moment nobody chose —, a read waits for its place (nothing reads
 * again what a dropped read missed), a shorter wait is waited like any other window. Only a window longer than a
 * minute makes such a wait: the REST API's day, the token refresh's day, the ten minutes of a series of errors.
 */
const LONG_HOLD_AFTER_MS = MINUTE_SECONDS * 1000;

/**
 * At most this long after a request ends its place reaches the request file — a kill, a crash or a power cut skips
 * onUnload, and the day's places must still reach the next process (the fleet suite "writes no file for a report"
 * takes a file the process also writes outside a report for its own record, tooling round 171).
 */
const HAND_OVER_EVERY_MS = MINUTE_SECONDS * 1000;

/**
 * A limit in words, as Home Connect names its own ("50 calls in 1 minute", "1000 calls in 1 day").
 *
 * @param window the window that holds
 * @returns the words
 */
function limitWords(window: CountedWindow): string {
  const seconds = window.seconds ?? 0;
  const [count, unit] =
    seconds % DAY_SECONDS === 0
      ? [seconds / DAY_SECONDS, "day"]
      : seconds % 3600 === 0
        ? [seconds / 3600, "hour"]
        : seconds % MINUTE_SECONDS === 0
          ? [seconds / MINUTE_SECONDS, "minute"]
          : [seconds, "second"];
  const what = countsSeries(window.key)
    ? "successive calls answered with an error"
    : countsErrors(window.key)
      ? "calls answered with an error"
      : "calls";
  return `${window.max} ${what} in ${count} ${unit}${count === 1 ? "" : "s"}`;
}

/**
 * What a request waiting for its place is: a sign-in request, a user's command or the connection test (dropped while
 * a spent limit holds it), the event stream's connect and a read (both wait for their place).
 */
export type SlotKind = "token" | "write" | "stream" | "read";

/**
 * The queue order: sign-in requests and commands first, then the stream's connect (one request for every live event),
 * then the reads; in arrival order within each.
 *
 * @param kind the request's kind
 * @returns its rank, lower first
 */
function slotRank(kind: SlotKind): number {
  return kind === "read" ? 2 : kind === "stream" ? 1 : 0;
}

/**
 * What a request does while Home Connect blocks after a 429: the sign-in and the event stream wait — nothing works
 * without them —, a command would act at a moment nobody chose, and a read is skipped.
 *
 * @param kind the request's kind
 * @returns whether it waits for its place until the block is over
 */
function waitsOutBlock(kind: SlotKind): boolean {
  return kind === "token" || kind === "stream";
}

/**
 * Home Connect blocks for ten minutes after ten successive requests that end in an error (declared in
 * src/lib/api-limits.json, held by the request budget). Definition reads are optional (a selected program fetches its
 * own later), so they stop this many short of the limit.
 */
const ERROR_RESERVE = 2;

/** What RequestGate needs of the adapter. */
export interface RequestGateHost extends Pick<ioBroker.Adapter, "clearTimeout" | "log" | "setTimeout"> {
  /**
   * The instance's data folder ("" until onReady knows it): the login file and the places of the last day, which
   * outlive a restart there (request-budget.ts).
   */
  readonly dataDir: string;
  /** Set the moment onUnload runs. */
  readonly terminating: boolean;
}

/** The place every request to Home Connect passes: the limits and the blocks. */
export class RequestGate {
  /** Host → epoch-ms until which no request goes to it after a 429 (honours Retry-After). */
  private readonly blockedUntil = new Map<string, number>();
  /** The limits of the block Home Connect holds now, each said in a line of its own ({@link noteBlock}). */
  private readonly saidLimits = new Set<string>();
  /** The places of the requests that still count in a window of a counterpart of src/lib/api-limits.json. */
  readonly budget = new RequestBudget(counterparts);
  /** The hand-over that follows a request's end within {@link HAND_OVER_EVERY_MS}, while one is due. */
  handOverTimer: ioBroker.Timeout | undefined;
  /** When the next place of a command or a read frees, as the latest long hold measured it ({@link noteLongHold}). */
  longHoldUntil = 0;
  /** Per window that held a request long ({@link noteLongHold}), when its next place frees as that hold measured it. */
  private readonly holdUntil = new Map<string, number>();
  /**
   * The spent windows — each from its first long hold until it has a minute's requests free again, a window of errors
   * until its series is over — with the kind of request it holds: a window of a day holds either sign-in requests (the
   * token refresh's) or commands and reads.
   */
  private readonly spentWindows = new Map<string, { window: CountedWindow; kind: SlotKind }>();
  /** Requests waiting for their place, in {@link slotRank} order. */
  private readonly slotQueue: Array<{
    kind: SlotKind;
    call: LimitedCall;
    resolve: (place: RequestPlace | undefined) => void;
  }> = [];
  /** Whether {@link pumpSlots} is handing out places right now. */
  private pumping = false;
  /** Ends the queue's current wait early — a request that now stands first is judged at once. */
  private wakePump: (() => void) | undefined;
  /** When the queue's current wait ends (epoch ms). */
  private pumpWakeAt = 0;
  /** Whether this run already said that the request budget spreads the reads out. */
  private budgetNoted = false;

  /**
   * @param host what it uses of the adapter
   */
  constructor(private readonly host: RequestGateHost) {}

  /**
   * The adapter's logger, asked for at every line: js-controller sets it up after the adapter is constructed.
   *
   * @returns the logger
   */
  private get log(): RequestGateHost["log"] {
    return this.host.log;
  }

  /**
   * Take over the places of the last day a previous process of this instance left in its data folder.
   */
  takeOverRequestBudget(): void {
    if (!this.host.dataDir) {
      return;
    }
    // Nothing there, or a file that cannot be read: the run starts with a full budget, and the next hand-over writes it.
    const read = readDataFile(this.host.dataDir, REQUEST_TIMES_FILE);
    if (read.error !== undefined) {
      this.log.debug(`Could not read the request budget of the previous run: ${read.error}`);
    }
    const now = Date.now();
    this.budget.restore(heldPlacesOf(read.value, now), now, restRead());
  }

  /**
   * Leave the places that still count for the next process of this instance, per counterpart and window: each counts
   * from its answer, else its send, and a request still on its way from now. While the adapter runs, a request's place
   * reaches the file within {@link HAND_OVER_EVERY_MS} ({@link settlePlace}); the stop hands over at its start, again
   * whenever a request ends after that — Home Connect counts a request at the latest when it answers, and an answer that
   * reaches this process after the stop would otherwise count from the stop, up to its delay too early for the next
   * process — and once more right before it reports done.
   */
  handOverRequestBudget(): void {
    if (!this.host.dataDir) {
      return;
    }
    try {
      writeDataFile(this.host.dataDir, REQUEST_TIMES_FILE, { windows: this.budget.heldPlaces(Date.now()) });
    } catch (e) {
      this.log.debug(`Could not keep the request budget for the next run: ${errText(e)}`);
    }
  }

  /**
   * How long Home Connect still blocks a host after a 429 — it answers for the whole host, and the services of its app
   * have hosts of their own.
   *
   * @param host the host a request goes to
   * @returns the time left in ms, 0 when nothing blocks it
   */
  blockedFor(host: string): number {
    return Math.max(0, (this.blockedUntil.get(host) ?? 0) - Date.now());
  }

  /**
   * A host answered 429: from here on no request to it gets a place ({@link pumpSlots}) for at least the time it asked
   * for. Never shortens a block already running: a later 429 without Retry-After (60 s) used to cut a long daily-quota
   * pause down to a minute.
   *
   * @param host the host that answered
   * @param retryAfterMs how long Home Connect asked to wait; without it a fixed pause, so a 429 always pauses
   * @returns the pause this answer asks for, in ms
   */
  private armRatePause(host: string, retryAfterMs: number | undefined): number {
    const ms = retryAfterMs ?? RATE_PAUSE_FALLBACK_MS;
    this.blockedUntil.set(host, Math.max(this.blockedUntil.get(host) ?? 0, Date.now() + ms));
    this.wakePump?.();
    return ms;
  }

  /**
   * A 429, whichever request met it: the block begins, and its one line names the limit, the time and what happens to
   * commands meanwhile (H-14). A block lasts until Home Connect answers anything else after the pause
   * ({@link noteAnswer}); only a limit it has not named yet gets another line, all the rest of it stays on debug. A
   * block of the app's services stays there too: no command goes to them, and what they show stays as it is.
   *
   * @param host the host that answered
   * @param retryAfterMs how long Home Connect asked to wait, if it said so
   * @param description Home Connect's words, which name the limit
   */
  noteBlock(host: string, retryAfterMs: number | undefined, description?: string): void {
    const ms = this.armRatePause(host, retryAfterMs);
    if (host !== API_HOST) {
      this.log.debug(`${host}: ${rateLimitText(description, ms)}`);
      return;
    }
    const limit = rateLimitName(description);
    const said = limit === undefined ? this.saidLimits.size > 0 : this.saidLimits.has(limit);
    this.saidLimits.add(limit ?? "");
    this.log[said ? "debug" : "warn"](
      `${rateLimitText(description, ms)} — the adapter waits and continues by itself; commands in that time are dropped.`,
    );
  }

  /**
   * An answer of the API host other than a 429: once the pause is over it ends the block, and the next one is news. One
   * that was still on its way when the block began ends nothing.
   *
   * @param status the answer's HTTP status (0 = none)
   */
  private noteAnswer(status: number): void {
    if (status > 0 && status !== 429 && this.blockedFor(API_HOST) === 0) {
      this.saidLimits.clear();
    }
  }

  /**
   * A write as the limits see it — with the body {@link RestTransport.sendWrite} sends: a PUT on `…/programs/active` is a program
   * start, a DELETE there a program stop (5 a minute each, src/lib/api-limits.json).
   *
   * @param req the resolved request
   * @returns the call
   */
  writeCall(req: WriteRequest): LimitedCall {
    return {
      host: API_HOST,
      method: req.method,
      path: req.path,
      ...(req.method === "DELETE" ? {} : { body: JSON.stringify({ data: req.body }) }),
    };
  }

  /**
   * Take a place for one request: within each window of each counterpart of src/lib/api-limits.json the call fits, at
   * least the gap of the shortest window after the previous request. Callers queue up in {@link slotRank} order, so a
   * button does not wait behind the first read of all appliances.
   *
   * @param kind what the request is (see {@link SlotKind})
   * @param call the request as the limits see it
   * @returns the request's place, or undefined when the adapter started shutting down, Home Connect blocks a command or
   *   a read, or — for a command — a window of a day holds it: the request must not go out then
   */
  spaceRequests(kind: SlotKind, call: LimitedCall): Promise<RequestPlace | undefined> {
    if (this.host.terminating || (!waitsOutBlock(kind) && this.blockedFor(call.host) > 0)) {
      return Promise.resolve(undefined);
    }
    return new Promise<RequestPlace | undefined>(resolve => {
      const behind = this.slotQueue.findIndex(entry => slotRank(entry.kind) > slotRank(kind));
      const at = behind === -1 ? this.slotQueue.length : behind;
      this.slotQueue.splice(at, 0, { kind, call, resolve });
      // a wait the queue began for the requests before it says nothing about this one when it may go sooner — a request
      // of another counterpart, or one that now stands first — nor about a command a spent window holds longer than a
      // minute: the queue drops that one at once instead of leaving it to the end of its own wait
      const now = Date.now();
      const ms = this.budget.waitMs(now, call).ms;
      const dropNow = kind === "write" && ms !== undefined && ms > LONG_HOLD_AFTER_MS;
      if (this.wakePump && (dropNow || (ms ?? Infinity) < this.pumpWakeAt - now)) {
        this.wakePump();
      }
      void this.pumpSlots();
    });
  }

  /**
   * Stamp a request that just went out and follow it to its end: called with the transport call as its argument, so
   * the call has started — and reached fetch, which every transport calls before its first await — when the send stamp
   * is taken, in the same synchronous step (tooling round 140). The place holds until the call settles; with an answer
   * (`answeredAt`, taken by the transport as the headers came) it frees a window's length after it, without one a
   * window's length after this stamp (tooling round 170). Every stamp then lies at or after the network's own, and
   * every declared window holds without a reserve.
   *
   * Every answer passes here, so here a 429 begins the block of its host — before the place is settled, which lets
   * the queue hand out the next one.
   *
   * @param place the request's place
   * @param call the transport call that was just started
   * @param host the host it goes to
   * @returns the same call
   */
  tracked<
    T extends {
      answeredAt?: number;
      answeredStatus?: number;
      status: number;
      retryAfterMs?: number;
      description?: string;
    },
  >(place: RequestPlace, call: Promise<T>, host = API_HOST): Promise<T> {
    this.budget.sent(place, Date.now());
    void call.then(
      res => {
        // the status the headers carried: a body that broke off after them still was Home Connect's answer
        const status = res.answeredStatus ?? res.status;
        if (status === 429) {
          this.noteBlock(host, res.retryAfterMs, res.description);
        } else if (host === API_HOST) {
          this.noteAnswer(status);
        }
        this.settlePlace(place, res.answeredAt, status);
      },
      () => this.settlePlace(place, undefined, 0),
    );
    return call;
  }

  /**
   * The request of a place is over: the place now frees on its own, so the queue looks again. During the stop the
   * next process gets the place anew, counted from this answer; while the adapter runs it reaches the request file
   * within {@link HAND_OVER_EVERY_MS}, so a kill or a crash costs the next process at most that much of the day.
   *
   * @param place the request's place
   * @param answeredAt when Home Connect answered, undefined when no answer came
   * @param status the answer's HTTP status (0 = none)
   */
  private settlePlace(place: RequestPlace, answeredAt: number | undefined, status: number): void {
    this.placeChanged(this.budget.settle(place, answeredAt, status));
  }

  /**
   * A place changed (an answer, an end): the request file follows — at once during the stop, within
   * {@link HAND_OVER_EVERY_MS} while the adapter runs — and the queue looks again; while it sleeps for another request's
   * wait only when the answer ended a series of errors: that frees its places at once, every other change frees none
   * earlier than the queue's own wait.
   *
   * @param freed whether the answer ended a series of errors ({@link RequestBudget.answer})
   */
  private placeChanged(freed = false): void {
    if (this.host.terminating) {
      this.handOverRequestBudget();
    } else if (this.host.dataDir && this.handOverTimer === undefined) {
      this.handOverTimer = this.host.setTimeout(() => {
        this.handOverTimer = undefined;
        this.handOverRequestBudget();
      }, HAND_OVER_EVERY_MS);
    }
    if (freed) {
      this.wakePump?.();
    }
    void this.pumpSlots();
  }

  /**
   * Give back a place whose request did not go out (a rate pause came while it waited).
   *
   * @param place the place, if one was handed out
   */
  giveBack(place: RequestPlace | undefined): void {
    if (place) {
      this.budget.drop(place);
      void this.pumpSlots();
    }
  }

  /**
   * The event stream's view of a place: it stamps the connect's send and answer itself ({@link tracked} for a transport
   * that calls fetch on its own). The stream stays open as one of Home Connect's event monitoring channels until it
   * ends.
   *
   * @param place the connect's place
   * @returns the handle the stream reports to
   */
  streamPlace(place: RequestPlace): StreamPlace {
    let went = false;
    return {
      sent: () => {
        went = true;
        this.budget.sent(place, Date.now());
      },
      answered: (status, retryAfterMs) => {
        if (status === 429) {
          // at the headers: the line follows once the body has named the limit (`onRateLimited`)
          this.armRatePause(API_HOST, retryAfterMs);
        }
        this.noteAnswer(status);
        this.placeChanged(this.budget.answer(place, Date.now(), status));
      },
      ended: () => {
        if (!went) {
          this.giveBack(place);
          return;
        }
        this.budget.close(place);
        this.placeChanged();
      },
    };
  }

  /**
   * The places that hold now in the strictest window of `seconds` a REST read counts in — for the report.
   *
   * @param now the current time (epoch ms)
   * @param seconds the window
   * @returns the number of places
   */
  heldIn(now: number, seconds: number): number {
    const window = this.budget.strictestWindow(restRead(), seconds);
    return window ? this.budget.held(now, window.name, window.key) : 0;
  }

  /**
   * Hand out the places in queue order, waiting out the gap and every window between them. A place holds while its
   * request is on its way; when only such places fill a window, nothing can be timed — the queue rests until a request
   * settles ({@link settlePlace}) and looks again. The first request in queue order whose windows all have room goes:
   * one held in a window of its own (five program starts a minute) holds back no request of another counterpart. A
   * request held longer than {@link LONG_HOLD_AFTER_MS} — only a window of a day or of a series of errors does that — is
   * a spent window: a command is dropped, a read and a sign-in request wait ({@link noteLongHold}).
   *
   * While Home Connect blocks after a 429 no request to its host gets a place, whatever way it came: the sign-in and the
   * event stream wait the block out, a command and a read are refused ({@link waitsOutBlock}).
   */
  private async pumpSlots(): Promise<void> {
    if (this.pumping) {
      return;
    }
    this.pumping = true;
    try {
      while (this.slotQueue.length > 0 && !this.host.terminating) {
        const now = Date.now();
        this.limitSpent(now);
        // requests of the same kind wait alike: judged once per scan (a start queues hundreds of reads)
        const judged = new Map<string, ReturnType<RequestBudget["waitMs"]>>();
        let soonest: number | undefined;
        let next = -1;
        for (let k = 0; k < this.slotQueue.length; k++) {
          const entry = this.slotQueue[k];
          const blocked = this.blockedFor(entry.call.host);
          if (blocked > 0) {
            if (waitsOutBlock(entry.kind)) {
              soonest = Math.min(soonest ?? blocked, blocked);
            } else {
              this.slotQueue.splice(k, 1)[0].resolve(undefined);
              k--;
            }
            continue;
          }
          const sort = this.budget.sortOf(entry.call);
          const hold = judged.get(sort) ?? this.budget.waitMs(now, entry.call);
          judged.set(sort, hold);
          if (hold.ms === 0) {
            next = k;
            break;
          }
          if (hold.ms !== undefined && hold.ms > LONG_HOLD_AFTER_MS && hold.window) {
            this.noteLongHold(now, hold.ms, hold.window, entry.kind);
            if (entry.kind === "write") {
              // a command that went out hours later would act at a moment nobody chose
              this.slotQueue.splice(k, 1)[0].resolve(undefined);
              k--;
              continue;
            }
          } else if (
            hold.ms !== undefined &&
            hold.ms > 0 &&
            hold.window &&
            !countsReads(hold.window.name) &&
            (hold.window.seconds ?? 0) >= MINUTE_SECONDS
          ) {
            this.noteOwnHold(now, hold.ms, hold.window, entry.kind);
          }
          if (hold.ms !== undefined) {
            soonest = Math.min(soonest ?? hold.ms, hold.ms);
          }
        }
        if (next >= 0) {
          const [entry] = this.slotQueue.splice(next, 1);
          entry.resolve(this.budget.take(now, entry.call));
          continue;
        }
        this.noteMinuteBudget(now);
        if (soonest === undefined) {
          return;
        }
        await this.sleepPump(soonest);
      }
      this.refuseWaiting();
    } catch (e) {
      // The wait itself failed (the adapter's timer refused during shutdown): nothing that waits may go out.
      this.log.debug(`request queue stopped: ${errText(e)}`);
      this.refuseWaiting();
    } finally {
      this.pumping = false;
    }
  }

  /**
   * Say once per run that the minute's budget spreads the reads out.
   *
   * @param now the current time (epoch ms)
   */
  private noteMinuteBudget(now: number): void {
    if (this.budgetNoted || this.heldIn(now, MINUTE_SECONDS) < requestsPerMinute()) {
      return;
    }
    this.budgetNoted = true;
    this.log.info(
      `Home Connect allows ${requestsPerMinute()} requests per minute — reading the appliances is spread over the next minutes; the datapoints fill in as they arrive.`,
    );
  }

  /**
   * The queue's wait for the next place. Unlike `delay` it can end early — a request that comes into the queue is
   * judged at once ({@link wakePump}), and the stop ends it ({@link refuseWaiting}).
   *
   * @param ms the wait
   * @returns a promise that settles when the wait is over; rejected when the adapter's timer refuses (shutdown)
   */
  private sleepPump(ms: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.pumpWakeAt = Date.now() + ms;
      const timer = this.host.setTimeout(() => {
        this.wakePump = undefined;
        resolve();
      }, ms);
      if (timer === undefined) {
        reject(new Error("the adapter is shutting down"));
        return;
      }
      this.wakePump = () => {
        this.wakePump = undefined;
        this.host.clearTimeout(timer);
        resolve();
      };
    });
  }

  /**
   * Whether a limit of commands and reads is spent: a window holds them from its first long hold until it has a
   * minute's requests free again, a window of errors until none of its places holds — its series is over, or every
   * error left the window. A single freed place, taken at once, ends no episode, so a spent window says so once
   * (decision H-14).
   *
   * @param now the current time (epoch ms)
   * @returns whether a window spent for commands and reads holds
   */
  limitSpent(now: number): boolean {
    for (const [id, spent] of this.spentWindows) {
      const { name, key, max } = spent.window;
      const room = countsErrors(key) ? max : Math.min(requestsPerMinute(), max);
      if (this.budget.held(now, name, key) <= max - room) {
        this.spentWindows.delete(id);
      }
    }
    return [...this.spentWindows.values()].some(spent => spent.kind !== "token");
  }

  /**
   * The limit of the window that holds commands and reads, in words — for the line of a dropped command.
   *
   * @returns "limit: … calls in …"
   */
  spentLimitWords(): string {
    const spent = [...this.spentWindows.values()].find(s => s.kind !== "token");
    return spent ? `limit: ${limitWords(spent.window)}` : "limit unknown";
  }

  /**
   * A window of a day or of a series of errors holds a request: its next place frees `waitMs` from now. One line names
   * the limit and the wait — on warn at the first hold of a spent window, on debug for every later one until it has room
   * again (decision H-14).
   *
   * @param now the current time (epoch ms)
   * @param waitMs until the window's next place frees
   * @param window the window that holds
   * @param kind the kind of request it holds
   */
  private noteLongHold(now: number, waitMs: number, window: CountedWindow, kind: SlotKind): void {
    const id = `${window.name}\u0000${window.key}`;
    const fresh = now >= (this.holdUntil.get(id) ?? 0);
    this.holdUntil.set(id, now + waitMs);
    if (kind !== "token") {
      this.longHoldUntil = now + waitMs;
    }
    if (!fresh) {
      return;
    }
    const line =
      kind === "token"
        ? `The adapter holds its sign-in requests to Home Connect for ${spokenDuration(Math.ceil(waitMs / 1000))} (limit: ${limitWords(window)}, ${window.name}).`
        : `The adapter holds its requests to Home Connect for ${spokenDuration(Math.ceil(waitMs / 1000))} (limit: ${limitWords(window)}) — commands in that time are dropped, reads wait for their place.`;
    if (this.spentWindows.has(id)) {
      this.log.debug(line);
      return;
    }
    this.spentWindows.set(id, { window, kind });
    this.log.warn(line);
  }

  /**
   * A counterpart of its own (token refresh, program starts and stops) holds a request for up to a minute — a window of
   * a second only spaces the requests and is no news: one info line
   * names the limit and the wait at the first hold, none while that hold lasts (decision H-14) — the user's command
   * goes out when its place frees.
   *
   * @param now the current time (epoch ms)
   * @param waitMs until the window's next place frees
   * @param window the window that holds
   * @param kind the kind of request it holds
   */
  private noteOwnHold(now: number, waitMs: number, window: CountedWindow, kind: SlotKind): void {
    const id = `${window.name}\u0000${window.key}`;
    const fresh = now >= (this.holdUntil.get(id) ?? 0);
    this.holdUntil.set(id, Math.max(this.holdUntil.get(id) ?? 0, now + waitMs));
    if (fresh) {
      this.log.info(
        `The adapter holds ${HELD_WORDS[kind]} to Home Connect for ${spokenDuration(Math.ceil(waitMs / 1000))} (limit: ${limitWords(window)}, ${window.name}).`,
      );
    }
  }

  /** Answer every request still waiting for its place with "no" — the adapter is shutting down. */
  refuseWaiting(): void {
    for (const entry of this.slotQueue.splice(0)) {
      entry.resolve(undefined);
    }
    this.wakePump?.();
  }

  /**
   * The series of error answers a REST request counts in now — in the window of errors src/lib/api-limits.json declares,
   * a request still on its way included (it may become one).
   *
   * @param now the current time (epoch ms)
   * @returns the places it holds and the window, while one is declared
   */
  errorSeries(now: number): { held: number; window?: CountedWindow } {
    const window = this.budget.errorWindow(restRead());
    return window ? { held: this.budget.held(now, window.name, window.key), window } : { held: 0 };
  }

  /**
   * Whether an optional read (a definition) may still go out: the series of error answers stays
   * {@link ERROR_RESERVE} short of its limit.
   *
   * @param now the current time (epoch ms)
   * @returns whether it may go
   */
  errorBudgetLeft(now: number): boolean {
    const { held, window } = this.errorSeries(now);
    return window === undefined || held < window.max - ERROR_RESERVE;
  }
}
