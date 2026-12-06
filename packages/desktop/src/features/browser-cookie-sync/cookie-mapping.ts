import { createHash } from "node:crypto";
import type {
  BrowserCookieTombstone,
  BrowserSyncedCookie,
} from "@getpaseo/protocol/browser-cookie-sync";

/** The fields of Electron's `Cookie` this module reads. */
export interface ElectronCookieLike {
  name: string;
  value: string;
  domain?: string;
  hostOnly?: boolean;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  session?: boolean;
  expirationDate?: number;
  sameSite: BrowserSyncedCookie["sameSite"];
}

/** The details Electron's `cookies.set` takes. */
export interface CookieSetDetails {
  url: string;
  name: string;
  value: string;
  domain?: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  expirationDate?: number;
  sameSite: BrowserSyncedCookie["sameSite"];
}

export type CookieIdentity = Pick<BrowserSyncedCookie, "name" | "domain" | "path" | "hostOnly">;

function requiresSecure(name: string): boolean {
  return name.startsWith("__Host-") || name.startsWith("__Secure-");
}

/** Reads an Electron cookie as a synced cookie, or null when it has no domain to key it by. */
export function toSyncedCookie(
  cookie: ElectronCookieLike,
  updatedAt: number,
): BrowserSyncedCookie | null {
  if (!cookie.domain) return null;
  const session = cookie.session ?? cookie.expirationDate === undefined;
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path || "/",
    secure: cookie.secure === true || requiresSecure(cookie.name),
    httpOnly: cookie.httpOnly === true,
    sameSite: cookie.sameSite,
    ...(!session && cookie.expirationDate !== undefined
      ? { expirationDate: cookie.expirationDate }
      : {}),
    hostOnly: cookie.hostOnly === true,
    ...(session ? { session: true } : {}),
    updatedAt,
  };
}

export function toTombstone(cookie: CookieIdentity, removedAt: number): BrowserCookieTombstone {
  return {
    name: cookie.name,
    domain: cookie.domain,
    path: cookie.path,
    hostOnly: cookie.hostOnly,
    removedAt,
  };
}

/** The `cookies.set` call that recreates a synced cookie in another partition. */
export function toSetDetails(cookie: BrowserSyncedCookie): CookieSetDetails {
  const host = cookie.domain.replace(/^\./, "");
  const secure = cookie.secure || requiresSecure(cookie.name);
  const path = cookie.path || "/";
  // A host-only cookie has no Domain attribute, and a __Host- cookie must not have one.
  const omitDomain = cookie.hostOnly || cookie.name.startsWith("__Host-");
  return {
    url: `${secure ? "https://" : "http://"}${host}${path}`,
    name: cookie.name,
    value: cookie.value,
    ...(omitDomain ? {} : { domain: cookie.domain }),
    path,
    secure,
    httpOnly: cookie.httpOnly,
    ...(cookie.session || cookie.expirationDate === undefined
      ? {}
      : { expirationDate: cookie.expirationDate }),
    sameSite: cookie.sameSite,
  };
}

/** Whether `cookie` describes the same stored cookie as `other`; ignores `updatedAt`. */
export function cookieFingerprint(cookie: BrowserSyncedCookie): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        cookie.value,
        cookie.secure,
        cookie.httpOnly,
        cookie.sameSite,
        // Chromium stores expiry in microseconds; whole seconds survive the round trip.
        cookie.expirationDate === undefined ? null : Math.floor(cookie.expirationDate),
      ]),
    )
    .digest("hex")
    .slice(0, 32);
}

export function isExpired(cookie: BrowserSyncedCookie, now: number): boolean {
  return cookie.expirationDate !== undefined && cookie.expirationDate * 1000 <= now;
}
