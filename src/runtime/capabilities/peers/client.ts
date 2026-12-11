import { randomUUID } from "node:crypto";
import { z } from "zod";

// A2A 1.0 on the wire: a text part is `{ text }` and a role is the string name. The SDK's internal
// `Part`/`Role` shapes are codec inputs, not what travels, so this module speaks the wire format.
const A2A_VERSION = "1.0";

/**
 * A peer name is also the gateway path segment, so no other character may reach a URL. The config
 * schema applies the same rule at parse time; this copy guards every other caller.
 */
export const PEER_NAME = /^[a-z0-9-]+$/u;

/** LiteLLM registers A2A under this prefix; issue #9 and the deployment docs agree. */
const A2A_PATH = "a2a";

const REDIRECT_STATUSES = new Set([301, 302, 303, 308, 307]);

const partSchema = z.object({ text: z.string() }).loose();
const messageSchema = z.object({ parts: z.array(partSchema) }).loose();

// A reply is a message, or a task whose text lives in the status message and its artifacts.
const resultSchema = z
  .object({
    message: messageSchema.optional(),
    task: z
      .object({
        status: z.object({ message: messageSchema.optional() }).loose().optional(),
        artifacts: z.array(z.object({ parts: z.array(partSchema) }).loose()).optional(),
      })
      .loose()
      .optional(),
  })
  .loose();

const envelopeSchema = z
  .object({
    error: z.object({ message: z.string().optional() }).loose().optional(),
    result: z.unknown().optional(),
  })
  .loose();

/** One A2A `SendMessage` to a peer through the LiteLLM gateway. Never retried. */
export interface PeerClient {
  readonly send: (peer: string, text: string) => Promise<string>;
}

/**
 * The absolute URL the gateway serves one peer at.
 *
 * Validating here, not only in the config, keeps every caller — including one that builds a name
 * from a request — inside `/a2a/<name>`.
 */
export function peerUrl(gateway: URL, peer: string, suffix = ""): URL {
  if (!PEER_NAME.test(peer)) {
    throw new Error("A peer name may contain only lowercase letters, digits, and hyphens.");
  }
  return new URL(`${A2A_PATH}/${peer}${suffix}`, gateway);
}

const joinText = (parts: readonly { text: string }[] | undefined): string =>
  (parts ?? [])
    .map((part) => part.text)
    .join("\n")
    .trim();

/** The text a peer answered with: a message reply, or a task with a status message or artifacts. */
function replyText(result: unknown): string {
  const parsed = resultSchema.safeParse(result);
  if (!parsed.success) return "";
  const { message, task } = parsed.data;
  if (message) return joinText(message.parts);
  if (!task) return "";
  const statusParts = task.status?.message?.parts;
  const statusText = joinText(statusParts);
  const statusKey = (statusParts ?? []).map((part) => part.text).join("\n");
  const artifacts = task.artifacts ?? [];
  return [
    statusText,
    ...artifacts
      .filter((artifact) => artifact.parts.map((part) => part.text).join("\n") !== statusKey)
      .map((artifact) => joinText(artifact.parts)),
  ]
    .filter(Boolean)
    .join("\n")
    .trim();
}

/** A failure class a caller can act on, never the underlying message, which may quote headers. */
function failureClass(error: unknown): string {
  const timedOut =
    error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
  return timedOut ? "timed out" : "could not be reached";
}

/**
 * Node's fetch can put the offending header value in its error message, and the header here is the
 * API key, so a transport failure is replaced rather than rethrown.
 */
async function fetchSafely(url: URL, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (error) {
    throw new Error(failureClass(error));
  }
}

/**
 * One request, following at most one redirect and only within the peer's own path.
 *
 * LiteLLM registers `POST /a2a/{agent_id}` on its `jsonrpc_router` (no prefix) and
 * `GET /a2a/{agent_id}/.well-known/agent-card.json`, both exactly
 * (`litellm/proxy/agent_endpoints/a2a_endpoints.py`), so neither call normally redirects.
 * `/a2a/{agent_id}/message/send` is the same handler under a second path, not the only one.
 * An ingress in front of the gateway can still add one, and following it blindly would replay the
 * prompt at whatever host the `Location` names. A redirect that leaves the origin or the peer's
 * path, a second hop, or a status that would rewrite `POST` to `GET` all fail instead.
 */
export async function peerRequest(
  url: URL,
  init: RequestInit,
  method: "GET" | "POST",
): Promise<Response> {
  const response = await fetchSafely(url, { ...init, method, redirect: "manual" });
  if (!REDIRECT_STATUSES.has(response.status)) return response;

  const location = response.headers.get("location");
  if (!location) throw new Error(`the gateway redirected ${url.pathname} without a location`);
  // 301, 302, and 303 rewrite a POST to GET, which would drop the message body.
  if (method === "POST" && response.status !== 307 && response.status !== 308) {
    throw new Error(
      `the gateway redirected the message with HTTP ${response.status}, which would drop it`,
    );
  }
  const next = new URL(location, url);
  if (next.origin !== url.origin) {
    throw new Error(`the gateway redirected ${url.pathname} to another origin`);
  }
  if (!next.pathname.startsWith(`${url.pathname}/`)) {
    throw new Error(`the gateway redirected ${url.pathname} outside the peer path`);
  }
  // `redirect: "error"` makes a second hop fail instead of chaining.
  return fetchSafely(next, { ...init, method, redirect: "error" });
}

export function createPeerClient(input: {
  readonly gateway: URL;
  readonly apiKey: string;
  readonly timeoutMs: number;
}): PeerClient {
  return {
    async send(peer: string, prompt: string): Promise<string> {
      const response = await peerRequest(
        peerUrl(input.gateway, peer),
        {
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization: `Bearer ${input.apiKey}`,
            // Every colonist listener rejects a request without it, so a version-less call would be
            // answered with a protocol error instead of a reply.
            "A2A-Version": A2A_VERSION,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: randomUUID(),
            method: "SendMessage",
            params: {
              tenant: "",
              message: {
                messageId: randomUUID(),
                contextId: randomUUID(),
                role: "ROLE_USER",
                parts: [{ text: prompt }],
              },
            },
          }),
          signal: AbortSignal.timeout(input.timeoutMs),
        },
        "POST",
      );
      if (!response.ok) {
        // The body may name a key or an internal route; the status is what a caller can act on.
        throw new Error(`the gateway answered with HTTP ${response.status}`);
      }
      const envelope = envelopeSchema.safeParse(await response.json().catch(() => undefined));
      if (!envelope.success) throw new Error("the peer returned an invalid A2A response");
      if (envelope.data.error) {
        throw new Error(
          `the peer rejected the message: ${envelope.data.error.message ?? "an A2A error"}`,
        );
      }
      const answer = replyText(envelope.data.result);
      if (!answer) throw new Error("the peer returned no text");
      return answer;
    },
  };
}
