// Core decision C-01 (accepted 2026-10-15): outside a run (operation state not DelayedStart, Run, Pause or Finished) the
// remaining time and the progress show no value, like Home Assistant — 0 would claim "almost done". krobi 2026-10-15
// 20:05: "null actually says something different from 0. fine, then ok".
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

const state = (v: string): { key: string; value: string } => ({
  key: "BSH.Common.Status.OperationState",
  value: `BSH.Common.EnumType.OperationState.${v}`,
});
const REMAINING = { key: "BSH.Common.Option.RemainingProgramTime", value: 600, unit: "seconds" };
const PROGRESS = { key: "BSH.Common.Option.ProgramProgress", value: 40, unit: "%" };

/**
 * What the two datapoints show.
 *
 * @param port the port they live in
 * @returns the remaining time and the progress
 */
const shown = (port: MemoryPort): unknown[] =>
  ["remainingProgramTime", "programProgress"].map(id => port.states.get(`wt-1.run.${id}`)?.val);

/**
 * A washer-dryer in one operation state, and the way its stream sends values.
 *
 * @param operation its operation state
 * @param had the values the installation has a datapoint of already
 * @returns the port and a sender that lets the values land
 */
async function washerDryer(
  operation: string,
  ...had: Array<{ key: string; unit: string }>
): Promise<{ port: MemoryPort; send: (...items: unknown[]) => Promise<void> }> {
  const port = new MemoryPort();
  const sync = new ApplianceSync(port);
  port.sync = sync;
  port.appliance("HA-1", "Wt", "WasherDryer", true, [state(operation)]);
  await sync.syncAppliances();
  for (const { key, unit } of had) {
    const name = key.split(".").at(-1) ?? "";
    port.objects.set(`wt-1.run.${name.charAt(0).toLowerCase()}${name.slice(1)}`, {
      type: "state",
      common: {
        name,
        type: "number",
        role: "value",
        unit: unit === "seconds" ? "min" : unit,
        read: true,
        write: false,
      },
      native: { bshKey: key },
    } as unknown as ioBroker.Object);
  }
  await sync.primeFromObjects();
  await settle();
  const send = async (...items: unknown[]): Promise<void> => {
    sync.handleStreamEvent({ event: "NOTIFY", id: "HA-1", data: JSON.stringify({ haId: "HA-1", items }) });
    await settle();
  };
  return { port, send };
}

/**
 * A washer-dryer whose run shows both values, on an installation that has the two datapoints.
 *
 * @returns the port and the sender
 */
async function running(): ReturnType<typeof washerDryer> {
  const appliance = await washerDryer("Run", REMAINING, PROGRESS);
  appliance.port.states.set("wt-1.run.remainingProgramTime", { val: 10, ack: true });
  appliance.port.states.set("wt-1.run.programProgress", { val: 40, ack: true });
  return appliance;
}

describe("C-01 remaining time and progress show no value outside a run", () => {
  it.each(["DelayedStart", "Run", "Pause", "Finished"])("shows both in the operation state %s", async operation => {
    const { port, send } = await washerDryer(operation);
    await send(REMAINING, PROGRESS);
    expect(shown(port)).toEqual([10, 40]);
  });

  it.each(["Inactive", "Ready", "ActionRequired", "Aborting", "Error"])(
    "empties both in the operation state %s",
    async operation => {
      const { port, send } = await running();
      await send(state(operation));
      expect(shown(port)).toEqual([null, null]);
    },
  );

  it("keeps both empty when the appliance still sends them outside a run", async () => {
    const { port, send } = await running();
    await send(state("Ready"));
    await send(REMAINING, PROGRESS);
    expect(shown(port)).toEqual([null, null]);
  });

  it("empties both at the start when the run ended while the adapter was stopped", async () => {
    const { port } = await running();
    port.states.set("wt-1.status.operationState", { val: "ready", ack: true });
    await new ApplianceSync(port).primeFromObjects();
    await settle();
    expect(shown(port)).toEqual([null, null]);
  });
});
