// The Home Connect app's own account services (`{eu|na}.services.home-connect.com`), reached with the token of the
// app access only: the start-time recommendation (Smart Start), the favourites saved in the app, the dryer
// recommendation after a wash (ConnectedDry) and the message center. GET only — the call that binds a washer to a dryer
// is never sent. The first three answer for an account that has no value, too (measured 2026-12-17: 200 with
// `recommendedStartTime: null`, an empty ConnectedDry answer); a filled answer is not measured yet. Also the
// appliance's own description (`device-description.ts`) and its camera's pictures (`camera.ts`).

import { type CameraKind, type MediaItem, mediaListPath, mediaPath, parseMediaItems, reportedMedia } from "./camera";
import { type ApplianceDescription, readDescription } from "./device-description";
import { cleanLabel, isRecord } from "./pure-helpers";

/** The two regions of the services host. */
export type ServiceRegion = "eu" | "na";

/** The key the app reads to know that the appliance plans its start itself (it then asks no recommendation). */
export const OWN_SMART_START_KEY = "BSH.Common.Option.SmartEnergyService.SmartStartEnabled";

/**
 * The base address of the services host of one region.
 *
 * @param region the region
 * @returns the base address
 */
export function servicesBase(region: ServiceRegion): string {
  return `https://${region}.services.home-connect.com`;
}

/**
 * A duration in the ISO 8601 form the app sends (`Duration.toIsoString()` of Kotlin: `PT2H`, `PT4H46M`, `PT0S`).
 *
 * @param seconds the duration in seconds
 * @returns the ISO form
 */
export function isoDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s === 0) {
    return "PT0S";
  }
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return `PT${h > 0 ? `${h}H` : ""}${m > 0 ? `${m}M` : ""}${r > 0 ? `${r}S` : ""}`;
}

/**
 * The local time with its offset, as the app sends it (`ISO_OFFSET_DATE_TIME` of `ZonedDateTime.now()`).
 *
 * @param now the moment
 * @returns e.g. `2026-12-17T12:15:20+01:00`
 */
export function offsetTime(now: Date): string {
  const offset = -now.getTimezoneOffset();
  const local = new Date(now.getTime() + offset * 60_000).toISOString().replace(/\.\d{3}Z$/, "");
  const abs = Math.abs(offset);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${local}${offset >= 0 ? "+" : "-"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** The range by which the start may move, in seconds — the bounds of StartInRelative, else FinishInRelative. */
export interface ShiftRange {
  /** The least shift. */
  min?: number;
  /** The greatest shift. */
  max?: number;
}

/**
 * The path of the start-time recommendation for one appliance, with the query the app sends. The program duration is
 * required by the service (an answer without it is 400, measured 2026-12-17); a bound the app does not know is left out.
 *
 * @param haId the appliance id
 * @param durationS the program duration in seconds
 * @param range the shift range, if the appliance describes one
 * @param now the moment of the request
 * @returns the path with its query
 */
export function recommendationPath(haId: string, durationS: number, range: ShiftRange | undefined, now: Date): string {
  const query = new URLSearchParams({ localTime: offsetTime(now), program_duration: isoDuration(durationS) });
  if (range?.min !== undefined) {
    query.set("min_shift_span", isoDuration(range.min));
  }
  if (range?.max !== undefined) {
    query.set("max_shift_span", isoDuration(range.max));
  }
  return `/energy-scheduling-webapp/api/v1/recommendation/${encodeURIComponent(haId)}?${query.toString()}`;
}

/**
 * The recommended start from the service's answer.
 *
 * @param body the answer body
 * @returns the moment in ms, `null` when the service recommends nothing, undefined when the answer has another form
 */
export function parseRecommendation(body: unknown): number | null | undefined {
  if (!isRecord(body) || !("recommendedStartTime" in body)) {
    return undefined;
  }
  const time = body.recommendedStartTime;
  if (time === null) {
    return null;
  }
  if (typeof time !== "string") {
    return undefined;
  }
  // the app parses it as ISO_OFFSET_DATE_TIME — an offset is part of the text
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(time)) {
    return undefined;
  }
  const ms = Date.parse(time);
  return Number.isFinite(ms) ? ms : undefined;
}

/** One option a favourite starts its program with. */
export interface FavoriteOption {
  /** The option's key. */
  key: string;
  /** Its value. */
  value: unknown;
}

/** A favourite saved in the app only (`haFavorite: false`). */
export interface AppFavorite {
  /** The favourite's id (a UUID). */
  id: string;
  /** The name the user gave it. */
  name: string;
  /** The appliance it belongs to. */
  haId: string;
  /** The program it starts. */
  program: string;
  /** The options it starts the program with. */
  options: FavoriteOption[];
}

/**
 * The program and options of a favourite's command (`commandString`, a JSON text: `commandDescriptionV1.program`
 * with `featureKey` and `options[{featureKey, value}]`, measured 2026-12-17).
 *
 * @param commandString the favourite's command
 * @returns the program and its options, or undefined when the command has another form
 */
export function parseFavoriteCommand(
  commandString: unknown,
): { program: string; options: FavoriteOption[] } | undefined {
  if (typeof commandString !== "string") {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(commandString);
  } catch {
    return undefined;
  }
  const description = isRecord(parsed) ? parsed.commandDescriptionV1 : undefined;
  const program = isRecord(description) ? description.program : undefined;
  if (!isRecord(program) || typeof program.featureKey !== "string" || program.featureKey.length === 0) {
    return undefined;
  }
  const options: FavoriteOption[] = [];
  for (const option of Array.isArray(program.options) ? program.options : []) {
    if (isRecord(option) && typeof option.featureKey === "string" && "value" in option) {
      const value = option.value;
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        options.push({ key: option.featureKey, value });
      }
    }
  }
  return { program: program.featureKey, options };
}

/**
 * The favourites saved in the app only, from the service's list. A favourite that is also on the appliance
 * (`haFavorite: true`) is left out: the appliance reports it itself.
 *
 * @param body the answer body
 * @returns the favourites, or undefined when the answer is no list
 */
export function parseFavorites(body: unknown): AppFavorite[] | undefined {
  if (!Array.isArray(body)) {
    return undefined;
  }
  const out: AppFavorite[] = [];
  for (const item of body) {
    if (!isRecord(item) || item.haFavorite !== false) {
      continue;
    }
    const { favoriteId, name, haId } = item;
    if (typeof favoriteId !== "string" || favoriteSegment(favoriteId) === undefined) {
      continue;
    }
    if (typeof name !== "string" || typeof haId !== "string" || haId.length === 0) {
      continue;
    }
    const command = parseFavoriteCommand(item.commandString);
    if (command) {
      out.push({ id: favoriteId, name, haId, ...command });
    }
  }
  return out;
}

/**
 * The id segment of a favourite: `f` and the first eight hex digits of its id — stable while the favourite lives,
 * unlike its place in the list.
 *
 * @param favoriteId the favourite's id
 * @returns the segment, or undefined for an id without eight hex digits
 */
export function favoriteSegment(favoriteId: string): string | undefined {
  const hex = favoriteId.toLowerCase().replace(/[^0-9a-f]/g, "");
  return hex.length >= 8 ? `f${hex.slice(0, 8)}` : undefined;
}

/**
 * What each favourite is called in the names of its datapoints: its own name. The app allows two of the same name; the
 * second one carries a number, or two datapoints of one appliance would share a name. The order is that of the ids and
 * not of the list, so a favourite keeps its number while the list changes its order.
 *
 * @param favorites the account's favourites
 * @returns the name by the favourite's id; one without a name has none
 */
export function favoriteNames(favorites: readonly AppFavorite[]): Map<string, string> {
  const same = (haId: string, name: string): string => `${haId} ${name.toLowerCase()}`;
  const given = new Set(favorites.map(f => same(f.haId, cleanLabel(f.name))));
  const taken = new Set<string>();
  const names = new Map<string, string>();
  for (const { id, haId, name } of [...favorites].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const label = cleanLabel(name);
    if (label.length === 0) {
      continue;
    }
    let own = label;
    for (let n = 2; taken.has(same(haId, own)) || (own !== label && given.has(same(haId, own))); n++) {
      own = `${label} (${n})`;
    }
    taken.add(same(haId, own));
    names.set(id, own);
  }
  return names;
}

/**
 * The program the service recommends for the dryer after the last wash (`ConnectedDryDetails.recommendedProgram`).
 *
 * @param body the answer body
 * @returns the program key, `null` when there is none, undefined when the answer has another form
 */
export function parseConnectedDry(body: unknown): string | null | undefined {
  if (!isRecord(body)) {
    return undefined;
  }
  const program = body.recommendedProgram;
  if (program === undefined || program === null || program === "") {
    return null;
  }
  return typeof program === "string" ? program : undefined;
}

/** The app's message center, asked with the two channels the app asks. */
export const NOTIFICATIONS_PATH = "/accounts/self/notifications?channel=center&channel=applianceView";

/** One entry of the message center: an event of an appliance, once per occurrence. */
export interface ServiceNotification {
  /** The appliance as the service files it. */
  haId: string;
  /** The event's key. */
  key: string;
  /** When the event began, in ms. */
  at: number;
  /** Whether it still stands (`present`, `confirmed`) or is over (`off`); undefined for any other word. */
  standing: boolean | undefined;
}

/**
 * The entries of the message center that name an appliance's event (measured 2026-12-17: a bare list of 14, one entry
 * per occurrence, all `off`; the app shows every entry that is not off).
 *
 * @param body the answer body
 * @returns the entries, or undefined when the answer is no list
 */
export function parseNotifications(body: unknown): ServiceNotification[] | undefined {
  if (!Array.isArray(body)) {
    return undefined;
  }
  const out: ServiceNotification[] = [];
  for (const item of body) {
    const haId = isRecord(item) && isRecord(item.appliance) ? item.appliance.haId : undefined;
    if (!isRecord(item) || typeof haId !== "string" || haId.length === 0 || typeof item.key !== "string") {
      continue;
    }
    const at = typeof item.creationDate === "string" ? Date.parse(item.creationDate) : NaN;
    if (!Number.isFinite(at)) {
      continue;
    }
    const standing =
      item.state === "off" ? false : item.state === "present" || item.state === "confirmed" ? true : undefined;
    out.push({ haId, key: item.key, at, standing });
  }
  return out;
}

/** The path that lists what the account and its appliances are unlocked for. */
export const UNLOCKS_PATH = "/account/assets/otherAssets";

/**
 * What the account and one appliance are unlocked for: the switches `Feature.….Enabled` of a list that also carries
 * texts, links and the other appliances (measured 2026-12-17: 607 entries `{key, data, haId?}`, ten such switches).
 *
 * @param body the answer body
 * @param haId the appliance whose switches are wanted
 * @returns the switches of the account and of the appliance, or undefined when the answer is no list
 */
export function parseUnlocks(
  body: unknown,
  haId: string,
): { account: Record<string, boolean>; appliance: Record<string, boolean> } | undefined {
  if (!Array.isArray(body)) {
    return undefined;
  }
  const out = { account: {} as Record<string, boolean>, appliance: {} as Record<string, boolean> };
  for (const entry of body) {
    if (!isRecord(entry) || typeof entry.key !== "string" || !/^Feature\..+\.Enabled$/.test(entry.key)) {
      continue;
    }
    const on = String(entry.data);
    if (on !== "true" && on !== "false") {
      continue;
    }
    if (entry.haId === undefined || entry.haId === null) {
      out.account[entry.key] = on === "true";
    } else if (entry.haId === haId || entry.haId === bareId(haId)) {
      out.appliance[entry.key] = on === "true";
    }
  }
  return out;
}

/** One answer of the services host. */
export interface ServiceAnswer {
  /** The HTTP status; 0 when no answer came. */
  status: number;
  /** The body (unwrapped from `{ data }` where it has one; the bytes of a binary answer). */
  body?: unknown;
}

/** How the client reaches the services host: GET one address, as JSON or — `binary` — as bytes, once its place is free. */
export type ServiceGet = (url: string, binary?: boolean) => Promise<ServiceAnswer>;

/**
 * The appliance id as some appliances are filed with the account services: without the `-001` the account appends
 * (Home Connect NG `http.py` `bare_id`, `api.py` `_fetch_for`, 2026-12-08).
 *
 * @param haId the account's appliance id
 * @returns the short id, or undefined when the id has no such index
 */
export function bareId(haId: string): string | undefined {
  const short = haId.replace(/-\d{3}$/, "");
  return short !== haId ? short : undefined;
}

/**
 * The client of the account services: one request at a time, because the first ones find the region. How far apart they
 * are says src/lib/api-limits.json, held by the caller's {@link ServiceGet}.
 */
export class AccountServices {
  private region: ServiceRegion = "eu";
  /** Whether the region was proved by an answer. */
  private regionKnown = false;
  private queue: Promise<unknown> = Promise.resolve();
  private stopped = false;
  /** The id an appliance is filed under where it is not the account's own. */
  private readonly filedAs = new Map<string, string>();

  /**
   * @param get GET one address
   * @param now the clock
   */
  public constructor(
    private readonly get: ServiceGet,
    private readonly now: () => number = Date.now,
  ) {}

  /** Stop: no request goes out any more, a waiting one answers nothing. */
  public stop(): void {
    this.stopped = true;
  }

  /**
   * One request, in line behind the others. The region is found on the first: an answer 401, 403 or 404 from the EU
   * host is asked once more of the North American one; whichever answers first decides.
   *
   * @param path the path on the services host
   * @param binary whether the answer is bytes
   * @returns the answer, or undefined when the client stopped
   */
  private request(path: string, binary = false): Promise<ServiceAnswer | undefined> {
    const run = async (): Promise<ServiceAnswer | undefined> => {
      const once = async (region: ServiceRegion): Promise<ServiceAnswer | undefined> => {
        if (this.stopped) {
          return undefined;
        }
        return this.get(`${servicesBase(region)}${path}`, binary).catch((): ServiceAnswer => ({ status: 0 }));
      };
      const first = await once(this.region);
      if (first === undefined || this.regionKnown || ![401, 403, 404].includes(first.status)) {
        if (first !== undefined && first.status > 0 && first.status < 400) {
          this.regionKnown = true;
        }
        return first;
      }
      const other: ServiceRegion = this.region === "eu" ? "na" : "eu";
      const second = await once(other);
      if (second !== undefined && second.status > 0 && second.status < 400) {
        this.region = other;
        this.regionKnown = true;
        return second;
      }
      return first;
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /**
   * The favourites saved in the app only.
   *
   * @returns the favourites, or undefined when the list did not come
   */
  public async favorites(): Promise<AppFavorite[] | undefined> {
    const answer = await this.request("/api/favorites/v2/favorites");
    return answer && answer.status === 200 ? parseFavorites(answer.body) : undefined;
  }

  /**
   * The entries of the app's message center: which events of the appliances stand and which are over.
   *
   * @returns the entries, or undefined when the list did not come
   */
  public async notifications(): Promise<ServiceNotification[] | undefined> {
    const answer = await this.request(NOTIFICATIONS_PATH);
    return answer && answer.status === 200 ? parseNotifications(answer.body) : undefined;
  }

  /**
   * The recommended start for a program of this duration.
   *
   * @param haId the appliance id
   * @param durationS the program duration in seconds
   * @param range the shift range the appliance describes
   * @returns the moment in ms, `null` without a recommendation, undefined when no usable answer came
   */
  public async recommendedStart(
    haId: string,
    durationS: number,
    range?: ShiftRange,
  ): Promise<number | null | undefined> {
    const answer = await this.request(recommendationPath(haId, durationS, range, new Date(this.now())));
    return answer && answer.status === 200 ? parseRecommendation(answer.body) : undefined;
  }

  /**
   * The program recommended for the dryer after the last wash.
   *
   * @param haId the dryer's id
   * @returns the program key, `null` without a recommendation, undefined when no usable answer came
   */
  public async dryRecommendation(haId: string): Promise<string | null | undefined> {
    const answer = await this.request(`/services/connectedDry/${encodeURIComponent(haId)}`);
    return answer && answer.status === 200 ? parseConnectedDry(answer.body) : undefined;
  }

  /**
   * One request about an appliance: with the account's id first, then — refused or not found — with the short id some
   * appliances are filed under; the id that answered is kept for the appliance's next request.
   *
   * @param haId the account's appliance id
   * @param path the path for an id
   * @param binary whether the answer is bytes
   * @returns the answer, or undefined when the client stopped
   */
  private async aboutAppliance(
    haId: string,
    path: (id: string) => string,
    binary = false,
  ): Promise<ServiceAnswer | undefined> {
    const filed = this.filedAs.get(haId) ?? haId;
    let answer = await this.request(path(filed), binary);
    const short = bareId(haId);
    if (filed === haId && answer && answer.status >= 400 && answer.status !== 429 && short) {
      const second = await this.request(path(short), binary);
      if (second && second.status > 0 && second.status < 400) {
        this.filedAs.set(haId, short);
      }
      answer = second ?? answer;
    }
    return answer;
  }

  /**
   * The appliance's own description (H-08): its events and the keys of all its features.
   *
   * @param haId the appliance id
   * @returns the description, or undefined when no readable one came
   */
  public async description(haId: string): Promise<ApplianceDescription | undefined> {
    const answer = await this.aboutAppliance(haId, id => `/api/iddf/v1/iddf/${encodeURIComponent(id)}`, true);
    return answer && answer.status === 200 && answer.body instanceof Uint8Array
      ? readDescription(answer.body)
      : undefined;
  }

  /**
   * The pictures the account holds for an appliance's camera (`camera.ts`).
   *
   * @param haId the appliance id
   * @param type the appliance type as the cloud names it
   * @param kind the camera kind
   * @returns the pictures, or undefined when no usable answer came
   */
  public async pictures(haId: string, type: string, kind: CameraKind): Promise<MediaItem[] | undefined> {
    const answer = await this.aboutAppliance(haId, id => mediaListPath(id, type, kind));
    return answer && answer.status === 200 ? parseMediaItems(answer.body) : undefined;
  }

  /**
   * What the diagnostics report asks of the services about one appliance: what it is unlocked for and, with a camera,
   * which pictures the account lists — never a picture. The first request nobody answers ends it.
   *
   * @param haId the appliance id
   * @param type the appliance type as the cloud names it
   * @param kind the camera its description lists, if any
   * @returns one entry per request, its path without the appliance's id
   */
  public async reportAnswers(
    haId: string,
    type: string | undefined,
    kind: CameraKind | undefined,
  ): Promise<Array<{ path: string; status: number; data?: unknown }>> {
    const unlocks = await this.request(UNLOCKS_PATH);
    const out: Array<{ path: string; status: number; data?: unknown }> = [
      {
        path: UNLOCKS_PATH,
        status: unlocks?.status ?? 0,
        ...(unlocks?.status === 200 ? { data: parseUnlocks(unlocks.body, haId) ?? "no list" } : {}),
      },
    ];
    if (!unlocks?.status || !type || !kind) {
      return out;
    }
    const media = await this.aboutAppliance(haId, id => mediaListPath(id, type, kind));
    out.push({
      path: mediaListPath("haId", type, kind),
      status: media?.status ?? 0,
      ...(media?.status === 200 ? { data: reportedMedia(media.body) } : {}),
    });
    return out;
  }

  /**
   * One picture's bytes.
   *
   * @param haId the appliance id
   * @param identifier the picture's identifier
   * @returns the bytes, or undefined when they did not come
   */
  public async picture(haId: string, identifier: string): Promise<Uint8Array | undefined> {
    const answer = await this.aboutAppliance(haId, id => mediaPath(id, identifier), true);
    return answer && answer.status === 200 && answer.body instanceof Uint8Array && answer.body.byteLength > 0
      ? answer.body
      : undefined;
  }
}
