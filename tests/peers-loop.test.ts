import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));

it.each(["loop", "exclude", "mcp", "mcp-durable"])(
  "runs the gateway tool loop with a deterministic model: %s",
  (mode) => {
    const result = spawnSync(process.execPath, ["tests/fixtures/peers.mjs", mode], {
      cwd: root,
      encoding: "utf8",
      timeout: 45_000,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  },
  50_000,
);
