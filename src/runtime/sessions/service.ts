import { Role, type Task, TaskState } from "@a2a-js/sdk";
import { ModelRequestError } from "../llm/client.js";
import type { IncomingTurn, SessionRepository, Turn } from "./repository.js";

export interface SessionTasks {
  send(input: IncomingTurn, returnImmediately: boolean): Promise<Task>;
  get(id: string): Promise<Task | undefined>;
}

type Waiter = { readonly resolve: (turn: Turn) => void; readonly reject: (error: unknown) => void };

export type SessionGenerate = (turn: Turn) => Promise<string>;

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

  function wake(contextId: string): void {
    if (drains.has(contextId)) {
      wakeAgain.add(contextId);
      return;
    }
    const running = drain(contextId)
      .catch((error: unknown) => {
        failedContexts.add(contextId);
        console.error(
          `Session worker stopped for ${contextId}: ${error instanceof Error ? error.message : "unexpected error"}`,
        );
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
      let answer: string;
      try {
        const target = turn.replyTaskId ? await repository.task(turn.replyTaskId) : undefined;
        if (turn.replyTaskId && target?.outcome?.kind !== "completed") {
          throw new Error("Session reply target is missing or not completed.");
        }
        const text = target?.outcome
          ? `Replying to this earlier assistant message:\n${JSON.stringify(target.outcome.text)}\n\n${turn.text}`
          : turn.text;
        answer = await generate({ ...turn, text });
      } catch (error) {
        runningMessages.delete(turn.messageId);
        if (!(error instanceof ModelRequestError)) throw error;
        await repository.finish(turn.messageId, { kind: "failed", text: error.message });
        const finished = await repository.task(turn.taskId);
        if (finished)
          for (const waiter of waiters.get(turn.messageId) ?? []) waiter.resolve(finished);
        waiters.delete(turn.messageId);
        waiterContexts.delete(turn.messageId);
        continue;
      }
      await repository.finish(turn.messageId, { kind: "completed", text: answer });
      runningMessages.delete(turn.messageId);
      const finished = await repository.task(turn.taskId);
      if (finished)
        for (const waiter of waiters.get(turn.messageId) ?? []) waiter.resolve(finished);
      waiters.delete(turn.messageId);
      waiterContexts.delete(turn.messageId);
    }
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
      artifacts: [],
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

  return {
    async start() {
      for (const id of await repository.pendingContexts()) wake(id);
    },
    async send(input, returnImmediately) {
      if (input.contextId && failedContexts.has(input.contextId)) {
        throw new Error("This session worker stopped; restart the colonist to recover it.");
      }
      const turn = await repository.admit(input);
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
      return turn && task(turn);
    },
  };
}
