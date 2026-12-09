import type { Context } from "@earendil-works/chord/context";
import type { Model, MutableModels } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  createRegistry,
  defineExtension,
  Harness,
  MemoryStorage,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { REQUEST_TIMEOUT_MS } from "./model.js";
import { composePrompt, promptExtension } from "./prompt.js";
import type { PromptStore } from "./prompt-source.js";

function textPart(content: string) {
  return { type: "text", content };
}

export interface GenerateTextContext {
  readonly context: Context;
  /** The incoming A2A text: the actual user message, not a fixed probe. */
  readonly text: string;
}

export type GenerateText = (options: GenerateTextContext) => Promise<string>;

export function createTextGenerator(
  models: MutableModels,
  model: Model<"openai-completions">,
  prompts: Pick<PromptStore, "snapshot">,
  tools: readonly ToolRegistration[] = [],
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
          retry: { enabled: false },
          stream: { timeoutMs: REQUEST_TIMEOUT_MS, maxRetries: 0 },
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
          thinkingLevel: "off",
        },
      });
      const submission = await conversation.submit({ type: "input", content: text }, context);
      const settled = await submission.wait(context);
      if (settled.status !== "done" || settled.type !== "input") {
        throw new Error("LiteLLM did not answer. Check the base URL, API key, and model access.");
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
      if (!answer) throw new Error("The agent returned no text.");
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
