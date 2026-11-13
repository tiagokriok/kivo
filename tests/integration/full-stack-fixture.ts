import { type ChildProcess, spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { setTimeout } from 'node:timers/promises'
import { expect } from 'vitest'

export const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })

const isDead = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null

export type Server = { child: ChildProcess; output: () => string }

export function startServer(
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string | undefined>,
  tail = 4000,
): Server {
  const child = spawn(command, args, {
    cwd,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let buffer = ''
  const collect = (chunk: Buffer) => {
    buffer = `${buffer}${chunk}`.slice(-tail)
  }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)
  return { child, output: () => buffer }
}

export async function waitForHealth(base: string, server: Server, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (isDead(server.child)) throw new Error(`server exited early\n${server.output()}`)
    try {
      const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(5000) })
      if (response.status === 200) return
    } catch {}
    await setTimeout(250)
  }
  throw new Error(`timed out waiting for ${base}\n${server.output()}`)
}

export async function stopServer(server: Server | undefined) {
  if (!server || isDead(server.child)) return
  const exited = new Promise<void>((resolve) => server.child.once('exit', () => resolve()))
  try {
    if (server.child.pid) process.kill(-server.child.pid, 'SIGKILL')
  } catch {
    return
  }
  await exited
}

const credentials = { email: 'grace@example.com', password: 'correct-horse-battery', name: 'Grace' }

type Operation = { responses: Record<string, unknown>; security?: unknown }
type OpenApiDocument = {
  paths: Record<string, Record<string, Operation>>
  components: { securitySchemes: Record<string, unknown> }
}

export async function exerciseFullStack(base: string) {
  const cors = await fetch(`${base}/health`, { headers: { origin: 'https://app.example.com' } })
  expect(cors.status).toBe(200)
  expect(cors.headers.get('access-control-allow-origin')).toBe('*')

  expect((await fetch(`${base}/notes`)).status).toBe(401)
  const unauthenticatedCreate = await fetch(`${base}/notes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'nope' }),
  })
  expect(unauthenticatedCreate.status).toBe(401)

  const signUp = await fetch(`${base}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify(credentials),
  })
  expect(signUp.status, await signUp.clone().text()).toBe(200)
  const signIn = await fetch(`${base}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ email: credentials.email, password: credentials.password }),
  })
  expect(signIn.status, await signIn.clone().text()).toBe(200)
  const cookie = signIn.headers
    .getSetCookie()
    .map((entry) => entry.split(';')[0])
    .join('; ')
  expect(cookie).not.toBe('')

  const send = (path: string, method: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const created = await send('/notes', 'POST', { name: 'first' })
  expect(created.status).toBe(201)
  const note = (await created.json()) as { id: string; name: string }
  expect(note).toEqual({ id: expect.any(String), name: 'first' })
  expect(await (await send(`/notes/${note.id}`, 'GET')).json()).toEqual(note)
  expect(await (await send('/notes', 'GET')).json()).toEqual([note])
  const updated = await send(`/notes/${note.id}`, 'PATCH', { name: 'renamed' })
  expect(updated.status).toBe(200)
  expect(await updated.json()).toEqual({ id: note.id, name: 'renamed' })
  expect((await send(`/notes/${note.id}`, 'DELETE')).status).toBe(204)
  expect((await send(`/notes/${note.id}`, 'DELETE')).status).toBe(404)
  expect(await (await send('/notes', 'GET')).json()).toEqual([])

  const documentResponse = await fetch(`${base}/openapi.json`)
  expect(documentResponse.status).toBe(200)
  const document = (await documentResponse.json()) as OpenApiDocument
  expect(Object.keys(document.paths).sort()).toEqual(['/notes', '/notes/{id}'])
  expect(document.components.securitySchemes.bearer).toEqual({ type: 'http', scheme: 'bearer' })
  for (const operations of Object.values(document.paths)) {
    for (const operation of Object.values(operations)) {
      expect(operation.security).toEqual([{ bearer: [] }])
    }
  }
  const docs = await fetch(`${base}/docs`)
  expect(docs.status).toBe(200)
  expect(docs.headers.get('content-type')).toContain('text/html')

  const statuses: number[] = []
  for (let attempt = 0; attempt < 250 && !statuses.includes(429); attempt++) {
    const response = await fetch(`${base}/health`, {
      headers: { 'cf-connecting-ip': '203.0.113.9' },
    })
    statuses.push(response.status)
    if (response.status === 429) {
      expect(response.headers.get('retry-after')).toBeTruthy()
    }
  }
  expect(statuses).toContain(429)
}
