// Core decision H-09 (accepted 2026-10-15): whoever moves from the community adapter 1.6.x keeps rooms, functions and
// aliases — they move to the successor datapoint. krobi 2026-09-26 20:34, his choice "Yes, take them along
// (recommended)" on "Whoever moves from the community version 1.6.1 today loses … rooms and aliases … Take them along?"
import { describe, expect, it, vi } from "vitest";
import { ApplianceSync, type AdapterPort } from "../lib/appliance-sync";
import { FakeAdapter } from "../lib/adapter-fake";
import type { WriteRequest } from "../lib/command-dispatch";
import { moveDatapoints, replaceDatapoints, type MoveOptions, type MoveResult } from "../lib/datapoint-move";
import type { JsonResult } from "../lib/http";

// adapter-core's I18n needs a running adapter; a name is not what this guard checks.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: (key: string) => ({ en: key }),
    translate: (key: string) => key,
  },
}));

/**
 * What main hands ApplianceSync, over the fleet's stand-in for the adapter: the building block `datapoint-move.ts` hands
 * the rooms, functions and aliases over, and this guard judges what the user's objects say afterwards.
 */
class MemoryPort implements AdapterPort {
  readonly adapter = new FakeAdapter({ namespace: "homeconnect.0" });
  readonly namespace = this.adapter.namespace;
  readonly language = "en";
  readonly log = this.adapter.log as unknown as ioBroker.Logger;
  readonly answers = new Map<string, unknown>();
  readonly timers: Array<{ cb: () => void; ms: number; live: boolean }> = [];

  extendObject(id: string, obj: ioBroker.PartialObject): Promise<unknown> {
    return this.adapter.extendObject(id, obj);
  }
  setState(id: string, state: ioBroker.SettableState): Promise<unknown> {
    return this.adapter.setState(id, state);
  }
  setStateChanged(id: string, state: ioBroker.SettableState): Promise<unknown> {
    return this.adapter.setStateChangedAsync(id, state);
  }
  getState(id: string): Promise<ioBroker.State | null | undefined> {
    return this.adapter.getStateAsync(id) as Promise<ioBroker.State | null>;
  }
  getObject(id: string): Promise<ioBroker.Object | null | undefined> {
    return this.adapter.getObjectAsync(id) as Promise<ioBroker.Object | null>;
  }
  removeObject(id: string): Promise<void> {
    return this.adapter.delObjectAsync(id);
  }
  delState(id: string): Promise<void> {
    return this.adapter.delStateAsync(id);
  }
  delObjectRecursive(id: string): Promise<void> {
    return this.adapter.delObjectAsync(id, { recursive: true });
  }
  getForeignObjects(pattern: string, type: "state" | "device" | "channel"): Promise<Record<string, ioBroker.Object>> {
    return this.adapter.getForeignObjectsAsync(pattern, type);
  }
  getAdapterObjects(): Promise<Record<string, ioBroker.Object | null | undefined>> {
    return this.adapter.getAdapterObjectsAsync() as Promise<Record<string, ioBroker.Object>>;
  }
  setForeignObject(id: string, obj: ioBroker.SettableObject): Promise<unknown> {
    return this.adapter.setForeignObject(id, obj);
  }
  getAliases(): Promise<Record<string, ioBroker.Object | null | undefined>> {
    return this.adapter.getForeignObjectsAsync("alias.*", "state");
  }
  getEnums(): Promise<Record<string, unknown>> {
    return this.adapter.getForeignObjectsAsync("enum.*", "enum");
  }
  moveDatapoints(from: string, to: string, options?: { fill?: boolean }): Promise<MoveResult> {
    // the building block keeps its list of unfinished moves in `open`; none stays unfinished here
    const how = { ...options, open: { keep: () => undefined } } as unknown as MoveOptions;
    return moveDatapoints(this.adapter, this.adapter.full(from), this.adapter.full(to), String, how);
  }
  replaceDatapoints(from: string, successors: ReadonlyMap<string, readonly string[]>): Promise<number> {
    return replaceDatapoints(this.adapter, this.adapter.full(from), id => successors.get(id) ?? [], String, {});
  }
  openMove(): undefined {
    return undefined;
  }
  apiGet(path: string): Promise<unknown> {
    return Promise.resolve(structuredClone(this.answers.get(path)));
  }
  errorBudgetLeft(): boolean {
    return true;
  }
  apiWrite(_req: WriteRequest): Promise<JsonResult | undefined> {
    return Promise.resolve({ status: 204, ok: true, data: null } as unknown as JsonResult);
  }
  setTimer(cb: () => void, ms: number): unknown {
    const timer = { cb, ms, live: true };
    this.timers.push(timer);
    return timer;
  }
  clearTimer(handle: unknown): void {
    (handle as { live: boolean }).live = false;
  }

  /**
   * An appliance of the account, answering the reads the sync makes.
   *
   * @param haId its Home Connect id
   * @param name its name, also its model (the device id is `<name>-<last part of the haId>`)
   * @param type its appliance type
   * @param connected whether it is online
   * @param status what its status read answers
   */
  appliance(haId: string, name: string, type: string, connected: boolean, status: unknown[] = []): void {
    const list = (this.answers.get("/api/homeappliances") as { homeappliances: unknown[] } | undefined)?.homeappliances;
    this.answers.set("/api/homeappliances", {
      homeappliances: [...(list ?? []), { haId, name, type, enumber: name, connected }],
    });
    const base = `/api/homeappliances/${haId}`;
    this.answers.set(`${base}/status`, { status });
    this.answers.set(`${base}/settings`, { settings: [] });
    this.answers.set(`${base}/commands`, { commands: [] });
    this.answers.set(`${base}/programs/available`, { programs: [] });
  }
}

/** Let the fire-and-forget chains of the sync land. */
const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 5));

describe("H-09 a 1.6.x tree hands over its rooms, functions and aliases", () => {
  it("moves the room and the alias of a 1.6.x datapoint to its successor once the appliance is read", async () => {
    const port = new MemoryPort();
    const NS = port.namespace;
    // The 1.6.x tree: the bare haId as root, raw BSH leaves.
    const old = `${NS}.012345678901234567.settings.BSH_Common_Setting_ChildLock`;
    port.adapter.objects.set(`${NS}.012345678901234567`, {
      type: "device",
      common: { name: "Spüler" },
      native: {},
    });
    port.adapter.objects.set(`${NS}.012345678901234567.settings`, {
      type: "channel",
      common: { name: "settings" },
      native: {},
    });
    port.adapter.objects.set(`${NS}.012345678901234567.settings.BSH_Common_Setting_ChildLock`, {
      type: "state",
      common: { name: "ChildLock", type: "boolean", role: "switch", read: true, write: true },
      native: {},
    });
    port.adapter.objects.set("enum.rooms.kitchen", {
      type: "enum",
      common: { name: "Kitchen", members: [old] },
      native: {},
    });
    port.adapter.objects.set("enum.functions.safety", {
      type: "enum",
      common: { name: "Safety", members: [old] },
      native: {},
    });
    port.adapter.objects.set("alias.0.kitchen.childLock", {
      type: "state",
      common: { name: "Lock", alias: { id: old } },
      native: {},
    });
    const sync = new ApplianceSync(port);
    port.appliance("012345678901234567-001", "Spueler", "Dishwasher", true);
    port.answers.set("/api/homeappliances/012345678901234567-001/settings", {
      settings: [{ key: "BSH.Common.Setting.ChildLock", value: true }],
    });
    await sync.sortOutLegacyTrees();
    await sync.syncAppliances();
    await settle();
    const successor = `${NS}.spueler-001.settings.childLock`;
    const commonOf = (id: string): unknown => port.adapter.objects.get(id)?.common;
    expect(port.adapter.objects.has(successor)).toBe(true);
    expect(commonOf("enum.rooms.kitchen")).toMatchObject({ members: [successor] });
    expect(commonOf("enum.functions.safety")).toMatchObject({ members: [successor] });
    expect(commonOf("alias.0.kitchen.childLock")).toMatchObject({ alias: { id: successor } });
    expect([...port.adapter.objects.keys()].filter(id => id.startsWith(`${NS}.012345678901234567`))).toEqual([]);
  });
});
