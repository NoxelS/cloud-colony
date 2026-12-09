import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import type { PromptConfig } from "../config/schema.js";
import {
  createPromptSnapshot,
  normalizeOperatorText,
  type OperatorPrompt,
  type PromptSnapshot,
  type PromptSourceKind,
} from "./prompt.js";
import { type PromptHttpConfig, promptAuthHeaders, TextPromptSource } from "./prompt-http.js";
import { LangfusePromptSource } from "./prompt-langfuse.js";
import { DEFAULT_PROMPT_MAX_BYTES } from "./prompt-limits.js";
import { LiteLlmPromptSource } from "./prompt-litellm.js";

/** One place an operator overlay can be loaded from. Implementations differ only in transport. */
export interface PromptSource {
  readonly kind: Exclude<PromptSourceKind, "none">;
  /** A log-safe description: a resolved path or a URL without credentials or a query secret. */
  readonly label: string;
  load(): Promise<OperatorPrompt>;
}

/**
 * Resolve `prompt.file` against the config file's directory. An absolute path is used as written,
 * so a mounted prompt and a repo-relative one behave the same way at boot and in `config explain`.
 */
export function resolvePromptFile(configFile: string, promptFile: string): string {
  return isAbsolute(promptFile) ? promptFile : resolve(dirname(configFile), promptFile);
}

/**
 * A file-backed operator overlay. The limit applies to the raw bytes on disk, before decoding, so
 * a large file is rejected without materializing it as a string.
 */
export class FilePromptSource implements PromptSource {
  readonly kind = "file" as const;
  readonly label: string;

  constructor(
    readonly path: string,
    readonly maxBytes: number = DEFAULT_PROMPT_MAX_BYTES,
  ) {
    this.label = path;
  }

  async load(): Promise<OperatorPrompt> {
    let bytes: Buffer;
    try {
      bytes = await readFile(this.path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        throw new Error(
          `prompt.file ${this.path}: the file does not exist. Create it or remove prompt.file.`,
        );
      }
      throw new Error(
        `prompt.file ${this.path}: could not be read (${String(code ?? "unknown error")}).`,
      );
    }
    if (bytes.byteLength > this.maxBytes) {
      throw new Error(
        `prompt.file ${this.path}: ${bytes.byteLength} bytes exceeds prompt.maxBytes (${this.maxBytes}). Shorten the file or raise prompt.maxBytes.`,
      );
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error(
        `prompt.file ${this.path}: is not valid UTF-8. Save the overlay as UTF-8 text.`,
      );
    }
    return {
      text: normalizeOperatorText(
        text,
        `prompt.file ${this.path}`,
        "Add operator instructions or remove prompt.file.",
      ),
      source: "file",
    };
  }
}

/** What `createPromptSource` needs from the parsed config and the process environment. */
export interface PromptSourceOptions {
  readonly configFile: string;
  readonly prompt: PromptConfig;
  readonly env: NodeJS.ProcessEnv;
}

/** Build the source the prompt block names. The schema has already enforced exactly one source. */
export function createPromptSource(options: PromptSourceOptions): PromptSource {
  if (options.prompt.file !== undefined) {
    return new FilePromptSource(
      resolvePromptFile(options.configFile, options.prompt.file),
      options.prompt.maxBytes,
    );
  }
  if (options.prompt.url !== undefined) {
    const http: PromptHttpConfig = {
      url: options.prompt.url,
      headers: promptAuthHeaders(options.prompt),
      maxBytes: options.prompt.maxBytes,
      timeoutMs: options.prompt.timeoutMs,
    };
    return options.prompt.format === "langfuse"
      ? new LangfusePromptSource(http)
      : new TextPromptSource(http);
  }
  if (options.prompt.litellm !== undefined) {
    const baseUrl = options.env.LITELLM_BASE_URL?.trim();
    const apiKey = options.env.LITELLM_API_KEY?.trim();
    if (!baseUrl || !apiKey) {
      throw new Error(
        "prompt.litellm needs LITELLM_BASE_URL and LITELLM_API_KEY to reach the gateway.",
      );
    }
    const { promptId, version, environment } = options.prompt.litellm;
    return new LiteLlmPromptSource({
      baseUrl,
      apiKey,
      promptId,
      ...(version === undefined ? {} : { version }),
      ...(environment === undefined ? {} : { environment }),
      maxBytes: options.prompt.maxBytes,
      timeoutMs: options.prompt.timeoutMs,
    });
  }
  throw new Error("prompt: exactly one prompt source is required.");
}

export interface PromptStoreOptions {
  readonly refreshSeconds?: number;
  readonly warn?: (message: string) => void;
}

/**
 * Holds the immutable base prompt plus the current overlay. The overlay is loaded once at boot;
 * a positive refresh interval replaces it only after a successful load, so a failed refresh keeps
 * the last known good prompt and the listener stays up. Overlapping refreshes are coalesced.
 */
export class PromptStore {
  private operator: OperatorPrompt | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private refreshInFlight: Promise<void> | undefined;
  private stopped = false;

  constructor(
    private readonly base: string,
    private readonly source: PromptSource | undefined,
    private readonly options: PromptStoreOptions = {},
  ) {}

  /** Load the overlay once and fail closed on any source error. Called before the listener opens. */
  async load(): Promise<PromptSnapshot> {
    if (this.source) this.operator = await this.source.load();
    return this.snapshot();
  }

  /** One immutable view per request: base, overlay, and provenance cannot change during a request. */
  snapshot(): PromptSnapshot {
    return createPromptSnapshot(this.base, this.operator);
  }

  /** Start periodic refresh when the config asks for one. The timer never keeps the process alive. */
  start(): void {
    const seconds = this.options.refreshSeconds ?? 0;
    if (!this.source || seconds <= 0 || this.timer !== undefined) return;
    this.timer = setInterval(() => {
      void this.refresh();
    }, seconds * 1_000);
    this.timer.unref();
  }

  /** Reload now, or join the refresh already in flight. Never starts a second concurrent load. */
  refresh(): Promise<void> {
    if (!this.source || this.stopped) return Promise.resolve();
    if (this.refreshInFlight) return this.refreshInFlight;
    this.refreshInFlight = this.reload();
    return this.refreshInFlight;
  }

  /** Stop periodic refresh. An in-flight load may finish, but its result is discarded. */
  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  private async reload(): Promise<void> {
    const source = this.source;
    if (!source) return;
    try {
      const next = await source.load();
      if (!this.stopped) this.operator = next;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "an unknown error";
      const warn = this.options.warn ?? ((message: string) => console.warn(message));
      warn(
        `Prompt refresh failed for ${source.label}: ${reason} Keeping the last known good prompt.`,
      );
    } finally {
      this.refreshInFlight = undefined;
    }
  }
}
