import { randomUUID } from "node:crypto";

export interface StoredTask {
  readonly id: string;
  readonly contextId: string;
  history: string[];
}

export interface TaskStore {
  create(contextId: string): StoredTask;
  get(id: string): StoredTask | undefined;
  append(id: string, entry: string): void;
}

// shortcut: in-memory store loses history on restart; replace with a durable store when tasks must outlive the process.
export function createTaskStore(): TaskStore {
  const tasks = new Map<string, StoredTask>();
  return {
    create(contextId: string): StoredTask {
      const task: StoredTask = { id: randomUUID(), contextId, history: [] };
      tasks.set(task.id, task);
      return task;
    },
    get(id: string): StoredTask | undefined {
      return tasks.get(id);
    },
    append(id: string, entry: string): void {
      const task = tasks.get(id);
      if (task) task.history = [...task.history, entry];
    },
  };
}
