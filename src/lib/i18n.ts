import { I18n } from "@iobroker/adapter-core";
import type translations from "../../admin/i18n/en.json";

/** A key of admin/i18n/en.json — the compiler rejects a typo. */
export type I18nKey = keyof typeof translations;

/**
 * Resolve a key to a translation object for `common.name` / `common.desc` —
 * Admin renders the viewer's language, nothing is resolved adapter-side
 * (core-team line: an object for every object type, no system-language string).
 * `%s` placeholders are filled from `args` in every language.
 *
 * @param key Translation key from admin/i18n/en.json
 * @param args Values for `%s` placeholders
 */
export function tName(key: I18nKey, ...args: (string | number)[]): ioBroker.StringOrTranslated {
  return I18n.getTranslatedObject(key, ...args);
}

/**
 * The name of a value of one part among several: the part, a colon, the value ("Cooking zone 500: Power level") — put
 * together per language from the two texts, so no language has to bend one of them. Without it the same value of two
 * parts, or of a part and the whole appliance, would carry one name.
 *
 * @param part the part's name, with what tells it from the others
 * @param value the value's own name
 * @returns the name to store
 */
export function namedInPart(
  part: ioBroker.StringOrTranslated,
  value: ioBroker.StringOrTranslated,
): ioBroker.StringOrTranslated {
  if (typeof part === "string" && typeof value === "string") {
    return `${part}: ${value}`;
  }
  const inLanguage = (text: ioBroker.StringOrTranslated, lang: ioBroker.Languages): string =>
    typeof text === "string" ? text : (text[lang] ?? text.en);
  const languages = [part, value].flatMap(t => (typeof t === "string" ? [] : (Object.keys(t) as ioBroker.Languages[])));
  return Object.fromEntries(
    [...new Set(languages)].map(lang => [lang, `${inLanguage(part, lang)}: ${inLanguage(value, lang)}`]),
  ) as unknown as ioBroker.Translated;
}

/** A text for the user that is resolved later: who words it knows no language (a unit without the adapter). */
export interface TextRef {
  /** The key in admin/i18n/en.json. */
  key: I18nKey;
  /** The values for the `%s` placeholders. */
  args?: (string | number)[];
}

/**
 * Resolve a key to a text in the system language — for an answer the user reads at once (the connection test), not
 * for an object name.
 *
 * @param key Translation key from admin/i18n/en.json
 * @param args Values for `%s` placeholders
 */
export function tText(key: I18nKey, ...args: (string | number)[]): string {
  return I18n.translate(key, ...args);
}
