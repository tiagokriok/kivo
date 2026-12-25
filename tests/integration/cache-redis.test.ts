import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { versions } from '../../packages/cli/src/versions.js'
import { installDeps } from '../helpers/install-deps.js'
import { runCli } from '../helpers/run-cli.js'

const run = promisify(execFile)
const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379'
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        (key === 'VITEST_MAX_WORKERS' || !key.startsWith('VITEST')) && !key.startsWith('NODE_ENV'),
    ),
  ),
  CI: '1',
  REDIS_URL: redisUrl,
}

const reachable = (url: string) =>
  new Promise<boolean>((resolve) => {
    const { hostname, port } = new URL(url)
    const socket = connect({ host: hostname, port: Number(port || 6379), timeout: 1_000 })
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
    socket.once('timeout', () => {
      socket.destroy()
      resolve(false)
    })
  })

const available = await reachable(redisUrl)
if (!available && process.env.CI) {
  throw new Error(`cache redis (integration): Redis not reachable at ${redisUrl} in CI`)
}
if (!available) {
  console.warn(
    `cache redis (integration) skipped: Redis not reachable at ${redisUrl}. Start one (docker run -p 6379:6379 redis:7) or set REDIS_URL`,
  )
}

const clientTest = `import { afterAll, describe, expect, it } from 'vitest'
import { getConfig } from '../../config'
import { getCache } from './client'

describe('redis cache against a real redis', () => {
  const cache = getCache(process.env)
  const key = \`kivo:test:\${Date.now()}\`

  afterAll(async () => {
    await cache.delete(key)
  })

  it('stores, expires and deletes', async () => {
    expect(getCache(process.env)).toBe(cache)
    await cache.set(key, { hello: 'world' }, { ttlSeconds: 60 })
    expect(await cache.get(key)).toEqual({ hello: 'world' })
    await cache.delete(key)
    expect(await cache.get(key)).toBeUndefined()

    await cache.set(key, 1, { ttlSeconds: 0.05 })
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(await cache.get(key)).toBeUndefined()
  })

  it('requires REDIS_URL in production only', () => {
    expect(getConfig({}).redisUrl).toBeUndefined()
    expect(() => getConfig({ APP_ENV: 'production' })).toThrow(/REDIS_URL/)
    expect(getConfig({ APP_ENV: 'production', REDIS_URL: 'redis://x:1' }).redisUrl).toBe(
      'redis://x:1',
    )
  })
})
`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1' || !available)(
  'cache redis (integration)',
  () => {
    const roots: string[] = []

    afterAll(async () => {
      await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
    })

    it('generated cache typechecks, lints and passes against a real redis on node', {
      timeout: 600_000,
    }, async () => {
      const root = await mkdtemp(join(tmpdir(), 'kivo-cache-redis-'))
      roots.push(root)
      const created = await runCli(
        ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', '--runtime', 'node'],
        { cwd: root },
      )
      expect(created.code).toBe(0)
      const app = join(root, 'my-api')
      await installDeps(app, { env })
      expect(
        (await runCli(['kivo', 'add', 'config', '--provider', 'zod'], { cwd: app })).code,
      ).toBe(0)

      const added = await runCli(['kivo', 'add', 'cache', '--provider', 'redis'], { cwd: app })
      expect(added.code, added.stderr).toBe(0)
      const rerun = await runCli(['kivo', 'add', 'cache', '--provider', 'redis'], { cwd: app })
      expect(rerun.code).toBe(0)
      expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
      await run('npm', ['install', '--no-audit', '--no-fund', `ioredis@${versions.ioredis}`], {
        cwd: app,
        env,
      })

      await writeFile(join(app, 'src/shared/cache/client.test.ts'), clientTest)

      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
      await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
        throw new Error(`${error.stdout}${error.stderr}`)
      })
      const tested = await run('npm', ['test'], { cwd: app, env }).catch((error) => {
        throw new Error(`${error.stdout}${error.stderr}`)
      })
      expect(tested.stdout).not.toMatch(/\d+ failed/)
    })
  },
)
