import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { rmSync } from "node:fs";
import path from "node:path";

/** Most bytes one staged file may hold. */
export const MAX_STAGED_UPLOAD_FILE_BYTES = 100 * 1024 * 1024;
/** Most bytes one browser_upload may stage across its files. */
export const MAX_STAGED_UPLOAD_BYTES = 200 * 1024 * 1024;
export const MAX_STAGED_UPLOAD_FILES = 32;
const ROOT_PREFIX = "paseo-browser-uploads-";

export interface StagedUploadFile {
  name: string;
  data: Uint8Array;
}

export interface StagedUpload {
  browserId: string;
  paths: string[];
}

export class UploadStagingError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "UploadStagingError";
  }
}

/** Keeps a file's own name, minus anything that could leave its directory. */
export function safeStagedFileName(name: string): string {
  const base = path.basename(name.replaceAll("\\", "/"));
  let cleaned = "";
  for (const ch of base) {
    const code = ch.charCodeAt(0);
    cleaned += code < 0x20 || '<>:"|?*'.includes(ch) ? "_" : ch;
  }
  cleaned = cleaned.slice(0, 200);
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "upload";
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Workspace files a remote daemon sent for browser_upload, written where Chromium can read them.
 *
 * `DOM.setFileInputFiles` records only the path: Chromium reads the bytes when the page reads the
 * file or submits the form, possibly much later. So a tab's files stay until the tab closes or
 * the app quits. Each launch stages under its own directory, named by pid, so a launch removes
 * what an earlier launch that crashed left behind without touching another running instance.
 */
export class UploadStaging {
  private readonly root: string;
  private readonly stages = new Map<string, StagedUpload>();

  public constructor(private readonly tempDirectory: string) {
    this.root = path.join(tempDirectory, `${ROOT_PREFIX}${process.pid}-${randomUUID()}`);
  }

  /** Removes the staging directories of launches that are no longer running. */
  public async sweepAbandoned(): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(this.tempDirectory);
    } catch {
      return;
    }
    await Promise.all(
      entries
        .filter((entry) => entry.startsWith(ROOT_PREFIX))
        .filter((entry) => path.join(this.tempDirectory, entry) !== this.root)
        .filter((entry) => {
          const pid = Number(entry.slice(ROOT_PREFIX.length).split("-")[0]);
          return !Number.isInteger(pid) || pid <= 0 || pid === process.pid || !isProcessAlive(pid);
        })
        .map((entry) => rm(path.join(this.tempDirectory, entry), { recursive: true, force: true })),
    );
  }

  public async stage(browserId: string, files: StagedUploadFile[]): Promise<string> {
    if (files.length === 0 || files.length > MAX_STAGED_UPLOAD_FILES) {
      throw new UploadStagingError(
        `browser_upload stages 1 to ${MAX_STAGED_UPLOAD_FILES} files at a time`,
      );
    }
    let total = 0;
    for (const file of files) {
      if (file.data.byteLength > MAX_STAGED_UPLOAD_FILE_BYTES) {
        throw new UploadStagingError(
          `${safeStagedFileName(file.name)} is larger than ${MAX_STAGED_UPLOAD_FILE_BYTES} bytes`,
        );
      }
      total += file.data.byteLength;
    }
    if (total > MAX_STAGED_UPLOAD_BYTES) {
      throw new UploadStagingError(`browser_upload files exceed ${MAX_STAGED_UPLOAD_BYTES} bytes`);
    }
    const stageId = randomUUID();
    const directory = path.join(this.browserDirectory(browserId), stageId);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const paths: string[] = [];
    try {
      for (const [index, file] of files.entries()) {
        // One subdirectory per file keeps each file's own name, so the page sees the real name.
        const fileDirectory = path.join(directory, String(index));
        await mkdir(fileDirectory, { mode: 0o700 });
        const filePath = path.join(fileDirectory, safeStagedFileName(file.name));
        await writeFile(filePath, file.data, { mode: 0o600 });
        paths.push(filePath);
      }
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
    this.stages.set(stageId, { browserId, paths });
    return stageId;
  }

  /** The staged paths, when `stageId` was staged for `browserId`. */
  public resolve(stageId: string, browserId: string): string[] | null {
    const stage = this.stages.get(stageId);
    return stage && stage.browserId === browserId ? stage.paths : null;
  }

  /** Removes a tab's staged files; call when the tab closes. */
  public async releaseBrowser(browserId: string): Promise<void> {
    for (const [stageId, stage] of this.stages) {
      if (stage.browserId === browserId) this.stages.delete(stageId);
    }
    await rm(this.browserDirectory(browserId), { recursive: true, force: true });
  }

  /** Removes every staged file now; call on quit. */
  public releaseAllSync(): void {
    this.stages.clear();
    rmSync(this.root, { recursive: true, force: true });
  }

  private browserDirectory(browserId: string): string {
    const key = createHash("sha256").update(browserId).digest("hex").slice(0, 16);
    return path.join(this.root, key);
  }
}
