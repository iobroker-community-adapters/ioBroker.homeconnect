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

/** One value as the cloud sends it. */
interface Item {
  key: string;
  value: string;
}

/**
 * The values a washer-dryer shows.
 *
 * @param status what its status read answers
 * @param settings what its settings read answers
 * @returns the value of every datapoint that has one, by its id
 */
async function shown(status: Item[], settings: Item[]): Promise<Map<string, unknown>> {
  const port = new MemoryPort();
  const sync = new ApplianceSync(port);
  port.sync = sync;
  port.appliance("HA-1", "Wt", "WasherDryer", true, status);
  port.answers.set("/api/homeappliances/HA-1/settings", { settings });
  await sync.syncAppliances();
  await settle();
  return new Map(
    [...port.states].map(([id, state]) => [id, state.val] as const).filter(([, val]) => val !== null && val !== ""),
  );
}

/**
 * Whether a text is still encoded: a list or an object as JSON, or a piece of one with a key in it (`"length":`).
 * Brackets alone say nothing: how a readable text is written is open.
 *
 * @param text what a datapoint shows
 * @returns whether it is encoded
 */
function isEncoded(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null;
  } catch {
    return /"[^"]*"\s*:/.test(text);
  }
}

/**
 * What an encoded value of an appliance becomes.
 *
 * @param item the encoded value
 * @returns the datapoints that show something because of it, those of them that show it encoded, and the readable texts
 */
async function decoded(item: Item): Promise<{ readable: string[]; raw: string[]; texts: string[] }> {
  const part = item.key.includes(".Setting.") ? "settings" : "status";
  const before = await shown([], []);
  const after = await (part === "settings" ? shown([], [item]) : shown([item], []));
  const made = [...after].filter(([id]) => !before.has(id));
  const isRaw = (val: unknown): boolean => String(val).includes(item.value) || isEncoded(String(val));
  const readable = made.filter(([, val]) => !isRaw(val));
  return {
    readable: readable.map(([id]) => id),
    raw: made.filter(([, val]) => isRaw(val)).map(([id]) => id),
    texts: readable.map(([, val]) => String(val)),
  };
}

/** The run summary of krobi's washer-dryer (2026-09-27). */
const SUMMARY =
  '{"counter":359,"end":"2026-09-27T14:47:59.859Z","sequence":[{"configuration":{"options":[],"program":31670},"details":[{"uid":623,"value":35900},{"uid":626,"value":1},{"uid":628,"value":40},{"uid":8198,"value":21}]}],"start":"2026-09-27T14:35:55.271Z"}';

describe("H-01 encoded appliance data becomes readable datapoints", () => {
  it.each<[string, string, string]>([
    ["program history: which programs", "LaundryCare.Common.Status.Program.History.Uid", "ewN7B3u2e7Y"],
    ["program history: how long they ran", "LaundryCare.Common.Status.Program.History.EffectiveTime", "AL0A-QAMAAw"],
    ["program details", "LaundryCare.Common.Status.Program.Details.Program01", "D3sHAF0AXwANqOA"],
    ["run summary", "BSH.Common.Status.ProgramSessionSummary.Latest", SUMMARY],
  ])("decodes the %s", async (_name, key, value) => {
    const { readable, raw } = await decoded({ key, value });
    expect(readable).not.toEqual([]);
    expect(raw).toEqual([]);
  });

  it("decodes the error list: every error stands in one readable text", async () => {
    const { raw, texts } = await decoded({
      key: "BSH.Common.Status.ErrorCodesList",
      value: '{"length":2,"list":["E18","F21"]}',
    });
    expect(texts.filter(text => text.includes("E18") && text.includes("F21"))).not.toEqual([]);
    expect(raw).toEqual([]);
  });

  it.each<[string, string, string]>([
    ["a program by its number", "BSH.Common.Setting.Favorite.001.Program", '{"length":1,"list":[{"program":31670}]}'],
    [
      "a program by its key",
      "BSH.Common.Setting.Favorite.002.Program",
      '[{"key":"LaundryCare.Washer.Program.Cotton","options":[]}]',
    ],
    [
      "a list of days",
      "BSH.Common.Setting.ScheduledTask.001.ScheduledWeekDays",
      '["BSH.Common.EnumType.Weekdays.Monday","BSH.Common.EnumType.Weekdays.Friday"]',
    ],
    // Keys no appliance has: the adapter cannot know them, only the form of their values.
    [
      "a list of values under an unknown key",
      "BSH.Common.Status.OnlyInThisGuard.Values",
      '["BSH.Common.EnumType.Weekdays.Monday","BSH.Common.EnumType.Weekdays.Friday"]',
    ],
    ["a list of texts under an unknown key", "BSH.Common.Status.OnlyInThisGuard.Texts", '["E18","F21"]'],
    [
      "a list of programs under an unknown key",
      "BSH.Common.Setting.OnlyInThisGuard.Programs",
      '{"length":1,"list":[{"program":31670,"options":[]}]}',
    ],
  ])("decodes an encoded value that came later, too: %s", async (_name, key, value) => {
    const { readable, raw } = await decoded({ key, value });
    expect(readable).not.toEqual([]);
    expect(raw).toEqual([]);
  });
});
