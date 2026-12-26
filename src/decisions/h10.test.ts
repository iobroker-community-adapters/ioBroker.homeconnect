// Core decision H-10 (accepted 2026-10-15): an unconfirmed sign-in link is renewed for at most an hour — then the adapter
// asks Home Connect for no new code until a new link is requested in the panel or the instance restarts. krobi
// 2026-09-26 20:34, his choice "Stop after 1 hour (recommended)" on "today the adapter renews it endlessly every 5
// minutes (around 290 codes a day to BSH)".
import { describe, expect, it } from "vitest";
import { AuthController, type AuthPort } from "../lib/auth-controller";
import { HomeConnectAuth, type FormPostResult, type StoredToken } from "../lib/oauth";

const DEVICE = {
  device_code: "DC",
  user_code: "1234",
  verification_uri: "https://verify",
  verification_uri_complete: "https://verify?code=1234",
  interval: 5,
  expires_in: 600,
};

const HOUR = 60 * 60_000;

/** A sign-in nobody confirms, on a clock of its own. */
class Unconfirmed {
  /** When Home Connect was asked for a link. */
  readonly asked: number[] = [];
  private now = 1_700_000_000_000;
  private readonly timers: Array<{ cb: () => void; at: number; live: boolean }> = [];

  /** An instance of the adapter's sign-in, as a start makes it. */
  instance(): AuthController {
    // Every token poll says that the code ran out, every request for a link gets a new code.
    const auth = new HomeConnectAuth(
      { clientId: "cid", clientSecret: "", baseUrl: "https://api.home-connect.com" },
      (path): Promise<FormPostResult> => {
        if (path.endsWith("device_authorization")) {
          this.asked.push(this.now);
          return Promise.resolve({ status: 200, ok: true, body: DEVICE });
        }
        return Promise.resolve({ status: 400, ok: false, body: { error: "expired_token" } });
      },
      () => this.now,
    );
    const nothing = (): Promise<void> => Promise.resolve();
    const quiet = (): void => undefined;
    const port: AuthPort = {
      log: { debug: quiet, info: quiet, warn: quiet, error: quiet, silly: quiet } as unknown as ioBroker.Logger,
      loadRefreshToken: () => Promise.resolve(undefined),
      saveToken: (_t: StoredToken) => nothing(),
      setVerificationUrl: nothing,
      setConnected: nothing,
      notify: quiet,
      setProblem: nothing,
      clearStoredLogin: nothing,
      onSignedIn: nothing,
      setTimer: (cb: () => void, ms: number) => {
        const timer = { cb, at: this.now + ms, live: true };
        this.timers.push(timer);
        return timer;
      },
      clearTimer: (handle: unknown) => {
        (handle as { live: boolean }).live = false;
      },
      setIntervalTimer: () => ({}),
      clearIntervalTimer: quiet,
      now: () => this.now,
    };
    return new AuthController(auth, port);
  }

  /**
   * Lets time pass, a minute at a time.
   *
   * @param ms how long
   */
  async pass(ms: number): Promise<void> {
    for (const end = this.now + ms; this.now < end;) {
      this.now += 60_000;
      for (const timer of this.timers.filter(t => t.live && t.at <= this.now)) {
        timer.live = false;
        timer.cb();
      }
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  }
}

describe("H-10 an unconfirmed sign-in link is renewed for at most an hour", () => {
  it("renews the link within the hour, and asks for none after it", async () => {
    const signIn = new Unconfirmed();
    const controller = signIn.instance();
    await controller.start();
    await signIn.pass(6 * HOUR);
    controller.stop();
    expect(signIn.asked.length).toBeGreaterThan(1);
    expect(signIn.asked[signIn.asked.length - 1] - signIn.asked[0]).toBeLessThanOrEqual(HOUR);
  });

  it("asks again when a new link is requested in the panel", async () => {
    const signIn = new Unconfirmed();
    const controller = signIn.instance();
    await controller.start();
    await signIn.pass(2 * HOUR);
    const before = signIn.asked.length;
    await controller.requestSignIn();
    controller.stop();
    expect(signIn.asked.length).toBe(before + 1);
  });

  it("asks again when the instance restarts", async () => {
    const signIn = new Unconfirmed();
    const controller = signIn.instance();
    await controller.start();
    await signIn.pass(2 * HOUR);
    controller.stop();
    const before = signIn.asked.length;
    const restarted = signIn.instance();
    await restarted.start();
    restarted.stop();
    expect(signIn.asked.length).toBe(before + 1);
  });
});
