import { spawn } from 'node:child_process'
import type { Exec } from './io.js'

export const quoteForShell = (arg: string) => `"${arg.replaceAll('"', '""')}"`

export const realExec: Exec = (cmd, args, { cwd, inherit, quiet, input }) =>
  new Promise((resolve) => {
    const windows = process.platform === 'win32'
    const child = spawn(
      windows ? quoteForShell(cmd) : cmd,
      windows ? args.map(quoteForShell) : args,
      {
        cwd,
        shell: windows,
        stdio: [
          input !== undefined ? 'pipe' : inherit ? 'inherit' : 'ignore',
          inherit ? 'inherit' : 'pipe',
          quiet ? 'ignore' : 'inherit',
        ],
      },
    )
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    let stdout = ''
    child.stdout?.on('data', (chunk) => {
      stdout += chunk
    })
    child.on('error', () => resolve({ code: 127, stdout }))
    child.on('close', (code) => resolve({ code: code ?? 1, stdout }))
    if (input !== undefined) {
      child.stdin?.on('error', () => {})
      child.stdin?.end(input)
    }
  })
