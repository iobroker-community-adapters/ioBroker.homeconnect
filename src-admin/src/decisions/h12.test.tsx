// Core decision H-12 (accepted 2026-10-15): the sign-in part of the settings stays a React panel — it switches live with
// the sign-in state and answers at the button; the other settings are jsonConfig. krobi 2026-09-27 19:47: "in short,
// the sign-in part is React because it is better for feedback, and this part is dynamic depending on the sign-in state".
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ConfigGenericProps } from "@iobroker/json-config";

import Components from "../Components";

type Listener = (id: string, state: { val: unknown } | null) => void;

/** The admin's connection to the adapter: the states of the sign-in, and what the adapter answers a button. */
class Admin {
  private readonly states = new Map<string, unknown>([["homeconnect.0.auth.verificationUrl", ""]]);
  private readonly listeners = new Map<string, Listener>();
  /** The objects somebody wrote: the settings are the instance's object. */
  readonly saved: string[] = [];

  /** @param answer what the adapter answers */
  constructor(private readonly answer: string) {}

  getState = (id: string): Promise<{ val: unknown }> => Promise.resolve({ val: this.states.get(id) });
  subscribeState = (id: string, listener: Listener): Promise<void> => {
    this.listeners.set(id, listener);
    return Promise.resolve();
  };
  unsubscribeState = (id: string): void => void this.listeners.delete(id);
  sendTo = (): Promise<{ result: string }> => Promise.resolve({ result: this.answer });
  setObject = (id: string): Promise<void> => {
    this.saved.push(id);
    return Promise.resolve();
  };
  extendObject = this.setObject;

  /**
   * The adapter writes a state.
   *
   * @param id its id below the instance
   * @param val the value
   */
  write(id: string, val: unknown): void {
    this.listeners.get(`homeconnect.0.${id}`)?.(id, { val });
  }
}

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
 * The sign-in panel as the settings page shows it.
 *
 * @param admin the admin's connection
 * @param accessMode the kind of access the settings choose
 * @param onChange what the page is told when a setting changes
 */
async function open(admin: Admin, accessMode = "api", onChange = vi.fn()): Promise<void> {
  const props = {
    oContext: { adapterName: "homeconnect", instance: 0, socket: admin },
    schema: {},
    data: { accessMode, clientID: "", clientSecret: "" },
    onChange,
    attr: "_signin",
    themeType: "light",
    alive: true,
  } as unknown as ConfigGenericProps;
  render(<Components.SignIn {...props} />);
  await screen.findAllByRole("button");
  await landed();
}

/**
 * How far an answer stands from a button: the steps up from the answer to the first area that holds both.
 *
 * @param answer the element with the answer
 * @param button the button
 * @returns the number of steps
 */
function apart(answer: HTMLElement | null, button: HTMLElement): number {
  let steps = 0;
  for (let area = answer; area !== null && !area.contains(button); area = area.parentElement) {
    steps++;
  }
  return steps;
}

/**
 * Whether the panel shows a text, as text or in a link. How it shows it is open.
 *
 * @param text the text
 * @returns whether it stands anywhere in the panel
 */
const shows = (text: string): boolean =>
  [document.body.textContent, ...[...document.querySelectorAll("a")].map(link => link.href)].some(part =>
    part?.includes(text),
  );

/**
 * Types into every field of the panel and presses every button, also those that come up while doing so.
 *
 * @returns how many buttons it pressed; whether the panel has one in this state is open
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
      break;
    }
    pressed.add(next.textContent);
    await landed(() => void fireEvent.click(next));
  }
  return pressed.size;
}

describe("H-12 the sign-in panel is React: live with the sign-in state, feedback at the button", () => {
  it("follows the sign-in state while it is open", async () => {
    const admin = new Admin("");
    await open(admin);
    await landed(() => admin.write("auth.verificationUrl", "https://verify.example/?user_code=ABCD-1234"));
    expect(shows("ABCD-1234")).toBe(true);
    await landed(() => admin.write("auth.signedIn", true));
    expect(shows("ABCD-1234")).toBe(false);
  });

  // The settings are jsonConfig, the ones for the access too: the panel signs in and changes none of them.
  it.each(["api", "app"])("changes no setting, whatever is pressed or typed in it: access %s", async accessMode => {
    vi.spyOn(window, "open").mockReturnValue(null);
    const link = "https://verify.example/?user_code=ABCD-1234";
    const admin = new Admin(link);
    const onChange = vi.fn();
    await open(admin, accessMode, onChange);
    let pressed = await useEverything();
    await landed(() => admin.write("auth.verificationUrl", link));
    pressed += await useEverything();
    await landed(() => admin.write("auth.signedIn", true));
    pressed += await useEverything();
    if (pressed === 0) {
      throw new Error("the panel has no button to press — this case has nothing to judge");
    }
    expect(onChange).not.toHaveBeenCalled();
    expect(admin.saved).toEqual([]);
  });

  it.each([
    ["the button that asks for a sign-in link", "hc-request-link"],
    ["the button that tests the connection", "hc-test-connection"],
  ])("shows the adapter's answer at the button: %s", async (_name, id) => {
    await open(new Admin("The adapter's answer."));
    const pressed = screen.getByTestId(id);
    await landed(() => void fireEvent.click(pressed));
    const answer = screen.queryByText("The adapter's answer.");
    expect(answer).not.toBeNull();
    const nearer = screen.getAllByRole("button").filter(other => apart(answer, other) < apart(answer, pressed));
    expect(nearer).toEqual([]);
  });
});
