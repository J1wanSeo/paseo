import { describe, expect, test } from "vitest";
import type { BrowserSyncedCookie } from "@getpaseo/protocol/browser-cookie-sync";
import { cookieFingerprint, toSetDetails, toSyncedCookie } from "./cookie-mapping.js";

function cookie(overrides: Partial<BrowserSyncedCookie> = {}): BrowserSyncedCookie {
  return {
    name: "sid",
    value: "v",
    domain: ".ebay.com",
    path: "/signin",
    secure: true,
    httpOnly: true,
    sameSite: "lax",
    expirationDate: 1_900_000_000,
    hostOnly: false,
    updatedAt: 5,
    ...overrides,
  };
}

describe("toSetDetails", () => {
  test("keeps the Domain attribute of a domain cookie and builds its URL from it", () => {
    expect(toSetDetails(cookie())).toEqual({
      url: "https://ebay.com/signin",
      name: "sid",
      value: "v",
      domain: ".ebay.com",
      path: "/signin",
      secure: true,
      httpOnly: true,
      expirationDate: 1_900_000_000,
      sameSite: "lax",
    });
  });

  test("omits Domain for a host-only cookie and uses http for an insecure one", () => {
    const details = toSetDetails(
      cookie({ domain: "www.hoottown.com", hostOnly: true, secure: false, path: "" }),
    );
    expect(details).toMatchObject({ url: "http://www.hoottown.com/", path: "/", secure: false });
    expect(details).not.toHaveProperty("domain");
  });

  test("forces Secure on prefixed cookies and drops Domain from __Host- cookies", () => {
    const host = toSetDetails(cookie({ name: "__Host-session", secure: false, path: "/" }));
    expect(host).toMatchObject({ url: "https://ebay.com/", secure: true });
    expect(host).not.toHaveProperty("domain");
    expect(toSetDetails(cookie({ name: "__Secure-id", secure: false }))).toMatchObject({
      url: "https://ebay.com/signin",
      domain: ".ebay.com",
      secure: true,
    });
  });

  test("leaves a session cookie without an expiry", () => {
    const details = toSetDetails(cookie({ session: true, expirationDate: undefined }));
    expect(details).not.toHaveProperty("expirationDate");
  });
});

describe("toSyncedCookie", () => {
  test("reads an Electron cookie and marks a cookie without expiry as a session cookie", () => {
    expect(
      toSyncedCookie(
        { name: "a", value: "b", domain: "x.com", hostOnly: true, sameSite: "unspecified" },
        9,
      ),
    ).toEqual({
      name: "a",
      value: "b",
      domain: "x.com",
      path: "/",
      secure: false,
      httpOnly: false,
      sameSite: "unspecified",
      hostOnly: true,
      session: true,
      updatedAt: 9,
    });
    expect(toSyncedCookie({ name: "a", value: "b", sameSite: "lax" }, 9)).toBeNull();
  });
});

describe("cookieFingerprint", () => {
  test("changes with the value and attributes, not with updatedAt or sub-second expiry", () => {
    const base = cookieFingerprint(cookie());
    expect(cookieFingerprint(cookie({ updatedAt: 99 }))).toBe(base);
    expect(cookieFingerprint(cookie({ expirationDate: 1_900_000_000.4 }))).toBe(base);
    expect(cookieFingerprint(cookie({ value: "w" }))).not.toBe(base);
    expect(cookieFingerprint(cookie({ httpOnly: false }))).not.toBe(base);
    expect(cookieFingerprint(cookie({ expirationDate: 1_900_000_001 }))).not.toBe(base);
  });
});
