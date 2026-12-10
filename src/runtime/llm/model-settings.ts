import type {
  ModelThinkingLevel,
  OpenAICompletionsCompat,
  SamplingParams,
  SamplingParamsByThinkingLevel,
  ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { readLiteLlmConfig } from "../litellm-config.js";
import {
  formatLimitIssues,
  limitIssues,
  type ModelLimitsConfig,
  type RuntimeLimitsConfig,
  THINKING_BUDGET_LEVELS,
} from "./limits.js";
import { fetchLiteLlmModelInfo, type LiteLlmModelInfo } from "./model-info.js";

/** The effective model limits: every `auto` already resolved, every default filled in. */
export interface ResolvedModelSettings {
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly reasoning: boolean;
  readonly thinkingLevel: ModelThinkingLevel;
  readonly thinkingLevelMap?: ThinkingLevelMap;
  readonly samplingParams?: SamplingParams;
  readonly samplingParamsByThinkingLevel?: SamplingParamsByThinkingLevel;
  readonly compat: OpenAICompletionsCompat;
  /** Set when `reasoning: auto` could not be resolved and thinking was turned off. */
  readonly warning?: string;
}

/**
 * Resolve the configured model limits, reading `GET /model/info` only when a field is `auto`.
 *
 * A missing context window or output cap cannot be guessed, so it fails. A missing reasoning flag
 * only disables thinking, which is reported as a warning instead of failing an otherwise usable
 * colonist.
 */
export async function resolveModelSettings(
  model: ModelLimitsConfig & { readonly id: string },
  runtime: RuntimeLimitsConfig,
  env: NodeJS.ProcessEnv,
): Promise<ResolvedModelSettings> {
  const needsModelInfo =
    model.contextWindow === "auto" || model.maxTokens === "auto" || model.reasoning === "auto";
  let info: LiteLlmModelInfo | undefined;
  let warning: string | undefined;
  if (needsModelInfo) {
    try {
      const { baseUrl, apiKey } = readLiteLlmConfig(env);
      info = await fetchLiteLlmModelInfo({
        baseUrl,
        apiKey,
        modelId: model.id,
        timeoutMs: runtime.modelInfoTimeoutMs,
      });
    } catch (error) {
      if (model.contextWindow === "auto" || model.maxTokens === "auto") throw error;
      const reason = error instanceof Error ? error.message : "an unknown error";
      warning = `model.reasoning: auto fell back to off: ${reason}`;
    }
  }

  const contextWindow = model.contextWindow === "auto" ? info?.maxInputTokens : model.contextWindow;
  if (contextWindow === undefined) {
    throw new Error(
      `model limits: LiteLLM did not report max_input_tokens for model "${model.id}". Set model.contextWindow explicitly.`,
    );
  }
  const maxTokens = model.maxTokens === "auto" ? info?.maxOutputTokens : model.maxTokens;
  if (maxTokens === undefined) {
    throw new Error(
      `model limits: LiteLLM did not report max_output_tokens for model "${model.id}". Set model.maxTokens explicitly.`,
    );
  }
  const reasoning = model.reasoning === "auto" ? info?.supportsReasoning === true : model.reasoning;

  // A thinking budget reaches the provider as a per-level sampling parameter: pi-durable does not
  // forward pi-ai's request-level `thinkingBudgets`, while it does apply the model's per-level map.
  const samplingParamsByThinkingLevel: SamplingParamsByThinkingLevel = {};
  for (const level of THINKING_BUDGET_LEVELS) {
    const budget = model.thinkingBudgets?.[level];
    const field = model.compat.thinkingTokenBudgetField;
    if (budget !== undefined && field !== undefined) {
      samplingParamsByThinkingLevel[level] = { [field]: budget };
    }
  }
  const configured = model.samplingParamsByThinkingLevel ?? {};
  for (const level of Object.keys(configured) as ModelThinkingLevel[]) {
    samplingParamsByThinkingLevel[level] = {
      ...samplingParamsByThinkingLevel[level],
      ...(configured[level] ?? {}),
    };
  }

  // The literal values were checked at parse time; this catches what `auto` resolved to.
  const issues = limitIssues({
    contextWindow,
    maxTokens,
    thinkingBudgets: model.thinkingBudgets,
    thinkingTokenBudgetField: model.compat.thinkingTokenBudgetField,
    reserveTokens: runtime.compaction.reserveTokens,
    keepRecentTokens: runtime.compaction.keepRecentTokens,
    compactionEnabled: runtime.compaction.enabled,
    streamTimeoutMs: runtime.stream.timeoutMs,
    drainTimeoutMs: runtime.shutdown.drainTimeoutMs,
  });
  if (issues.length > 0) throw new Error(formatLimitIssues(issues));

  // Zod keeps `| undefined` on an absent optional field while pi-ai omits the key, so absent
  // values are dropped here, at the boundary that builds the model descriptor.
  const compat = Object.fromEntries(
    Object.entries(model.compat).filter(([, value]) => value !== undefined),
  ) as OpenAICompletionsCompat;
  const thinkingLevelMap =
    model.thinkingLevelMap === undefined
      ? undefined
      : (Object.fromEntries(
          Object.entries(model.thinkingLevelMap).filter(([, value]) => value !== undefined),
        ) as ThinkingLevelMap);

  return {
    contextWindow,
    maxTokens,
    reasoning,
    thinkingLevel: model.thinkingLevel,
    ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
    ...(model.samplingParams === undefined ? {} : { samplingParams: model.samplingParams }),
    ...(Object.keys(samplingParamsByThinkingLevel).length === 0
      ? {}
      : { samplingParamsByThinkingLevel }),
    compat,
    ...(warning === undefined ? {} : { warning }),
  };
}
