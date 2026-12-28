// Core decision H-08 (accepted 2026-10-15): the events of an appliance are there from the first start on — in the app access
// those of the appliance's own description, in the developer access those the catalog names for its type. The cloud cannot
// say which events an appliance knows, and a script is to be built before the event first comes.
// krobi 2026-09-30 23:47: "I want to know beforehand which events there could be, maybe I want to trigger on empty
// salt but now have to wait months until it happens"; 2026-12-17 12:58 on where they come from: "H-08 new fits".
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ApplianceSync, type AccountServiceCalls, type AdapterPort } from "../lib/appliance-sync";
import { EVENT_CATALOG } from "../lib/device-catalog";
import { statePathForKey } from "../lib/value-transformer";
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

/** The same in the app access: the account hands out the appliance's own description, and nothing else. */
class AppPort extends MemoryPort {
  /** @param described the event keys the description lists */
  constructor(private readonly described: string[]) {
    super();
  }
  services(): AccountServiceCalls {
    const nothing = (): Promise<undefined> => Promise.resolve(undefined);
    return {
      description: () => Promise.resolve({ events: this.described, keys: new Set(this.described) }),
      favorites: nothing,
      notifications: nothing,
      recommendedStart: nothing,
      dryRecommendation: nothing,
      pictures: nothing,
      picture: nothing,
    };
  }
}

/** Let the fire-and-forget chains of the sync land. */
const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 5));

/**
 * The objects of a switched-off appliance's events after the very first start.
 *
 * @param port the access it is read through
 * @param type its appliance type
 * @returns the objects below `events`, by their id there
 */
async function eventObjects(port: MemoryPort, type: string): Promise<Map<string, ioBroker.Object>> {
  const sync = new ApplianceSync(port);
  port.sync = sync;
  port.appliance("HA-1", "Geraet", type, false);
  await sync.syncAppliances();
  await settle();
  return new Map(
    [...port.objects]
      .filter(([id]) => id.startsWith("geraet-1.events."))
      .map(([id, obj]) => [id.slice("geraet-1.events.".length), obj]),
  );
}

/**
 * The events a switched-off appliance has after the very first start.
 *
 * @param port the access it is read through
 * @param type its appliance type
 * @returns the ids below `events`
 */
const eventsOf = async (port: MemoryPort, type: string): Promise<string[]> =>
  [...(await eventObjects(port, type)).keys()].sort();

const idOf = (key: string): string => statePathForKey(key).id;

/** Events of a dishwasher's own description: the first stands in no catalog, the second in both. */
const DESCRIBED = ["Dishcare.Dishwasher.Event.OnlyInTheDescription", "Dishcare.Dishwasher.Event.RinseAidNearlyEmpty"];

/**
 * The sections of a documentation file that speak of events, without the changelog.
 *
 * @param path its path in the repository
 * @returns their texts, each with its heading
 */
const eventSections = (...path: string[]): string[] =>
  readFileSync(join(process.cwd(), ...path), "utf8")
    .split(/^## Changelog/m)[0]
    .split(/^(?=#{1,6} )/m)
    .filter(text => /\bevents?\b|ereignis/i.test(text));

/** What README and docs have to say, and how each statement is recognised in English and in German. */
const DOCUMENTED: Record<string, RegExp> = {
  "the events are there from the first start on":
    /\b(?:from|on|at) (?:the|its) (?:very )?first start\b|\bstarts? for the first time\b|\b(?:ab dem|vom|beim|seit dem) (?:aller)?ersten Start\b|\bzum ersten Mal startet\b/i,
  "developer access: those of the catalog": /\b(?:from|of|in|aus|im|des)\b[^.;,]{0,60}?(?:catalog|katalog)/i,
  "app access: those of the appliance's own description":
    /\b(?:from|of|in)\b[^.;]{0,40}?\bown description\b|\b(?:aus|in) (?:der|ihrer|seiner) eigenen Beschreibung\b/i,
};

describe("H-08 the events of an appliance are there from the first start", () => {
  it.each(["Dishwasher", "FridgeFreezer"])(
    "developer access: a %s has the events the catalog names for its type",
    async type => {
      const named = EVENT_CATALOG[type].map(idOf).sort();
      if (named.length === 0) {
        throw new Error(`the catalog names no event for ${type} — this guard has nothing to judge`);
      }
      expect(await eventsOf(new MemoryPort(), type)).toEqual(named);
    },
  );

  it("app access: an appliance has the events of its own description, not those of the catalog", async () => {
    expect(await eventsOf(new AppPort(DESCRIBED), "Dishwasher")).toEqual(DESCRIBED.map(idOf).sort());
  });

  it.each<[string, () => MemoryPort]>([
    ["developer access", () => new MemoryPort()],
    ["app access", () => new AppPort(DESCRIBED)],
  ])("%s: each event is a boolean state of its own, directly in the channel events", async (_name, access) => {
    const port = access();
    const events = await eventObjects(port, "Dishwasher");
    expect([...events.keys()]).not.toEqual([]);
    expect(port.objects.get("geraet-1.events")?.type).toBe("channel");
    expect([...events].filter(([, obj]) => ["channel", "folder", "device"].includes(obj.type))).toEqual([]);
    expect(
      [...events].filter(([id, obj]) => id.includes(".") || obj.type !== "state" || obj.common.type !== "boolean"),
    ).toEqual([]);
  });

  // In which of the files, in which language and how it is divided is open.
  it("README and docs say where the events come from, and that they are there from the first start on", () => {
    const texts = [["README.md"], ["docs", "en", "README.md"], ["docs", "de", "README.md"]].flatMap(path =>
      eventSections(...path),
    );
    const unsaid = Object.keys(DOCUMENTED).filter(what => !texts.some(text => DOCUMENTED[what].test(text)));
    expect(unsaid).toEqual([]);
  });
});
