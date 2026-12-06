import { describe, expect, test } from "vitest";
import { DaemonClient, type DaemonTransport } from "./daemon-client.js";

interface SentMessage {
  type: string;
  message?: Record<string, unknown> & { type: string; requestId?: string };
}

/** A daemon that answers cookie sync requests with `reply`, or with nothing. */
function createFakeTransport(
  features: Record<string, boolean>,
  reply: (message: NonNullable<SentMessage["message"]>) => Record<string, unknown> | null = () =>
    null,
) {
  const sent: SentMessage[] = [];
  const messageHandlers = new Set<(data: unknown, isBinary: boolean) => void | Promise<void>>();
  const emit = (message: unknown) =>
    queueMicrotask(() => {
      for (const handler of messageHandlers) void handler(JSON.stringify(message), false);
    });
  const transport: DaemonTransport = {
    onOpen(handler) {
      queueMicrotask(() => handler());
      return () => {};
    },
    onMessage(handler) {
      messageHandlers.add(handler);
      return () => messageHandlers.delete(handler);
    },
    onClose: () => () => {},
    onError: () => () => {},
    send(data) {
      if (typeof data !== "string") return;
      const parsed = JSON.parse(data) as SentMessage;
      sent.push(parsed);
      if (parsed.type === "hello") {
        emit({
          type: "session",
          message: {
            type: "status",
            payload: { status: "server_info", serverId: "srv", version: "0.19.3", features },
          },
        });
        return;
      }
      if (parsed.type === "session" && parsed.message) {
        const response = reply(parsed.message);
        if (response) emit({ type: "session", message: response });
      }
    },
    close() {},
  };
  return { transport, sent };
}

async function connect(transport: DaemonTransport): Promise<DaemonClient> {
  const client = new DaemonClient({
    url: "ws://127.0.0.1:6767/ws",
    clientId: "machine-a",
    transportFactory: () => transport,
  });
  await client.connect();
  return client;
}

const cookie = {
  name: "sid",
  value: "v",
  domain: ".ebay.com",
  path: "/",
  secure: true,
  httpOnly: true,
  sameSite: "lax" as const,
  hostOnly: false,
  updatedAt: 1,
};

describe("DaemonClient browser cookie sync", () => {
  test("refuses without sending anything when the daemon lacks features.browserCookieSync", async () => {
    const { transport, sent } = createFakeTransport({});
    const client = await connect(transport);
    expect(client.supportsBrowserCookieSync()).toBe(false);
    await expect(
      client.pushBrowserCookies({ profileSlug: "default", cookies: [cookie], removed: [] }),
    ).rejects.toMatchObject({ code: "unsupported_capability" });
    await expect(client.pullBrowserCookies({ profileSlug: "default" })).rejects.toMatchObject({
      code: "unsupported_capability",
    });
    expect(sent.some((entry) => entry.message?.type.startsWith("browser.cookie_sync"))).toBe(false);
    await client.close();
  });

  test("pushes with this client's id and surfaces a daemon error", async () => {
    let fail = false;
    const { transport, sent } = createFakeTransport({ browserCookieSync: true }, (message) =>
      message.type === "browser.cookie_sync.push.request"
        ? {
            type: "browser.cookie_sync.push.response",
            payload: {
              requestId: message.requestId,
              profileSlug: message.profileSlug,
              revision: 4,
              error: fail ? "disk full" : null,
            },
          }
        : null,
    );
    const client = await connect(transport);
    expect(
      await client.pushBrowserCookies({ profileSlug: "default", cookies: [cookie], removed: [] }),
    ).toMatchObject({ revision: 4, error: null });
    expect(sent.at(-1)?.message).toMatchObject({
      type: "browser.cookie_sync.push.request",
      profileSlug: "default",
      sourceClientId: "machine-a",
      cookies: [cookie],
      removed: [],
    });
    fail = true;
    await expect(
      client.pushBrowserCookies({ profileSlug: "default", cookies: [], removed: [] }),
    ).rejects.toThrow("disk full");
    await client.close();
  });

  test("pulls a page after a revision", async () => {
    const { transport, sent } = createFakeTransport({ browserCookieSync: true }, (message) =>
      message.type === "browser.cookie_sync.pull.request"
        ? {
            type: "browser.cookie_sync.pull.response",
            payload: {
              requestId: message.requestId,
              profileSlug: message.profileSlug,
              revision: 9,
              updatedAt: 1,
              cookies: [cookie],
              removed: [],
              hasMore: false,
              error: null,
            },
          }
        : null,
    );
    const client = await connect(transport);
    expect(
      await client.pullBrowserCookies({ profileSlug: "work", sinceRevision: 3 }),
    ).toMatchObject({
      profileSlug: "work",
      revision: 9,
      cookies: [cookie],
    });
    expect(sent.at(-1)?.message).toMatchObject({ profileSlug: "work", sinceRevision: 3 });
    expect(sent.at(-1)?.message).not.toHaveProperty("observe");
    await client.close();
  });
});
