// Core decision H-13 (accepted 2026-10-15): right after switching on, an appliance answers "not ready" for a moment; the
// adapter reads it again after 30, 60 and 120 s itself, and gives up on debug only. krobi 2026-09-23 21:37, his choice
// "debug (Empfohlen)" for the give-up line.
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
  /** The time that passed, in ms. */
  now = 0;
  readonly timers: Array<{ cb: () => void; at: number; live: boolean }> = [];
  readonly deleted: string[] = [];
  readonly asked: string[] = [];
  /** How many lines the log had each time an appliance answered "not ready". */
  readonly refusedAt: number[] = [];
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
  async apiGet(path: string): Promise<unknown> {
    this.asked.push(path);
    if (this.notReady.has(path)) {
      // The answer comes after the request went out: what the adapter logs while asking is no reaction to it.
      await Promise.resolve();
      this.refusedAt.push(this.logs.length);
      this.sync?.noteNotReady(path);
      return undefined;
    }
    return structuredClone(this.answers.get(path));
  }
  errorBudgetLeft(): boolean {
    return true;
  }
  apiWrite(_req: WriteRequest): Promise<JsonResult | undefined> {
    return Promise.resolve({ status: 204, ok: true, data: null } as unknown as JsonResult);
  }
  setTimer(cb: () => void, ms: number): unknown {
    const timer = { cb, at: this.now + ms, live: true };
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
 * A dishwasher that is switched on and answers "not ready" from then on, until the adapter waits for nothing more.
 *
 * @returns when it was read again, in seconds after it was switched on; what the log said since then; and of the lines
 * that name the appliance those of the giving up
 */
async function neverReady(): Promise<{ reads: number[]; lines: string[]; givingUp: string[] }> {
  const port = new MemoryPort();
  const sync = new ApplianceSync(port);
  port.sync = sync;
  port.appliance("HA-1", "Spueler", "Dishwasher", false);
  await sync.syncAppliances();
  await settle();
  const status = "/api/homeappliances/HA-1/status";
  port.notReady.add(status);
  const start = port.logs.length;
  sync.handleStreamEvent({ event: "CONNECTED", id: "HA-1", data: JSON.stringify({ haId: "HA-1" }) });
  await settle();
  const asked = (): number => port.asked.filter(path => path === status).length;
  if (asked() !== 1) {
    throw new Error("the appliance was not read when it was switched on — this guard has nothing to judge");
  }
  const reads: number[] = [];
  // Until no timer is open any more; one that comes again and again is followed for an hour.
  for (;;) {
    const [next] = port.timers.filter(timer => timer.live).sort((a, b) => a.at - b.at);
    if (next === undefined || next.at > 3_600_000) {
      break;
    }
    const askedSoFar = asked();
    next.live = false;
    port.now = next.at;
    next.cb();
    await settle();
    if (asked() > askedSoFar) {
      reads.push(port.now / 1000);
    }
  }
  // The first answer came when it was switched on, the fourth to the third read after that. A line that stood after an
  // earlier answer too is no giving up; numbers are not compared ("attempt 2 of 3" and "attempt 3 of 3" are one line).
  const [first, , , fourth = Infinity] = port.refusedAt;
  const said = (line: string): string => line.replace(/\d+/g, "#");
  const before = new Set(port.logs.slice(first, fourth).map(said));
  const givingUp = port.logs.slice(fourth).filter(line => /spueler|HA-1/i.test(line) && !before.has(said(line)));
  return { reads, lines: port.logs.slice(start), givingUp };
}

describe("H-13 an appliance that is not ready is read again, quietly", () => {
  it("reads it again after 30, 60 and 120 s", async () => {
    const { reads } = await neverReady();
    // The three times one after the other, or all three from the switching on: the decision leaves both open.
    const waits = reads.map((at, n) => at - (reads[n - 1] ?? 0));
    expect([waits, reads]).toContainEqual([30, 60, 120]);
  });

  it("does so without a warning, from the switching on to the end", async () => {
    const { lines } = await neverReady();
    expect(lines.filter(line => /^(warn|error): /.test(line))).toEqual([]);
  });

  it("logs the giving up on debug only", async () => {
    const { givingUp } = await neverReady();
    expect(givingUp).not.toEqual([]);
    expect(givingUp.filter(line => !line.startsWith("debug: "))).toEqual([]);
  });
});
