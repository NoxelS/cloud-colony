import { randomUUID } from "node:crypto";
import { peerUrl } from "./directory.js";

// A2A 1.0 on the wire: a text part is `{ text }` and a role is the string name. The SDK's internal
// `Part`/`Role` shapes are codec inputs, not what travels, so this module speaks the wire format.
const A2A_VERSION = "1.0";
// A peer runs its own model call, so the budget matches the local one rather than discovery's.
const REQUEST_TIMEOUT_MS = 30_000;

/** One A2A `SendMessage` to a peer through the LiteLLM gateway. Never retried. */
export interface PeerClient {
  readonly send: (peer: string, text: string) => Promise<string>;
}

interface WirePart {
  readonly text?: string;
}

function textsOf(parts: readonly WirePart[] | undefined): string[] {
  return (parts ?? []).flatMap(({ text }) => (typeof text === "string" ? [text] : []));
}

/**
 * The text a peer answered with. A peer answers either as a message or as a task, and a task carries
 * its text in the status message and in its artifacts.
 */
function replyText(result: Record<string, unknown>): string {
  const texts =
    typeof result.messageId === "string"
      ? textsOf(result.parts as WirePart[] | undefined)
      : [
          ...textsOf(
            (result.status as { message?: { parts?: WirePart[] } } | undefined)?.message?.parts,
          ),
          ...((result.artifacts as { parts?: WirePart[] }[] | undefined) ?? []).flatMap(
            ({ parts }) => textsOf(parts),
          ),
        ];
  return texts.join("\n").trim();
}

export function createPeerClient(input: {
  readonly gateway: URL;
  readonly apiKey: string;
}): PeerClient {
  return {
    async send(peer: string, prompt: string): Promise<string> {
      // The gateway routes on the path, so the name must already be a plain path segment.
      const response = await fetch(peerUrl(input.gateway, peer), {
        method: "POST",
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
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        // The body may name a key or an internal route; the status is what a caller can act on.
        throw new Error(`The gateway answered peer '${peer}' with HTTP ${response.status}.`);
      }
      const envelope = (await response.json()) as {
        error?: { message?: string };
        result?: Record<string, unknown>;
      };
      if (envelope.error) {
        throw new Error(
          `Peer '${peer}' rejected the message: ${envelope.error.message ?? "an A2A error."}`,
        );
      }
      if (!envelope.result) throw new Error(`Peer '${peer}' returned no A2A result.`);
      const answer = replyText(envelope.result);
      if (!answer) throw new Error(`Peer '${peer}' returned no text.`);
      return answer;
    },
  };
}
