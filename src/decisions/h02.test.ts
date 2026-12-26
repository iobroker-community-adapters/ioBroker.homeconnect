// Core decision H-02 (accepted 2026-10-15, changed 2026-11-05): BSH reports on/off as On with Standby, Off or MainsOff —
// the adapter makes it a switch (true/false) like Home Assistant home_connect; switching off sends the off value Home
// Connect names for the appliance type (Standby for oven, air conditioner, warming drawer, coffee machine, cleaning robot
// and cook processor, Off for dishwasher, cooktop and hood), for the microwave, which Home Connect lists under both, the
// off value the appliance last reported, and without a reported value and for every other type Off where the appliance
// offers it, else Standby.
// krobi 2026-09-29 19:30: "why is powerstate a text string? … and not a boolean??!?!?!?!"
// krobi 2026-11-05 19:11: "Yes" to "Should homeconnect send, when switching off, the off value Home Connect names for the
// appliance type, as in the table?"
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
  readonly writes: WriteRequest[] = [];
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
  apiWrite(req: WriteRequest): Promise<JsonResult | undefined> {
    this.writes.push(req);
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

const POWER = "BSH.Common.Setting.PowerState";
const value = (v: string): string => `BSH.Common.EnumType.PowerState.${v}`;

type Appliance = {
  port: MemoryPort;
  power: string;
  report: (tail: string) => Promise<void>;
  switchedOff: () => Promise<unknown>;
};

/**
 * An appliance of one type, read once.
 *
 * @param type its appliance type
 * @param offered the power values it offers (tails)
 * @param reported the power value it reports (tail)
 * @returns the port, the id of its power datapoint, a report over the stream, and the value a switch-off sends
 */
async function oneAppliance(type: string, offered: string[], reported: string): Promise<Appliance> {
  const port = new MemoryPort();
  const sync = new ApplianceSync(port);
  port.sync = sync;
  port.appliance("HA-1", type, type, true);
  const base = "/api/homeappliances/HA-1";
  port.answers.set(`${base}/settings`, { settings: [{ key: POWER, value: value(reported) }] });
  port.answers.set(`${base}/settings/${POWER}`, {
    key: POWER,
    value: value(reported),
    type: "BSH.Common.EnumType.PowerState",
    constraints: { allowedvalues: offered.map(value), access: "readWrite" },
  });
  await sync.syncAppliances();
  await settle();
  const power = [...port.objects.keys()].find(id => id.endsWith(".settings.powerState"));
  if (power === undefined) {
    throw new Error(`${type} has no power datapoint — this guard has nothing to judge`);
  }
  return {
    port,
    power,
    report: async tail => {
      sync.handleStreamEvent({
        event: "NOTIFY",
        id: "HA-1",
        data: JSON.stringify({ haId: "HA-1", items: [{ key: POWER, value: value(tail) }] }),
      });
      await settle();
    },
    switchedOff: async () => {
      await sync.handleWrite(`${port.namespace}.${power}`, false);
      return (port.writes.at(-1)?.body as { value?: unknown } | undefined)?.value;
    },
  };
}

const ALL = ["MainsOff", "Off", "On", "Standby"];

describe("H-02 On with Standby, Off or MainsOff is a switch; switching off follows Home Connect's table", () => {
  it.each(["Standby", "Off", "MainsOff"])("shows On with %s as a boolean", async off => {
    const { port, power, report } = await oneAppliance("Washer", ["On", off], "On");
    expect(port.objects.get(power)?.common).toMatchObject({ type: "boolean" });
    expect(port.states.get(power)?.val).toBe(true);
    await report(off);
    expect(port.states.get(power)?.val).toBe(false);
  });

  // Each appliance offers every off value and reports the other one: only the table can decide.
  it.each(["Oven", "AirConditioner", "WarmingDrawer", "CoffeeMaker", "CleaningRobot", "CookProcessor"])(
    "switches the type %s off with Standby",
    async type => {
      const { switchedOff } = await oneAppliance(type, ALL, "Off");
      expect(await switchedOff()).toBe(value("Standby"));
    },
  );

  it.each(["Dishwasher", "Hob", "Hood"])("switches the type %s off with Off", async type => {
    const { switchedOff } = await oneAppliance(type, ALL, "Standby");
    expect(await switchedOff()).toBe(value("Off"));
  });

  it("switches the microwave off with the off value it last reported", async () => {
    const { report, switchedOff } = await oneAppliance("Microwave", ["Off", "On", "Standby"], "Off");
    expect(await switchedOff()).toBe(value("Off"));
    await report("Standby");
    expect(await switchedOff()).toBe(value("Standby"));
    await report("Off");
    expect(await switchedOff()).toBe(value("Off"));
  });

  it("without a reported off value switches the microwave off with Off where it offers it, else Standby", async () => {
    expect(await (await oneAppliance("Microwave", ["Off", "On", "Standby"], "On")).switchedOff()).toBe(value("Off"));
    expect(await (await oneAppliance("Microwave", ["On", "Standby"], "On")).switchedOff()).toBe(value("Standby"));
  });

  it("switches every other type off with Off where it offers it, else Standby, whatever it reported", async () => {
    expect(await (await oneAppliance("Washer", ["Off", "On", "Standby"], "Standby")).switchedOff()).toBe(value("Off"));
    expect(await (await oneAppliance("Washer", ["On", "Standby"], "On")).switchedOff()).toBe(value("Standby"));
  });
});
