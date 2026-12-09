import { z } from "zod";
import { httpOriginOf } from "../utils/origin.js";
import { normalizeOperatorText, type OperatorPrompt } from "./prompt.js";
import { fetchPromptBody } from "./prompt-http.js";
import type { PromptSource } from "./prompt-source.js";

const responseSchema = z
  .object({
    prompt_spec: z
      .object({
        version: z.number().int().optional(),
        environment: z.string().optional(),
        litellm_params: z.record(z.string(), z.unknown()).optional(),
      })
      .loose()
      .optional(),
    raw_prompt_template: z.object({ content: z.string().optional() }).loose().nullable().optional(),
  })
  .loose();

/**
 * The prompt body lives in `raw_prompt_template.content` when the proxy resolved it. Older and
 * config-loaded prompts may only carry `litellm_params.prompt_data`, either flat
 * (`{content, metadata}`) or keyed by template name. Both shapes are accepted here.
 */
function promptDataContent(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.content === "string") return record.content;
  const templates = Object.values(record).filter(
    (entry): entry is Record<string, unknown> =>
      entry !== null && typeof entry === "object" && !Array.isArray(entry),
  );
  if (templates.length !== 1) return undefined;
  const content = templates[0]?.content;
  return typeof content === "string" ? content : undefined;
}

export interface LiteLlmPromptOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly promptId: string;
  readonly version?: number | undefined;
  readonly environment?: string | undefined;
  readonly maxBytes: number;
  readonly timeoutMs: number;
}

/**
 * Read a prompt by id from the LiteLLM proxy.
 *
 * The pinned LiteLLM 1.110.x endpoint is `GET /prompts/{prompt_id}` at the proxy root (not under
 * `/v1`). `LITELLM_BASE_URL` carries the OpenAI-compatible `/v1` prefix, so the path is parsed
 * away rather than stripped from the string. A version is requested with the proxy's `.vN`
 * prompt-id suffix and an environment with `?environment=`. The pinned endpoint requires a key
 * with proxy-admin view; `metadata.prompts` narrows access but does not replace that check.
 */
export class LiteLlmPromptSource implements PromptSource {
  readonly kind = "litellm" as const;
  readonly label: string;
  private readonly url: URL;

  constructor(private readonly options: LiteLlmPromptOptions) {
    const origin = httpOriginOf(options.baseUrl);
    const id =
      options.version === undefined ? options.promptId : `${options.promptId}.v${options.version}`;
    this.url = new URL(`/prompts/${encodeURIComponent(id)}`, origin);
    if (options.environment !== undefined) {
      this.url.searchParams.set("environment", options.environment);
    }
    this.label = `${id}${options.environment === undefined ? "" : ` (${options.environment})`}`;
  }

  async load(): Promise<OperatorPrompt> {
    const body = await fetchPromptBody({
      url: this.url.href,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${this.options.apiKey}`,
      },
      maxBytes: this.options.maxBytes,
      timeoutMs: this.options.timeoutMs,
      errorPrefix: "prompt.litellm",
      label: this.label,
    });
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new Error(`prompt.litellm ${this.label}: returned invalid JSON.`);
    }
    const response = responseSchema.safeParse(parsed);
    if (!response.success) {
      throw new Error(`prompt.litellm ${this.label}: did not return a LiteLLM prompt object.`);
    }
    const raw = response.data.raw_prompt_template?.content;
    const content =
      typeof raw === "string" && raw.trim().length > 0
        ? raw
        : promptDataContent(response.data.prompt_spec?.litellm_params?.prompt_data);
    if (content === undefined) {
      throw new Error(`prompt.litellm ${this.label}: returned no prompt content.`);
    }
    const version = response.data.prompt_spec?.version ?? this.options.version;
    const environment = response.data.prompt_spec?.environment ?? this.options.environment;
    return {
      text: normalizeOperatorText(content, `prompt.litellm ${this.label}`),
      source: "litellm",
      ...(version === undefined ? {} : { version }),
      ...(environment === undefined ? {} : { environment }),
    };
  }
}
