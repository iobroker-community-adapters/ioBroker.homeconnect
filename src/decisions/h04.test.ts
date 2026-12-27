// Core decision H-04 (accepted with a change 2026-10-15): the appliance's connection internals never become a datapoint
// (BackendConnected, AllowBackendConnection, DeactivateWiFi, SoftwareUpdateTransactionID); the firmware is shown under
// info as the version number of DomainFw, every other version part stays out. krobi 2026-09-29 22:06: "without a
// connection to the server the appliance would not be online … what would that bring" · 2026-10-15 19:53 "h04 ok too
// - but something like the firmware version would be interesting under info" · 20:13 his choice "DomainFw, version only".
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
  value?: unknown;
}
/** What an appliance answers to the three reads that can carry a connection internal. */
interface Answers {
  status?: Item[];
  settings?: Item[];
  commands?: Item[];
}

const VERSION = "LaundryCare.Common.Status.Version.Smm";
/** The firmware of krobi's washer-dryer, 2026-09-29. */
const DOMAIN: Item = { key: `${VERSION}.DomainFw`, value: "2.5.0 17.10.2024 07:55:52" };
/** Every other version part. */
const OTHER_PARTS: Item[] = [
  { key: `${VERSION}.HcFw`, value: "2.2.0" },
  { key: `${VERSION}.UiLogicFw`, value: "1.8.0" },
  { key: `${VERSION}.OperatingSystem`, value: "65.1.9" },
];

/**
 * The tree of a washer-dryer that answers its reads with the given values, and sends them over the stream afterwards.
 *
 * @param answers what it answers besides one ordinary value per read
 * @returns the port and the ids of the appliance's tree
 */
async function washerDryer(answers: Answers): Promise<{ port: MemoryPort; ids: string[] }> {
  const port = new MemoryPort();
  const sync = new ApplianceSync(port);
  port.sync = sync;
  const status = [{ key: "BSH.Common.Status.RemoteControlActive", value: true }, ...(answers.status ?? [])];
  const settings = [{ key: "BSH.Common.Setting.ChildLock", value: false }, ...(answers.settings ?? [])];
  port.appliance("HA-1", "Wt", "WasherDryer", true, status);
  port.answers.set("/api/homeappliances/HA-1/settings", { settings });
  port.answers.set("/api/homeappliances/HA-1/commands", {
    commands: [{ key: "BSH.Common.Command.PauseProgram" }, ...(answers.commands ?? [])],
  });
  await sync.syncAppliances();
  sync.handleStreamEvent({
    event: "STATUS",
    id: "HA-1",
    data: JSON.stringify({ haId: "HA-1", items: [...status, ...settings] }),
  });
  await settle();
  const ids = [...port.objects.keys()].filter(id => id.startsWith("wt-1.")).sort();
  for (const id of ["status.remoteControlActive", "settings.childLock", "commands.pauseProgram"]) {
    if (!ids.includes(`wt-1.${id}`)) {
      throw new Error(`the ordinary value ${id} is missing — this guard has nothing to judge`);
    }
  }
  return { port, ids };
}

describe("H-04 connection internals stay out, the firmware stands under info", () => {
  it.each<[string, Answers]>([
    ["BackendConnected", { status: [{ key: "BSH.Common.Status.BackendConnected", value: true }] }],
    ["AllowBackendConnection", { settings: [{ key: "BSH.Common.Setting.AllowBackendConnection", value: true }] }],
    ["DeactivateWiFi", { commands: [{ key: "BSH.Common.Command.DeactivateWiFi" }] }],
    ["SoftwareUpdateTransactionID", { status: [{ key: "BSH.Common.Status.SoftwareUpdateTransactionID", value: 7 }] }],
  ])("makes no datapoint of %s", async (_name, answers) => {
    const without = await washerDryer({});
    expect((await washerDryer(answers)).ids).toEqual(without.ids);
  });

  it("shows the firmware as info.firmware, only the version number of DomainFw", async () => {
    const { port } = await washerDryer({ status: [DOMAIN] });
    expect(port.states.get("wt-1.info.firmware")?.val).toBe("2.5.0");
  });

  it.each([
    ["before", [DOMAIN, ...OTHER_PARTS]],
    ["after", [...OTHER_PARTS, DOMAIN]],
  ])("shows the number of DomainFw when it comes %s every other version part", async (_order, status) => {
    const { port } = await washerDryer({ status });
    expect(port.states.get("wt-1.info.firmware")?.val).toBe("2.5.0");
  });

  it("makes no datapoint of any other version part", async () => {
    const without = await washerDryer({});
    expect((await washerDryer({ status: OTHER_PARTS })).ids).toEqual(without.ids);
  });
});
