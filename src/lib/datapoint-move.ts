/**
 * Moves datapoints to a new id — one state, or a device tree with everything below it, one or a list of them — and
 * carries along what the user attached to them. An interruption at any point loses nothing: the next start completes it.
 *
 * ioBroker has no rename for objects (`rename` in `@iobroker/types` 7.2.5 is a file call): an object that should live
 * under another id is written there and the old one deleted. Carried here:
 *
 * - every object with its whole `common` — the recording settings in `common.custom` included — and its `native`;
 *   the ids it names in `common.statusStates` follow the move;
 * - the series of a recording: an enabled recording without an alias id of its own gets the OLD id as `aliasId`, so
 *   influxdb, history and sql store and query it under the id it has always had (a recording that already carries an
 *   alias id keeps it);
 * - every value with its `ack`, `ts`, `lc` and `q`, so nothing reads as changed — and as the FIRST value under the new
 *   id: js-controller 7.2.5 writes `common.def` as a value of its own when an object is set and no value exists
 *   (`_setObjectWithDefaultValue`, adapter.ts 3646–3655), so a state with a default and a value to carry is written
 *   without the default first, then its value, then whole (round 204, finding 29175bb17489) — the default waits in
 *   `native.movedDef`, so a fill that is taken up again completes the object instead of keeping it without its default.
 *   A move that is taken up again leaves a newer value under the new id alone;
 * - the rooms, functions and aliases of the user, through the fleet master `enum-carry.ts`: read before the delete,
 *   written after it.
 *
 * The order: (1) the journal `native.movingTo` on the old root (the fleet's move journal, round 72), with
 * `native.movingFill`: whether the move only fills an existing target; an old id without an object of its own gets a folder
 * for it, (2) every object under its new id, parents first, each state with its value; the new root carries
 * `native.movedCarry` from its first write on — the old id —, an object whose recording runs under an alias id the mark
 * `native.movedFrom`, (3) `movedCarry` once more: which room, function and alias gets which new id, and `copied`, (4) the
 * delete of the old ids — the deepest first, the root last, so the journal goes last, (5) the rooms, functions and
 * aliases, (6) every marked object once more, without its mark: influxdb, history and sql hold a recording under its
 * alias id and drop that entry with the old id, so only a write after the delete switches the recording on again (round
 * 204, finding 61bf9736ab96), (7) the new root without `movedCarry`, and one info line `Moved <old> → <new>`.
 *
 * So `movedCarry` stands on the new root from the first write to the last one: it alone says that what lives there is
 * the beginning of this move — the journal does not, for a move can stop before it wrote anything there. `resumeMoves` on
 * the next start finds whatever a stop or a failed write left: while the old root stands the move runs again from the
 * old objects, with the rooms of `movedCarry`, since js-controller takes a deleted id out of every enum
 * (`removeIdFromAllEnums`), and keeps what is there once it is `copied`; once the old root is gone it goes on at (5). A
 * room or an alias that cannot be written keeps `movedCarry` until a later start wrote it (round 204, finding
 * d3a159c959b7). A recursive delete would remove the root first and the journal with it (`enum-carry.ts`, its head).
 *
 * A journal without `movingFill` was written by an earlier version of the adapter with a move of its own (dl-manager
 * 0.3.0 to 0.5.0, yamaha 3.0.0 to 3.4.0): it named only a free target and left no note there, so what stands there is the
 * beginning of that move. It is completed: what stands there is kept, what is missing is added, the newer value wins. The
 * journal stays as it is until the delete, so every start reads it the same way.
 *
 * A list of moves may swap ids. A move waits until its target has moved away itself, and a tree until a part of it with a
 * move of its own has left; in a ring the first one steps aside under an id outside every tree of the list, which carries
 * the final target as its journal and the first id as `native.movingFrom`, so no line ever names the place in between. A
 * tree that takes one of its own old ids steps aside the same way. Every old root gets its journal before the first one
 * moves; while they are being written the first carries the whole list (`native.movingAll`), so a start after a stop
 * there still knows all of it.
 *
 * A move never writes over another object: where one lives at the target or below it, nothing is written, a warning names
 * both and the result is {@link BlockedMove} — unless `fill` is set, `movedCarry` there names this move (its own
 * beginning), or that object moves away in the same list. A move waits the same way while a `movedCarry` still names
 * its target as an old id: carried later, the user's alias of the first device would point at the second. A move that
 * began under one target is completed before it takes another.
 *
 * Every id a move reads or writes lies under the adapter's own namespace: a move outside it throws before it writes,
 * and a journal without the namespace (an older adapter wrote it relative) is read under the namespace (round 204,
 * finding o583354bb280).
 *
 * Two kinds besides the plain move (round 204, finding ocf106ae25a8): `fill` keeps what already lives under the target
 * and adds only what it lacks — an object only where none exists, a setting of `common.custom` only where the target has
 * none for that instance, a value only where the target has none or js-controller put the default there — for a target the
 * adapter has made itself already; `replaceDatapoints` replaces old ids by one or more new ones the adapter made itself
 * and hands them only the rooms, functions and aliases — no object, value or recording, since a datapoint replaced by
 * new ones hands nothing else over (krobi 2026-09-29); the old ones do not live on, so they go through the user's two
 * deletion options (`object-removal.ts`, round 185) like every other removal.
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
 * copy. The file imports nothing adapter-specific: the caller hands in its own error-text helper, and the adapter itself
 * (`this`) is the port (round 204, finding 76c1e0c53a55: the port took no real adapter).
 */

import { readCarry, writeCarry, type EnumCarryAdapter, type PendingCarry } from "./enum-carry";
import { removeObject, type RemovalAdapter } from "./object-removal";

/** The object and state store surface a move needs — the adapter itself (`this`). */
export interface DatapointMoveAdapter extends EnumCarryAdapter {
  /** e.g. "demo.0" — the one tree a move reads and writes, and where `resumeMoves` looks for a journal. */
  readonly namespace: string;
  /** Adapter log — a port written before round 204 has no `info`: it gets no line for a finished move. */
  log: { warn: (msg: string) => void; info?: (msg: string) => void };
  /** Reads the objects between two ids. */
  getObjectListAsync(params: {
    startkey: string;
    endkey: string;
  }): Promise<{ rows: Array<{ id: string; value: unknown }> }>;
  /** Merges a part into an object — the journal. */
  extendForeignObjectAsync(id: string, part: { native: Record<string, unknown> }): Promise<unknown>;
  /** Reads the values of a list of full ids in one call; an id without a value is `null` or missing. */
  getForeignStatesAsync?(ids: string[]): Promise<Record<string, unknown>>;
  /** Reads one own value by its full id — asked only by a port written before round 204, which has no bulk read. */
  getStateAsync?(id: string): Promise<unknown>;
  /** Writes one own value with the fields it carries; js-controller 7.2.5 keeps the `ts` and `lc` it is given. */
  setState(id: string, state: ioBroker.SettableState): Promise<unknown>;
  /** Deletes one object. */
  delForeignObjectAsync(id: string): Promise<unknown>;
}

/** A value as the move writes it under the new id. */
export type MovedValue = ioBroker.SettableState;

/** The caller's delete of the old ids, given the deepest first and the root last. */
export type MoveRemove = (ids: readonly string[]) => Promise<unknown>;

/** The caller's write of one object under its new full id. */
export type MoveWrite = (id: string, obj: ioBroker.SettableObject) => Promise<unknown>;

/** The adapter's error-text helper (one per repository). */
export type DescribeError = (err: unknown) => string;

/** One move of a list: a state, or a root with everything below it. */
export interface DatapointMove {
  /** The old full id. */
  from: string;
  /** The new full id. */
  to: string;
}

/** How a move writes and deletes — every field optional. */
export interface MoveOptions {
  /**
   * The caller's delete of the old ids — e.g. a store that forgets them as well (`KnownObjects.deleteMoved`); without
   * it each id is deleted with `delForeignObjectAsync`.
   */
  remove?: MoveRemove;
  /**
   * The caller's write of an object — e.g. a store that knows it afterwards (`KnownObjects.replace`), so the next
   * start does not write it again unchanged (round 204, finding c78dae3ad6a2); without it `setForeignObject`.
   */
  write?: MoveWrite;
  /** Keep what lives under the target and add what it lacks: objects, the user's settings, values. */
  fill?: boolean;
}

/**
 * The options of a move. A bare function is the caller's delete — the form every caller used before round 204; a spread
 * would drop it without a word.
 *
 * @param how the options, or the delete alone
 * @returns the options
 */
function moveOptions(how: MoveOptions | MoveRemove): MoveOptions {
  return typeof how === "function" ? { remove: how } : how;
}

/** What one move carried over. */
export interface MoveReport {
  /** Objects written under their new id — of a move an earlier version began, all that stand there with it. */
  objects: number;
  /** Values written under their new id. */
  values: number;
  /** Recordings that keep their series under the old id (`aliasId`). */
  series: number;
  /** Room and function entries that now list a new id. */
  enums: number;
  /** Never set on a move that ran. */
  blocked?: false;
  /** Never set on a move that ran. */
  open?: false;
}

/**
 * Nothing moved because the target is taken or not free yet: the device still lives under its old id. The adapter goes
 * on writing there, never into the object at the target, and never takes the old tree for a leftover.
 */
export interface BlockedMove {
  /** Tells it from a {@link MoveReport}: a caller has to ask before it reads what was carried over. */
  blocked: true;
}

/** What became of one move. */
export type MoveResult = MoveReport | BlockedMove;

/**
 * A move {@link resumeMoves} could not complete: parts of the device can stand under several ids at once, and only the
 * next start puts them together. Under none of `ids` the adapter makes a device, moves one or deletes one in this run.
 */
export interface OpenMove {
  /** Tells it from a {@link MoveReport}: a caller has to ask before it reads what was carried over. */
  open: true;
  /**
   * Whether the device still lives under its old id, `ids[0]`: the adapter goes on writing there and makes again what is
   * missing below it. Otherwise it is on its way, and the adapter writes nothing for it in this run.
   */
  atOldId: boolean;
  /** Every root the device can stand under, as full ids: its old id, where it is now, the place in between, its target. */
  ids: readonly string[];
}

/** What became of a move an earlier start left unfinished. */
export type ResumedMove = MoveReport | OpenMove;

/** The highest character a key range of the object store ends with. */
const RANGE_END = "香";

/** The fields of an object the store sets itself on every write. */
const STORE_FIELDS = ["_id", "ts", "from", "user"];

/** The marks of a move in `native` — they belong to the object that carries them, never to its copy. */
const MOVE_MARKS = ["movingTo", "movingFill", "movingFrom", "movingAll", "movedFrom", "movedCarry", "movedDef"];

/** The quality js-controller gives a `common.def` it writes as a value (`STATE_QUALITY.SUBSTITUTE_INITIAL_VALUE`). */
const DEFAULT_QUALITY = 0x20;

/** What the first one steps aside under in a ring of moves. */
const ASIDE = "_moving";

type Obj = Record<string, unknown> & { common?: Record<string, unknown>; native?: Record<string, unknown> };

/** An object as it is written — always with a `native`. */
type Writable = Obj & { native: Record<string, unknown> };

/** Whose note `native.movedCarry` is, and how far it is. */
interface CarryNote {
  /** The old full id. */
  from: string;
  /** The id the log names, when `from` is only a place in between. */
  origin?: string;
  /** Every object and value stands under the new id: from here on what stands there is kept. */
  copied?: true;
  /** The old datapoints were replaced, not moved: no line names them. */
  replaced?: true;
}

/** The mark `native.movedCarry` on a new root: what of an old one the user's rooms, functions and aliases still name. */
interface MovedCarry extends CarryNote, PendingCarry {}

/** A move on its way through a list. */
interface Step {
  /** Where the tree lives now. */
  from: string;
  /** Where it goes. */
  to: string;
  /** Whether it only fills what the target lacks. */
  fill: boolean;
  /** The id it had before the list — what the log and the report name. */
  origin: string;
  /** The place it steps aside to first. */
  aside?: string;
  /** Whether an earlier version of the adapter began it — {@link journaledEarlier}. */
  earlier?: boolean;
  /** Recordings a step aside has already given their series. */
  series: number;
}

/** How one move of a list ended. */
type Outcome = { report: MoveResult; error?: undefined } | { report?: undefined; error: unknown };

/** The `native` of every object of the adapter as read, by full id. */
type Natives = Map<string, Record<string, unknown> | undefined>;

/** The old ids that are not free: full id → the object whose `movedCarry` still names it, or null while its tree stands. */
type Held = Map<string, string | null>;

/** What every step of a move needs. */
interface Mover {
  adapter: DatapointMoveAdapter;
  describeError: DescribeError;
  remove: MoveRemove;
  write: MoveWrite;
}

/**
 * The tools of a move: the caller's write and delete, or the adapter's own.
 *
 * @param adapter the adapter
 * @param describeError the adapter's error-text helper
 * @param options the options of the move
 * @returns the tools
 */
function moverOf(adapter: DatapointMoveAdapter, describeError: DescribeError, options: MoveOptions): Mover {
  return {
    adapter,
    describeError,
    remove:
      options.remove ??
      (async ids => {
        for (const id of ids) {
          await adapter.delForeignObjectAsync(id);
        }
      }),
    write: options.write ?? ((id, obj) => adapter.setForeignObject(id, obj)),
  };
}

/**
 * The report of a move that carried nothing over.
 *
 * @returns a new report, all zero
 */
function emptyReport(): MoveReport {
  return { objects: 0, values: 0, series: 0, enums: 0 };
}

/**
 * A copy of an object as it is written: every field it carries except the ones the store sets itself.
 *
 * @param obj the object as read
 * @returns the copy
 */
function writable(obj: Record<string, unknown>): Writable {
  const copy = JSON.parse(JSON.stringify(obj)) as Obj;
  for (const key of STORE_FIELDS) {
    delete copy[key];
  }
  return { ...copy, native: copy.native ?? {} };
}

/**
 * Whether an enabled recording of the object runs under an alias id — the entry a recorder drops with the old id.
 *
 * @param obj the object
 * @returns true when at least one does
 */
function recordsUnderAlias(obj: Obj): boolean {
  return Object.values((obj.common?.custom ?? {}) as Record<string, unknown>).some(settings => {
    const entry = settings as { enabled?: unknown; aliasId?: unknown } | null;
    return Boolean(entry?.enabled) && typeof entry?.aliasId === "string" && entry.aliasId !== "";
  });
}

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
 * Whether an id is a root or lies below it.
 *
 * @param id the full id
 * @param root the full id of the root
 * @returns true for both
 */
function within(id: string, root: string): boolean {
  return movedId(id, root, root) !== undefined;
}

/**
 * The new id of an object of the old tree — none for what lives under a target inside the old tree: it stays.
 *
 * @param id a full id
 * @param from the old full id of the move
 * @param to the new full id of the move
 * @returns the new full id, or undefined when the id is no part of what moves
 */
function successorOf(id: string, from: string, to: string): string | undefined {
  return within(to, from) && within(id, to) ? undefined : movedId(id, from, to);
}

/**
 * Whether two trees share an id.
 *
 * @param a the full id of a root
 * @param b the full id of another
 * @returns true when one lies within the other
 */
function overlap(a: string, b: string): boolean {
  return within(a, b) || within(b, a);
}

/**
 * The full id a journal names: a full own id as it is, an id without the namespace (an older adapter wrote it
 * relative) under the namespace.
 *
 * @param namespace the adapter's namespace
 * @param target the journal's `native.movingTo`
 * @returns the full target id
 */
export function journalTarget(namespace: string, target: string): string {
  return target.startsWith(`${namespace}.`) ? target : `${namespace}.${target}`;
}

/**
 * The full target the journal of an object names.
 *
 * @param namespace the adapter's namespace
 * @param native the object's `native`
 * @returns the full id, or undefined without a journal
 */
function journalOf(namespace: string, native: Record<string, unknown> | undefined): string | undefined {
  const target = native?.movingTo;
  return typeof target === "string" && target !== "" ? journalTarget(namespace, target) : undefined;
}

/**
 * The mark `native.movedCarry` of an object.
 *
 * @param obj the object as read
 * @returns the mark, or undefined without one
 */
function carryOf(obj: Obj | undefined): MovedCarry | undefined {
  const carry = obj?.native?.movedCarry as MovedCarry | null | undefined;
  return typeof carry?.from === "string" ? carry : undefined;
}

/**
 * Whether an earlier version of the adapter journaled this move with code of its own: its journal goes to this target
 * and lacks `native.movingFill`, which every journal of this file carries. A target that has a journal itself is another
 * device all the same.
 *
 * @param namespace the adapter's namespace
 * @param move the move
 * @param native the `native` of its old root
 * @param there the `native` of the object at its target
 * @returns true when what stands at the target is the beginning of this move
 */
function journaledEarlier(
  namespace: string,
  move: DatapointMove,
  native: Record<string, unknown> | undefined,
  there: Record<string, unknown> | undefined,
): boolean {
  return (
    journalOf(namespace, native) === move.to &&
    native?.movingFill === undefined &&
    journalOf(namespace, there) === undefined
  );
}

/**
 * Throws when an id lies outside the adapter's own tree — a move never reads or writes there.
 *
 * @param namespace the adapter's namespace
 * @param ids the full ids of the move
 */
function ownIds(namespace: string, ids: readonly string[]): void {
  for (const id of ids) {
    if (!id.startsWith(`${namespace}.`) || id.length === namespace.length + 1) {
      throw new Error(`${id} is no datapoint of ${namespace}`);
    }
  }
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
 * itself and the marks of a move, the ids of `common.statusStates` moved along and the series of its recordings kept
 * under the old id.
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
  const copy = writable(obj);
  for (const mark of MOVE_MARKS) {
    delete copy.native[mark];
  }
  const status = copy.common?.statusStates as Record<string, unknown> | undefined;
  if (status && typeof status === "object") {
    for (const key of Object.keys(status)) {
      const target = status[key];
      if (typeof target === "string") {
        status[key] = successorOf(target, from, to) ?? target;
      }
    }
  }
  const series = keepSeriesUnder(copy.common?.custom, id);
  return { object: copy, series };
}

/**
 * The value as it is written under the new id — its fields as read, a missing value as `null`.
 *
 * @param state the old value as read
 * @returns the value to write
 */
export function movedValue(state: Partial<ioBroker.State>): MovedValue {
  const value: MovedValue = { val: state.val ?? null, ack: state.ack === true, q: state.q ?? 0 };
  if (typeof state.ts === "number") {
    value.ts = state.ts;
  }
  if (typeof state.lc === "number") {
    value.lc = state.lc;
  }
  return value;
}

/** Values as read, by full id. */
type StoredValues = Record<string, Partial<ioBroker.State> | null | undefined>;

/**
 * Whether the value under the new id gives way to the old one: an empty one and a default of js-controller always do, any
 * other keeps its place in a fill and gives way to a newer one in a move that is taken up again.
 *
 * @param there the value under the new id
 * @param value the old value
 * @param fill whether the move only fills the target
 * @returns true when the old value is to be written
 */
function givesWay(
  there: Partial<ioBroker.State> | null | undefined,
  value: Partial<ioBroker.State>,
  fill: boolean,
): boolean {
  if ((there?.val ?? null) === null || there?.q === DEFAULT_QUALITY) {
    return true;
  }
  return !fill && (value.ts ?? 0) > (there?.ts ?? 0);
}

/**
 * Gives a kept object the settings of the user it has none of — the recording of the old datapoint above all.
 *
 * @param kept the object under the new id (changed in place)
 * @param moved the old one as it would be written
 * @param oldId the old full id
 * @returns whether anything was added, and how many recordings among it keep their series
 */
function addSettings(kept: Writable, moved: Obj, oldId: string): { added: boolean; series: number } {
  const own = (kept.common?.custom ?? {}) as Record<string, unknown>;
  const lacking = Object.entries((moved.common?.custom ?? {}) as Record<string, unknown>).filter(
    ([instance]) => (own[instance] ?? null) === null,
  );
  if (lacking.length > 0) {
    kept.common = { ...kept.common, custom: { ...own, ...Object.fromEntries(lacking) } };
  }
  const series = lacking.filter(([, settings]) => (settings as { aliasId?: unknown } | null)?.aliasId === oldId).length;
  return { added: lacking.length > 0, series };
}

/**
 * The values of a list of ids — in one call, or one by one where the port has no bulk read. A port that reads no value
 * at all throws: a move without the old values would lose them.
 *
 * @param adapter the adapter
 * @param ids the full ids
 * @returns the values by id
 */
async function valuesOf(adapter: DatapointMoveAdapter, ids: string[]): Promise<StoredValues> {
  if (adapter.getForeignStatesAsync) {
    return (await adapter.getForeignStatesAsync(ids)) as StoredValues;
  }
  if (!adapter.getStateAsync) {
    throw new Error("the adapter hands the move no way to read a value");
  }
  const values: StoredValues = {};
  for (const id of ids) {
    values[id] = (await adapter.getStateAsync(id)) as StoredValues[string];
  }
  return values;
}

/**
 * One object as it stands now.
 *
 * @param adapter the adapter
 * @param id the full id
 * @returns the object, or undefined when there is none
 */
async function objectAt(adapter: DatapointMoveAdapter, id: string): Promise<Obj | undefined> {
  return ((await adapter.getForeignObjectAsync(id)) as Obj | null | undefined) ?? undefined;
}

/**
 * Every object under an id, the root first when it exists, then the rest the shallowest first — a parent always before
 * its children, which carry its id and more.
 *
 * @param adapter the adapter
 * @param from the full id
 * @returns the objects by id
 */
async function objectsOf(adapter: DatapointMoveAdapter, from: string): Promise<Array<[string, Obj]>> {
  const root = await objectAt(adapter, from);
  const list = await adapter.getObjectListAsync({ startkey: `${from}.`, endkey: `${from}.${RANGE_END}` });
  const below = list.rows
    .filter(row => row.value && typeof row.value === "object")
    .map(row => [row.id, row.value as Obj] as [string, Obj])
    .sort(([a], [b]) => a.split(".").length - b.split(".").length);
  return root ? [[from, root], ...below] : below;
}

/**
 * Writes an object once more without its mark `native.movedFrom` — after the delete of the old ids, so the recorder
 * takes its recording up again — and, where a carry was made, with what is left of it. An object that would not change
 * needs no write.
 *
 * @param mover the tools of the move
 * @param id the new full id
 * @param obj the object as it stands there
 * @param carry what is left of its carry, null when all of it is written; without it `native.movedCarry` stays
 */
async function settle(mover: Mover, id: string, obj: Obj, carry?: MovedCarry | null): Promise<void> {
  const object = writable(obj);
  const before = JSON.stringify(object.native);
  delete object.native.movedFrom;
  if (carry) {
    object.native.movedCarry = carry;
  } else if (carry === null) {
    delete object.native.movedCarry;
  }
  if (JSON.stringify(object.native) !== before) {
    await mover.write(id, object as ioBroker.SettableObject);
  }
}

/**
 * Whether the move of a note is still on its way: its old root stands and its journal goes on to the object, or both go
 * on to the same target — then the object is a place in between. Such a note is not to be finished by anything else.
 *
 * @param adapter the adapter
 * @param id the full id of the object that carries the note
 * @param native its `native`
 * @param from the old full id the note names
 * @returns true while the old root still moves
 */
async function movesOn(
  adapter: DatapointMoveAdapter,
  id: string,
  native: Record<string, unknown> | undefined,
  from: string,
): Promise<boolean> {
  const target = journalOf(adapter.namespace, (await objectAt(adapter, from))?.native);
  return target !== undefined && (target === id || target === journalOf(adapter.namespace, native));
}

/**
 * The last part of a move, once the old ids are gone: writes the rooms, functions and aliases the note names, switches
 * every recording below on again, then takes the note out and names the move in one line. What cannot be written stays in
 * the note, with a warning, for a later start.
 *
 * @param mover the tools of the move
 * @param id the full id of the object that carries the note
 * @returns the room and function entries that now list a new id, whether something is left, and the old id of a move that
 * is complete with it
 */
async function finish(mover: Mover, id: string): Promise<{ enums: number; open: boolean; moved?: string }> {
  const { adapter } = mover;
  const native = (await objectAt(adapter, id))?.native;
  const carry = carryOf({ native });
  if (!carry) {
    return { enums: 0, open: false };
  }
  const { carried, left } = await writeCarry(adapter, carry, mover.describeError);
  let open = Object.keys(left.enums).length + Object.keys(left.aliases).length > 0;
  const [[, root], ...rest] = await objectsOf(adapter, id);
  for (const [below, obj] of rest) {
    if (obj.native?.movedFrom !== undefined) {
      try {
        await settle(mover, below, obj);
      } catch (err) {
        open = true;
        adapter.log.warn(`The recording of ${below} could not be switched on again: ${mover.describeError(err)}`);
      }
    }
  }
  await settle(mover, id, root, open ? { ...carry, ...left } : null);
  const enums = carried.reduce((n, c) => n + c.newIds.length, 0);
  // a place in between is no end, and a replaced datapoint did not move
  if (open || carry.replaced || native?.movingFrom !== undefined) {
    return { enums, open };
  }
  const moved = carry.origin ?? carry.from;
  adapter.log.info?.(`Moved ${moved} → ${id}`);
  return { enums, open, moved };
}

/**
 * {@link finish} for a note an earlier move left. The note of a move still on its way stays, and so does one that cannot
 * be taken out: both are open.
 *
 * @param mover the tools of the move
 * @param id the full id of the object that carries the note
 * @param done takes what a move that is complete with it carried over
 * @returns whether nothing is left
 */
async function carriedOn(mover: Mover, id: string, done?: Map<string, MoveReport>): Promise<boolean> {
  try {
    const native = (await objectAt(mover.adapter, id))?.native;
    const from = carryOf({ native })?.from;
    if (from !== undefined && (await movesOn(mover.adapter, id, native, from))) {
      return false;
    }
    const { enums, open, moved } = await finish(mover, id);
    if (moved !== undefined) {
      done?.set(moved, { ...emptyReport(), enums });
    }
    return !open;
  } catch (err) {
    mover.adapter.log.warn(
      `The rooms, functions and aliases of ${id} could not be completed: ${mover.describeError(err)}`,
    );
    return false;
  }
}

/**
 * Notes on an object what is to be carried to it, before the old ids go — together with what an interrupted run had
 * noted there: js-controller has taken the ids it deleted out of the enums. Enums or aliases that cannot be read end the
 * move before it deletes anything.
 *
 * @param mover the tools of the move
 * @param note whose note it is
 * @param successors the new full ids of an old id
 * @param id the full id of the object
 * @param object the object as it stands there (its `native.movedCarry` is set)
 */
async function noteCarry(
  mover: Mover,
  note: CarryNote,
  successors: (id: string) => readonly string[],
  id: string,
  object: Writable,
): Promise<void> {
  const fresh = await readCarry(mover.adapter, successors, (what, err) => {
    throw new Error(`${what} could not be read: ${mover.describeError(err)}`);
  });
  const noted = carryOf(object);
  const carry: MovedCarry = { ...note, enums: { ...noted?.enums }, aliases: { ...noted?.aliases } };
  for (const [enumId, moves] of Object.entries(fresh.enums)) {
    carry.enums[enumId] = { ...carry.enums[enumId], ...moves };
  }
  for (const [aliasId, moves] of Object.entries(fresh.aliases)) {
    carry.aliases[aliasId] = { ...carry.aliases[aliasId], ...moves };
  }
  if (note.replaced && Object.keys(carry.enums).length + Object.keys(carry.aliases).length === 0) {
    return;
  }
  if (JSON.stringify(carry) !== JSON.stringify(noted)) {
    object.native.movedCarry = carry;
    await mover.write(id, object as ioBroker.SettableObject);
  }
}

/**
 * Moves one tree whose journal is written: objects with their values, the note of what is to be carried, the delete,
 * then {@link finish}.
 *
 * @param mover the tools of the move
 * @param move the move; its `from` is where the tree lives now
 * @param to the new full id — its target, or the place it steps aside to
 * @param fill whether what lives under the target is kept
 * @param marks the journal the new root carries when it is only a place in between
 * @returns what was carried over, and whether something is left to carry
 */
async function moveTree(
  mover: Mover,
  move: Step,
  to: string,
  fill: boolean,
  marks: Record<string, unknown> = {},
): Promise<{ report: MoveReport; open: boolean }> {
  const { adapter } = mover;
  const { from, origin } = move;
  const report = emptyReport();
  const note: CarryNote = { from, ...(origin === from ? {} : { origin }) };
  const objects = (await objectsOf(adapter, from)).filter(([id]) => successorOf(id, from, to) !== undefined);
  const there = new Map(await objectsOf(adapter, to));
  // its own note: one of another move was finished before, or this one waits
  const noted = carryOf(there.get(to));
  const kept = fill || move.earlier || noted?.copied ? there : new Map<string, Obj>();
  let root: Writable | undefined;
  // every value in one call: the old ones, and those that stand there already (round 204, finding 8b8fd9e1aa9f)
  const states = objects.filter(([, obj]) => obj.type === "state").map(([id]) => id);
  const targets = states.map(id => movedId(id, from, to) as string).filter(target => there.has(target));
  const stored: StoredValues = states.length > 0 ? await valuesOf(adapter, [...states, ...targets]) : {};
  for (const [id, obj] of objects) {
    const target = movedId(id, from, to) as string;
    const { object, series } = movedObject(id, obj, from, to);
    const held = kept.get(target);
    const next = held ? writable(held) : (object as Writable);
    const settings = held ? addSettings(next, object, id) : { added: false, series };
    let changed = settings.added;
    if (target === to) {
      root = next;
      Object.assign(next.native, marks, { movedCarry: noted ?? { ...note, enums: {}, aliases: {} } });
      changed ||= noted === undefined;
    }
    if (recordsUnderAlias(next)) {
      next.native.movedFrom = id;
      changed = true;
    }
    report.series += settings.series;
    const value = stored[id];
    // a kept object that still carries the mark is one this move had begun; one without a value is written like a new one
    const bare = !held || (changed && !stored[target]);
    const def = next.native.movedDef ?? (bare ? next.common?.def : undefined);
    const late = Boolean(value) && def !== undefined && def !== null;
    if (held && changed && !late) {
      // through the caller's write: a store that does not know the mark would leave out the write without it
      await mover.write(target, next as ioBroker.SettableObject);
    }
    if (late || !held) {
      const first = late ? { ...next, common: { ...next.common }, native: { ...next.native, movedDef: def } } : next;
      if (late) {
        delete first.common?.def;
      }
      await mover.write(target, first as ioBroker.SettableObject);
    }
    if (late || !held || move.earlier) {
      report.objects++;
    }
    if (value && givesWay(stored[target], value, fill)) {
      await adapter.setState(target, movedValue(value));
      report.values++;
    }
    if (late) {
      next.common = { ...next.common, def };
      delete next.native.movedDef;
      await mover.write(target, next as ioBroker.SettableObject);
    }
  }
  const successors = (id: string): string[] => {
    const moved = successorOf(id, from, to);
    return moved === undefined ? [] : [moved];
  };
  // the journal stands on the old root, so there is one, and with it the new root
  await noteCarry(mover, { ...note, copied: true }, successors, to, root as Writable);
  try {
    // the deepest first — the root, shallower than every id below it, last
    await mover.remove(objects.map(([id]) => id).sort((a, b) => b.split(".").length - a.split(".").length));
    const { enums, open } = await finish(mover, to);
    report.enums = enums;
    return { report, open };
  } catch (err) {
    if (await objectAt(adapter, from)) {
      throw err;
    }
    // the tree stands whole under the new id: a throw would send the caller back to an id that is gone
    adapter.log.warn(
      `The move of ${origin} to ${move.to} is not complete, the next start goes on: ${mover.describeError(err)}`,
    );
    return { report, open: true };
  }
}

/**
 * What stands at the target of a move, and whether this move made it: a note of a move that is through is none of it.
 *
 * @param adapter the adapter
 * @param from the old full id
 * @param to the new full id
 * @returns the full ids there — below its own old root a target is held by what stands there; above it, its own tree
 * holds nothing — and whether the target is the beginning of this move
 */
async function standing(
  adapter: DatapointMoveAdapter,
  from: string,
  to: string,
): Promise<{ ids: string[]; begun: boolean }> {
  const there = await objectsOf(adapter, to);
  const native = there.find(([id]) => id === to)?.[1].native;
  return {
    ids: there.map(([id]) => id).filter(id => within(to, from) || !within(id, from)),
    begun: carryOf({ native })?.from === from && (await movesOn(adapter, to, native, from)),
  };
}

/**
 * Whether a move without options fills its target: one that something else made, or one it began to fill itself. A target
 * it or an earlier version began as a plain move takes the newer value, as in {@link givesWay}.
 *
 * @param adapter the adapter
 * @param from the old full id
 * @param to the new full id
 * @returns true for a fill
 */
async function fillsFormer(adapter: DatapointMoveAdapter, from: string, to: string): Promise<boolean> {
  ownIds(adapter.namespace, [from, to]);
  const { ids, begun } = await standing(adapter, from, to);
  const native = (await objectAt(adapter, from))?.native;
  if (begun || journaledEarlier(adapter.namespace, { from, to }, native, (await objectAt(adapter, to))?.native)) {
    return native?.movingFill === true;
  }
  return ids.length > 0;
}

/**
 * The moves that cannot run: another move of the list goes to the target, above or below it first; an object lives at the
 * target or below it that stays — one that moves away in the same list does not hold it, unless its own move is among
 * these —; a part of the tree is to go elsewhere and stays; or the move has begun under another target.
 *
 * @param adapter the adapter
 * @param moves the moves
 * @param natives the `native` of every object of the adapter
 * @returns each such move with the warning that names what holds it
 */
async function takenTargets(
  adapter: DatapointMoveAdapter,
  moves: readonly Step[],
  natives: Natives,
): Promise<Map<Step, string>> {
  const taken = new Map<Step, string>();
  const notes = [...natives].map(([id, native]) => ({ id, native, carry: carryOf({ native }) }));
  const begun = new Set<Step>();
  const living = new Map<Step, string[]>();
  for (const move of moves) {
    const elsewhere = journalOf(adapter.namespace, natives.get(move.from)) !== move.to;
    for (const { id, native, carry } of notes) {
      if (elsewhere && carry?.from === move.from && (await movesOn(adapter, id, native, move.from))) {
        taken.set(move, "an earlier move of it is not complete yet, the next start completes it first");
      }
    }
    const first = moves.find(other => overlap(other.to, move.to)) as Step;
    if (first !== move && !move.fill) {
      taken.set(move, `${first.origin} already moves there`);
      continue;
    }
    const keeps = move.fill || move.earlier;
    const target = keeps ? { ids: [], begun: false } : await standing(adapter, move.from, move.to);
    living.set(move, target.ids);
    if (target.begun) {
      begun.add(move);
    }
  }
  for (let grown = true; grown;) {
    grown = false;
    for (const [move, ids] of living) {
      if (taken.has(move)) {
        continue;
      }
      const part = moves.find(other => other !== move && taken.has(other) && within(other.from, move.from));
      if (part) {
        taken.set(move, `${part.origin} below it stays`);
        grown = true;
        continue;
      }
      const leaves = (id: string): Step | undefined => moves.find(other => other !== move && within(id, other.from));
      const holder = ids.find(id => {
        const other = leaves(id);
        return other ? taken.has(other) : !begun.has(move);
      });
      if (holder !== undefined) {
        taken.set(move, `${holder} already lives there`);
        grown = true;
      }
    }
  }
  return taken;
}

/**
 * Writes the journal of every move that lacks it, before the first one runs. While more than one is on its way, the
 * first carries the whole list: a start that still finds it knows that nothing has moved yet. The journal of an earlier
 * version is left as it is: with `movingFill` in it the next start would take its target for another device.
 *
 * @param mover the tools of the move
 * @param moves the moves, none of them taken
 * @param roots the old root of each move as read, undefined where there is no object
 * @param lists the full ids that carry a list an earlier start left
 */
async function announce(
  mover: Mover,
  moves: readonly Step[],
  roots: ReadonlyMap<Step, Obj | undefined>,
  lists: readonly string[],
): Promise<void> {
  const { adapter } = mover;
  const announced = new Set(lists);
  for (const move of moves) {
    const root = roots.get(move);
    const filled = root?.native?.movingFill === true;
    if (journalOf(adapter.namespace, root?.native) === move.to && filled === move.fill) {
      continue;
    }
    const native: Record<string, unknown> = { movingTo: move.to, movingFill: move.fill };
    if (moves.length > 1 && announced.size === 0) {
      native.movingAll = moves.map(({ from, to, fill }) => ({ from, to, fill }));
      announced.add(move.from);
    }
    if (root) {
      await adapter.extendForeignObjectAsync(move.from, { native });
    } else {
      const name = move.from.slice(move.from.lastIndexOf(".") + 1);
      await mover.write(move.from, { type: "folder", common: { name }, native });
    }
  }
  for (const id of announced) {
    await adapter.extendForeignObjectAsync(id, { native: { movingAll: "" } });
  }
}

/**
 * A free place to step aside to: directly under the namespace — beside its old id it would lie inside the target of a
 * move that goes above it —, and no old id a room, function or alias still names: it would be taken along with it.
 *
 * @param adapter the adapter
 * @param move the move that steps aside
 * @param held the old ids that are not free yet
 * @returns a full id nothing lives under
 */
async function freeAside(adapter: DatapointMoveAdapter, move: Step, held: Held): Promise<string> {
  const base = `${adapter.namespace}.${move.from.slice(move.from.lastIndexOf(".") + 1)}${ASIDE}`;
  const names = [...held.keys()];
  let aside = base;
  for (let n = 2; names.some(id => overlap(id, aside)) || (await objectsOf(adapter, aside)).length > 0; n++) {
    aside = `${base}${n}`;
  }
  return aside;
}

/**
 * The `native` of every object of the adapter.
 *
 * @param adapter the adapter
 * @returns each by its full id
 */
async function nativesOf(adapter: DatapointMoveAdapter): Promise<Natives> {
  const list = await adapter.getObjectListAsync({
    startkey: `${adapter.namespace}.`,
    endkey: `${adapter.namespace}.${RANGE_END}`,
  });
  return new Map(list.rows.map(row => [row.id, (row.value as Obj | null | undefined)?.native]));
}

/**
 * Runs a list of moves: finds the targets that are taken, writes every journal, then moves one after another as their
 * targets become free. A move that fails or waits leaves its journal, and so does every move that needs its place; the
 * others go on.
 *
 * @param mover the tools of the move
 * @param wanted the moves
 * @param known the `native` of every object of the adapter, when the caller has read them
 * @param lists the full ids that carry a list an earlier start left
 * @returns what became of each move
 */
async function runMoves(
  mover: Mover,
  wanted: readonly Step[],
  known?: Natives,
  lists: readonly string[] = [],
): Promise<Map<Step, Outcome>> {
  const { adapter } = mover;
  const outcomes = new Map<Step, Outcome>(wanted.map(move => [move, { report: emptyReport() }]));
  const roots = new Map<Step, Obj | undefined>();
  for (const move of wanted) {
    const objects = move.from === move.to ? [] : await objectsOf(adapter, move.from);
    if (objects.length > 0) {
      roots.set(move, objects[0][0] === move.from ? objects[0][1] : undefined);
    } else if (carryOf(await objectAt(adapter, move.to))?.from === move.from) {
      // stopped after the delete: an adapter that repeats the move on every start completes it here
      const done = new Map<string, MoveReport>();
      await carriedOn(mover, move.to, done);
      outcomes.set(move, { report: done.get(move.from) ?? emptyReport() });
    }
  }
  const moves = [...roots.keys()];
  if (moves.length === 0) {
    return outcomes;
  }
  const stays = (move: Step, why: string): void => {
    if (move.from !== move.origin) {
      // it lives at the place in between: blocked would say that it lives under its old id
      outcomes.set(move, { error: new Error(`${move.origin} is on its way to ${move.to}, ${why}`) });
      return;
    }
    adapter.log.warn(`${move.origin} is not moved to ${move.to}, ${why} — ${move.origin} stays as it is`);
    outcomes.set(move, { report: { blocked: true } });
  };
  const natives = known ?? (await nativesOf(adapter));
  for (const move of moves) {
    move.earlier = journaledEarlier(adapter.namespace, move, natives.get(move.from), natives.get(move.to));
  }
  const held: Held = new Map();
  for (const [id, native] of natives) {
    const from = carryOf({ native })?.from;
    // while the old root still moves here, its move carries everything itself
    // the same move once more, for a device made again under its old id, takes the note along
    const again = moves.some(move => move.from === from && move.to === id);
    if (from !== undefined && !again && !(await movesOn(adapter, id, native, from))) {
      held.set(from, id);
    }
  }
  const taken = await takenTargets(adapter, moves, natives);
  taken.forEach((why, move) => stays(move, why));
  const pending = moves.filter(move => !taken.has(move));
  await announce(mover, pending, roots, lists);
  const leave = (move: Step): void => {
    pending.splice(pending.indexOf(move), 1);
  };
  // a part of the tree with a move of its own goes first
  const whole = (move: Step): boolean => !pending.some(other => other !== move && within(other.from, move.from));
  const blocks = (move: Step): boolean => pending.some(other => other !== move && overlap(other.from, move.to));
  while (pending.length > 0) {
    const next = (pending.find(move => move.aside !== undefined) ??
      pending.find(move => whole(move) && !blocks(move)) ??
      // a ring: its first one steps aside, once — then it lies in no tree of the list any more
      pending.find(move => move.from === move.origin && whole(move))) as Step;
    const waitsFor = [...held.keys()].find(id => overlap(id, next.aside ?? next.to) || within(id, next.from));
    if (waitsFor !== undefined) {
      const carrier = held.get(waitsFor);
      if (carrier && (await carriedOn(mover, carrier))) {
        held.delete(waitsFor);
        continue;
      }
      const free = overlap(waitsFor, next.aside ?? next.to)
        ? "its place is not free yet"
        : "a part of it is not moved yet";
      const why = carrier ? "a room, function or alias still names it as an old id" : free;
      stays(next, `${why}, the next start tries again`);
      held.set(next.from, null);
      leave(next);
      continue;
    }
    try {
      const tree = (await objectsOf(adapter, next.from)).filter(
        ([id]) => successorOf(id, next.from, next.to) !== undefined,
      );
      let complete = true;
      for (const [id] of tree.filter(([, obj]) => carryOf(obj))) {
        complete = (await carriedOn(mover, id)) && complete;
      }
      if (!complete) {
        stays(next, "its rooms, functions and aliases are not complete yet, the next start tries again");
        held.set(next.from, null);
        leave(next);
        continue;
      }
      // the second id of an object that is the first one of another would be deleted with it
      const old = new Set(tree.map(([id]) => id));
      const folds = [...old].some(id => old.has(successorOf(id, next.from, next.to) as string));
      if (next.aside === undefined && (folds || blocks(next))) {
        next.aside = await freeAside(adapter, next, held);
      }
      if (next.aside !== undefined) {
        const marks = { movingTo: next.to, movingFrom: next.origin, movingFill: next.fill };
        const { report, open } = await moveTree(mover, next, next.aside, false, marks);
        if (open) {
          held.set(next.from, next.aside);
        }
        next.series = report.series;
        next.from = next.aside;
        next.aside = undefined;
        continue;
      }
      const there = carryOf(await objectAt(adapter, next.to));
      if (there && there.from !== next.from && !(await carriedOn(mover, next.to))) {
        stays(next, "the rooms, functions and aliases there are not complete yet, the next start tries again");
        held.set(next.from, null);
        leave(next);
        continue;
      }
      const { report, open } = await moveTree(mover, next, next.to, next.fill);
      if (open) {
        held.set(next.from, next.to);
      }
      report.series += next.series;
      outcomes.set(next, { report });
    } catch (error) {
      held.set(next.from, null);
      outcomes.set(next, { error });
    }
    leave(next);
  }
  return outcomes;
}

/**
 * Moves `from` — one state, or a root with everything below it — to `to`, or a list of such moves in the order their
 * targets become free: journal, objects with their values, the delete with the rooms, functions and aliases carried,
 * then the write that switches each recording on again; one info line per move. A failed read or write of an object or a
 * value, or enums or aliases that cannot be read, throw before the delete: the old ids are all still there, the journal
 * on the old root says where they go, and `resumeMoves` completes the move on the next start. A failed write after the
 * delete throws no more, for the device lives under its new id: a warning names it, and the next start makes it, or the
 * same call when it is repeated — a list that swaps ids is repeated only after `resumeMoves`, for a move of it that is
 * done already would take the device back. Of a list every move that does not need the place of the failed one still
 * runs, then the first failure is thrown. When a list throws, or a move within its own tree, the adapter makes none of
 * its devices in this run: one of them can be on its way, under neither of its ids. A target that is taken or not free
 * yet moves nothing: the result is {@link BlockedMove}, and a warning says why. All ids lie under the adapter's
 * namespace, or the move throws before it writes.
 *
 * @param adapter the adapter (object and state I/O, log)
 * @param from the old full id
 * @param to the new full id
 * @param describeError the adapter's error-text helper (one per repository)
 * @param how the caller's write and delete, and `fill` for a target that is kept
 * @returns what was carried over — all zero when nothing lives under `from`; for a list the same by old id
 */
export async function moveDatapoints(
  adapter: DatapointMoveAdapter,
  from: string,
  to: string,
  describeError: DescribeError,
  how: MoveOptions,
): Promise<MoveResult>;
// The form of the callers before round 204: it fills a target something else made, throws when the move stays and names
// neither `blocked` nor `open` — new code hands in options, at least `{}`.
export async function moveDatapoints(
  adapter: DatapointMoveAdapter,
  from: string,
  to: string,
  describeError: DescribeError,
  remove?: MoveRemove,
): Promise<MoveReport>;
export async function moveDatapoints(
  adapter: DatapointMoveAdapter,
  moves: readonly DatapointMove[],
  describeError: DescribeError,
  how?: MoveOptions | MoveRemove,
): Promise<Map<string, MoveResult>>;
export async function moveDatapoints(
  adapter: DatapointMoveAdapter,
  moved: string | readonly DatapointMove[],
  second: string | DescribeError,
  third?: DescribeError | MoveOptions | MoveRemove,
  fourth?: MoveOptions | MoveRemove,
): Promise<MoveResult | Map<string, MoveResult>> {
  if (typeof moved === "string") {
    const to = second as string;
    const former = typeof fourth !== "object";
    const how = former ? { remove: fourth, fill: await fillsFormer(adapter, moved, to) } : fourth;
    const reports = await moveList(adapter, [{ from: moved, to }], third as DescribeError, how);
    const result = reports.get(moved) as MoveResult;
    if (former && result.blocked) {
      throw new Error(`${moved} is not moved to ${to} — the warning before this names the reason`);
    }
    return result;
  }
  return await moveList(adapter, moved, second as DescribeError, third as MoveOptions | MoveRemove | undefined);
}

/**
 * The one way every call of {@link moveDatapoints} takes.
 *
 * @param adapter the adapter
 * @param list the moves
 * @param describeError the adapter's error-text helper
 * @param how the caller's write and delete
 * @returns what was carried over, by old id
 */
async function moveList(
  adapter: DatapointMoveAdapter,
  list: readonly DatapointMove[],
  describeError: DescribeError,
  how: MoveOptions | MoveRemove = {},
): Promise<Map<string, MoveResult>> {
  const options = moveOptions(how);
  ownIds(
    adapter.namespace,
    list.flatMap(({ from, to }) => [from, to]),
  );
  const twice = list.find(({ from }, at) => list.findIndex(other => other.from === from) !== at);
  if (twice) {
    throw new Error(`${twice.from} is in the list of moves twice`);
  }
  const steps = list.map(({ from, to }) => ({ from, to, fill: options.fill === true, origin: from, series: 0 }));
  const reports = new Map<string, MoveResult>();
  const failures: unknown[] = [];
  for (const [move, { report, error }] of await runMoves(moverOf(adapter, describeError, options), steps)) {
    if (report) {
      reports.set(move.origin, report);
    } else {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw failures[0];
  }
  return reports;
}

/** The caller's removal of a replaced root with everything below it — e.g. a store that forgets it as well. */
export type ReplaceRemove = (root: string) => Promise<unknown>;

/** How a replacement writes and removes — every field optional. */
export interface ReplaceOptions {
  /**
   * The caller's removal of `from` with everything below it — a store that holds the tree passes its own
   * (`root => known.remove(root, { recursive: true })`, which goes through `removeObject` as well); without it
   * `removeObject(adapter, from, { recursive: true })`.
   */
  remove?: ReplaceRemove;
  /** The caller's write of an object, as in {@link MoveOptions}. */
  write?: MoveWrite;
}

/**
 * Replaces `from` — one state, or a root with everything below it — by new ids the adapter already made: the rooms,
 * functions and aliases of each old id go to its successors, then `from` is removed. Nothing else is handed over — no
 * object, value or recording (krobi 2026-09-29). The old datapoints do not live on, so their removal is a removal like
 * any other and follows the user's two deletion options (`removeObject` of `object-removal.ts`, round 185): a
 * datapoint with a recording the options keep stays, with every object above it — its rooms, functions and aliases
 * have gone to its successors all the same. Every id lies under the adapter's namespace, or it throws before it deletes.
 *
 * The adapter calls it on EVERY start while the old tree is there, never only once when its version changes: what is
 * still to carry stands on the first successor that exists (`native.movedCarry`) before the removal, and `resumeMoves`
 * completes it after a stop — but `resumeMoves` does not know the user's deletion options, so old datapoints a stop left
 * behind go with the next call.
 *
 * @param adapter the adapter (object I/O, settings, timers, log)
 * @param from the old full id
 * @param successors the new full ids of an old full id — none for an id whose memberships end with it
 * @param describeError the adapter's error-text helper (one per repository)
 * @param how the caller's removal and write — or its removal alone
 * @returns the room and function entries that now list a new id — zero when nothing lives under `from`
 */
export async function replaceDatapoints(
  adapter: DatapointMoveAdapter & RemovalAdapter,
  from: string,
  successors: (oldId: string) => readonly string[],
  describeError: DescribeError,
  how: ReplaceOptions | ReplaceRemove = {},
): Promise<number> {
  ownIds(adapter.namespace, [from]);
  const ids = (await objectsOf(adapter, from)).map(([id]) => id);
  if (ids.length === 0) {
    return 0;
  }
  const next = ids.flatMap(id => successors(id));
  ownIds(adapter.namespace, next);
  const { remove, write } = typeof how === "function" ? { remove: how, write: undefined } : how;
  const mover = moverOf(adapter, describeError, { write });
  let carrier: string | undefined;
  for (const id of new Set(next)) {
    const heir = await objectAt(adapter, id);
    if (!heir) {
      continue;
    }
    // a mark of another old id is written first: one object carries one mark
    if ((carryOf(heir)?.from ?? from) !== from && !(await carriedOn(mover, id))) {
      continue;
    }
    carrier = id;
    await noteCarry(mover, { from, replaced: true }, successors, id, writable((await objectAt(adapter, id)) as Obj));
    break;
  }
  if (next.length > 0 && carrier === undefined) {
    throw new Error(`none of the datapoints that replace ${from} is there to carry its rooms, functions and aliases`);
  }
  await (remove ? remove(from) : removeObject(adapter, from, { recursive: true }));
  return carrier === undefined ? 0 : (await finish(mover, carrier)).enums;
}

/**
 * Completes every move an earlier start left unfinished. Call it in the start, before the adapter reads its tree. First
 * every `native.movedCarry` whose old root is gone: its rooms, functions, aliases and recordings, then the line of the
 * move; then each object whose `native.movingTo` names a new id is moved there again from its old objects — as a fill
 * when its journal says so, in the order the targets become free, a list that was still being journaled
 * (`native.movingAll`) as a whole. What fails again stays noted for the next start and is named in a warning.
 *
 * A move that fails again is in the result as {@link OpenMove}: the old tree and a part of the new one can both be there
 * with the same marks of the device, so an adapter that looks for it by them would take the old one for a leftover and
 * delete what only stands there. Under none of its `ids` the adapter makes, moves or deletes a device in this run. With
 * `atOldId` it goes on under the old id, as after a single move that threw; without, it writes nothing for this device.
 * When `resumeMoves` itself throws, nobody knows which moves are open: the start fails.
 *
 * Two journals may name one target (yamaha wrote them until 2026-09-29): the second move would replace the device the
 * first one brought and delete its own tree. The target belongs to the move that began there, else to the first journal,
 * whether its move succeeds or not; a further one that is no fill is emptied before any move runs — left standing, it
 * would be alone on the next start —, its tree stays whole, and a warning names both. An emptying that fails throws. A
 * place in between that names the same target as the old root it was made from is no second journal: its step is made
 * again.
 *
 * @param adapter the adapter (object and state I/O, log)
 * @param describeError the adapter's error-text helper (one per repository)
 * @param how the caller's write and delete; `fill` comes from each journal
 * @returns by its old id what each completed move carried over, and each that is still open; one that is blocked is not
 * among them. Whenever it names one the tree is no longer what the adapter read before
 */
export async function resumeMoves(
  adapter: DatapointMoveAdapter,
  describeError: DescribeError,
  how: Omit<MoveOptions, "fill">,
): Promise<Map<string, ResumedMove>>;
// The form of the callers before round 204: it returns the completed moves alone and names neither `blocked` nor `open` —
// new code hands in options, at least `{}`.
export async function resumeMoves(
  adapter: DatapointMoveAdapter,
  describeError: DescribeError,
  remove?: MoveRemove,
): Promise<Map<string, MoveReport>>;
export async function resumeMoves(
  adapter: DatapointMoveAdapter,
  describeError: DescribeError,
  how?: Omit<MoveOptions, "fill"> | MoveRemove,
): Promise<Map<string, ResumedMove>> {
  const mover = moverOf(adapter, describeError, moveOptions(how ?? {}));
  const done = new Map<string, MoveReport>();
  const natives = await nativesOf(adapter);
  for (const [id, native] of natives) {
    if (carryOf({ native })) {
      await carriedOn(mover, id, done);
    }
  }
  const targetOf = (id: string): string | undefined => journalOf(adapter.namespace, natives.get(id));

  const steps = new Map<string, Step>();
  const lists: string[] = [];
  for (const [id, native] of natives) {
    const all = native?.movingAll;
    if (Array.isArray(all)) {
      lists.push(id);
      for (const { from, to, fill } of all as Array<DatapointMove & Pick<Step, "fill">>) {
        steps.set(from, { from, to, fill, origin: from, series: 0 });
      }
    }
  }
  const asides = new Map<string, string>();
  const taken = new Map<string, string>();
  const began = (id: string): boolean => carryOf({ native: natives.get(targetOf(id) ?? "") })?.from === id;
  for (const [id, native] of [...natives].sort(([a], [b]) => Number(began(b)) - Number(began(a)))) {
    const to = targetOf(id);
    if (to === undefined || to === id) {
      continue;
    }
    const origin = typeof native?.movingFrom === "string" ? native.movingFrom : id;
    if (origin !== id && targetOf(origin) === to) {
      asides.set(origin, id);
      continue;
    }
    const fill = native?.movingFill === true;
    const holder = taken.get(to);
    if (holder !== undefined && !fill) {
      await adapter.extendForeignObjectAsync(id, { native: { movingTo: "" } });
      adapter.log.warn(`${id} is not moved to ${to}, ${holder} already moves there — ${id} stays as it is`);
      steps.delete(id);
      continue;
    }
    taken.set(to, id);
    steps.set(id, { from: id, to, fill, origin, series: 0 });
  }
  for (const step of steps.values()) {
    step.aside = asides.get(step.from);
  }

  const open = new Set(steps.values());
  if (steps.size > 0) {
    try {
      for (const [move, { report, error }] of await runMoves(mover, [...steps.values()], natives, lists)) {
        if (!report) {
          adapter.log.warn(`The move of ${move.origin} to ${move.to} could not be completed: ${describeError(error)}`);
          continue;
        }
        open.delete(move);
        if (!report.blocked) {
          done.set(move.origin, report);
        }
      }
    } catch (err) {
      adapter.log.warn(`The interrupted moves could not be taken up again: ${describeError(err)}`);
    }
  }
  if (typeof how !== "object") {
    return done;
  }
  const resumed = new Map<string, ResumedMove>(done);
  // read only now: the place a step aside of this very run took is one of them
  for (const { origin, from, aside = from, to } of open) {
    resumed.set(origin, { open: true, atOldId: from === origin, ids: [...new Set([origin, aside, to])] });
  }
  return resumed;
}
