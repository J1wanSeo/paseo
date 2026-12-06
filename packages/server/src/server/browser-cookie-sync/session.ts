import type { SessionInboundMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type { SessionDelivery } from "../session/owned-subscriptions/index.js";
import type { BrowserCookieSyncHub } from "./hub.js";

type CookieSyncRequest<T extends SessionInboundMessage["type"]> = Extract<
  SessionInboundMessage,
  { type: T }
>;

/** Adapts the daemon's cookie sync hub to one session's requests and owned observations. */
export class BrowserCookieSyncSession {
  constructor(
    private readonly hub: BrowserCookieSyncHub,
    private readonly delivery: SessionDelivery,
    private readonly emit: (message: SessionOutboundMessage) => void,
  ) {}

  dispatch(message: SessionInboundMessage): Promise<void> | undefined {
    switch (message.type) {
      case "browser.cookie_sync.push.request":
        return this.push(message);
      case "browser.cookie_sync.pull.request":
        return this.pull(message);
      default:
        return undefined;
    }
  }

  private async push(message: CookieSyncRequest<"browser.cookie_sync.push.request">) {
    try {
      const result = await this.hub.push({
        origin: this,
        profileSlug: message.profileSlug,
        sourceClientId: message.sourceClientId,
        cookies: message.cookies,
        removed: message.removed,
      });
      this.emit({
        type: "browser.cookie_sync.push.response",
        payload: {
          requestId: message.requestId,
          profileSlug: message.profileSlug,
          revision: result.revision,
          error: null,
        },
      });
    } catch (error) {
      this.emit({
        type: "browser.cookie_sync.push.response",
        payload: {
          requestId: message.requestId,
          profileSlug: message.profileSlug,
          revision: 0,
          error: errorMessage(error),
        },
      });
    }
  }

  private async pull(message: CookieSyncRequest<"browser.cookie_sync.pull.request">) {
    let stop = () => {};
    // Observe before reading: a push that lands in between arrives twice, which merging
    // ignores, instead of not at all.
    const owner = message.observe
      ? this.delivery.begin("browser-cookie-sync", undefined, () => stop())
      : null;
    try {
      if (owner) {
        stop = this.hub.observe({
          profileSlug: message.profileSlug,
          origin: this,
          listener: (change) =>
            owner.emit({
              type: "browser.cookie_sync.changed",
              payload: { subscriptionId: owner.id, ...change },
            }),
        });
      }
      const page = await this.hub.pull(message.profileSlug, message.sinceRevision);
      this.emit({
        type: "browser.cookie_sync.pull.response",
        payload: {
          requestId: message.requestId,
          profileSlug: message.profileSlug,
          ...page,
          ...(owner ? { subscriptionId: owner.id } : {}),
          error: null,
        },
      });
    } catch (error) {
      await owner?.release();
      this.emit({
        type: "browser.cookie_sync.pull.response",
        payload: {
          requestId: message.requestId,
          profileSlug: message.profileSlug,
          revision: 0,
          updatedAt: 0,
          cookies: [],
          removed: [],
          hasMore: false,
          error: errorMessage(error),
        },
      });
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
