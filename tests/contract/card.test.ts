import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { buildAgentCard } from "../../src/runtime/a2a/card.js";
import { createTextMessageHandler } from "../../src/runtime/a2a/executor.js";
import { startA2aServer } from "../../src/runtime/a2a/server.js";
import { type Composition, compose } from "../../src/runtime/capabilities/compose.js";
import { loadConfig, parseConfig } from "../../src/runtime/config/load.js";

// The test file sits in tests/contract/, so the repository root is three levels up.
const root = fileURLToPath(new URL("../../", import.meta.url));
const goldenPath = fileURLToPath(new URL("card.golden.json", import.meta.url));
const config = loadConfig(join(root, "configs/colonist.yaml"));
const composition = compose(config.capabilities, { env: {}, config });
// A fixed advertised origin keeps the served card, including the server's interface entry,
// deterministic across runs.
const advertisedBaseUrl = "http://colonist.example.test:8080/";
const golden = readFileSync(goldenPath, "utf8");

it("serves the committed golden card for the reference config, byte-stable across fetches", async () => {
  const server = await startA2aServer(
    () => buildAgentCard({ config, composition }),
    (card) =>
      createTextMessageHandler(card, async () => {
        throw new Error("The card test never sends a message.");
      }),
    { port: 0, baseUrl: advertisedBaseUrl },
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

it("changes the card when a capability contributes, with no code change", () => {
  // A test-only contribution through the composition path: no production capability entry.
  const contributes = {
    skills: [
      {
        id: "test-only-skill",
        name: "Test-only skill",
        description: "A skill contributed by a test-only capability.",
        tags: [],
        examples: [],
        inputModes: ["text/plain"],
        outputModes: ["text/plain"],
        securityRequirements: [],
      },
    ],
    capabilities: { streaming: true },
  };
  const contributed: Composition = {
    enabled: [],
    cardContributions: [contributes],
    requiredSecrets: [],
    requiredEgress: [],
  };
  const card = buildAgentCard({ config, composition: contributed });
  expect(card.capabilities?.streaming).toBe(true);
  expect(card.skills.map(({ id }) => id)).toEqual(["colonist", "test-only-skill"]);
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
  name: Qwen 3.8 27B
server:
  port: 8080
`;
  const overridden = parseConfig("colonist.yaml", source);
  const overriddenComposition = compose(overridden.capabilities, { env: {}, config: overridden });
  expect(buildAgentCard({ config: overridden, composition: overriddenComposition }).version).toBe(
    "9.9.9",
  );
});
