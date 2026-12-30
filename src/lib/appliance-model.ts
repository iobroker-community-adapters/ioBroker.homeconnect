// What several parts of the appliance sync share: the memory kept per datapoint, the signature of an object the
// adapter owns, and the paths and keys of Home Connect they all name.

import type { NameSource } from "./value-transformer";

/** The BSH parts of a state's `native`: key, write candidates, and the values its list keeps. */
export interface BshNative {
  /** The key of Home Connect the datapoint shows. */
  bshKey?: string;
  /** The full values a write can be resolved to. */
  bshValues?: string[];
  /** The values it carried that its list did not name. */
  seenValues?: string[];
  /** On an option object: the definition-cache generation that last built its list (see PROGRAM_DEF_GENERATION). */
  defGeneration?: number;
}

/** What a known state carries: its BSH key + candidate values (for the write-back resolve). */
export interface KnownState {
  /** The key of Home Connect the datapoint shows. */
  bshKey?: string;
  /** The full values a write can be resolved to. */
  bshValues?: string[];
  /** Signature of the object parts we own — a REST re-sync refreshes the object when it changes. */
  metaSig?: string;
  /** The declared `common.type` — a user write is brought into it before it is sent. */
  type?: ioBroker.CommonType;
  /** Whether the object says the datapoint may be written (`common.write`) — a setting's write gate reads it. */
  write?: boolean;
  /** The unit as it stands in the DB — a reported number's follows the answers ({@link ApplianceSync.followUnit}). */
  unit?: string;
  /** The display name as it stands in the DB — the adapter's, always (it owns its datapoints). */
  name?: ioBroker.StringOrTranslated;
  /** Where the current name came from — an "api" name is never downgraded to a "derived" one. */
  nameSource?: NameSource;
  /** The explanation as it stands in the DB — the adapter owns it, so a changed text is written. */
  desc?: ioBroker.StringOrTranslated;
  /** Whether `common.states` / `native.bshValues` are present — both must be cleared before a refresh. */
  hasStates?: boolean;
  /** The second half of `hasStates`: `native.bshValues`. */
  hasValues?: boolean;
  /**
   * Values this datapoint carried that its list did not name (`native.seenValues`,
   * append-only): handed to every transform, so the list keeps them.
   */
  seenValues?: string[];
  /**
   * On an option object: the definition-cache generation that built its list (`native.defGeneration`). Below
   * the current one, the next definition that loads rebuilds the list instead of adding to it.
   */
  defGeneration?: number;
}

/**
 * Two names joined per language ("Spin · Runs completed"), for a datapoint whose
 * name must say which of several siblings it is.
 *
 * @param first the leading name (a translation object or plain text)
 * @param second the trailing name
 * @returns the joined translation object
 */
export function joinNames(
  first: ioBroker.StringOrTranslated,
  second: ioBroker.StringOrTranslated,
): ioBroker.Translated {
  const pick = (n: ioBroker.StringOrTranslated, lang: string): string =>
    typeof n === "string" ? n : ((n as Record<string, string>)[lang] ?? n.en);
  const langs = new Set([
    "en",
    ...(typeof first === "string" ? [] : Object.keys(first)),
    ...(typeof second === "string" ? [] : Object.keys(second)),
  ]);
  const out: Record<string, string> = {};
  for (const lang of langs) {
    out[lang] = `${pick(first, lang)} · ${pick(second, lang)}`;
  }
  return out as ioBroker.Translated;
}

/** The fields of a number's range: a definition that does not name one of them says there is none. */
export const RANGE_KEYS = ["min", "max", "step"] as const;

/** The BSH key carrying the program that is selected on the appliance right now. */
export const SELECTED_PROGRAM_KEY = "BSH.Common.Root.SelectedProgram";

/** The operation state: whether a program is under way. */
export const OPERATION_STATE_KEY = "BSH.Common.Status.OperationState";

export const ACTIVE_PROGRAM_KEY = "BSH.Common.Root.ActiveProgram";

/**
 * Whether two `common.name` values are the same label (string or translation object).
 *
 * @param a first name
 * @param b second name
 * @returns whether they render identically
 */
export function sameName(
  a: ioBroker.StringOrTranslated | undefined,
  b: ioBroker.StringOrTranslated | undefined,
): boolean {
  return a === b || (a !== undefined && b !== undefined && JSON.stringify(a) === JSON.stringify(b));
}

/**
 * A cloud string as the adapter stores it in a device object's native: the
 * string itself, or nothing — never an object the cloud might send one day.
 *
 * @param v the value off the wire
 * @returns the string, or undefined
 */
export function stringOrUndef(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** The `common` fields the transformer owns. `name` is handled by the label refresh, not the signature. */
const OWNED_COMMON_KEYS = ["type", "role", "read", "write", "unit", "min", "max", "step", "states", "def"] as const;

/**
 * Deterministic signature of the object parts the adapter owns (the transformer's
 * `common` fields minus `name`, plus the BSH native data). Computed both from a
 * fresh transform and from a DB object at priming, so an unchanged object never
 * gets rewritten — and a changed one (new allowed values, changed bounds, improved
 * transform in a new adapter version) is detected and refreshed exactly once.
 *
 * @param common the state's `common` (fresh from the transformer, or from the DB)
 * @param native the BSH parts of the state's `native`
 * @param native.bshKey the fully-qualified BSH key
 * @param native.bshValues the full BSH candidate values of a writable enum
 * @returns a stable string signature
 */
export function metaSignature(common: Partial<ioBroker.StateCommon>, native: BshNative): string {
  const c = common as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const key of OWNED_COMMON_KEYS) {
    const v = key === "states" && c[key] !== null && typeof c[key] === "object" ? sortedRecord(c[key]) : c[key];
    if (v !== undefined) {
      picked[key] = v;
    }
  }
  return JSON.stringify({ c: picked, k: native.bshKey, v: native.bshValues });
}

/**
 * A key-sorted shallow copy, so the signature does not depend on insertion order.
 *
 * @param v the record to sort (already checked to be a non-null object)
 * @returns the same entries in sorted key order
 */
function sortedRecord(v: unknown): Record<string, unknown> {
  const rec = v as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(rec)
      .sort()
      .map(k => [k, rec[k]]),
  );
}

/**
 * The API path for one appliance (or one of its sub-resources), with the
 * cloud-provided id safely encoded — one place instead of six template strings.
 *
 * @param haId the appliance's haId
 * @param subpath the sub-resource, e.g. "/settings" (already-encoded where dynamic)
 * @returns the request path
 */
export function appliancePath(haId: string, subpath = ""): string {
  return `/api/homeappliances/${encodeURIComponent(haId)}${subpath}`;
}

/** The parts of one appliance's pass, named like the path each of them reads. */
export const READ_STEPS = ["status", "settings", "programs", "commands"] as const;

export type ReadStep = (typeof READ_STEPS)[number];

/**
 * The reverse of {@link appliancePath}: split a request path into the haId and
 * the rest. The transport reports classified appliance answers by path; this is
 * how the sync finds out which appliance (and which program) one was about.
 *
 * @param path a request path, e.g. "/api/homeappliances/<haId>/status"
 * @returns the decoded haId and the sub-path, or undefined for any other path
 */
export function parseAppliancePath(path: string): { haId: string; subpath: string } | undefined {
  const match = /^\/api\/homeappliances\/([^/]+)(\/.*)?$/.exec(path);
  if (!match) {
    return undefined;
  }
  const [, rawHaId, subpath = ""] = match;
  try {
    return { haId: decodeURIComponent(rawHaId), subpath };
  } catch {
    // A malformed escape cannot be an haId this adapter built.
    return undefined;
  }
}
