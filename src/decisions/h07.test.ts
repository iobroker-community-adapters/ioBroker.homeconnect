// Core decision H-07 (accepted 2026-10-15): run values (remaining time, progress, program phase …) the appliance reports
// during a run are no options to set — they stand read-only under run (tree layout, krobi 2026-10-16 13:36 "go"). krobi
// 2026-09-30 21:20: "under options are
// the program status and remaining run etc., but doesn't that rather belong under status? that is no option after all."
// Second part of the sentence, following from H-15 (a numbered part of an appliance has a folder of its own): the run
// values of such a part stand read-only in that folder.
import { describe, expect, it, vi } from "vitest";
import { ApplianceSync, type AdapterPort } from "../lib/appliance-sync";
import type { WriteRequest } from "../lib/command-dispatch";
import type { JsonResult } from "../lib/http";

// adapter-core's I18n needs a running adapter; a name is not what this guard checks.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: (key: string) => ({ en: key }),
    translate: (key: string) => key,
  },
}));

/** What main hands ApplianceSync, held in memory — this guard's own copy (a guard imports no test code). */
class MemoryPort implements AdapterPort {
  readonly namespace = "homeconnect.0";
  readonly language = "en";
  readonly logs: string[] = [];
  readonly log = {
    silly: (m: string) => this.logs.push(`silly: ${m}`),
    debug: (m: string) => this.logs.push(`debug: ${m}`),
    info: (m: string) => this.logs.push(`info: ${m}`),
    warn: (m: string) => this.logs.push(`warn: ${m}`),
    error: (m: string) => this.logs.push(`error: ${m}`),
  } as unknown as ioBroker.Logger;
  readonly objects = new Map<string, ioBroker.Object>();
  readonly states = new Map<string, { val: ioBroker.StateValue; ack: boolean }>();
  readonly foreign = new Map<string, ioBroker.Object>();
  readonly answers = new Map<string, unknown>();
  readonly notReady = new Set<string>();
  readonly timers: Array<{ cb: () => void; ms: number; live: boolean }> = [];
  readonly deleted: string[] = [];
  sync: ApplianceSync | undefined;

  private rel(id: string): string | undefined {
    return id.startsWith(`${this.namespace}.`) ? id.slice(this.namespace.length + 1) : undefined;
  }
  extendObject(id: string, obj: ioBroker.PartialObject): Promise<unknown> {
    const old = this.objects.get(id) as Record<string, unknown> | undefined;
    const patch = structuredClone(obj) as Record<string, unknown>;
    this.objects.set(id, {
      ...old,
      ...patch,
      common: { ...(old?.common as object), ...(patch.common as object) },
      native: { ...(old?.native as object), ...(patch.native as object) },
    } as unknown as ioBroker.Object);
    return Promise.resolve();
  }
  setState(id: string, state: ioBroker.SettableState): Promise<unknown> {
    this.states.set(id, { val: state.val ?? null, ack: state.ack === true });
    return Promise.resolve();
  }
  setStateChanged(id: string, state: ioBroker.SettableState): Promise<unknown> {
    const held = this.states.get(id);
    if (held && held.val === state.val && held.ack === (state.ack === true)) {
      return Promise.resolve();
    }
    return this.setState(id, state);
  }
  getState(id: string): Promise<ioBroker.State | null | undefined> {
    const held = this.states.get(id);
    return Promise.resolve(held ? ({ ...held } as ioBroker.State) : null);
  }
  getObject(id: string): Promise<ioBroker.Object | null | undefined> {
    const obj = this.objects.get(id);
    return Promise.resolve(obj ? structuredClone(obj) : null);
  }
  removeObject(id: string): Promise<void> {
    this.deleted.push(id);
    this.objects.delete(id);
    this.states.delete(id);
    return Promise.resolve();
  }
  delState(id: string): Promise<void> {
    this.states.delete(id);
    return Promise.resolve();
  }
  delObjectRecursive(id: string): Promise<void> {
    this.deleted.push(id);
    for (const map of [this.objects, this.states] as Array<Map<string, unknown>>) {
      for (const key of [...map.keys()]) {
        if (key === id || key.startsWith(`${id}.`)) {
          map.delete(key);
        }
      }
    }
    return Promise.resolve();
  }
  getForeignObjects(_pattern: string, type: "state" | "device" | "channel"): Promise<Record<string, ioBroker.Object>> {
    return Promise.resolve(
      Object.fromEntries(
        [...this.objects]
          .filter(([, obj]) => obj.type === type)
          .map(([id, obj]) => [`${this.namespace}.${id}`, structuredClone(obj)]),
      ),
    );
  }
  getAdapterObjects(): Promise<Record<string, ioBroker.Object | null | undefined>> {
    return Promise.resolve(
      Object.fromEntries([...this.objects].map(([id, obj]) => [`${this.namespace}.${id}`, structuredClone(obj)])),
    );
  }
  setForeignObject(id: string, obj: ioBroker.SettableObject): Promise<unknown> {
    const rel = this.rel(id);
    if (rel === undefined) {
      this.foreign.set(id, structuredClone(obj) as ioBroker.Object);
    } else {
      this.objects.set(rel, structuredClone(obj) as ioBroker.Object);
    }
    return Promise.resolve();
  }
  getAliases(): Promise<Record<string, ioBroker.Object | null | undefined>> {
    return Promise.resolve(
      Object.fromEntries(
        [...this.foreign].filter(([id]) => id.startsWith("alias.")).map(([id, o]) => [id, structuredClone(o)]),
      ),
    );
  }
  getEnums(): Promise<Record<string, unknown>> {
    return Promise.resolve(
      Object.fromEntries(
        [...this.foreign].filter(([id]) => id.startsWith("enum.")).map(([id, o]) => [id, structuredClone(o)]),
      ),
    );
  }
  moveDatapoints(): Promise<never> {
    return Promise.reject(new Error("this guard moves nothing"));
  }
  replaceDatapoints(): Promise<never> {
    return Promise.reject(new Error("this guard replaces nothing"));
  }
  openMove(): undefined {
    return undefined;
  }
  apiGet(path: string): Promise<unknown> {
    if (this.notReady.has(path)) {
      this.sync?.noteNotReady(path);
      return Promise.resolve(undefined);
    }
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

/** One value as the cloud sends it. */
interface Item {
  key: string;
  value?: unknown;
  type?: string;
  unit?: string;
}

/**
 * An appliance with a program under way, whose program definition names the same run value.
 *
 * @param type its appliance type
 * @param item the run value it reports
 * @returns the port and the ids of every datapoint made of that value
 */
async function underWay(type: string, item: Item): Promise<{ port: MemoryPort; made: string[] }> {
  const plain = async (reported: Item[], defined: Item[]): Promise<MemoryPort> => {
    const port = new MemoryPort();
    const sync = new ApplianceSync(port);
    port.sync = sync;
    port.appliance("HA-1", "Geraet", type, true, [
      { key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Run" },
    ]);
    const program = "LaundryCare.Washer.Program.Cotton";
    port.answers.set("/api/homeappliances/HA-1/programs/available", { programs: [{ key: program }] });
    port.answers.set(`/api/homeappliances/HA-1/programs/available/${program}`, {
      key: program,
      options: [
        { key: "BSH.Common.Option.StartInRelative", type: "Int", unit: "seconds", constraints: { min: 0, max: 86400 } },
        ...defined,
      ],
    });
    await sync.syncAppliances();
    sync.handleStreamEvent({ event: "NOTIFY", id: "HA-1", data: JSON.stringify({ haId: "HA-1", items: reported }) });
    await settle();
    if (!port.objects.has("geraet-1.options.startInRelative")) {
      throw new Error("the option a user sets is missing — this guard has nothing to judge");
    }
    return port;
  };
  const without = await plain([], []);
  const port = await plain([item], [{ key: item.key, type: "Int", ...(item.unit ? { unit: item.unit } : {}) }]);
  const made = [...port.objects.keys()].filter(
    id => !without.objects.has(id) && port.objects.get(id)?.type === "state",
  );
  return { port, made };
}

const HOB_RUNS: Item = { key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Run" };
const ZONE = "Cooking.Hob.Status.Zone.500";
const ZONE_STATE: Item = { key: `${ZONE}.State`, value: "Cooking.Hob.EnumType.ZoneState.Active" };
const ZONE_RUNS: Item = { key: `${ZONE}.OperationState`, value: "BSH.Common.EnumType.OperationState.Run" };

/**
 * A hob after one round of reading and one report.
 *
 * @param status what its status read answers
 * @param reported what it reports afterwards
 * @returns the port
 */
async function hob(status: Item[], reported: Item[]): Promise<MemoryPort> {
  const port = new MemoryPort();
  const sync = new ApplianceSync(port);
  port.sync = sync;
  port.appliance("HA-1", "Geraet", "Hob", true, status);
  await sync.syncAppliances();
  sync.handleStreamEvent({ event: "NOTIFY", id: "HA-1", data: JSON.stringify({ haId: "HA-1", items: reported }) });
  await settle();
  return port;
}

/**
 * The datapoints one appliance has and the other has not.
 *
 * @param port the appliance
 * @param without the appliance to compare with
 * @returns their ids
 */
const more = (port: MemoryPort, without: MemoryPort): string[] =>
  [...port.objects.keys()].filter(id => port.objects.get(id)?.type === "state" && !without.objects.has(id));

/**
 * A hob with a program under way on one cooking zone, which already has its folder when the run value comes.
 *
 * @param item the run value the zone reports
 * @returns the port, the ids of every datapoint made of that value, and the zone's folder with a dot at its end
 */
async function zoneUnderWay(item: Item): Promise<{ port: MemoryPort; made: string[]; folder: string }> {
  const noZone = await hob([HOB_RUNS], []);
  const without = await hob([HOB_RUNS, ZONE_STATE, ZONE_RUNS], []);
  // The folder is measured, not written down: how it is named is H-15's matter, not this guard's.
  const [ofState] = more(without, await hob([HOB_RUNS, ZONE_RUNS], []));
  if (ofState === undefined) {
    throw new Error("the zone's state gives no datapoint — this guard has nothing to judge");
  }
  const folder = ofState.slice(0, ofState.lastIndexOf(".") + 1);
  if ([...noZone.objects.keys()].some(id => id.startsWith(folder))) {
    throw new Error("the zone has no folder of its own — this guard has nothing to judge");
  }
  const port = await hob([HOB_RUNS, ZONE_STATE, ZONE_RUNS], [item]);
  return { port, made: more(port, without), folder };
}

const PHASE = "LaundryCare.Washer.EnumType.ProcessPhase.Rinsing";

describe("H-07 run values stand read-only under run and are no options", () => {
  it.each<[string, string, Item]>([
    ["remaining time", "Washer", { key: "BSH.Common.Option.RemainingProgramTime", value: 600, unit: "seconds" }],
    ["progress", "Washer", { key: "BSH.Common.Option.ProgramProgress", value: 40, unit: "%" }],
    ["program phase", "Washer", { key: "LaundryCare.Washer.Option.ProcessPhase", value: PHASE }],
    ["elapsed time", "Oven", { key: "BSH.Common.Option.ElapsedProgramTime", value: 60, unit: "seconds" }],
  ])("puts the %s read-only under run, not under options", async (_name, type, item) => {
    const { port, made } = await underWay(type, item);
    const under = (channel: string): string[] => made.filter(id => id.split(".")[1] === channel);
    expect(under("run")).not.toEqual([]);
    expect(under("run").filter(id => (port.objects.get(id)?.common as ioBroker.StateCommon).write)).toEqual([]);
    expect(under("options")).toEqual([]);
  });

  it.each<[string, Item]>([
    ["remaining time", { key: `${ZONE}.RemainingProgramTime`, value: 600, unit: "seconds" }],
    ["progress", { key: `${ZONE}.ProgramProgress`, value: 40, unit: "%" }],
    ["elapsed time", { key: `${ZONE}.ElapsedProgramTime`, value: 60, unit: "seconds" }],
    ["heating progress", { key: `${ZONE}.HeatupProgress`, value: 40, unit: "%" }],
  ])("puts the %s of a cooking zone read-only in the zone's folder", async (_name, item) => {
    const { port, made, folder } = await zoneUnderWay(item);
    expect(made).not.toEqual([]);
    expect(made.filter(id => !id.startsWith(folder))).toEqual([]);
    expect(made.filter(id => (port.objects.get(id)?.common as ioBroker.StateCommon).write)).toEqual([]);
  });
});
