// Validate the deploy/ kustomize base: the manifests must render, and the rendered shape must
// keep the security, probe, and policy contract this repo promises. Dependency-free by design:
// YAML is parsed with the workspace `yaml` package, and kustomize itself is verified through
// Docker when a daemon is available.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse, parseAllDocuments } from "yaml";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = "deploy/kustomize/colonist";

function load(name) {
  return parse(readFileSync(fileURLToPath(new URL(`../${dir}/${name}`, import.meta.url)), "utf8"));
}

// kustomization.yaml: the namespace and prefix sisyphus consumes.
const kustomization = load("kustomization.yaml");
assert.equal(kustomization.kind, "Kustomization");
assert.equal(kustomization.namespace, "cloud-colony", "namespace must be cloud-colony");
assert.equal(kustomization.namePrefix, "colonist-", "namePrefix must be colonist-");
assert.deepEqual(
  [...kustomization.resources].sort(),
  ["configmap.yaml", "deployment.yaml", "networkpolicy.yaml", "service.yaml"],
  "resources must list the four manifests",
);

// deployment.yaml: the contract from issue #11.
const deployment = load("deployment.yaml");
assert.equal(deployment.kind, "Deployment");
assert.equal(deployment.metadata.name, "colonist");
assert.equal(deployment.spec.replicas, 1, "the colonist is a single replica");
const pod = deployment.spec.template.spec;
assert.equal(pod.terminationGracePeriodSeconds, 40, "terminationGracePeriodSeconds must be 40");
assert.equal(pod.securityContext.runAsNonRoot, true, "runAsNonRoot must be true");
assert.ok(
  pod.securityContext.runAsUser && pod.securityContext.runAsGroup,
  "the image runs as 1000:1000; pin runAsUser/runAsGroup",
);
const container = pod.containers[0];
assert.ok(
  /ghcr\.io\/noxels\/cloud-colony-colonist@sha256:[a-f0-9]{64}/u.test(container.image),
  "the image must be the colonist image pinned by digest",
);
assert.equal(
  container.securityContext.readOnlyRootFilesystem,
  true,
  "readOnlyRootFilesystem must be true",
);
assert.deepEqual(container.securityContext.capabilities.drop, ["ALL"], "drop ALL capabilities");
assert.equal(
  container.securityContext.allowPrivilegeEscalation,
  false,
  "allowPrivilegeEscalation must be false",
);
const env = Object.fromEntries(container.env.map(({ name, value }) => [name, value]));
assert.equal(
  env.COLONIST_CONFIG,
  "/etc/colonist/colonist.yaml",
  "COLONIST_CONFIG must point at the mounted config",
);
assert.ok(
  container.envFrom?.some((entry) => entry.secretRef?.name),
  "secrets must come through envFrom/secretRef",
);
const probePaths = [
  container.livenessProbe?.httpGet?.path,
  container.readinessProbe?.httpGet?.path,
];
assert.deepEqual(probePaths, ["/healthz", "/readyz"], "probes must cover /healthz and /readyz");
assert.ok(
  pod.volumes?.some((volume) => volume.configMap?.name === "colonist-config"),
  "the config ConfigMap must be mounted",
);
assert.ok(
  container.volumeMounts?.some((mount) => mount.mountPath === "/etc/colonist" && mount.readOnly),
  "the config must mount read-only at /etc/colonist",
);

// service.yaml: a private ClusterIP on 8080.
const service = load("service.yaml");
assert.equal(service.kind, "Service");
assert.equal(service.spec.type, "ClusterIP", "the Service must stay ClusterIP");
assert.equal(service.spec.ports[0].port, 8080, "the Service must serve port 8080");
assert.equal(
  service.spec.ports[0].targetPort,
  "http",
  "the Service must target the named container port",
);

// networkpolicy.yaml: the egress the colonist may use, and nothing more.
const policy = load("networkpolicy.yaml");
assert.equal(policy.kind, "CiliumNetworkPolicy");
assert.equal(policy.spec.endpointSelector.matchLabels["app.kubernetes.io/name"], "colonist");
const egress = policy.spec.egress ?? [];
const allowedPorts = egress.flatMap((rule) =>
  (rule.toPorts ?? []).flatMap((entry) =>
    (entry.ports ?? []).map(({ port, protocol }) => `${port}/${protocol}`),
  ),
);
assert.ok(allowedPorts.includes("4000/TCP"), "egress must allow LiteLLM on 4000");
assert.ok(allowedPorts.includes("4318/TCP"), "egress must allow Lens OTLP on 4318");
assert.ok(
  allowedPorts.includes("53/UDP") && allowedPorts.includes("53/TCP"),
  "egress must allow cluster DNS",
);
assert.equal(
  allowedPorts.length,
  4,
  "egress must not allow any port beyond LiteLLM, Lens, and DNS",
);
assert.ok(
  !egress.some((rule) => rule.toEntities),
  "egress must not allow general entities (no internet)",
);
const ingress = policy.spec.ingress ?? [];
const ingressPorts = ingress.flatMap((rule) =>
  (rule.toPorts ?? []).flatMap((entry) =>
    (entry.ports ?? []).map(({ port, protocol }) => `${port}/${protocol}`),
  ),
);
assert.ok(ingressPorts.includes("8080/TCP"), "ingress must allow 8080");
assert.ok(
  ingress.some((rule) => rule.fromEntities?.includes("host")),
  "ingress must allow host probes",
);

// configmap.yaml: the mounted config must be the reference config shape.
const configMap = load("configmap.yaml");
assert.equal(configMap.kind, "ConfigMap");
assert.ok(configMap.data?.["colonist.yaml"], "the ConfigMap must carry colonist.yaml");
const mounted = parse(configMap.data["colonist.yaml"]);
assert.equal(mounted.apiVersion, "cloud-colony/v1");
assert.equal(mounted.kind, "Colonist");
assert.equal(mounted.server.port, 8080, "the mounted config must listen on 8080");
assert.ok(mounted.server.baseUrl, "the mounted config must advertise the Service origin");
// The advertised origin must be the rendered Service name: kustomize prepends namePrefix to the
// base name, and the hardcoded URLs in the manifests and docs must not drift from it.
const serviceHost = `${kustomization.namePrefix}${service.metadata.name}.${kustomization.namespace}.svc.cluster.local`;
const advertised = new URL(mounted.server.baseUrl).host;
assert.equal(
  advertised,
  `${serviceHost}:8080`,
  "the mounted config must advertise the rendered Service origin",
);
assert.equal(
  new URL(env.COLONIST_BASE_URL).host,
  `${serviceHost}:8080`,
  "COLONIST_BASE_URL must advertise the rendered Service origin",
);

// The rendered output must build. kustomize is not vendored and the repo has no kustomize
// image pin; the check builds it from the Go module proxy inside a Docker run, matching how
// this repo runs infrastructure tools. Docker must be running.
const build = spawnSync(
  "docker",
  [
    "run",
    "--rm",
    "--network",
    "host",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--mount",
    `type=bind,src=${root},dst=/workspace,readonly`,
    "--workdir",
    "/workspace",
    "--entrypoint",
    "sh",
    "golang:1.24-bookworm",
    "-c",
    [
      "export GOFLAGS=-buildvcs=false GOPATH=/gopath GOPROXY=https://proxy.golang.org,direct;",
      "go install sigs.k8s.io/kustomize/kustomize/v5@v5.7.1 >/tmp/build.log 2>&1 || { cat /tmp/build.log >&2; exit 1; };",
      "/gopath/bin/kustomize build deploy/kustomize/colonist",
    ].join(" "),
  ],
  { cwd: root, encoding: "utf8", timeout: 600_000 },
);
if (build.error) {
  throw new Error(`Could not run kustomize: ${build.error.message}. Docker must be running.`);
}
if (build.status !== 0) {
  throw new Error(`kustomize build failed: ${build.stderr || build.stdout}`);
}
const rendered = parseAllDocuments(build.stdout).map((doc) => doc.toJS());
assert.ok(Array.isArray(rendered), "the rendered output must be a document list");
const kinds = rendered.map((document) => document.kind).sort();
assert.deepEqual(
  kinds,
  ["CiliumNetworkPolicy", "ConfigMap", "Deployment", "Service"],
  "the rendered output must contain exactly the four resources",
);

console.log("Deploy manifests valid.");
