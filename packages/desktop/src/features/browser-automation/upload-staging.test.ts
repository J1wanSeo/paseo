import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import {
  MAX_STAGED_UPLOAD_FILES,
  safeStagedFileName,
  UploadStaging,
  UploadStagingError,
} from "./upload-staging.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-upload-staging-unit-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("UploadStaging", () => {
  test("sanitizes path traversal and illegal filename characters", () => {
    expect(safeStagedFileName("../../secret.pdf")).toBe("secret.pdf");
    expect(safeStagedFileName("C:\\Users\\a\\doc:1?.txt")).toBe("doc_1_.txt");
    expect(safeStagedFileName("..")).toBe("upload");
  });

  test("stages files per browserId, resolves only matching browserId, and cleans up on release", async () => {
    const dir = createTempDir();
    const staging = new UploadStaging(dir);
    const bytes = new Uint8Array([1, 2, 3, 4]);

    const stageId = await staging.stage("browser-a", [{ name: "report.pdf", data: bytes }]);
    const resolved = staging.resolve(stageId, "browser-a");
    expect(resolved).toHaveLength(1);
    expect(path.basename(resolved![0]!)).toBe("report.pdf");
    expect(new Uint8Array(readFileSync(resolved![0]!))).toEqual(bytes);
    expect(staging.resolve(stageId, "browser-b")).toBeNull();

    await staging.releaseBrowser("browser-a");
    expect(staging.resolve(stageId, "browser-a")).toBeNull();
    expect(existsSync(resolved![0]!)).toBe(false);
  });

  test("rejects empty or oversized file counts", async () => {
    const staging = new UploadStaging(createTempDir());
    await expect(staging.stage("browser-a", [])).rejects.toThrow(UploadStagingError);
    const tooMany = Array.from({ length: MAX_STAGED_UPLOAD_FILES + 1 }, (_, i) => ({
      name: `f${i}.txt`,
      data: new Uint8Array([1]),
    }));
    await expect(staging.stage("browser-a", tooMany)).rejects.toThrow(UploadStagingError);
  });
});
