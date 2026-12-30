// The adapter's own objects, states and files: read once at the start, written only when something changes, removed and
// moved through the fleet's building blocks (decision 46).

import { type MoveResult, type OpenMove, moveDatapoints } from "./datapoint-move";
import { errText } from "./err-text";
import { tName } from "./i18n";
import type { KnownObjects } from "./known-objects";
import type { StateMirror } from "./state-mirror";

/** What OwnTree needs of the adapter. */
export interface OwnTreeHost extends Pick<
  ioBroker.Adapter,
  | "delForeignObjectAsync"
  | "extendForeignObjectAsync"
  | "getForeignObjectAsync"
  | "getForeignObjectsAsync"
  | "getForeignStatesAsync"
  | "getObjectListAsync"
  | "getStateAsync"
  | "getStatesAsync"
  | "log"
  | "namespace"
  | "setForeignObject"
  | "setObjectNotExistsAsync"
  | "setState"
  | "setStateChangedAsync"
  | "writeFileAsync"
> {
  /**
   * The own objects as the database holds them, read once in onReady (fleet master): a write that would change nothing
   * is left out, and overlapping writes of one object follow each other.
   */
  readonly known: KnownObjects;
  /**
   * The own states' last values, read once in onReady: a read-only state is compared here instead of in the database
   * (tooling round 62 — `setStateChangedAsync` reads the state on every call).
   */
  readonly stateMirror: StateMirror;
}

/** The own objects and states: read once, written only on a change. */
export class OwnTree {
  /** The objects without an object type the database held at the start (decision 48). */
  untypedAtStart: string[] = [];
  /** Full id → the last write of an own state that is still on its way ({@link inTurn}). */
  private readonly stateWrites = new Map<string, Promise<unknown>>();
  /** Whether the instance's file storage has its `meta` object (written with the first picture). */
  private filesReady = false;
  /** The moves that did not finish: under their ids nothing is made, moved or deleted in this run ({@link openMove}). */
  readonly openMoves: OpenMove[] = [];

  /**
   * @param host what it uses of the adapter
   */
  constructor(private readonly host: OwnTreeHost) {}

  /**
   * Read the own tree once — one list call, not a read per object — so every later
   * write can be compared first. Unread (an error), every write goes out as before.
   */
  async readOwnObjects(): Promise<void> {
    try {
      await this.host.known.load();
      this.untypedAtStart = this.host.known
        .ids()
        .filter(id => typeof (this.host.known.get(id) as { type?: unknown }).type !== "string");
    } catch (e) {
      this.host.log.debug(`Could not read the own objects — every object write goes out: ${errText(e)}`);
    }
  }

  /** Read the own states once — one bulk call — so a read-only state is never read back to compare it. */
  async readOwnStates(): Promise<void> {
    try {
      this.host.stateMirror.load((await this.host.getStatesAsync("*")) ?? {});
    } catch (e) {
      this.host.log.debug(`Could not read the own states — every read-only state write goes out: ${errText(e)}`);
    }
  }

  /**
   * The full id of an own object.
   *
   * @param id a relative or full id
   * @returns the id with the namespace in front
   */
  fullId(id: string): string {
    return id.startsWith(`${this.host.namespace}.`) ? id : `${this.host.namespace}.${id}`;
  }

  /**
   * Whether an own state is read-only (`common.write === false`) — only the adapter writes it, so its value is
   * compared in memory ({@link StateMirror}); a state that is not known counts as writable.
   *
   * @param id a relative or full id
   * @returns true for a known read-only state
   */
  private readOnly(id: string): boolean {
    const obj = this.host.known.get(id) as { type?: unknown; common?: { write?: unknown } } | undefined;
    return obj?.type === "state" && obj.common?.write === false;
  }

  /**
   * Read one of the own states: a read-only one from what the start-up read and the adapter's own writes hold (the
   * adapter is its only writer — one bulk read at the start, never one by one), a writable one from the database,
   * where a user's write may stand.
   *
   * @param id the namespace-relative or full own id
   * @returns the state, or null when there is none
   */
  async readState(id: string): Promise<ioBroker.State | null | undefined> {
    if (this.readOnly(id)) {
      const held = this.host.stateMirror.held(this.fullId(id));
      if (held !== undefined) {
        return held as ioBroker.State | null;
      }
    }
    return this.host.getStateAsync(id);
  }

  /**
   * Let the writes of one state follow each other. Whether a write changes anything is judged against the value before
   * it, and that is known only once the write before it is through: of an "on" and an "off" in the same moment the
   * second one would else be left out as no change, and the state would stay on.
   *
   * @param full the full own id
   * @param write compares and writes
   * @returns what the write returned
   */
  private inTurn<T>(full: string, write: () => Promise<T>): Promise<T> {
    const before = this.stateWrites.get(full);
    const turn = before ? before.then(write, write) : write();
    this.stateWrites.set(full, turn);
    const done = (): void => {
      if (this.stateWrites.get(full) === turn) {
        this.stateWrites.delete(full);
      }
    };
    turn.then(done, done);
    return turn;
  }

  /**
   * Write a state only when its value changes, in turn with the other writes of it ({@link inTurn}). A read-only
   * state is written by the adapter alone and compared in memory; a writable one goes through
   * `setStateChangedAsync`, whose database compare also sees a user's write.
   *
   * @param id the namespace-relative or full own id
   * @param state the state to write
   * @returns what the write returned, or undefined when nothing was written
   */
  setStateIfChanged(id: string, state: ioBroker.SettableState): Promise<unknown> {
    const full = this.fullId(id);
    return this.inTurn(full, async () => {
      if (!this.readOnly(id)) {
        const result = await this.host.setStateChangedAsync(id, state);
        this.host.stateMirror.remember(full, state);
        return result;
      }
      if (!this.host.stateMirror.differs(full, state)) {
        return undefined;
      }
      const result = await this.host.setState(id, state);
      this.host.stateMirror.remember(full, state);
      return result;
    });
  }

  /**
   * Write a state every time (a token, a link, a measured value) and hold what was written.
   *
   * @param id the namespace-relative or full own id
   * @param state the state to write
   * @returns what the write returned
   */
  setStateRemembered(id: string, state: ioBroker.SettableState): Promise<unknown> {
    const full = this.fullId(id);
    return this.inTurn(full, async () => {
      const result = await this.host.setState(id, state);
      this.host.stateMirror.remember(full, state);
      return result;
    });
  }

  /**
   * Remove an own object the adapter no longer provides — through the fleet master, which reads the user's two
   * deletion options — and forget the values of what it deleted: a datapoint with a recording the user keeps stays.
   * What the start-up read did not bring (it failed) is forgotten too, else the value of a datapoint made anew under
   * the same id counted as written.
   *
   * @param id a relative or full id
   * @param recursive whether everything below it goes as well
   * @returns how many objects were deleted
   */
  async removeOwn(id: string, recursive: boolean): Promise<number> {
    const held = [this.fullId(id), ...(recursive ? this.host.known.ids(id) : [])].filter(
      full => this.host.known.get(full) !== undefined,
    );
    await this.host.known.remove(id, { recursive });
    const gone = (full: string): boolean => this.host.known.get(full) === undefined;
    this.host.stateMirror.forget(this.fullId(id), recursive, full => !gone(full));
    return held.filter(gone).length;
  }

  /**
   * Write a file into the instance's ioBroker file storage — the pictures of an appliance's camera, which a dashboard
   * shows from there. The storage needs the instance's `meta` object, created with the first file.
   *
   * @param name the file's path below the instance
   * @param data the bytes
   * @returns whether it was written
   */
  async writeOwnFile(name: string, data: Uint8Array): Promise<boolean> {
    try {
      if (!this.filesReady) {
        await this.host.setObjectNotExistsAsync(this.host.namespace, {
          type: "meta",
          common: { name: tName("instanceFiles"), type: "meta.user" },
          native: {},
        });
        this.filesReady = true;
      }
      await this.host.writeFileAsync(
        this.host.namespace,
        name,
        Buffer.from(data.buffer, data.byteOffset, data.byteLength),
      );
      return true;
    } catch (e) {
      this.host.log.debug(`writing ${name} failed: ${errText(e)}`);
      return false;
    }
  }

  /**
   * Move an own datapoint or tree through the fleet's building block, and hold what it wrote and deleted. A plain move
   * that fails leaves the beginning of a tree at the target: nothing more is written there until the next start goes on.
   * A target that is filled was the adapter's own before, so it is written as ever.
   *
   * @param from the relative id
   * @param to the relative id it goes to
   * @param fill whether the target is the adapter's own already and only gets what it lacks
   * @returns what was carried over, or that nothing moved
   */
  async moveOwn(from: string, to: string, fill: boolean): Promise<MoveResult> {
    const [oldId, newId] = [this.fullId(from), this.fullId(to)];
    try {
      const result = await moveDatapoints(this.host, oldId, newId, errText, {
        fill,
        write: (id, obj) => this.host.known.replace(id, obj),
        remove: async ids => {
          for (const id of ids) {
            await this.host.known.deleteMoved(id);
            this.host.stateMirror.forget(id, false);
          }
        },
      });
      if (!result.blocked && result.values > 0) {
        for (const [id, state] of Object.entries(await this.host.getForeignStatesAsync(`${newId}*`))) {
          if (state) {
            this.host.stateMirror.remember(id, state);
          }
        }
      }
      return result;
    } catch (e) {
      if (!fill) {
        this.openMoves.push({ open: true, atOldId: true, ids: [oldId, newId] });
      }
      throw e;
    }
  }

  /**
   * Whether an own id belongs to a move that did not finish.
   *
   * @param id a relative or full id
   * @returns `"source"` while its datapoints still live under it, `"closed"` where nothing is written in this run
   */
  openMove(id: string): "source" | "closed" | undefined {
    const full = this.fullId(id);
    let root = "";
    let found: "source" | "closed" | undefined;
    for (const { atOldId, ids } of this.openMoves) {
      for (const [at, open] of ids.entries()) {
        // the deepest root decides: a move can go to an id above its own
        if (open.length > root.length && (full === open || full.startsWith(`${open}.`))) {
          root = open;
          found = atOldId && at === 0 ? "source" : "closed";
        }
      }
    }
    return found;
  }

  /**
   * Whether a removal would reach into a move that did not finish.
   *
   * @param id a relative or full id
   * @returns true when the id lies under one of its ids or above it
   */
  holdsOpenMove(id: string): boolean {
    const full = this.fullId(id);
    return (
      this.openMove(full) !== undefined ||
      this.openMoves.some(({ ids }) => ids.some(open => open.startsWith(`${full}.`)))
    );
  }
}
