import type { Context } from "@earendil-works/chord/context";
import type { Model, MutableModels } from "@earendil-works/pi-ai";
import { AssistantEntry, createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { REQUEST_TIMEOUT_MS } from "./model.js";

const systemInstructions = "Answer clearly and accurately.";
const userMessage = "Reply with exactly: Hello world!";

function textPart(content: string) {
  return { type: "text", content };
}

export interface GenerateTextContext {
  readonly context: Context;
}

export type GenerateText = (options: GenerateTextContext) => Promise<string>;

export function createTextGenerator(
  models: MutableModels,
  model: Model<"openai-completions">,
): GenerateText {
  return async function generate({ context }: GenerateTextContext): Promise<string> {
    const harness = await Harness.open(
      new MemoryStorage(),
      {
        models,
        telemetry: context.telemetry,
        registry: createRegistry(),
        settings: {
          retry: { enabled: false },
          stream: { timeoutMs: REQUEST_TIMEOUT_MS, maxRetries: 0 },
        },
      },
      context,
    );
    try {
      const conversation = await harness.root(context, {
        agent: {
          model: { provider: model.provider, modelId: model.id },
          thinkingLevel: "off",
          instructions: systemInstructions,
        },
      });
      const submission = await conversation.submit(
        { type: "input", content: userMessage },
        context,
      );
      const settled = await submission.wait(context);
      if (settled.status !== "done" || settled.type !== "input") {
        throw new Error("LiteLLM did not answer. Check the base URL, API key, and model access.");
      }
      const entry = await conversation.commit(
        (tx) => tx.entry(AssistantEntry, settled.answer),
        context,
      );
      const message = entry?.model?.[0];
      const text =
        message?.role === "assistant"
          ? message.content
              .filter((block) => block.type === "text")
              .map((block) => block.text)
              .join("")
              .trim()
          : "";
      if (!text) throw new Error("The agent returned no text.");
      context.telemetry.setAttributes({
        "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [textPart(text)] }]),
      });
      return text;
    } finally {
      await harness.close(context);
    }
  };
}

export { systemInstructions, textPart, userMessage };
