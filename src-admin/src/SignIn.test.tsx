import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type React from "react";
import { I18n, Utils } from "@iobroker/gui-components";
import type { ConfigGenericProps } from "@iobroker/json-config";

import SignIn, { isRefusal, userCodeOf } from "./SignIn";

/** A promise with its resolve/reject handles, for answers that arrive late. */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface Socket {
  getState: ReturnType<typeof vi.fn>;
  subscribeState: ReturnType<typeof vi.fn>;
  unsubscribeState: ReturnType<typeof vi.fn>;
  sendTo: ReturnType<typeof vi.fn>;
}

/** The parts of the panel the tests drive (private members, reached through a cast). */
interface Panel {
  componentDidMount(): Promise<void>;
  componentWillUnmount(): void;
  runTest(): Promise<void>;
  runAction(command: "requestSignIn" | "resetLogin"): Promise<void>;
  openAppPage(): Promise<void>;
  finishAppSignIn(): Promise<void>;
  renderItem(): React.JSX.Element;
  setState: ReturnType<typeof vi.fn>;
  state: Record<string, unknown>;
}

function makePanel(socket: Socket, options: { data?: Record<string, unknown>; alive?: boolean } = {}): Panel {
  const props = {
    oContext: { adapterName: "homeconnect", instance: 0, socket },
    schema: {},
    data: options.data ?? {},
    attr: "signIn",
    themeType: "light",
    alive: options.alive ?? false,
  } as unknown as ConfigGenericProps;
  const panel = new SignIn(props) as unknown as Panel;
  panel.setState = vi.fn();
  return panel;
}

function makeSocket(): Socket {
  return {
    getState: vi.fn(() => Promise.resolve({ val: "" })),
    subscribeState: vi.fn(() => Promise.resolve()),
    unsubscribeState: vi.fn(),
    sendTo: vi.fn(() => Promise.resolve({ result: "ok" })),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The part of the panel's state a test sets before it renders. */
type PanelState = { url?: string; signedIn?: boolean; connected?: boolean; lastError?: string; pasted?: string };

/**
 * A panel in the given sign-in state, rendered once (its setState is a spy, so nothing re-renders).
 *
 * @param data the instance settings the panel reads (`accessMode`)
 * @param state the sign-in state to render
 * @returns the rendered panel
 */
function renderPanel(data: Record<string, unknown>, state: PanelState): Panel {
  const panel = makePanel(makeSocket(), { data, alive: true });
  panel.state = { ...panel.state, ...state };
  render(panel.renderItem());
  return panel;
}

/** The sign-in page the adapter publishes in the app access — a code in it must never show as a device-flow code. */
const APP_LINK =
  "https://api.home-connect.com/security/oauth/authorize?client_id=X&redirect_uri=https%3A%2F%2Fqr.home-connect.com%2Fauthorize%2Fprod%2F&user_code=ABCD-1234";

describe("SignIn: copying the sign-in link", () => {
  it("copies it on an admin opened over plain http, where the browser offers no clipboard of its own", () => {
    const copied = vi.spyOn(Utils, "copyToClipboard").mockReturnValue(true);
    renderPanel({}, { url: "https://verify?code=1234" });
    fireEvent.click(screen.getByText(I18n.t("hc_copyLink")));
    expect(copied.mock.calls).toEqual([["https://verify?code=1234"]]);
  });
});

describe("SignIn — 2026-11-10: the Home Connect app access (beta)", () => {
  it("app mode shows the paste field and no user code", () => {
    renderPanel({ accessMode: "app" }, { url: APP_LINK });
    expect(screen.getByTestId("hc-app-paste")).toBeInTheDocument();
    expect(screen.getByTestId("hc-app-link")).toHaveAttribute("href", APP_LINK);
    expect(screen.queryByTestId("hc-user-code")).toBeNull();
    expect(screen.queryByText(I18n.t("hc_signInPrompt"))).toBeNull();
  });

  it('app mode derives "sign-in needed" from the states', () => {
    renderPanel({ accessMode: "app" }, { url: "", signedIn: false, lastError: "Unknown" });
    expect(screen.getByText(I18n.t("hc_appSignInNeeded"))).toBeInTheDocument();
    expect(screen.getByTestId("hc-app-open")).toBeEnabled();
    expect(screen.queryByTestId("hc-request-link")).toBeNull();
    expect(screen.queryByTestId("hc-app-paste")).toBeNull();
  });

  it("a refusal in app mode points to a new sign-in, never to the developer portal", () => {
    renderPanel({ accessMode: "app" }, { url: "", signedIn: false, lastError: "invalid_grant: Refresh token expired" });
    expect(screen.getByText(I18n.t("hc_appProblem"))).toBeInTheDocument();
    expect(screen.getByText(I18n.t("hc_problemAnswer", "invalid_grant: Refresh token expired"))).toBeInTheDocument();
    expect(screen.queryByText(I18n.t("hc_problem_loginRevoked"))).toBeNull();
  });

  it("the open button asks appSignInLink and opens the answer in a new tab", async () => {
    const socket = makeSocket();
    socket.sendTo.mockReturnValue(Promise.resolve({ result: APP_LINK }));
    const tab = { opener: {} as unknown };
    const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    const panel = makePanel(socket, { data: { accessMode: "app" }, alive: true });
    await panel.openAppPage();
    expect(socket.sendTo).toHaveBeenCalledWith("homeconnect.0", "appSignInLink", {});
    expect(open).toHaveBeenCalledWith(APP_LINK, "_blank");
    expect(tab.opener).toBeNull();
    expect(panel.setState).toHaveBeenCalledWith({ url: APP_LINK });
    expect(panel.setState).toHaveBeenLastCalledWith({ acting: false });
  });

  it("a blocked tab still leaves the page as a link in the panel", async () => {
    const socket = makeSocket();
    socket.sendTo.mockReturnValue(Promise.resolve({ result: APP_LINK }));
    vi.spyOn(window, "open").mockReturnValue(null);
    const panel = makePanel(socket, { data: { accessMode: "app" }, alive: true });
    await panel.openAppPage();
    expect(panel.setState).toHaveBeenCalledWith({ url: APP_LINK });
  });

  it("the finish button sends appSignInComplete with the pasted address", async () => {
    const socket = makeSocket();
    socket.sendTo.mockReturnValue(Promise.resolve({ result: "Signed in to Home Connect." }));
    const panel = makePanel(socket, { data: { accessMode: "app" }, alive: true });
    panel.state = { ...panel.state, pasted: "https://qr.home-connect.com/authorize/prod/?code=abc&state=s" };
    await panel.finishAppSignIn();
    expect(socket.sendTo).toHaveBeenCalledWith("homeconnect.0", "appSignInComplete", {
      address: "https://qr.home-connect.com/authorize/prod/?code=abc&state=s",
    });
    expect(panel.setState).toHaveBeenCalledWith({
      actionAnswer: { ok: true, text: "Signed in to Home Connect." },
      pasted: "",
    });
    expect(panel.setState).toHaveBeenLastCalledWith({ acting: false });
  });

  it("an error answer is shown verbatim and keeps what was pasted", async () => {
    const socket = makeSocket();
    socket.sendTo.mockReturnValue(Promise.resolve({ error: "no sign-in link is open — request a new one" }));
    const panel = makePanel(socket, { data: { accessMode: "app" }, alive: true });
    panel.state = { ...panel.state, pasted: "https://qr.home-connect.com/authorize/prod/?code=abc" };
    await panel.finishAppSignIn();
    expect(panel.setState).toHaveBeenCalledWith({
      actionAnswer: { ok: false, text: "no sign-in link is open — request a new one" },
    });
    expect(panel.setState).not.toHaveBeenCalledWith(expect.objectContaining({ pasted: "" }));
  });

  it("an open-page refusal is shown verbatim and opens no tab", async () => {
    const socket = makeSocket();
    socket.sendTo.mockReturnValue(
      Promise.resolve({ error: "The instance runs with the developer access — save the settings first." }),
    );
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const panel = makePanel(socket, { data: { accessMode: "app" }, alive: true });
    await panel.openAppPage();
    expect(open).not.toHaveBeenCalled();
    expect(panel.setState).toHaveBeenCalledWith({
      actionAnswer: { ok: false, text: "The instance runs with the developer access — save the settings first." },
    });
    expect(panel.setState).toHaveBeenLastCalledWith({ acting: false });
  });

  it("typing into the paste field keeps a draft; finishing waits for something pasted", () => {
    const panel = renderPanel({ accessMode: "app" }, { url: APP_LINK, pasted: "" });
    expect(screen.getByTestId("hc-app-finish")).toBeDisabled();
    const input = screen.getByTestId("hc-app-paste").querySelector("input");
    expect(input).not.toBeNull();
    fireEvent.change(input!, { target: { value: "https://qr.home-connect.com/authorize/prod/?code=abc" } });
    expect(panel.setState).toHaveBeenCalledWith({ pasted: "https://qr.home-connect.com/authorize/prod/?code=abc" });
  });

  it("an answer after the close renders nothing", async () => {
    const socket = makeSocket();
    const late = deferred<{ result: string }>();
    socket.sendTo.mockReturnValue(late.promise);
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const panel = makePanel(socket, { data: { accessMode: "app" }, alive: true });
    const opening = panel.openAppPage();
    panel.setState.mockClear();
    panel.componentWillUnmount();
    late.resolve({ result: APP_LINK });
    await opening;
    expect(panel.setState).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it("the answer to the pasted address after the close renders nothing", async () => {
    const socket = makeSocket();
    const late = deferred<{ result: string }>();
    socket.sendTo.mockReturnValue(late.promise);
    const panel = makePanel(socket, { data: { accessMode: "app" }, alive: true });
    const finishing = panel.finishAppSignIn();
    panel.setState.mockClear();
    panel.componentWillUnmount();
    late.resolve({ result: "Signed in to Home Connect." });
    await finishing;
    expect(panel.setState).not.toHaveBeenCalled();
  });

  it("the developer access renders as before: the code, no paste field", () => {
    renderPanel({}, { url: "https://api.home-connect.com/security/oauth/device_verify?user_code=ABCD-1234" });
    expect(screen.getByTestId("hc-user-code").textContent).toBe("ABCD-1234");
    expect(screen.queryByTestId("hc-app-paste")).toBeNull();
    expect(screen.queryByTestId("hc-app-open")).toBeNull();
  });
});

describe("SignIn — 2026-09-24: nothing happens after the panel closed", () => {
  it("reads that finish after the close neither render nor subscribe", async () => {
    const socket = makeSocket();
    const late = deferred<{ val: unknown }>();
    socket.getState.mockReturnValue(late.promise);
    const panel = makePanel(socket);
    const mounted = panel.componentDidMount();
    panel.componentWillUnmount();
    late.resolve({ val: "https://example.invalid/verify" });
    await mounted;
    expect(panel.setState).not.toHaveBeenCalled();
    expect(socket.subscribeState).not.toHaveBeenCalled();
  });

  it("reads that fail after the close do not subscribe either", async () => {
    const socket = makeSocket();
    const late = deferred<{ val: unknown }>();
    socket.getState.mockReturnValue(late.promise);
    const panel = makePanel(socket);
    const mounted = panel.componentDidMount();
    panel.componentWillUnmount();
    late.reject(new Error("socket closed"));
    await mounted;
    expect(socket.subscribeState).not.toHaveBeenCalled();
  });

  it("a failed read on an open panel still subscribes", async () => {
    const socket = makeSocket();
    socket.getState.mockReturnValue(Promise.reject(new Error("no such state")));
    const panel = makePanel(socket);
    await panel.componentDidMount();
    expect(socket.subscribeState).toHaveBeenCalledTimes(4);
  });

  it("reads on an open panel render and subscribe", async () => {
    const socket = makeSocket();
    const panel = makePanel(socket);
    await panel.componentDidMount();
    expect(panel.setState).toHaveBeenCalledWith({ url: "", connected: false, signedIn: false, lastError: "" });
    expect(socket.subscribeState).toHaveBeenCalledTimes(4);
  });

  it("a test answer after the close renders nothing", async () => {
    const socket = makeSocket();
    const late = deferred<{ result: string }>();
    socket.sendTo.mockReturnValue(late.promise);
    const panel = makePanel(socket);
    const test = panel.runTest();
    panel.setState.mockClear();
    panel.componentWillUnmount();
    late.resolve({ result: "Connected." });
    await test;
    expect(panel.setState).not.toHaveBeenCalled();
  });

  it("a test that fails after the close renders nothing", async () => {
    const socket = makeSocket();
    const late = deferred<never>();
    socket.sendTo.mockReturnValue(late.promise);
    const panel = makePanel(socket);
    const test = panel.runTest();
    panel.setState.mockClear();
    panel.componentWillUnmount();
    late.reject(new Error("socket closed"));
    await test;
    expect(panel.setState).not.toHaveBeenCalled();
  });
});

describe("SignIn — 2026-09-24: the connection test always ends", () => {
  it("shows the adapter's answer and leaves the testing state", async () => {
    const socket = makeSocket();
    socket.sendTo.mockReturnValue(Promise.resolve({ result: "Connected: 3 appliances." }));
    const panel = makePanel(socket);
    await panel.runTest();
    expect(panel.setState).toHaveBeenCalledWith({ testResult: { ok: true, text: "Connected: 3 appliances." } });
    expect(panel.setState).toHaveBeenLastCalledWith({ testing: false });
  });

  it("shows the adapter's error verbatim", async () => {
    const socket = makeSocket();
    socket.sendTo.mockReturnValue(Promise.resolve({ error: "Not signed in." }));
    const panel = makePanel(socket);
    await panel.runTest();
    expect(panel.setState).toHaveBeenCalledWith({ testResult: { ok: false, text: "Not signed in." } });
  });

  it("a failing socket shows the error text", async () => {
    const socket = makeSocket();
    socket.sendTo.mockReturnValue(Promise.reject(new Error("socket closed")));
    const panel = makePanel(socket);
    await panel.runTest();
    expect(panel.setState).toHaveBeenCalledWith({ testResult: { ok: false, text: "socket closed" } });
    expect(panel.setState).toHaveBeenLastCalledWith({ testing: false });
  });

  it("no answer within 70 s says so instead of testing forever", async () => {
    vi.useFakeTimers();
    const socket = makeSocket();
    socket.sendTo.mockReturnValue(new Promise(() => undefined));
    const panel = makePanel(socket);
    const test = panel.runTest();
    await vi.advanceTimersByTimeAsync(69_999);
    expect(panel.setState).not.toHaveBeenCalledWith({ testing: false });
    await vi.advanceTimersByTimeAsync(1);
    await test;
    expect(panel.setState).toHaveBeenCalledWith({ testResult: { ok: false, text: I18n.t("hc_noAnswer") } });
    expect(panel.setState).toHaveBeenLastCalledWith({ testing: false });
  });
});

describe("SignIn — 2026-09-26: the code, the refusal and the sign-in actions", () => {
  it("reads the code out of the sign-in link", () => {
    expect(userCodeOf("https://api.home-connect.com/security/oauth/device_verify?user_code=ABCD-1234")).toBe(
      "ABCD-1234",
    );
    expect(userCodeOf("https://api.home-connect.com/security/oauth/device_verify")).toBeUndefined();
    expect(userCodeOf("not a url")).toBeUndefined();
    expect(userCodeOf("")).toBeUndefined();
  });

  it("shows a refusal only when there is one — not while all is well or nothing was asked yet", () => {
    expect(isRefusal("unauthorized_client: Invalid client id")).toBe(true);
    expect(isRefusal("")).toBe(false);
    expect(isRefusal("Unknown")).toBe(false);
    expect(isRefusal("  ")).toBe(false);
  });

  it("reads and follows the last sign-in problem", async () => {
    const socket = makeSocket();
    socket.getState.mockImplementation((id: string) =>
      Promise.resolve({ val: id.endsWith("auth.lastError") ? "invalid_client" : "" }),
    );
    const panel = makePanel(socket);
    await panel.componentDidMount();
    expect(panel.setState).toHaveBeenCalledWith(expect.objectContaining({ lastError: "invalid_client" }));
    expect(socket.subscribeState).toHaveBeenCalledWith("homeconnect.0.auth.lastError", expect.any(Function));
    panel.componentWillUnmount();
    expect(socket.unsubscribeState).toHaveBeenCalledWith("homeconnect.0.auth.lastError", expect.any(Function));
  });

  it("asks the adapter for a new link and shows its answer", async () => {
    const socket = makeSocket();
    socket.sendTo.mockReturnValue(Promise.resolve({ result: "A new sign-in link was requested." }));
    const panel = makePanel(socket);
    await panel.runAction("requestSignIn");
    expect(socket.sendTo).toHaveBeenCalledWith("homeconnect.0", "requestSignIn", {});
    expect(panel.setState).toHaveBeenCalledWith({
      acting: true,
      actionAnswer: null,
      confirmReset: false,
      actionOf: "signIn",
    });
    expect(panel.setState).toHaveBeenCalledWith({
      actionAnswer: { ok: true, text: "A new sign-in link was requested." },
    });
    expect(panel.setState).toHaveBeenLastCalledWith({ acting: false });
  });

  it("shows the adapter's error for a reset it cannot do", async () => {
    const socket = makeSocket();
    socket.sendTo.mockReturnValue(
      Promise.resolve({ error: "No Client ID configured — enter it above and save first." }),
    );
    const panel = makePanel(socket);
    await panel.runAction("resetLogin");
    expect(socket.sendTo).toHaveBeenCalledWith("homeconnect.0", "resetLogin", {});
    expect(panel.setState).toHaveBeenCalledWith({
      actionAnswer: { ok: false, text: "No Client ID configured — enter it above and save first." },
    });
  });

  it("an action whose answer arrives after the close renders nothing", async () => {
    const socket = makeSocket();
    const late = deferred<{ result: string }>();
    socket.sendTo.mockReturnValue(late.promise);
    const panel = makePanel(socket);
    const action = panel.runAction("requestSignIn");
    panel.setState.mockClear();
    panel.componentWillUnmount();
    late.resolve({ result: "A new sign-in link was requested." });
    await action;
    expect(panel.setState).not.toHaveBeenCalled();
  });

  it("an action with no answer within 70 s says so", async () => {
    vi.useFakeTimers();
    const socket = makeSocket();
    socket.sendTo.mockReturnValue(new Promise(() => undefined));
    const panel = makePanel(socket);
    const action = panel.runAction("resetLogin");
    await vi.advanceTimersByTimeAsync(70_000);
    await action;
    expect(panel.setState).toHaveBeenCalledWith({ actionAnswer: { ok: false, text: I18n.t("hc_noAnswer") } });
    expect(panel.setState).toHaveBeenLastCalledWith({ acting: false });
  });
});

describe("SignIn — 2026-12-26: every button has its answer beside it", () => {
  const ANSWER = "The adapter's answer.";
  type Listener = (id: string, state: { val: unknown }) => void;

  /**
   * The panel as the settings page mounts it.
   *
   * @param accessMode the access the settings choose
   * @param states the sign-in states by their id below the instance
   * @returns a writer for the sign-in states the panel follows, and a press on one of its buttons
   */
  async function mounted(
    accessMode: string,
    states: Record<string, unknown> = {},
  ): Promise<{ write: (id: string, val: unknown) => Promise<void>; press: (id: string) => Promise<void> }> {
    const listeners = new Map<string, Listener>();
    const socket = {
      getState: (id: string) => Promise.resolve({ val: states[id.replace("homeconnect.0.", "")] ?? "" }),
      subscribeState: (id: string, listener: Listener) => {
        listeners.set(id, listener);
        return Promise.resolve();
      },
      unsubscribeState: (id: string) => void listeners.delete(id),
      sendTo: () => Promise.resolve({ error: ANSWER }),
    };
    const landed = (change: () => void): Promise<void> =>
      act(async () => {
        change();
        await new Promise(resolve => setTimeout(resolve, 5));
      });
    const props = {
      oContext: { adapterName: "homeconnect", instance: 0, socket },
      schema: {},
      data: { accessMode },
      attr: "_signin",
      themeType: "light",
      alive: true,
    } as unknown as ConfigGenericProps;
    render(<SignIn {...props} />);
    await screen.findByTestId("hc-signin");
    await landed(() => undefined);
    return {
      write: (id, val) => landed(() => listeners.get(`homeconnect.0.${id}`)?.(id, { val })),
      press: id => landed(() => void fireEvent.click(screen.getByTestId(id))),
    };
  }

  /** The panel's two areas: the sign-in with its steps above, the connection test and the reset below. */
  const area = (): "sign-in" | "actions" | undefined => {
    const answer = screen.getByText(ANSWER);
    if (screen.getByTestId("hc-status").contains(answer)) {
      return "sign-in";
    }
    return screen.getByTestId("hc-test-connection").parentElement?.parentElement?.contains(answer)
      ? "actions"
      : undefined;
  };

  it("the link of the developer access", async () => {
    const { press } = await mounted("api");
    await press("hc-request-link");
    expect(area()).toBe("sign-in");
  });

  it("the page of the app access", async () => {
    const { press } = await mounted("app");
    await press("hc-app-open");
    expect(area()).toBe("sign-in");
  });

  it("the finish of the app access", async () => {
    const { press } = await mounted("app", { "auth.verificationUrl": APP_LINK });
    const input = screen.getByTestId("hc-app-paste").querySelector("input");
    fireEvent.change(input!, { target: { value: "https://qr.home-connect.com/authorize/prod/?code=abc" } });
    await press("hc-app-finish");
    expect(area()).toBe("sign-in");
  });

  it("the connection test, and no other button stands nearer to it (beside H-12)", async () => {
    const { press } = await mounted("api");
    await press("hc-test-connection");
    expect(area()).toBe("actions");
    // How far the answer stands from a button: the steps up from it to the first area that holds both.
    const apart = (button: HTMLElement): number => {
      let steps = 0;
      for (let at: HTMLElement | null = screen.getByText(ANSWER); at && !at.contains(button); at = at.parentElement) {
        steps++;
      }
      return steps;
    };
    const pressed = apart(screen.getByTestId("hc-test-connection"));
    expect(screen.getAllByRole("button").filter(button => apart(button) < pressed)).toEqual([]);
  });

  it("the reset", async () => {
    const { press } = await mounted("api");
    await press("hc-reset");
    await press("hc-reset-yes");
    expect(area()).toBe("actions");
  });

  it("an answer stays in its place when the sign-in state moves on and the pressed button goes", async () => {
    const { press, write } = await mounted("api");
    await press("hc-request-link");
    await write("auth.verificationUrl", "https://verify.example/?user_code=ABCD-1234");
    expect(screen.queryByTestId("hc-request-link")).toBeNull();
    expect(area()).toBe("sign-in");
    await write("auth.signedIn", true);
    expect(area()).toBe("sign-in");
    await write("info.connection", true);
    expect(area()).toBe("sign-in");
  });

  it("a second answer takes the place of the first: one action, one answer", async () => {
    const { press } = await mounted("api");
    await press("hc-request-link");
    await press("hc-reset");
    await press("hc-reset-yes");
    expect(screen.getAllByText(ANSWER)).toHaveLength(1);
    expect(area()).toBe("actions");
  });
});

describe("SignIn — 2026-12-27: the settings stay with the settings page", () => {
  type Listener = (id: string, state: { val: unknown }) => void;
  const LINK = "https://verify.example/?user_code=ABCD-1234";

  /**
   * Lets what the panel waits for land, and the panel draw itself.
   *
   * @param change what happens first
   */
  const landed = (change?: () => void): Promise<void> =>
    act(async () => {
      change?.();
      await new Promise(resolve => setTimeout(resolve, 5));
    });

  /**
   * Types into every field of the panel and presses every button, also those that come up while doing so.
   *
   * @returns how many buttons it pressed
   */
  async function useEverything(): Promise<number> {
    const pressed = new Set<string | null>();
    for (;;) {
      for (const field of screen.queryAllByRole("textbox")) {
        await landed(() => void fireEvent.change(field, { target: { value: "typed" } }));
      }
      const next = screen
        .queryAllByRole<HTMLButtonElement>("button")
        .find(button => !button.disabled && !pressed.has(button.textContent));
      if (next === undefined) {
        return pressed.size;
      }
      pressed.add(next.textContent);
      await landed(() => void fireEvent.click(next));
    }
  }

  it.each(["api", "app"])(
    "changes no setting, whatever is pressed or typed in it: access %s (beside H-12)",
    async accessMode => {
      vi.spyOn(window, "open").mockReturnValue(null);
      const listeners = new Map<string, Listener>();
      const onChange = vi.fn();
      const saved = vi.fn(() => Promise.resolve());
      const socket = {
        getState: () => Promise.resolve({ val: "" }),
        subscribeState: (id: string, listener: Listener) => {
          listeners.set(id, listener);
          return Promise.resolve();
        },
        unsubscribeState: (id: string) => void listeners.delete(id),
        sendTo: () => Promise.resolve({ result: LINK }),
        setObject: saved,
        extendObject: saved,
      };
      const props = {
        oContext: { adapterName: "homeconnect", instance: 0, socket },
        schema: {},
        data: { accessMode, clientID: "", clientSecret: "" },
        onChange,
        attr: "_signin",
        themeType: "light",
        alive: true,
      } as unknown as ConfigGenericProps;
      const write = (id: string, val: unknown): Promise<void> =>
        landed(() => listeners.get(`homeconnect.0.${id}`)?.(id, { val }));
      render(<SignIn {...props} />);
      await screen.findByTestId("hc-signin");
      await landed();
      let pressed = await useEverything();
      await write("auth.verificationUrl", LINK);
      pressed += await useEverything();
      await write("auth.signedIn", true);
      pressed += await useEverything();
      expect(pressed).toBeGreaterThan(0);
      expect(onChange).not.toHaveBeenCalled();
      expect(saved).not.toHaveBeenCalled();
    },
  );
});
