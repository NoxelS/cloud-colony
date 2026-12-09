#!/usr/bin/env node
// A tiny OpenShell CLI stand-in for the sandbox setup tests. It records every call and keeps
// sandbox, provider, and profile state in FAKE_OPENSHELL_STATE, so convergence is observable
// without a gateway. It intentionally implements only the commands the setup uses.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";

const stateDir = process.env.FAKE_OPENSHELL_STATE;
if (!stateDir) throw new Error("FAKE_OPENSHELL_STATE is required");
mkdirSync(stateDir, { recursive: true });
const stateFile = join(stateDir, "state.json");
const callsFile = join(stateDir, "calls.jsonl");
const version = process.env.FAKE_OPENSHELL_VERSION ?? "0.1.12";
const serviceUrl = process.env.FAKE_OPENSHELL_URL ?? "https://sandbox.openshell.test/";

function load() {
  if (!existsSync(stateFile)) return { profiles: {}, providers: {}, sandboxes: {} };
  return JSON.parse(readFileSync(stateFile, "utf8"));
}

function save(state) {
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
}

function fail(message) {
  process.stderr.write(
    `Error:   × code: 'Some requested entity was not found', message: "${message}"\n`,
  );
  process.exit(1);
}

function flag(args, name) {
  const values = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === name && args[index + 1] !== undefined) {
      values.push(args[index + 1]);
      index += 1;
    }
  }
  return values;
}

const args = process.argv.slice(2);
appendFileSync(callsFile, `${JSON.stringify({ args })}\n`);
const state = load();

if (args[0] === "--version") {
  process.stdout.write(`openshell ${version}\n`);
  process.exit(0);
}

if (args[0] === "policy" && args[1] === "lint") {
  const file = args[2];
  if (!file || !existsSync(file)) fail("policy not found");
  process.stdout.write("Policy is valid (offline)\n");
  process.exit(0);
}

if (args[0] === "profile" && args[1] === "lint") {
  const file = flag(args, "-f")[0];
  if (!file || !existsSync(file)) fail("provider profile not found");
  process.stdout.write("Provider profile lint passed.\n");
  process.exit(0);
}

if (args[0] === "profile" && args[1] === "export") {
  const id = args[2];
  const profile = state.profiles[id];
  if (!profile) fail("provider profile not found");
  process.stdout.write(
    stringify({ id, resource_version: profile.resource_version }, { lineWidth: 0 }),
  );
  process.exit(0);
}

if (args[0] === "profile" && (args[1] === "import" || args[1] === "update")) {
  const file = flag(args, "-f")[0];
  if (!file || !existsSync(file)) fail("provider profile file not found");
  const parsed = parse(readFileSync(file, "utf8"));
  const existing = state.profiles[parsed.id];
  state.profiles[parsed.id] = {
    resource_version: (existing?.resource_version ?? 0) + 1,
    source: readFileSync(file, "utf8"),
  };
  save(state);
  process.stdout.write(`${args[1] === "import" ? "Imported" : "Updated"} ${parsed.id}.\n`);
  process.exit(0);
}

if (args[0] === "provider" && args[1] === "get") {
  const provider = state.providers[args[2]];
  if (!provider) fail("provider not found");
  process.stdout.write(`${JSON.stringify(provider)}\n`);
  process.exit(0);
}

if (args[0] === "provider" && (args[1] === "create" || args[1] === "update")) {
  const name = args[1] === "create" ? flag(args, "--name")[0] : args[2];
  if (!name) fail("provider name is required");
  const credentials = flag(args, "--credential");
  const type = flag(args, "--type")[0];
  state.providers[name] = {
    name,
    type: state.providers[name]?.type ?? type,
    credentials,
    updated: (state.providers[name]?.updated ?? 0) + 1,
  };
  save(state);
  process.stdout.write(`${args[1] === "create" ? "Created" : "Updated"} provider ${name}.\n`);
  process.exit(0);
}

if (args[0] === "service" && args[1] === "list") {
  const name = args[2];
  if (!state.sandboxes[name]) fail("sandbox not found");
  process.stdout.write(
    `${JSON.stringify({
      services: [
        { sandbox: name, service: "", target_port: state.sandboxes[name].port, url: serviceUrl },
      ],
      next_page_token: "",
    })}\n`,
  );
  process.exit(0);
}

if (args[0] === "service" && args[1] === "expose") {
  process.stdout.write("service exposed\n");
  process.exit(0);
}

if (args[0] === "sandbox" && args[1] === "get") {
  const sandbox = state.sandboxes[args[2]];
  if (!sandbox) fail("sandbox not found");
  process.stdout.write(`${JSON.stringify(sandbox)}\n`);
  process.exit(0);
}

if (args[0] === "sandbox" && args[1] === "create") {
  const name = flag(args, "--name")[0];
  if (state.sandboxes[name]) fail(`sandbox ${name} already exists`);
  const annotations = Object.fromEntries(
    flag(args, "--annotation").map((entry) => entry.split("=").slice(0, 2)),
  );
  const labels = Object.fromEntries(
    flag(args, "--label").map((entry) => entry.split("=").slice(0, 2)),
  );
  const env = Object.fromEntries(
    flag(args, "--env").map((entry) => {
      const index = entry.indexOf("=");
      return [entry.slice(0, index), entry.slice(index + 1)];
    }),
  );
  const commandStart = args.indexOf("--");
  state.sandboxes[name] = {
    name,
    phase: "Ready",
    annotations,
    labels,
    env,
    image: flag(args, "--from")[0],
    port: Number(flag(args, "--expose")[0]),
    providers: flag(args, "--provider"),
    policy: flag(args, "--policy")[0],
    restart_policy: flag(args, "--restart-policy")[0],
    command: commandStart === -1 ? [] : args.slice(commandStart + 1),
    created: (state.sandboxes[name]?.created ?? 0) + 1,
  };
  save(state);
  process.stdout.write(`Created sandbox: ${name}\n`);
  process.exit(0);
}

if (args[0] === "sandbox" && args[1] === "delete") {
  const name = args[2];
  delete state.sandboxes[name];
  save(state);
  process.stdout.write(`Deleted sandbox: ${name}\n`);
  process.exit(0);
}

if (args[0] === "sandbox" && args[1] === "exec") {
  // The setup writes the discovered base URL. Record the write so the test can assert the origin.
  const separator = args.indexOf("--");
  const command = separator === -1 ? [] : args.slice(separator + 1);
  const origin = command.at(-2);
  const marker = command.at(-1);
  writeFileSync(join(stateDir, "marker.json"), `${JSON.stringify({ origin, marker })}\n`);
  process.stdout.write("");
  process.exit(0);
}

process.stderr.write(`fake openshell: unsupported command: ${args.join(" ")}\n`);
process.exit(2);
