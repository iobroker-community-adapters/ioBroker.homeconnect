// Core decision H-15 (krobi 2026-12-16 10:54 "good, is accepted"; the cooking zones 09:29 "yes I accept it like that",
// the favourites 10:52 "favourites fit now"): a part of an appliance whose number is a segment of its own in the Home
// Connect key and that has several values gets a folder of its own in the channel of its kind — every cooking zone under
// `zones`, every favourite under `favorites`, a second cavity, the presets of a refrigerator and scheduled tasks alike.
// Its id is the appliance's number, its name the position or the label. Events stay single datapoints under `events`.
// The dosing tanks of a washer and a washer-dryer stay settings (10:46 "no, dosing stays as it is").
import { describe, expect, it, vi } from "vitest";
import { ApplianceSync, type AdapterPort } from "../lib/appliance-sync";
import type { WriteRequest } from "../lib/command-dispatch";
import type { JsonResult } from "../lib/http";

// adapter-core's I18n needs a running adapter; a name is not what this guard checks.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    getTranslatedObject: (key: string, ...args: string[]) => ({ en: [key, ...args].join(" ") }),
    translate: (key: string) => key,
  },
}));

/** One entry of the settings list. */
interface Setting {
  key: string;
  value: unknown;
  constraints?: { access?: string; allowedvalues?: string[] };
}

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
   * @param settings what its settings read answers
   */
  appliance(
    haId: string,
    name: string,
    type: string,
    connected: boolean,
    status: unknown[] = [],
    settings: Setting[] = [],
  ): void {
    const list = (this.answers.get("/api/homeappliances") as { homeappliances: unknown[] } | undefined)?.homeappliances;
    this.answers.set("/api/homeappliances", {
      homeappliances: [...(list ?? []), { haId, name, type, enumber: name, connected }],
    });
    const base = `/api/homeappliances/${haId}`;
    this.answers.set(`${base}/status`, { status });
    this.answers.set(`${base}/settings`, { settings });
    for (const setting of settings) {
      this.answers.set(`${base}/settings/${setting.key}`, setting);
    }
    this.answers.set(`${base}/commands`, { commands: [] });
    this.answers.set(`${base}/programs/available`, { programs: [] });
  }
}

/** Let the fire-and-forget chains of the sync land. */
const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 5));

/**
 * One appliance, read once.
 *
 * @param type its type
 * @param status its status
 * @param settings its settings
 * @returns the ids of a channel below the appliance, and the name of a folder
 */
async function built(
  type: string,
  status: unknown[],
  settings: Setting[] = [],
): Promise<{ below: (channel: string) => string[]; nameOf: (id: string) => unknown }> {
  const port = new MemoryPort();
  const sync = new ApplianceSync(port);
  port.sync = sync;
  port.appliance("HA-1", "App", type, true, status, settings);
  await sync.syncAppliances();
  await settle();
  const below = (channel: string): string[] =>
    [...port.objects.keys()]
      .filter(id => id.startsWith(`app-1.${channel}.`))
      .map(id => id.slice(`app-1.${channel}.`.length))
      .sort();
  return { below, nameOf: id => port.objects.get(`app-1.${id}`)?.common.name };
}

const zone = (n: string, state: string): { key: string; value: string } => ({
  key: `Cooking.Hob.Status.Zone.${n}.State`,
  value: `Cooking.Hob.EnumType.ZoneState.${state}`,
});

describe("H-15 a numbered part of an appliance has a folder of its own in the channel of its kind", () => {
  it("puts every cooking zone under zones, by the appliance's number", async () => {
    const { below } = await built("Hob", [
      zone("500", "Active"),
      { key: "Cooking.Hob.Status.Zone.500.OperationState", value: "BSH.Common.EnumType.OperationState.Run" },
      zone("100", "Off"),
    ]);
    expect(below("zones")).toEqual(["100", "100.state", "500", "500.operationState", "500.state"]);
  });

  it("puts every favourite under favorites, by the appliance's number", async () => {
    const { below } = await built(
      "Dishwasher",
      [],
      [
        { key: "BSH.Common.Setting.Favorite.001.Name", value: "Glasses" },
        { key: "BSH.Common.Setting.Favorite.002.Name", value: "Pots" },
      ],
    );
    expect(below("favorites")).toEqual(["001", "001.name", "002", "002.name"]);
  });

  it("puts a second cavity in a folder of its own", async () => {
    const { below } = await built("Oven", [
      { key: "Cooking.Oven.Status.Cavity.002.CurrentTemperature", value: 80 },
      { key: "Cooking.Oven.Status.Cavity.002.DoorState", value: "BSH.Common.EnumType.DoorState.Closed" },
    ]);
    expect(below("cavities")).toEqual(["002", "002.currentTemperature", "002.doorState"]);
  });

  it("puts the presets of a refrigerator in folders of their own", async () => {
    const { below } = await built(
      "Refrigerator",
      [],
      [
        { key: "Refrigeration.Common.Setting.Preset.003.Name", value: "Fish" },
        { key: "Refrigeration.Common.Setting.Preset.003.Humidity", value: 80 },
      ],
    );
    expect(below("presets")).toEqual(["003", "003.humidity", "003.name"]);
  });

  it("puts scheduled tasks in folders of their own", async () => {
    const { below } = await built(
      "CleaningRobot",
      [],
      [
        { key: "BSH.Common.Setting.ScheduledTask.001.Name", value: "Kitchen" },
        { key: "BSH.Common.Setting.ScheduledTask.001.Enabled", value: true },
      ],
    );
    expect(below("scheduledTasks")).toEqual(["001", "001.enabled", "001.name"]);
  });

  it("names the folder by the position of the part", async () => {
    const { nameOf } = await built("Hob", [
      zone("500", "Off"),
      { key: "Cooking.Hob.Status.Zone.500.ZoneSelector", value: "Cooking.Hob.EnumType.ZoneSelector.Center" },
    ]);
    expect(nameOf("zones.500")).toEqual({ en: "zoneCenter" });
  });

  it("names the folder by the label of the part", async () => {
    const favourite = { key: "BSH.Common.Setting.Favorite.002.Name", value: "Glasses" };
    const { nameOf } = await built("Dishwasher", [], [favourite]);
    expect(nameOf("favorites.002")).toBe("Glasses");
  });

  it("gives a part with a single value no folder", async () => {
    const maker = { key: "Refrigeration.Common.Setting.IceMaker.001.Enabled", value: true };
    const { below } = await built("Freezer", [], [maker]);
    expect(below("iceMakers")).toEqual([]);
    expect(below("settings").filter(id => /icemaker/i.test(id))).toHaveLength(1);
  });

  it("leaves an event with a number a single datapoint under events", async () => {
    const { below } = await built("Hood", []);
    expect(below("events").filter(id => /favorite/i.test(id))).toEqual([
      "favorite001ExternalTrigger",
      "favorite002ExternalTrigger",
    ]);
    expect(below("favorites")).toEqual([]);
  });

  it.each(["Washer", "WasherDryer"])("leaves the dosing tanks of a %s settings under settings", async type => {
    const { below } = await built(
      type,
      [],
      [
        { key: "LaundryCare.Washer.Setting.IDos1BaseLevel", value: 40 },
        { key: "LaundryCare.Washer.Setting.IDos2BaseLevel", value: 40 },
      ],
    );
    expect(below("settings")).toEqual(["iDos1BaseLevel", "iDos2BaseLevel"]);
  });
});
