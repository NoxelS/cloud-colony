// Local OpenShell smoke test: build the colonist image, create the sandbox with the setup command,
// prove the A2A path works, and prove the model key is not readable inside the sandbox. It needs a
// running OpenShell gateway (0.1.12, Docker driver), Docker, and a reachable LiteLLM. It is not part
// of `pnpm check`; run it explicitly with `pnpm check:sandbox`.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const tsx = fileURLToPath(await import.meta.resolve("tsx/cli"));
const name = "cloud-colony-sandbox-check";
const image = "cloud-colony-colonist:sandbox-check";
const openshell = process.env.OPENSHELL_BIN ?? "openshell";

function command(binary, args, options = {}) {
  return spawnSync(binary, args, {
    cwd: root,
    encoding: "utf8",
    stdio: options.capture ? "pipe" : "inherit",
    timeout: options.timeout ?? 120_000,
    env: process.env,
  });
}

function requireCommand(binary, args) {
  const result = command(binary, args, { capture: true, timeout: 30_000 });
  if (result.error?.code === "ENOENT") {
    throw new Error(`${binary} was not found on PATH.`);
  }
  if (result.status !== 0) {
    throw new Error(`${binary} ${args.join(" ")} failed:\n${result.stderr ?? result.stdout}`);
  }
  return result.stdout ?? "";
}

function requireEnvironment(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required for the sandbox smoke test.`);
  return value;
}

const apiKey = requireEnvironment("LITELLM_API_KEY");
requireEnvironment("LITELLM_BASE_URL");
const version = requireCommand(openshell, ["--version"]).trim().split(/\s+/u).at(-1);
assert.equal(version, "0.1.12", `the setup is pinned to OpenShell 0.1.12; found ${version}`);
requireCommand("docker", ["--version"]);

const directory = mkdtempSync(join(tmpdir(), "cloud-colony-sandbox-check-"));
const config = join(directory, "colonist.yaml");
writeFileSync(
  config,
  `apiVersion: cloud-colony/v1
kind: Colonist
metadata:
  id: sandbox-check
  description: OpenShell sandbox smoke test.
model:
  provider: litellm
  id: ${process.env.SMOKE_MODEL_ID ?? "qwen4-35b-a3b"}
server:
  port: 8080
`,
);

async function setup() {
  return await execFileAsync(
    process.execPath,
    [tsx, "src/cli/colonist.ts", "sandbox", "--config", config, "--name", name, "--image", image],
    {
      cwd: root,
      encoding: "utf8",
      env: process.env,
      timeout: 900_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
}

async function execInSandbox(args) {
  return await execFileAsync(
    openshell,
    ["sandbox", "exec", name, "--no-login-shell", "--", ...args],
    {
      cwd: root,
      encoding: "utf8",
      env: process.env,
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
}

function originFrom(stdout) {
  const match = stdout.match(/^A2A origin: (\S+)$/mu);
  if (!match) throw new Error(`The setup did not print an A2A origin:\n${stdout}`);
  return match[1];
}

let origin;
try {
  const build = command("docker", [
    "build",
    "--file",
    "src/agents/colonist/Dockerfile",
    "--tag",
    image,
    ".",
  ]);
  assert.equal(build.status, 0, "docker build failed");

  const output = await setup();
  origin = originFrom(output.stdout);
  console.log(`Sandbox A2A origin: ${origin}`);

  const cardResponse = await fetch(new URL("/.well-known/agent-card.json", origin));
  assert.equal(cardResponse.status, 200, "the sandbox did not serve its agent card");
  const card = await cardResponse.json();
  assert.equal(card.name, "Sandbox Check");
  assert.equal(card.supportedInterfaces[0].url, origin);

  for (const path of ["/healthz", "/readyz"]) {
    assert.equal((await fetch(new URL(path, origin))).status, 200, `${path} did not answer`);
  }

  const reply = await fetch(new URL("/", origin), {
    method: "POST",
    headers: { "Content-Type": "application/json", "A2A-Version": "1.0" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "smoke",
      method: "SendMessage",
      params: {
        message: { messageId: "smoke", role: "ROLE_USER", parts: [{ text: "Hello" }] },
      },
    }),
  });
  const result = await reply.json();
  assert.ok(!result.error, `A2A failed: ${JSON.stringify(result.error)}`);
  assert.ok(
    result.result.message.parts.some(({ text }) => typeof text === "string" && text.length > 0),
    "the colonist returned no text",
  );

  const environment = await execInSandbox(["sh", "-c", "env"]);
  assert.ok(
    !environment.stdout.includes(apiKey),
    "LITELLM_API_KEY must not be readable inside the sandbox",
  );
  assert.match(environment.stdout, /^LITELLM_API_KEY=/mu);

  const denied = await execInSandbox([
    "node",
    "-e",
    `const deadline = setTimeout(() => process.exit(3), 5000);
     fetch("https://example.com").then(
       () => { clearTimeout(deadline); process.exit(2); },
       () => { clearTimeout(deadline); process.exit(0); },
     );`,
  ]).then(
    () => true,
    () => false,
  );
  assert.equal(denied, true, "an unlisted host must be denied by policy");
  console.log("Sandbox smoke test passed: card, A2A, placeholder-only env, and denied egress.");
} finally {
  command(openshell, ["sandbox", "delete", name], { capture: true, timeout: 120_000 });
  rmSync(directory, { recursive: true, force: true });
}
