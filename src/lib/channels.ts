// The channels of a device tree and the folders of its numbered parts — cooking zones, favourites, cavities (H-15) —,
// each with its name.

import type { KnownState } from "./appliance-model";
import type { AdapterPort } from "./appliance-sync";
import { type I18nKey, tName } from "./i18n";
import { type PartValue, isPartPosition, partValue } from "./numbered-parts";
import type { ProgramHistory } from "./program-history";
import { PROGRAM_UIDS } from "./program-uids";
import { cleanLabel, humanizeId } from "./pure-helpers";
import { runNumber } from "./run-ordinal";
import { programLabels } from "./value-labels";
import { partText, shortEnum } from "./value-transformer";

/** The translated channel names — the adapter's own structure, not cloud text. */
const CHANNEL_KEYS: Record<string, I18nKey> = {
  info: "channelInfo",
  status: "channelStatus",
  run: "channelRun",
  counters: "channelCounters",
  settings: "channelSettings",
  events: "channelEvents",
  doors: "channelDoors",
  programs: "channelPrograms",
  options: "channelOptions",
  commands: "channelCommands",
  history: "channelHistory",
  camera: "channelCamera",
  zones: "channelZones",
  favorites: "channelFavorites",
  cavities: "channelCavities",
  presets: "channelPresets",
  favoriteGroups: "channelFavoriteGroups",
  cavityDoors: "channelCavityDoors",
  scheduledTasks: "channelScheduledTasks",
};

/** The name of a numbered part's folder by the position the appliance reports for it (`ZoneSelector`, `CavitySelector`). */
export const PART_POSITIONS: Record<string, Record<string, I18nKey>> = {
  zones: {
    Center: "zoneCenter",
    FrontCenter: "zoneFrontCenter",
    FrontLeft: "zoneFrontLeft",
    FrontRight: "zoneFrontRight",
    Left: "zoneLeft",
    Rear: "zoneRear",
    RearLeft: "zoneRearLeft",
    RearRight: "zoneRearRight",
    Right: "zoneRight",
  },
  cavities: {
    Bottom: "cavityBottom",
    BottomLeft: "cavityBottomLeft",
    BottomRight: "cavityBottomRight",
    Center: "cavityCenter",
    Left: "cavityLeft",
    Main: "cavityMain",
    Right: "cavityRight",
    Secondary: "cavitySecondary",
    Top: "cavityTop",
    TopLeft: "cavityTopLeft",
    TopRight: "cavityTopRight",
  },
};

/**
 * The name of a numbered part's folder: its position where the appliance reported one, else its kind and number
 * ("Cooking zone front left", "Favourite 1").
 *
 * @param folder the channel of the part's kind, e.g. `zones`
 * @param number the appliance's number of the part
 * @param position the full value of its position, when known
 * @returns the name to store
 */
export function partName(folder: string, number: string, position: string | undefined): ioBroker.StringOrTranslated {
  const place = position === undefined ? undefined : PART_POSITIONS[folder]?.[position.split(".").at(-1) ?? ""];
  return place ? tName(place) : partText(folder, number);
}

/**
 * The display name of a channel object: a translation object for the known
 * channels, a readable label for anything else (the `misc` fallback).
 *
 * @param channel the channel id
 * @returns the name to store
 */
export function channelName(channel: string): ioBroker.StringOrTranslated {
  const key = CHANNEL_KEYS[channel];
  return key ? tName(key) : humanizeId(channel);
}

/** What Channels needs of the appliance sync. */
export interface ChannelsHost {
  /** Namespace-relative state id → its BSH key + candidate values; also gates object creation. */
  readonly knownStates: Map<string, KnownState>;
  /** device id → its appliance type ("WasherDryer", …) — drives the catalog (events, door form, programs). */
  readonly typeByDeviceId: Map<string, string>;
  /** The decoded program records: history, statistics, last run. */
  readonly history: Pick<ProgramHistory, "historyRun" | "programKeyFor" | "programUids">;
}

/** The channels of a device tree and the folders of its numbered parts. */
export class Channels {
  /** Channel paths written this run — a channel object is written once, not per datapoint. */
  readonly writtenChannels = new Set<string>();
  /** The folders of numbered parts (`<device>.zones.500`) with the position or label they are named by. */
  readonly partFolders = new Map<string, { position?: string; label?: string }>();

  /**
   * @param port what it uses of the injected adapter capabilities
   * @param host what it uses of the appliance sync
   */
  constructor(
    private readonly port: Pick<AdapterPort, "extendObject">,
    private readonly host: ChannelsHost,
  ) {}

  /**
   * Take what names a numbered part's folder: its position (`ZoneSelector`) or the name the user gave it. A folder that
   * stands already gets the new name; one that does not is created with it.
   *
   * @param deviceId the id-safe device path segment
   * @param part the part's value
   * @param value what the appliance sent
   */
  async namePart(deviceId: string, part: PartValue, value: unknown): Promise<void> {
    const position = isPartPosition(part);
    if (typeof value !== "string" || (!position && part.field !== "Name")) {
      return;
    }
    const rel = `${deviceId}.${part.channel}`;
    const before = this.partFolders.get(rel);
    const text = position ? value : cleanLabel(value);
    if (position && text.length === 0) {
      return;
    }
    const now = position ? { ...before, position: text } : { ...before, label: text.length > 0 ? text : undefined };
    if (before?.position === now.position && before?.label === now.label) {
      return;
    }
    this.partFolders.set(rel, now);
    if ([...this.host.knownStates.keys()].some(id => id.startsWith(`${rel}.`))) {
      await this.port.extendObject(rel, this.partFolder(rel, part));
    }
  }

  /**
   * The folder object of a numbered part: the number the appliance gives it, and the position it is named by.
   *
   * @param rel the namespace-relative channel id
   * @param part a value of the part
   * @returns the object to write
   */
  private partFolder(rel: string, part: PartValue): ioBroker.PartialObject {
    const { position, label } = this.partFolders.get(rel) ?? {};
    const field = part.part.charAt(0).toLowerCase() + part.part.slice(1);
    return {
      type: "channel",
      common: { name: label ?? partName(part.folder, part.number, position) },
      native: { [field]: part.number, ...(position === undefined ? {} : { [`${field}Selector`]: position }) },
    };
  }

  /**
   * Write the channel a datapoint lives in — once per run. A numbered part's folder stands in the channel of its kind,
   * which is written first.
   *
   * @param deviceId the id-safe device path segment
   * @param channel the channel path below the appliance
   * @param bshKey the datapoint's BSH key, if it has one
   * @param label the channel's name when it is none of the fixed channels (a program's statistics)
   */
  async writeChannel(
    deviceId: string,
    channel: string,
    bshKey: string | undefined,
    label?: ioBroker.StringOrTranslated,
  ): Promise<void> {
    const rel = `${deviceId}.${channel}`;
    if (this.writtenChannels.has(rel)) {
      return;
    }
    const part = bshKey === undefined ? undefined : partValue(bshKey);
    if (part) {
      await this.writeChannel(deviceId, part.folder, undefined);
      let named: { position?: string; label?: string } | undefined;
      do {
        // A name that arrives while the folder is being written is taken at once: later it would be no news.
        named = this.partFolders.get(rel);
        await this.port.extendObject(rel, this.partFolder(rel, part));
      } while (named !== this.partFolders.get(rel));
    } else {
      await this.port.extendObject(rel, {
        type: "channel",
        common: { name: label ?? channelName(channel) },
        native: {},
      });
    }
    this.writtenChannels.add(rel);
  }

  /**
   * The name of a channel inside another one: a run of the history, or a program's statistics.
   *
   * @param deviceId the id-safe device path segment
   * @param parent the channel it stands in
   * @param segment its own id segment
   * @returns its name, or undefined where the segment names no run and no program the adapter knows
   */
  nestedChannelName(deviceId: string, parent: string, segment: string): ioBroker.StringOrTranslated | undefined {
    if (parent === "history") {
      const n = runNumber(segment);
      return n === undefined ? undefined : this.host.history.historyRun(n).label;
    }
    if (parent !== "statistics") {
      return undefined;
    }
    const uids = [
      ...Object.keys(this.host.history.programUids.get(deviceId) ?? {}),
      ...Object.keys(PROGRAM_UIDS[this.host.typeByDeviceId.get(deviceId) ?? ""] ?? {}),
    ].map(Number);
    for (const uid of uids) {
      const key = this.host.history.programKeyFor(deviceId, uid);
      // `<tail><number>` where two programs of the appliance end alike (statisticsSegment)
      if (key !== undefined && (segment === shortEnum(key) || segment === `${shortEnum(key)}${uid}`)) {
        return programLabels(key);
      }
    }
    const numbered = /^program(\d+)$/.exec(segment);
    return numbered ? tName("unknownProgram", Number(numbered[1])) : undefined;
  }
}
