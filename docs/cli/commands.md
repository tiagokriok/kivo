# Commands

```text
kivo create <name> [options]             see create-kivo.md
kivo generate <kind> <name> [options]    alias: kivo g
kivo remove module <name>
kivo set validation <zod|none>
kivo set runtime <cloudflare-workers|node>
kivo add <capability> [--provider <name>]
kivo update [--allow-dirty]
```

`kivo create` runs anywhere, see [create-kivo](create-kivo.md). The other commands run inside a Kivo project. Without a manifest in the current directory or any parent: exit `2`.

## Global options

| Flag | Effect |
| --- | --- |
| `--dry-run` | Print the plan, write nothing. Output uses the same `create`/`update`/`delete`/`skip` lines. |
| `--verify` | After applying, run `<pm> run typecheck`. Failure exits `5`, nothing is rolled back. Ignored with `--dry-run`. Not valid for `set` and `update`. |
| `--force` | Overwrite generated files that you edited, after showing the diff and asking to confirm. Not valid for `set validation` and `update`. |
| `--yes` | Skip the `--force` confirmation. Required for overwrites with `--json` or without a TTY. |
| `--json` | Machine output, see [reference](reference.md#json-envelope). |
| `--help`, `-h` | Print usage. |
| `--version`, `-v` | Print the CLI version. |

Names are literal. `products` becomes the module name and the route `/products`. Names: lowercase letters, digits and `-`, starting with a letter. No pluralization. Reserved names (JS keywords, `constructor`, `prototype`, built-in type names like `Record`, and `health` for modules) are rejected with exit `2`.

## generate module

```bash
kivo g module users
```

Creates `src/modules/users/users.module.ts` (an empty Hono router) and mounts it at `/users` in `src/modules.generated.ts`.

## generate port

```bash
kivo g port users/user-repository
```

Creates `domain/ports/user-repository.port.ts`, a placeholder type (`Record<string, never>`) to fill in. The module must exist.

## generate use-case

```bash
kivo g use-case users/create-user --uses user-repository,audit
```

Creates `application/use-cases/create-user.use-case.ts`: a `createCreateUser(deps)` factory returning `{ execute }`. `--uses` takes a comma-separated list of existing ports of the same module, injected via `deps`. A missing port fails with `Run: kivo g port <module>/<port>`. Never inferred.

## generate adapter

```bash
kivo g adapter users/d1-user-repository --port user-repository
```

Creates `adapters/outbound/d1-user-repository.adapter.ts`, a stub factory (`createD1UserRepository`) typed to the port, with empty return values. Without `--port` it is an untyped `{}` factory. `--port` must reference an existing port of the module.

Rerunning a use-case or adapter with different `--uses`/`--port` fails with exit `3`.

## generate controller

```bash
kivo g controller users
```

Creates `adapters/inbound/users.controller.ts` and wires it into `users.module.ts`. If you edited the module file, Kivo leaves it alone (`skip ... edited, wire manually`) and prints the import and route snippet to add. For a resource module this is a no-op (it already has a controller).

## generate listener

```bash
kivo g listener user-created
```

Needs the `events` capability (`kivo add events --provider memory`), otherwise exits `2` with that hint. The event name is lowercase letters, digits and `-`, starting with a letter (invalid or extra arguments: exit `2`). Two events that map to the same identifier (`a-1` and `a1`) are rejected. Creates:

- `src/events/user-created.event.ts`: the Zod payload schema `userCreatedEvent` (starts as `{ id: z.string() }`, edit it) and `UserCreatedPayload`.
- `src/listeners/user-created.listener.ts`: `handleUserCreated(payload)`, an empty handler for you to fill.
- `src/listeners/user-created.listener.test.ts`: publish/subscribe, invalid payload and listener isolation tests.
- Updates the managed `src/events.generated.ts` (the events map and `registerListeners`).

The listener is recorded in the manifest as `listeners: [{ name, event }]`. Rerunning is a no-op. Edited files are never overwritten by generating another listener.

## generate job

```bash
kivo g job send-welcome
```

Needs the `queue` capability (`kivo add queue --provider memory`), otherwise exits `2` with that hint. The job name is lowercase letters, digits and `-`, starting with a letter (invalid or extra arguments: exit `2`). Two jobs that map to the same identifier (`a-1` and `a1`) are rejected. Creates:

- `src/jobs/send-welcome.job.ts`: the Zod payload schema `sendWelcomeSchema` (starts as `{ id: z.string() }`, edit it), `SendWelcomePayload` and `sendWelcomeJob`, whose `handler(payload, ctx)` is empty for you to fill. `ctx` holds `env` (bindings, or `process.env` on Node), `attempt` and `enqueue`.
- `src/jobs/send-welcome.job.test.ts`: runs the job end to end on the memory adapter, invalid payloads at enqueue and at consume, and consumer failure with retries.
- Updates the managed `src/jobs.generated.ts` (the `jobs` map).

The job is recorded in the manifest as `jobs: [{ name }]`. Rerunning is a no-op. Edited files are never overwritten by generating another job.

## generate schedule

```bash
kivo g schedule cleanup --cron "0 * * * *"
```

Needs the `scheduler` capability (`kivo add scheduler --provider native`), otherwise exits `2` with that hint. `--cron` is required and is validated with the same `croner` parser the Node provider runs. An invalid expression exits `2`. On `cloudflare-workers` it must also have exactly five fields (Cron Triggers take no seconds or `@daily` nicknames). The name is lowercase letters, digits and `-`, starting with a letter. Two names that map to the same identifier (`a-1` and `a1`) are rejected. Creates:

- `src/schedules/cleanup.schedule.ts`: `runCleanup(env)`, an empty task for you to fill.
- `src/schedules/cleanup.schedule.test.ts`: registration and dispatch by cron, and a next run on a pinned clock.
- Updates the managed `src/schedules.generated.ts` (the `schedules` registry).

The schedule is recorded in the manifest as `schedules: [{ name, cron }]`. Rerunning with the same cron is a no-op. Rerunning with another cron updates the registry and the manifest and keeps your edited task file. On Workers the output also prints the `triggers.crons` list to put in `wrangler.jsonc`.

## generate http-client

```bash
kivo g http-client github --base-url https://api.github.com
```

Needs the `http` capability (`kivo add http --provider fetch`), otherwise exits `2` with that hint. `--base-url` is required and must be an `http` or `https` URL without credentials. The name is lowercase letters, digits and `-`, starting with a letter, at most 24 characters. Two names that map to the same identifier (`a-1` and `a1`) are rejected. Creates:

- `src/http/github.client.ts`: `fetchGithubExample(env)`, a typed call through `getHttpClient(env, 'github')` with a Zod response schema, for you to replace.
- `src/http/github.client.test.ts`: offline test with a stubbed `fetch`, checks the base url, the bearer token and the parsed result.
- Updates the managed `src/shared/http/client.ts` (`getHttpClient(env, name?)` gains the named client, `NamedHttpClient` lists the names) and `src/config.ts`.

Config per client, added to `config`: `HTTP_GITHUB_BASE_URL` (`httpGithubBaseUrl`, defaults to the `--base-url` value) and `HTTP_GITHUB_TOKEN` (`httpGithubToken`, sent as `Authorization: Bearer <token>`, optional but required when `APP_ENV=production`, so a production boot without it fails). The client uses the shared `HTTP_TIMEOUT_MS`.

The client is recorded in the manifest as `httpClients: [{ name, baseUrl }]`. Rerunning with the same url is a no-op. Another url updates the manifest and the config default and keeps your edited example files. `set runtime` and provider swaps re-render the managed client file and config from the manifest.

## generate websocket

```bash
kivo g websocket chat
kivo g websocket account --protected
```

Needs the `websocket` capability (`kivo add websocket --provider hono`), otherwise exits `2` with that hint. The name is lowercase letters, digits and `-`, starting with a letter, at most 20 characters. Two names that map to the same identifier (`a-1` and `a1`) are rejected. Creates:

- `src/websockets/chat.ws.ts`: the Zod schema of inbound frames (discriminated on `type`: `join`, `leave`, `publish`), the `ChatClientMessage` and `ChatServerMessage` types, the handler (`chatSocketDefinition`) and the route handler `chatSocket`. Edit the schema and the handler to build your protocol.
- `src/websockets/chat.ws.test.ts`: drives the handler without a network (join, leave, publish, close, invalid frame, publish from app code).
- Updates the managed `src/websockets.generated.ts`, which mounts every socket at `/ws/<name>` through `mountWebSockets(app)`, called from `src/middleware.generated.ts`. The upgrade request goes through the same middleware as any route (logger, cors, auth, rate-limit), so a middleware installed later applies to it.

The socket is recorded in the manifest as `websockets: [{ name }]`, or `{ name, protected: true }` with `--protected`. Rerunning is a no-op and keeps your edited files. `set runtime` and provider changes re-render the managed files from the manifest.

`--protected` needs `auth` (otherwise exits `2` with `--protected requires auth. Run: kivo add auth`) and works with both providers. The registry mounts the route behind `requireAuth`, the same guard as protected routes, so an upgrade without a valid bearer is answered `401 {"error":"Unauthorized"}` before any socket exists. The handler is typed with `ProtectedSocketContext`, so `context.user` is a non-null `AuthUser` in `onOpen`, `onMessage` and `onClose`. `--protected` is sticky: rerunning `g websocket` without the flag keeps the socket protected, and there is no flag to unprotect it. Sockets without `--protected` stay open, and still receive `context.user` (possibly `undefined`) once `auth` is installed. Browsers cannot set an `Authorization` header on a WebSocket, so connect from a non-browser client or put your own session in front. Once `auth` is installed every socket also refuses a browser upgrade from another site, see [Origin check](#origin-check). With `durable-objects` the Worker authenticates, forwards the user to the Durable Object in an internal header it always overwrites, and the object keeps it in the connection's attachment, so `context.user` survives hibernation.

## generate mcp-tool

```bash
kivo g mcp-tool lookup-order
```

Needs the `mcp` capability (`kivo add mcp --provider hono`), otherwise exits `2` with that hint. The name is lowercase letters, digits and `-`, starting with a letter, at most 32 characters, and becomes the MCP tool name. Two names that map to the same identifier (`a-1` and `a1`) are rejected. Creates:

- `src/mcp/lookup-order.tool.ts`: a Zod input schema (`lookupOrderInputSchema`) and `lookupOrderTool` (`description`, `input`, `handler`), for you to replace. The same schema is the MCP input schema, so it is declared once. The handler receives the parsed input and returns any JSON-serializable value. Throw `McpToolError` to give the agent a message, any other error answers `tool failed`.
- `src/mcp/lookup-order.tool.test.ts`: checks the schema, the handler and a call through the MCP server in process.
- Updates the managed `src/mcp.generated.ts` (the `mcpTools` registry).

The tool is recorded in the manifest as `mcpTools: [{ name }]`. Rerunning is a no-op and keeps your edited tool file.

## generate resource

```bash
kivo g resource products [--entity product] [--validation zod|none] [--no-tests] [--crud] [--adapter memory|db] [--protected]
```

Creates a complete module and registers it:

```text
src/modules/products/
  products.module.ts
  domain/entities/<entity>.entity.ts
  domain/ports/<name>-repository.port.ts
  application/use-cases/{list,get}-<name>.use-case.ts
  adapters/outbound/in-memory-<name>-repository.adapter.ts
  adapters/inbound/products.controller.ts
  ... *.test.ts for use cases and the controller (omit with --no-tests)
```

- `--entity <name>`: entity name, PascalCased. Default: the resource name PascalCased (`products` gives `Products`). Names are never singularized. Name and entity max 40 chars.
- `--validation zod|none`: overrides the project default for this resource. With `zod`, the controller uses `@hono/zod-validator` and Kivo prints an install hint if `zod` or `@hono/zod-validator` is missing.
- `--no-tests`: skip generated tests.
- `--adapter memory|db`: repository adapter, default `memory`. See [`--adapter db`](#--adapter-db).

Default routes: `GET /` (list), `GET /:id` (200 or 404 `{ "error": "Not found" }`). Data lives in memory.

### `--adapter db`

```bash
kivo add config --provider zod
kivo add db --provider drizzle-sqlite
kivo g resource products --crud --adapter db
```

Needs the `db` capability, otherwise exit `2` with `Run: kivo add db --provider drizzle-sqlite` (node) or `drizzle-d1` (workers). Replaces the in-memory adapter with a Drizzle one (with `--provider prisma` see [db --provider prisma](#db---provider-prisma)):

```text
adapters/outbound/<entity>.schema.ts                       sqliteTable for the module
adapters/outbound/drizzle-<name>-repository.adapter.ts     implements the port (list, get, and create/update/remove with --crud)
adapters/outbound/drizzle-<name>-repository.adapter.test.ts  runs against in-memory SQLite (omit with --no-tests)
```

The module creates the adapter from the shared `db` handle (`src/shared/db/client.ts`). The adapter test builds its in-memory SQLite schema from the table definition through `drizzle-kit/api` (managed `src/shared/db/test-db.ts`), so it passes before any `drizzle-kit` command. Ids are UUIDs (`crypto.randomUUID()`).

- Swapping goes through the plan: `--adapter db` on an existing memory resource deletes the unedited memory adapter, `--adapter memory` deletes the schema, db adapter and its test. An edited file conflicts (exit `3`) and nothing is written. Rerunning without `--adapter` keeps the current one.
- Schemas live next to the adapter and are picked up by `drizzle.config.ts`. Kivo never runs `drizzle-kit`. After a schema change run `drizzle-kit generate` then `drizzle-kit migrate`.
- Resources in v0.2 manifests parse as `adapter: memory`.
- `--adapter` and `--protected` are valid only for `resource`.

### `--protected`

Needs the `auth` capability (`kivo add auth`), otherwise exits `2`. The controller starts with `.use(requireAuth)`, so every route answers `401 { error: 'Unauthorized' }` without a signed-in user. Recorded as `resource.protected` in the manifest. It checks that someone is signed in, not who owns a row: every signed-in user lists, reads, changes and deletes every item. Add an owner column and filter by `c.get('user').id` when items belong to a user. The generated controller test sets a user and adds a `401` case. Rerun with `--protected` on an existing resource upgrades it. It is sticky like `--crud`: there is no way to turn it off with a flag, remove `.use(requireAuth)` from the controller by hand (a later generate that changes the controller then reports a conflict) or `remove module` and regenerate.

### `--crud`

Adds create, update and delete on top of list + get:

| Route | Success | Failure |
| --- | --- | --- |
| `POST /` | 201 with created item | 400 invalid body (zod) |
| `PATCH /:id` | 200 with updated item, partial body | 404 missing, 400 invalid body |
| `DELETE /:id` | 204 | 404 missing |

Adds `create-`, `update-`, `delete-<name>.use-case.ts` plus tests, and extends the port with a `Draft` type (`Omit<Entity, 'id'>`) and `create`, `update`, `remove`. Adapters generated by `g adapter --port` for that port stub all methods.

- Rerun without `--crud` keeps crud. Rerun with `--crud` on a list+get resource upgrades it: new files created, module, port, adapter, controller and tests updated. If you edited any of them the whole run conflicts (exit `3`) and nothing is written.
- Rerunning with a different `--entity`, `--validation` or `--no-tests` on an existing resource is an error (exit `2`). Edit the files or `remove module` first.
- `--entity`, `--validation`, `--no-tests` and `--crud` are valid only for `resource`.

Limits: with `--validation none` an invalid JSON body throws in `c.req.json()` and returns 500. In-memory ids are a counter that resets when the isolate restarts. Hand-written adapters for the old port break after an upgrade.

## remove module

```bash
kivo remove module products
```

Deletes every file Kivo generated for the module, removes it from `modules.generated.ts` and the manifest, and prunes empty directories. Edited files are conflicts (exit `3`) unless `--force`. Files you added to the folder yourself are left in place.

## set validation

```bash
kivo set validation none
```

Updates `validation` in the manifest. Affects future generation only, existing code is untouched. Prints an install hint (`<pm> add zod @hono/zod-validator`) when switching to `zod`, or a note that unused zod dependencies can be removed when switching to `none`. Supports `--dry-run` and `--json`. Setting `none` while an installed provider requires `zod` (such as `config`) is rejected with exit `2`.

## set runtime

```bash
kivo set runtime node
kivo set runtime cloudflare-workers
```

Switches the project runtime. Updates `runtime` in the manifest, then plans the files that depend on it:

- `src/env.ts`, `src/index.ts` and `wrangler.jsonc` (created on `cloudflare-workers`, deleted on `node`), plus `src/handlers.generated.ts` (created on `cloudflare-workers`, deleted on `node`). Projects created before these were tracked are adopted: they count as unedited when they match the starter for the old runtime, as written or after your formatter. A file that differs conflicts with `not managed by kivo, differs from starter`.
- Every installed capability file whose output differs per runtime: `src/config.ts`, `src/shared/middleware/cors.middleware.ts`, `src/shared/middleware/rate-limit.middleware.ts`, plus the registries. Unchanged files are skipped.

Edited managed files conflict (exit `3`) and nothing is written. `--force` overwrites or deletes them after confirmation (`--yes` skips it). Same runtime is a no-op. Supports `--dry-run` and `--json`. `--verify` is rejected, because the project cannot typecheck until you apply the hints.

Files Kivo writes once are never touched: `package.json`, `tsconfig.json`, `biome.json`, `.gitignore`, `worker-configuration.d.ts`. Kivo prints a hint for each change you need to make (also in the `--json` `hints` array):

- dependencies to install and to remove (to `node`: `@hono/node-server`, `@types/node`, `esbuild`, `tsx`, drop `wrangler` and `@cloudflare/workers-types`; to `cloudflare-workers` the reverse). Packages already present are not listed. Install hints pin the versions `create` installs (`name@version`).
- `package.json` scripts (`dev`, `build`, `start` for node; `dev`, `deploy`, `cf-typegen`, `postinstall` for workers).
- `tsconfig.json` `compilerOptions.types` and `include`, `biome.json` `files.includes`, `.gitignore`.
- to `node`: delete `worker-configuration.d.ts`. To `cloudflare-workers`: run `<pm> run cf-typegen` after updating scripts and installing.

Installed providers that do not support the new runtime (for example logger `pino` on `cloudflare-workers`, db `drizzle-d1` on `node`, db `drizzle-sqlite`, `drizzle-postgres` and `prisma` on `cloudflare-workers`, cache `kv` or `redis`, queue `cloudflare-queues` or `bullmq`, storage `r2-binding` or `fs`, mail `smtp`) produce a `warning:` on stderr and a `warnings` array in `--json`. The warning suggests the provider's declared alternative for the target runtime (`kv` to `redis` and back, `cloudflare-queues` to `bullmq` and back, `r2-binding` to `fs`), or else the first provider that supports it (`fs` to `s3`, `smtp` to `resend`). Exit stays `0` and the provider is not removed. Swap it with `kivo add <capability> --provider <name>`. Switching to `node` also warns when `wrangler.jsonc` has bindings or vars (`kv_namespaces`, `d1_databases`, `vars`, ...), since `--force` deletes the file.

## update

```bash
npx @kivojs/cli@latest update --dry-run   # the plan, writes nothing
npx @kivojs/cli@latest update
```

Brings the project to the templates and package versions of the CLI you run, so run the latest one. It needs a clean git tree (exit `2` otherwise, `--allow-dirty` skips the check), so `git stash -u` undoes the whole update.

| File | Result |
| --- | --- |
| You did not edit it, the template changed | `update` |
| You edited it, the template did not change | `keep` |
| You edited it, the template changed in other lines | `merge`: both changes, in your file |
| You edited it, the template changed in the same lines | conflict, exit `3`: git markers in your file, everything else is applied |
| A starter file you deleted (`src/app.test.ts`, `biome.json`) | stays deleted |
| A managed file you deleted or renamed | drift, exit `4`, like in the other commands |
| New in this version | `create` |
| No longer generated | `delete`, or `keep` if you edited it (it is yours from then on) |

A conflict looks like one from `git merge`. Resolve it and run the typecheck:

```ts
<<<<<<< yours
    plugins: [bearer(), anonymous()],
=======
    rateLimit: { enabled: config.appEnv === 'production' },
    plugins: [bearer()],
>>>>>>> kivo 0.8.0
```

To merge, Kivo needs the file as it first wrote it. It downloads the older `@kivojs/cli` from npm to a temporary folder, renders the file again and checks it against the hash in the manifest. If npm is unreachable or no release matches, your file stays as it is, the diff is printed and the exit code is `3`. The next `kivo update` tries again.

In `package.json`, only what still has the value Kivo gave it changes: packages it pinned (a `^` or `~` stays) and starter scripts. A package you set to a newer version stays. One you set to an older version stays too, with a warning. Packages new in this version are added. Nothing is installed: run the printed install command.

A project from before the [guide for coding agents](create-kivo.md#guide-for-coding-agents) gets `AGENTS.md` and `CLAUDE.md`. If you already have one of them, yours stays as it is. When that is `CLAUDE.md`, a hint gives the line to add. To take Kivo's `AGENTS.md`, rename yours, run the update and copy your notes into the new file.

A new version can carry a newer `compatibility_date` in `wrangler.jsonc`. Read the diff before you deploy. The name of your Worker never changes.

`--json` lists every file, the text output only the ones that changed.

## add

```bash
kivo add config --provider zod
kivo add cors --provider hono
kivo add logger --provider console
kivo add logger --provider pino
kivo add rate-limit --provider memory
kivo add openapi --provider zod-openapi
```

Installs a capability through the plan/apply engine. Records `capabilities.<name> = { provider }` in the manifest and re-renders the managed `src/middleware.generated.ts`, which `src/app.ts` applies once (`applyMiddleware(new Hono<AppEnv>())`). Middleware runs in a fixed order: logger, cors, auth, rate-limit, then the websocket routes.

Providers can declare requirements: other capabilities and/or a validation setting. `kivo add` checks them first and exits `2` with a hint (`Run: kivo add <capability>`, adding `--provider <name>` when only one provider fits the runtime, or `Run: kivo set validation zod`).

| Capability | Providers | Runtimes | Notes |
| --- | --- | --- | --- |
| `cors` | `hono` | workers, node | `hono/cors` via the managed `src/shared/middleware/cors.middleware.ts`. Allows `*` by default, or the origins from config when `config` is installed. |
| `config` | `zod` | workers, node | Managed `src/config.ts`: a Zod env schema and a typed `getConfig(env)`. Needs `validation: zod`. |
| `logger` | `console`, `pino` | `console`: workers, node. `pino`: node only | Shared `Logger` port, JSON adapter and request-logging middleware. `console` runs on both runtimes. See below. |
| `db` | `drizzle-sqlite` | node only | Needs `config`. Drizzle ORM on `better-sqlite3`. Managed `src/shared/db/client.ts` (shared `db` handle created at module load from `DATABASE_URL`) and `drizzle.config.ts`. See below. |
| `db` | `drizzle-postgres` | node only | Needs `config`. Drizzle ORM on `postgres` (postgres.js). `DATABASE_URL` is a `postgres://` or `postgresql://` URL, required when `APP_ENV=production`. Generated resource tests run on PGlite (`@electric-sql/pglite`, no Docker). `drizzle.config.ts` uses the `postgresql` dialect; migrations via `drizzle-kit generate` then `migrate`. Adding it over `drizzle-sqlite` swaps through the plan. |
| `db` | `drizzle-d1` | workers only | Needs `config`. Drizzle ORM on Cloudflare D1. Managed `src/shared/db/client.ts` (`createDb(env)` builds the handle per request from the binding named by `D1_BINDING`, default `DB`) and `drizzle.config.ts`. See below. |
| `db` | `prisma` | node only | Needs `config`. Prisma 7 on SQLite through `@prisma/adapter-better-sqlite3`. Managed `prisma/schema.prisma`, `prisma.config.ts` and `src/shared/db/client.ts`. See below. |
| `auth` | `clerk`, `workos`, `better-auth` | workers, node | Requires `config` (`better-auth` also requires `db`). Sets `c.get('user')` (`AuthUser | null`) from a verified Clerk session token, a WorkOS access token (JWT) or a self-hosted better-auth session. See below. |
| `rate-limit` | `memory` | workers, node | Fixed window per client. Over the limit answers `429` with `Retry-After` (seconds). Workers key on `cf-connecting-ip`. Node keys on the socket address (`@hono/node-server/conninfo`), or the right-most `x-forwarded-for` entry when `TRUST_PROXY` is `true` (only behind a proxy you control). Requests without a key are not limited. |
| `cache` | `memory`, `kv`, `redis` | `memory`: workers, node. `kv`: workers only. `redis`: node only | `Cache` port (`get`, `set` with `ttlSeconds`, `delete`; JSON values). `memory` is a bounded in-process adapter. `kv` (needs `config`) stores in a Cloudflare KV namespace. See below. |
| `events` | `memory` | workers, node | Typed in-process event bus (`EventBus` port). Events and payloads are Zod schemas, `kivo g listener <event>` registers handlers. See below. |
| `queue` | `memory`, `cloudflare-queues`, `bullmq` | `memory`: workers, node. `cloudflare-queues`: workers only. `bullmq`: node only | Typed job queue (`Queue` port). Payloads are Zod schemas, `kivo g job <name>` registers consumers. `memory` is in-process, `cloudflare-queues` (needs `config`) runs on Cloudflare Queues, `bullmq` (needs `config`) runs jobs on Redis in a separate worker process. See below. |
| `scheduler` | `native` | workers, node | Cron tasks. Workers: Cron Triggers and the managed `scheduled` handler. Node: `croner` started on boot. `kivo g schedule <name> --cron "<expr>"` registers tasks. See below. |
| `resilience` | `native` | workers, node | Retry with backoff, `timeout` on `AbortSignal` and `circuitBreaker` as app-owned code. No config, no dependencies. See below. |
| `telemetry` | `otel` | workers, node | Requires `config`. OpenTelemetry request spans exported over OTLP/HTTP. Node starts the SDK before `serve()` and flushes on `SIGTERM`, Workers flush with `waitUntil`. See below. |
| `ai` | `anthropic`, `workers-ai` | workers, node (`workers-ai`: workers only) | Requires `config`. `LanguageModel` port (`generateText`, `generateObject` with a Zod schema, `streamText`), typed `AiError`, an SSE route helper and a fake model for tests, over the official Anthropic SDK or the Workers AI `AI` binding. Gains retries of `rate_limited` and `overloaded` when `resilience` is installed (either order). See below. |
| `websocket` | `hono`, `durable-objects` | workers, node (`durable-objects`: workers only) | Zod-validated typed frames, rooms through `getBroadcaster(env, socketName)`, `g websocket <name>` for routes. `hono` keeps rooms in memory per process or isolate, `durable-objects` shares them across isolates. See below. |
| `openapi` | `zod-openapi` | workers, node | Resource controllers become `OpenAPIHono` routes (`@hono/zod-openapi`). Serves `/openapi.json` and Swagger UI at `/docs`. Needs `validation: zod`. See below. |
| `mail` | `resend` | workers, node | Requires `config`. Shared `Mailer` port and a Resend adapter over `fetch`. See below. |
| `mail` | `smtp` | node | Requires `config`. Same `Mailer` port, `nodemailer` adapter reading `SMTP_URL`. See below. |
| `storage` | `s3` | workers, node | Requires `config`. `Storage` port (`put`, `get`, `delete`, `signedUrl`) over S3, R2, MinIO or any S3-compatible service with `aws4fetch`. See below. |
| `storage` | `r2-binding` | workers | Requires `config`. Same `Storage` port over a Cloudflare R2 binding, no access keys. `signedUrl` is unsupported. See below. |
| `storage` | `fs` | node | Requires `config`. Same `Storage` port over a local directory (`STORAGE_DIR`), safe against path traversal. `signedUrl` is unsupported. See below. |
| `http` | `fetch` | workers, node | Requires `config`. Typed `HttpClient` port over `fetch`: JSON in and out, optional Zod response schema, default timeout, typed `HttpError`. Works without `resilience`, and gains retries and a circuit breaker per client when it is installed (either order). See below. |
| `mcp` | `hono` | workers, node | Requires `config`. MCP server over stateless Streamable HTTP at `MCP_PATH`, `kivo g mcp-tool <name>` registers tools with a Zod input schema. See below. |
| `deploy` | `docker` | node only | `Dockerfile`, `.dockerignore` and a `compose.yaml` that runs the app with the database, Redis, queue worker and migrations it needs. See below. |

### deploy

`kivo add deploy --provider docker` (node only) writes what it takes to run the project in containers, on a VPS or any machine with Docker. It builds nothing and deploys nothing by itself. Three files at the project root:

- `Dockerfile`: installs from your lockfile with your package manager, builds, and starts `node dist/index.js` as the unprivileged `node` user, on `node:24-slim` with production dependencies only.
- `compose.yaml`: the app and every service it needs, on one machine.
- `.dockerignore`: keeps `.env`, databases and `node_modules` out of the image.

On the server, in a clone of the project:

```bash
docker compose up --build --detach    # also how you deploy a new version
docker compose logs --follow app
```

The files follow the installed capabilities. Adding one later updates them.

| Installed | In the `Dockerfile` | In `compose.yaml` |
| --- | --- | --- |
| nothing | `app` | `app` on `127.0.0.1:3000`, with a health check on `/health` |
| `db` `drizzle-sqlite`, `prisma` | a `migrate` target, `DATABASE_URL=file:/data/app.db`. `prisma generate` before the build | `migrate` runs before `app`, the `data` volume holds the database |
| `db` `drizzle-postgres` | a `migrate` target | `postgres` with a volume, `migrate` runs before `app` |
| `storage` `fs` | `STORAGE_DIR=/data/storage` | the `data` volume holds the files |
| `cache` `redis` | | `redis` |
| `queue` `bullmq` | `build:worker` | `worker` (the same image, `node dist/worker.js`), `redis` with a volume and `noeviction` |

**Settings.** `compose.yaml` reads `.env` from its folder on the server. Put there what production requires, such as `BETTER_AUTH_SECRET` or `POSTGRES_PASSWORD`. The app stops at boot and names the missing variables. `compose.yaml` itself sets the addresses of its own services (`DATABASE_URL`, `REDIS_URL`, `STORAGE_DIR`), so `.env` does not change those. `PORT` in `.env` is the port on the server.

**Migrations.** The `migrate` service runs `drizzle-kit migrate` or `prisma migrate deploy` with the migrations in the image, then exits. The app starts only if it succeeded, so commit the migrations (`db:generate` for Drizzle, `prisma migrate dev` for Prisma) before you build. Without Compose, build and run that target first:

```bash
docker build --target migrate --tag my-api-migrate . && docker build --tag my-api .
docker run --rm --volume my-api-data:/data my-api-migrate
docker run --init --detach --publish 127.0.0.1:3000:3000 --volume my-api-data:/data --env-file .env my-api
```

**Data.** Replacing a container deletes everything in it that is not on a volume. With `docker run`, pass `--volume` as above, or SQLite and `fs` storage are lost with the next version. `docker compose down --volumes` deletes the volumes too. Kivo sets up no backups.

**HTTPS.** The app listens only on the server's own `127.0.0.1`. Put a reverse proxy with HTTPS (Caddy, nginx) in front and set `TRUST_PROXY=true` in `.env` when `rate-limit` or `better-auth` is installed. To open the port to the network without a proxy, remove `127.0.0.1:` from `ports`.

**A managed database or Redis.** Remove the service, its volume and its `depends_on` entries from `compose.yaml`, remove the variable from `environment` and set it in `.env`.

**A new version.** Compose stops the old container and then starts the new one, so the app is away for a moment and requests in progress are cut. The worker finishes its running jobs first, for up to 10 seconds.

**More than one container.** Run one `app`. The scheduler would run every task once per container, and `memory` providers and WebSocket rooms live inside one process.

Your edits are safe. These files get tuned for one server and no code imports them, so other commands treat them more loosely than the rest of what Kivo manages:

- When a command would change one you edited, it leaves it, does the rest and prints a warning. `kivo add deploy --provider docker --dry-run` shows the difference.
- When you deleted one, such as `compose.yaml` on a platform that only needs the `Dockerfile`, it stays deleted. `kivo add deploy --provider docker` writes it again.
- `kivo update` merges new templates into them, as with any other file.

Notes:

- The package manager is recorded in the manifest (`capabilities.deploy.options.packageManager`). After moving to another one, run `kivo add deploy --provider docker` again. Yarn 2 and later needs the `packageManager` field in `package.json`, which tells the image which Yarn to use.
- The project needs its own lockfile, so a package inside a workspace needs changes to the `Dockerfile`.
- An existing `Dockerfile` or `compose.yaml` that Kivo did not write is a conflict (exit `3`). Rename it first. If you keep a `docker-compose.yml` for development, Docker prefers `compose.yaml`: pass `--file docker-compose.yml` to use yours.
- `kivo set runtime cloudflare-workers` keeps the files and warns that nothing uses them. Workers projects deploy with their `deploy` script (`wrangler deploy`).

### mcp

`kivo add mcp --provider hono` (both runtimes, needs `config`) makes the app an MCP server over stateless Streamable HTTP. It adds `@modelcontextprotocol/sdk` (pinned), using its Web Standard transport, so the same code serves Node and Workers with no extra adapter. Managed files:

- `src/shared/ports/mcp.port.ts`: `McpToolDefinition` (`description`, `input` Zod object, `handler`), `McpToolMap` and `McpToolError`.
- `src/shared/mcp/server.ts`: `handleMcpRequest(request, tools, info)` builds a fresh `McpServer` and transport per request (stateless, JSON responses, no session id) and registers every tool with its Zod `input` as the MCP input schema. Invalid input is rejected by the SDK before the handler runs.
- `src/shared/mcp/server.test.ts`: client round trips against the server (list, call, tool errors, no session).
- `src/shared/middleware/mcp.middleware.ts`: answers requests whose path is `MCP_PATH` and passes everything else on. A browser request from another site gets `403`, see [Origin check](#origin-check). It is registered last in `src/middleware.generated.ts`.
- `src/mcp.generated.ts`: the `mcpTools` registry, regenerated from the manifest by `kivo g mcp-tool`.

| Env | Config key | Meaning |
|---|---|---|
| `MCP_PATH` | `mcpPath` | Endpoint path, default `/mcp`. Must start with `/` and not end with it. |
| `MCP_SERVER_NAME` | `mcpServerName` | Server name sent on `initialize`, default `mcp-server`. |
| `MCP_SERVER_VERSION` | `mcpServerVersion` | Server version, default `0.1.0`. |

Example, a tool over a use case (the `orders` module and its use case stand for your own). `kivo g mcp-tool lookup-order` generates `src/mcp/lookup-order.tool.ts`. Replace its handler with a call into the use case:

```ts
import { z } from 'zod'
import { makeOrdersAdapter } from '../modules/orders/adapters/orders.adapter'
import { createLookupOrder } from '../modules/orders/application/lookup-order.use-case'
import { type McpToolDefinition, McpToolError } from '../shared/ports/mcp.port'

export const lookupOrderInputSchema = z.object({ id: z.string().min(1) })

export type LookupOrderInput = z.infer<typeof lookupOrderInputSchema>

const lookupOrder = createLookupOrder({ orders: makeOrdersAdapter() })

export const lookupOrderTool = {
  description: 'Look an order up by id',
  input: lookupOrderInputSchema,
  async handler(input: LookupOrderInput) {
    const order = await lookupOrder.execute(input.id)
    if (!order) throw new McpToolError(`order ${input.id} not found`)
    return order
  },
} satisfies McpToolDefinition<typeof lookupOrderInputSchema>
```

Any MCP client can then call it. With the official SDK (the bearer is only needed when `auth` is installed):

```ts
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const client = new Client({ name: 'my-agent', version: '1.0.0' })
await client.connect(
  new StreamableHTTPClientTransport(new URL('http://localhost:3000/mcp'), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  }),
)
const result = await client.callTool({ name: 'lookup-order', arguments: { id: 'o1' } })
```

With `auth` installed (any provider, either order) the endpoint is guarded and tools get the user:

- `src/shared/middleware/mcp.middleware.ts` answers `401` `{ "error": "Unauthorized" }` without a valid bearer, the same check as `--protected` routes, and passes the resolved `AuthUser` on. `auth` runs before `mcp` in `src/middleware.generated.ts`.
- `McpToolDefinition.handler(input, { user })` receives `McpContext = { user: AuthUser }`. A handler that ignores the context keeps compiling, the generated tool keeps `handler(input)`. `handleMcpRequest(request, tools, info, context)` takes the context as its fourth argument.
- `kivo add auth` rewrites `mcp.port.ts`, `server.ts`, `server.test.ts` and `mcp.middleware.ts`, and tool tests call the managed `src/shared/mcp/testing.ts` helper `mcpTestFetch(tools)`, which supplies a test context, so tool tests generated before `auth` keep passing unedited. An edited managed file conflicts (exit `3`) and nothing is written.
- With `openapi` installed the MCP path never appears in `/openapi.json`. The endpoint is a middleware, not a registered route, so the document only lists resources.

Notes:

- Without `auth` the endpoint is unauthenticated, so run `kivo add auth` or protect the path before exposing sensitive tools.
- <a id="origin-check"></a>Origin check (`src/shared/middleware/origin.middleware.ts`, on `/mcp` always and on `/ws/*` once `auth` is installed): the MCP specification requires it against DNS rebinding, and it keeps another site from opening a socket with a visitor's cookie. A request without an `Origin` header passes, which covers SDK, CLI and server clients. A browser passes when its origin is listed in `CORS_ORIGINS` (`*` does not count) or is the host serving the request. Outside production that host must also be `localhost`, `127.0.0.1` or `[::1]`. Anything else gets `403`.
- Stateless means no server-initiated messages, no sessions and no resumability. Any method other than `POST` answers `405` with `Allow: POST`, so clients do not wait on a stream.
- Resources, prompts, stdio and OAuth are out of scope.

### mail

`kivo add mail --provider resend` (needs `config`, both runtimes, no extra package) generates `src/shared/ports/mail.port.ts` (`Mailer`: `send({ to, subject, html?, text?, from?, replyTo? }) => Promise<{ id }>`, plus `MailError`) `src/shared/adapters/resend-mail.adapter.ts` and its test `src/shared/adapters/resend-mail.adapter.test.ts`. `config` gains `RESEND_API_KEY` and `MAIL_FROM` (both required with `APP_ENV=production`) (`resendApiKey`, `mailFrom`).

- `src/shared/mail/client.ts`: `getMailer(env)` is the entry point for app code, one mailer per env object (`getMailer()` on node reads `process.env`, on workers pass the request `env`). It is rendered by every mail provider at the same path, so swapping providers keeps your imports compiling. Import it, not the adapter. `createMailer(env)` in the adapter builds the mailer from config and stays importable for tests. `MAIL_FROM` is the default sender, a message may override it with `from`. Without both keys (development, test) it still builds, and `send` throws `MailError` `not_configured`. In production the config refine fails at boot.
- `to`, `replyTo` and `from` must be single mailboxes (`addr` or `Name <addr>`, for resend and smtp alike), `to` and `replyTo` also as a non-empty list. A comma, semicolon, quote or CR/LF in a display name or address is `MailError` `invalid_message` before any request, and a `MAIL_FROM` that is not a single mailbox makes `createMailer` throw `invalid_config`. A message needs `html` or `text`, else `MailError` `invalid_message` before any request.
- Calls `POST https://api.resend.com/emails` with plain `fetch`. Resend errors surface as `MailError` with `code` (Resend's error `name`, e.g. `validation_error`), `message` and HTTP `status`. Network failures are `network_error`, a response without `id` is `invalid_response`.
- Tests stub `fetch` through the adapter: `createMailer(env, { fetch })`, or replace `globalThis.fetch`.
- `kivo add mail --provider smtp` (node only, needs `config`) swaps in `src/shared/adapters/smtp-mail.adapter.ts` over `nodemailer`. Same `Mailer` port and `MailError`; `config` gets `SMTP_URL` (e.g. `smtp://user:pass@host:587`, `smtps://` for TLS) and `MAIL_FROM` instead of the Resend keys (`smtpUrl`, `mailFrom`), both required with `APP_ENV=production`. `send` resolves `{ id }` with the SMTP message id. Failures are `MailError` with nodemailer's `code` (e.g. `ESOCKET`, `EAUTH`) and the SMTP `status` when there is one. Swapping resend and smtp goes through the plan (adapter and config keys are replaced, `getMailer` keeps working). `set runtime cloudflare-workers` warns and suggests `kivo add mail --provider resend`.
- Tests inject a transport: `createMailer(env, { transport })`, or point `SMTP_URL` at a local SMTP sink.

### openapi

`kivo add openapi --provider zod-openapi` prints `install: <pm> add @hono/zod-openapi@<version> @hono/swagger-ui@<version> zod@<version>` (pinned) until they are in `package.json`. It exits `2` when any resource uses `validation: none` (`Run: kivo remove module <name>`), and `kivo g resource --validation none` is rejected while it is installed.

- Resource controllers and modules (`kivo g resource`, with or without `--crud`) re-render through the plan as `OpenAPIHono` + `createRoute` routes with the same paths, statuses and Zod schemas. `400` (invalid request) and `404` (not found) responses are documented. A hand-edited controller or module is a conflict (exit `3`), `--force` overwrites after confirmation. Resources generated later use the same form. Non-resource modules and controllers are unchanged.
- `src/modules.generated.ts` becomes an `OpenAPIHono` that also mounts `.doc('/openapi.json', openApiDocument)` and `.get('/docs', docsHandler)`, so `src/app.ts` needs no change.
- `src/openapi.generated.ts` (managed): `openApiDocument` takes `info.title` and `info.version` from `package.json` `name` and `version`, `docsHandler` is `swaggerUI({ url: '/openapi.json' })`.
- Protected resources (`--protected`) declare `security: [{ bearer: [] }]` on every operation, document a `401` response and register an HTTP `bearer` security scheme in `components.securitySchemes`. Unprotected resources have neither. Same for every auth provider.
- `hc<AppType>` still infers every route. Requests are validated by the same Zod schemas (invalid input answers `400`).
- Requires `validation: zod` (exit `2` with `Run: kivo set validation zod`), and `kivo set validation none` is refused while it is installed.

### storage

`kivo add storage --provider s3` (needs `config`, both runtimes) generates, all managed:

- `src/shared/ports/storage.port.ts`: `Storage` with `put(key, body, { contentType?, contentLength? })`, `get(key)` (a `{ body, contentType?, size? }` with a `ReadableStream` body, or `null` when missing), `delete(key)` (idempotent) and `signedUrl(key, { method?: 'GET' | 'PUT', expiresInSeconds? })` (default `GET`, 3600 seconds, 1 to 604800). Bodies are web standards: `ReadableStream<Uint8Array>` or `ArrayBuffer` in, `ReadableStream<Uint8Array>` out. The same file exports `storageKeySchema`, so other providers validate keys alike.
- `src/shared/adapters/s3-storage.adapter.ts`: `createStorage(env)` reads `getConfig(env)` and throws a clear error when the bucket or keys are unset. `createS3Storage({ endpoint?, region, bucket, accessKeyId, secretAccessKey, fetch?, now? })` is the pure factory (inject `fetch` and a clock in tests). Requests are SigV4-signed with `aws4fetch` (pinned, install it with your package manager) and sent with `fetch`. App code reaches it through `getStorage(env)` from `src/shared/storage/client.ts` (workers: the bindings or `resolve(env)`; node: `getStorage()` reads `process.env`), one storage per env object. Every storage provider (s3, r2-binding, fs) renders that client at the same path, so swapping providers keeps imports compiling. Import the client, not the adapter. `createStorage(env)` stays importable for tests.
- `src/shared/adapters/s3-storage.adapter.test.ts`: offline tests against an in-memory fake S3 stubbed through `fetch`, with a pinned clock.

Behavior:

- Keys are passed through and percent-encoded per path segment. A key is rejected (`Invalid storage key`, before any request) when empty, over 1024 bytes, containing control characters or backslashes, starting or ending with `/`, or with an empty, `.` or `..` segment.
- With `S3_ENDPOINT` the bucket goes in the path (`<endpoint>/<bucket>/<key>`, path-style: R2, MinIO). Without it the adapter uses `https://<bucket>.s3.<region>.amazonaws.com/<key>`.
- `put(key, stream, { contentLength })` streams the body without buffering (`Content-Length` set, `x-amz-content-sha256: UNSIGNED-PAYLOAD`, so `aws4fetch` does not hash it). A stream without `contentLength` is buffered and throws `Storage put "<key>" body exceeds <n> bytes` beyond `maxBufferBytes` (option of `createS3Storage`, default 10 MiB). `ArrayBuffer` bodies are sent as is. Large client uploads can also go straight to the bucket with `signedUrl(key, { method: 'PUT' })`.
- `get` answers `null` on `404`, any other failure throws `Storage <action> "<key>" failed with status <n>` without echoing the response body. No retries.
- `config` gains `S3_ENDPOINT` (URL, optional), `S3_REGION` (default `us-east-1`, use `auto` for R2), `S3_BUCKET`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` (`s3Endpoint`, `s3Region`, `s3Bucket`, `s3AccessKeyId`, `s3SecretAccessKey`). Bucket and both keys are required with `APP_ENV=production`. On Workers store the secret with `wrangler secret put S3_SECRET_ACCESS_KEY`.
- Browser uploads through a presigned `PUT` need a CORS rule on the bucket.

#### storage --provider r2-binding

`kivo add storage --provider r2-binding` (workers only, needs `config`) reuses the same `Storage` port and swaps the adapter (`kivo add storage --provider s3` swaps back). `kivo set runtime node` warns that the provider does not support node and suggests `kivo add storage --provider fs`.

- `src/shared/adapters/r2-storage.adapter.ts`: `createStorage(env)` reads the binding named by `config` from `env` and throws `R2 binding "<name>" not found` when it is missing. `createR2Storage(bucket, { maxBufferBytes? })` is the pure factory over an `R2Bucket`. Keys are validated like the s3 adapter.
- `src/shared/adapters/r2-storage.adapter.test.ts`: tests against a local R2 through `miniflare` (dev dependency, pinned, install it with your package manager).
- `config` gains `R2_BINDING` (default `BUCKET`, `r2Binding`). No access keys and nothing required in production. Declare the binding in `wrangler.jsonc`: `"r2_buckets": [{ "binding": "BUCKET", "bucket_name": "<bucket_name>" }]` (create it with `wrangler r2 bucket create <bucket_name>`), and set `R2_BINDING` under `vars` for another binding name.
- `put(key, stream, { contentLength })` streams through `FixedLengthStream` (R2 needs a known length). A stream without `contentLength` is buffered up to `maxBufferBytes` (default 10 MiB) and throws `Storage put "<key>" body exceeds <n> bytes` beyond that.
- `signedUrl` always rejects with `SignedUrlUnsupportedError` (exported by the adapter): R2 bindings cannot presign URLs. Invalid keys and options are still rejected first. Route uploads and downloads through your API with `put` and `get`, or use `--provider s3` with R2 access keys for presigned URLs.

#### storage --provider fs

`kivo add storage --provider fs` (node only, needs `config`, no dependencies) reuses the same `Storage` port and swaps the adapter (`kivo add storage --provider s3` swaps back). `kivo set runtime cloudflare-workers` warns that the provider does not support workers and suggests `kivo add storage --provider s3`.

- `src/shared/adapters/fs-storage.adapter.ts`: `createStorage(env)` reads `storageDir` from `config` (one shared instance per env object, `createStorage()` reads `process.env`). `createFsStorage(rootDir)` is the pure factory. Objects are stored as files under `<rootDir>/objects/<key>` and their content type under `<rootDir>/meta/<key>.json`.
- `src/shared/adapters/fs-storage.adapter.test.ts`: tests against a temporary directory.
- `config` gains `STORAGE_DIR` (`storageDir`, default `./.storage` in development). Required with `APP_ENV=production`. Point it at a persistent volume and ignore it in git.
- Path traversal is impossible: keys go through the shared `storageKeySchema` (no `..`, `.` or empty segments, no leading `/`, backslashes or control characters) and the resolved path must stay under the root, otherwise `Invalid storage key` is thrown before any file access. Symbolic links that resolve outside the root are rejected (`escapes the storage root`).
- `put` streams bodies to `<rootDir>/tmp` and renames into place (object and metadata), so readers never see a partial object. `get` answers `null` for a missing key or a key that is a prefix of other keys, and opens the file only when the body is read, so an unread body (a `HEAD` request) holds nothing. `delete` is idempotent.
- `signedUrl` always rejects with `SignedUrlUnsupportedError` (exported by the adapter). Invalid keys and options are still rejected first. Route uploads and downloads through your API with `put` and `get`, or use `--provider s3` for presigned URLs.

### events

`kivo add events --provider memory` (both runtimes, adds `zod` if missing, no config fields) generates, all managed:

- `src/shared/ports/event-bus.port.ts`: `EventBus<E>` with `publish(event, payload) => Promise<void>` and `subscribe(event, listener) => unsubscribe`. Event names and payload types come from a map of Zod schemas.
- `src/shared/adapters/memory-event-bus.adapter.ts`: `createMemoryEventBus(events, { logger? })`.
- `src/shared/adapters/memory-event-bus.adapter.test.ts`: publish/subscribe, invalid payload and listener isolation.
- `src/events.generated.ts`: the `events` map and `registerListeners(bus)`, rendered from the manifest `listeners`.
- `src/shared/events/client.ts`: `getEventBus(env)` returns one shared bus per process with every listener registered. Call it from a module's `resolve(env)`.

Behavior:

- `publish` parses the payload with the event schema first. An invalid payload rejects (the Zod error) and no listener runs. An unknown event name rejects with `unknown event`. Listeners receive the parsed payload.
- Listeners run concurrently and `publish` resolves when all settled. A listener that throws or rejects is logged (`logger.error('event listener failed', { event, error })`, `console.error` by default) and does not affect the caller or the other listeners.
- The bus lives in one process. On Workers every isolate has its own bus and it is lost on recycle, so events are not delivered across isolates. Do not rely on it for durable work, use a queue.
- Events exist once a listener is generated with `kivo g listener <event>`. Swap the transport by implementing `EventBus` and returning it from `getEventBus`.

### queue

`kivo add queue --provider memory` (both runtimes, adds `zod` if missing, no config fields) generates, all managed:

- `src/shared/ports/queue.port.ts`: `JobDefinition` (`schema` plus `handler(payload, ctx)`), `JobContext` (`env`, `attempt`, `enqueue`), `JobScope` (the same without `attempt`), `JobMap` and `Queue<J>` with `enqueue(job, payload) => Promise<void>`. Job names and payload types come from the map of definitions.
- `src/shared/queue/dispatch.ts`: `assertJobPayload` and `dispatchJob(jobs, job, payload, ctx)`. Providers share it: `enqueue` validates with `assertJobPayload`, the consumer calls `dispatchJob`, which looks the job up by name, parses the payload again and runs the handler.
- `src/shared/adapters/memory-queue.adapter.ts`: `createMemoryQueue(jobs, { env?, logger?, maxAttempts?, retryDelayMs?, waitUntil? })`, which also exposes `idle()` to await pending work (tests).
- `src/shared/adapters/memory-queue.adapter.test.ts`: enqueue, validation, retry and give-up.
- `src/jobs.generated.ts`: the `jobs` map, rendered from the manifest `jobs`.
- `src/shared/queue/client.ts`: `getQueue(env)` returns one queue per `env` (`process.env` by default on Node) with every job registered. On Workers pass `c.env`, it is what jobs receive as `ctx.env`.

Behavior:

- `enqueue` parses the payload with the job schema first. An invalid payload or an unknown job rejects (the Zod error, or `unknown job`) and nothing is queued. The payload is cloned (`structuredClone`), so later mutation by the caller has no effect, and parsed again when consumed.
- `enqueue` resolves once queued. The handler runs afterwards, never inside `enqueue`.
- A failing handler is logged (`logger.error('job attempt failed', { job, attempt, maxAttempts, error })`, `console.error` by default) and retried. Defaults: `maxAttempts: 3` (total runs, including the first) and `retryDelayMs: 0` (retry right away, no backoff). After the last attempt it logs `job failed` and the job is dropped: no dead-letter store. A failing job never affects the caller or other jobs.
- The queue lives in one process. Jobs are lost on restart, and on Workers every isolate has its own queue and work may stop when the isolate is recycled. Use it for development and tests, not durable work.
- Consumers for other transports plug in through the same contract: validate with the job schema on enqueue, dispatch by job name with `dispatchJob` when consuming, and keep the same retry and failure logging defaults. Swap by implementing `Queue` and returning it from `getQueue`.
- Handlers receive `ctx: { env, attempt, enqueue }` as their second argument, the same with every provider:
  - `env`: the Worker bindings, or `process.env` on Node. Pass it to the generated clients, such as `createDb(ctx.env)` with `drizzle-d1`, `getLanguageModel(ctx.env)` or `getConfig(ctx.env)`.
  - `attempt`: `1` on the first run, `2` on the first retry. The limit belongs to the provider (`maxAttempts`, `max_retries` in `wrangler.jsonc`, `defaultJobOptions`).
  - `enqueue(job, payload)`: enqueues another job. Job files never import the queue client, so there is no import cycle.
- On Workers, jobs run fire-and-forget after the response and may be cut off when the isolate ends. `createMemoryQueue` accepts `waitUntil` (for example `ctx.waitUntil.bind(ctx)` from the `ExecutionContext`) to keep them alive. `getQueue(env)` returns the `Queue` port only, `idle()` exists on `createMemoryQueue` for tests.

### queue (cloudflare-queues)

`kivo add queue --provider cloudflare-queues` (workers only, needs `config`, `node` is rejected and `set runtime node` suggests `bullmq`). Swaps with `memory` through the plan. It reuses the `Queue` port, `dispatchJob`, job files and `src/jobs.generated.ts` unchanged, so existing jobs keep working. Adds:

- `src/shared/adapters/cloudflare-queue.adapter.ts` (+ `.test.ts`): `createCloudflareQueue(jobs, producer)` validates with `assertJobPayload` and sends `{ job, payload }`. `createQueueConsumer(jobs, { logger?, retryDelaySeconds? })` returns `consume(batch, { env, enqueue })`, which dispatches each message by job name with `dispatchJob`, then `ack()`s it, or `retry({ delaySeconds })`s it on failure (logged as `job failed`). `ctx.attempt` is the `attempts` of the message. A bad message never fails the rest of the batch.
- `src/shared/queue/client.ts`: `getQueue(env)` reads the producer binding named by `QUEUE_BINDING` (default `QUEUE`) and exports `queueHandler`, wired into the managed `src/handlers.generated.ts` as `queue`.
- `QUEUE_BINDING` is added to `src/config.ts` as `queueBinding`.
- The memory adapter stays rendered because generated job tests use it directly. `getQueue(env)` throws when the producer binding is missing.

`wrangler.jsonc` (printed as a hint, not edited):

```jsonc
"queues": {
  "producers": [{ "binding": "QUEUE", "queue": "jobs" }],
  "consumers": [{ "queue": "jobs", "max_retries": 3, "dead_letter_queue": "jobs-dlq" }]
}
```

Create the queues with `wrangler queues create jobs` and `wrangler queues create jobs-dlq`.

- All jobs share one queue. Messages are `{ job, payload }`, JSON only.
- Retries: a failed message is retried with exponential backoff (`2^attempts` seconds, capped at 600) until Cloudflare `max_retries` (default 3) is spent. Then it goes to `dead_letter_queue`, or is dropped when none is set. An unknown job retries too, so a deploy that lags behind a producer does not lose it. A payload that fails the job schema or a message that is not a job envelope is logged and acked, never retried.
- Delivery is at least once. Make jobs idempotent.
- Test locally with `wrangler dev` (local queues): a job enqueued from a route is consumed by the same worker.

### queue (bullmq)

`kivo add queue --provider bullmq` (node only, needs `config`, adds `bullmq`, `ioredis` and `zod` if missing) keeps the same `Queue` port, `dispatchJob`, `jobs.generated.ts` and job files, so `g job` and existing jobs keep working after a swap from `memory` (through the plan, and back). It generates, all managed, on top of the shared port, dispatch, registry and memory adapter:

- `src/shared/adapters/bullmq-queue.adapter.ts` (+ `.test.ts`): `createBullmqQueue(jobs, producer)` validates with `assertJobPayload` and adds the job to the BullMQ queue, `createJobProcessor(jobs, { env, enqueue })` consumes by job name with `dispatchJob`, `logJobFailure`, and `defaultJobOptions`.
- `src/shared/queue/client.ts`: `getQueue(env = process.env)` returns one producer per env. Producer connections fail fast (`enableOfflineQueue: false`): `enqueue` rejects while Redis is down. Generated job tests use `createMemoryQueue`, so they need no Redis.
- `src/shared/queue/worker.ts`: `startWorker(env, { logger?, concurrency? })` (default `concurrency: 1`) returns `{ close() }`.
- `src/worker.ts`: the worker entry, a separate process from the app. Handles `SIGTERM` and `SIGINT` by finishing active jobs, closing the connections and exiting `0`. A second signal, or 10s without closing, forces exit `1`.

Behavior:

- Config key `redisUrl` from `REDIS_URL` (default `redis://localhost:6379` outside production), required with `APP_ENV=production`. It shares the key with `cache --provider redis`: with both installed `config.ts` has one `REDIS_URL` entry and one production check, in either install order.
- Config key `queueName` from `QUEUE_NAME` (default `jobs` outside production, no `:`), required with `APP_ENV=production`. Apps, or staging and production, that share a Redis need different names. With the same one each worker takes the other's jobs.
- Redis must run with `maxmemory-policy noeviction`. Jobs enqueued while the worker is down wait in Redis. With Redis unreachable at boot the worker keeps retrying and logs connection errors in a loop until it is back.
- Defaults (`defaultJobOptions` in the adapter): 3 attempts, exponential backoff starting at 1s, last 100 completed and last 1000 failed jobs kept. Every failed attempt is logged (`job attempt failed`, then `job failed` after the last, with `{ job, attempt, maxAttempts, error }`). An exhausted job stays in the failed set, there is no separate dead-letter queue. An invalid payload or unknown job fails the same way when consumed.
- The payload is stored as JSON, so values such as `Date` arrive as strings and are parsed again by the job schema.
- Package scripts are not edited, `add` prints the hint: `"worker": "tsx watch src/worker.ts"`, `"build:worker": "esbuild src/worker.ts --bundle --platform=node --format=esm --packages=external --outfile=dist/worker.js"`, `"start:worker": "node dist/worker.js"`.
- `set runtime cloudflare-workers` on a bullmq project points at `kivo add queue --provider cloudflare-queues`.
- The repo CI runs a `redis` service container and the integration test (`tests/integration/queue-bullmq.test.ts`) enqueues from the app, consumes (with a retry) in the worker process and checks the `SIGTERM` exit against `REDIS_URL` (default `redis://localhost:6379`). It skips with a message when Redis is unreachable locally and fails in CI.

### scheduler

`kivo add scheduler --provider native` (both runtimes, adds `croner`, no config fields) generates, all managed:

- `src/shared/ports/scheduler.port.ts`: `ScheduledTask` (`name`, `cron`, `run(env)`) and `Scheduler` with `dispatch(cron, env)`.
- `src/shared/adapters/native-scheduler.adapter.ts`: `createNativeScheduler(tasks, { logger? })`.
- `src/shared/adapters/native-scheduler.adapter.test.ts`: dispatch by cron, failure isolation and registry sanity on a pinned clock.
- `src/schedules.generated.ts`: the `schedules` registry, rendered from the manifest `schedules`.
- `src/shared/scheduler/client.ts`: `getScheduler(env)`. Workers also export `scheduledHandler`, wired into the managed `src/handlers.generated.ts` as `scheduled`. Node exports `startScheduler(env?)`, which returns a stop function.

Behavior:

- `dispatch(cron, env)` runs every task registered with that exact cron string, concurrently. A task that throws or rejects is logged (`logger.error('scheduled task failed', { task, error })`) and does not stop the others. After all settled, `dispatch` rejects with an `AggregateError` so Workers records the invocation as failed.
- Workers: the `scheduled` handler dispatches by `controller.cron`. Add every cron to `wrangler.jsonc` (`"triggers": { "crons": ["0 * * * *"] }`, printed as a hint by `kivo add scheduler` and `kivo g schedule`). Test locally with `wrangler dev --test-scheduled` and `curl "http://localhost:8787/cdn-cgi/handler/scheduled?cron=0+*+*+*+*"`.
- Node: `kivo add scheduler` rewires `src/index.ts` to import `startScheduler` and call it after `serve()`, but only when the file still equals the generated starter (raw or formatter-normalized). The file is then tracked like the Workers entry, and rerunning or `set runtime` is idempotent. If you edited it, it is left untouched and a warning tells you to add the import and the `startScheduler()` call yourself. `startScheduler` starts one `croner` job per distinct cron with overlap protection, in UTC (`timezone: 'UTC'`) like Cron Triggers. Cron expressions may have a seconds field on Node.
- Cron syntax differences: Node uses `croner`, which accepts more than Cloudflare Cron Triggers: a seconds field, `@daily` style nicknames, and the `L` (last day), `W` (nearest weekday) and `#` (nth weekday) modifiers. Cloudflare supports exactly five fields and its own set of those modifiers, so keep crons portable if you may switch runtime. `g schedule` only rejects what `croner` rejects, plus anything other than five fields on Workers. Name aliases (`MON`, `JAN`) work on both but check the modifiers against the Cloudflare cron docs.
- Multi-replica caveat: on Node every replica runs every task, so scaled-out deployments run each task once per replica. Run a single instance for scheduled work or guard tasks with a lock. On Workers a Cron Trigger can fire more than once for the same time, so make tasks idempotent.

### resilience

`kivo add resilience --provider native` (both runtimes, no dependencies, no config fields) generates, all managed, under `src/shared/resilience/`. Import from `./shared/resilience`:

- `retry(fn, options)`: `fn(attempt)` is retried with exponential backoff and full jitter. Options: `maxAttempts` (3), `baseDelayMs` (100), `maxDelayMs` (10000), `factor` (2), `deadlineMs` (total budget for the waits, checked before each one: the last error is thrown instead of sleeping past it. It does not bound an attempt, compose `timeout` for that), `shouldRetry(error, attempt)` (default: retry everything except `CircuitOpenError`), `signal`, and the injectable `now`, `random` and `sleep`. An error that carries `retryAfterMs` (milliseconds) or `retryAfter` (seconds or an HTTP date, as in the `Retry-After` header) makes the next wait at least that long. If it exceeds `maxDelayMs` the error is thrown instead of waiting.
- `timeout(fn, ms, { signal? })`: `fn(signal)` gets an `AbortSignal` that aborts with a `TimeoutError` after `ms` (or when the parent `signal` aborts), so pass it to `fetch` to cancel the underlying call. The returned promise rejects with the abort reason even if `fn` ignores the signal.
- `circuitBreaker({ failureThreshold, coolDownMs, isFailure, now })`: `execute(fn)`, `state()` (`closed`, `open`, `half-open`) and `reset()`. Consecutive failures open it. While open, calls reject with `CircuitOpenError` (`retryAfterMs` is the remaining cool-down) without running `fn`. After the cool-down one probe runs (`half-open`): success closes, failure reopens. `isFailure` decides which errors count (default all). An error `isFailure` rejects counts as a success, so during a half-open probe it closes the circuit. A probe that hangs longer than `coolDownMs` is superseded by a new probe.
- `TimeoutError` and `CircuitOpenError` in `errors.ts`.
- `resilience.test.ts`: deterministic tests on a fake clock and a pinned random source.

Compose them yourself, for example `retry(() => breaker.execute(() => timeout((signal) => fetch(url, { signal }), 2000)))`.

Breaker state lives in the process (Node) or the isolate (Workers). It is not shared across replicas or isolates and resets on restart or recycle, so create one breaker per dependency at module scope.
### http

`kivo add http --provider fetch` (needs `config`, both runtimes, depends on `zod`) generates, all managed:

- `src/shared/ports/http.port.ts`: `HttpClient` with `get(url, options?)`, `post(url, body?, options?)`, `put`, `patch` and `delete(url, options?)`. Options are `{ headers?, query?, timeoutMs?, signal?, schema? }`. Bodies are sent as JSON. The result is the parsed JSON body, typed by `schema` (a Zod schema) when given, `unknown` otherwise, and `undefined` for an empty body (`204`). The same file exports `HttpError` and the `redactHeaders` and `redactUrl` helpers.
- `src/shared/adapters/fetch-http.adapter.ts`: `createFetchHttpClient({ baseUrl?, timeoutMs?, headers?, fetch? })` is the pure factory (inject `fetch` in tests). `createHttpClient(env)` reads `getConfig(env)` for the base URL and default timeout.
- `src/shared/http/client.ts`: `getHttpClient(env)`, one client per env object (and per name, see `kivo g http-client`). Import the client, not the adapter, so swapping providers keeps imports compiling. On node `getHttpClient()` reads `process.env`.
- `src/shared/adapters/fetch-http.adapter.test.ts`: offline tests with a stubbed `fetch`.
- `config` gains `HTTP_BASE_URL` (`httpBaseUrl`, optional URL prefix for relative paths, absolute URLs are sent as given, and one on another origin does not get the client's default headers, so a named client's token never leaves its own host) and `HTTP_TIMEOUT_MS` (`httpTimeoutMs`, default `10000`). Neither is required in production.

Behavior:

- Every request has a timeout (`HTTP_TIMEOUT_MS`, default 10 seconds, covers the response body too). Override it per call with `{ timeoutMs }`. A caller `signal` also cancels the request.
- Failures throw `HttpError` with `code`, `method`, `url` and `status` (when a response arrived):
  - `timeout`: no complete response within the limit.
  - `network`: `fetch` rejected (DNS, connection reset).
  - `http_status`: any non-2xx response. The body is discarded. `retryAfter` holds the `Retry-After` header when present.
  - `invalid_body`: the response is not JSON, does not match `schema`, or the request body is not JSON serializable.
- A caller `signal` that aborts rejects with `signal.reason`, not an `HttpError`. An invalid URL throws a `TypeError` before any request.
- An empty body (`204`) resolves to `undefined`, so a `schema` must accept `undefined` (or not be passed) for such responses, otherwise the call fails with `invalid_body`.
- Redaction: `HttpError.headers` holds the request headers with a whole name segment (split on `-` and `_`) of `auth`, `authorization`, `token`, `secret`, `password`, `api-key`, `key`, `cookie`, `sig`, `signature` or `credential` replaced by `[redacted]` (`x-api-key`, `accessToken` and `clientSecret` yes, `author` and `x-signal` no, camelCase names are split too). `HttpError.url` drops credentials (`user:pass@`) and redacts query values with such names, and the message uses that URL. Use `redactHeaders` and `redactUrl` before logging request details yourself.
- Without `resilience` there are no retries or circuit breaker. Named clients with their own base url and token come from `kivo g http-client <name> --base-url <url>` and share this adapter.
- Redirects are followed by `fetch`. On Workers the isolate's `fetch` is used, so subrequest limits apply.

With `resilience` installed (either order, `kivo add` re-renders the managed http files, or reports a conflict when you edited them) the adapter and port are rendered with retry and a circuit breaker. Without it none of this exists in the generated code:

- `createFetchHttpClient({ ..., retry?, breaker? })`. `retry` is `false` or `RetryOptions` (`maxAttempts` 3, `baseDelayMs`, `maxDelayMs`, ...), `breaker` is `false` or `CircuitBreakerOptions` (`failureThreshold` 5, `coolDownMs` 30000). Both are on by default, including for `getHttpClient`, and each client owns one breaker shared by every URL it calls.
- Retried by default: `GET`, `PUT` and `DELETE` (idempotent) on `network`, `timeout`, `429` and `5xx`. `POST` and `PATCH` are never retried unless the call opts in. `4xx` other than `429` and `invalid_body` are never retried. `Retry-After` is honoured (a value above `maxDelayMs` is not waited out, the error is thrown). Each attempt gets the full timeout.
- Per call: `{ retry: true }` retries even `POST` or `PATCH` (only do it for calls that are safe to repeat), `{ retry: false }` opts out, `{ retry: { maxAttempts: 2 } }` overrides the policy. A caller `signal` stops the retries.
- The breaker wraps the whole call including its retries, so one failed call (after the last retry) is one failure. Only `network`, `timeout` and `5xx` count. `429`, `4xx`, `invalid_body`, a bad URL and a caller abort are neutral: they neither open the circuit nor close a half-open one. When open, calls fail with `HttpError` `code: 'circuit_open'` without reaching the upstream (`cause` is the last upstream error), and `circuit_open` is not retried. After `coolDownMs` one probe goes through, success closes the circuit. State lives in the process or isolate, not across replicas.
- The default client (`getHttpClient(env)`) has one breaker shared by every host it calls, so one failing host opens it for all. Named clients get one each.
- `circuitBreaker` accepts an optional `isNeutral(error)` for errors that are neither failure nor success.

### telemetry

`kivo add telemetry --provider otel` (both runtimes, needs `config`) emits one server span per request, exported over OTLP/HTTP (JSON). It adds `@opentelemetry/api`, `core`, `otlp-transformer`, `resources`, `sdk-trace` and `semantic-conventions`, all pinned. Managed files:

- `src/shared/ports/telemetry.port.ts`: `Telemetry` (`enabled`, `tracer`, `flush()`, `shutdown()`). Both `flush` and `shutdown` never reject.
- `src/shared/adapters/otel-telemetry.adapter.ts`: `createTelemetry(config, { exporter?, fetch?, scheduledDelayMillis? })`. The exporter is a small `fetch` client over the OTLP JSON serializer, so one code path (and one injectable `fetch` in tests) serves Node and Workers, instead of relying on `exporter-trace-otlp-http` resolving a different transport per platform. There is no retry (a failed or `429`/`503` export is dropped), no gzip and no partial-success handling.
- `src/shared/adapters/otel-telemetry.adapter.test.ts`: spans, redaction, sampling, no-op and config tests.
- `src/shared/middleware/telemetry.middleware.ts`: `requestTelemetry({ telemetry? })`, registered first in `src/middleware.generated.ts` so requests rejected by logger, cors, auth or rate-limit still get a span.
- `src/shared/telemetry/client.ts`: `getTelemetry(env)` (memoized per env like `getMailer`). Node also exports `startTelemetry(env?)`, Workers export `withTelemetry(handlers)`.

Config (standard OpenTelemetry names, parsed by `src/config.ts`):

| Variable | Config field | Notes |
| --- | --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `otelEndpoint` | OTLP/HTTP base URL (`http` or `https`), `/v1/traces` is appended. Required with `APP_ENV=production`. Without it outside production telemetry is a no-op. |
| `OTEL_EXPORTER_OTLP_HEADERS` | `otelHeaders` | Secret. `name=value` pairs separated by commas, values URL-decoded. Optional, so collectors without auth work. Malformed values fail config without echoing the value. |
| `OTEL_SERVICE_NAME` | `otelServiceName` | Default `kivo-app`. |
| `OTEL_TRACES_SAMPLER_ARG` | `otelSamplingRatio` | Ratio from `0` to `1`, default `1`. The sampler is always `ParentBased(TraceIdRatio)` reading only this variable, `OTEL_TRACES_SAMPLER` is ignored. A sampled flag on an incoming `traceparent` forces sampling, so callers you do not trust can raise your span volume. |

Spans:

- Name `METHOD /route/:template` (the Hono route pattern, never the raw URL), or just `METHOD` when no route matched. Unknown methods become `_OTHER`.
- Attributes: `http.request.method`, `http.route`, `http.response.status_code`, plus `error.type` (the error class name only) and ERROR status for thrown errors and `5xx`. Bodies, query strings, headers (including `authorization` and `cookie`) and exception messages are never recorded.
- The incoming W3C `traceparent` is the parent. The middleware runs the request inside the span context and stores it as `c.get('otelContext')` (typed in `AppEnv`), so your own child spans use `tracer.startSpan(name, {}, c.get('otelContext'))` on both runtimes. Queue, scheduler and events spans are described under Async work below. Http client spans are described under Http calls below, logger correlation under Logger correlation, and websocket, ai and mcp spans under Websocket, ai and mcp. There is no global tracer provider or OpenTelemetry context manager.

Runtimes:

- Node: `kivo add telemetry` rewires `src/index.ts` to import `startTelemetry` and call it before `serve()`, only when the file still equals the generated starter (same rule as `scheduler`, any order of the two). It builds the telemetry eagerly, so a production boot without an endpoint fails before listening, and registers `SIGTERM` and `SIGINT` handlers that flush pending spans and then exit with `143` or `130` (unless you registered other listeners for that signal, which then own the exit). If you edited `src/index.ts`, a warning tells you to add the import and the call.
- The bullmq `src/worker.ts` process builds the telemetry at boot and flushes it after the worker closes on `SIGTERM` (see Async work).
- Workers: the managed `src/handlers.generated.ts` wraps the handlers in `withTelemetry(...)`, which flushes with `ctx.waitUntil` after every `fetch`, `queue` and `scheduled` invocation. Set the headers with `wrangler secret put OTEL_EXPORTER_OTLP_HEADERS` and the endpoint in `vars` or `.dev.vars`. No compatibility flag is needed unless `queue`, `scheduler`, `events`, `http` or `logger` is installed too (see Async work and Http calls). The provider is created on the first request and cached per isolate. The Workers clock only advances on I/O, so CPU-bound spans can show close to `0ms`.
- Export is best effort: a failing collector never fails a request, spans in the queue (2048) are dropped when full, and each export times out after 10s.
- `src/shared/ports/telemetry.port.ts` and the others are managed, edits need `--force`.

Async work (installed together with `queue`, `scheduler` or `events`, in any order):

Installing `telemetry` re-renders the managed files of the capabilities already installed, and installing them later renders them already traced, so both orders give the same files. A hand-edited managed file conflicts as usual (exit `3`). Without `telemetry` those files contain no OpenTelemetry code. Ports, job files, schedule files and listener files do not change. Managed files added next to the adapters:

- `src/shared/telemetry/tracing.ts`: `traceEnqueue`, `traceConsume`, `traceTask`, `traceListener`, plus `injectTraceContext` and `extractTraceContext` (W3C `traceparent` and `tracestate`). The request span is kept in an `AsyncLocalStorage` (`activeContext()`, `runInContext()`), which is how `queue.enqueue` and `bus.publish` find the surrounding request without a parameter. `telemetry` without these capabilities (or `http`) does not render this file.
- `src/shared/telemetry/memory-exporter.ts` (a recording exporter for tests) and `tracing.test.ts`, plus a `*.tracing.test.ts` next to each traced adapter.

Spans, all with the error class name only (never messages, payloads or job data):

| Span | Kind | Parent |
| --- | --- | --- |
| `enqueue <job>` | producer | the active span (the request, a consumed job or a scheduled task) |
| `consume <job>` | consumer | the `enqueue` span, one per attempt, so a retried job shows every attempt in the same trace |
| `schedule <task>` | internal | none, every run is its own trace |
| `listen <event>` | internal | the active span, so a listener under a request is a child of the request |

Where the trace context travels:

- `queue` `memory`: in memory next to the cloned payload.
- `queue` `cloudflare-queues`: an optional `trace` field (`{ traceparent, tracestate? }`) of the `{ job, payload }` message. Messages without it, or with an unusable one, are processed and start a new trace.
- `queue` `bullmq`: `opts.telemetry.metadata` of the job (the BullMQ job option meant for context propagation), as JSON. The job `data` is still the bare payload. The worker process continues the trace.
- `scheduler` and `events` need no transport: the task and the listener run where they are traced.

Notes:

- **Workers: `compatibility_flags` is required.** With `telemetry` plus `queue`, `scheduler`, `events`, `http`, `logger`, `websocket`, `ai` or `mcp` on Workers, add `"compatibility_flags": ["nodejs_als"]` (or `nodejs_compat`) to `wrangler.jsonc`. The CLI never edits `wrangler.jsonc` (it is hand-edited JSONC), so it prints this as a hint. Without the flag the Worker fails to start because `node:async_hooks` cannot be resolved. A managed `src/shared/telemetry/async-hooks.d.ts` types it, since the Workers `tsconfig` has no Node types. It can coexist with `@types/node` (tested with `"node"` added to `types`).
- `activeContext()` (exported by `src/shared/telemetry/client.ts`) returns the current OpenTelemetry context for your own child spans: `tracer.startSpan(name, {}, activeContext())`. `context.active()` from `@opentelemetry/api` returns the root context, because no global context manager is registered.
- `getEventBus(env)` (memory provider) builds one shared instance and resolves telemetry from the latest `env` it was given at each publish, so a first call without `env` on Workers does not leave it untraced. `getQueue(env)` builds one queue per `env`: on Workers pass `c.env`, or its jobs are not traced.
- BullMQ: do not set the BullMQ `Queue` `telemetry` option (for example `bullmq-otel`) in `createProducer`. It overwrites `opts.telemetry.metadata` and breaks the link between enqueue and consume.
- With telemetry disabled (no endpoint) nothing is traced and the queue messages are the same as without telemetry.
- Retries of a Cloudflare queue message or a BullMQ job after a failure produce a new `consume` span per attempt, all children of the same `enqueue`.

Http calls (installed together with `http`, in any order):

- Every call of `getHttpClient(env, name?)` (the default client and the named ones from `g http-client`) is a `client` span named `<METHOD> <host>`, child of the active span (the request, a consumed job, a scheduled task). Attributes: `http.request.method`, `server.address` (host only, never the path or query), `http.response.status_code` when the upstream answered, and on failure `error.type` (the `HttpError` code: `http_status`, `network`, `timeout`, `invalid_body`, `circuit_open`, or the error class name) with the error status. Messages, urls, headers and bodies are never recorded.
- W3C `traceparent` (and `tracestate`) of the client span is sent on the outbound request. A `traceparent` or `tracestate` you pass in `headers` is overwritten by the client span's context.
- With `resilience` the span covers the logical call: retries, back-off waits and a circuit-open rejection all happen inside one span, and every attempt carries the same `traceparent`, so the upstream sees one parent per call. The attempts are not separate spans.
- A call made outside any span (and with telemetry enabled) starts a trace of its own. With telemetry disabled (no endpoint) nothing is traced and no header is added.
- `src/shared/telemetry/http.ts` holds `traceHttpCall` and `injectTraceHeaders`, and `http.test.ts` tests them. Installing `telemetry` re-renders `fetch-http.adapter.ts` and `client.ts`, and installing `http` later renders them already traced, so both orders give the same files. Without `telemetry` those files contain no OpenTelemetry code. `createFetchHttpClient({ telemetry })` takes a `Telemetry` or a function returning one, resolved at each call.
- Workers: `http` with `telemetry` needs the same `compatibility_flags` entry as the async capabilities (the hint is printed), because the request span reaches the client through `AsyncLocalStorage`.

Logger correlation (installed together with `logger`, in any order):

- With `telemetry` and `logger` installed, every log line written while a span is active carries `trace_id` and `span_id` (lowercase hex, the W3C ids exported to the collector), so logs and traces join on the same id. `console` runs on both runtimes, `pino` on node. Lines logged with no active span (outside a request, or telemetry disabled by a missing endpoint) have neither field.
- Installing either side renders the same files in any order: the logger adapter reads `traceFields()` from the managed `src/shared/telemetry/log-context.ts` (+ `log-context.test.ts`) and `src/shared/telemetry/tracing.ts` keeps the request span in an `AsyncLocalStorage`. Without `telemetry` the adapter has no OpenTelemetry code. Swapping `console` and `pino` keeps the correlation.
- The `request` line logged by `requestLogger` is inside the request span, so it has the ids too. This relies on the telemetry middleware wrapping the logger middleware, which `MIDDLEWARE_ORDER` guarantees (telemetry first). `trace_id` and `span_id` win over fields of the same name passed to the logger.
- Workers need the same `nodejs_als` (or `nodejs_compat`) compatibility flag as Async work above, and the same hint is printed.

Websocket, ai and mcp (installed together with `websocket`, `ai` or `mcp`, in any order):

- Websocket: each upgrade is a `websocket upgrade <name>` span, child of the request span (`GET /ws/<name>`), and each handled message a `websocket message <name>` span, child of the upgrade span. Attribute `websocket.name`; failures add `error.type` (class name) and the error status. Rejected frames (bad json, unknown message) and the open and close events have no span. Frame contents are never recorded. With `durable-objects` the upgrade trace travels to the room in a `traceparent` header and is kept in the connection attachment (only the 55 byte `traceparent`, never a client `tracestate`, so a hostile upgrade cannot overflow its 2 KiB room budget), so messages that arrive after the object slept still join the upgrade trace. On Workers each message span is flushed in the background (`waitUntil` of the room or of the request), so a socket is never blocked on the exporter.
- Ai: each model call (`generateText`, `generateObject`, `streamText`) is a `chat <model>` client span, child of the active span, with the GenAI semantic convention attributes `gen_ai.operation.name` (`chat`), `gen_ai.provider.name` (`anthropic`, `cloudflare.workers_ai`; the deprecated `gen_ai.system` is not emitted), `gen_ai.request.model`, `gen_ai.request.max_tokens` when set, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` and `gen_ai.response.finish_reasons` (one entry: `stop`, `length`, `refusal` or `other`). Failures add `error.type` (the `AiError` code, for example `rate_limited`) and the error status. Prompts, system text, completions and error messages are never recorded. A stream ends its span when the stream ends (completion, error or the consumer stopping), and its span has no token usage or finish reason because the port streams text only. With `resilience` each attempt is its own span, since the tracing sits inside the retry. On Workers the span of a stream is flushed when the stream ends.
- Mcp: each tool call is a `tools/call <tool>` server span (`mcp.method.name`, `gen_ai.operation.name` `execute_tool`, `gen_ai.tool.name`), child of the request span of the `POST` to the MCP endpoint. A tool that throws gets `error.type` `tool_error` and the error status, even though the client receives an `isError` result. Arguments, results and messages are never recorded. `handleMcpRequest` takes an optional last `telemetry` argument (a function returning a `Telemetry`), which the generated middleware passes.
- Managed files: `src/shared/telemetry/websocket.ts`, `ai.ts` and `mcp.ts` (each with a `.test.ts`), rendered only when `telemetry` and the capability are installed. Installing either side re-renders the managed files of the other (socket, session, room, registry, ai client, mcp server and middleware), so both orders give the same files, and without `telemetry` they contain no OpenTelemetry code. `traceLanguageModel(model, { provider, model, telemetry })` wraps any `LanguageModel` if you build your own.
- Workers need the same `nodejs_als` (or `nodejs_compat`) compatibility flag as Async work above, and the same hint is printed.

### ai

`kivo add ai --provider anthropic` (both runtimes, needs `config`) adds the `LanguageModel` port over the official Anthropic TypeScript SDK (`@anthropic-ai/sdk`, pinned; it runs on Workers through `fetch`). Managed files:

- `src/shared/ports/language-model.port.ts`: `LanguageModel` (`generateText`, `generateObject(schema, request)`, `streamText`), the request and result types, and `AiError`.
- `src/shared/adapters/anthropic-language-model.adapter.ts` (+ `.test.ts`): `createLanguageModel(env, { fetch? })`.
- `src/shared/ai/client.ts`: `getLanguageModel(env)`, memoized per env like `getMailer`. Import it, not the adapter.
- `src/shared/ai/sse.ts`: `streamTextSse(c, (signal) => model.streamText({ ...request, signal }))` answers a Hono context with Server-Sent Events and aborts the upstream call when the client disconnects.
- `src/shared/ai/fake-model.ts`: `createFakeLanguageModel({ text?, object?, deltas?, error? })` returns `{ model, calls }` so use cases are tested without network.

Config keys (added to `src/config.ts`):

| Env var | Config key | Notes |
|---|---|---|
| `ANTHROPIC_API_KEY` | `aiApiKey` | Secret. Required with `APP_ENV=production`. Outside production a missing key builds the model, and every call fails with `AiError` `auth`. |
| `ANTHROPIC_BASE_URL` | `aiBaseUrl` | Optional URL override (a gateway, or a fake endpoint in tests). |
| `AI_MODEL` | `aiModel` | Default `claude-opus-5-5` (latest GA Claude at implementation time). A request can override it with `model`. |
| `AI_TIMEOUT_MS` | `aiTimeoutMs` | Default `120000`. For `streamText` it is also the idle limit between events: a stream that stops sending fails with `timeout`. |
| `AI_MAX_TOKENS` | `aiMaxTokens` | Default `16000`. A request can override it with `maxTokens`. |

Example, a streaming chat endpoint. Add it to `src/app.ts` (on Node call `getLanguageModel()` without an argument):

```ts
import { z } from 'zod'
import { getLanguageModel } from './shared/ai/client'
import { streamTextSse } from './shared/ai/sse'

const chatSchema = z.object({ message: z.string().min(1) })

app.post('/chat', async (c) => {
  const parsed = chatSchema.safeParse(await c.req.json())
  if (!parsed.success) return c.json({ error: 'Invalid body' }, 400)
  const model = getLanguageModel(c.env)
  return streamTextSse(c, (signal) =>
    model.streamText({
      system: 'You are a concise assistant.',
      messages: [{ role: 'user', content: parsed.data.message }],
      signal,
    }),
  )
})
```

The browser reads the SSE events (`text` with `{"delta": "..."}`, then `done`):

```ts
const response = await fetch('/chat', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ message: 'Hello' }),
})
if (!response.body) throw new Error('No response body')
const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
let buffer = ''
for (;;) {
  const { value, done } = await reader.read()
  if (done) break
  buffer += value
  const events = buffer.split('\n\n')
  buffer = events.pop() ?? ''
  for (const event of events) {
    const data = /^data: (.*)$/m.exec(event)?.[1]
    if (event.startsWith('event: text') && data) console.log(JSON.parse(data).delta)
  }
}
```

And a structured extraction:

```ts
const { object } = await getLanguageModel(env).generateObject(
  z.object({ title: z.string(), tags: z.array(z.string()) }),
  { system: 'Extract the title and tags.', messages: [{ role: 'user', content: text }] },
)
```

- `generateObject` sends the Zod schema as a JSON Schema structured output (converted with the SDK's `zodOutputFormat`, which adapts it to the keywords the API accepts), then validates the reply with the schema. A reply that is not JSON, fails the schema, or stops on `max_tokens` or a refusal throws `invalid_output`.
- SSE events: `text` with `{"delta": "..."}`, then `done`. A failure after the stream started is sent as an `error` event with `{"code": "<AiErrorCode>"}`, because the status line is already sent.
- `AiError.code`: `auth` (401, 403, or a missing key), `rate_limited` (429, `retryAfter` set when the provider sends it), `overloaded` (529), `invalid_output`, `timeout`, `aborted` (the request `signal` fired), `provider` (anything else, including a stream that ends before the provider's final event). `status` carries the HTTP status when there was one.
- The SDK's own retries are off (`maxRetries: 0`): `429` and `529` surface immediately as `AiError`. Install `resilience` to have them retried, see "ai with resilience" below, otherwise the retry policy stays in your code.
- `streamText` yields text only, so a `max_tokens` cutoff of a stream is not reported; use `generateText` when you need `finishReason`.
- Tools and function calling, embeddings and extended thinking controls are not exposed by the port.
- Tests: the generated adapter test uses an injected `fetch`. To test against a fake HTTP endpoint set `ANTHROPIC_BASE_URL` to its URL.

#### workers-ai provider

`kivo add ai --provider workers-ai` (workers only, needs `config`) implements the same `LanguageModel` port over the Workers AI `AI` binding. No SDK and no API key. `getLanguageModel(env)`, `streamTextSse`, `createFakeLanguageModel` and `AiError` are unchanged, so swapping `anthropic` and `workers-ai` keeps call sites compiling (the old adapter and config keys are removed). `set runtime node` warns and suggests `--provider anthropic`.

The CLI never edits `wrangler.jsonc`. Add it yourself (printed as a REQUIRED hint):

```jsonc
"ai": { "binding": "AI" }
```

| Env var | Config key | Notes |
|---|---|---|
| `AI_MODEL` | `aiModel` | Default `@cf/meta/llama-3.3-70b-instruct-fp8-fast`. A request can override it with `model`. |
| `AI_TIMEOUT_MS` | `aiTimeoutMs` | Default `120000`. Also the idle limit between stream events. |
| `AI_MAX_TOKENS` | `aiMaxTokens` | Default `2048`. A request can override it with `maxTokens`. Differs from `anthropic` (`16000`). |

`AI_MODEL` and `AI_MAX_TOKENS` are shared with `anthropic` but their defaults differ (`claude-opus-5-5` and `16000` there). After a swap update or unset them, an `AI_MODEL=claude-...` left over makes every `workers-ai` call fail. The binding is always `env.AI`.

- `generateObject` uses Workers AI JSON mode (`response_format: { type: 'json_schema' }`) for the models in the adapter's `JSON_MODE_MODELS` (the models in the Workers AI JSON mode docs that Cloudflare still serves). Any other model gets the JSON Schema in the system prompt and the reply is parsed (a code fence is stripped). Either way the result is validated with your Zod schema. Invalid JSON, schema mismatch, `JSON Mode couldn't be met`, `length` or a refusal throw `invalid_output`. Extend `JSON_MODE_MODELS` when Cloudflare adds models. JSON mode does not support streaming, `streamText` never sends a schema.
- The adapter accepts both binding response shapes (`{ response }` and chat `choices`) and both stream chunk shapes. A stream must end with `data: [DONE]` (or a `finish_reason`), otherwise it fails with `provider`.
- `AiError.code` is inferred from the binding error message: `429`, `3036` (daily neuron allocation) or rate limit is `rate_limited`, `3040` or capacity is `overloaded`, `401` or `403` is `auth`, anything else `provider`. A missing binding builds the model and every call fails with `provider`.
- Local `wrangler dev` always calls the remote Workers AI: it needs a Cloudflare login and bills your account. There is no local model. Cover use cases with `createFakeLanguageModel`. The generated adapter test and the repo integration test use a fake binding, so they run offline in workerd.
- Tools, embeddings and vision are not exposed by the port.

#### ai with resilience

With `resilience` installed (either order, `kivo add` re-renders the managed ai files, or reports a conflict when you edited them) both providers add `src/shared/ai/retry.ts` and `getLanguageModel` returns the model wrapped by `withAiRetry`. Without `resilience` none of this exists in the generated code.

- Retried: `AiError` with code `rate_limited` or `overloaded`, on `generateText`, `generateObject` and `streamText`. Three attempts by default, exponential backoff with jitter. `retryAfterMs` (from the `retry-after-ms` header, preferred) or `retryAfter` (seconds or an HTTP date) is honoured when the provider sends it (`anthropic`), a wait above `maxDelayMs` (10s) is not taken and the error is thrown. `workers-ai` has no `retry-after`, so only the backoff applies.
- Fail fast, never retried: `auth`, `invalid_output`, `timeout`, `aborted`, `provider` and any non-`AiError`. A timed out attempt is not retried either, each attempt gets the full `AI_TIMEOUT_MS`.
- Streaming: `streamText` is retried only while no token was yielded (the connection, a `429` or `529` on open). After the first token a failure is thrown as is, never retried, since a replay would repeat text the caller already consumed.
- Latency: each attempt has the full `AI_TIMEOUT_MS` (default 120s), so a call can take about 3 x `AI_TIMEOUT_MS` plus the waits (up to 10s each) before it fails. Lower `AI_TIMEOUT_MS` or pass `timeoutMs` per request to bound it, there is no overall deadline by default (`withAiRetry(model, { deadlineMs })` adds one).
- A caller `signal` stops the retries, including during the backoff wait, and surfaces `AiError` `aborted`.
- Change the policy by wrapping the model yourself: `withAiRetry(createLanguageModel(env), { maxAttempts: 5, baseDelayMs: 500, maxDelayMs: 30_000 })` (the `retry` options of `resilience`).
- There is no circuit breaker for ai.

### websocket

`kivo add websocket --provider hono` (workers and node) generates, all managed:

- `src/shared/ports/websocket.port.ts`: `Broadcaster` (`join`, `leave`, `leaveAll`, `publish`, `count`), `Socket`, `SocketDefinition` and the `ErrorFrame` type.
- `src/shared/adapters/memory-broadcaster.adapter.ts` (+ test): rooms kept in memory.
- `src/shared/websocket/client.ts`: `getBroadcaster<Out>(env, socketName)` and the runtime's `upgradeWebSocket`. The broadcaster only reaches the rooms of that socket (`scope.ts`), so a room name used on an open socket never meets the same name on a protected one. On Workers it re-exports `upgradeWebSocket` from `hono/cloudflare-workers`. On Node it re-exports the built-in one from `@hono/node-server` and exports `websocketServer`, a `ws` `WebSocketServer` created with `noServer: true` and a 1 MiB frame limit (`MAX_FRAME_BYTES`, a larger frame closes the connection with `1009`).
- `src/shared/websocket/session.ts` (+ test) and `socket.ts`: `defineSocket(definition)` validates every inbound text frame (JSON parse, then the Zod schema) and answers a bad one with a typed error frame, `{ type: 'error', code: 'invalid_json' | 'invalid_message' | 'internal_error', message, issues? }`, keeping the connection open. A throwing handler becomes an `internal_error` frame.
- `src/websockets.generated.ts`: the registry `g websocket` extends.

With `logger` installed, every connection logs `websocket connected` and `websocket disconnected`, and every frame answered with a typed error logs `websocket message rejected` with its `code`, as `warn`. Each line carries `socket` (the name, as in `/ws/<name>`) and `id` (the connection). The managed `src/shared/websocket/logger.ts` picks the installed logger (`console` or `pino`). Install order of `websocket`, `auth` and `logger` does not matter: the managed files are re-rendered from the manifest when either arrives. On Workers the `hono` provider never receives the runtime's open event, so `onOpen` and the connect log run on the first frame (or on close); `durable-objects` and Node run them at the upgrade.

On Node, `add` wires `src/index.ts` (when still the starter) to pass `websocket: { server: websocketServer }` to `serve()`. An edited entry is left alone and a warning prints the one line to add. It installs `ws` and `@types/ws` (the hint prints them) and needs no other package: `@hono/node-server` 2.x already ships the upgrade support.

Publish from any app code (a route, a job, a listener) with `getBroadcaster<ChatServerMessage>(env, 'chat').publish('lobby', { type: 'message', room: 'lobby', data: 'hi' })`. It returns how many subscribers it reached (a Promise of it with `durable-objects`). A client leaves every room when its socket closes. The generated handler lets a client join and publish to any room of its socket, signed in or not: check the user against the room before `join` and `publish` when rooms are private.

Example, a chat room. `kivo g websocket chat --protected` generates `src/websockets/chat.ws.ts` with the `join`, `leave` and `publish` frames, so a working room needs no edit. To tag every message with its author, add `from` to the server message and read `user` from the context (the generated handler already receives it):

```ts
export type ChatServerMessage =
  | { type: 'joined'; room: string }
  | { type: 'left'; room: string }
  | { type: 'message'; room: string; data: string; from: string }
  | ErrorFrame

// in chatSocketDefinition
onMessage(message, socket, { env, user }) {
  const broadcaster = getBroadcaster<ChatServerMessage>(env, 'chat')
  switch (message.type) {
    case 'join':
      broadcaster.join(message.room, socket)
      socket.send({ type: 'joined', room: message.room })
      break
    case 'leave':
      broadcaster.leave(message.room, socket)
      socket.send({ type: 'left', room: message.room })
      break
    case 'publish':
      broadcaster.publish(message.room, {
        type: 'message',
        room: message.room,
        data: message.data,
        from: user.id,
      })
      break
  }
},
```

A client (`ws` package or any non-browser client):

```ts
import WebSocket from 'ws'

const ws = new WebSocket('ws://localhost:3000/ws/chat', {
  headers: { authorization: `Bearer ${token}` },
})
ws.on('open', () => {
  ws.send(JSON.stringify({ type: 'join', room: 'lobby' }))
  ws.send(JSON.stringify({ type: 'publish', room: 'lobby', data: 'hello' }))
})
ws.on('message', (data) => console.log(JSON.parse(String(data))))
```

Without `--protected` (and without `auth`) drop `user` and the header, and a browser `new WebSocket('ws://localhost:3000/ws/chat')` works the same.

A protected socket needs `Authorization: Bearer <token>` on the upgrade, which browsers cannot set on `WebSocket`, so use a non-browser client or issue a short-lived session from a route first.

Rooms live in memory per process on Node and per isolate on Workers, they are never shared between instances. On Node every client of one process reaches every other. On Workers a connection runs in its own request context and workerd refuses to write to a socket owned by another one ("Cannot perform I/O on behalf of a different request"), so with the `hono` provider a publish reaches only the publisher's own socket. Use it for per-connection protocols there, and the `durable-objects` provider to share rooms. A middleware that rewrites response headers after the handler can also break the upgrade on Workers.

#### websocket --provider durable-objects

`kivo add websocket --provider durable-objects` (workers only) shares rooms across isolates through one Durable Object that uses the WebSocket Hibernation API. It generates the same port, session, registry and `getBroadcaster(env, socketName)` as `hono`, so your `g websocket` files and call sites stay as they are, plus:

- `src/shared/websocket/room.ts`: the `WebSocketRooms` Durable Object. Every `/ws/<name>` connection lives in it, the handlers run inside it, and each connection keeps its id and rooms in its WebSocket attachment, so the object can sleep between messages and wake with rooms intact.
- `socket.ts`: `defineSocket(definition)` now returns a route handler that forwards the upgrade request to the object (426 without an `Upgrade: websocket` header). The object finds your handler through `websocketDefinition(name)` in `src/websockets.generated.ts`.
- The managed `src/handlers.generated.ts` re-exports `WebSocketRooms` and `src/index.ts` re-exports the handlers module, because Workers only see Durable Object classes exported from the entry.

The CLI never edits `wrangler.jsonc`, so a REQUIRED hint prints what to add. Without it the Worker does not start:

```jsonc
"durable_objects": { "bindings": [{ "name": "WEBSOCKET_ROOMS", "class_name": "WebSocketRooms" }] },
"migrations": [{ "tag": "v1", "new_sqlite_classes": ["WebSocketRooms"] }]
```

Use the next tag when you already have migrations, then run `cf-typegen`. The binding name is fixed.

Outside a socket handler (a route, a job, a listener) `getBroadcaster<ChatServerMessage>(env, 'chat')` reaches the object over RPC. `publish` and `count` return a Promise, so `await` them (the port types them as `number | Promise<number>` for both providers). `join`, `leave` and `leaveAll` only work inside handlers and throw elsewhere.

Limits: one object instance holds every connection and room of the app, so it is a throughput ceiling (a single Durable Object serves on the order of a thousand requests per second). A connection's rooms must fit in its ~2 KiB serialized attachment (about a dozen long room names, fewer when `auth` is installed and the user has a long name or email, since the user is stored there too). A join past that answers an error frame with code `too_many_rooms` and the connection stays open. Swapping providers keeps handlers and call sites, and re-renders the unedited `*.ws.test.ts` files for the new provider through the plan. An edited one is kept and a hint says so, because a test written for the other provider's rooms will not pass. `set runtime node` warns and suggests `hono`.

### Realtime, ai and mcp stack

`websocket`, `ai` and `mcp` compose with `auth`, `resilience`, `logger` and `telemetry` in any install order:

- `g websocket <name> --protected` and the MCP endpoint answer `401` without a valid bearer and hand `AuthUser` to the handler or tool.
- Model calls retry `rate_limited` and `overloaded` only, other `AiError` codes fail fast, and a stream is never retried after its first token.
- Spans: `websocket upgrade <name>` with `websocket message <name>` children, `chat <model>` for every model attempt (retries are separate spans), `tools/call <tool>`. Prompts, frames and tool results are never recorded.
- Logs: `websocket connected`, `websocket disconnected` and `websocket message rejected` carry `socket` (the name) and `id`.
- On Workers `durable-objects` needs the `WEBSOCKET_ROOMS` binding and migration in `wrangler.jsonc` and `nodejs_als` in `compatibility_flags` with `telemetry`. `workers-ai` needs the `ai` binding.

### Production readiness stack

`resilience`, `http` (with named clients from `g http-client`) and `telemetry` compose in any install order. With all of them on top of `logger`, `queue`, `scheduler` and `events`:

- A named client call is retried against a failing upstream until it recovers, inside one client span. Every attempt carries the same `traceparent`, which matches the exported trace of the request.
- The request, `enqueue`, `consume`, `listen` and `schedule` spans link as described in Async work. Log lines written under any of them carry the `trace_id` and `span_id` of that span.
- Workers need `nodejs_als` (or `nodejs_compat`) in `compatibility_flags`. Node with the `memory` queue needs no extra service.

### db

`kivo add db --provider drizzle-sqlite` (node only, requires `config`) generates `src/shared/db/client.ts`, which exports `db` (`drizzle(new Database(path))`) and its `Db` type, and `drizzle.config.ts` (schema glob `./src/modules/*/adapters/outbound/*.schema.ts`, migrations in `./drizzle`). `src/config.ts` gains `DATABASE_URL` as `databaseUrl`: a file path, `file:<path>` or `:memory:`, default `file:./data.db`. Blank counts as unset. Other URL schemes (`postgres://`) fail at boot like any config error. Modules use `db` through the adapter they build at module scope, so `resolve(env)` in controllers is unchanged.

`kivo add db --provider drizzle-d1` (workers only, requires `config`) generates `src/shared/db/client.ts` with `createDb(env)` (`drizzle(env[binding])` from `drizzle-orm/d1`, built per request because Workers bindings only exist on `env`), `drizzle.config.ts` and a miniflare-backed `src/shared/db/test-db.ts`. `src/config.ts` gains `D1_BINDING` as `d1Binding` (default `DB`), and there is no `DATABASE_URL`. Resource modules with `--adapter db` build the repository inside `resolve(env)`. The hint prints the `wrangler.jsonc` entry (`"d1_databases": [{ "binding": "DB", "database_name": ..., "database_id": ..., "migrations_dir": "drizzle" }]`) and `wrangler d1 create`. After a schema change run `drizzle-kit generate` then `wrangler d1 migrations apply <database_name> --local` (or `--remote`). Adapter tests run against a local D1 (`miniflare`, dev dependency). `set runtime node` with `drizzle-d1` warns and suggests `drizzle-sqlite`.

Why `better-sqlite3`: Drizzle 0.45 has no driver for Node's built-in `node:sqlite`, and `better-sqlite3` is Drizzle's standard synchronous Node driver. It is a native module.

Kivo prints hints and never runs them: install `drizzle-orm` and `better-sqlite3` (and `drizzle-kit`, `@types/better-sqlite3` as dev), add the `db:generate` and `db:migrate` scripts (run `db:migrate` before dev), and for projects created before this version add `*.db`, `*.db-journal`, `*.db-wal`, `*.db-shm` to `.gitignore` and `!drizzle` to `files.includes` in `biome.json` (new starters already have both). Under pnpm the hint also says to run `pnpm approve-builds better-sqlite3` for the native build. `remove module` on a db resource hints that its drizzle migrations stay in `./drizzle`. `set runtime cloudflare-workers` with `drizzle-sqlite` installed warns and suggests `drizzle-d1`.

#### db --provider prisma

`kivo add db --provider prisma` (node only, requires `config`, Prisma 7 with the `prisma-client` generator) generates `prisma/schema.prisma`, `prisma.config.ts` (schema path and `DATABASE_URL` for the CLI), `src/shared/db/client.ts` (exports `db`, a `PrismaClient` on `PrismaBetterSqlite3`, and the `Db` type) and `src/shared/db/test-db.ts`. The client is generated to `src/shared/db/generated/prisma`. `DATABASE_URL` is the same as for Drizzle (a `file:` URL or path).

- `prisma/schema.prisma` is managed: one `model` per resource using `--adapter db` (`id String @id`, `name String`, `@@map("<module>")`), re-rendered through the plan when such a resource is generated or removed. Editing it (to add fields) is expected: a later command that changes it (another db resource, better-auth) reports a conflict (exit `3`), so add new models by hand or use `--force` after saving your changes.
- `g resource --adapter db` generates `prisma-<name>-repository.adapter.ts` and its test, and no per-module schema file. The adapter test creates an in-memory SQLite from the schema (`prisma migrate diff`), so it needs `prisma generate` first (managed `src/shared/db/test-db.ts`).
- Hints (never run): install `@prisma/client` and `@prisma/adapter-better-sqlite3` (and `prisma` as dev), add `"db:generate": "prisma generate"` and `"db:migrate": "prisma migrate dev"` (`prisma migrate deploy` in production), run `db:generate` after install and schema changes, and add `src/shared/db/generated` to `.gitignore` and `!src/shared/db/generated` to `files.includes` in `biome.json`.
- Swapping the db provider (`kivo add db --provider ...`) re-renders every `--adapter db` resource through the plan: adapters, tests, schemas and wiring are replaced or deleted, edited files conflict (exit `3`). `remove module` on a prisma resource hints that its migrations stay in `prisma/migrations`.

### auth

`kivo add auth --provider clerk` (needs `config`) generates `src/shared/auth/auth-user.ts` (`AuthUser = { id; email?; name? }`), `src/shared/auth/clerk-auth.middleware.ts` (the `clerkAuth` middleware, built on `@clerk/hono`, install it with your package manager) and `src/shared/middleware/require-auth.middleware.ts` (`requireAuth`, `401` JSON without a user). `src/env.ts` becomes kivo-managed: `AppEnv` gains `Variables: { user: AuthUser | null }`. If `src/env.ts` was edited, `add auth` conflicts (exit `3`) and writes nothing.

- `config` gains `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY` and optional `CLERK_JWT_KEY` and `CLERK_AUTHORIZED_PARTIES` (comma-separated, blank is unset, passed to Clerk as `authorizedParties`) (`clerkSecretKey`, `clerkPublishableKey`, `clerkJwtKey`, `clerkAuthorizedParties`). Set `CLERK_JWT_KEY` to the instance PEM public key to verify tokens without network calls. With `APP_ENV=production` the secret and publishable keys are required and `getConfig` fails like any other config error. In development and test, without them the middleware sets no user, so protected routes answer `401` and public routes keep working. The Clerk middleware is built once (module scope on node, cached per config on workers).
- The token is read from `Authorization: Bearer <session token>`. `email` and `name` come from the `email` and `name` session claims when you add them to the Clerk session token.
- `--provider workos` (needs `config`) generates `src/shared/auth/workos-auth.middleware.ts` (`workosAuth`), which verifies the `Authorization: Bearer <access token>` JWT (RS256) against the WorkOS JWKS with `jose` (pinned, install it with your package manager). Both runtimes. The JWKS is `https://api.workos.com/sso/jwks/<WORKOS_CLIENT_ID>`. `config` gains `WORKOS_API_KEY` and `WORKOS_CLIENT_ID` (both required with `APP_ENV=production`), optional `WORKOS_JWKS_URL` (overrides the JWKS URL, used by tests) and `WORKOS_ISSUER` (the issuer in your WorkOS OpenID configuration, checked against `iss` when set. Set it in production: without it `iss` is not checked) (`workosApiKey`, `workosClientId`, `workosJwksUrl`, `workosIssuer`). A token must have `exp`, `sub` and a `client_id` equal to `WORKOS_CLIENT_ID`, so one issued to another application of the same environment is refused. `id` is the `sub` claim, `email` and `name` come from claims of those names when you add them with a WorkOS JWT template. Without `WORKOS_CLIENT_ID` (development, test) no user is set and protected routes answer `401`. Swapping `clerk` and `workos` rewrites provider files and config keys through the plan.
- `--provider better-auth` (needs `config` and `db`, exits `2` with `auth requires db. Run: kivo add db` otherwise) runs email and password auth on your own database. Pinned `better-auth`, install it with your package manager. Works with every `db` provider (`drizzle-sqlite`, `drizzle-postgres`, `prisma` on node, `drizzle-d1` on workers). It generates `src/shared/auth/better-auth.middleware.ts`: `betterAuthSession` sets `c.get('user')` from the session cookie or `Authorization: Bearer <set-auth-token>` (bearer plugin) and `betterAuthHandler` is mounted by `src/middleware.generated.ts` with `app.on(['GET', 'POST'], '/api/auth/*', ...)` (sign-up at `POST /api/auth/sign-up/email`, sign-in at `POST /api/auth/sign-in/email`). Requests without cookie or `Authorization` header skip the database. The better-auth instance follows the installed `db`: one per process on node, one per `env` object on workers with `drizzle-d1`.
- better-auth tables (`user`, `session`, `account`, `verification`) are kivo-managed so migrations cover them. Drizzle: `src/shared/auth/auth.schema.ts` (sqlite or pg dialect), added to the `schema` list of the managed `drizzle.config.ts`. Prisma: the four models are appended to the managed `prisma/schema.prisma`. Run `db:generate` and `db:migrate` (see the `db` hints) before the first sign-up. The tables are the core better-auth schema, rendered by kivo and checked against `npx auth generate`. If you add better-auth plugins that need tables, extend the schema yourself (the next `add` keeps your version, or conflicts with exit `3` if it changes that template). Swapping auth away deletes the schema file or models, so the next generated migration drops the tables (kivo prints a hint).
- better-auth config: `BETTER_AUTH_SECRET` (32+ characters, required with `APP_ENV=production`; otherwise a random per-process secret is used, so sessions do not survive a restart) and optional `BETTER_AUTH_URL` (`betterAuthSecret`, `betterAuthUrl`). With `APP_ENV=production` better-auth limits sign-in attempts per client IP, counted in memory per process or isolate. Workers take the IP from `cf-connecting-ip`. Node takes the socket address, or the right-most `x-forwarded-for` entry with `TRUST_PROXY=true`: behind a proxy, leaving it unset counts every client as one. On workers add `"compatibility_flags": ["nodejs_compat"]` to `wrangler.jsonc` (hinted). The `rate-limit` capability, when installed, covers `/api/auth/*` too (the route is registered after every middleware). Browsers send `Origin`, which better-auth checks against `BETTER_AUTH_URL` or the request origin.
- Use `requireAuth` on any route or `kivo g resource <name> --protected`. Other providers swap in with `kivo add auth --provider <name>`; provider files are rewritten or deleted through the plan.

### logger

`kivo add logger --provider console` generates managed files. An edited one is kept while its template stays the same, and conflicts when a command changes it:

- `src/shared/ports/logger.port.ts`: `Logger` with `debug`, `info`, `warn`, `error` methods `(message, fields?)`. Import it from any module. Other providers implement the same port.
- `src/shared/adapters/console-logger.adapter.ts`: `createConsoleLogger()` writes one JSON line per entry via `console.<level>`: `{ ...fields, level, message, time }` (`time` is ISO 8601). Never throws: `Error` values become `{ name, message, stack }`, bigints become strings, and unserializable (circular) fields are dropped with `fieldsError: "unserializable"`. `debug` may be filtered by the host (Workers, Node log levels, log collectors).
- `src/shared/middleware/logger.middleware.ts`: `requestLogger(logger)` logs `info` `request` with `method`, `path`, `status` and `durationMs` after the handler. It is registered first in `src/middleware.generated.ts`.

Uses web standards only (`console`, `performance.now`, `Date`), so it runs on `cloudflare-workers` and `node`. Swapping providers removes the old adapter and keeps the port.

`kivo add logger --provider pino` (node only, exit `2` on `cloudflare-workers`) generates the same port and middleware plus `src/shared/adapters/pino-logger.adapter.ts`: `createPinoLogger(destination?)` writes pino JSON lines to stdout (pino default destination, or the `pino.DestinationStream` you pass, e.g. to capture output in tests) with the same shape as the console adapter (`level` as a label, `message`, ISO `time`). `Error` values under top-level `err` or `error` use pino standard serializers (`type`, `message`, `stack`). Errors nested anywhere else become `{ name, message, stack }` and bigints become strings, like the console adapter. Fields named `level`, `time` or `message` are dropped so the adapter values win. Level comes from `LOG_LEVEL` (trimmed, case-insensitive, `debug|info|warn|error`; anything else falls back to `info`). Prints the hint `install: <pm> add pino` until `pino` is in `package.json`.

Common behavior:

- Without `--provider` in a TTY, prompts with the providers that support the project runtime. With `--yes`, uses the first supported provider. Without a TTY, or with `--json` and no `--yes`, exits `2` asking for `--provider`.
- Unknown capability or provider, or a provider that does not support the manifest runtime: exit `2`.
- Same provider again: re-renders the registry, so an unchanged project changes nothing and a deleted registry is restored. A different provider swaps through the plan. An edited `src/middleware.generated.ts` is a conflict (exit `3`) when the command changes it, `--force` overwrites after confirmation.
- Prints hints (also in the `--json` envelope as `hints`, omitted when empty): an install hint (`<pm> add <packages>`, `-D` for dev dependencies, pinned versions) when the provider dependencies are missing from `package.json`.
- `rate-limit` generates `src/shared/ports/rate-limit.port.ts` (`RateLimitStore`: `hit(key, windowMs) => Promise<{ count, resetAt }>`), `src/shared/adapters/memory-rate-limit.adapter.ts` and `src/shared/middleware/rate-limit.middleware.ts`. Without `config`, edit `LIMIT` (100), `WINDOW_MS` (60000) and, on node, `TRUST_PROXY` (false) in the middleware file. With `config` installed they come from `RATE_LIMIT_MAX` (default 100), `RATE_LIMIT_WINDOW_MS` (default 60000) and, on node only, `TRUST_PROXY` (`true`, `false`, `1` or `0`, default `false`), and the middleware has no constants. Empty or blank values count as unset (defaults apply). `TRUST_PROXY` ignores case and surrounding spaces. Non-numeric, zero or negative limits fail like any other config error. The memory store holds at most 10000 keys and evicts the oldest first. Edits are kept, also when you rerun `kivo add rate-limit`. Swap storage by implementing `RateLimitStore` and using it in place of the memory adapter.
- `cache` generates `src/shared/ports/cache.port.ts` (`Cache`: `get<T>(key) => Promise<T | undefined>`, `set(key, value, { ttlSeconds? }) => Promise<void>`, `delete(key) => Promise<void>`), `src/shared/adapters/memory-cache.adapter.ts` (`createMemoryCache({ now?, maxEntries? })`), `src/shared/cache/client.ts` (`getCache(env)` returns one shared instance per process; call it from a module's `resolve(env)`) and a unit test with a pinned clock. Values are stored as JSON, so reads return copies. `undefined` or other non-JSON values throw `TypeError`, a `ttlSeconds` that is not a positive number throws `RangeError`. Entries expire at `set` time plus `ttlSeconds`. No `ttlSeconds` means no expiry. The store holds at most 10000 entries, drops expired ones first and then the oldest. Every Workers isolate has its own cache, so it is per isolate and lost on recycle. Swap storage by implementing `Cache` and returning it from `getCache`. No dependencies and no config fields.
- `cache --provider kv` (workers only, needs `config`; on node `set runtime node` warns and points at `memory`) keeps the same port and swaps the adapter: `src/shared/adapters/kv-cache.adapter.ts` (`createKvCache(kv, { now? })`), a `src/shared/cache/client.ts` whose `getCache(env)` builds the cache per `env` from the KV binding named by `KV_BINDING` (default `CACHE`, config key `kvBinding`), and a unit test with a fake KV. Add the namespace to `wrangler.jsonc` (the hint prints it): `"kv_namespaces": [{ "binding": "CACHE", "id": "<namespace_id>" }]`, created with `wrangler kv namespace create CACHE`. Values are stored as a JSON envelope with the expiry timestamp. KV rejects an `expirationTtl` under 60 seconds, so the adapter asks KV for `max(60, ceil(ttlSeconds))` and enforces the exact `ttlSeconds` itself on `get`: a shorter ttl is honoured for reads, the key just stays stored until KV evicts it. KV is eventually consistent, a write can take up to 60 seconds to be visible in other locations, so do not use it for read-after-write across regions. A foreign or corrupt entry reads as a miss. Swapping memory to kv (and back) goes through the plan. No dependencies.
- `cache --provider redis` (node only, needs `config`; `set runtime node` on a kv project points at it, `set runtime cloudflare-workers` on a redis one points at `kv`) keeps the same port over `ioredis`: `src/shared/adapters/redis-cache.adapter.ts` (`createRedisCache(client)`, any client with `get`, `set` and `del`), a `src/shared/cache/client.ts` whose `getCache(env = process.env)` builds one `Redis` connection per env from `REDIS_URL` (config key `redisUrl`, default `redis://localhost:6379` outside production) and a unit test with a fake client. `REDIS_URL` is required with `APP_ENV=production`, `getConfig` fails otherwise. Values are stored as a JSON envelope, expiry is enforced by Redis (`SET ... PX`, so `ttlSeconds` can be fractional and a no-ttl entry never expires). A foreign or corrupt entry reads as a miss. Install the dependency (`ioredis`) after adding. Swapping from memory or kv goes through the plan. The repo CI runs a `redis` service container and its integration test (`tests/integration/cache-redis.test.ts`) runs against `REDIS_URL` (default `redis://localhost:6379`), skipping with a message when Redis is unreachable.
- The memory store lives in one process. On Cloudflare Workers every isolate has its own counters, so the effective limit is per isolate and resets when the isolate is recycled. Use a shared store (KV, Durable Objects, Redis) behind the port for a global limit.
- `config`: `getConfig(env)` validates the environment and returns a typed `Config` (`corsOrigins` from `CORS_ORIGINS`, comma-separated, blank or unset means `*`; `appEnv` from `APP_ENV`: `development`, `production` or `test`. Unset means `development`, except on Node with `NODE_ENV=production`, which means `production`. New Workers projects deploy with `--var APP_ENV:production`. The checks marked as required in production only run with that value). Add new variables by editing the schema in `src/config.ts` (it is managed, so edits need `--force` on the next `kivo add`). On `cloudflare-workers` pass the Workers bindings (`c.env`, or the `env` given to a module's `resolve(env)`); on `node` call `getConfig()` and it reads `process.env`. Invalid env throws `Invalid environment:` with the failing variables: on `cloudflare-workers` on the first request (parsed once per env object), on `node` at boot, since cors parses config at module load. Domain code never reads env directly. Rejected with exit `2` and the hint `kivo set validation zod` when the manifest has `validation: none`.
- Installing `config` after `cors` (or `cors` after `config`) re-renders `cors.middleware.ts` to read its origins from config, so both orders give the same files. The same holds for `rate-limit`: the `RATE_LIMIT_*` (and node `TRUST_PROXY`) fields exist in `src/config.ts` as `rateLimitMax`, `rateLimitWindowMs` and `trustProxy` only while `rate-limit` is installed, and `rate-limit.middleware.ts` is re-rendered to read them. Node parses them at boot (module load), workers per request env. Adding `rate-limit` to a project with `config` (or `config` to one with `rate-limit`) re-renders both `src/config.ts` and `src/shared/middleware/rate-limit.middleware.ts`, so a hand-edited copy of either is a conflict (exit `3`). Resolve it with `kivo add ... --force` (confirm the diff), then reapply your edits. A hand-edited `cors.middleware.ts` is a conflict (exit `3`).
- Projects created before `kivo add` have no `src/middleware.generated.ts`. `kivo add` creates it and prints how to wire it into `src/app.ts`.
- Supports `--dry-run`, `--verify`, `--force`, `--yes` and `--json`. Not valid with `--uses`, `--port`, `--entity`, `--validation`, `--no-tests`, `--crud`, `--adapter`.

## Examples of output

```text
$ kivo g module users --dry-run
create src/modules/users/users.module.ts
update src/modules.generated.ts

$ kivo g resource products   # second run
skip src/modules/products/products.module.ts
...
```
