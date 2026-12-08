ENV_FILE ?= .env
A2A_PORT ?= 8080
CONFIG ?= configs/colonist.yaml

.PHONY: colonist FORCE

# Append server.baseUrl to the mounted config so the card advertises the published host port,
# not the container's internal 8080.
colonist: FORCE
	@test -r "$(ENV_FILE)" || { echo "Configure LiteLLM in $(ENV_FILE) before starting the colonist." >&2; exit 1; }
	@test -r "$(CONFIG)" || { echo "Config $(CONFIG) not found." >&2; exit 1; }
	docker build --file src/agents/colonist/Dockerfile --tag cloud-colony-colonist:local .
	@set -eu; \
	origin="http://127.0.0.1:$(A2A_PORT)"; \
	config="$$(mktemp -t colonist-config.XXXXXX.yaml)"; \
	trap 'rm -f "$$config"' EXIT; \
	{ cat "$(CONFIG)"; printf '  baseUrl: %s/\n' "$$origin"; } > "$$config"; \
	container=$$(docker run --detach --rm \
		--env-file "$(ENV_FILE)" \
		--mount "type=bind,src=$$config,dst=/colonist.yaml,readonly" \
		--env COLONIST_CONFIG=/colonist.yaml \
		--publish "127.0.0.1:$(A2A_PORT):8080" "cloud-colony-colonist:local"); \
	trap 'docker stop --time 40 "$$container" >/dev/null 2>&1 || :; rm -f "$$config"' EXIT; \
	trap 'exit 130' INT; \
	trap 'exit 143' TERM; \
	attempts=0; \
	until curl --fail --silent --max-time 1 "$$origin/readyz" >/dev/null; do \
		attempts=$$((attempts + 1)); \
		if [ "$$attempts" -ge 30 ] || ! docker inspect "$$container" >/dev/null 2>&1; then \
			echo "Colonist did not become ready at $$origin" >&2; \
			docker logs "$$container" >&2 2>/dev/null || :; \
			exit 1; \
		fi; \
		sleep 1; \
	done; \
	pnpm a2a:client "$$origin"

FORCE: