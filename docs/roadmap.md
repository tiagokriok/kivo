# Roadmap

## Decisions

- **CLI stays in TypeScript.** Most of the scaffold time is spent in install, formatter and typecheck. Reconsider Go or Rust only after a measured problem.
- **`kivo create <name>`** is the single command to start a project. It reuses `create-kivo`.
- **No Kivo runtime dependency by default.** Features are generated as code the app owns. An optional npm package is allowed only for non-trivial reusable logic. It must follow web standards, must not depend on Kivo and must stay opt-in.
- **One model for features:** `kivo add <capability> --provider <x>`.
  - Infrastructure capabilities generate a **port** and a **provider adapter**. Domain code depends only on the port.
  - Cross-cutting concerns (CORS, rate-limit, request logging) are generated or plugged in as Hono middleware.
  - The project runtime, recorded in the manifest, filters which providers are available.
- **Runtimes:** `cloudflare-workers` (shipped), `node` (shipped), `bun`, `deno`.
  - The runtime is chosen in `kivo create` with a prompt or `--runtime`.
  - `kivo set runtime <x>` (shipped) regenerates only the edge files (`index.ts`, `env.ts`, runtime configs) and runtime-dependent capability files, prints hints for `package.json`, `tsconfig.json`, `biome.json` and `.gitignore`, and warns about adapters that are incompatible with the new runtime.
  - Docker, VPS and droplets are deploy targets, not runtimes: `kivo add deploy --provider docker|fly|...`.
- **Delivery:** one tracer-bullet issue per capability with one provider. Each extra provider is its own issue. The first provider of each capability works on both Workers and Node.

## v0.1 (shipped)

`create-kivo`, Cloudflare Workers preset, `g module|port|use-case|adapter|controller|resource [--crud]`, `remove`, `set validation`, plan/apply engine.

## v0.2: foundation (shipped)

1. `kivo create <name>`, same flags as `create-kivo`
2. `node` runtime preset, `kivo create --runtime` and `kivo set runtime`
3. `kivo add <capability> --provider <name>`: `capabilities` in the manifest, provider filtering by runtime, managed `src/middleware.generated.ts`, plan/apply engine, `hints` and `warnings` in the `--json` envelope
4. `config`: env typed with Zod (`zod` provider), adopted by `cors` and `rate-limit`
5. `logger`: `Logger` port, request-logging middleware, `console` provider (both runtimes) and `pino` provider (node only)
6. `cors` (`hono`) and `rate-limit` (`memory`, `Retry-After`, `TRUST_PROXY` on node) middleware. With `config` installed, rate-limit reads `RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW_MS` and `TRUST_PROXY` from env (#47)
7. End-to-end integration on Workers and Node with every capability: install, typecheck, Biome, tests, boot and `/health`, invalid env, CORS, 429, log shape

## v0.3: data and auth

- `db`: Drizzle SQLite on node with `g resource --adapter db` replacing the in-memory adapter (#54). Postgres on node via `drizzle-postgres` (#56). D1 on workers via `drizzle-d1` (#55). Next: Prisma.
- `auth`: better-auth, Clerk, WorkOS. All shipped (#58, #59, #60): `AuthUser` in context, `requireAuth` guard, `g resource --protected`. better-auth is self-hosted on top of `db` (email and password)
- `openapi`: `@hono/zod-openapi` (#61: shipped, `zod-openapi` provider)

## v0.4: async infrastructure

`queue`, `scheduler` (cron), `events`, `mail`, `storage`, `cache`

## v0.5+

OpenTelemetry and observability, WebSocket, MCP, AI, i18n, HTTP client, reliability (retry, circuit breaker), monorepo and microservices, MongoDB, TypeORM.

## Open

- **npm naming and project name:** postponed, and the project name may change. Preferred scope is `@kivo` (`@kivo/cli`, `@kivo/<package>`), with `@kivojs` as the fallback. `create-kivo` is free. The unscoped `kivo` package is taken, but the bin can still be called `kivo`.
