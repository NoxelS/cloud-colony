import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { parseDocument } from "yaml";
import type { z } from "zod";
import { type ColonistConfig, colonistSchema } from "./schema.js";

export type { ColonistConfig };

const interpolation = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu;

function interpolate(name: string, env: NodeJS.ProcessEnv): string {
  const replacement = env[name];
  if (replacement === undefined) {
    throw new Error(
      `${name} is referenced in the config but is not set. Export it or remove the \${${name}} reference.`,
    );
  }
  return replacement;
}

function interpolateValue(value: unknown, file: string, env: NodeJS.ProcessEnv): unknown {
  if (typeof value === "string") {
    return value.replace(interpolation, (_match, name: string) => interpolate(name, env));
  }
  if (Array.isArray(value)) return value.map((item) => interpolateValue(item, file, env));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, interpolateValue(item, file, env)]),
    );
  }
  return value;
}

function describeIssues(issues: z.core.$ZodIssue[]): string {
  return issues
    .map((issue) => {
      const path = issue.path.map(String).join(".") || "(root)";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

function parseError(file: string, path: string, message: string): Error {
  const location = path ? `${file}: ${path}` : file;
  return new Error(`${location}: ${message}`);
}

function readSource(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const fix =
      code === "ENOENT"
        ? "The file does not exist. Check the path or create it from configs/colonist.yaml."
        : `The file could not be read (${String(code ?? "unknown error")}). Check that it is a readable file.`;
    throw new Error(`${file}: ${fix}`);
  }
}

export function parseConfig(
  file: string,
  source: string,
  env: NodeJS.ProcessEnv = process.env,
): ColonistConfig {
  const document = parseDocument(source, { prettyErrors: true });
  for (const error of document.errors) {
    const path = error.pos?.[0] !== undefined ? `line ${error.pos[0] + 1}` : "(document)";
    throw parseError(file, path, error.message);
  }
  const parsed = document.toJS({ maxAliasCount: 10 });
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw parseError(
      file,
      "",
      "expected a YAML mapping with apiVersion, kind, metadata, model, and server. Example: copy configs/colonist.yaml.",
    );
  }

  const interpolated = interpolateValue(parsed, file, env);
  const result = colonistSchema.safeParse(interpolated);
  if (!result.success) {
    throw parseError(file, "", describeIssues(result.error.issues));
  }
  return result.data;
}

export function resolveConfigPath(argv: string[], env: NodeJS.ProcessEnv): string | undefined {
  const flagIndex = argv.indexOf("--config");
  if (flagIndex !== -1) {
    const value = argv[flagIndex + 1];
    if (!value || value.startsWith("-")) {
      throw new Error(
        "--config requires a path to a colonist YAML file, for example --config configs/colonist.yaml.",
      );
    }
    return value;
  }
  const fromEnv = env.COLONIST_CONFIG?.trim();
  return fromEnv ? fromEnv : undefined;
}

export function loadConfig(file: string, env: NodeJS.ProcessEnv = process.env): ColonistConfig {
  return parseConfig(file, readSource(file), env);
}

export function configPath(argv: string[], env: NodeJS.ProcessEnv): string {
  const value = resolveConfigPath(argv, env);
  if (!value) {
    throw new Error(
      "No colonist config found. Set COLONIST_CONFIG to the YAML path or pass --config <path>, for example configs/colonist.yaml.",
    );
  }
  return isAbsolute(value) ? value : resolve(value);
}
