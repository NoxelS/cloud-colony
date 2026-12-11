import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));

it.each(["recorded", "missing-submission", "untraced"])(
  "recovers and resumes a durable task with %s submission mapping (traced cases verify telemetry, untraced verifies streaming)",
  (mode) => {
    const result = spawnSync(process.execPath, ["tests/fixtures/sessions.mjs", mode], {
      cwd: root,
      encoding: "utf8",
      timeout: 45_000,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  },
  50_000,
);
