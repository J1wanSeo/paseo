import { tmpdir } from "node:os";
import { ipcMain, nativeImage } from "electron";
import { BrowserAutomationExecuteRequestSchema } from "@getpaseo/protocol/browser-automation/rpc-schemas";
import type {
  BrowserAutomationConsoleLogEntry,
  BrowserAutomationDialogEvent,
} from "@getpaseo/protocol/browser-automation/rpc-schemas";
import type {
  AutomationExecutionContext,
  BrowserRegistry,
  TabContents,
  TabImage,
} from "./service.js";
import type { IsolatedKeyboardInputEvent } from "./trusted-input.js";
import { CdpSessionQueue } from "./cdp-session-queue.js";
import {
  dialogAcceptValue,
  handledDialogEvent,
  MAX_DIALOGS_PER_COMMAND,
  promptShimDrainScript,
  promptShimInstallScript,
  promptShimRestoreScript,
} from "./dialog-handling.js";
import { bindFrameOwners } from "./frame-sessions.js";
import { FrameTargets } from "./frame-targets.js";
import { FrameGoneError, isFrameGone, type ChildFrame } from "./frames.js";
import { BrowserTabClosedError, executeAutomationCommand, hasPaintedPixels } from "./service.js";
import {
  guardHostPointerFocus,
  type FocusGuardHostWebContents,
  type PointerFocusGuardResult,
} from "./focus-guard.js";
import { BrowserSnapshotEngine } from "./snapshot-engine.js";
import { UploadStaging, UploadStagingError, type StagedUploadFile } from "./upload-staging.js";
import {
  listRegisteredPaseoBrowserIdsForWorkspace,
  getPaseoBrowserWebContentsForHostWindow,
  getWorkspaceActivePaseoBrowserIdForHostWindow,
  getPaseoBrowserScope,
  type BrowserWorkspaceScope,
} from "../browser-webviews/index.js";

const MAX_CONSOLE_MESSAGES_PER_TAB = 200;
const consoleMessagesByContentsId = new Map<number, BrowserAutomationConsoleLogEntry[]>();
const cdpQueuesByContentsId = new Map<number, CdpSessionQueue>();
const frameSessionQueuesByContentsId = new Map<number, CdpSessionQueue>();
const frameTargetsByContentsId = new Map<number, FrameTargets>();
const FRAME_WATCH_INTERVAL_MS = 100;
const dialogMonitorsByContentsId = new Map<number, DialogMonitor>();
const observedContentsIds = new Set<number>();

interface IpcHandlerRegistry {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void;
}

interface SnapshotHostWebContents {
  readonly id: number;
  once(event: "destroyed", listener: () => void): void;
}

export class HostSnapshotEngineRegistry {
  private readonly entries = new Map<
    number,
    { hostContents: SnapshotHostWebContents; snapshotEngine: BrowserSnapshotEngine }
  >();

  public get(hostContents: SnapshotHostWebContents): BrowserSnapshotEngine {
    const existing = this.entries.get(hostContents.id);
    if (existing) {
      return existing.snapshotEngine;
    }
    const snapshotEngine = new BrowserSnapshotEngine();
    const entry = { hostContents, snapshotEngine };
    this.entries.set(hostContents.id, entry);
    hostContents.once("destroyed", () => {
      if (this.entries.get(hostContents.id) === entry) {
        this.entries.delete(hostContents.id);
      }
    });
    return snapshotEngine;
  }
}

const hostSnapshotEngines = new HostSnapshotEngineRegistry();

type DebuggerMessageListener = (
  event: unknown,
  method: string,
  params?: Record<string, unknown>,
  sessionId?: string,
) => void;

interface WebContentsDebugger {
  isAttached(): boolean;
  attach(protocolVersion?: string): void;
  sendCommand(
    command: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<unknown>;
  on?(event: "message", listener: DebuggerMessageListener): void;
  on?(event: "detach", listener: () => void): void;
}

interface AutomationWebFrame {
  readonly frameTreeNodeId: number;
  readonly processId: number;
  readonly parent: AutomationWebFrame | null;
  readonly framesInSubtree: AutomationWebFrame[];
  readonly detached: boolean;
  isDestroyed(): boolean;
  executeJavaScript(code: string): Promise<unknown>;
}

interface ConsoleMessageEmitter {
  on(
    event: "console-message",
    listener: (
      event: unknown,
      level: unknown,
      message: unknown,
      line: unknown,
      sourceId: unknown,
    ) => void,
  ): void;
  once(event: "destroyed", listener: () => void): void;
}

interface BrowserAutomationWebContents extends ConsoleMessageEmitter {
  removeListener(event: "destroyed", listener: () => void): void;
  readonly id: number;
  readonly debugger: WebContentsDebugger;
  readonly mainFrame: AutomationWebFrame;
  getURL(): string;
  getTitle(): string;
  canGoBack(): boolean;
  canGoForward(): boolean;
  isLoading(): boolean;
  isDestroyed(): boolean;
  executeJavaScript(code: string): Promise<unknown>;
  loadURL(url: string): Promise<void>;
  goBack(): void;
  goForward(): void;
  reload(): void;
  beginFrameSubscription(onlyDirty: boolean, callback: (image: TabImage) => void): void;
  endFrameSubscription(): void;
  invalidate(): void;
  getBackgroundThrottling(): boolean;
  setBackgroundThrottling(allowed: boolean): void;
  sendInputEvent(event: IsolatedKeyboardInputEvent): void;
  insertText(text: string): Promise<void>;
}

export function adaptWebContents(
  contents: BrowserAutomationWebContents,
  options?: { guardPointerFocus?: () => Promise<PointerFocusGuardResult> },
): TabContents {
  const contentsId = contents.id;
  observeConsoleMessages(contents, contentsId);
  const cdpQueue = getCdpQueue(contentsId);
  const dialogMonitor = getDialogMonitor(contents, contentsId, cdpQueue);
  const frameTargets = getFrameTargets(contents, contentsId, cdpQueue);
  const adapter: TabContents = {
    id: contentsId,
    getURL: () => contents.getURL(),
    getTitle: () => contents.getTitle(),
    canGoBack: () => contents.canGoBack(),
    canGoForward: () => contents.canGoForward(),
    isLoading: () => contents.isLoading(),
    isDestroyed: () => contents.isDestroyed(),
    executeJavaScript: (code: string) => contents.executeJavaScript(code),
    getChildFrames: () => listChildFrames(contents.mainFrame),
    loadURL: (url: string) => contents.loadURL(url),
    goBack: () => contents.goBack(),
    goForward: () => contents.goForward(),
    reload: () => contents.reload(),
    captureFrame: (signal) => captureViewportFrame(contents, signal),
    decodePng: (png) => nativeImage.createFromBuffer(Buffer.from(png)),
    invalidate: () => contents.invalidate(),
    withFrameProduction: async (capture) => {
      const previous = contents.getBackgroundThrottling();
      contents.setBackgroundThrottling(false);
      try {
        return await capture();
      } finally {
        if (!contents.isDestroyed()) contents.setBackgroundThrottling(previous);
      }
    },
    sendInputEvent: (event) => contents.sendInputEvent(event),
    insertText: (text) => contents.insertText(text),
    ...(options?.guardPointerFocus ? { guardPointerFocus: options.guardPointerFocus } : {}),
    getConsoleMessages: () => consoleMessagesByContentsId.get(contentsId) ?? [],
    captureDialogs: (task) => dialogMonitor.capture(task),
    sendDebugCommand: (command: string, params?: Record<string, unknown>) =>
      cdpQueue.run(async () => {
        if (!contents.debugger.isAttached()) {
          contents.debugger.attach("1.3");
        }
        return contents.debugger.sendCommand(command, params ?? {});
      }),
    withFrameDebugSessions: (task) =>
      getFrameSessionQueue(contentsId).run(() => frameTargets.withSessions(task)),
    enableFocusEmulation: () => frameTargets.enableFocusEmulation(),
  };
  adapter.bindFrameOwners = () => bindFrameOwners(adapter);
  return adapter;
}

function listChildFrames(mainFrame: AutomationWebFrame): ChildFrame[] {
  const mainId = mainFrame.frameTreeNodeId;
  return mainFrame.framesInSubtree.flatMap((frame): ChildFrame[] => {
    if (frame.isDestroyed() || frame.detached || frame.frameTreeNodeId === mainId) {
      return [];
    }
    const parent = frame.parent;
    if (!parent) {
      return [];
    }
    return [
      {
        id: frame.frameTreeNodeId,
        parentId: parent.frameTreeNodeId === mainId ? null : parent.frameTreeNodeId,
        isOutOfProcess: frame.processId !== parent.processId,
        executeJavaScript: (code) => executeInFrame(frame, code),
      },
    ];
  });
}

// Electron rejects a script in a frame that was destroyed, or detached by a navigation that
// replaced its document, with a generic error; this tells that apart from a script failing.
//
// Electron never settles a script whose frame is destroyed while it runs (an out-of-process frame
// torn down by its page navigating), so the frame is watched and the call fails once it is gone.
async function executeInFrame(frame: AutomationWebFrame, code: string): Promise<unknown> {
  const gone = () => frame.isDestroyed() || frame.detached;
  if (gone()) {
    throw new FrameGoneError();
  }
  let watch: ReturnType<typeof setInterval> | undefined;
  const vanished = new Promise<never>((_resolve, reject) => {
    watch = setInterval(() => {
      if (gone()) reject(new FrameGoneError());
    }, FRAME_WATCH_INTERVAL_MS);
  });
  try {
    return await Promise.race([frame.executeJavaScript(code), vanished]);
  } catch (error) {
    // Electron's own error for a frame disposed mid-call; page exceptions pass through as they are.
    if (!isFrameGone(error) && (gone() || String(error).includes("Render frame was disposed"))) {
      throw new FrameGoneError(error);
    }
    throw error;
  } finally {
    clearInterval(watch);
  }
}

function getFrameTargets(
  contents: BrowserAutomationWebContents,
  contentsId: number,
  cdpQueue: CdpSessionQueue,
): FrameTargets {
  const existing = frameTargetsByContentsId.get(contentsId);
  if (existing) {
    return existing;
  }
  const targets = new FrameTargets(contents.debugger, cdpQueue, (message, error) =>
    console.warn(message, error),
  );
  frameTargetsByContentsId.set(contentsId, targets);
  return targets;
}

function getFrameSessionQueue(contentsId: number): CdpSessionQueue {
  const existing = frameSessionQueuesByContentsId.get(contentsId);
  if (existing) {
    return existing;
  }
  const queue = new CdpSessionQueue();
  frameSessionQueuesByContentsId.set(contentsId, queue);
  return queue;
}

function captureViewportFrame(
  contents: BrowserAutomationWebContents,
  signal: AbortSignal,
): Promise<TabImage> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const stop = () => {
      signal.removeEventListener("abort", abort);
      contents.removeListener("destroyed", destroyed);
      if (!contents.isDestroyed()) contents.endFrameSubscription();
    };
    const abort = () => {
      stop();
      reject(signal.reason);
    };
    const destroyed = () => {
      stop();
      reject(new BrowserTabClosedError());
    };
    signal.addEventListener("abort", abort, { once: true });
    contents.once("destroyed", destroyed);
    try {
      // A resized resident guest can paint while capturePage's surface-copy
      // request remains pending. Subscribe to its rendered frames instead.
      contents.beginFrameSubscription(false, (image) => {
        // Keep the subscription open until the page has painted; the capture
        // budget turns a page that never paints into screenshot_no_frame.
        if (!hasPaintedPixels(image)) return;
        stop();
        resolve(image);
      });
    } catch (error) {
      stop();
      reject(error);
    }
  });
}

function getCdpQueue(contentsId: number): CdpSessionQueue {
  const existing = cdpQueuesByContentsId.get(contentsId);
  if (existing) {
    return existing;
  }
  const queue = new CdpSessionQueue();
  cdpQueuesByContentsId.set(contentsId, queue);
  return queue;
}

function observeConsoleMessages(contents: BrowserAutomationWebContents, contentsId: number): void {
  if (observedContentsIds.has(contentsId)) {
    return;
  }
  observedContentsIds.add(contentsId);
  contents.on("console-message", (_event, level, message, line, sourceId) => {
    const entry = normalizeConsoleMessage({ level, message, line, sourceId });
    const messages = consoleMessagesByContentsId.get(contentsId) ?? [];
    messages.push(entry);
    consoleMessagesByContentsId.set(contentsId, messages.slice(-MAX_CONSOLE_MESSAGES_PER_TAB));
  });
  contents.once("destroyed", () => {
    observedContentsIds.delete(contentsId);
    consoleMessagesByContentsId.delete(contentsId);
    cdpQueuesByContentsId.delete(contentsId);
    frameSessionQueuesByContentsId.delete(contentsId);
    frameTargetsByContentsId.delete(contentsId);
    dialogMonitorsByContentsId.delete(contentsId);
  });
}

function getDialogMonitor(
  contents: BrowserAutomationWebContents,
  contentsId: number,
  cdpQueue: CdpSessionQueue,
): DialogMonitor {
  const existing = dialogMonitorsByContentsId.get(contentsId);
  if (existing) {
    return existing;
  }
  const monitor = new DialogMonitor(contents, contentsId, cdpQueue);
  dialogMonitorsByContentsId.set(contentsId, monitor);
  return monitor;
}

class DialogMonitor {
  private enabled = false;
  private listenerRegistered = false;
  private detachGeneration = 0;
  private readonly activeCollectors: DialogCollector[] = [];

  public constructor(
    private readonly contents: BrowserAutomationWebContents,
    private readonly contentsId: number,
    private readonly cdpQueue: CdpSessionQueue,
  ) {}

  public async capture<T>(
    task: () => Promise<T>,
  ): Promise<{ result: T; dialogs: BrowserAutomationDialogEvent[] }> {
    const collector: DialogCollector = { dialogs: [] };
    const setupDetachGeneration = this.detachGeneration;
    try {
      await this.enable();
      await this.installPromptShim();
    } catch (error) {
      if (this.contents.isDestroyed() || this.detachGeneration !== setupDetachGeneration) {
        throw error;
      }
      console.warn("[browser-automation] Dialog capture unavailable; running command without it", {
        contentsId: this.contentsId,
        error,
      });
      return { result: await task(), dialogs: [] };
    }
    this.activeCollectors.push(collector);
    try {
      const result = await task();
      this.recordPromptShimDialogs(await this.drainPromptShim());
      return { result, dialogs: collector.dialogs };
    } finally {
      const index = this.activeCollectors.indexOf(collector);
      if (index >= 0) {
        this.activeCollectors.splice(index, 1);
      }
      if (this.activeCollectors.length === 0) {
        await this.restorePromptShim();
      }
    }
  }

  private async enable(): Promise<void> {
    if (this.enabled) {
      return;
    }
    if (!this.contents.debugger.on) {
      return;
    }
    if (!this.listenerRegistered) {
      this.listenerRegistered = true;
      this.contents.debugger.on("message", (_event, method, params) => {
        if (method !== "Page.javascriptDialogOpening") {
          return;
        }
        if (this.activeCollectors.length === 0) {
          return;
        }
        void this.handleOpening(params ?? {});
      });
      this.contents.debugger.on("detach", () => {
        this.enabled = false;
        this.detachGeneration += 1;
      });
    }
    await this.sendDebugCommand("Page.enable");
    this.enabled = true;
  }

  private async handleOpening(params: Record<string, unknown>): Promise<void> {
    const event = handledDialogEvent(params);
    for (const collector of this.activeCollectors) {
      this.recordDialogs(collector, [event]);
    }
    await this.sendDialogResponseCommand("Page.handleJavaScriptDialog", {
      accept: dialogAcceptValue(event.type),
    });
  }

  private async installPromptShim(): Promise<void> {
    await this.sendDebugCommand("Runtime.evaluate", {
      expression: promptShimInstallScript(),
      returnByValue: true,
    });
  }

  private async drainPromptShim(): Promise<BrowserAutomationDialogEvent[]> {
    try {
      const result = (await this.sendDebugCommand("Runtime.evaluate", {
        expression: promptShimDrainScript(),
        returnByValue: true,
      })) as { result?: { value?: unknown } };
      return parsePromptShimDialogs(result.result?.value);
    } catch {
      return [];
    }
  }

  private async restorePromptShim(): Promise<void> {
    try {
      await this.sendDebugCommand("Runtime.evaluate", {
        expression: promptShimRestoreScript(),
        returnByValue: true,
      });
    } catch {
      // Navigation can destroy the execution context before cleanup runs; the next page has no shim.
    }
  }

  private recordDialogs(collector: DialogCollector, dialogs: BrowserAutomationDialogEvent[]): void {
    for (const dialog of dialogs) {
      if (collector.dialogs.length >= MAX_DIALOGS_PER_COMMAND) {
        return;
      }
      collector.dialogs.push(dialog);
    }
  }

  private recordPromptShimDialogs(dialogs: BrowserAutomationDialogEvent[]): void {
    for (const collector of this.activeCollectors) {
      this.recordDialogs(collector, dialogs);
    }
  }

  private async sendDebugCommand(
    command: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    return this.cdpQueue.run(async () => {
      if (!this.contents.debugger.isAttached()) {
        this.contents.debugger.attach("1.3");
      }
      return this.contents.debugger.sendCommand(command, params ?? {});
    });
  }

  private async sendDialogResponseCommand(
    command: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    // Dialogs can block the CDP command that opened them, so the unblocker must not wait behind
    // the per-tab command queue.
    if (!this.contents.debugger.isAttached()) {
      this.contents.debugger.attach("1.3");
    }
    return this.contents.debugger.sendCommand(command, params ?? {});
  }
}

interface DialogCollector {
  dialogs: BrowserAutomationDialogEvent[];
}

function parsePromptShimDialogs(value: unknown): BrowserAutomationDialogEvent[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry): BrowserAutomationDialogEvent[] => {
    if (!entry || typeof entry !== "object") {
      return [];
    }
    const record = entry as Record<string, unknown>;
    if (record.type !== "prompt" || record.action !== "dismissed") {
      return [];
    }
    return [
      {
        type: "prompt",
        message: typeof record.message === "string" ? record.message : "",
        ...(typeof record.defaultValue === "string" ? { defaultValue: record.defaultValue } : {}),
        action: "dismissed",
        timestamp: typeof record.timestamp === "number" ? record.timestamp : Date.now(),
      },
    ];
  });
}

function normalizeConsoleMessage(input: {
  level: unknown;
  message: unknown;
  line: unknown;
  sourceId: unknown;
}): BrowserAutomationConsoleLogEntry {
  return {
    level: typeof input.level === "string" ? input.level : String(input.level ?? "log"),
    message: typeof input.message === "string" ? input.message : String(input.message ?? ""),
    ...(typeof input.sourceId === "string" && input.sourceId.length > 0
      ? { source: input.sourceId }
      : {}),
    ...(typeof input.line === "number" ? { line: input.line } : {}),
    timestamp: Date.now(),
  };
}

function createRegistry(hostContents: FocusGuardHostWebContents): BrowserRegistry {
  const hostWebContentsId = hostContents.id;
  return {
    listRegisteredBrowserIdsForWorkspace: listRegisteredPaseoBrowserIdsForWorkspace,
    getTabContents(browserId: string): TabContents | null {
      const contents = getPaseoBrowserWebContentsForHostWindow(browserId, hostWebContentsId);
      if (!contents) {
        return null;
      }
      return adaptWebContents(contents, {
        guardPointerFocus: () =>
          guardHostPointerFocus({
            hostContents,
            browserId,
          }),
      });
    },
    getBrowserScope: getPaseoBrowserScope,
    getWorkspaceActiveBrowserId(scope: BrowserWorkspaceScope): string | null {
      return getWorkspaceActivePaseoBrowserIdForHostWindow(scope, hostWebContentsId);
    },
  };
}

interface ParsedExecutionContext extends AutomationExecutionContext {
  stagedUploadId: string | null;
}

function parseAutomationExecutionContext(rawContext: unknown): ParsedExecutionContext | null {
  if (typeof rawContext !== "object" || rawContext === null || Array.isArray(rawContext)) {
    return null;
  }
  const record = rawContext as Record<string, unknown>;
  if (typeof record.serverId !== "string" || record.serverId.trim().length === 0) {
    return null;
  }
  if (
    record.uploadRoot !== null &&
    (typeof record.uploadRoot !== "string" || record.uploadRoot.trim().length === 0)
  ) {
    return null;
  }
  if (record.stagedUploadId !== undefined && typeof record.stagedUploadId !== "string") {
    return null;
  }
  return {
    serverId: record.serverId.trim(),
    uploadRoot: typeof record.uploadRoot === "string" ? record.uploadRoot.trim() : null,
    stagedUploadId: typeof record.stagedUploadId === "string" ? record.stagedUploadId : null,
  };
}

function parseStagedUploadFiles(raw: unknown): StagedUploadFile[] | null {
  if (!Array.isArray(raw)) return null;
  const files: StagedUploadFile[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) return null;
    const { name, data } = entry as { name?: unknown; data?: unknown };
    if (typeof name !== "string" || !(data instanceof Uint8Array)) return null;
    files.push({ name, data });
  }
  return files;
}

let uploadStaging: UploadStaging | null = null;
const stagingWatchedBrowserIds = new Set<string>();

/** Removes every file staged for browser_upload; call when the app quits. */
export function releaseBrowserUploadStaging(): void {
  uploadStaging?.releaseAllSync();
}

function getUploadStaging(): UploadStaging {
  if (!uploadStaging) {
    uploadStaging = new UploadStaging(tmpdir());
    void uploadStaging.sweepAbandoned().catch(() => undefined);
  }
  return uploadStaging;
}

export function registerBrowserAutomationIpc(options?: {
  ipc?: IpcHandlerRegistry;
  staging?: UploadStaging;
}): void {
  const ipc = options?.ipc ?? ipcMain;
  if (options?.staging) uploadStaging = options.staging;
  const staging = getUploadStaging();

  // A remote workspace's browser_upload: the app fetched the files from the daemon, which
  // checked them against the workspace; main writes them where this tab's Chromium can read them.
  ipc.handle("paseo:browser:stage-upload", async (event, rawInput: unknown) => {
    const hostContents = (event as { sender?: FocusGuardHostWebContents }).sender;
    if (!hostContents || typeof hostContents.id !== "number") {
      return { ok: false as const, message: "Staging an upload requires a host window." };
    }
    const input = (typeof rawInput === "object" && rawInput !== null ? rawInput : {}) as {
      browserId?: unknown;
      files?: unknown;
    };
    const files = parseStagedUploadFiles(input.files);
    if (typeof input.browserId !== "string" || !files) {
      return { ok: false as const, message: "Invalid staged upload." };
    }
    const browserId = input.browserId;
    const contents = getPaseoBrowserWebContentsForHostWindow(browserId, hostContents.id);
    if (!contents) {
      return { ok: false as const, message: `No browser tab found for ID: ${browserId}` };
    }
    try {
      const stageId = await staging.stage(browserId, files);
      if (!stagingWatchedBrowserIds.has(browserId)) {
        stagingWatchedBrowserIds.add(browserId);
        // Chromium reads the files when the page does, so they last as long as the tab.
        contents.once("destroyed", () => {
          stagingWatchedBrowserIds.delete(browserId);
          void staging.releaseBrowser(browserId).catch(() => undefined);
        });
      }
      return { ok: true as const, stageId };
    } catch (error) {
      return {
        ok: false as const,
        message:
          error instanceof UploadStagingError
            ? error.message
            : `Could not stage the upload: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  });

  ipc.handle(
    "paseo:browser:execute-automation-command",
    async (event, rawRequest: unknown, rawContext: unknown) => {
      const hostContents = (event as { sender?: FocusGuardHostWebContents }).sender;
      const hostWebContentsId = hostContents?.id;
      if (!hostContents || typeof hostWebContentsId !== "number") {
        return {
          requestId: readRequestId(rawRequest),
          ok: false as const,
          error: {
            code: "browser_unsupported" as const,
            message: "Browser automation requires a host window.",
          },
        };
      }
      const parsedContext = parseAutomationExecutionContext(rawContext);
      if (!parsedContext) {
        return {
          requestId: readRequestId(rawRequest),
          ok: false as const,
          error: {
            code: "browser_unsupported" as const,
            message: "Invalid automation execution context.",
            retryable: false,
          },
        };
      }
      const registry = createRegistry(hostContents);
      const parsed = BrowserAutomationExecuteRequestSchema.safeParse(rawRequest);
      if (!parsed.success) {
        return {
          requestId: readRequestId(rawRequest),
          ok: false as const,
          error: {
            code: "browser_unsupported" as const,
            message: `Invalid automation request: ${parsed.error.message}`,
            retryable: false,
          },
        };
      }
      const { stagedUploadId, ...context } = parsedContext;
      let stagedUploadPaths: string[] | null = null;
      if (stagedUploadId !== null && parsed.data.command.command === "upload") {
        stagedUploadPaths = staging.resolve(stagedUploadId, parsed.data.command.args.browserId);
        if (!stagedUploadPaths) {
          return {
            requestId: parsed.data.requestId,
            ok: false as const,
            error: {
              code: "browser_unsupported" as const,
              message: "The staged upload files are gone. Run browser_upload again.",
              retryable: true,
            },
          };
        }
      }
      return executeAutomationCommand(
        parsed.data,
        registry,
        { ...context, stagedUploadPaths },
        { snapshotEngine: hostSnapshotEngines.get(hostContents) },
      );
    },
  );
}

function readRequestId(rawRequest: unknown): string {
  if (typeof rawRequest !== "object" || rawRequest === null || Array.isArray(rawRequest)) {
    return "unknown";
  }
  const requestId = (rawRequest as Record<string, unknown>).requestId;
  return typeof requestId === "string" && requestId.length > 0 ? requestId : "unknown";
}
