import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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

const storageTest = `import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createStorage } from './shared/adapters/fs-storage.adapter'

let sandbox: string
let root: string

beforeAll(async () => {
  sandbox = await mkdtemp(join(tmpdir(), 'kivo-fs-app-'))
  root = join(sandbox, 'root')
  await writeFile(join(sandbox, 'secret.txt'), 'secret')
})

afterAll(async () => {
  await rm(sandbox, { recursive: true, force: true })
})

describe('fs storage inside the generated app', () => {
  it('streams a large body through STORAGE_DIR and reads it back', async () => {
    const storage = createStorage({ STORAGE_DIR: root })
    const chunk = new Uint8Array(1024 * 1024).fill(7)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 0; index < 5; index++) controller.enqueue(chunk)
        controller.close()
      },
    })

    await storage.put('big/blob.bin', stream, { contentType: 'application/octet-stream' })
    const found = await storage.get('big/blob.bin')

    expect(found?.size).toBe(5 * 1024 * 1024)
    expect(found?.contentType).toBe('application/octet-stream')
    expect((await new Response(found?.body).arrayBuffer()).byteLength).toBe(5 * 1024 * 1024)
  })

  it('rejects keys that escape the root and touches nothing outside it', async () => {
    const storage = createStorage({ STORAGE_DIR: root })

    for (const key of ['../secret.txt', '../../secret.txt', 'a/../../secret.txt', '/secret.txt']) {
      await expect(storage.get(key)).rejects.toThrow('Invalid storage key')
      await expect(storage.put(key, new ArrayBuffer(1))).rejects.toThrow('Invalid storage key')
      await expect(storage.delete(key)).rejects.toThrow('Invalid storage key')
    }

    expect((await readdir(sandbox)).sort()).toEqual(['root', 'secret.txt'])
  })

  it('requires STORAGE_DIR in production', () => {
    expect(() => createStorage({ APP_ENV: 'production' })).toThrow(/STORAGE_DIR/)
  })
})
`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('v0.4 storage fs (integration)', () => {
  let root: string | undefined
  let app: string

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'kivo-storage-fs-'))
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

  it('typechecks, lints and passes its own and the app tests on node', {
    timeout: 300_000,
  }, async () => {
    for (const args of [
      ['add', 'config', '--provider', 'zod'],
      ['add', 'storage', '--provider', 'fs'],
    ]) {
      const result = await runCli(['kivo', ...args], { cwd: app })
      expect(result.code, `${args.join(' ')}\n${result.stderr}`).toBe(0)
    }
    await run('npm', ['install', '--no-audit', '--no-fund', `zod@${versions.zod}`], {
      cwd: app,
      env,
    })
    await writeFile(join(app, 'src/storage.test.ts'), storageTest)
    const biomeBin = join(app, 'node_modules', '.bin', 'biome')
    await run(biomeBin, ['check', '--write', 'src/storage.test.ts'], { cwd: app, env })

    await run(biomeBin, ['check', '.'], { cwd: app, env }).catch((error) => {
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
