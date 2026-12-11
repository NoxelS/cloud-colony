import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const faultMode = process.argv[2] ?? "recorded";
const tracing = faultMode !== "untraced";
const directory = await mkdtemp(join(tmpdir(), "cloud-colony-sessions-"));
const toolFile = join(directory, "tool-input.txt");
await writeFile(toolFile, "durable tool marker");
const firstRequest = Promise.withResolvers();
const releaseFirst = Promise.withResolvers();
const pendingRequest = Promise.withResolvers();
const releasePending = Promise.withResolvers();
let persistedCarrier;
const spans = [];
let traceRequests = 0;
const durableStreamRequest = Promise.withResolvers();
const releaseDurableStream = Promise.withResolvers();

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

let upstreamRequests = 0;
let toolSubmitted = false;
const mock = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  if (request.url === "/v1/traces") {
    assert.equal(request.headers.authorization, "Bearer session-tracing-key");
    traceRequests += 1;
    const payload = JSON.parse(body);
    const exported = payload.resourceSpans.flatMap(({ scopeSpans }) =>
      scopeSpans.flatMap(({ spans }) => spans),
    );
    spans.push(...exported);
    const blocked = exported.some(
      ({ name, attributes }) =>
        name === "session-test" &&
        attributes.some(
          ({ key, value }) =>
            key === "gen_ai.input.messages" && value.stringValue?.includes("blocking turn"),
        ),
    );
    response.writeHead(blocked ? 503 : 200).end();
    return;
  }
  const payload = JSON.parse(body);
  upstreamRequests += 1;
  const userMessages = payload.messages.filter(({ role }) => role === "user");
  const currentText = userMessages.at(-1)?.content;
  if (upstreamRequests === 1) {
    firstRequest.resolve(payload);
    await releaseFirst.promise;
    if (response.destroyed) return;
  }
  if (currentText === "pending request") {
    pendingRequest.resolve(payload);
    await releasePending.promise;
    if (response.destroyed) return;
  }
  if (currentText?.includes("Replying to this earlier assistant message:")) {
    const transcript = payload.messages
      .filter(({ role }) => role === "user" || role === "assistant")
      .map(({ role, content }) => ({ role, content }));
    assert.deepEqual(transcript, [
      { role: "user", content: "hello" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "newer turn" },
      { role: "assistant", content: "newer answer" },
      {
        role: "user",
        content: 'Replying to this earlier assistant message:\n"first answer"\n\nWhat did you say?',
      },
    ]);
  }
  if (currentText === "unrelated question" && !toolSubmitted) {
    assert.deepEqual(
      userMessages.map(({ content }) => content),
      ["unrelated question"],
    );
    assert.equal(
      payload.messages.some(({ role }) => role === "assistant"),
      false,
    );
  }
  if (
    tracing &&
    currentText === "unrelated question" &&
    payload.messages.some(({ role }) => role === "tool")
  ) {
    assert.ok(
      payload.messages.some(
        ({ role, content }) => role === "tool" && content.includes("durable tool marker"),
      ),
    );
  }

  if (currentText === "durable stream") {
    durableStreamRequest.resolve(payload);
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(
      `data: ${JSON.stringify({ id: "session-test", object: "chat.completion.chunk", created: 0, model: "mock", choices: [{ index: 0, delta: { role: "assistant", content: "durable " }, finish_reason: null }] })}\n\n`,
    );
    await releaseDurableStream.promise;
    if (response.destroyed) return;
    response.end(
      `data: ${JSON.stringify({ id: "session-test", object: "chat.completion.chunk", created: 0, model: "mock", choices: [{ index: 0, delta: { content: "answer" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    );
    return;
  }
  response.writeHead(200, { "content-type": "text/event-stream" });
  if (tracing && currentText === "unrelated question" && !toolSubmitted) {
    toolSubmitted = true;
    response.end(
      `data: ${JSON.stringify({ id: "session-test", object: "chat.completion.chunk", created: 0, model: "mock", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call-read", type: "function", function: { name: "read", arguments: JSON.stringify({ path: toolFile }) } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`,
    );
    return;
  }

  if (currentText === "fail me") {
    response.end(
      `data: ${JSON.stringify({ id: "session-test", object: "chat.completion.chunk", created: 0, model: "mock", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: "length" }] })}\n\ndata: [DONE]\n\n`,
    );
    return;
  }
  const answer = currentText?.includes("Replying to this earlier assistant message:")
    ? "reply answer"
    : currentText === "hello"
      ? "first answer"
      : currentText === "newer turn"
        ? "newer answer"
        : currentText === "unrelated question"
          ? "unrelated answer"
          : currentText === "pending request"
            ? "pending answer"
            : "persisted answer";
  response.end(
    `data: ${JSON.stringify({ id: "session-test", object: "chat.completion.chunk", created: 0, model: "mock", choices: [{ index: 0, delta: { role: "assistant", content: answer }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
  );
});
const children = new Set();
try {
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  const mockAddress = mock.address();
  assert.ok(mockAddress && typeof mockAddress !== "string");
  const database = join(directory, "sessions.sqlite");
  const configPath = join(directory, "colonist.yaml");
  await writeFile(
    configPath,
    `apiVersion: cloud-colony/v1\nkind: Colonist\nmetadata:\n  id: session-test\n  description: Test durable sessions.\nmodel:\n  provider: litellm\n  id: mock\n  contextWindow: 65536\n  maxTokens: 1024\n  reasoning: false\n${tracing ? "capabilities:\n  tools:\n    allow: [read]\n" : ""}server:\n  port: 0\nsessions:\n  storage:\n    kind: sqlite\n    path: ${database}\n`,
  );
  const env = {
    ...process.env,
    COLONIST_CONFIG: configPath,
    COLONIST_BASE_URL: undefined,
    LITELLM_BASE_URL: `http://127.0.0.1:${mockAddress.port}/v1`,
    LITELLM_API_KEY: "fixture-key",
    LENS_OTLP_ENDPOINT: tracing ? `http://127.0.0.1:${mockAddress.port}/v1/traces` : undefined,
    LITELLM_TRACING_KEY: tracing ? "session-tracing-key" : undefined,
  };
  const base = resolve("dist/agents/colonist/index.js");
  const versionHeaders = { "content-type": "application/json", "A2A-Version": "1.0" };

  async function startColonist() {
    const child = spawn(process.execPath, [base], {
      cwd: process.cwd(),
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.add(child);
    const exited = once(child, "exit");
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
    return { child, exited, getErrors: () => errors, origin: `http://127.0.0.1:${port}/` };
  }

  async function rpc(origin, method, params, id = method) {
    const response = await fetch(origin, {
      method: "POST",
      headers: versionHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    return await response.json();
  }

  async function send(
    origin,
    messageId,
    text,
    contextId = "",
    referenceTaskIds = [],
    returnImmediately = true,
  ) {
    return await rpc(
      origin,
      "SendMessage",
      {
        message: {
          messageId,
          role: "ROLE_USER",
          parts: [{ text }],
          contextId,
          taskId: "",
          referenceTaskIds,
          extensions: [],
        },
        configuration: { returnImmediately },
      },
      messageId,
    );
  }

  let colonist = await startColonist();
  const accepted = await send(colonist.origin, "recover-me", "hello");
  const receipt = accepted.result?.task;
  assert.ok(receipt?.id, JSON.stringify(accepted));
  assert.equal(receipt.status?.state, "TASK_STATE_SUBMITTED");
  const firstModelRequest = await firstRequest.promise;
  assert.equal(firstModelRequest.messages.filter(({ role }) => role === "user").length, 1);

  const deadline = Date.now() + 10_000;
  let working;
  while (Date.now() < deadline) {
    working = await rpc(
      colonist.origin,
      "GetTask",
      {
        tenant: "",
        id: receipt.id,
        historyLength: 0,
      },
      "working",
    );
    if (working.result?.status?.state === "TASK_STATE_WORKING") break;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
  }
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(database);
  let recordedSubmissionId;
  try {
    const mappingDeadline = Date.now() + 10_000;
    while (Date.now() < mappingDeadline) {
      recordedSubmissionId = db
        .prepare("SELECT submission_id FROM colony_turns WHERE message_id = ?")
        .get("recover-me")?.submission_id;
      if (recordedSubmissionId) break;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
    }
  } finally {
    db.close();
  }
  assert.ok(recordedSubmissionId, "submission mapping was not recorded before recovery");
  if (tracing) {
    const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
    const { openSqliteSessions } = await import(
      pathToFileURL(resolve("dist/runtime/sessions/sqlite.js")).href
    );
    const opened = await openSqliteSessions(database);
    try {
      const submission = await opened.storage.submission(
        Number(recordedSubmissionId),
        BACKGROUND_CONTEXT,
      );
      persistedCarrier = submission?.trace;
      assert.ok(persistedCarrier, "Pi submission did not persist its trace carrier");
    } finally {
      await opened.storage.close(BACKGROUND_CONTEXT);
    }
  }
  colonist.child.kill("SIGKILL");
  await colonist.exited;
  children.delete(colonist.child);
  if (faultMode === "missing-submission") {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(database);
    try {
      assert.equal(
        db.prepare("SELECT COUNT(*) AS count FROM colony_turns WHERE outcome IS NULL").get().count,
        1,
      );
      assert.ok(
        db.prepare("SELECT submission_id FROM colony_turns WHERE message_id = ?").get("recover-me")
          .submission_id,
      );
      db.prepare("UPDATE colony_turns SET submission_id = NULL WHERE message_id = ?").run(
        "recover-me",
      );
    } finally {
      db.close();
    }
  } else {
    assert.ok(faultMode === "recorded" || faultMode === "untraced");
  }
  releaseFirst.resolve();

  colonist = await startColonist();
  const newer = await send(colonist.origin, "newer-turn", "newer turn", receipt.contextId);
  assert.ok(newer.result?.task?.id, JSON.stringify(newer));
  const newerDeadline = Date.now() + 10_000;
  let newerTask;
  while (Date.now() < newerDeadline) {
    newerTask = await rpc(
      colonist.origin,
      "GetTask",
      {
        tenant: "",
        id: newer.result.task.id,
      },
      "newer",
    );
    if (newerTask.result?.status?.state === "TASK_STATE_COMPLETED") break;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
  }
  assert.equal(
    newerTask?.result?.status?.state,
    "TASK_STATE_COMPLETED",
    `requests=${upstreamRequests}: ${JSON.stringify(newerTask)}`,
  );
  assert.equal(newerTask.result.status.message.parts[0].text, "newer answer");
  const client = spawn(
    process.execPath,
    [resolve("dist/cli/a2a-client.js"), colonist.origin, "--resume", receipt.id],
    { cwd: process.cwd(), env, stdio: ["pipe", "pipe", "pipe"] },
  );
  children.add(client);
  const clientExited = once(client, "close");
  let clientOutput = "";
  let clientErrors = "";
  client.stdout.setEncoding("utf8").on("data", (chunk) => {
    clientOutput += chunk;
  });
  client.stderr.setEncoding("utf8").on("data", (chunk) => {
    clientErrors += chunk;
  });
  client.stdin.end("/reply What did you say?\n/quit\n");
  const killedClient = setTimeout(() => client.kill("SIGKILL"), 20_000);
  try {
    assert.deepEqual(await clientExited, [0, null], clientErrors);
  } finally {
    clearTimeout(killedClient);
    children.delete(client);
  }
  assert.equal(clientOutput, "first answer\nreply answer\n");
  const replyReceipt = clientErrors.match(/Task ([0-9a-f-]+); resume with --resume \1/u);
  assert.ok(replyReceipt, clientErrors);
  assert.notEqual(replyReceipt[1], receipt.id);

  const completed = await rpc(
    colonist.origin,
    "GetTask",
    {
      tenant: "",
      id: receipt.id,
    },
    "completed",
  );
  assert.equal(completed.result?.status?.state, "TASK_STATE_COMPLETED");
  const stableAnswerId = completed.result.status.message.messageId;
  assert.ok(stableAnswerId);
  const replied = await rpc(
    colonist.origin,
    "GetTask",
    {
      tenant: "",
      id: replyReceipt[1],
    },
    "replied",
  );
  assert.equal(replied.result?.status?.state, "TASK_STATE_COMPLETED");
  assert.equal(replied.result.status.message.parts[0].text, "reply answer");
  assert.equal(
    upstreamRequests,
    4,
    "interrupted attempt, resumed settlement, newer turn, and reply",
  );

  const duplicates = await Promise.all([
    send(colonist.origin, "recover-me", "hello", receipt.contextId),
    send(colonist.origin, "recover-me", "hello", receipt.contextId),
  ]);
  for (const duplicate of duplicates) {
    assert.equal(duplicate.result?.task?.id, receipt.id);
    assert.equal(duplicate.result?.task?.contextId, receipt.contextId);
    assert.equal(duplicate.result?.task?.status?.message?.messageId, stableAnswerId);
  }
  const changed = await send(colonist.origin, "recover-me", "changed", receipt.contextId);
  assert.ok(changed.error, "reusing a message ID with different text is malformed");
  const missing = await rpc(
    colonist.origin,
    "GetTask",
    { tenant: "", id: "missing-task" },
    "missing",
  );
  assert.ok(missing.error);
  assert.equal(upstreamRequests, 4, "duplicates and malformed retries do not submit model work");

  const unknownReference = await send(
    colonist.origin,
    "unknown-ref",
    "do not run",
    receipt.contextId,
    ["missing-task"],
  );
  assert.ok(unknownReference.error);
  assert.equal(upstreamRequests, 4);

  const unrelated = await send(colonist.origin, "unrelated-context", "unrelated question");
  assert.ok(unrelated.result?.task?.id, JSON.stringify(unrelated));
  const unrelatedDeadline = Date.now() + 10_000;
  let unrelatedTask;
  while (Date.now() < unrelatedDeadline) {
    unrelatedTask = await rpc(
      colonist.origin,
      "GetTask",
      {
        tenant: "",
        id: unrelated.result.task.id,
      },
      "unrelated",
    );
    if (unrelatedTask.result?.status?.state === "TASK_STATE_COMPLETED") break;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
  }
  assert.equal(unrelatedTask?.result?.status?.state, "TASK_STATE_COMPLETED");
  assert.equal(upstreamRequests, tracing ? 6 : 5);
  const unrelatedPayload = await rpc(
    colonist.origin,
    "GetTask",
    {
      tenant: "",
      id: unrelated.result.task.id,
    },
    "unrelated-complete",
  );
  assert.equal(unrelatedPayload.result?.contextId === receipt.contextId, false);

  const foreignReference = await send(
    colonist.origin,
    "foreign-ref",
    "do not run",
    unrelatedTask.result.contextId,
    [receipt.id],
  );
  assert.ok(foreignReference.error);
  const multipleReferences = await send(
    colonist.origin,
    "multiple-refs",
    "do not run",
    receipt.contextId,
    [receipt.id, replyReceipt[1]],
  );
  assert.ok(multipleReferences.error);
  assert.equal(upstreamRequests, tracing ? 6 : 5);

  const pending = await send(
    colonist.origin,
    "pending-target",
    "pending request",
    receipt.contextId,
  );
  assert.ok(pending.result?.task?.id, JSON.stringify(pending));
  await pendingRequest.promise;
  const pendingStatus = await rpc(
    colonist.origin,
    "GetTask",
    { tenant: "", id: pending.result.task.id, historyLength: 0 },
    "pending-status",
  );
  assert.equal(pendingStatus.result?.status?.state, "TASK_STATE_WORKING");
  const pendingReference = await send(
    colonist.origin,
    "pending-ref",
    "do not run",
    receipt.contextId,
    [pending.result.task.id],
  );
  assert.ok(pendingReference.error);
  assert.equal(upstreamRequests, tracing ? 7 : 6);
  releasePending.resolve();
  const pendingDeadline = Date.now() + 10_000;
  let pendingComplete;
  while (Date.now() < pendingDeadline) {
    pendingComplete = await rpc(
      colonist.origin,
      "GetTask",
      { tenant: "", id: pending.result.task.id },
      "pending-complete",
    );
    if (pendingComplete.result?.status?.state === "TASK_STATE_COMPLETED") break;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
  }
  assert.equal(pendingComplete?.result?.status?.state, "TASK_STATE_COMPLETED");

  const failed = await send(colonist.origin, "failed-target", "fail me", receipt.contextId);
  assert.ok(failed.result?.task?.id, JSON.stringify(failed));
  const failedDeadline = Date.now() + 10_000;
  let failedTask;
  while (Date.now() < failedDeadline) {
    failedTask = await rpc(
      colonist.origin,
      "GetTask",
      { tenant: "", id: failed.result.task.id },
      "failed",
    );
    if (failedTask.result?.status?.state === "TASK_STATE_FAILED") break;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
  }
  assert.equal(failedTask?.result?.status?.state, "TASK_STATE_FAILED");
  const failedReference = await send(
    colonist.origin,
    "failed-ref",
    "do not run",
    receipt.contextId,
    [failed.result.task.id],
  );
  assert.ok(failedReference.error);
  assert.equal(upstreamRequests, tracing ? 8 : 7);

  const blocking = await send(
    colonist.origin,
    "blocking-turn",
    "blocking turn",
    receipt.contextId,
    [],
    false,
  );
  const blockingTask = blocking.result?.task;
  assert.equal(blockingTask?.status?.state, "TASK_STATE_COMPLETED", JSON.stringify(blocking));
  assert.equal(blockingTask.status.message.parts[0].text, "persisted answer");
  assert.equal(upstreamRequests, tracing ? 9 : 8);

  const unknownResume = spawn(
    process.execPath,
    [resolve("dist/cli/a2a-client.js"), colonist.origin, "--resume", "not-a-task"],
    { cwd: process.cwd(), env, stdio: ["pipe", "pipe", "pipe"] },
  );
  children.add(unknownResume);
  const unknownResumeExited = once(unknownResume, "close");
  let unknownResumeOutput = "";
  let unknownResumeErrors = "";
  unknownResume.stdout.setEncoding("utf8").on("data", (chunk) => {
    unknownResumeOutput += chunk;
  });
  unknownResume.stderr.setEncoding("utf8").on("data", (chunk) => {
    unknownResumeErrors += chunk;
  });
  unknownResume.stdin.end("must not be accepted\n");
  const unknownResumeDeadline = setTimeout(() => unknownResume.kill("SIGKILL"), 5_000);
  try {
    assert.deepEqual(await unknownResumeExited, [1, null], unknownResumeErrors);
  } finally {
    clearTimeout(unknownResumeDeadline);
    children.delete(unknownResume);
  }
  assert.equal(unknownResumeOutput, "");
  assert.equal(upstreamRequests, tracing ? 9 : 8, "unknown resume IDs do not accept queued input");

  // Tools suppress provisional text until settlement, so streaming previews are exercised without them.
  if (faultMode === "untraced") {
    const streamPost = (id, method, params, signal) =>
      fetch(colonist.origin, {
        method: "POST",
        headers: { ...versionHeaders, Accept: "text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal,
      });
    const openStream = async (id, method, params, signal) => {
      const response = await streamPost(id, method, params, signal);
      assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/u);
      const reader = createSseReader(response);
      const first = await nextStreamEvent(reader, `${method} initial Task`);
      assert.equal(first.id, id);
      assert.ok(first.result?.task, JSON.stringify(first));
      return { reader, events: [first], task: first.result.task };
    };
    const streamMessage = (messageId, contextId = "") => ({
      message: {
        messageId,
        role: "ROLE_USER",
        parts: [{ text: "durable stream" }],
        contextId,
        taskId: "",
        referenceTaskIds: [],
        extensions: [],
      },
      configuration: { historyLength: 0 },
    });

    const previousRequestCount = upstreamRequests;
    const controller = new AbortController();
    let firstStream;
    let resumedStream;
    try {
      firstStream = await openStream(
        "durable-stream-first",
        "SendStreamingMessage",
        streamMessage("durable-stream-message"),
        controller.signal,
      );
      const task = firstStream.task;
      assert.ok(task.id && task.contextId);
      assert.ok(
        ["TASK_STATE_SUBMITTED", "TASK_STATE_WORKING"].includes(task.status.state),
        JSON.stringify(task),
      );
      assert.equal((task.history ?? []).length, 0, "historyLength: 0 applies to the first Task");
      await withinDeadline(durableStreamRequest.promise, "durable upstream generation");
      const preview = await receiveUntil(
        firstStream.reader,
        firstStream.events,
        (event) => event.result?.artifactUpdate && !event.result.artifactUpdate.lastChunk,
        "durable provisional artifact",
      );
      assert.equal(preview.result.artifactUpdate.taskId, task.id);
      assert.match(preview.result.artifactUpdate.artifact.parts[0].text, /^durable/u);
      controller.abort();
      await firstStream.reader.cancel().catch(() => undefined);
      const resumeClient = spawn(
        process.execPath,
        [
          resolve(process.cwd(), "dist/cli/a2a-client.js"),
          colonist.origin,
          "--stream",
          "--resume",
          task.id,
        ],
        { cwd: process.cwd(), env, stdio: ["pipe", "pipe", "pipe"] },
      );
      children.add(resumeClient);
      const resumeClientExited = once(resumeClient, "close");
      const resumeClientReady = Promise.withResolvers();
      let resumeClientOutput = "";
      let resumeClientErrors = "";
      resumeClient.stdout.setEncoding("utf8").on("data", (chunk) => {
        resumeClientOutput += chunk;
      });
      resumeClient.stderr.setEncoding("utf8").on("data", (chunk) => {
        resumeClientErrors += chunk;
        if (
          resumeClientErrors.includes(task.id) &&
          /TASK_STATE_(?:SUBMITTED|WORKING)/u.test(resumeClientErrors)
        ) {
          resumeClientReady.resolve();
        }
      });
      resumeClient.stdin.end("/quit\n");
      await withinDeadline(resumeClientReady.promise, "streaming CLI task resubscription");

      resumedStream = await openStream("durable-stream-subscribe", "SubscribeToTask", {
        tenant: "",
        id: task.id,
      });
      const resumed = resumedStream;
      assert.equal(resumed.task.id, task.id);
      assert.equal(resumed.task.contextId, task.contextId);
      releaseDurableStream.resolve();
      const completedEvent = await receiveUntil(
        resumed.reader,
        resumed.events,
        (event) => event.result?.statusUpdate?.status?.state === "TASK_STATE_COMPLETED",
        "resubscribed durable completion",
      );
      await receiveToEnd(resumed.reader, resumed.events, "durable SubscribeToTask EOF");
      assert.deepEqual(
        await withinDeadline(resumeClientExited, "streaming CLI resume exit", 20_000),
        [0, null],
        resumeClientErrors,
      );
      assert.equal(resumeClientOutput, "durable answer\n");
      children.delete(resumeClient);
      assert.equal(completedEvent.result.statusUpdate.taskId, task.id);
      assert.ok(resumed.events.every((event) => event.id === "durable-stream-subscribe"));
      const artifactUpdates = resumed.events.flatMap((event) =>
        event.result?.artifactUpdate ? [event.result.artifactUpdate] : [],
      );
      let assembled = "";
      for (const update of artifactUpdates) {
        assert.equal(update.taskId, task.id);
        assert.equal(update.artifact.artifactId, task.id);
        const partText = update.artifact.parts.map((part) => part.text ?? "").join("");
        assembled = update.append ? assembled + partText : partText;
      }
      assert.equal(assembled, "durable answer");
      assert.equal(artifactUpdates.filter((update) => update.lastChunk).length, 1);
      const firstResubscribeArtifact = resumed.events.find((event) => event.result?.artifactUpdate)
        ?.result.artifactUpdate;
      assert.ok(firstResubscribeArtifact);
      assert.notEqual(firstResubscribeArtifact.append, true);
      assert.equal(
        firstResubscribeArtifact.artifact.parts[0].text,
        "durable answer",
        "A new subscriber assembles from its own full-answer update",
      );
      const completionIndex = resumed.events.findIndex(
        (event) => event.result?.statusUpdate?.status?.state === "TASK_STATE_COMPLETED",
      );
      const finalArtifactIndex = resumed.events.findIndex(
        (event) => event.result?.artifactUpdate?.lastChunk,
      );
      assert.ok(finalArtifactIndex >= 0 && finalArtifactIndex < completionIndex);

      const persisted = await rpc(
        colonist.origin,
        "GetTask",
        { tenant: "", id: task.id },
        "durable-stream-get",
      );
      const persistedTask = persisted.result;
      assert.equal(persistedTask?.status?.state, "TASK_STATE_COMPLETED");
      assert.equal(persistedTask.status.message.parts[0].text, "durable answer");
      assert.equal(persistedTask.artifacts[0].parts[0].text, "durable answer");

      const duplicateResponse = await streamPost(
        "durable-stream-duplicate",
        "SendStreamingMessage",
        streamMessage("durable-stream-message", task.contextId),
      );
      assert.match(duplicateResponse.headers.get("content-type") ?? "", /text\/event-stream/u);
      const duplicateReader = createSseReader(duplicateResponse);
      const duplicateEvents = [];
      await receiveToEnd(duplicateReader, duplicateEvents, "completed duplicate stream EOF");
      assert.equal(duplicateEvents.length, 1, JSON.stringify(duplicateEvents));
      assert.equal(duplicateEvents[0].result.task.id, task.id);
      assert.equal(duplicateEvents[0].result.task.status.state, "TASK_STATE_COMPLETED");
      assert.equal(duplicateEvents[0].result.task.artifacts[0].parts[0].text, "durable answer");

      const unknownSubscription = await streamPost("durable-stream-unknown", "SubscribeToTask", {
        tenant: "",
        id: "unknown-stream-task",
      });
      const unknownResult = await unknownSubscription.json();
      assert.ok(unknownResult.error, JSON.stringify(unknownResult));
      assert.equal(
        upstreamRequests,
        previousRequestCount + 1,
        "Resubscription, completed duplicates, and unknown IDs do not rerun the model",
      );
    } finally {
      controller.abort();
      releaseDurableStream.resolve();
      await firstStream?.reader.cancel().catch(() => undefined);
      await resumedStream?.reader.cancel().catch(() => undefined);
    }
  }
  colonist.child.kill("SIGTERM");
  assert.deepEqual(await colonist.exited, [0, null], colonist.getErrors());
  children.delete(colonist.child);
  if (tracing) {
    const deadline = Date.now() + 5_000;
    while (
      Date.now() < deadline &&
      !spans.some(
        ({ name, attributes }) =>
          name === "session-test" &&
          attributes.some(
            ({ key, value }) =>
              key === "gen_ai.input.messages" && value.stringValue?.includes("blocking turn"),
          ),
      )
    ) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
    }
    const value = (span, key) =>
      span.attributes.find((attribute) => attribute.key === key)?.value.stringValue;
    const rootFor = (text) =>
      spans.find(
        (span) =>
          span.name === "session-test" &&
          value(span, "gen_ai.input.messages")?.includes(`"content":"${text}"`),
      );
    const hello = rootFor("hello");
    assert.ok(hello, `Missing hello agent root: ${JSON.stringify(spans)}`);
    const identity = createHash("sha256")
      .update("cloud-colony.session-turn:")
      .update(receipt.id)
      .digest("hex");
    assert.equal(hello.traceId, identity.slice(0, 32));
    assert.equal(hello.spanId, identity.slice(32, 48));
    assert.deepEqual(persistedCarrier, { traceId: hello.traceId, spanId: hello.spanId });
    assert.equal(hello.parentSpanId, undefined);
    assert.equal(hello.status.code, 1);
    assert.ok(value(hello, "gen_ai.output.messages")?.includes("first answer"));
    const resumedChat = spans.find(
      (span) =>
        span.name === "pi.ai.request" &&
        span.traceId === hello.traceId &&
        span.parentSpanId === hello.spanId,
    );
    assert.ok(resumedChat, `Missing resumed chat child: ${JSON.stringify(spans)}`);
    const toolRoot = rootFor("unrelated question");
    assert.ok(toolRoot);
    const toolTrace = spans.filter(
      (span) => span.traceId === toolRoot.traceId && span.parentSpanId === toolRoot.spanId,
    );
    assert.ok(toolTrace.filter(({ name }) => name === "pi.ai.request").length >= 2);
    assert.ok(
      toolTrace.some(
        (span) =>
          span.name === "read" &&
          value(span, "gen_ai.operation.name") === "execute_tool" &&
          value(span, "gen_ai.tool.call.id") === "call-read",
      ),
    );
    const newer = rootFor("newer turn");
    assert.ok(newer && newer.spanId !== hello.spanId);
    const failed = rootFor("fail me");
    assert.equal(failed?.status.code, 2);
    assert.ok(failed?.status.message?.includes("model.maxTokens"));
    assert.ok(
      spans.some(
        (span) =>
          span.name === "pi.ai.request" &&
          span.traceId === failed.traceId &&
          span.parentSpanId === failed.spanId,
      ),
    );
    assert.ok(colonist.getErrors().includes("HTTP 503"), colonist.getErrors());
  } else {
    assert.equal(traceRequests, 0);
  }
} finally {
  releaseFirst.resolve();
  releaseDurableStream.resolve();
  releasePending.resolve();
  for (const child of children) child.kill("SIGKILL");
  await Promise.all([...children].map((child) => once(child, "exit").catch(() => undefined)));
  mock.closeAllConnections();
  await new Promise((resolveClose) => mock.close(resolveClose));
  await rm(directory, { recursive: true, force: true });
}
