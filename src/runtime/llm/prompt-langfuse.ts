import { z } from "zod";
import { normalizeOperatorText, type OperatorPrompt } from "./prompt.js";
import { fetchPromptBody, type PromptHttpConfig, promptUrlLabel } from "./prompt-http.js";
import type { PromptSource } from "./prompt-source.js";

/** The subset of the Langfuse prompt response this colonist reads. */
const langfuseSchema = z
  .object({
    prompt: z.unknown().optional(),
    version: z.number().int().optional(),
  })
  .loose();

/**
 * Langfuse text prompts are served at `GET /api/public/v2/prompts/{name}` with HTTP Basic auth
 * (public key as username, secret key as password). A chat prompt is an array of messages and is
 * rejected: the colonist consumes one text overlay, not a message list.
 */
export class LangfusePromptSource implements PromptSource {
  readonly kind = "url" as const;
  readonly label: string;

  constructor(private readonly config: PromptHttpConfig) {
    this.label = promptUrlLabel(config.url);
  }

  async load(): Promise<OperatorPrompt> {
    const body = await fetchPromptBody(this.config);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new Error(`prompt.url ${this.label}: returned invalid JSON.`);
    }
    const prompt = langfuseSchema.safeParse(parsed);
    if (!prompt.success) {
      throw new Error(`prompt.url ${this.label}: did not return a Langfuse prompt object.`);
    }
    if (Array.isArray(prompt.data.prompt)) {
      throw new Error(
        `prompt.url ${this.label}: returned a chat prompt. Langfuse chat prompts are not supported; use a text prompt.`,
      );
    }
    if (typeof prompt.data.prompt !== "string") {
      throw new Error(`prompt.url ${this.label}: returned no text prompt.`);
    }
    return {
      text: normalizeOperatorText(prompt.data.prompt, `prompt.url ${this.label}`),
      source: "url",
      ...(prompt.data.version === undefined ? {} : { version: prompt.data.version }),
    };
  }
}
