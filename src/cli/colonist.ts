import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { toJSONSchema } from "zod";
import { compose } from "../runtime/capabilities/compose.js";
import { type InterpolationRecord, loadConfigDetail } from "../runtime/config/load.js";
import {
  type ColonistConfig,
  colonistSchema,
  type PromptConfig,
} from "../runtime/config/schema.js";
import { resolveModelSettings } from "../runtime/llm/model-settings.js";
import { promptEgress, promptUrlLabel } from "../runtime/llm/prompt-http.js";
import { resolvePromptFile } from "../runtime/llm/prompt-source.js";
import { runSandboxCommand, sandboxUsage } from "./sandbox/index.js";

const REDACTED = "***";

function usage(): string {
  return [
    "Usage:",
    "  pnpm colonist config check <path>      Validate a colonist YAML config.",
    "  pnpm colonist config explain <path>    Print the resolved config and what it enables.",
    "  pnpm colonist schema [--out <file>]    Print the JSON schema for the colonist config.",
    "  pnpm colonist sandbox [options]        Create or update an OpenShell sandbox.",
    "",
    "Note: the JSON schema cannot express the server.baseUrl origin refinement",
    "(HTTP/HTTPS origin with no path, query, or fragment); config check enforces it.",
    "config check validates literal limits only; auto limits are resolved by boot and",
    "config explain.",
  ].join("\n");
}

function requirePath(command: string, value: string | undefined): string {
  if (!value || value.startsWith("-"))
    throw new Error(`${command} requires a path to a colonist YAML file.`);
  return resolve(value);
}

/**
 * Replace values that came from the environment. A config may interpolate a key, and printing that
 * value would put a credential in a terminal or a log.
 */
function redact(value: unknown, interpolated: InterpolationRecord, path: string): unknown {
  if (interpolated.substituted.has(path) || isSensitivePath(path)) return REDACTED;
  if (Array.isArray(value)) {
    return value.map((item, index) => redact(item, interpolated, joinPath(path, index)));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        redact(item, interpolated, joinPath(path, key)),
      ]),
    );
  }
  return value;
}

/**
 * Auth values are masked even when they were written literally: `config explain` may be piped to a
 * log, and a header or basic-auth pair is a credential regardless of where it came from.
 */
function isSensitivePath(path: string): boolean {
  return (
    path === "prompt.basicAuth.username" ||
    path === "prompt.basicAuth.password" ||
    path.startsWith("prompt.headers.")
  );
}

function joinPath(base: string, key: string | number): string {
  return base ? `${base}.${key}` : String(key);
}

async function explain(file: string): Promise<void> {
  const { config, interpolated } = loadConfigDetail(file);
  const composition = compose(config.capabilities, { env: process.env, config });
  const enabled = composition.enabled.map(({ id }) => id);
  console.log(`Resolved config: ${file}`);
  console.log(JSON.stringify(redact(config, interpolated, ""), null, 2));
  await printLimits(config);
  console.log(
    `Capabilities: ${enabled.length > 0 ? enabled.join(", ") : "none (text generation only)."}`,
  );
  // Names only: a value would put a credential in a log.
  console.log(
    `Required secrets: ${
      composition.requiredSecrets.length > 0 ? composition.requiredSecrets.join(", ") : "none."
    }`,
  );
  console.log(
    `Required egress: ${
      composition.requiredEgress.length > 0
        ? composition.requiredEgress.map(({ host, port }) => `${host}:${port}`).join(", ")
        : "none beyond LiteLLM."
    }`,
  );
  printPromptSummary(config.prompt, file, interpolated);
}

/**
 * The effective model and harness limits. `auto` needs `GET /model/info`, and the command stays
 * usable offline, so an unreachable gateway is reported as unresolved instead of failing.
 */
async function printLimits(config: ColonistConfig): Promise<void> {
  const { model, runtime } = config;
  let line = `Model: ${model.id}`;
  try {
    const resolved = await resolveModelSettings(model, runtime, process.env);
    line += ` (context ${resolved.contextWindow}, max output ${resolved.maxTokens}, reasoning ${
      resolved.reasoning ? "on" : "off"
    }, thinking ${resolved.thinkingLevel}).`;
    if (resolved.warning) line += ` ${resolved.warning}`;
  } catch (error) {
    line += ` (limits unresolved: ${error instanceof Error ? error.message : "an unknown error"}).`;
  }
  console.log(line);
  console.log(
    `Harness: stream timeout ${runtime.stream.timeoutMs}ms, provider retries ${runtime.stream.maxRetries}, durable retry ${runtime.retry.enabled ? "on" : "off"}, compaction ${runtime.compaction.reserveTokens}/${runtime.compaction.keepRecentTokens} tokens, shutdown drain ${runtime.shutdown.drainTimeoutMs}ms, telemetry ${runtime.telemetry.exportTimeoutMs}ms.`,
  );
}

/**
 * The prompt location, never its content: `config explain` stays offline, so it cannot and must
 * not load the overlay. A URL that came from the environment is masked like any other value, but
 * its egress is still printed so a Cilium rule can name the same destination.
 */
function printPromptSummary(
  prompt: PromptConfig | undefined,
  file: string,
  interpolated: InterpolationRecord,
): void {
  if (!prompt) {
    console.log("Prompt: base only.");
    return;
  }
  const refresh = prompt.refreshSeconds === 0 ? "boot only" : `every ${prompt.refreshSeconds}s`;
  if (prompt.file !== undefined) {
    const path = interpolated.substituted.has("prompt.file")
      ? REDACTED
      : resolvePromptFile(file, prompt.file);
    console.log(`Prompt: file ${path} (maxBytes ${prompt.maxBytes}, refresh ${refresh}).`);
    return;
  }
  if (prompt.url !== undefined) {
    const url = interpolated.substituted.has("prompt.url") ? REDACTED : promptUrlLabel(prompt.url);
    console.log(
      `Prompt: url ${url} (format ${prompt.format}, timeout ${prompt.timeoutMs}ms, refresh ${refresh}).`,
    );
    const egress = promptEgress(prompt.url);
    console.log(`Prompt egress: ${egress.host}:${egress.port}.`);
    return;
  }
  if (prompt.litellm !== undefined) {
    const { promptId, version, environment } = prompt.litellm;
    const selection = [
      version === undefined ? "" : `v${version}`,
      environment === undefined ? "" : environment,
    ].filter(Boolean);
    console.log(
      `Prompt: litellm ${promptId}${selection.length === 0 ? "" : ` (${selection.join(", ")})`} (timeout ${prompt.timeoutMs}ms, refresh ${refresh}).`,
    );
    // The prompt endpoint lives at the LiteLLM origin, which is already baseline egress.
    const baseUrl = process.env.LITELLM_BASE_URL?.trim();
    if (baseUrl) {
      try {
        const egress = promptEgress(baseUrl);
        console.log(`Prompt egress: ${egress.host}:${egress.port}.`);
        return;
      } catch {
        // Fall through to the baseline line; boot reports the invalid URL.
      }
    }
    console.log("Prompt egress: none beyond LiteLLM.");
    return;
  }
  // The schema requires exactly one source, so this is unreachable for a parsed config.
  console.log("Prompt: base only.");
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (command === "sandbox") {
    if (rest[0] === "--help" || rest[0] === "-h") {
      console.log(sandboxUsage());
      return;
    }
    await runSandboxCommand(rest);
    return;
  }
  if (command === "config" && (rest[0] === "check" || rest[0] === "explain")) {
    const verb = rest[0];
    const file = requirePath(`config ${verb}`, rest[1]);
    if (verb === "explain") {
      await explain(file);
      return;
    }
    loadConfigDetail(file);
    console.log(`${file}: valid colonist config.`);
    return;
  }
  if (command === "schema") {
    const outIndex = rest.indexOf("--out");
    const out = outIndex === -1 ? undefined : rest[outIndex + 1];
    if (outIndex !== -1 && (!out || out.startsWith("-"))) {
      throw new Error("--out requires a file path.");
    }
    const schema = toJSONSchema(colonistSchema, { target: "draft-2020-12" });
    const json = `${JSON.stringify(schema, null, 2)}\n`;
    if (out) {
      writeFileSync(resolve(out), json);
      console.log(`Wrote ${out}.`);
    } else {
      process.stdout.write(json);
    }
    return;
  }
  throw new Error(`Unknown command: ${command ?? "(none)"}.\n${usage()}`);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  // One actionable line and a non-zero exit: an uncaught throw would print a stack trace for a
  // config the operator can read.
  console.error(error instanceof Error ? error.message : "The colonist config could not be read.");
  process.exitCode = 1;
});
