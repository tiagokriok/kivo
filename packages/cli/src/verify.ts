import { access } from 'node:fs/promises'
import { join } from 'node:path'
import type { CliIo } from './io.js'

const lockfiles = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
] as const

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )

async function detectPackageManager(root: string): Promise<string> {
  for (const [file, manager] of lockfiles) {
    if (await exists(join(root, file))) return manager
  }
  return 'npm'
}

export async function runTypecheck(root: string, io: CliIo): Promise<boolean> {
  if (!io.exec) return true
  const manager = await detectPackageManager(root)
  const result = await io.exec(manager, ['run', 'typecheck'], { cwd: root })
  if (result.code !== 0 && result.stdout) io.stderr.write(result.stdout)
  return result.code === 0
}
