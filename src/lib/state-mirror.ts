// The own states' last values, so a read-only state is never read back from the database to compare it. The own objects
// are held by the fleet master `known-objects.ts`.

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
   * @param stays says which of them the deletion left where it is
   */
  forget(id: string, recursive: boolean, stays: (id: string) => boolean = () => false): void {
    for (const known of [...this.states.keys()]) {
      if ((known === id || (recursive && known.startsWith(`${id}.`))) && !stays(known)) {
        this.states.delete(known);
      }
    }
  }
}
