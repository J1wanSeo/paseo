import { describe, expect, it } from "vitest";
import {
  BROWSER_COOKIE_SYNC_MAX_BATCH,
  browserCookieKey,
  ServerInfoStatusPayloadSchema,
  WSInboundMessageSchema,
} from "./messages.js";
import { validateWSOutboundMessage } from "./validation/ws-outbound.js";

const cookie = {
  name: "sid",
  value: "abc",
  domain: ".ebay.com",
  path: "/",
  secure: true,
  httpOnly: true,
  sameSite: "lax" as const,
  expirationDate: 1_900_000_000,
  hostOnly: false,
  updatedAt: 1_800_000_000_000,
};
const tombstone = {
  name: "old",
  domain: "www.ebay.com",
  path: "/",
  hostOnly: true,
  removedAt: 1_800_000_000_001,
};

function inbound(message: Record<string, unknown>) {
  return WSInboundMessageSchema.safeParse({ type: "session", message });
}

function outbound(message: Record<string, unknown>) {
  return validateWSOutboundMessage({ type: "session", message });
}

describe("browser cookie sync protocol messages", () => {
  it("accepts server_info with and without features.browserCookieSync", () => {
    const base = { status: "server_info", serverId: "srv_1" };
    expect(ServerInfoStatusPayloadSchema.parse(base).features?.browserCookieSync).toBeUndefined();
    expect(
      ServerInfoStatusPayloadSchema.parse({ ...base, features: { browserCookieSync: true } })
        .features?.browserCookieSync,
    ).toBe(true);
  });

  it("parses push and pull requests", () => {
    const push = {
      type: "browser.cookie_sync.push.request",
      requestId: "req-1",
      profileSlug: "default",
      sourceClientId: "client-a",
      updatedAt: 1_800_000_000_000,
      cookies: [cookie, { ...cookie, name: "s", expirationDate: undefined, session: true }],
      removed: [tombstone],
    };
    expect(inbound(push).success).toBe(true);
    for (const pull of [
      { type: "browser.cookie_sync.pull.request", requestId: "req-2", profileSlug: "work" },
      {
        type: "browser.cookie_sync.pull.request",
        requestId: "req-3",
        profileSlug: "work",
        sinceRevision: 42,
        observe: true,
      },
    ]) {
      expect(inbound(pull)).toMatchObject({ success: true, data: { message: pull } });
    }
  });

  it("rejects pushes over the batch limit or with malformed cookies", () => {
    const push = (overrides: Record<string, unknown>) => ({
      type: "browser.cookie_sync.push.request",
      requestId: "req-1",
      profileSlug: "default",
      sourceClientId: "client-a",
      updatedAt: 1,
      cookies: [],
      removed: [],
      ...overrides,
    });
    expect(inbound(push({})).success).toBe(true);
    const tooMany = Array.from({ length: BROWSER_COOKIE_SYNC_MAX_BATCH + 1 }, () => cookie);
    expect(inbound(push({ cookies: tooMany })).success).toBe(false);
    expect(inbound(push({ removed: tooMany.map(() => tombstone) })).success).toBe(false);
    expect(inbound(push({ profileSlug: "" })).success).toBe(false);
    expect(inbound(push({ profileSlug: "x".repeat(129) })).success).toBe(false);
    expect(inbound(push({ cookies: [{ ...cookie, sameSite: "none" }] })).success).toBe(false);
    expect(inbound(push({ cookies: [{ ...cookie, value: "v".repeat(4097) }] })).success).toBe(
      false,
    );
    expect(inbound(push({ cookies: [{ ...cookie, domain: "" }] })).success).toBe(false);
    expect(inbound(push({ cookies: [{ ...cookie, updatedAt: -1 }] })).success).toBe(false);
    expect(inbound(push({ removed: [{ ...tombstone, removedAt: 1.5 }] })).success).toBe(false);
  });

  it("validates the push and pull responses and the changed event via zod-aot", () => {
    const messages = [
      {
        type: "browser.cookie_sync.push.response",
        payload: { requestId: "req-1", profileSlug: "default", revision: 7, error: null },
      },
      {
        type: "browser.cookie_sync.pull.response",
        payload: {
          requestId: "req-2",
          profileSlug: "default",
          revision: 7,
          updatedAt: 1_800_000_000_000,
          cookies: [cookie],
          removed: [tombstone],
          hasMore: false,
          subscriptionId: "sub-1",
          error: null,
        },
      },
      {
        type: "browser.cookie_sync.changed",
        payload: {
          subscriptionId: "sub-1",
          profileSlug: "default",
          revision: 8,
          sourceClientId: "client-a",
          updatedAt: 1_800_000_000_000,
          cookies: [cookie],
          removed: [tombstone],
        },
      },
    ];
    for (const message of messages) {
      expect(outbound(message)).toEqual({
        success: true,
        data: { type: "session", message },
        skipped: [],
      });
    }
    expect(
      outbound({ ...messages[2], payload: { ...messages[2]!.payload, cookies: [{}] } }).success,
    ).toBe(false);
  });

  it("keys cookies by host-only flag, case-insensitive domain, path and name", () => {
    expect(browserCookieKey(cookie)).toBe("d|.ebay.com|/|sid");
    expect(browserCookieKey({ ...cookie, domain: ".EBAY.com" })).toBe(browserCookieKey(cookie));
    expect(browserCookieKey({ ...cookie, hostOnly: true })).not.toBe(browserCookieKey(cookie));
    expect(browserCookieKey({ ...cookie, path: "/a" })).not.toBe(browserCookieKey(cookie));
    expect(browserCookieKey({ ...cookie, name: "SID" })).not.toBe(browserCookieKey(cookie));
  });
});
