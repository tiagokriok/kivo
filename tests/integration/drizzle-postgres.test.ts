import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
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
  CI: '1',
}

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'generated node app with drizzle-postgres (integration)',
  () => {
    let root: string | undefined
    let app: string

    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), 'kivo-pg-test-'))
      const created = await runCli(
        ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', '--runtime', 'node'],
        { cwd: root },
      )
      expect(created.code).toBe(0)
      app = join(root, 'my-api')
      await installDeps(app, { env })
    }, 300_000)

    afterAll(async () => {
      if (root) await rm(root, { recursive: true, force: true })
    })

    it('passes generated CRUD tests against PGlite, typechecks and lints', {
      timeout: 300_000,
    }, async () => {
      for (const args of [
        ['add', 'config', '--provider', 'zod'],
        ['add', 'db', '--provider', 'drizzle-postgres'],
        ['g', 'resource', 'products', '--entity', 'product', '--crud', '--adapter', 'db'],
      ]) {
        const result = await runCli(['kivo', ...args], { cwd: app })
        expect(result.code, result.stderr).toBe(0)
      }
      await run(
        'npm',
        [
          'install',
          '--no-audit',
          '--no-fund',
          `drizzle-orm@${versions.drizzleOrm}`,
          `postgres@${versions.postgres}`,
        ],
        { cwd: app, env },
      )
      await run(
        'npm',
        [
          'install',
          '--no-audit',
          '--no-fund',
          '-D',
          `drizzle-kit@${versions.drizzleKit}`,
          `@electric-sql/pglite@${versions.pglite}`,
        ],
        { cwd: app, env },
      )
      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
      await run('npm', ['run', 'typecheck'], { cwd: app, env })
      const tested = await run('npm', ['test'], { cwd: app, env })
      expect(tested.stdout).not.toMatch(/\d+ failed/)
      expect(
        existsSync(
          join(
            app,
            'src/modules/products/adapters/outbound/drizzle-product-repository.adapter.test.ts',
          ),
        ),
      ).toBe(true)
      const migration = await run('npx', ['drizzle-kit', 'generate'], { cwd: app, env })
      expect(migration.stdout).toContain('products')
    })
  },
)
