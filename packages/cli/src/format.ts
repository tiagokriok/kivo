import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { CliIo } from './io.js'

type Formatter = { bin: string; args: string[]; configFiles: string[] }

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )

const readOrNull = (path: string) => readFile(path, 'utf8').catch(() => null)

function safeParse(raw: string): Record<string, unknown> | null {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

const biomeConfigs = ['biome.json', 'biome.jsonc', '.gitignore']
const prettierConfigs = [
  '.prettierrc',
  '.prettierrc.json',
  '.prettierrc.yaml',
  '.prettierrc.yml',
  '.prettierrc.json5',
  '.prettierrc.js',
  '.prettierrc.cjs',
  '.prettierrc.mjs',
  'prettier.config.js',
  'prettier.config.cjs',
  'prettier.config.mjs',
]

async function detectFormatter(root: string): Promise<Formatter | null> {
  const bin = (name: string) => join(root, 'node_modules', '.bin', name)
  for (const config of ['biome.json', 'biome.jsonc']) {
    if ((await exists(join(root, config))) && (await exists(bin('biome')))) {
      return {
        bin: bin('biome'),
        args: ['format', '--write', '--no-errors-on-unmatched'],
        configFiles: biomeConfigs,
      }
    }
  }
  const pkg = await readOrNull(join(root, 'package.json'))
  let hasConfig = pkg !== null && safeParse(pkg)?.prettier !== undefined
  for (const config of prettierConfigs) hasConfig ||= await exists(join(root, config))
  if (hasConfig && (await exists(bin('prettier')))) {
    return {
      bin: bin('prettier'),
      args: ['--write', '--ignore-unknown'],
      configFiles: [...prettierConfigs, 'package.json', '.editorconfig'],
    }
  }
  return null
}

async function runFormatter(
  formatter: Formatter,
  cwd: string,
  paths: string[],
  io: CliIo,
): Promise<void> {
  if (!io.exec || paths.length === 0) return
  const result = await io.exec(formatter.bin, [...formatter.args, ...paths], { cwd })
  if (result.code !== 0) throw new Error(`formatter failed (exit ${result.code})`)
}

export async function formatTouched(root: string, paths: string[], io: CliIo): Promise<void> {
  const formatter = await detectFormatter(root)
  if (formatter) await runFormatter(formatter, root, paths, io)
}

export async function formatRendered(
  root: string,
  rendered: Record<string, string>,
  io: CliIo,
): Promise<Record<string, string>> {
  const formatter = await detectFormatter(root)
  if (!formatter || !io.exec) return rendered
  const dir = await mkdtemp(join(tmpdir(), 'kivo-format-'))
  try {
    for (const config of formatter.configFiles) {
      const raw = await readOrNull(join(root, config))
      if (raw === null) continue
      if (config === 'package.json') {
        const prettier = safeParse(raw)?.prettier
        if (prettier !== undefined) await writeFile(join(dir, config), JSON.stringify({ prettier }))
        continue
      }
      await writeFile(join(dir, config), raw)
    }
    const paths = Object.keys(rendered)
    for (const path of paths) {
      await mkdir(dirname(join(dir, path)), { recursive: true })
      await writeFile(join(dir, path), rendered[path] ?? '')
    }
    await runFormatter(formatter, dir, paths, io)
    const formatted: Record<string, string> = {}
    for (const path of paths) formatted[path] = await readFile(join(dir, path), 'utf8')
    return formatted
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
