import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { assertSecretsSet, compose } from "../../src/runtime/capabilities/compose.js";
import {
  capabilityEntry,
  capabilityIds,
  describeCapabilityIds,
} from "../../src/runtime/capabilities/contract.js";
import {
  type ColonistConfig,
  parseConfig,
  parseConfigDetail,
} from "../../src/runtime/config/load.js";

// The test file sits in tests/contract/, so the repository root is three levels up.
const root = fileURLToPath(new URL("../../", import.meta.url));
const tsx = fileURLToPath(import.meta.resolve("tsx/cli"));
const base = `apiVersion: cloud-colony/v1
kind: Colonist
metadata:
  id: contract-test
  description: A contract-test colonist.
model:
  provider: litellm
  id: qwen4-35b-a3b
  name: Qwen 4 35B A3B
server:
  port: 8080
`;

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "cloud-colony-contract-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

function write(name: string, source: string): string {
  const file = join(directory, name);
  writeFileSync(file, source);
  return file;
}

function parse(source: string): ColonistConfig {
  return parseConfig(write("colonist.yaml", source), source);
}

function runCli(
  args: string[],
  environment: NodeJS.ProcessEnv = {},
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [tsx, join(root, "src/cli/colonist.ts"), ...args], {
    cwd: root,
    encoding: "utf8",
    // An exported override would change the advertised origin these cases assert.
    env: { ...process.env, NODE_NO_WARNINGS: "1", COLONIST_BASE_URL: undefined, ...environment },
    timeout: 30_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

it("composes nothing when no capability is enabled", () => {
  const config = parse(base);
  expect(config.capabilities).toBeUndefined();
  expect(compose(config.capabilities, { env: {}, config })).toEqual({
    enabled: [],
    cardContributions: [],
    requiredSecrets: [],
    requiredEgress: [],
  });
});

it("fails closed for every id this image declares without a factory", () => {
  for (const id of capabilityIds.filter((id) => !capabilityEntry(id).factory)) {
    const config = parse(`${base}capabilities:\n  ${id}: {}\n`);
    expect(() => compose(config.capabilities, { env: {}, config })).toThrow(
      new RegExp(`capability '${id}' is not implemented in this image\\.`),
    );
  }
});

it("composes peers without reaching the network", () => {
  // compose() also serves `config explain`, so enabling peers must not fetch anything.
  const config = parse(`${base}capabilities:\n  peers:\n    allow: [hello-world]\n`);
  const env = { LITELLM_BASE_URL: "http://litellm.example.test:4000/v1", LITELLM_API_KEY: "key" };
  const composition = compose(config.capabilities, { env, config });
  expect(composition.requiredSecrets).toEqual(["LITELLM_API_KEY"]);
  // The LiteLLM gateway is baseline egress, so the default peer path adds no destination.
  expect(composition.requiredEgress).toEqual([]);
  // Peers add a model tool, not a card contribution.
  expect(composition.cardContributions).toEqual([]);
  expect(composition.enabled.map(({ id }) => id)).toEqual(["peers"]);
});

it("names the gateway egress a peers override adds", () => {
  const config = parse(
    `${base}capabilities:\n  peers:\n    allow: [hello-world]\n    gatewayBaseUrl: http://gateway.example.test:4000/\n`,
  );
  const env = { LITELLM_BASE_URL: "http://litellm.example.test:4000/v1", LITELLM_API_KEY: "key" };
  expect(compose(config.capabilities, { env, config }).requiredEgress).toEqual([
    { host: "gateway.example.test", port: 4000 },
  ]);
});

it("names the LiteLLM secret peers require before it composes", () => {
  const config = parse(`${base}capabilities:\n  peers:\n    allow: [hello-world]\n`);
  expect(() => compose(config.capabilities, { env: {}, config })).toThrow(
    /capability 'peers' requires 'LITELLM_API_KEY'\./u,
  );
});

it("names a declared secret that is not set", () => {
  // Driven with a test-only declaration: no shipped capability declares a secret it cannot use.
  const declared = { secrets: ["COLONY_TEST_SECRET"] } as const;
  expect(() => assertSecretsSet("tools", declared, {})).toThrow(
    /capability 'tools' requires 'COLONY_TEST_SECRET'\. Set them in the process environment/u,
  );
  expect(() => assertSecretsSet("tools", declared, { COLONY_TEST_SECRET: "set" })).not.toThrow();
  expect(() => assertSecretsSet("tools", declared, { COLONY_TEST_SECRET: "  " })).toThrow(
    /'COLONY_TEST_SECRET'/u,
  );
});

it("rejects an unknown capability id at parse time", () => {
  const source = `${base}capabilities:\n  bogus: {}\n`;
  expect(() => parse(source)).toThrow(
    new RegExp(
      `unknown capability 'bogus'\\. Valid capabilities are ${describeCapabilityIds()}\\.`,
    ),
  );
});

it("validates a capability block against its own schema", () => {
  const source = `${base}capabilities:\n  mcp:\n    endpoint: http://mcp.example.test\n`;
  expect(() => parse(source)).toThrow(/capabilities\.mcp: Unrecognized key: "endpoint"/u);
});

it("requires peers to name a peer before the config is valid", () => {
  expect(() => parse(`${base}capabilities:\n  peers: {}\n`)).toThrow(
    /capabilities\.peers\.allow: must be "\*" or a non-empty, duplicate-free list of peer names/u,
  );
  expect(() => parse(`${base}capabilities:\n  peers:\n    allow: []\n`)).toThrow(
    /capabilities\.peers\.allow: must name at least one peer\./u,
  );
  const named = parse(`${base}capabilities:\n  peers:\n    allow: [researcher]\n`);
  expect(named.capabilities?.peers).toEqual({
    allow: ["researcher"],
    discovery: { litellm: true, endpoints: [] },
    discoveryTimeoutMs: 5_000,
    requestTimeoutMs: 600_000,
  });
  const wildcard = parse(`${base}capabilities:\n  peers:\n    allow: "*"\n`);
  expect(wildcard.capabilities?.peers).toMatchObject({ allow: "*" });
});

it("rejects a peer name that is not a path segment", () => {
  expect(() => parse(`${base}capabilities:\n  peers:\n    allow: [Hello World]\n`)).toThrow(
    /capabilities\.peers\.allow\.0: must contain only lowercase letters, digits, and hyphens/u,
  );
});

it("requires peers gatewayBaseUrl to be an origin", () => {
  expect(() =>
    parse(
      `${base}capabilities:\n  peers:\n    allow: [hello-world]\n    gatewayBaseUrl: http://gw.test/v1\n`,
    ),
  ).toThrow(/capabilities\.peers\.gatewayBaseUrl: must be an HTTP or HTTPS origin/u);
});

it("explains the egress and bearer variable name a direct peer adds", () => {
  const source = `${base}capabilities:
  peers:
    allow: "*"
    discovery:
      litellm: false
      endpoints:
        - name: metrics
          url: http://metrics.test:8080/
          auth:
            bearerEnv: METRICS_TOKEN
`;
  const secret = "metrics-secret-do-not-print";
  const result = runCli(["config", "explain", write("peers.yaml", source)], {
    LITELLM_BASE_URL: "http://gateway.test:4000/v1",
    LITELLM_API_KEY: "key",
    METRICS_TOKEN: secret,
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Required egress: metrics.test:8080");
  expect(result.stdout).toContain('"bearerEnv": "METRICS_TOKEN"');
  expect(result.stdout).not.toContain(secret);
});

it("rejects an invalid COLONIST_BASE_URL wherever the config is read", () => {
  const file = write("colonist.yaml", base);
  const source = readFileSync(file, "utf8");
  for (const read of [
    () => parseConfig(file, source, { COLONIST_BASE_URL: "not-an-origin" }),
    () => parseConfigDetail(file, source, { COLONIST_BASE_URL: "not-an-origin" }).config,
  ]) {
    expect(read).toThrow(/server\.baseUrl: must be an HTTP or HTTPS origin/u);
  }
});

it("explains the reference config without capabilities or egress", () => {
  const result = runCli(["config", "explain", join(root, "configs/colonist.yaml")]);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Capabilities: none (text generation only).");
  expect(result.stdout).toContain("Required secrets: none.");
  expect(result.stdout).toContain("Required egress: none beyond LiteLLM.");
});

it("never prints a value the config took from the environment", () => {
  const secret = "sk-do-not-print-me";
  // Built from parts so this file does not carry a literal `${VAR}` the linter reads as a template.
  const reference = ["name: ", "${", "COLONY_TEST_SECRET", "}"].join("");
  const source = base.replace("name: Qwen 4 35B A3B", reference);
  const result = runCli(["config", "explain", write("secret.yaml", source)], {
    COLONY_TEST_SECRET: secret,
  });
  expect(result.status).toBe(0);
  expect(result.stdout).not.toContain(secret);
  expect(result.stdout).toContain('"name": "***"');
  // The description and the port are not interpolated, so they stay legible.
  expect(result.stdout).toContain("A contract-test colonist.");
  expect(result.stdout).toContain('"port": 8080');
});

it("reports one actionable line and exits non-zero on an invalid config", () => {
  const source = base.replace("kind: Colonist", "kind: NotAColonist");
  const result = runCli(["config", "explain", write("invalid.yaml", source)]);
  expect(result.status).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("kind:");
  expect(result.stderr.trim().split("\n")).toHaveLength(1);
});

it("fails closed when explain meets an unimplemented capability", () => {
  const result = runCli([
    "config",
    "explain",
    write("memory.yaml", `${base}capabilities:\n  memory: {}\n`),
  ]);
  expect(result.status).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("capability 'memory' is not implemented in this image.");
});

it("enables only configured pi tools", () => {
  const config = parse(`${base}capabilities:\n  tools:\n    allow: [read, bash]\n`);
  const composition = compose(config.capabilities, { env: {}, config });
  expect(composition.enabled[0]?.capability).toMatchObject({
    id: "tools",
    allow: ["read", "bash"],
  });
});

it("rejects unknown and duplicate tools", () => {
  expect(() => parse(`${base}capabilities:\n  tools:\n    allow: [read, unknown]\n`)).toThrow();
  expect(() => parse(`${base}capabilities:\n  tools:\n    allow: [read, read]\n`)).toThrow();
});

it.each(["{}", "{allow: []}", '{allow: "*"}', "{allow: [github, cloudflare]}"])(
  "composes MCP offline with %s",
  (block) => {
    const config = parse(`${base}capabilities:\n  mcp: ${block}\n`);
    expect(compose(config.capabilities, { env: {}, config }).enabled.map((x) => x.id)).toEqual([
      "mcp",
    ]);
  },
);
it.each(["[github, github]", '["*", github]', "[../bad]", "[a-b]", "github", '[""]'])(
  "rejects MCP selection %s",
  (allow) => {
    expect(() => parse(`${base}capabilities:\n  mcp:\n    allow: ${allow}\n`)).toThrow(
      /capabilities.mcp/u,
    );
  },
);
