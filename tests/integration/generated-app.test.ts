import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { runCli } from '../helpers/run-cli.js'
import { useTempDirs } from '../helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !key.startsWith('VITEST') && !key.startsWith('NODE_ENV'),
  ),
)

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('generated app (integration)', () => {
  it('installs, typechecks and passes its own tests', { timeout: 300_000 }, async () => {
    const cwd = await makeTempDir()
    const created = await runCli(
      ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git'],
      {
        cwd,
      },
    )
    expect(created.code).toBe(0)

    const app = join(cwd, 'my-api')
    await run('npm', ['install', '--no-audit', '--no-fund'], { cwd: app, env })
    await run('npm', ['run', 'typecheck'], { cwd: app, env })
    const tested = await run('npm', ['test'], { cwd: app, env })
    expect(tested.stdout).toContain('1 passed')
  })
})
