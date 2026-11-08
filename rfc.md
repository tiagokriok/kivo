# RFC-001: Kivo CLI and Hexagonal Scaffolding Toolkit

- **Status:** Accepted (grilling session 2026-11-08)
- **Date:** 2026-10-30, revised 2026-11-08
- **Working name:** Kivo, published provisionally as `@tiagokriok/kivo`
- **Target:** Hono + TypeScript, web standards first; Cloudflare Workers preset first, Bun/Node/Deno later
- **Decision owner:** Tiago Carioca

## Executive summary

Kivo is an opinionated **development-time** toolkit with a code-generation CLI for Hono projects organized by hexagonal architecture. Generated applications run on Hono directly and **must not require a Kivo runtime dependency**. Explicit functional composition (factories), no DI container or decorators. Generated code follows web standards so it runs anywhere Hono runs; runtime-specific code is confined to two files.

**Positioning:** Structure your code. Keep your freedom.

## Goals

1. Scaffold a working, deployable TypeScript Hono app with a `cloudflare-workers` preset.
2. Generate feature modules (domain/application/adapters) without changing Hono's programming model.
3. Generators: `module`, `use-case`, `port`, `adapter`, `controller`, `resource`, plus `remove module`.
4. Register generated modules deterministically, without duplicate imports or routes, preserving Hono RPC types.
5. Generated output readable, editable, zero Kivo runtime dependency.
6. Validation chosen per project (default Zod), switchable.
7. Safe generated-code changes: preview, conflict detection, atomicity, idempotency.
8. Runtime portability: modules compile and test without Cloudflare types.

## Non-goals (v0.1)

- Alternative HTTP framework, routing abstraction, Hono fork, runtime Kivo core.
- DI container, reflect-metadata, decorators, classes in generated code.
- Generic base repository/service/controller classes.
- DB drivers, ORM, migrations, auth framework.
- Introspection or AST rewriting of user-authored code.
- CLI config file (`kivo.config.*`).
- Bun/Node/Deno presets, Valibot/ArkType recipes, D1/KV/R2 adapters (M4).

## Distribution

- Usage is personal first. Naming, npm scope and trademark are a separate track, **not** a release blocker.
- Packages: `create-kivo` (bootstrap) and the CLI (`@tiagokriok/kivo`, binary `kivo`). Max 2 publishable packages; no `@kivo/core`.

```bash
npm create kivo@latest my-api
kivo g module users
kivo g port users/user-repository
kivo g use-case users/create-user --uses user-repository
kivo g adapter users/d1-user-repository --port user-repository
kivo g controller users
kivo g resource products --entity product --crud --dry-run
kivo remove module products
kivo set validation valibot
kivo doctor
```

## Design principles

- **Hono-first:** native `Hono`, `app.route()`, handlers, middleware, validators.
- **Web standards:** `domain/` and `application/` use only Web APIs (`fetch`, `URL`, `Request`, `Response`, `crypto.randomUUID`). No `node:*`, `process`, `Buffer` in generated code.
- **Hexagonal by convention:** use cases depend on ports; outbound adapters implement ports; inbound adapters invoke use cases.
- **Factories, not classes:** `createGetUser({ userRepository })` returns `{ execute }`; ports are plain `type`s.
- **Explicit composition:** request-scoped deps built via `resolve(env)` closures; no injector.
- **Own your code:** Kivo never edits user-authored files.
- **Manifest is the source of truth:** generation is a pure function of manifest inputs.
- **No heuristics:** names used literally, dependencies passed explicitly.

## Repository layout

```text
kivo/
  packages/
    cli/                 # arg parsing, generators, plan/apply engine, manifest
    create-kivo/         # bootstrap executable
  templates/
    cloudflare-workers/  # starter preset
  fixtures/
  tests/
  docs/
  package.json
```

Toolchain: pnpm workspaces, Vitest, Node >= 22 LTS, `node:util` `parseArgs`, templates as TS template-literal functions (no EJS/Handlebars), build with plain `tsc`.

## Generated project layout

```text
my-api/
  .kivo/manifest.json
  src/
    index.ts                # runtime entry (Cloudflare-specific)
    env.ts                  # AppEnv (Cloudflare-specific)
    app.ts
    modules.generated.ts    # managed by Kivo
    modules/
      users/
        domain/{entities,ports}/
        application/use-cases/
        adapters/{inbound,outbound}/
        users.module.ts
  worker-configuration.d.ts # from `wrangler types`
  biome.json
  wrangler.jsonc
  package.json
  tsconfig.json
```

Only folders with files are created. The starter ships a health endpoint.

## Init (`create-kivo`)

Each prompt has a flag; `--yes` or no TTY accepts defaults.

| Prompt | Flag | Default |
| --- | --- | --- |
| Project name | positional | required |
| Package manager `npm\|pnpm\|yarn\|bun` | `--package-manager <pm>` | detected from `npm_config_user_agent`, else npm |
| Validation `zod\|none` | `--validation <x>` | `zod` |
| Install deps | `--skip-install` | yes |
| Init git | `--skip-git` | yes |

Git: `git init`; initial commit `chore: initial commit from create-kivo` only if git user is configured, otherwise warn. Runtime is not prompted (only `cloudflare-workers` in v0.1).

## Runtime boundary

- Cloudflare-specific code lives only in `src/env.ts` (`type AppEnv = { Bindings: CloudflareBindings }`) and `src/index.ts` (`export default app`).
- Modules, controllers, in-memory adapter depend on `AppEnv` only, never on Cloudflare types directly.
- `CloudflareBindings` generated by `wrangler types --env-interface CloudflareBindings` (scripts `cf-typegen` + `postinstall`), Wrangler version pinned.
- Changing runtime (M4) = swapping these two files' preset; modules untouched.
- Bindings read from `c.env` per request, never cached globally.

## Composition contract

```ts
// src/modules/users/users.module.ts
import { Hono } from 'hono'
import type { AppEnv } from '../../env'
import { createUsersController } from './adapters/inbound/users.controller'
import { createGetUser } from './application/use-cases/get-user.use-case'
import { createInMemoryUserRepository } from './adapters/outbound/in-memory-user-repository.adapter'

export function createUsersModule() {
  const userRepository = createInMemoryUserRepository()
  return new Hono<AppEnv>().route(
    '/',
    createUsersController(() => ({ getUser: createGetUser({ userRepository }) })),
  )
}
```

```ts
// src/modules/users/adapters/inbound/users.controller.ts
import { Hono } from 'hono'
import type { AppEnv } from '../../../../env'
import type { GetUser } from '../../application/use-cases/get-user.use-case'

type Services = { getUser: GetUser }

export function createUsersController(resolve: (env: AppEnv['Bindings']) => Services) {
  return new Hono<AppEnv>().get('/:id', async (c) => {
    const user = await resolve(c.env).getUser.execute(c.req.param('id'))
    return user ? c.json(user) : c.json({ error: 'Not found' }, 404)
  })
}
```

```ts
// src/modules.generated.ts (managed by Kivo CLI, do not edit)
import { Hono } from 'hono'
import type { AppEnv } from './env'
import { createUsersModule } from './modules/users/users.module'

export const modules = new Hono<AppEnv>().route('/users', createUsersModule())
```

```ts
// src/app.ts
import { Hono } from 'hono'
import type { AppEnv } from './env'
import { modules } from './modules.generated'

export const app = new Hono<AppEnv>().route('/', modules)
export type AppType = typeof app
```

A D1 adapter (M4) would be built inside `resolve(env)` from `env.DB`.

## CLI contract

`kivo generate <kind> <name> [options]`, alias `kivo g`.

| Kind | Output | Side effects |
| --- | --- | --- |
| `module users` | `users.module.ts` | Add to manifest, regenerate `modules.generated.ts` |
| `use-case users/create-user [--uses <port>]` | `application/use-cases/create-user.use-case.ts` | None |
| `port users/user-repository` | `domain/ports/user-repository.port.ts` | None |
| `adapter users/d1-user-repository [--port <port>]` | `adapters/outbound/d1-user-repository.adapter.ts` | None |
| `controller users` | `adapters/inbound/users.controller.ts` | Re-render module if intact, else print wiring snippet |
| `resource products [--entity product] [--crud]` | module, entity, port, list+get use cases, controller, in-memory adapter, tests | Register module |
| `remove module products` | deletes intact generated files | Update registry + manifest; edited files refused without `--force` |

Rules:

- **Names literal:** the given name is the module name and route path (`products` → `/products`). Entity defaults to the PascalCase name unchanged; override with `--entity`. No pluralization.
- **Explicit dependencies:** `--uses` / `--port` reference existing ports; missing port fails with an actionable message. Never created implicitly, never inferred.
- **`resource`:** list + get by id + in-memory adapter by default; `--crud` adds create/update/delete.
- **Name validation:** reject path traversal, absolute paths, reserved names; duplicate canonical names are conflicts.

Global options: `--dry-run`, `--json`, `--no-tests`, `--validation <x>`, `--force`, `--yes`, `--verify`, `--help`.

`kivo set validation <x>`: updates the manifest; affects future generation only.

`kivo doctor` (M4): reports Hono, runtime, TS setup, package manager, manifest drift, forbidden imports, Wrangler config. No edits.

## Validation

- Choices v0.1: `zod` (default, installs `zod` + `@hono/zod-validator`) and `none` (`c.req.json()` typed `unknown`). `valibot`, `arktype` in M4.
- Stored in manifest at init; `--validation` overrides per command; `kivo set validation` changes it.
- Only the chosen library is installed; `none` installs nothing.

## Manifest (`.kivo/manifest.json`)

Committed. Source of truth for generation.

```json
{
  "version": 1,
  "runtime": "cloudflare-workers",
  "validation": "zod",
  "modules": {
    "users": {
      "entity": "User",
      "controllers": ["users"],
      "useCases": [{ "name": "get-user", "uses": ["user-repository"] }],
      "ports": ["user-repository"],
      "adapters": [{ "name": "in-memory-user-repository", "port": "user-repository" }]
    }
  },
  "files": {
    "src/modules/users/users.module.ts": "sha256:..."
  }
}
```

- Hashes recorded **after** formatting.
- Marks the project root (no config file in v0.1).
- Rendering is a pure function of manifest inputs; files created by hand never enter generated wiring.

## Generator pipeline

1. **Parse** args.
2. **Discover** root (via manifest), package manager, formatter.
3. **Validate** names, flags, referenced ports, manifest vs disk (drift).
4. **Render** in memory from manifest inputs.
5. **Plan** `create | update | skip | conflict`.
6. **Preview** human diff or JSON; `--dry-run` stops here.
7. **Apply** recheck hashes, temp file + rename per file, in-memory backups, rollback all on error.
8. **Format** touched files with the project's formatter (Biome or Prettier if detected; none otherwise), then record hashes.
9. **Verify** only with `--verify`: run project `typecheck`. Failure exits `5`, no rollback.

```ts
type PlannedChange =
  | { type: 'create'; path: string; contents: string }
  | { type: 'update'; path: string; expectedSha256: string; contents: string }
  | { type: 'skip'; path: string; reason: string }
  | { type: 'conflict'; path: string; reason: string }
```

## Conflict policy

- File not in manifest: never touched, even with `--force`. Conflict.
- In manifest, hash matches, same render: skip (idempotent).
- In manifest, hash matches, new render: update.
- In manifest, hash differs (user edited): conflict with diff. `--force` shows diff, asks confirmation (`--yes` skips), overwrites. No TTY and no `--yes`: fail.
- Manifest lists a file missing on disk (drift): fail, suggest `kivo remove module` or restore.
- Path traversal / symlink escape: reject.

## Exit codes and JSON

| Code | Meaning |
| --- | --- |
| `0` | success or nothing to do |
| `1` | unexpected error |
| `2` | invalid usage (args, names, traversal) |
| `3` | conflict |
| `4` | manifest drift |
| `5` | verification failed |

`--json` always prints `{ ok, code, changes: PlannedChange[], errors }`, including on failure.

## Generated app tooling

- Vitest on Node. Domain/use cases tested with plain objects; controllers via Hono `app.request()`.
- `@cloudflare/vitest-pool-workers` deferred to M4 with D1/KV/R2 adapters.
- Biome for lint + format. Templates emit Biome-compatible style.
- Scripts: `dev`, `deploy`, `typecheck`, `test`, `cf-typegen`.
- No database or credentials required to run the starter.

## Test strategy (Kivo repo)

- **Unit:** naming, path validation, template rendering, manifest read/write, plan computation, conflict matrix, exit codes.
- **Snapshots:** init output and each generator, empty and populated projects.
- **Integration:** CLI in temp dir: init, `resource`, rerun (no changes), `tsc --noEmit`, `vitest`, `wrangler dev` smoke test, `wrangler deploy --dry-run`.
- **Portability:** generated modules compile and test without `@cloudflare/workers-types`; forbidden-import lint (`node:*`, `process`, `Buffer`) over all generated output.
- **Safety:** traversal, symlinks, malicious names, drift, concurrent edit (hash recheck), interrupted writes (rollback).

## Milestones

- **M1: Init.** `create-kivo` with prompts/flags, deployable starter, health endpoint, initial manifest.
- **M2: Core + `module`.** Plan/apply engine, manifest, `--dry-run`, conflicts, rollback, formatter integration, registry generation, `module` generator.
- **M3: Generators.** `port`, `use-case`, `adapter`, `controller`, `resource`, `remove module`, `set validation`.
- **M4: DX + presets.** `doctor`, `--json` polish, Valibot/ArkType, D1/KV/R2 adapters with pool-workers tests, Bun/Node/Deno presets.

## Release acceptance criteria

1. `create-kivo` scaffolds a Workers app that runs `wrangler dev` without modifications.
2. Generated app deploys to Workers and responds.
3. `kivo g resource users` creates a compilable, tested module and registers a route.
4. Running the same generator twice changes nothing.
5. `--dry-run` writes nothing and lists all planned changes.
6. User-edited or non-manifest files are never overwritten without `--force` + confirmation; non-manifest files never.
7. Zero Kivo runtime imports/dependencies in the generated app.
8. Only the chosen validation library is installed; `none` installs none. No DB library installed.
9. Domain/use cases and modules test without Hono runtime globals or Cloudflare types.
10. Hono RPC `AppType` infers routes of generated modules.

## Open items

- Final public name, npm scope, trademark (separate track).

## References

- Hono Cloudflare Workers: https://hono.dev/docs/getting-started/cloudflare-workers
- Hono App API: https://hono.dev/docs/api/hono
- Hono RPC: https://hono.dev/docs/guides/rpc
- Cloudflare Hono guide: https://developers.cloudflare.com/workers/framework-guides/web-apps/more-web-frameworks/hono/
