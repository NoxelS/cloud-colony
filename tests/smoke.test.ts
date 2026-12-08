import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const execFileAsync = promisify(execFile);
const config = `apiVersion: cloud-colony/v1
kind: Colonist
metadata:
  id: smoke-test
  description: Smoke-test colonist.
model:
  provider: litellm
  name: Qwen 3.8 27B
server:
  port: 0
`;

it.each(["success", "dotenv", "reject", "client", "trace"])(
  "serves A2A requests with a mock LiteLLM endpoint: %s",
  async (mode) => {
    const result = await execFileAsync(process.execPath, ["tests/fixtures/colonist.mjs", mode], {
      cwd: root,
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.stderr).toBe("");
  },
);

it.each([
  { baseUrl: "", apiKey: "test-key", message: "Set LITELLM_BASE_URL and LITELLM_API_KEY" },
  {
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "",
    message: "Set LITELLM_BASE_URL and LITELLM_API_KEY",
  },
  {
    baseUrl: "invalid",
    apiKey: "test-key",
    message: "LITELLM_BASE_URL must be an HTTP or HTTPS URL",
  },
])(
  "fails before making a request with invalid configuration: $message",
  ({ baseUrl, apiKey, message }) => {
    const directory = mkdtempSync(join(tmpdir(), "cloud-colony-smoke-fail-"));
    try {
      const configPath = join(directory, "colonist.yaml");
      writeFileSync(configPath, config);
      const result = spawnSync(process.execPath, ["dist/agents/colonist/index.js"], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          COLONIST_CONFIG: configPath,
          LITELLM_BASE_URL: baseUrl,
          LITELLM_API_KEY: apiKey,
          // An exported override would change the advertised origin these cases assert.
          COLONIST_BASE_URL: undefined,
        },
        timeout: 5_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.signal).toBeNull();
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(
        `${message}${message.startsWith("Set") ? " in .env for development or the process environment." : "."}\n`,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
