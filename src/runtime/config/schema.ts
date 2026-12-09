import { z } from "zod";
import { capabilitiesSchema, describeCapabilitiesError } from "../capabilities/schema.js";
import { DEFAULT_PROMPT_MAX_BYTES, MAX_PROMPT_MAX_BYTES } from "../llm/prompt.js";
import { isHttpOrigin, originHint } from "../utils/origin.js";

const promptSourceKeys = ["file"] as const;

/**
 * The operator prompt block. A prompt is optional; when present it names exactly one source.
 * This image supports `file`; later variants add `url` and `litellm` to the same block.
 */
export const promptSchema = z
  .object({
    file: z.string().min(1, { error: "must name a prompt file." }).optional().meta({
      description:
        "Path to the operator overlay. A relative path resolves against the config file's directory.",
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
          "Re-read interval in seconds. 0 or absent takes one boot-time snapshot; a failed refresh keeps the last known good prompt.",
      }),
  })
  .strict()
  .superRefine((value, ctx) => {
    const sources = promptSourceKeys.filter((key) => value[key] !== undefined);
    if (sources.length === 1) return;
    ctx.addIssue({
      code: "custom",
      message:
        sources.length === 0
          ? "must set exactly one prompt source: file."
          : "must set exactly one prompt source; remove the extra one.",
    });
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
      })
      .strict()
      .meta({
        description:
          "Model identity. The provider and id select the model; the name is an optional display label. The token budget stays hardcoded in the runtime.",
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
    capabilities: capabilitiesSchema.optional().meta({
      description:
        "Capabilities this colonist enables. Absence or an empty object means text generation only.",
    }),
  })
  .strict()
  .meta({
    title: "Colonist",
    description: "Configuration of one colonist agent.",
  });

/** Describe a failed parse. Capability blocks name the ids a config may use instead. */
export function describeConfigIssues(issues: z.core.$ZodIssue[]): string {
  return describeCapabilitiesError(issues);
}

export type ColonistConfig = z.infer<typeof colonistSchema>;
