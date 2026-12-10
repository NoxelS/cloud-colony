import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { z } from "zod";
import { buildAgentCard } from "../../src/runtime/a2a/card.js";
import { createTextMessageHandler } from "../../src/runtime/a2a/executor.js";
import { startA2aServer } from "../../src/runtime/a2a/server.js";
import { compose } from "../../src/runtime/capabilities/compose.js";
import type { CapabilityEntry, CapabilityId } from "../../src/runtime/capabilities/contract.js";
import { loadConfig, parseConfig } from "../../src/runtime/config/load.js";

// The test file sits in tests/contract/, so the repository root is three levels up.
const root = fileURLToPath(new URL("../../", import.meta.url));
const goldenPath = fileURLToPath(new URL("card.golden.json", import.meta.url));
const contributedGoldenPath = fileURLToPath(
  new URL("card.contributed.golden.json", import.meta.url),
);
const config = loadConfig(join(root, "configs/colonist.yaml"));
const composition = compose(config.capabilities, { env: {}, config });
// A fixed advertised origin keeps the served card, including the server's interface entry,
// deterministic across runs.
const advertisedBaseUrl = "http://colonist.example.test:8080/";
const golden = readFileSync(goldenPath, "utf8");
const contributedGolden = readFileSync(contributedGoldenPath, "utf8");

// The test-only capability id. It is invisible to the config schema, so no shipped config can
// enable it; it exists so the composition path runs with a contribution of the test's own.
// shortcut: the cast declares that this test owns the id; CapabilityId is a closed union.
const testCapabilityId = "test-contributor" as CapabilityId;

const testSkill = {
  id: "test-only-skill",
  name: "Test-only skill",
  description: "A skill contributed by a test-only capability.",
  tags: [],
  examples: [],
  inputModes: ["text/plain"],
  outputModes: ["text/plain"],
  securityRequirements: [],
};

function testCapabilityEntry(
  contributes: NonNullable<CapabilityEntry["manifest"]["contributes"]>,
): CapabilityEntry {
  return {
    manifest: {
      id: testCapabilityId,
      description: "Test-only capability contributing to the card.",
      configSchema: z.object({}).strict(),
      contributes,
    },
    factory: () => ({ id: testCapabilityId }),
  };
}

const skillEntry = testCapabilityEntry({ skills: [testSkill] });

it("serves the committed golden card for the reference config, byte-stable across fetches", async () => {
  const server = await startA2aServer(
    () => buildAgentCard({ config, composition }),
    (card) =>
      createTextMessageHandler(card, async () => {
        throw new Error("The card test never sends a message.");
      }),
    { port: 0, baseUrl: advertisedBaseUrl, shutdownTimeoutMs: 35_000 },
  );
  try {
    const url = `http://127.0.0.1:${server.port}/.well-known/agent-card.json`;
    const first = await fetch(url);
    const second = await fetch(url);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const [firstBody, secondBody] = await Promise.all([first.text(), second.text()]);
    // The served card is byte-stable across runs: every value is fixed at boot and every key is
    // written in one order, so two fetches agree and match the committed golden file.
    expect(firstBody).toBe(secondBody);
    expect(firstBody).toBe(golden);
  } finally {
    await server.close();
  }
});

it("serves the contributed card through the real composition path", async () => {
  // Compose the test capability through the real path and serve the result: a change in compose
  // ordering or contribution handling changes these bytes and fails the test.
  const contributed = compose(
    config.capabilities,
    { env: {}, config },
    new Map([[testCapabilityId, skillEntry]]),
  );
  const server = await startA2aServer(
    () => buildAgentCard({ config, composition: contributed }),
    (card) =>
      createTextMessageHandler(card, async () => {
        throw new Error("The card test never sends a message.");
      }),
    { port: 0, baseUrl: advertisedBaseUrl, shutdownTimeoutMs: 35_000 },
  );
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/.well-known/agent-card.json`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(contributedGolden);
  } finally {
    await server.close();
  }
});

it("rejects a contributed capability flag the runtime does not implement", () => {
  const entry = testCapabilityEntry({ capabilities: { streaming: true } });
  const contributed = compose(
    config.capabilities,
    { env: {}, config },
    new Map([[testCapabilityId, entry]]),
  );
  expect(() => buildAgentCard({ config, composition: contributed })).toThrow(
    /capability 'test-contributor' contributes streaming, which this runtime does not implement/u,
  );
});

it("rejects a contributed skill id that collides with the base skill", () => {
  const entry = testCapabilityEntry({ skills: [{ ...testSkill, id: config.metadata.id }] });
  const contributed = compose(
    config.capabilities,
    { env: {}, config },
    new Map([[testCapabilityId, entry]]),
  );
  expect(() => buildAgentCard({ config, composition: contributed })).toThrow(
    /collides with the base skill id 'colonist'/u,
  );
});

it("serves the version the config overrides", () => {
  // Parse a real config with a version override, so the test proves the schema accepts
  // `metadata.version` end to end, not just that buildAgentCard reads the field.
  const source = `apiVersion: cloud-colony/v1
kind: Colonist
metadata:
  id: version-test
  description: A version-override test.
  version: 9.9.9
model:
  provider: litellm
  id: qwen4-35b-a3b
  name: Qwen 4 35B A3B
server:
  port: 8080
`;
  const overridden = parseConfig("colonist.yaml", source);
  const overriddenComposition = compose(overridden.capabilities, { env: {}, config: overridden });
  expect(buildAgentCard({ config: overridden, composition: overriddenComposition }).version).toBe(
    "9.9.9",
  );
});
