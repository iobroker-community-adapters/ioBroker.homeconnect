// The moves of the adapter's own datapoints at start: a device tree to its present id, a renamed datapoint, the runs of
// the program history. Each goes through the fleet's building block (`datapoint-move.ts`).

import type { AdapterPort } from "./appliance-sync";
import type { Channels } from "./channels";
import { LOCKABLE_DOOR_TYPES, PROGRAMLESS_TYPES } from "./device-catalog";
import { cloudEventKey } from "./device-description";
import { ID_SCHEME, deviceIdFor } from "./device-id";
import { errText } from "./err-text";
import type { ProgramHistory } from "./program-history";
import { isProgramRecordKey } from "./program-records";
import { slugOf } from "./pure-helpers";
import { isRunValueKey } from "./run-values";
import { expandBshItem, isDoorStatusKey } from "./value-transformer";

/** The decoded program of a favourite where it stood before the favourites had folders. */
const OLD_FAVORITE_PROGRAM = /^settings\.favorite(\d+)Program$/;

/** An old history datapoint that counted the runs (`history.program3`), before decision 48. */
const NUMBERED_HISTORY = /^([^.]+)\.history\.(program|duration)(\d+)$/;

/** A datapoint of the old `lastRun` channel: the last run lives in `history.latest` (krobi 2026-10-20). */
const LAST_RUN_STATE = /^([^.]+)\.lastRun\.([A-Za-z]+)$/;

/**
 * A stand-in value of a stored value type — it gives a value-less datapoint its shape when it moves (decision 49).
 *
 * @param type the stored `common.type`
 * @returns a value of that type, or undefined for any other
 */
function valueProbe(type: unknown): ioBroker.StateValue | undefined {
  return type === "number" ? 0 : type === "boolean" ? false : type === "string" ? "" : undefined;
}

/** What OwnMoves needs of the appliance sync. */
export interface OwnMovesHost {
  /** Set by `stop`: the adapter is shutting down. */
  readonly stopped: boolean;
  /** Strip the instance namespace off a full id (`homeconnect.0.dev.channel.state` → `dev.channel.state`). */
  relId(fullId: string): string;
  /** The decoded program records: history, statistics, last run. */
  readonly history: Pick<ProgramHistory, "ensureHistoryFolder" | "forgetWritten" | "historyRun">;
  /** The channels of a device tree and the folders of its numbered parts. */
  readonly channels: Pick<Channels, "writeChannel">;
}

/** The moves of the adapter's own datapoints to their present ids. */
export class OwnMoves {
  /**
   * @param port what it uses of the injected adapter capabilities
   * @param host what it uses of the appliance sync
   */
  constructor(
    private readonly port: Pick<
      AdapterPort,
      | "extendObject"
      | "getAdapterObjects"
      | "getForeignObjects"
      | "getObject"
      | "getState"
      | "log"
      | "moveDatapoints"
      | "namespace"
      | "openMove"
      | "removeObject"
      | "replaceDatapoints"
      | "setState"
    >,
    private readonly host: OwnMovesHost,
  ) {}

  /**
   * The one-time move of every appliance tree an earlier version created under an older id rule —
   * the app name (up to 1.12.x) or the E-number from the type plate (1.13.0 to 1.23.x), both of which
   * name the MODEL only — to its model and the last four characters of its own number
   * ({@link deviceIdFor}, `sx87tx02ce-5775`). Runs on every start, BEFORE the datapoint migration and
   * priming, so the maps only ever see current ids; a tree whose id is final carries
   * `native.idScheme` and costs one comparison.
   *
   * The move itself is the fleet's building block (`datapoint-move.ts`): it notes where a tree goes before it writes
   * anything, and the start completes an interrupted one before this runs. The mark comes after the move; a stop
   * between the two costs nothing, the rule gives the moved tree the id it already has.
   *
   * A tree whose stored native carries neither a model code nor an E-number yet keeps its id this
   * run; the next sync persists those fields and the next start moves it. The trees are handled in
   * haId order, so two appliances of one model whose numbers end alike get the same ids on every
   * start and every installation.
   */
  async migrateDeviceIds(): Promise<void> {
    try {
      const devices = await this.port.getForeignObjects(`${this.port.namespace}.*`, "device");
      type Tree = { id: string; name: string; native: Record<string, unknown> & { haId: string } };
      const byHaId = new Map<string, Tree[]>();
      const taken = new Set<string>();
      for (const [fullId, obj] of Object.entries(devices)) {
        const id = this.host.relId(fullId);
        const native = (obj.native ?? {}) as Record<string, unknown>;
        if (id.length === 0 || id.includes(".") || typeof native.haId !== "string") {
          continue;
        }
        taken.add(id);
        const name = typeof obj.common?.name === "string" && obj.common.name.length > 0 ? obj.common.name : id;
        const trees = byHaId.get(native.haId) ?? [];
        trees.push({ id, name, native: native as Tree["native"] });
        byHaId.set(native.haId, trees);
      }
      const moves: Array<{ kept: Tree; to: string; leftovers: string[] }> = [];
      // haId order: two appliances of one model whose numbers end alike get the same ids on every
      // start and every installation — the listing order of the object database is no order.
      for (const haId of [...byHaId.keys()].sort()) {
        const trees = byHaId.get(haId)!;
        // Its move did not finish: the next start goes on with it.
        if (trees.some(t => this.port.openMove(t.id) !== undefined)) {
          continue;
        }
        // One appliance, one tree. Of two the finished one is kept, else the one the 1.13.0 rule named after the
        // E-number (where the older rule's move went), else the first. The others are leftovers — what they still
        // hold that the kept tree lacks moves in.
        const eNumberId = (t: Tree): boolean => {
          const plate = typeof t.native.enumber === "string" ? slugOf(t.native.enumber) : "";
          return plate.length > 0 && (t.id === plate || t.id.startsWith(`${plate}-`));
        };
        const kept =
          trees.find(t => t.native.idScheme === ID_SCHEME) ??
          (trees.length > 1 ? trees.find(eNumberId) : undefined) ??
          [...trees].sort((a, b) => a.id.localeCompare(b.id))[0];
        let target: string | undefined;
        if (kept.native.idScheme === ID_SCHEME) {
          target = kept.id;
        } else if ([kept.native.vib, kept.native.enumber].some(v => typeof v === "string" && v.trim().length > 0)) {
          const own = new Set(trees.map(t => t.id));
          target = deviceIdFor(
            { haId, vib: kept.native.vib, enumber: kept.native.enumber, type: kept.native.type },
            new Set([...taken].filter(other => !own.has(other))),
          );
          taken.add(target);
        }
        if (target === undefined) {
          // No model code and no E-number stored yet: the next sync persists them, the next start
          // moves the tree. Guessing now would move it twice.
          continue;
        }
        moves.push({ kept, to: target, leftovers: trees.filter(t => t !== kept).map(t => t.id) });
      }
      for (const { kept, to, leftovers } of moves) {
        if (this.host.stopped) {
          return;
        }
        // a tree that could not move lives on under its id
        if (kept.id !== to && !(await this.moveTree(kept.id, to))) {
          continue;
        }
        if (kept.native.idScheme !== ID_SCHEME) {
          await this.port.extendObject(to, { native: { idScheme: ID_SCHEME } });
        }
        for (const leftover of leftovers) {
          await this.moveTree(leftover, to, true);
        }
      }
    } catch (e) {
      this.port.log.warn(`migrating device ids failed: ${errText(e)} — the appliances run under their current ids`);
    }
  }

  /**
   * Move one datapoint, or a root with everything below it, through the fleet's building block, which logs the move or
   * why nothing moved. A move that fails is said here; the next start goes on with it.
   *
   * @param from the current namespace-relative id
   * @param to the new namespace-relative id
   * @param fill for a target the adapter made itself: what lives there stays, what it lacks is added
   * @returns whether it lives under the new id now
   */
  async moveTree(from: string, to: string, fill = false): Promise<boolean> {
    try {
      const result = await this.port.moveDatapoints(from, to, { fill });
      if (result.blocked) {
        return false;
      }
      this.host.history.forgetWritten(from);
      return true;
    } catch (e) {
      this.port.log.warn(`moving ${from} to ${to} failed: ${errText(e)} — tried again on the next start`);
      return false;
    }
  }

  /**
   * Move the numbered history datapoints of an older version (`history.program3`, `history.duration3`) to the
   * run they describe (`history.thirdLatest.program`), decision 48. It is the same datapoint with the same
   * value type, so its object, value, recording, aliases, rooms and functions move along; `history` becomes the
   * folder the run channels sit in. Runs before priming, like every other migration.
   *
   * The same for the old `lastRun` channel (krobi 2026-10-20): the last run is `history.latest`. Where the history
   * already has the datapoint (program, duration of a laundry appliance), the old one goes and what hangs on it
   * follows to the one that stays; the channel goes with its last datapoint.
   */
  async migrateHistoryRuns(): Promise<void> {
    try {
      const all = await this.port.getAdapterObjects();
      const lastRunChannels = new Set<string>();
      for (const [fullId, obj] of Object.entries(all)) {
        const rel = this.host.relId(fullId);
        const numbered = NUMBERED_HISTORY.exec(rel);
        const last = numbered ? null : LAST_RUN_STATE.exec(rel);
        if ((!numbered && !last) || !obj || this.port.openMove(rel) !== undefined) {
          continue;
        }
        const deviceId = numbered ? numbered[1] : (last?.[1] ?? "");
        const run = this.host.history.historyRun(numbered ? Number(numbered[3]) : 1);
        const leaf = numbered ? numbered[2] : (last?.[2] ?? "");
        const toRel = `${deviceId}.${run.channel}.${leaf}`;
        await this.host.history.ensureHistoryFolder(deviceId);
        await this.port.extendObject(`${deviceId}.${run.channel}`, {
          type: "channel",
          common: { name: run.label },
          native: {},
        });
        // the history can have the datapoint already: it keeps what it has
        if ((await this.moveTree(rel, toRel, true)) && last) {
          lastRunChannels.add(`${deviceId}.lastRun`);
        }
      }
      const left = Object.keys(await this.port.getAdapterObjects());
      for (const channel of lastRunChannels) {
        if (left.some(id => id.startsWith(`${this.port.namespace}.${channel}.`))) {
          continue;
        }
        await this.port.removeObject(channel).catch(() => undefined);
        this.host.history.forgetWritten(channel);
      }
    } catch (e) {
      this.port.log.warn(`moving the history datapoints failed: ${errText(e)} — tried again on the next start`);
    }
  }

  /**
   * Migrate datapoints whose id changed with a newer adapter version to their
   * corrected place — the update cleans up after itself, the user never deletes
   * objects by hand. Runs BEFORE priming, so the maps only ever see current ids.
   *
   * Covered: every state whose stored BSH key now routes to a different
   * channel/id (the old "misc" mis-channeling, nested keys), the door text
   * states that became booleans, and the whole `programs` channel of appliance
   * types that have no programs. An event under a name that is not its one name any more
   * ({@link cloudEventKey}) moves to that one. A 1:1 rename moves with value and recording;
   * a reshaped state (text → boolean pair) starts fresh and gets its live value
   * from the next sync. Rooms, functions and aliases follow to the new place either way.
   * The datapoints of keys that no longer become one (encoded program records,
   * decision 40; appliance-internal keys, decision 48) are deleted.
   */
  async migrateRenamedStates(): Promise<void> {
    try {
      const devices = await this.port.getForeignObjects(`${this.port.namespace}.*`, "device");
      const typeByDevice = new Map<string, string>();
      for (const [fullId, obj] of Object.entries(devices)) {
        const deviceId = this.host.relId(fullId);
        const type = (obj.native as { type?: unknown } | undefined)?.type;
        if (!deviceId.includes(".") && typeof type === "string") {
          typeByDevice.set(deviceId, type);
        }
      }
      const states = await this.port.getForeignObjects(`${this.port.namespace}.*`, "state");
      // Per device.channel: how many states remain — drained old channels lose their channel object.
      const remaining = new Map<string, number>();
      for (const fullId of Object.keys(states)) {
        const parts = this.host.relId(fullId).split(".");
        if (parts.length >= 3) {
          const channelPath = `${parts[0]}.${parts[1]}`;
          remaining.set(channelPath, (remaining.get(channelPath) ?? 0) + 1);
        }
      }
      const drainedCandidates = new Set<string>();
      /** The datapoints this pass made, so a second old one with the same successor writes nothing over them. */
      const made = new Set<string>();
      /** The places an old datapoint of this pass already lives on in. */
      const movedTo = new Set<string>();
      let migrated = 0;

      for (const [fullId, obj] of Object.entries(states)) {
        const rel = this.host.relId(fullId);
        const parts = rel.split(".");
        if (parts.length < 3 || this.port.openMove(rel) !== undefined) {
          continue;
        }
        const deviceId = parts[0] ?? "";
        const channelPath = `${deviceId}.${parts[1]}`;
        const type = typeByDevice.get(deviceId);
        // A program-less appliance type loses its whole programs channel.
        if (type && PROGRAMLESS_TYPES.has(type) && parts[1] === "programs") {
          migrated += await this.replaceState(rel, [], channelPath, remaining, drainedCandidates);
          continue;
        }
        const stored = (obj.native as { bshKey?: unknown } | undefined)?.bshKey;
        // The decoded program of a favourite carried no key while it stood under the settings.
        const slot = OLD_FAVORITE_PROGRAM.exec(parts.slice(1).join("."))?.[1];
        const key = stored ?? (slot === undefined ? undefined : `BSH.Common.Setting.Favorite.${slot}.Program`);
        if (typeof key !== "string") {
          continue;
        }
        const native = { bshKey: cloudEventKey(key, type) };
        const lockable = LOCKABLE_DOOR_TYPES.has(type ?? "");
        // The target ids do not depend on the value — so the "already in place"
        // check runs on a value-less expansion, and the value is read only for
        // a datapoint that actually moves. Reading it first cost one getState per
        // datapoint per start (929 on the full inventory) for nothing.
        const current = parts.slice(1).join(".");
        if (
          expandBshItem({ key: native.bshKey, value: undefined }, lockable).some(
            t => `${t.channel}.${t.id}` === current,
          )
        ) {
          continue; // already in its current place
        }
        const oldValue = (await this.port.getState(rel))?.val;
        // For a door the old short text ("open"/"locked") is folded back into a
        // synthetic enum value, so the expansion derives the right booleans. The
        // expansion with the real value decides the target TYPE (a number stays
        // a number) — the value-less one above only knew the ids.
        const value =
          isDoorStatusKey(native.bshKey) && typeof oldValue === "string"
            ? `BSH.Common.EnumType.DoorState.${oldValue.charAt(0).toUpperCase()}${oldValue.slice(1)}`
            : oldValue;
        // A datapoint without a value — a run value emptied at rest (decision 48), a counter or flag never reported yet —
        // takes its shape from the stored type, or the move would turn a number into text and leave its recording
        // behind (upgrade from 1.25.2: 18 counters and flags into `counters`/`run`). A door keeps its own folding above.
        // The probe only shapes — it is never written.
        const shape =
          (value === null || value === undefined) && !isDoorStatusKey(native.bshKey)
            ? valueProbe((obj.common as Partial<ioBroker.StateCommon> | undefined)?.type)
            : value;
        let expanded = expandBshItem({ key: native.bshKey, value: shape }, lockable);
        // A door that is already one of the pair of booleans (`status.doorOpen`, `status.doorLocked`) is renamed, not
        // reshaped: each moves 1:1 to its own successor with what hangs on it. Before, both went to both, and an alias
        // on the lock followed to `doors.door` (measured 2026-10-20 on a washer-dryer).
        if (
          expanded.length > 1 &&
          isDoorStatusKey(native.bshKey) &&
          (obj.common as Partial<ioBroker.StateCommon> | undefined)?.type === "boolean"
        ) {
          const wanted = parts.at(-1) === "doorLocked" ? "doorLocked" : "door";
          expanded = expanded.filter(t => t.id === wanted);
        }
        const targets = expanded.map(t => `${deviceId}.${t.channel}.${t.id}`);
        const oldCommon = (obj.common ?? {}) as Partial<ioBroker.StateCommon>;
        // Same shape, new place: the same datapoint, which moves with all that hangs on it. Anything else is replaced —
        // so is the second of two old datapoints with one place (the two install commands of a firmware update; the list
        // is sorted by id, so the one over the cloud comes first): one datapoint lives on, not two.
        const same =
          expanded.length === 1 &&
          expanded[0].common.type === oldCommon.type &&
          !movedTo.has(targets[0]) &&
          // A favourite's program an older version stored under its key is the raw record: never shown (decision 40).
          !(stored !== undefined && isProgramRecordKey(native.bshKey));
        if (same) {
          movedTo.add(targets[0]);
          if (native.bshKey !== key && states[`${this.port.namespace}.${targets[0]}`] !== undefined) {
            await this.takeNewerEvent(rel, targets[0]);
          }
        }
        for (const t of expanded) {
          const newRel = `${deviceId}.${t.channel}.${t.id}`;
          if (states[`${this.port.namespace}.${newRel}`] !== undefined || made.has(newRel)) {
            continue; // there already, with its own form and value
          }
          made.add(newRel);
          const common: ioBroker.StateCommon = { ...t.common };
          if (same) {
            // Keep the authoritative metadata the REST sync established (unit, bounds, allowed values, writability);
            // the user's settings come with the move.
            const { custom: _moves, ...own } = oldCommon;
            Object.assign(common, own);
            if (t.channel === "settings") {
              // The old misc mis-channeling also mis-derived read-only; the next
              // REST sync re-tightens genuine read-only settings via the signature.
              common.write = true;
            }
            if (isRunValueKey(native.bshKey)) {
              // A run value leaving `options` (decision 49) is read-only, whatever an option definition once
              // made of it — and takes the role that says so. A list or bounds an option definition gave are not
              // this value's; the transform's own (catalogue, seen values, the item's constraints) are.
              common.write = false;
              common.role = t.common.role;
              common.states = t.common.states;
              common.min = t.common.min;
              common.max = t.common.max;
              common.step = t.common.step;
            }
            if (t.channel === "info") {
              // A value under `info` has the adapter's own fixed shape (the Wi-Fi reception: `value.rssi` in dBm,
              // krobi 2026-12-17; the button of the firmware update) — what an older version gave it does not come along.
              common.role = t.common.role;
              common.unit = t.common.unit;
              common.read = t.common.read;
              common.write = t.common.write;
            }
          }
          // Name and desc are the adapter's — the new place gets the current
          // label whatever stood on the old object (the adapter owns its
          // datapoints; a user's own datapoints live under 0_userdata).
          common.name = t.common.name;
          common.desc = t.common.desc;
          await this.host.channels.writeChannel(deviceId, t.channel, native.bshKey);
          await this.port.extendObject(newRel, {
            type: "state",
            common,
            native: { bshKey: native.bshKey, bshValues: t.bshValues, nameSource: t.nameSource },
          });
          // The target lives in a channel too — one that received a migrated state
          // must not be deleted as drained (a move within one channel emptied it
          // of the old id and took the new one's parent with it). An event or door that was a channel of its own
          // (test build of 2026-10-15) becomes a datapoint of `events`/`doors` again — the channel object at its id
          // is replaced by the state written above, the old `.active`/`.open` child is deleted.
          const targetChannel = `${deviceId}.${t.channel.split(".")[0]}`;
          remaining.set(targetChannel, (remaining.get(targetChannel) ?? 0) + 1);
          if (!same && shape === value && t.value !== null && t.value !== undefined) {
            await this.port.setState(newRel, { val: t.value, ack: true });
          }
        }
        if (!same) {
          migrated += await this.replaceState(rel, targets, channelPath, remaining, drainedCandidates);
        } else if (await this.moveTree(rel, targets[0], true)) {
          remaining.set(channelPath, (remaining.get(channelPath) ?? 1) - 1);
          drainedCandidates.add(channelPath);
        }
      }
      for (const channelPath of drainedCandidates) {
        if ((remaining.get(channelPath) ?? 0) === 0) {
          await this.port.removeObject(channelPath).catch(() => undefined);
          this.host.history.forgetWritten(channelPath);
        }
      }
      if (migrated > 0) {
        this.port.log.info(`Replaced or removed ${migrated} datapoint(s) of an earlier tree layout.`);
      }
    } catch (e) {
      this.port.log.warn(`migrating renamed datapoints failed: ${errText(e)}`);
    }
  }

  /**
   * An event of two names can have a datapoint under each in the tree of an older version. The one under its one name
   * stays (H-08), and the newer of the two values stands there.
   *
   * @param from the namespace-relative id of the one that goes
   * @param stays the namespace-relative id of the one that stays
   */
  private async takeNewerEvent(from: string, stays: string): Promise<void> {
    const [value, there] = [await this.port.getState(from), await this.port.getState(stays)];
    if (typeof value?.val === "boolean" && !value.q && value.ts > (there?.ts ?? 0)) {
      await this.port.setState(stays, { val: value.val, ack: true, ts: value.ts, lc: value.lc });
    }
  }

  /**
   * Remove one state that new ones took the place of — its room and function assignments go to them — and account for
   * its channel possibly draining empty (the channel object is removed at the end then). A state the user's deletion
   * options keep stays, and its channel with it.
   *
   * @param rel the namespace-relative state id to remove
   * @param targets the namespace-relative ids that take its place (none: it simply goes)
   * @param channelPath the device-qualified channel it lives under
   * @param remaining the per-channel remaining-state counter
   * @param drained the set of channels that may end up empty
   * @returns 1 when it is gone, else 0
   */
  private async replaceState(
    rel: string,
    targets: readonly string[],
    channelPath: string,
    remaining: Map<string, number>,
    drained: Set<string>,
  ): Promise<number> {
    const ns = this.port.namespace;
    try {
      await this.port.replaceDatapoints(rel, new Map([[`${ns}.${rel}`, targets.map(target => `${ns}.${target}`)]]));
      if (await this.port.getObject(rel)) {
        return 0;
      }
    } catch (e) {
      this.port.log.debug(`removing ${rel} failed: ${errText(e)}`);
      return 0;
    }
    this.host.history.forgetWritten(rel);
    remaining.set(channelPath, (remaining.get(channelPath) ?? 1) - 1);
    drained.add(channelPath);
    return 1;
  }
}
