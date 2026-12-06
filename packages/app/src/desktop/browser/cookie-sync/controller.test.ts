import { describe, expect, test } from "vitest";
import type { SubscriptionObserver } from "@getpaseo/client";
import type {
  BrowserCookieSyncPullPayload,
  BrowserSyncedCookie,
} from "@getpaseo/protocol/browser-cookie-sync";
import {
  batchBrowserCookieChanges,
  mountBrowserCookieSync,
  type BrowserCookieChanges,
  type BrowserCookieProfileChanges,
  type BrowserCookieSyncBridge,
  type BrowserCookieSyncClient,
} from "./controller";

type Snapshot = BrowserCookieSyncPullPayload & { subscriptionId: string };
type ConnectionListener = Parameters<BrowserCookieSyncClient["subscribeConnectionStatus"]>[0];

function cookie(name: string, overrides: Partial<BrowserSyncedCookie> = {}): BrowserSyncedCookie {
  return {
    name,
    value: `${name}-value`,
    domain: ".ebay.com",
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "lax",
    hostOnly: false,
    updatedAt: 1,
    ...overrides,
  };
}

function page(overrides: Partial<BrowserCookieSyncPullPayload> = {}): BrowserCookieSyncPullPayload {
  return {
    requestId: "r",
    profileSlug: "default",
    revision: 0,
    updatedAt: 0,
    cookies: [],
    removed: [],
    hasMore: false,
    error: null,
    ...overrides,
  };
}

class FakeClient implements BrowserCookieSyncClient {
  supported = true;
  readonly observations: {
    profileSlug: string;
    sinceRevision: () => number | undefined;
    observers: Set<SubscriptionObserver<Snapshot>>;
    released: boolean;
  }[] = [];
  readonly pulls: { profileSlug: string; sinceRevision?: number }[] = [];
  readonly pushes: {
    profileSlug: string;
    cookies: BrowserSyncedCookie[];
    removed: unknown[];
    sourceClientId?: string;
  }[] = [];
  pages: BrowserCookieSyncPullPayload[] = [];
  failPulls = false;
  connected = false;
  private readonly listeners = new Set<ConnectionListener>();

  get isConnected() {
    return this.connected;
  }

  supportsBrowserCookieSync() {
    return this.supported;
  }

  subscribeConnectionStatus(listener: ConnectionListener) {
    this.listeners.add(listener);
    listener({ status: "connecting", attempt: 1 });
    return () => this.listeners.delete(listener);
  }

  connect() {
    this.connected = true;
    for (const listener of this.listeners) listener({ status: "connected" });
  }

  observeBrowserCookies(input: { profileSlug: string; sinceRevision?: () => number | undefined }) {
    const observation = {
      profileSlug: input.profileSlug,
      sinceRevision: input.sinceRevision ?? (() => undefined),
      observers: new Set<SubscriptionObserver<Snapshot>>(),
      released: false,
    };
    this.observations.push(observation);
    return {
      subscriptionId: "sub",
      ready: new Promise<Snapshot>(() => {}),
      subscribe: (observer: SubscriptionObserver<Snapshot>) => {
        observation.observers.add(observer);
        return () => observation.observers.delete(observer);
      },
      release: async () => {
        observation.released = true;
      },
    };
  }

  /** What the daemon sends when the observation (re)subscribes. */
  snapshot(profileSlug: string, first: BrowserCookieSyncPullPayload) {
    for (const observer of this.observation(profileSlug).observers) {
      observer.snapshot({ ...first, subscriptionId: "sub" });
    }
  }

  changed(
    profileSlug: string,
    revision: number,
    changes: Partial<BrowserCookieChanges>,
    sourceClientId = "machine-b",
  ) {
    for (const observer of this.observation(profileSlug).observers) {
      observer.update({
        type: "browser.cookie_sync.changed",
        payload: {
          subscriptionId: "sub",
          profileSlug,
          revision,
          sourceClientId,
          updatedAt: 1,
          cookies: changes.cookies ?? [],
          removed: changes.removed ?? [],
        },
      });
    }
  }

  observation(profileSlug: string) {
    return this.observations.find((entry) => entry.profileSlug === profileSlug)!;
  }

  async pullBrowserCookies(input: { profileSlug: string; sinceRevision?: number }) {
    this.pulls.push(input);
    if (this.failPulls) throw new Error("disconnected");
    return this.pages.shift() ?? page();
  }

  async pushBrowserCookies(input: {
    profileSlug: string;
    cookies: BrowserSyncedCookie[];
    removed: unknown[];
    sourceClientId?: string;
  }) {
    this.pushes.push(input);
    return { requestId: "r", profileSlug: input.profileSlug, revision: 1, error: null };
  }
}

const MACHINE_ID = "machine-a-launch";

/** Main's claims, shared by every window of the machine. */
class FakeClaims {
  private readonly claimed = new Set<string>();
  claim(batchId: string, serverId: string): boolean {
    const key = `${batchId}|${serverId}`;
    if (this.claimed.has(key)) return false;
    this.claimed.add(key);
    return true;
  }
}

class FakeBridge implements BrowserCookieSyncBridge {
  constructor(
    private readonly claims = new FakeClaims(),
    private readonly serverId = "srv-mbp",
  ) {}

  slugs: string[] = ["default"];
  local: Record<string, BrowserCookieChanges> = {};
  readonly applied: { profileSlug: string; changes: BrowserCookieChanges }[] = [];
  readonly listeners = new Set<(changes: BrowserCookieProfileChanges) => void>();

  async listProfileSlugs() {
    return this.slugs;
  }

  async snapshot(profileSlug: string) {
    return this.local[profileSlug] ?? { cookies: [], removed: [] };
  }

  async apply(profileSlug: string, changes: BrowserCookieChanges) {
    this.applied.push({ profileSlug, changes });
    return { applied: changes.cookies.length, skipped: 0, failed: 0 };
  }

  onLocalChanges(listener: (changes: BrowserCookieProfileChanges) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async getSourceClientId() {
    return MACHINE_ID;
  }

  async claim(batchId: string) {
    return this.claims.claim(batchId, this.serverId);
  }

  emit(changes: BrowserCookieProfileChanges) {
    for (const listener of this.listeners) listener(changes);
  }
}

function appliedNames(bridge: FakeBridge): string[][] {
  return bridge.applied.map((entry) => entry.changes.cookies.map((applied) => applied.name));
}

async function settle() {
  for (let round = 0; round < 10; round += 1)
    await new Promise((resolve) => setTimeout(resolve, 0));
}

function mount(client = new FakeClient(), bridge = new FakeBridge()) {
  const logged: string[] = [];
  const unmount = mountBrowserCookieSync({
    client,
    bridge,
    log: (message) => logged.push(message),
  });
  return { client, bridge, unmount, logged };
}

describe("mountBrowserCookieSync", () => {
  test("leaves an older daemon alone", async () => {
    const client = new FakeClient();
    client.supported = false;
    const { bridge, logged } = mount(client);
    client.connect();
    bridge.emit({ profileSlug: "default", cookies: [cookie("a")], removed: [] });
    await settle();
    expect(client.observations).toEqual([]);
    expect(client.pushes).toEqual([]);
    expect(logged).toEqual([]);
  });

  test("on connect, applies every page of daemon changes before pushing the local profile", async () => {
    const { client, bridge } = mount();
    bridge.slugs = ["default", "work"];
    bridge.local.default = {
      cookies: Array.from({ length: 501 }, (_, index) => cookie(`local-${index}`)),
      removed: [],
    };
    client.connect();
    await settle();
    expect(client.observations.map((entry) => entry.profileSlug)).toEqual(["default", "work"]);

    client.pages = [page({ revision: 9, cookies: [cookie("b2")], hasMore: false })];
    client.snapshot("default", page({ revision: 5, cookies: [cookie("b1")], hasMore: true }));
    await settle();

    expect(client.pulls).toEqual([{ profileSlug: "default", sinceRevision: 5 }]);
    expect(appliedNames(bridge)).toEqual([["b1"], ["b2"]]);
    expect(client.pushes.map((push) => push.cookies.length)).toEqual([500, 1]);
    expect(client.observation("default").sinceRevision()).toBe(9);
  });

  test("applies other machines' changes and pushes this machine's own", async () => {
    const { client, bridge } = mount();
    client.connect();
    await settle();
    client.snapshot("default", page({ revision: 3 }));
    await settle();
    client.pushes.length = 0;

    client.changed("default", 7, { cookies: [cookie("from-b")] });
    bridge.emit({ profileSlug: "default", cookies: [cookie("from-a")], removed: [] });
    await settle();

    expect(bridge.applied.map((entry) => entry.changes.cookies[0]!.name)).toEqual(["from-b"]);
    expect(client.pushes).toEqual([
      expect.objectContaining({ profileSlug: "default", cookies: [cookie("from-a")] }),
    ]);
    expect(client.observation("default").sinceRevision()).toBe(7);
  });

  test("does not advance past pages it failed to read", async () => {
    const { client, logged } = mount();
    client.connect();
    await settle();
    client.failPulls = true;
    client.snapshot("default", page({ revision: 5, hasMore: true }));
    client.changed("default", 12, { cookies: [cookie("later")] });
    await settle();
    expect(client.observation("default").sinceRevision()).toBeUndefined();
    expect(logged).toContain("Browser cookie sync step failed");

    // The next connect starts from scratch and catches up.
    client.failPulls = false;
    client.snapshot("default", page({ revision: 12 }));
    await settle();
    expect(client.observation("default").sinceRevision()).toBe(12);
  });

  test("starts syncing a profile created after connecting", async () => {
    const { client, bridge } = mount();
    client.connect();
    await settle();
    bridge.emit({ profileSlug: "shopping", cookies: [cookie("x")], removed: [] });
    await settle();
    expect(client.observations.map((entry) => entry.profileSlug)).toEqual(["default", "shopping"]);
  });

  test("pushes as this machine and skips this machine's own changes reported back", async () => {
    const { client, bridge } = mount();
    client.connect();
    await settle();
    client.snapshot("default", page({ revision: 3 }));
    await settle();
    expect(client.pushes.every((push) => push.sourceClientId === MACHINE_ID)).toBe(true);

    client.changed("default", 8, { cookies: [cookie("from-other-window")] }, MACHINE_ID);
    await settle();
    expect(bridge.applied).toEqual([]);
    expect(client.observation("default").sinceRevision()).toBe(8);
  });

  test("two windows connected to one daemon push each local change once", async () => {
    const claims = new FakeClaims();
    const windows = [
      mount(new FakeClient(), new FakeBridge(claims)),
      mount(new FakeClient(), new FakeBridge(claims)),
    ];
    for (const window of windows) window.client.connect();
    await settle();
    for (const window of windows) window.client.snapshot("default", page({ revision: 1 }));
    await settle();
    for (const window of windows) window.client.pushes.length = 0;

    const batch = {
      profileSlug: "default",
      batchId: "batch-1",
      cookies: [cookie("login")],
      removed: [],
    };
    for (const window of windows) window.bridge.emit(batch);
    await settle();
    expect(windows.flatMap((window) => window.client.pushes)).toEqual([
      expect.objectContaining({ cookies: [cookie("login")], sourceClientId: MACHINE_ID }),
    ]);
  });

  test("a disconnected window leaves a batch to a connected one", async () => {
    const claims = new FakeClaims();
    const offline = mount(new FakeClient(), new FakeBridge(claims));
    const online = mount(new FakeClient(), new FakeBridge(claims));
    offline.client.connect();
    online.client.connect();
    await settle();
    offline.client.connected = false;

    const batch = {
      profileSlug: "default",
      batchId: "batch-2",
      cookies: [cookie("login")],
      removed: [],
    };
    offline.bridge.emit(batch);
    await settle();
    online.bridge.emit(batch);
    await settle();
    expect(offline.client.pushes).toEqual([]);
    expect(online.client.pushes).toHaveLength(1);
  });

  test("unmounting releases observations and stops pushing", async () => {
    const { client, bridge, unmount } = mount();
    client.connect();
    await settle();
    unmount();
    bridge.emit({ profileSlug: "default", cookies: [cookie("late")], removed: [] });
    await settle();
    expect(client.observation("default").released).toBe(true);
    expect(client.pushes).toEqual([]);
  });
});

describe("batchBrowserCookieChanges", () => {
  test("splits cookies and tombstones into batches the daemon accepts", () => {
    const tombstone = { name: "t", domain: "x.com", path: "/", hostOnly: true, removedAt: 1 };
    const batches = batchBrowserCookieChanges({
      cookies: Array.from({ length: 1001 }, (_, index) => cookie(`c${index}`)),
      removed: Array.from({ length: 2 }, () => tombstone),
    });
    expect(batches.map((batch) => [batch.cookies.length, batch.removed.length])).toEqual([
      [500, 2],
      [500, 0],
      [1, 0],
    ]);
    expect(batchBrowserCookieChanges({ cookies: [], removed: [] })).toEqual([]);
  });
});
