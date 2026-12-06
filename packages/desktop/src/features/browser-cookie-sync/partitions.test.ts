import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { getBrowserPartition } from "../browser-partition.js";
import { discoverBrowserPartitions } from "./partitions.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

test("finds a profile's local and host-proxied partitions on disk", async () => {
  const userData = await mkdtemp(path.join(tmpdir(), "partitions-"));
  dirs.push(userData);
  const partitions = path.join(userData, "Partitions");
  const named = (partition: string) => partition.slice("persist:".length);
  const hostDefault = getBrowserPartition({ kind: "host", serverId: "jiwan-mbp" }, "default");
  const hostWork = getBrowserPartition({ kind: "host", serverId: "jiwan-mbp" }, "work");
  for (const name of [
    "paseo-browser",
    named(hostDefault),
    named(hostWork),
    "paseo-profile-work",
    "some-other-app",
  ]) {
    await mkdir(path.join(partitions, name), { recursive: true });
  }
  await writeFile(path.join(partitions, "paseo-browser-host-0000000000000000"), "not a directory");

  expect(await discoverBrowserPartitions(userData, "default")).toEqual(
    ["persist:paseo-browser", hostDefault].sort(),
  );
  expect(await discoverBrowserPartitions(userData, "work")).toEqual(
    [hostWork, "persist:paseo-profile-work"].sort(),
  );
});

test("finds nothing before any partition exists", async () => {
  const userData = await mkdtemp(path.join(tmpdir(), "partitions-"));
  dirs.push(userData);
  expect(await discoverBrowserPartitions(userData, "default")).toEqual([]);
});
