import { execFile } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect } from 'vitest'
import { versions } from '../../packages/cli/src/versions.js'
import { runCli } from '../helpers/run-cli.js'

const run = promisify(execFile)

const request = {
  'cloudflare-workers': `const call = async (path: string, init: RequestInit = {}, env: Record<string, string> = keys) => {
  const { app } = await import('./app')
  return app.request(path, init, env)
}`,
  node: `const call = async (path: string, init: RequestInit = {}, env: Record<string, string> = keys) => {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
  vi.resetModules()
  const { app } = await import('./app')
  return app.request(path, init)
}

afterEach(() => {
  vi.unstubAllEnvs()
})`,
}

const imports = {
  'cloudflare-workers': 'beforeAll, describe, expect, it',
  node: 'afterEach, beforeAll, describe, expect, it, vi',
}

export const authTestFile = (
  runtime: keyof typeof request,
) => `import { ${imports[runtime]} } from 'vitest'

type KeyPair = { publicKey: CryptoKey; privateKey: CryptoKey }

const algorithm = {
  name: 'RSASSA-PKCS1-v1_5',
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: 'SHA-256',
}
const keyPair = () =>
  crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']) as Promise<KeyPair>
const base64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
const base64url = (value: string) => value.replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '')
const encode = (value: object) => base64url(btoa(JSON.stringify(value)))

let trusted: KeyPair
let stranger: KeyPair
let keys: Record<string, string>

beforeAll(async () => {
  trusted = await keyPair()
  stranger = await keyPair()
  const spki = base64((await crypto.subtle.exportKey('spki', trusted.publicKey)) as ArrayBuffer)
  keys = {
    CLERK_SECRET_KEY: 'sk_test_integration',
    CLERK_PUBLISHABLE_KEY: \`pk_test_\${btoa('clerk.example.com$')}\`,
    CLERK_JWT_KEY: \`-----BEGIN PUBLIC KEY-----\\n\${spki}\\n-----END PUBLIC KEY-----\`,
  }
})

const token = async (key = trusted.privateKey, offset = 300, azp = 'https://app.example.com') => {
  const now = Math.floor(Date.now() / 1000)
  const header = encode({ alg: 'RS256', typ: 'JWT', kid: 'ins_test', cat: 'cl_B7d4PD111AAA' })
  const claims = encode({
    sub: 'user_123',
    sid: 'sess_123',
    azp,
    iss: 'https://clerk.example.com',
    iat: now - 10,
    nbf: now - 10,
    exp: now + offset,
  })
  const signed = await crypto.subtle.sign(algorithm.name, key, new TextEncoder().encode(\`\${header}.\${claims}\`))
  return \`\${header}.\${claims}.\${base64url(base64(signed))}\`
}
const bearer = (value: string) => ({ headers: { authorization: \`Bearer \${value}\` } })

${request[runtime]}

describe('protected notes', () => {
  it('answers 401 JSON without a token', async () => {
    const response = await call('/notes')

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Unauthorized' })
  })

  it('answers 401 for a token signed by another key', async () => {
    const response = await call('/notes', bearer(await token(stranger.privateKey)))

    expect(response.status).toBe(401)
  })

  it('answers 401 for an expired token', async () => {
    const response = await call('/notes', bearer(await token(trusted.privateKey, -60)))

    expect(response.status).toBe(401)
  })

  it('answers 200 for a valid token', async () => {
    const response = await call('/notes', bearer(await token()))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual([])
  })

  it('rejects a token from an unauthorized party', async () => {
    const env = { ...keys, CLERK_AUTHORIZED_PARTIES: 'https://app.example.com, https://b.example.com' }

    const allowed = await call('/notes', bearer(await token()), env)
    const denied = await call(
      '/notes',
      bearer(await token(trusted.privateKey, 300, 'https://evil.example.com')),
      env,
    )

    expect(allowed.status).toBe(200)
    expect(denied.status).toBe(401)
  })

  it('fails on missing keys in production and stays open in test', async () => {
    const production = await call('/health', {}, { APP_ENV: 'production' }).then(
      (response) => response.status,
      () => 500,
    )
    const test = await call('/health', {}, { APP_ENV: 'test' })

    expect(production).toBe(500)
    expect(test.status).toBe(200)
    expect((await call('/notes', {}, { APP_ENV: 'test' })).status).toBe(401)
  })

  it('leaves unprotected routes open', async () => {
    const response = await call('/health')

    expect(response.status).toBe(200)
  })
})
`

export async function exerciseAuth(
  app: string,
  runtime: keyof typeof request,
  env: NodeJS.ProcessEnv,
) {
  const biome = join(app, 'node_modules', '.bin', 'biome')
  await run('npm', ['install', '--no-audit', '--no-fund', `@clerk/hono@${versions.clerkHono}`], {
    cwd: app,
    env,
  })
  const added = await runCli(['kivo', 'add', 'auth', '--provider', 'clerk'], { cwd: app })
  expect(added.code, added.stderr).toBe(0)
  const generated = await runCli(['kivo', 'g', 'resource', 'notes', '--crud', '--protected'], {
    cwd: app,
  })
  expect(generated.code, generated.stderr).toBe(0)
  const manifest = JSON.parse(await readFile(join(app, '.kivo', 'manifest.json'), 'utf8'))
  expect(manifest.capabilities.auth).toEqual({ provider: 'clerk' })
  expect(manifest.modules.notes.resource.protected).toBe(true)
  await writeFile(join(app, 'src', 'auth.test.ts'), authTestFile(runtime))
  await run(biome, ['check', '--write', 'src/auth.test.ts'], { cwd: app, env })
  await run(biome, ['check', '.'], { cwd: app, env })
  await run('npm', ['run', 'typecheck'], { cwd: app, env })
  const tested = await run('npm', ['test'], { cwd: app, env })
  expect(tested.stdout).not.toMatch(/\d+ failed/)
}
