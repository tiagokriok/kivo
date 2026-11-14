#!/usr/bin/env bash
set -euo pipefail

if [ -z "${KIVO_CI_NICED:-}" ]; then
  export KIVO_CI_NICED=1
  exec nice -n 10 ionice -c 3 bash "$0" "$@"
fi

export VITEST_MAX_WORKERS="${KIVO_CI_WORKERS:-4}" npm_config_prefer_offline=true npm_config_update_notifier=false

scratch="$(mktemp -d "${XDG_CACHE_HOME:-$HOME/.cache}/kivo-ci.XXXXXX")"
export TMPDIR="$scratch"
trap 'rm -rf "$scratch"' EXIT

pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm lint

vitest() { pnpm exec vitest run "$@"; }

if [ "${1:-}" = "--fast" ]; then
  KIVO_SKIP_INTEGRATION=1 vitest
  echo "ci: fast checks passed (integration skipped)"
  exit 0
fi

redis="kivo-ci-redis"
cleanup() {
  docker rm -f "$redis" >/dev/null 2>&1 || true
  rm -rf "$scratch"
}
trap cleanup EXIT

docker rm -f "$redis" >/dev/null 2>&1 || true
docker run -d --name "$redis" -p 127.0.0.1::6379 redis:7.4-alpine >/dev/null
until docker exec "$redis" redis-cli ping >/dev/null 2>&1; do sleep 1; done

port="$(docker port "$redis" 6379/tcp | head -1 | cut -d: -f2)"
REDIS_URL="redis://localhost:$port" vitest

echo "ci: all checks passed"
