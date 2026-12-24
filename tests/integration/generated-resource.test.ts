import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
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

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await sourceFiles(path)))
    else if (path.endsWith('.ts')) out.push(path)
  }
  return out
}

const rpcTypes = `import { hc } from 'hono/client'
import type { AppType } from './app'

const client = hc<AppType>('http://localhost')

export const list = client.products.$get
export const get = client.products[':id'].$get
export const create = client.products.$post
export const update = client.products[':id'].$patch
export const remove = client.products[':id'].$delete

// @ts-expect-error
export const missing = client.missing.$get
`

const httpTest = (validation: string) => `import { describe, expect, it } from 'vitest'
import { app } from './app'

const json = (method: string, body: unknown) => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

describe('products over app.request', () => {
  it('lists an empty collection', async () => {
    const response = await app.request('/products')

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual([])
  })

  it('returns 404 for an unknown id', async () => {
    const response = await app.request('/products/x')

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Not found' })
  })

  it('runs the full crud lifecycle', async () => {
    const created = await app.request('/products', json('POST', { name: 'first' }))
    expect(created.status).toBe(201)
    const item = (await created.json()) as { id: string; name: string }
    expect(item.name).toBe('first')

    const fetched = await app.request(\`/products/\${item.id}\`)
    expect(await fetched.json()).toEqual(item)

    const updated = await app.request(\`/products/\${item.id}\`, json('PATCH', { name: 'second' }))
    expect(updated.status).toBe(200)
    expect(await updated.json()).toEqual({ id: item.id, name: 'second' })

    const missing = await app.request('/products/x', json('PATCH', { name: 'second' }))
    expect(missing.status).toBe(404)

    const removed = await app.request(\`/products/\${item.id}\`, { method: 'DELETE' })
    expect(removed.status).toBe(204)
    expect((await app.request(\`/products/\${item.id}\`)).status).toBe(404)
    expect((await app.request(\`/products/\${item.id}\`, { method: 'DELETE' })).status).toBe(404)
    expect(await (await app.request('/products')).json()).toEqual([])
  })
${
  validation === 'zod'
    ? `
  it('rejects invalid bodies with 400', async () => {
    expect((await app.request('/products', json('POST', {}))).status).toBe(400)
    expect((await app.request('/products/x', json('PATCH', { name: '' }))).status).toBe(400)
  })
`
    : ''
}})
`

const noCloudflareTsconfig = `${JSON.stringify(
  {
    extends: './tsconfig.json',
    compilerOptions: { types: [] },
    include: ['src/modules/**/*.ts', 'src/env.ts', 'worker-configuration.d.ts'],
  },
  null,
  2,
)}\n`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('g resource (integration)', () => {
  let root: string | undefined
  const apps: Record<string, string> = {}

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'kivo-test-'))
    const cwd = root
    for (const validation of ['zod', 'none']) {
      const name = `api-${validation}`
      const created = await runCli(
        ['create-kivo', name, '--yes', '--skip-install', '--skip-git', '--validation', validation],
        { cwd },
      )
      expect(created.code).toBe(0)
      const app = join(cwd, name)
      apps[validation] = app
      await installDeps(app, { env })
      const generated = await runCli(
        ['kivo', 'g', 'resource', 'products', '--entity', 'product', '--crud'],
        {
          cwd: app,
        },
      )
      expect(generated.code).toBe(0)
      const adapter = await runCli(
        ['kivo', 'g', 'adapter', 'products/d1-product-repository', '--port', 'product-repository'],
        { cwd: app },
      )
      expect(adapter.code).toBe(0)
      await writeFile(join(app, 'src', 'rpc-types.ts'), rpcTypes)
      await writeFile(join(app, 'src', 'products-http.test.ts'), httpTest(validation))
      await writeFile(join(app, 'tsconfig.no-cloudflare.json'), noCloudflareTsconfig)
    }
  }, 600_000)

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true })
  })

  describe.each(['zod', 'none'])('validation %s', (validation) => {
    it('passes biome check', { timeout: 120_000 }, async () => {
      await run(join(apps[validation] as string, 'node_modules', '.bin', 'biome'), ['check', '.'], {
        cwd: apps[validation],
        env,
      })
    })

    it('typechecks, including the hc<AppType> routes', { timeout: 120_000 }, async () => {
      await run('npm', ['run', 'typecheck'], { cwd: apps[validation], env })
    })

    it('passes its own vitest suite', { timeout: 120_000 }, async () => {
      const tested = await run('npm', ['test'], { cwd: apps[validation], env })
      expect(tested.stdout).toContain('passed')
      expect(tested.stdout).not.toMatch(/\d+ failed/)
    })

    it('compiles modules without Cloudflare types', { timeout: 120_000 }, async () => {
      const tsc = join(apps[validation] as string, 'node_modules', '.bin', 'tsc')
      await run(tsc, ['--noEmit', '-p', 'tsconfig.no-cloudflare.json'], {
        cwd: apps[validation],
        env,
      })
    })

    it('generates no node:, process or Buffer usage', async () => {
      for (const file of await sourceFiles(join(apps[validation] as string, 'src'))) {
        if (file.endsWith('rpc-types.ts') || file.endsWith('products-http.test.ts')) continue
        expect(await readFile(file, 'utf8'), file).not.toMatch(/node:|\bprocess\b|\bBuffer\b/)
      }
    })
  })
})
