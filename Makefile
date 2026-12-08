ENV_FILE ?= .env
A2A_PORT ?= 8080
CONFIG ?= configs/colonist.yaml

.PHONY: colonist FORCE

# Mount a world-readable copy of the config: the container runs as 1000:1000 and cannot read a
# host file owned by the developer. The advertised origin goes through COLONIST_BASE_URL, because
# appending a `baseUrl:` line only parses while `server:` is the last top-level key.
colonist: FORCE
	@test -r "$(ENV_FILE)" || { echo "Configure LiteLLM in $(ENV_FILE) before starting the colonist." >&2; exit 1; }
	@test -r "$(CONFIG)" || { echo "Config $(CONFIG) not found." >&2; exit 1; }
	docker build --file src/agents/colonist/Dockerfile --tag cloud-colony-colonist:local .
	@set -eu; \
	origin="http://127.0.0.1:$(A2A_PORT)"; \
	config="$$(mktemp -t colonist-config.XXXXXX.yaml)"; \
	trap 'rm -f "$$config"' EXIT; \
	cp "$(CONFIG)" "$$config" && chmod 0444 "$$config"; \
	container=$$(docker run --detach --rm \
		--env-file "$(ENV_FILE)" \
		--mount "type=bind,src=$$config,dst=/colonist.yaml,readonly" \
		--env COLONIST_CONFIG=/colonist.yaml \
		--env "COLONIST_BASE_URL=$$origin/" \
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