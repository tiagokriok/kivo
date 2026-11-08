import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

export const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )

export async function readIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

const packageJsonSchema = z
  .object({ packageManager: z.string().optional(), prettier: z.unknown().optional() })
  .passthrough()

export type PackageJson = z.infer<typeof packageJsonSchema>

export async function readPackageJson(root: string): Promise<PackageJson | null> {
  const raw = await readIfExists(join(root, 'package.json'))
  if (raw === null) return null
  try {
    const parsed = packageJsonSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}
