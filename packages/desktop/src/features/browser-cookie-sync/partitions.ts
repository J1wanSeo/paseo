import { readdir } from "node:fs/promises";
import path from "node:path";
import { parseBrowserPartition } from "../browser-partition.js";

/**
 * The persistent partitions of `profileSlug` that exist on disk. Electron keeps
 * `persist:<name>` in `<userData>/Partitions/<name>`, so host-proxied partitions from earlier
 * launches are found here before any tab opens them.
 */
export async function discoverBrowserPartitions(
  userDataPath: string,
  profileSlug: string,
): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(path.join(userDataPath, "Partitions"), { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => `persist:${entry.name}`)
    .filter((partition) => parseBrowserPartition(partition)?.profileSlug === profileSlug)
    .sort();
}
