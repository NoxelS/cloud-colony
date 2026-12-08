import { z } from "zod";
import { capabilitiesSchema, describeCapabilitiesError } from "../capabilities/schema.js";

function isHttpOrigin(value: string): boolean {
  const url = URL.parse(value);
  if (!url) return false;
  return (
    ["http:", "https:"].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    url.pathname === "/" &&
    !url.search &&
    !url.hash
  );
}

const originHint =
  "must be an HTTP or HTTPS origin without a path, query, or fragment, for example https://colonist.example.test.";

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
        name: z.string().min(1).meta({
          description:
            "Human-readable label for display only. It does not select the model: the model ID and token budget stay hardcoded in the runtime.",
        }),
      })
      .strict()
      .meta({
        description:
          "Model identity. The provider is consumed; the name is a display label only. The model ID and token budget stay hardcoded in the runtime.",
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
