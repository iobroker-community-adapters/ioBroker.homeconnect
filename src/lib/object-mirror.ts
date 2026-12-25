// The adapter's own objects as the database holds them, so a write that would change nothing is not made.
//
// js-controller has no `extendObjectChanged`: `extendObject` always writes, stamps `ts` anew and sends an
// `objectChange` to every subscriber (7.2.2) — on every start of a real installation, also when nothing
// changed. The fleet recipe (Entwicklung/CLAUDE_PATTERNS.md, section on writing objects only on a difference, tooling
// round 61): read the own tree ONCE at start, compare every write against it (`coveredBy`), write only on a
// difference, and afterwards hold what the write left behind.

import { coveredBy, mergedWith } from "./known-objects";

/**
 * The own objects by full id. Everything the adapter writes goes through {@link ObjectMirror.covers} first and
 * {@link ObjectMirror.wrote} (or {@link ObjectMirror.replaced}) after; a deletion goes through
 * {@link ObjectMirror.forgetTree}. An id the mirror does not know is always written — an unread tree costs writes,
 * never a missing one.
 */
export class ObjectMirror {
  private readonly objects = new Map<string, unknown>();

  /**
   * @param namespace the instance namespace (`homeconnect.0`); only ids below it are held
   */
  constructor(private readonly namespace: string) {}

  /**
   * The full id of an own relative id (`info.connection` → `homeconnect.0.info.connection`).
   *
   * @param id a relative or full id
   * @returns the full id
   */
  fullId(id: string): string {
    return id.startsWith(`${this.namespace}.`) ? id : `${this.namespace}.${id}`;
  }

  /**
   * Take the start-up read of the own tree.
   *
   * @param rows the rows of `getObjectList` over the namespace
   */
  load(rows: ReadonlyArray<{ id: string; value?: unknown }>): void {
    this.objects.clear();
    for (const row of rows) {
      if (row.value) {
        this.objects.set(row.id, row.value);
      }
    }
  }

  /**
   * Whether writing `patch` to `id` would change nothing.
   *
   * @param id a relative or full id
   * @param patch what would be written
   * @returns true when the write can be left out
   */
  covers(id: string, patch: unknown): boolean {
    const stored = this.objects.get(this.fullId(id));
    return stored !== undefined && coveredBy(patch, stored);
  }

  /**
   * Hold what an `extendObject` left behind.
   *
   * @param id a relative or full id
   * @param patch what was written
   */
  wrote(id: string, patch: unknown): void {
    const full = this.fullId(id);
    this.objects.set(full, mergedWith(this.objects.get(full), patch));
  }

  /**
   * Hold what a `setForeignObject` wrote — the whole object, nothing merged.
   *
   * @param id a relative or full own id
   * @param obj the object written
   */
  replaced(id: string, obj: unknown): void {
    this.objects.set(this.fullId(id), obj);
  }

  /**
   * Whether an own state is read-only (`common.write === false`) — only the adapter writes it, so its value is
   * compared in memory ({@link StateMirror}); a state the mirror does not know counts as writable.
   *
   * @param id a relative or full id
   * @returns true for a known read-only state
   */
  readOnly(id: string): boolean {
    const obj = this.objects.get(this.fullId(id)) as { type?: unknown; common?: { write?: unknown } } | undefined;
    return obj?.type === "state" && obj.common?.write === false;
  }

  /**
   * The objects in the own namespace without an object type. The adapter never writes one: every object it
   * creates carries a type. Such an object is a leftover another writer created by extending an id that did
   * not exist (decision 48).
   *
   * @returns their full ids
   */
  untyped(): string[] {
    return [...this.objects.entries()]
      .filter(([, obj]) => typeof (obj as { type?: unknown }).type !== "string")
      .map(([id]) => id);
  }

  /**
   * Whether the start-up read or a write since holds the object.
   *
   * @param id a relative or full id
   * @returns true for a held object
   */
  has(id: string): boolean {
    return this.objects.has(this.fullId(id));
  }

  /**
   * Forget one object — after a non-recursive deletion; what lies below it stays.
   *
   * @param id a relative or full id
   */
  forget(id: string): void {
    this.objects.delete(this.fullId(id));
  }

  /**
   * Forget an object and everything below it — after a deletion, a later write must create it again.
   *
   * @param id a relative or full id
   */
  forgetTree(id: string): void {
    const full = this.fullId(id);
    for (const known of [...this.objects.keys()]) {
      if (known === full || known.startsWith(`${full}.`)) {
        this.objects.delete(known);
      }
    }
  }
}

/** The fields js-controller compares in `setStateChangedAsync` (7.2.2): the value strictly, ack and quality. */
interface HeldState {
  val: unknown;
  ack: boolean;
  q: number;
  /** Since when the value stands (`lc`); 0 when the database did not say. */
  lc: number;
}

/**
 * The own states' last values, by full id — for the read-only ones the adapter alone writes (tooling round 62,
 * Entwicklung/CLAUDE_PATTERNS.md, section on writing indicators only on a change). `setStateChangedAsync` reads the state
 * from the database on EVERY call; comparing here costs no database command. Filled once at start with one bulk
 * read; a state it does not hold is always written.
 */
export class StateMirror {
  private readonly states = new Map<string, HeldState>();
  /** Whether the start-up read came through — then a state it did not hold does not exist. */
  private loaded = false;

  /**
   * Take the start-up read of the own states.
   *
   * @param states full id → state, as `getStatesAsync` answers
   */
  load(states: Record<string, ioBroker.State | null | undefined>): void {
    this.states.clear();
    this.loaded = true;
    for (const [id, state] of Object.entries(states)) {
      if (state) {
        this.remember(id, { ...state, lc: state.lc ?? 0 });
      }
    }
  }

  /**
   * Whether writing `state` to `id` would change what it holds.
   *
   * @param id the full id
   * @param state what would be written
   * @returns false only for a held state with the same value, ack and quality
   */
  differs(id: string, state: ioBroker.SettableState): boolean {
    const held = this.states.get(id);
    return (
      held === undefined || held.val !== state.val || held.ack !== (state.ack === true) || held.q !== (state.q ?? 0)
    );
  }

  /**
   * What a state holds, as the start-up read and every write since left it — a read-only state is read here, never
   * one by one from the database (the adapter is its only writer).
   *
   * @param id the full id
   * @returns the held value, ack, quality and since when it stands; null when the start-up read came through without it (it does not exist);
   *   undefined when there was no start-up read
   */
  held(id: string): { val: ioBroker.StateValue; ack: boolean; q: number; lc: number } | null | undefined {
    const held = this.states.get(id);
    if (held) {
      return { val: held.val as ioBroker.StateValue, ack: held.ack, q: held.q, lc: held.lc };
    }
    // Not in a start-up read that came through, and not written since: the state does not exist.
    return this.loaded ? null : undefined;
  }

  /**
   * @returns the full ids of every held state that is `true`
   */
  on(): string[] {
    return [...this.states].filter(([, state]) => state.val === true).map(([id]) => id);
  }

  /**
   * Hold what was written.
   *
   * @param id the full id
   * @param state what was written
   */
  remember(id: string, state: ioBroker.SettableState): void {
    const held = this.states.get(id);
    // like js-controller: a moment the write names, else a new one only with a new value
    const lc = state.lc ?? (held && held.val === state.val ? held.lc : Date.now());
    this.states.set(id, { val: state.val, ack: state.ack === true, q: state.q ?? 0, lc });
  }

  /**
   * Forget a state and, with `recursive`, every state below it — after a deletion, the next write goes out.
   *
   * @param id the full id
   * @param recursive also the states below it
   */
  forget(id: string, recursive: boolean): void {
    for (const known of [...this.states.keys()]) {
      if (known === id || (recursive && known.startsWith(`${id}.`))) {
        this.states.delete(known);
      }
    }
  }
}
