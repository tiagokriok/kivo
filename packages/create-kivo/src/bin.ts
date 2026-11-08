#!/usr/bin/env node
import { spawn } from 'node:child_process'
import type { Exec } from '@tiagokriok/kivo'
import { main } from './main.js'

const exec: Exec = (cmd, args, { cwd, inherit }) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      shell: process.platform === 'win32',
      stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'inherit'],
    })
    let stdout = ''
    child.stdout?.on('data', (chunk) => {
      stdout += chunk
    })
    child.on('error', () => resolve({ code: 127, stdout }))
    child.on('close', (code) => resolve({ code: code ?? 1, stdout }))
  })

process.exitCode = await main(process.argv.slice(2), {
  cwd: process.cwd(),
  isTTY: Boolean(process.stdin.isTTY),
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  env: process.env,
  exec,
})
