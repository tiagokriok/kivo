# @kivojs/cli

The `kivo` CLI: generates Hono + TypeScript hexagonal modules (ports, use cases, adapters, controllers, resources) into a project created by `kivo create` (or `create-kivo`). Development-time only, generated apps have no Kivo dependency.

To install it and create a project, follow the [Quick start](https://github.com/tiagokriok/kivo#quick-start). Then run it inside the project:

```bash
kivo g resource products --crud
```

Commands: `create <name>` (same as `create-kivo`, with `--runtime <cloudflare-workers|node>`), `generate` (`g`) `module | port | use-case | adapter | controller | resource | listener <event> | job <name> | schedule <name> --cron "<expr>" | http-client <name> --base-url <url> | websocket <name> | mcp-tool <name>` (`websocket` needs `websocket`, `listener` needs `events`, `job` needs `queue`, `schedule` needs `scheduler`, `http-client` needs `http`, `mcp-tool` needs `mcp`), `remove module`, `set validation`, `set runtime <cloudflare-workers|node>`, `update` (brings the project to the templates and package versions of this CLI, merging your edits), `add <capability> --provider <name>` (`cors`, `config`, `logger` with `console` or `pino` on node only, `auth` with `clerk`, `workos` or `better-auth` (needs `db`), `rate-limit`, `cache` with `memory`, `kv` (workers only, needs `config`) or `redis` (node only, needs `config`), `db` with `drizzle-sqlite`, `drizzle-postgres` or `prisma` on node only, `drizzle-d1` on workers only, `openapi` with `zod-openapi`, `mail` with `resend`, or `smtp` on node only (needs `config`), `storage` with `s3`, `r2-binding` on workers only, or `fs` on node only (needs `config`), `events` with `memory`, `queue` with `memory`, `cloudflare-queues` on workers only, or `bullmq` on node only (needs `config`), `scheduler` with `native`, `resilience` with `native`, `http` with `fetch` (needs `config`, retries and circuit breaker when `resilience` is installed), `telemetry` with `otel` (needs `config`, also traces `queue` jobs, `scheduler` tasks, `events` listeners and `http` calls with `traceparent`, `websocket` upgrades and messages, `ai` model calls (GenAI attributes, no prompts) and `mcp` tool calls, and adds `trace_id` and `span_id` to `logger` lines), `ai` with `anthropic`, or `workers-ai` on workers only (needs `config`, `LanguageModel` port with text, Zod-validated objects and streaming, SSE helper and a fake model, retries rate limits and overload when `resilience` is installed), `websocket` with `hono` (typed frames and in-memory rooms, shared across connections on Node only) or `durable-objects` on workers only (rooms shared across isolates through a Hibernation API Durable Object, needs a `wrangler.jsonc` binding and migration), `mcp` with `hono` (needs `config`, MCP server over stateless Streamable HTTP, guarded by the same bearer as protected routes and handing `AuthUser` to tools when `auth` is installed, never listed in the `openapi` document)). `g resource` takes `--adapter memory|db` and `--protected`. `g websocket <name> --protected` (needs `auth`) answers 401 to an upgrade without a valid bearer and hands `AuthUser` to the handler as `context.user`. With `logger` installed, sockets log connect, disconnect and rejected frames with the socket name. `set runtime` warns about installed providers the target runtime does not support and suggests an alternative. Flags: `--dry-run --verify --force --yes --json --help`.

On `cloudflare-workers` the entry `src/index.ts` re-exports the managed `src/handlers.generated.ts` (`fetch`, plus `queue` and `scheduled` once capabilities need them). The manifest also records `jobs`, `schedules`, `listeners`, `httpClients`, `websockets` and `mcpTools`.

Requires Node >= 22 and a `.kivo/manifest.json` in the project.

Docs: [Commands](https://github.com/tiagokriok/kivo/blob/main/docs/cli/commands.md), [Reference](https://github.com/tiagokriok/kivo/blob/main/docs/cli/reference.md), [repository README](https://github.com/tiagokriok/kivo#readme).

## License

[MIT](https://github.com/tiagokriok/kivo/blob/main/LICENSE)
