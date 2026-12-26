// Core decision H-11 (accepted 2026-10-15, changed 2026-11-10): in the developer access every user creates his own Client
// ID in the Home Connect developer portal. The app access (beta) uses the public client of the Home Connect app. There is
// no shared Client ID of the adapter, that is no developer account of its own at BSH.
// krobi 2026-09-26 22:19 on asking BSH for a shared one (the contract needs a business): "I have no business and will not
// register one for this, so strike it". 2026-11-10 10:48: "the shared client id would be a developer account for an app at
// BSH, and has nothing to do with the users' individual accounts". 2026-11-10 10:50: "Yes, change H-11 like this".
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeAdapter } from "../lib/adapter-fake";
import { appAuthorizeUrl } from "../lib/app-client";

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

/** The public client of the Home Connect app. */
const APP_CLIENT = "9B75AC9EC512F36C84256AC47D813E2C1DD0D6520DF774B020E1E6E2EB29B1F3";
/** The Client ID a user created in the developer portal. */
const OWN_CLIENT = "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF";

/** One element of the settings page. */
interface PageItem {
  href?: string;
  hidden?: string;
  items?: Record<string, PageItem>;
}

/**
 * The addresses the settings page links to.
 *
 * @param item the page or a part of it
 * @param data the settings the page shows
 * @returns the addresses of the links a user sees with these settings
 */
const linksShown = (item: PageItem, data: Record<string, unknown>): string[] => {
  if (item.hidden !== undefined && runInNewContext(item.hidden, { data }) === true) {
    return [];
  }
  return [item.href ?? [], ...Object.values(item.items ?? {}).map(part => linksShown(part, data))].flat();
};

describe("H-11 the user's own Client ID in the developer access, the app's public client in the app access", () => {
  /** The Client ID of every request that went out. */
  const asked: Array<string | null> = [];
  beforeEach(() => {
    asked.length = 0;
    installation.objects = {};
    vi.stubGlobal("fetch", (_url: unknown, init?: { body?: string }) => {
      asked.push(new URLSearchParams(init?.body).get("client_id"));
      return Promise.resolve(new Response("{}", { status: 503 }));
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("developer access: signs in with the Client ID the user entered", async () => {
    installation.config = { accessMode: "api", clientID: OWN_CLIENT, clientSecret: "" };
    await new Homeconnect().emit("ready");
    await settle();
    expect(asked).toEqual([OWN_CLIENT]);
  });

  it("developer access: the settings lead to the portal, where users create their own Client ID", () => {
    const page = JSON.parse(readFileSync(join(process.cwd(), "admin/jsonConfig.json"), "utf8")) as PageItem;
    expect(linksShown(page, { accessMode: "api" })).toContain("https://developer.home-connect.com/applications/add");
  });

  it("developer access: has no Client ID of the adapter to fall back on", async () => {
    const io = JSON.parse(readFileSync(join(process.cwd(), "io-package.json"), "utf8")) as {
      native: Record<string, unknown>;
    };
    expect(io.native.clientID).toBe("");
    // A new instance as it is shipped: without a Client ID of the user nothing is asked.
    installation.config = { ...io.native, accessMode: "api", clientID: "" };
    await new Homeconnect().emit("ready").catch((end: unknown) => {
      if ((end as Error).name !== "FakeTermination") {
        throw end;
      }
    });
    await settle();
    expect(asked).toEqual([]);
  });

  it("app access: opens the sign-in page with the public client of the Home Connect app", () => {
    const link = appAuthorizeUrl("https://api.home-connect.com", "verifier", "state", "nonce");
    expect(new URL(link).searchParams.get("client_id")).toBe(APP_CLIENT);
  });

  it("app access: signs in with the public client of the Home Connect app", async () => {
    installation.config = { accessMode: "app", clientID: OWN_CLIENT, clientSecret: "" };
    const adapter = new Homeconnect();
    await adapter.emit("ready");
    await adapter.emit("message", { command: "appSignInLink", message: {}, from: "admin" });
    const address = "hcauth://auth/prod?code=THE-CODE";
    await adapter.emit("message", { command: "appSignInComplete", message: { address }, from: "admin" });
    expect(asked).toEqual([APP_CLIENT]);
  });
});
