import { stat } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { WebSocket, type RawData } from "ws";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { BrowserSyncedCookie, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { WSOutboundMessageSchema, type WSOutboundMessage } from "../messages.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/index.js";
import { BROWSER_COOKIE_SYNC_FILE } from "./store.js";

const TEST_TIMEOUT_MS = 30_000;
const NOW = Date.now();

let daemon: TestPaseoDaemon | null = null;
const clients: DaemonClient[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close().catch(() => undefined)));
  for (const socket of sockets.splice(0)) socket.terminate();
  await daemon?.close();
  daemon = null;
});

async function connect(port: number, clientId: string): Promise<DaemonClient> {
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${port}/ws`,
    clientId,
    reconnect: { enabled: false },
  });
  clients.push(client);
  await client.connect();
  return client;
}

function cookie(overrides: Partial<BrowserSyncedCookie> = {}): BrowserSyncedCookie {
  return {
    name: "sid",
    value: "logged-in",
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

/** Collects the `browser.cookie_sync.changed` messages an observation delivers. */
function changes(client: DaemonClient, profileSlug: string) {
  const received: Extract<SessionOutboundMessage, { type: "browser.cookie_sync.changed" }>[] = [];
  const observation = client.observeBrowserCookies({ profileSlug });
  observation.subscribe({
    snapshot: () => {},
    update: (message) => {
      if (message.type === "browser.cookie_sync.changed") received.push(message);
    },
  });
  return { observation, received };
}

describe("browser cookie sync", () => {
  test(
    "a push reaches the other sessions observing the profile and persists privately",
    async () => {
      daemon = await createTestPaseoDaemon();
      const machineA = await connect(daemon.port, "machine-a");
      const machineB = await connect(daemon.port, "machine-b");
      expect(machineA.supportsBrowserCookieSync()).toBe(true);

      const atB = changes(machineB, "default");
      const atA = changes(machineA, "default");
      const otherProfile = changes(machineB, "work");
      expect((await atB.observation.ready).cookies).toEqual([]);
      await atA.observation.ready;
      await otherProfile.observation.ready;

      const pushed = await machineA.pushBrowserCookies({
        profileSlug: "default",
        cookies: [cookie()],
        removed: [],
      });
      expect(pushed).toMatchObject({ profileSlug: "default", revision: 1, error: null });

      await expect.poll(() => atB.received.length).toBe(1);
      expect(atB.received[0]!.payload).toMatchObject({
        profileSlug: "default",
        revision: 1,
        sourceClientId: "machine-a",
        cookies: [cookie()],
        removed: [],
      });
      // A stale push changes nothing, so nobody is told about it.
      await machineB.pushBrowserCookies({
        profileSlug: "default",
        cookies: [cookie({ value: "stale", updatedAt: NOW - 5000 })],
        removed: [],
      });
      await machineB.pushBrowserCookies({
        profileSlug: "default",
        cookies: [],
        removed: [{ name: "sid", domain: ".ebay.com", path: "/", hostOnly: false, removedAt: NOW }],
      });
      await expect.poll(() => atA.received.length).toBe(1);
      expect(atA.received[0]!.payload).toMatchObject({
        revision: 2,
        sourceClientId: "machine-b",
        cookies: [],
      });
      expect(atB.received).toHaveLength(1);
      expect(otherProfile.received).toEqual([]);

      const state = await machineB.pullBrowserCookies({ profileSlug: "default" });
      expect(state).toMatchObject({
        revision: 2,
        cookies: [],
        removed: [{ name: "sid" }],
        hasMore: false,
      });
      expect(
        await machineB.pullBrowserCookies({ profileSlug: "default", sinceRevision: 2 }),
      ).toMatchObject({
        revision: 2,
        cookies: [],
        removed: [],
      });

      const file = path.join(daemon.paseoHome, BROWSER_COOKIE_SYNC_FILE);
      if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a released observation stops receiving changes",
    async () => {
      daemon = await createTestPaseoDaemon();
      const machineA = await connect(daemon.port, "machine-a");
      const machineB = await connect(daemon.port, "machine-b");
      const atB = changes(machineB, "default");
      await atB.observation.ready;
      await atB.observation.release();

      await machineA.pushBrowserCookies({
        profileSlug: "default",
        cookies: [cookie()],
        removed: [],
      });
      // B's own pull proves the push landed; the released observation saw nothing.
      expect((await machineB.pullBrowserCookies({ profileSlug: "default" })).cookies).toHaveLength(
        1,
      );
      expect(atB.received).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "denies cookie sync to a session without workspace.write",
    async () => {
      daemon = await createTestPaseoDaemon();
      const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws`);
      sockets.push(ws);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      const sendAndWait = (
        payload: unknown,
        matches: (message: WSOutboundMessage) => boolean,
      ): Promise<WSOutboundMessage> =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Timed out waiting for reply")), 5_000);
          const onMessage = (data: RawData, isBinary: boolean) => {
            if (isBinary) return;
            const parsed = WSOutboundMessageSchema.safeParse(JSON.parse(data.toString()));
            if (!parsed.success || !matches(parsed.data)) return;
            clearTimeout(timer);
            ws.off("message", onMessage);
            resolve(parsed.data);
          };
          ws.on("message", onMessage);
          ws.send(JSON.stringify(payload));
        });
      await sendAndWait(
        {
          type: "hello",
          clientId: "viewer",
          clientType: "browser",
          protocolVersion: 1,
          sessionPermissions: ["daemon.read", "workspace.read"],
        },
        (message) =>
          message.type === "session" &&
          message.message.type === "status" &&
          message.message.payload.status === "server_info",
      );
      for (const request of [
        { type: "browser.cookie_sync.pull.request", requestId: "pull", profileSlug: "default" },
        {
          type: "browser.cookie_sync.push.request",
          requestId: "push",
          profileSlug: "default",
          sourceClientId: "viewer",
          updatedAt: NOW,
          cookies: [cookie()],
          removed: [],
        },
      ]) {
        const denied = await sendAndWait(
          { type: "session", message: request },
          (message) =>
            message.type === "session" &&
            message.message.type === "rpc_error" &&
            message.message.payload.requestId === request.requestId,
        );
        expect(denied).toMatchObject({
          message: { payload: { requestType: request.type, code: "access_denied" } },
        });
      }
    },
    TEST_TIMEOUT_MS,
  );
});
