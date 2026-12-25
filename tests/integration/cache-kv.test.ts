import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { versions } from '../../packages/cli/src/versions.js'
import { installDeps } from '../helpers/install-deps.js'
import { runCli } from '../helpers/run-cli.js'

const run = promisify(execFile)
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        (key === 'VITEST_MAX_WORKERS' || !key.startsWith('VITEST')) && !key.startsWith('NODE_ENV'),
    ),
  ),
  WRANGLER_SEND_METRICS: 'false',
  CI: '1',
}

const kvTest = `import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createKvCache } from './shared/adapters/kv-cache.adapter'
import { getCache } from './shared/cache/client'

let mf: Miniflare
let kv: KVNamespace

beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default { fetch: () => new Response("ok") }',
      kvNamespaces: ['CACHE', 'OTHER'],
    }),
  )
  kv = (await mf.getKVNamespace('CACHE')) as unknown as KVNamespace
})

afterAll(async () => {
  await mf.dispose()
})

describe('kv cache on local KV', () => {
  it('round-trips values through getCache and the CACHE binding', async () => {
    const cache = getCache({ CACHE: kv })
    await cache.set('greeting', { hello: 'world' }, { ttlSeconds: 120 })

    expect(await cache.get('greeting')).toEqual({ hello: 'world' })
    expect(getCache({ CACHE: kv })).not.toBe(cache)
    await cache.delete('greeting')
    expect(await cache.get('greeting')).toBeUndefined()
  })

  it('reuses the cache for the same env object', () => {
    const bindings = { CACHE: kv }

    expect(getCache(bindings)).toBe(getCache(bindings))
  })

  it('reads the binding name from KV_BINDING', async () => {
    const other = (await mf.getKVNamespace('OTHER')) as unknown as KVNamespace
    const cache = getCache({ KV_BINDING: 'OTHER', OTHER: other })
    await cache.set('k', 1)

    expect(await createKvCache(other).get('k')).toBe(1)
    expect(await createKvCache(kv).get('k')).toBeUndefined()
  })

  it('fails with a wrangler hint when the binding is missing', () => {
    expect(() => getCache({})).toThrow('KV binding "CACHE" not found')
  })

  it('stores a sub-minute ttl past KV minimum and expires it on read', async () => {
    let now = 1_000_000
    const cache = createKvCache(kv, { now: () => now })
    await cache.set('short', 'v', { ttlSeconds: 5 })

    now += 4_999
    expect(await cache.get('short')).toBe('v')
    now += 1
    expect(await cache.get('short')).toBeUndefined()
    expect(await kv.get('short')).not.toBeNull()
  })

  it('rejects ttl KV would refuse with a clear error instead of passing it through', async () => {
    const cache = createKvCache(kv)

    await expect(cache.set('bad', 1, { ttlSeconds: -1 })).rejects.toThrow(RangeError)
  })
})
`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('cache kv (integration)', () => {
  const roots: string[] = []

  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  })

  it('generated kv cache typechecks, lints and passes against local KV on workers', {
    timeout: 600_000,
  }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'kivo-cache-kv-'))
    roots.push(root)
    const created = await runCli(
      ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git'],
      { cwd: root },
    )
    expect(created.code).toBe(0)
    const app = join(root, 'my-api')
    await installDeps(app, { env })
    await run(
      'npm',
      ['install', '--no-audit', '--no-fund', '-D', `miniflare@${versions.miniflare}`],
      { cwd: app, env },
    )

    for (const args of [
      ['add', 'config', '--provider', 'zod'],
      ['add', 'cache', '--provider', 'memory'],
      ['add', 'cache', '--provider', 'kv'],
    ]) {
      const added = await runCli(['kivo', ...args], { cwd: app })
      expect(added.code, added.stderr).toBe(0)
    }
    const rerun = await runCli(['kivo', 'add', 'cache', '--provider', 'kv'], { cwd: app })
    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)

    await writeFile(join(app, 'src/cache-kv.test.ts'), kvTest)

    await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env }).catch(
      (error) => {
        throw new Error(`${error.stdout}${error.stderr}`)
      },
    )
    await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
      throw new Error(`${error.stdout}${error.stderr}`)
    })
    const tested = await run('npm', ['test'], { cwd: app, env }).catch((error) => {
      throw new Error(`${error.stdout}${error.stderr}`)
    })
    expect(tested.stdout).not.toMatch(/\d+ failed/)
  })
})
