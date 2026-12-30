// The event datapoints that exist from the first start on (H-08): from the appliance's own description in the app access,
// from the catalogue in the developer access.

import type { AccountDatapoints } from "./account-datapoints";
import type { BshNative, KnownState } from "./appliance-model";
import type { AdapterPort } from "./appliance-sync";
import { cameraKind } from "./camera";
import { eventKeysForType } from "./device-catalog";
import { announcedEventKeys, cloudEventKey } from "./device-description";
import { type NameSource, transformItem } from "./value-transformer";

/** What EventStates needs of the appliance sync. */
export interface EventStatesHost {
  /** Namespace-relative state id → its BSH key + candidate values; also gates object creation. */
  readonly knownStates: Map<string, KnownState>;
  /** device id → its appliance type ("WasherDryer", …) — drives the catalog (events, door form, programs). */
  readonly typeByDeviceId: Map<string, string>;
  /** Set by `stop`: the adapter is shutting down. */
  readonly stopped: boolean;
  /** Run a fire-and-forget async unit with a top-level catch (no unhandled rejection). */
  guarded(fn: () => Promise<unknown>): Promise<void>;
  /**
   * Create one state object (with its channel) and register it in the in-memory map — the one shared shape behind every
   * state-creating path (items, events, options, buttons, the reachable marker).
   */
  createState(
    deviceId: string,
    channel: string,
    id: string,
    common: ioBroker.StateCommon,
    native: BshNative,
    nameSource: NameSource,
    channelLabel?: ioBroker.StringOrTranslated,
  ): Promise<string>;
  /**
   * Bring a known state's display name and desc up to date — once, guarded by the in-memory record, so it never turns
   * into per-event object churn.
   */
  refreshLabel(fullId: string, known: KnownState, common: ioBroker.StateCommon, nameSource: NameSource): Promise<void>;
  /** What the services of the Home Connect account feed: start-time recommendation, app favourites, camera. */
  readonly accountDatapoints: Pick<AccountDatapoints, "ensureCamera">;
}

/** The event datapoints every appliance has from the start. */
export class EventStates {
  /** The appliances whose own description is being asked for, or was read, in this run (app access, H-08). */
  readonly describedAsked = new Set<string>();
  /** The event keys an appliance's own description names, as it names them — the diagnostics report shows them. */
  readonly describedEvents = new Map<string, readonly string[]>();
  private readonly createState: EventStatesHost["createState"];
  private readonly typeByDeviceId: EventStatesHost["typeByDeviceId"];

  /**
   * @param port what it uses of the injected adapter capabilities
   * @param host what it uses of the appliance sync
   */
  constructor(
    private readonly port: Pick<AdapterPort, "services" | "setStateChanged">,
    private readonly host: EventStatesHost,
  ) {
    this.createState = (...args) => host.createState(...args);
    this.typeByDeviceId = host.typeByDeviceId;
  }

  /**
   * Create the appliance's events upfront (value `false`), so no event datapoint first appears only when it first
   * fires (H-08). The developer access cannot list them: there the catalog of the appliance's type is the source
   * (device-catalog.ts), and an unknown type gets none. The app access reads the appliance's own description instead,
   * off the pass, and creates nothing ahead when none comes. Either way an event still gets its datapoint when it
   * first comes.
   *
   * @param deviceId the id-safe device path segment
   * @param haId the appliance's Home Connect id
   */
  async ensureEventStates(deviceId: string, haId: string): Promise<void> {
    const services = this.port.services?.();
    if (!services) {
      await this.createEventStates(deviceId, eventKeysForType(this.typeByDeviceId.get(deviceId)));
      return;
    }
    if (this.describedAsked.has(deviceId)) {
      return;
    }
    this.describedAsked.add(deviceId);
    void this.host.guarded(async () => {
      const described = await services.description(haId);
      if (described === undefined) {
        // No readable description: asked again on the appliance's next pass.
        this.describedAsked.delete(deviceId);
        return;
      }
      this.describedEvents.set(deviceId, described.events);
      await this.createEventStates(deviceId, announcedEventKeys(described.events, this.typeByDeviceId.get(deviceId)));
      await this.host.accountDatapoints.ensureCamera(
        deviceId,
        cameraKind(this.typeByDeviceId.get(deviceId), described.keys),
      );
    });
  }

  /**
   * The key an event has its datapoint under ({@link cloudEventKey}): whichever of its names a message carries, it
   * lands there (H-08).
   *
   * @param deviceId the id-safe device path segment
   * @param key the event key as the appliance or the cloud names it
   * @returns the key of the datapoint
   */
  eventKeyFor(deviceId: string, key: string): string {
    return cloudEventKey(key, this.typeByDeviceId.get(deviceId));
  }

  /**
   * Create the given events of an appliance with the value `false`; a known one only gets its label refreshed.
   *
   * @param deviceId the id-safe device path segment
   * @param keys the event keys
   */
  private async createEventStates(deviceId: string, keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      if (this.host.stopped) {
        return;
      }
      const t = transformItem({ key, value: undefined });
      const fullId = `${deviceId}.${t.channel}.${t.id}`;
      const known = this.host.knownStates.get(fullId);
      if (known) {
        await this.host.refreshLabel(fullId, known, t.common, t.nameSource);
        continue;
      }
      await this.createState(deviceId, t.channel, t.id, t.common, { bshKey: key }, t.nameSource);
      await this.port.setStateChanged(fullId, { val: false, ack: true });
    }
  }
}
