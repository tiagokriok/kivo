import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'

export const run = promisify(execFile)
export const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        (key === 'VITEST_MAX_WORKERS' || !key.startsWith('VITEST')) && !key.startsWith('NODE_ENV'),
    ),
  ),
  CI: '1',
}

export const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })

export const isDead = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null

export async function waitForHealth(url: string, child: ChildProcess, output: () => string) {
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

export async function boot(app: string, script: 'dev' | 'start') {
  const port = await freePort()
  const child = spawn('npm', ['run', script], {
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
