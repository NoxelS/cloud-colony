import { randomUUID } from "node:crypto";
import {
  type AgentCard,
  type Message,
  Role,
  type SendMessageConfiguration,
  type StreamResponse,
  type Task,
  type TaskArtifactUpdateEvent,
  TaskState,
  type TaskStatusUpdateEvent,
} from "@a2a-js/sdk";
import {
  ContentTypeNotSupportedError,
  ExtendedAgentCardNotConfiguredError,
  PushNotificationNotSupportedError,
  RequestMalformedError,
  TaskNotFoundError,
  UnsupportedOperationError,
} from "@a2a-js/sdk/errors";
import type { A2ARequestHandler, ServerCallContext } from "@a2a-js/sdk/server";
import { PEER_NAME, PEER_ORIGIN_METADATA } from "../capabilities/peers/client.js";
import {
  type ExecutionObserver,
  type GenerateTextOptions,
  ModelRequestError,
} from "../llm/client.js";
import type { IncomingTurn } from "../sessions/repository.js";
import type { SessionTasks, SessionTaskUpdate } from "../sessions/service.js";
import { resultArtifact } from "./artifact.js";
import { STREAM_SIGNAL_KEY } from "./server.js";

type ReplyOptions = Pick<GenerateTextOptions, "signal" | "observe">;
type TextReply = (request: TextRequest, options?: ReplyOptions) => Promise<string>;
type UpdateQueue = AsyncIterableIterator<SessionTaskUpdate> & {
  push(update: SessionTaskUpdate): void;
  dispose(discard?: boolean): void;
};

/**
 * A text message and the only metadata the executor acts on: the colonist that asked this turn.
 * The caller's raw metadata is never forwarded to a model or a peer.
 */
export interface TextRequest {
  readonly text: string;
  readonly message: Message;
  readonly peerOrigin?: string;
}

/** The metadata value a peer-origin request carries, wherever the caller attached it. */
function peerOriginOf(requestMetadata: unknown, messageMetadata: unknown): string | undefined {
  const value =
    metadataValue(requestMetadata, PEER_ORIGIN_METADATA) ??
    metadataValue(messageMetadata, PEER_ORIGIN_METADATA);
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !PEER_NAME.test(value)) {
    throw new RequestMalformedError(
      `${PEER_ORIGIN_METADATA} must name a colonist using lowercase letters, digits, and hyphens.`,
    );
  }
  return value;
}

function metadataValue(metadata: unknown, key: string): unknown {
  if (metadata === null || typeof metadata !== "object") return undefined;
  return (metadata as Record<string, unknown>)[key];
}

/** True when either documented metadata location still carries the removed forwarding key. */
function carriesRemovedDelegate(requestMetadata: unknown, messageMetadata: unknown): boolean {
  return (
    metadataValue(requestMetadata, "delegate") !== undefined ||
    metadataValue(messageMetadata, "delegate") !== undefined
  );
}

function isTerminal(task: Task): boolean {
  return (
    task.status?.state === TaskState.TASK_STATE_COMPLETED ||
    task.status?.state === TaskState.TASK_STATE_FAILED
  );
}

function signalFrom(context?: ServerCallContext): AbortSignal | undefined {
  return context?.state.get(STREAM_SIGNAL_KEY) as AbortSignal | undefined;
}

function agentMessage(taskId: string, contextId: string, text: string): Message {
  return {
    messageId: randomUUID(),
    contextId,
    taskId,
    role: Role.ROLE_AGENT,
    parts: [
      {
        content: { $case: "text", value: text },
        filename: "",
        mediaType: "text/plain",
        metadata: undefined,
      },
    ],
    extensions: [],
    referenceTaskIds: [],
    metadata: undefined,
  };
}

function updateQueue(signal?: AbortSignal): UpdateQueue {
  const pending: SessionTaskUpdate[] = [];
  let done = false;
  let wake: (() => void) | undefined;
  const finish = (discard: boolean) => {
    if (discard) pending.length = 0;
    done = true;
    const resolve = wake;
    wake = undefined;
    resolve?.();
  };
  const abort = () => finish(true);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const queue: UpdateQueue = {
    async next() {
      while (!pending.length && !done) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      return pending.length
        ? { done: false, value: pending.shift() as SessionTaskUpdate }
        : { done: true, value: undefined };
    },
    async return() {
      queue.dispose(true);
      return { done: true, value: undefined };
    },
    [Symbol.asyncIterator]() {
      return this;
    },
    push(update) {
      if (done) return;
      const last = pending.at(-1);
      if (update.kind === "text" && last?.kind === "text") pending[pending.length - 1] = update;
      else pending.push(update);
      const resolve = wake;
      wake = undefined;
      resolve?.();
    },
    dispose(discard = false) {
      finish(discard);
      signal?.removeEventListener("abort", abort);
    },
  };
  return queue;
}

function taskResponse(task: Task): StreamResponse {
  return { payload: { $case: "task", value: task } };
}

function statusResponse(task: Task, status: TaskStatusUpdateEvent["status"]): StreamResponse {
  return {
    payload: {
      $case: "statusUpdate",
      value: { taskId: task.id, contextId: task.contextId, status, metadata: undefined },
    },
  };
}

function artifactResponse(
  task: Task,
  text: string,
  append: boolean,
  lastChunk: boolean,
): StreamResponse {
  const event: TaskArtifactUpdateEvent = {
    taskId: task.id,
    contextId: task.contextId,
    artifact: resultArtifact(task.id, text),
    append,
    lastChunk,
    metadata: undefined,
  };
  return { payload: { $case: "artifactUpdate", value: event } };
}

function artifactText(artifact: Task["artifacts"][number] | undefined): string {
  return (artifact?.parts ?? [])
    .map((part) => (part.content?.$case === "text" ? part.content.value : ""))
    .join("");
}

async function* taskStream(
  initial: Task,
  updates: UpdateQueue,
  durable: boolean,
  start?: () => void,
  detach?: () => void,
): AsyncGenerator<StreamResponse, void, undefined> {
  let lastText: string | undefined;
  let lastState = initial.status?.state;
  try {
    yield taskResponse(initial);
    if (isTerminal(initial)) return;
    start?.();
    for await (const update of updates) {
      if (update.kind === "task") {
        const status = update.task.status;
        if (!status) continue;
        if (status.state === TaskState.TASK_STATE_COMPLETED) {
          const artifact = update.task.artifacts?.[0];
          if (artifact) {
            const text = artifactText(artifact);
            if (lastText !== undefined && text.startsWith(lastText) && text !== lastText) {
              yield artifactResponse(initial, text.slice(lastText.length), true, true);
            } else {
              yield artifactResponse(initial, text, false, true);
            }
            lastText = text;
          }
        }
        const streamStatus =
          durable && status.state === TaskState.TASK_STATE_COMPLETED
            ? { ...status, message: undefined }
            : status;
        if (status.state !== lastState || status.message) {
          yield statusResponse(initial, streamStatus);
        }
        lastState = status.state;
        if (isTerminal(update.task)) return;
        continue;
      }
      if (update.kind === "tool") {
        const message = agentMessage(
          initial.id,
          initial.contextId,
          update.phase === "started" ? "Running a tool." : "Tool finished.",
        );
        yield statusResponse(initial, {
          state: TaskState.TASK_STATE_WORKING,
          timestamp: new Date().toISOString(),
          message,
        });
        lastState = TaskState.TASK_STATE_WORKING;
        continue;
      }
      if (update.kind === "result-chunks") {
        let previous = 0;
        for (const end of update.ends) {
          if (!Number.isInteger(end) || end <= previous || end >= update.text.length) continue;
          const text = update.text.slice(0, end);
          previous = end;
          if (text === lastText) continue;
          const append = lastText !== undefined && text.startsWith(lastText);
          const chunk =
            lastText !== undefined && text.startsWith(lastText)
              ? text.slice(lastText.length)
              : text;
          yield artifactResponse(initial, chunk, append, false);
          lastText = text;
        }
        continue;
      }
      if (update.text === lastText) continue;
      const append = lastText !== undefined && update.text.startsWith(lastText);
      const chunk =
        lastText !== undefined && update.text.startsWith(lastText)
          ? update.text.slice(lastText.length)
          : update.text;
      yield artifactResponse(initial, chunk, append, false);
      lastText = update.text;
    }
  } finally {
    updates.dispose(true);
    detach?.();
  }
}

interface TransientTask {
  task: Task;
  readonly controller: AbortController;
  readonly listeners: Set<(update: SessionTaskUpdate) => void>;
  started: boolean;
  settled: boolean;
}

function publishTransient(record: TransientTask, update: SessionTaskUpdate): void {
  for (const listener of [...record.listeners]) listener(update);
}

function userHistory(message: Message, taskId: string, contextId: string, text: string): Message {
  return {
    messageId: message.messageId,
    contextId,
    taskId,
    role: Role.ROLE_USER,
    parts: [
      {
        content: { $case: "text", value: text },
        filename: "",
        mediaType: "text/plain",
        metadata: undefined,
      },
    ],
    extensions: [],
    referenceTaskIds: [],
    metadata: undefined,
  };
}

function transientTask(message: Message, text: string, taskId: string, contextId: string): Task {
  return {
    id: taskId,
    contextId,
    status: {
      state: TaskState.TASK_STATE_SUBMITTED,
      timestamp: new Date().toISOString(),
      message: undefined,
    },
    artifacts: [],
    history: [userHistory(message, taskId, contextId, text)],
    metadata: undefined,
  };
}

function withHistory(task: Task, historyLength: number | undefined): Task {
  return historyLength === 0 ? { ...task, history: [] } : task;
}

function startTransient(
  record: TransientTask,
  request: TextRequest,
  reply: TextReply,
  tasks: Map<string, TransientTask>,
  signal?: AbortSignal,
): void {
  if (record.started || record.settled) return;
  record.started = true;
  if (signal?.aborted || record.controller.signal.aborted || !record.listeners.size) return;
  record.task = {
    ...record.task,
    status: {
      state: TaskState.TASK_STATE_WORKING,
      timestamp: new Date().toISOString(),
      message: undefined,
    },
  };
  publishTransient(record, { kind: "task", task: record.task });
  const observe: ExecutionObserver = (update) => {
    if (tasks.get(record.task.id) === record) publishTransient(record, update);
  };
  void (async () => {
    try {
      const answer = await reply(request, {
        signal: record.controller.signal,
        observe,
      });
      if (tasks.get(record.task.id) !== record) return;
      record.task = {
        ...record.task,
        status: {
          state: TaskState.TASK_STATE_COMPLETED,
          timestamp: new Date().toISOString(),
          message: undefined,
        },
        artifacts: [resultArtifact(record.task.id, answer)],
      };
      record.settled = true;
      publishTransient(record, { kind: "task", task: record.task });
    } catch (error) {
      if (tasks.get(record.task.id) !== record) return;
      const text = error instanceof ModelRequestError ? error.message : "The task failed.";
      record.task = {
        ...record.task,
        status: {
          state: TaskState.TASK_STATE_FAILED,
          timestamp: new Date().toISOString(),
          message: agentMessage(record.task.id, record.task.contextId, text),
        },
      };
      record.settled = true;
      publishTransient(record, { kind: "task", task: record.task });
    } finally {
      if (tasks.get(record.task.id) === record) tasks.delete(record.task.id);
    }
  })();
}

/**
 * Validate a reply target against the durable projection: the task must exist, be finished, and
 * belong to the caller's context. The worker derives the quoted text from `replyTaskId`, so the
 * caller's own text cannot redirect the quote to a newer answer.
 */
export function createTextMessageHandler(
  card: AgentCard,
  reply: TextReply,
  sessions?: SessionTasks,
): A2ARequestHandler {
  const transientTasks = new Map<string, TransientTask>();

  async function taskNotFound(): Promise<never> {
    throw new TaskNotFoundError();
  }

  async function pushNotSupported(): Promise<never> {
    throw new PushNotificationNotSupportedError();
  }

  function prepareMessage(
    message: Message | undefined,
    metadata: Record<string, unknown> | undefined,
  ): TextRequest {
    if (
      !message ||
      !message.messageId ||
      message.role !== Role.ROLE_USER ||
      !Array.isArray(message.parts) ||
      !message.parts.length
    ) {
      throw new RequestMalformedError("Send a user message with an ID and at least one text part.");
    }
    // Forwarding was removed because the model now decides whether to consult a peer. Reject the
    // old metadata explicitly instead of silently answering differently.
    if (carriesRemovedDelegate(metadata, message.metadata)) {
      throw new RequestMalformedError(
        "metadata.delegate was removed: a colonist's model decides whether to consult a peer with the speak_to_colonist tool. Send a normal A2A message and let the model answer.",
      );
    }
    const peerOrigin = peerOriginOf(metadata, message.metadata);
    const references = message.referenceTaskIds ?? [];
    if (message.taskId || (!sessions && references.length)) {
      throw new TaskNotFoundError();
    }
    const parts = message.parts.map(({ content, mediaType }) => {
      if (content?.$case !== "text" || (mediaType && mediaType !== "text/plain")) {
        throw new ContentTypeNotSupportedError("Only plain text parts are supported.");
      }
      return content.value;
    });
    const text = parts.join("\n").trim();
    if (!text) throw new RequestMalformedError("Send a non-empty text message.");
    return { text, message, ...(peerOrigin ? { peerOrigin } : {}) };
  }

  async function replyTarget(message: Message, tasks: SessionTasks): Promise<string | undefined> {
    const [targetId, ...extra] = message.referenceTaskIds ?? [];
    if (extra.length) throw new RequestMalformedError("Reply to at most one task.");
    if (!targetId) return undefined;
    if (!message.contextId) {
      throw new RequestMalformedError("A reply needs the contextId of the task it references.");
    }
    const target = await tasks.get(targetId);
    if (
      !target ||
      target.contextId !== message.contextId ||
      target.status?.state !== TaskState.TASK_STATE_COMPLETED
    ) {
      throw new TaskNotFoundError();
    }
    return target.id;
  }

  async function incomingTurn(
    message: Message,
    text: string,
    tasks: SessionTasks,
    peerOrigin: string | undefined,
  ): Promise<IncomingTurn> {
    const replyTaskId = await replyTarget(message, tasks);
    return {
      messageId: message.messageId,
      text,
      ...(message.contextId ? { contextId: message.contextId } : {}),
      ...(replyTaskId ? { replyTaskId } : {}),
      ...(peerOrigin ? { peerOrigin } : {}),
    };
  }

  async function localSend(
    tasks: SessionTasks,
    message: Message,
    text: string,
    peerOrigin: string | undefined,
    configuration: SendMessageConfiguration | undefined,
  ): Promise<Task> {
    const turn = await incomingTurn(message, text, tasks, peerOrigin);
    const task = await tasks.send(turn, configuration?.returnImmediately === true);
    return withHistory(task, configuration?.historyLength);
  }

  function detachTransient(
    record: TransientTask,
    listener: (update: SessionTaskUpdate) => void,
  ): void {
    record.listeners.delete(listener);
    if (!record.settled && !record.listeners.size) {
      if (transientTasks.get(record.task.id) === record) transientTasks.delete(record.task.id);
      record.controller.abort();
    }
  }

  return {
    async getAgentCard() {
      return card;
    },
    async getAuthenticatedExtendedAgentCard() {
      throw new ExtendedAgentCardNotConfiguredError();
    },
    async sendMessage({ message, metadata, configuration }) {
      const request = prepareMessage(message, metadata);
      if (sessions) {
        return localSend(
          sessions,
          request.message,
          request.text,
          request.peerOrigin,
          configuration,
        );
      }
      const answer = await reply(request);
      return {
        messageId: randomUUID(),
        contextId: request.message.contextId || randomUUID(),
        taskId: "",
        role: Role.ROLE_AGENT,
        parts: [
          {
            content: { $case: "text", value: answer },
            filename: "",
            mediaType: "",
            metadata: undefined,
          },
        ],
        extensions: [],
        referenceTaskIds: [],
        metadata: undefined,
      };
    },
    async *sendMessageStream({ message, metadata, configuration }, context) {
      const request = prepareMessage(message, metadata);
      const signal = signalFrom(context);
      if (signal?.aborted) return;

      if (sessions) {
        const turn = await incomingTurn(
          request.message,
          request.text,
          sessions,
          request.peerOrigin,
        );
        const updates = updateQueue(signal);
        let detach = () => {};
        let initial: Task;
        try {
          initial = await sessions.send(turn, true, (admitted) => {
            if (!isTerminal(admitted)) {
              detach = sessions.observe(admitted.id, (update) => updates.push(update));
            }
          });
        } catch (error) {
          detach();
          updates.dispose(true);
          throw error;
        }
        yield* taskStream(
          withHistory(initial, configuration?.historyLength),
          updates,
          true,
          undefined,
          detach,
        );
        return;
      }

      const id = randomUUID();
      const currentContextId = request.message.contextId || randomUUID();
      const task = transientTask(request.message, request.text, id, currentContextId);
      const record: TransientTask = {
        task,
        controller: new AbortController(),
        listeners: new Set(),
        started: false,
        settled: false,
      };
      transientTasks.set(id, record);
      const updates = updateQueue(signal);
      const listener = (update: SessionTaskUpdate) => updates.push(update);
      record.listeners.add(listener);
      const detach = () => detachTransient(record, listener);
      yield* taskStream(
        withHistory(task, configuration?.historyLength),
        updates,
        false,
        () => startTransient(record, request, reply, transientTasks, signal),
        detach,
      );
    },
    async getTask({ id, historyLength }) {
      const transient = transientTasks.get(id)?.task;
      if (transient) return withHistory(transient, historyLength);
      if (!sessions) throw new TaskNotFoundError();
      const task = await sessions.get(id);
      if (!task) throw new TaskNotFoundError();
      return withHistory(task, historyLength);
    },
    cancelTask: taskNotFound,
    async listTasks({ pageSize }) {
      if (sessions) {
        throw new UnsupportedOperationError(
          "Listing tasks is not supported with durable sessions.",
        );
      }
      return { tasks: [], nextPageToken: "", pageSize: pageSize ?? 50, totalSize: 0 };
    },
    async *resubscribe({ id }, context) {
      const signal = signalFrom(context);
      const updates = updateQueue(signal);
      const transient = transientTasks.get(id);
      if (transient) {
        const listener = (update: SessionTaskUpdate) => updates.push(update);
        transient.listeners.add(listener);
        yield* taskStream(transient.task, updates, false, undefined, () =>
          detachTransient(transient, listener),
        );
        return;
      }
      if (!sessions) {
        updates.dispose(true);
        throw new TaskNotFoundError();
      }
      const detach = sessions.observe(id, (update) => updates.push(update));
      try {
        const current = await sessions.get(id);
        if (!current) throw new TaskNotFoundError();
        if (isTerminal(current)) {
          throw new UnsupportedOperationError("Subscribing to a terminal task is not supported.");
        }
        yield* taskStream(current, updates, true, undefined, detach);
      } catch (error) {
        detach();
        updates.dispose(true);
        throw error;
      }
    },
    createTaskPushNotificationConfig: pushNotSupported,
    getTaskPushNotificationConfig: pushNotSupported,
    listTaskPushNotificationConfigs: pushNotSupported,
    deleteTaskPushNotificationConfig: pushNotSupported,
  };
}
