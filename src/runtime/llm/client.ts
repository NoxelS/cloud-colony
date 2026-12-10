import type { Context } from "@earendil-works/chord/context";
import type { Model, MutableModels } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  createRegistry,
  defineExtension,
  Harness,
  MemoryStorage,
  type SettledSubmissionRecord,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { RuntimeLimitsConfig } from "./limits.js";
import type { ResolvedModelSettings } from "./model-settings.js";
import { composePrompt, promptExtension } from "./prompt.js";
import type { PromptStore } from "./prompt-source.js";

function textPart(content: string) {
  return { type: "text", content };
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
  return async function generate({ context, text }: GenerateTextContext): Promise<string> {
    // One snapshot per request: a refresh cannot change the sections or digest mid-request.
    const snapshot = prompts.snapshot();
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
        settings: {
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
        },
      },
      context,
    );
    try {
      context.telemetry.setAttributes({
        "gen_ai.system_instructions": JSON.stringify([textPart(composePrompt(snapshot))]),
        "gen_ai.input.messages": JSON.stringify([{ role: "user", parts: [textPart(text)] }]),
        "cloud_colony.prompt.source": snapshot.source,
        "cloud_colony.prompt.digest": snapshot.digest,
        ...(snapshot.version === undefined
          ? {}
          : { "cloud_colony.prompt.version": snapshot.version }),
        ...(snapshot.environment === undefined
          ? {}
          : { "cloud_colony.prompt.environment": snapshot.environment }),
      });
      const conversation = await harness.root(context, {
        agent: {
          model: { provider: model.provider, modelId: model.id },
          thinkingLevel: settings.thinkingLevel,
        },
      });
      const submission = await conversation.submit({ type: "input", content: text }, context);
      const settled = await submission.wait(context);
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
        // A partial answer is still an answer; callers see the marker instead of a silent cut-off.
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
        "gen_ai.output.messages": JSON.stringify([
          { role: "assistant", parts: [textPart(answer)] },
        ]),
      });
      return answer;
    } finally {
      await harness.close(context);
    }
  };
}

export { textPart };
