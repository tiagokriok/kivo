import { readFile } from 'node:fs/promises'
import { z } from 'zod'

const packageSchema = z.object({ version: z.string() })

const release = (version: string) => (version.split('-')[0] ?? '').split('.').map(Number)

export function isNewer(version: string, than: string): boolean {
  const [a, b] = [release(version), release(than)]
  for (const index of [0, 1, 2]) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference !== 0) return difference > 0
  }
  return false
}

export async function cliVersion(): Promise<string> {
  const raw = await readFile(new URL('../package.json', import.meta.url), 'utf8')
  return packageSchema.parse(JSON.parse(raw)).version
}
