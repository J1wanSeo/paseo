import { useCallback, useMemo } from "react";
import * as Clipboard from "expo-clipboard";
import { useTranslation } from "react-i18next";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useToast } from "@/contexts/toast-context";
import { resolveFilePreviewReadTarget } from "@/file-explorer/preview-target";
import { useFileDownload } from "@/hooks/use-file-download";
import { useFileExplorerActions } from "@/hooks/use-file-explorer-actions";
import { useIsLocalDaemon } from "@/hooks/use-is-local-daemon";
import { MAX_SESSION_DOWNLOAD_BYTES } from "@/stores/download-store";
import { openExplorerSidebarView } from "@/workspace-tabs/explorer-sidebar";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import {
  hasDesktopDefaultAppBridge,
  hasDesktopOpenDownloadedFileBridge,
  openDesktopTarget,
  openDownloadedFileInDesktopDefaultApp,
  openInDesktopDefaultApp,
  useDesktopOpenTargets,
} from "@/workspace/desktop-open-targets";
import {
  createWorkspaceFileCommands,
  type WorkspaceFileActionFailure,
  type WorkspaceFileCommands,
} from "./internal/commands";

const FAILURE_KEYS = {
  copy: "workspace.tabs.toasts.copyFailed",
  revealInFileManager: "workspace.fileExplorer.errors.revealFailed",
  openInDefaultApp: "workspace.fileActions.openInDefaultAppFailed",
  outsideWorkspace: "workspace.fileActions.outsideWorkspace",
  notFoundInFiles: "workspace.fileActions.notFoundInFiles",
} as const satisfies Record<WorkspaceFileActionFailure, string>;

const COPIED_LABEL_KEYS = {
  path: "workspace.fileActions.pathCopiedLabel",
  relativePath: "workspace.fileActions.relativePathCopiedLabel",
} as const;

/**
 * What a user can do with a file or folder named by path: one workspace's paths, whether they come
 * from the Files tree, a diff, a tab, or a link in chat.
 */
export function useWorkspaceFileActions({
  serverId,
  workspaceId,
  workspaceRoot,
  onRevealInFiles,
}: {
  serverId: string;
  workspaceId?: string | null;
  workspaceRoot: string;
  /** Runs before the Explorer opens, so a sheet covering it can close. */
  onRevealInFiles?: () => void;
}): WorkspaceFileCommands {
  const { t } = useTranslation();
  const toast = useToast();
  const isCompact = useIsCompactFormFactor();
  const root = workspaceRoot.trim();
  const isLocalDaemon = useIsLocalDaemon(serverId);
  const { targets } = useDesktopOpenTargets({ isLocalExecution: isLocalDaemon });
  const fileManager = targets.find((target) => target.kind === "file-manager");
  const canOpenLocalDefaultApp = isLocalDaemon && hasDesktopDefaultAppBridge();
  const canOpenRemoteDefaultApp = !isLocalDaemon && hasDesktopOpenDownloadedFileBridge();
  const downloadFile = useFileDownload({ serverId, workspaceId, workspaceRoot: root });
  const { revealEntry, requestFileBytes } = useFileExplorerActions({
    serverId,
    workspaceId,
    workspaceRoot: root,
  });

  const openRemoteInDefaultApp = useCallback(
    async (absolutePath: string) => {
      const target = resolveFilePreviewReadTarget({ path: absolutePath, workspaceRoot: root });
      if (!target) {
        throw new Error(t("workspace.fileActions.outsideWorkspace"));
      }
      const { bytes, size } = await requestFileBytes(
        target.path,
        MAX_SESSION_DOWNLOAD_BYTES,
        target.cwd,
      );
      if (bytes.byteLength !== size) {
        throw new Error(
          `File transfer incomplete: expected ${size} bytes, received ${bytes.byteLength}.`,
        );
      }
      const fileName = target.path.split(/[\\/]/).pop() || "file";
      await openDownloadedFileInDesktopDefaultApp({ fileName, data: bytes });
    },
    [requestFileBytes, root, t],
  );

  let defaultApp: ((absolutePath: string) => Promise<void>) | null = null;
  if (canOpenLocalDefaultApp) {
    defaultApp = openInDesktopDefaultApp;
  } else if (canOpenRemoteDefaultApp) {
    defaultApp = openRemoteInDefaultApp;
  }

  return useMemo(
    () =>
      createWorkspaceFileCommands({
        workspaceRoot: root,
        fileManager: fileManager
          ? {
              name: fileManager.label,
              reveal: (filePath) =>
                openDesktopTarget({ editorId: fileManager.id, workspacePath: root, filePath }),
            }
          : null,
        defaultApp,
        writeClipboard: async (text) => {
          await Clipboard.setStringAsync(text);
        },
        notifyCopied: (what) => toast.copied(t(COPIED_LABEL_KEYS[what])),
        notifyFailure: (failure, cause) =>
          toast.error(
            failure !== "copy" && cause instanceof Error ? cause.message : t(FAILURE_KEYS[failure]),
          ),
        download: ({ cwd, path, fileName }) => downloadFile({ cwd, path, fileName }),
        revealInFiles: (relativePath) => {
          onRevealInFiles?.();
          openExplorerSidebarView({
            isCompact,
            workspaceKey: buildWorkspaceTabPersistenceKey({
              serverId,
              workspaceId: workspaceId ?? "",
            }),
            view: "files",
          });
          return revealEntry(relativePath);
        },
      }),
    [
      defaultApp,
      downloadFile,
      fileManager,
      isCompact,
      onRevealInFiles,
      revealEntry,
      root,
      serverId,
      t,
      toast,
      workspaceId,
    ],
  );
}
