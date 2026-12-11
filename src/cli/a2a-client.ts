import { randomUUID } from "node:crypto";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { type Part, Role, type SendMessageResult, type Task, TaskState } from "@a2a-js/sdk";
import { AgentCardResolver, type Client, ClientFactory } from "@a2a-js/sdk/client";

const OPERATION_TIMEOUT_MS = 45_000;
const POLL_INTERVAL_MS = 250;

const TERMINAL_STATES = new Set([
  TaskState.TASK_STATE_COMPLETED,
  TaskState.TASK_STATE_FAILED,
  TaskState.TASK_STATE_CANCELED,
  TaskState.TASK_STATE_REJECTED,
]);

function responseText(result: SendMessageResult): string {
  let parts: Part[];
  if ("messageId" in result) {
    parts = result.parts;
  } else {
    const statusParts = result.status?.message?.parts ?? [];
    const statusText = statusParts
      .flatMap(({ content }) => (content?.$case === "text" ? [content.value] : []))
      .join("\n");
    parts = [
      ...statusParts,
      ...result.artifacts
        .filter(
          ({ parts: artifactParts }) =>
            artifactParts
              .flatMap(({ content }) => (content?.$case === "text" ? [content.value] : []))
              .join("\n") !== statusText,
        )
        .flatMap(({ parts: artifactParts }) => artifactParts),
    ];
  }
  const text = parts
    .flatMap(({ content }) => (content?.$case === "text" ? [content.value] : []))
    .join("\n");
  if (text) return text;
  if ("messageId" in result) return "(No text in the response.)";
  const state = result.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED;
  return `Task ${result.id}: ${TaskState[state]}`;
}

/**
 * Polls a durable task until it is terminal. Each request keeps the caller's interrupt signal and
 * its own deadline; once interrupted, no further request is sent.
 */
async function settledTask(client: Client, id: string, interrupted: AbortSignal): Promise<Task> {
  for (;;) {
    if (interrupted.aborted) throw new Error("Interrupted.");
    const task = await client.getTask(
      { id, tenant: "", historyLength: 0 },
      { signal: AbortSignal.any([interrupted, AbortSignal.timeout(OPERATION_TIMEOUT_MS)]) },
    );
    if (TERMINAL_STATES.has(task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED)) return task;
    await delay(POLL_INTERVAL_MS, undefined, { signal: interrupted });
  }
}

function partsText(parts: Part[], separator = ""): string {
  return parts
    .flatMap(({ content }) => (content?.$case === "text" ? [content.value] : []))
    .join(separator);
}

function stateName(state: TaskState | undefined): string {
  return state === undefined ? "TASK_STATE_UNSPECIFIED" : (TaskState[state] ?? String(state));
}

function statusMessage(status: Task["status"]): string {
  return partsText(status?.message?.parts ?? [], "\n").trim();
}

async function resubscribedTask(
  client: Client,
  id: string,
  interrupted: AbortSignal,
): Promise<Task> {
  const options = {
    signal: AbortSignal.any([interrupted, AbortSignal.timeout(OPERATION_TIMEOUT_MS)]),
  };
  let latestTask: Task | undefined;
  let latestStatus: Task["status"];
  const artifacts = new Map<string, Task["artifacts"][number]>();
  const printed = new Map<string, string>();
  let wroteText = false;
  const writeArtifact = (artifact: Task["artifacts"][number], append: boolean): void => {
    const text = partsText(artifact.parts);
    const previous = printed.get(artifact.artifactId);
    if (append) {
      printed.set(artifact.artifactId, (previous ?? "") + text);
      if (text) stdout.write(text);
    } else {
      printed.set(artifact.artifactId, text);
      if (previous === undefined || text.startsWith(previous)) {
        stdout.write(previous === undefined ? text : text.slice(previous.length));
      } else if (text !== previous) {
        if (wroteText) stdout.write("\n");
        console.error("Result revised:");
        stdout.write(text);
      }
    }
    if (text) wroteText = true;
    const previousArtifact = artifacts.get(artifact.artifactId);
    artifacts.set(
      artifact.artifactId,
      append && previousArtifact
        ? { ...artifact, parts: [...previousArtifact.parts, ...artifact.parts] }
        : artifact,
    );
  };
  const printStatus = (task: Task, status: Task["status"], initial: boolean): void => {
    console.error(
      `Task ${task.id} [${stateName(status?.state)}]${statusMessage(status) ? `: ${statusMessage(status)}` : ""}${
        initial && task.history.length ? `; resume with --resume ${task.id}` : ""
      }`,
    );
  };

  try {
    for await (const { payload } of client.resubscribeTask({ id, tenant: "" }, options)) {
      if (!payload) continue;
      if (payload.$case === "task") {
        latestTask = payload.value;
        latestStatus = payload.value.status;
        printStatus(payload.value, latestStatus, true);
        for (const artifact of payload.value.artifacts) writeArtifact(artifact, false);
      } else if (payload.$case === "statusUpdate") {
        const update = payload.value;
        latestStatus = update.status;
        if (latestTask) latestTask.status = update.status;
        console.error(
          `Task ${update.taskId} [${stateName(update.status?.state)}]${
            statusMessage(update.status) ? `: ${statusMessage(update.status)}` : ""
          }`,
        );
      } else if (payload.$case === "artifactUpdate" && payload.value.artifact) {
        writeArtifact(payload.value.artifact, payload.value.append);
      }
    }
  } catch {
    // A task can settle between GetTask and SubscribeToTask; fetch its durable terminal snapshot.
    const task = await client.getTask({ id, tenant: "", historyLength: 0 }, options);
    if (!TERMINAL_STATES.has(task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED))
      throw new Error("The task stream ended unexpectedly.");
    latestTask = task;
    latestStatus = task.status;
    for (const artifact of task.artifacts) writeArtifact(artifact, false);
  }

  if (!latestTask) throw new Error("The task stream ended without a task.");
  latestTask.status = latestStatus ?? latestTask.status;
  latestTask.artifacts = [...artifacts.values()];
  if (latestTask.status?.state !== TaskState.TASK_STATE_COMPLETED) {
    throw new Error(statusMessage(latestTask.status) || "The task did not complete.");
  }
  const artifactText = [...artifacts.values()].map(({ parts }) => partsText(parts)).join("\n");
  if (!wroteText) stdout.write(responseText(latestTask));
  else {
    const statusText = statusMessage(latestTask.status);
    if (statusText && statusText !== artifactText) stdout.write(statusText);
  }
  stdout.write("\n");
  return latestTask;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const origin = args[0];
  const usage = "Usage: pnpm a2a:client <agent-base-url> [--stream] [--resume <task-id>]";
  if (!origin || origin.startsWith("--")) throw new Error(usage);

  let streamRequested = false;
  let resumeId: string | undefined;
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--stream") {
      if (streamRequested) throw new Error(usage);
      streamRequested = true;
    } else if (arg === "--resume") {
      const taskId = args[index + 1];
      if (resumeId !== undefined || !taskId || taskId.startsWith("--")) throw new Error(usage);
      resumeId = taskId;
      index += 1;
    } else {
      throw new Error(usage);
    }
  }

  const card = await AgentCardResolver.default.resolve(origin);
  const client = await new ClientFactory().createFromAgentCard(card);
  const useStream = streamRequested && card.capabilities?.streaming === true;
  const terminal = Boolean(stdin.isTTY && stdout.isTTY);

  let contextId = "";
  let replyTaskId = "";
  let taskId = "";

  const interrupted = new AbortController();
  if (resumeId) {
    const onResumeSigint = () => interrupted.abort();
    process.once("SIGINT", onResumeSigint);
    try {
      const current = useStream
        ? await client.getTask(
            { id: resumeId, tenant: "", historyLength: 0 },
            {
              signal: AbortSignal.any([
                interrupted.signal,
                AbortSignal.timeout(OPERATION_TIMEOUT_MS),
              ]),
            },
          )
        : undefined;
      const task =
        current && !TERMINAL_STATES.has(current.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED)
          ? await resubscribedTask(client, resumeId, interrupted.signal)
          : (current ?? (await settledTask(client, resumeId, interrupted.signal)));
      if (task.status?.state !== TaskState.TASK_STATE_COMPLETED) {
        console.error(responseText(task));
        process.exitCode = 1;
        return;
      }
      contextId = task.contextId;
      replyTaskId = task.id;
      if (
        !useStream ||
        current === undefined ||
        TERMINAL_STATES.has(current.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED)
      ) {
        stdout.write(`${responseText(task)}\n`);
      }
    } catch (error) {
      if (!interrupted.signal.aborted) {
        console.error(error instanceof Error ? error.message : "A2A request failed.");
        process.exitCode = 1;
      }
      return;
    } finally {
      process.off("SIGINT", onResumeSigint);
    }
  }

  async function sendTurn(text: string, referenceTaskIds: string[]): Promise<void> {
    const request = {
      tenant: "",
      message: {
        messageId: randomUUID(),
        contextId,
        taskId: referenceTaskIds.length ? "" : taskId,
        role: Role.ROLE_USER,
        parts: [
          {
            content: { $case: "text" as const, value: text },
            mediaType: "text/plain",
            filename: "",
            metadata: undefined,
          },
        ],
        referenceTaskIds,
        extensions: [],
        metadata: undefined,
      },
      configuration: {
        acceptedOutputModes: [],
        taskPushNotificationConfig: undefined,
        returnImmediately: true,
      },
      metadata: undefined,
    };
    const options = {
      signal: AbortSignal.any([interrupted.signal, AbortSignal.timeout(OPERATION_TIMEOUT_MS)]),
    };

    if (useStream) {
      let firstTask: Task | undefined;
      let latestTask: Task | undefined;
      let latestStatus: Task["status"];
      let finalState: TaskState | undefined;
      let bareMessage = false;
      let durableHistory = false;
      let wroteText = false;
      const artifactText = new Map<string, string>();

      const writeArtifact = (artifact: Task["artifacts"][number], append: boolean): void => {
        const text = partsText(artifact.parts);
        const previous = artifactText.get(artifact.artifactId);
        if (append) {
          artifactText.set(artifact.artifactId, (previous ?? "") + text);
          if (text) {
            stdout.write(text);
            wroteText = true;
          }
        } else {
          artifactText.set(artifact.artifactId, text);
          if (previous === undefined || text.startsWith(previous)) {
            const suffix = previous === undefined ? text : text.slice(previous.length);
            if (suffix) {
              stdout.write(suffix);
              wroteText = true;
            }
          } else if (text !== previous) {
            if (wroteText) stdout.write("\n");
            console.error("Result revised:");
            stdout.write(text);
            wroteText = Boolean(text) || wroteText;
          }
        }
      };

      const printStatus = (id: string, status: Task["status"], resumeHint = false): void => {
        const message = statusMessage(status);
        console.error(
          `Task ${id} [${stateName(status?.state)}]${message ? `: ${message}` : ""}${
            resumeHint ? `; resume with --resume ${id}` : ""
          }`,
        );
      };

      for await (const { payload } of client.sendMessageStream(request, options)) {
        if (!payload) continue;
        switch (payload.$case) {
          case "task": {
            const task = payload.value;
            const initial = firstTask === undefined;
            if (initial) {
              firstTask = task;
              durableHistory = task.history.length > 0;
            }
            latestTask = task;
            latestStatus = task.status;
            taskId = task.id;
            if (task.contextId && task.contextId !== contextId && contextId) replyTaskId = "";
            contextId = task.contextId || contextId;
            printStatus(task.id, task.status, initial && durableHistory);
            for (const artifact of task.artifacts) writeArtifact(artifact, false);
            finalState = task.status?.state;
            break;
          }
          case "message": {
            if (firstTask) break;
            const message = payload.value;
            if (message.contextId !== contextId) replyTaskId = "";
            contextId = message.contextId || contextId;
            taskId = "";
            stdout.write(responseText(message));
            wroteText = true;
            bareMessage = true;
            break;
          }
          case "statusUpdate": {
            const update = payload.value;
            latestStatus = update.status;
            finalState = update.status?.state;
            taskId = update.taskId || taskId;
            contextId = update.contextId || contextId;
            if (latestTask) latestTask.status = update.status;
            printStatus(update.taskId || taskId, update.status);
            break;
          }
          case "artifactUpdate": {
            const update = payload.value;
            taskId = update.taskId || taskId;
            contextId = update.contextId || contextId;
            if (update.artifact) writeArtifact(update.artifact, update.append);
            break;
          }
        }
      }

      const completed =
        (bareMessage && finalState === undefined) || finalState === TaskState.TASK_STATE_COMPLETED;
      if (!completed) {
        if (!TERMINAL_STATES.has(finalState ?? TaskState.TASK_STATE_UNSPECIFIED)) {
          console.error("A2A stream ended before the task completed.");
        }
        if (!terminal) process.exitCode = 1;
        return;
      }

      if (!bareMessage && !wroteText) {
        const fallback = latestTask ? responseText(latestTask) : statusMessage(latestStatus);
        if (fallback) stdout.write(fallback);
      }
      stdout.write("\n");
      if (latestTask?.contextId) contextId = latestTask.contextId;
      if (latestTask?.id) taskId = latestTask.id;
      if (durableHistory) replyTaskId = latestTask?.id ?? firstTask?.id ?? replyTaskId;
      return;
    }

    const result = await client.sendMessage(request, options);

    // A stateless or peer reply is a bare Message; its stdout and context handling stay unchanged.
    if ("messageId" in result) {
      if (result.contextId !== contextId) replyTaskId = "";
      contextId = result.contextId;
      taskId = "";
      stdout.write(`${responseText(result)}\n`);
      return;
    }

    console.error(`Task ${result.id}; resume with --resume ${result.id}`);
    const task = await settledTask(client, result.id, interrupted.signal);
    contextId = task.contextId || contextId;
    if (task.status?.state === TaskState.TASK_STATE_COMPLETED) {
      replyTaskId = task.id;
      stdout.write(`${responseText(task)}\n`);
      return;
    }
    console.error(responseText(task));
    if (!terminal) process.exitCode = 1;
  }

  const lines = createInterface({ input: stdin, output: stdout, terminal, prompt: "you> " });
  lines.on("SIGINT", () => {
    interrupted.abort();
    lines.close();
  });

  try {
    if (terminal) lines.prompt();
    for await (const line of lines) {
      const text = line.trim();
      if (text === "/quit" || interrupted.signal.aborted) break;
      if (text) {
        const isReply = text === "/reply" || text.startsWith("/reply ");
        const replyText = isReply ? text.slice("/reply".length).trim() : "";
        if (isReply && !replyText) {
          console.error("Usage: /reply <text>");
        } else if (isReply && !replyTaskId) {
          console.error("No completed task to reply to.");
        } else {
          try {
            await sendTurn(isReply ? replyText : text, isReply ? [replyTaskId] : []);
          } catch (error) {
            if (interrupted.signal.aborted) break;
            console.error(error instanceof Error ? error.message : "A2A request failed.");
            if (!terminal) process.exitCode = 1;
          }
        }
      }
      if (terminal) lines.prompt();
    }
  } finally {
    lines.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Could not start the A2A client.");
  process.exitCode = 1;
});
