import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { parse, stringify } from "yaml";
import { mcpBlock, mcpCredentials } from "../../runtime/capabilities/mcp/index.js";
import { loadConfigDetail, MAX_INLINE_CONFIG_B64_BYTES } from "../../runtime/config/load.js";
import type { ColonistConfig } from "../../runtime/config/schema.js";
import {
  gatewayEndpoint,
  LENS_PROFILE_ID,
  LITELLM_PROFILE_ID,
  lensProfileYaml,
  litellmProfileYaml,
  normalizeOrigin,
  sandboxPolicyYaml,
} from "./defaults.js";

/** The setup writes the discovered gateway URL here; the initial command waits for it. */
export const BASE_URL_MARKER = "/sandbox/colonist.base-url";
export const RESTART_POLICY = "on-failure";
export const SANDBOX_COMMAND = [
  "/usr/local/bin/node",
  "/app/dist/agents/colonist/index.js",
] as const;

export interface SandboxBuildOptions {
  readonly configPath: string;
  readonly policyPath?: string;
  readonly profilePaths: readonly string[];
  readonly name?: string;
  readonly image: string;
  readonly baseUrl?: string;
  /** Extra non-secret sandbox environment, already resolved from the process environment. */
  readonly env?: Readonly<Record<string, string>>;
  /** Working directory for generated policy and profile files. Defaults to a fresh temp dir. */
  readonly tempDir?: string;
}

export interface SandboxProfile {
  readonly id: string;
  /** File passed to `profile lint` and `profile import`. */
  readonly file: string;
  readonly digest: string;
  /** Environment keys whose values the provider instance should read from the process. */
  readonly credentialEnv: readonly string[];
}

export interface SandboxPlan {
  readonly name: string;
  readonly image: string;
  readonly configB64: string;
  readonly policyFile: string;
  readonly profiles: readonly SandboxProfile[];
  readonly env: Readonly<Record<string, string>>;
  readonly port: number;
  readonly command: readonly string[];
  readonly labels: readonly string[];
  readonly annotations: readonly string[];
  readonly hash: string;
  readonly advertisedOrigin?: string;
  /** True when server.baseUrl came from the config and must match the gateway's exposed URL. */
  readonly requireGatewayOriginMatch: boolean;
  readonly tempDir: string;
}

function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function assertSandboxName(name: string): void {
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(name)) {
    throw new Error(
      `Sandbox name ${JSON.stringify(name)} must contain only lowercase letters, digits, and hyphens, and must not start or end with a hyphen.`,
    );
  }
}

function assertConfigForSandbox(config: ColonistConfig): void {
  if (config.server.port === 0) {
    throw new Error(
      "server.port is 0, which binds an ephemeral port. A sandbox must expose a fixed port; set server.port to the A2A port.",
    );
  }
  if (config.prompt?.file !== undefined) {
    throw new Error(
      "prompt.file needs a mounted file, which a sandbox does not have. Use prompt.url or prompt.litellm, or bake the overlay into the image.",
    );
  }
}

function assertPromptEgress(config: ColonistConfig, policyPath: string | undefined): void {
  if (policyPath === undefined && config.prompt?.url !== undefined) {
    throw new Error(
      "prompt.url needs a policy rule for its destination. Pass --policy with a policy that allows that host, or switch to prompt.litellm so the LiteLLM profile covers it.",
    );
  }
}

interface ProfileDocument {
  readonly id: string;
  readonly file: string;
  readonly digest: string;
  readonly credentialEnv: readonly string[];
}

function profileId(value: unknown, file: string): string {
  const fallback = basename(file, extname(file));
  const raw = typeof value === "string" && value.length > 0 ? value : fallback;
  const id = raw.startsWith("colony-") ? raw : `colony-${raw}`;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id)) {
    throw new Error(
      `Profile ${file}: id ${JSON.stringify(id)} must be lowercase kebab-case (a-z, 0-9, and hyphens).`,
    );
  }
  return id;
}

function credentialEnvironment(
  profileId: string,
  credentials: unknown,
  env: NodeJS.ProcessEnv,
): string[] {
  if (credentials === undefined) return [];
  if (!Array.isArray(credentials)) {
    throw new Error(`Profile ${profileId}: credentials must be a list.`);
  }
  const selected: string[] = [];
  for (const [index, entry] of credentials.entries()) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`Profile ${profileId}: credentials[${index}] must be a mapping.`);
    }
    const credential = entry as Record<string, unknown>;
    const names = Array.isArray(credential.env_vars)
      ? credential.env_vars.filter((name): name is string => typeof name === "string")
      : [];
    const required = credential.required === true;
    const key = names.find((name) => (env[name] ?? "").trim().length > 0);
    if (key !== undefined) {
      if (!selected.includes(key)) selected.push(key);
      continue;
    }
    if (!required) continue;
    if (names.length === 0) {
      throw new Error(
        `Profile ${profileId}: credential ${String(credential.name ?? index)} has no env_vars. The sandbox setup only passes static environment credentials; runtime or token-grant profiles are out of scope.`,
      );
    }
    throw new Error(
      `Profile ${profileId}: required credential ${String(credential.name ?? index)} needs one of ${names.join(", ")} in the environment.`,
    );
  }
  return selected;
}

function readProfileSource(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(
      `Profile ${file}: ${code === "ENOENT" ? "the file does not exist." : `could not be read (${String(code ?? "unknown error")}).`}`,
    );
  }
}

function readProfile(
  file: string,
  env: NodeJS.ProcessEnv,
  tempDir: string,
  index: number,
): ProfileDocument {
  const source = readProfileSource(file);
  const parsed: unknown = parse(source);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Profile ${file}: expected a YAML mapping.`);
  }
  const record = parsed as Record<string, unknown>;
  const id = profileId(record.id, file);
  const rewritten = stringify({ ...record, id }, { lineWidth: 0 });
  const rewrittenFile = join(tempDir, `profile-${index}-${id}.yaml`);
  writeFileSync(rewrittenFile, rewritten);
  return {
    id,
    file: rewrittenFile,
    digest: digest(rewritten),
    credentialEnv: credentialEnvironment(id, record.credentials, env),
  };
}

function writeGenerated(file: string, content: string): void {
  writeFileSync(file, content);
}

function commandFor(advertisedOrigin: string | undefined): readonly string[] {
  if (advertisedOrigin !== undefined) return SANDBOX_COMMAND;
  // The gateway assigns the service URL, so the advertised origin cannot be known before create.
  // The setup writes it to BASE_URL_MARKER as soon as the sandbox exists; the main process waits
  // for that file rather than serving a card with the sandbox's loopback origin.
  const script = [
    `while [ ! -s ${BASE_URL_MARKER} ]; do sleep 1; done`,
    `COLONIST_BASE_URL="$(cat ${BASE_URL_MARKER})"`,
    "export COLONIST_BASE_URL",
    `exec ${SANDBOX_COMMAND.join(" ")}`,
  ].join("; ");
  return ["sh", "-c", script];
}

function interpolationNames(value: unknown, names = new Set<string>()): string[] {
  if (typeof value === "string") {
    for (const match of value.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu)) {
      if (match[1] !== undefined) names.add(match[1]);
    }
    return [...names].sort();
  }
  if (Array.isArray(value)) {
    for (const item of value) interpolationNames(item, names);
    return [...names].sort();
  }
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) interpolationNames(item, names);
  }
  return [...names].sort();
}

function readPolicy(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(
      `Policy ${file}: ${code === "ENOENT" ? "the file does not exist." : `could not be read (${String(code ?? "unknown error")}).`}`,
    );
  }
}

export function buildSandboxPlan(
  options: SandboxBuildOptions,
  env: NodeJS.ProcessEnv = process.env,
): SandboxPlan {
  const { config } = loadConfigDetail(options.configPath, env);
  assertConfigForSandbox(config);
  assertPromptEgress(config, options.policyPath);
  const tempDir = options.tempDir ?? mkdtempSync(join(tmpdir(), "cloud-colony-sandbox-"));

  const configSource = readFileSync(options.configPath);
  const configB64 = configSource.toString("base64");
  if (configB64.length > MAX_INLINE_CONFIG_B64_BYTES) {
    throw new Error(
      `The config is ${configB64.length} base64 bytes; OpenShell limits one environment value to ${MAX_INLINE_CONFIG_B64_BYTES} bytes. Shorten the config or deliver it through a mounted file.`,
    );
  }

  const litellmValue = env.LITELLM_BASE_URL?.trim();
  if (!litellmValue) {
    throw new Error(
      "LITELLM_BASE_URL is required to generate the default LiteLLM profile and policy. Set it to the gateway's OpenAI-compatible URL including /v1.",
    );
  }
  const litellm = gatewayEndpoint(litellmValue, "LITELLM_BASE_URL");
  const lensValue = env.LENS_OTLP_ENDPOINT?.trim();
  const tracingKey = env.LITELLM_TRACING_KEY?.trim();
  if (Boolean(lensValue) !== Boolean(tracingKey)) {
    throw new Error("Set both LENS_OTLP_ENDPOINT and LITELLM_TRACING_KEY to enable tracing.");
  }
  const lens = lensValue ? gatewayEndpoint(lensValue, "LENS_OTLP_ENDPOINT") : undefined;

  const { allow } = mcpBlock.parse(config.capabilities?.mcp ?? {});
  const credentials = mcpCredentials(allow, env);
  const profiles: ProfileDocument[] = [];
  if (options.profilePaths.length > 0) {
    for (const [index, file] of options.profilePaths.entries()) {
      profiles.push(readProfile(file, env, tempDir, index));
    }
  } else {
    const litellmFile = join(tempDir, "profile-litellm.yaml");
    const id = allow.length
      ? `colony-mcp-${digest(JSON.stringify([litellm.url, credentials])).slice(0, 12)}`
      : LITELLM_PROFILE_ID;
    writeGenerated(litellmFile, litellmProfileYaml(litellm, allow, env, id));
    profiles.push(readProfile(litellmFile, env, tempDir, 0));
    if (lens) {
      const lensFile = join(tempDir, "profile-lens.yaml");
      writeGenerated(lensFile, lensProfileYaml(lens));
      profiles.push({
        id: LENS_PROFILE_ID,
        file: lensFile,
        digest: digest(readFileSync(lensFile)),
        credentialEnv: credentialEnvironment(
          LENS_PROFILE_ID,
          [{ name: "tracing_key", env_vars: ["LITELLM_TRACING_KEY"], required: true }],
          env,
        ),
      });
    }
  }

  const declaredCredentials = new Set(profiles.flatMap((profile) => profile.credentialEnv));
  const profileIds = new Set<string>();
  for (const profile of profiles) {
    if (profileIds.has(profile.id)) {
      throw new Error(
        `Two profiles resolve to the id ${profile.id}. Give each profile a distinct id before creating the sandbox.`,
      );
    }
    profileIds.add(profile.id);
  }
  // The runtime reads these names at boot. A profile must supply each one as a placeholder, or
  // boot fails inside the sandbox after the setup has already reported success.
  for (const name of [
    "LITELLM_API_KEY",
    ...credentials.flatMap((c) => c.env_vars),
    ...(lens ? ["LITELLM_TRACING_KEY"] : []),
  ]) {
    if (!declaredCredentials.has(name)) {
      throw new Error(
        `No profile supplies ${name}. Add a profile whose credentials env_vars include ${name}, or remove the environment variable that requires it.`,
      );
    }
  }

  const policyPath = options.policyPath ?? join(tempDir, "policy.yaml");
  if (options.policyPath === undefined) {
    writeGenerated(policyPath, sandboxPolicyYaml(lens));
  }
  const policySource = readPolicy(policyPath);

  const advertisedOrigin =
    options.baseUrl !== undefined
      ? normalizeOrigin(options.baseUrl, "--base-url")
      : config.server.baseUrl !== undefined
        ? normalizeOrigin(config.server.baseUrl, "server.baseUrl")
        : undefined;
  const directBaseUrl = options.baseUrl !== undefined ? advertisedOrigin : undefined;

  // Pass canonical URLs: a trailing slash is part of the URL the policy matches, and the Lens
  // endpoint path is exact. The parsed path already has its trailing slashes removed.
  const litellmBase = `${litellm.url.origin}${litellm.path === "/" ? "" : litellm.path}`;
  const lensEndpoint = lens ? `${lens.url.origin}${lens.path}` : undefined;
  const managedEnv = [
    "COLONIST_CONFIG_B64",
    "LITELLM_BASE_URL",
    "LENS_OTLP_ENDPOINT",
    "COLONIST_BASE_URL",
  ];
  const extraEnv = options.env ?? {};
  for (const key of Object.keys(extraEnv)) {
    if (managedEnv.includes(key) || key.startsWith("OPENSHELL_")) {
      throw new Error(`${key} is managed by the sandbox setup and cannot be passed with --env.`);
    }
    if (
      declaredCredentials.has(key) ||
      /^MCP_.*_TOKEN$/u.test(key) ||
      key === "LITELLM_API_KEY" ||
      key === "LITELLM_TRACING_KEY"
    ) {
      throw new Error(
        `${key} is supplied by a provider and cannot be passed with --env; the agent must receive only the placeholder.`,
      );
    }
  }
  const envForSandbox: Record<string, string> = {
    COLONIST_CONFIG_B64: configB64,
    LITELLM_BASE_URL: litellmBase,
    ...(lensEndpoint !== undefined ? { LENS_OTLP_ENDPOINT: lensEndpoint } : {}),
    ...(directBaseUrl !== undefined ? { COLONIST_BASE_URL: directBaseUrl } : {}),
    ...extraEnv,
  };

  // The config may interpolate values. Anything not supplied by the sandbox env or a provider
  // placeholder cannot be resolved at boot, so reject it here instead of inside the sandbox.
  for (const name of interpolationNames(parse(configSource.toString("utf8")))) {
    if (envForSandbox[name] === undefined && !declaredCredentials.has(name)) {
      throw new Error(
        `The config references \${${name}}, but the sandbox has no value for it. Add a provider profile that declares ${name}, or remove the reference.`,
      );
    }
  }

  const command = commandFor(advertisedOrigin);
  const name = options.name ?? config.metadata.id;
  assertSandboxName(name);
  if (!options.image.trim()) throw new Error("--image must name a container image.");

  const labels = [
    "app.kubernetes.io/name=colonist",
    `app.kubernetes.io/instance=${name}`,
    "cloud-colony.dev/managed-by=colonist-sandbox",
  ];
  const hash = digest(
    stringify(
      {
        configB64,
        policyDigest: digest(policySource),
        profiles: profiles.map(({ id, digest: value }) => ({ id, digest: value })),
        image: options.image,
        port: config.server.port,
        env: envForSandbox,
        command,
        labels,
        restartPolicy: RESTART_POLICY,
      },
      { lineWidth: 0 },
    ),
  );
  const annotations = [`cloud-colony.dev/config-hash=${hash}`];

  return {
    name,
    image: options.image,
    configB64,
    policyFile: policyPath,
    profiles: profiles.map(({ id, file, digest: value, credentialEnv }) => ({
      id,
      file,
      digest: value,
      credentialEnv,
    })),
    env: envForSandbox,
    port: config.server.port,
    command,
    labels,
    annotations,
    hash,
    ...(advertisedOrigin !== undefined ? { advertisedOrigin } : {}),
    requireGatewayOriginMatch: options.baseUrl === undefined && config.server.baseUrl !== undefined,
    tempDir,
  };
}
