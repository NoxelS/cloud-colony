import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { parse } from "yaml";

const root = fileURLToPath(new URL("../", import.meta.url));

function load(path: string): Record<string, unknown> {
  const parsed: unknown = parse(readFileSync(`${root}${path}`, "utf8"));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${path} must be a YAML mapping.`);
  }
  return parsed as Record<string, unknown>;
}

it("ships a policy that allows only Lens egress and a writable sandbox workspace", () => {
  const policy = load("configs/sandbox/policy.yaml");
  expect(policy.version).toBe(1);
  const filesystem = policy.filesystem_policy as Record<string, unknown>;
  expect(filesystem.include_workdir).toBe(true);
  expect(filesystem.read_only).toContain("/usr/local");
  expect(filesystem.read_write).toContain("/sandbox");
  const network = policy.network_policies as Record<string, { endpoints?: unknown[] }>;
  expect(Object.keys(network)).toEqual(["lens"]);
  expect(network.lens?.endpoints).toEqual([
    expect.objectContaining({
      host: "lens.lens.svc.cluster.local",
      port: 4318,
      rules: [{ allow: { method: "POST", path: "/v1/traces" } }],
    }),
  ]);
});

it("ships a LiteLLM profile that binds the placeholder to the model endpoint", () => {
  const profile = load("configs/sandbox/profiles/litellm.yaml");
  expect(profile.id).toBe("colony-litellm");
  expect(profile.credentials).toEqual([
    expect.objectContaining({
      env_vars: ["LITELLM_API_KEY"],
      required: true,
      auth_style: "bearer",
      header_name: "authorization",
    }),
  ]);
  expect(profile.endpoints).toEqual([
    expect.objectContaining({
      host: "litellm.litellm.svc.cluster.local",
      port: 4000,
      rules: expect.arrayContaining([
        { allow: { method: "POST", path: "/v1/**" } },
        { allow: { method: "GET", path: "/prompts/**" } },
      ]),
    }),
  ]);
  expect(profile.binaries).toEqual(["/usr/local/bin/node"]);
});

it("ships a Lens profile that binds the tracing placeholder to trace export", () => {
  const profile = load("configs/sandbox/profiles/lens.yaml");
  expect(profile.id).toBe("colony-lens");
  expect(profile.credentials).toEqual([
    expect.objectContaining({ env_vars: ["LITELLM_TRACING_KEY"], required: true }),
  ]);
  expect(profile.endpoints).toEqual([
    expect.objectContaining({ host: "lens.lens.svc.cluster.local", port: 4318 }),
  ]);
});
