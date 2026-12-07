import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ipcMain } from "electron";
import { z } from "zod";

import { listAvailableEditorTargets, openEditorTarget, openInDefaultApp } from "./registry.js";
import { createEditorTargetRuntime } from "./runtime.js";
import type { EditorTarget, EditorTargetRuntime } from "./target.js";

const MAX_REMOTE_OPEN_BYTES = 100 * 1024 * 1024;
const remoteOpenRoot = path.join(tmpdir(), `paseo-remote-open-${process.pid}-${randomUUID()}`);

function safeRemoteFileName(name: string): string {
  const base = path.basename(name.replaceAll("\\", "/"));
  let cleaned = "";
  for (const ch of base) {
    const code = ch.charCodeAt(0);
    cleaned += code < 0x20 || '<>:"|?*'.includes(ch) ? "_" : ch;
  }
  cleaned = cleaned.slice(0, 200);
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "file";
}

export function releaseRemoteOpenedFiles(): void {
  try {
    rmSync(remoteOpenRoot, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup on app quit.
  }
}

interface IpcHandlerRegistry {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void;
}

const EditorTargetListInputSchema = z.object({
  workspacePath: z.string().trim().min(1).optional(),
});

const EditorTargetLaunchInputSchema = z.object({
  editorId: z.string().trim().min(1),
  workspacePath: z.string().trim().min(1),
  filePath: z.string().trim().min(1).optional(),
  line: z.number().int().positive().optional(),
  column: z.number().int().positive().optional(),
});

const DefaultAppInputSchema = z.object({
  path: z.string().trim().min(1),
});

export function registerEditorTargetHandlers(
  options: {
    ipc?: IpcHandlerRegistry;
    runtime?: EditorTargetRuntime;
    targets?: readonly EditorTarget[];
  } = {},
): void {
  const ipc = options.ipc ?? ipcMain;
  const runtime = options.runtime ?? createEditorTargetRuntime();

  ipc.handle("paseo:editor:listTargets", (_event, payload: unknown) => {
    const { workspacePath } = EditorTargetListInputSchema.parse(payload ?? {});
    return listAvailableEditorTargets(runtime, options.targets, { workspacePath });
  });
  ipc.handle("paseo:editor:openTarget", async (_event, payload: unknown) => {
    const input = EditorTargetLaunchInputSchema.parse(payload);
    await openEditorTarget(input, runtime, options.targets);
  });
  ipc.handle("paseo:editor:openDefaultApp", async (_event, payload: unknown) => {
    const { path: targetPath } = DefaultAppInputSchema.parse(payload);
    await openInDefaultApp(targetPath, runtime);
  });
  ipc.handle("paseo:editor:openDownloadedFile", async (_event, payload: unknown) => {
    const record = (typeof payload === "object" && payload !== null ? payload : {}) as {
      fileName?: unknown;
      data?: unknown;
    };
    if (typeof record.fileName !== "string" || !(record.data instanceof Uint8Array)) {
      throw new Error("Invalid downloaded file payload.");
    }
    if (record.data.byteLength > MAX_REMOTE_OPEN_BYTES) {
      throw new Error(`File exceeds the ${MAX_REMOTE_OPEN_BYTES} byte local-open limit.`);
    }
    const dir = path.join(remoteOpenRoot, randomUUID());
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const filePath = path.join(dir, safeRemoteFileName(record.fileName));
    await writeFile(filePath, record.data, { mode: 0o600 });
    await openInDefaultApp(filePath, runtime);
  });
}
