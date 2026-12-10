import { randomUUID } from "node:crypto";
import {
  type AgentCard,
  type Message,
  Role,
  type SendMessageConfiguration,
  type Task,
  TaskState,
} from "@a2a-js/sdk";
import {
  ContentTypeNotSupportedError,
  ExtendedAgentCardNotConfiguredError,
  PushNotificationNotSupportedError,
  RequestMalformedError,
  TaskNotFoundError,
  UnsupportedOperationError,
} from "@a2a-js/sdk/errors";
import type { A2ARequestHandler } from "@a2a-js/sdk/server";
import { delegateFrom } from "../capabilities/peers/directory.js";
import type { IncomingTurn } from "../sessions/repository.js";
import type { SessionTasks } from "../sessions/service.js";

/**
 * A text message and the two places a caller can attach metadata to it. `SendMessage.params.metadata`
 * is the documented one; `message.metadata` travels with older callers.
 */
export interface TextRequest {
  readonly text: string;
  readonly message: Message;
  readonly metadata: Record<string, unknown> | undefined;
}

export function createTextMessageHandler(
  card: AgentCard,
  reply: (request: TextRequest) => Promise<string>,
  sessions?: SessionTasks,
): A2ARequestHandler {
  async function taskNotFound(): Promise<never> {
    throw new TaskNotFoundError();
  }

  async function pushNotSupported(): Promise<never> {
    throw new PushNotificationNotSupportedError();
  }

  /**
   * Validate a reply target against the durable projection: the task must exist, be finished, and
   * belong to the caller's context. The worker derives the quoted text from `replyTaskId`, so the
   * caller's own text cannot redirect the quote to a newer answer.
   */
  async function replyTarget(message: Message, tasks: SessionTasks): Promise<string | undefined> {
    const [targetId, ...extra] = message.referenceTaskIds;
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

  async function localSend(
    tasks: SessionTasks,
    message: Message,
    text: string,
    configuration: SendMessageConfiguration | undefined,
  ): Promise<Task> {
    const replyTaskId = await replyTarget(message, tasks);
    const turn: IncomingTurn = {
      messageId: message.messageId,
      text,
      ...(message.contextId ? { contextId: message.contextId } : {}),
      ...(replyTaskId ? { replyTaskId } : {}),
    };
    const task = await tasks.send(turn, configuration?.returnImmediately === true);
    return configuration?.historyLength === 0 ? { ...task, history: [] } : task;
  }

  return {
    async getAgentCard() {
      return card;
    },
    async getAuthenticatedExtendedAgentCard() {
      throw new ExtendedAgentCardNotConfiguredError();
    },
    async sendMessage({ message, metadata, configuration }) {
      if (!message?.messageId || message.role !== Role.ROLE_USER || !message.parts.length) {
        throw new RequestMalformedError(
          "Send a user message with an ID and at least one text part.",
        );
      }
      // A peer delegation is not a local Pi submission: it keeps the request/response path and its
      // reference rules. Detect it first so a local turn never calls a peer.
      const delegated = delegateFrom(metadata, message.metadata).kind !== "none";
      if (message.taskId || ((!sessions || delegated) && message.referenceTaskIds.length)) {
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

      if (sessions && !delegated) return localSend(sessions, message, text, configuration);

      const answer = await reply({ text, message, metadata });
      return {
        messageId: randomUUID(),
        contextId: message.contextId || randomUUID(),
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
    sendMessageStream() {
      throw new UnsupportedOperationError("Streaming is not supported.");
    },
    async getTask({ id, historyLength }) {
      if (!sessions) throw new TaskNotFoundError();
      const task = await sessions.get(id);
      if (!task) throw new TaskNotFoundError();
      return historyLength === 0 ? { ...task, history: [] } : task;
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
    resubscribe() {
      throw new TaskNotFoundError();
    },
    createTaskPushNotificationConfig: pushNotSupported,
    getTaskPushNotificationConfig: pushNotSupported,
    listTaskPushNotificationConfigs: pushNotSupported,
    deleteTaskPushNotificationConfig: pushNotSupported,
  };
}
