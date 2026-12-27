import { join } from 'node:path'
import { readIfExists, readPackageJson } from './fs-utils.js'
import type { Manifest } from './manifest.js'
import { versions } from './versions.js'

export const DOCKERFILE_PATH = 'Dockerfile'
export const DOCKERIGNORE_PATH = '.dockerignore'
export const COMPOSE_PATH = 'compose.yaml'

// People tune these for their server and no code imports them. So once they are written, only
// `kivo add deploy` insists on them: any other command leaves an edited or deleted one alone.
export const DEPLOY_PATHS = [DOCKERFILE_PATH, DOCKERIGNORE_PATH, COMPOSE_PATH]

// Every capability that changes what the image or compose.yaml has to hold.
export const DEPLOY_INPUTS = ['db', 'storage', 'cache', 'queue']

const DATA_DIR = '/data'
const SQLITE_URL = `file:${DATA_DIR}/app.db`
const PORT = 3000

type Installer = {
  setup?: string
  lockfiles: string
  install: string
  installProduction: string
  run: string
}

const installers = {
  npm: {
    lockfiles: 'package-lock.json',
    install: 'npm ci',
    installProduction: 'npm ci --omit=dev',
    run: 'npm run',
  },
  pnpm: {
    setup: `RUN npm install --global pnpm@${versions.pnpm}`,
    lockfiles: 'pnpm-lock.yaml pnpm-workspace.yaml*',
    install: 'pnpm install --frozen-lockfile',
    installProduction: 'pnpm install --prod --frozen-lockfile',
    run: 'pnpm run',
  },
  yarn: {
    // The app and its migrations run with plain node, which cannot read Plug'n'Play.
    setup: 'ENV YARN_NODE_LINKER=node-modules\nRUN corepack enable',
    lockfiles: 'yarn.lock .yarnrc.yml*',
    install: 'yarn install --immutable',
    installProduction: 'yarn workspaces focus --all --production',
    run: 'yarn run',
  },
  'yarn-classic': {
    lockfiles: 'yarn.lock',
    install: 'yarn install --frozen-lockfile',
    installProduction: 'yarn install --production --frozen-lockfile',
    run: 'yarn run',
  },
  bun: {
    setup: `RUN npm install --global bun@${versions.bun}`,
    lockfiles: 'bun.lock*',
    install: 'bun install --frozen-lockfile',
    installProduction: 'bun install --production --frozen-lockfile',
    run: 'bun run',
  },
} satisfies Record<string, Installer>

type InstallerName = keyof typeof installers

const isInstaller = (name: unknown): name is InstallerName =>
  typeof name === 'string' && Object.hasOwn(installers, name)

// Recorded in the manifest, because every later command renders the Dockerfile from it alone.
export async function dockerOptions(
  root: string,
  packageManager: string,
): Promise<{ packageManager: InstallerName }> {
  if (packageManager === 'yarn') {
    const declared = (await readPackageJson(root))?.packageManager
    const lockfile = await readIfExists(join(root, 'yarn.lock'))
    const classic = declared?.startsWith('yarn@1.') || lockfile?.includes('# yarn lockfile v1')
    return { packageManager: classic ? 'yarn-classic' : 'yarn' }
  }
  return { packageManager: isInstaller(packageManager) ? packageManager : 'npm' }
}

function needs({ capabilities }: Manifest) {
  const db = capabilities.db?.provider
  const sqlite = db === 'drizzle-sqlite' || db === 'prisma'
  const files = capabilities.storage?.provider === 'fs'
  const worker = capabilities.queue?.provider === 'bullmq'
  return {
    prisma: db === 'prisma',
    postgres: db === 'drizzle-postgres',
    migrations: sqlite || db === 'drizzle-postgres',
    sqlite,
    files,
    data: sqlite || files,
    worker,
    redis: worker || capabilities.cache?.provider === 'redis',
  }
}

const lines = (...parts: Array<string | false>) => parts.filter((part) => part !== false).join('\n')

const block = (...parts: Array<string | false>) => `${lines(...parts)}\n`

const dataDir = `RUN install --directory --owner=node --group=node ${DATA_DIR}`

export function dockerfile(manifest: Manifest): string {
  const chosen = manifest.capabilities.deploy?.options?.packageManager
  const pm: Installer = installers[isInstaller(chosen) ? chosen : 'npm']
  const { prisma, migrations, sqlite, files, data, worker } = needs(manifest)
  const stages = [
    block(
      '# The full image has the tools to compile a native module. The final one starts from the slim one.',
      `FROM node:${versions.nodeImage} AS base`,
      'WORKDIR /app',
      pm.setup ?? false,
      `COPY package.json ${pm.lockfiles} ./`,
    ),
    block('FROM base AS packages', `RUN ${pm.installProduction}`),
    block(
      'FROM base AS build',
      `RUN ${pm.install}`,
      'COPY . .',
      prisma && 'RUN node_modules/.bin/prisma generate',
      `RUN ${pm.run} build`,
      worker && `RUN ${pm.run} build:worker`,
    ),
    migrations &&
      block(
        '# Applies the committed migrations and exits. Run it before a new version of the app starts.',
        'FROM build AS migrate',
        sqlite && `ENV DATABASE_URL=${SQLITE_URL}`,
        sqlite && dataDir,
        'USER node',
        `CMD ["node_modules/.bin/${prisma ? 'prisma", "migrate", "deploy' : 'drizzle-kit", "migrate'}"]`,
      ),
    block(
      `FROM node:${versions.nodeImage}-slim AS app`,
      'WORKDIR /app',
      'ENV NODE_ENV=production',
      data && `# Mount a volume on ${DATA_DIR}. Without one the data is lost with the container.`,
      sqlite && `ENV DATABASE_URL=${SQLITE_URL}`,
      files && `ENV STORAGE_DIR=${DATA_DIR}/storage`,
      data && dataDir,
      'COPY package.json ./',
      'COPY --from=packages /app/node_modules ./node_modules',
      'COPY --from=build /app/dist ./dist',
      'USER node',
      `EXPOSE ${PORT}`,
      'CMD ["node", "dist/index.js"]',
    ),
  ]
  return stages.filter((stage) => stage !== false).join('\n')
}

export const dockerignore = () => `.git
**/node_modules
.pnp.*
dist
.env*
**/*.db
**/*.db-*
.storage
src/shared/db/generated
${DOCKERFILE_PATH}
${DOCKERIGNORE_PATH}
${COMPOSE_PATH}
`

const indent = (text: string, spaces: number) => text.replace(/^(?=.)/gm, ' '.repeat(spaces))

const envFile = lines('env_file:', '  - path: .env', '    required: false')

const healthcheck = (command: string[]) =>
  lines(
    'healthcheck:',
    `  test: ["CMD", ${command.map((part) => JSON.stringify(part)).join(', ')}]`,
    '  interval: 5s',
  )

const service = (name: string, ...parts: Array<string | false>) =>
  `  ${name}:\n${indent(lines(...parts), 4)}`

export function composeFile(manifest: Manifest): string {
  const { postgres, migrations, sqlite, files, data, worker, redis } = needs(manifest)
  const databaseUrl =
    (sqlite && `  DATABASE_URL: ${SQLITE_URL}`) ||
    (postgres &&
      `  DATABASE_URL: postgres://postgres:\${POSTGRES_PASSWORD:?set it in .env}@postgres:5432/postgres`)
  const environment = lines(
    'environment:',
    `  PORT: ${PORT}`,
    databaseUrl,
    files && `  STORAGE_DIR: ${DATA_DIR}/storage`,
    redis && '  REDIS_URL: redis://redis:6379',
    worker && `  QUEUE_NAME: \${QUEUE_NAME:-jobs}`,
  )
  const volumes = data && lines('volumes:', `  - data:${DATA_DIR}`)
  const after = (name: string, condition: string) =>
    lines(`  ${name}:`, `    condition: ${condition}`)
  const dependsOn =
    (migrations || redis) &&
    lines(
      'depends_on:',
      migrations && after('migrate', 'service_completed_successfully'),
      redis && after('redis', 'service_healthy'),
    )
  const shared = lines(
    'build: .',
    '# Passes the stop signal on to node, which ignores it as the first process of a container.',
    'init: true',
    'restart: unless-stopped',
    envFile,
    environment,
    volumes,
    dependsOn,
  )
  const services = [
    service(
      'app',
      worker ? '<<: *app' : shared,
      'ports:',
      '  # Only this machine can reach it. Put a reverse proxy with HTTPS in front.',
      `  - "127.0.0.1:\${PORT:-${PORT}}:${PORT}"`,
      lines(
        'healthcheck:',
        '  test:',
        '    - CMD',
        '    - node',
        '    - --eval',
        `    - "fetch('http://127.0.0.1:${PORT}/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"`,
      ),
    ),
    worker &&
      service(
        'worker',
        '<<: *app',
        'command: ["node", "dist/worker.js"]',
        '# The worker gives the running jobs 10 seconds to finish.',
        'stop_grace_period: 15s',
      ),
    migrations &&
      service(
        'migrate',
        'build:',
        '  context: .',
        '  target: migrate',
        envFile,
        lines('environment:', databaseUrl),
        sqlite && volumes,
        postgres && lines('depends_on:', after('postgres', 'service_healthy')),
      ),
    postgres &&
      service(
        'postgres',
        `image: postgres:${versions.postgresImage}`,
        'restart: unless-stopped',
        'environment:',
        `  POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:?set it in .env}`,
        'volumes:',
        '  - postgres:/var/lib/postgresql',
        healthcheck(['pg_isready', '--host=127.0.0.1', '--username=postgres']),
      ),
    redis &&
      service(
        'redis',
        `image: redis:${versions.redisImage}`,
        worker && '# Jobs live here: written to disk and never evicted.',
        worker && 'command: redis-server --appendonly yes --maxmemory-policy noeviction',
        'restart: unless-stopped',
        worker && lines('volumes:', '  - redis:/data'),
        healthcheck(['redis-cli', 'ping']),
      ),
  ].filter((part) => part !== false)
  const named = [data && 'data', postgres && 'postgres', worker && 'redis'].filter(
    (name) => name !== false,
  )
  return `# Runs everything on one machine: docker compose up --build --detach
# Settings and secrets come from .env in this folder, which never goes into the image.
${worker ? `x-app: &app\n${indent(shared, 2)}\n\n` : ''}services:
${services.join('\n\n')}
${named.length > 0 ? `\nvolumes:\n${named.map((name) => `  ${name}:`).join('\n')}\n` : ''}`
}

export const dockerFiles = (manifest: Manifest): Record<string, string> => ({
  [DOCKERFILE_PATH]: dockerfile(manifest),
  [DOCKERIGNORE_PATH]: dockerignore(),
  [COMPOSE_PATH]: composeFile(manifest),
})

export function dockerHints(_packageManager: string, manifest: Manifest): string[] {
  const { prisma, postgres, migrations, worker } = needs(manifest)
  const { capabilities } = manifest
  const countsClients = capabilities['rate-limit'] || capabilities.auth?.provider === 'better-auth'
  return [
    'deploy: commit the lockfile, the image installs from it. On the server run: docker compose up --build --detach',
    'deploy: put the variables production needs in .env on the server, next to compose.yaml. The app stops at boot and names the ones that are missing (docker compose logs app)',
    ...(postgres
      ? [
          'deploy: compose.yaml needs POSTGRES_PASSWORD in .env. Use letters and digits only, it goes into a URL',
        ]
      : []),
    ...(migrations
      ? [
          `deploy: commit your migrations (${prisma ? 'prisma/migrations, from prisma migrate dev' : 'drizzle, from drizzle-kit generate'}). compose.yaml applies them before the app starts`,
        ]
      : []),
    ...(worker
      ? ['deploy: the image runs the build:worker script of package.json, add it if you have not']
      : []),
    ...(countsClients && capabilities.config
      ? [
          'deploy: behind a reverse proxy set TRUST_PROXY=true in .env, or all clients count as one for the rate limits',
        ]
      : []),
    ...(capabilities.queue?.provider === 'memory'
      ? [
          'deploy: queue "memory" loses its waiting jobs when the container is replaced. To keep them: kivo add queue --provider bullmq',
        ]
      : []),
  ]
}
