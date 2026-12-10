import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { registerStorageConformance } from "@earendil-works/pi-durable/testing";
import { afterEach, describe, expect, it } from "vitest";
import { openSqliteSessions } from "../src/runtime/sessions/sqlite.js";

let directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.map((directory) => rm(directory, { recursive: true, force: true })),
  );
  directories = [];
});

registerStorageConformance({ describe, expect, it }, "SQLite sessions storage", async (use) => {
  const directory = await mkdtemp(join(tmpdir(), "cloud-colony-storage-"));
  directories.push(directory);
  const { storage } = await openSqliteSessions(join(directory, "sessions.sqlite"));
  try {
    await use(storage);
  } finally {
    await storage.close(BACKGROUND_CONTEXT);
  }
});
