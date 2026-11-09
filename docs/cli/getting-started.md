# Getting started

## 1. Create a project

```bash
pnpm dlx @tiagokriok/kivo create my-api   # or: pnpm create kivo my-api
```

`kivo create` and `create-kivo` are equivalent. See [create-kivo](create-kivo.md) for flags. This writes the starter, installs dependencies and makes an initial git commit.

## 2. Run the `kivo` CLI

The CLI is `@tiagokriok/kivo` (binary `kivo`). Generated projects do not depend on it. Run it from inside the project (any subdirectory works, the root is the nearest ancestor with `.kivo/manifest.json`):

```bash
pnpm dlx @tiagokriok/kivo --help
```

Examples below write `kivo` for short.

## 3. Generate a resource

```bash
kivo g resource products --crud --dry-run   # preview, writes nothing
kivo g resource products --crud
pnpm typecheck && pnpm test
pnpm dev
```

This creates `src/modules/products/**`, registers the module in `src/modules.generated.ts` and records everything in the manifest. Routes: `GET /products`, `GET /products/:id`, `POST /products`, `PATCH /products/:id`, `DELETE /products/:id`.

Running the same command again prints `skip` for every file and changes nothing.

## 4. Add capabilities

```bash
kivo add config --provider zod
kivo add cors --provider hono
kivo add logger --provider console
kivo add rate-limit --provider memory
pnpm typecheck && pnpm test
```

Each capability generates code you own under `src/shared/` and registers middleware in `src/middleware.generated.ts`. Env such as `CORS_ORIGINS`, `RATE_LIMIT_MAX` and `APP_ENV` is validated by `src/config.ts`. See [`add`](commands.md#add).

### Data, auth and API docs

```bash
kivo add db --provider drizzle-d1          # workers (node: drizzle-sqlite | drizzle-postgres | prisma)
kivo add auth --provider better-auth       # or clerk | workos, better-auth needs db
kivo add openapi --provider zod-openapi    # /openapi.json and Swagger UI at /docs
kivo g resource notes --crud --adapter db --protected
```

`--adapter db` generates a database repository for the resource, `--protected` puts its routes behind `requireAuth` (documented with a bearer security scheme when `openapi` is installed). Kivo prints hints for dependencies, config and migrations and never runs them. See [`add`](commands.md#add), [`--adapter db`](commands.md#--adapter-db) and [`--protected`](commands.md#--protected).

To target Node, run `kivo create my-api --runtime node`, or switch later with `kivo set runtime node` and apply the printed hints. `logger --provider pino` is node only.

## 5. Build by hand

```bash
kivo g module users
kivo g port users/user-repository
kivo g use-case users/create-user --uses user-repository
kivo g adapter users/d1-user-repository --port user-repository
kivo g controller users
```

Use cases and adapters are stubs for you to fill in. Edit them freely. Kivo will refuse to overwrite them later unless you pass `--force`.

## 6. Remove

```bash
kivo remove module users
```

## Next

- [Commands](commands.md)
- [Safety, manifest, exit codes and JSON](reference.md)
