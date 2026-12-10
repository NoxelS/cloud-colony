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
  id: qwen4-35b-a3b
  name: Qwen 4 35B A3B
server:
  port: 0
`;

it.each([
  "success",
  "dotenv",
  "reject",
  "client",
  "trace",
  "prompt",
  "langfuse",
  "litellm",
  "inline",
  "limits",
  "auto",
  "truncate",
  "retry",
  "timeout",
])("serves A2A requests with a mock LiteLLM endpoint: %s", async (mode) => {
  const result = await execFileAsync(process.execPath, ["tests/fixtures/colonist.mjs", mode], {
    cwd: root,
    encoding: "utf8",
    timeout: 10_000,
  });
  expect(result.stderr).toBe("");
});

it("boots and serves with a model.id LiteLLM does not expose", async () => {
  // The mock accepts any model, so this proves boot and the request path never validate the alias.
  // Rejecting an unknown alias is LiteLLM's job at request time. model.reasoning is auto, so the
  // model-info lookup cannot resolve it and boot reports one warning on stderr.
  const result = await execFileAsync(process.execPath, ["tests/fixtures/colonist.mjs", "success"], {
    cwd: root,
    encoding: "utf8",
    timeout: 10_000,
    env: { ...process.env, SMOKE_MODEL_ID: "no-such-alias" },
  });
  expect(result.stderr).toContain("model.reasoning: auto fell back to off");
});

it("fails boot with one line when the prompt file is missing", () => {
  const directory = mkdtempSync(join(tmpdir(), "cloud-colony-smoke-prompt-"));
  try {
    const configPath = join(directory, "colonist.yaml");
    writeFileSync(configPath, `${config}prompt:\n  file: roleplay.md\n`);
    const result = spawnSync(process.execPath, ["dist/agents/colonist/index.js"], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        COLONIST_CONFIG: configPath,
        COLONIST_CONFIG_B64: undefined,
        LITELLM_BASE_URL: "http://127.0.0.1:1/v1",
        LITELLM_API_KEY: "test-key",
        COLONIST_BASE_URL: undefined,
      },
      timeout: 5_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      `prompt.file ${join(directory, "roleplay.md")}: the file does not exist. Create it or remove prompt.file.\n`,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("fails boot when a file prompt arrives through inline config", () => {
  const source = `${config}prompt:\n  file: roleplay.md\n`;
  const result = spawnSync(process.execPath, ["dist/agents/colonist/index.js"], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      COLONIST_CONFIG: undefined,
      COLONIST_CONFIG_B64: Buffer.from(source, "utf8").toString("base64"),
      LITELLM_BASE_URL: "http://127.0.0.1:1/v1",
      LITELLM_API_KEY: "test-key",
      COLONIST_BASE_URL: undefined,
    },
    timeout: 5_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe(
    "prompt.file needs a config file, but COLONIST_CONFIG_B64 provides none. Use prompt.url or prompt.litellm, or set COLONIST_CONFIG to a mounted file.\n",
  );
});

it("fails boot with one line when the prompt URL is unreachable", () => {
  const directory = mkdtempSync(join(tmpdir(), "cloud-colony-smoke-prompt-url-"));
  try {
    const configPath = join(directory, "colonist.yaml");
    writeFileSync(
      configPath,
      `${config}prompt:\n  url: http://127.0.0.1:1/roleplay.md\n  timeoutMs: 200\n`,
    );
    const result = spawnSync(process.execPath, ["dist/agents/colonist/index.js"], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        COLONIST_CONFIG: configPath,
        COLONIST_CONFIG_B64: undefined,
        LITELLM_BASE_URL: "http://127.0.0.1:1/v1",
        LITELLM_API_KEY: "test-key",
        COLONIST_BASE_URL: undefined,
      },
      timeout: 5_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "prompt.url http://127.0.0.1:1/roleplay.md: could not be reached.\n",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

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
          COLONIST_CONFIG_B64: undefined,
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
