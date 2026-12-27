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

## v0.3: data, auth and openapi (shipped)

- `db`: `drizzle-sqlite`, `drizzle-postgres` and `prisma` on node, `drizzle-d1` on workers, with `g resource --adapter db` replacing the in-memory adapter (#54, #55, #56, #57)
- `auth`: better-auth, Clerk, WorkOS (#58, #59, #60): `AuthUser` in context, `requireAuth` guard, `g resource --protected`. better-auth is self-hosted on top of `db` (email and password)
- `openapi`: `@hono/zod-openapi` with the `zod-openapi` provider (#61): `/openapi.json`, Swagger UI at `/docs`, bearer security scheme on protected routes
- `set runtime` warns about db and auth providers that do not support the target runtime
- End-to-end integration on Workers (`drizzle-d1`) and Node (`drizzle-sqlite`) with every v0.2 capability, better-auth, openapi and a protected db resource (#62)

## v0.4: async infrastructure (shipped)

- `cache`: `memory` on both runtimes, `kv` on workers, `redis` on node (#76, #77, #78)
- `queue`: `memory` on both runtimes, `cloudflare-queues` on workers, `bullmq` on node with a separate worker entry. `g job` (#79, #80, #81)
- `scheduler`: `native` cron (Cron Triggers on workers, `croner` on node). `g schedule --cron` (#82)
- `events`: typed in-process event bus, `g listener` (#75)
- `mail`: `resend` on both runtimes, `smtp` on node (#83, #84)
- `storage`: `s3` on both runtimes, `r2-binding` on workers, `fs` on node (#85, #86, #87)
- Managed Workers entry (`src/handlers.generated.ts`) with `queue` and `scheduled` handlers (#74)
- `set runtime` warns about every installed provider that does not support the target runtime and suggests its alternative
- End-to-end integration on Workers (`kv`, `cloudflare-queues`, `r2-binding`, `resend`) and Node (`memory` cache and queue, `fs`, `smtp`) with the v0.3 stack, events and scheduler (#88)

## v0.5: production readiness (shipped)

- `resilience`: `native` retry with backoff, timeout and circuit breaker as app-owned code, both runtimes (#109)
- `http`: `fetch` typed client with per-client config (#110). `g http-client <name> --base-url` for named clients (#113). Retry and per-client circuit breaker when `resilience` is installed (#112)
- `telemetry`: `otel` request spans over OTLP/HTTP, both runtimes (#111). Spans and trace propagation for queue, scheduler and events (#115). Outbound http client spans and `traceparent` (#114). `trace_id` and `span_id` in logger output (#116)
- The new providers (`resilience` native, `http` fetch, `telemetry` otel) run on both runtimes, so `set runtime` never warns about them
- End-to-end integration on Workers and Node with the v0.4 stack, resilience, a named http client and telemetry, against a local OTLP receiver and upstream (#117)

## v0.6: realtime, ai and mcp (shipped)

- `websocket`: `hono` on both runtimes (typed frames, in-memory rooms) and `durable-objects` on workers (rooms shared across isolates, Hibernation API). `g websocket <name>`, `--protected` for auth (#129 family, #134 auth and logger)
- `ai`: `LanguageModel` port with text, Zod-validated objects and streaming, SSE helper and a fake model. `anthropic` on both runtimes, `workers-ai` on workers. Retries only `rate_limited` and `overloaded` when `resilience` is installed (#130, #136)
- `mcp`: `hono` MCP server over stateless Streamable HTTP on both runtimes, `g mcp-tool <name>`, guarded by the `auth` bearer with `AuthUser` handed to tools (#131, #135)
- `telemetry` traces websocket upgrades and messages, ai model calls (GenAI attributes, no prompts) and mcp tool calls, and `logger` logs socket connect, disconnect and rejected frames
- `set runtime` warns about `durable-objects` and `workers-ai` on `node` and suggests `hono` and `anthropic`
- End-to-end integration on Workers (`durable-objects`, via `wrangler dev`) and Node (`hono`) with websocket, ai and mcp on top of auth, resilience, a named http client, logger and telemetry, against a local OTLP receiver, a fake Anthropic endpoint and real ws and MCP clients (#138)

## Before v0.7: jobs with context

Job handlers get `ctx.env` and `ctx.attempt` with every queue provider, so a job on Workers reaches D1, Workers AI and config. It ships in the first npm release, because the example app needs it.

## v0.7: example app

An API built with Kivo, deployed and linked from the README: auth, database, queue and AI on Workers.

## v0.8: update (shipped)

`kivo update` brings a project created by an older Kivo to the current templates and pinned versions, so a fix in a template reaches more than new projects. Edited files are merged with the new template, with git-style markers where both changed the same lines.

## v0.9: guide for coding agents (shipped)

`kivo create` writes an `AGENTS.md` that teaches a coding agent to use the CLI: which command generates what, `--dry-run` and `--json`, which files are managed and how to handle a conflict. A one-line `CLAUDE.md` imports it, and `kivo update` adds both to older projects.

## v0.10: deploy (shipped)

`kivo add deploy --provider docker` for the `node` runtime: an image, and a `compose.yaml` that runs the app on one machine with the database, Redis, queue worker and migrations its capabilities need. Other targets are separate providers, each with its own issue.

## Postponed

MongoDB (the first to come back), i18n, monorepo and microservices. They wait until someone asks for them.

## Dropped

- **TypeORM:** Drizzle and Prisma already cover relational databases.

## Open

- **npm publishing:** the names are `@kivojs/cli` (bin `kivo`) and `create-kivo`, and other packages go under `@kivojs/<package>`. Not published yet, see [Releasing](releasing.md).
- **Project name:** may still change.
