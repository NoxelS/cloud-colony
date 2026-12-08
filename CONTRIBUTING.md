# Contributing

Use the Node version in [`.node-version`](.node-version) and the pnpm version in
[`package.json`](package.json). Install dependencies from the committed lockfile:

```sh
pnpm install --frozen-lockfile
```

Keep application changes small and include checks that exercise observable behavior. The smoke
fixture launches the compiled colonist against a deterministic LiteLLM mock; meaningful library
tests and coverage requirements can grow with the implementation.

## Before opening a pull request

| Command                                       | What it checks                                                      | Docker |
| --------------------------------------------- | ------------------------------------------------------------------- | ------ |
| `pnpm check`                                  | Biome, types, build, the Vitest suite, and documentation links      | no     |
| `pnpm check:infra`                            | Workflows with actionlint and the colonist Dockerfile with hadolint | yes    |
| `pnpm check:deploy`                           | `deploy/kustomize` manifests, their contract, and the render        | yes    |
| `pnpm check:container --platform linux/amd64` | Builds and smoke-tests the image for that platform                  | yes    |
| `pnpm check:container --platform linux/arm64` | Builds and smoke-tests the image for that platform                  | yes    |

`pnpm check` is daemon-free: it runs `pnpm lint`, `pnpm typecheck`, `pnpm test` (which builds
first), and `pnpm check:docs`. The last one walks every relative markdown link and requires each
document under `docs/` to be linked from [the index](docs/README.md). Everything else needs a
running Docker daemon.

`pnpm colonist config check configs/colonist.yaml` validates the reference config and runs in CI
alongside `pnpm check`. `pnpm format` applies formatting and safe fixes. Commit intentional changes
to `pnpm-lock.yaml` when updating dependencies.

Use a Conventional Commit PR title, for example `feat: derive the agent card from config` or
`fix: preserve task identity after restart`. Prefer squash merging so the PR title becomes the
commit message.

## Issue to milestone

- One issue per pull request, branched from `main`. The PR body names the issue and closes it with
  `Closes #<issue>`.
- A milestone tracker issue lists its children and their hard dependencies. It closes when every
  child is merged and the milestone is empty.
- No behaviour is added that the config cannot switch off. A capability that cannot work is declared
  and fails closed; it is never silently enabled.
- Documentation describes the merged behaviour. When a document and the code disagree, the code wins
  and the document is the bug.

## The colonist image

There is one image, `ghcr.io/noxels/cloud-colony-colonist`, built from
`src/agents/colonist/Dockerfile`. Behaviour is driven by a mounted YAML config
(`configs/colonist.yaml` is the reference); the image never bakes a config. The smoke fixture
`tests/fixtures/colonist.mjs` executes the compiled entrypoint against a deterministic mock and
exits nonzero on failure.

Run the application as a non-root user with root-owned application files. CI, infrastructure
linting, and releases all reference the single image; there is no per-agent discovery.

## Releases

Each merge to `main` gets the next patch version. After CI succeeds, the workflow applies the
version to every tested image digest and creates the Git tag and GitHub Release. Rerun the same main
workflow if a build or publication fails. A rerun uses the same version.

The version is based on the number of main commits since the last stable version tag. Before the
first tag, the patch number counts main's history from the root commit. This keeps versions ordered
by commit history when runs finish out of order, and a failed commit can leave a gap in the
published versions.

## Repository setup

These are GitHub settings and service configuration, separate from files committed to this
repository:
- Require the aggregate `ci` check on `main` and use pull requests for changes.
- Enable squash merging and use Conventional Commit PR titles.
- Allow the publishing workflow to write packages through `GITHUB_TOKEN`; keep default workflow
  permissions read-only.
- Allow the release job to create `v*` Git tags and GitHub Releases through `GITHUB_TOKEN`.
- Enable GitHub Actions and grant Renovate access to this repository if it is not already installed.
- Choose the GHCR package visibility appropriate for the deployment environment. The workflow does
  not change package visibility.

Renovate tracks dependency versions, Node pins, Docker references, and GitHub Actions. Maintenance
updates are grouped, major updates remain separate, automatic merging is disabled, and updates wait
three days after release where timestamps are available. Review CI results and compatibility before
merging an update.

Keep Node runtime pins aligned between `.node-version`, `package.json`, and the Dockerfile. When
changing Node majors, update `@types/node` to the matching major and run all checks.
