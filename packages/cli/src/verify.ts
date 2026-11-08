import { join } from 'node:path'
import { exists, readPackageJson } from './fs-utils.js'
import type { CliIo } from './io.js'

const managers = ['pnpm', 'yarn', 'bun', 'npm']
const lockfiles = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
] as const

export async function detectPackageManager(root: string): Promise<string> {
  const declared = (await readPackageJson(root))?.packageManager?.split('@')[0]
  if (declared && managers.includes(declared)) return declared
  for (const [file, manager] of lockfiles) {
    if (await exists(join(root, file))) return manager
  }
  return 'npm'
}

export async function runTypecheck(root: string, io: CliIo): Promise<string | null> {
  if (!io.exec) return 'cannot run typecheck: no exec available'
  const manager = await detectPackageManager(root)
  const result = await io.exec(manager, ['run', 'typecheck'], { cwd: root })
  if (result.code === 0) return null
  if (result.stdout) io.stderr.write(result.stdout)
  return 'typecheck failed'
}
