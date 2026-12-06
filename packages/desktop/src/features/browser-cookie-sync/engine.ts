import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  browserCookieKey,
  browserCookieVersionWins,
  type BrowserCookieTombstone,
  type BrowserCookieVersion,
  type BrowserSyncedCookie,
} from "@getpaseo/protocol/browser-cookie-sync";
import { getBrowserPartition, parseBrowserPartition } from "../browser-partition.js";
import {
  cookieFingerprint,
  isExpired,
  toSetDetails,
  toSyncedCookie,
  toTombstone,
  type CookieIdentity,
  type CookieSetDetails,
  type ElectronCookieLike,
} from "./cookie-mapping.js";

export type CookieChangeCause =
  | "inserted"
  | "inserted-no-change-overwrite"
  | "inserted-no-value-change-overwrite"
  | "explicit"
  | "overwrite"
  | "expired"
  | "evicted"
  | "expired-overwrite";

type CookieChangedListener = (
  event: unknown,
  cookie: ElectronCookieLike,
  cause: CookieChangeCause,
  removed: boolean,
) => void;

/** The part of Electron's `Cookies` the engine uses. */
export interface CookieJar {
  get(filter: Record<string, never>): Promise<ElectronCookieLike[]>;
  set(details: CookieSetDetails): Promise<void>;
  remove(url: string, name: string): Promise<void>;
  on(event: "changed", listener: CookieChangedListener): unknown;
  removeListener(event: "changed", listener: CookieChangedListener): unknown;
}

export interface BrowserCookieChanges {
  cookies: BrowserSyncedCookie[];
  removed: BrowserCookieTombstone[];
}

export interface BrowserCookieProfileChanges extends BrowserCookieChanges {
  profileSlug: string;
}

export interface BrowserCookieApplyResult {
  applied: number;
  skipped: number;
  failed: number;
}

export interface BrowserCookieSyncEngineOptions {
  jarForPartition(partition: string): CookieJar;
  /** Where the engine remembers when each cookie last changed. Holds no cookie values. */
  ledgerPath: string;
  /** Receives this machine's own cookie changes, batched. */
  emitChanges(changes: BrowserCookieProfileChanges): void;
  now?: () => number;
  debounceMs?: number;
  ledgerWriteDelayMs?: number;
  /**
   * The profile's partitions already on disk, such as host-proxied ones no tab has opened
   * this launch. Attached the first time the profile is snapshotted or applied to.
   */
  discoverPartitions?: (profileSlug: string) => Promise<string[]>;
  log?: (message: string, details?: Record<string, unknown>) => void;
}

export interface BrowserCookieSyncEngine {
  /** Starts watching a Paseo browser partition; other partitions are ignored. */
  attachPartition(partition: string): Promise<void>;
  /** Every live cookie and recent deletion of the profile, with when each last changed. */
  snapshot(profileSlug: string): Promise<BrowserCookieChanges>;
  /** Writes the changes that are newer than this machine's into every partition of the profile. */
  apply(profileSlug: string, changes: BrowserCookieChanges): Promise<BrowserCookieApplyResult>;
  /** Sends pending changes now and writes the ledger. */
  flush(): Promise<void>;
  dispose(): Promise<void>;
}

const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** How long a write waits for Chromium's `changed` event before the engine stops expecting it. */
const ECHO_TTL_MS = 30_000;

type LedgerEntry =
  | { kind: "cookie"; at: number; fingerprint: string }
  | { kind: "tombstone"; at: number; identity: CookieIdentity };

interface Profile {
  slug: string;
  partitions: Map<string, { jar: CookieJar; listener: CookieChangedListener }>;
  /** The winning version of each cookie, across every attached partition and the daemon. */
  versions: Map<string, BrowserCookieVersion>;
  /** When each cookie last changed, including cookies in partitions not attached yet. */
  ledger: Map<string, LedgerEntry>;
  queue: Promise<unknown>;
  pending: {
    cookies: Map<string, BrowserSyncedCookie>;
    removed: Map<string, BrowserCookieTombstone>;
  };
  timer: ReturnType<typeof setTimeout> | null;
  /** The cookies the engine wrote and whose `changed` events it has not seen, by partition and key. */
  echoes: Map<string, { cookie: BrowserSyncedCookie; at: number }>;
  /** Attaches the local and on-disk partitions once, before the profile's first snapshot or apply. */
  attached: Promise<void> | null;
}

function identityOf(version: BrowserCookieVersion): CookieIdentity {
  return version.kind === "cookie" ? version.cookie : version.tombstone;
}

function ledgerEntryOf(version: BrowserCookieVersion): LedgerEntry {
  return version.kind === "cookie"
    ? {
        kind: "cookie",
        at: version.cookie.updatedAt,
        fingerprint: cookieFingerprint(version.cookie),
      }
    : {
        kind: "tombstone",
        at: version.tombstone.removedAt,
        identity: {
          name: version.tombstone.name,
          domain: version.tombstone.domain,
          path: version.tombstone.path,
          hostOnly: version.tombstone.hostOnly,
        },
      };
}

/**
 * Whether `received` is what Chromium stored for our write of `written`. Chromium may shorten
 * the expiry (it caps cookies at 400 days from now) but changes nothing else.
 */
function isEchoOf(written: BrowserSyncedCookie, received: BrowserSyncedCookie): boolean {
  if (
    written.value !== received.value ||
    written.secure !== received.secure ||
    written.httpOnly !== received.httpOnly ||
    written.sameSite !== received.sameSite
  ) {
    return false;
  }
  if (written.expirationDate === undefined || received.expirationDate === undefined) {
    return written.expirationDate === received.expirationDate;
  }
  return received.expirationDate <= written.expirationDate + 1;
}

function sameCookie(
  version: BrowserCookieVersion | undefined,
  cookie: BrowserSyncedCookie,
): boolean {
  return (
    version?.kind === "cookie" && cookieFingerprint(version.cookie) === cookieFingerprint(cookie)
  );
}

/**
 * Keeps every partition of a browser profile, local and host-proxied, on one set of cookies,
 * and exchanges changes with the daemon through `emitChanges` and `apply`.
 *
 * Each cookie's winning version lives in `versions`. A write the engine makes updates
 * `versions` first and records the write in `echoes`, so the `changed` event Chromium raises
 * for it is recognized and not sent back out, even when Chromium stored the cookie with a
 * shorter expiry. All work for a profile runs in order on its queue.
 */
export function createBrowserCookieSyncEngine(
  options: BrowserCookieSyncEngineOptions,
): BrowserCookieSyncEngine {
  const now = options.now ?? Date.now;
  const debounceMs = options.debounceMs ?? 900;
  const ledgerWriteDelayMs = options.ledgerWriteDelayMs ?? 1000;
  const log = options.log ?? (() => {});
  const profiles = new Map<string, Profile>();
  let storedLedger: Promise<Record<string, Record<string, LedgerEntry>>> | null = null;
  let ledgerTimer: ReturnType<typeof setTimeout> | null = null;
  let ledgerWrite: Promise<void> = Promise.resolve();
  let disposed = false;

  function readLedger() {
    storedLedger ??= readFile(options.ledgerPath, "utf8")
      .then((raw) => {
        const parsed = JSON.parse(raw) as { version?: unknown; profiles?: unknown };
        return parsed.version === 1 && typeof parsed.profiles === "object" && parsed.profiles
          ? (parsed.profiles as Record<string, Record<string, LedgerEntry>>)
          : {};
      })
      .catch(() => ({}));
    return storedLedger;
  }

  function scheduleLedgerWrite(): void {
    if (ledgerTimer || disposed) return;
    ledgerTimer = setTimeout(() => {
      ledgerTimer = null;
      void writeLedger();
    }, ledgerWriteDelayMs);
    ledgerTimer.unref?.();
  }

  function writeLedger(): Promise<void> {
    const cutoff = now() - TOMBSTONE_TTL_MS;
    const snapshot: Record<string, Record<string, LedgerEntry>> = {};
    for (const profile of profiles.values()) {
      const entries: Record<string, LedgerEntry> = {};
      for (const [key, entry] of profile.ledger) {
        if (entry.kind === "tombstone" && entry.at < cutoff) continue;
        entries[key] = entry;
      }
      snapshot[profile.slug] = entries;
    }
    const data = JSON.stringify({ version: 1, profiles: snapshot });
    ledgerWrite = ledgerWrite.then(async () => {
      await mkdir(path.dirname(options.ledgerPath), { recursive: true });
      const temporary = `${options.ledgerPath}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, data, { mode: 0o600 });
        await rename(temporary, options.ledgerPath);
      } catch (error) {
        await rm(temporary, { force: true });
        log("Failed to write the browser cookie sync ledger", { error: String(error) });
      }
      return undefined;
    });
    return ledgerWrite;
  }

  function profileFor(slug: string): Profile {
    let profile = profiles.get(slug);
    if (profile) return profile;
    const created: Profile = {
      slug,
      partitions: new Map(),
      versions: new Map(),
      ledger: new Map(),
      queue: readLedger().then((stored) => {
        for (const [key, entry] of Object.entries(stored[slug] ?? {}))
          created.ledger.set(key, entry);
        for (const [key, entry] of created.ledger) {
          if (entry.kind === "tombstone") {
            created.versions.set(key, {
              kind: "tombstone",
              tombstone: toTombstone(entry.identity, entry.at),
            });
          }
        }
        return undefined;
      }),
      pending: { cookies: new Map(), removed: new Map() },
      timer: null,
      echoes: new Map(),
      attached: null,
    };
    profiles.set(slug, created);
    profile = created;
    return profile;
  }

  function run<T>(profile: Profile, operation: () => Promise<T> | T): Promise<T> {
    const result = profile.queue.then(operation);
    profile.queue = result.catch((error: unknown) => {
      log("Browser cookie sync operation failed", {
        profileSlug: profile.slug,
        error: String(error),
      });
    });
    return result;
  }

  function setVersion(profile: Profile, key: string, version: BrowserCookieVersion): void {
    profile.versions.set(key, version);
    profile.ledger.set(key, ledgerEntryOf(version));
    scheduleLedgerWrite();
  }

  function forget(profile: Profile, key: string): void {
    profile.versions.delete(key);
    profile.ledger.delete(key);
    scheduleLedgerWrite();
  }

  function queueChange(profile: Profile, key: string, version: BrowserCookieVersion): void {
    if (version.kind === "cookie") {
      profile.pending.removed.delete(key);
      profile.pending.cookies.set(key, version.cookie);
    } else {
      profile.pending.cookies.delete(key);
      profile.pending.removed.set(key, version.tombstone);
    }
    if (profile.timer || disposed) return;
    profile.timer = setTimeout(() => emitPending(profile), debounceMs);
    profile.timer.unref?.();
  }

  function emitPending(profile: Profile): void {
    if (profile.timer) clearTimeout(profile.timer);
    profile.timer = null;
    const cookies = [...profile.pending.cookies.values()];
    const removed = [...profile.pending.removed.values()];
    profile.pending.cookies.clear();
    profile.pending.removed.clear();
    if (cookies.length === 0 && removed.length === 0) return;
    try {
      options.emitChanges({ profileSlug: profile.slug, cookies, removed });
    } catch (error) {
      log("Failed to emit browser cookie changes", { error: String(error) });
    }
  }

  /** Writes `version` into one partition. Returns false when Chromium rejects it. */
  async function writeToJar(
    profile: Profile,
    partition: string,
    jar: CookieJar,
    version: BrowserCookieVersion,
  ): Promise<boolean> {
    const echoKey = `${partition}\u0000${browserCookieKey(identityOf(version))}`;
    try {
      if (version.kind === "cookie") {
        // Expect Chromium's event for this write before making it: it may arrive first.
        profile.echoes.set(echoKey, { cookie: version.cookie, at: now() });
        await jar.set(toSetDetails(version.cookie));
      } else {
        // An https URL matches secure and non-secure cookies alike.
        const { domain, path: cookiePath, name } = version.tombstone;
        await jar.remove(`https://${domain.replace(/^\./, "")}${cookiePath || "/"}`, name);
      }
      return true;
    } catch (error) {
      profile.echoes.delete(echoKey);
      const identity = identityOf(version);
      log("Skipped a synced cookie Chromium rejected", {
        name: identity.name,
        domain: identity.domain,
        path: identity.path,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  async function writeToPartitions(
    profile: Profile,
    version: BrowserCookieVersion,
    except?: string,
  ): Promise<boolean> {
    let ok = true;
    for (const [partition, { jar }] of profile.partitions) {
      if (partition === except) continue;
      if (!(await writeToJar(profile, partition, jar, version))) ok = false;
    }
    return ok;
  }

  async function onChanged(
    profile: Profile,
    partition: string,
    raw: ElectronCookieLike,
    cause: CookieChangeCause,
    removed: boolean,
  ): Promise<void> {
    const at = now();
    const cookie = toSyncedCookie(raw, at);
    if (!cookie) return;
    const key = browserCookieKey(cookie);
    const current = profile.versions.get(key);
    if (removed) {
      // An overwrite is followed by the insert that replaces it.
      if (cause === "overwrite" || cause === "expired-overwrite") return;
      // Expiry happens on every machine by itself; eviction is this partition's own capacity.
      if (cause === "expired") {
        if (sameCookie(current, cookie)) forget(profile, key);
        return;
      }
      if (cause !== "explicit" || current?.kind === "tombstone") return;
      const tombstone: BrowserCookieVersion = {
        kind: "tombstone",
        tombstone: toTombstone(cookie, at),
      };
      setVersion(profile, key, tombstone);
      queueChange(profile, key, tombstone);
      await writeToPartitions(profile, tombstone, partition);
      return;
    }
    if (takeEcho(profile, partition, key, cookie)) {
      // Our own write. When Chromium stored it differently (a capped expiry), remember what it
      // stored so later reads match, without treating it as a change: the cookie keeps its
      // `updatedAt` and is not sent anywhere.
      if (current?.kind === "cookie" && !sameCookie(current, cookie)) {
        setVersion(profile, key, { kind: "cookie", cookie: storedAs(current.cookie, cookie) });
      }
      return;
    }
    if (sameCookie(current, cookie)) return;
    if (isExpired(cookie, at)) return;
    const version: BrowserCookieVersion = { kind: "cookie", cookie };
    setVersion(profile, key, version);
    queueChange(profile, key, version);
    await writeToPartitions(profile, version, partition);
  }

  /** Consumes the expectation of our own write's `changed` event when `received` is it. */
  function takeEcho(
    profile: Profile,
    partition: string,
    key: string,
    received: BrowserSyncedCookie,
  ): boolean {
    const echoKey = `${partition}\u0000${key}`;
    const expected = profile.echoes.get(echoKey);
    if (!expected) return false;
    if (now() - expected.at > ECHO_TTL_MS) {
      profile.echoes.delete(echoKey);
      return false;
    }
    if (!isEchoOf(expected.cookie, received)) return false;
    profile.echoes.delete(echoKey);
    return true;
  }

  /** `written` as Chromium stored it: the same cookie, possibly with a shorter expiry. */
  function storedAs(
    written: BrowserSyncedCookie,
    received: BrowserSyncedCookie,
  ): BrowserSyncedCookie {
    return received.expirationDate === undefined
      ? written
      : { ...written, expirationDate: received.expirationDate };
  }

  /** Folds a newly attached partition's cookies into the profile and catches it up. */
  async function reconcile(profile: Profile, partition: string, jar: CookieJar): Promise<void> {
    const at = now();
    const local = new Map<string, BrowserSyncedCookie>();
    for (const raw of await jar.get({})) {
      const probe = toSyncedCookie(raw, 0);
      if (!probe || isExpired(probe, at)) continue;
      const key = browserCookieKey(probe);
      const entry = profile.ledger.get(key);
      // A cookie the ledger has never seen predates sync: it loses to any synced version.
      const updatedAt =
        entry?.kind === "cookie" && entry.fingerprint === cookieFingerprint(probe) ? entry.at : 0;
      local.set(key, { ...probe, updatedAt });
    }
    for (const [key, cookie] of local) {
      const incoming: BrowserCookieVersion = { kind: "cookie", cookie };
      const current = profile.versions.get(key);
      if (sameCookie(current, cookie)) continue;
      if (browserCookieVersionWins(incoming, current)) {
        setVersion(profile, key, incoming);
        queueChange(profile, key, incoming);
        await writeToPartitions(profile, incoming, partition);
      } else if (current) {
        await writeToJar(profile, partition, jar, current);
      }
    }
    // Cookies this partition lacks: catch it up.
    for (const [key, version] of profile.versions) {
      if (local.has(key) || version.kind === "tombstone") continue;
      if (isExpired(version.cookie, at)) continue;
      await writeToJar(profile, partition, jar, version);
    }
  }

  async function attach(profile: Profile, partition: string): Promise<void> {
    if (profile.partitions.has(partition) || disposed) return;
    const jar = options.jarForPartition(partition);
    const listener: CookieChangedListener = (_event, cookie, cause, removed) => {
      // `run` logs a failure; the event has no caller to report it to.
      run(profile, () => onChanged(profile, partition, cookie, cause, removed)).catch(() => {});
    };
    // Listen before reading so a change during the read is queued, not lost.
    jar.on("changed", listener);
    profile.partitions.set(partition, { jar, listener });
    await run(profile, () => reconcile(profile, partition, jar));
  }

  /** The profile, with its local partition and every partition of it on disk attached. */
  async function attachedProfile(profileSlug: string): Promise<Profile> {
    const profile = profileFor(profileSlug);
    profile.attached ??= (async () => {
      const partitions = [getBrowserPartition({ kind: "local" }, profileSlug)];
      try {
        partitions.push(...((await options.discoverPartitions?.(profileSlug)) ?? []));
      } catch (error) {
        log("Failed to discover browser partitions", { profileSlug, error: String(error) });
      }
      for (const partition of new Set(partitions)) {
        if (parseBrowserPartition(partition)?.profileSlug !== profileSlug) continue;
        // `run` already logged a failed reconcile; the other partitions still attach.
        await attach(profile, partition).catch(() => {});
      }
    })();
    await profile.attached;
    return profile;
  }

  return {
    async attachPartition(partition) {
      const parsed = parseBrowserPartition(partition);
      if (!parsed || disposed) return;
      await attach(profileFor(parsed.profileSlug), partition);
    },

    async snapshot(profileSlug) {
      const profile = await attachedProfile(profileSlug);
      return run(profile, () => {
        const at = now();
        const cookies: BrowserSyncedCookie[] = [];
        const removed: BrowserCookieTombstone[] = [];
        for (const version of profile.versions.values()) {
          if (version.kind === "cookie") {
            if (!isExpired(version.cookie, at)) cookies.push(version.cookie);
          } else if (at - version.tombstone.removedAt <= TOMBSTONE_TTL_MS) {
            removed.push(version.tombstone);
          }
        }
        return { cookies, removed };
      });
    },

    async apply(profileSlug, changes) {
      const profile = await attachedProfile(profileSlug);
      return run(profile, async () => {
        const result: BrowserCookieApplyResult = { applied: 0, skipped: 0, failed: 0 };
        const at = now();
        const incoming: BrowserCookieVersion[] = [
          ...changes.removed.map((tombstone) => ({ kind: "tombstone" as const, tombstone })),
          ...changes.cookies.map((cookie) => ({ kind: "cookie" as const, cookie })),
        ];
        for (const version of incoming) {
          const key = browserCookieKey(identityOf(version));
          if (
            (version.kind === "cookie" && isExpired(version.cookie, at)) ||
            !browserCookieVersionWins(version, profile.versions.get(key))
          ) {
            result.skipped += 1;
            continue;
          }
          // Remote changes are not sent back: `versions` changes before the write, so the
          // write's own `changed` event matches and is ignored.
          setVersion(profile, key, version);
          if (await writeToPartitions(profile, version)) result.applied += 1;
          else result.failed += 1;
        }
        return result;
      });
    },

    async flush() {
      await Promise.all([...profiles.values()].map((profile) => profile.queue));
      for (const profile of profiles.values()) emitPending(profile);
      if (ledgerTimer) {
        clearTimeout(ledgerTimer);
        ledgerTimer = null;
      }
      await writeLedger();
    },

    async dispose() {
      if (disposed) return;
      await this.flush();
      disposed = true;
      for (const profile of profiles.values()) {
        for (const { jar, listener } of profile.partitions.values()) {
          jar.removeListener("changed", listener);
        }
        profile.partitions.clear();
      }
    },
  };
}
