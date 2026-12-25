// Fleet master — the release run requires this file byte for byte in every adapter; change it in
// Entwicklung/.consistency-master, never in an adapter.
/**
 * How an adapter removes an own object it no longer provides — the fleet's two deletion options (krobi 2026-11-17
 * 20:38–20:44, after a review found that a delete takes the user's recording settings with it and leaves the recorded
 * data without its datapoint). Every adapter carries both options in its settings, directly before the support block:
 * `deleteRecordedStates` (default on) lets a vanished datapoint go although another adapter uses it, and
 * `deleteRecordedHistory` (default off, shown only while the first one is on) has every recording instance delete the
 * recorded values first. A datapoint is used while one entry of its `common.custom` is enabled, whichever adapter the
 * entry belongs to. With the first option off a used datapoint stays, with every object above it; what nobody uses goes
 * as before.
 *
 * Of the instances that use a datapoint, those record it whose instance object carries `common.getHistory: true` — the
 * mark ioBroker itself gives a recording adapter. Only they are asked for their values; every other entry (telegram, an
 * instance that is no longer installed) holds nothing up and goes with the object (round 204, finding o63e4e3c0c39;
 * krobi 2026-12-22 12:55: the second option works with every special option, whichever adapter it belongs to).
 *
 * The recorded values go through the message `deleteAll`, one `{ id }` per datapoint and recorder, one after another:
 * sql answers a list before it deletes, and crashes when the object is gone by then. The object goes only after every
 * answer. A recorder that does not run gets no message, one that gives no answer within {@link ANSWER_MS} is not asked
 * again in this removal, and once one recorder of a datapoint is known not to delete, no other one is asked for it — its
 * values would be gone while the datapoint stays. An answer counts as deleted only while the recorder is connected to its
 * database. A datapoint whose values were not deleted stays: nothing a user recorded goes without a word.
 *
 * The removal reads the objects it removes at the moment it removes them: a user switches a recording on at any time,
 * and a copy read at the start does not know it. What happened to used datapoints is named in info lines per pass —
 * deleted, kept by the first option, kept because a recorder did not delete —, written when no removal came for
 * {@link REPORT_MS}; each datapoint kept is named once per process. Without a used datapoint there is no line and no
 * timer. A start that fails after a removal writes them at once ({@link reportRemovals}, called by `failStart`):
 * `terminate` skips the unload that clears the adapter's timers.
 *
 * A move is no removal: the datapoint lives on under its new id, and the old one goes through the move of
 * `moveDatapoints` (`datapoint-move.ts`), or the delete the caller hands it. Every other delete of an own object goes through
 * {@link removeObject} — the release run (consistency level 2) reports one beside it.
 *
 * Fleet master: `Entwicklung/.consistency-master/src/lib/object-removal.ts`. Every adapter carries this file and its test
 * byte for byte — the release run (consistency level 1) reports any difference. Change the master, then copy; never the
 * copy.
 */
import { errText } from "./err-text";

/** How long a recording instance may take to answer one `deleteAll`. */
export const ANSWER_MS = 30_000;

/** A pass ends when no removal came for this long; then its lines are written. */
export const REPORT_MS = 2_000;

/** How many datapoints an info line names; a debug line names all of them then. */
const NAMED = 20;

/** What the removal needs of the adapter — the adapter class itself. */
export interface RemovalAdapter {
  /** e.g. "demo.0" */
  readonly namespace: string;
  /** The instance settings, with the two deletion options. */
  readonly config: { deleteRecordedStates?: unknown; deleteRecordedHistory?: unknown };
  /** The adapter's logger. */
  readonly log: {
    /** A relevant event. */
    info(message: string): void;
    /** A routine line. */
    debug(message: string): void;
  };
  /** Reads the objects between two ids. */
  getObjectListAsync(params: {
    startkey: string;
    endkey: string;
  }): Promise<{ rows: Array<{ id: string; value: unknown }> }>;
  /**
   * Reads one object of another adapter — the instance object of one that uses a datapoint. A port written before round
   * 204 lacks it: every instance that uses a datapoint counts as a recorder then, so no values stay behind unnamed.
   */
  getForeignObjectAsync?(id: string): Promise<unknown>;
  /**
   * Reads one value of another adapter — whether a recording instance runs. A port written before round 204 lacks it:
   * every recorder is asked then, and one that gives no answer keeps its datapoints.
   */
  getForeignStateAsync?(id: string): Promise<unknown>;
  /** Deletes an object (with `recursive` its children too). */
  delObjectAsync(id: string, options?: { recursive?: boolean }): Promise<unknown>;
  /** Sends a message to another instance and waits for its answer, at most `options.timeout` ms. */
  sendToAsync(instance: string, command: string, message: unknown, options: { timeout: number }): Promise<unknown>;
  /**
   * A timer the adapter clears when it stops; none while it stops. A property, not a method: the repository checker reads
   * a method signature `setTimeout(` as a bare timer call (S5005), and every adapter carries this file unchanged.
   */
  readonly setTimeout: (callback: () => void, ms: number) => ioBroker.Timeout | undefined;
  /** Clears a timer of {@link RemovalAdapter.setTimeout}. */
  readonly clearTimeout: (timer: ioBroker.Timeout | undefined) => void;
}

/** What a removal takes. */
export interface RemovalOptions {
  /** Whether the children go as well. */
  recursive: boolean;
}

/** The recorder that did not delete the values of a datapoint, and why. */
export interface Refusal {
  /** The recording instance. */
  instance: string;
  /** Its reason, as the log names it. */
  reason: string;
}

/** Why a used datapoint stays. */
export interface KeptReason {
  /** The instances that use it. */
  users: string[];
  /** The recorder that did not delete its values — absent when the first option keeps the datapoint. */
  refusal?: Refusal;
}

/** What one removal did. */
export interface Removal {
  /** The full ids of the objects it deleted. */
  removed: string[];
  /** The full ids of the objects it found and left: each used datapoint that stays and every object above it. */
  kept: string[];
  /** Full id → why it stays, of each used datapoint that stays; absent when none does. */
  reasons?: Map<string, KeptReason>;
}

/** The pass of one adapter: what happened to used datapoints since its last lines, and what it named as kept before. */
interface Pass {
  /** full id → the instances that used it and, among them, those that recorded it */
  deleted: Map<string, { users: string[]; recorders: string[] }>;
  /** full id → the instances that use it, kept by the first option */
  kept: Map<string, string[]>;
  /** recorder → its first reason and the full ids whose values it did not delete */
  refused: Map<string, { reason: string; ids: string[] }>;
  named: Set<string>;
  timer: ioBroker.Timeout | undefined;
}

const passes = new WeakMap<RemovalAdapter, Pass>();

/** The passes whose lines are not written yet, each with the adapter its timer runs on. */
const open = new Map<Pass, RemovalAdapter>();

/**
 * The instances that use a datapoint: every key of its `common.custom` whose entry is enabled.
 *
 * @param obj the object as the database holds it
 * @returns the instance names, sorted — none for an object that is no datapoint
 */
export function usersOf(obj: unknown): string[] {
  const { type, common } = (obj ?? {}) as { type?: unknown; common?: { custom?: unknown } };
  const custom = type === "state" ? common?.custom : undefined;
  if (!custom || typeof custom !== "object") {
    return [];
  }
  return Object.entries(custom as Record<string, unknown>)
    .filter(([, entry]) => Boolean((entry as { enabled?: unknown } | null)?.enabled))
    .map(([instance]) => instance)
    .sort();
}

/**
 * The objects a removal would take, each with the instances that use it.
 *
 * @param adapter the adapter
 * @param full the full id of the object
 * @param recursive whether the objects below it go as well
 * @returns full id → instances, in the order the database lists them
 */
async function objectsOf(adapter: RemovalAdapter, full: string, recursive: boolean): Promise<Map<string, string[]>> {
  const list = await adapter.getObjectListAsync({ startkey: full, endkey: `${full}.香` });
  const found = new Map<string, string[]>();
  for (const row of list.rows) {
    if (row.value && (row.id === full || (recursive && row.id.startsWith(`${full}.`)))) {
      found.set(row.id, usersOf(row.value));
    }
  }
  return found;
}

/**
 * Every instance a map names, once each.
 *
 * @param instances full id → instances
 * @returns the instance names, sorted
 */
function namesOf(instances: Iterable<string[]>): string[] {
  return [...new Set([...instances].flat())].sort();
}

/**
 * The recording instances of each used datapoint — those whose instance object carries `common.getHistory: true`, every
 * one that uses it when the port reads no object of another adapter.
 *
 * @param adapter the adapter
 * @param used full id → instances that use it
 * @returns full id → recording instances, possibly none
 */
async function recordersOf(adapter: RemovalAdapter, used: Map<string, string[]>): Promise<Map<string, string[]>> {
  if (!adapter.getForeignObjectAsync) {
    return used;
  }
  const recording = new Set<string>();
  for (const instance of namesOf(used.values())) {
    const obj = (await adapter.getForeignObjectAsync(`system.adapter.${instance}`)) as
      { common?: { getHistory?: unknown } } | null | undefined;
    if (obj?.common?.getHistory === true) {
      recording.add(instance);
    }
  }
  return new Map([...used].map(([id, users]) => [id, users.filter(instance => recording.has(instance))]));
}

/**
 * Has one recorder delete the values of one datapoint.
 *
 * @param adapter the adapter
 * @param instance the recorder
 * @param id the full id
 * @returns why the values are not deleted, or undefined; `silent` when the recorder gave no answer at all
 */
async function deleteValues(
  adapter: RemovalAdapter,
  instance: string,
  id: string,
): Promise<{ reason: string; silent: boolean } | undefined> {
  let answer: { success?: unknown; error?: unknown; connected?: unknown; sqlConnected?: unknown } | null | undefined;
  try {
    answer = (await adapter.sendToAsync(instance, "deleteAll", { id }, { timeout: ANSWER_MS })) as typeof answer;
  } catch (err) {
    return { reason: errText(err), silent: true };
  }
  // sql 3.0.1 reports success without its database too
  const connected = answer?.connected !== false && answer?.sqlConnected !== false;
  if (answer?.success === true && connected) {
    return undefined;
  }
  if (typeof answer?.error === "string") {
    return { reason: answer.error, silent: false };
  }
  return { reason: connected ? "no success in the answer" : "not connected to its database", silent: false };
}

/**
 * Has every recorder delete the values of its datapoints, one message per datapoint and recorder, one after another.
 *
 * @param adapter the adapter
 * @param recorders full id → recording instances
 * @returns full id → the recorder that did not delete its values, and why
 */
async function deleteRecordedData(
  adapter: RemovalAdapter,
  recorders: Map<string, string[]>,
): Promise<Map<string, Refusal>> {
  // a recorder that does not run, or gave no answer: it gets no message
  const silent = new Map<string, string>();
  if (adapter.getForeignStateAsync) {
    for (const instance of namesOf(recorders.values())) {
      const alive = (await adapter.getForeignStateAsync(`system.adapter.${instance}.alive`)) as
        { val?: unknown } | null | undefined;
      if (alive?.val !== true) {
        silent.set(instance, "not running");
      }
    }
  }
  const refused = new Map<string, Refusal>();
  for (const [id, instances] of recorders) {
    const known = instances.find(instance => silent.has(instance));
    let refusal: Refusal | undefined;
    if (known !== undefined) {
      refusal = { instance: known, reason: String(silent.get(known)) };
    } else {
      for (const instance of instances) {
        const problem = await deleteValues(adapter, instance, id);
        if (problem) {
          if (problem.silent) {
            silent.set(instance, problem.reason);
          }
          refusal = { instance, reason: problem.reason };
          break;
        }
      }
    }
    if (refusal) {
      adapter.log.debug(`${id}: ${refusal.instance} did not delete its recorded values (${refusal.reason})`);
      refused.set(id, refusal);
    }
  }
  return refused;
}

/**
 * Writes one info line that names datapoints without the namespace, sorted — the first {@link NAMED} of them; a debug
 * line names all when there are more.
 *
 * @param adapter the adapter
 * @param lead the text before the names
 * @param ids the full ids
 * @param tail the text behind them
 */
function writeLine(adapter: RemovalAdapter, lead: string, ids: string[], tail: string): void {
  const names = ids.map(id => id.slice(adapter.namespace.length + 1)).sort();
  if (names.length <= NAMED) {
    adapter.log.info(`${lead}: ${names.join(", ")}${tail}`);
    return;
  }
  adapter.log.info(`${lead}: ${names.slice(0, NAMED).join(", ")} and ${names.length - NAMED} more${tail}`);
  adapter.log.debug(`${lead}: ${names.join(", ")}`);
}

/**
 * Writes the pass's lines and starts the next pass — called only while the pass has a datapoint to name.
 *
 * @param adapter the adapter
 * @param pass its pass
 */
function report(adapter: RemovalAdapter, pass: Pass): void {
  const { deleted, kept, refused } = pass;
  open.delete(pass);
  pass.deleted = new Map();
  pass.kept = new Map();
  pass.refused = new Map();
  pass.timer = undefined;
  const count = (n: number): string => (n === 1 ? "1 datapoint" : `${n} datapoints`);
  const check = (n: number): string => ` — please check ${n === 1 ? "it" : "them"} manually`;
  if (deleted.size > 0) {
    const entries = [...deleted.values()];
    const users = namesOf(entries.map(entry => entry.users)).join(", ");
    const recorders = namesOf(entries.map(entry => entry.recorders)).join(", ");
    const fate = adapter.config.deleteRecordedHistory === true ? "deleted" : "kept";
    writeLine(
      adapter,
      `Deleted ${count(deleted.size)} the adapter no longer provides, used by ${users}`,
      [...deleted.keys()],
      recorders ? ` — recorded values ${fate} in ${recorders}` : "",
    );
  }
  if (kept.size > 0) {
    writeLine(
      adapter,
      `Kept ${count(kept.size)} the adapter no longer provides, used by ${namesOf(kept.values()).join(", ")}`,
      [...kept.keys()],
      check(kept.size),
    );
  }
  for (const [instance, { reason, ids }] of refused) {
    writeLine(
      adapter,
      `Kept ${count(ids.length)} because ${instance} did not delete ${ids.length === 1 ? "its" : "their"} recorded ` +
        `values (${reason})`,
      ids,
      check(ids.length),
    );
  }
}

/**
 * Writes what the removals of this instance have not named yet, at once, and clears its timer — `failStart` calls it
 * before it ends the process. The pass is found by the namespace: a removal may have run on a port of the adapter.
 *
 * @param adapter the adapter
 */
export function reportRemovals(adapter: object): void {
  const { namespace } = adapter as { namespace?: unknown };
  for (const [pass, port] of [...open]) {
    if (port.namespace === namespace) {
      port.clearTimeout(pass.timer);
      report(port, pass);
    }
  }
}

/**
 * Notes what one removal did with used datapoints in the adapter's pass and moves the end of the pass behind it — with a
 * timer only while the pass has a datapoint to name (hassemu 2026-11-19: a start that failed after removing a datapoint
 * nobody recorded left the timer open, and the fleet's resource probe reported it).
 *
 * @param adapter the adapter
 * @param used full id → instances that use it, of every used datapoint the removal found
 * @param recorders full id → recording instances
 * @param held the full ids of the used datapoints that stay
 * @param refused full id → the recorder that did not delete its values
 */
function note(
  adapter: RemovalAdapter,
  used: Map<string, string[]>,
  recorders: Map<string, string[]>,
  held: Set<string>,
  refused: Map<string, Refusal>,
): void {
  const pass: Pass = passes.get(adapter) ?? {
    deleted: new Map(),
    kept: new Map(),
    refused: new Map(),
    named: new Set(),
    timer: undefined,
  };
  passes.set(adapter, pass);
  for (const [id, users] of used) {
    if (!held.has(id)) {
      pass.deleted.set(id, { users, recorders: recorders.get(id) as string[] });
    } else if (!pass.named.has(id)) {
      pass.named.add(id);
      const refusal = refused.get(id);
      if (refusal) {
        const { instance, reason } = refusal;
        const line = pass.refused.get(instance) ?? { reason, ids: [] };
        line.ids.push(id);
        pass.refused.set(instance, line);
      } else {
        pass.kept.set(id, users);
      }
    }
  }
  adapter.clearTimeout(pass.timer);
  pass.timer = undefined;
  if (pass.deleted.size + pass.kept.size + pass.refused.size > 0) {
    open.set(pass, adapter);
    pass.timer = adapter.setTimeout(() => report(adapter, pass), REPORT_MS);
    if (pass.timer === undefined) {
      report(adapter, pass);
    }
  }
}

/**
 * Removes an own object that the adapter no longer provides, the way the user's two deletion options say: a datapoint
 * another adapter uses goes only while `deleteRecordedStates` is on, and with `deleteRecordedHistory` on only after every
 * recording instance deleted its values; a datapoint that stays keeps every object above it.
 *
 * @param adapter the adapter
 * @param id relative or full id
 * @param options `recursive`: whether the children go as well
 * @returns what it deleted and what it left
 */
export async function removeObject(
  adapter: RemovalAdapter,
  id: string,
  options: RemovalOptions = { recursive: false },
): Promise<Removal> {
  const ns = `${adapter.namespace}.`;
  const full = id.startsWith(ns) ? id : `${ns}${id}`;
  const found = await objectsOf(adapter, full, options.recursive);
  const used = new Map([...found].filter(([, users]) => users.length > 0));
  let recorders = new Map<string, string[]>();
  let refused = new Map<string, Refusal>();
  let held = new Set<string>();
  if (adapter.config.deleteRecordedStates === false) {
    held = new Set(used.keys());
  } else {
    recorders = await recordersOf(adapter, used);
    if (adapter.config.deleteRecordedHistory === true) {
      refused = await deleteRecordedData(adapter, recorders);
      held = new Set(refused.keys());
    }
  }
  const kept = new Set<string>();
  for (const stays of held) {
    // the object itself and every one between it and the removed root
    const below = stays.slice(full.length + 1).split(".");
    below.forEach((_, depth) => kept.add([full, ...below.slice(0, depth)].join(".")));
    kept.add(stays);
  }
  const removed = [...found.keys()].filter(other => !kept.has(other));
  if (kept.size === 0 && removed.length > 0) {
    await adapter.delObjectAsync(id, options);
  } else {
    // deepest first: a channel goes after its states
    for (const other of [...removed].sort((a, b) => b.split(".").length - a.split(".").length)) {
      await adapter.delObjectAsync(other);
    }
  }
  note(adapter, used, recorders, held, refused);
  const reasons = new Map<string, KeptReason>();
  for (const [stays, users] of used) {
    if (held.has(stays)) {
      const refusal = refused.get(stays);
      reasons.set(stays, refusal ? { users, refusal } : { users });
    }
  }
  return {
    removed,
    kept: [...found.keys()].filter(other => kept.has(other)),
    ...(reasons.size > 0 ? { reasons } : {}),
  };
}
