// Validate the deploy/ kustomize base: the manifests must render, and the rendered shape must
// keep the security, probe, and policy contract this repo promises. YAML is parsed with the
// workspace `yaml` package. The render step runs kustomize in a pinned, digest-referenced Docker
// image with only deploy/ mounted; it needs a Docker daemon, so it is a separate gate
// (check:deploy), not part of the daemon-free pnpm check.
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

// True when `labels` carries every key/value in `wanted`. Selectors and templates may carry extra
// labels (for example app.kubernetes.io/part-of), so the contract is "these labels are present",
// not "these labels are the only ones".
function hasAllLabels(labels, wanted) {
  return Object.entries(wanted).every(([key, value]) => labels?.[key] === value);
}

// A label set that identifies one colonist instance. The Deployment, Service, and policy must all
// carry it, so two prefixed colonists in one namespace cannot share a Service or policy endpoint.
const instanceLabels = {
  "app.kubernetes.io/name": "colonist",
  "app.kubernetes.io/instance": "colonist",
};

// kustomization.yaml: the namespace, prefix, and content-hashed config a consumer relies on.
const kustomization = load("kustomization.yaml");
assert.equal(kustomization.kind, "Kustomization");
assert.equal(kustomization.namespace, "cloud-colony", "namespace must be cloud-colony");
assert.equal(kustomization.namePrefix, "colonist-", "namePrefix must be colonist-");
assert.deepEqual(
  [...kustomization.resources].sort(),
  ["deployment.yaml", "networkpolicy.yaml", "service.yaml"],
  "resources must list the three manifests (the config comes from configMapGenerator)",
);
const generators = kustomization.configMapGenerator ?? [];
assert.equal(generators.length, 1, "the config must come from a single configMapGenerator");
assert.equal(
  generators[0].name,
  "colonist-config",
  "the ConfigMap generator must be named colonist-config",
);
assert.deepEqual(generators[0].files, ["colonist.yaml"], "the generator must read colonist.yaml");
// The generated name is hashed by default; an explicit disableNameSuffixHash: true would pin a
// fixed name and stop Flux config changes from rolling the pods.
assert.notEqual(
  kustomization.generatorOptions?.disableNameSuffixHash,
  true,
  "the ConfigMap name must stay content-hashed so a config change rolls the pods",
);

// deployment.yaml: the contract from issue #11.
const deployment = load("deployment.yaml");
assert.equal(deployment.kind, "Deployment");
assert.equal(deployment.metadata.name, "colonist");
assert.ok(
  hasAllLabels(deployment.spec.selector.matchLabels, instanceLabels),
  "the selector must carry the instance labels",
);
assert.equal(deployment.spec.replicas, 1, "the colonist is a single replica");
const template = deployment.spec.template;
const pod = template.spec;
assert.ok(
  hasAllLabels(template.metadata.labels, instanceLabels),
  "the pod template must carry the instance labels",
);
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
// The advertised origin lives only in the ConfigMap. An environment override would shadow config
// edits and leave the card publishing a stale URL.
assert.equal(
  env.COLONIST_BASE_URL,
  undefined,
  "the Deployment must not override the advertised URL with COLONIST_BASE_URL",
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
// The volume references the un-hashed generator name; Kustomize rewrites it to the hashed name at
// render time. Assert the base name here and the rewritten name in the rendered output below.
assert.ok(
  pod.volumes?.some((volume) => volume.configMap?.name === "colonist-config"),
  "the config volume must reference the colonist-config generator",
);
assert.ok(
  container.volumeMounts?.some((mount) => mount.mountPath === "/etc/colonist" && mount.readOnly),
  "the config must mount read-only at /etc/colonist",
);

// service.yaml: a private ClusterIP on 8080, scoped to this instance.
const service = load("service.yaml");
assert.equal(service.kind, "Service");
assert.equal(service.metadata.name, "colonist");
assert.equal(service.spec.type, "ClusterIP", "the Service must stay ClusterIP");
assert.ok(
  hasAllLabels(service.spec.selector, instanceLabels),
  "the Service must select only this instance",
);
assert.equal(service.spec.ports[0].port, 8080, "the Service must serve port 8080");
assert.equal(
  service.spec.ports[0].targetPort,
  "http",
  "the Service must target the named container port",
);

// networkpolicy.yaml: the egress and ingress the colonist may use, and nothing more.
const policy = load("networkpolicy.yaml");
assert.equal(policy.kind, "CiliumNetworkPolicy");
assert.ok(
  hasAllLabels(policy.spec.endpointSelector.matchLabels, instanceLabels),
  "the policy must select only this instance",
);

/** The destinations an egress rule allows: endpoint label sets, FQDNs, CIDRs, or entities. */
function egressDestinations(rule) {
  const destinations = [];
  for (const endpoint of rule.toEndpoints ?? []) {
    destinations.push({ kind: "endpoints", labels: endpoint.matchLabels ?? {} });
  }
  for (const fqdn of rule.toFQDNs ?? []) {
    destinations.push({ kind: "fqdn", name: fqdn.matchName });
  }
  for (const cidr of rule.toCIDR ?? []) {
    destinations.push({ kind: "cidr", value: cidr });
  }
  for (const entity of rule.toEntities ?? []) {
    destinations.push({ kind: "entity", value: entity });
  }
  return destinations;
}

function rulePorts(rule) {
  return (rule.toPorts ?? []).flatMap((entry) =>
    (entry.ports ?? []).map(({ port, protocol }) => `${port}/${protocol}`),
  );
}

const egress = policy.spec.egress ?? [];
// Each egress rule must name a concrete destination and the exact ports; a rule that opens a wide
// destination (0.0.0.0/0, world, or any entity) is a defect even if the ports look fine.
for (const rule of egress) {
  const destinations = egressDestinations(rule);
  assert.ok(destinations.length > 0, "every egress rule must name a destination");
  assert.ok(
    !destinations.some(
      (destination) => destination.kind === "entity" || destination.kind === "cidr",
    ),
    "egress must not allow CIDR ranges or entity groups (no general internet)",
  );
  assert.ok(
    !destinations.some((destination) => destination.kind === "fqdn"),
    "egress must select in-cluster endpoints, not FQDNs",
  );
}
const allowedPorts = egress.flatMap(rulePorts);
const litellm = {
  "k8s:io.kubernetes.pod.namespace": "litellm",
  "k8s:app.kubernetes.io/name": "litellm",
  "k8s:app.kubernetes.io/instance": "litellm",
};
const lens = {
  "k8s:io.kubernetes.pod.namespace": "lens",
  "k8s:app.kubernetes.io/instance": "lens",
  "k8s:app.kubernetes.io/component": "lens",
};
const dns = {
  "k8s:io.kubernetes.pod.namespace": "kube-system",
  "k8s:k8s-app": "kube-dns",
};
const egressRules = [
  { destination: litellm, ports: ["4000/TCP"] },
  { destination: lens, ports: ["4318/TCP"] },
  { destination: dns, ports: ["53/UDP", "53/TCP"] },
];
assert.equal(
  egress.length,
  egressRules.length,
  "egress must have exactly the three expected rules",
);
for (const expected of egressRules) {
  const match = egress.find((rule) =>
    (rule.toEndpoints ?? []).some((endpoint) =>
      hasAllLabels(endpoint.matchLabels, expected.destination),
    ),
  );
  assert.ok(match, `egress must allow ${JSON.stringify(expected.destination)}`);
  assert.deepEqual(
    rulePorts(match).sort(),
    [...expected.ports].sort(),
    `egress to ${JSON.stringify(expected.destination)} must allow exactly ${expected.ports.join(", ")}`,
  );
}
assert.equal(
  allowedPorts.length,
  4,
  "egress must not allow any port beyond LiteLLM, Lens, and DNS",
);

const ingress = policy.spec.ingress ?? [];
// Ingress must come from LiteLLM's pods (not the whole namespace) or the host, on 8080 only.
for (const rule of ingress) {
  const sources = [];
  for (const endpoint of rule.fromEndpoints ?? []) {
    sources.push({ kind: "endpoints", labels: endpoint.matchLabels ?? {} });
  }
  for (const entity of rule.fromEntities ?? []) {
    sources.push({ kind: "entity", value: entity });
  }
  assert.ok(sources.length > 0, "every ingress rule must name a source");
  assert.deepEqual(rulePorts(rule).sort(), ["8080/TCP"], "ingress must allow only 8080");
  assert.ok(
    !sources.some((source) => source.kind === "cidr" || source.kind === "fqdn"),
    "ingress must not allow CIDR ranges or FQDNs",
  );
}
const litellmIngress = ingress.find((rule) =>
  (rule.fromEndpoints ?? []).some((endpoint) => hasAllLabels(endpoint.matchLabels, litellm)),
);
assert.ok(litellmIngress, "ingress must allow LiteLLM's pods specifically");
assert.ok(
  ingress.some((rule) => rule.fromEntities?.includes("host")),
  "ingress must allow host probes",
);

// colonist.yaml: the mounted config must be the reference config shape.
const mounted = parse(
  readFileSync(fileURLToPath(new URL(`../${dir}/colonist.yaml`, import.meta.url)), "utf8"),
);
assert.equal(mounted.apiVersion, "cloud-colony/v1");
assert.equal(mounted.kind, "Colonist");
assert.equal(mounted.server.port, 8080, "the mounted config must listen on 8080");
// The advertised origin must be the rendered Service name: kustomize prepends namePrefix to the
// base name, and the config must not drift from it.
const serviceHost = `${kustomization.namePrefix}${service.metadata.name}.${kustomization.namespace}.svc.cluster.local`;
assert.equal(
  new URL(mounted.server.baseUrl).host,
  `${serviceHost}:8080`,
  "the mounted config must advertise the rendered Service origin",
);

// The rendered output must build. kustomize is not vendored and the repo has no kustomize image
// pin, so the check installs it from the Go module proxy inside a pinned Docker image. The image
// is referenced by digest, host networking is off (the default bridge still reaches the proxy),
// and only deploy/ is mounted so no other part of the checkout (including .env) is reachable.
// Docker must be running.
const KUSTOMIZE_IMAGE =
  "golang:1.24-bookworm@sha256:1a6d4452c65dea36aac2e2d606b01b4a029ec90cc1ae53890540ce6173ea77ac";
const build = spawnSync(
  "docker",
  [
    "run",
    "--rm",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--mount",
    `type=bind,src=${fileURLToPath(new URL(`../${dir}/`, import.meta.url))},dst=/workspace,readonly`,
    "--workdir",
    "/workspace",
    "--entrypoint",
    "sh",
    KUSTOMIZE_IMAGE,
    "-c",
    [
      "export GOFLAGS=-buildvcs=false GOPATH=/gopath GOPROXY=https://proxy.golang.org,direct;",
      "go install sigs.k8s.io/kustomize/kustomize/v5@v5.7.1 >/tmp/build.log 2>&1 || { cat /tmp/build.log >&2; exit 1; };",
      "/gopath/bin/kustomize build .",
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
// The ConfigMap name must be content-hashed, and the Deployment volume must point at that hashed
// name. This is what makes a config change roll the pods.
const renderedConfigMap = rendered.find((document) => document.kind === "ConfigMap");
assert.ok(
  /^colonist-colonist-config-[a-z0-9]+$/u.test(renderedConfigMap.metadata.name),
  "the rendered ConfigMap name must be content-hashed",
);
const renderedDeployment = rendered.find((document) => document.kind === "Deployment");
const renderedVolume = renderedDeployment.spec.template.spec.volumes.find(
  (volume) => volume.configMap?.name,
);
assert.equal(
  renderedVolume.configMap.name,
  renderedConfigMap.metadata.name,
  "the Deployment volume must reference the hashed ConfigMap name",
);

console.log("Deploy manifests valid.");
