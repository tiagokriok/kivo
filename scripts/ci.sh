#!/usr/bin/env bash
set -euo pipefail

workers="${KIVO_CI_WORKERS:-1}"
run() { nice -n 10 ionice -c 3 "$@"; }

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

redis="kivo-ci-redis-$$"
cleanup() {
  docker rm -f "$redis" >/dev/null 2>&1 || true
  rm -rf "$scratch"
}
trap cleanup EXIT

docker run -d --name "$redis" -p 56379:6379 redis:7.4-alpine >/dev/null
until docker exec "$redis" redis-cli ping >/dev/null 2>&1; do sleep 1; done

REDIS_URL=redis://localhost:56379 run pnpm test -- --maxWorkers="$workers"

echo "ci: all checks passed"
