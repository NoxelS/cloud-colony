import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { expect, it } from "vitest";
import { parseConfig } from "../src/runtime/config/load.js";
import { createLiteLlmModel } from "../src/runtime/llm/model.js";
import { resolveModelSettings } from "../src/runtime/llm/model-settings.js";

const base = `apiVersion: cloud-colony/v1
kind: Colonist
metadata:
  id: limits-test
  description: A limits test colonist.
model:
  provider: litellm
  id: qwen-small
  name: Qwen Small
`;

function load(modelBlock: string) {
  const source = `${base}${modelBlock}server:\n  port: 8080\n`;
  return parseConfig("colonist.yaml", source);
}

async function modelInfoServer(
  handler: Parameters<typeof createServer>[1],
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server: Server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected a TCP listener");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: async () => {
      server.closeAllConnections();
      const { promise, resolve } = Promise.withResolvers<void>();
      server.close(() => resolve());
      await promise;
    },
  };
}

const autoLimits = `  contextWindow: auto
  maxTokens: auto
  reasoning: auto
`;

it("resolves auto limits from the proxy model info", async () => {
  const seen: { url?: string | undefined; authorization?: string | undefined } = {};
  const server = await modelInfoServer((request, response) => {
    seen.url = request.url;
    seen.authorization = request.headers.authorization;
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify({
        data: [
          { model_name: "another-model", model_info: { max_input_tokens: 1 } },
          {
            model_name: "qwen-small",
            model_info: {
              max_input_tokens: 65_536,
              max_output_tokens: 2_048,
              supports_reasoning: true,
            },
          },
        ],
      }),
    );
  });
  try {
    const { model, runtime } = load(autoLimits);
    const settings = await resolveModelSettings(model, runtime, {
      LITELLM_BASE_URL: server.baseUrl,
      LITELLM_API_KEY: "test-key",
    });
    expect(seen.url).toBe("/model/info");
    expect(seen.authorization).toBe("Bearer test-key");
    expect(settings).toMatchObject({
      contextWindow: 65_536,
      maxTokens: 2_048,
      reasoning: true,
      thinkingLevel: "medium",
    });
    expect(settings.warning).toBeUndefined();
    const built = createLiteLlmModel(
      server.baseUrl,
      "test-key",
      "qwen-small",
      "Qwen Small",
      settings,
    );
    expect(built.model).toMatchObject({
      contextWindow: 65_536,
      maxTokens: 2_048,
      reasoning: true,
      compat: { maxTokensField: "max_tokens" },
    });
  } finally {
    await server.close();
  }
});

it("fails when the proxy does not list the configured model", async () => {
  const server = await modelInfoServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ data: [{ model_name: "another-model" }] }));
  });
  try {
    const { model, runtime } = load(autoLimits);
    await expect(
      resolveModelSettings(model, runtime, {
        LITELLM_BASE_URL: server.baseUrl,
        LITELLM_API_KEY: "test-key",
      }),
    ).rejects.toThrow('model limits: LiteLLM did not list model "qwen-small".');
  } finally {
    await server.close();
  }
});

it("fails with the status when the model info request is rejected", async () => {
  const server = await modelInfoServer((_request, response) => {
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: { message: "internal detail" } }));
  });
  try {
    const { model, runtime } = load(autoLimits);
    const message = await resolveModelSettings(model, runtime, {
      LITELLM_BASE_URL: server.baseUrl,
      LITELLM_API_KEY: "test-key",
    }).catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
    expect(message).toBe(
      `model limits: LiteLLM answered GET ${server.baseUrl.replace("/v1", "/model/info")} with HTTP 500.`,
    );
  } finally {
    await server.close();
  }
});

it("turns thinking off with a warning when only the reasoning flag is auto", async () => {
  const { model, runtime } = load(
    "  contextWindow: 131072\n  maxTokens: 16384\n  reasoning: auto\n",
  );
  const settings = await resolveModelSettings(model, runtime, {
    LITELLM_BASE_URL: "http://127.0.0.1:1/v1",
    LITELLM_API_KEY: "test-key",
  });
  expect(settings.reasoning).toBe(false);
  expect(settings.warning).toMatch(/^model\.reasoning: auto fell back to off: /u);
});

it("maps thinking budgets into per-level sampling parameters", () => {
  const { model, runtime } = load(`  reasoning: false
  maxTokens: 8192
  thinkingBudgets:
    medium: 4096
  compat:
    thinkingTokenBudgetField: thinking_budget
`);
  return resolveModelSettings(model, runtime, {}).then((settings) => {
    expect(settings.samplingParamsByThinkingLevel).toEqual({ medium: { thinking_budget: 4096 } });
  });
});

it("lets an explicit per-level sampling parameter override a thinking budget", async () => {
  const { model, runtime } = load(`  reasoning: false
  maxTokens: 8192
  thinkingBudgets:
    medium: 4096
  compat:
    thinkingTokenBudgetField: thinking_budget
  samplingParamsByThinkingLevel:
    medium:
      thinking_budget: 3000
      top_p: 0.9
`);
  const settings = await resolveModelSettings(model, runtime, {});
  expect(settings.samplingParamsByThinkingLevel).toEqual({
    medium: { thinking_budget: 3000, top_p: 0.9 },
  });
});
