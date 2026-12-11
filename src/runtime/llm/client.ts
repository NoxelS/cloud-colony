import { type Context, withAbortSignal, withoutAbortSignal } from "@earendil-works/chord/context";
import type { AssistantMessage, Model, MutableModels } from "@earendil-works/pi-ai";
import {
  type AgentEvent,
  type AgentEventStream,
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
  watchEvents,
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

export type ExecutionUpdate =
  | { kind: "text"; text: string }
  | { kind: "result-chunks"; text: string; ends: readonly number[] }
  | { kind: "tool"; phase: "started" | "finished" };

export type ExecutionObserver = (update: ExecutionUpdate) => void;

export interface GenerateTextOptions {
  readonly signal?: AbortSignal;
  readonly observe?: ExecutionObserver;
  readonly requestId?: string;
}

interface RunObservation {
  accept(events: readonly AgentEvent[]): void;
  settle(answer: string, watchAvailable: boolean): void;
  disable(): void;
}

function runObservation(
  observe: ExecutionObserver,
  submissionId: SubmissionId | undefined,
  requestId: string | undefined,
  toolsEnabled: boolean,
): RunObservation {
  let enabled = true;
  let inRun = false;
  let target = submissionId;
  let dirty = false;
  let latestText = "";
  let publishedText = "";
  let chunkEnds: number[] = [];
  const blocks = new Map<number, string>();

  function publish(update: ExecutionUpdate): void {
    if (!enabled) return;
    try {
      observe(update);
    } catch {
      enabled = false;
      chunkEnds = [];
    }
  }

  function reset(): void {
    blocks.clear();
    latestText = "";
    chunkEnds = [];
    dirty = true;
  }

  function setMessage(message: AssistantMessage | undefined): void {
    blocks.clear();
    message?.content.forEach((block, index) => {
      if (block.type === "text") blocks.set(index, block.text);
    });
    dirty = true;
  }

  function setBlock(index: number, block: AssistantMessage["content"][number]): void {
    if (block.type === "text") blocks.set(index, block.text);
    else blocks.delete(index);
    dirty = true;
  }

  function currentText(): string {
    return [...blocks]
      .sort(([left], [right]) => left - right)
      .map(([, text]) => text)
      .join("")
      .trim();
  }

  function flush(): void {
    if (!dirty) return;
    dirty = false;
    const text = currentText();
    if (!toolsEnabled) {
      latestText = text;
      if (text !== publishedText) {
        publishedText = text;
        publish({ kind: "text", text });
      }
      return;
    }
    if (text === latestText) return;
    if (text.startsWith(latestText)) {
      if (text.length > latestText.length) chunkEnds.push(text.length);
    } else {
      chunkEnds = text ? [text.length] : [];
    }
    latestText = text;
  }

  function accept(events: readonly AgentEvent[]): void {
    if (!enabled) return;
    for (const event of events) {
      if (
        target === undefined &&
        requestId !== undefined &&
        event.type === "submission" &&
        event.record.requestId === requestId
      ) {
        target = event.record.id;
      }
    }
    dirty = false;
    for (const event of events) {
      if (event.type === "snapshot") {
        inRun = target !== undefined && event.run?.inputs.includes(target) === true;
        if (inRun) {
          if (event.generation?.message) setMessage(event.generation.message);
          else reset();
        }
        continue;
      }
      if (event.type === "run_start") {
        inRun = target !== undefined && event.inputs.includes(target);
        if (inRun) reset();
        continue;
      }
      if (event.type === "run_end") {
        if (target !== undefined && event.inputs.includes(target)) inRun = false;
        continue;
      }
      if (!inRun) continue;
      if (event.type === "turn_start" || event.type === "auto_retry_start") {
        reset();
      } else if (event.type === "tool_execution_start") {
        reset();
        publish({ kind: "tool", phase: "started" });
      } else if (event.type === "tool_execution_end") {
        reset();
        publish({ kind: "tool", phase: "finished" });
      } else if (event.type === "message_start") {
        if (event.message.role === "assistant") setMessage(event.message);
      } else if (event.type === "message_update") {
        for (const change of event.changes) {
          if (change.type === "message") {
            setMessage(change.message);
          } else if (change.type === "text_delta") {
            blocks.set(change.contentIndex, (blocks.get(change.contentIndex) ?? "") + change.delta);
            dirty = true;
          } else if (
            change.type === "text_start" ||
            change.type === "thinking_start" ||
            change.type === "toolcall_start" ||
            change.type === "block"
          ) {
            setBlock(change.contentIndex, change.block);
          }
        }
      }
    }
    flush();
  }

  return {
    accept,
    settle(answer, watchAvailable) {
      const ends = chunkEnds.filter((end) => end < answer.length);
      if (
        enabled &&
        watchAvailable &&
        toolsEnabled &&
        latestText &&
        answer.startsWith(latestText) &&
        ends.length > 0
      ) {
        publish({ kind: "result-chunks", text: answer, ends });
      }
    },
    disable() {
      enabled = false;
      chunkEnds = [];
    },
  };
}

async function runSubmission(
  harness: Harness,
  conversation: Conversation,
  model: Model<"openai-completions">,
  context: Context,
  submit: () => Promise<Submission>,
  options: {
    readonly observe?: ExecutionObserver;
    readonly requestId?: string;
    readonly submissionId?: SubmissionId;
    readonly toolsEnabled: boolean;
  },
): Promise<string> {
  let stream: AgentEventStream | undefined;
  let observation: RunObservation | undefined;
  if (options.observe) {
    try {
      stream = await watchEvents(harness, conversation.id, context);
      observation = runObservation(
        options.observe,
        options.submissionId,
        options.requestId,
        options.toolsEnabled,
      );
      observation.accept([stream.snapshot]);
      stream.start(async (events) => observation?.accept(events));
      void stream.closed.then(
        () => observation?.disable(),
        () => observation?.disable(),
      );
    } catch {
      observation?.disable();
      await stream?.stop().catch(() => {});
      stream = undefined;
      observation = undefined;
    }
  }
  try {
    const submission = await submit();
    const settled = await submission.wait(context);
    const answer = await settledAnswer(conversation, settled, model, context);
    observation?.settle(answer, stream !== undefined);
    return answer;
  } finally {
    await stream?.stop().catch(() => {});
  }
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
  generate(turn: Turn, turnContext: Context, observe?: ExecutionObserver): Promise<string>;
  close(): Promise<void>;
}

/** A model failure a caller may report verbatim: it names the limit to change, never a credential. */
export class ModelRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelRequestError";
  }
}

export interface GenerateTextContext extends GenerateTextOptions {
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
    signal,
    observe,
    requestId,
    peerOrigin,
  }: GenerateTextContext): Promise<string> {
    const requestContext = signal ? withAbortSignal(signal, context) : context;
    const snapshot = withPeerCallerNote(prompts.snapshot(), peerOrigin, peersAvailable);
    const registry = createRegistry();
    registry.install(promptExtension(snapshot));
    if (tools.length)
      registry.install(defineExtension({ name: "cloud-colony.tools", tools: [...tools] }));
    const harness = await Harness.open(
      new MemoryStorage(),
      {
        models,
        telemetry: requestContext.telemetry,
        registry,
        ...(tools.length ? { env: () => new NodeExecutionEnv({ cwd: process.cwd() }) } : {}),
        settings: harnessSettings(runtime),
      },
      requestContext,
    );
    let conversation: Conversation | undefined;
    try {
      promptTelemetry(requestContext, snapshot, text);
      conversation = await harness.root(requestContext, {
        agent: {
          model: { provider: model.provider, modelId: model.id },
          thinkingLevel: settings.thinkingLevel,
        },
      });
      const root = conversation;
      // The peer tool reads the immediate requester from this document, never from the transcript.
      await recordPeerOrigin(root, peerOrigin, requestContext);
      return await runSubmission(
        harness,
        root,
        model,
        requestContext,
        () =>
          root.submit(
            {
              type: "input",
              ...(observe && requestId !== undefined ? { requestId } : {}),
              content: text,
            },
            requestContext,
          ),
        {
          ...(observe ? { observe } : {}),
          ...(observe && requestId !== undefined ? { requestId } : {}),
          toolsEnabled: tools.length > 0,
        },
      );
    } finally {
      const cleanupContext = withoutAbortSignal(requestContext);
      if (conversation && signal?.aborted) {
        await conversation.abort(cleanupContext).catch(() => {});
      }
      await harness.close(cleanupContext);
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
    async generate(turn, turnContext, observe) {
      if (closed) throw new Error("The session generator is closed.");
      const conversation = await conversationFor(turn.contextId);
      const storedPrompt = await turnPrompt(conversation, turn.messageId, prompts, turnContext);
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
      promptTelemetry(turnContext, snapshot, turn.text);
      // Written before the submission runs, and rewritten on recovery, so an excluded caller
      // survives a restart without persisting a chain or depth.
      await recordPeerOrigin(conversation, turn.peerOrigin, turnContext);
      const storedSubmissionId =
        turn.submissionId === undefined
          ? undefined
          : (persistedId(turn.submissionId, "Stored Pi submission ID") as SubmissionId);
      return await runSubmission(
        harness,
        conversation,
        model,
        turnContext,
        async () => {
          if (storedSubmissionId !== undefined) {
            const submission = await harness.submission(storedSubmissionId, turnContext);
            if (!submission) throw new Error("The session submission is missing from Pi storage.");
            return submission;
          }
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
          const submission = await conversation.submit(input, turnContext);
          await repository.recordSubmission(turn.messageId, String(submission.id));
          return submission;
        },
        {
          ...(observe ? { observe } : {}),
          ...(storedSubmissionId === undefined ? { requestId: turn.messageId } : {}),
          ...(storedSubmissionId === undefined ? {} : { submissionId: storedSubmissionId }),
          toolsEnabled: tools.length > 0,
        },
      );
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
