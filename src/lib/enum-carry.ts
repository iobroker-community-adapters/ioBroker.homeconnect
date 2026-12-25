/**
 * Moves an object to a new id and carries the user's room and function assignments (the enum
 * memberships) along — in the only order that cannot lose them.
 *
 * Deleting an object with `delForeignObject(Async)` runs `removeIdFromAllEnums(objects, id, this.enums)`
 * (js-controller 7.2.2 `adapter.ts` `_delForeignObject`), and that writes every affected enum object
 * back WHOLE from the adapter's enum cache (common-db `tools.ts` `removeIdFromAllEnums`). The cache
 * follows the `enum.*` subscription, asynchronously. A carry that adds the new id BEFORE the delete
 * can therefore be overwritten by the delete a moment later, with a cached enum that does not know the
 * new id yet — the user's assignment is gone. Measured at the source, reported by the hassemu audit
 * (2026-09-25); both fleet carriers wrote before the delete.
 *
 * The order here: (1) read the enums that hold the old id, fresh from the object store, (2) let the
 * caller delete the old object, (3) only then write the new id into exactly those enums, each read
 * fresh and written back as a copy with `setForeignObject` (a merge would keep a stale array tail) —
 * the Promise form without a callback; its `…Async` twin is `@deprecated` in `@iobroker/types` 7.2.2.
 *
 * Many ids at once — a device tree, a list of renamed datapoints: `moveAllWithEnums` reads the enums ONCE, lets the
 * caller delete once, and writes every affected enum ONCE with all its new ids. A loop around `moveWithEnums` reads
 * every `enum.*` object per moved id and writes an enum once per id it holds (measured 2026-09-29: four adapters built
 * that loop by hand, three of them nesting the deletes into closures so that every read ran before the single delete).
 *
 * A recursive delete removes the ROOT first: `delObject(root, { recursive: true })` lists the root, then every id below
 * it, and deletes them in that order, each followed by `removeIdFromAllEnums` (js-controller 7.2.2 `adapter.ts`
 * `_delForeignObject` → `_deleteObjects`). Whatever the caller keeps on the root to finish an interrupted move later
 * (a journal in `native`) is gone before the first child — a crash in between leaves the children without it. Keep
 * such a journal elsewhere, or delete the children first and the root last. The fleet's move journal is
 * `native.movingTo` on the old root: where an adapter writes it, a `remove` never deletes recursively.
 *
 * The user's aliases go along too (krobi 2026-11-12 20:02–20:06, a fleet decision for every adapter whose datapoints
 * move: "yes, aliases move along", "that concerns every adapter where datapoints move", "and avoid sprawl right away"):
 * every alias object (`alias.*`, type `state`) whose `common.alias.id` — one id, or the `read` and `write` ids — names a
 * moved id is pointed at the first new id of that id. The aliases are read once with the enums; after the delete and
 * the enum writes each one is read fresh and written back as a copy, only where it still names a moved id (an adapter
 * that pointed it at the new id itself in between finds nothing written twice). The controller does not touch an
 * alias when its target is deleted — without this, the alias points at nothing.
 *
 * What is to carry is plain JSON ({@link PendingCarry}, round 204): `readCarry` resolves it before the delete, `writeCarry`
 * writes it after the delete and hands back what could not be written. `datapoint-move.ts` keeps it in the new root in
 * between, so neither an abort nor a refused write loses a room, a function or an alias.
 *
 * Fleet master: `Entwicklung/.consistency-master/src/lib/enum-carry.ts`. Every adapter that moves
 * objects between ids carries this file and its test byte for byte — the release run (consistency
 * level 1) reports any difference. Change the master, then copy; never the copy. The file imports
 * nothing adapter-specific: the caller hands in its own error-text helper.
 */

/** The object-store surface the carry needs. */
export interface EnumCarryAdapter {
  /** Reads all objects matching the pattern: `enum.*` of type `enum` (rooms, functions), `alias.*` of type `state`. */
  getForeignObjectsAsync(pattern: string, type: "enum" | "state"): Promise<Record<string, unknown> | null | undefined>;
  /** Reads one object. */
  getForeignObjectAsync(id: string): Promise<unknown>;
  /** Writes one object whole — the copy form. */
  setForeignObject(id: string, obj: Record<string, unknown>): Promise<unknown>;
  /** Adapter log — a warning when a read or a write fails. */
  log: { warn: (msg: string) => void };
}

interface EnumObject {
  common?: { members?: unknown };
}

const membersOf = (obj: unknown): string[] => {
  const members = (obj as EnumObject | null | undefined)?.common?.members;
  return Array.isArray(members) ? members.filter((m): m is string => typeof m === "string") : [];
};

/**
 * The enum ids whose members contain `id` — pure, so the selection is testable without an adapter.
 *
 * @param enums the enum objects by id, as `getForeignObjectsAsync("enum.*", "enum")` returns them
 * @param id the object id to look for
 * @returns the enum ids that list `id`, sorted
 */
export function enumsHolding(enums: Record<string, unknown> | null | undefined, id: string): string[] {
  return Object.entries(enums ?? {})
    .filter(([, obj]) => membersOf(obj).includes(id))
    .map(([enumId]) => enumId)
    .sort();
}

/** One enum a carry wrote: its id and the new ids it lists now. */
export interface CarriedEnum {
  /** The enum object id, e.g. `enum.rooms.living`. */
  enumId: string;
  /** The new ids the carry put into this enum, in the order they were added. */
  newIds: string[];
}

/**
 * The carry plan — pure, so the selection is testable without an adapter: for every enum, which of its members move
 * and to which new ids.
 *
 * @param enums the enum objects by id, as `getForeignObjectsAsync("enum.*", "enum")` returns them
 * @param successors the new full ids of a member that moves, an empty list for one that stays
 * @returns enum id → (old id → new ids), only enums holding at least one moved member, sorted by enum id
 */
export function carryPlan(
  enums: Record<string, unknown> | null | undefined,
  successors: (memberId: string) => readonly string[],
): Map<string, Map<string, readonly string[]>> {
  const plan = new Map<string, Map<string, readonly string[]>>();
  for (const enumId of Object.keys(enums ?? {}).sort()) {
    for (const member of membersOf(enums?.[enumId])) {
      const next = successors(member);
      if (next.length > 0) {
        const moves = plan.get(enumId) ?? new Map<string, readonly string[]>();
        moves.set(member, next);
        plan.set(enumId, moves);
      }
    }
  }
  return plan;
}

interface AliasObject {
  common?: { alias?: { id?: unknown } };
}

/**
 * The alias target after the move — pure: a moved id becomes its first new id, in a plain target and in each part of
 * a `{ read, write }` target.
 *
 * @param target `common.alias.id` of an alias object
 * @param successors the new full ids of an id that moves, an empty list for one that stays
 * @returns the new target, or undefined when the target names no moved id
 */
function followed(target: unknown, successors: (id: string) => readonly string[]): unknown {
  const next = (id: unknown): unknown => (typeof id === "string" ? (successors(id)[0] ?? id) : id);
  if (typeof target === "string") {
    const moved = next(target);
    return moved === target ? undefined : moved;
  }
  const parts = (target ?? {}) as { read?: unknown; write?: unknown };
  const moved = { ...parts, read: next(parts.read), write: next(parts.write) };
  return moved.read === parts.read && moved.write === parts.write ? undefined : moved;
}

/**
 * The alias plan — pure, so the selection is testable without an adapter: every alias whose target names a moved id,
 * with the target it gets.
 *
 * @param aliases the alias objects by id, as `getForeignObjectsAsync("alias.*", "state")` returns them
 * @param successors the new full ids of an id that moves, an empty list for one that stays
 * @returns alias id → new `common.alias.id`, sorted by alias id
 */
export function aliasPlan(
  aliases: Record<string, unknown> | null | undefined,
  successors: (id: string) => readonly string[],
): Map<string, unknown> {
  const plan = new Map<string, unknown>();
  for (const aliasId of Object.keys(aliases ?? {}).sort()) {
    const target = followed((aliases?.[aliasId] as AliasObject | null | undefined)?.common?.alias?.id, successors);
    if (target !== undefined) {
      plan.set(aliasId, target);
    }
  }
  return plan;
}

/**
 * What a carry still has to write, every new id resolved — plain JSON, so a move can keep it in an object until it is
 * written.
 */
export interface PendingCarry {
  /** enum id → (old id → new ids) */
  enums: Record<string, Record<string, string[]>>;
  /** alias id → (old id → new id) */
  aliases: Record<string, Record<string, string>>;
}

/**
 * Reads which enums and aliases hold an id that moves — before the delete, which takes the old ids out of every enum.
 *
 * @param adapter the adapter (object I/O)
 * @param successors the new full ids of an id that moves, an empty list for one that stays
 * @param unreadable called with what could not be read and why — the carry goes on without it unless this throws
 * @returns what is to be written after the delete
 */
export async function readCarry(
  adapter: EnumCarryAdapter,
  successors: (memberId: string) => readonly string[],
  unreadable: (what: string, err: unknown) => void,
): Promise<PendingCarry> {
  const pending: PendingCarry = { enums: {}, aliases: {} };
  try {
    const plan = carryPlan(await adapter.getForeignObjectsAsync("enum.*", "enum"), successors);
    for (const [enumId, moves] of plan) {
      pending.enums[enumId] = Object.fromEntries([...moves].map(([id, next]) => [id, [...next]]));
    }
  } catch (err) {
    unreadable("Room and function assignments", err);
  }
  try {
    const aliases = await adapter.getForeignObjectsAsync("alias.*", "state");
    for (const aliasId of aliasPlan(aliases, successors).keys()) {
      const target = (aliases?.[aliasId] as AliasObject).common?.alias?.id;
      const named = typeof target === "string" ? [target] : Object.values(target as Record<string, unknown>);
      pending.aliases[aliasId] = Object.fromEntries(
        named
          .filter((id): id is string => typeof id === "string" && successors(id).length > 0)
          .map(id => [id, successors(id)[0]]),
      );
    }
  } catch (err) {
    unreadable("Aliases", err);
  }
  return pending;
}

/**
 * Writes a carry after the delete: every enum and alias read fresh and written once. An enum or alias that is gone
 * needs nothing; one whose read or write fails is named in a warning and handed back.
 *
 * @param adapter the adapter (object I/O, log)
 * @param pending what is to be written
 * @param describeError the adapter's error-text helper
 * @returns the enums that were written, and what is left to write
 */
export async function writeCarry(
  adapter: EnumCarryAdapter,
  pending: PendingCarry,
  describeError: (err: unknown) => string,
): Promise<{ carried: CarriedEnum[]; left: PendingCarry }> {
  const carried: CarriedEnum[] = [];
  const left: PendingCarry = { enums: {}, aliases: {} };
  for (const [enumId, moves] of Object.entries(pending.enums)) {
    const newIds = [...new Set(Object.values(moves).flat())];
    try {
      const fresh = (await adapter.getForeignObjectAsync(enumId)) as (EnumObject & Record<string, unknown>) | null;
      if (!fresh) {
        continue;
      }
      const members = membersOf(fresh).filter(m => !Object.hasOwn(moves, m));
      for (const id of newIds) {
        if (!members.includes(id)) {
          members.push(id);
        }
      }
      await adapter.setForeignObject(enumId, { ...fresh, common: { ...fresh.common, members } });
      carried.push({ enumId, newIds });
    } catch (err) {
      left.enums[enumId] = moves;
      adapter.log.warn(`Assignment ${enumId} could not be carried to ${newIds.join(", ")}: ${describeError(err)}`);
    }
  }
  for (const [aliasId, moves] of Object.entries(pending.aliases)) {
    let target: unknown;
    try {
      const fresh = (await adapter.getForeignObjectAsync(aliasId)) as (AliasObject & Record<string, unknown>) | null;
      const alias = fresh?.common?.alias;
      target = followed(alias?.id, id => (Object.hasOwn(moves, id) ? [moves[id]] : []));
      if (target !== undefined) {
        await adapter.setForeignObject(aliasId, {
          ...fresh,
          common: { ...fresh?.common, alias: { ...alias, id: target } },
        });
      }
    } catch (err) {
      left.aliases[aliasId] = moves;
      const wanted = JSON.stringify(target ?? Object.values(moves));
      adapter.log.warn(`Alias ${aliasId} could not follow to ${wanted}: ${describeError(err)}`);
    }
  }
  return { carried, left };
}

/**
 * Read, let the caller delete, write — the one carry both entry points run. `subject` names what moves in the
 * warning when the enums or the aliases cannot be read.
 *
 * @param adapter the adapter (object I/O, log)
 * @param successors the new full ids of a member that moves
 * @param remove the caller's delete
 * @param describeError the adapter's error-text helper
 * @param subject e.g. ` of a.0.old`, empty for many ids
 */
async function carry(
  adapter: EnumCarryAdapter,
  successors: (memberId: string) => readonly string[],
  remove: () => Promise<unknown>,
  describeError: (err: unknown) => string,
  subject: string,
): Promise<CarriedEnum[]> {
  const pending = await readCarry(adapter, successors, (what, err) =>
    adapter.log.warn(`${what}${subject} could not be read: ${describeError(err)}`),
  );
  await remove();
  return (await writeCarry(adapter, pending, describeError)).carried;
}

/**
 * Deletes through `remove` and carries the enum memberships of every moved id to its successors — the enums are read
 * once before the delete, every affected enum is read fresh and written once after it.
 *
 * @param adapter the adapter (object I/O, log)
 * @param successors the new full ids of a member that moves (e.g. every id below an old device root, mapped below the
 *   new root), an empty list for every other member
 * @param remove the caller's delete of everything that goes away — the ids below a root deepest first, the root last
 *   (a recursive delete removes the root first, see above)
 * @param describeError the adapter's error-text helper (one per repository)
 * @returns the enums that were written and the new ids each got — empty when no moved id was in an enum, or when
 *   reading failed
 */
export async function moveAllWithEnums(
  adapter: EnumCarryAdapter,
  successors: (memberId: string) => readonly string[],
  remove: () => Promise<unknown>,
  describeError: (err: unknown) => string,
): Promise<CarriedEnum[]> {
  return carry(adapter, successors, remove, describeError, "");
}

/**
 * Deletes the old object through `remove` and carries its enum memberships to `newId` — read first,
 * delete second, write last. One id; for more than one, `moveAllWithEnums`.
 *
 * @param adapter the adapter (object I/O, log)
 * @param oldId the full id of the object that goes away
 * @param newId the full id that takes its place (it must exist before the carry is useful)
 * @param remove the caller's delete of the old object (e.g. `() => this.delForeignObjectAsync(oldId)`)
 * @param describeError the adapter's error-text helper (one per repository)
 * @returns the enum ids that now list `newId` — empty when the old id was in none, or when reading failed
 */
export async function moveWithEnums(
  adapter: EnumCarryAdapter,
  oldId: string,
  newId: string,
  remove: () => Promise<unknown>,
  describeError: (err: unknown) => string,
): Promise<string[]> {
  const carried = await carry(adapter, id => (id === oldId ? [newId] : []), remove, describeError, ` of ${oldId}`);
  return carried.map(c => c.enumId);
}
