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
  ["deployment.yaml", "networkpolicy.yaml", "service.yaml", "sessions-pvc.yaml"],
  "resources must list the four manifests (the config comes from configMapGenerator)",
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
assert.equal(
  deployment.spec.strategy?.type,
  "Recreate",
  "the colonist must use Recreate to keep one database writer",
);
const template = deployment.spec.template;
const pod = template.spec;
assert.ok(
  hasAllLabels(template.metadata.labels, instanceLabels),
  "the pod template must carry the instance labels",
);
assert.equal(
  pod.terminationGracePeriodSeconds,
  620,
  "terminationGracePeriodSeconds must be 620: above the 610-second shutdown drain",
);
assert.equal(pod.securityContext.fsGroup, 1000, "fsGroup must make the sessions claim writable");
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
const sessionsMount = container.volumeMounts?.find(
  (mount) => mount.mountPath === "/var/lib/colonist",
);
assert.ok(sessionsMount, "the sessions claim must mount at /var/lib/colonist");
assert.notEqual(sessionsMount.readOnly, true, "the sessions claim must mount read-write");
const sessionsVolume = pod.volumes?.find((volume) => volume.name === sessionsMount.name);
assert.equal(sessionsVolume?.persistentVolumeClaim?.claimName, "colonist-sessions");

// sessions-pvc.yaml: durable state uses the default compatible CSI class unless overridden.
const sessionsClaim = load("sessions-pvc.yaml");
assert.equal(sessionsClaim.kind, "PersistentVolumeClaim");
assert.equal(sessionsClaim.metadata.name, "colonist-sessions");
assert.ok(
  hasAllLabels(sessionsClaim.metadata.labels, instanceLabels),
  "the sessions claim must carry instance labels",
);
assert.deepEqual(sessionsClaim.spec.accessModes, ["ReadWriteOncePod"]);
assert.equal(sessionsClaim.spec.volumeMode, "Filesystem");
assert.equal(sessionsClaim.spec.resources.requests.storage, "1Gi");
assert.equal(
  sessionsClaim.spec.storageClassName,
  undefined,
  "the claim must use the default StorageClass",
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
// Every endpoint-selector label must be present on the pods, and the instance labels must be
// among them: an extra selector label no pod carries would select nothing and silently drop the
// policy. The pod template may carry further labels (app.kubernetes.io/part-of) the selector does
// not need, so this is a subset check in the selector-to-pod direction, not equality.
assert.ok(
  hasAllLabels(template.metadata.labels, policy.spec.endpointSelector.matchLabels),
  "every endpoint-selector label must be present on the pod template",
);
assert.ok(
  hasAllLabels(policy.spec.endpointSelector.matchLabels, instanceLabels),
  "the endpoint selector must carry the instance labels",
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
// The complete, expected egress: exactly these three destinations, each on exactly these ports,
// and nothing else. Asserting the whole set (not just that each expected rule exists) rejects
// additive widening: an extra rule, an extra toEndpoints entry, or a widened matchLabels fails.
const expectedEgress = [
  { endpoints: [litellm], ports: ["4000/TCP"] },
  { endpoints: [lens], ports: ["4318/TCP"] },
  { endpoints: [dns], ports: ["53/UDP", "53/TCP"] },
];
assert.equal(
  egress.length,
  expectedEgress.length,
  "egress must have exactly the three expected rules",
);
for (const expected of expectedEgress) {
  const match = egress.find((rule) => {
    const endpointSets = (rule.toEndpoints ?? []).map((endpoint) => endpoint.matchLabels ?? {});
    return (
      endpointSets.length === expected.endpoints.length &&
      expected.endpoints.every((wanted) =>
        endpointSets.some((labels) => hasAllLabels(labels, wanted)),
      ) &&
      endpointSets.every((labels) =>
        expected.endpoints.some((wanted) => hasAllLabels(wanted, labels)),
      )
    );
  });
  assert.ok(
    match,
    `egress must allow exactly ${JSON.stringify(expected.endpoints)} and nothing more`,
  );
  assert.deepEqual(
    rulePorts(match).sort(),
    [...expected.ports].sort(),
    `egress to ${JSON.stringify(expected.endpoints)} must allow exactly ${expected.ports.join(", ")}`,
  );
  // No FQDN, CIDR, or entity destination anywhere in egress.
  assert.deepEqual(
    egressDestinations(match).map((destination) => destination.kind),
    ["endpoints"],
    "egress must select in-cluster endpoints only (no FQDN, CIDR, or entity)",
  );
}

const ingress = policy.spec.ingress ?? [];
// The complete, expected ingress: LiteLLM's pods and the host, each on 8080, and nothing else.
const expectedIngress = [
  { endpoints: [litellm], entities: [], ports: ["8080/TCP"] },
  { endpoints: [], entities: ["host"], ports: ["8080/TCP"] },
];
assert.equal(
  ingress.length,
  expectedIngress.length,
  "ingress must have exactly the two expected rules",
);
for (const expected of expectedIngress) {
  const match = ingress.find((rule) => {
    const endpointSets = (rule.fromEndpoints ?? []).map((endpoint) => endpoint.matchLabels ?? {});
    const entities = [...(rule.fromEntities ?? [])];
    return (
      endpointSets.length === expected.endpoints.length &&
      entities.length === expected.entities.length &&
      expected.endpoints.every((wanted) =>
        endpointSets.some((labels) => hasAllLabels(labels, wanted)),
      ) &&
      endpointSets.every((labels) =>
        expected.endpoints.some((wanted) => hasAllLabels(wanted, labels)),
      ) &&
      expected.entities.every((wanted) => entities.includes(wanted))
    );
  });
  assert.ok(
    match,
    `ingress must allow exactly ${JSON.stringify({ ...expected })} and nothing more`,
  );
  assert.deepEqual(
    rulePorts(match).sort(),
    [...expected.ports].sort(),
    "ingress must allow only 8080",
  );
  // No CIDR or FQDN source, and no entity beyond host, anywhere in ingress.
  assert.ok(
    (match.fromCIDR ?? []).length === 0 && (match.fromFQDNs ?? []).length === 0,
    "ingress must not allow CIDR ranges or FQDNs",
  );
  assert.ok(
    (match.fromEntities ?? []).every((entity) => entity === "host"),
    "ingress entities must be host only (no world or cluster)",
  );
}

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
  ["CiliumNetworkPolicy", "ConfigMap", "Deployment", "PersistentVolumeClaim", "Service"],
  "the rendered output must contain exactly the five resources",
);
// name. This is what makes a config change roll the pods.
const renderedConfigMap = rendered.find((document) => document.kind === "ConfigMap");
assert.ok(
  /^colonist-colonist-config-[a-z0-9]+$/u.test(renderedConfigMap.metadata.name),
  "the rendered ConfigMap name must be content-hashed",
);
const renderedDeployment = rendered.find((document) => document.kind === "Deployment");
const renderedClaim = rendered.find((document) => document.kind === "PersistentVolumeClaim");
const renderedVolume = renderedDeployment.spec.template.spec.volumes.find(
  (volume) => volume.configMap?.name,
);
assert.equal(
  renderedVolume.configMap.name,
  renderedConfigMap.metadata.name,
  "the Deployment volume must reference the hashed ConfigMap name",
);
assert.equal(
  renderedClaim.metadata.name,
  "colonist-colonist-sessions",
  "the claim name must receive the kustomize prefix",
);
const renderedSessionsVolume = renderedDeployment.spec.template.spec.volumes.find(
  (volume) => volume.persistentVolumeClaim,
);
assert.equal(
  renderedSessionsVolume.persistentVolumeClaim.claimName,
  renderedClaim.metadata.name,
  "the Deployment must reference the prefixed claim",
);
// The README carries copy-paste-into-the-cluster snippets (the reciprocal Cilium rules, the
// LiteLLM agent_card_params entry, the multi-instance overlay). A mis-indented block is a defect
// an operator pastes straight into sisyphus, so every fenced yaml block must parse.
const readme = readFileSync(fileURLToPath(new URL("../deploy/README.md", import.meta.url)), "utf8");
const yamlBlocks = [...readme.matchAll(/```yaml\n([\s\S]*?)```/gu)].map((match) => match[1]);
assert.ok(yamlBlocks.length > 0, "the README must carry yaml examples");
for (const [index, block] of yamlBlocks.entries()) {
  assert.doesNotThrow(() => parse(block), `deploy/README.md yaml block ${index + 1} must parse`);
}

console.log("Deploy manifests valid.");
