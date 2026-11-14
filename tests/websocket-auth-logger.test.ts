import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import '../packages/cli/src/capabilities.js'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { manifestSchema } from '../packages/cli/src/manifest.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import {
  WEBSOCKET_PORT_PATH,
  WEBSOCKET_SESSION_PATH,
  WEBSOCKET_SOCKET_PATH,
  websocketFiles,
} from '../packages/cli/src/websocket-templates.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const SOCKET = 'src/websockets/chat.ws.ts'
const SOCKET_TEST = 'src/websockets/chat.ws.test.ts'
const LOGGER_FILE = 'src/shared/websocket/logger.ts'

const runtimes = [
  ['cloudflare-workers', 'hono', []],
  ['node', 'hono', ['--runtime', 'node']],
  ['cloudflare-workers', 'durable-objects', []],
] as const

const biomeConfig = JSON.stringify({
  formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
  javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
  linter: { enabled: false },
  assist: { actions: { source: { organizeImports: 'on' } } },
})

const manifestFor = (
  runtime: Manifest['runtime'],
  provider: string,
  options: { auth?: boolean; logger?: boolean; protectedSocket?: boolean },
): Manifest => ({
  version: 1,
  runtime,
  validation: 'zod',
  modules: {},
  capabilities: {
    config: { provider: 'zod' },
    websocket: { provider },
    ...(options.auth ? { auth: { provider: 'clerk' } } : {}),
    ...(options.logger ? { logger: { provider: 'console' } } : {}),
  },
  jobs: [],
  schedules: [],
  listeners: [],
  httpClients: [],
  websockets: [{ name: 'chat', ...(options.protectedSocket ? { protected: true } : {}) }],
  mcpTools: [],
  files: {},
})

async function makeProject(...flags: string[]) {
  const cwd = await makeTempDir()
  await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags], {
    cwd,
  })
  return join(cwd, 'my-api')
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })

async function snapshot(dir: string, prefix = ''): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.kivo') continue
    const rel = `${prefix}${entry.name}`
    if (entry.isDirectory()) Object.assign(out, await snapshot(dir, `${rel}/`))
    else out[rel] = await readFile(join(dir, rel), 'utf8')
  }
  return out
}

const config = ['config', '--provider', 'zod']
const clerk = ['auth', '--provider', 'clerk']
const logger = ['logger', '--provider', 'console']

async function install(root: string, steps: string[][], socketFlags: string[] = []) {
  for (const args of steps) {
    const result = await kivo(root, 'add', ...args)
    expect(result.code, `${args.join(' ')}\n${result.stderr}`).toBe(0)
  }
  const socket = await kivo(root, 'g', 'websocket', 'chat', ...socketFlags)
  expect(socket.code, socket.stderr).toBe(0)
}

describe('websocket manifest entry', () => {
  it('stores a protected flag and still reads legacy entries', () => {
    const parsed = manifestSchema.parse({
      ...manifestFor('node', 'hono', {}),
      websockets: [{ name: 'chat', protected: true }, { name: 'feed' }],
    })

    expect(parsed.websockets).toEqual([{ name: 'chat', protected: true }, { name: 'feed' }])
  })
})

describe.each(runtimes)('websocket with auth and logger (%s, %s)', (runtime, provider, flags) => {
  const websocket = ['websocket', '--provider', provider]

  it.each([
    { auth: false, logger: false, protectedSocket: false },
    { auth: true, logger: false, protectedSocket: true },
    { auth: false, logger: true, protectedSocket: false },
    { auth: true, logger: true, protectedSocket: true },
  ])('renders byte-identical to biome format with %o', async (options) => {
    const dir = await makeTempDir()
    await writeFile(join(dir, 'biome.json'), biomeConfig)
    const files = {
      ...renderManifestFiles(manifestFor(runtime, provider, options)),
      ...websocketFiles('chat', provider === 'durable-objects', Boolean(options.protectedSocket)),
    }
    const written: string[] = []
    for (const path of Object.keys(files).filter(
      (file) => file.includes('websocket') || file === 'src/websockets.generated.ts',
    )) {
      const target = join(dir, path)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, files[path] as string)
      written.push(target)
    }

    await expect(run(biome, ['check', '--config-path', dir, ...written])).resolves.toBeDefined()
  })

  it('references auth and logger files only when those capabilities are installed', () => {
    const bare = renderManifestFiles(manifestFor(runtime, provider, {}))
    const full = renderManifestFiles(manifestFor(runtime, provider, { auth: true, logger: true }))
    const mentions = (files: Record<string, string>, needle: string) =>
      Object.entries(files).filter(([, contents]) => contents.includes(needle))

    expect(mentions(bare, 'auth-user')).toEqual([])
    expect(mentions(bare, 'logger.port')).toEqual([])
    expect(Object.keys(bare)).not.toContain(LOGGER_FILE)
    expect(Object.keys(full)).toContain(LOGGER_FILE)
    expect(mentions(full, 'auth-user').length).toBeGreaterThan(0)
  })

  it('yields the same files whichever of websocket, auth and logger is installed first', async () => {
    const orders = [
      [config, websocket, clerk, logger],
      [config, clerk, logger, websocket],
      [config, logger, websocket, clerk],
    ]
    const snapshots: Record<string, string>[] = []
    for (const steps of orders) {
      const root = await makeProject(...flags)
      await install(root, steps, ['--protected'])
      snapshots.push(await snapshot(root))
    }

    expect(snapshots[1]).toEqual(snapshots[0])
    expect(snapshots[2]).toEqual(snapshots[0])
  })

  it('rewrites the managed websocket files when auth or logger arrives and rerun changes nothing', async () => {
    const root = await makeProject(...flags)
    await install(root, [config, websocket])

    const withAuth = await kivo(root, 'add', ...clerk)
    const withLogger = await kivo(root, 'add', ...logger)

    expect(withAuth.code, withAuth.stderr).toBe(0)
    for (const path of [WEBSOCKET_PORT_PATH, WEBSOCKET_SOCKET_PATH]) {
      expect(withAuth.stdout, path).toContain(`update ${path}`)
    }
    expect(withLogger.code, withLogger.stderr).toBe(0)
    expect(withLogger.stdout).toContain(`update ${WEBSOCKET_SESSION_PATH}`)
    const rerun = await kivo(root, 'add', ...logger)
    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('refuses a protected socket without auth and writes nothing', async () => {
    const root = await makeProject(...flags)
    await install(root, [config, websocket])
    const before = await snapshot(root)

    const result = await kivo(root, 'g', 'websocket', 'lobby', '--protected')

    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('auth')
    expect(await snapshot(root)).toEqual(before)
  })

  it('records the protected flag per socket and keeps other sockets open', async () => {
    const root = await makeProject(...flags)
    await install(root, [config, websocket, clerk], ['--protected'])

    const open = await kivo(root, 'g', 'websocket', 'feed')

    expect(open.code, open.stderr).toBe(0)
    const manifest = JSON.parse(
      await readFile(join(root, '.kivo/manifest.json'), 'utf8'),
    ) as Manifest
    expect(manifest.websockets).toEqual([{ name: 'chat', protected: true }, { name: 'feed' }])
    const files = await snapshot(root)
    expect(files[SOCKET]).toBeDefined()
    expect(files[SOCKET_TEST]).toBeDefined()
  })

  it('rejects --protected on kinds other than resource and websocket', async () => {
    const root = await makeProject(...flags)

    const result = await kivo(root, 'g', 'job', 'cleanup', '--protected')

    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('--protected')
  })
})
