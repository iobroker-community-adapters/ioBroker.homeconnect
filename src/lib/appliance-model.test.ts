import { describe, expect, it } from "vitest";
import { metaSignature } from "./appliance-model";

describe("metaSignature", () => {
  it("does not depend on the order a value list is stored in", () => {
    const native = { bshKey: "BSH.Common.Status.DoorState" };
    const stored = metaSignature({ type: "string", states: { open: "Open", closed: "Closed" } }, native);
    expect(metaSignature({ type: "string", states: { closed: "Closed", open: "Open" } }, native)).toBe(stored);
    expect(metaSignature({ type: "string", states: { closed: "Shut", open: "Open" } }, native)).not.toBe(stored);
  });
});
