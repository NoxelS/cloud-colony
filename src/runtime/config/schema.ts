import { isAbsolute } from "node:path";
import { z } from "zod";
import { capabilitiesSchema, describeCapabilitiesError } from "../capabilities/schema.js";
import { limitIssues, modelLimitsSchema, runtimeLimitsSchema } from "../llm/limits.js";
import {
  DEFAULT_PROMPT_MAX_BYTES,
  DEFAULT_PROMPT_TIMEOUT_MS,
  MAX_PROMPT_MAX_BYTES,
  MAX_PROMPT_TIMEOUT_MS,
} from "../llm/prompt-limits.js";
import { isHttpOrigin, originHint } from "../utils/origin.js";

export type { ModelLimitsConfig, RuntimeLimitsConfig } from "../llm/limits.js";

const promptSourceKeys = ["file", "url", "litellm"] as const;

/** RFC 9110 token characters. A header name is sent to fetch, so reject a bad one at parse time. */
const PROMPT_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;

/** A LiteLLM prompt id is a URL path segment, so no slash or traversal segment may reach it. */
const promptId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u, {
    error:
      "must start with a letter or digit and contain only letters, digits, dots, underscores, and hyphens.",
  })
  .refine((value) => value !== "." && value !== "..", { error: "must name a prompt, not a path." });

const litellmPrompt = z
  .object({
    promptId,
    version: z
      .number()
      .int()
      .min(1, { error: "must be a positive version number." })
      .optional()
      .meta({ description: "Prompt version to fetch. The proxy serves the latest when absent." }),
    environment: z
      .string()
      .regex(/^[A-Za-z0-9._-]+$/u, {
        error: "must contain only letters, digits, dots, underscores, and hyphens.",
      })
      .optional()
      .meta({
        description: "LiteLLM prompt environment. The proxy serves the default when absent.",
      }),
  })
  .strict()
  .optional();

const promptUrl = z
  .string()
  .min(1, { error: "must name a prompt URL." })
  .refine(
    (value) => {
      const url = URL.parse(value);
      return (
        url !== null &&
        ["http:", "https:"].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        !url.hash
      );
    },
    {
      error:
        "must be an HTTP or HTTPS URL without credentials or a fragment, for example https://cloud.langfuse.com/api/public/v2/prompts/roleplay?label=production.",
    },
  );

/**
 * The operator prompt block. A prompt is optional; when present it names exactly one source.
 * A `file` source is local; a `url` source is fetched over HTTP(S) and may speak the Langfuse
 * text-prompt JSON shape; a `litellm` source fetches a prompt by id from the gateway.
 */
export const promptSchema = z
  .object({
    file: z.string().min(1, { error: "must name a prompt file." }).optional().meta({
      description:
        "Path to the operator overlay. A relative path resolves against the config file's directory.",
    }),
    url: promptUrl.optional().meta({
      description:
        "HTTP(S) URL of the operator overlay. The response body is the overlay for format text; format langfuse reads the prompt field of a Langfuse prompt response.",
    }),
    litellm: litellmPrompt.meta({
      description:
        "Fetch the overlay by prompt id from the LiteLLM gateway. Uses LITELLM_BASE_URL and LITELLM_API_KEY.",
    }),
    format: z.enum(["text", "langfuse"]).default("text").meta({
      description:
        "How to read a URL response. text uses the body; langfuse parses the Langfuse prompt JSON and rejects chat prompts.",
    }),
    basicAuth: z
      .object({
        username: z.string().min(1, { error: "must not be empty." }),
        password: z.string().min(1, { error: "must not be empty." }),
      })
      .strict()
      .optional()
      .meta({
        description:
          "HTTP Basic credentials for a URL source. Use Langfuse's public key as username and secret key as password. Masked by config explain.",
      }),
    headers: z.record(z.string(), z.string()).optional().meta({
      description:
        "Extra request headers for a URL source, for bearer or custom auth. An explicit Authorization header cannot be combined with basicAuth. Values are masked by config explain.",
    }),
    timeoutMs: z
      .number()
      .int()
      .min(1, { error: "must be at least 1 ms." })
      .max(MAX_PROMPT_TIMEOUT_MS, { error: `must be at most ${MAX_PROMPT_TIMEOUT_MS} ms.` })
      .default(DEFAULT_PROMPT_TIMEOUT_MS)
      .meta({
        description: "Request timeout for a URL source. Defaults to 5 seconds; cap 30 seconds.",
      }),
    maxBytes: z
      .number()
      .int()
      .min(1, { error: "must be at least 1 byte." })
      .max(MAX_PROMPT_MAX_BYTES, { error: `must be at most ${MAX_PROMPT_MAX_BYTES} bytes.` })
      .default(DEFAULT_PROMPT_MAX_BYTES)
      .meta({ description: "Raw byte limit for the operator overlay. Hard cap is 64 KiB." }),
    refreshSeconds: z
      .number()
      .int()
      .min(0, { error: "must be 0 or a positive number of seconds." })
      .default(0)
      .meta({
        description:
          "Re-read interval in seconds. 0 or absent takes a boot-time snapshot; a failed refresh keeps the last known good prompt.",
      }),
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const name of Object.keys(value.headers ?? {})) {
      if (!PROMPT_HEADER_NAME.test(name)) {
        ctx.addIssue({
          code: "custom",
          path: ["headers", name],
          message: "must be a valid HTTP header name.",
        });
      }
    }
    const sources = promptSourceKeys.filter((key) => value[key] !== undefined);
    if (sources.length !== 1) {
      ctx.addIssue({
        code: "custom",
        message:
          sources.length === 0
            ? "must set exactly one prompt source: file, url, litellm."
            : "must set exactly one prompt source; remove the extra one.",
      });
      return;
    }
    if (value.url === undefined) {
      for (const key of ["format", "basicAuth", "headers"] as const) {
        if (value[key] === undefined) continue;
        // format has a default, so only an explicit non-default value is a mistake.
        if (key === "format" && value.format === "text") continue;
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: "is only valid with prompt.url.",
        });
      }
      if (value.litellm?.version !== undefined && /\.v\d+$/u.test(value.litellm.promptId)) {
        ctx.addIssue({
          code: "custom",
          path: ["litellm", "promptId"],
          message: "must not include a .vN suffix when prompt.litellm.version is set.",
        });
      }
      return;
    }
    const headers = value.headers ?? {};
    const authorization = Object.keys(headers).find(
      (name) => name.toLowerCase() === "authorization",
    );
    if (value.basicAuth !== undefined && authorization !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["basicAuth"],
        message: "cannot be combined with an explicit Authorization header.",
      });
    }
    if (
      value.format === "langfuse" &&
      value.basicAuth === undefined &&
      authorization === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["basicAuth"],
        message:
          "is required with format: langfuse. Set username and password, or set an Authorization header.",
      });
    }
  })
  .meta({ description: "Optional operator overlay appended after the image-owned base prompt." });

export type PromptConfig = z.infer<typeof promptSchema>;

export const colonistSchema = z
  .object({
    apiVersion: z.literal("cloud-colony/v1", {
      error: 'must be "cloud-colony/v1". Copy a config from configs/colonist.yaml.',
    }),
    kind: z.literal("Colonist", {
      error: 'must be "Colonist". Copy a config from configs/colonist.yaml.',
    }),
    metadata: z
      .object({
        id: z
          .string()
          .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, {
            error:
              "must contain only lowercase letters, digits, and hyphens, and must not start or end with a hyphen.",
          })
          .meta({
            description:
              "Stable colonist identity used for telemetry, the card name, and the published image.",
          }),
        description: z.string().min(1).meta({
          description: "One-line description shown in the A2A agent card.",
        }),
        version: z.string().min(1).optional().meta({
          description: "Card version to serve. Defaults to the runtime package version.",
        }),
      })
      .strict()
      .meta({ description: "Identity and card text of this colonist." }),
    model: z
      .object({
        provider: z.literal("litellm", {
          error: 'must be "litellm". No other provider is wired yet; copy configs/colonist.yaml.',
        }),
        id: z.string().min(1).meta({
          description:
            "LiteLLM model_name sent in every request. It must match a model_name in LiteLLM's model_list, and the colonist's virtual key must be allowed to call it.",
        }),
        name: z.string().min(1).optional().meta({
          description:
            "Human-readable label for display only. Defaults to model.id. It does not select the model; model.id does.",
        }),
        ...modelLimitsSchema.shape,
      })
      .strict()
      .meta({
        description:
          "Model identity and limits. The provider and id select the model; the name is an optional display label. contextWindow, maxTokens, and reasoning may be auto, resolved from LiteLLM GET /model/info at boot and by config explain.",
      }),
    server: z
      .object({
        port: z
          .number()
          .int()
          .min(0)
          .max(65_535, { error: "must be an integer between 0 and 65535." })
          .meta({ description: "TCP port the A2A listener binds. 0 picks an ephemeral port." }),
        baseUrl: z.string().refine(isHttpOrigin, { error: originHint }).optional().meta({
          description:
            "Optional HTTP or HTTPS origin callers use to reach the agent. Defaults to the bound port on 127.0.0.1.",
        }),
      })
      .strict()
      .meta({ description: "A2A listener settings." }),
    prompt: promptSchema.optional().meta({
      description:
        "Optional operator overlay appended after the image-owned base prompt. Absence means base-only behavior.",
    }),
    sessions: z
      .object({
        storage: z
          .object({
            kind: z.literal("sqlite"),
            path: z
              .string()
              .min(1)
              .refine((value) => !value.includes("\0"), { error: "must not contain NUL." })
              .refine(isAbsolute, { error: "must be an absolute filesystem path." }),
          })
          .strict(),
      })
      .strict()
      .optional()
      .meta({ description: "Optional durable A2A task storage. Omit for stateless behavior." }),
    capabilities: capabilitiesSchema.optional().meta({
      description:
        "Capabilities this colonist enables. Absence or an empty object means text generation only.",
    }),
    runtime: runtimeLimitsSchema.meta({
      description:
        "Harness limits outside the model: stream timeout and retries, durable retry, compaction, shutdown drain, telemetry export, and the model-info lookup timeout.",
    }),
  })
  .strict()
  .superRefine((value, ctx) => {
    // Only literal limits can be checked offline; an `auto` value is resolved at boot.
    for (const issue of limitIssues({
      contextWindow: value.model.contextWindow,
      maxTokens: value.model.maxTokens,
      thinkingBudgets: value.model.thinkingBudgets,
      thinkingTokenBudgetField: value.model.compat.thinkingTokenBudgetField,
      reserveTokens: value.runtime.compaction.reserveTokens,
      keepRecentTokens: value.runtime.compaction.keepRecentTokens,
      compactionEnabled: value.runtime.compaction.enabled,
      streamTimeoutMs: value.runtime.stream.timeoutMs,
      drainTimeoutMs: value.runtime.shutdown.drainTimeoutMs,
    })) {
      ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
    }
  })
  .meta({
    title: "Colonist",
    description: "Configuration of one colonist agent.",
  });

/** Describe a failed parse. Capability blocks name the ids a config may use instead. */
export function describeConfigIssues(issues: z.core.$ZodIssue[]): string {
  return describeCapabilitiesError(issues);
}

export type ColonistConfig = z.infer<typeof colonistSchema>;
