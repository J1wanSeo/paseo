import type { OwnedSubscription } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  BROWSER_COOKIE_SYNC_MAX_BATCH,
  type BrowserCookieSyncPullPayload,
  type BrowserCookieTombstone,
  type BrowserSyncedCookie,
} from "@getpaseo/protocol/browser-cookie-sync";

const DEFAULT_PROFILE_SLUG = "default";

export interface BrowserCookieChanges {
  cookies: BrowserSyncedCookie[];
  removed: BrowserCookieTombstone[];
}

export interface BrowserCookieProfileChanges extends BrowserCookieChanges {
  profileSlug: string;
  /** Main's id for this batch; claim it before pushing so one window pushes it per daemon. */
  batchId?: string;
}

/** The daemon side: what a connected `DaemonClient` offers. */
export type BrowserCookieSyncClient = Pick<
  DaemonClient,
  | "supportsBrowserCookieSync"
  | "subscribeConnectionStatus"
  | "isConnected"
  | "pullBrowserCookies"
  | "pushBrowserCookies"
> & {
  observeBrowserCookies(input: {
    profileSlug: string;
    sinceRevision?: () => number | undefined;
  }): OwnedSubscription<BrowserCookieSyncPullPayload>;
};

/** The desktop side: this machine's browser profiles, through the Electron main process. */
export interface BrowserCookieSyncBridge {
  listProfileSlugs(): Promise<string[]>;
  snapshot(profileSlug: string): Promise<BrowserCookieChanges>;
  apply(profileSlug: string, changes: BrowserCookieChanges): Promise<unknown>;
  /** Calls `listener` with this machine's own cookie changes, sent to every window. */
  onLocalChanges(listener: (changes: BrowserCookieProfileChanges) => void): () => void;
  /** This machine's id for this launch, shared by every window. */
  getSourceClientId(): Promise<string>;
  /** True when this window is the first to claim the batch for this bridge's daemon. */
  claim(batchId: string): Promise<boolean>;
}

export interface MountBrowserCookieSyncInput {
  client: BrowserCookieSyncClient;
  bridge: BrowserCookieSyncBridge;
  log?: (message: string, details?: Record<string, unknown>) => void;
}

/** Splits changes into pushes the daemon accepts. */
export function batchBrowserCookieChanges(changes: BrowserCookieChanges): BrowserCookieChanges[] {
  const batches: BrowserCookieChanges[] = [];
  const count = Math.max(changes.cookies.length, changes.removed.length);
  for (let start = 0; start < count; start += BROWSER_COOKIE_SYNC_MAX_BATCH) {
    batches.push({
      cookies: changes.cookies.slice(start, start + BROWSER_COOKIE_SYNC_MAX_BATCH),
      removed: changes.removed.slice(start, start + BROWSER_COOKIE_SYNC_MAX_BATCH),
    });
  }
  return batches;
}

interface ProfileSync {
  pushLocal(changes: BrowserCookieProfileChanges): void;
  release(): void;
}

function isEmpty(changes: BrowserCookieChanges): boolean {
  return changes.cookies.length === 0 && changes.removed.length === 0;
}

/**
 * Keeps this machine's browser profiles in sync with one daemon for as long as its client
 * lives. Each time the client connects it pulls what changed on the daemon, applies it, then
 * pushes this machine's whole profile. Both sides keep the newest version of each cookie, so
 * neither step can replace a newer login with an older one. While connected, local changes
 * are pushed and other machines' changes applied as they happen.
 *
 * A daemon without `browserCookieSync` is left alone: no requests, no errors shown.
 */
export function mountBrowserCookieSync({
  client,
  bridge,
  log = () => {},
}: MountBrowserCookieSyncInput): () => void {
  const profiles = new Map<string, ProfileSync>();
  let disposed = false;
  let sourceClientId: Promise<string | undefined> | null = null;
  // Every window of this machine pushes as the main process's id, so the daemon reporting
  // one window's push to another window is recognized as this machine's own change.
  const machineId = () =>
    (sourceClientId ??= bridge.getSourceClientId().catch((error: unknown) => {
      log("Could not read this machine's cookie sync id", { error: String(error) });
      return undefined;
    }));

  const startProfile = (profileSlug: string) => {
    if (disposed || profiles.has(profileSlug)) return;
    let sinceRevision: number | undefined;
    // An update may advance the cursor only once the pages before it were all applied.
    let caughtUp = false;
    let queue: Promise<void> = Promise.resolve();
    const enqueue = (task: () => Promise<void>) => {
      queue = queue.then(task).catch((error: unknown) => {
        log("Browser cookie sync step failed", {
          profileSlug,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    };
    const apply = async (changes: BrowserCookieChanges) => {
      if (!isEmpty(changes)) await bridge.apply(profileSlug, changes);
    };
    const push = async (changes: BrowserCookieChanges) => {
      const source = await machineId();
      for (const batch of batchBrowserCookieChanges(changes)) {
        if (disposed) return;
        await client.pushBrowserCookies({
          profileSlug,
          ...batch,
          ...(source ? { sourceClientId: source } : {}),
        });
      }
    };

    const observation = client.observeBrowserCookies({
      profileSlug,
      sinceRevision: () => sinceRevision,
    });
    const unsubscribe = observation.subscribe({
      // Runs on every (re)connect: catch up, then offer this machine's cookies.
      snapshot: (first) =>
        enqueue(async () => {
          caughtUp = false;
          let page: BrowserCookieSyncPullPayload = first;
          await apply(page);
          while (page.hasMore) {
            if (disposed) return;
            page = await client.pullBrowserCookies({ profileSlug, sinceRevision: page.revision });
            await apply(page);
          }
          sinceRevision = page.revision;
          caughtUp = true;
          await push(await bridge.snapshot(profileSlug));
        }),
      update: (message) => {
        if (message.type !== "browser.cookie_sync.changed") return;
        const change = message.payload;
        enqueue(async () => {
          // Another window of this machine pushed it; this machine already has it.
          if (change.sourceClientId !== (await machineId())) await apply(change);
          if (caughtUp) sinceRevision = Math.max(sinceRevision ?? 0, change.revision);
        });
      },
      error: (error) =>
        log("Browser cookie sync observation failed", {
          profileSlug,
          error: error instanceof Error ? error.message : String(error),
        }),
    });
    profiles.set(profileSlug, {
      // Queued behind any catch-up. Only a connected window claims a batch, so a window that
      // is offline leaves it to one that is; the next connect's full push covers the rest.
      pushLocal: (changes) =>
        enqueue(async () => {
          if (!client.isConnected) return;
          if (changes.batchId !== undefined && !(await bridge.claim(changes.batchId))) return;
          await push({ cookies: changes.cookies, removed: changes.removed });
        }),
      release: () => {
        unsubscribe();
        void observation.release().catch(() => {});
      },
    });
  };

  const startSupportedProfiles = () => {
    if (disposed || !client.supportsBrowserCookieSync()) return;
    bridge
      .listProfileSlugs()
      .then((slugs) => {
        for (const slug of new Set([DEFAULT_PROFILE_SLUG, ...slugs])) startProfile(slug);
        return undefined;
      })
      .catch((error: unknown) =>
        log("Could not list browser profiles to sync", { error: String(error) }),
      );
  };

  const unsubscribeStatus = client.subscribeConnectionStatus((state) => {
    // A connection carries fresh server_info, so a daemon updated in place starts syncing.
    if (state.status === "connected") startSupportedProfiles();
  });

  const unsubscribeLocal = bridge.onLocalChanges((changes) => {
    if (disposed || !client.supportsBrowserCookieSync()) return;
    const profile = profiles.get(changes.profileSlug);
    // A profile created after connecting starts here; its first sync pushes these too.
    if (profile) profile.pushLocal(changes);
    else startProfile(changes.profileSlug);
  });

  return () => {
    disposed = true;
    unsubscribeStatus();
    unsubscribeLocal();
    for (const profile of profiles.values()) profile.release();
    profiles.clear();
  };
}
