import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { versions } from '../../packages/cli/src/versions.js'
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

const fakeS3Test = `import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createStorage } from './shared/adapters/s3-storage.adapter'
import { getConfig } from './config'

const objects = new Map<string, { body: ArrayBuffer; contentType: string | null }>()
const seen: string[] = []
const realFetch = globalThis.fetch

const settings = {
  S3_ENDPOINT: 'https://s3.fake.test',
  S3_BUCKET: 'files',
  S3_REGION: 'auto',
  S3_ACCESS_KEY_ID: 'AKIDEXAMPLE',
  S3_SECRET_ACCESS_KEY: 'secret',
}

beforeAll(() => {
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    if (url.origin !== 'https://s3.fake.test') return realFetch(input, init)
    seen.push(\`\${request.method} \${url.pathname}\`)
    if (!request.headers.get('authorization')?.startsWith('AWS4-HMAC-SHA256 ')) {
      return new Response('unsigned', { status: 403 })
    }
    if (request.method === 'PUT') {
      objects.set(url.pathname, {
        body: await request.arrayBuffer(),
        contentType: request.headers.get('content-type'),
      })
      return new Response(null, { status: 200 })
    }
    if (request.method === 'DELETE') {
      objects.delete(url.pathname)
      return new Response(null, { status: 204 })
    }
    const found = objects.get(url.pathname)
    if (!found) return new Response('missing', { status: 404 })
    return new Response(found.body, {
      headers: found.contentType ? { 'content-type': found.contentType } : {},
    })
  })
})

afterAll(() => {
  vi.unstubAllGlobals()
})

const storage = () => createStorage(settings)

describe('storage against a fake s3 endpoint', () => {
  it('round-trips through the real config and the global fetch', async () => {
    const files = storage()

    await files.put('reports/2026 q1.txt', new TextEncoder().encode('hello').buffer as ArrayBuffer, {
      contentType: 'text/plain',
    })
    const found = await files.get('reports/2026 q1.txt')

    expect(await new Response(found?.body).text()).toBe('hello')
    expect(found?.contentType).toBe('text/plain')
    expect(seen).toEqual(['PUT /files/reports/2026%20q1.txt', 'GET /files/reports/2026%20q1.txt'])
    await files.delete('reports/2026 q1.txt')
    expect(await files.get('reports/2026 q1.txt')).toBeNull()
  })

  it('presigns against the configured endpoint', async () => {
    const url = new URL(await storage().signedUrl('a.txt', { expiresInSeconds: 120 }))

    expect(url.origin).toBe('https://s3.fake.test')
    expect(url.pathname).toBe('/files/a.txt')
    expect(url.searchParams.get('X-Amz-Expires')).toBe('120')
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/)
  })

  it('requires the keys in production', () => {
    const { S3_ACCESS_KEY_ID: _id, S3_SECRET_ACCESS_KEY: _secret, ...partial } = settings

    expect(() => getConfig({ ...partial, APP_ENV: 'production' })).toThrow(
      /S3_ACCESS_KEY_ID[\\s\\S]*S3_SECRET_ACCESS_KEY|S3_SECRET_ACCESS_KEY[\\s\\S]*S3_ACCESS_KEY_ID/,
    )
    expect(() => getConfig({ ...settings, APP_ENV: 'production' })).not.toThrow()
  })

  it('refuses to build without credentials outside production', () => {
    expect(() => createStorage({})).toThrow('S3 storage is not configured')
  })
})
`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('storage s3 (integration)', () => {
  const runtimes = ['cloudflare-workers', 'node'] as const

  describe.each(runtimes)('%s', (runtime) => {
    let root: string | undefined
    let app: string

    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), 'kivo-storage-s3-'))
      const created = await runCli(
        ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', '--runtime', runtime],
        { cwd: root },
      )
      expect(created.code).toBe(0)
      app = join(root, 'my-api')
      for (const args of [
        ['add', 'config', '--provider', 'zod'],
        ['add', 'storage', '--provider', 's3'],
      ]) {
        const added = await runCli(['kivo', ...args], { cwd: app })
        expect(added.code, added.stderr).toBe(0)
      }
      await run('npm', ['install', '--no-audit', '--no-fund', `aws4fetch@${versions.aws4fetch}`], {
        cwd: app,
        env,
      })
    }, 300_000)

    afterAll(async () => {
      if (root) await rm(root, { recursive: true, force: true })
    })

    it('typechecks, lints and passes its generated and fake-s3 tests', {
      timeout: 180_000,
    }, async () => {
      await writeFile(join(app, 'src', 'storage.test.ts'), fakeS3Test)
      const biome = join(app, 'node_modules', '.bin', 'biome')
      await run(biome, ['check', '--write', 'src/storage.test.ts'], { cwd: app, env })
      await run(biome, ['check', '.'], { cwd: app, env }).catch((error) => {
        throw new Error(`${error.stdout}${error.stderr}`)
      })
      await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
        throw new Error(`${error.stdout}${error.stderr}`)
      })
      const tested = await run('npm', ['test'], { cwd: app, env }).catch((error) => {
        throw new Error(`${error.stdout}${error.stderr}`)
      })
      expect(tested.stdout).not.toMatch(/\d+ failed/)
    })
  })
})
