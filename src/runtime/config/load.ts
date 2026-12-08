import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { parseDocument } from "yaml";
import { type ColonistConfig, colonistSchema, describeConfigIssues } from "./schema.js";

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

function joinPath(base: string, key: string | number): string {
  return base ? `${base}.${key}` : String(key);
}

// Interpolation replaces a whole string value, so the result is always a string. Coerce
// numeric-looking strings back to numbers so `port: ${PORT}` still satisfies the number schema.
function coerceScalar(value: string): string | number {
  if (/^-?\d+$/.test(value)) return Number(value);
  return value;
}

/**
 * Field paths whose value came from the environment. A printer must mask these rather than show a
 * secret the config interpolated.
 */
export interface InterpolationRecord {
  readonly substituted: Set<string>;
}

function interpolateValue(
  value: unknown,
  file: string,
  path: string,
  env: NodeJS.ProcessEnv,
  record: InterpolationRecord,
): unknown {
  if (typeof value === "string") {
    const matches = [...value.matchAll(interpolation)];
    if (matches.length === 0) return value;
    record.substituted.add(path);
    // A value that is exactly one ${VAR} is a scalar substitution and may be coerced.
    const whole = value.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/u)?.[1];
    if (whole !== undefined) {
      try {
        return coerceScalar(interpolate(whole, env));
      } catch (error) {
        throw interpolationError(file, path, error);
      }
    }
    return value.replace(interpolation, (_match, name: string) => {
      try {
        return interpolate(name, env);
      } catch (error) {
        throw interpolationError(file, path, error);
      }
    });
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      interpolateValue(item, file, joinPath(path, index), env, record),
    );
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        interpolateValue(item, file, joinPath(path, key), env, record),
      ]),
    );
  }
  return value;
}

function interpolationError(file: string, path: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : "Interpolation failed.";
  return parseError(file, path, message);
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

export interface ParseResult {
  readonly config: ColonistConfig;
  readonly interpolated: InterpolationRecord;
}

/**
 * Parse a config and report which field values came from the environment, so a printer can mask
 * them instead of printing a secret.
 */
export function parseConfigDetail(
  file: string,
  source: string,
  env: NodeJS.ProcessEnv = process.env,
): ParseResult {
  const document = parseDocument(source, { prettyErrors: true });
  for (const error of document.errors) {
    const line = error.linePos?.[0]?.line;
    const path = line !== undefined ? `line ${line}` : "(document)";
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

  const record: InterpolationRecord = { substituted: new Set() };
  const interpolated = interpolateValue(parsed, file, "", env, record);
  // The override lands before validation, so `config check`, `config explain`, and boot all see the
  // same value and reject the same bad origin.
  const result = colonistSchema.safeParse(applyBaseUrl(interpolated, env));
  if (!result.success) {
    throw parseError(file, "", describeConfigIssues(result.error.issues));
  }
  return { config: result.data, interpolated: record };
}

export function parseConfig(
  file: string,
  source: string,
  env: NodeJS.ProcessEnv = process.env,
): ColonistConfig {
  return parseConfigDetail(file, source, env).config;
}

/**
 * The advertised origin comes from the environment when it is set, so a caller can publish a
 * remapped port without editing the mounted config. Appending a `server.baseUrl` line to the file
 * would only parse while `server:` was the last top-level key.
 */
function applyBaseUrl(value: unknown, env: NodeJS.ProcessEnv): unknown {
  const origin = env.COLONIST_BASE_URL?.trim();
  if (!origin || value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  const server = record.server;
  if (server === null || typeof server !== "object" || Array.isArray(server)) return value;
  return { ...record, server: { ...(server as Record<string, unknown>), baseUrl: origin } };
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

export function loadConfigDetail(file: string, env: NodeJS.ProcessEnv = process.env): ParseResult {
  return parseConfigDetail(file, readSource(file), env);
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
