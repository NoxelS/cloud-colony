import {
  createModels,
  createProvider,
  type Model,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { ResolvedModelSettings } from "./model-settings.js";

export interface LiteLlmModel {
  readonly model: Model<"openai-completions">;
  readonly models: MutableModels;
}

export function createLiteLlmModel(
  baseUrl: string,
  apiKey: string,
  id: string,
  name: string,
  settings: ResolvedModelSettings,
): LiteLlmModel {
  const model = {
    id,
    name,
    api: "openai-completions",
    provider: "litellm",
    baseUrl,
    reasoning: settings.reasoning,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: settings.contextWindow,
    maxTokens: settings.maxTokens,
    compat: settings.compat,
    ...(settings.thinkingLevelMap === undefined
      ? {}
      : { thinkingLevelMap: settings.thinkingLevelMap }),
    ...(settings.samplingParams === undefined ? {} : { samplingParams: settings.samplingParams }),
    ...(settings.samplingParamsByThinkingLevel === undefined
      ? {}
      : { samplingParamsByThinkingLevel: settings.samplingParamsByThinkingLevel }),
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
