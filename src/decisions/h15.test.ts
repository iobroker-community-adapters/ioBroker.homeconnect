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

const ZONE = "Cooking.Hob.Status.Zone.500";
const FAVOURITE = "BSH.Common.Setting.Favorite.001";
const ACCESS = { access: "readWrite" };

/**
 * One appliance, read once.
 *
 * @param type its type
 * @param status its status
 * @param settings its settings
 * @returns the port, with the tree the adapter built, and the ids below the appliance
 */
async function built(
  type: string,
  status: unknown[],
  settings: Setting[] = [],
): Promise<{ port: MemoryPort; below: (folder: string) => string[] }> {
  const port = new MemoryPort();
  const sync = new ApplianceSync(port);
  port.sync = sync;
  port.appliance("HA-1", "App", type, true, status, settings);
  await sync.syncAppliances();
  await settle();
  const below = (folder: string): string[] =>
    [...port.objects.keys()]
      .filter(id => id.startsWith(`app-1.${folder}.`))
      .map(id => id.slice(`app-1.${folder}.`.length))
      .sort();
  return { port, below };
}

describe("H-15 a numbered part of an appliance has a folder of its own", () => {
  it("puts every cooking zone under zones, by the appliance's number, with the 18 accepted values", async () => {
    const fields: Array<[string, unknown, string?]> = [
      ["State", "Cooking.Hob.EnumType.ZoneState.Active"],
      ["OperationState", "BSH.Common.EnumType.OperationState.Run"],
      ["PowerLevel", "Cooking.Hob.EnumType.PowerLevel.70"],
      ["ActiveProgram", "Cooking.Hob.Program.PowerLevelMode"],
      ["SelectedProgram", "Cooking.Hob.Program.PowerLevelMode"],
      ["BaseProgram", "Cooking.Hob.Program.PowerLevelMode"],
      ["ProgramName", ""],
      ["Duration", 600, "seconds"],
      ["ElapsedProgramTime", 180, "seconds"],
      ["ElapsedProgramTime.AutoCounting", true],
      ["RemainingProgramTime", 420, "seconds"],
      ["RemainingProgramTime.AutoCounting", true],
      ["ProgramProgress", 40, "%"],
      ["FryingSensorLevel", "Cooking.Hob.EnumType.FryingSensorLevel.Off"],
      ["CookingSensorLevel", "Cooking.Hob.EnumType.CookingSensorLevel.Off"],
      ["CurrentTemperature", 0, "°C"],
      ["HeatupProgress", 0, "%"],
      ["Type", "Cooking.Hob.EnumType.ZoneType.Cooking"],
      // what names the folder and what only draws the cooktop
      ["ZoneSelector", "Cooking.Hob.EnumType.ZoneSelector.Center"],
      ["Shape", "Cooking.Hob.EnumType.Shape.Round"],
      ["Position", { x: 45.4, y: 34.115, angleX: 0 }],
      ["LengthX", 240],
      ["LengthY", 240],
    ];
    const { port, below } = await built("Hob", [
      ...fields.map(([field, value, unit]) => ({ key: `${ZONE}.${field}`, value, unit })),
      { key: "Cooking.Hob.Status.Zone.100.State", value: "Cooking.Hob.EnumType.ZoneState.Off" },
    ]);
    expect(below("zones.500")).toEqual(
      [
        "activeProgram",
        "baseProgram",
        "cookingSensorLevel",
        "currentTemperature",
        "duration",
        "elapsedProgramTime",
        "elapsedProgramTimeAutoCounting",
        "fryingSensorLevel",
        "heatupProgress",
        "operationState",
        "powerLevel",
        "programName",
        "programProgress",
        "remainingProgramTime",
        "remainingProgramTimeAutoCounting",
        "selectedProgram",
        "state",
        "type",
      ].sort(),
    );
    expect(below("zones.100")).toEqual(["state"]);
    expect(port.objects.get("app-1.zones")?.type).toBe("channel");
    expect(port.objects.get("app-1.zones.500")?.type).toBe("channel");
    expect(port.states.get("app-1.zones.500.powerLevel")?.val).toBe("70");
    for (const id of below("zones.500")) {
      expect(port.objects.get(`app-1.zones.500.${id}`)?.common).toMatchObject({ read: true, write: false });
    }
    expect(below("status").filter(id => /zone/i.test(id))).toEqual([]);
  });

  it("puts every favourite under favorites, with name, action and program", async () => {
    const { port, below } = await built(
      "Dishwasher",
      [],
      [
        { key: `${FAVOURITE}.Name`, value: "", constraints: ACCESS },
        {
          key: `${FAVOURITE}.Functionality`,
          value: "BSH.Common.EnumType.Favorite.Functionality.Program",
          constraints: {
            ...ACCESS,
            allowedvalues: [
              "BSH.Common.EnumType.Favorite.Functionality.Off",
              "BSH.Common.EnumType.Favorite.Functionality.Program",
            ],
          },
        },
        {
          key: `${FAVOURITE}.Program`,
          value: [{ key: "Dishcare.Dishwasher.Program.Eco50", options: [] }],
          constraints: ACCESS,
        },
        { key: "BSH.Common.Setting.Favorite.002.Name", value: "Glasses", constraints: ACCESS },
      ],
    );
    expect(below("favorites.001")).toEqual(["action", "name", "program"]);
    expect(below("favorites.002")).toEqual(["name"]);
    expect(port.objects.get("app-1.favorites.001.name")?.common).toMatchObject({ type: "string", write: true });
    expect(port.objects.get("app-1.favorites.001.action")?.common).toMatchObject({ type: "string", write: true });
    expect(port.objects.get("app-1.favorites.001.program")?.common).toMatchObject({ type: "string", write: false });
    expect(port.states.get("app-1.favorites.001.program")?.val).toBe("eco50");
    expect(below("settings").filter(id => /favorite/i.test(id))).toEqual([]);
  });

  it("does the same for a second cavity, the presets of a refrigerator and scheduled tasks", async () => {
    const oven = await built("Oven", [{ key: "Cooking.Oven.Status.Cavity.002.CurrentTemperature", value: 80 }]);
    expect(oven.below("cavities")).toEqual(["002", "002.currentTemperature"]);
    const fridge = await built(
      "Refrigerator",
      [],
      [{ key: "Refrigeration.Common.Setting.Preset.003.Name", value: "Fish" }],
    );
    expect(fridge.below("presets")).toEqual(["003", "003.name"]);
    expect(fridge.port.objects.get("app-1.presets.003")?.common.name).toBe("Fish");
    const tasks = await built(
      "CleaningRobot",
      [],
      [{ key: "BSH.Common.Setting.ScheduledTask.001.Enabled", value: true }],
    );
    expect(tasks.below("scheduledTasks")).toEqual(["001", "001.enabled"]);
  });

  it("names the folder by the position or the label, else by its number", async () => {
    const hob = await built("Hob", [
      { key: `${ZONE}.State`, value: "Cooking.Hob.EnumType.ZoneState.Off" },
      { key: `${ZONE}.ZoneSelector`, value: "Cooking.Hob.EnumType.ZoneSelector.Center" },
      { key: "Cooking.Hob.Status.Zone.120.State", value: "Cooking.Hob.EnumType.ZoneState.Off" },
    ]);
    expect(hob.port.objects.get("app-1.zones.500")?.common.name).toEqual({ en: "zoneCenter" });
    expect(hob.port.objects.get("app-1.zones.120")?.common.name).toEqual({ en: "partZone 120" });
    const dishwasher = await built(
      "Dishwasher",
      [],
      [
        { key: `${FAVOURITE}.Name`, value: "" },
        { key: "BSH.Common.Setting.Favorite.002.Name", value: "Glasses" },
      ],
    );
    expect(dishwasher.port.objects.get("app-1.favorites.001")?.common.name).toEqual({ en: "partFavorite 1" });
    expect(dishwasher.port.objects.get("app-1.favorites.002")?.common.name).toBe("Glasses");
  });

  it("gives no folder to a number that is only part of a name, nor to a single value", async () => {
    const washer = await built(
      "Washer",
      [],
      [
        { key: "LaundryCare.Washer.Setting.IDos1BaseLevel", value: 40 },
        { key: "LaundryCare.Washer.Setting.IDos2BaseLevel", value: 40 },
      ],
    );
    expect(washer.below("settings").filter(id => /idos/i.test(id))).toEqual(["iDos1BaseLevel", "iDos2BaseLevel"]);
    const freezer = await built(
      "Freezer",
      [],
      [{ key: "Refrigeration.Common.Setting.IceMaker.001.Enabled", value: true }],
    );
    expect(freezer.port.objects.has("app-1.iceMakers")).toBe(false);
    expect(freezer.below("settings").filter(id => /icemaker/i.test(id))).toHaveLength(1);
  });

  it("leaves an event with a number a single datapoint under events", async () => {
    const port = new MemoryPort();
    const sync = new ApplianceSync(port);
    port.sync = sync;
    port.appliance("HA-1", "App", "Hood", true);
    await sync.syncAppliances();
    sync.handleStreamEvent({
      event: "EVENT",
      data: JSON.stringify({
        haId: "HA-1",
        items: [
          {
            key: "BSH.Common.Event.Favorite.001.ExternalTrigger",
            value: "BSH.Common.EnumType.EventPresentState.Present",
          },
        ],
      }),
      id: "HA-1",
    });
    await settle();
    expect(port.states.get("app-1.events.favorite001ExternalTrigger")?.val).toBe(true);
    expect([...port.objects.keys()].filter(id => id.startsWith("app-1.favorites"))).toEqual([]);
  });
});
