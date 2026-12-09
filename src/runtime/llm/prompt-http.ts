import { Buffer } from "node:buffer";
import { normalizeOperatorText, type OperatorPrompt } from "./prompt.js";
import type { PromptSource } from "./prompt-source.js";

/** The parts of the prompt config a URL source needs. Auth is already folded into `headers`. */
export interface PromptHttpConfig {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly maxBytes: number;
  readonly timeoutMs: number;
  /** The config field named in errors, so a LiteLLM failure does not claim to be a URL prompt. */
  readonly errorPrefix?: string;
  /** A log-safe label that replaces the URL, for sources whose identity is a prompt id. */
  readonly label?: string;
}

/** A log-safe label: origin and path, without a query that may name a deployment. */
export function promptUrlLabel(value: string): string {
  const url = URL.parse(value);
  return url ? `${url.origin}${url.pathname}` : value;
}

/** The destination `config explain` prints, so a Cilium rule can name the same host and port. */
export function promptEgress(value: string): { host: string; port: number } {
  const url = URL.parse(value);
  if (!url) throw new Error(`${value} is not a valid prompt URL.`);
  return {
    host: url.hostname,
    port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
  };
}

/**
 * Fold `basicAuth` into the same header map as generic headers. The schema rejects an explicit
 * Authorization header together with `basicAuth`, so one cannot silently win over the other.
 */
export function promptAuthHeaders(input: {
  readonly basicAuth?: { readonly username: string; readonly password: string } | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}): Record<string, string> {
  const headers = { ...input.headers };
  if (input.basicAuth) {
    const credentials = `${input.basicAuth.username}:${input.basicAuth.password}`;
    headers.Authorization = `Basic ${Buffer.from(credentials, "utf8").toString("base64")}`;
  }
  return headers;
}

/**
 * Read a prompt response with a hard byte cap. Content-Length is only a hint, so the stream is
 * counted as it arrives; a response without a body still goes through the same cap.
 */
async function readCapped(
  response: Response,
  maxBytes: number,
  prefix: string,
  label: string,
): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(
      `${prefix} ${label}: response exceeds prompt.maxBytes (${maxBytes} bytes). Shorten the prompt or raise prompt.maxBytes.`,
    );
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new Error(
        `${prefix} ${label}: response exceeds prompt.maxBytes (${maxBytes} bytes). Shorten the prompt or raise prompt.maxBytes.`,
      );
    }
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(
          `${prefix} ${label}: response exceeds prompt.maxBytes (${maxBytes} bytes). Shorten the prompt or raise prompt.maxBytes.`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

/**
 * Fetch one prompt body. Redirects are refused rather than followed: the configured URL is also
 * the egress rule, and a Location the operator did not approve must not become a second
 * destination. Transport errors are replaced so a header value can never reach a log.
 */
export async function fetchPromptBody(config: PromptHttpConfig): Promise<string> {
  const prefix = config.errorPrefix ?? "prompt.url";
  const label = config.label ?? promptUrlLabel(config.url);
  let response: Response;
  try {
    response = await fetch(config.url, {
      method: "GET",
      headers: config.headers,
      redirect: "manual",
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (error) {
    const timedOut =
      error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new Error(
      `${prefix} ${label}: ${timedOut ? `timed out after ${config.timeoutMs} ms.` : "could not be reached."}`,
    );
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(
      `${prefix} ${label}: answered with HTTP ${response.status}; redirects are not followed.`,
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`${prefix} ${label}: answered with HTTP ${response.status}.`);
  }
  const bytes = await readCapped(response, config.maxBytes, prefix, label);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${prefix} ${label}: is not valid UTF-8. Save the prompt as UTF-8 text.`);
  }
  return normalizeOperatorText(text, `${prefix} ${label}`);
}

/** A plain-text HTTP(S) prompt source: the response body is the overlay. */
export class TextPromptSource implements PromptSource {
  readonly kind = "url" as const;
  readonly label: string;

  constructor(private readonly config: PromptHttpConfig) {
    this.label = promptUrlLabel(config.url);
  }

  async load(): Promise<OperatorPrompt> {
    return { text: await fetchPromptBody(this.config), source: "url" };
  }
}
