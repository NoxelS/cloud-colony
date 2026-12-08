import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { compose } from "../../src/runtime/capabilities/compose.js";
import {
  capabilityIds,
  capabilityManifest,
  describeCapabilityIds,
} from "../../src/runtime/capabilities/contract.js";
import { type ColonistConfig, parseConfig } from "../../src/runtime/config/load.js";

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
  name: Qwen 3.8 27B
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

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [tsx, join(root, "src/cli/colonist.ts"), ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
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
  for (const id of capabilityIds) {
    const config = parse(`${base}capabilities:\n  ${id}: {}\n`);
    // Satisfy each declared secret so the loop proves the fail-closed check, not the secret one.
    const env = Object.fromEntries(
      (capabilityManifest(id).secrets ?? []).map((name) => [name, "set"]),
    );
    expect(() => compose(config.capabilities, { env, config })).toThrow(
      new RegExp(`capability '${id}' is not implemented in this image\\.`),
    );
  }
});

it("names the missing secret of an enabled capability", () => {
  // `tools` declares TOOLS_API_KEY, so boot validation reports the credential before the runtime
  // could fail on the first tool call.
  const config = parse(`${base}capabilities:\n  tools: {}\n`);
  expect(() => compose(config.capabilities, { env: {}, config })).toThrow(
    /capability 'tools' requires 'TOOLS_API_KEY'\./u,
  );
});

it("reports the unimplemented capability once its secret is set", () => {
  const config = parse(`${base}capabilities:\n  tools: {}\n`);
  expect(() => compose(config.capabilities, { env: { TOOLS_API_KEY: "set" }, config })).toThrow(
    /capability 'tools' is not implemented in this image\./u,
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

it("explains the reference config without capabilities or egress", () => {
  const result = runCli(["config", "explain", join(root, "configs/colonist.yaml")]);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Capabilities: none (text generation only).");
  expect(result.stdout).toContain("Required secrets: none.");
  expect(result.stdout).toContain("Required egress: none beyond LiteLLM.");
});

it("fails closed when explain meets an unimplemented capability", () => {
  const result = runCli([
    "config",
    "explain",
    write("mcp.yaml", `${base}capabilities:\n  mcp: {}\n`),
  ]);
  expect(result.status).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("capability 'mcp' is not implemented in this image.");
});
