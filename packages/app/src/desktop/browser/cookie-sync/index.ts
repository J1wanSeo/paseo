import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getIsElectron } from "@/constants/platform";
import { getDesktopHost } from "@/desktop/host";
import {
  mountBrowserCookieSync,
  type BrowserCookieProfileChanges,
  type BrowserCookieSyncBridge,
} from "./controller";

const LOCAL_CHANGES_EVENT = "browser-cookie-sync-changes";

function isProfileChanges(value: unknown): value is BrowserCookieProfileChanges {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.profileSlug === "string" &&
    Array.isArray(record.cookies) &&
    Array.isArray(record.removed) &&
    (record.batchId === undefined || typeof record.batchId === "string")
  );
}

/** The Electron main process's cookie sync, or null outside a desktop build that has it. */
function getDesktopCookieSyncBridge(serverId: string): BrowserCookieSyncBridge | null {
  if (!getIsElectron()) return null;
  const desktop = getDesktopHost();
  const browser = desktop?.browser;
  const cookieSync = browser?.cookieSync;
  const on = desktop?.events?.on;
  if (
    !cookieSync?.snapshot ||
    !cookieSync.apply ||
    !cookieSync.getClientId ||
    !cookieSync.claim ||
    !browser?.listProfiles ||
    !on
  ) {
    return null;
  }
  const listProfiles = browser.listProfiles;
  const { snapshot, apply, getClientId, claim } = cookieSync;
  return {
    getSourceClientId: () => getClientId(),
    claim: (batchId) => claim({ batchId, serverId }),
    listProfileSlugs: async () => (await listProfiles()).map((profile) => profile.slug),
    snapshot: (profileSlug) => snapshot({ profileSlug }),
    apply: (profileSlug, changes) => apply({ profileSlug, ...changes }),
    onLocalChanges: (listener) => {
      let disposed = false;
      let unsubscribe: (() => void) | null = null;
      const subscription = on(LOCAL_CHANGES_EVENT, (payload) => {
        if (!disposed && isProfileChanges(payload)) listener(payload);
      });
      void Promise.resolve(subscription)
        .then((stop) => {
          if (disposed) stop();
          else unsubscribe = stop;
          return undefined;
        })
        .catch(() => {});
      return () => {
        disposed = true;
        unsubscribe?.();
      };
    },
  };
}

/** Syncs this desktop's browser cookies through `client`'s daemon; a no-op elsewhere. */
export function mountBrowserCookieSyncDaemonClientHandler(
  client: DaemonClient,
  { serverId }: { serverId: string },
): () => void {
  const bridge = getDesktopCookieSyncBridge(serverId);
  if (!bridge) return () => {};
  return mountBrowserCookieSync({
    client,
    bridge,
    log: (message, details) => console.debug(`[browser-cookie-sync] ${message}`, details),
  });
}
