import type { Logger } from "pino";
import type { BrowserCookieSyncChangedPayload } from "@getpaseo/protocol/messages";
import {
  BrowserCookieSyncStore,
  type BrowserCookieChanges,
  type BrowserCookiePullResult,
  type BrowserCookiePushResult,
} from "./store.js";

export type BrowserCookieSyncChange = Omit<BrowserCookieSyncChangedPayload, "subscriptionId">;

interface Observer {
  profileSlug: string;
  origin: object;
  listener: (change: BrowserCookieSyncChange) => void;
}

export interface BrowserCookieSyncPushInput extends BrowserCookieChanges {
  /** The session that pushed; it already has these changes and is not notified. */
  origin: object;
  profileSlug: string;
  sourceClientId: string;
}

/** The daemon-wide cookie sync service every session shares: one store, one set of observers. */
export class BrowserCookieSyncHub {
  private readonly observers = new Set<Observer>();

  constructor(private readonly store: BrowserCookieSyncStore) {}

  static create(options: { paseoHome: string; logger: Logger }): BrowserCookieSyncHub {
    return new BrowserCookieSyncHub(new BrowserCookieSyncStore(options));
  }

  async push(input: BrowserCookieSyncPushInput): Promise<BrowserCookiePushResult> {
    const result = await this.store.push(input.profileSlug, input);
    if (result.cookies.length === 0 && result.removed.length === 0) return result;
    const change: BrowserCookieSyncChange = {
      profileSlug: input.profileSlug,
      revision: result.revision,
      sourceClientId: input.sourceClientId,
      updatedAt: result.updatedAt,
      cookies: result.cookies,
      removed: result.removed,
    };
    for (const observer of this.observers) {
      if (observer.profileSlug !== input.profileSlug || observer.origin === input.origin) continue;
      observer.listener(change);
    }
    return result;
  }

  pull(profileSlug: string, sinceRevision?: number): Promise<BrowserCookiePullResult> {
    return this.store.pull(profileSlug, sinceRevision);
  }

  /** Calls `listener` with every change another origin pushes to the profile until stopped. */
  observe(observer: Observer): () => void {
    const entry = { ...observer };
    this.observers.add(entry);
    return () => {
      this.observers.delete(entry);
    };
  }
}
