import { AGENTS_PATH, agentsMd, CLAUDE_PATH, claudeMd } from './agents-templates.js'
import { MIDDLEWARE_PATH, renderMiddlewareRegistry } from './capabilities.js'
import {
  HANDLERS_PATH,
  handlersFile,
  hasEntryHandlers,
  WORKERS_ENTRY_PATH,
  workersEntryFile,
} from './entry-handlers-templates.js'
import { ENV_PATH, renderEnv } from './env-templates.js'
import { MANIFEST_PATH, type Manifest } from './manifest.js'
import { hashContents, REGISTRY_PATH, renderRegistry } from './render.js'
import { compatibilityDate, versions } from './versions.js'

export type StarterOptions = { name: string; manifest: Manifest; packageManager?: string }

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`

const validationDependencies = ({ manifest }: StarterOptions) =>
  manifest.validation === 'zod'
    ? { '@hono/zod-validator': versions.honoZodValidator, zod: versions.zod }
    : {}

export const workersScripts = {
  dev: 'wrangler dev',
  deploy: 'wrangler deploy --var APP_ENV:production',
  typecheck: 'tsc --noEmit',
  test: 'vitest run',
  'cf-typegen': 'wrangler types --env-interface CloudflareBindings --include-runtime=false',
  postinstall: 'wrangler types --env-interface CloudflareBindings --include-runtime=false',
}

export const nodeScripts = {
  dev: 'tsx watch src/index.ts',
  build:
    'esbuild src/index.ts --bundle --platform=node --format=esm --packages=external --outfile=dist/index.js',
  start: 'node dist/index.js',
  typecheck: 'tsc --noEmit',
  test: 'vitest run',
}

const workersPackageJson = (options: StarterOptions) =>
  json({
    name: options.name,
    version: '0.0.0',
    private: true,
    type: 'module',
    scripts: workersScripts,
    dependencies: { hono: versions.hono, ...validationDependencies(options) },
    devDependencies: {
      '@biomejs/biome': versions.biome,
      '@cloudflare/workers-types': versions.workersTypes,
      typescript: versions.typescript,
      vitest: versions.vitest,
      wrangler: versions.wrangler,
    },
  })

const nodePackageJson = (options: StarterOptions) =>
  json({
    name: options.name,
    version: '0.0.0',
    private: true,
    type: 'module',
    scripts: nodeScripts,
    dependencies: {
      '@hono/node-server': versions.honoNodeServer,
      hono: versions.hono,
      ...validationDependencies(options),
    },
    devDependencies: {
      '@biomejs/biome': versions.biome,
      '@types/node': versions.nodeTypes,
      esbuild: versions.esbuild,
      tsx: versions.tsx,
      typescript: versions.typescript,
      vitest: versions.vitest,
    },
  })

const wranglerJsonc = ({ name }: StarterOptions) =>
  json({
    $schema: 'node_modules/wrangler/config-schema.json',
    name,
    main: 'src/index.ts',
    compatibility_date: compatibilityDate,
  })

const tsconfig = () =>
  json({
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      lib: ['ES2022'],
      types: ['@cloudflare/workers-types'],
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      isolatedModules: true,
      verbatimModuleSyntax: true,
    },
    include: ['src', 'worker-configuration.d.ts', 'vitest.config.ts'],
  })

const nodeTsconfig = () =>
  json({
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      lib: ['ES2022'],
      types: ['node'],
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      isolatedModules: true,
      verbatimModuleSyntax: true,
    },
    include: ['src', 'vitest.config.ts'],
  })

const biomeJson = (runtime: Manifest['runtime']) =>
  json({
    $schema: `https://biomejs.dev/schemas/${versions.biome}/schema.json`,
    vcs: { enabled: true, clientKind: 'git', useIgnoreFile: true },
    files: {
      includes:
        runtime === 'node'
          ? ['**', '!dist', '!drizzle']
          : ['**', '!worker-configuration.d.ts', '!drizzle'],
    },
    formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
    javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
    linter: { enabled: true, rules: { preset: 'recommended' } },
    json: { formatter: { expand: 'always' } },
    assist: { actions: { source: { organizeImports: 'on' } } },
  })

const vitestConfig = () => `import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: { include: ['src/**/*.test.ts'] },
})
`

// pnpm 11 and later fail the install when a dependency has a build script nobody approved.
// pnpm 9, still the default in Cloudflare's builds, rejects a workspace file without packages.
const pnpmWorkspace = (runtime: Manifest['runtime']) => `packages:
  - .
allowBuilds:
  esbuild: true
${runtime === 'node' ? '' : '  workerd: true\n'}`

const nodeGitignore = () => `node_modules
.env
dist
*.db
*.db-journal
*.db-wal
*.db-shm
`

const gitignore = () => `node_modules
.wrangler
.dev.vars
dist
`

const workerConfigurationStub = () => `/* eslint-disable */
// Generated by Wrangler by running \`wrangler types --include-runtime=false --env-interface=CloudflareBindings\` (hash: stub)
interface CloudflareBindings {}
`

export const NODE_ENTRY_PATH = 'src/index.ts'

export const nodeIndexTs = (manifest?: Manifest) => {
  const scheduled = Boolean(manifest?.capabilities.scheduler)
  const traced = Boolean(manifest?.capabilities.telemetry)
  const sockets = Boolean(manifest?.capabilities.websocket)
  return `import { serve } from '@hono/node-server'
import { app } from './app'${scheduled ? "\nimport { startScheduler } from './shared/scheduler/client'" : ''}${traced ? "\nimport { startTelemetry } from './shared/telemetry/client'" : ''}${sockets ? "\nimport { websocketServer } from './shared/websocket/client'" : ''}

const port = Number(process.env.PORT ?? 3000)

${traced ? 'startTelemetry()\n\n' : ''}serve({ fetch: app.fetch, port${sockets ? ', websocket: { server: websocketServer }' : ''} }, (info) => {
  console.log(\`Listening on http://localhost:\${info.port}\`)
})
${scheduled ? '\nstartScheduler()\n' : ''}`
}

const appTs = () => `import { Hono } from 'hono'
import type { AppEnv } from './env'
import { applyMiddleware } from './middleware.generated'
import { modules } from './modules.generated'

export const app = applyMiddleware(new Hono<AppEnv>())
  .route('/', modules)
  .get('/health', (c) => c.json({ status: 'ok' }))

export type AppType = typeof app
`

const appTestTs = () => `import { describe, expect, it } from 'vitest'
import { app } from './app'

describe('GET /health', () => {
  it('returns status ok', async () => {
    const response = await app.request('/health')

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'ok' })
  })
})
`

const edgeFiles = (options: StarterOptions): Record<string, string> =>
  options.manifest.runtime === 'node'
    ? {
        '.gitignore': nodeGitignore(),
        'package.json': nodePackageJson(options),
        'tsconfig.json': nodeTsconfig(),
        [ENV_PATH]: renderEnv(options.manifest),
        'src/index.ts': nodeIndexTs(options.manifest),
      }
    : {
        '.gitignore': gitignore(),
        'package.json': workersPackageJson(options),
        'tsconfig.json': tsconfig(),
        'worker-configuration.d.ts': workerConfigurationStub(),
        'wrangler.jsonc': wranglerJsonc(options),
        [ENV_PATH]: renderEnv(options.manifest),
        'src/index.ts': workersEntryFile(),
      }

const starterFiles = (options: StarterOptions): Record<string, string> => ({
  [AGENTS_PATH]: agentsMd(),
  [CLAUDE_PATH]: claudeMd(),
  'biome.json': biomeJson(options.manifest.runtime),
  'vitest.config.ts': vitestConfig(),
  'src/app.test.ts': appTestTs(),
  'src/app.ts': appTs(),
  ...edgeFiles(options),
  ...(options.packageManager === 'pnpm'
    ? { 'pnpm-workspace.yaml': pnpmWorkspace(options.manifest.runtime) }
    : {}),
})

// Wrangler rewrites this one on every install.
const NOT_RECORDED = ['worker-configuration.d.ts']

export const recordedStarter = (options: StarterOptions): Record<string, string> =>
  Object.fromEntries(
    Object.entries(starterFiles(options)).filter(([path]) => !NOT_RECORDED.includes(path)),
  )

export function renderStarter(options: StarterOptions): Record<string, string> {
  const entry: Record<string, string> = hasEntryHandlers(options.manifest)
    ? { [HANDLERS_PATH]: handlersFile([]), [WORKERS_ENTRY_PATH]: workersEntryFile() }
    : {}
  const managed: Record<string, string> = {
    [REGISTRY_PATH]: renderRegistry(options.manifest),
    [MIDDLEWARE_PATH]: renderMiddlewareRegistry(options.manifest),
    ...entry,
  }
  const hashes = (files: Record<string, string>) =>
    Object.fromEntries(Object.entries(files).map(([path, c]) => [path, hashContents(c)]))
  const once = Object.entries(recordedStarter(options)).filter(([path]) => !(path in managed))
  const manifest = {
    ...options.manifest,
    files: { ...options.manifest.files, ...hashes(managed) },
    starter: hashes(Object.fromEntries(once)),
  }
  return { [MANIFEST_PATH]: json(manifest), ...starterFiles(options), ...managed }
}

const RUNTIME_FILES = [ENV_PATH, 'src/index.ts', 'wrangler.jsonc']

export function runtimeFiles(options: StarterOptions): Record<string, string> {
  return Object.fromEntries(
    Object.entries(edgeFiles(options)).filter(([path]) => RUNTIME_FILES.includes(path)),
  )
}
