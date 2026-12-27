// Core decision H-03 (accepted 2026-10-15): krobi's unit table — lifetime running time in hours (1 decimal), energy in
// kWh (2), water in litres and load in kg (1), durations in whole minutes, detergent and softener of the last run in ml
// like the machine's dosing; a write goes back in the appliance's unit. krobi 2026-09-29 19:44: "make it hours, that
// makes more sense here" · "and for electricity too kWh is the more sensible unit" · 19:46 "yes, your suggestions
// are absolutely great" · 2026-09-30 11:27 "detergent is given by the machine (dosing) in ML".
import { describe, expect, it, vi } from "vitest";
import { resolveWrite } from "../lib/command-dispatch";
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

/**
 * A run summary of the washer-dryer: 12 min 34 s, with the given figures.
 *
 * @param figures the figures by the appliance's feature numbers
 * @returns the value the cloud sends
 */
const summary = (figures: Record<number, number>): string =>
  JSON.stringify({
    counter: 359,
    start: "2026-09-27T14:35:00.000Z",
    end: "2026-09-27T14:47:34.000Z",
    sequence: [
      {
        configuration: { options: [], program: 31670 },
        details: Object.entries(figures).map(([uid, value]) => ({ uid: Number(uid), value })),
      },
    ],
  });

/**
 * A washer-dryer that reports the given values.
 *
 * @param status what its status read answers
 * @returns the value and unit a datapoint shows
 */
async function washerDryer(status: unknown[]): Promise<(id: string) => { value: unknown; unit: unknown }> {
  const port = new MemoryPort();
  const sync = new ApplianceSync(port);
  port.sync = sync;
  port.appliance("HA-1", "Wt", "WasherDryer", true, status);
  await sync.syncAppliances();
  await settle();
  return id => ({ value: port.states.get(`wt-1.${id}`)?.val, unit: port.objects.get(`wt-1.${id}`)?.common.unit });
}

/**
 * Whether a value is a duration in whole minutes. Rounding up or down is open.
 *
 * @param value what the datapoint shows
 * @param seconds the measured duration
 * @returns whether it is a whole number less than a minute beside the measured duration
 */
const isWholeMinutesOf = (value: unknown, seconds: number): boolean =>
  Number.isInteger(value) && Math.abs(Number(value) - seconds / 60) < 1;

describe("H-03 the unit table", () => {
  it("shows the lifetime running time in h with one decimal", async () => {
    const shown = await washerDryer([
      // krobi's washer-dryer, 2026-09-29: 2,011,440 s
      { key: "BSH.Common.Status.Program.All.Time.Effective", value: 2_011_440, unit: "seconds" },
    ]);
    expect(shown("counters.programAllTimeEffective")).toEqual({ value: 558.7, unit: "h" });
  });

  it("shows energy in kWh with two decimals, in total and of the last run", async () => {
    const shown = await washerDryer([
      { key: "BSH.Common.Status.Program.All.Energy.Consumed", value: 139_858, unit: "Wh" },
      { key: "BSH.Common.Status.ProgramSessionSummary.Latest", value: summary({ 628: 1_234 }) },
    ]);
    expect(shown("counters.programAllEnergyConsumed")).toEqual({ value: 139.86, unit: "kWh" });
    expect(shown("history.latest.energy")).toEqual({ value: 1.23, unit: "kWh" });
  });

  it("shows the water consumed in total in l with one decimal", async () => {
    const shown = await washerDryer([
      { key: "BSH.Common.Status.Program.All.Water.Consumed", value: 12_171_460, unit: "ml" },
    ]);
    expect(shown("counters.programAllWaterConsumed")).toEqual({ value: 12171.5, unit: "l" });
  });

  it("shows the water of the last run in l with one decimal", async () => {
    const shown = await washerDryer([
      { key: "BSH.Common.Status.ProgramSessionSummary.Latest", value: summary({ 623: 35_940 }) },
    ]);
    expect(shown("history.latest.water")).toEqual({ value: 35.9, unit: "l" });
  });

  it("shows the load in kg with one decimal", async () => {
    const shown = await washerDryer([
      { key: "LaundryCare.Common.Option.LoadRecommendation", value: 4_560, unit: "gram" },
    ]);
    expect(shown("run.loadRecommendation")).toEqual({ value: 4.6, unit: "kg" });
  });

  it("shows durations in whole minutes, of the program under way and of the last run", async () => {
    const shown = await washerDryer([
      { key: "BSH.Common.Status.OperationState", value: "BSH.Common.EnumType.OperationState.Run" },
      { key: "BSH.Common.Option.RemainingProgramTime", value: 9_100, unit: "seconds" },
      { key: "BSH.Common.Status.ProgramSessionSummary.Latest", value: summary({}) },
    ]);
    for (const [id, seconds] of [
      ["run.remainingProgramTime", 9_100],
      ["history.latest.duration", 754],
    ] as const) {
      const { value, unit } = shown(id);
      expect({ id, value, whole: isWholeMinutesOf(value, seconds), unit }).toEqual({
        id,
        value,
        whole: true,
        unit: "min",
      });
    }
  });

  it("shows detergent and softener of the last run in ml", async () => {
    const shown = await washerDryer([
      { key: "BSH.Common.Status.ProgramSessionSummary.Latest", value: summary({ 8198: 21, 8200: 35 }) },
    ]);
    expect(shown("history.latest.detergent")).toEqual({ value: 21, unit: "ml" });
    expect(shown("history.latest.softener")).toEqual({ value: 35, unit: "ml" });
  });

  it("writes back in the appliance's unit", () => {
    const request = resolveWrite({
      haId: "HA-1",
      channel: "settings",
      id: "alarmClock",
      bshKey: "BSH.Common.Setting.AlarmClock",
      value: 30,
    });
    expect((request?.body as { value?: unknown } | undefined)?.value).toBe(1800);
  });
});
