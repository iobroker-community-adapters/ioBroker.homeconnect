// Core decision H-01 (accepted 2026-10-15): encoded appliance data is decoded into readable datapoints, never left out
// — and new encoded values are decoded too. krobi 2026-09-27 23:49: "then write it down for yourself that you must
// decode the raw data, should more of it come!"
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

/** The run summary of krobi's washer-dryer (2026-09-27): 12 min, 35.9 l of water. */
const SUMMARY =
  '{"counter":359,"end":"2026-09-27T14:47:59.859Z","sequence":[{"configuration":{"options":[],"program":31670},"details":[{"uid":623,"value":35900},{"uid":626,"value":1},{"uid":628,"value":40},{"uid":8198,"value":21}]}],"start":"2026-09-27T14:35:55.271Z"}';

/** One value as the cloud sends it. */
interface Item {
  key: string;
  value: unknown;
}

/**
 * An appliance that reports encoded values.
 *
 * @param type its appliance type
 * @param status what its status read answers
 * @param settings what its settings read answers
 * @returns the port, the sync, and the readable value under an id
 */
async function reporting(
  type: string,
  status: Item[],
  settings: Item[] = [],
): Promise<{ sync: ApplianceSync; shown: (id: string) => unknown }> {
  const port = new MemoryPort();
  const sync = new ApplianceSync(port);
  port.sync = sync;
  port.appliance("HA-1", "Wt", type, true, status);
  port.answers.set("/api/homeappliances/HA-1/settings", { settings });
  await sync.syncAppliances();
  await settle();
  return { sync, shown: id => port.states.get(`wt-1.${id}`)?.val };
}

describe("H-01 encoded appliance data becomes readable datapoints", () => {
  it("decodes the program history: the programs and how long they ran", async () => {
    const { shown } = await reporting("WasherDryer", [
      { key: "LaundryCare.Common.Status.Program.History.Uid", value: "ewN7B3u2e7Y" },
      { key: "LaundryCare.Common.Status.Program.History.EffectiveTime", value: "AL0A-QAMAAw" },
    ]);
    expect(shown("history.latest.program")).toBe("spin");
    expect(shown("history.thirdLatest.program")).toBe("cotton");
    expect(shown("history.latest.duration")).toBe(12);
    expect(shown("history.thirdLatest.duration")).toBe(249);
  });

  it("decodes the program details: how often a program ran and for how long", async () => {
    const { shown } = await reporting("WasherDryer", [
      { key: "LaundryCare.Common.Status.Program.Details.Program01", value: "D3sHAF0AXwANqOA" },
    ]);
    expect(shown("statistics.cotton.completed")).toBe(93);
    expect(shown("statistics.cotton.started")).toBe(95);
    expect(shown("statistics.cotton.runtime")).toBe(248.7);
  });

  it("decodes the run summary: duration and consumption of the last run", async () => {
    const { shown } = await reporting("WasherDryer", [
      { key: "BSH.Common.Status.ProgramSessionSummary.Latest", value: SUMMARY },
    ]);
    expect(shown("history.latest.duration")).toBe(12);
    expect(shown("history.latest.water")).toBe(35.9);
  });

  it("decodes the error list: the fault codes", async () => {
    const { shown } = await reporting("WasherDryer", [
      { key: "BSH.Common.Status.ErrorCodesList", value: '{"length":2,"list":["E18","F21"]}' },
    ]);
    expect(shown("status.errorCodes")).toBe("E18, F21");
  });

  it("decodes a value that came later: the program stored in a favourite, by its number or by its key", async () => {
    const { shown } = await reporting(
      "WasherDryer",
      [],
      [
        { key: "BSH.Common.Setting.Favorite.001.Program", value: '{"length":1,"list":[{"program":31670}]}' },
        {
          key: "BSH.Common.Setting.Favorite.002.Program",
          value: '[{"key":"LaundryCare.Washer.Program.Cotton","options":[]}]',
        },
      ],
    );
    expect(shown("favorites.001.program")).toBe("spin");
    expect(shown("favorites.002.program")).toBe("cotton");
  });

  it("decodes a value that came later: the weekdays of a scheduled task", async () => {
    const { shown } = await reporting(
      "CleaningRobot",
      [],
      [
        {
          key: "BSH.Common.Setting.ScheduledTask.001.ScheduledWeekDays",
          value: '["BSH.Common.EnumType.WeekDay.Monday","BSH.Common.EnumType.WeekDay.Friday"]',
        },
      ],
    );
    expect(shown("scheduledTasks.001.scheduledWeekDays")).toBe("Monday, Friday");
  });

  it("decodes a form that came later: a record the stream hands over as an object", async () => {
    const { sync, shown } = await reporting("WasherDryer", []);
    sync.handleStreamEvent({
      event: "STATUS",
      id: "HA-1",
      data: JSON.stringify({
        items: [{ key: "BSH.Common.Status.ProgramSessionSummary.Latest", value: JSON.parse(SUMMARY) as unknown }],
      }),
    });
    await settle();
    expect(shown("history.latest.duration")).toBe(12);
  });
});
