import { execFile } from 'node:child_process'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { hashContents } from '@kivojs/cli'
import { afterAll, describe, expect, it } from 'vitest'
import { runCli } from '../helpers/run-cli.js'
import { scopedRegistry } from '../helpers/scoped-registry.js'

const run = promisify(execFile)
const cli = fileURLToPath(new URL('../../packages/cli', import.meta.url))
const OLDER = '0.0.1'
const older = (text: string) => text.replaceAll("status: 'ok'", "status: 'up'")

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('kivo update (integration)', () => {
  const roots: string[] = []

  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  })

  // The built CLI (pnpm build) with another version and an older src/app.ts, as npm would serve it.
  async function packOlderRelease(root: string) {
    const dir = join(root, 'release')
    await cp(join(cli, 'dist'), join(dir, 'dist'), { recursive: true })
    const { scripts: _scripts, ...pkg } = JSON.parse(
      await readFile(join(cli, 'package.json'), 'utf8'),
    )
    await writeFile(join(dir, 'package.json'), JSON.stringify({ ...pkg, version: OLDER }))
    const templates = join(dir, 'dist/templates.js')
    await writeFile(templates, older(await readFile(templates, 'utf8')))
    await run('npm', ['pack', '--pack-destination', root], { cwd: dir })
    return {
      version: OLDER,
      tarball: join(root, `kivojs-cli-${OLDER}.tgz`),
      dependencies: pkg.dependencies,
    }
  }

  it('gets the older release from npm and merges an edited file', {
    timeout: 120_000,
  }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'kivo-update-'))
    roots.push(root)
    await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git'], { cwd: root })
    const app = join(root, 'my-api')
    const manifestPath = join(app, '.kivo/manifest.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    manifest.kivo = OLDER
    const path = join(app, 'src/app.ts')
    const current = await readFile(path, 'utf8')
    manifest.starter['src/app.ts'] = hashContents(older(current))
    await writeFile(manifestPath, JSON.stringify(manifest))
    await writeFile(path, `// mine\n${older(current)}`)
    const git = (...args: string[]) =>
      run('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: app })
    await git('init', '-q')
    await git('add', '-A')
    await git('commit', '-qm', 'before')
    const registry = await scopedRegistry('@kivojs/cli', [await packOlderRelease(root)])

    try {
      const { stdout } = await run('node', [join(cli, 'dist/bin.js'), 'update'], {
        cwd: app,
        env: { ...process.env, ...registry.env },
      })

      expect(stdout).toContain('merge src/app.ts')
      expect(await readFile(path, 'utf8')).toBe(`// mine\n${current}`)
    } finally {
      await registry.close()
    }
  })
})
