import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { RequestMalformedError, TaskNotFoundError } from "@a2a-js/sdk/errors";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { SessionRepository, Turn, TurnOutcome } from "./repository.js";

interface Row {
  message_id: string;
  text: string;
  context_id: string;
  task_id: string;
  answer_message_id: string;
  reply_task_id: string | null;
  reply_message_id: string | null;
  peer_origin: string | null;
  submission_id: string | null;
  outcome: string | null;
  updated_at: string;
}

export async function openSqliteSessions(path: string): Promise<{
  readonly db: SqliteDatabase;
  readonly storage: SqliteStorage;
  readonly repository: SessionRepository;
}> {
  const parent = dirname(path);
  const parentStat = await stat(parent);
  if (!parentStat.isDirectory())
    throw new Error("sessions.storage.path parent must be a directory.");
  await access(parent, constants.W_OK);
  const db = await openNodeSqliteDatabase(path);
  try {
    await db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;",
    );
    const storage = await SqliteStorage.open(db, { prefix: "pi_" });
    await db.exec(`
      CREATE TABLE IF NOT EXISTS colony_sessions (
        context_id TEXT PRIMARY KEY,
        conversation_id TEXT UNIQUE
      );
      CREATE TABLE IF NOT EXISTS colony_turns (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL UNIQUE,
        text TEXT NOT NULL,
        context_id TEXT NOT NULL REFERENCES colony_sessions(context_id),
        task_id TEXT NOT NULL UNIQUE,
        answer_message_id TEXT NOT NULL UNIQUE,
        reply_task_id TEXT REFERENCES colony_turns(task_id),
        reply_message_id TEXT,
        peer_origin TEXT,
        submission_id TEXT UNIQUE,
        outcome TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS colony_turns_pending ON colony_turns(context_id, sequence) WHERE outcome IS NULL;
    `);
    // An older database predates peer attribution: add the column instead of refusing to boot.
    const columns = await db.all<{ name: string }>("PRAGMA table_info(colony_turns)");
    if (!columns.some(({ name }) => name === "peer_origin")) {
      await db.exec("ALTER TABLE colony_turns ADD COLUMN peer_origin TEXT");
    }
    const repository: SessionRepository = {
      async admit(input) {
        return await db.transaction(async (tx) => {
          const existing = await tx.get<Row>(
            "SELECT * FROM colony_turns WHERE message_id = ?",
            input.messageId,
          );
          if (existing) {
            if (
              existing.text !== input.text ||
              (input.contextId !== undefined && existing.context_id !== input.contextId) ||
              existing.reply_task_id !== (input.replyTaskId ?? null) ||
              existing.peer_origin !== (input.peerOrigin ?? null)
            ) {
              throw new RequestMalformedError("messageId was already used for a different turn.");
            }
            return asTurn(existing);
          }
          let target: Row | undefined;
          if (input.replyTaskId) {
            if (!input.contextId)
              throw new RequestMalformedError("A reply requires an explicit contextId.");
            target = await tx.get<Row>(
              "SELECT * FROM colony_turns WHERE task_id = ?",
              input.replyTaskId,
            );
            const outcome = target?.outcome
              ? (JSON.parse(target.outcome) as TurnOutcome)
              : undefined;
            if (!target || target.context_id !== input.contextId || outcome?.kind !== "completed") {
              throw new TaskNotFoundError();
            }
          }
          const contextId = input.contextId || randomUUID();
          await tx.run("INSERT OR IGNORE INTO colony_sessions(context_id) VALUES (?)", contextId);
          const taskId = randomUUID();
          const answerMessageId = randomUUID();
          const updatedAt = new Date().toISOString();
          await tx.run(
            "INSERT INTO colony_turns(message_id,text,context_id,task_id,answer_message_id,reply_task_id,reply_message_id,peer_origin,updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
            input.messageId,
            input.text,
            contextId,
            taskId,
            answerMessageId,
            input.replyTaskId ?? null,
            target?.answer_message_id ?? null,
            input.peerOrigin ?? null,
            updatedAt,
          );
          const inserted = await tx.get<Row>(
            "SELECT * FROM colony_turns WHERE message_id = ?",
            input.messageId,
          );
          if (!inserted) throw new Error("The inserted session turn is missing.");
          return asTurn(inserted);
        });
      },
      async task(id) {
        const row = await db.get<Row>("SELECT * FROM colony_turns WHERE task_id = ?", id);
        return row && asTurn(row);
      },
      async pendingContexts() {
        return (
          await db.all<{ context_id: string }>(
            "SELECT DISTINCT context_id FROM colony_turns WHERE outcome IS NULL",
          )
        ).map(({ context_id }) => context_id);
      },
      async nextPending(contextId) {
        const row = await db.get<Row>(
          "SELECT * FROM colony_turns WHERE context_id = ? AND outcome IS NULL ORDER BY sequence LIMIT 1",
          contextId,
        );
        return row && asTurn(row);
      },
      async conversation(contextId) {
        return (
          (
            await db.get<{ conversation_id: string | null }>(
              "SELECT conversation_id FROM colony_sessions WHERE context_id = ?",
              contextId,
            )
          )?.conversation_id ?? undefined
        );
      },
      async bindConversation(contextId, id) {
        await db.run(
          "UPDATE colony_sessions SET conversation_id = ? WHERE context_id = ?",
          id,
          contextId,
        );
      },
      async recordSubmission(messageId, id) {
        await db.run(
          "UPDATE colony_turns SET submission_id = ?, updated_at = ? WHERE message_id = ?",
          id,
          new Date().toISOString(),
          messageId,
        );
      },
      async finish(messageId, outcome) {
        await db.run(
          "UPDATE colony_turns SET outcome = ?, updated_at = ? WHERE message_id = ?",
          JSON.stringify(outcome),
          new Date().toISOString(),
          messageId,
        );
      },
    };
    return { db, storage, repository };
  } catch (error) {
    await db.close();
    throw error;
  }
}

function asTurn(row: Row): Turn {
  return {
    messageId: row.message_id,
    text: row.text,
    contextId: row.context_id,
    taskId: row.task_id,
    answerMessageId: row.answer_message_id,
    ...(row.reply_task_id ? { replyTaskId: row.reply_task_id } : {}),
    ...(row.reply_message_id ? { replyMessageId: row.reply_message_id } : {}),
    ...(row.peer_origin ? { peerOrigin: row.peer_origin } : {}),
    ...(row.submission_id ? { submissionId: row.submission_id } : {}),
    ...(row.outcome ? { outcome: JSON.parse(row.outcome) as TurnOutcome } : {}),
    updatedAt: row.updated_at,
  };
}
