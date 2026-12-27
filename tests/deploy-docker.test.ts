import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Releases } from '../packages/cli/src/releases.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const makeTempDir = useTempDirs()

type Json = {
  code: number
  changes: Array<{ type: string; path: string; reason?: string; diff?: string }>
  hints?: string[]
  warnings?: string[]
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })
const json = async (root: string, ...args: string[]) =>
  (await kivo(root, ...args, '--json')).json as Json
const read = (root: string, path: string) => readFile(join(root, path), 'utf8')
const deploy = ['add', 'deploy', '--provider', 'docker'] as const

async function add(root: string, ...capabilities: string[]) {
  for (const capability of capabilities) {
    const [name, provider] = capability.split(':') as [string, string]
    const result = await kivo(root, 'add', name, '--provider', provider)
    expect(result.code, result.stderr).toBe(0)
  }
}

async function makeProject(...capabilities: string[]) {
  const cwd = await makeTempDir()
  await runCli(
    ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', '--runtime', 'node'],
    { cwd },
  )
  const root = join(cwd, 'my-api')
  await add(root, ...capabilities)
  return root
}

const servicesOf = (compose: string) => {
  const [, services = ''] = (compose.split(/^volumes:$/m)[0] as string).split(/^services:$/m)
  return [...services.matchAll(/^ {2}(\w+):$/gm)].map(([, name]) => name)
}

describe('kivo add deploy --provider docker', () => {
  it('writes an image and one service for a project with no infrastructure', async () => {
    const root = await makeProject('deploy:docker')
    const dockerfile = await read(root, 'Dockerfile')
    const compose = await read(root, 'compose.yaml')

    expect(dockerfile).toContain('RUN npm ci --omit=dev\n')
    expect(dockerfile).toContain('USER node\n')
    expect(dockerfile).not.toContain('AS migrate')
    expect(dockerfile).not.toContain('/data')
    expect(servicesOf(compose)).toEqual(['app'])
    expect(await read(root, '.dockerignore')).toMatch(/^\.env\*$/m)
  })

  it('migrates a SQLite database and keeps it and the stored files on a volume', async () => {
    const root = await makeProject('config:zod', 'db:drizzle-sqlite', 'storage:fs', 'deploy:docker')
    const dockerfile = await read(root, 'Dockerfile')
    const compose = await read(root, 'compose.yaml')

    expect(dockerfile).toContain('CMD ["node_modules/.bin/drizzle-kit", "migrate"]')
    expect(dockerfile.match(/ENV DATABASE_URL=file:\/data\/app\.db/g)).toHaveLength(2)
    expect(dockerfile).toContain('ENV STORAGE_DIR=/data/storage')
    expect(servicesOf(compose)).toEqual(['app', 'migrate'])
    expect(compose).toContain('condition: service_completed_successfully')
    expect(compose.match(/- data:\/data$/gm)).toHaveLength(2)
  })

  it('generates the Prisma client in the build and applies its migrations', async () => {
    const root = await makeProject('config:zod', 'db:prisma', 'deploy:docker')
    const dockerfile = await read(root, 'Dockerfile')

    expect(dockerfile.indexOf('prisma generate')).toBeLessThan(dockerfile.indexOf('npm run build'))
    expect(dockerfile).toContain('CMD ["node_modules/.bin/prisma", "migrate", "deploy"]')
  })

  it('runs Postgres, Redis and the queue worker next to the app', async () => {
    const root = await makeProject(
      ...['config:zod', 'db:drizzle-postgres', 'cache:redis', 'queue:bullmq', 'deploy:docker'],
    )
    const compose = await read(root, 'compose.yaml')

    expect(servicesOf(compose)).toEqual(['app', 'worker', 'migrate', 'postgres', 'redis'])
    expect(compose).toContain('--maxmemory-policy noeviction')
    expect(compose).toContain('- redis:/data')
    expect(await read(root, 'Dockerfile')).toContain('RUN npm run build:worker\n')
  })

  it('does not write a cache to disk', async () => {
    const root = await makeProject('config:zod', 'cache:redis', 'deploy:docker')
    const compose = await read(root, 'compose.yaml')

    expect(servicesOf(compose)).toEqual(['app', 'redis'])
    expect(compose).not.toContain('volumes:')
  })

  it.each([
    ['npm', 'package-lock.json', '', 'RUN npm ci\n'],
    ['pnpm', 'pnpm-lock.yaml', '', 'RUN pnpm install --frozen-lockfile\n'],
    ['yarn', 'yarn.lock', '__metadata:\n  version: 8\n', 'RUN yarn install --immutable\n'],
    ['yarn-classic', 'yarn.lock', '# yarn lockfile v1\n', 'RUN yarn install --frozen-lockfile\n'],
    ['bun', 'bun.lock', '', 'RUN bun install --frozen-lockfile\n'],
  ])('installs with %s and records it', async (packageManager, lockfile, contents, install) => {
    const root = await makeProject()
    await writeFile(join(root, lockfile), contents)
    await add(root, 'deploy:docker')
    const manifest = JSON.parse(await read(root, '.kivo/manifest.json'))

    expect(await read(root, 'Dockerfile')).toContain(install)
    expect(manifest.capabilities.deploy).toEqual({
      provider: 'docker',
      options: { packageManager },
    })
  })

  it('moves to another package manager when it runs again', async () => {
    const root = await makeProject('deploy:docker')
    await writeFile(join(root, 'pnpm-lock.yaml'), '')
    await add(root, 'cors:hono')
    expect(await read(root, 'Dockerfile')).toContain('RUN npm ci\n')

    await add(root, 'deploy:docker')
    expect(await read(root, 'Dockerfile')).toContain('RUN pnpm install --frozen-lockfile\n')
  })

  it('names what is left to do for the installed capabilities', async () => {
    const root = await makeProject(
      ...['config:zod', 'db:drizzle-postgres', 'queue:memory', 'rate-limit:memory'],
    )
    const hints = (await json(root, ...deploy)).hints?.join('\n')

    for (const word of ['lockfile', 'POSTGRES_PASSWORD', 'drizzle-kit', 'TRUST_PROXY', 'bullmq']) {
      expect(hints).toContain(word)
    }
  })

  it('changes nothing on a dry run, on a second run or over a Dockerfile of yours', async () => {
    const root = await makeProject()
    expect((await json(root, ...deploy, '--dry-run')).changes.map(({ path }) => path)).toEqual(
      expect.arrayContaining(['Dockerfile', '.dockerignore', 'compose.yaml']),
    )
    expect(existsSync(join(root, 'Dockerfile'))).toBe(false)

    await writeFile(join(root, 'Dockerfile'), 'FROM scratch\n')
    expect((await json(root, ...deploy, '--force', '--yes')).code).toBe(3)
    expect(await read(root, 'Dockerfile')).toBe('FROM scratch\n')
    expect(existsSync(join(root, 'compose.yaml'))).toBe(false)

    await rm(join(root, 'Dockerfile'))
    await add(root, 'deploy:docker')
    expect((await kivo(root, ...deploy)).stdout).toContain('already installed')
  })

  it('is not available on Workers', async () => {
    const cwd = await makeTempDir()
    await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git'], { cwd })
    const result = await kivo(join(cwd, 'my-api'), ...deploy)

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('not supported on runtime cloudflare-workers')
  })
})

describe('the Docker files after other commands', () => {
  it('follow the capabilities', async () => {
    const root = await makeProject('config:zod', 'deploy:docker')
    await add(root, 'db:drizzle-sqlite')
    expect(servicesOf(await read(root, 'compose.yaml'))).toEqual(['app', 'migrate'])

    await add(root, 'db:drizzle-postgres')
    expect(servicesOf(await read(root, 'compose.yaml'))).toEqual(['app', 'migrate', 'postgres'])
    expect(await read(root, 'Dockerfile')).not.toContain('/data')
  })

  it('keep your edits, with a warning, and do not stop the command', async () => {
    const root = await makeProject('config:zod', 'deploy:docker')
    const mine = `${await read(root, 'compose.yaml')}# mine\n`
    await writeFile(join(root, 'compose.yaml'), mine)

    const unrelated = await json(root, 'add', 'cors', '--provider', 'hono')
    expect(unrelated.warnings).toBeUndefined()

    const added = await json(root, 'add', 'db', '--provider', 'drizzle-sqlite')
    expect(added.code).toBe(0)
    expect(added.warnings).toEqual([expect.stringContaining('compose.yaml has your edits')])
    expect(await read(root, 'compose.yaml')).toBe(mine)
    expect(await read(root, 'Dockerfile')).toContain('AS migrate')

    const shown = await json(root, ...deploy, '--dry-run')
    expect(shown.code).toBe(3)
    expect(shown.changes.find(({ path }) => path === 'compose.yaml')?.diff).toContain('migrate')
  })

  it('stay deleted until kivo add deploy runs again', async () => {
    const root = await makeProject('config:zod', 'deploy:docker')
    await rm(join(root, 'compose.yaml'))

    await add(root, 'db:drizzle-sqlite')
    expect(existsSync(join(root, 'compose.yaml'))).toBe(false)

    await add(root, 'deploy:docker')
    expect(servicesOf(await read(root, 'compose.yaml'))).toEqual(['app', 'migrate'])
  })

  it('are kept by set runtime, which says that nothing uses them', async () => {
    const root = await makeProject('deploy:docker')
    const result = await json(root, 'set', 'runtime', 'cloudflare-workers')

    expect(result.code).toBe(0)
    expect(result.warnings).toEqual([expect.stringContaining('deploy provider "docker"')])
    expect(existsSync(join(root, 'Dockerfile'))).toBe(true)
  })

  it('are left alone by kivo update when you edited them before adding a database', async () => {
    const offline: Releases = {
      list: () => Promise.reject(new Error('no network')),
      load: async () => null,
      close: async () => {},
    }
    const exec = (cmd: string, args: string[], cwd: string) => {
      if (cmd !== 'git') return undefined
      const { status, stdout } = spawnSync('git', args, { cwd, encoding: 'utf8' })
      return { code: status ?? 1, stdout }
    }
    const root = await makeProject('config:zod', 'deploy:docker')
    const mine = `${await read(root, 'compose.yaml')}# mine\n`
    await writeFile(join(root, 'compose.yaml'), mine)
    await rm(join(root, '.dockerignore'))
    await add(root, 'db:drizzle-sqlite')

    const result = await runCli(['kivo', 'update', '--allow-dirty', '--json'], {
      cwd: root,
      exec,
      releases: offline,
    })
    const { code, changes } = result.json as Json

    expect(code, result.stderr).toBe(0)
    expect(changes).toContainEqual(expect.objectContaining({ type: 'keep', path: 'compose.yaml' }))
    expect(changes).toContainEqual(expect.objectContaining({ type: 'skip', path: '.dockerignore' }))
    expect(await read(root, 'compose.yaml')).toBe(mine)
  })
})
