import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runCli } from '../helpers/run-cli.js'

const run = promisify(execFile)
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith('VITEST') && !key.startsWith('NODE_ENV'),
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForHealth(url: string, child: ChildProcess, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`wrangler dev exited with ${child.exitCode}`)
    try {
      return await fetch(url)
    } catch {
      await sleep(500)
    }
  }
  throw new Error(`timed out waiting for ${url}`)
}

function killTree(child: ChildProcess | undefined) {
  if (!child?.pid) return
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {}
}

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('generated app (integration)', () => {
  let root: string
  let app: string
  let wrangler: string
  let dev: ChildProcess | undefined

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'kivo-test-'))
    const cwd = root
    const created = await runCli(
      ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git'],
      { cwd },
    )
    expect(created.code).toBe(0)

    app = join(cwd, 'my-api')
    wrangler = join(app, 'node_modules', '.bin', 'wrangler')
    await run('npm', ['install', '--no-audit', '--no-fund'], { cwd: app, env })
  }, 300_000)

  afterAll(async () => {
    killTree(dev)
    await rm(root, { recursive: true, force: true })
  })

  it('typechecks and passes its own tests', { timeout: 120_000 }, async () => {
    await run('npm', ['run', 'typecheck'], { cwd: app, env })
    const tested = await run('npm', ['test'], { cwd: app, env })
    expect(tested.stdout).toContain('1 passed')
  })

  it('serves /health under wrangler dev', { timeout: 120_000 }, async () => {
    const port = await freePort()
    dev = spawn(wrangler, ['dev', '--ip', '127.0.0.1', '--port', String(port)], {
      cwd: app,
      env,
      detached: true,
      stdio: 'ignore',
    })

    const response = await waitForHealth(`http://127.0.0.1:${port}/health`, dev, 60_000)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'ok' })
  })

  it('passes wrangler deploy --dry-run', { timeout: 120_000 }, async () => {
    const outdir = join(root, 'out')
    await run(wrangler, ['deploy', '--dry-run', '--outdir', outdir], { cwd: app, env })
  })
})
