# Kivo

Development-time CLI that scaffolds [Hono](https://hono.dev) + TypeScript projects organized by hexagonal architecture. Structure your code. Keep your freedom.

- Generated apps run on plain Hono. **No Kivo runtime dependency**, no DI container, no decorators, no classes. Just factory functions and Hono routers.
- Presets: Cloudflare Workers (default) and Node (`--runtime node`), switchable later with `kivo set runtime <x>`. Bun and Deno are planned.
- Capabilities as generated code: `kivo add config | cors | logger | auth | rate-limit | db | openapi | cache | queue | storage | mail | events | scheduler | resilience | http | telemetry | websocket | ai | mcp` writes ports, adapters and Hono middleware you own.
- Generation is safe: preview with `--dry-run`, edited files are never silently overwritten, writes are atomic with rollback, reruns change nothing.

## Quick start

```bash
pnpm dlx @tiagokriok/kivo create my-api   # or: pnpm create kivo my-api, npm create kivo@latest my-api
cd my-api
pnpm dev                     # wrangler dev, GET /health
```

For Node: `kivo create my-api --runtime node` (`pnpm dev` runs `tsx watch`, `pnpm build && pnpm start` runs the esbuild bundle).

Generate code with the `kivo` CLI (package `@tiagokriok/kivo`). It is not a dependency of the generated app, so run it through your package runner:

```bash
pnpm dlx @tiagokriok/kivo g resource products --crud
pnpm dlx @tiagokriok/kivo add config --provider zod
pnpm dlx @tiagokriok/kivo add cors --provider hono
pnpm dlx @tiagokriok/kivo add logger --provider console
pnpm dlx @tiagokriok/kivo add rate-limit --provider memory
pnpm dlx @tiagokriok/kivo add db --provider drizzle-d1           # node: drizzle-sqlite | drizzle-postgres | prisma
pnpm dlx @tiagokriok/kivo add auth --provider better-auth        # or clerk | workos
pnpm dlx @tiagokriok/kivo add openapi --provider zod-openapi     # /openapi.json and /docs
pnpm dlx @tiagokriok/kivo g resource notes --crud --adapter db --protected
pnpm dlx @tiagokriok/kivo add cache --provider kv                # node: redis | memory
pnpm dlx @tiagokriok/kivo add queue --provider cloudflare-queues # node: bullmq | memory
pnpm dlx @tiagokriok/kivo add storage --provider r2-binding      # node: fs | s3
pnpm dlx @tiagokriok/kivo add mail --provider resend             # node: smtp
pnpm dlx @tiagokriok/kivo add events --provider memory
pnpm dlx @tiagokriok/kivo add scheduler --provider native
pnpm dlx @tiagokriok/kivo add resilience --provider native       # retry, timeout, circuit breaker
pnpm dlx @tiagokriok/kivo add http --provider fetch              # typed client, retries with resilience
pnpm dlx @tiagokriok/kivo g http-client billing --base-url https://billing.example.com
pnpm dlx @tiagokriok/kivo add telemetry --provider otel          # OTLP spans for http, queue, scheduler, events
pnpm dlx @tiagokriok/kivo add websocket --provider hono          # workers: hono | durable-objects (shared rooms)
pnpm dlx @tiagokriok/kivo g websocket chat --protected           # typed frames, rooms, 401 without a bearer
pnpm dlx @tiagokriok/kivo add ai --provider anthropic            # workers: workers-ai. Streaming, SSE helper, fake model
pnpm dlx @tiagokriok/kivo add mcp --provider hono                # MCP server over Streamable HTTP
pnpm dlx @tiagokriok/kivo g mcp-tool lookup-order                # tool over a use case, AuthUser with auth
pnpm dlx @tiagokriok/kivo g job send-welcome
pnpm dlx @tiagokriok/kivo g schedule cleanup --cron "0 * * * *"
pnpm test
```

Packages are not published yet (version `0.0.0`). To try them now, build this repo (see [Development](#development)) and run `node packages/cli/dist/bin.js create my-api` (or `node packages/create-kivo/dist/bin.js my-api`).

## Core concepts

- **Module:** a feature folder under `src/modules/<name>` with `domain/`, `application/` and `adapters/`, exposing a `create<Name>Module()` that returns a Hono router. Mounted at `/<name>` by `src/modules.generated.ts`.
- **Port / use case / adapter:** ports are plain `type`s, use cases are `createX({ deps })` factories returning `{ execute }`, outbound adapters implement ports, inbound adapters (controllers) are Hono routers.
- **Resource:** a ready module (entity, port, use cases, controller, in-memory adapter, tests). `--crud` adds create/update/delete.
- **Manifest:** `.kivo/manifest.json` marks the project root, records what Kivo generated and a hash of every generated file. Kivo only touches files it recorded.
- **Capability:** an infrastructure or cross-cutting feature added with `kivo add <capability> --provider <name>`. Generates a port, a provider adapter and middleware under `src/shared/`, registered in the managed `src/middleware.generated.ts`. The runtime filters which providers are available.
- **Plan then apply:** every command renders in memory, plans `create | update | delete | skip | conflict`, then applies atomically.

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
└── wrangler.jsonc, worker-configuration.d.ts, tsconfig.json, biome.json, vitest.config.ts, package.json
```

Node (`--runtime node`) has the same `src/` layout. Differences: no `wrangler.jsonc` or `worker-configuration.d.ts`, `src/index.ts` starts `@hono/node-server`, `src/env.ts` types `HttpBindings`, and `logger` can use the `pino` provider (`shared/adapters/pino-logger.adapter.ts` replaces `console-logger.adapter.ts`).

Full tree with building blocks: [Generated layout](docs/cli/reference.md#generated-layout).

## Docs

- [Getting started](docs/cli/getting-started.md)
- [`create-kivo`](docs/cli/create-kivo.md)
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

GitHub Actions is disabled, so run `pnpm ci:local` before merging. Both run at low CPU and IO priority with one Vitest worker; set `KIVO_CI_WORKERS` for more.

Layout: `packages/cli` (`@tiagokriok/kivo`, binary `kivo`), `packages/create-kivo` (bootstrap and starter templates), `tests/` (unit, snapshot and integration tests).

## License

[MIT](LICENSE)
