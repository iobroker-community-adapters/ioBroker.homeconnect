// The trees of the previous adapter generation (community 1.6.x): removed at start, or adopted once their appliance is
// read — rooms, functions and aliases move to the successors (H-09, decisions 10 and 37).

import type { AdapterPort } from "./appliance-sync";
import { LOCKABLE_DOOR_TYPES } from "./device-catalog";
import { legacyRootOf } from "./device-id";
import { errText } from "./err-text";
import { LEGACY_LEAF, planLegacyCleanup } from "./legacy-cleanup";
import type { ProgramHistory } from "./program-history";
import { isRecord } from "./pure-helpers";
import { expandBshItem } from "./value-transformer";

/** What LegacyAdoption needs of the appliance sync. */
export interface LegacyAdoptionHost {
  /** device id → its appliance type ("WasherDryer", …) — drives the catalog (events, door form, programs). */
  readonly typeByDeviceId: Map<string, string>;
  /** Strip the instance namespace off a full id (`homeconnect.0.dev.channel.state` → `dev.channel.state`). */
  relId(fullId: string): string;
  /**
   * The log label for a device: `Name (id)` — the name for the human, the id to find the folder in the tree (fleet
   * convention, mirrors govee's deviceLabel).
   */
  label(deviceId: string): string;
  /** The decoded program records: history, statistics, last run. */
  readonly history: Pick<ProgramHistory, "forgetWritten">;
}

/** The trees of the previous adapter generation (community 1.6.x). */
export class LegacyAdoption {
  /**
   * Roots of the previous adapter generation (community 1.6.x) that wait for their appliance: they
   * are adopted — rooms, functions and aliases carried to the new datapoints, a recording only where
   * exactly one successor of the same value type takes its place — after the appliance's first full
   * data pass ({@link adoptLegacyTree}). No tree pass touches them.
   */
  readonly pendingLegacyRoots = new Set<string>();

  /**
   * @param port what it uses of the injected adapter capabilities
   * @param host what it uses of the appliance sync
   */
  constructor(
    private readonly port: Pick<
      AdapterPort,
      | "delObjectRecursive"
      | "delState"
      | "getAdapterObjects"
      | "getAliases"
      | "getEnums"
      | "getObject"
      | "log"
      | "moveDatapoints"
      | "namespace"
      | "replaceDatapoints"
    >,
    private readonly host: LegacyAdoptionHost,
  ) {}

  /**
   * Sort out the trees the previous adapter generation (community 1.6.x) left behind — an update
   * cleans up after itself, the user never deletes objects by hand. A tree without a room or function
   * assignment and without an alias pointing into it goes right away. A tree with one waits for its
   * appliance: once the appliance list has created the new tree and the appliance has been read in
   * full, {@link adoptLegacyTree} carries those over and deletes the old tree. A recording decides
   * nothing here — it belongs to the user and goes on only with the same datapoint. Runs first at
   * start, so no tree pass ever sees a legacy state.
   */
  async sortOutLegacyTrees(): Promise<void> {
    try {
      const all = await this.port.getAdapterObjects();
      const relative: Record<string, { type?: string; native?: unknown }> = {};
      for (const [id, obj] of Object.entries(all)) {
        const rel = this.host.relId(id);
        if (rel !== id && obj) {
          relative[rel] = { type: obj.type, native: obj.native };
        }
      }
      const roots = planLegacyCleanup(relative);
      if (roots.length === 0) {
        return;
      }
      const attached = await this.attachedIds();
      let removed = 0;
      for (const root of roots) {
        const rootFull = `${this.port.namespace}.${root}`;
        const holds = [...attached].some(id => id === rootFull || id.startsWith(`${rootFull}.`));
        if (holds) {
          this.pendingLegacyRoots.add(root);
          continue;
        }
        try {
          await this.port.delObjectRecursive(root);
          this.host.history.forgetWritten(root);
          // a datapoint the user's deletion options keep holds its tree
          if (!(await this.port.getObject(root))) {
            removed++;
          }
        } catch (e) {
          this.port.log.debug(`legacy cleanup: could not delete ${root}: ${errText(e)}`);
        }
      }
      if (removed > 0) {
        this.port.log.info(
          `Removed ${removed} object tree(s) of the previous adapter generation — the new device tree replaces them; your sign-in is kept.`,
        );
      }
      if (this.pendingLegacyRoots.size > 0) {
        this.port.log.info(
          `${this.pendingLegacyRoots.size} object tree(s) of the previous adapter generation carry rooms or aliases — ` +
            `they move to the new datapoints once the appliance has been read.`,
        );
      }
    } catch (e) {
      this.port.log.warn(`sorting out the previous adapter generation's trees failed: ${errText(e)}`);
    }
  }

  /**
   * The full ids that a room, a function or an alias points at.
   *
   * @returns the ids
   */
  private async attachedIds(): Promise<Set<string>> {
    const ids = new Set<string>();
    for (const obj of Object.values(await this.port.getEnums())) {
      const members = (obj as { common?: { members?: unknown } } | null)?.common?.members;
      if (Array.isArray(members)) {
        for (const member of members) {
          if (typeof member === "string") {
            ids.add(member);
          }
        }
      }
    }
    for (const obj of Object.values(await this.port.getAliases())) {
      const target = (obj?.common as { alias?: { id?: unknown } } | undefined)?.alias?.id;
      for (const id of typeof target === "string" ? [target] : Object.values(isRecord(target) ? target : {})) {
        if (typeof id === "string") {
          ids.add(id);
        }
      }
    }
    return ids;
  }

  /**
   * The datapoints of the new tree that take the place of one legacy datapoint: a raw BSH key leaf
   * (`status.BSH_Common_Status_OperationState`) becomes the key again and goes through the same
   * expansion as the sync (`status.operationState` and `status.programRunning`); the old
   * `general.connected` becomes `info.reachable`, and the old stop button — every 1.6.x appliance
   * had one, though Home Connect lists no such command — becomes `programs.stop`. Anything else has
   * no counterpart.
   *
   * @param rel the legacy state's namespace-relative id
   * @param deviceId the appliance's new device id
   * @returns the namespace-relative target ids, the main one first
   */
  private legacyTargets(rel: string, deviceId: string): string[] {
    const parts = rel.split(".");
    const leaf = parts.at(-1) ?? "";
    if (parts.length === 3 && parts[1] === "general" && leaf === "connected") {
      return [`${deviceId}.info.reachable`];
    }
    if (parts.length === 3 && parts[1] === "commands" && leaf === "BSH_Common_Command_StopProgram") {
      return [`${deviceId}.programs.stop`];
    }
    if (!LEGACY_LEAF.test(leaf)) {
      return [];
    }
    const lockable = LOCKABLE_DOOR_TYPES.has(this.host.typeByDeviceId.get(deviceId) ?? "");
    return expandBshItem({ key: leaf.replace(/_/g, "."), value: undefined }, lockable).map(
      t => `${deviceId}.${t.channel}.${t.id}`,
    );
  }

  /**
   * Hand a legacy tree over to its appliance's new tree and delete it: the room and function
   * assignments and the aliases follow to the datapoints that take the old ones' place. A recording
   * goes on only where the SAME datapoint lives on — one successor of the same value type; a datapoint
   * replaced by several, or by one of another type (a door text became yes/no), is a new datapoint and
   * starts without the user's settings. A legacy datapoint without a counterpart goes with the tree.
   *
   * @param deviceId the appliance's new device id
   * @param haId its haId
   */
  async adoptLegacyTree(deviceId: string, haId: string): Promise<void> {
    const root = legacyRootOf(haId);
    if (!this.pendingLegacyRoots.delete(root)) {
      return;
    }
    const ns = this.port.namespace;
    const rootFull = `${ns}.${root}`;
    try {
      const all = await this.port.getAdapterObjects();
      const attached = await this.attachedIds();
      const carry = new Map<string, string[]>();
      let lost = 0;
      for (const [id, obj] of Object.entries(all)) {
        if (!obj || obj.type !== "state" || !id.startsWith(`${rootFull}.`)) {
          continue;
        }
        const targets = this.legacyTargets(this.host.relId(id), deviceId)
          .map(rel => `${ns}.${rel}`)
          .filter(full => all[full]?.type === "state");
        if (targets.length === 0) {
          if (attached.has(id)) {
            lost++;
          }
          continue;
        }
        const own = obj.common as { custom?: unknown; type?: unknown };
        const successor = all[targets[0]]?.common as { type?: unknown } | undefined;
        if (targets.length === 1 && isRecord(own.custom) && successor?.type === own.type) {
          // The same datapoint: its recording goes on. Its raw value does not — the new one shows another unit.
          const rel = this.host.relId(id);
          await this.port.delState(rel);
          await this.port.moveDatapoints(rel, this.host.relId(targets[0]), { fill: true });
          continue;
        }
        carry.set(id, targets);
      }
      const enums = await this.port.replaceDatapoints(root, carry);
      this.host.history.forgetWritten(root);
      this.port.log.info(
        `${this.host.label(deviceId)}: took over the object tree ${root} of the previous adapter generation` +
          `${enums > 0 ? ` — ${enums} room/function entr${enums === 1 ? "y" : "ies"} carried to the new datapoints` : ""}` +
          `${lost > 0 ? `; ${lost} datapoint(s) with a room or alias have no counterpart and are gone` : ""}.`,
      );
    } catch (e) {
      // The root waits again: the next full read tries once more.
      this.pendingLegacyRoots.add(root);
      this.port.log.warn(`${this.host.label(deviceId)}: taking over the old object tree ${root} failed: ${errText(e)}`);
    }
  }

  /**
   * Delete the waiting legacy trees whose appliance is no longer on the account — nothing will ever
   * take them over. Only after a list that named appliances (see {@link ApplianceSync.syncAppliances}).
   *
   * @param listed the haIds the account listed
   */
  async dropOrphanLegacyTrees(listed: ReadonlySet<string>): Promise<void> {
    const wanted = new Set([...listed].map(legacyRootOf));
    for (const root of [...this.pendingLegacyRoots]) {
      if (wanted.has(root)) {
        continue;
      }
      this.pendingLegacyRoots.delete(root);
      try {
        await this.port.delObjectRecursive(root);
        this.host.history.forgetWritten(root);
        this.port.log.info(
          `Removed the object tree ${root} of the previous adapter generation — its appliance is not on the Home Connect account.`,
        );
      } catch (e) {
        this.port.log.debug(`legacy cleanup: could not delete ${root}: ${errText(e)}`);
      }
    }
  }
}
