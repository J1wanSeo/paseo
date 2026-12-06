import { once } from "node:events";
import net, { type AddressInfo } from "node:net";
import { afterEach, expect, test } from "vitest";
import { createHostTransportFactory } from "./transport.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

/** Accepts TCP connections and never answers, so a WebSocket to it stays CONNECTING. */
async function silentServer(): Promise<number> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

/** Collects uncaught exceptions until `settle` resolves, then waits for `ws`'s deferred error. */
async function uncaughtDuring(run: () => Promise<void>): Promise<string[]> {
  const uncaught: string[] = [];
  const record = (error: Error) => uncaught.push(error.message);
  process.on("uncaughtException", record);
  try {
    await run();
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    process.off("uncaughtException", record);
  }
  return uncaught;
}

test("closing a CONNECTING transport in the tick that created it raises no uncaught error", async () => {
  const port = await silentServer();
  // A timer callback runs outside any microtask, so `ws` emits its abort error on
  // process.nextTick, before the transport's own listeners attach.
  const uncaught = await uncaughtDuring(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(() => {
          createHostTransportFactory(`tcp://127.0.0.1:${port}`)({ url: "ws://host/ws" }).close();
          resolve();
        }, 0);
      }),
  );
  expect(uncaught).toEqual([]);
});

test.each([0, 20, 200])(
  "closing a CONNECTING transport %ims after every listener unsubscribed raises no uncaught error",
  async (delayMs) => {
    const port = await silentServer();
    const closes: unknown[] = [];
    const uncaught = await uncaughtDuring(async () => {
      const transport = createHostTransportFactory(`tcp://127.0.0.1:${port}`)({
        url: "ws://host/ws",
      });
      transport.onClose((event) => closes.push(event));
      const unsubscribe = [transport.onError(() => {}), transport.onOpen(() => {})];
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      for (const release of unsubscribe) release();
      transport.close();
      transport.close();
    });
    expect(uncaught).toEqual([]);
    expect(closes).toHaveLength(1);
  },
);
