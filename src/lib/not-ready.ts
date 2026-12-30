// The re-reads of an appliance that answered "connection still initializing" after it was switched on (H-13).

import { type ReadStep, parseAppliancePath } from "./appliance-model";
import type { AdapterPort } from "./appliance-sync";

/**
 * Delays of the re-reads after an appliance answered that its connection is
 * still initializing — one per attempt, then the adapter waits for the next
 * reconnect. An appliance that was just switched on sends CONNECTED before it
 * can answer; measured live (2026-09-18/20/23) it was ready 52 s to 2.5 min later,
 * and nothing but a second online edge ever read it again. Worst case: three
 * requests over 3.5 minutes.
 */
const NOT_READY_RETRY_MS = [30_000, 60_000, 120_000] as const;

/** What NotReady needs of the appliance sync. */
export interface NotReadyHost {
  /** haId → device id (model + number, see device-id.ts), for routing stream events. */
  readonly deviceIdByHaId: Map<string, string>;
  /** device id → its last written reachable value, the single source for the instance summary. */
  readonly reachableByDeviceId: Map<string, boolean>;
  /** Set by `stop`: the adapter is shutting down. */
  readonly stopped: boolean;
  /**
   * The log label for a device: `Name (id)` — the name for the human, the id to find the folder in the tree (fleet
   * convention, mirrors govee's deviceLabel).
   */
  label(deviceId: string): string;
  /** Run a fire-and-forget async unit with a top-level catch (no unhandled rejection). */
  guarded(fn: () => Promise<unknown>): Promise<void>;
  /** Sync a connected appliance's full data tree. */
  syncApplianceData(deviceId: string, haId: string, only?: ReadStep): Promise<void>;
}

/** The re-reads of an appliance that answered "not ready". */
export class NotReady {
  /** device ids whose running pass met "connection still initializing" — the pass stops there. */
  readonly notReady = new Set<string>();
  /** device id → the armed re-read after "not ready" (at most one per appliance). */
  readonly retryTimers = new Map<string, unknown>();
  /** device id → how many "not ready" re-reads were armed since the last full read. */
  readonly retryAttempts = new Map<string, number>();
  private readonly guarded: NotReadyHost["guarded"];
  private readonly label: NotReadyHost["label"];
  private readonly reachableByDeviceId: NotReadyHost["reachableByDeviceId"];
  private readonly syncApplianceData: NotReadyHost["syncApplianceData"];

  /**
   * @param port what it uses of the injected adapter capabilities
   * @param host what it uses of the appliance sync
   */
  constructor(
    private readonly port: Pick<AdapterPort, "clearTimer" | "log" | "setTimer">,
    private readonly host: NotReadyHost,
  ) {
    this.guarded = (...args) => host.guarded(...args);
    this.label = (...args) => host.label(...args);
    this.reachableByDeviceId = host.reachableByDeviceId;
    this.syncApplianceData = (...args) => host.syncApplianceData(...args);
  }

  /**
   * The transport's report that an appliance answered "connection still
   * initializing" (`SDK.Error.HomeAppliance.Connection.Initialization.Failed`) —
   * its running pass stops after the current step and a re-read is armed.
   *
   * @param path the request path the answer came for
   */
  noteNotReady(path: string): void {
    const parsed = parseAppliancePath(path);
    const deviceId = parsed ? this.host.deviceIdByHaId.get(parsed.haId) : undefined;
    if (deviceId) {
      this.notReady.add(deviceId);
    }
  }

  /**
   * Arm the next re-read of an appliance that answered "not ready", on the
   * {@link NOT_READY_RETRY_MS} back-off; after the last stage the adapter waits
   * for the appliance's next reconnect. All on debug: an appliance that is not
   * ready is a state, not a log line.
   *
   * @param deviceId the id-safe device path segment
   * @param haId the appliance's haId
   */
  scheduleNotReadyRetry(deviceId: string, haId: string): void {
    if (this.host.stopped || this.retryTimers.has(deviceId)) {
      return;
    }
    if (this.reachableByDeviceId.get(deviceId) === false) {
      // Went offline while the read was on its way: its next CONNECTED reads it.
      // A re-read now would only meet an offline appliance.
      this.retryAttempts.delete(deviceId);
      return;
    }
    const attempt = this.retryAttempts.get(deviceId) ?? 0;
    if (attempt >= NOT_READY_RETRY_MS.length) {
      this.retryAttempts.delete(deviceId);
      this.port.log.debug(
        `${this.label(deviceId)} did not finish connecting — its data is read on its next reconnect.`,
      );
      return;
    }
    const delay = NOT_READY_RETRY_MS[attempt];
    this.retryAttempts.set(deviceId, attempt + 1);
    this.port.log.debug(`${this.label(deviceId)} is still initializing — reading it again in ${delay / 1000} s.`);
    this.retryTimers.set(
      deviceId,
      this.port.setTimer(() => {
        this.retryTimers.delete(deviceId);
        if (this.reachableByDeviceId.get(deviceId) === false) {
          this.retryAttempts.delete(deviceId);
          return;
        }
        void this.guarded(() => this.syncApplianceData(deviceId, haId));
      }, delay),
    );
  }

  /**
   * Drop an appliance's pending "not ready" re-read and its back-off.
   *
   * @param deviceId the id-safe device path segment
   */
  cancelNotReadyRetry(deviceId: string): void {
    const handle = this.retryTimers.get(deviceId);
    if (handle !== undefined) {
      this.port.clearTimer(handle);
      this.retryTimers.delete(deviceId);
    }
    this.retryAttempts.delete(deviceId);
  }
}
