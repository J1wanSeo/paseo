import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { BrowserSyncedCookie } from "@getpaseo/protocol/browser-cookie-sync";
import { getBrowserPartition } from "../browser-partition.js";
import type { CookieSetDetails, ElectronCookieLike } from "./cookie-mapping.js";
import {
  createBrowserCookieSyncEngine,
  type BrowserCookieProfileChanges,
  type BrowserCookieSyncEngine,
  type CookieChangeCause,
  type CookieJar,
} from "./engine.js";

const NOW = 1_800_000_000_000;
const DAY_SECONDS = 24 * 60 * 60;
const MAX_EXPIRY_SECONDS = NOW / 1000 + 400 * DAY_SECONDS;
const LOCAL = getBrowserPartition({ kind: "local" }, "default");
const HOST = getBrowserPartition({ kind: "host", serverId: "srv-mbp" }, "default");
const WORK = getBrowserPartition({ kind: "local" }, "work");

type Listener = (
  event: unknown,
  cookie: ElectronCookieLike,
  cause: CookieChangeCause,
  removed: boolean,
) => void;

/** A cookie jar that raises `changed` events the way Chromium does, after the write settles. */
class FakeJar implements CookieJar {
  readonly cookies = new Map<string, ElectronCookieLike>();
  private readonly listeners = new Set<Listener>();
  writes = 0;

  async get(): Promise<ElectronCookieLike[]> {
    return structuredClone([...this.cookies.values()]);
  }

  async set(details: CookieSetDetails): Promise<void> {
    this.writes += 1;
    if (details.sameSite === "no_restriction" && !details.secure) {
      throw new Error("Failed to set cookie: SameSite=None requires Secure");
    }
    const host = new URL(details.url).hostname;
    this.store(
      {
        name: details.name,
        value: details.value,
        domain: details.domain ? `.${details.domain.replace(/^\./, "")}` : host,
        hostOnly: !details.domain,
        path: details.path,
        secure: details.secure,
        httpOnly: details.httpOnly,
        sameSite: details.sameSite,
        session: details.expirationDate === undefined,
        // Chromium caps a cookie's expiry at 400 days from now.
        ...(details.expirationDate !== undefined
          ? { expirationDate: Math.min(details.expirationDate, MAX_EXPIRY_SECONDS) }
          : {}),
      },
      "inserted",
    );
  }

  async remove(url: string, name: string): Promise<void> {
    this.writes += 1;
    const host = new URL(url).hostname;
    for (const [key, cookie] of this.cookies) {
      if (cookie.name === name && cookie.domain?.replace(/^\./, "") === host) {
        this.cookies.delete(key);
        this.emit(cookie, "explicit", true);
      }
    }
  }

  on(_event: "changed", listener: Listener) {
    this.listeners.add(listener);
    return this;
  }

  removeListener(_event: "changed", listener: Listener) {
    this.listeners.delete(listener);
    return this;
  }

  /** What a page's `document.cookie = ...` or a Set-Cookie header does. */
  page(cookie: Partial<ElectronCookieLike> & { name: string; value: string }): void {
    this.store(
      {
        domain: ".ebay.com",
        hostOnly: false,
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "lax",
        expirationDate: NOW / 1000 + 3600,
        ...cookie,
      },
      "inserted",
    );
  }

  pageRemove(name: string, cause: CookieChangeCause = "explicit"): void {
    for (const [key, cookie] of this.cookies) {
      if (cookie.name !== name) continue;
      this.cookies.delete(key);
      this.emit(cookie, cause, true);
    }
  }

  private store(cookie: ElectronCookieLike, cause: CookieChangeCause): void {
    const key = `${cookie.hostOnly ? "h" : "d"}|${cookie.domain}|${cookie.path}|${cookie.name}`;
    const previous = this.cookies.get(key);
    if (previous) this.emit(previous, "overwrite", true);
    this.cookies.set(key, cookie);
    this.emit(cookie, cause, false);
  }

  private emit(cookie: ElectronCookieLike, cause: CookieChangeCause, removed: boolean): void {
    const snapshot = { ...cookie };
    setImmediate(() => {
      for (const listener of this.listeners) listener({}, snapshot, cause, removed);
    });
  }
}

const dirs: string[] = [];
const engines: BrowserCookieSyncEngine[] = [];
afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.dispose()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup(
  options: {
    dir?: string;
    jars?: Map<string, FakeJar>;
    now?: () => number;
    discover?: string[];
  } = {},
) {
  const dir = options.dir ?? (await mkdtemp(path.join(tmpdir(), "cookie-engine-")));
  if (!options.dir) dirs.push(dir);
  const jars = options.jars ?? new Map<string, FakeJar>();
  const emitted: BrowserCookieProfileChanges[] = [];
  const engine = createBrowserCookieSyncEngine({
    jarForPartition: (partition) => {
      let jar = jars.get(partition);
      if (!jar) {
        jar = new FakeJar();
        jars.set(partition, jar);
      }
      return jar;
    },
    ledgerPath: path.join(dir, "ledger.json"),
    emitChanges: (changes) => emitted.push(changes),
    now: options.now ?? (() => NOW),
    debounceMs: 10,
    ledgerWriteDelayMs: 10,
    ...(options.discover ? { discoverPartitions: async () => options.discover ?? [] } : {}),
  });
  engines.push(engine);
  const jar = (partition: string) => jars.get(partition)!;
  return { dir, jars, jar, engine, emitted };
}

/** Lets queued `changed` events and the engine's queue run. */
async function settle(engine: BrowserCookieSyncEngine): Promise<void> {
  for (let round = 0; round < 5; round += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    await engine.flush();
  }
}

function remote(overrides: Partial<BrowserSyncedCookie> = {}): BrowserSyncedCookie {
  return {
    name: "sid",
    value: "from-b",
    domain: ".ebay.com",
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "lax",
    expirationDate: NOW / 1000 + 3600,
    hostOnly: false,
    updatedAt: NOW - 10,
    ...overrides,
  };
}

describe("browser cookie sync engine", () => {
  test("a login in one partition reaches the profile's other partitions and is sent once", async () => {
    const { engine, jar, emitted } = await setup();
    await engine.attachPartition(LOCAL);
    await engine.attachPartition(HOST);

    jar(HOST).page({ name: "sid", value: "logged-in" });
    await settle(engine);

    expect([...jar(LOCAL).cookies.values()].map((cookie) => cookie.value)).toEqual(["logged-in"]);
    expect(emitted).toEqual([
      {
        profileSlug: "default",
        cookies: [expect.objectContaining({ name: "sid", value: "logged-in", updatedAt: NOW })],
        removed: [],
      },
    ]);
    expect(jar(HOST).writes).toBe(0);
  });

  test("applies newer remote cookies everywhere without sending them back", async () => {
    const { engine, jar, emitted } = await setup();
    await engine.attachPartition(HOST);

    expect(await engine.apply("default", { cookies: [remote()], removed: [] })).toEqual({
      applied: 1,
      skipped: 0,
      failed: 0,
    });
    await settle(engine);

    for (const partition of [LOCAL, HOST]) {
      expect([...jar(partition).cookies.values()]).toEqual([
        expect.objectContaining({
          name: "sid",
          value: "from-b",
          domain: ".ebay.com",
          secure: true,
        }),
      ]);
    }
    expect(emitted).toEqual([]);
  });

  test("never lets an older remote copy overwrite a newer local login", async () => {
    let clock = NOW;
    const { engine, jar, emitted } = await setup({ now: () => clock });
    await engine.attachPartition(LOCAL);
    jar(LOCAL).page({ name: "sid", value: "rotated-here" });
    await settle(engine);

    clock = NOW + 1000;
    const result = await engine.apply("default", {
      cookies: [remote({ value: "older-there", updatedAt: NOW - 500 })],
      removed: [
        { name: "sid", domain: ".ebay.com", path: "/", hostOnly: false, removedAt: NOW - 1 },
      ],
    });
    expect(result).toEqual({ applied: 0, skipped: 2, failed: 0 });
    expect([...jar(LOCAL).cookies.values()].map((cookie) => cookie.value)).toEqual([
      "rotated-here",
    ]);
    expect((await engine.snapshot("default")).cookies).toEqual([
      expect.objectContaining({ value: "rotated-here", updatedAt: NOW }),
    ]);
    expect(emitted).toHaveLength(1);
  });

  test("an explicit removal becomes a tombstone; overwrites, expiry and eviction do not", async () => {
    let clock = NOW;
    const { engine, jar, emitted } = await setup({ now: () => clock });
    await engine.attachPartition(LOCAL);
    await engine.attachPartition(HOST);
    jar(LOCAL).page({ name: "sid", value: "one" });
    jar(LOCAL).page({ name: "keep", value: "k" });
    jar(LOCAL).page({ name: "old", value: "o" });
    await settle(engine);
    emitted.length = 0;

    clock = NOW + 1000;
    jar(LOCAL).page({ name: "sid", value: "two" });
    jar(LOCAL).pageRemove("old", "expired");
    jar(HOST).pageRemove("keep", "evicted");
    await settle(engine);
    expect(emitted).toEqual([
      {
        profileSlug: "default",
        cookies: [expect.objectContaining({ name: "sid", value: "two" })],
        removed: [],
      },
    ]);

    emitted.length = 0;
    clock = NOW + 2000;
    jar(HOST).pageRemove("sid");
    await settle(engine);
    expect(emitted).toEqual([
      {
        profileSlug: "default",
        cookies: [],
        removed: [
          { name: "sid", domain: ".ebay.com", path: "/", hostOnly: false, removedAt: NOW + 2000 },
        ],
      },
    ]);
    expect([...jar(LOCAL).cookies.values()].map((cookie) => cookie.name)).toEqual(["keep"]);
    expect((await engine.snapshot("default")).removed.map((tombstone) => tombstone.name)).toEqual([
      "sid",
    ]);
  });

  test("a remote tombstone removes the cookie from every partition", async () => {
    const { engine, jar, emitted } = await setup();
    await engine.attachPartition(HOST);
    await engine.apply("default", { cookies: [remote({ updatedAt: NOW - 100 })], removed: [] });
    await settle(engine);

    await engine.apply("default", {
      cookies: [],
      removed: [
        { name: "sid", domain: ".ebay.com", path: "/", hostOnly: false, removedAt: NOW - 50 },
      ],
    });
    await settle(engine);
    expect(jar(LOCAL).cookies.size).toBe(0);
    expect(jar(HOST).cookies.size).toBe(0);
    expect(emitted).toEqual([]);
  });

  test("skips a cookie Chromium rejects and applies the rest", async () => {
    const { engine, jar } = await setup();
    const result = await engine.apply("default", {
      cookies: [remote({ name: "bad", sameSite: "no_restriction", secure: false }), remote()],
      removed: [],
    });
    expect(result).toEqual({ applied: 1, skipped: 0, failed: 1 });
    expect([...jar(LOCAL).cookies.values()].map((cookie) => cookie.name)).toEqual(["sid"]);
  });

  test("keeps profiles apart", async () => {
    const { engine, jar, emitted } = await setup();
    await engine.attachPartition(LOCAL);
    await engine.attachPartition(WORK);
    jar(WORK).page({ name: "sid", value: "work" });
    await settle(engine);
    expect(jar(LOCAL).cookies.size).toBe(0);
    expect(emitted.map((change) => change.profileSlug)).toEqual(["work"]);
  });

  test("ignores partitions that are not Paseo browser partitions", async () => {
    const { engine, jars } = await setup();
    await engine.attachPartition("persist:something-else");
    await engine.attachPartition("temporary");
    expect(jars.size).toBe(0);
  });

  test("a restarted engine remembers when each cookie changed; unknown cookies count as oldest", async () => {
    let clock = NOW;
    const local = new FakeJar();
    local.page({ name: "legacy", value: "before-sync" });
    const first = await setup({ now: () => clock, jars: new Map([[LOCAL, local]]) });
    await first.engine.attachPartition(LOCAL);
    first.jar(LOCAL).page({ name: "sid", value: "fresh" });
    first.jar(LOCAL).page({ name: "gone", value: "g" });
    await settle(first.engine);
    clock = NOW + 5;
    first.jar(LOCAL).pageRemove("gone");
    await settle(first.engine);
    await first.engine.dispose();
    engines.splice(engines.indexOf(first.engine), 1);

    const ledger = path.join(first.dir, "ledger.json");
    if (process.platform !== "win32") expect((await stat(ledger)).mode & 0o777).toBe(0o600);
    expect(await readFile(ledger, "utf8")).not.toContain("fresh");

    const second = await setup({ dir: first.dir, jars: first.jars, now: () => clock });
    const snapshot = await second.engine.snapshot("default");
    expect(
      Object.fromEntries(snapshot.cookies.map((cookie) => [cookie.name, cookie.updatedAt])),
    ).toEqual({ legacy: 0, sid: NOW });
    expect(snapshot.removed).toEqual([
      { name: "gone", domain: ".ebay.com", path: "/", hostOnly: false, removedAt: NOW + 5 },
    ]);
    expect(second.emitted).toEqual([]);
  });

  test("a partition attached later catches up and loses its stale copies", async () => {
    let clock = NOW;
    const jars = new Map<string, FakeJar>();
    const host = new FakeJar();
    jars.set(HOST, host);
    host.page({ name: "sid", value: "stale" });
    host.page({ name: "only-here", value: "h" });
    const { engine, jar, emitted } = await setup({ jars, now: () => clock });
    await engine.apply("default", { cookies: [remote({ value: "current" })], removed: [] });
    await settle(engine);

    clock = NOW + 1;
    await engine.attachPartition(HOST);
    await settle(engine);
    expect(Object.fromEntries([...host.cookies.values()].map((c) => [c.name, c.value]))).toEqual({
      sid: "current",
      "only-here": "h",
    });
    expect(
      Object.fromEntries([...jar(LOCAL).cookies.values()].map((c) => [c.name, c.value])),
    ).toEqual({
      sid: "current",
      "only-here": "h",
    });
    expect(emitted.flatMap((change) => change.cookies).map((c) => [c.name, c.updatedAt])).toEqual([
      ["only-here", 0],
    ]);
  });

  test("a cookie Chromium stores with a capped expiry is not sent back", async () => {
    const { engine, jar, emitted } = await setup();
    await engine.attachPartition(HOST);
    const longLived = remote({ expirationDate: NOW / 1000 + 500 * DAY_SECONDS });

    expect(await engine.apply("default", { cookies: [longLived], removed: [] })).toEqual({
      applied: 1,
      skipped: 0,
      failed: 0,
    });
    await settle(engine);

    expect(emitted).toEqual([]);
    for (const partition of [LOCAL, HOST]) {
      expect([...jar(partition).cookies.values()][0]?.expirationDate).toBe(MAX_EXPIRY_SECONDS);
    }
    // The engine remembers what Chromium stored, under the remote cookie's time.
    expect((await engine.snapshot("default")).cookies).toEqual([
      { ...longLived, expirationDate: MAX_EXPIRY_SECONDS },
    ]);
    // A page changing the cookie afterwards is still this machine's change.
    jar(LOCAL).page({ name: "sid", value: "rotated" });
    await settle(engine);
    expect(emitted.flatMap((change) => change.cookies).map((c) => c.value)).toEqual(["rotated"]);
  });

  test("attaches the profile's partitions already on disk before its first snapshot or apply", async () => {
    const host = new FakeJar();
    host.page({ name: "hoottown", value: "logged-in", domain: ".hoottown.com" });
    const jars = new Map([[HOST, host]]);
    const { engine, jar, emitted } = await setup({ jars, discover: [HOST, WORK, "persist:other"] });

    const snapshot = await engine.snapshot("default");
    expect(snapshot.cookies.map((c) => [c.name, c.value])).toEqual([["hoottown", "logged-in"]]);
    expect([...jar(LOCAL).cookies.values()].map((c) => c.name)).toEqual(["hoottown"]);
    // Another profile's partition stays closed.
    expect(jars.has(WORK)).toBe(false);

    await engine.apply("default", { cookies: [remote()], removed: [] });
    await settle(engine);
    expect([...host.cookies.values()].map((c) => c.name).sort()).toEqual(["hoottown", "sid"]);
    expect(emitted.flatMap((change) => change.cookies).map((c) => c.name)).toEqual(["hoottown"]);
  });
});
