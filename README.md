# Kivo

Development-time CLI that scaffolds [Hono](https://hono.dev) + TypeScript projects organized by hexagonal architecture. Structure your code. Keep your freedom.

- Generated apps run on plain Hono. **No Kivo runtime dependency**, no DI container, no decorators, no classes. Just factory functions and Hono routers.
- Presets: Cloudflare Workers (default) and Node (`--runtime node`), switchable later with `kivo set runtime <x>`. Bun and Deno are planned.
- Generation is safe: preview with `--dry-run`, edited files are never silently overwritten, writes are atomic with rollback, reruns change nothing.

## Quick start

```bash
pnpm dlx @tiagokriok/kivo create my-api   # or: pnpm create kivo my-api, npm create kivo@latest my-api
cd my-api
pnpm dev                     # wrangler dev, GET /health
```

Generate code with the `kivo` CLI (package `@tiagokriok/kivo`). It is not a dependency of the generated app, so run it through your package runner:

```bash
pnpm dlx @tiagokriok/kivo g resource products --crud
pnpm test
```

Packages are not published yet (version `0.0.0`). To try them now, build this repo (see [Development](#development)) and run `node packages/cli/dist/bin.js create my-api` (or `node packages/create-kivo/dist/bin.js my-api`).

## Core concepts

- **Module:** a feature folder under `src/modules/<name>` with `domain/`, `application/` and `adapters/`, exposing a `create<Name>Module()` that returns a Hono router. Mounted at `/<name>` by `src/modules.generated.ts`.
- **Port / use case / adapter:** ports are plain `type`s, use cases are `createX({ deps })` factories returning `{ execute }`, outbound adapters implement ports, inbound adapters (controllers) are Hono routers.
- **Resource:** a ready module (entity, port, use cases, controller, in-memory adapter, tests). `--crud` adds create/update/delete.
- **Manifest:** `.kivo/manifest.json` marks the project root, records what Kivo generated and a hash of every generated file. Kivo only touches files it recorded.
- **Plan then apply:** every command renders in memory, plans `create | update | delete | skip | conflict`, then applies atomically.

## Project structure

After `kivo create my-api` and `kivo g resource products --entity product --crud`:

```text
my-api/
├── .kivo/manifest.json            what Kivo generated + file hashes
├── src/
│   ├── index.ts                   runtime entry (Workers or Node)
│   ├── env.ts                     bindings type
│   ├── app.ts                     Hono app, mounts modules
│   ├── modules.generated.ts       managed registry, exports AppType
│   └── modules/products/
│       ├── products.module.ts     wiring
│       ├── domain/
│       │   ├── entities/product.entity.ts
│       │   └── ports/product-repository.port.ts
│       ├── application/use-cases/ list, get, create, update, delete (+ tests)
│       └── adapters/
│           ├── inbound/products.controller.ts (+ test)
│           └── outbound/in-memory-product-repository.adapter.ts
└── wrangler.jsonc, tsconfig.json, biome.json, vitest.config.ts
```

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
```

Layout: `packages/cli` (`@tiagokriok/kivo`, binary `kivo`), `packages/create-kivo` (bootstrap and starter templates), `tests/` (unit, snapshot and integration tests).

## License

[MIT](LICENSE)
