import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { BrowserSyncedCookie } from "@getpaseo/protocol/messages";
import { createTestLogger } from "../../test-utils/test-logger.js";
import {
  BROWSER_COOKIE_MAX_PER_PROFILE,
  BROWSER_COOKIE_SYNC_FILE,
  BROWSER_COOKIE_TOMBSTONE_TTL_MS,
  BrowserCookieSyncStore,
} from "./store.js";

const NOW = 1_800_000_000_000;
const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function home(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "cookie-sync-"));
  homes.push(dir);
  return dir;
}

function store(paseoHome: string, options: { now?: number; pageSize?: number } = {}) {
  return new BrowserCookieSyncStore({
    paseoHome,
    logger: createTestLogger(),
    now: () => options.now ?? NOW,
    ...(options.pageSize ? { pageSize: options.pageSize } : {}),
  });
}

function cookie(overrides: Partial<BrowserSyncedCookie> = {}): BrowserSyncedCookie {
  return {
    name: "sid",
    value: "v1",
    domain: ".ebay.com",
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "lax",
    expirationDate: NOW / 1000 + 3600,
    hostOnly: false,
    updatedAt: NOW - 1000,
    ...overrides,
  };
}

function tombstone(overrides: Partial<{ name: string; removedAt: number; domain: string }> = {}) {
  return {
    name: "sid",
    domain: ".ebay.com",
    path: "/",
    hostOnly: false,
    removedAt: NOW,
    ...overrides,
  };
}

describe("BrowserCookieSyncStore", () => {
  test("persists merged cookies to a private file that a new store reads back", async () => {
    const dir = await home();
    const first = store(dir);
    const pushed = await first.push("default", { cookies: [cookie()], removed: [] });
    expect(pushed).toMatchObject({ revision: 1, cookies: [cookie()], removed: [] });

    const file = path.join(dir, BROWSER_COOKIE_SYNC_FILE);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    const reopened = await store(dir).pull("default");
    expect(reopened).toEqual({
      revision: 1,
      updatedAt: NOW,
      cookies: [cookie()],
      removed: [],
      hasMore: false,
    });
  });

  test("keeps the newest version of each cookie, whichever replica pushes first", async () => {
    const sync = store(await home());
    await sync.push("default", {
      cookies: [cookie({ value: "new", updatedAt: NOW - 10 })],
      removed: [],
    });

    const stale = await sync.push("default", {
      cookies: [cookie({ value: "old", updatedAt: NOW - 20 })],
      removed: [tombstone({ removedAt: NOW - 30 })],
    });
    expect(stale).toMatchObject({ revision: 1, cookies: [], removed: [] });
    expect((await sync.pull("default")).cookies.map((entry) => entry.value)).toEqual(["new"]);

    await sync.push("default", { cookies: [], removed: [tombstone({ removedAt: NOW - 5 })] });
    expect(await sync.pull("default")).toMatchObject({
      cookies: [],
      removed: [tombstone({ removedAt: NOW - 5 })],
    });

    await sync.push("default", {
      cookies: [cookie({ value: "again", updatedAt: NOW - 1 })],
      removed: [],
    });
    expect((await sync.pull("default")).cookies.map((entry) => entry.value)).toEqual(["again"]);
  });

  test("a deletion beats a cookie set in the same millisecond", async () => {
    const sync = store(await home());
    await sync.push("default", { cookies: [cookie({ updatedAt: NOW - 5 })], removed: [] });
    await sync.push("default", { cookies: [], removed: [tombstone({ removedAt: NOW - 5 })] });
    expect(await sync.pull("default")).toMatchObject({
      cookies: [],
      removed: [{ removedAt: NOW - 5 }],
    });
  });

  test("keys host-only and domain cookies apart and domains case-insensitively", async () => {
    const sync = store(await home());
    await sync.push("default", {
      cookies: [
        cookie({ value: "domain" }),
        cookie({ value: "host", domain: "www.ebay.com", hostOnly: true }),
        cookie({ value: "upper", domain: ".EBAY.com", updatedAt: NOW - 1 }),
      ],
      removed: [],
    });
    const { cookies } = await sync.pull("default");
    expect(cookies.map((entry) => entry.value).sort()).toEqual(["host", "upper"]);
  });

  test("drops expired cookies and tombstones past their 30 days", async () => {
    const dir = await home();
    const sync = store(dir);
    const pushed = await sync.push("default", {
      cookies: [
        cookie({ name: "gone", expirationDate: NOW / 1000 - 1 }),
        cookie({ name: "soon", expirationDate: NOW / 1000 + 60 }),
      ],
      removed: [
        tombstone({ name: "ancient", removedAt: NOW - BROWSER_COOKIE_TOMBSTONE_TTL_MS - 1 }),
        tombstone({ name: "recent" }),
      ],
    });
    expect(pushed.cookies.map((entry) => entry.name)).toEqual(["soon"]);
    expect(pushed.removed.map((entry) => entry.name)).toEqual(["recent"]);

    const later = store(dir, { now: NOW + BROWSER_COOKIE_TOMBSTONE_TTL_MS + 120_000 });
    expect(await later.pull("default")).toMatchObject({
      cookies: [],
      removed: [tombstone({ name: "recent" })],
    });
    await later.push("default", { cookies: [], removed: [] });
    expect(
      JSON.parse(await readFile(path.join(dir, BROWSER_COOKIE_SYNC_FILE), "utf8")),
    ).toMatchObject({
      profiles: { default: { entries: [] } },
    });
  });

  test("keeps at most the newest cookies a profile allows", async () => {
    const sync = store(await home());
    const cookies = Array.from({ length: BROWSER_COOKIE_MAX_PER_PROFILE + 3 }, (_, index) =>
      cookie({ name: `c${index}`, updatedAt: NOW - 100_000 + index }),
    );
    for (let start = 0; start < cookies.length; start += 500) {
      await sync.push("default", { cookies: cookies.slice(start, start + 500), removed: [] });
    }
    const names = new Set<string>();
    let since: number | undefined;
    for (;;) {
      const page = await sync.pull("default", since);
      for (const entry of page.cookies) names.add(entry.name);
      since = page.revision;
      if (!page.hasMore) break;
    }
    expect(names.size).toBe(BROWSER_COOKIE_MAX_PER_PROFILE);
    expect(["c0", "c1", "c2"].some((name) => names.has(name))).toBe(false);
  });

  test("pages changes after a revision in revision order", async () => {
    const sync = store(await home(), { pageSize: 2 });
    await sync.push("default", {
      cookies: [cookie({ name: "a" }), cookie({ name: "b" }), cookie({ name: "c" })],
      removed: [],
    });
    await sync.push("default", { cookies: [], removed: [tombstone({ name: "a" })] });

    // "a" changed again at revision 4, so it arrives once, as the deletion, after "b" and "c".
    const first = await sync.pull("default");
    expect(first).toMatchObject({ revision: 3, hasMore: true, removed: [] });
    expect(first.cookies.map((entry) => entry.name)).toEqual(["b", "c"]);
    const second = await sync.pull("default", first.revision);
    expect(second).toMatchObject({
      revision: 4,
      hasMore: false,
      cookies: [],
      removed: [{ name: "a" }],
    });

    expect(await sync.pull("default", 4)).toMatchObject({
      cookies: [],
      removed: [],
      hasMore: false,
    });
    // A revision ahead of the store means the store was reset: the replica gets everything.
    expect((await sync.pull("default", 99)).hasMore).toBe(true);
    expect(await sync.pull("unknown")).toEqual({
      revision: 0,
      updatedAt: 0,
      cookies: [],
      removed: [],
      hasMore: false,
    });
  });

  test("caps a timestamp from a replica whose clock runs far ahead", async () => {
    const sync = store(await home());
    const pushed = await sync.push("default", {
      cookies: [cookie({ updatedAt: NOW + 86_400_000 })],
      removed: [],
    });
    expect(pushed.cookies[0]!.updatedAt).toBe(NOW + 5 * 60 * 1000);
    await sync.push("default", {
      cookies: [cookie({ value: "next", updatedAt: NOW + 5 * 60 * 1000 + 1 })],
      removed: [],
    });
    expect((await sync.pull("default")).cookies[0]!.value).toBe("v1");
  });

  test("serializes concurrent pushes into distinct revisions", async () => {
    const sync = store(await home());
    const results = await Promise.all(
      ["a", "b", "c", "d"].map((name) =>
        sync.push("default", { cookies: [cookie({ name })], removed: [] }),
      ),
    );
    expect(results.map((result) => result.revision).sort()).toEqual([1, 2, 3, 4]);
  });

  test("starts empty instead of failing when the file is unreadable", async () => {
    const dir = await home();
    await writeFile(path.join(dir, BROWSER_COOKIE_SYNC_FILE), "{not json");
    const sync = store(dir);
    expect((await sync.pull("default")).cookies).toEqual([]);
    expect((await sync.push("default", { cookies: [cookie()], removed: [] })).revision).toBe(1);
  });

  test("keeps profiles apart", async () => {
    const sync = store(await home());
    await sync.push("work", { cookies: [cookie({ value: "work" })], removed: [] });
    await sync.push("default", { cookies: [cookie({ value: "home" })], removed: [] });
    expect((await sync.pull("work")).cookies.map((entry) => entry.value)).toEqual(["work"]);
    expect((await sync.pull("default")).cookies.map((entry) => entry.value)).toEqual(["home"]);
  });
});
