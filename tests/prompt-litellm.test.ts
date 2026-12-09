import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, expect, it } from "vitest";
import {
  type LiteLlmPromptOptions,
  LiteLlmPromptSource,
} from "../src/runtime/llm/prompt-litellm.js";
import { createPromptSource } from "../src/runtime/llm/prompt-source.js";

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

const servers: { close: () => Promise<void> }[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

async function serve(handler: Handler): Promise<string> {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  servers.push({
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  });
  return `http://127.0.0.1:${address.port}`;
}

function options(baseUrl: string, overrides: Partial<LiteLlmPromptOptions> = {}) {
  return {
    baseUrl: `${baseUrl}/v1`,
    apiKey: "litellm-test-key",
    promptId: "colonist-roleplay",
    version: 3,
    environment: "production",
    maxBytes: 1024,
    timeoutMs: 1_000,
    ...overrides,
  } satisfies LiteLlmPromptOptions;
}

function json(response: ServerResponse, value: unknown, status = 200): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

it("reads a prompt from the proxy root with Bearer auth", async () => {
  const origin = await serve((request, response) => {
    assert.equal(request.method, "GET");
    assert.equal(request.url, "/prompts/colonist-roleplay.v3?environment=production");
    assert.equal(request.headers.authorization, "Bearer litellm-test-key");
    assert.equal(request.headers.accept, "application/json");
    json(response, {
      prompt_spec: { version: 3, environment: "production", litellm_params: { prompt_id: "x" } },
      raw_prompt_template: { content: "You are a careful colonist.", metadata: {} },
    });
  });
  const source = new LiteLlmPromptSource(options(origin));
  expect(await source.load()).toEqual({
    text: "You are a careful colonist.",
    source: "litellm",
    version: 3,
    environment: "production",
  });
});

it("uses the proxy's resolved version and environment in telemetry", async () => {
  const origin = await serve((_request, response) => {
    json(response, {
      prompt_spec: { version: 4, environment: "staging" },
      raw_prompt_template: { content: "prompt" },
    });
  });
  const loaded = await new LiteLlmPromptSource(options(origin)).load();
  expect(loaded.version).toBe(4);
  expect(loaded.environment).toBe("staging");
});

it("falls back to prompt_spec litellm_params prompt_data", async () => {
  for (const [promptData, expected] of [
    [{ content: "flat content", metadata: {} }, "flat content"],
    [{ "colonist-roleplay": { content: "keyed content", metadata: {} } }, "keyed content"],
  ] as const) {
    const origin = await serve((_request, response) => {
      json(response, {
        prompt_spec: { version: 2, litellm_params: { prompt_data: promptData } },
        raw_prompt_template: null,
      });
    });
    const loaded = await new LiteLlmPromptSource(
      options(origin, { version: undefined, environment: undefined }),
    ).load();
    expect(loaded.text).toBe(expected);
    expect(loaded.version).toBe(2);
  }
});

it("fetches the latest prompt when no version or environment is configured", async () => {
  const origin = await serve((request, response) => {
    assert.equal(request.url, "/prompts/colonist-roleplay");
    json(response, { raw_prompt_template: { content: "latest" } });
  });
  const loaded = await new LiteLlmPromptSource(
    options(origin, { version: undefined, environment: undefined }),
  ).load();
  expect(loaded).toEqual({ text: "latest", source: "litellm" });
});

it.each([401, 403, 404])("reports HTTP %i with one line", async (status) => {
  const origin = await serve((_request, response) => {
    json(response, { detail: "denied" }, status);
  });
  const source = new LiteLlmPromptSource(options(origin));
  await expect(source.load()).rejects.toThrow(
    `prompt.litellm colonist-roleplay.v3 (production): answered with HTTP ${status}.`,
  );
});

it("times out with one line", async () => {
  const origin = await serve(() => undefined);
  const source = new LiteLlmPromptSource(options(origin, { timeoutMs: 20 }));
  await expect(source.load()).rejects.toThrow(
    `prompt.litellm colonist-roleplay.v3 (production): timed out after 20 ms.`,
  );
});

it("rejects a response over maxBytes", async () => {
  const origin = await serve((_request, response) => {
    response.end("x".repeat(32));
  });
  const source = new LiteLlmPromptSource(options(origin, { maxBytes: 8 }));
  await expect(source.load()).rejects.toThrow(
    `prompt.litellm colonist-roleplay.v3 (production): response exceeds prompt.maxBytes (8 bytes).`,
  );
});

it("rejects invalid JSON and a missing prompt body", async () => {
  for (const [body, message] of [
    ["not json", "returned invalid JSON."],
    ["[]", "did not return a LiteLLM prompt object."],
    ['{"prompt_spec":{"version":1}}', "returned no prompt content."],
  ] as const) {
    const origin = await serve((_request, response) => {
      response.end(body);
    });
    const source = new LiteLlmPromptSource(options(origin));
    await expect(source.load()).rejects.toThrow(
      `prompt.litellm colonist-roleplay.v3 (production): ${message}`,
    );
  }
});

it("needs the existing LiteLLM environment to build the source", () => {
  const prompt = {
    litellm: { promptId: "roleplay" },
    format: "text" as const,
    timeoutMs: 1_000,
    maxBytes: 100,
    refreshSeconds: 0,
  };
  expect(() =>
    createPromptSource({ configFile: "/etc/colonist/colonist.yaml", prompt, env: {} }),
  ).toThrow("prompt.litellm needs LITELLM_BASE_URL and LITELLM_API_KEY to reach the gateway.");
  const source = createPromptSource({
    configFile: "/etc/colonist/colonist.yaml",
    prompt,
    env: {
      LITELLM_BASE_URL: "http://litellm.litellm.svc.cluster.local:4000/v1",
      LITELLM_API_KEY: "key",
    },
  });
  expect(source).toBeInstanceOf(LiteLlmPromptSource);
  expect(source.label).toBe("roleplay");
});
