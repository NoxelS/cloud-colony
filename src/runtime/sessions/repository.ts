export interface IncomingTurn {
  readonly messageId: string;
  readonly text: string;
  readonly contextId?: string;
  readonly replyTaskId?: string;
  /** The immediate requester, when this turn arrived from a peer. Only this value is persisted. */
  readonly peerOrigin?: string;
}

export type TurnOutcome =
  | { readonly kind: "completed"; readonly text: string }
  | { readonly kind: "failed"; readonly text: string };

export interface Turn {
  readonly messageId: string;
  readonly text: string;
  readonly contextId: string;
  readonly taskId: string;
  readonly answerMessageId: string;
  readonly replyTaskId?: string;
  readonly replyMessageId?: string;
  readonly peerOrigin?: string;
  readonly submissionId?: string;
  readonly outcome?: TurnOutcome;
  readonly updatedAt: string;
}

export interface SessionRepository {
  admit(input: IncomingTurn): Promise<Turn>;
  task(id: string): Promise<Turn | undefined>;
  pendingContexts(): Promise<string[]>;
  nextPending(contextId: string): Promise<Turn | undefined>;
  conversation(contextId: string): Promise<string | undefined>;
  bindConversation(contextId: string, id: string): Promise<void>;
  recordSubmission(messageId: string, id: string): Promise<void>;
  finish(messageId: string, outcome: TurnOutcome): Promise<void>;
}
