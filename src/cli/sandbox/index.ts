import { parseArgs } from "node:util";
import { runSandbox } from "./reconcile.js";

export function sandboxUsage(): string {
  return [
    "Usage: pnpm colonist sandbox [options]",
    "",
    "Create or update one OpenShell sandbox for the colonist config. The command is",
    "idempotent: an unchanged config, policy, and image reuse the running sandbox;",
    "a changed one is recreated because OpenShell fixes those settings at create.",
    "",
    "Options:",
    "  --config <path>       Colonist config (default: $COLONIST_CONFIG or configs/colonist.yaml).",
    "  --policy <path>       OpenShell policy. Default: generated, with Lens egress when tracing is set.",
    "  --profile <path>      Provider profile. Repeatable. Default: generated LiteLLM (and Lens) profile.",
    "  --name <name>         Sandbox name (default: metadata.id from the config).",
    "  --image <ref>         Workload image (default: $COLONIST_IMAGE or cloud-colony-colonist:local).",
    "  --base-url <origin>   Advertised A2A origin. Default: server.baseUrl, or the gateway service URL.",
    "  --env <KEY[=VALUE]>   Extra non-secret sandbox environment. Repeatable; without VALUE, reads KEY.",
    "  --build               Build the image with Docker before creating the sandbox.",
    "  --force               Recreate the sandbox and reapply provider credentials.",
    "  -h, --help            Print this message.",
    "",
    "Environment:",
    "  LITELLM_BASE_URL      Required. Used for the sandbox env and the default LiteLLM profile.",
    "  LITELLM_API_KEY       Required by the provider. Never passed into the sandbox.",
    "  LENS_OTLP_ENDPOINT    Optional. Set with LITELLM_TRACING_KEY to enable tracing.",
    "  LITELLM_TRACING_KEY   Optional. Bound to the Lens endpoint by a provider placeholder.",
    "  OPENSHELL_BIN         OpenShell CLI path (default: openshell on PATH).",
  ].join("\n");
}

export async function runSandboxCommand(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    strict: true,
    options: {
      config: { type: "string" },
      policy: { type: "string" },
      profile: { type: "string", multiple: true, default: [] },
      name: { type: "string" },
      image: { type: "string" },
      "base-url": { type: "string" },
      env: { type: "string", multiple: true, default: [] },
      build: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log(sandboxUsage());
    return;
  }

  const extraEnv: Record<string, string> = {};
  for (const entry of values.env) {
    const separator = entry.indexOf("=");
    const key = separator === -1 ? entry : entry.slice(0, separator);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) {
      throw new Error(`--env ${entry}: the variable name must match [A-Za-z_][A-Za-z0-9_]*.`);
    }
    if (separator === -1) {
      const value = process.env[key];
      if (value === undefined) {
        throw new Error(`--env ${entry}: ${key} is not set in the environment.`);
      }
      extraEnv[key] = value;
      continue;
    }
    extraEnv[key] = entry.slice(separator + 1);
  }

  const result = await runSandbox({
    configPath: values.config ?? process.env.COLONIST_CONFIG ?? "configs/colonist.yaml",
    ...(values.policy !== undefined ? { policyPath: values.policy } : {}),
    profilePaths: values.profile,
    ...(values.name !== undefined ? { name: values.name } : {}),
    image: values.image ?? process.env.COLONIST_IMAGE ?? "cloud-colony-colonist:local",
    ...(values["base-url"] !== undefined ? { baseUrl: values["base-url"] } : {}),
    ...(Object.keys(extraEnv).length > 0 ? { env: extraEnv } : {}),
    build: values.build,
    force: values.force,
  });

  console.log(`${result.created ? "Created" : "Ready"} sandbox: ${result.name}`);
  console.log(`A2A origin: ${result.origin}`);
  console.log(
    `Register ${result.origin} as the colonist's agent_card_params.url in LiteLLM when the card changes.`,
  );
}
