import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { APP_CLIENT_ID } from "./lib/app-client";

/**
 * A file of the adapter.
 *
 * @param path its path in the adapter folder
 * @returns its text
 */
const text = (...path: string[]): string => readFileSync(join(process.cwd(), ...path), "utf8");

/**
 * Every item of the settings page, whatever it lies in.
 *
 * @param node a part of the page
 * @returns the part and all below it
 */
function items(node: unknown): Array<Record<string, unknown>> {
  if (node === null || typeof node !== "object") {
    return [];
  }
  return [node as Record<string, unknown>, ...Object.values(node).flatMap(items)];
}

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

describe("the settings page", () => {
  const page: unknown = JSON.parse(text("admin", "jsonConfig.json"));

  it("is a jsonConfig page that asks for the Client ID", () => {
    const io = JSON.parse(text("io-package.json")) as { common: { adminUI?: { config?: string } } };
    expect(io.common.adminUI?.config).toBe("json");
    expect(items(page).some(item => "clientID" in item)).toBe(true);
  });

  it("holds the sign-in panel once, from the adapter's own component file", () => {
    const panels = items(page).filter(
      item => item.type === "custom" && /\/Components\/SignIn$/.test(String(item.name)),
    );
    expect(panels.map(panel => panel.url)).toEqual(["custom/customComponents.js"]);
  });

  it("offers every setting of the instance as a control of its own, the sign-in ones too (beside H-12)", () => {
    const io = JSON.parse(text("io-package.json")) as { native: object };
    const held = (key: string): unknown[] => items(page).flatMap(item => (key in item ? [item[key]] : []));
    for (const key of Object.keys(io.native)) {
      const types = held(key).map(control => (control as { type?: string }).type);
      expect([key, types]).toEqual([key, [expect.not.stringMatching(/^custom$/)]]);
    }
  });

  it("leads to the developer portal in the developer access alone (beside H-11)", () => {
    const portal = "https://developer.home-connect.com/applications/add";
    expect(linksShown(page as PageItem, { accessMode: "api" })).toContain(portal);
    expect(linksShown(page as PageItem, { accessMode: "app" })).not.toContain(portal);
  });

  it("the panel is a React component", () => {
    expect(text("src-admin", "src", "SignIn.tsx")).toMatch(/^import .* from ["']react["'];\r?$/m);
  });
});

describe("the Client IDs in the code", () => {
  it("has the one of the Home Connect app and no other", () => {
    const literals = readdirSync(join(process.cwd(), "src"), { recursive: true, encoding: "utf8" })
      .filter(file => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .flatMap(file =>
        [...text("src", file).matchAll(/["'`]([0-9A-Fa-f]{64})["'`]/g)].map(
          hit => `${file.replace(/\\/g, "/")}: ${hit[1]}`,
        ),
      );
    expect(literals).toEqual([`lib/app-client.ts: ${APP_CLIENT_ID}`]);
    expect(APP_CLIENT_ID).toBe("9B75AC9EC512F36C84256AC47D813E2C1DD0D6520DF774B020E1E6E2EB29B1F3");
  });
});
