import { Type } from "@earendil-works/pi-ai";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { readPeerOrigin } from "../../llm/turn-context.js";
import type { PeersCapability, PeerTarget } from "./directory.js";

/** The one model tool the peers capability adds. */
export const SPEAK_TOOL_NAME = "speak_to_colonist";

const speakSchema = Type.Object({
  peer: Type.String({
    description: "Name of the colonist to ask. Use one of the names in the Colony peers section.",
  }),
  message: Type.String({
    description:
      "The self-contained question or subtask to send. The peer does not see this conversation.",
  }),
});

export interface SpeakToolOptions {
  readonly peers: PeersCapability;
  /** The boot-time directory. Names resolve in code; the model never supplies a URL. */
  readonly directory: readonly PeerTarget[];
  /** This colonist's `metadata.id`, sent as `cloud-colony/peer-origin`. */
  readonly caller: string;
  /** One line per call so a runaway chain is visible. Defaults to `console.log`. */
  readonly log?: (line: string) => void;
}

/** Strip anything that would break a one-line log entry. */
function oneLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

/**
 * `speak_to_colonist`: one stateless A2A `SendMessage` to a named peer, returning that peer's
 * text. A side-effecting call, so the task is `replay: "unsafe"` and is never retried.
 *
 * The immediate requester is excluded locally: a request that came from peer `B` may consult any
 * other colonist but not `B`, and the refusal happens before any HTTP request. The tool error names
 * the peer and tells the model to choose another peer or answer directly.
 */
export function createSpeakToColonistTool(
  options: SpeakToolOptions,
): ToolRegistration<typeof speakSchema> {
  const names = options.directory.map(({ name }) => name);
  const available = names.length === 0 ? "none" : names.join(", ");
  const log = options.log ?? ((line: string) => console.log(line));

  return {
    name: SPEAK_TOOL_NAME,
    description:
      "Ask another colonist a self-contained question or hand it a subtask, and use its answer. The peer receives only the message you supply and does not see this conversation.",
    parameters: speakSchema,
    replay: "unsafe",
    async execute({ peer, message }, api, context) {
      const startedAt = Date.now();
      let outcome = "ok";
      try {
        const requester = await readPeerOrigin(api, context);
        if (requester !== undefined && peer === requester) {
          throw new Error(
            `colonist '${peer}' asked this request; choose another peer or answer directly.`,
          );
        }
        const target = options.directory.find(({ name }) => name === peer);
        if (!target || !options.peers.isAllowed(peer)) {
          throw new Error(`unknown peer '${peer}'. Available peers: ${available}.`);
        }
        const answer = await options.peers.send(target, message, {
          caller: options.caller,
          ...(context.abortSignal ? { signal: context.abortSignal } : {}),
        });
        return { output: [{ type: "text", text: answer }] };
      } catch (error) {
        const reason = oneLine(error instanceof Error ? error.message : "an unknown error");
        outcome = `error: ${reason}`;
        return {
          output: [{ type: "text", text: `speak_to_colonist to '${peer}' failed: ${reason}` }],
          isError: true,
        };
      } finally {
        log(
          `speak_to_colonist caller=${options.caller} target=${peer} durationMs=${Date.now() - startedAt} outcome=${outcome}`,
        );
      }
    },
  };
}
