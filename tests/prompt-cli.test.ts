import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const tsx = fileURLToPath(import.meta.resolve("tsx/cli"));
const base = `apiVersion: cloud-colony/v1
kind: Colonist
metadata:
  id: prompt-cli-test
  description: A prompt CLI test colonist.
model:
  provider: litellm
  id: qwen4-35b-a3b
server:
  port: 8080
`;

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "cloud-colony-prompt-cli-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

function write(name: string, source: string): string {
  const file = join(directory, name);
  writeFileSync(file, source);
  return file;
}

function runCli(
  args: string[],
  environment: NodeJS.ProcessEnv = {},
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [tsx, join(root, "src/cli/colonist.ts"), ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, NODE_NO_WARNINGS: "1", COLONIST_BASE_URL: undefined, ...environment },
    timeout: 30_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

it("explains a file prompt by its resolved path without reading it", () => {
  const secret = "PROMPT CONTENT MUST NOT BE PRINTED";
  const promptPath = write("roleplay.md", secret);
  const config = write("colonist.yaml", `${base}prompt:\n  file: roleplay.md\n`);
  const result = runCli(["config", "explain", config]);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Prompt: file ");
  expect(result.stdout).toContain(promptPath);
  expect(result.stdout).not.toContain(secret);
  expect(result.stderr).toBe("");
});

it("prints prompt egress and masks auth for a URL prompt", () => {
  const username = "pk-do-not-print";
  const password = "sk-do-not-print";
  const source = `${base}prompt:
  url: https://cloud.langfuse.com/api/public/v2/prompts/roleplay?label=production
  format: langfuse
  basicAuth:
    username: \${LANGFUSE_PUBLIC_KEY}
    password: \${LANGFUSE_SECRET_KEY}
  headers:
    X-Environment: staging
`;
  const config = write("colonist.yaml", source);
  const result = runCli(["config", "explain", config], {
    LANGFUSE_PUBLIC_KEY: username,
    LANGFUSE_SECRET_KEY: password,
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Prompt egress: cloud.langfuse.com:443.");
  expect(result.stdout).toContain(
    "Prompt: url https://cloud.langfuse.com/api/public/v2/prompts/roleplay",
  );
  // Auth values are masked whether they came from the environment or a literal.
  expect(result.stdout).not.toContain(username);
  expect(result.stdout).not.toContain(password);
  expect(result.stdout).toContain('"username": "***"');
  expect(result.stdout).toContain('"password": "***"');
  expect(result.stdout).toContain('"X-Environment": "***"');
  expect(result.stderr).toBe("");
});

it("keeps config check offline for a prompt file and a prompt URL", () => {
  const fileConfig = write(
    "file.yaml",
    `${base}prompt:\n  file: does-not-exist.md\n  refreshSeconds: 5\n`,
  );
  const file = runCli(["config", "check", fileConfig]);
  expect(file.status).toBe(0);
  expect(file.stdout).toBe(`${fileConfig}: valid colonist config.\n`);

  const urlConfig = write(
    "url.yaml",
    `${base}prompt:\n  url: http://127.0.0.1:1/roleplay.md\n  timeoutMs: 100\n`,
  );
  const url = runCli(["config", "check", urlConfig]);
  expect(url.status).toBe(0);
  expect(url.stdout).toBe(`${urlConfig}: valid colonist config.\n`);
});

it("explains a LiteLLM prompt and its baseline egress", () => {
  const config = write(
    "litellm.yaml",
    `${base}prompt:
  litellm:
    promptId: colonist-roleplay
    version: 3
    environment: production
  timeoutMs: 1000
  refreshSeconds: 300
`,
  );
  const result = runCli(["config", "explain", config], {
    LITELLM_BASE_URL: "http://litellm.litellm.svc.cluster.local:4000/v1",
    LITELLM_API_KEY: "sk-do-not-print",
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Prompt: litellm colonist-roleplay (v3, production)");
  expect(result.stdout).toContain("Prompt egress: litellm.litellm.svc.cluster.local:4000.");
  expect(result.stdout).not.toContain("sk-do-not-print");
  expect(result.stderr).toBe("");
});

it("reports no extra egress for a LiteLLM prompt without an environment", () => {
  const config = write(
    "litellm.yaml",
    `${base}prompt:\n  litellm:\n    promptId: colonist-roleplay\n`,
  );
  const result = runCli(["config", "explain", config], {
    LITELLM_BASE_URL: undefined,
    LITELLM_API_KEY: undefined,
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Prompt egress: none beyond LiteLLM.");
  expect(result.stderr).toBe("");
});
