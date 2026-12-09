import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, expect, it } from "vitest";
import {
  type PromptHttpConfig,
  promptAuthHeaders,
  promptEgress,
  promptUrlLabel,
  TextPromptSource,
} from "../src/runtime/llm/prompt-http.js";
import { LangfusePromptSource } from "../src/runtime/llm/prompt-langfuse.js";
import { createPromptSource, PromptStore } from "../src/runtime/llm/prompt-source.js";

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

function config(url: string, overrides: Partial<PromptHttpConfig> = {}): PromptHttpConfig {
  return {
    url,
    headers: {},
    maxBytes: 1024,
    timeoutMs: 1_000,
    ...overrides,
  };
}

it("reads a plain-text body and normalizes it", async () => {
  const origin = await serve((request, response) => {
    expect(request.headers.authorization).toBeUndefined();
    expect(request.headers["x-prompt-test"]).toBe("yes");
    response.writeHead(200, { "content-type": "text/plain" });
    response.end(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("a\r\nb\rc")]));
  });
  const source = new TextPromptSource(
    config(`${origin}/roleplay.md`, { headers: { "X-Prompt-Test": "yes" } }),
  );
  expect(await source.load()).toEqual({ text: "a\nb\nc", source: "url" });
});

it("folds basic auth into an Authorization header", async () => {
  const origin = await serve((request, response) => {
    expect(request.headers.authorization).toBe(
      `Basic ${Buffer.from("pk-test:sk-test").toString("base64")}`,
    );
    response.end("roleplay");
  });
  const source = new TextPromptSource(
    config(`${origin}/prompt`, {
      headers: promptAuthHeaders({ basicAuth: { username: "pk-test", password: "sk-test" } }),
    }),
  );
  expect((await source.load()).text).toBe("roleplay");
});

it("times out with one line", async () => {
  const origin = await serve(() => {
    // Never answer: the request's own deadline must end the load.
  });
  const source = new TextPromptSource(config(`${origin}/slow.md`, { timeoutMs: 20 }));
  await expect(source.load()).rejects.toThrow(
    `prompt.url ${origin}/slow.md: timed out after 20 ms.`,
  );
});

it("rejects a response over maxBytes", async () => {
  const origin = await serve((_request, response) => {
    response.end("abcd");
  });
  const source = new TextPromptSource(config(`${origin}/large.md`, { maxBytes: 3 }));
  await expect(source.load()).rejects.toThrow(
    `prompt.url ${origin}/large.md: response exceeds prompt.maxBytes (3 bytes).`,
  );
});

it("rejects a chunked response over maxBytes", async () => {
  const origin = await serve((_request, response) => {
    response.write("abc");
    response.write("de");
    response.end();
  });
  const source = new TextPromptSource(config(`${origin}/large.md`, { maxBytes: 3 }));
  await expect(source.load()).rejects.toThrow(
    `prompt.url ${origin}/large.md: response exceeds prompt.maxBytes (3 bytes).`,
  );
});

it("refuses redirects instead of following them", async () => {
  const origin = await serve((_request, response) => {
    response.writeHead(302, { location: "https://elsewhere.example.test/prompt.md" });
    response.end();
  });
  const source = new TextPromptSource(config(`${origin}/redirect.md`));
  await expect(source.load()).rejects.toThrow(
    `prompt.url ${origin}/redirect.md: answered with HTTP 302; redirects are not followed.`,
  );
});

it("reports a non-2xx response without the body", async () => {
  const origin = await serve((_request, response) => {
    response.writeHead(404, { "content-type": "text/plain" });
    response.end("prompt not found");
  });
  const source = new TextPromptSource(config(`${origin}/missing.md`));
  await expect(source.load()).rejects.toThrow(
    `prompt.url ${origin}/missing.md: answered with HTTP 404.`,
  );
});

it("rejects a non-UTF-8 response", async () => {
  const origin = await serve((_request, response) => {
    response.end(Buffer.from([0xff]));
  });
  const source = new TextPromptSource(config(`${origin}/binary.md`));
  await expect(source.load()).rejects.toThrow(
    `prompt.url ${origin}/binary.md: is not valid UTF-8.`,
  );
});

it("reports an unreachable prompt host without leaking headers", async () => {
  const origin = await serve(() => undefined);
  const closed = origin.replace(/:(\d+)$/u, ":1");
  const source = new TextPromptSource(
    config(`${closed}/prompt`, { headers: { Authorization: "Bearer do-not-print" } }),
  );
  await expect(source.load()).rejects.toThrow(`prompt.url ${closed}/prompt: could not be reached.`);
});

it("computes the log label and egress from a URL", () => {
  expect(promptUrlLabel("https://cloud.langfuse.com/api/public/v2/prompts/roleplay?label=x")).toBe(
    "https://cloud.langfuse.com/api/public/v2/prompts/roleplay",
  );
  expect(promptEgress("https://cloud.langfuse.com/api/public/v2/prompts/roleplay")).toEqual({
    host: "cloud.langfuse.com",
    port: 443,
  });
  expect(
    promptEgress("http://langfuse.lens.svc.cluster.local:3000/api/public/v2/prompts/x"),
  ).toEqual({ host: "langfuse.lens.svc.cluster.local", port: 3000 });
});

it("parses a Langfuse text prompt and its version", async () => {
  const origin = await serve((request, response) => {
    expect(request.url).toBe("/api/public/v2/prompts/roleplay?label=production");
    expect(request.headers.authorization).toBe(
      `Basic ${Buffer.from("pk-test:sk-test").toString("base64")}`,
    );
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({ name: "roleplay", version: 7, type: "text", prompt: "You are careful." }),
    );
  });
  const source = new LangfusePromptSource(
    config(`${origin}/api/public/v2/prompts/roleplay?label=production`, {
      headers: promptAuthHeaders({ basicAuth: { username: "pk-test", password: "sk-test" } }),
    }),
  );
  expect(await source.load()).toEqual({
    text: "You are careful.",
    source: "url",
    version: 7,
  });
});

it("rejects a Langfuse chat prompt with an actionable message", async () => {
  const origin = await serve((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        name: "roleplay",
        version: 2,
        type: "chat",
        prompt: [{ role: "system", content: "You are careful." }],
      }),
    );
  });
  const source = new LangfusePromptSource(config(`${origin}/api/public/v2/prompts/roleplay`));
  await expect(source.load()).rejects.toThrow(
    `prompt.url ${origin}/api/public/v2/prompts/roleplay: returned a chat prompt. Langfuse chat prompts are not supported; use a text prompt.`,
  );
});

it("rejects a Langfuse response without text", async () => {
  for (const [body, message] of [
    ["not json", "returned invalid JSON."],
    ["[]", "did not return a Langfuse prompt object."],
    ['{"version":1}', "returned no text prompt."],
  ] as const) {
    const origin = await serve((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(body);
    });
    const source = new LangfusePromptSource(config(`${origin}/api/public/v2/prompts/roleplay`));
    await expect(source.load()).rejects.toThrow(
      `prompt.url ${origin}/api/public/v2/prompts/roleplay: ${message}`,
    );
  }
});

it("dispatches the configured URL format to its adapter", () => {
  const base = {
    format: "text" as const,
    timeoutMs: 1_000,
    maxBytes: 100,
    refreshSeconds: 0,
  };
  const options = {
    configFile: "/etc/colonist/colonist.yaml",
    env: {},
  };
  expect(
    createPromptSource({
      ...options,
      prompt: { ...base, url: "https://prompts.example.test/roleplay.md" },
    }),
  ).toBeInstanceOf(TextPromptSource);
  expect(
    createPromptSource({
      ...options,
      prompt: {
        ...base,
        url: "https://cloud.langfuse.com/api/public/v2/prompts/roleplay",
        format: "langfuse",
        basicAuth: { username: "pk", password: "sk" },
      },
    }),
  ).toBeInstanceOf(LangfusePromptSource);
});

it("refreshes a URL source and keeps the last good prompt on failure", async () => {
  let body = "first";
  let status = 200;
  let requests = 0;
  const origin = await serve((_request, response) => {
    requests += 1;
    response.writeHead(status, { "content-type": "text/plain" });
    response.end(body);
  });
  const warnings: string[] = [];
  const store = new PromptStore("base", new TextPromptSource(config(`${origin}/prompt`)), {
    warn: (message) => warnings.push(message),
  });
  await store.load();
  body = "second";
  await store.refresh();
  expect(store.snapshot().operator).toBe("second");
  status = 500;
  body = "ignored";
  await store.refresh();
  expect(store.snapshot().operator).toBe("second");
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("answered with HTTP 500.");
  expect(warnings[0]).toContain("Keeping the last known good prompt.");
  expect(requests).toBe(3);
  store.stop();
});
