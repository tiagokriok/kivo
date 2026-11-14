import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

type Options = {
  cache?: string
  install?: (dir: string) => Promise<unknown>
  env?: NodeJS.ProcessEnv
}

const copy = (from: string, to: string) => run('cp', ['-a', '--reflink=auto', from, to])

export async function installDeps(app: string, options: Options = {}) {
  const cache = options.cache ?? join(tmpdir(), 'kivo-node-modules-cache')
  const install =
    options.install ??
    ((dir: string) =>
      run('npm', ['install', '--no-audit', '--no-fund'], { cwd: dir, env: options.env }))
  const key = createHash('sha256')
    .update(await readFile(join(app, 'package.json')))
    .digest('hex')
    .slice(0, 16)
  const entry = join(cache, key)

  if (existsSync(join(entry, 'node_modules'))) {
    await copy(join(entry, 'node_modules'), app)
    if (existsSync(join(entry, 'package-lock.json'))) {
      await copy(join(entry, 'package-lock.json'), app)
    }
    return install(app)
  }

  const result = await install(app)
  const staging = `${entry}.${process.pid}.${Date.now()}`
  await mkdir(staging, { recursive: true })
  await copy(join(app, 'node_modules'), staging)
  if (existsSync(join(app, 'package-lock.json')))
    await copy(join(app, 'package-lock.json'), staging)
  await rename(staging, entry).catch(() => rm(staging, { recursive: true, force: true }))
  return result
}
