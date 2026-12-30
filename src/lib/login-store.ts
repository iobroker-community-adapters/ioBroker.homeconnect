// The stored login: encrypted in a file of the instance's data folder, moved there once from the datapoint an older
// version kept it in (decision 3).

import { readDataFile, removeDataFile, setAsideDataFile, writeDataFile } from "./data-file";
import { errText } from "./err-text";
import type { KnownObjects } from "./known-objects";
import { type StoredToken, type TokenMode, extractRefreshToken, storedLoginMode } from "./oauth";
import type { OwnTree } from "./own-tree";
import { isRecord } from "./pure-helpers";
import type { StateMirror } from "./state-mirror";

/** The datapoint that held the stored login up to 2.0.0-alpha — moved into the login file at start, then deleted. */
const SESSION_STATE = "auth.session";

/** The stored login's file in the instance's data folder. */
const LOGIN_FILE = "login.json";

/** The name an unreadable login file is kept under instead of being overwritten by the next sign-in. */
const LOGIN_FILE_ASIDE = "login.unreadable.json";

/** What LoginStore needs of the adapter. */
export interface LoginStoreHost extends Pick<ioBroker.Adapter, "decrypt" | "encrypt" | "log"> {
  /**
   * The own objects as the database holds them, read once in onReady (fleet master): a write that would change nothing
   * is left out, and overlapping writes of one object follow each other.
   */
  readonly known: KnownObjects;
  /**
   * The own states' last values, read once in onReady: a read-only state is compared here instead of in the database
   * (tooling round 62 — `setStateChangedAsync` reads the state on every call).
   */
  readonly stateMirror: StateMirror;
  /**
   * The instance's data folder ("" until onReady knows it): the login file and the places of the last day, which
   * outlive a restart there (request-budget.ts).
   */
  readonly dataDir: string;
  /**
   * The way this instance signs in: only the setting `app` chooses the app access (beta); anything else, also a missing
   * or mistyped value, is the developer access.
   */
  accessMode(): TokenMode;
  /** The own objects and states: read once, written only on a change. */
  readonly tree: Pick<OwnTree, "fullId" | "removeOwn" | "setStateRemembered">;
}

/** The stored login. */
export class LoginStore {
  /** A login the move out of `auth.session` could not write into the file — this run still signs in with it. */
  private unmovedSession: string | undefined;

  /**
   * @param host what it uses of the adapter
   */
  constructor(private readonly host: LoginStoreHost) {}

  /**
   * The stored login lives as a file in the instance's data folder (fleet standard, Werkbank round 173 R173-13: a
   * secret the adapter creates is never a datapoint; every access goes through the fleet master `data-file.ts`). Up to
   * 2.0.0-alpha it stood in the datapoint `auth.session`: its value moves into the file once — the previous adapter
   * generation's cleartext JSON encrypted on the way — and the datapoint is deleted. A file that already holds a login is
   * newer and stays. When the file cannot be written, the datapoint stays for the next start and this run keeps the login
   * in memory.
   */
  async moveSessionToFile(): Promise<void> {
    const held = this.host.stateMirror.held(this.host.tree.fullId(SESSION_STATE))?.val;
    const session = typeof held === "string" ? held : "";
    if (session.length > 0 && this.storedSession() === undefined) {
      try {
        this.writeSession(extractRefreshToken(session) ? this.host.encrypt(session) : session);
      } catch (e) {
        this.unmovedSession = session;
        this.host.log.warn(
          `Could not move the stored Home Connect login into the instance's data folder (${errText(e)}) — it stays where it is until the next start.`,
        );
        return;
      }
    }
    if (this.host.known.get(SESSION_STATE) !== undefined) {
      await this.host.tree.removeOwn(SESSION_STATE, false);
    }
  }

  /**
   * The login text in the login file. A file that cannot be read is set aside — kept for a look instead of being
   * overwritten by the next sign-in — and counts as no login, like a file of another form.
   *
   * @returns the stored (encrypted) login text, or undefined
   */
  private storedSession(): string | undefined {
    if (!this.host.dataDir) {
      return undefined;
    }
    const read = readDataFile(this.host.dataDir, LOGIN_FILE);
    if (read.error !== undefined) {
      let kept = "";
      try {
        setAsideDataFile(this.host.dataDir, LOGIN_FILE, LOGIN_FILE_ASIDE);
        kept = ` — the file was kept as ${LOGIN_FILE_ASIDE}`;
      } catch (e) {
        this.host.log.debug(`Could not set the unreadable login file aside: ${errText(e)}`);
      }
      this.host.log.warn(
        `The stored Home Connect login could not be read (${read.error})${kept}; a new sign-in is required.`,
      );
      return undefined;
    }
    const session = isRecord(read.value) ? read.value.session : undefined;
    return typeof session === "string" && session.length > 0 ? session : undefined;
  }

  /**
   * Store the encrypted login text in the login file.
   *
   * @param session the encrypted login text
   * @throws {Error} when the data folder is unknown or the file cannot be written
   */
  private writeSession(session: string): void {
    if (!this.host.dataDir) {
      throw new Error("the instance's data folder is unknown");
    }
    writeDataFile(this.host.dataDir, LOGIN_FILE, { session });
  }

  /**
   * Read the refresh token out of the login file, handling both our own encrypted
   * format and the previous adapter's cleartext JSON (so a version update keeps the login).
   *
   * @returns the refresh token, or undefined if none is stored
   */
  async loadRefreshToken(): Promise<string | undefined> {
    // "" = never signed in: it decrypts to "" and carries no token.
    const raw = this.storedSession() ?? this.unmovedSession ?? "";
    // Previous adapter: cleartext JSON — extractRefreshToken reads it directly. Our format: encrypted JSON.
    let plain = raw;
    if (!extractRefreshToken(raw)) {
      try {
        plain = this.host.decrypt(raw);
      } catch {
        // Encrypted with another installation's secret — the ioBroker data was moved to a new
        // system, or restored from a backup of another one. Unreadable is not the same as absent:
        // the user is told why a sign-in is asked for again.
        this.host.log.warn(
          "The stored Home Connect login cannot be read on this system (it was saved by another ioBroker installation) — a new sign-in is required.",
        );
        return undefined;
      }
    }
    const token = extractRefreshToken(plain);
    return token && (await this.ofThisAccess(plain)) ? token : undefined;
  }

  /**
   * Whether a stored login belongs to the access the settings choose. A login of the other access cannot sign in on
   * this one (another client): it is dropped once, and a new sign-in on the chosen way follows.
   *
   * @param plain the stored login text, decrypted
   * @returns true when it may be used
   */
  private async ofThisAccess(plain: string): Promise<boolean> {
    if (storedLoginMode(plain) === this.host.accessMode()) {
      return true;
    }
    this.host.log.info(
      "The Home Connect access was changed in the settings — the stored login belongs to the other access, a new sign-in is required.",
    );
    await this.clearStoredLogin();
    return false;
  }

  /**
   * Persist a freshly obtained token, encrypted, in the login file.
   *
   * @param token the token to store
   */
  saveToken(token: StoredToken): void {
    this.writeSession(this.host.encrypt(JSON.stringify(token)));
    this.unmovedSession = undefined;
  }

  /**
   * Forget the stored login: the file, and a login the move could not take out of `auth.session` yet.
   */
  async clearStoredLogin(): Promise<void> {
    if (this.host.dataDir) {
      removeDataFile(this.host.dataDir, LOGIN_FILE);
    }
    if (this.unmovedSession !== undefined) {
      this.unmovedSession = undefined;
      await this.host.tree.setStateRemembered(SESSION_STATE, { val: "", ack: true });
    }
  }
}
