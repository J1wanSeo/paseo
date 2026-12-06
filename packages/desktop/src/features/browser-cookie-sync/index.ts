import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  BrowserWindow,
  ipcMain,
  session as electronSession,
  type IpcMainInvokeEvent,
} from "electron";
import log from "electron-log/main";
import { z } from "zod";
import {
  BrowserCookieTombstoneSchema,
  BrowserSyncedCookieSchema,
} from "@getpaseo/protocol/browser-cookie-sync";
import { DEFAULT_BROWSER_PROFILE_SLUG, isNamedBrowserProfileSlug } from "../browser-partition.js";
import {
  createBrowserCookieSyncEngine,
  type BrowserCookieProfileChanges,
  type BrowserCookieSyncEngine,
  type CookieJar,
} from "./engine.js";
import { LocalChangeClaims } from "./local-change-claims.js";
import { discoverBrowserPartitions } from "./partitions.js";

export {
  createBrowserCookieSyncEngine,
  type BrowserCookieProfileChanges,
  type BrowserCookieSyncEngine,
  type CookieJar,
};

export const BROWSER_COOKIE_SYNC_CHANGES_EVENT = "paseo:event:browser-cookie-sync-changes";
export const BROWSER_COOKIE_SYNC_LEDGER_FILE = "browser-cookie-sync-ledger.json";

/** What main sends the windows: one batch of this machine's own cookie changes. */
export interface BrowserCookieLocalChangesEvent extends BrowserCookieProfileChanges {
  /** Claim with `paseo:browser:cookie-sync:claim` before pushing it to a daemon. */
  batchId: string;
  /** This app launch; the daemon echoes it on `browser.cookie_sync.changed`. */
  sourceClientId: string;
}

const ProfileSlugSchema = z
  .string()
  .refine((slug) => slug === DEFAULT_BROWSER_PROFILE_SLUG || isNamedBrowserProfileSlug(slug));
const SnapshotInputSchema = z.object({ profileSlug: ProfileSlugSchema });
const ClaimInputSchema = z.object({
  batchId: z.string().min(1).max(64),
  serverId: z.string().min(1).max(256),
});
// The renderer pages daemon state in batches; one apply carries at most a few pages.
const ApplyInputSchema = z.object({
  profileSlug: ProfileSlugSchema,
  cookies: z.array(BrowserSyncedCookieSchema).max(5000),
  removed: z.array(BrowserCookieTombstoneSchema).max(5000),
});

/** Cookies are credentials: only Paseo's own windows may read or write them, never a page. */
function assertAppWindow(event: IpcMainInvokeEvent): void {
  if (event.sender.getType() !== "window" || !BrowserWindow.fromWebContents(event.sender)) {
    throw new Error("Browser cookie sync is only available to Paseo windows");
  }
}

export function createElectronBrowserCookieSync(deps: { userDataPath: string }): {
  engine: BrowserCookieSyncEngine;
  /** Starts syncing a browser webview's partition; ignores partitions that are not Paseo's. */
  attachPartition: (partition: string) => void;
  registerIpc: () => void;
  dispose: () => Promise<void>;
} {
  // Every window pushes as this one machine, so a change one window pushed is recognized,
  // and skipped, when the daemon reports it to another window.
  const sourceClientId = randomUUID();
  const claims = new LocalChangeClaims();
  const broadcast = (changes: BrowserCookieProfileChanges): void => {
    const event: BrowserCookieLocalChangesEvent = {
      ...changes,
      batchId: randomUUID(),
      sourceClientId,
    };
    claims.record(event.batchId);
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      try {
        win.webContents.send(BROWSER_COOKIE_SYNC_CHANGES_EVENT, event);
      } catch {
        // The renderer went away mid-broadcast.
      }
    }
  };

  const engine = createBrowserCookieSyncEngine({
    jarForPartition: (partition) =>
      electronSession.fromPartition(partition).cookies as unknown as CookieJar,
    ledgerPath: path.join(deps.userDataPath, BROWSER_COOKIE_SYNC_LEDGER_FILE),
    emitChanges: broadcast,
    discoverPartitions: (profileSlug) => discoverBrowserPartitions(deps.userDataPath, profileSlug),
    // Never log values: a cookie's name and domain identify it well enough.
    log: (message, details) => log.debug(`[browser-cookie-sync] ${message}`, details),
  });

  return {
    engine,
    attachPartition: (partition) => {
      engine.attachPartition(partition).catch((error: unknown) => {
        log.warn("[browser-cookie-sync] Failed to attach a browser partition", {
          error: String(error),
        });
      });
    },
    registerIpc: () => {
      ipcMain.handle("paseo:browser:cookie-sync:snapshot", async (event, raw: unknown) => {
        assertAppWindow(event);
        const input = SnapshotInputSchema.parse(raw);
        return await engine.snapshot(input.profileSlug);
      });
      ipcMain.handle("paseo:browser:cookie-sync:apply", async (event, raw: unknown) => {
        assertAppWindow(event);
        const input = ApplyInputSchema.parse(raw);
        return await engine.apply(input.profileSlug, input);
      });
      ipcMain.handle("paseo:browser:cookie-sync:get-client-id", (event) => {
        assertAppWindow(event);
        return sourceClientId;
      });
      ipcMain.handle("paseo:browser:cookie-sync:claim", (event, raw: unknown) => {
        assertAppWindow(event);
        const input = ClaimInputSchema.parse(raw);
        return claims.claim(input.batchId, input.serverId);
      });
    },
    dispose: () => engine.dispose(),
  };
}
