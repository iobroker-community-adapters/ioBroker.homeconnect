// Core decision H-06 (accepted 2026-10-15): an empty leftover object under an old appliance id (an object without a type)
// is removed by the adapter itself at start; this is no deletion because of an outage. krobi 2026-09-29 22:26, his choice
// "Weg A: aufräumen (Empfohlen)" on the leftovers such as homeconnect.0.sx87tx02ce-60.settings.powerState.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeAdapter } from "../lib/adapter-fake";

/** The installation the next adapter starts on. */
const installation: Record<"config" | "objects", Record<string, unknown>> = vi.hoisted(() => ({
  config: {},
  objects: {},
}));

// The real adapter on the fleet's stand-in for js-controller. A name is not what this guard checks, and without a data
// folder nothing reaches the disk.
vi.mock("@iobroker/adapter-core", async () => {
  const { FakeAdapter } = await import("../lib/adapter-fake.js");
  class Adapter extends FakeAdapter {
    constructor(options: object) {
      super({ ...options, name: "homeconnect", config: installation.config, objects: installation.objects });
      // The stand-in's own record of sent messages hides the adapter's method of the same name.
      Reflect.deleteProperty(this, "sent");
    }
  }
  return {
    Adapter,
    I18n: {
      init: () => Promise.resolve(),
      getTranslatedObject: (key: string) => ({ en: key }),
      translate: (key: string) => key,
    },
    getAbsoluteInstanceDataDir: () => {
      throw new Error("no data folder in this guard");
    },
  };
});

import * as mainModule from "../main";

// main.ts exports nothing by name; the class rides on the factory.
const { Homeconnect } = mainModule as unknown as { Homeconnect: new () => FakeAdapter };

/** Let the fire-and-forget chains of the adapter land. */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn++) {
    await new Promise(resolve => setTimeout(resolve, 1));
  }
};

const LEFTOVER = "homeconnect.0.sx87tx02ce-60.settings.powerState";
const APPLIANCE = {
  "homeconnect.0.sx87tx02ce-5775": { type: "device", common: { name: "Dishwasher" }, native: {} },
  "homeconnect.0.sx87tx02ce-5775.settings": { type: "channel", common: { name: "Settings" }, native: {} },
  "homeconnect.0.sx87tx02ce-5775.settings.powerState": {
    type: "state",
    common: { name: "Power", type: "boolean", role: "switch.power", read: true, write: true },
    native: {},
  },
};

describe("H-06 empty leftovers are removed at the start", () => {
  beforeEach(() => {
    installation.config = { accessMode: "api", clientID: "A".repeat(64), clientSecret: "" };
    installation.objects = { ...APPLIANCE, [LEFTOVER]: { common: {}, native: {} } };
    // Home Connect cannot be reached: whatever goes at this start goes without an answer about the appliance.
    vi.stubGlobal("fetch", () => Promise.reject(new Error("unreachable")));
  });
  afterEach(() => vi.unstubAllGlobals());

  const started = async (): Promise<string[]> => {
    const adapter = new Homeconnect();
    if (!adapter.objects.has(LEFTOVER)) {
      throw new Error("the leftover is not there before the start — this guard has nothing to judge");
    }
    await adapter.emit("ready");
    await settle();
    return [...adapter.objects.keys()];
  };

  it("removes an object without a type under an old appliance id", async () => {
    expect(await started()).not.toContain(LEFTOVER);
  });

  it("removes nothing because of an outage: an appliance that cannot be reached keeps its objects", async () => {
    expect(await started()).toEqual(expect.arrayContaining(Object.keys(APPLIANCE)));
  });
});
