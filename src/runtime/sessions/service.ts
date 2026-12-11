import { randomUUID } from "node:crypto";
import { type Message, Role, type Task, TaskState } from "@a2a-js/sdk";
import { resultArtifact } from "../a2a/artifact.js";
import { type ExecutionObserver, type ExecutionUpdate, ModelRequestError } from "../llm/client.js";
import type { IncomingTurn, SessionRepository, Turn } from "./repository.js";

export type SessionTaskUpdate = { readonly kind: "task"; readonly task: Task } | ExecutionUpdate;
type SessionTaskListener = (update: SessionTaskUpdate) => void;

export interface SessionTasks {
  send(
    input: IncomingTurn,
    returnImmediately: boolean,
    onAdmitted?: (task: Task) => void,
  ): Promise<Task>;
  get(id: string): Promise<Task | undefined>;
  observe(id: string, listener: SessionTaskListener): () => void;
}

type Waiter = { readonly resolve: (turn: Turn) => void; readonly reject: (error: unknown) => void };
export type SessionGenerate = (turn: Turn, observe?: ExecutionObserver) => Promise<string>;

export function createSessionService(
  repository: SessionRepository,
  generate: SessionGenerate,
): SessionTasks & { start(): Promise<void> } {
  const drains = new Map<string, Promise<void>>();
  const wakeAgain = new Set<string>();
  const waiters = new Map<string, Set<Waiter>>();
  const waiterContexts = new Map<string, string>();
  const runningMessages = new Set<string>();
  const failedContexts = new Set<string>();
  const listeners = new Map<string, Set<SessionTaskListener>>();
  const observedTurns = new Map<string, Promise<Turn | undefined>>();

  function removeListener(id: string, listener: SessionTaskListener): void {
    const pending = listeners.get(id);
    pending?.delete(listener);
    if (!pending?.size) {
      listeners.delete(id);
      observedTurns.delete(id);
    }
  }

  function clearListeners(id: string): void {
    listeners.delete(id);
    observedTurns.delete(id);
  }

  function publish(id: string, update: SessionTaskUpdate): void {
    for (const listener of [...(listeners.get(id) ?? [])]) {
      try {
        listener(update);
      } catch {
        removeListener(id, listener);
      }
    }
  }

  function observe(id: string, listener: SessionTaskListener): () => void {
    let pending = listeners.get(id);
    if (!pending) {
      pending = new Set();
      listeners.set(id, pending);
      observedTurns.set(
        id,
        repository.task(id).catch(() => undefined),
      );
    }
    pending.add(listener);
    return () => removeListener(id, listener);
  }

  function task(turn: Turn): Task {
    const state = turn.outcome
      ? turn.outcome.kind === "completed"
        ? TaskState.TASK_STATE_COMPLETED
        : TaskState.TASK_STATE_FAILED
      : turn.submissionId || runningMessages.has(turn.messageId)
        ? TaskState.TASK_STATE_WORKING
        : TaskState.TASK_STATE_SUBMITTED;
    return {
      id: turn.taskId,
      contextId: turn.contextId,
      status: {
        state,
        timestamp: turn.updatedAt,
        message: turn.outcome
          ? {
              messageId: turn.answerMessageId,
              contextId: turn.contextId,
              taskId: turn.taskId,
              role: Role.ROLE_AGENT,
              parts: [
                {
                  content: { $case: "text" as const, value: turn.outcome.text },
                  mediaType: "text/plain",
                  filename: "",
                  metadata: undefined,
                },
              ],
              extensions: [],
              referenceTaskIds: [],
              metadata: undefined,
            }
          : undefined,
      },
      artifacts:
        turn.outcome?.kind === "completed" ? [resultArtifact(turn.taskId, turn.outcome.text)] : [],
      history: [
        {
          messageId: turn.messageId,
          contextId: turn.contextId,
          taskId: turn.taskId,
          role: Role.ROLE_USER,
          parts: [
            {
              content: { $case: "text" as const, value: turn.text },
              mediaType: "text/plain",
              filename: "",
              metadata: undefined,
            },
          ],
          extensions: [],
          referenceTaskIds: turn.replyTaskId ? [turn.replyTaskId] : [],
          metadata: undefined,
        },
      ],
      metadata: undefined,
    };
  }

  function agentMessage(turn: Turn, text: string): Message {
    return {
      messageId: randomUUID(),
      contextId: turn.contextId,
      taskId: turn.taskId,
      role: Role.ROLE_AGENT,
      parts: [
        {
          content: { $case: "text", value: text },
          mediaType: "text/plain",
          filename: "",
          metadata: undefined,
        },
      ],
      extensions: [],
      referenceTaskIds: [],
      metadata: undefined,
    };
  }

  async function notifyFinished(messageId: string, taskId: string): Promise<void> {
    const finished = await repository.task(taskId);
    if (finished) publish(taskId, { kind: "task", task: task(finished) });
    if (finished) for (const waiter of waiters.get(messageId) ?? []) waiter.resolve(finished);
    waiters.delete(messageId);
    waiterContexts.delete(messageId);
    clearListeners(taskId);
  }

  async function failObserved(contextId: string): Promise<void> {
    for (const taskId of [...listeners.keys()]) {
      const turn = await observedTurns.get(taskId);
      if (!turn || turn.contextId !== contextId || turn.outcome) continue;
      const snapshot = task(turn);
      publish(taskId, {
        kind: "task",
        task: {
          ...snapshot,
          status: {
            ...snapshot.status,
            state: TaskState.TASK_STATE_FAILED,
            timestamp: new Date().toISOString(),
            message: agentMessage(turn, "The task failed."),
          },
        },
      });
      clearListeners(taskId);
    }
  }

  function wake(contextId: string): void {
    if (failedContexts.has(contextId)) return;
    if (drains.has(contextId)) {
      wakeAgain.add(contextId);
      return;
    }
    const running = drain(contextId)
      .catch(async (error: unknown) => {
        failedContexts.add(contextId);
        console.error(
          `Session worker stopped for ${contextId}: ${error instanceof Error ? error.message : "unexpected error"}`,
        );
        await failObserved(contextId);
        for (const [messageId, pending] of waiters) {
          if (waiterContexts.get(messageId) !== contextId) continue;
          for (const waiter of pending) waiter.reject(error);
          waiters.delete(messageId);
          waiterContexts.delete(messageId);
        }
      })
      .finally(() => {
        drains.delete(contextId);
        if (wakeAgain.delete(contextId) && !failedContexts.has(contextId)) wake(contextId);
      });
    drains.set(contextId, running);
  }

  async function drain(contextId: string): Promise<void> {
    while (true) {
      const turn = await repository.nextPending(contextId);
      if (!turn) return;
      runningMessages.add(turn.messageId);
      publish(turn.taskId, { kind: "task", task: task(turn) });
      let answer: string;
      try {
        const target = turn.replyTaskId ? await repository.task(turn.replyTaskId) : undefined;
        if (turn.replyTaskId && target?.outcome?.kind !== "completed") {
          throw new Error("Session reply target is missing or not completed.");
        }
        const text = target?.outcome
          ? `Replying to this earlier assistant message:\n${JSON.stringify(target.outcome.text)}\n\n${turn.text}`
          : turn.text;
        const observe: ExecutionObserver | undefined = listeners.get(turn.taskId)?.size
          ? (update) => publish(turn.taskId, update)
          : undefined;
        answer = await generate({ ...turn, text }, observe);
      } catch (error) {
        runningMessages.delete(turn.messageId);
        if (!(error instanceof ModelRequestError)) throw error;
        await repository.finish(turn.messageId, { kind: "failed", text: error.message });
        await notifyFinished(turn.messageId, turn.taskId);
        continue;
      }
      await repository.finish(turn.messageId, { kind: "completed", text: answer });
      runningMessages.delete(turn.messageId);
      await notifyFinished(turn.messageId, turn.taskId);
    }
  }

  return {
    async start() {
      for (const id of await repository.pendingContexts()) wake(id);
    },
    async send(input, returnImmediately, onAdmitted) {
      if (input.contextId && failedContexts.has(input.contextId)) {
        throw new Error("This session worker stopped; restart the colonist to recover it.");
      }
      const turn = await repository.admit(input);
      if (!turn.outcome && failedContexts.has(turn.contextId)) {
        throw new Error("This session worker stopped; restart the colonist to recover it.");
      }
      try {
        onAdmitted?.(task(turn));
      } catch (error) {
        if (!turn.outcome) wake(turn.contextId);
        throw error;
      }
      if (!turn.outcome && !returnImmediately) {
        let pending = waiters.get(turn.messageId);
        if (!pending) {
          pending = new Set();
          waiters.set(turn.messageId, pending);
        }
        waiterContexts.set(turn.messageId, turn.contextId);
        const settled = Promise.withResolvers<Turn>();
        const waiter = { resolve: settled.resolve, reject: settled.reject };
        pending.add(waiter);
        wake(turn.contextId);
        const current = await repository.task(turn.taskId);
        if (current?.outcome) {
          pending.delete(waiter);
          if (!pending.size) {
            waiters.delete(turn.messageId);
            waiterContexts.delete(turn.messageId);
          }
          return task(current);
        }
        return task(await settled.promise);
      }
      if (!turn.outcome) wake(turn.contextId);
      return task(turn);
    },
    async get(id) {
      const turn = await repository.task(id);
      if (turn && !turn.outcome && failedContexts.has(turn.contextId)) {
        throw new Error("This session worker stopped; restart the colonist to recover it.");
      }
      return turn && task(turn);
    },
    observe,
  };
}
