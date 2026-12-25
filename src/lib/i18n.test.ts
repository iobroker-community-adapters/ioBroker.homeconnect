import { describe, expect, it, vi } from "vitest";
import { namedInPart } from "./i18n";

// the real module ends the process outside an adapter; nothing here asks it for a text
vi.mock("@iobroker/adapter-core", () => ({ I18n: {} }));

const translated = (texts: object): ioBroker.Translated => texts as ioBroker.Translated;

describe("namedInPart", () => {
  it("puts the two texts together in every language, a missing one in English", () => {
    expect(
      namedInPart(
        translated({ en: "Cooking zone 500", de: "Kochzone 500", fr: "Zone de cuisson 500" }),
        translated({ en: "Power level", de: "Leistungsstufe", it: "Livello di potenza" }),
      ),
    ).toEqual({
      en: "Cooking zone 500: Power level",
      de: "Kochzone 500: Leistungsstufe",
      fr: "Zone de cuisson 500: Power level",
      it: "Cooking zone 500: Livello di potenza",
    });
  });

  it("takes a plain text, from the cloud or from the user, as it is in every language", () => {
    expect(namedInPart(translated({ en: "Cavity 1", de: "Garraum 1" }), "Lampe")).toEqual({
      en: "Cavity 1: Lampe",
      de: "Garraum 1: Lampe",
    });
    expect(namedInPart("Pots", "Name")).toBe("Pots: Name");
  });
});
