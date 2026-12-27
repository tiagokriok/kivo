# Reference

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success, or nothing to do |
| `1` | Unexpected error |
| `2` | Invalid usage: bad args or names, unknown module or port, not inside a Kivo project, unsafe path |
| `3` | Conflict: edited or unmanaged file (`kivo update`: files left with conflict markers), or a use-case/adapter that exists with different dependencies |
| `4` | Manifest drift: the manifest lists a file missing on disk |
| `5` | `--verify` failed (typecheck) |

Errors go to stderr as `error: <message>`; usage errors also print the help.

## JSON envelope

With `--json` stdout is always one JSON object, also on failure:

```json
{
  "ok": true,
  "code": 0,
  "changes": [
    { "type": "create", "path": "src/modules/users/users.module.ts", "contents": "..." },
    { "type": "update", "path": "src/modules.generated.ts", "expectedSha256": "sha256:...", "contents": "..." }
  ],
  "errors": []
}
```

`changes` entries:

- `create`: `path`, `contents`
- `update`: `path`, `expectedSha256`, `contents`
- `delete`: `path`, `expectedSha256`
- `merge` (`kivo update` only): `path`, `expectedSha256`, `contents` (your edits and the new template together)
- `skip`: `path`, `reason` (`up to date`, `adopted existing file`, `edited, wire manually`, ...)
- `keep`: `path`, `reason` (you edited the file and its template did not change)
- `conflict`: `path`, `reason`, `edited` (true if you edited a generated file), optional `diff`

Optional top-level keys, omitted when empty:

- `snippet`: added when `g controller` could not rewire an edited module.
- `hints`: strings for steps you apply yourself (`kivo add`: `install: <pm> add <packages>`; `set runtime`: dependency, script, `tsconfig.json`, `biome.json` and `.gitignore` changes). Also printed as plain lines.
- `warnings`: from `set runtime`, for installed providers the new runtime does not support (every capability, including cache, queue, storage and mail, with a `Switch with: kivo add <capability> --provider <name>` suggestion) and for `wrangler.jsonc` bindings or vars that `--force` would delete. Also printed as `warning:` on stderr. Exit stays `0`.

 `--json` with `--force` requires `--yes`.

## Manifest

`.kivo/manifest.json` is committed. It marks the project root and is the source of truth for generation.

```json
{
  "version": 1,
  "kivo": "0.6.0",
  "runtime": "cloudflare-workers | node",
  "validation": "zod",
  "modules": {
    "products": {
      "entity": "Products",
      "controllers": [],
      "useCases": [],
      "ports": [],
      "adapters": [],
      "resource": { "entity": "Products", "validation": "zod", "tests": true, "crud": true, "adapter": "memory", "protected": false }
    }
  },
  "capabilities": {
    "config": { "provider": "zod" },
    "cors": { "provider": "hono" },
    "logger": { "provider": "console" },
    "rate-limit": { "provider": "memory" }
  },
  "files": { "src/modules/products/products.module.ts": "sha256:..." },
  "starter": { "src/app.ts": "sha256:..." }
}
```

- `modules`: inputs per module (ports, use cases with their `uses`, adapters with their `port`, controllers). `resource` appears only for `g resource` modules.
- `capabilities`: installed capabilities by name, each with its `provider` and optional `options`. Optional in old manifests (defaults to `{}`).
- `jobs`, `schedules`, `listeners`: generated jobs (`name`), scheduled tasks (`name`, `cron`) and event listeners (`name`, `event`). Empty by default, v0.3 manifests parse without them.
- `httpClients`: named http clients from `g http-client` (`name`, `baseUrl`). Optional, absent until the first one.
- `websockets`: sockets from `g websocket` (`name`, `protected` when generated with `--protected`). Optional, absent until the first one.
- `mcpTools`: MCP tools from `g mcp-tool` (`name`). Optional, absent until the first one.
- Unknown fields and another `version` are refused (exit `2`): a newer Kivo probably wrote them, and an older one would drop them on the next write. Update the CLI.
- `kivo`: the newest CLI version that wrote to the project. An older CLI refuses to run (exit `2`), because it would put its older templates back.
- `files`: SHA-256 of every generated file, computed after formatting.
- `starter`: SHA-256 of the files `kivo create` writes once and leaves to you, such as `src/app.ts` and `tsconfig.json`. Only `kivo update` looks at them: edit or delete them freely.
- Output is a pure function of these inputs, so reruns are idempotent. Do not edit by hand except to resolve drift.

## Conflicts, drift and safety

Per file, comparing disk with the manifest hash:

| State | Result |
| --- | --- |
| Not on disk | `create` |
| In manifest, hash matches, render identical | `skip` (up to date) |
| In manifest, hash matches, render changed | `update` |
| In manifest, hash differs (you edited it), render same as when Kivo wrote it | `keep`, your file stays. `--force` restores the original after confirmation |
| In manifest, hash differs (you edited it), render changed | conflict, exit `3`, diff shown. `--force` overwrites after confirmation |
| Not in manifest, content differs | conflict, never overwritten, even with `--force` |
| Not in manifest, content identical to render | `skip` (adopted) |
| In manifest but missing on disk | drift, exit `4`. Restore it (`git checkout`), `kivo remove module <name>`, or drop its manifest entry |
| A [Docker file](commands.md#deploy) you edited or deleted, in a command other than `add deploy` | `skip`, your version stays. A warning if you edited it and its template changed |

- Any conflict aborts the run: nothing is written. `kivo update` is the exception, see [update](commands.md#update).
- Apply is atomic: temp file plus rename per file, hashes re-checked right before writing (a concurrent change becomes a `changed during apply, retry` conflict), and any failure rolls back all files and the manifest.
- Paths are checked against traversal, absolute paths and symlinks that resolve outside the project.
- Kivo never edits files it did not generate. `src/app.ts` and `src/env.ts` are yours. On `cloudflare-workers`, `src/index.ts` and `src/handlers.generated.ts` are managed: the entry re-exports `handlers`, which holds `fetch` plus the `queue` and `scheduled` handlers contributed by installed capabilities (only `fetch` until async capabilities exist). v0.3 projects get both through the next plan; an edited `src/index.ts` is a conflict. On `node`, `src/index.ts` is yours.
- `--force` needs a TTY or `--yes`. It cannot override unmanaged files.

## Formatter detection

Generated content is formatted before it is hashed and written:

1. Biome, if `biome.json` or `biome.jsonc` exists and `node_modules/.bin/biome` is installed.
2. Prettier, if a Prettier config (`.prettierrc*`, `prettier.config.*` or `package.json#prettier`) exists and `node_modules/.bin/prettier` is installed.
3. Otherwise no formatting. `.prisma` files, `Dockerfile` and `.dockerignore` are never formatted.

Run your package manager install first, or Kivo will skip the formatter.

## Generated layout

Real output of:

```bash
kivo create demo
cd demo
kivo g resource products --entity product --crud
kivo g module billing
kivo g port billing/payment-gateway
kivo g use-case billing/charge-customer --uses payment-gateway
kivo g adapter billing/stripe-gateway --port payment-gateway
kivo g controller billing
kivo g listener user-created            # needs events
kivo g job send-welcome                 # needs queue
kivo g schedule cleanup --cron "0 * * * *"  # needs scheduler
kivo g http-client github --base-url https://api.github.com  # needs http
kivo g websocket chat                   # needs websocket
kivo g websocket account --protected    # needs websocket and auth
kivo g mcp-tool lookup-order            # needs mcp
kivo add config --provider zod
kivo add cors --provider hono
kivo add logger --provider console
kivo add rate-limit --provider memory
kivo add cache --provider memory
kivo add cache --provider kv           # workers only, needs config
kivo add cache --provider redis        # node only, needs config
kivo add db --provider drizzle-sqlite   # node only
kivo add db --provider drizzle-postgres # node only
kivo add db --provider drizzle-d1       # workers only
kivo add db --provider prisma           # node only
kivo add auth --provider better-auth    # needs config and db
kivo add mail --provider resend         # needs config
kivo add mail --provider smtp           # node only, needs config
kivo add storage --provider s3          # needs config
kivo add storage --provider r2-binding  # workers only, needs config
kivo add storage --provider fs          # node only, needs config
kivo add events --provider memory
kivo add queue --provider memory
kivo add queue --provider cloudflare-queues  # workers only, needs config
kivo add queue --provider bullmq        # node only, needs config
kivo add scheduler --provider native
kivo add resilience --provider native
kivo add http --provider fetch          # needs config, retries + breaker with resilience
kivo add telemetry --provider otel      # needs config
kivo add ai --provider anthropic         # needs config, ANTHROPIC_API_KEY in production, retries 429/529 with resilience
kivo add ai --provider workers-ai        # workers only, needs config, AI binding in wrangler.jsonc
kivo add websocket --provider hono
kivo add websocket --provider durable-objects   # workers only, REQUIRED wrangler binding + migration
kivo add mcp --provider hono            # needs config, bearer + AuthUser when auth is installed
kivo add deploy --provider docker       # node only
```

```text
demo/
├── .kivo/
│   └── manifest.json                      source of truth, file hashes
├── src/
│   ├── index.ts                           runtime entry (Workers or Node)
│   ├── worker.ts                          kivo add queue --provider bullmq (node)
│   ├── handlers.generated.ts              managed Workers handlers (fetch, queue, scheduled)
│   ├── env.ts                             env type (runtime-specific)
│   ├── app.ts                             Hono app, /health, mounts modules
│   ├── app.test.ts
│   ├── config.ts                          kivo add config
│   ├── middleware.generated.ts            managed registry of installed middleware (kivo add)
│   ├── modules.generated.ts               managed registry, exports AppType
│   ├── modules/
│   │   ├── products/                      g resource --crud
│   │   │   ├── products.module.ts         wiring: adapters -> use cases -> controller
│   │   │   ├── domain/
│   │   │   │   ├── entities/product.entity.ts
│   │   │   │   └── ports/product-repository.port.ts
│   │   │   ├── application/use-cases/
│   │   │   │   ├── list-products.use-case.ts (+ .test.ts)
│   │   │   │   ├── get-product.use-case.ts (+ .test.ts)
│   │   │   │   ├── create-product.use-case.ts (+ .test.ts)    --crud
│   │   │   │   ├── update-product.use-case.ts (+ .test.ts)    --crud
│   │   │   │   └── delete-product.use-case.ts (+ .test.ts)    --crud
│   │   │   └── adapters/
│   │   │       ├── inbound/products.controller.ts (+ .test.ts)
│   │   │       └── outbound/in-memory-product-repository.adapter.ts
│   │   └── billing/                       g module + building blocks
│   │       ├── billing.module.ts
│   │       ├── domain/ports/payment-gateway.port.ts
│   │       ├── application/use-cases/charge-customer.use-case.ts
│   │       └── adapters/
│   │           ├── inbound/billing.controller.ts
│   │           └── outbound/stripe-gateway.adapter.ts
│   ├── jobs.generated.ts                  kivo add queue, g job
│   ├── jobs/                              g job
│   │   ├── send-welcome.job.ts
│   │   └── send-welcome.job.test.ts
│   ├── schedules.generated.ts             kivo add scheduler, g schedule
│   ├── schedules/                         g schedule
│   │   ├── cleanup.schedule.ts
│   │   └── cleanup.schedule.test.ts
│   ├── events.generated.ts                kivo add events, g listener
│   ├── events/                            g listener
│   │   └── user-created.event.ts
│   ├── listeners/                         g listener
│   │   ├── user-created.listener.ts
│   │   └── user-created.listener.test.ts
│   ├── mcp.generated.ts                   kivo add mcp, g mcp-tool
│   ├── mcp/                               g mcp-tool
│   │   ├── lookup-order.tool.ts
│   │   └── lookup-order.tool.test.ts
│   └── shared/                            kivo add
│       ├── ports/
│       │   ├── cache.port.ts
│       │   ├── logger.port.ts
│       │   ├── rate-limit.port.ts
│       │   ├── telemetry.port.ts          kivo add telemetry
│       │   ├── event-bus.port.ts          kivo add events
│       │   ├── queue.port.ts              kivo add queue
│       │   ├── storage.port.ts            kivo add storage
│       │   ├── http.port.ts               kivo add http
│       │   └── language-model.port.ts     kivo add ai
│       │   └── mcp.port.ts                kivo add mcp
│       ├── adapters/
│       │   ├── console-logger.adapter.ts  pino-logger.adapter.ts with --provider pino (node), adds trace_id and span_id with telemetry
│       │   ├── memory-cache.adapter.ts    (+ .test.ts)
│       │   ├── memory-event-bus.adapter.ts (+ .test.ts) kivo add events
│       │   ├── memory-queue.adapter.ts    (+ .test.ts) kivo add queue
│       │   ├── cloudflare-queue.adapter.ts (+ .test.ts) kivo add queue --provider cloudflare-queues
│       │   ├── memory-rate-limit.adapter.ts
│       │   ├── fetch-http.adapter.ts      (+ .test.ts) kivo add http
│       │   ├── anthropic-language-model.adapter.ts (+ .test.ts) kivo add ai (workers-ai-language-model.adapter.ts with --provider workers-ai)
│       │   ├── otel-telemetry.adapter.ts  (+ .test.ts) kivo add telemetry
│       │   └── s3-storage.adapter.ts      (+ .test.ts) kivo add storage (r2-storage.adapter.ts with --provider r2-binding, fs-storage.adapter.ts with --provider fs)
│       ├── cache/
│       │   └── client.ts                  getCache(env)
│       ├── events/
│       │   └── client.ts                  getEventBus(env), kivo add events
│       ├── mail/
│       │   └── client.ts                  getMailer(env), kivo add mail
│       ├── storage/
│       │   └── client.ts                  getStorage(env), kivo add storage
│       ├── queue/
│       │   ├── client.ts                  getQueue(env), kivo add queue
│       │   └── dispatch.ts                dispatchJob, kivo add queue
│       ├── scheduler/
│       │   └── client.ts                  getScheduler(env), kivo add scheduler
│       ├── resilience/
│       │   └── retry.ts, timeout.ts, circuit-breaker.ts, errors.ts, index.ts (+ resilience.test.ts)  kivo add resilience
│       ├── http/
│       │   └── client.ts                  getHttpClient(env, name?), kivo add http, g http-client
│       ├── ai/
│       │   ├── client.ts                  getLanguageModel(env), kivo add ai
│       │   ├── retry.ts                   withAiRetry(model), only with resilience
│       │   ├── sse.ts                     streamTextSse(c, deltas)
│       │   └── fake-model.ts              createFakeLanguageModel()
│       ├── websocket/
│       │   └── client.ts, scope.ts, session.ts, socket.ts (+ session.test.ts), room.ts with durable-objects  getBroadcaster(env, name), kivo add websocket
│       ├── mcp/
│       │   └── server.ts                  handleMcpRequest (+ server.test.ts), kivo add mcp
│       ├── telemetry/
│       │   ├── client.ts                  getTelemetry(env), kivo add telemetry
│       │   ├── tracing.ts                 (+ memory-exporter.ts, tracing.test.ts) with queue, scheduler, events or http
│       │   ├── http.ts                    (+ http.test.ts) with http
│       │   ├── websocket.ts               (+ websocket.test.ts) with websocket
│       │   ├── ai.ts                      (+ ai.test.ts) with ai
│       │   └── mcp.ts                     (+ mcp.test.ts) with mcp
│       └── middleware/
│           ├── cors.middleware.ts
│           ├── logger.middleware.ts
│           ├── rate-limit.middleware.ts
│           ├── mcp.middleware.ts          kivo add mcp
│           ├── origin.middleware.ts       kivo add mcp, or websocket with auth
│           └── telemetry.middleware.ts    kivo add telemetry
├── Dockerfile, .dockerignore, compose.yaml   kivo add deploy --provider docker (node)
├── AGENTS.md                              guide for coding agents
├── CLAUDE.md                              imports AGENTS.md
├── worker-configuration.d.ts              Workers only, stub, regenerate with wrangler types
├── wrangler.jsonc                         Workers only
├── biome.json
├── tsconfig.json
├── vitest.config.ts
├── package.json
└── .gitignore
```

Created with `--runtime node`, the tree is the same without `worker-configuration.d.ts` and `wrangler.jsonc`. `src/index.ts` starts `@hono/node-server`, `src/env.ts` types `HttpBindings`, and `config.ts`, `cors.middleware.ts` and `rate-limit.middleware.ts` render their node variants (`process.env`, socket address). A fresh project has no `config.ts` or `shared/`, and its `middleware.generated.ts` registers no middleware.

Only folders with files are created. Domain and application code use web APIs only, no `node:*` or Cloudflare types.
