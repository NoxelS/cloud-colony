import {
  createModels,
  createProvider,
  type Model,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

// The token budget, context window, and request timeout stay hardcoded in the runtime for this
// milestone; the config names the model and owns the provider, and the card takes its text from
// the config.
const MAX_TOKENS = 128;
const CONTEXT_WINDOW = 32_768;
const REQUEST_TIMEOUT_MS = 30_000;

export interface LiteLlmModel {
  readonly model: Model<"openai-completions">;
  readonly models: MutableModels;
}

export function createLiteLlmModel(
  baseUrl: string,
  apiKey: string,
  id: string,
  name: string,
): LiteLlmModel {
  const model = {
    id,
    name,
    api: "openai-completions",
    provider: "litellm",
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: CONTEXT_WINDOW,
    maxTokens: MAX_TOKENS,
    compat: { maxTokensField: "max_tokens" },
  } satisfies Model<"openai-completions">;

  const models = createModels();
  models.setProvider(
    createProvider({
      id: "litellm",
      name: "LiteLLM",
      baseUrl,
      auth: {
        apiKey: {
          name: "LiteLLM API key",
          resolve: async () => ({ auth: { apiKey } }),
        },
      },
      models: [model],
      api: openAICompletionsApi(),
    }),
  );
  return { model, models };
}

export { MAX_TOKENS, REQUEST_TIMEOUT_MS };
