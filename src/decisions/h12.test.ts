// Core decision H-12 (accepted 2026-10-15): the sign-in part of the settings stays a React panel — it switches live with
// the sign-in state and answers at the button; the other settings are jsonConfig. krobi 2026-09-27 19:47: "in short,
// the sign-in part is React because it is better for feedback, and this part is dynamic depending on the sign-in state".
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A file of the adapter as JSON.
 *
 * @param path its path in the repository
 * @returns the content
 */
const json = (...path: string[]): Record<string, unknown> =>
  JSON.parse(readFileSync(join(process.cwd(), ...path), "utf8")) as Record<string, unknown>;

/** The controls of the settings page, by their key. */
const controls = new Map<string, Record<string, unknown>>();
const walk = (node: unknown): void => {
  if (node !== null && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (value !== null && typeof value === "object" && typeof (value as Record<string, unknown>).type === "string") {
        controls.set(key, value as Record<string, unknown>);
      }
      walk(value);
    }
  }
};
walk(json("admin", "jsonConfig.json"));

// That the panel follows the sign-in and answers at the button is proved where React runs: the guard of the panel.
describe("H-12 the sign-in part is a panel of its own, the other settings are jsonConfig", () => {
  it("shows the sign-in panel on the settings page", () => {
    const panels = [...controls.values()].filter(control => control.type === "custom").map(control => control.name);
    expect(panels).toContain("HomeConnectComponentSet/Components/SignIn");
  });

  // The decision leaves open whether the kind of access, the Client ID and the Client Secret belong to the sign-in part:
  // these three are free here. Every other setting is an ordinary control.
  it("offers every other setting as an ordinary control of jsonConfig", () => {
    const io = json("io-package.json") as { common: { adminUI?: { config?: string } }; native: object };
    expect(io.common.adminUI?.config).toBe("json");
    const settings = Object.keys(io.native).filter(key => !["accessMode", "clientID", "clientSecret"].includes(key));
    if (settings.length === 0) {
      throw new Error("the instance has no other setting — this guard has nothing to judge");
    }
    expect(settings.filter(key => (controls.get(key)?.type ?? "custom") === "custom")).toEqual([]);
  });
});
