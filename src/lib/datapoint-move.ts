/**
 * Moves datapoints to a new id — one state, or a device tree with everything below it — and carries along what the
 * user attached to them, in the one order an interruption cannot break.
 *
 * ioBroker has no rename for objects (`rename` in `@iobroker/types` 7.2.5 is a file call): an object that should live
 * under another id is written there and the old one deleted. Carried here:
 *
 * - every object with its whole `common` — the recording settings in `common.custom` included — and its `native`;
 *   the ids it names in `common.statusStates` follow the move;
 * - the series of a recording: an enabled recording without an alias id of its own gets the OLD id as `aliasId`, so
 *   influxdb, history and sql store and query it under the id it has always had (a recording that already carries an
 *   alias id keeps it);
 * - every value with its `ack`, `ts`, `lc` and `q`, so nothing reads as changed;
 * - the rooms, functions and aliases of the user, through the fleet master `enum-carry.ts` (`moveAllWithEnums`): read
 *   once before the delete, written once after it.
 *
 * The order: (1) the journal `native.movingTo` on the old root (the fleet's move journal, round 72), (2) every object
 * under its new id, parents first, (3) every value, (4) the delete of the old ids — the deepest first, the root last, so
 * the journal goes last. A move that stops anywhere before (a failed write, the instance ends) leaves the old root with
 * its journal; `resumeMoves` on the next start finds it and runs the move again from the old objects, which are all
 * still there. A recursive delete would remove the root first and the journal with it (`enum-carry.ts`, its head).
 *
 * Round 189 (R189-32, own finding oa05bb015073; krobi 2026-11-20 23:08 "directly uniform move code … fleet standard";
 * krobi 2026-09-02: the recording goes on with the moved datapoint): measured 2026-11-24, the adapters that move a
 * datapoint each built the move by themselves — some set the series, some did not; some carried the value, one wrote a
 * new one with the old `lc`, one none; one held the recording of a successor only in memory and deleted its predecessor
 * at once.
 *
 * Fleet master: `Entwicklung/.consistency-master/src/lib/datapoint-move.ts`. Every adapter that moves a datapoint
 * carries this file, its test and `enum-carry.ts` byte for byte — the release run (consistency level 1) reports any
 * difference, and `audit_datapoint_move_master` makes a move beside it red. Change the master, then copy; never the
 * copy. The file imports nothing adapter-specific: the caller hands in its own error-text helper.
 */

import { moveAllWithEnums, type EnumCarryAdapter } from "./enum-carry";

/** The object and state store surface a move needs — the adapter itself (`this`). */
export interface DatapointMoveAdapter extends EnumCarryAdapter {
  /** e.g. "demo.0" — where `resumeMoves` looks for a journal. */
  readonly namespace: string;
  /** Reads the objects between two ids. */
  getObjectListAsync(params: {
    startkey: string;
    endkey: string;
  }): Promise<{ rows: Array<{ id: string; value: unknown }> }>;
  /** Merges a part into an object — the journal. */
  extendForeignObjectAsync(id: string, part: { native: { movingTo: string } }): Promise<unknown>;
  /** Reads one own value — js-controller's `fixId` leaves a full own id as it is. */
  getStateAsync(id: string): Promise<unknown>;
  /** Writes one own value with the fields it carries; js-controller 7.2.5 keeps the `ts` and `lc` it is given. */
  setState(id: string, state: MovedValue): Promise<unknown>;
  /** Deletes one object. */
  delForeignObjectAsync(id: string): Promise<unknown>;
}

/** A value as the move writes it under the new id. */
export interface MovedValue {
  /** The value. */
  val: unknown;
  /** Whether it was confirmed. */
  ack: boolean;
  /** When it was written. */
  ts?: number;
  /** When it last changed. */
  lc?: number;
  /** Its quality. */
  q: number;
}

/** What one move carried over. */
export interface MoveReport {
  /** Objects written under their new id. */
  objects: number;
  /** Values written under their new id. */
  values: number;
  /** Recordings that keep their series under the old id (`aliasId`). */
  series: number;
  /** Room and function entries that now list a new id. */
  enums: number;
}

/** The highest character a key range of the object store ends with. */
const RANGE_END = "香";

/** The fields of an object the store sets itself on every write. */
const STORE_FIELDS = ["_id", "ts", "from", "user"];

type Obj = Record<string, unknown> & { common?: Record<string, unknown>; native?: Record<string, unknown> };

/**
 * The id an object has after the move, or undefined when it is not part of what moves.
 *
 * @param id a full object id
 * @param from the old full id (a state, or a root)
 * @param to the new full id
 * @returns the moved id
 */
export function movedId(id: string, from: string, to: string): string | undefined {
  if (id === from) {
    return to;
  }
  return id.startsWith(`${from}.`) ? `${to}${id.slice(from.length)}` : undefined;
}

/**
 * Gives every enabled recording without an alias id of its own the id it recorded under so far — the series goes on.
 * A recording that is switched off or already carries an alias id stays as it is.
 *
 * @param custom the object's `common.custom` (changed in place)
 * @param oldId the full id the recording ran under
 * @returns how many recordings now keep their series under the old id
 */
export function keepSeriesUnder(custom: unknown, oldId: string): number {
  if (!custom || typeof custom !== "object") {
    return 0;
  }
  let kept = 0;
  for (const settings of Object.values(custom as Record<string, unknown>)) {
    if (settings && typeof settings === "object") {
      const entry = settings as { enabled?: unknown; aliasId?: unknown };
      if (entry.enabled && (typeof entry.aliasId !== "string" || entry.aliasId === "")) {
        entry.aliasId = oldId;
        kept++;
      }
    }
  }
  return kept;
}

/**
 * A copy of one object as it is written under its new id: every field it carries except the ones the store sets
 * itself, the journal (it belongs to the old root only) left out, the ids of `common.statusStates` moved along and the
 * series of its recordings kept under the old id.
 *
 * @param id the object's old full id
 * @param obj the object as read
 * @param from the old full id of the move
 * @param to the new full id of the move
 * @returns the object to write, and how many recordings keep their series
 */
export function movedObject(
  id: string,
  obj: Record<string, unknown>,
  from: string,
  to: string,
): { object: Record<string, unknown>; series: number } {
  const copy = JSON.parse(JSON.stringify(obj)) as Obj;
  for (const key of STORE_FIELDS) {
    delete copy[key];
  }
  copy.native = copy.native ?? {};
  delete copy.native.movingTo;
  const status = copy.common?.statusStates as Record<string, unknown> | undefined;
  if (status && typeof status === "object") {
    for (const key of Object.keys(status)) {
      const target = status[key];
      if (typeof target === "string") {
        status[key] = movedId(target, from, to) ?? target;
      }
    }
  }
  const series = keepSeriesUnder(copy.common?.custom, id);
  return { object: copy, series };
}

/**
 * Every object that moves, the root first when it exists, then the rest the shallowest first — a parent always before
 * its children, which carry its id and more.
 *
 * @param adapter the adapter
 * @param from the old full id
 * @returns the objects by old id
 */
async function objectsOf(adapter: DatapointMoveAdapter, from: string): Promise<Array<[string, Obj]>> {
  const root = (await adapter.getForeignObjectAsync(from)) as Obj | null | undefined;
  const list = await adapter.getObjectListAsync({ startkey: `${from}.`, endkey: `${from}.${RANGE_END}` });
  const below = list.rows
    .filter(row => row.value && typeof row.value === "object")
    .map(row => [row.id, row.value as Obj] as [string, Obj])
    .sort(([a], [b]) => a.split(".").length - b.split(".").length);
  return root ? [[from, root], ...below] : below;
}

/**
 * Moves `from` — one state, or a root with everything below it — to `to`: journal, objects, values, then the delete
 * with the rooms, functions and aliases carried. A failed read or write of an object or a value throws: the old ids
 * are all still there, the journal on the old root says where they go, and `resumeMoves` completes the move on the
 * next start.
 *
 * @param adapter the adapter (object and state I/O, log)
 * @param from the old full id
 * @param to the new full id
 * @param describeError the adapter's error-text helper (one per repository)
 * @param remove the caller's delete of the old ids, given the deepest first and the root last — e.g. a store that
 *   forgets them as well (`KnownObjects.deleteMoved`); without it each id is deleted with `delForeignObjectAsync`
 * @returns what was carried over — all zero when nothing lives under `from`
 */
export async function moveDatapoints(
  adapter: DatapointMoveAdapter,
  from: string,
  to: string,
  describeError: (err: unknown) => string,
  remove?: (ids: readonly string[]) => Promise<unknown>,
): Promise<MoveReport> {
  const report: MoveReport = { objects: 0, values: 0, series: 0, enums: 0 };
  const objects = await objectsOf(adapter, from);
  if (objects.length === 0) {
    return report;
  }
  if (objects[0][0] === from && objects[0][1].native?.movingTo !== to) {
    await adapter.extendForeignObjectAsync(from, { native: { movingTo: to } });
  }
  for (const [id, obj] of objects) {
    const { object, series } = movedObject(id, obj, from, to);
    await adapter.setForeignObject(movedId(id, from, to) as string, object);
    report.objects++;
    report.series += series;
  }
  for (const [id, obj] of objects) {
    if (obj.type !== "state") {
      continue;
    }
    const state = (await adapter.getStateAsync(id)) as Partial<MovedValue> | null | undefined;
    if (!state) {
      continue;
    }
    await adapter.setState(movedId(id, from, to) as string, {
      val: state.val ?? null,
      ack: state.ack === true,
      ts: state.ts,
      lc: state.lc,
      q: typeof state.q === "number" ? state.q : 0,
    });
    report.values++;
  }
  // the deepest first — the root, shallower than every id below it, last
  const ids = objects.map(([id]) => id).sort((a, b) => b.split(".").length - a.split(".").length);
  const carried = await moveAllWithEnums(
    adapter,
    id => {
      const moved = movedId(id, from, to);
      return moved === undefined ? [] : [moved];
    },
    async () => {
      if (remove) {
        await remove(ids);
        return;
      }
      for (const id of ids) {
        await adapter.delForeignObjectAsync(id);
      }
    },
    describeError,
  );
  report.enums = carried.reduce((n, c) => n + c.newIds.length, 0);
  return report;
}

/**
 * Completes every move an earlier start left unfinished: each object of the instance whose `native.movingTo` names a
 * new id is moved there again from its old objects. Call it in the start, before the adapter reads its tree. A move
 * that fails again stays journaled for the next start and is named in a warning.
 *
 * @param adapter the adapter (object and state I/O, log)
 * @param describeError the adapter's error-text helper (one per repository)
 * @param remove the caller's delete of the old ids (see `moveDatapoints`)
 * @returns what each completed move carried over, by its old id
 */
export async function resumeMoves(
  adapter: DatapointMoveAdapter,
  describeError: (err: unknown) => string,
  remove?: (ids: readonly string[]) => Promise<unknown>,
): Promise<Map<string, MoveReport>> {
  const done = new Map<string, MoveReport>();
  const list = await adapter.getObjectListAsync({
    startkey: `${adapter.namespace}.`,
    endkey: `${adapter.namespace}.${RANGE_END}`,
  });
  const journals = list.rows
    .map(row => [row.id, (row.value as Obj | null | undefined)?.native?.movingTo] as [string, unknown])
    .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "");
  for (const [from, to] of journals) {
    try {
      done.set(from, await moveDatapoints(adapter, from, to, describeError, remove));
    } catch (err) {
      adapter.log.warn(`The move of ${from} to ${to} could not be completed: ${describeError(err)}`);
    }
  }
  return done;
}
