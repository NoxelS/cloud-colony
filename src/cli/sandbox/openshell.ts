import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** The one OpenShell release this repository's setup, policy, and profiles are written for. */
export const OPENSHELL_VERSION = "0.1.12";

const DEFAULT_TIMEOUT_MS = 15 * 60_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export class OpenshellError extends Error {
  constructor(
    readonly args: readonly string[],
    message: string,
    readonly code: string | number | undefined,
  ) {
    super(message);
    this.name = "OpenshellError";
  }
}

const notFound = /not found|does not exist|NotFound/u;

export function isNotFound(error: unknown): boolean {
  return error instanceof OpenshellError && notFound.test(error.message);
}

/** A short command label for errors. Values are never included; arguments stay out of logs. */
function commandLabel(args: readonly string[]): string {
  const head = args.slice(0, 2).join(" ");
  return args.length > 2 ? `openshell ${head} ...` : `openshell ${head}`;
}

export interface RunOptions {
  readonly timeoutMs?: number;
}

/**
 * The CLI boundary. Every gateway operation goes through the pinned `openshell` binary, so tests
 * can replace that one executable and exercise the real reconciliation code.
 */
export class Openshell {
  constructor(readonly executable: string = process.env.OPENSHELL_BIN ?? "openshell") {}

  async run(args: readonly string[], options: RunOptions = {}): Promise<string> {
    try {
      const result = await execFileAsync(this.executable, [...args], {
        encoding: "utf8",
        env: process.env,
        maxBuffer: MAX_OUTPUT_BYTES,
        timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      });
      return result.stdout;
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & {
        readonly stdout?: string;
        readonly stderr?: string;
      };
      if (failure.code === "ENOENT") {
        throw new OpenshellError(
          args,
          `The OpenShell CLI was not found at ${this.executable}. Install openshell ${OPENSHELL_VERSION} and put it on PATH, or set OPENSHELL_BIN.`,
          "ENOENT",
        );
      }
      const detail = (failure.stderr ?? failure.stdout ?? failure.message).trim();
      throw new OpenshellError(
        args,
        `${commandLabel(args)} failed: ${detail.length > 0 ? detail : "the command returned no detail"}`,
        failure.code,
      );
    }
  }

  /** The CLI prints `openshell <version>`; only the version token is compared. */
  async version(): Promise<string> {
    const output = await this.run(["--version"]);
    const version = output.trim().split(/\s+/u).at(-1);
    if (!version) {
      throw new Error("The OpenShell CLI did not report a version.");
    }
    return version;
  }

  async requirePinnedVersion(): Promise<void> {
    const version = await this.version();
    if (version !== OPENSHELL_VERSION) {
      throw new Error(
        `The OpenShell CLI is ${version}; the colonist sandbox setup is pinned to ${OPENSHELL_VERSION}. Install the matching CLI and gateway so policy, profiles, and supervisor releases agree.`,
      );
    }
  }
}
