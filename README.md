# Kivo

Development-time CLI that scaffolds [Hono](https://hono.dev) + TypeScript projects organized by hexagonal architecture. Structure your code. Keep your freedom.

- Generated apps run on plain Hono. **No Kivo runtime dependency**, no DI container, no decorators, no classes. Just factory functions and Hono routers.
- Presets: Cloudflare Workers (default) and Node (`--runtime node`), switchable later with `kivo set runtime <x>`. Bun and Deno are planned.
- Capabilities as generated code: `kivo add config | cors | logger | auth | rate-limit | db | openapi | cache | queue | storage | mail | events | scheduler | resilience | http | telemetry | websocket | ai | mcp` writes ports, adapters and Hono middleware you own. `kivo add deploy` writes the Docker files of a Node project.
- Generation is safe: preview with `--dry-run`, edited files are never silently overwritten, writes are atomic with rollback, reruns change nothing.
- Coding agents use the CLI too: every project has an `AGENTS.md` with the commands to run instead of writing those files by hand.
- Fixes reach existing projects: `kivo update` brings a project to the current templates and merges them with your edits, with git-style markers where both changed the same lines.

## Quick start

Kivo is not on npm yet, so build it from source. You need Node >= 22, pnpm and git.

```bash
git clone https://github.com/tiagokriok/kivo.git
cd kivo
pnpm install
pnpm build
alias kivo="node '$PWD/packages/cli/dist/bin.js'"   # lasts for this shell session
```

A coding agent does not see that alias. To let it run `kivo`, install the command from the clone: `npm install --global ./packages/cli`.

Then create a project outside the clone:

```bash
cd ..
kivo create my-api --package-manager pnpm --yes   # without the flags it asks, npm is the default
cd my-api
pnpm dev                     # wrangler dev, GET /health
```

For Node: add `--runtime node` (`pnpm dev` runs `tsx watch`, `pnpm build && pnpm start` runs the esbuild bundle).

Generated apps do not depend on the CLI. Run it from inside the project to generate code. Some `add` commands print packages to install and setup steps, which Kivo does not run for you. Do those before `pnpm test`:

```bash
kivo g resource products --crud
kivo add config --provider zod
kivo add cors --provider hono
kivo add logger --provider console
kivo add rate-limit --provider memory
kivo add db --provider drizzle-d1           # node: drizzle-sqlite | drizzle-postgres | prisma
kivo add auth --provider better-auth        # or clerk | workos
kivo add openapi --provider zod-openapi     # /openapi.json and /docs
kivo g resource notes --crud --adapter db --protected
kivo add cache --provider kv                # node: redis | memory
kivo add queue --provider cloudflare-queues # node: bullmq | memory
kivo add storage --provider r2-binding      # node: fs | s3
kivo add mail --provider resend             # node: smtp
kivo add events --provider memory
kivo add scheduler --provider native
kivo add resilience --provider native       # retry, timeout, circuit breaker
kivo add http --provider fetch              # typed client, retries with resilience
kivo g http-client billing --base-url https://billing.example.com
kivo add telemetry --provider otel          # OTLP spans for http, queue, scheduler, events
kivo add websocket --provider hono          # workers: hono | durable-objects (shared rooms)
kivo g websocket chat --protected           # typed frames, rooms, 401 without a bearer
kivo add ai --provider anthropic            # workers: workers-ai. Streaming, SSE helper, fake model
kivo add mcp --provider hono                # MCP server over Streamable HTTP
kivo add deploy --provider docker           # node only: Dockerfile, compose.yaml with migrations
kivo g mcp-tool lookup-order                # tool over a use case, AuthUser with auth
kivo g job send-welcome
kivo g schedule cleanup --cron "0 * * * *"
pnpm test
```

The [docs](#docs) use the same `kivo` alias.

## Core concepts

- **Module:** a feature folder under `src/modules/<name>` with `domain/`, `application/` and `adapters/`, exposing a `create<Name>Module()` that returns a Hono router. Mounted at `/<name>` by `src/modules.generated.ts`.
- **Port / use case / adapter:** ports are plain `type`s, use cases are `createX({ deps })` factories returning `{ execute }`, outbound adapters implement ports, inbound adapters (controllers) are Hono routers.
- **Resource:** a ready module (entity, port, use cases, controller, in-memory adapter, tests). `--crud` adds create/update/delete.
- **Manifest:** `.kivo/manifest.json` marks the project root, records what Kivo generated and a hash of every generated file. Kivo only touches files it recorded.
- **Capability:** an infrastructure or cross-cutting feature added with `kivo add <capability> --provider <name>`. Generates a port, a provider adapter and middleware under `src/shared/`, registered in the managed `src/middleware.generated.ts`. The runtime filters which providers are available.
- **Plan then apply:** every command renders in memory, plans `create | update | delete | skip | keep | conflict`, then applies atomically.

## Project structure

After `kivo create my-api`, `kivo g resource products --entity product --crud` and `kivo add` for `config`, `cors`, `logger` and `rate-limit`.

Cloudflare Workers:

```text
my-api/
├── .kivo/manifest.json            what Kivo generated + file hashes
├── src/
│   ├── index.ts                   Workers entry
│   ├── env.ts                     bindings type
│   ├── app.ts                     Hono app, /health, mounts modules
│   ├── app.test.ts
│   ├── config.ts                  config: typed env (zod)
│   ├── middleware.generated.ts    managed registry of installed middleware
│   ├── modules.generated.ts       managed registry, exports AppType
│   ├── modules/products/
│   │   ├── products.module.ts     wiring
│   │   ├── domain/
│   │   │   ├── entities/product.entity.ts
│   │   │   └── ports/product-repository.port.ts
│   │   ├── application/use-cases/ list, get, create, update, delete (+ tests)
│   │   └── adapters/
│   │       ├── inbound/products.controller.ts (+ test)
│   │       └── outbound/in-memory-product-repository.adapter.ts
│   └── shared/
│       ├── ports/                 cache.port.ts, logger.port.ts, rate-limit.port.ts
│       ├── adapters/              console-logger, memory-cache, memory-rate-limit
│       └── middleware/            cors, logger, rate-limit
├── AGENTS.md, CLAUDE.md           guide for coding agents
└── wrangler.jsonc, worker-configuration.d.ts, tsconfig.json, biome.json, vitest.config.ts, package.json
```

Node (`--runtime node`) has the same `src/` layout. Differences: no `wrangler.jsonc` or `worker-configuration.d.ts`, `src/index.ts` starts `@hono/node-server`, `src/env.ts` types `HttpBindings`, and `logger` can use the `pino` provider (`shared/adapters/pino-logger.adapter.ts` replaces `console-logger.adapter.ts`).

Full tree with building blocks: [Generated layout](docs/cli/reference.md#generated-layout).

## Docs

- [Getting started](docs/cli/getting-started.md)
- [`create-kivo`](docs/cli/create-kivo.md), with the [guide for coding agents](docs/cli/create-kivo.md#guide-for-coding-agents)
- [Commands](docs/cli/commands.md)
- [Safety, manifest, exit codes and JSON](docs/cli/reference.md)
- [Roadmap](docs/roadmap.md)

## Development

Requires Node >= 22 and pnpm.

```bash
pnpm install
pnpm build       # tsc for both packages
pnpm typecheck
pnpm lint        # Biome
pnpm test        # Vitest
pnpm ci:fast     # install, build, typecheck, lint and unit tests (integration skipped)
pnpm ci:local    # same plus the full integration suite against a Redis container (needs Docker)
```

GitHub Actions runs the same checks on Node 22 and 24 for every pull request and push to `main`. The two local scripts run at low CPU and IO priority with 4 Vitest workers; set `KIVO_CI_WORKERS` to change that.

To publish a version to npm, see [Releasing](docs/releasing.md).

Layout: `packages/cli` (`@kivojs/cli`, binary `kivo`), `packages/create-kivo` (bootstrap and starter templates), `tests/` (unit, snapshot and integration tests).

## License

[MIT](LICENSE)
