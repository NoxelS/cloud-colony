import type { Context } from "@earendil-works/chord/context";
import { withoutAbortSignal } from "@earendil-works/chord/context";
import type { Model, MutableModels } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  type Conversation,
  type ConversationId,
  createRegistry,
  defineDoc,
  defineDocFamily,
  defineExtension,
  Harness,
  type InputSubmissionDraft,
  type JsonObject,
  MemoryStorage,
  type SettledSubmissionRecord,
  type Storage,
  type Submission,
  type SubmissionId,
  section,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { SPEAK_TOOL_NAME } from "../capabilities/peers/tool.js";
import type { SessionRepository, Turn } from "../sessions/repository.js";
import type { RuntimeLimitsConfig } from "./limits.js";
import type { ResolvedModelSettings } from "./model-settings.js";
import {
  COLONY_SECTION,
  composePrompt,
  OPERATOR_SECTION,
  type PromptSnapshot,
  peerCallerNote,
  promptExtension,
  withPeerCallerNote,
} from "./prompt.js";
import type { PromptStore } from "./prompt-source.js";
import { recordPeerOrigin, TurnCallerDoc } from "./turn-context.js";

function textPart(content: string) {
  return { type: "text", content };
}
interface StoredTurnPrompt extends JsonObject {
  messageId: string;
  base: string;
  operator: string | null;
  source: string;
  digest: string;
  version: number | null;
  environment: string | null;
}

const TurnPromptDoc = defineDoc<StoredTurnPrompt>({
  kind: "cloud-colony.turn-prompt",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({
    messageId: "",
    base: "",
    operator: null,
    source: "none",
    digest: "",
    version: null,
    environment: null,
  }),
  checkpointWhen: () => true,
});

const ConversationAdmissionDoc = defineDocFamily({
  kind: "cloud-colony.conversation-admission",
  version: 1,
  scope: "session",
  family: true,
  initial: (seed: { conversationId: number }) => ({ conversationId: seed.conversationId }),
  checkpointWhen: () => true,
});

function harnessSettings(runtime: RuntimeLimitsConfig) {
  return {
    stream: {
      timeoutMs: runtime.stream.timeoutMs,
      maxRetries: runtime.stream.maxRetries,
      maxRetryDelayMs: runtime.stream.maxRetryDelayMs,
    },
    retry: {
      enabled: runtime.retry.enabled,
      maxRetries: runtime.retry.maxRetries,
      baseDelayMs: runtime.retry.baseDelayMs,
      maxAgentDelayMs: runtime.retry.maxAgentDelayMs,
    },
    compaction: {
      enabled: runtime.compaction.enabled,
      reserveTokens: runtime.compaction.reserveTokens,
      keepRecentTokens: runtime.compaction.keepRecentTokens,
    },
  };
}

function promptTelemetry(
  context: Context,
  snapshot: Pick<
    PromptSnapshot,
    "base" | "operator" | "source" | "digest" | "version" | "environment"
  >,
  text: string,
): void {
  context.telemetry.setAttributes({
    "gen_ai.system_instructions": JSON.stringify([textPart(composePrompt(snapshot))]),
    "gen_ai.input.messages": JSON.stringify([{ role: "user", parts: [textPart(text)] }]),
    "cloud_colony.prompt.source": snapshot.source,
    "cloud_colony.prompt.digest": snapshot.digest,
    ...(snapshot.version === undefined ? {} : { "cloud_colony.prompt.version": snapshot.version }),
    ...(snapshot.environment === undefined
      ? {}
      : { "cloud_colony.prompt.environment": snapshot.environment }),
  });
}

async function settledAnswer(
  conversation: Conversation,
  settled: SettledSubmissionRecord,
  model: Model<"openai-completions">,
  context: Context,
): Promise<string> {
  if (settled.status !== "done") throw unanswered(settled);
  if (settled.type !== "input") {
    throw new ModelRequestError("The model did not answer (unexpected entry).");
  }
  const entry = await conversation.commit(
    (tx) => tx.entry(AssistantEntry, settled.answer),
    context,
  );
  const message = entry?.model?.[0];
  const answer =
    message?.role === "assistant"
      ? message.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("")
          .trim()
      : "";
  const stopReason = message?.role === "assistant" ? message.stopReason : "missing";
  const toolCall =
    message?.role === "assistant" && message.content.some((block) => block.type === "toolCall");
  context.telemetry.setAttributes({
    "gen_ai.response.finish_reasons": JSON.stringify([stopReason]),
    "cloud_colony.model.finish_reason": stopReason,
  });
  if (stopReason === "error") {
    throw new ModelRequestError(
      "The model request failed before completing. Check the LiteLLM model and the configured limits.",
    );
  }
  if (stopReason === "aborted") {
    throw new ModelRequestError("The model request was aborted before it finished.");
  }
  if (stopReason === "length") {
    if (answer) {
      return `${answer}\n\n[Response truncated: the model reached model.maxTokens=${String(model.maxTokens)} before finishing. Raise model.maxTokens or lower runtime.compaction.reserveTokens.]`;
    }
    if (toolCall) {
      throw new ModelRequestError(
        `The model reached model.maxTokens=${String(model.maxTokens)} while emitting a tool call, so the call was not executed. Raise model.maxTokens or lower runtime.compaction.reserveTokens.`,
      );
    }
    throw new ModelRequestError(
      `The model reached model.maxTokens=${String(model.maxTokens)} before returning text. Raise model.maxTokens.`,
    );
  }
  if (!answer) throw new ModelRequestError("The agent returned no text.");
  context.telemetry.setAttributes({
    "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [textPart(answer)] }]),
  });
  return answer;
}

async function turnPrompt(
  conversation: Conversation,
  messageId: string,
  prompts: Pick<PromptStore, "snapshot">,
  context: Context,
): Promise<StoredTurnPrompt> {
  return await conversation.commit(async (tx) => {
    const doc = await tx.doc(TurnPromptDoc, conversation.id);
    if (doc.messageId !== messageId) {
      const snapshot = prompts.snapshot();
      doc.messageId = messageId;
      doc.base = snapshot.base;
      doc.operator = snapshot.operator ?? null;
      doc.source = snapshot.source;
      doc.digest = snapshot.digest;
      doc.version = snapshot.version ?? null;
      doc.environment = snapshot.environment ?? null;
    }
    return {
      messageId: doc.messageId,
      base: doc.base,
      operator: doc.operator,
      source: doc.source,
      digest: doc.digest,
      version: doc.version,
      environment: doc.environment,
    };
  }, context);
}

/** The section key of the per-turn peer-caller note. */
const PEER_CALLER_SECTION = "peer-caller";

/**
 * The durable prompt: the stored base, the per-turn caller note, and the operator overlay. The
 * note renders from the turn-caller document, so a recovered turn reproduces it without storing
 * the note itself or a chain.
 */
function durablePromptExtension(peersAvailable: boolean) {
  return defineExtension({
    name: "cloud-colony.prompt",
    sections: [
      section(
        COLONY_SECTION,
        async (input, context) =>
          (await input.read.snapshot(TurnPromptDoc, input.conversationId, context))?.base,
        { tag: false },
      ),
      section(
        PEER_CALLER_SECTION,
        async (input, context) => {
          if (!peersAvailable) return undefined;
          const caller = await input.read.snapshot(TurnCallerDoc, input.conversationId, context);
          return caller?.peerOrigin ? peerCallerNote(caller.peerOrigin) : undefined;
        },
        { tag: false },
      ),
      section(
        OPERATOR_SECTION,
        async (input, context) =>
          (await input.read.snapshot(TurnPromptDoc, input.conversationId, context))?.operator ??
          undefined,
        { tag: false },
      ),
    ],
  });
}

function persistedId(value: string | number, label: string): number {
  const id = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error(`${label} is invalid.`);
  return id;
}

export interface SessionGenerator {
  generate(turn: Turn): Promise<string>;
  close(): Promise<void>;
}

/** A model failure a caller may report verbatim: it names the limit to change, never a credential. */
export class ModelRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelRequestError";
  }
}

export interface GenerateTextContext {
  readonly context: Context;
  /** The incoming A2A text: the actual user message, not a fixed probe. */
  readonly text: string;
  /** The colonist that asked this turn, when the request came from a peer. */
  readonly peerOrigin?: string;
}

export type GenerateText = (options: GenerateTextContext) => Promise<string>;

/** Why the model produced no answer. Only the reason and the timeout hint reach the caller. */
function unanswered(settled: SettledSubmissionRecord): ModelRequestError {
  const detail = typeof settled.detail === "string" ? settled.detail : "";
  if (/timed out|timeout|aborted/i.test(detail)) {
    return new ModelRequestError("The model request timed out. Raise runtime.stream.timeoutMs.");
  }
  return new ModelRequestError(
    `The model did not answer (${settled.reason}). Check the LiteLLM model access and runtime.stream.timeoutMs.`,
  );
}

export function createTextGenerator(
  models: MutableModels,
  model: Model<"openai-completions">,
  prompts: Pick<PromptStore, "snapshot">,
  tools: readonly ToolRegistration[],
  settings: ResolvedModelSettings,
  runtime: RuntimeLimitsConfig,
): GenerateText {
  const peersAvailable = tools.some(({ name }) => name === SPEAK_TOOL_NAME);
  return async function generate({
    context,
    text,
    peerOrigin,
  }: GenerateTextContext): Promise<string> {
    const snapshot = withPeerCallerNote(prompts.snapshot(), peerOrigin, peersAvailable);
    const registry = createRegistry();
    registry.install(promptExtension(snapshot));
    if (tools.length)
      registry.install(defineExtension({ name: "cloud-colony.tools", tools: [...tools] }));
    const harness = await Harness.open(
      new MemoryStorage(),
      {
        models,
        telemetry: context.telemetry,
        registry,
        ...(tools.length ? { env: () => new NodeExecutionEnv({ cwd: process.cwd() }) } : {}),
        settings: harnessSettings(runtime),
      },
      context,
    );
    try {
      promptTelemetry(context, snapshot, text);
      const conversation = await harness.root(context, {
        agent: {
          model: { provider: model.provider, modelId: model.id },
          thinkingLevel: settings.thinkingLevel,
        },
      });
      // The peer tool reads the immediate requester from this document, never from the transcript.
      await recordPeerOrigin(conversation, peerOrigin, context);
      const submission = await conversation.submit({ type: "input", content: text }, context);
      const settled = await submission.wait(context);
      return await settledAnswer(conversation, settled, model, context);
    } finally {
      await harness.close(context);
    }
  };
}

export async function createSessionGenerator(
  models: MutableModels,
  model: Model<"openai-completions">,
  prompts: Pick<PromptStore, "snapshot">,
  tools: readonly ToolRegistration[],
  settings: ResolvedModelSettings,
  runtime: RuntimeLimitsConfig,
  storage: Storage,
  repository: SessionRepository,
  context: Context,
): Promise<SessionGenerator> {
  const peersAvailable = tools.some(({ name }) => name === SPEAK_TOOL_NAME);
  const registry = createRegistry();
  registry.install(durablePromptExtension(peersAvailable));
  if (tools.length)
    registry.install(defineExtension({ name: "cloud-colony.tools", tools: [...tools] }));
  const harness = await Harness.open(
    storage,
    {
      models,
      telemetry: context.telemetry,
      registry,
      ...(tools.length ? { env: () => new NodeExecutionEnv({ cwd: process.cwd() }) } : {}),
      settings: harnessSettings(runtime),
    },
    context,
  );
  harness.resume();
  const workerContext = withoutAbortSignal(context);
  const conversations = new Map<string, Promise<Conversation>>();
  let closed = false;
  let closing: Promise<void> | undefined;

  async function getConversation(contextId: string): Promise<Conversation> {
    const mapped = await repository.conversation(contextId);
    if (mapped !== undefined) {
      const conversation = await harness.conversation(
        persistedId(mapped, "Stored Pi conversation ID") as ConversationId,
        workerContext,
      );
      if (!conversation) throw new Error("The session conversation is missing from Pi storage.");
      return conversation;
    }
    const admitted = await harness.snapshot(ConversationAdmissionDoc, contextId, workerContext);
    if (admitted !== undefined) {
      const conversation = await harness.conversation(
        persistedId(admitted.conversationId, "Admitted Pi conversation ID") as ConversationId,
        workerContext,
      );
      if (!conversation)
        throw new Error("The admitted session conversation is missing from Pi storage.");
      await repository.bindConversation(contextId, String(conversation.id));
      return conversation;
    }
    const conversation = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: model.provider, modelId: model.id },
          thinkingLevel: settings.thinkingLevel,
        },
        init: async (tx, conversationId) => {
          await tx.doc(ConversationAdmissionDoc, contextId, { conversationId });
        },
      },
      workerContext,
    );
    await repository.bindConversation(contextId, String(conversation.id));
    return conversation;
  }

  function conversationFor(contextId: string): Promise<Conversation> {
    const existing = conversations.get(contextId);
    if (existing) return existing;
    const pending = getConversation(contextId);
    conversations.set(contextId, pending);
    void pending.catch(() => conversations.delete(contextId));
    return pending;
  }

  return {
    async generate(turn) {
      if (closed) throw new Error("The session generator is closed.");
      const conversation = await conversationFor(turn.contextId);
      const storedPrompt = await turnPrompt(conversation, turn.messageId, prompts, workerContext);
      const snapshot = withPeerCallerNote(
        {
          base: storedPrompt.base,
          ...(storedPrompt.operator === null ? {} : { operator: storedPrompt.operator }),
          source: storedPrompt.source as PromptSnapshot["source"],
          digest: storedPrompt.digest,
          ...(storedPrompt.version === null ? {} : { version: storedPrompt.version }),
          ...(storedPrompt.environment === null ? {} : { environment: storedPrompt.environment }),
        },
        turn.peerOrigin,
        peersAvailable,
      );
      promptTelemetry(workerContext, snapshot, turn.text);
      // Written before the submission runs, and rewritten on recovery, so an excluded caller
      // survives a restart without persisting a chain or depth.
      await recordPeerOrigin(conversation, turn.peerOrigin, workerContext);
      let submission: Submission | undefined;
      if (turn.submissionId !== undefined) {
        submission = await harness.submission(
          persistedId(turn.submissionId, "Stored Pi submission ID") as SubmissionId,
          workerContext,
        );
        if (!submission) throw new Error("The session submission is missing from Pi storage.");
      } else {
        let input: InputSubmissionDraft = {
          type: "input",
          requestId: turn.messageId,
          content: turn.text,
        };
        if (turn.replyTaskId) {
          if (!turn.replyMessageId) throw new Error("The session reply message ID is missing.");
          input = {
            ...input,
            entry: {
              kind: "cloud-colony.reply",
              data: { replyToMessageId: turn.replyMessageId },
            },
          };
        }
        submission = await conversation.submit(input, workerContext);
        await repository.recordSubmission(turn.messageId, String(submission.id));
      }
      const settled = await submission.wait(workerContext);
      return await settledAnswer(conversation, settled, model, workerContext);
    },
    async close() {
      if (!closing) {
        closed = true;
        closing = harness.close(workerContext);
      }
      await closing;
    },
  };
}

export { textPart };
