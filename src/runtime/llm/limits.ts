import { z } from "zod";

/**
 * Defaults shared by the config schema, the model resolver, and the harness wiring. This module
 * imports no config module so `config/schema.ts` can use it without a cycle; it mirrors
 * `prompt-limits.ts`.
 */
export const DEFAULT_CONTEXT_WINDOW = 131_072;
export const DEFAULT_MAX_TOKENS = 16_384;
export const DEFAULT_STREAM_TIMEOUT_MS = 600_000;
export const DEFAULT_STREAM_MAX_RETRIES = 3;
export const DEFAULT_STREAM_MAX_RETRY_DELAY_MS = 60_000;
export const DEFAULT_RETRY_BASE_DELAY_MS = 2_000;
export const DEFAULT_RETRY_MAX_AGENT_DELAY_MS = 60_000;
export const DEFAULT_COMPACTION_RESERVE_TOKENS = 16_384;
export const DEFAULT_COMPACTION_KEEP_RECENT_TOKENS = 20_000;
export const DEFAULT_DRAIN_TIMEOUT_MS = 610_000;
export const DEFAULT_TELEMETRY_EXPORT_TIMEOUT_MS = 10_000;
export const DEFAULT_MODEL_INFO_TIMEOUT_MS = 5_000;

/** pi-ai's answer-room floor: a thinking budget may not consume the whole response ceiling. */
export const MIN_ANSWER_TOKENS = 1_024;

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Levels that carry a token budget; `off`, `xhigh`, and `max` map onto these upstream. */
export const THINKING_BUDGET_LEVELS = ["minimal", "low", "medium", "high"] as const;

const positiveInt = z.number().int().min(1, { error: "must be at least 1." });

/**
 * A limit is either a literal or `"auto"`, which the boot resolves from
 * `GET /model/info` on the LiteLLM proxy.
 */
const autoOrPositiveInt = z.union([positiveInt, z.literal("auto")]);

const samplingParams = z.record(z.string(), z.unknown());

/** A value the provider's chat template receives, optionally derived from the thinking state. */
const chatTemplateValue = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z
    .object({
      $var: z.enum(["thinking.enabled", "thinking.effort", "thinking.budget"]),
      omitWhenOff: z.boolean().optional(),
    })
    .strict(),
]);

/**
 * Field-by-field overrides of pi-ai's auto-detected OpenAI-completions compatibility. A gateway in
 * front of many backends cannot be detected from its URL, so the operator names the dialect here.
 */
const compatSchema = z
  .object({
    maxTokensField: z.enum(["max_tokens", "max_completion_tokens"]).default("max_tokens"),
    thinkingFormat: z
      .enum([
        "openai",
        "openrouter",
        "deepseek",
        "together",
        "baseten",
        "zai",
        "qwen",
        "qwen-chat-template",
        "chat-template",
        "string-thinking",
        "ant-ling",
      ])
      .optional(),
    /** Top-level request field that carries a thinking budget; required by `thinkingBudgets`. */
    thinkingTokenBudgetField: z
      .enum(["thinking_token_budget", "thinking_budget", "thinking_budget_tokens"])
      .optional(),
    supportsReasoningEffort: z.boolean().optional(),
    supportsDeveloperRole: z.boolean().optional(),
    supportsUsageInStreaming: z.boolean().optional(),
    supportsFinishReason: z.boolean().optional(),
    requiresThinkingAsText: z.boolean().optional(),
    requiresReasoningContentOnAssistantMessages: z.boolean().optional(),
    requiresToolResultName: z.boolean().optional(),
    requiresAssistantAfterToolResult: z.boolean().optional(),
    chatTemplateKwargs: z.record(z.string(), chatTemplateValue).optional(),
    chatTemplateArgs: z.record(z.string(), chatTemplateValue).optional(),
  })
  .strict()
  .prefault({});

const thinkingBudgetsObject = z
  .object({
    minimal: positiveInt.optional(),
    low: positiveInt.optional(),
    medium: positiveInt.optional(),
    high: positiveInt.optional(),
  })
  .strict();

export type ThinkingBudgetsConfig = z.infer<typeof thinkingBudgetsObject>;

/**
 * Maps a pi thinking level to a provider value. `null` marks a level unsupported, and an absent
 * key keeps pi-ai's default for that level.
 */
const thinkingLevelMapSchema = z
  .object({
    off: z.string().min(1).nullable().optional(),
    minimal: z.string().min(1).nullable().optional(),
    low: z.string().min(1).nullable().optional(),
    medium: z.string().min(1).nullable().optional(),
    high: z.string().min(1).nullable().optional(),
    xhigh: z.string().min(1).nullable().optional(),
    max: z.string().min(1).nullable().optional(),
  })
  .strict()
  .optional();

const samplingParamsByThinkingLevelSchema = z
  .object({
    off: samplingParams.optional(),
    minimal: samplingParams.optional(),
    low: samplingParams.optional(),
    medium: samplingParams.optional(),
    high: samplingParams.optional(),
    xhigh: samplingParams.optional(),
    max: samplingParams.optional(),
  })
  .strict()
  .optional();

/** The limits inside the `model` block. Merged into `model` by the config schema. */
export const modelLimitsSchema = z
  .object({
    contextWindow: autoOrPositiveInt.default(DEFAULT_CONTEXT_WINDOW),
    maxTokens: autoOrPositiveInt.default(DEFAULT_MAX_TOKENS),
    reasoning: z.union([z.boolean(), z.literal("auto")]).default("auto"),
    thinkingLevel: z.enum(THINKING_LEVELS).default("medium"),
    thinkingBudgets: thinkingBudgetsObject.optional(),
    thinkingLevelMap: thinkingLevelMapSchema,
    compat: compatSchema,
    samplingParams: samplingParams.optional(),
    samplingParamsByThinkingLevel: samplingParamsByThinkingLevelSchema,
  })
  .strict();

export type ModelLimitsConfig = z.infer<typeof modelLimitsSchema>;

export const runtimeLimitsSchema = z
  .object({
    stream: z
      .object({
        timeoutMs: positiveInt.default(DEFAULT_STREAM_TIMEOUT_MS),
        maxRetries: z.number().int().min(0).default(DEFAULT_STREAM_MAX_RETRIES),
        maxRetryDelayMs: z.number().int().min(0).default(DEFAULT_STREAM_MAX_RETRY_DELAY_MS),
      })
      .strict()
      .prefault({}),
    /** pi-durable's own retries. Off by default: a retry can follow a committed partial answer. */
    retry: z
      .object({
        enabled: z.boolean().default(false),
        maxRetries: z.number().int().min(0).default(DEFAULT_STREAM_MAX_RETRIES),
        baseDelayMs: z.number().int().min(0).default(DEFAULT_RETRY_BASE_DELAY_MS),
        maxAgentDelayMs: z.number().int().min(0).default(DEFAULT_RETRY_MAX_AGENT_DELAY_MS),
      })
      .strict()
      .prefault({}),
    compaction: z
      .object({
        enabled: z.boolean().default(true),
        reserveTokens: z.number().int().min(0).default(DEFAULT_COMPACTION_RESERVE_TOKENS),
        keepRecentTokens: z.number().int().min(0).default(DEFAULT_COMPACTION_KEEP_RECENT_TOKENS),
      })
      .strict()
      .prefault({}),
    shutdown: z
      .object({
        drainTimeoutMs: positiveInt.default(DEFAULT_DRAIN_TIMEOUT_MS),
      })
      .strict()
      .prefault({}),
    telemetry: z
      .object({
        exportTimeoutMs: positiveInt.default(DEFAULT_TELEMETRY_EXPORT_TIMEOUT_MS),
      })
      .strict()
      .prefault({}),
    modelInfoTimeoutMs: positiveInt.default(DEFAULT_MODEL_INFO_TIMEOUT_MS),
  })
  .strict()
  .prefault({});

export type RuntimeLimitsConfig = z.infer<typeof runtimeLimitsSchema>;

/** One violated limit. `path` is the config path, matching how the schema reports parse errors. */
export interface LimitIssue {
  readonly path: string[];
  readonly message: string;
}

export interface LimitInput {
  readonly contextWindow: number | "auto";
  readonly maxTokens: number | "auto";
  readonly thinkingBudgets: ThinkingBudgetsConfig | undefined;
  readonly reserveTokens: number;
  readonly keepRecentTokens: number;
  readonly compactionEnabled: boolean;
  readonly thinkingTokenBudgetField: string | undefined;
  readonly streamTimeoutMs: number;
  readonly drainTimeoutMs: number;
}

/**
 * Cross-field limit rules. Only literal values are checked: an `auto` value is unknown offline,
 * so `config check` skips it and the boot re-checks after resolving.
 */
export function limitIssues(input: LimitInput): LimitIssue[] {
  const issues: LimitIssue[] = [];
  const { contextWindow, maxTokens } = input;
  const answerRoom =
    typeof contextWindow === "number" ? contextWindow - input.reserveTokens : undefined;
  if (typeof maxTokens === "number" && answerRoom !== undefined && maxTokens > answerRoom) {
    issues.push({
      path: ["model", "maxTokens"],
      message: `must be at most contextWindow - runtime.compaction.reserveTokens (${answerRoom}).`,
    });
  }
  if (input.compactionEnabled && answerRoom !== undefined && input.keepRecentTokens > answerRoom) {
    issues.push({
      path: ["runtime", "compaction", "keepRecentTokens"],
      message: `must leave runtime.compaction.reserveTokens room within model.contextWindow (${answerRoom}).`,
    });
  }
  if (typeof maxTokens === "number") {
    for (const level of THINKING_BUDGET_LEVELS) {
      const budget = input.thinkingBudgets?.[level];
      if (budget === undefined) continue;
      if (budget + MIN_ANSWER_TOKENS > maxTokens) {
        issues.push({
          path: ["model", "thinkingBudgets", level],
          message: `must leave at least ${MIN_ANSWER_TOKENS} answer tokens under model.maxTokens.`,
        });
      }
    }
  }
  if (input.thinkingBudgets !== undefined && input.thinkingTokenBudgetField === undefined) {
    issues.push({
      path: ["model", "thinkingBudgets"],
      message: "needs model.compat.thinkingTokenBudgetField to name the provider request field.",
    });
  }
  if (input.drainTimeoutMs < input.streamTimeoutMs) {
    issues.push({
      path: ["runtime", "shutdown", "drainTimeoutMs"],
      message: "must be at least runtime.stream.timeoutMs.",
    });
  }
  return issues;
}

export function formatLimitIssues(issues: readonly LimitIssue[]): string {
  return issues.map(({ path, message }) => `${path.join(".")}: ${message}`).join("; ");
}
