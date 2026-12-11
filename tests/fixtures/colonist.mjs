import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const mode = process.argv[2] ?? "success";
const traced = mode === "trace" || mode === "langfuse" || mode === "litellm";
// The sandbox image uses /app for code and /sandbox as the writable working directory. The host
// test runs from the repository root.
const appRoot = existsSync("/app/dist/agents/colonist/index.js") ? "/app" : process.cwd();
const entrypoint = resolve(appRoot, "dist/agents/colonist/index.js");
const agentId = "colonist";
const apiKey = "smoke-test-key";
// The fixture writes this id into its config and expects it in the request body. The
// container check mounts the reference config, whose id matches the default.
const modelId = process.env.SMOKE_MODEL_ID ?? "qwen4-35b-a3b";
// A prompt mode and the container prompt run mount an overlay; the mock then checks that it was
// appended after the base prompt instead of replacing it.
const operatorOverlay = "OPERATOR OVERLAY: You are a careful colonist.";
let expectedOperator = process.env.SMOKE_PROMPT_EXPECT;
const langfusePublicKey = "pk-smoke";
const langfuseSecretKey = "sk-smoke";
let requests = 0;
// The proxy reports limits for one known model. A config naming another id exercises the unknown
// alias path: reasoning falls back to off and boot logs one warning.
const knownModel = "qwen4-35b-a3b";
const reportedLimits =
  mode === "auto"
    ? { max_input_tokens: 65_536, max_output_tokens: 2_048, supports_reasoning: true }
    : { max_input_tokens: 131_072, max_output_tokens: 16_384, supports_reasoning: true };
const traceSpans = [];
const { promise: exported, resolve: finishExport } = Promise.withResolvers();
const toolFixturePath = join(process.cwd(), `.colonist-stream-tool-${process.pid}.txt`);
const toolOutputMarker = `PRIVATE_TOOL_OUTPUT_${process.pid}`;
const privateAssistantMarker = `PRIVATE_ASSISTANT_ROUND_${process.pid}`;
const privateReasoningMarker = `PRIVATE_REASONING_${process.pid}`;
const firstModelChunk = Promise.withResolvers();
const secondModelRequest = Promise.withResolvers();
const releaseFinalChunk = Promise.withResolvers();
const upstreamClosed = Promise.withResolvers();

function withinDeadline(promise, label, timeoutMs = 5_000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} exceeded ${timeoutMs} ms`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function createSseReader(response) {
  const source = response.body?.getReader();
  assert.ok(source, "The streaming response has a body");
  const decoder = new TextDecoder();
  const queued = [];
  let buffer = "";

  function enqueue(frame) {
    const data = frame
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /u, ""))
      .join("\n");
    if (data) queued.push(JSON.parse(data));
  }

  return {
    async next() {
      while (!queued.length) {
        const { done, value } = await source.read();
        if (done) {
          buffer += decoder.decode();
          if (buffer.trim()) enqueue(buffer);
          return queued.shift();
        }
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split(/\r?\n\r?\n/u);
        buffer = frames.pop() ?? "";
        for (const frame of frames) enqueue(frame);
      }
      return queued.shift();
    },
    cancel() {
      return source.cancel();
    },
  };
}

async function nextStreamEvent(reader, label) {
  const event = await withinDeadline(reader.next(), label);
  assert.ok(event, `SSE ended before ${label}`);
  return event;
}

async function receiveUntil(reader, events, predicate, label) {
  while (true) {
    const event = await nextStreamEvent(reader, label);
    events.push(event);
    if (predicate(event)) return event;
  }
}

async function receiveToEnd(reader, events, label) {
  while (true) {
    const event = await withinDeadline(reader.next(), label);
    if (!event) return;
    events.push(event);
  }
}

function textFromParts(parts = []) {
  return parts.map((part) => (typeof part.text === "string" ? part.text : "")).join("");
}

function reconstructArtifacts(events, taskId) {
  let text = "";
  const updates = events.flatMap((event) =>
    event.result?.artifactUpdate ? [event.result.artifactUpdate] : [],
  );
  for (const update of updates) {
    assert.equal(update.taskId, taskId);
    assert.equal(update.artifact?.artifactId, taskId);
    const chunk = textFromParts(update.artifact?.parts);
    text = update.append ? text + chunk : chunk;
  }
  return { text, updates };
}

function writeModelChunk(response, payload, delta, finishReason = null) {
  response.write(
    `data: ${JSON.stringify({
      id: "smoke-test",
      object: "chat.completion.chunk",
      created: 0,
      model: payload.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`,
  );
}

function finishModelStream(response, payload, finishReason = "stop") {
  response.end(
    `data: ${JSON.stringify({
      id: "smoke-test",
      object: "chat.completion.chunk",
      created: 0,
      model: payload.model,
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    })}\n\ndata: [DONE]\n\n`,
  );
}

const streamingModes = new Set([
  "stream-success",
  "stream-failure",
  "stream-disconnect",
  "stream-tools",
  "stream-client",
]);
const server = createServer(async (request, response) => {
  if (traced && request.url === "/v1/traces") {
    assert.equal(request.method, "POST");
    assert.equal(request.headers.authorization, "Bearer smoke-test-tracing-key");
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    const spans = payload.resourceSpans.flatMap(({ scopeSpans }) =>
      scopeSpans.flatMap(({ spans }) => spans),
    );
    traceSpans.push(...spans);
    if (
      traceSpans.filter(({ name }) => name === agentId).length === 2 &&
      traceSpans.filter(({ name }) => name === "pi.ai.request").length === 2
    ) {
      finishExport();
    }
    response.end("{}");
    return;
  }
  if (request.url === "/prompts/colonist-roleplay.v3?environment=production") {
    assert.equal(request.method, "GET");
    assert.equal(request.headers.authorization, `Bearer ${apiKey}`);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify({
        prompt_spec: { version: 3, environment: "production", litellm_params: {} },
        raw_prompt_template: { content: operatorOverlay },
      }),
    );
    return;
  }
  if (request.url?.startsWith("/api/public/v2/prompts/roleplay")) {
    assert.equal(request.method, "GET");
    assert.equal(
      request.headers.authorization,
      `Basic ${Buffer.from(`${langfusePublicKey}:${langfuseSecretKey}`).toString("base64")}`,
    );
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify({ name: "roleplay", version: 7, type: "text", prompt: operatorOverlay }),
    );
    return;
  }
  if (request.url === "/model/info") {
    assert.equal(request.method, "GET");
    assert.equal(request.headers.authorization, `Bearer ${apiKey}`);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify({ data: [{ model_name: knownModel, model_info: reportedLimits }] }),
    );
    return;
  }
  requests += 1;
  assert.equal(request.method, "POST");
  assert.equal(request.url, "/v1/chat/completions");
  assert.equal(request.headers.authorization, `Bearer ${apiKey}`);
  let body = "";
  for await (const chunk of request) body += chunk;
  const payload = JSON.parse(body);
  assert.equal(payload.model, modelId);
  assert.equal(payload.stream, true);
  const expectedMaxTokens = mode === "auto" ? 2_048 : mode === "limits" ? 4_096 : 16_384;
  assert.equal(payload.max_tokens, expectedMaxTokens);
  if (mode === "limits") {
    // The thinking budget reaches the provider as the configured top-level field.
    assert.equal(payload.enable_thinking, true);
    assert.equal(payload.thinking_budget, 2048);
  }
  // pi-ai sends the instructions as a developer message when reasoning is on and the endpoint
  // looks OpenAI-compatible; either role carries the same prompt.
  const system = payload.messages.find(
    (message) => message.role === "system" || message.role === "developer",
  );
  assert.ok(system, "Every request carries a system prompt");
  assert.match(system.content, /^# Colonist\n\nYou are the colonist `colonist`\./u);
  assert.match(system.content, /Returns a model-generated greeting\./u);
  assert.match(system.content, /## Runtime rules/u);
  if (expectedOperator) {
    assert.ok(
      system.content.endsWith(expectedOperator),
      "The operator overlay must be appended after the base prompt",
    );
  } else {
    assert.ok(!system.content.includes("OPERATOR OVERLAY"), "Unexpected operator overlay");
  }
  const userMessages = payload.messages.filter((message) => message.role === "user");
  assert.equal(userMessages.length, 1, "The request carries the incoming A2A text once");
  if (mode === "stream-tools") {
    assert.equal(userMessages[0].content, "Read the fixture file and answer.");
    assert.ok(payload.tools?.some(({ function: tool }) => tool.name === "read"));
  } else {
    assert.ok(
      ["Hello", "Hello again"].includes(userMessages[0].content),
      `Unexpected user message: ${userMessages[0].content}`,
    );
  }

  if (mode === "reject" && requests === 1) {
    response.writeHead(401, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: { message: `Invalid key: ${apiKey}` } }));
    return;
  }
  if (mode === "stream-failure" && requests === 1) {
    response.writeHead(401, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: { message: `Invalid key: ${apiKey}` } }));
    return;
  }
  if (mode === "retry" && requests === 1) {
    // A transient provider failure: runtime.stream.maxRetries is what turns it into a reply.
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: { message: "upstream unavailable" } }));
    return;
  }
  if (mode === "timeout") {
    // Never answer: the client aborts at runtime.stream.timeoutMs.
    return;
  }
  if (mode === "truncate") {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(
      `data: ${JSON.stringify({
        id: "smoke-test",
        object: "chat.completion.chunk",
        created: 0,
        model: payload.model,
        choices: [
          { index: 0, delta: { role: "assistant", content: "Hello" }, finish_reason: null },
        ],
      })}\n\n`,
    );
    response.end(
      `data: ${JSON.stringify({
        id: "smoke-test",
        object: "chat.completion.chunk",
        created: 0,
        model: payload.model,
        choices: [{ index: 0, delta: {}, finish_reason: "length" }],
      })}\n\ndata: [DONE]\n\n`,
    );
    return;
  }
  if (mode === "stream-tools" && requests === 1) {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    writeModelChunk(response, payload, {
      role: "assistant",
      content: privateAssistantMarker,
      reasoning_content: privateReasoningMarker,
      tool_calls: [
        {
          index: 0,
          id: "fixture-read-call",
          type: "function",
          function: { name: "read", arguments: JSON.stringify({ path: toolFixturePath }) },
        },
      ],
    });
    finishModelStream(response, payload, "tool_calls");
    return;
  }
  const gatedGeneration =
    (mode === "stream-success" || mode === "stream-disconnect" || mode === "stream-client") &&
    requests === 1;
  const gatedToolAnswer = mode === "stream-tools" && requests === 2;
  if (gatedGeneration || gatedToolAnswer) {
    if (gatedToolAnswer) secondModelRequest.resolve();
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (mode === "stream-disconnect") {
      response.once("close", () => {
        if (!response.writableEnded) upstreamClosed.resolve();
      });
    }
    writeModelChunk(response, payload, { role: "assistant", content: "Hello " });
    firstModelChunk.resolve();
    await withinDeadline(releaseFinalChunk.promise, "final model chunk gate", 18_000);
    if (response.destroyed) return;
    writeModelChunk(response, payload, { content: "world!" });
    finishModelStream(response, payload);
    return;
  }
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const delta of [{ role: "assistant", content: "Hello " }, { content: "world!" }]) {
    response.write(
      `data: ${JSON.stringify({
        id: "smoke-test",
        object: "chat.completion.chunk",
        created: 0,
        model: payload.model,
        choices: [{ index: 0, delta, finish_reason: null }],
      })}\n\n`,
    );
  }
  response.end(
    `data: ${JSON.stringify({
      id: "smoke-test",
      object: "chat.completion.chunk",
      created: 0,
      model: payload.model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
    })}\n\ndata: [DONE]\n\n`,
  );
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address !== "string");
const baseUrl = `http://127.0.0.1:${address.port}/v1`;
const env = {
  ...process.env,
  LITELLM_BASE_URL: baseUrl,
  LITELLM_API_KEY: apiKey,
  LITELLM_MODEL: "must-not-override-the-configured-model",
  // The advertised origin is asserted from the config this fixture writes, so an inherited
  // override must not leak in. COLONIST_CONFIG is load-bearing: the container mounts one.
  COLONIST_BASE_URL: undefined,
  ...(traced && {
    LENS_OTLP_ENDPOINT: `${baseUrl}/traces`,
    LITELLM_TRACING_KEY: "smoke-test-tracing-key",
  }),
};
const advertisedUrl = "http://colonist.example.test:8080/";
function configText({
  port,
  advertise,
  promptFile,
  promptUrl,
  litellmPrompt,
  modelExtra = "",
  runtimeExtra = "",
  capabilitiesExtra = "",
}) {
  const prompt = promptFile
    ? `prompt:\n  file: ${promptFile}\n  maxBytes: 32768\n`
    : promptUrl
      ? `prompt:
  url: ${promptUrl}
  format: langfuse
  basicAuth:
    username: ${langfusePublicKey}
    password: ${langfuseSecretKey}
  timeoutMs: 1000
`
      : litellmPrompt
        ? `prompt:
  litellm:
    promptId: colonist-roleplay
    version: 3
    environment: production
`
        : "";
  return `apiVersion: cloud-colony/v1
kind: Colonist
metadata:
  id: ${agentId}
  description: Returns a model-generated greeting.
model:
  provider: litellm
  id: ${modelId}
  name: Qwen 4 35B A3B
${modelExtra}server:
  port: ${port}
${advertise ? `  baseUrl: ${advertisedUrl}\n` : ""}${prompt}${runtimeExtra}${capabilitiesExtra}`;
}

/** The model and runtime lines each limit mode adds to the fixture's config. */
function modeConfig(name) {
  if (name === "limits")
    return {
      modelExtra: `  maxTokens: 4096
  thinkingLevel: medium
  thinkingBudgets:
    medium: 2048
  compat:
    thinkingFormat: qwen
    thinkingTokenBudgetField: thinking_budget
`,
    };
  if (name === "auto")
    return { modelExtra: "  contextWindow: auto\n  maxTokens: auto\n  reasoning: auto\n" };
  if (name === "retry") return { runtimeExtra: "runtime:\n  stream:\n    maxRetries: 1\n" };
  if (name === "timeout")
    return { runtimeExtra: "runtime:\n  stream:\n    timeoutMs: 100\n    maxRetries: 0\n" };
  if (name === "stream-tools")
    return { capabilitiesExtra: "capabilities:\n  tools:\n    allow: [read]\n" };
  return {};
}

// The container check bind-mounts the config and sets COLONIST_CONFIG, so the fixture must use
// it as-is (read-only rootfs, no writable temp dir). On the host, COLONIST_CONFIG is unset and the
// fixture writes its own config into a temp directory. The inline mode instead passes the config
// as COLONIST_CONFIG_B64, which is the sandbox delivery path.
const mountedConfig = process.env.COLONIST_CONFIG;
const inlineConfig = process.env.COLONIST_CONFIG_B64;
let directory;
try {
  if (mode === "stream-tools") await writeFile(toolFixturePath, `${toolOutputMarker}\n`);
  const childArgs = [];
  let cwd = process.cwd();
  if (mountedConfig) {
    // Container: use the bind-mounted config; the port comes from that config.
  } else if (inlineConfig) {
    // Inline: the fixture's own config is encoded below; skip the temp file.
  } else if (mode === "dotenv") {
    // Host dotenv: write a .env that points COLONIST_CONFIG at a config with an advertised origin,
    // and load it with --env-file so the advertised-origin path is exercised through .env loading.
    directory = await mkdtemp(join(tmpdir(), "cloud-colony-smoke-"));
    cwd = directory;
    const configPath = join(directory, "colonist.yaml");
    await writeFile(configPath, configText({ port: 0, advertise: true }));
    await writeFile(
      join(directory, ".env"),
      `LITELLM_BASE_URL=${baseUrl}\nLITELLM_API_KEY=${apiKey}\nCOLONIST_CONFIG=${configPath}\n`,
    );
    delete env.LITELLM_BASE_URL;
    delete env.LITELLM_API_KEY;
    childArgs.push("--env-file=.env");
  } else if (mode === "litellm") {
    // The mock LiteLLM proxy serves the prompt at its root, not under /v1; tracing is enabled
    // for the same run so the root span can be checked for version and environment.
    directory = await mkdtemp(join(tmpdir(), "cloud-colony-smoke-"));
    const configPath = join(directory, "colonist.yaml");
    await writeFile(configPath, configText({ port: 0, advertise: false, litellmPrompt: true }));
    env.COLONIST_CONFIG = configPath;
    expectedOperator = operatorOverlay;
  } else if (mode === "langfuse") {
    // The mock Langfuse endpoint is the prompt source; tracing is enabled for the same run so
    // the exported root spans can be checked for the prompt source and version.
    directory = await mkdtemp(join(tmpdir(), "cloud-colony-smoke-"));
    const configPath = join(directory, "colonist.yaml");
    const promptUrl = `http://127.0.0.1:${address.port}/api/public/v2/prompts/roleplay?label=production`;
    await writeFile(configPath, configText({ port: 0, advertise: false, promptUrl }));
    env.COLONIST_CONFIG = configPath;
    expectedOperator = operatorOverlay;
  } else if (mode === "prompt") {
    // The overlay path is relative to the config file, so it must resolve beside colonist.yaml.
    directory = await mkdtemp(join(tmpdir(), "cloud-colony-smoke-"));
    const configPath = join(directory, "colonist.yaml");
    await writeFile(join(directory, "roleplay.md"), operatorOverlay);
    await writeFile(
      configPath,
      configText({ port: 0, advertise: false, promptFile: "roleplay.md" }),
    );
    env.COLONIST_CONFIG = configPath;
    expectedOperator = operatorOverlay;
  } else if (
    modeConfig(mode).modelExtra ||
    modeConfig(mode).runtimeExtra ||
    modeConfig(mode).capabilitiesExtra
  ) {
    directory = await mkdtemp(join(tmpdir(), "cloud-colony-smoke-"));
    const configPath = join(directory, "colonist.yaml");
    await writeFile(configPath, configText({ port: 0, advertise: false, ...modeConfig(mode) }));
    env.COLONIST_CONFIG = configPath;
  } else if (mode === "inline") {
    // Deliver the config the way a sandbox does: one base64 environment value, no file.
    env.COLONIST_CONFIG_B64 = Buffer.from(
      configText({ port: 0, advertise: false }),
      "utf8",
    ).toString("base64");
    env.COLONIST_CONFIG = undefined;
  } else {
    directory = await mkdtemp(join(tmpdir(), "cloud-colony-smoke-"));
    const configPath = join(directory, "colonist.yaml");
    await writeFile(configPath, configText({ port: 0, advertise: false }));
    env.COLONIST_CONFIG = configPath;
  }
  const child = spawn(process.execPath, [...childArgs, entrypoint], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  // The run boots the agent, serves both greetings, and exits on SIGTERM. Under qemu that costs
  // more than the native default, so scripts/container-check.mjs raises the budget per platform.
  const deadlineMs =
    Number(process.env.COLONIST_SMOKE_DEADLINE_MS) || (streamingModes.has(mode) ? 20_000 : 8_000);
  let deadlineExpired = false;
  const deadline = setTimeout(() => {
    deadlineExpired = true;
    child.kill("SIGKILL");
  }, deadlineMs);
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  try {
    const { value: line } = await lines[Symbol.asyncIterator]().next();
    assert.match(line ?? "", /^A2A listening on port [0-9]+$/);
    const origin = `http://127.0.0.1:${line.split(" ").at(-1)}`;
    for (const path of ["/healthz", "/readyz"]) {
      assert.equal((await fetch(`${origin}${path}`)).status, 200);
    }
    const discovery = await fetch(`${origin}/.well-known/agent-card.json`);
    assert.equal(discovery.status, 200);
    const card = await discovery.json();
    assert.equal(card.name, "Colonist");
    assert.equal(card.supportedInterfaces.length, 1);
    const [agentInterface] = card.supportedInterfaces;
    // Only the dotenv mode advertises an explicit baseUrl; the container mounts the reference
    // config, which has no baseUrl, so it advertises the bound origin.
    assert.equal(agentInterface.url, mode === "dotenv" ? advertisedUrl : `${origin}/`);
    assert.equal(agentInterface.protocolBinding, "JSONRPC");
    assert.equal(agentInterface.protocolVersion, "1.0");
    assert.equal(card.skills[0].id, agentId);
    assert.equal(card.capabilities.streaming, true);
    assert.equal(requests, 0);

    const rpc = async (id, method, params) => {
      const response = await fetch(new URL(new URL(agentInterface.url).pathname, origin), {
        method: "POST",
        headers: { "Content-Type": "application/json", "A2A-Version": "1.0" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          params,
        }),
      });
      const result = await response.json();
      assert.equal(result.id, id);
      return result;
    };

    const send = (id, parts, messageId = id) =>
      rpc(id, "SendMessage", { message: { messageId, role: "ROLE_USER", parts } });

    const streamRequest = (id, parts, signal) =>
      fetch(new URL(new URL(agentInterface.url).pathname, origin), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          "A2A-Version": "1.0",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "SendStreamingMessage",
          params: {
            message: { messageId: id, role: "ROLE_USER", parts },
          },
        }),
        signal,
      });

    const openTaskStream = async (id, text, signal) => {
      const response = await streamRequest(id, [{ text }], signal);
      assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/u);
      const reader = createSseReader(response);
      const first = await nextStreamEvent(reader, `${id} initial task`);
      assert.equal(first.id, id);
      assert.ok(first.result?.task, JSON.stringify(first));
      return { reader, events: [first], task: first.result.task };
    };

    const checkStreamIds = (stream, id) => {
      for (const event of stream.events) {
        assert.equal(event.id, id);
        const update = event.result?.statusUpdate ?? event.result?.artifactUpdate;
        if (update) {
          assert.equal(update.taskId, stream.task.id);
          assert.equal(update.contextId, stream.task.contextId);
        }
      }
    };

    const collectArtifactStatus = (events) =>
      events.filter((event) => event.result?.statusUpdate?.status?.state);

    if (streamingModes.has(mode) && mode === "stream-success") {
      const stream = await openTaskStream("stream-success", "Hello");
      assert.equal(stream.task.status.state, "TASK_STATE_SUBMITTED");
      assert.ok(stream.task.contextId);
      await receiveUntil(
        stream.reader,
        stream.events,
        (event) => event.result?.statusUpdate?.status?.state === "TASK_STATE_WORKING",
        "initial WORKING status",
      );
      await withinDeadline(firstModelChunk.promise, "first upstream model chunk");
      const preview = await receiveUntil(
        stream.reader,
        stream.events,
        (event) => event.result?.artifactUpdate && !event.result.artifactUpdate.lastChunk,
        "provisional artifact before final model chunk",
      );
      const firstUpdate = preview.result.artifactUpdate;
      assert.notEqual(firstUpdate.append, true);
      assert.equal(textFromParts(firstUpdate.artifact.parts), "Hello");
      assert.equal(firstUpdate.artifact.artifactId, stream.task.id);
      releaseFinalChunk.resolve();
      await receiveToEnd(stream.reader, stream.events, "stream-success EOF");
      const { text, updates } = reconstructArtifacts(stream.events, stream.task.id);
      assert.equal(text, "Hello world!");
      assert.equal(updates.filter((update) => update.lastChunk).length, 1);
      const completed = stream.events.findIndex(
        (event) => event.result?.statusUpdate?.status?.state === "TASK_STATE_COMPLETED",
      );
      const finalArtifact = stream.events.findIndex(
        (event) => event.result?.artifactUpdate?.lastChunk,
      );
      assert.ok(finalArtifact >= 0 && finalArtifact < completed);
      assert.equal(
        collectArtifactStatus(stream.events).filter(
          (event) => event.result.statusUpdate.status.state === "TASK_STATE_COMPLETED",
        ).length,
        1,
      );
      checkStreamIds(stream, "stream-success");
      assert.equal(requests, 1);
    } else if (mode === "stream-failure") {
      const invalid = await streamRequest("invalid-stream", [{ data: { private: true } }]);
      const invalidResult = await invalid.json();
      assert.ok(invalidResult.error, JSON.stringify(invalidResult));
      assert.equal(requests, 0, "Invalid streamed input fails before model admission");

      const stream = await openTaskStream("stream-failure", "Hello");
      await receiveUntil(
        stream.reader,
        stream.events,
        (event) => event.result?.statusUpdate?.status?.state === "TASK_STATE_WORKING",
        "failure WORKING status",
      );
      const failed = await receiveUntil(
        stream.reader,
        stream.events,
        (event) => event.result?.statusUpdate?.status?.state === "TASK_STATE_FAILED",
        "sanitized FAILED status",
      );
      await receiveToEnd(stream.reader, stream.events, "stream-failure EOF");
      const failureText = textFromParts(failed.result.statusUpdate.status.message?.parts);
      assert.ok(failureText);
      assert.ok(!JSON.stringify(stream.events).includes(apiKey));
      assert.equal(
        stream.events.some((event) => event.result?.artifactUpdate?.lastChunk),
        false,
        "A failed task has no successful result artifact",
      );
      checkStreamIds(stream, "stream-failure");
      const ordinary = await send("after-stream-failure", [{ text: "Hello again" }]);
      assert.deepEqual(ordinary.result.message.parts, [{ text: "Hello world!" }]);
      assert.equal(requests, 2, "A later ordinary request still reaches the model");
    } else if (mode === "stream-disconnect") {
      const controller = new AbortController();
      let stream;
      try {
        stream = await openTaskStream("stream-disconnect", "Hello", controller.signal);
        await receiveUntil(
          stream.reader,
          stream.events,
          (event) => event.result?.statusUpdate?.status?.state === "TASK_STATE_WORKING",
          "disconnect WORKING status",
        );
        await withinDeadline(firstModelChunk.promise, "disconnect preview model chunk");
        const preview = await receiveUntil(
          stream.reader,
          stream.events,
          (event) => event.result?.artifactUpdate && !event.result.artifactUpdate.lastChunk,
          "disconnect provisional artifact",
        );
        assert.equal(textFromParts(preview.result.artifactUpdate.artifact.parts), "Hello");
        controller.abort();
        await stream.reader.cancel().catch(() => undefined);
        await withinDeadline(upstreamClosed.promise, "upstream HTTP abort after disconnect");
      } finally {
        controller.abort();
        releaseFinalChunk.resolve();
        await stream?.reader.cancel().catch(() => undefined);
      }
      const ordinary = await send("after-stream-disconnect", [{ text: "Hello again" }]);
      assert.deepEqual(ordinary.result.message.parts, [{ text: "Hello world!" }]);
      assert.equal(requests, 2, "The disconnected run does not poison later requests");
    } else if (mode === "stream-tools") {
      const stream = await openTaskStream("stream-tools", "Read the fixture file and answer.");
      await receiveUntil(
        stream.reader,
        stream.events,
        (event) => event.result?.statusUpdate?.status?.state === "TASK_STATE_WORKING",
        "tool WORKING status",
      );
      const started = await receiveUntil(
        stream.reader,
        stream.events,
        (event) =>
          textFromParts(event.result?.statusUpdate?.status?.message?.parts) === "Running a tool.",
        "safe tool start status",
      );
      assert.equal(started.result.statusUpdate.status.state, "TASK_STATE_WORKING");
      await receiveUntil(
        stream.reader,
        stream.events,
        (event) =>
          textFromParts(event.result?.statusUpdate?.status?.message?.parts) === "Tool finished.",
        "safe tool finish status",
      );
      await withinDeadline(secondModelRequest.promise, "second model generation after tool");
      await withinDeadline(firstModelChunk.promise, "first final-answer model chunk");
      assert.equal(
        stream.events.some((event) => event.result?.artifactUpdate),
        false,
        "Tool-enabled partial assistant text stays private until settlement",
      );
      for (const privateValue of [
        toolFixturePath,
        toolOutputMarker,
        privateAssistantMarker,
        privateReasoningMarker,
        "fixture-read-call",
      ]) {
        assert.ok(!JSON.stringify(stream.events).includes(privateValue));
      }
      releaseFinalChunk.resolve();
      await receiveUntil(
        stream.reader,
        stream.events,
        (event) => event.result?.statusUpdate?.status?.state === "TASK_STATE_COMPLETED",
        "tool task completion",
      );
      await receiveToEnd(stream.reader, stream.events, "stream-tools EOF");
      const { text, updates } = reconstructArtifacts(stream.events, stream.task.id);
      assert.equal(text, "Hello world!");
      assert.equal(updates.filter((update) => update.lastChunk).length, 1);
      assert.equal(
        stream.events.filter(
          (event) => event.result?.statusUpdate?.status?.state === "TASK_STATE_COMPLETED",
        ).length,
        1,
      );
      for (const privateValue of [
        toolFixturePath,
        toolOutputMarker,
        privateAssistantMarker,
        privateReasoningMarker,
        "fixture-read-call",
      ]) {
        assert.ok(!JSON.stringify(stream.events).includes(privateValue));
      }
      checkStreamIds(stream, "stream-tools");
      assert.equal(requests, 2, "The model uses one tool round and one final generation");
    } else if (mode === "stream-client") {
      const client = spawn(
        process.execPath,
        [resolve(appRoot, "dist/cli/a2a-client.js"), origin, "--stream"],
        { cwd: appRoot, env, stdio: ["pipe", "pipe", "pipe"] },
      );
      const clientClosed = once(client, "close");
      const clientDeadline = setTimeout(() => client.kill("SIGKILL"), 15_000);
      const statusDisplayed = Promise.withResolvers();
      const previewDisplayed = Promise.withResolvers();
      let output = "";
      let errors = "";
      client.stdout.setEncoding("utf8").on("data", (chunk) => {
        output += chunk;
        if (output.startsWith("Hello")) previewDisplayed.resolve();
      });
      client.stderr.setEncoding("utf8").on("data", (chunk) => {
        errors += chunk;
        if (/TASK_STATE_(?:SUBMITTED|WORKING)/u.test(errors)) statusDisplayed.resolve();
      });
      client.stdin.end("Hello\n/quit\n");
      try {
        await withinDeadline(firstModelChunk.promise, "CLI first model chunk");
        await withinDeadline(previewDisplayed.promise, "CLI live preview");
        assert.equal(output, "Hello", "The first answer preview is printed before final release");
        await withinDeadline(statusDisplayed.promise, "CLI status on stderr");
        assert.match(errors, /TASK_STATE_(?:SUBMITTED|WORKING)/u);
        releaseFinalChunk.resolve();
        assert.deepEqual(await withinDeadline(clientClosed, "streaming CLI exit", 15_000), [
          0,
          null,
        ]);
        assert.equal(output, "Hello world!\n");
        assert.equal(requests, 1);
      } finally {
        clearTimeout(clientDeadline);
        releaseFinalChunk.resolve();
        client.kill("SIGKILL");
        await clientClosed.catch(() => undefined);
      }
    } else if (mode === "client") {
      const client = spawn(process.execPath, [resolve(appRoot, "dist/cli/a2a-client.js"), origin], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      const clientClosed = once(client, "close");
      const clientDeadline = setTimeout(() => client.kill("SIGKILL"), 4_000);
      let output = "";
      let errors = "";
      client.stdout.setEncoding("utf8").on("data", (chunk) => {
        output += chunk;
      });
      client.stderr.setEncoding("utf8").on("data", (chunk) => {
        errors += chunk;
      });
      client.stdin.end("Hello\n\nHello again\n/quit\nIgnored\n");
      try {
        assert.deepEqual(await clientClosed, [0, null], errors);
        assert.equal(output, "Hello world!\nHello world!\n");
        assert.equal(requests, 2);
      } finally {
        clearTimeout(clientDeadline);
      }
    } else {
      assert.ok((await send("invalid", [{ text: "Hello" }], "")).error);
      assert.equal(requests, 0);
      if (mode === "reject") {
        const failure = await send("reject", [{ text: "Hello" }]);
        assert.equal(failure.error.code, -32603);
        const { result: taskList } = await rpc("list", "ListTasks", {});
        assert.deepEqual(taskList.tasks ?? [], []);
        assert.ok(!JSON.stringify(failure).includes(apiKey));
      }
      const replies = await Promise.all(
        ["first-greeting", "second-greeting"].map((id) => send(id, [{ text: "Hello" }])),
      );
      if (mode === "timeout") {
        for (const reply of replies) {
          assert.match(reply.error.message, /runtime\.stream\.timeoutMs/u);
        }
      } else {
        for (const reply of replies) {
          assert.equal(reply.result.message.role, "ROLE_AGENT");
          if (mode === "truncate") {
            assert.match(
              reply.result.message.parts[0].text,
              /^Hello\n\n\[Response truncated: the model reached model\.maxTokens=16384 before finishing\./u,
            );
          } else {
            assert.deepEqual(reply.result.message.parts, [{ text: "Hello world!" }]);
          }
        }
        assert.notEqual(replies[0].result.message.messageId, replies[1].result.message.messageId);
      }
      assert.equal(requests, mode === "reject" || mode === "retry" ? 3 : 2);
    }
    if (traced) {
      await Promise.race([
        exported,
        exited.then(() => assert.fail("Agent exited before exporting both greeting traces")),
      ]);
      const roots = traceSpans.filter(({ name }) => name === agentId);
      const modelSpans = traceSpans.filter(({ name }) => name === "pi.ai.request");
      assert.notEqual(roots[0].traceId, roots[1].traceId);
      for (const root of roots) {
        const spans = traceSpans.filter(({ traceId }) => traceId === root.traceId);
        assert.deepEqual(spans.map(({ name }) => name).sort(), [agentId, "pi.ai.request"]);
        const models = modelSpans.filter(({ traceId }) => traceId === root.traceId);
        assert.equal(models.length, 1, "Each greeting trace includes its model request");
        assert.equal(models[0].parentSpanId, root.spanId);
        const instructions = root.attributes.find(
          ({ key }) => key === "gen_ai.system_instructions",
        );
        const systemPrompt = JSON.parse(instructions.value.stringValue)[0].content;
        assert.match(systemPrompt, /^# Colonist\n\nYou are the colonist `colonist`\./u);
        assert.match(systemPrompt, /Returns a model-generated greeting\./u);
        assert.match(systemPrompt, /## Runtime rules/u);
        if (mode === "langfuse" || mode === "litellm") {
          assert.ok(systemPrompt.endsWith(operatorOverlay));
        } else {
          assert.ok(!systemPrompt.includes("OPERATOR OVERLAY"));
        }
        const promptSource = root.attributes.find(
          ({ key }) => key === "cloud_colony.prompt.source",
        );
        const expectedSource =
          mode === "langfuse" ? "url" : mode === "litellm" ? "litellm" : "none";
        assert.equal(promptSource.value.stringValue, expectedSource);
        const promptVersion = root.attributes.find(
          ({ key }) => key === "cloud_colony.prompt.version",
        );
        if (mode === "langfuse") {
          assert.equal(promptVersion.value.intValue, "7");
        } else if (mode === "litellm") {
          assert.equal(promptVersion.value.intValue, "3");
        } else {
          assert.equal(promptVersion, undefined);
        }
        const promptEnvironment = root.attributes.find(
          ({ key }) => key === "cloud_colony.prompt.environment",
        );
        if (mode === "litellm") {
          assert.equal(promptEnvironment.value.stringValue, "production");
        } else {
          assert.equal(promptEnvironment, undefined);
        }
        const promptDigest = root.attributes.find(
          ({ key }) => key === "cloud_colony.prompt.digest",
        );
        assert.match(promptDigest.value.stringValue, /^[a-f0-9]{64}$/u);
        const input = root.attributes.find(({ key }) => key === "gen_ai.input.messages");
        assert.deepEqual(JSON.parse(input.value.stringValue), [
          { role: "user", parts: [{ type: "text", content: "Hello" }] },
        ]);
        const output = root.attributes.find(({ key }) => key === "gen_ai.output.messages");
        assert.deepEqual(JSON.parse(output.value.stringValue), [
          { role: "assistant", parts: [{ type: "text", content: "Hello world!" }] },
        ]);
        assert.ok(
          models[0].attributes.some(
            ({ key, value }) => key === "gen_ai.operation.name" && value.stringValue === "chat",
          ),
        );
      }
    }
    child.kill("SIGTERM");
    assert.deepEqual(
      await exited,
      [0, null],
      deadlineExpired
        ? `Agent did not exit on SIGTERM within the ${deadlineMs} ms smoke deadline`
        : undefined,
    );
    assert.ok(!stderr.includes(apiKey), "Errors must not print credentials");
    // Surface the child's warnings to the caller: the smoke test asserts on them, and a stray
    // warning in a quiet mode is a failure.
    process.stderr.write(stderr);
  } finally {
    clearTimeout(deadline);
    child.kill("SIGKILL");
    await exited;
    lines.close();
  }
} finally {
  releaseFinalChunk.resolve();
  server.closeAllConnections();
  await new Promise((resolveClose, reject) =>
    server.close((error) => (error ? reject(error) : resolveClose())),
  );
  if (directory) await rm(directory, { recursive: true, force: true });
  if (mode === "stream-tools") await rm(toolFixturePath, { force: true });
}
