import { readFile } from 'node:fs/promises'
import { z } from 'zod'

const packageSchema = z.object({ version: z.string() })

export async function cliVersion(): Promise<string> {
  const raw = await readFile(new URL('../package.json', import.meta.url), 'utf8')
  return packageSchema.parse(JSON.parse(raw)).version
}
