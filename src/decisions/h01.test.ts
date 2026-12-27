// Core decision H-01 (accepted 2026-10-15): encoded appliance data is decoded into readable datapoints, never left out
// — and new encoded values are decoded too. krobi 2026-09-27 23:49: "then write it down for yourself that you must
// decode the raw data, should more of it come!"
// Which parts of a record have a datapoint is settled by the accepted datapoint tree; what is checked here is that none of
// these parts stays empty or always the same.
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
 * @returns the readable texts it makes the datapoints show, by their id, and the datapoints that show it encoded
 */
async function decoded(item: Item): Promise<{ readable: Map<string, string>; raw: string[] }> {
  const part = item.key.includes(".Setting.") ? "settings" : "status";
  const before = await shown([], []);
  const after = await (part === "settings" ? shown([], [item]) : shown([item], []));
  const made = [...after].filter(([id]) => !before.has(id)).map(([id, val]) => [id, String(val)] as const);
  const isRaw = (text: string): boolean => text.includes(item.value) || isEncoded(text);
  return {
    readable: new Map(made.filter(([, text]) => !isRaw(text))),
    raw: made.filter(([, text]) => isRaw(text)).map(([id]) => id),
  };
}

/**
 * Plays one key twice, with two contents of the same form.
 *
 * @param key the key
 * @param one the first content
 * @param two the second content
 * @returns the datapoints that show a different readable text for each content, and those that show one of them encoded
 */
async function played(key: string, one: string, two: string): Promise<{ differing: string[]; raw: string[] }> {
  const [first, second] = [await decoded({ key, value: one }), await decoded({ key, value: two })];
  return {
    differing: [...first.readable]
      .filter(([id, text]) => second.readable.has(id) && second.readable.get(id) !== text)
      .map(([id]) => id),
    raw: [...first.raw, ...second.raw],
  };
}

/** The parts of a run summary the adapter's datapoints show; a figure goes by the appliance's number for it. */
interface Summary {
  start: string;
  end: string;
  program: number;
  figures: Record<number, number>;
}

/** The last run of krobi's washer-dryer, recorded on 2026-10-10. */
const RECORDED: Summary = {
  start: "2026-10-10T06:08:20.480Z",
  end: "2026-10-10T07:53:53.882Z",
  program: 31491,
  figures: { 623: 84000, 626: 0, 628: 462, 8198: 59, 8200: 35 },
};

/**
 * A run summary as the appliance sends it.
 *
 * @param summary its parts
 * @returns the encoded value
 */
const encoded = (summary: Summary): string =>
  JSON.stringify({
    counter: 374,
    end: summary.end,
    sequence: [
      {
        configuration: { options: [], program: summary.program },
        details: Object.entries(summary.figures).map(([uid, value]) => ({ uid: Number(uid), value })),
      },
    ],
    start: summary.start,
  });

/**
 * The recorded run with one figure changed.
 *
 * @param uid the appliance's number for the figure
 * @param value its other value
 * @returns the summary
 */
const withFigure = (uid: number, value: number): Summary => ({
  ...RECORDED,
  figures: { ...RECORDED.figures, [uid]: value },
});

const DETAILS = "LaundryCare.Common.Status.Program.Details.Program02";
const MONDAY = "BSH.Common.EnumType.Weekdays.Monday";

// Every case plays one key twice. A placeholder stays the same whatever the appliance sends; a decoded value does not.
// Which datapoint shows the content, and how, is open.
describe("H-01 encoded appliance data becomes readable datapoints", () => {
  it.each<[string, string, string, string]>([
    // The first is recorded on krobi's washer-dryer (2026-09-27). The second is that list with another oldest run (program
    // 31670 instead of 31491, 40 min instead of 189): every run counts, not only the newest.
    ["which programs ran", "LaundryCare.Common.Status.Program.History.Uid", "ewN7B3u2e7Y", "e7Z7B3u2e7Y"],
    ["how long they ran", "LaundryCare.Common.Status.Program.History.EffectiveTime", "AL0A-QAMAAw", "ACgA-QAMAAw"],
  ])("decodes the program history: %s", async (_name, key, one, two) => {
    const { differing, raw } = await played(key, one, two);
    expect(differing).not.toEqual([]);
    expect(raw).toEqual([]);
  });

  // The first is recorded on krobi's washer-dryer: 93 runs finished, 95 started, 895200 s. The second is that record with
  // this one figure changed (40 finished, 300 started, 3000000 s): the other recorded ones belong to other programs.
  it.each([
    ["runs finished", "D3sHACgAXwANqOA"],
    ["runs started", "D3sHAF0BLAANqOA"],
    ["running time", "D3sHAF0AXwAtxsA"],
  ])("decodes the program details: %s", async (_name, two) => {
    const { differing, raw } = await played(DETAILS, "D3sHAF0AXwANqOA", two);
    expect(differing).not.toEqual([]);
    expect(raw).toEqual([]);
  });

  // The second is the recorded run with only this part changed: the program and the energy are those of the run recorded
  // on 2026-09-27, the others have the form of the first.
  it.each<[string, Summary]>([
    ["start", { ...RECORDED, start: "2026-10-10T03:08:20.480Z" }],
    ["end", { ...RECORDED, end: "2026-10-10T10:53:53.882Z" }],
    // Both three hours earlier: the run took as long as before, so its duration alone does not say when it was.
    ["when it was", { ...RECORDED, start: "2026-10-10T03:08:20.480Z", end: "2026-10-10T04:53:53.882Z" }],
    ["program", { ...RECORDED, program: 31670 }],
    ["water", withFigure(623, 21000)],
    ["how it ended", withFigure(626, 1)],
    ["energy", withFigure(628, 40)],
    ["detergent", withFigure(8198, 21)],
    ["softener", withFigure(8200, 5)],
  ])("decodes the run summary: %s", async (_name, other) => {
    const { differing, raw } = await played(
      "BSH.Common.Status.ProgramSessionSummary.Latest",
      encoded(RECORDED),
      encoded(other),
    );
    expect(differing).not.toEqual([]);
    expect(raw).toEqual([]);
  });

  it("decodes the error list: every error stands in one readable text", async () => {
    const key = "BSH.Common.Status.ErrorCodesList";
    const one = '{"length":2,"list":["E18","F21"]}';
    const { readable } = await decoded({ key, value: one });
    expect([...readable.values()].filter(text => text.includes("E18") && text.includes("F21"))).not.toEqual([]);
    const { differing, raw } = await played(key, one, '{"length":2,"list":["E18","F34"]}');
    expect(differing).not.toEqual([]);
    expect(raw).toEqual([]);
  });

  // The second has the form of the first; of a list only the last entry differs.
  it.each<[string, string, string, string]>([
    [
      "a program by its number",
      "BSH.Common.Setting.Favorite.001.Program",
      '{"length":1,"list":[{"program":31670}]}',
      '{"length":1,"list":[{"program":31491}]}',
    ],
    [
      "a program by its key",
      "BSH.Common.Setting.Favorite.002.Program",
      '[{"key":"LaundryCare.Washer.Program.Cotton","options":[]}]',
      '[{"key":"LaundryCare.Washer.Program.EasyCare","options":[]}]',
    ],
    [
      "a list of days",
      "BSH.Common.Setting.ScheduledTask.001.ScheduledWeekDays",
      JSON.stringify([MONDAY, "BSH.Common.EnumType.Weekdays.Friday"]),
      JSON.stringify([MONDAY, "BSH.Common.EnumType.Weekdays.Sunday"]),
    ],
    // Keys no appliance has: the adapter cannot know them, only the form of their values.
    [
      "a list of values under an unknown key",
      "BSH.Common.Status.OnlyInThisGuard.Values",
      JSON.stringify([MONDAY, "BSH.Common.EnumType.Weekdays.Friday"]),
      JSON.stringify([MONDAY, "BSH.Common.EnumType.Weekdays.Sunday"]),
    ],
    [
      "a list of texts under an unknown key",
      "BSH.Common.Status.OnlyInThisGuard.Texts",
      '["E18","F21"]',
      '["E18","F22"]',
    ],
    [
      "a list of programs under an unknown key",
      "BSH.Common.Setting.OnlyInThisGuard.Programs",
      '{"length":2,"list":[{"program":31670,"options":[]},{"program":31491,"options":[]}]}',
      '{"length":2,"list":[{"program":31670,"options":[]},{"program":31495,"options":[]}]}',
    ],
  ])("decodes an encoded value that came later, too: %s", async (_name, key, one, two) => {
    const { differing, raw } = await played(key, one, two);
    expect(differing).not.toEqual([]);
    expect(raw).toEqual([]);
  });
});
