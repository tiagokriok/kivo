import { execFile } from 'node:child_process'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { versions } from '../../packages/cli/src/versions.js'
import { runCli } from '../helpers/run-cli.js'

const exec = promisify(execFile)
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith('VITEST') && !key.startsWith('NODE_ENV'),
    ),
  ),
  CI: '1',
  // In CI, Yarn 4 refuses to write the first lockfile of a new project.
  YARN_ENABLE_IMMUTABLE_INSTALLS: 'false',
}

const skipped = process.env.KIVO_SKIP_INTEGRATION === '1'
const available =
  !skipped &&
  (await exec('docker', ['info']).then(
    () => true,
    () => false,
  ))
if (!skipped && !available) {
  const message = 'deploy docker (integration): no Docker daemon is running'
  if (process.env.CI) throw new Error(message)
  console.warn(`${message}, skipped`)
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

const run = (cwd: string, command: string, ...args: string[]) =>
  exec(command, args, { cwd, env, maxBuffer: 64 * 1024 * 1024 }).catch((error) => {
    throw new Error(`${command} ${args.join(' ')}\n${error.stdout}${error.stderr}`)
  })

describe.skipIf(!available)('deploy docker (integration)', () => {
  const apps: string[] = []

  afterAll(async () => {
    for (const app of apps) {
      await run(app, 'docker', 'compose', 'down', '--volumes', '--rmi', 'local').catch(() => {})
      await rm(join(app, '..'), { recursive: true, force: true })
    }
  }, 120_000)

  async function makeProject(packageManager: string, ...commands: string[]) {
    const root = await mkdtemp(join(tmpdir(), 'kivo-deploy-'))
    const flags = ['--yes', '--skip-install', '--skip-git', '--package-manager', packageManager]
    const created = await runCli(['create-kivo', 'my-api', ...flags, '--runtime', 'node'], {
      cwd: root,
    })
    expect(created.code, created.stderr).toBe(0)
    const app = join(root, 'my-api')
    for (const command of commands) {
      const result = await runCli(['kivo', ...command.split(' ')], { cwd: app })
      expect(result.code, result.stderr).toBe(0)
    }
    const port = await freePort()
    // Compose names a project after its folder, and all of these are called my-api.
    const project = `kivo-deploy-${port}`
    await writeFile(join(app, '.env'), `PORT=${port}\nCOMPOSE_PROJECT_NAME=${project}\n`)
    apps.push(app)
    return { app, url: `http://127.0.0.1:${port}` }
  }

  const up = (app: string, ...flags: string[]) =>
    run(app, 'docker', 'compose', 'up', '--build', '--detach', '--wait', ...flags).catch(
      async (error) => {
        const logs = await run(app, 'docker', 'compose', 'logs', '--no-color')
        throw new Error(`${error.message}\n${logs.stdout}`)
      },
    )

  const create = async (url: string, name: string) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    })
    expect(response.status, await response.clone().text()).toBe(201)
  }
  const healthy = (url: string) =>
    fetch(`${url}/health`).then(
      ({ ok }) => ok,
      () => false,
    )
  const names = async (url: string) =>
    ((await (await fetch(url)).json()) as Array<{ name: string }>).map(({ name }) => name)

  it('migrates SQLite and keeps the data when the container is replaced (pnpm)', {
    timeout: 900_000,
  }, async () => {
    const { app, url } = await makeProject(
      'pnpm',
      'add config --provider zod',
      'add db --provider drizzle-sqlite',
      'add storage --provider fs',
      'g resource notes --crud --adapter db',
    )
    await appendFile(join(app, 'pnpm-workspace.yaml'), '  better-sqlite3: true\n')
    const pnpm = (...args: string[]) => run(app, 'npx', '--yes', `pnpm@${versions.pnpm}`, ...args)
    await pnpm(
      ...['add', '--save-exact'],
      ...[`drizzle-orm@${versions.drizzleOrm}`, `better-sqlite3@${versions.betterSqlite3}`],
    )
    await pnpm(
      ...['add', '--save-dev', '--save-exact'],
      ...[
        `drizzle-kit@${versions.drizzleKit}`,
        `@types/better-sqlite3@${versions.typesBetterSqlite3}`,
      ],
    )
    await run(app, 'node_modules/.bin/drizzle-kit', 'generate')
    const added = await runCli(['kivo', 'add', 'deploy', '--provider', 'docker'], { cwd: app })
    expect(added.code, added.stderr).toBe(0)
    expect(await readFile(join(app, 'Dockerfile'), 'utf8')).toContain('pnpm install')
    await run(app, 'node_modules/.bin/biome', 'check', '--vcs-enabled=false', '.')

    await up(app)
    await create(`${url}/notes`, 'first')
    await run(
      app,
      'docker',
      ...['compose', 'exec', 'app', 'node', '--eval'],
      "require('node:fs').mkdirSync(process.env.STORAGE_DIR)",
    )
    await run(app, 'docker', 'compose', 'stop', 'app')
    const list = ['compose', 'ps', '--all', '--format', '{{.ExitCode}}', 'app']
    const { stdout: exitCode } = await run(app, 'docker', ...list)
    // SIGTERM stopped it. 137 would mean that Docker gave up waiting and killed it.
    expect(exitCode.trim()).toBe('143')
    await run(app, 'docker', 'compose', 'down')
    await up(app)

    expect(await names(`${url}/notes`)).toEqual(['first'])
  })

  it.each([
    ['yarn', '@yarnpkg/cli-dist', '4.19.0', 'yarn install --immutable'],
    ['yarn', 'yarn', '1.22.22', 'yarn install --frozen-lockfile'],
    ['bun', 'bun', versions.bun, 'bun install --frozen-lockfile'],
  ])(
    'builds and runs the image without Compose (%s, %s)',
    {
      timeout: 600_000,
    },
    async (packageManager, name, version, install) => {
      const { app, url } = await makeProject(packageManager)
      const packageJson = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'))
      packageJson.packageManager = `${packageManager}@${version}`
      await writeFile(join(app, 'package.json'), JSON.stringify(packageJson, null, 2))
      await run(app, 'npx', '--yes', `${name}@${version}`, 'install')
      const added = await runCli(['kivo', 'add', 'deploy', '--provider', 'docker'], { cwd: app })
      expect(added.code, added.stderr).toBe(0)
      expect(await readFile(join(app, 'Dockerfile'), 'utf8')).toContain(install)

      const tag = `kivo-deploy-${new URL(url).port}`
      const publish = `${url.replace('http://', '')}:3000`
      await run(app, 'docker', 'build', '--tag', tag, '.')
      try {
        await run(
          app,
          'docker',
          ...['run', '--init', '--rm', '--detach', '--name', tag, '--publish', publish, tag],
        )
        await expect.poll(() => healthy(url), { timeout: 20_000 }).toBe(true)
      } finally {
        await run(app, 'docker', 'rm', '--force', tag)
        await run(app, 'docker', 'rmi', '--force', tag)
      }
    },
  )

  it('generates the Prisma client and applies its migrations (npm)', {
    timeout: 900_000,
  }, async () => {
    const { app, url } = await makeProject(
      'npm',
      'add config --provider zod',
      'add db --provider prisma',
      'g resource notes --crud --adapter db',
      'add deploy --provider docker',
    )
    await run(
      app,
      'npm',
      ...['install', '--no-audit', '--no-fund', '--save-exact'],
      ...[`@prisma/client@${versions.prisma}`, `@prisma/adapter-better-sqlite3@${versions.prisma}`],
    )
    await run(
      app,
      'npm',
      ...['install', '--no-audit', '--no-fund', '--save-exact', '--save-dev'],
      `prisma@${versions.prisma}`,
    )
    await run(app, 'node_modules/.bin/prisma', 'generate')
    await run(app, 'node_modules/.bin/prisma', 'migrate', 'dev', '--name', 'init')

    await up(app)
    await create(`${url}/notes`, 'first')

    expect(await names(`${url}/notes`)).toEqual(['first'])
  })

  it('runs Postgres, Redis and the queue worker (npm)', { timeout: 900_000 }, async () => {
    const { app, url } = await makeProject(
      'npm',
      'add config --provider zod',
      'add db --provider drizzle-postgres',
      'add queue --provider bullmq',
      'add deploy --provider docker',
      'g resource notes --crud --adapter db',
      'g job send-welcome',
    )
    const packageJson = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'))
    packageJson.scripts['build:worker'] =
      'esbuild src/worker.ts --bundle --platform=node --format=esm --packages=external --outfile=dist/worker.js'
    await writeFile(join(app, 'package.json'), JSON.stringify(packageJson, null, 2))
    await run(
      app,
      'npm',
      ...['install', '--no-audit', '--no-fund', '--save-exact'],
      ...[`drizzle-orm@${versions.drizzleOrm}`, `postgres@${versions.postgres}`],
      ...[`bullmq@${versions.bullmq}`, `ioredis@${versions.ioredis}`],
    )
    await run(
      app,
      'npm',
      ...['install', '--no-audit', '--no-fund', '--save-exact', '--save-dev'],
      `drizzle-kit@${versions.drizzleKit}`,
    )
    await run(app, 'node_modules/.bin/drizzle-kit', 'generate')
    const job = join(app, 'src/jobs/send-welcome.job.ts')
    const generated = await readFile(job, 'utf8')
    const handler = /async handler\([^)]*\)[^{]*\{/
    expect(generated).toMatch(handler)
    await writeFile(job, generated.replace(handler, "$&\n    console.log('welcome sent')"))
    const entry = await readFile(join(app, 'src/app.ts'), 'utf8')
    await writeFile(
      join(app, 'src/app.ts'),
      `import { getQueue } from './shared/queue/client'\n${entry.replace(
        ".get('/health'",
        ".post('/welcome', async (c) => {\n    await getQueue().enqueue('send-welcome', { id: 'u1' })\n    return c.body(null, 202)\n  })\n  .get('/health'",
      )}`,
    )
    await appendFile(join(app, '.env'), 'POSTGRES_PASSWORD=secret\n')

    await up(app)
    await create(`${url}/notes`, 'first')
    expect(await names(`${url}/notes`)).toEqual(['first'])

    expect((await fetch(`${url}/welcome`, { method: 'POST' })).status).toBe(202)
    await expect
      .poll(async () => (await run(app, 'docker', 'compose', 'logs', 'worker')).stdout, {
        timeout: 20_000,
      })
      .toContain('welcome sent')
  })
})
