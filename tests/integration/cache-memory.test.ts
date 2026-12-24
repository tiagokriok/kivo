import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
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

const clientTest = `import { describe, expect, it } from 'vitest'
import { getCache } from './client'

describe('getCache', () => {
  it('shares one cache across calls', async () => {
    await getCache({}).set('greeting', { hello: 'world' }, { ttlSeconds: 60 })

    expect(await getCache({}).get('greeting')).toEqual({ hello: 'world' })
    await getCache({}).delete('greeting')
    expect(await getCache({}).get('greeting')).toBeUndefined()
  })
})
`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('cache memory (integration)', () => {
  const roots: string[] = []

  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  })

  it.each([
    ['cloudflare-workers', []],
    ['node', ['--runtime', 'node']],
  ] as const)(
    'generated cache typechecks, lints and passes its tests on %s',
    {
      timeout: 600_000,
    },
    async (_runtime, flags) => {
      const root = await mkdtemp(join(tmpdir(), 'kivo-cache-memory-'))
      roots.push(root)
      const created = await runCli(
        ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags],
        { cwd: root },
      )
      expect(created.code).toBe(0)
      const app = join(root, 'my-api')
      await installDeps(app, { env })

      const added = await runCli(['kivo', 'add', 'cache', '--provider', 'memory'], { cwd: app })
      expect(added.code, added.stderr).toBe(0)
      const rerun = await runCli(['kivo', 'add', 'cache', '--provider', 'memory'], { cwd: app })
      expect(rerun.code).toBe(0)
      expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)

      await writeFile(join(app, 'src/shared/cache/client.test.ts'), clientTest)

      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
      await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
        throw new Error(`${error.stdout}${error.stderr}`)
      })
      const tested = await run('npm', ['test'], { cwd: app, env })
      expect(tested.stdout).not.toMatch(/\d+ failed/)
    },
  )
})
