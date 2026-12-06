import { promises as fs } from "node:fs";
import path from "node:path";
import type { Logger } from "pino";
import { z } from "zod";
import {
  BROWSER_COOKIE_SYNC_MAX_PAGE,
  BrowserCookieTombstoneSchema,
  BrowserSyncedCookieSchema,
  browserCookieKey,
  browserCookieVersionWins,
  type BrowserCookieTombstone,
  type BrowserCookieVersion,
  type BrowserSyncedCookie,
} from "@getpaseo/protocol/messages";
import { writePrivateFileAtomic } from "../private-files.js";

export const BROWSER_COOKIE_SYNC_FILE = "browser-cookie-sync.json";
/** A deletion older than this no longer needs to reach a replica that missed it. */
export const BROWSER_COOKIE_TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const BROWSER_COOKIE_MAX_PER_PROFILE = 5000;
export const BROWSER_COOKIE_MAX_PROFILES = 64;
/** How far ahead of this daemon's clock a replica's timestamp may claim to be. */
const MAX_CLOCK_LEAD_MS = 5 * 60 * 1000;

type StoredEntry = BrowserCookieVersion & { revision: number };

interface ProfileState {
  revision: number;
  updatedAt: number;
  entries: Map<string, StoredEntry>;
}

const StoredEntrySchema = z.union([
  z.object({
    kind: z.literal("cookie"),
    revision: z.number().int().nonnegative(),
    cookie: BrowserSyncedCookieSchema,
  }),
  z.object({
    kind: z.literal("tombstone"),
    revision: z.number().int().nonnegative(),
    tombstone: BrowserCookieTombstoneSchema,
  }),
]);

const StoreFileSchema = z.object({
  version: z.literal(1),
  profiles: z.record(
    z.string(),
    z.object({
      revision: z.number().int().nonnegative(),
      updatedAt: z.number().int().nonnegative(),
      entries: z.array(StoredEntrySchema),
    }),
  ),
});

export interface BrowserCookieChanges {
  cookies: BrowserSyncedCookie[];
  removed: BrowserCookieTombstone[];
}

/** The changes that won and are now stored; empty when every entry was stale. */
export interface BrowserCookiePushResult extends BrowserCookieChanges {
  /** The profile's revision after the push. */
  revision: number;
  updatedAt: number;
}

export interface BrowserCookiePullResult extends BrowserCookieChanges {
  revision: number;
  updatedAt: number;
  hasMore: boolean;
}

export interface BrowserCookieSyncStoreOptions {
  paseoHome: string;
  logger: Logger;
  now?: () => number;
  pageSize?: number;
}

/**
 * The daemon's copy of each browser profile's cookies. Merges are last-write-wins per cookie
 * (`browserCookieVersionWins`), and every stored change gets its own revision so a replica can
 * page through what it missed with `sinceRevision`.
 *
 * The file holds live session credentials: it is written 0600 and never logged.
 */
export class BrowserCookieSyncStore {
  private readonly filePath: string;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly pageSize: number;
  private profiles: Map<string, ProfileState> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: BrowserCookieSyncStoreOptions) {
    this.filePath = path.join(options.paseoHome, BROWSER_COOKIE_SYNC_FILE);
    this.logger = options.logger.child({ module: "browser-cookie-sync" });
    this.now = options.now ?? Date.now;
    this.pageSize = options.pageSize ?? BROWSER_COOKIE_SYNC_MAX_PAGE;
  }

  /** Merges a replica's changes and returns the ones that won. */
  push(profileSlug: string, changes: BrowserCookieChanges): Promise<BrowserCookiePushResult> {
    return this.serialize(async () => {
      const profiles = await this.load();
      const now = this.now();
      let profile = profiles.get(profileSlug);
      if (!profile) {
        if (profiles.size >= BROWSER_COOKIE_MAX_PROFILES) {
          throw new Error(`Cookie sync stores at most ${BROWSER_COOKIE_MAX_PROFILES} profiles`);
        }
        profile = { revision: 0, updatedAt: 0, entries: new Map() };
      }
      const accepted: BrowserCookieChanges = { cookies: [], removed: [] };
      const latest = now + MAX_CLOCK_LEAD_MS;
      for (const tombstone of changes.removed) {
        const stamped = { ...tombstone, removedAt: Math.min(tombstone.removedAt, latest) };
        if (now - stamped.removedAt > BROWSER_COOKIE_TOMBSTONE_TTL_MS) continue;
        if (this.apply(profile, { kind: "tombstone", tombstone: stamped })) {
          accepted.removed.push(stamped);
        }
      }
      for (const cookie of changes.cookies) {
        const stamped = { ...cookie, updatedAt: Math.min(cookie.updatedAt, latest) };
        if (isExpired(stamped, now)) continue;
        if (this.apply(profile, { kind: "cookie", cookie: stamped })) {
          accepted.cookies.push(stamped);
        }
      }
      const pruned = prune(profile, now);
      if (accepted.cookies.length > 0 || accepted.removed.length > 0) {
        profile.updatedAt = now;
      }
      if (accepted.cookies.length > 0 || accepted.removed.length > 0 || pruned) {
        profiles.set(profileSlug, profile);
        await this.persist(profiles);
      }
      return { revision: profile.revision, updatedAt: profile.updatedAt, ...accepted };
    });
  }

  /** Returns the changes after `sinceRevision`, oldest first, one page at a time. */
  pull(profileSlug: string, sinceRevision?: number): Promise<BrowserCookiePullResult> {
    return this.serialize(async () => {
      const profile = (await this.load()).get(profileSlug);
      if (!profile) return { revision: 0, updatedAt: 0, cookies: [], removed: [], hasMore: false };
      const now = this.now();
      // A revision from the future means this store was reset; the replica starts over.
      const since =
        sinceRevision === undefined || sinceRevision > profile.revision ? 0 : sinceRevision;
      const changed = [...profile.entries.values()]
        .filter((entry) => entry.revision > since)
        .filter((entry) => entry.kind === "tombstone" || !isExpired(entry.cookie, now))
        .sort((left, right) => left.revision - right.revision);
      const page = changed.slice(0, this.pageSize);
      const hasMore = changed.length > page.length;
      return {
        revision: hasMore ? page.at(-1)!.revision : profile.revision,
        updatedAt: profile.updatedAt,
        cookies: page.flatMap((entry) => (entry.kind === "cookie" ? [entry.cookie] : [])),
        removed: page.flatMap((entry) => (entry.kind === "tombstone" ? [entry.tombstone] : [])),
        hasMore,
      };
    });
  }

  private apply(profile: ProfileState, version: BrowserCookieVersion): boolean {
    const key = browserCookieKey(version.kind === "cookie" ? version.cookie : version.tombstone);
    if (!browserCookieVersionWins(version, profile.entries.get(key))) return false;
    profile.revision += 1;
    // Delete first so the map's insertion order stays the revision order.
    profile.entries.delete(key);
    profile.entries.set(key, { ...version, revision: profile.revision });
    return true;
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async load(): Promise<Map<string, ProfileState>> {
    if (this.profiles) return this.profiles;
    this.profiles = new Map();
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return this.profiles;
    }
    const parsed = StoreFileSchema.safeParse(safeJsonParse(raw));
    if (!parsed.success) {
      // Replicas push their whole profile again on their next connect, so starting empty
      // loses nothing a replica still has.
      this.logger.warn({ filePath: this.filePath }, "Ignoring unreadable browser cookie sync file");
      return this.profiles;
    }
    for (const [slug, stored] of Object.entries(parsed.data.profiles)) {
      const entries = new Map<string, StoredEntry>();
      for (const entry of stored.entries.toSorted((a, b) => a.revision - b.revision)) {
        entries.set(
          browserCookieKey(entry.kind === "cookie" ? entry.cookie : entry.tombstone),
          entry,
        );
      }
      this.profiles.set(slug, { revision: stored.revision, updatedAt: stored.updatedAt, entries });
    }
    return this.profiles;
  }

  private async persist(profiles: Map<string, ProfileState>): Promise<void> {
    const file: z.infer<typeof StoreFileSchema> = {
      version: 1,
      profiles: Object.fromEntries(
        [...profiles].map(([slug, profile]) => [
          slug,
          {
            revision: profile.revision,
            updatedAt: profile.updatedAt,
            entries: [...profile.entries.values()],
          },
        ]),
      ),
    };
    await writePrivateFileAtomic(this.filePath, JSON.stringify(file));
  }
}

function isExpired(cookie: BrowserSyncedCookie, now: number): boolean {
  return cookie.expirationDate !== undefined && cookie.expirationDate * 1000 <= now;
}

/** Drops expired cookies, old tombstones and the oldest cookies past the cap. */
function prune(profile: ProfileState, now: number): boolean {
  let pruned = false;
  const cookies: [string, StoredEntry & { kind: "cookie" }][] = [];
  for (const [key, entry] of profile.entries) {
    const drop =
      entry.kind === "cookie"
        ? isExpired(entry.cookie, now)
        : now - entry.tombstone.removedAt > BROWSER_COOKIE_TOMBSTONE_TTL_MS;
    if (drop) {
      profile.entries.delete(key);
      pruned = true;
    } else if (entry.kind === "cookie") cookies.push([key, entry]);
  }
  const excess = cookies.length - BROWSER_COOKIE_MAX_PER_PROFILE;
  if (excess > 0) {
    cookies.sort((left, right) => left[1].cookie.updatedAt - right[1].cookie.updatedAt);
    for (const [key] of cookies.slice(0, excess)) profile.entries.delete(key);
    pruned = true;
  }
  return pruned;
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
