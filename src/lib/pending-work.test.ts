import { describe, expect, it } from "vitest";
import { PendingWork } from "./pending-work";

describe("PendingWork", () => {
  it("has nothing to wait for at first", async () => {
    await expect(new PendingWork().settled()).resolves.toBeUndefined();
  });

  it("hands the work back and waits for it, also when it fails", async () => {
    const pending = new PendingWork();
    let fail = (_e: Error): void => undefined;
    const work = new Promise<void>((_resolve, reject) => (fail = reject));
    expect(pending.follow(work)).toBe(work);
    let settled = false;
    const wait = pending.settled().then(() => (settled = true));
    await new Promise(resolve => setImmediate(resolve));
    expect(settled).toBe(false);
    fail(new Error("no"));
    await expect(work).rejects.toThrow("no");
    await wait;
    expect(settled).toBe(true);
  });

  it("waits for work that starts while it waits", async () => {
    const pending = new PendingWork();
    const order: string[] = [];
    const later = async (): Promise<void> => {
      await new Promise(resolve => setImmediate(resolve));
      order.push("second");
    };
    void pending.follow(
      new Promise<void>(resolve => setImmediate(resolve)).then(() => {
        order.push("first");
        void pending.follow(later());
      }),
    );
    await pending.settled();
    expect(order).toEqual(["first", "second"]);
  });
});
