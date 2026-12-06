import { z } from "zod";

/**
 * Browser cookie sync: desktop clients share one browser profile's cookies through a daemon.
 *
 * Cookies are credentials. The daemon stores them for its own principals and gates every
 * operation on `workspace.write`, the same authority that already lets a client drive the
 * desktop browser through the network tunnel.
 */

/** Most cookies or tombstones one push may carry. Clients split bigger changes into batches. */
export const BROWSER_COOKIE_SYNC_MAX_BATCH = 500;
/** Most cookies plus tombstones one pull response carries; `hasMore` asks for the next page. */
export const BROWSER_COOKIE_SYNC_MAX_PAGE = 500;
export const BROWSER_COOKIE_SYNC_MAX_PROFILE_SLUG_LENGTH = 128;
// Chromium caps a cookie's name plus value at 4096 bytes, its domain at 255 and its path at 1024.
const MAX_COOKIE_NAME_LENGTH = 4096;
const MAX_COOKIE_VALUE_LENGTH = 4096;
const MAX_COOKIE_DOMAIN_LENGTH = 256;
const MAX_COOKIE_PATH_LENGTH = 1024;
const MAX_CLIENT_ID_LENGTH = 256;

const Timestamp = z.number().int().nonnegative();
const ProfileSlug = z.string().min(1).max(BROWSER_COOKIE_SYNC_MAX_PROFILE_SLUG_LENGTH);
const CookieName = z.string().max(MAX_COOKIE_NAME_LENGTH);
const CookieDomain = z.string().min(1).max(MAX_COOKIE_DOMAIN_LENGTH);
const CookiePath = z.string().max(MAX_COOKIE_PATH_LENGTH);

export const BrowserCookieSameSiteSchema = z.enum([
  "unspecified",
  "no_restriction",
  "lax",
  "strict",
]);

/** A cookie as Electron reports it, stamped with when it last changed on its source machine. */
export const BrowserSyncedCookieSchema = z.object({
  name: CookieName,
  value: z.string().max(MAX_COOKIE_VALUE_LENGTH),
  domain: CookieDomain,
  path: CookiePath,
  secure: z.boolean(),
  httpOnly: z.boolean(),
  sameSite: BrowserCookieSameSiteSchema,
  /** Seconds since the epoch; absent for a session cookie. */
  expirationDate: z.number().nonnegative().optional(),
  hostOnly: z.boolean(),
  session: z.boolean().optional(),
  /** Milliseconds since the epoch. The newest `updatedAt` or `removedAt` for a cookie wins. */
  updatedAt: Timestamp,
});

/** Records that a user or site deleted a cookie, so the deletion wins over older copies. */
export const BrowserCookieTombstoneSchema = z.object({
  name: CookieName,
  domain: CookieDomain,
  path: CookiePath,
  hostOnly: z.boolean(),
  removedAt: Timestamp,
});

const CookieBatch = {
  cookies: z.array(BrowserSyncedCookieSchema).max(BROWSER_COOKIE_SYNC_MAX_BATCH),
  removed: z.array(BrowserCookieTombstoneSchema).max(BROWSER_COOKIE_SYNC_MAX_BATCH),
};

export const BrowserCookieSyncPushRequestSchema = z.object({
  type: z.literal("browser.cookie_sync.push.request"),
  requestId: z.string(),
  profileSlug: ProfileSlug,
  sourceClientId: z.string().max(MAX_CLIENT_ID_LENGTH),
  updatedAt: Timestamp,
  ...CookieBatch,
});

export const BrowserCookieSyncPushResponseSchema = z.object({
  type: z.literal("browser.cookie_sync.push.response"),
  payload: z.object({
    requestId: z.string(),
    profileSlug: z.string(),
    /** The profile's revision after the push. */
    revision: z.number().int().nonnegative(),
    error: z.string().nullable(),
  }),
});

export const BrowserCookieSyncPullRequestSchema = z.object({
  type: z.literal("browser.cookie_sync.pull.request"),
  requestId: z.string(),
  profileSlug: ProfileSlug,
  /** Return only what changed after this revision; omit for the whole profile. */
  sinceRevision: z.number().int().nonnegative().optional(),
  /** Also send `browser.cookie_sync.changed` when another session changes this profile. */
  observe: z.boolean().optional(),
});

export const BrowserCookieSyncPullResponseSchema = z.object({
  type: z.literal("browser.cookie_sync.pull.response"),
  payload: z.object({
    requestId: z.string(),
    profileSlug: z.string(),
    /** Pass as the next `sinceRevision`. */
    revision: z.number().int().nonnegative(),
    updatedAt: Timestamp,
    cookies: z.array(BrowserSyncedCookieSchema),
    removed: z.array(BrowserCookieTombstoneSchema),
    /** More changes follow `revision`; pull again with it. */
    hasMore: z.boolean(),
    /** Set when the request asked to observe; `browser.cookie_sync.changed` carries it. */
    subscriptionId: z.string().optional(),
    error: z.string().nullable(),
  }),
});

/** Sent to each other session observing the profile when a push changes it. */
export const BrowserCookieSyncChangedSchema = z.object({
  type: z.literal("browser.cookie_sync.changed"),
  payload: z.object({
    subscriptionId: z.string(),
    profileSlug: z.string(),
    revision: z.number().int().nonnegative(),
    sourceClientId: z.string(),
    updatedAt: Timestamp,
    cookies: z.array(BrowserSyncedCookieSchema),
    removed: z.array(BrowserCookieTombstoneSchema),
  }),
});

export type BrowserCookieSameSite = z.infer<typeof BrowserCookieSameSiteSchema>;
export type BrowserSyncedCookie = z.infer<typeof BrowserSyncedCookieSchema>;
export type BrowserCookieTombstone = z.infer<typeof BrowserCookieTombstoneSchema>;
export type BrowserCookieSyncPushRequest = z.infer<typeof BrowserCookieSyncPushRequestSchema>;
export type BrowserCookieSyncPushPayload = z.infer<
  typeof BrowserCookieSyncPushResponseSchema
>["payload"];
export type BrowserCookieSyncPullRequest = z.infer<typeof BrowserCookieSyncPullRequestSchema>;
export type BrowserCookieSyncPullPayload = z.infer<
  typeof BrowserCookieSyncPullResponseSchema
>["payload"];
export type BrowserCookieSyncChangedPayload = z.infer<
  typeof BrowserCookieSyncChangedSchema
>["payload"];

/** The identity two copies of a cookie share; matches how Chromium keys its cookie store. */
export function browserCookieKey(cookie: {
  name: string;
  domain: string;
  path: string;
  hostOnly: boolean;
}): string {
  return `${cookie.hostOnly ? "h" : "d"}|${cookie.domain.toLowerCase()}|${cookie.path}|${cookie.name}`;
}

export type BrowserCookieVersion =
  | { kind: "cookie"; cookie: BrowserSyncedCookie }
  | { kind: "tombstone"; tombstone: BrowserCookieTombstone };

function versionTime(version: BrowserCookieVersion): number {
  return version.kind === "cookie" ? version.cookie.updatedAt : version.tombstone.removedAt;
}

function cookieContent(cookie: BrowserSyncedCookie): string {
  return JSON.stringify([
    cookie.value,
    cookie.secure,
    cookie.httpOnly,
    cookie.sameSite,
    cookie.expirationDate ?? null,
    cookie.session ?? null,
  ]);
}

/**
 * Last write wins. Every replica, daemon and desktop, decides with this one rule so they
 * converge: the newer timestamp wins, a deletion beats a cookie set in the same millisecond,
 * and two different cookies from the same millisecond resolve by content.
 */
export function browserCookieVersionWins(
  incoming: BrowserCookieVersion,
  existing: BrowserCookieVersion | undefined,
): boolean {
  if (!existing) return true;
  const incomingTime = versionTime(incoming);
  const existingTime = versionTime(existing);
  if (incomingTime !== existingTime) return incomingTime > existingTime;
  if (incoming.kind === "tombstone") return existing.kind === "cookie";
  if (existing.kind === "tombstone") return false;
  return cookieContent(incoming.cookie) > cookieContent(existing.cookie);
}
