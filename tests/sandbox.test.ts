import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildSandboxPlan } from "../src/cli/sandbox/spec.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const fixture = fileURLToPath(new URL("fixtures/openshell.mjs", import.meta.url));
const directories: string[] = [];

let directory: string;
let state: string;
let config: string;
let wrapper: string;

const baseConfig = `apiVersion: cloud-colony/v1
kind: Colonist
metadata:
  id: researcher
  description: Researches things.
model:
  provider: litellm
  id: qwen4-35b-a3b
server:
  port: 8080
`;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "cloud-colony-sandbox-test-"));
  directories.push(directory);
  state = join(directory, "state");
  config = join(directory, "colonist.yaml");
  writeFileSync(config, baseConfig);
  wrapper = join(directory, "openshell");
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, "utf8");
  chmodSync(wrapper, 0o755);
});

afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function environment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    OPENSHELL_BIN: wrapper,
    FAKE_OPENSHELL_STATE: state,
    LITELLM_BASE_URL: "https://litellm.example.test/v1",
    LITELLM_API_KEY: "super-secret-key",
    COLONIST_CONFIG: undefined,
    COLONIST_CONFIG_B64: undefined,
    LENS_OTLP_ENDPOINT: undefined,
    LITELLM_TRACING_KEY: undefined,
    ...overrides,
  };
}

interface Call {
  readonly args: string[];
}

function calls(): Call[] {
  const file = join(state, "calls.jsonl");
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Call);
}

function countCalls(...prefix: string[]): number {
  return calls().filter(({ args }) => prefix.every((value, index) => args[index] === value)).length;
}

function lastCall(...prefix: string[]): Call | undefined {
  return calls()
    .filter(({ args }) => prefix.every((value, index) => args[index] === value))
    .at(-1);
}

function flag(args: readonly string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index + 1];
    if (args[index] === name && value !== undefined) {
      values.push(value);
      index += 1;
    }
  }
  return values;
}

function sandboxState(): Record<string, { annotations?: Record<string, string> }> {
  return JSON.parse(readFileSync(join(state, "state.json"), "utf8")).sandboxes;
}

interface RunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function run(args: string[], env: NodeJS.ProcessEnv = environment()): RunResult {
  const result = spawnSync(process.execPath, ["dist/cli/colonist.js", "sandbox", ...args], {
    cwd: root,
    encoding: "utf8",
    env,
    timeout: 20_000,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function expectSuccess(result: RunResult): string {
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

it("creates one sandbox and converges on a second run", () => {
  const first = expectSuccess(run(["--config", config]));
  assert.match(first, /^Created sandbox: researcher$/mu);
  assert.match(first, /^A2A origin: https:\/\/sandbox\.openshell\.test\/$/mu);

  const create = lastCall("sandbox", "create");
  assert.ok(create, "the first run must create a sandbox");
  const env = flag(create.args, "--env");
  const expectedConfig = readFileSync(config).toString("base64");
  expect(env).toContain(`COLONIST_CONFIG_B64=${expectedConfig}`);
  expect(env).toContain("LITELLM_BASE_URL=https://litellm.example.test/v1");
  assert.ok(!env.some((entry) => entry.startsWith("LITELLM_API_KEY=")));
  expect(flag(create.args, "--provider")).toEqual(["researcher-colony-litellm"]);
  expect(flag(create.args, "--expose")).toEqual(["8080"]);
  expect(flag(create.args, "--restart-policy")).toEqual(["on-failure"]);
  expect(flag(create.args, "--policy")).toHaveLength(1);
  expect(flag(create.args, "--annotation")[0]).toMatch(
    /^cloud-colony\.dev\/config-hash=[a-f0-9]{64}$/u,
  );
  expect(create.args.slice(create.args.indexOf("--") + 1)[0]).toBe("sh");
  assert.ok(!calls().some(({ args }) => args.some((arg) => arg.includes("super-secret-key"))));

  const marker = JSON.parse(readFileSync(join(state, "marker.json"), "utf8"));
  assert.deepEqual(marker, {
    origin: "https://sandbox.openshell.test/",
    marker: "/sandbox/colonist.base-url",
  });

  const second = expectSuccess(run(["--config", config]));
  assert.match(second, /^Ready sandbox: researcher$/mu);
  assert.equal(countCalls("sandbox", "create"), 1);
  assert.equal(countCalls("sandbox", "delete"), 0);
  // An unchanged re-run must not rotate the provider generation under the running process.
  assert.equal(countCalls("provider", "update"), 0);
});

it("reapplies provider credentials and recreates the sandbox with --force", () => {
  expectSuccess(run(["--config", config]));
  expectSuccess(
    run(["--config", config, "--force"], environment({ LITELLM_API_KEY: "rotated-secret" })),
  );
  assert.equal(countCalls("sandbox", "create"), 2);
  assert.equal(countCalls("sandbox", "delete"), 1);
  const update = lastCall("provider", "update");
  assert.ok(update);
  expect(flag(update.args, "--credential")).toEqual(["LITELLM_API_KEY"]);
  assert.ok(calls().every(({ args }) => !args.some((arg) => arg.includes("rotated-secret"))));
});

it("recreates the sandbox when the config changes", () => {
  expectSuccess(run(["--config", config]));
  writeFileSync(config, baseConfig.replace("Researches things.", "Researches other things."));
  expectSuccess(run(["--config", config]));
  assert.equal(countCalls("sandbox", "create"), 2);
  assert.equal(countCalls("sandbox", "delete"), 1);
});

it("uses an explicit base URL and skips the marker process", () => {
  const result = expectSuccess(
    run(["--config", config, "--base-url", "https://researcher.example.test/"]),
  );
  assert.match(result, /^A2A origin: https:\/\/sandbox\.openshell\.test\/$/mu);
  const create = lastCall("sandbox", "create");
  assert.ok(create);
  expect(flag(create.args, "--env")).toContain(
    "COLONIST_BASE_URL=https://researcher.example.test/",
  );
  expect(create.args.slice(create.args.indexOf("--") + 1)).toEqual([
    "/usr/local/bin/node",
    "/app/dist/agents/colonist/index.js",
  ]);
  assert.equal(countCalls("sandbox", "exec"), 0);
});

it("deletes the sandbox when server.baseUrl disagrees with the gateway", () => {
  writeFileSync(
    config,
    baseConfig.replace(
      "server:\n  port: 8080\n",
      "server:\n  port: 8080\n  baseUrl: https://other.example.test/\n",
    ),
  );
  const result = run(["--config", config]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /server\.baseUrl is https:\/\/other\.example\.test\//u);
  assert.match(result.stderr, /but the gateway exposes https:\/\/sandbox\.openshell\.test\//u);
  assert.deepEqual(sandboxState(), {});
});

it("refuses a CLI version other than the pin", () => {
  const result = run(["--config", config], environment({ FAKE_OPENSHELL_VERSION: "0.1.10" }));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /pinned to 0\.1\.12/u);
  assert.equal(countCalls("sandbox", "create"), 0);
});

it("fails before touching the gateway when a required credential is missing", () => {
  const result = run(["--config", config], environment({ LITELLM_API_KEY: undefined }));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /required credential api_key needs one of LITELLM_API_KEY/u);
  assert.equal(countCalls("sandbox", "create"), 0);
});

it("generates a Lens profile and hides the tracing key when tracing is enabled", () => {
  const result = expectSuccess(
    run(
      ["--config", config],
      environment({
        LENS_OTLP_ENDPOINT: "https://lens.example.test/v1/traces",
        LITELLM_TRACING_KEY: "super-secret-tracing-key",
      }),
    ),
  );
  assert.match(result, /^A2A origin:/mu);
  const create = lastCall("sandbox", "create");
  assert.ok(create);
  expect(flag(create.args, "--provider")).toEqual([
    "researcher-colony-litellm",
    "researcher-colony-lens",
  ]);
  const env = flag(create.args, "--env");
  expect(env).toContain("LENS_OTLP_ENDPOINT=https://lens.example.test/v1/traces");
  assert.ok(!env.some((entry) => entry.startsWith("LITELLM_TRACING_KEY=")));
  assert.ok(
    !calls().some(({ args }) => args.some((arg) => arg.includes("super-secret-tracing-key"))),
  );
});

it("requires every enabled runtime secret from the supplied profiles", () => {
  const profile = join(directory, "example.yaml");
  writeFileSync(
    profile,
    `id: example
display_name: Example
category: data
credentials:
  - name: token
    env_vars: [EXAMPLE_API_KEY]
    required: true
    auth_style: bearer
    header_name: authorization
endpoints:
  - host: api.example.test
    port: 443
    protocol: rest
    access: read-only
binaries: [/usr/local/bin/node]
`,
  );
  const result = run(
    ["--config", config, "--profile", profile],
    environment({ EXAMPLE_API_KEY: "example-secret" }),
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No profile supplies LITELLM_API_KEY/u);
  assert.equal(countCalls("sandbox", "create"), 0);
});

it("imports an explicit profile and policy", () => {
  const profile = join(directory, "example.yaml");
  writeFileSync(
    profile,
    `id: example
display_name: Example
category: data
credentials:
  - name: api_key
    env_vars: [LITELLM_API_KEY]
    required: true
    auth_style: bearer
    header_name: authorization
endpoints:
  - host: api.example.test
    port: 443
    protocol: rest
    access: read-only
binaries: [/usr/local/bin/node]
`,
  );
  const policy = join(directory, "policy.yaml");
  writeFileSync(policy, "version: 1\n");
  const result = expectSuccess(run(["--config", config, "--policy", policy, "--profile", profile]));
  assert.match(result, /^Created sandbox: researcher$/mu);
  const create = lastCall("sandbox", "create");
  assert.ok(create);
  expect(flag(create.args, "--policy")).toEqual([policy]);
  expect(flag(create.args, "--provider")).toEqual(["researcher-colony-example"]);
  expect(countCalls("profile", "import")).toBe(1);
});

it("requires a policy for a URL prompt", () => {
  writeFileSync(config, `${baseConfig}prompt:\n  url: https://prompts.example.test/roleplay.md\n`);
  const result = run(["--config", config]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /prompt\.url needs a policy rule/u);
  assert.equal(countCalls("sandbox", "create"), 0);
});

it("refuses to replace a sandbox it does not manage", () => {
  mkdirSync(state, { recursive: true });
  writeFileSync(
    join(state, "state.json"),
    JSON.stringify({
      profiles: {},
      providers: {},
      sandboxes: { researcher: { name: "researcher", phase: "Ready", labels: {} } },
    }),
  );
  const result = run(["--config", config]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /is not managed by cloud-colony/u);
  assert.equal(countCalls("sandbox", "delete"), 0);
});

it("passes explicit non-secret environment into the sandbox", () => {
  writeFileSync(
    config,
    baseConfig.replace("description: Researches things.", "description: ${DESCRIPTION}"),
  );
  const result = expectSuccess(
    run(
      ["--config", config, "--env", "DESCRIPTION"],
      environment({ DESCRIPTION: "A described colonist." }),
    ),
  );
  assert.match(result, /^Created sandbox: researcher$/mu);
  const create = lastCall("sandbox", "create");
  assert.ok(create);
  expect(flag(create.args, "--env")).toContain("DESCRIPTION=A described colonist.");
});

it("rejects --env for a managed sandbox variable", () => {
  const result = run(["--config", config, "--env", "LITELLM_BASE_URL"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /managed by the sandbox setup/u);
  assert.equal(countCalls("sandbox", "create"), 0);
});

it("refuses to pass a provider credential with --env", () => {
  const result = run(["--config", config, "--env", "LITELLM_API_KEY"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /supplied by a provider/u);
  assert.equal(countCalls("sandbox", "create"), 0);
});

it("scopes MCP operations and provider credentials to the gateway", () => {
  const options = { configPath: config, image: "local", profilePaths: [], tempDir: directory };
  const env = {
    LITELLM_BASE_URL: "http://gateway.test/v1",
    LITELLM_API_KEY: "fake-key",
    MCP_SAMPLE_TOKEN: "fake-token",
    MCP_OTHER_TOKEN: "excluded",
  };
  const plan = () => buildSandboxPlan(options, env);
  const profile = () => readFileSync(plan().profiles[0]?.file ?? "", "utf8");
  expect(profile()).not.toContain("/mcp/");
  writeFileSync(config, `${baseConfig}capabilities:\n  mcp:\n    allow: [sample]\n`);
  expect(plan().profiles[0]?.credentialEnv).toEqual(["LITELLM_API_KEY", "MCP_SAMPLE_TOKEN"]);
  expect(profile()).toContain("x-mcp-sample-authorization");
  expect(profile().match(/path: \/mcp\//gu)).toHaveLength(3);
  expect(profile()).not.toMatch(/fake-token|excluded|MCP_OTHER/u);
  expect(() => buildSandboxPlan({ ...options, env: { MCP_OTHER_TOKEN: "secret" } }, env)).toThrow(
    /provider/u,
  );
});
