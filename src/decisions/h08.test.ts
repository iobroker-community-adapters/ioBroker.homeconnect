// Core decision H-08 (accepted 2026-10-15): the cloud cannot say which events an appliance knows — the adapter creates every
// known event of the appliance type from the first start on, so a script can be built before the event first comes.
// krobi 2026-09-30 23:47: "I want to know beforehand which events there could be, maybe I want to trigger on empty
// salt but now have to wait months until it happens". Each event is a plain boolean datapoint events.<event> in the
// channel events (krobi 2026-10-16 13:26 "x events channels instead of simply true/false datapoints", 13:36 "go").
// Where they come from (krobi 2026-12-17 12:58 "H-08 new fits"): in the app access from the appliance's own description,
// in the developer access from the catalog of its type.
import { describe, expect, it, vi } from "vitest";
import { ApplianceSync, type AccountServiceCalls, type AdapterPort } from "../lib/appliance-sync";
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

describe("H-08 the events of an appliance type exist from the first start", () => {
  it("creates the catalog events of a switched-off dishwasher as boolean datapoints, with no value claimed", async () => {
    const port = new MemoryPort();
    const sync = new ApplianceSync(port);
    port.sync = sync;
    port.appliance("HA-1", "Spueler", "Dishwasher", false);
    await sync.syncAppliances();
    await settle();
    expect(port.objects.get("spueler-1.events")?.type).toBe("channel");
    expect(port.objects.get("spueler-1.events.saltNearlyEmpty")?.type).toBe("state");
    expect(port.objects.get("spueler-1.events.saltNearlyEmpty")?.common).toMatchObject({
      type: "boolean",
      role: "indicator.alarm",
      write: false,
    });
    expect(port.states.get("spueler-1.events.saltNearlyEmpty")?.val).toBe(false);
    expect(port.objects.get("spueler-1.events.rinseAidNearlyEmpty")?.type).toBe("state");
    expect(port.objects.get("spueler-1.events.programFinished")?.type).toBe("state");
  });

  it("creates in the app access the events of the appliance's own description, not those of the catalog", async () => {
    // The first event stands in no catalog, the second in both; the catalog's salt warning is not in the description.
    const port = new AppPort([
      "Dishcare.Dishwasher.Event.OnlyInTheDescription",
      "Dishcare.Dishwasher.Event.RinseAidNearlyEmpty",
    ]);
    const sync = new ApplianceSync(port);
    port.sync = sync;
    port.appliance("HA-1", "Spueler", "Dishwasher", false);
    await sync.syncAppliances();
    await settle();
    for (const id of ["onlyInTheDescription", "rinseAidNearlyEmpty"]) {
      expect(port.objects.get(`spueler-1.events.${id}`)?.type).toBe("state");
      expect(port.objects.get(`spueler-1.events.${id}`)?.common).toMatchObject({ type: "boolean", write: false });
      expect(port.states.get(`spueler-1.events.${id}`)?.val).toBe(false);
    }
    expect(port.objects.has("spueler-1.events.saltNearlyEmpty")).toBe(false);
  });
});
