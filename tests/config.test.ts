import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { parseConfig, resolveConfigPath } from "../src/runtime/config/load.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "cloud-colony-config-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const valid = `apiVersion: cloud-colony/v1
kind: Colonist
metadata:
  id: my-colonist
  description: A test colonist.
model:
  provider: litellm
  name: Qwen 3.8 27B
server:
  port: 8080
`;

function write(name: string, source: string): string {
  const path = join(directory, name);
  writeFileSync(path, source);
  return path;
}

it("parses a valid config", () => {
  const file = write("colonist.yaml", valid);
  const config = parseConfig(file, valid);
  expect(config.metadata.id).toBe("my-colonist");
  expect(config.server.port).toBe(8080);
});

it("rejects an unknown top-level key", () => {
  const source = `${valid}unexpected: true\n`;
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(/Unrecognized key: "unexpected"/u);
});

it("rejects a missing metadata.id", () => {
  const source = valid.replace("  id: my-colonist\n", "");
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(/metadata\.id/u);
});

it("rejects a bad server.port", () => {
  const source = valid.replace("port: 8080", "port: abc");
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(/server\.port/u);
});

it("rejects an out-of-range server.port", () => {
  const source = valid.replace("port: 8080", "port: 70000");
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(/server\.port/u);
});

it("interpolates environment variables", () => {
  process.env.COLONY_TEST_URL = "https://colonist.example.test";
  const source = valid.replace("port: 8080", "port: 8080\n  baseUrl: ${COLONY_TEST_URL}");
  const file = write("colonist.yaml", source);
  try {
    const config = parseConfig(file, source);
    expect(config.server.baseUrl).toBe("https://colonist.example.test");
  } finally {
    delete process.env.COLONY_TEST_URL;
  }
});

it("names the unset environment variable", () => {
  const source = valid.replace("port: 8080", "port: ${COLONY_MISSING}");
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(/COLONY_MISSING/u);
});

it("resolves the config path from --config or COLONIST_CONFIG", () => {
  expect(resolveConfigPath(["--config", "configs/colonist.yaml"], {})).toBe(
    "configs/colonist.yaml",
  );
  expect(resolveConfigPath([], { COLONIST_CONFIG: "from-env.yaml" })).toBe("from-env.yaml");
  expect(resolveConfigPath([], {})).toBeUndefined();
});
