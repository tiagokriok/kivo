#!/usr/bin/env bash
set -euo pipefail

workers="${KIVO_CI_WORKERS:-1}"
run() { nice -n 10 ionice -c 2 -n 7 "$@"; }

scratch="$(mktemp -d "${XDG_CACHE_HOME:-$HOME/.cache}/kivo-ci.XXXXXX")"
export TMPDIR="$scratch"
trap 'rm -rf "$scratch"' EXIT

pnpm install --frozen-lockfile
run pnpm build
run pnpm typecheck
run pnpm lint


if [ "${1:-}" = "--fast" ]; then
  KIVO_SKIP_INTEGRATION=1 run pnpm test -- --maxWorkers="$workers"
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
REDIS_URL="redis://localhost:$port" run pnpm test -- --maxWorkers="$workers"

echo "ci: all checks passed"
