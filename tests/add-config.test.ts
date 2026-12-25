import { execFile } from 'node:child_process'
import { readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { hashContents, renderManifestFiles } from '../packages/cli/src/render.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')
const CONFIG = 'src/config.ts'
const CORS = 'src/shared/middleware/cors.middleware.ts'
const MIDDLEWARE = 'src/middleware.generated.ts'

const runtimes = ['cloudflare-workers', 'node'] as const

async function makeProject(runtime: (typeof runtimes)[number], extra: string[] = []) {
  const cwd = await makeTempDir()
  await runCli(
    [
      'create-kivo',
      'my-api',
      '--yes',
      '--skip-install',
      '--skip-git',
      '--runtime',
      runtime,
      ...extra,
    ],
    { cwd },
  )
  return join(cwd, 'my-api')
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })
const read = (root: string, file: string) => readFile(join(root, file), 'utf8')
const manifestOf = async (root: string) => JSON.parse(await read(root, '.kivo/manifest.json'))

describe.each(runtimes)('kivo add config --provider zod (%s)', (runtime) => {
  it('generates src/config.ts and records the capability', async () => {
    const root = await makeProject(runtime)

    const result = await kivo(root, 'add', 'config', '--provider', 'zod')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`create ${CONFIG}`)
    const config = await read(root, CONFIG)
    expect(config).toContain("import { z } from 'zod'")
    expect(config).toContain('export function getConfig(')
    expect(config).toContain('CORS_ORIGINS')
    if (runtime === 'node') expect(config).toContain('process.env')
    else expect(config).not.toContain('process.env')
    const manifest = await manifestOf(root)
    expect(manifest.capabilities).toEqual({ config: { provider: 'zod' } })
    expect(Object.keys(manifest.files)).toContain(CONFIG)
  })

  it('config.ts passes biome check', async () => {
    const root = await makeProject(runtime)
    await kivo(root, 'add', 'config', '--provider', 'zod')

    await expect(
      run(biome, ['check', '--config-path', root, join(root, CONFIG)]),
    ).resolves.toBeDefined()
  })

  it('rerun changes nothing', async () => {
    const root = await makeProject(runtime)
    await kivo(root, 'add', 'config', '--provider', 'zod')
    const before = await read(root, '.kivo/manifest.json')

    const again = await kivo(root, 'add', 'config', '--provider', 'zod')

    expect(again.code).toBe(0)
    expect(again.stdout).not.toMatch(/^(create|update|delete) /m)
    expect(await read(root, '.kivo/manifest.json')).toBe(before)
  })

  it('rejects validation none with exit 2 and a hint', async () => {
    const root = await makeProject(runtime, ['--validation', 'none'])

    const result = await kivo(root, 'add', 'config', '--provider', 'zod')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('config requires validation zod')
    expect(result.stderr).toContain('kivo set validation zod')
    expect((await manifestOf(root)).capabilities).toEqual({})
  })

  it('--json carries the zod install hint when zod is missing', async () => {
    const root = await makeProject(runtime)
    await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: {} }))

    const result = await kivo(root, 'add', 'config', '--provider', 'zod', '--json')

    expect(result.json).toMatchObject({
      hints: ['install: npm add zod', expect.stringContaining('APP_ENV=production')],
    })
  })

  it('reads production from NODE_ENV on node only, and an explicit APP_ENV wins', async () => {
    const root = await makeProject(runtime)
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await symlink(join(import.meta.dirname, '../node_modules'), join(root, 'node_modules'))
    const { getConfig } = (await import(join(root, CONFIG))) as {
      getConfig: (env: Record<string, string>) => { appEnv: string }
    }

    expect(getConfig({}).appEnv).toBe('development')
    expect(getConfig({ NODE_ENV: 'production' }).appEnv).toBe(
      runtime === 'node' ? 'production' : 'development',
    )
    expect(getConfig({ NODE_ENV: 'production', APP_ENV: 'test' }).appEnv).toBe('test')
  })

  it('cors without config does not read config', async () => {
    const root = await makeProject(runtime)
    await kivo(root, 'add', 'cors', '--provider', 'hono')

    expect(await read(root, CORS)).not.toContain('getConfig')
    expect(await read(root, MIDDLEWARE)).toContain('corsMiddleware')
  })

  it('cors added after config reads origins from config', async () => {
    const root = await makeProject(runtime)
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'cors', '--provider', 'hono')

    expect(result.code).toBe(0)
    const cors = await read(root, CORS)
    expect(cors).toContain('corsOrigins')
    expect(cors).toContain(runtime === 'node' ? 'getConfig()' : 'getConfig(c.env)')
  })

  it('config added after cors rewrites the cors middleware', async () => {
    const root = await makeProject(runtime)
    await kivo(root, 'add', 'cors', '--provider', 'hono')

    const result = await kivo(root, 'add', 'config', '--provider', 'zod')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`update ${CORS}`)
    expect(await read(root, CORS)).toContain('corsOrigins')
  })

  it('both orders render identical files', async () => {
    const first = await makeProject(runtime)
    await kivo(first, 'add', 'config', '--provider', 'zod')
    await kivo(first, 'add', 'cors', '--provider', 'hono')
    const second = await makeProject(runtime)
    await kivo(second, 'add', 'cors', '--provider', 'hono')
    await kivo(second, 'add', 'config', '--provider', 'zod')

    for (const file of [CONFIG, CORS, MIDDLEWARE]) {
      expect(await read(second, file)).toBe(await read(first, file))
    }
  })

  it('cors with config passes biome check', async () => {
    const root = await makeProject(runtime)
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'cors', '--provider', 'hono')

    await expect(
      run(biome, ['check', '--config-path', root, join(root, CORS), join(root, MIDDLEWARE)]),
    ).resolves.toBeDefined()
  })

  it('a hand-edited cors middleware conflicts when config is added', async () => {
    const root = await makeProject(runtime)
    await kivo(root, 'add', 'cors', '--provider', 'hono')
    await writeFile(join(root, CORS), `${await read(root, CORS)}// mine\n`)

    const result = await kivo(root, 'add', 'config', '--provider', 'zod')

    expect(result.code).toBe(3)
    expect((await manifestOf(root)).capabilities).toEqual({ cors: { provider: 'hono' } })
  })
})

describe('config rendering', () => {
  it.each(runtimes)('does not use z.prettifyError (%s)', async (runtime) => {
    const root = await makeProject(runtime)
    await kivo(root, 'add', 'config', '--provider', 'zod')

    expect(await read(root, CONFIG)).not.toContain('prettifyError')
  })

  it('workers caches the parsed config per env object', async () => {
    const root = await makeProject('cloudflare-workers')
    await kivo(root, 'add', 'config', '--provider', 'zod')

    expect(await read(root, CONFIG)).toContain('new WeakMap')
  })

  it('node parses config at module scope in cors so bad env fails at boot', async () => {
    const root = await makeProject('node')
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'cors', '--provider', 'hono')

    expect(await read(root, CONFIG)).not.toContain('WeakMap')
    expect(await read(root, CORS)).toMatch(/^const \{ corsOrigins \} = getConfig\(\)$/m)
  })
})

describe('add config on a project with cors from the old layout', () => {
  it('creates the missing managed cors middleware', async () => {
    const root = await makeProject('cloudflare-workers')
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'cors', '--provider', 'hono')
    const oldRegistry = `import { cors } from 'hono/cors'
import type { Hono } from 'hono'
import type { AppEnv } from './env'

export function applyMiddleware<T extends Hono<AppEnv>>(app: T): T {
  app.use(cors())
  return app
}
`
    await writeFile(join(root, MIDDLEWARE), oldRegistry)
    await rm(join(root, CORS))
    const manifest = await manifestOf(root)
    manifest.files[MIDDLEWARE] = hashContents(oldRegistry)
    delete manifest.files[CORS]
    await writeFile(join(root, '.kivo/manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)

    const result = await kivo(root, 'add', 'config', '--provider', 'zod')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`create ${CORS}`)
    expect(await read(root, CORS)).toContain('corsOrigins')
    expect(await read(root, MIDDLEWARE)).toContain('app.use(corsMiddleware)')
  })
})

describe('renderManifestFiles with config', () => {
  it('includes config and cors files', async () => {
    const root = await makeProject('node')
    const manifest = await manifestOf(root)

    const files = renderManifestFiles({
      ...manifest,
      capabilities: { config: { provider: 'zod' }, cors: { provider: 'hono' } },
    })

    expect(Object.keys(files)).toEqual(expect.arrayContaining([CONFIG, CORS]))
  })
})
