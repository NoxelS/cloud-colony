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
const traceSpans = [];
const { promise: exported, resolve: finishExport } = Promise.withResolvers();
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
  requests += 1;
  assert.equal(request.method, "POST");
  assert.equal(request.url, "/v1/chat/completions");
  assert.equal(request.headers.authorization, `Bearer ${apiKey}`);
  let body = "";
  for await (const chunk of request) body += chunk;
  const payload = JSON.parse(body);
  assert.equal(payload.model, modelId);
  assert.equal(payload.stream, true);
  assert.equal(payload.max_tokens, 128);
  const system = payload.messages.find((message) => message.role === "system");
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
  assert.ok(
    ["Hello", "Hello again"].includes(userMessages[0].content),
    `Unexpected user message: ${userMessages[0].content}`,
  );

  if (mode === "reject" && requests === 1) {
    response.writeHead(401, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: { message: `Invalid key: ${apiKey}` } }));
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
function configText({ port, advertise, promptFile, promptUrl, litellmPrompt }) {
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
server:
  port: ${port}
${advertise ? `  baseUrl: ${advertisedUrl}\n` : ""}${prompt}`;
}

// The container check bind-mounts the config and sets COLONIST_CONFIG, so the fixture must use
// it as-is (read-only rootfs, no writable temp dir). On the host, COLONIST_CONFIG is unset and the
// fixture writes its own config into a temp directory. The inline mode instead passes the config
// as COLONIST_CONFIG_B64, which is the sandbox delivery path.
const mountedConfig = process.env.COLONIST_CONFIG;
const inlineConfig = process.env.COLONIST_CONFIG_B64;
let directory;
try {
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
  const deadlineMs = Number(process.env.COLONIST_SMOKE_DEADLINE_MS) || 8_000;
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
    assert.equal(card.capabilities.streaming ?? false, false);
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

    if (mode === "client") {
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
      for (const reply of replies) {
        assert.equal(reply.result.message.role, "ROLE_AGENT");
        assert.deepEqual(reply.result.message.parts, [{ text: "Hello world!" }]);
      }
      assert.notEqual(replies[0].result.message.messageId, replies[1].result.message.messageId);
      assert.equal(requests, mode === "reject" ? 3 : 2);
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
  } finally {
    clearTimeout(deadline);
    child.kill("SIGKILL");
    await exited;
    lines.close();
  }
} finally {
  server.closeAllConnections();
  await new Promise((resolveClose, reject) =>
    server.close((error) => (error ? reject(error) : resolveClose())),
  );
  if (directory) await rm(directory, { recursive: true, force: true });
}
