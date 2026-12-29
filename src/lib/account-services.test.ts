import { describe, expect, it } from "vitest";
import {
  AccountServices,
  type AppFavorite,
  favoriteNames,
  favoriteSegment,
  isoDuration,
  offsetTime,
  parseConnectedDry,
  parseFavoriteCommand,
  parseFavorites,
  parseNotifications,
  parseRecommendation,
  parseUnlocks,
  recommendationPath,
  type ServiceAnswer,
  UNLOCKS_PATH,
} from "./account-services";

// The favourite list as the account answered it (2026-12-17, the name and ids replaced).
const MEASURED_COMMAND = JSON.stringify({
  commandDescriptionV1: {
    program: {
      featureKey: "Dishcare.Dishwasher.Program.PreRinse",
      options: [
        { featureKey: "Dishcare.Dishwasher.Option.SilenceOnDemand", value: false },
        { featureKey: "BSH.Common.Option.SmartEnergyService.SmartStartEnabled", value: false },
        { featureKey: "BSH.Common.Option.StartInRelative", value: 0 },
      ],
    },
  },
});
const favorite = (over: Record<string, unknown>): Record<string, unknown> => ({
  favoriteId: "3f2a9c1e-0b7d-4e55-9a10-2c3d4e5f6a7b",
  name: "Quick",
  commandString: MEASURED_COMMAND,
  haId: "SIEMENS-SX87TX02CE-68A40E000001",
  showOnHome: false,
  creationDate: 1797000000000,
  haFavorite: false,
  favoriteSlot: "BSH.Common.Setting.Favorite.001",
  color: "#ffffff",
  ...over,
});

describe("isoDuration", () => {
  it("writes the forms Kotlin's toIsoString writes", () => {
    expect(isoDuration(7200)).toBe("PT2H");
    expect(isoDuration(17160)).toBe("PT4H46M");
    expect(isoDuration(86400)).toBe("PT24H");
    expect(isoDuration(0)).toBe("PT0S");
    expect(isoDuration(45)).toBe("PT45S");
    expect(isoDuration(3725)).toBe("PT1H2M5S");
  });
});

describe("offsetTime", () => {
  it("writes the local time with its offset and no milliseconds", () => {
    const text = offsetTime(new Date("2026-12-17T11:15:20.123Z"));
    expect(text).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
    expect(Date.parse(text)).toBe(Date.parse("2026-12-17T11:15:20Z"));
  });
});

describe("recommendationPath", () => {
  it("sends what the app sends, the offset encoded", () => {
    const path = recommendationPath("BOSCH-WAT-1", 7200, { min: 0, max: 86400 }, new Date("2026-12-17T11:15:20Z"));
    const url = new URL(path, "https://eu.services.home-connect.com");
    expect(url.pathname).toBe("/energy-scheduling-webapp/api/v1/recommendation/BOSCH-WAT-1");
    expect(url.searchParams.get("program_duration")).toBe("PT2H");
    expect(url.searchParams.get("min_shift_span")).toBe("PT0S");
    expect(url.searchParams.get("max_shift_span")).toBe("PT24H");
    expect(Date.parse(url.searchParams.get("localTime") ?? "")).toBe(Date.parse("2026-12-17T11:15:20Z"));
    expect(path).not.toMatch(/localTime=[^&]*\+/);
  });

  it("leaves out a bound the appliance does not describe — the duration never", () => {
    const url = new URL(recommendationPath("x", 60, undefined, new Date()), "https://eu.services.home-connect.com");
    expect([...url.searchParams.keys()].sort()).toEqual(["localTime", "program_duration"]);
  });
});

describe("parseRecommendation", () => {
  it("reads the measured empty answer as no recommendation", () => {
    expect(parseRecommendation({ recommendedStartTime: null, recommendationBasis: null })).toBeNull();
  });

  it("reads a moment with its offset", () => {
    expect(parseRecommendation({ recommendedStartTime: "2026-12-17T14:30:00+01:00" })).toBe(
      Date.parse("2026-12-17T13:30:00Z"),
    );
  });

  it("knows nothing from another form", () => {
    expect(parseRecommendation({})).toBeUndefined();
    expect(parseRecommendation({ recommendedStartTime: 5 })).toBeUndefined();
    expect(parseRecommendation({ recommendedStartTime: "tomorrow" })).toBeUndefined();
    expect(parseRecommendation({ recommendedStartTime: "2026-12-17T14:30:00" })).toBeUndefined();
    // a list is no text, even where its text form reads like a moment
    expect(parseRecommendation({ recommendedStartTime: ["2026-12-17T14:30:00+01:00"] })).toBeUndefined();
    expect(parseRecommendation(null)).toBeUndefined();
  });
});

describe("parseFavorites", () => {
  it("keeps only the favourites saved in the app — the measured one is on the appliance too", () => {
    expect(parseFavorites([favorite({ haFavorite: true })])).toEqual([]);
  });

  it("reads program and options from the command", () => {
    expect(parseFavorites([favorite({})])).toEqual([
      {
        id: "3f2a9c1e-0b7d-4e55-9a10-2c3d4e5f6a7b",
        name: "Quick",
        haId: "SIEMENS-SX87TX02CE-68A40E000001",
        program: "Dishcare.Dishwasher.Program.PreRinse",
        options: [
          { key: "Dishcare.Dishwasher.Option.SilenceOnDemand", value: false },
          { key: "BSH.Common.Option.SmartEnergyService.SmartStartEnabled", value: false },
          { key: "BSH.Common.Option.StartInRelative", value: 0 },
        ],
      },
    ]);
  });

  it("skips an entry it cannot start, and knows nothing from an answer that is no list", () => {
    expect(
      parseFavorites([
        favorite({ commandString: "{" }),
        favorite({ commandString: JSON.stringify({ commandDescriptionV1: {} }) }),
        favorite({ favoriteId: "x" }),
        favorite({ name: 5 }),
        favorite({ haId: "" }),
        "nonsense",
      ]),
    ).toEqual([]);
    expect(parseFavorites({ favorites: [] })).toBeUndefined();
  });
});

describe("parseNotifications", () => {
  const entry = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: "n-1",
    key: "BSH.Common.Event.SoftwareUpdateSuccessful",
    creationDate: "2026-12-10T22:57:17.331Z",
    state: "off",
    read: true,
    channels: ["center"],
    appliance: { haId: "SIEMENS-SX87TX02CE-68A40E000001", haType: "Dishwasher" },
    ...over,
  });

  it("reads appliance, event, moment and whether the message still stands", () => {
    const read = (state: unknown): unknown => parseNotifications([entry({ state })])?.[0]?.standing;
    expect(parseNotifications([entry()])).toEqual([
      {
        haId: "SIEMENS-SX87TX02CE-68A40E000001",
        key: "BSH.Common.Event.SoftwareUpdateSuccessful",
        at: Date.parse("2026-12-10T22:57:17.331Z"),
        standing: false,
      },
    ]);
    expect(read("present")).toBe(true);
    expect(read("confirmed")).toBe(true);
    // a word the app does not know either says nothing about the event
    expect(read("paused")).toBeUndefined();
  });

  it("skips an entry without appliance, key or moment, and knows nothing from an answer that is no list", () => {
    expect(
      parseNotifications([
        entry({ appliance: undefined }),
        entry({ appliance: { haId: "" } }),
        entry({ key: 5 }),
        entry({ creationDate: "yesterday" }),
        entry({ creationDate: undefined }),
        null,
      ]),
    ).toEqual([]);
    expect(parseNotifications({ notifications: [] })).toBeUndefined();
  });
});

describe("parseFavoriteCommand", () => {
  it("drops an option without a plain value", () => {
    const command = JSON.stringify({
      commandDescriptionV1: {
        program: {
          featureKey: "P",
          options: [{ featureKey: "A", value: { x: 1 } }, { featureKey: "B" }, { featureKey: "C", value: "v" }],
        },
      },
    });
    expect(parseFavoriteCommand(command)).toEqual({ program: "P", options: [{ key: "C", value: "v" }] });
  });

  it("knows nothing from a command that is no text, even a list holding the right one", () => {
    expect(parseFavoriteCommand(MEASURED_COMMAND)).toBeDefined();
    expect(parseFavoriteCommand([MEASURED_COMMAND])).toBeUndefined();
  });
});

describe("favoriteNames", () => {
  const favorite = (id: string, name: string, haId = "HA-1"): AppFavorite => ({
    id,
    name,
    haId,
    program: "P",
    options: [],
  });
  const names = (...list: AppFavorite[]): Record<string, string> => Object.fromEntries(favoriteNames(list));

  it("numbers the second of two names the admin shows alike, whatever the order of the list", () => {
    const list = [favorite("b", "pots  big"), favorite("a", "Pots big"), favorite("c", "Pots big")];
    const wanted = { a: "Pots big", b: "pots big (2)", c: "Pots big (3)" };
    expect(names(...list)).toEqual(wanted);
    expect(names(...list.reverse())).toEqual(wanted);
  });

  it("gives no number a favourite carries in its own name", () => {
    expect(names(favorite("a", "Pots"), favorite("b", "Pots"), favorite("c", "Pots (2)"))).toEqual({
      a: "Pots",
      b: "Pots (3)",
      c: "Pots (2)",
    });
  });

  it("looks at one appliance at a time, and leaves out a favourite without a name", () => {
    expect(names(favorite("a", "Pots"), favorite("b", "Pots", "HA-2"), favorite("c", " "))).toEqual({
      a: "Pots",
      b: "Pots",
    });
  });
});

describe("favoriteSegment", () => {
  it("takes the first eight hex digits of the id", () => {
    expect(favoriteSegment("3F2A9C1E-0b7d-4e55-9a10-2c3d4e5f6a7b")).toBe("f3f2a9c1e");
    expect(favoriteSegment("abc")).toBeUndefined();
  });
});

describe("parseConnectedDry", () => {
  it("reads the measured empty answer as no recommendation", () => {
    expect(parseConnectedDry({})).toBeNull();
  });

  it("reads the recommended program", () => {
    expect(
      parseConnectedDry({
        source: "BOSCH-WAT-1",
        sourceProgram: "LaundryCare.Washer.Program.Cotton",
        recommendedProgram: "LaundryCare.Dryer.Program.Cotton",
        sourceProgramTime: 1797500000000,
      }),
    ).toBe("LaundryCare.Dryer.Program.Cotton");
  });

  it("knows nothing from another form", () => {
    expect(parseConnectedDry([])).toBeUndefined();
    expect(parseConnectedDry({ recommendedProgram: 3 })).toBeUndefined();
  });
});

describe("parseUnlocks", () => {
  // The form the account answered (2026-12-17): texts and links beside the switches, the switches as text.
  const list = [
    { key: "Feature.FoodThermometer.ConnectionPopUpTrigger.Time", data: "5", haId: "HA-1-001" },
    {
      key: "Feature.Common.EnergyPriceInformation.ActionHandlerLink",
      data: "homeconnect://openArticle",
      haId: "HA-1-001",
    },
    { key: "Feature.Common.RenewableShare.Enabled", data: "true", haId: "HA-1-001" },
    { key: "Feature.NewApplianceControl.Enabled", data: "false" },
    { key: "Feature.NewApplianceControl.Enabled", data: "true", haId: "HA-2-001" },
    { key: "Feature.RemoteDiagnostics.Enabled", data: "true", haId: "HA-1" },
    { key: "Feature.Common.Account.Pairing.Logs.Enabled", data: "someone@example.org" },
    { key: "Feature.Dishwasher.EasyStart.Enabled", data: true, haId: null },
    { key: "Feature.Common.Account.Pairing.Logs", data: "true" },
    "x",
  ];

  it("keeps the switches of the account and of this appliance, nothing of another one and no text", () => {
    expect(parseUnlocks(list, "HA-1-001")).toEqual({
      account: { "Feature.NewApplianceControl.Enabled": false, "Feature.Dishwasher.EasyStart.Enabled": true },
      appliance: { "Feature.Common.RenewableShare.Enabled": true, "Feature.RemoteDiagnostics.Enabled": true },
    });
  });

  it("knows nothing from an answer that is no list", () => {
    expect(parseUnlocks({ list }, "HA-1-001")).toBeUndefined();
  });
});

describe("AccountServices", () => {
  const client = (
    answers: (url: string) => ServiceAnswer,
  ): { services: AccountServices; urls: string[]; atOnce: () => number } => {
    const urls: string[] = [];
    let open = 0;
    let most = 0;
    const services = new AccountServices(async url => {
      urls.push(url);
      most = Math.max(most, ++open);
      await Promise.resolve();
      open--;
      return answers(url);
    });
    return { services, urls, atOnce: () => most };
  };

  it("asks the EU host first and keeps it once it answered", async () => {
    const { services, urls } = client(() => ({ status: 200, body: [] }));
    await services.favorites();
    await services.favorites();
    expect(urls.map(u => new URL(u).host)).toEqual(["eu.services.home-connect.com", "eu.services.home-connect.com"]);
  });

  it("asks no other region any more once one answered, also when it refuses later", async () => {
    const statuses = [200, 404];
    const { services, urls } = client(() => ({ status: statuses.shift() ?? 200, body: [] }));
    expect(await services.favorites()).toEqual([]);
    expect(await services.favorites()).toBeUndefined();
    expect(urls.map(u => new URL(u).host)).toEqual(["eu.services.home-connect.com", "eu.services.home-connect.com"]);
  });

  it("asks the message center with the two channels the app asks", async () => {
    const { services, urls } = client(() => ({ status: 200, body: [] }));
    expect(await services.notifications()).toEqual([]);
    expect(urls).toEqual([
      "https://eu.services.home-connect.com/accounts/self/notifications?channel=center&channel=applianceView",
    ]);
    expect(await client(() => ({ status: 500, body: [] })).services.notifications()).toBeUndefined();
  });

  it("finds the North American host when the EU host does not know the account", async () => {
    const { services, urls } = client(url =>
      url.startsWith("https://eu.") ? { status: 401 } : { status: 200, body: url.includes("favorites") ? [] : {} },
    );
    expect(await services.favorites()).toEqual([]);
    expect(await services.dryRecommendation("D-1")).toBeNull();
    expect(urls.map(u => new URL(u).host)).toEqual([
      "eu.services.home-connect.com",
      "na.services.home-connect.com",
      "na.services.home-connect.com",
    ]);
  });

  it("keeps one request at a time — the first ones find the region", async () => {
    const { services, atOnce } = client(() => ({ status: 200, body: { recommendedStartTime: null } }));
    await Promise.all([services.recommendedStart("A", 60), services.recommendedStart("B", 60)]);
    expect(atOnce()).toBe(1);
  });

  it("answers nothing for a refused, broken or missing answer", async () => {
    const statuses = [500, 0];
    const { services } = client(() => ({ status: statuses.shift() ?? 200, body: { recommendedStartTime: null } }));
    expect(await services.recommendedStart("A", 60)).toBeUndefined();
    expect(await services.recommendedStart("A", 60)).toBeUndefined();
    expect(await services.recommendedStart("A", 60)).toBeNull();
  });

  it("sends nothing after the stop", async () => {
    const { services, urls } = client(() => ({ status: 200, body: [] }));
    services.stop();
    expect(await services.favorites()).toBeUndefined();
    expect(urls).toEqual([]);
  });

  it("turns a thrown transport error into no answer", async () => {
    const services = new AccountServices(() => Promise.reject(new Error("socket")));
    expect(await services.favorites()).toBeUndefined();
  });

  it("asks about an appliance by the short id once the account's id is refused, and keeps the id that answered", async () => {
    const { services, urls } = client(url =>
      url.includes("BOSCH-OVEN-68A4-001") ? { status: 404 } : { status: 200, body: { items: [] } },
    );
    expect(await services.pictures("BOSCH-OVEN-68A4-001", "Oven", "oven")).toEqual([]);
    expect(await services.pictures("BOSCH-OVEN-68A4-001", "Oven", "oven")).toEqual([]);
    expect(urls.map(u => new URL(u).pathname)).toEqual([
      "/ui/app/v1/appliances/BOSCH-OVEN-68A4-001/oven/media/latest",
      "/ui/app/v1/appliances/BOSCH-OVEN-68A4-001/oven/media/latest",
      "/ui/app/v1/appliances/BOSCH-OVEN-68A4/oven/media/latest",
      "/ui/app/v1/appliances/BOSCH-OVEN-68A4/oven/media/latest",
    ]);
  });

  it("reports the switches and, with a camera, the picture list — no picture, no id in a path", async () => {
    const { services, urls } = client(url =>
      url.endsWith(UNLOCKS_PATH)
        ? { status: 200, body: [{ key: "Feature.X.Enabled", data: "true", haId: "BOSCH-OVEN-68A4" }] }
        : { status: 200, body: { items: [{ identifier: "pic", timestamp: 1, position: "Cavity" }] } },
    );
    const answers = await services.reportAnswers("BOSCH-OVEN-68A4", "Oven", "oven");
    expect(answers).toEqual([
      { path: UNLOCKS_PATH, status: 200, data: { account: {}, appliance: { "Feature.X.Enabled": true } } },
      {
        path: "/ui/app/v1/appliances/haId/oven/media/latest?type=image",
        status: 200,
        data: { count: 1, items: [{ identifier: "string(3)", timestamp: 1, position: "Cavity" }] },
      },
    ]);
    expect(urls.some(url => url.includes("/api/media/"))).toBe(false);
  });

  it("reports only the switches without a camera, a refusal by its status, and ends at the first silence", async () => {
    const refused = client(() => ({ status: 403 }));
    expect(await refused.services.reportAnswers("W-1", "Washer", undefined)).toEqual([
      { path: UNLOCKS_PATH, status: 403 },
    ]);
    const silent = client(() => ({ status: 0 }));
    expect(await silent.services.reportAnswers("O-1", "Oven", "oven")).toEqual([{ path: UNLOCKS_PATH, status: 0 }]);
    expect(silent.urls).toHaveLength(1);
  });

  it("lists a cooling appliance's gallery and loads a picture as bytes, none for an empty body", async () => {
    const bodies: unknown[] = [
      { items: [{ identifier: "a", timestamp: 1, position: "Inside" }] },
      new Uint8Array([0xff, 0xd8]),
      new Uint8Array([]),
    ];
    const { services, urls } = client(() => ({ status: 200, body: bodies.shift() }));
    expect(await services.pictures("K-1", "FridgeFreezer", "cooling")).toEqual([
      { identifier: "a", timestamp: 1, position: "Inside" },
    ]);
    expect(await services.picture("K-1", "a")).toEqual(new Uint8Array([0xff, 0xd8]));
    expect(await services.picture("K-1", "a")).toBeUndefined();
    expect(urls.map(u => new URL(u).pathname)).toEqual([
      "/ui/app/v1/appliances/K-1/fridgefreezer/media/gallery",
      "/api/media/v1/K-1/media/a",
      "/api/media/v1/K-1/media/a",
    ]);
  });
});
