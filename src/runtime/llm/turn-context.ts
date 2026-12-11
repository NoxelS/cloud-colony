import type { Context } from "@earendil-works/chord/context";
import {
  type Conversation,
  defineDoc,
  type JsonObject,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";

/** The persisted per-turn state the peer tool reads. Only the immediate requester is kept. */
export interface StoredTurnCaller extends JsonObject {
  peerOrigin: string | null;
}

/**
 * One conversation-scoped document naming the colonist that asked the current turn. The generator
 * writes it before submitting, so a tool task always sees the turn that started it, and a durable
 * recovery rewrites it from the persisted turn before resuming. No chain or depth is stored.
 */
export const TurnCallerDoc = defineDoc<StoredTurnCaller>({
  kind: "cloud-colony.turn-caller",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ peerOrigin: null }),
  checkpointWhen: () => true,
});

/** Record the immediate requester before a turn's model run starts. */
export async function recordPeerOrigin(
  conversation: Conversation,
  peerOrigin: string | undefined,
  context: Context,
): Promise<void> {
  await conversation.commit(async (tx) => {
    const doc = await tx.doc(TurnCallerDoc, conversation.id);
    doc.peerOrigin = peerOrigin ?? null;
  }, context);
}

/** The immediate requester of the turn this tool belongs to, if the turn came from a peer. */
export async function readPeerOrigin(
  api: Pick<ToolExecutionApi, "conversationId" | "snapshot">,
  context: Context,
): Promise<string | undefined> {
  const doc = await api.snapshot(TurnCallerDoc, api.conversationId, context);
  return doc?.peerOrigin ?? undefined;
}
