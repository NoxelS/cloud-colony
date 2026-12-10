import { z } from "zod";
import { httpOriginOf } from "../utils/origin.js";

/** The limits LiteLLM reports for one model. Every value is optional: the proxy may omit any. */
export interface LiteLlmModelInfo {
  readonly maxInputTokens?: number;
  readonly maxOutputTokens?: number;
  readonly supportsReasoning?: boolean;
}

const entrySchema = z
  .object({
    model_name: z.string(),
    model_info: z.record(z.string(), z.unknown()).optional(),
  })
  .loose();

const responseSchema = z.object({ data: z.union([z.array(entrySchema), entrySchema]) }).loose();

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * Read one model's limits from the LiteLLM proxy.
 *
 * The pinned endpoint is `GET /model/info` at the proxy root, not under `/v1`, so the path is
 * parsed away from `LITELLM_BASE_URL` the same way the prompt source does. Response bodies are
 * never quoted in an error: they can name keys or upstream routes.
 */
export async function fetchLiteLlmModelInfo(options: {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly modelId: string;
  readonly timeoutMs: number;
}): Promise<LiteLlmModelInfo> {
  const url = new URL("/model/info", httpOriginOf(options.baseUrl));
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Accept: "application/json", Authorization: `Bearer ${options.apiKey}` },
      signal: AbortSignal.timeout(options.timeoutMs),
    });
  } catch {
    throw new Error(`model limits: LiteLLM did not answer GET ${url.href}.`);
  }
  if (!response.ok) {
    throw new Error(
      `model limits: LiteLLM answered GET ${url.href} with HTTP ${String(response.status)}.`,
    );
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error(`model limits: LiteLLM answered GET ${url.href} with invalid JSON.`);
  }
  const parsed = responseSchema.safeParse(body);
  if (!parsed.success) {
    throw new Error(`model limits: LiteLLM answered GET ${url.href} with invalid JSON.`);
  }
  const entries = Array.isArray(parsed.data.data) ? parsed.data.data : [parsed.data.data];
  const entry = entries.find((candidate) => candidate.model_name === options.modelId);
  if (!entry) {
    throw new Error(`model limits: LiteLLM did not list model "${options.modelId}".`);
  }
  const info = entry.model_info ?? {};
  const maxInputTokens = positiveInt(info.max_input_tokens);
  const maxOutputTokens = positiveInt(info.max_output_tokens ?? info.max_tokens);
  return {
    ...(maxInputTokens === undefined ? {} : { maxInputTokens }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(info.supports_reasoning === true ? { supportsReasoning: true } : {}),
  };
}
