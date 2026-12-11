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

it("persists the immediate peer requester across a reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cloud-colony-storage-"));
  directories.push(directory);
  const path = join(directory, "sessions.sqlite");
  const first = await openSqliteSessions(path);
  const admitted = await first.repository.admit({
    messageId: "peer-turn",
    text: "Hello",
    peerOrigin: "colonist-b",
  });
  await first.storage.close(BACKGROUND_CONTEXT);

  const second = await openSqliteSessions(path);
  try {
    const recovered = await second.repository.task(admitted.taskId);
    expect(recovered?.peerOrigin).toBe("colonist-b");
    await expect(
      second.repository.admit({ messageId: "peer-turn", text: "Hello", peerOrigin: "colonist-c" }),
    ).rejects.toThrow(/already used for a different turn/u);
  } finally {
    await second.storage.close(BACKGROUND_CONTEXT);
  }
});
