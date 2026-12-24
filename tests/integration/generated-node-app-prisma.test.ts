import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { versions } from '../../packages/cli/src/versions.js'
import { installDeps } from '../helpers/install-deps.js'
import { runCli } from '../helpers/run-cli.js'
import { env, freePort, isDead, run, waitForHealth } from './generated-node-app-fixture.js'

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'generated node app with prisma (integration)',
  () => {
    let root: string | undefined
    let app: string

    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), 'kivo-prisma-test-'))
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

    it('adds db with prisma, generates a db resource and serves CRUD from a real database', {
      timeout: 400_000,
    }, async () => {
      for (const args of [
        ['add', 'config', '--provider', 'zod'],
        ['add', 'db', '--provider', 'prisma'],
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
          `@prisma/client@${versions.prisma}`,
          `@prisma/adapter-better-sqlite3@${versions.prisma}`,
        ],
        { cwd: app, env },
      )
      await run('npm', ['install', '--no-audit', '--no-fund', '-D', `prisma@${versions.prisma}`], {
        cwd: app,
        env,
      })
      const database = `file:${join(root as string, 'products.db')}`
      const withDb = { ...env, DATABASE_URL: database }
      await run('npx', ['prisma', 'generate'], { cwd: app, env: withDb })
      await run('npx', ['prisma', 'migrate', 'dev', '--name', 'init'], { cwd: app, env: withDb })
      const biomePath = join(app, 'biome.json')
      const biomeConfig = JSON.parse(await readFile(biomePath, 'utf8'))
      biomeConfig.files.includes.push('!src/shared/db/generated')
      await writeFile(biomePath, `${JSON.stringify(biomeConfig, null, 2)}\n`)
      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
      await run('npm', ['run', 'typecheck'], { cwd: app, env })
      const tested = await run('npm', ['test'], { cwd: app, env })
      expect(tested.stdout).not.toMatch(/\d+ failed/)
      expect(
        existsSync(
          join(
            app,
            'src/modules/products/adapters/outbound/prisma-product-repository.adapter.test.ts',
          ),
        ),
      ).toBe(true)

      const port = await freePort()
      const child = spawn('npm', ['run', 'dev'], {
        cwd: app,
        env: { ...withDb, PORT: String(port) },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let buffer = ''
      const collect = (chunk: Buffer) => {
        buffer = `${buffer}${chunk}`.slice(-4000)
      }
      child.stdout?.on('data', collect)
      child.stderr?.on('data', collect)
      try {
        const base = `http://127.0.0.1:${port}`
        await waitForHealth(`${base}/health`, child, () => buffer)
        const send = (path: string, method: string, body?: unknown) =>
          fetch(`${base}${path}`, {
            method,
            headers: { 'content-type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
          })
        const created = await send('/products', 'POST', { name: 'first' })
        expect(created.status).toBe(201)
        const item = (await created.json()) as { id: string; name: string }
        expect(item).toEqual({ id: expect.any(String), name: 'first' })
        expect(await (await fetch(`${base}/products/${item.id}`)).json()).toEqual(item)
        expect(await (await fetch(`${base}/products`)).json()).toEqual([item])
        const updated = await send(`/products/${item.id}`, 'PATCH', { name: 'renamed' })
        expect(await updated.json()).toEqual({ id: item.id, name: 'renamed' })
        expect((await send(`/products/${item.id}`, 'DELETE')).status).toBe(204)
        expect((await send(`/products/${item.id}`, 'DELETE')).status).toBe(404)
        expect(await (await fetch(`${base}/products`)).json()).toEqual([])
      } finally {
        if (!isDead(child)) {
          const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
          try {
            if (child.pid) process.kill(-child.pid, 'SIGKILL')
          } catch {}
          await exited
        }
      }
    })
  },
)
