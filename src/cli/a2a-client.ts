import { randomUUID } from "node:crypto";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { type Part, Role, type SendMessageResult, type Task, TaskState } from "@a2a-js/sdk";
import { type Client, ClientFactory } from "@a2a-js/sdk/client";

const OPERATION_TIMEOUT_MS = 45_000;
const POLL_INTERVAL_MS = 250;

const TERMINAL_STATES = new Set([
  TaskState.TASK_STATE_COMPLETED,
  TaskState.TASK_STATE_FAILED,
  TaskState.TASK_STATE_CANCELED,
  TaskState.TASK_STATE_REJECTED,
]);

function responseText(result: SendMessageResult): string {
  const parts: Part[] =
    "messageId" in result
      ? result.parts
      : [
          ...(result.status?.message?.parts ?? []),
          ...result.artifacts.flatMap(({ parts }) => parts),
        ];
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

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const origin = args[0];
  const resumeId = args[1] === "--resume" ? args[2] : undefined;
  const usage = "Usage: pnpm a2a:client <agent-base-url> [--resume <task-id>]";
  if (!origin || (args.length > 1 && (!resumeId || args.length !== 3))) {
    throw new Error(usage);
  }

  const client = await new ClientFactory().createFromUrl(origin);
  const terminal = Boolean(stdin.isTTY && stdout.isTTY);

  let contextId = "";
  let replyTaskId = "";
  let taskId = "";

  const interrupted = new AbortController();
  if (resumeId) {
    const onResumeSigint = () => interrupted.abort();
    process.once("SIGINT", onResumeSigint);
    try {
      const task = await settledTask(client, resumeId, interrupted.signal);
      if (task.status?.state === TaskState.TASK_STATE_COMPLETED) {
        contextId = task.contextId;
        replyTaskId = task.id;
        stdout.write(`${responseText(task)}\n`);
      } else {
        console.error(responseText(task));
        process.exitCode = 1;
        return;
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
    const result = await client.sendMessage(
      {
        tenant: "",
        message: {
          messageId: randomUUID(),
          contextId,
          taskId: referenceTaskIds.length ? "" : taskId,
          role: Role.ROLE_USER,
          parts: [
            {
              content: { $case: "text", value: text },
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
      },
      {
        signal: AbortSignal.any([interrupted.signal, AbortSignal.timeout(OPERATION_TIMEOUT_MS)]),
      },
    );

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
