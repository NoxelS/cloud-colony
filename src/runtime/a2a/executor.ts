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
import { PEER_NAME, PEER_ORIGIN_METADATA } from "../capabilities/peers/client.js";
import type { IncomingTurn } from "../sessions/repository.js";
import type { SessionTasks } from "../sessions/service.js";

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
    peerOrigin: string | undefined,
    configuration: SendMessageConfiguration | undefined,
  ): Promise<Task> {
    const replyTaskId = await replyTarget(message, tasks);
    const turn: IncomingTurn = {
      messageId: message.messageId,
      text,
      ...(message.contextId ? { contextId: message.contextId } : {}),
      ...(replyTaskId ? { replyTaskId } : {}),
      ...(peerOrigin ? { peerOrigin } : {}),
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
      // Forwarding was removed because the model now decides whether to consult a peer. Reject the
      // old metadata explicitly instead of silently answering differently.
      if (carriesRemovedDelegate(metadata, message.metadata)) {
        throw new RequestMalformedError(
          "metadata.delegate was removed: a colonist's model decides whether to consult a peer with the speak_to_colonist tool. Send a normal A2A message and let the model answer.",
        );
      }
      const peerOrigin = peerOriginOf(metadata, message.metadata);
      if (message.taskId || (!sessions && message.referenceTaskIds.length)) {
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

      if (sessions) return localSend(sessions, message, text, peerOrigin, configuration);

      const answer = await reply({ text, message, ...(peerOrigin ? { peerOrigin } : {}) });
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
