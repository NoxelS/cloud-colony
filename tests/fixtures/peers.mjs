import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const mode = process.argv[2] ?? "loop";
const mcp = mode.startsWith("mcp");
assert.ok(mcp || mode === "loop" || mode === "exclude", `unknown mode ${mode}`);
const directory = await mkdtemp(join(tmpdir(), "cloud-colony-peers-"));
const children = new Set();
const peerCalls = [];
let closed = false;
let modelRequests = 0;

function sse(chunks) {
  return chunks
    .map(
      (chunk) =>
        `data: ${JSON.stringify({
          id: "peers-test",
          object: "chat.completion.chunk",
          created: 0,
          model: "mock",
          ...chunk,
        })}\n\n`,
    )
    .join("");
}

function toolCallDelta(name) {
  return {
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "call-1",
              type: "function",
              function: {
                name,
                arguments: JSON.stringify({ peer: "helper", message: "What is 2+2?" }),
              },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  };
}

function textDelta(text) {
  return {
    choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
  };
}

function finishDelta() {
  return { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
}

const mock = createServer(async (request, response) => {
  if (request.url === "/mcp/") {
    assert.equal(request.headers.authorization, "Bearer fixture-key");
    assert.equal(request.headers["x-mcp-servers"], mode === "mcp" ? "sample" : undefined);
    assert.equal(request.headers["x-mcp-sample-authorization"], "Bearer placeholder");
    if (request.method === "DELETE") {
      closed = true;
      response.writeHead(204).end();
      return;
    }
    if (request.method === "GET") {
      response.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    const { id, method, params } = JSON.parse(body);
    if (!id && id !== 0) {
      response.writeHead(202).end();
      return;
    }
    let result;
    if (method === "initialize")
      result = {
        protocolVersion: params.protocolVersion,
        serverInfo: { name: "fixture", version: "1" },
        capabilities: { tools: {} },
      };
    else if (method === "tools/list")
      result = {
        tools: [
          {
            name: "sample-query",
            description: "Ask sample",
            inputSchema: {
              type: "object",
              properties: { peer: { type: "string" }, message: { type: "string" } },
              required: ["message"],
            },
          },
        ],
      };
    else {
      assert.equal(method, "tools/call");
      assert.equal(params.name, "sample-query");
      assert.equal(params.arguments.message, "What is 2+2?");
      result = { content: [{ type: "text", text: "four" }] };
    }
    response
      .writeHead(200, { "content-type": "application/json", "mcp-session-id": "abc" })
      .end(JSON.stringify({ id, jsonrpc: "2.0", result }));
    return;
  }
  if (request.url === "/v1/agents") {
    assert.equal(request.method, "GET");
    assert.equal(request.headers.authorization, "Bearer fixture-key");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify([
        {
          agent_id: "helper",
          agent_name: "helper",
          enabled: true,
          agent_card_params: { description: "Helper colonist.", skills: [{ id: "math" }] },
        },
      ]),
    );
    return;
  }
  if (request.url === "/a2a/helper") {
    assert.equal(request.method, "POST");
    assert.equal(request.headers["a2a-version"], "1.0");
    assert.equal(request.headers.authorization, "Bearer fixture-key");
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    peerCalls.push(payload);
    assert.equal(payload.method, "SendMessage");
    // The peer receives only the model-supplied message and the caller's identity.
    assert.deepEqual(payload.params.message.parts, [{ text: "What is 2+2?" }]);
    assert.deepEqual(payload.params.metadata, { "cloud-colony/peer-origin": "colonist-a" });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: payload.id,
        result: {
          message: {
            messageId: "helper-reply",
            contextId: "helper-context",
            role: "ROLE_AGENT",
            parts: [{ text: "four" }],
          },
        },
      }),
    );
    return;
  }

  assert.equal(request.url, "/v1/chat/completions");
  let body = "";
  for await (const chunk of request) body += chunk;
  const payload = JSON.parse(body);
  modelRequests += 1;
  assert.equal(payload.model, "mock");
  assert.equal(payload.stream, true);
  const tools = payload.tools ?? [];
  if (mcp) {
    assert.equal(tools.length, 1);
    assert.match(tools[0].function.name, /^mcp_sample_query/u);
    assert.match(tools[0].function.description, /Ask sample/u);
    assert.equal(tools[0].function.parameters.properties.message.type, "string");
  } else {
    assert.ok(
      tools.some(({ function: fn }) => fn.name === "speak_to_colonist"),
      "The model is offered the peer tool",
    );
    const system = payload.messages.find(({ role }) => role === "system" || role === "developer");
    assert.ok(system, "Every request carries a system prompt");
    assert.match(system.content, /## Colony peers/u);
    assert.match(system.content, /- `helper` - Helper colonist\. Skills: math\./u);
    assert.equal(
      system.content.includes("This request came from colonist `helper`."),
      mode === "exclude",
      "The caller note appears only for a peer-origin turn",
    );
  }
  const lastUser = payload.messages.findLastIndex(({ role }) => role === "user");
  const toolResult = payload.messages.slice(lastUser + 1).find(({ role }) => role === "tool");
  const current = payload.messages[lastUser]?.content ?? "";

  response.writeHead(200, { "content-type": "text/event-stream" });
  if (!toolResult) {
    assert.match(current, /What is 2\+2\?|exclude/u);
    response.end(
      sse([
        toolCallDelta(mcp ? tools[0].function.name : "speak_to_colonist"),
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      ]),
    );
    return;
  }
  // The peer's answer reached the model as a tool result, never as conversation history.
  const text = toolResult.content;
  if (mcp || mode === "loop") {
    assert.match(text, /four/u);
    assert.deepEqual(
      payload.messages.filter(({ role }) => role === "user").map(({ content }) => content),
      ["What is 2+2?"],
      "The peer call does not replace the local conversation",
    );
    response.end(sse([textDelta("The peer said four."), finishDelta()]));
    return;
  }
  // In exclude mode the tool refused locally, so the model only sees its own tool error.
  assert.match(text, /asked this request; choose another peer or answer directly/u);
  assert.equal(peerCalls.length, 0, "The excluded peer is never contacted");
  response.end(sse([textDelta("Answered directly."), finishDelta()]));
});

const versionHeaders = { "content-type": "application/json", "A2A-Version": "1.0" };

async function startColonist(env) {
  const child = spawn(process.execPath, [resolve("dist/agents/colonist/index.js")], {
    cwd: process.cwd(),
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  const exited = once(child, "exit");
  void exited.then(() => children.delete(child));
  let output = "";
  let errors = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    errors += chunk;
  });
  const started = Promise.withResolvers();
  child.stdout.on("data", (chunk) => {
    if (`${chunk}`.includes("A2A listening")) started.resolve();
  });
  await Promise.race([
    started.promise,
    exited.then(() => assert.fail(errors || output)),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("Colonist did not start")), 10_000).unref(),
    ),
  ]);
  const port = Number(output.match(/A2A listening on port (\d+)/u)?.[1]);
  assert.ok(port > 0);
  return {
    child,
    exited,
    getOutput: () => output,
    getErrors: () => errors,
    origin: `http://127.0.0.1:${port}/`,
  };
}

async function send(origin, messageId, text, metadata, contextId = "") {
  const response = await fetch(origin, {
    method: "POST",
    headers: versionHeaders,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: messageId,
      method: "SendMessage",
      params: {
        message: {
          messageId,
          role: "ROLE_USER",
          parts: [{ text }],
          contextId,
          taskId: "",
          referenceTaskIds: [],
          extensions: [],
        },
        ...(metadata ? { metadata } : {}),
      },
    }),
  });
  const payload = await response.json();
  assert.ok(payload.result, JSON.stringify(payload));
  return payload.result;
}

try {
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  const address = mock.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const sessions = mode === "exclude" || mode === "mcp-durable";
  const configPath = join(directory, "colonist.yaml");
  await writeFile(
    configPath,
    `apiVersion: cloud-colony/v1
kind: Colonist
metadata:
  id: colonist-a
  description: Consults peers.
model:
  provider: litellm
  id: mock
  contextWindow: 65536
  maxTokens: 1024
  reasoning: false
server:
  port: 0
${sessions ? `sessions:\n  storage:\n    kind: sqlite\n    path: ${join(directory, "sessions.sqlite")}\n` : ""}capabilities:
  ${mcp ? "mcp" : "peers"}:
    allow: ${mode === "mcp" ? "[sample]" : '"*"'}
`,
  );
  const env = {
    ...process.env,
    MCP_SAMPLE_TOKEN: "placeholder",
    COLONIST_CONFIG: configPath,
    COLONIST_BASE_URL: undefined,
    LITELLM_BASE_URL: baseUrl,
    LITELLM_API_KEY: "fixture-key",
  };

  if (mcp || mode === "loop") {
    const colonist = await startColonist(env);
    const result = await send(colonist.origin, "peer-question", "What is 2+2?");
    assert.equal(
      sessions ? result.task.status.message.parts[0].text : result.message.parts[0].text,
      "The peer said four.",
    );
    assert.equal(peerCalls.length, mcp ? 0 : 1, "One peer call, never retried");
    assert.equal(modelRequests, 2, "The tool loop returns to the local model");
    if (!mcp)
      assert.match(
        colonist.getOutput(),
        /speak_to_colonist caller=colonist-a target=helper durationMs=\d+ outcome=ok/u,
      );
    if (!sessions) assert.equal(colonist.getErrors(), "");
    colonist.child.kill("SIGTERM");
    assert.deepEqual(await colonist.exited, [0, null]);
    if (mcp) assert.ok(closed);
    children.delete(colonist.child);
  } else {
    let colonist = await startColonist(env);
    const first = await send(colonist.origin, "exclude-1", "exclude now", {
      "cloud-colony/peer-origin": "helper",
    });
    assert.equal(first.task.status.state, "TASK_STATE_COMPLETED");
    assert.equal(first.task.status.message.parts[0].text, "Answered directly.");
    assert.equal(peerCalls.length, 0, "The immediate requester is excluded before HTTP");
    assert.match(
      colonist.getOutput(),
      /speak_to_colonist caller=colonist-a target=helper .* outcome=error: colonist 'helper' asked this request; choose another peer or answer directly\./u,
    );
    const contextId = first.task.contextId;

    // Restart between turns: the turn's peer origin is reloaded from the session row.
    colonist.child.kill("SIGTERM");
    assert.deepEqual(await colonist.exited, [0, null]);
    children.delete(colonist.child);
    colonist = await startColonist(env);
    const second = await send(
      colonist.origin,
      "exclude-2",
      "exclude again",
      { "cloud-colony/peer-origin": "helper" },
      contextId,
    );
    assert.equal(second.task.contextId, contextId);
    assert.equal(second.task.status.state, "TASK_STATE_COMPLETED");
    assert.equal(second.task.status.message.parts[0].text, "Answered directly.");
    assert.equal(peerCalls.length, 0, "Recovery still excludes the immediate requester");
    colonist.child.kill("SIGTERM");
    assert.deepEqual(await colonist.exited, [0, null]);
    children.delete(colonist.child);
  }
} finally {
  for (const child of children) child.kill("SIGKILL");
  await Promise.all([...children].map((child) => once(child, "exit").catch(() => undefined)));
  mock.closeAllConnections();
  await new Promise((resolveClose) => mock.close(resolveClose));
  await rm(directory, { recursive: true, force: true });
}
