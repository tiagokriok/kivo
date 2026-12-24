import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { nodeScripts, workersScripts } from '../../packages/cli/src/templates.js'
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

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })

const isDead = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null

async function waitForHealth(url: string, child: ChildProcess, output: () => string) {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (isDead(child)) throw new Error(`server exited early\n${output()}`)
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) })
      if (response.status === 200) return response
    } catch {}
    await setTimeout(250)
  }
  throw new Error(`timed out waiting for ${url}\n${output()}`)
}

async function boot(app: string) {
  const port = await freePort()
  const child = spawn('npm', ['run', 'dev'], {
    cwd: app,
    env: { ...env, PORT: String(port) },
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
    const response = await waitForHealth(`http://127.0.0.1:${port}/health`, child, () => buffer)
    return await response.json()
  } finally {
    if (!isDead(child)) {
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL')
      } catch {}
      await exited
    }
  }
}

type Json = Record<string, unknown>

async function editJson(path: string, edit: (value: Json) => void) {
  const value = JSON.parse(await readFile(path, 'utf8')) as Json
  edit(value)
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`)
}

async function applyHints(app: string, to: 'node' | 'cloudflare-workers') {
  const node = to === 'node'
  await editJson(join(app, 'package.json'), (pkg) => {
    const dependencies = pkg.dependencies as Record<string, string>
    const devDependencies = pkg.devDependencies as Record<string, string>
    pkg.scripts = node ? nodeScripts : workersScripts
    if (node) {
      delete devDependencies.wrangler
      delete devDependencies['@cloudflare/workers-types']
      dependencies['@hono/node-server'] = versions.honoNodeServer
      devDependencies['@types/node'] = versions.nodeTypes
      devDependencies.esbuild = versions.esbuild
      devDependencies.tsx = versions.tsx
    } else {
      delete dependencies['@hono/node-server']
      delete devDependencies['@types/node']
      delete devDependencies.esbuild
      delete devDependencies.tsx
      devDependencies.wrangler = versions.wrangler
      devDependencies['@cloudflare/workers-types'] = versions.workersTypes
    }
  })
  await editJson(join(app, 'tsconfig.json'), (config) => {
    const options = config.compilerOptions as Json
    options.types = node ? ['node'] : ['@cloudflare/workers-types']
    config.include = node
      ? ['src', 'vitest.config.ts']
      : ['src', 'worker-configuration.d.ts', 'vitest.config.ts']
  })
  await editJson(join(app, 'biome.json'), (config) => {
    ;(config.files as Json).includes = node
      ? ['**', '!dist', '!drizzle']
      : ['**', '!worker-configuration.d.ts', '!drizzle']
  })
  await writeFile(
    join(app, '.gitignore'),
    node
      ? 'node_modules\n.env\ndist\n*.db\n*.db-journal\n*.db-wal\n*.db-shm\n'
      : 'node_modules\n.wrangler\n.dev.vars\ndist\n',
  )
  if (node) await rm(join(app, 'worker-configuration.d.ts'), { force: true })
}

const productsTest = `import { describe, expect, it } from 'vitest'
import { app } from './app'

describe('products', () => {
  it('lists an empty collection', async () => {
    const response = await app.request('/products')

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual([])
  })

  it('serves cors headers', async () => {
    const response = await app.request('/health', { headers: { Origin: 'https://example.com' } })

    expect(response.headers.get('access-control-allow-origin')).toBe('*')
  })
})
`

async function scaffold(root: string, runtime: 'node' | 'cloudflare-workers') {
  const created = await runCli(
    ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', '--runtime', runtime],
    { cwd: root },
  )
  expect(created.code, created.stderr).toBe(0)
  const app = join(root, 'my-api')
  const steps = [
    ['g', 'resource', 'products', '--entity', 'product', '--crud'],
    ['add', 'config', '--provider', 'zod'],
    ['add', 'cors', '--provider', 'hono'],
    ['add', 'logger', '--provider', 'console'],
    ['add', 'rate-limit', '--provider', 'memory'],
  ]
  for (const args of steps) {
    const result = await runCli(['kivo', ...args], { cwd: app })
    expect(result.code, result.stderr).toBe(0)
  }
  await writeFile(join(app, 'src', 'products.test.ts'), productsTest)
  return app
}

const install = (app: string) => installDeps(app, { env })

async function checks(app: string) {
  await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
  await run('npm', ['run', 'typecheck'], { cwd: app, env })
  const tested = await run('npm', ['test'], { cwd: app, env })
  expect(tested.stdout).not.toMatch(/\d+ failed/)
}

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('set runtime (integration)', () => {
  const roots: string[] = []
  const tempRoot = async () => {
    const root = await mkdtemp(join(tmpdir(), 'kivo-set-runtime-'))
    roots.push(root)
    return root
  }

  afterAll(async () => {
    for (const root of roots) await rm(root, { recursive: true, force: true })
  })

  it('switches a workers app to node and it typechecks, lints, passes tests and boots', {
    timeout: 400_000,
  }, async () => {
    const app = await scaffold(await tempRoot(), 'cloudflare-workers')
    await install(app)
    await checks(app)

    const switched = await runCli(['kivo', 'set', 'runtime', 'node', '--json'], { cwd: app })
    expect(switched.code, switched.stdout + switched.stderr).toBe(0)
    const body = switched.json as { hints: string[]; warnings?: string[] }
    expect(body.hints.join('\n')).toContain('@hono/node-server')
    expect(body.warnings).toBeUndefined()
    expect(existsSync(join(app, 'wrangler.jsonc'))).toBe(false)

    await applyHints(app, 'node')
    await install(app)
    await checks(app)
    expect(await boot(app)).toEqual({ status: 'ok' })

    const again = await runCli(['kivo', 'set', 'runtime', 'node'], { cwd: app })
    expect(again.stdout).toContain('already node')
  })

  it('switches a node app to workers and it typechecks, lints and passes tests', {
    timeout: 400_000,
  }, async () => {
    const app = await scaffold(await tempRoot(), 'node')
    await install(app)
    await checks(app)

    const switched = await runCli(['kivo', 'set', 'runtime', 'cloudflare-workers'], { cwd: app })
    expect(switched.code, switched.stdout + switched.stderr).toBe(0)
    expect(switched.stdout).toContain('cf-typegen')
    expect(existsSync(join(app, 'wrangler.jsonc'))).toBe(true)

    await applyHints(app, 'cloudflare-workers')
    await install(app)
    await checks(app)
  })
})
