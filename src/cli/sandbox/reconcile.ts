import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parse, stringify } from "yaml";
import { isNotFound, Openshell } from "./openshell.js";
import {
  BASE_URL_MARKER,
  buildSandboxPlan,
  RESTART_POLICY,
  type SandboxPlan,
  type SandboxProfile,
} from "./spec.js";

const execFileAsync = promisify(execFile);

// Only a Ready sandbox accepts `sandbox exec` reliably. A provisioning, stopped, completed, or
// errored record is recreated, which is safe because the colonist is stateless.
const REUSABLE_PHASES = new Set(["Ready"]);
const HASH_ANNOTATION = "cloud-colony.dev/config-hash";

interface SandboxRecord {
  readonly name?: string;
  readonly phase?: string;
  readonly annotations?: Record<string, string>;
  readonly labels?: Record<string, string>;
}

interface ServiceRecord {
  readonly sandbox?: string;
  readonly target_port?: number;
  readonly url?: string;
}

interface ServiceList {
  readonly services?: ServiceRecord[];
}

export interface RunSandboxOptions {
  readonly configPath: string;
  readonly policyPath?: string;
  readonly profilePaths: readonly string[];
  readonly name?: string;
  readonly image: string;
  readonly baseUrl?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly build: boolean;
  readonly force: boolean;
  readonly client?: Openshell;
  readonly tempDir?: string;
}

export interface SandboxResult {
  readonly name: string;
  readonly origin: string;
  readonly created: boolean;
}

function providerName(plan: SandboxPlan, profile: SandboxProfile): string {
  return `${plan.name}-${profile.id}`;
}

async function getSandbox(client: Openshell, name: string): Promise<SandboxRecord | undefined> {
  try {
    const output = await client.run(["sandbox", "get", name, "-o", "json"]);
    const parsed: unknown = JSON.parse(output);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Sandbox ${name}: the gateway returned an unexpected JSON document.`);
    }
    return parsed as SandboxRecord;
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function deleteSandbox(client: Openshell, name: string): Promise<void> {
  await client.run(["sandbox", "delete", name]);
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if ((await getSandbox(client, name)) === undefined) return;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`Sandbox ${name} was deleted but is still listed after 60 seconds.`);
}

function exportedResourceVersion(source: string, profileId: string): number | string {
  const parsed: unknown = parse(source);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Profile ${profileId}: the exported profile is not a YAML mapping.`);
  }
  const version = (parsed as Record<string, unknown>).resource_version;
  if (typeof version !== "number" && typeof version !== "string") {
    throw new Error(
      `Profile ${profileId}: the exported profile has no resource_version, so it cannot be updated safely. Delete and re-import the profile, or inspect it with \`openshell profile export ${profileId}\`.`,
    );
  }
  return version;
}

async function ensureProfiles(client: Openshell, plan: SandboxPlan): Promise<void> {
  for (const profile of plan.profiles) {
    await client.run(["profile", "lint", "-f", profile.file]);
    let exported: string | undefined;
    try {
      exported = await client.run(["profile", "export", profile.id, "-o", "yaml"]);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    if (exported === undefined) {
      await client.run(["profile", "import", "-f", profile.file]);
      continue;
    }
    const desired: unknown = parse(readFileSync(profile.file, "utf8"));
    if (desired === null || typeof desired !== "object" || Array.isArray(desired)) {
      throw new Error(`Profile ${profile.id}: the desired profile is not a YAML mapping.`);
    }
    const updateFile = join(plan.tempDir, `update-${profile.id}.yaml`);
    writeFileSync(
      updateFile,
      stringify(
        {
          ...(desired as Record<string, unknown>),
          resource_version: exportedResourceVersion(exported, profile.id),
        },
        { lineWidth: 0 },
      ),
    );
    await client.run(["profile", "update", profile.id, "-f", updateFile]);
  }
}

async function ensureProviders(
  client: Openshell,
  plan: SandboxPlan,
  wait: boolean,
  reapply: boolean,
): Promise<void> {
  for (const profile of plan.profiles) {
    const name = providerName(plan, profile);
    const credentials = profile.credentialEnv.flatMap((key) => ["--credential", key]);
    let exists = true;
    try {
      await client.run(["provider", "get", name]);
    } catch (error) {
      if (!isNotFound(error)) throw error;
      exists = false;
    }
    if (!exists) {
      await client.run([
        "provider",
        "create",
        "--name",
        name,
        "--type",
        profile.id,
        ...credentials,
      ]);
      continue;
    }
    // A routine re-run must not bump the provider generation: a running process holds the previous
    // placeholder. Reapply credentials only when the spec changed or --force asked for it.
    if (reapply && credentials.length > 0) {
      await client.run(["provider", "update", name, ...credentials, ...(wait ? ["--wait"] : [])]);
    }
  }
}

function sandboxCreateArgs(plan: SandboxPlan): string[] {
  return [
    "sandbox",
    "create",
    "--name",
    plan.name,
    "--from",
    plan.image,
    ...plan.profiles.flatMap((profile) => ["--provider", providerName(plan, profile)]),
    "--policy",
    plan.policyFile,
    ...Object.entries(plan.env).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
    ...plan.labels.flatMap((label) => ["--label", label]),
    ...plan.annotations.flatMap((annotation) => ["--annotation", annotation]),
    "--expose",
    String(plan.port),
    "--restart-policy",
    RESTART_POLICY,
    "--detach",
    "--no-tty",
    "--no-auto-providers",
    "--timeout",
    "300",
    "--",
    ...plan.command,
  ];
}

function needsRecreate(
  plan: SandboxPlan,
  existing: SandboxRecord | undefined,
  force: boolean,
): boolean {
  if (!existing || force) return true;
  if (existing.annotations?.[HASH_ANNOTATION] !== plan.hash) return true;
  return !REUSABLE_PHASES.has(existing.phase ?? "");
}

async function serviceOrigin(client: Openshell, name: string, port: number): Promise<string> {
  const read = async (): Promise<string | undefined> => {
    const output = await client.run(["service", "list", name, "-o", "json"]);
    const parsed: unknown = JSON.parse(output);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const services = (parsed as ServiceList).services ?? [];
    const match = services.find((service) => service.target_port === port && service.url);
    if (!match?.url) return undefined;
    const url = URL.parse(match.url);
    if (!url || !["http:", "https:"].includes(url.protocol)) return undefined;
    return url.href;
  };

  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const origin = await read();
    if (origin !== undefined) return origin;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  // Some gateway versions create the endpoint only after the application listens. Ask explicitly
  // once, then keep waiting for the URL to appear.
  await client.run(["service", "expose", name, String(port)]);
  while (Date.now() < deadline + 60_000) {
    const origin = await read();
    if (origin !== undefined) return origin;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(
    `Sandbox ${name} is running but no service URL is exposed on port ${port}. Inspect it with \`openshell service list ${name}\`.`,
  );
}

async function writeAdvertisedOrigin(
  client: Openshell,
  name: string,
  origin: string,
): Promise<void> {
  try {
    await client.run([
      "sandbox",
      "exec",
      name,
      "--workdir",
      "/sandbox",
      "--no-login-shell",
      "--",
      "sh",
      "-c",
      'printf %s "$1" > "$2"',
      "sh",
      origin,
      BASE_URL_MARKER,
    ]);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "the command failed";
    throw new Error(
      `Sandbox ${name} was created, but its A2A origin could not be written to ${BASE_URL_MARKER}: ${detail} The policy must make /sandbox writable. Re-run after fixing the policy, or delete the sandbox.`,
    );
  }
}

async function buildImage(image: string): Promise<void> {
  try {
    await execFileAsync(
      "docker",
      ["build", "--file", "src/agents/colonist/Dockerfile", "--tag", image, "."],
      { encoding: "utf8", timeout: 15 * 60_000, maxBuffer: 16 * 1024 * 1024 },
    );
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { readonly stderr?: string };
    if (failure.code === "ENOENT") {
      throw new Error("Docker was not found; install Docker or remove --build.");
    }
    throw new Error(
      `Building ${image} failed: ${(failure.stderr ?? failure.message).trim() || "docker returned no detail"}`,
    );
  }
}

/** Create or converge one sandbox and return the origin its callers should use. */
export async function runSandbox(options: RunSandboxOptions): Promise<SandboxResult> {
  if (options.build) await buildImage(options.image);
  const client = options.client ?? new Openshell();
  await client.requirePinnedVersion();
  const tempDir = options.tempDir ?? mkdtempSync(join(tmpdir(), "cloud-colony-sandbox-"));
  try {
    const plan = buildSandboxPlan({ ...options, tempDir });
    await client.run(["policy", "lint", plan.policyFile]);
    await ensureProfiles(client, plan);

    const existing = await getSandbox(client, plan.name);
    if (
      existing !== undefined &&
      existing.labels?.["cloud-colony.dev/managed-by"] !== "colonist-sandbox"
    ) {
      throw new Error(
        `Sandbox ${plan.name} exists but is not managed by cloud-colony. Choose another --name or delete that sandbox yourself.`,
      );
    }
    const created = needsRecreate(plan, existing, options.force);
    await ensureProviders(client, plan, existing?.phase === "Ready", created);
    if (created && existing) await deleteSandbox(client, plan.name);
    if (created) await client.run(sandboxCreateArgs(plan));

    const origin = await serviceOrigin(client, plan.name, plan.port);
    if (plan.requireGatewayOriginMatch && plan.advertisedOrigin !== origin) {
      await deleteSandbox(client, plan.name);
      throw new Error(
        `server.baseUrl is ${plan.advertisedOrigin}, but the gateway exposes ${origin}. Remove server.baseUrl to use the gateway origin, or set it to the exposed URL. The sandbox was deleted.`,
      );
    }
    if (!plan.requireGatewayOriginMatch && plan.advertisedOrigin === undefined) {
      await writeAdvertisedOrigin(client, plan.name, origin);
    }

    return { name: plan.name, origin, created };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}
