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

// adapter-core's I18n needs a running adapter; here it answers with the adapter's own English texts.
vi.mock("@iobroker/adapter-core", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const texts = JSON.parse(readFileSync(join(process.cwd(), "admin", "i18n", "en.json"), "utf8")) as Record<
    string,
    string
  >;
  const text = (key: string, ...args: unknown[]): string =>
    args.reduce<string>((filled, arg) => filled.replace("%s", String(arg)), texts[key] ?? key);
  return {
    I18n: { getTranslatedObject: (key: string, ...args: unknown[]) => ({ en: text(key, ...args) }), translate: text },
  };
});

/** One value as the cloud sends it. */
interface Item {
  key: string;
  value: unknown;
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
    settings: Item[] = [],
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
 * What values of an appliance become.
 *
 * @param type its type
 * @param values the values, as its status, its settings or its event stream brings them
 * @param values.status its status
 * @param values.settings its settings
 * @param values.events its events
 * @returns the objects, and the ids of the datapoints made of these values
 */
async function made(
  type: string,
  values: { status?: Item[]; settings?: Item[]; events?: Item[] },
): Promise<{ objects: Map<string, ioBroker.Object>; points: string[] }> {
  const read = async ({ status = [], settings = [], events = [] }: typeof values): Promise<MemoryPort> => {
    const port = new MemoryPort();
    const sync = new ApplianceSync(port);
    port.sync = sync;
    port.appliance("HA-1", "App", type, true, status, settings);
    await sync.syncAppliances();
    if (events.length > 0) {
      sync.handleStreamEvent({ event: "EVENT", id: "HA-1", data: JSON.stringify({ haId: "HA-1", items: events }) });
    }
    await settle();
    return port;
  };
  const without = await read({});
  const { objects } = await read(values);
  const points = [...objects].filter(([id, obj]) => obj.type === "state" && !without.objects.has(id)).map(([id]) => id);
  return { objects, points };
}

/**
 * The object above another one.
 *
 * @param id an id
 * @returns the id above it
 */
const above = (id: string): string => id.slice(0, id.lastIndexOf("."));

/**
 * The folders the datapoints stand in.
 *
 * @param points the ids of the datapoints
 * @returns the ids of the folders, each once
 */
const foldersOf = (points: string[]): string[] => [...new Set(points.map(above))].sort();

const zone = (n: string, position?: string): Item[] => [
  { key: `Cooking.Hob.Status.Zone.${n}.State`, value: "Cooking.Hob.EnumType.ZoneState.Active" },
  { key: `Cooking.Hob.Status.Zone.${n}.OperationState`, value: "BSH.Common.EnumType.OperationState.Run" },
  ...(position === undefined
    ? []
    : [{ key: `Cooking.Hob.Status.Zone.${n}.ZoneSelector`, value: `Cooking.Hob.EnumType.ZoneSelector.${position}` }]),
];
const favourite = (n: string, name: string): Item[] => [
  { key: `BSH.Common.Setting.Favorite.${n}.Name`, value: name },
  {
    key: `BSH.Common.Setting.Favorite.${n}.Functionality`,
    value: "BSH.Common.EnumType.Favorite.Functionality.Program",
  },
];

/** The parts the decision names, two values each: the type, what the appliance sends, and the folders they stand in. */
const PARTS: Array<[string, string, Parameters<typeof made>[1], unknown[]]> = [
  ["every cooking zone", "Hob", { status: [...zone("100"), ...zone("500")] }, ["app-1.zones.100", "app-1.zones.500"]],
  [
    "every favourite",
    "Dishwasher",
    { settings: [...favourite("001", "Glasses"), ...favourite("002", "Pots")] },
    ["app-1.favorites.001", "app-1.favorites.002"],
  ],
  [
    "a second cavity",
    "Oven",
    {
      status: [
        { key: "Cooking.Oven.Status.Cavity.002.CurrentTemperature", value: 80 },
        { key: "Cooking.Oven.Status.Cavity.002.DoorState", value: "BSH.Common.EnumType.DoorState.Closed" },
      ],
    },
    [expect.stringMatching(/^app-1\.[^.]+\.002$/)],
  ],
  [
    "a preset of a refrigerator",
    "Refrigerator",
    {
      settings: [
        { key: "Refrigeration.Common.Setting.Preset.003.Name", value: "Fish" },
        { key: "Refrigeration.Common.Setting.Preset.003.Humidity", value: 80 },
      ],
    },
    [expect.stringMatching(/^app-1\.[^.]+\.003$/)],
  ],
  [
    "a scheduled task",
    "Dishwasher",
    {
      settings: [
        { key: "BSH.Common.Setting.ScheduledTask.001.Name", value: "Evening" },
        { key: "BSH.Common.Setting.ScheduledTask.001.Enabled", value: true },
      ],
    },
    [expect.stringMatching(/^app-1\.[^.]+\.001$/)],
  ],
];

/** The parts whose channel the decision does not name: a second cavity, a preset, a scheduled task. */
const UNNAMED_KINDS = PARTS.slice(2);
/** An ordinary status and an ordinary setting: no part of an appliance, so their channels are of no part's kind. */
const ORDINARY = {
  status: [{ key: "BSH.Common.Status.RemoteControlActive", value: true }],
  settings: [{ key: "BSH.Common.Setting.ChildLock", value: false }],
};

/**
 * The English text of a name: a plain text, or one per language. Which of the two it is, is open.
 *
 * @param obj the object
 * @returns the text, empty when there is no object or no name
 */
const nameOf = (obj: ioBroker.Object | undefined): string => {
  const name = obj?.common.name;
  return (typeof name === "string" ? name : name?.en) ?? "";
};

describe("H-15 a numbered part of an appliance has a folder of its own in the channel of its kind", () => {
  it.each(PARTS)("puts %s in a folder by the appliance's number", async (_name, type, values, folders) => {
    const { points } = await made(type, values);
    expect(foldersOf(points)).toEqual(folders);
  });

  it.each(PARTS)("creates the folder of %s as an object of its own in a channel", async (_name, type, values) => {
    const { objects, points } = await made(type, values);
    for (const folder of foldersOf(points)) {
      expect(["channel", "folder"]).toContain(objects.get(folder)?.type);
      expect(objects.get(above(folder))?.type).toBe("channel");
    }
  });

  it.each(UNNAMED_KINDS)("puts the folder of %s in no channel of ordinary values", async (_name, type, values) => {
    const parts = (await made(type, values)).points;
    const { points } = await made(type, {
      status: [...ORDINARY.status, ...(values.status ?? [])],
      settings: [...ORDINARY.settings, ...(values.settings ?? [])],
    });
    const ordinary = points.filter(id => !parts.includes(id));
    if (parts.length === 0 || ordinary.length < 2) {
      throw new Error("the part or the ordinary values are missing — this case has nothing to judge");
    }
    const kinds = foldersOf(parts).map(above);
    expect(kinds.filter(channel => foldersOf(ordinary).includes(channel))).toEqual([]);
  });

  it("names the folder by the position of the part", async () => {
    const { objects } = await made("Hob", { status: zone("500", "Center") });
    expect(nameOf(objects.get("app-1.zones.500"))).toMatch(/cent(re|er)/i);
  });

  it("names the folder by the label of the part", async () => {
    const { objects } = await made("Dishwasher", { settings: favourite("002", "Glasses") });
    expect(nameOf(objects.get("app-1.favorites.002"))).toBe("Glasses");
  });

  it("leaves an event with a number a single datapoint under events", async () => {
    const { points } = await made("Dishwasher", {
      events: [
        {
          key: "BSH.Common.Event.Favorite.001.ExternalTrigger",
          value: "BSH.Common.EnumType.EventPresentState.Present",
        },
      ],
    });
    expect(foldersOf(points)).toEqual(["app-1.events"]);
  });

  it.each(["Washer", "WasherDryer"])("leaves the dosing tanks of a %s settings under settings", async type => {
    for (const tank of ["IDos1", "IDos2"]) {
      const { points } = await made(type, {
        settings: [{ key: `LaundryCare.Washer.Setting.${tank}BaseLevel`, value: 40 }],
      });
      expect(foldersOf(points)).toEqual(["app-1.settings"]);
    }
  });
});
