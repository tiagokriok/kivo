import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import {
  type CapabilityRegistry,
  capabilities,
  MIDDLEWARE_ORDER,
  type Provider,
  renderMiddlewareRegistry,
} from '../packages/cli/src/capabilities.js'
import { UsageError } from '../packages/cli/src/io.js'
import { type Manifest, manifestSchema } from '../packages/cli/src/manifest.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')
const MIDDLEWARE = 'src/middleware.generated.ts'
const CORS = 'src/shared/middleware/cors.middleware.ts'

async function makeProject() {
  const cwd = await makeTempDir()
  await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git'], { cwd })
  return join(cwd, 'my-api')
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })
const manifestOf = async (root: string) =>
  JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8'))
const append = async (path: string, text: string) =>
  writeFile(path, `${await readFile(path, 'utf8')}${text}`)

const honoProvider = capabilities.cors?.providers.hono as Provider

const baseManifest: Manifest = {
  version: 1,
  runtime: 'cloudflare-workers',
  validation: 'zod',
  modules: {},
  capabilities: {},
  files: {},
  jobs: [],
  schedules: [],
  listeners: [],
  httpClients: [],
  websockets: [],
  mcpTools: [],
}

describe('manifest capabilities', () => {
  it('parses old manifests without capabilities', () => {
    const { capabilities: _omitted, ...old } = baseManifest

    expect(manifestSchema.parse(old).capabilities).toEqual({})
  })
})

describe('middleware registry template', () => {
  const cases: Record<string, Manifest> = {
    empty: baseManifest,
    cors: { ...baseManifest, capabilities: { cors: { provider: 'hono' } } },
    'logger, config and cors': {
      ...baseManifest,
      capabilities: {
        config: { provider: 'zod' },
        cors: { provider: 'hono' },
        logger: { provider: 'console' },
      },
    },
  }

  it.each(Object.entries(cases))(
    'is byte-identical to biome format: %s',
    async (_name, manifest) => {
      const dir = await makeTempDir()
      await writeFile(
        join(dir, 'biome.json'),
        JSON.stringify({
          formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
          javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
        }),
      )
      const file = join(dir, 'middleware.ts')
      await writeFile(file, renderMiddlewareRegistry(manifest))

      await expect(run(biome, ['format', '--config-path', dir, file])).resolves.toBeDefined()
    },
  )

  it('sorts imports and passes biome check with two middleware installed', async () => {
    const loggerProvider: Provider = {
      ...honoProvider,
      middleware: { imports: ["import { logger } from 'hono/logger'"], call: 'logger()' },
    }
    const limiter: Provider = {
      ...honoProvider,
      middleware: { imports: ["import { limit } from 'aaa-limit'"], call: 'limit()' },
    }
    const registry: CapabilityRegistry = {
      'rate-limit': { providers: { hono: limiter } },
      cors: { providers: { hono: honoProvider } },
      logger: { providers: { hono: loggerProvider } },
    }
    const manifest: Manifest = {
      ...baseManifest,
      capabilities: {
        cors: { provider: 'hono' },
        logger: { provider: 'hono' },
        'rate-limit': { provider: 'hono' },
      },
    }
    const dir = await makeTempDir()
    await writeFile(
      join(dir, 'biome.json'),
      JSON.stringify({
        formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
        javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
        linter: { enabled: false },
        assist: { actions: { source: { organizeImports: 'on' } } },
      }),
    )
    const file = join(dir, 'middleware.ts')
    const rendered = renderMiddlewareRegistry(manifest, registry)
    await writeFile(file, rendered)

    await expect(run(biome, ['check', '--config-path', dir, file])).resolves.toBeDefined()
    expect(rendered.indexOf('logger()')).toBeLessThan(rendered.indexOf('app.use(corsMiddleware)'))
  })

  it('organizes imports like biome with the real logger, config and cors registry', async () => {
    const manifest: Manifest = {
      ...baseManifest,
      capabilities: {
        config: { provider: 'zod' },
        cors: { provider: 'hono' },
        logger: { provider: 'console' },
      },
    }
    const dir = await makeTempDir()
    await writeFile(
      join(dir, 'biome.json'),
      JSON.stringify({
        formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
        javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
        linter: { enabled: false },
        assist: { actions: { source: { organizeImports: 'on' } } },
      }),
    )
    const file = join(dir, 'middleware.ts')
    const rendered = renderMiddlewareRegistry(manifest)
    await writeFile(file, rendered)

    await expect(run(biome, ['check', '--config-path', dir, file])).resolves.toBeDefined()
    expect(rendered.indexOf('requestLogger(')).toBeLessThan(rendered.indexOf('corsMiddleware)'))
  })

  it('lists every registry capability in the middleware order', () => {
    const withMiddleware = Object.entries(capabilities).filter(([, capability]) =>
      Object.values(capability.providers).some((provider) => provider.middleware),
    )

    expect(withMiddleware.every(([name]) => MIDDLEWARE_ORDER.includes(name))).toBe(true)
  })

  it.each([
    ['not in the registry', { nope: { provider: 'hono' } }],
    ['with an unknown provider', { cors: { provider: 'nope' } }],
  ])('rejects an installed capability %s', (_label, installed) => {
    expect(() => renderMiddlewareRegistry({ ...baseManifest, capabilities: installed })).toThrow(
      UsageError,
    )
  })

  it('rejects an installed capability missing from the order', () => {
    const registry: CapabilityRegistry = {
      extra: { providers: { hono: honoProvider } },
    }

    expect(() =>
      renderMiddlewareRegistry(
        { ...baseManifest, capabilities: { extra: { provider: 'hono' } } },
        registry,
      ),
    ).toThrow(UsageError)
  })

  it('declares cors for the cloudflare-workers runtime', () => {
    expect(capabilities.cors?.providers.hono?.runtimes).toContain('cloudflare-workers')
  })
})

describe('create', () => {
  it('generates an empty middleware registry imported by app.ts', async () => {
    const root = await makeProject()

    expect(await readFile(join(root, MIDDLEWARE), 'utf8')).toContain('applyMiddleware')
    expect(await readFile(join(root, 'src/app.ts'), 'utf8')).toContain('./middleware.generated')
    const manifest = await manifestOf(root)
    expect(manifest.capabilities).toEqual({})
    expect(manifest.files[MIDDLEWARE]).toBeDefined()
  })
})

describe('kivo add cors --provider hono', () => {
  it('adds cors to manifest and registry', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'cors', '--provider', 'hono')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`update ${MIDDLEWARE}`)
    const registry = await readFile(join(root, MIDDLEWARE), 'utf8')
    expect(registry).toContain('app.use(corsMiddleware)')
    expect(await readFile(join(root, CORS), 'utf8')).toContain("import { cors } from 'hono/cors'")
    const manifest = await manifestOf(root)
    expect(manifest.capabilities).toEqual({ cors: { provider: 'hono' } })
    expect(Object.keys(manifest.files)).toContain(MIDDLEWARE)
  })

  it('rerun with the same provider changes nothing', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'cors', '--provider', 'hono')
    const before = await readFile(join(root, '.kivo/manifest.json'), 'utf8')

    const result = await kivo(root, 'add', 'cors', '--provider', 'hono')

    expect(result.code).toBe(0)
    expect(result.stdout).not.toMatch(/^(create|update|delete) /m)
    expect(await readFile(join(root, '.kivo/manifest.json'), 'utf8')).toBe(before)
  })

  it('--dry-run writes nothing', async () => {
    const root = await makeProject()
    const before = await readFile(join(root, MIDDLEWARE), 'utf8')

    const result = await kivo(root, 'add', 'cors', '--provider', 'hono', '--dry-run')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`update ${MIDDLEWARE}`)
    expect(await readFile(join(root, MIDDLEWARE), 'utf8')).toBe(before)
    expect((await manifestOf(root)).capabilities).toEqual({})
  })

  it('--json prints the envelope', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'cors', '--provider', 'hono', '--json')

    expect(result.code).toBe(0)
    expect(result.json).toMatchObject({
      ok: true,
      code: 0,
      changes: [
        { type: 'update', path: MIDDLEWARE },
        { type: 'create', path: CORS },
      ],
    })
  })

  it('--verify runs the typecheck', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'cors', '--provider', 'hono', '--verify')

    expect(result.code).toBe(0)
    expect(result.calls.some((call) => call.args.join(' ') === 'run typecheck')).toBe(true)
  })

  it('--verify failure exits 5', async () => {
    const root = await makeProject()

    const result = await runCli(['kivo', 'add', 'cors', '--provider', 'hono', '--verify'], {
      cwd: root,
      exec: (_cmd, args) => (args[0] === 'run' ? { code: 1, stdout: 'boom' } : undefined),
    })

    expect(result.code).toBe(5)
  })

  it('edited registry conflicts with exit 3 and --force --yes overwrites', async () => {
    const root = await makeProject()
    await append(join(root, MIDDLEWARE), '// mine\n')

    const blocked = await kivo(root, 'add', 'cors', '--provider', 'hono')
    expect(blocked.code).toBe(3)
    expect((await manifestOf(root)).capabilities).toEqual({})

    const forced = await kivo(root, 'add', 'cors', '--provider', 'hono', '--force', '--yes')
    expect(forced.code).toBe(0)
    expect(await readFile(join(root, MIDDLEWARE), 'utf8')).not.toContain('// mine')
    expect((await manifestOf(root)).capabilities).toEqual({ cors: { provider: 'hono' } })
  })

  it('regenerates a deleted middleware registry on rerun', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'cors', '--provider', 'hono')
    await rm(join(root, MIDDLEWARE))

    const result = await kivo(root, 'add', 'cors', '--provider', 'hono')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`create ${MIDDLEWARE}`)
    expect(await readFile(join(root, MIDDLEWARE), 'utf8')).toContain('app.use(corsMiddleware)')
  })

  it('rerun plans the unchanged registry as a skip', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'cors', '--provider', 'hono')

    const result = await kivo(root, 'add', 'cors', '--provider', 'hono', '--json')

    expect(result.json).toMatchObject({
      changes: [
        { type: 'skip', path: MIDDLEWARE },
        { type: 'skip', path: CORS },
      ],
    })
  })

  it('--json carries the install hint', async () => {
    const root = await makeProject()
    await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: {} }))

    const result = await kivo(root, 'add', 'cors', '--provider', 'hono', '--json')

    expect(result.json).toMatchObject({ hints: ['install: npm add hono'] })
  })

  it('--json omits hints when there are none', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'cors', '--provider', 'hono', '--json')

    expect(result.json).not.toHaveProperty('hints')
  })

  it('prints no install hint when hono is installed', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'cors', '--provider', 'hono')

    expect(result.stdout).not.toContain('install:')
  })

  it('prints an install hint when hono is missing', async () => {
    const root = await makeProject()
    await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: {} }))

    const result = await kivo(root, 'add', 'cors', '--provider', 'hono')

    expect(result.stdout).toContain('install: npm add hono')
  })
})

describe('kivo add validation', () => {
  it('rejects unknown capability', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'nope', '--provider', 'hono')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('unknown capability "nope"')
    expect(result.stderr).toContain('cors')
  })

  it('rejects unknown provider', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'cors', '--provider', 'nope')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('unknown provider "nope"')
    expect(result.stderr).toContain('hono')
  })

  it('rejects a provider incompatible with the runtime', async () => {
    const root = await makeProject()
    const registry: CapabilityRegistry = {
      cors: { providers: { hono: { ...honoProvider, runtimes: [] } } },
    }

    const result = await runCli(['kivo', 'add', 'cors', '--provider', 'hono'], {
      cwd: root,
      capabilities: registry,
    })

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('not supported on runtime')
  })

  it('requires a capability', async () => {
    const root = await makeProject()

    expect((await kivo(root, 'add')).code).toBe(2)
  })

  it('without --provider and no TTY exits 2 asking for --provider', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'cors')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('--provider')
    expect(result.stderr).toContain('hono')
  })

  it('--json without --provider exits 2 even in a TTY', async () => {
    const root = await makeProject()

    const result = await runCli(['kivo', 'add', 'cors', '--json'], {
      cwd: root,
      isTTY: true,
      stdin: Readable.from(['hono\n']),
    })

    expect(result.code).toBe(2)
  })

  it('--yes without --provider picks the first supported provider', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'cors', '--yes')

    expect(result.code).toBe(0)
    expect((await manifestOf(root)).capabilities).toEqual({ cors: { provider: 'hono' } })
  })

  it('--json --yes without --provider picks the first supported provider', async () => {
    const root = await makeProject()

    expect((await kivo(root, 'add', 'cors', '--json', '--yes')).code).toBe(0)
  })

  it('--json without --provider and no TTY exits 2', async () => {
    const root = await makeProject()

    expect((await kivo(root, 'add', 'cors', '--json')).code).toBe(2)
  })

  it('prompts with the supported providers in a TTY', async () => {
    const root = await makeProject()

    const result = await runCli(['kivo', 'add', 'cors'], {
      cwd: root,
      isTTY: true,
      stdin: Readable.from(['hono\n']),
    })

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Provider (hono)')
    expect((await manifestOf(root)).capabilities).toEqual({ cors: { provider: 'hono' } })
  })

  it('rejects flags that do not apply', async () => {
    const root = await makeProject()

    expect((await kivo(root, 'add', 'cors', '--provider', 'hono', '--crud')).code).toBe(2)
    expect((await kivo(root, 'g', 'module', 'users', '--provider', 'hono')).code).toBe(2)
    expect((await kivo(root, 'set', 'validation', 'none', '--provider', 'hono')).code).toBe(2)
  })

  it('lists add in --help', async () => {
    const root = await makeProject()

    expect((await kivo(root, '--help')).stdout).toContain('add <capability>')
  })
})

describe('swapping providers', () => {
  it('swaps through the plan and conflicts on edited files', async () => {
    const root = await makeProject()
    const registry: CapabilityRegistry = {
      cors: {
        providers: {
          hono: honoProvider,
          other: {
            ...honoProvider,
            middleware: { imports: [], call: 'cors({ origin: "x" })' },
          },
        },
      },
    }
    const add = (provider: string, ...flags: string[]) =>
      runCli(['kivo', 'add', 'cors', '--provider', provider, ...flags], {
        cwd: root,
        capabilities: registry,
      })

    await add('hono')
    const dry = await add('other', '--dry-run')
    expect(dry.code).toBe(0)
    expect(dry.stdout).toContain('would swap cors from hono to other')
    expect(dry.stdout).toContain(`update ${MIDDLEWARE}`)

    const swapped = await add('other')
    expect(swapped.code).toBe(0)
    expect((await manifestOf(root)).capabilities.cors.provider).toBe('other')
    expect(await readFile(join(root, MIDDLEWARE), 'utf8')).toContain('cors({ origin: "x" })')

    await append(join(root, MIDDLEWARE), '// mine\n')
    const blocked = await add('hono')
    expect(blocked.code).toBe(3)
    expect((await manifestOf(root)).capabilities.cors.provider).toBe('other')
  })
})

describe('v0.1 projects without the middleware registry', () => {
  it('creates the registry and hints to wire app.ts', async () => {
    const root = await makeProject()
    const manifest = await manifestOf(root)
    delete manifest.files[MIDDLEWARE]
    delete manifest.capabilities
    await writeFile(join(root, '.kivo/manifest.json'), JSON.stringify(manifest, null, 2))
    await rm(join(root, MIDDLEWARE))
    await writeFile(
      join(root, 'src/app.ts'),
      (await readFile(join(root, 'src/app.ts'), 'utf8'))
        .replace("import { applyMiddleware } from './middleware.generated'\n", '')
        .replace('applyMiddleware(new Hono<AppEnv>())', 'new Hono<AppEnv>()'),
    )

    const result = await kivo(root, 'add', 'cors', '--provider', 'hono')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`create ${MIDDLEWARE}`)
    expect(result.stdout).toContain('applyMiddleware')
    const rerun = await kivo(root, 'add', 'cors', '--provider', 'hono', '--json')
    expect(JSON.stringify((rerun.json as { hints: string[] }).hints)).toContain('applyMiddleware')
    expect(existsSync(join(root, MIDDLEWARE))).toBe(true)
    expect((await manifestOf(root)).capabilities).toEqual({ cors: { provider: 'hono' } })
  })
})

const LOGGER_FILES = [
  'src/shared/ports/logger.port.ts',
  'src/shared/adapters/console-logger.adapter.ts',
  'src/shared/middleware/logger.middleware.ts',
]

describe('kivo add logger --provider console', () => {
  it('generates port, adapter, middleware helper and wires the registry first', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'cors', '--provider', 'hono')

    const result = await kivo(root, 'add', 'logger', '--provider', 'console')

    expect(result.code).toBe(0)
    for (const path of LOGGER_FILES) {
      expect(result.stdout).toContain(`create ${path}`)
      expect(existsSync(join(root, path))).toBe(true)
    }
    const registry = await readFile(join(root, MIDDLEWARE), 'utf8')
    expect(registry).toContain('app.use(requestLogger(createConsoleLogger()))')
    expect(registry.indexOf('app.use(requestLogger(')).toBeLessThan(
      registry.indexOf('app.use(corsMiddleware)'),
    )
    const manifest = await manifestOf(root)
    expect(manifest.capabilities.logger).toEqual({ provider: 'console' })
    for (const path of [...LOGGER_FILES, MIDDLEWARE]) {
      expect(Object.keys(manifest.files)).toContain(path)
    }
  })

  it('port exposes the four levels and structured fields', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'logger', '--provider', 'console')

    const port = await readFile(join(root, LOGGER_FILES[0] as string), 'utf8')

    for (const level of ['debug', 'info', 'warn', 'error']) expect(port).toContain(level)
    expect(port).toContain('LogFields')
  })

  it('supports both runtimes', () => {
    expect(capabilities.logger?.providers.console?.runtimes).toEqual(['cloudflare-workers', 'node'])
  })

  it('rerun changes nothing and a deleted file is regenerated', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'logger', '--provider', 'console')
    const before = await readFile(join(root, '.kivo/manifest.json'), 'utf8')

    const again = await kivo(root, 'add', 'logger', '--provider', 'console')
    expect(again.stdout).not.toMatch(/^(create|update|delete) /m)
    expect(await readFile(join(root, '.kivo/manifest.json'), 'utf8')).toBe(before)

    await rm(join(root, LOGGER_FILES[1] as string))
    const restored = await kivo(root, 'add', 'logger', '--provider', 'console')
    expect(restored.stdout).toContain(`create ${LOGGER_FILES[1]}`)
  })

  it('--dry-run writes nothing', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'logger', '--provider', 'console', '--dry-run')

    expect(result.stdout).toContain(`create ${LOGGER_FILES[0]}`)
    expect(existsSync(join(root, LOGGER_FILES[0] as string))).toBe(false)
  })

  it('a rerun keeps an edited adapter', async () => {
    const root = await makeProject()
    const adapter = LOGGER_FILES[1] as string
    await kivo(root, 'add', 'logger', '--provider', 'console')
    await append(join(root, adapter), '// mine\n')

    const result = await kivo(root, 'add', 'logger', '--provider', 'console')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('logger is already installed with console')
    expect(result.stdout).toContain(`keep ${adapter}`)
    expect(await readFile(join(root, adapter), 'utf8')).toMatch(/\/\/ mine\n$/)
  })

  it('--verify runs the typecheck', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'logger', '--provider', 'console', '--verify')

    expect(result.code).toBe(0)
  })

  it('swapping to another provider removes the old adapter and keeps the port', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'logger', '--provider', 'console')
    const other: Provider = {
      runtimes: ['cloudflare-workers', 'node'],
      dependencies: [],
      middleware: {
        imports: ["import { requestLogger } from './shared/middleware/logger.middleware'"],
        call: 'requestLogger(createOtherLogger())',
      },
      files: () => ({
        [LOGGER_FILES[0] as string]: capabilities.logger?.providers.console?.files?.(baseManifest)[
          LOGGER_FILES[0] as string
        ] as string,
      }),
    }
    const registry: CapabilityRegistry = {
      logger: { providers: { ...capabilities.logger?.providers, other } },
    }

    const result = await runCli(['kivo', 'add', 'logger', '--provider', 'other'], {
      cwd: root,
      capabilities: registry,
    })

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain(`delete ${LOGGER_FILES[1]}`)
    expect(existsSync(join(root, LOGGER_FILES[0] as string))).toBe(true)
  })
})

describe('logger templates', () => {
  it.each(LOGGER_FILES)('is byte-identical to biome format: %s', async (path) => {
    const files = capabilities.logger?.providers.console?.files?.(baseManifest) ?? {}
    const dir = await makeTempDir()
    await writeFile(
      join(dir, 'biome.json'),
      JSON.stringify({
        formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
        javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
      }),
    )
    const file = join(dir, 'file.ts')
    await writeFile(file, files[path] ?? '')

    await expect(run(biome, ['format', '--config-path', dir, file])).resolves.toBeDefined()
  })
})

describe('console logger adapter behavior', () => {
  type Write = (message: string, fields?: Record<string, unknown>) => void

  async function loadAdapter() {
    const dir = await makeTempDir()
    const file = join(dir, 'console-logger.adapter.ts')
    const files = capabilities.logger?.providers.console?.files?.(baseManifest) ?? {}
    await writeFile(file, files[LOGGER_FILES[1] as string] ?? '')
    return (await import(file)) as { createConsoleLogger: () => Record<'error' | 'warn', Write> }
  }

  const lines = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.map((call) => JSON.parse(call[0] as string))

  it('serializes errors and bigints', async () => {
    const { createConsoleLogger } = await loadAdapter()
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})

    createConsoleLogger().error('boom', { err: new TypeError('bad'), big: 10n })

    const [entry] = lines(spy)
    spy.mockRestore()
    expect(entry).toMatchObject({
      level: 'error',
      message: 'boom',
      big: '10',
      err: { name: 'TypeError', message: 'bad' },
    })
    expect(typeof entry.err.stack).toBe('string')
  })

  it('never throws on circular fields', async () => {
    const { createConsoleLogger } = await loadAdapter()
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const circular: Record<string, unknown> = {}
    circular.self = circular

    expect(() => createConsoleLogger().warn('loop', circular)).not.toThrow()

    const [entry] = lines(spy)
    spy.mockRestore()
    expect(entry).toMatchObject({ level: 'warn', message: 'loop', fieldsError: 'unserializable' })
    expect(typeof entry.time).toBe('string')
  })
})

const PINO_ADAPTER = 'src/shared/adapters/pino-logger.adapter.ts'
const nodeProject = async () => {
  const cwd = await makeTempDir()
  await runCli(
    ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', '--runtime', 'node'],
    { cwd },
  )
  return join(cwd, 'my-api')
}

describe('kivo add logger --provider pino', () => {
  it('is node only and depends on pino', () => {
    const pino = capabilities.logger?.providers.pino
    expect(pino?.runtimes).toEqual(['node'])
    expect(pino?.dependencies).toEqual(['pino'])
  })

  it('exits 2 on cloudflare-workers and writes nothing', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'logger', '--provider', 'pino')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('provider "pino" for logger is not supported on runtime')
    expect(existsSync(join(root, PINO_ADAPTER))).toBe(false)
    expect((await manifestOf(root)).capabilities).toEqual({})
  })

  it('generates the adapter on node, wires the registry and hints the install', async () => {
    const root = await nodeProject()

    const result = await kivo(root, 'add', 'logger', '--provider', 'pino', '--json')

    expect(result.code, result.stderr).toBe(0)
    expect(result.json).toMatchObject({ hints: expect.arrayContaining(['install: npm add pino']) })
    for (const path of [LOGGER_FILES[0], PINO_ADAPTER, LOGGER_FILES[2]]) {
      expect(existsSync(join(root, path as string))).toBe(true)
    }
    const registry = await readFile(join(root, MIDDLEWARE), 'utf8')
    expect(registry).toContain('app.use(requestLogger(createPinoLogger()))')
    expect(registry).toContain("from './shared/adapters/pino-logger.adapter'")
    expect((await manifestOf(root)).capabilities.logger).toEqual({ provider: 'pino' })
  })

  it('prints the install hint in text mode', async () => {
    const root = await nodeProject()

    const result = await kivo(root, 'add', 'logger', '--provider', 'pino')

    expect(result.stdout).toContain('install: npm add pino')
  })

  it('swaps console to pino and back through the plan, keeping the port', async () => {
    const root = await nodeProject()
    await kivo(root, 'add', 'logger', '--provider', 'console')

    const toPino = await kivo(root, 'add', 'logger', '--provider', 'pino')
    expect(toPino.code, toPino.stderr).toBe(0)
    expect(toPino.stdout).toContain(`delete ${LOGGER_FILES[1]}`)
    expect(existsSync(join(root, LOGGER_FILES[1] as string))).toBe(false)
    expect(existsSync(join(root, LOGGER_FILES[0] as string))).toBe(true)

    const toConsole = await kivo(root, 'add', 'logger', '--provider', 'console')
    expect(toConsole.code, toConsole.stderr).toBe(0)
    expect(toConsole.stdout).toContain(`delete ${PINO_ADAPTER}`)
    expect(existsSync(join(root, LOGGER_FILES[1] as string))).toBe(true)
  })

  it('an edited pino adapter conflicts on swap with exit 3', async () => {
    const root = await nodeProject()
    await kivo(root, 'add', 'logger', '--provider', 'pino')
    await append(join(root, PINO_ADAPTER), '// mine\n')

    const result = await kivo(root, 'add', 'logger', '--provider', 'console')

    expect(result.code).toBe(3)
  })

  it('adapter template is byte-identical to biome format', async () => {
    const files =
      capabilities.logger?.providers.pino?.files?.({ ...baseManifest, runtime: 'node' }) ?? {}
    const dir = await makeTempDir()
    await writeFile(
      join(dir, 'biome.json'),
      JSON.stringify({
        formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
        javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
      }),
    )
    const file = join(dir, 'file.ts')
    await writeFile(file, files[PINO_ADAPTER] ?? '')

    await expect(run(biome, ['format', '--config-path', dir, file])).resolves.toBeDefined()
    expect(files[PINO_ADAPTER]).toContain('createPinoLogger')
  })
})
