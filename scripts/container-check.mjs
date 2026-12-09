import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const { values } = parseArgs({
  options: {
    platform: { type: "string" },
    tag: { type: "string", default: "cloud-colony:check" },
    "skip-build": { type: "boolean", default: false },
    dockerfile: { type: "string", default: "src/agents/colonist/Dockerfile" },
    fixture: { type: "string", default: "tests/fixtures/colonist.mjs" },
    config: { type: "string" },
  },
});

if (values.platform && !["linux/amd64", "linux/arm64"].includes(values.platform)) {
  throw new Error("--platform must be linux/amd64 or linux/arm64");
}
if (!values.tag || values.tag.startsWith("-")) {
  throw new Error("--tag must be a Docker image name");
}

const nodeVersion = readFileSync(new URL("../.node-version", import.meta.url), "utf8").trim();
const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const dockerfile = readFileSync(new URL(`../${values.dockerfile}`, import.meta.url), "utf8");
assert.equal(
  dockerfile.match(/^FROM node:(\d+\.\d+\.\d+)-bookworm-slim@sha256:[a-f0-9]{64} AS base$/m)?.[1],
  nodeVersion,
  "Dockerfile and .node-version must use the same pinned Node version",
);
assert.equal(
  dockerfile.match(/^ARG PNPM_VERSION=(.+)$/m)?.[1],
  packageJson.packageManager.replace("pnpm@", ""),
  "Dockerfile and packageManager must use the same pinned pnpm version",
);

// Qemu-emulated architectures run the same smoke test far slower than the native one, so the
// fixture's own deadline grows with the platform. A hang still fails the run, just later.
const nativeArch = process.arch === "x64" ? "amd64" : process.arch;
// No --platform means Docker picks the host architecture, which is the native one.
const smokeDeadlineMs =
  values.platform?.split("/")[1] === nativeArch || !values.platform ? 8_000 : 30_000;

function docker(args, { capture = false, timeout = 120_000 } = {}) {
  const result = spawnSync("docker", args, {
    cwd: root,
    encoding: "utf8",
    stdio: capture ? "pipe" : "inherit",
    timeout,
  });
  if (result.error) {
    throw new Error(`Could not run docker ${args[0]}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    if (capture) {
      process.stderr.write(result.stderr ?? "");
      process.stderr.write(result.stdout ?? "");
    }
    throw new Error(`docker ${args[0]} failed with ${result.signal ?? result.status}`);
  }
  return result.stdout ?? "";
}

const platform = values.platform ? ["--platform", values.platform] : [];
if (!values["skip-build"]) {
  docker(["build", ...platform, "--file", values.dockerfile, "--tag", values.tag, "."], {
    timeout: 600_000,
  });
}
const user = docker(["image", "inspect", "--format", "{{.Config.User}}", values.tag], {
  capture: true,
}).trim();
assert.ok(user && !/^(?:root|0)(?::|$)/.test(user), "Container must declare a non-root user");
const runArgs = [
  "run",
  "--rm",
  ...platform,
  "--network",
  "none",
  "--cap-drop",
  "ALL",
  "--security-opt",
  "no-new-privileges",
];
const version = docker([...runArgs, "--read-only", values.tag, "node", "--version"], {
  capture: true,
  timeout: 30_000,
});
assert.equal(version, `v${nodeVersion}\n`, "Container must run the pinned Node version");
// OpenShell's Docker driver requires the image working directory to be writable by the sandbox
// user. /app must stay root-owned so the workload cannot rewrite its own code.
const workdir = docker([...runArgs, values.tag, "node", "-p", "process.cwd()"], {
  capture: true,
  timeout: 30_000,
});
assert.equal(workdir, "/sandbox\n", "The image working directory must be /sandbox");
docker(
  [
    ...runArgs,
    values.tag,
    "node",
    "-e",
    `const assert = require("node:assert/strict");
     const { accessSync, constants } = require("node:fs");
     for (const path of ["/app/package.json", "/app/dist", "/app/node_modules"]) {
       accessSync(path, constants.R_OK);
       assert.throws(() => accessSync(path, constants.W_OK), { code: "EACCES" }, path);
     }
     accessSync("/sandbox", constants.W_OK);`,
  ],
  { capture: true, timeout: 30_000 },
);
const fixture = fileURLToPath(new URL(`../${values.fixture}`, import.meta.url));
// Resolve the config as given: an absolute path is used directly, a relative path is repo-relative.
const config = values.config
  ? isAbsolute(values.config)
    ? values.config
    : fileURLToPath(new URL(`../${values.config}`, import.meta.url))
  : fileURLToPath(new URL("../configs/colonist.yaml", import.meta.url));
const configArgs = [
  "--mount",
  `type=bind,src=${config},dst=/colonist.yaml,readonly`,
  "--env",
  "COLONIST_CONFIG=/colonist.yaml",
];
docker(
  [
    ...runArgs,
    "--read-only",
    ...configArgs,
    "--mount",
    `type=bind,src=${fixture},dst=/smoke-test.mjs,readonly`,
    "--env",
    `COLONIST_SMOKE_DEADLINE_MS=${smokeDeadlineMs}`,
    values.tag,
    "node",
    "/smoke-test.mjs",
  ],
  { capture: true, timeout: smokeDeadlineMs + 30_000 },
);
// The sandbox path has no ConfigMap mount: the config arrives as one base64 environment value.
// Run the same smoke test with no config file to prove that path inside the image.
const inlineConfig = readFileSync(config).toString("base64");
docker(
  [
    ...runArgs,
    "--read-only",
    "--env",
    `COLONIST_CONFIG_B64=${inlineConfig}`,
    "--mount",
    `type=bind,src=${fixture},dst=/smoke-test.mjs,readonly`,
    "--env",
    `COLONIST_SMOKE_DEADLINE_MS=${smokeDeadlineMs}`,
    values.tag,
    "node",
    "/smoke-test.mjs",
  ],
  { capture: true, timeout: smokeDeadlineMs + 30_000 },
);
// A file overlay is mounted read-only beside the config, and the smoke mock asserts that it is
// appended after the base prompt. This proves the file source works under the image's read-only
// root filesystem rather than only on the host.
const promptConfig = fileURLToPath(
  new URL("../tests/fixtures/container/colonist-prompt.yaml", import.meta.url),
);
const promptFile = fileURLToPath(new URL("../tests/fixtures/container/prompt.md", import.meta.url));
docker(
  [
    ...runArgs,
    "--read-only",
    "--mount",
    `type=bind,src=${promptConfig},dst=/colonist-prompt.yaml,readonly`,
    "--mount",
    `type=bind,src=${promptFile},dst=/prompt.md,readonly`,
    "--env",
    "COLONIST_CONFIG=/colonist-prompt.yaml",
    "--env",
    `SMOKE_PROMPT_EXPECT=${readFileSync(promptFile, "utf8")}`,
    "--mount",
    `type=bind,src=${fixture},dst=/smoke-test.mjs,readonly`,
    "--env",
    `COLONIST_SMOKE_DEADLINE_MS=${smokeDeadlineMs}`,
    values.tag,
    "node",
    "/smoke-test.mjs",
  ],
  { capture: true, timeout: smokeDeadlineMs + 30_000 },
);
console.log(
  `Container smoke test passed: ${values.tag}${values.platform ? ` (${values.platform})` : ""}`,
);
