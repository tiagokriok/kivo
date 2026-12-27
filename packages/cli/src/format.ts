import { join } from 'node:path'
import { exists, readPackageJson } from './fs-utils.js'
import type { CliIo } from './io.js'

export type Formatter = { bin: string; args: (absolutePath: string) => string[] }

const scriptExtensions = ['js', 'cjs', 'mjs', 'ts', 'mts', 'cts']
const prettierConfigs = [
  '.prettierrc',
  ...['json', 'yaml', 'yml', 'json5', 'toml', ...scriptExtensions].map(
    (ext) => `.prettierrc.${ext}`,
  ),
  ...scriptExtensions.map((ext) => `prettier.config.${ext}`),
]

export async function detectFormatter(root: string): Promise<Formatter | null> {
  const bin = (name: string) => join(root, 'node_modules', '.bin', name)
  for (const config of ['biome.json', 'biome.jsonc']) {
    if ((await exists(join(root, config))) && (await exists(bin('biome')))) {
      return { bin: bin('biome'), args: (path) => ['format', `--stdin-file-path=${path}`] }
    }
  }
  let hasConfig = (await readPackageJson(root))?.prettier !== undefined
  for (const config of prettierConfigs) hasConfig ||= await exists(join(root, config))
  if (hasConfig && (await exists(bin('prettier')))) {
    return { bin: bin('prettier'), args: (path) => ['--stdin-filepath', path] }
  }
  return null
}

// Neither formatter handles these without a plugin: both exit non-zero on them.
const isFormattable = (path: string) =>
  !path.endsWith('.prisma') && !path.endsWith('Dockerfile') && !path.endsWith('.dockerignore')

export async function formatRendered(
  formatter: Formatter | null,
  root: string,
  rendered: Record<string, string>,
  io: CliIo,
): Promise<Record<string, string>> {
  if (!formatter) return rendered
  if (!io.exec) throw new Error('formatter detected but no exec available')
  const { exec } = io
  const entries = await Promise.all(
    Object.entries(rendered).map(async ([path, contents]) => {
      if (!isFormattable(path)) return [path, contents] as const
      const result = await exec(formatter.bin, formatter.args(join(root, path)), {
        cwd: root,
        input: contents,
      })
      if (result.code !== 0) throw new Error(`formatter failed on ${path} (exit ${result.code})`)
      return [path, result.stdout === '' ? contents : result.stdout] as const
    }),
  )
  return Object.fromEntries(entries)
}
