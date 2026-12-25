// The camera of an appliance, as the Home Connect app reaches it through the account services (app access
// only). Which appliance has one: an oven whose description lists `BSH.Common.Status.Camera.001.State`, a refrigerator, fridge-freezer, freezer or
// wine cooler whose description lists `Refrigeration.Common.StatusList.CameraList`. Where its pictures are:
// an oven's newest picture `/ui/app/v1/appliances/{haId}/oven/media/latest?type=image`,
// a cooling appliance's gallery `/ui/app/v1/appliances/{haId}/{type}/media/gallery`;
// the picture itself `/api/media/v1/{haId}/media/{identifier}`. The answer's form: `items[]`, each with `identifier`, `timestamp` (ms), `position` (required there; a
// foreign project reading a live oven treats it as optional, so a picture without one is kept as `image`),
// `mediaType`, `uploadStatus`. Measured on a real oven only by a foreign project (Siemens HS958GED1, JPEG 2592×1952).
// krobi 2026-12-17 11:00, in English: "of course, in with it" (a picture as a file after a snapshot, only on demand, a datapoint with
// its time), 11:03 "5 is the camera in general and gets implemented, if possible".

import { isRecord } from "./pure-helpers";

/** Which camera an appliance has. */
export type CameraKind = "oven" | "cooling";

/** The feature that tells an oven's camera. */
export const OVEN_CAMERA_KEY = "BSH.Common.Status.Camera.001.State";
/** The feature that tells a cooling appliance's cameras. */
export const COOLING_CAMERA_KEY = "Refrigeration.Common.StatusList.CameraList";
/** The appliance types the app asks for a cooling appliance's pictures. */
const COOLING_TYPES = new Set(["refrigerator", "fridgefreezer", "freezer", "winecooler"]);

/** The command that takes a picture (an oven's camera; sent as any other command). */
export const SNAPSHOT_COMMAND = /^BSH\.Common\.Command\.Camera\.\d{3}\.TakeSnapshot$/;
/** A cooling appliance's report on its picture upload. */
export const UPLOAD_STATUS_KEY = /^Refrigeration\.(?:Common|FridgeFreezer)\.Status\.ImageUploadStatus$/;

/**
 * The camera an appliance has, by its type and the features its own description lists.
 *
 * @param type the appliance type as the cloud names it
 * @param keys the feature keys of its description
 * @returns the kind, or undefined without a camera
 */
export function cameraKind(type: string | undefined, keys: ReadonlySet<string>): CameraKind | undefined {
  const lower = (type ?? "").toLowerCase();
  if (lower === "oven" && keys.has(OVEN_CAMERA_KEY)) {
    return "oven";
  }
  if (COOLING_TYPES.has(lower) && keys.has(COOLING_CAMERA_KEY)) {
    return "cooling";
  }
  return undefined;
}

/**
 * The path that lists an appliance's pictures.
 *
 * @param id the appliance id as the services host files it
 * @param type the appliance type as the cloud names it
 * @param kind the camera kind
 * @returns the path on the services host
 */
export function mediaListPath(id: string, type: string, kind: CameraKind): string {
  const ha = encodeURIComponent(id);
  return kind === "oven"
    ? `/ui/app/v1/appliances/${ha}/oven/media/latest?type=image`
    : `/ui/app/v1/appliances/${ha}/${encodeURIComponent(type.toLowerCase())}/media/gallery`;
}

/**
 * The path of one picture.
 *
 * @param id the appliance id as the services host files it
 * @param identifier the picture's identifier
 * @returns the path on the services host
 */
export function mediaPath(id: string, identifier: string): string {
  return `/api/media/v1/${encodeURIComponent(id)}/media/${encodeURIComponent(identifier)}`;
}

/** One picture the account holds for an appliance. */
export interface MediaItem {
  /** The picture's identifier. */
  identifier: string;
  /** When it was taken, ms. */
  timestamp: number;
  /** Which camera took it (an appliance with several has one position each); empty when the answer names none. */
  position: string;
}

/**
 * The pictures of a media answer — only pictures (no video), each with identifier, time and position (empty without
 * one).
 *
 * @param body the answer's body
 * @returns the pictures, or undefined when the answer has no list
 */
export function parseMediaItems(body: unknown): MediaItem[] | undefined {
  if (!isRecord(body) || !Array.isArray(body.items)) {
    return undefined;
  }
  const out: MediaItem[] = [];
  for (const item of body.items) {
    if (!isRecord(item)) {
      continue;
    }
    const { identifier, timestamp, position, type, mediaType } = item;
    const isPicture =
      (type === undefined || type === "image") && (typeof mediaType !== "string" || mediaType.startsWith("image/"));
    if (
      isPicture &&
      typeof identifier === "string" &&
      identifier.length > 0 &&
      typeof timestamp === "number" &&
      Number.isFinite(timestamp)
    ) {
      out.push({ identifier, timestamp, position: typeof position === "string" ? position : "" });
    }
  }
  return out;
}

/** The fields of a listed picture the diagnostics report shows with their value; of every other one only its form. */
const REPORTED_MEDIA_FIELDS = new Set(["timestamp", "position", "type", "mediaType", "uploadStatus"]);
/** How many listed pictures a report shows. */
const REPORTED_PICTURES = 20;

/**
 * The form of a value without the value itself: `string(36)`, `list(3)`, the field names of an object.
 *
 * @param value the value
 * @returns its form
 */
function formOf(value: unknown): string {
  if (typeof value === "string") {
    return `string(${value.length})`;
  }
  if (Array.isArray(value)) {
    return `list(${value.length})`;
  }
  return isRecord(value) ? `object(${Object.keys(value).join(", ")})` : value === null ? "null" : typeof value;
}

/**
 * A media answer for the diagnostics report: how many pictures, and of each its time, position, kind and upload state.
 * A picture's identifier and every field this adapter does not know stand there as their form only — nothing in the
 * report leads to a picture.
 *
 * @param body the answer's body
 * @returns what the report shows
 */
export function reportedMedia(body: unknown): unknown {
  if (!isRecord(body) || !Array.isArray(body.items)) {
    return { form: formOf(body) };
  }
  return {
    count: body.items.length,
    items: body.items
      .slice(0, REPORTED_PICTURES)
      .map(item =>
        isRecord(item)
          ? Object.fromEntries(
              Object.entries(item).map(([key, value]) => [
                key,
                REPORTED_MEDIA_FIELDS.has(key) && ["string", "number", "boolean"].includes(typeof value)
                  ? value
                  : formOf(value),
              ]),
            )
          : formOf(item),
      ),
  };
}

/**
 * The newest picture of each camera, by the segment its datapoint and file take.
 *
 * @param items the pictures
 * @returns segment → newest picture
 */
export function newestPerCamera(items: readonly MediaItem[]): Map<string, MediaItem> {
  const out = new Map<string, MediaItem>();
  for (const item of items) {
    const segment = cameraSegment(item.position);
    const known = out.get(segment);
    if (!known || item.timestamp > known.timestamp) {
      out.set(segment, item);
    }
  }
  return out;
}

/**
 * The id segment of a camera position, in camelCase (`DoorLeft` → `doorLeft`, `INSIDE` → `inside`); `image` when the
 * position has no letter or digit.
 *
 * @param position the position as the account names it
 * @returns the segment
 */
export function cameraSegment(position: string): string {
  const words = position
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^A-Za-z0-9]+/)
    .filter(word => word.length > 0)
    .map(word => (word === word.toUpperCase() ? word.toLowerCase() : word));
  if (words.length === 0) {
    return "image";
  }
  return words
    .map((word, i) => (i === 0 ? word.charAt(0).toLowerCase() : word.charAt(0).toUpperCase()) + word.slice(1))
    .join("");
}

/** How long after a snapshot the newest picture is read again while it is not there yet, ms. */
export const SNAPSHOT_READS_MS: readonly number[] = [10_000, 20_000, 40_000];
