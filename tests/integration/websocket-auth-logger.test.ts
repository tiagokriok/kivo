import { execFile } from 'node:child_process'
import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { versions } from '../../packages/cli/src/versions.js'
import { installDeps } from '../helpers/install-deps.js'
import { runCli } from '../helpers/run-cli.js'
import {
  freePort,
  type Server,
  startServer,
  stopServer,
  waitForHealth,
} from './full-stack-fixture.js'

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

const meSocket = `import { z } from 'zod'
import type { ProtectedSocketContext, SocketDefinition } from '../shared/ports/websocket.port'
import { defineSocket } from '../shared/websocket/socket'

const inboundSchema = z.discriminatedUnion('type', [z.object({ type: z.literal('whoami') })])

type Outbound = { type: 'user'; user: ProtectedSocketContext['user'] }

export const meSocketDefinition: SocketDefinition<
  typeof inboundSchema,
  Outbound,
  ProtectedSocketContext
> = {
  inbound: inboundSchema,
  onMessage(_message, socket, { user }) {
    socket.send({ type: 'user', user })
  },
}

export const meSocket = defineSocket(meSocketDefinition)
`

const meSocketTest = `import { describe, expect, it, vi } from 'vitest'
import { meSocketDefinition } from './me.ws'

describe('me websocket', () => {
  it('answers with the user it receives', async () => {
    const socket = { id: 'socket_1', send: vi.fn(), close: vi.fn() }
    const user = { id: 'user_1' }

    await meSocketDefinition.onMessage({ type: 'whoami' }, socket, { env: {}, user })

    expect(socket.send).toHaveBeenCalledExactlyOnceWith({ type: 'user', user })
  })
})
`

const base64url = (value: Buffer | string) => Buffer.from(value).toString('base64url')

function signingKeys() {
  const trusted = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const token = (key = trusted.privateKey, offset = 300) => {
    const now = Math.floor(Date.now() / 1000)
    const header = base64url(
      JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'ins_test', cat: 'cl_B7d4PD111AAA' }),
    )
    const claims = base64url(
      JSON.stringify({
        sub: 'user_123',
        sid: 'sess_123',
        name: '李',
        azp: 'https://app.example.com',
        iss: 'https://clerk.example.com',
        iat: now - 10,
        nbf: now - 10,
        exp: now + offset,
      }),
    )
    const signature = createSign('RSA-SHA256').update(`${header}.${claims}`).sign(key)
    return `${header}.${claims}.${base64url(signature)}`
  }
  const publicPem = trusted.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  return { token, stranger: stranger.privateKey, publicPem }
}

const upgradeStatus = (url: string, headers: Record<string, string> = {}) =>
  new Promise<number>((resolve, reject) => {
    const req = request(url, {
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-key': randomBytes(16).toString('base64'),
        'sec-websocket-version': '13',
        ...headers,
      },
    })
    req.on('response', (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('upgrade', (res, socket) => {
      socket.destroy()
      resolve(res.statusCode ?? 0)
    })
    req.on('error', reject)
    req.end()
  })

type Frame = Record<string, unknown>

async function connect(url: string, headers: Record<string, string> = {}) {
  const socket = new WebSocket(url, { headers } as never)
  const frames: Frame[] = []
  socket.addEventListener('message', (event) => {
    frames.push(JSON.parse(String(event.data)))
  })
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true })
    socket.addEventListener('error', () => reject(new Error(`cannot connect to ${url}`)), {
      once: true,
    })
  })
  const waitFor = async (match: (frame: Frame) => boolean) => {
    const deadline = Date.now() + 10_000
    for (;;) {
      const found = frames.find(match)
      if (found) return found
      if (Date.now() > deadline) throw new Error(`no matching frame in ${JSON.stringify(frames)}`)
      await setTimeout(25)
    }
  }
  return {
    waitFor,
    send: (frame: unknown) =>
      socket.send(typeof frame === 'string' ? frame : JSON.stringify(frame)),
    close: () => socket.close(),
  }
}

const eventually = async (check: () => boolean, describeFailure: () => string) => {
  const deadline = Date.now() + 10_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(describeFailure())
    await setTimeout(100)
  }
}

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'websocket with auth and logger (integration)',
  () => {
    const roots: string[] = []
    let server: Server | undefined

    afterAll(async () => {
      await stopServer(server)
      await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
    })

    it.each([
      ['node', 'hono', ['--runtime', 'node']],
      ['cloudflare-workers', 'hono', []],
      ['cloudflare-workers', 'durable-objects', []],
    ] as const)(
      '%s %s: 401 on the upgrade without a valid bearer, AuthUser reaches the handler, connect, disconnect and rejected frames are logged',
      { timeout: 600_000 },
      async (runtime, provider, flags) => {
        const root = await mkdtemp(join(tmpdir(), 'kivo-ws-auth-'))
        roots.push(root)
        const created = await runCli(
          ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags],
          { cwd: root },
        )
        expect(created.code).toBe(0)
        const app = join(root, 'my-api')
        await installDeps(app, { env })

        for (const args of [
          ['add', 'config', '--provider', 'zod'],
          ['add', 'websocket', '--provider', provider],
          ['add', 'auth', '--provider', 'clerk'],
          ['g', 'websocket', 'chat', '--protected'],
          ['g', 'websocket', 'me', '--protected'],
          ['g', 'websocket', 'feed'],
          ['add', 'logger', '--provider', 'console'],
        ]) {
          const result = await runCli(['kivo', ...args], { cwd: app })
          expect(result.code, `${args.join(' ')}\n${result.stderr}`).toBe(0)
        }
        await writeFile(join(app, 'src/websockets/me.ws.ts'), meSocket)
        await writeFile(join(app, 'src/websockets/me.ws.test.ts'), meSocketTest)

        if (provider === 'durable-objects') {
          const wranglerPath = join(app, 'wrangler.jsonc')
          const wrangler = JSON.parse(await readFile(wranglerPath, 'utf8'))
          wrangler.durable_objects = {
            bindings: [{ name: 'WEBSOCKET_ROOMS', class_name: 'WebSocketRooms' }],
          }
          wrangler.migrations = [{ tag: 'v1', new_sqlite_classes: ['WebSocketRooms'] }]
          await writeFile(wranglerPath, `${JSON.stringify(wrangler, null, 2)}\n`)
          await run('npm', ['run', 'cf-typegen'], { cwd: app, env })
        }

        await run(
          'npm',
          [
            'install',
            '--no-audit',
            '--no-fund',
            `@clerk/hono@${versions.clerkHono}`,
            `zod@${versions.zod}`,
            ...(runtime === 'node' ? [`ws@${versions.ws}`] : []),
          ],
          { cwd: app, env },
        )
        if (runtime === 'node') {
          await run(
            'npm',
            [
              'install',
              '--no-audit',
              '--no-fund',
              '-D',
              `@types/node@${versions.nodeTypes}`,
              `@types/ws@${versions.typesWs}`,
            ],
            { cwd: app, env },
          )
        }

        await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '--write', '.'], {
          cwd: app,
          env,
        }).catch((error) => {
          throw new Error(`${error.stdout}${error.stderr}`)
        })
        await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
          throw new Error(`${error.stdout}${error.stderr}`)
        })
        const tested = await run('npm', ['test'], { cwd: app, env }).catch((error) => {
          throw new Error(`${error.stdout}${error.stderr}`)
        })
        expect(tested.stdout).not.toMatch(/\d+ failed/)

        const keys = signingKeys()
        const clerk = {
          CLERK_SECRET_KEY: 'sk_test_integration',
          CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from('clerk.example.com$').toString('base64')}`,
          CLERK_JWT_KEY: keys.publicPem,
        }
        const port = await freePort()
        if (runtime === 'node') {
          server = startServer('npm', ['run', 'dev'], app, { ...env, ...clerk, PORT: String(port) })
        } else {
          await writeFile(
            join(app, '.dev.vars'),
            Object.entries(clerk)
              .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
              .join('\n'),
          )
          server = startServer(
            join(app, 'node_modules', '.bin', 'wrangler'),
            [
              'dev',
              '--ip',
              '127.0.0.1',
              '--port',
              String(port),
              '--inspector-port',
              String(await freePort()),
            ],
            app,
            env,
            40_000,
          )
        }
        const http = `http://127.0.0.1:${port}`
        await waitForHealth(http, server)
        const output = () => server?.output() ?? ''
        const guarded = `${http}/ws/me`
        const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

        expect(await upgradeStatus(guarded)).toBe(401)
        expect(await upgradeStatus(guarded, bearer('nonsense'))).toBe(401)
        expect(await upgradeStatus(guarded, bearer(keys.token(keys.stranger)))).toBe(401)
        expect(await upgradeStatus(guarded, bearer(keys.token(undefined, -60)))).toBe(401)
        expect(await upgradeStatus(`${http}/ws/feed`)).toBe(101)

        const wsUrl = `ws://127.0.0.1:${port}/ws/me`
        const client = await connect(wsUrl, bearer(keys.token()))
        client.send({ type: 'whoami' })
        expect(await client.waitFor((frame) => frame.type === 'user')).toEqual({
          type: 'user',
          user: { id: 'user_123', name: '李' },
        })
        client.send('not json')
        await client.waitFor((frame) => frame.code === 'invalid_json')
        client.close()

        for (const message of [
          'websocket connected',
          'websocket message rejected',
          'websocket disconnected',
        ]) {
          await eventually(
            () => output().includes(`"message":"${message}"`),
            () => `no "${message}" log\n${output()}`,
          )
        }
        expect(output()).toContain('"socket":"me"')
      },
    )
  },
)
