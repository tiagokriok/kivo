import { execFile } from 'node:child_process'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect } from 'vitest'
import { versions } from '../../packages/cli/src/versions.js'
import { runCli } from '../helpers/run-cli.js'
import { authTestFile } from './auth-fixture.js'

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
  'cloudflare-workers': 'afterAll, beforeAll, describe, expect, it, vi',
  node: 'afterAll, afterEach, beforeAll, describe, expect, it, vi',
}

export const workosTestFile = (
  runtime: keyof typeof request,
) => `import { ${imports[runtime]} } from 'vitest'

type KeyPair = { publicKey: CryptoKey; privateKey: CryptoKey }

const jwksUrl = 'https://jwks.example.com/sso/jwks/client_test'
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
const fetched: string[] = []
const realFetch = globalThis.fetch

beforeAll(async () => {
  trusted = await keyPair()
  stranger = await keyPair()
  const jwk = await crypto.subtle.exportKey('jwk', trusted.publicKey)
  const jwks = { keys: [{ ...jwk, kid: 'key_test', alg: 'RS256', use: 'sig' }] }
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (!url.startsWith('https://jwks.example.com/')) return realFetch(input, init)
    fetched.push(url)
    return new Response(JSON.stringify(jwks), { headers: { 'content-type': 'application/json' } })
  })
  keys = {
    WORKOS_API_KEY: 'sk_test_integration',
    WORKOS_CLIENT_ID: 'client_test',
    WORKOS_JWKS_URL: jwksUrl,
  }
})

afterAll(() => {
  vi.unstubAllGlobals()
})

const token = async (
  key = trusted.privateKey,
  offset = 300,
  issuer = 'https://api.workos.com/',
  clientId = 'client_test',
) => {
  const now = Math.floor(Date.now() / 1000)
  const header = encode({ alg: 'RS256', typ: 'JWT', kid: 'key_test' })
  const claims = encode({
    sub: 'user_123',
    sid: 'session_123',
    email: 'ada@example.com',
    client_id: clientId,
    iss: issuer,
    iat: now - 10,
    exp: now + offset,
  })
  const signed = await crypto.subtle.sign(algorithm.name, key, new TextEncoder().encode(\`\${header}.\${claims}\`))
  return \`\${header}.\${claims}.\${base64url(base64(signed))}\`
}
const bearer = (value: string) => ({ headers: { authorization: \`Bearer \${value}\` } })

${request[runtime]}

describe('workos protected notes', () => {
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

  it('answers 401 for a token issued to another client', async () => {
    const other = await token(trusted.privateKey, 300, 'https://api.workos.com/', 'client_other')
    const response = await call('/notes', bearer(other))

    expect(response.status).toBe(401)
  })

  it('answers 401 for a malformed token', async () => {
    const response = await call('/notes', bearer('not-a-jwt'))

    expect(response.status).toBe(401)
  })

  it('answers 200 for a valid token and fetches the overridden JWKS url', async () => {
    const response = await call('/notes', bearer(await token()))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual([])
    expect(new Set(fetched)).toEqual(new Set([jwksUrl]))
  })

  it('checks the issuer when configured', async () => {
    const env = { ...keys, WORKOS_ISSUER: 'https://auth.example.com' }

    const allowed = await call('/notes', bearer(await token(trusted.privateKey, 300, 'https://auth.example.com')), env)
    const denied = await call('/notes', bearer(await token()), env)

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
    expect((await call('/notes', bearer(await token()), { APP_ENV: 'test' })).status).toBe(401)
  })

  it('leaves unprotected routes open', async () => {
    const response = await call('/health')

    expect(response.status).toBe(200)
  })
})
`

export async function exerciseWorkos(
  app: string,
  runtime: keyof typeof request,
  env: NodeJS.ProcessEnv,
) {
  const biome = join(app, 'node_modules', '.bin', 'biome')
  const clerkTest = join(app, 'src', 'auth.test.ts')
  const workosTest = join(app, 'src', 'workos-auth.test.ts')
  await run('npm', ['install', '--no-audit', '--no-fund', `jose@${versions.jose}`], {
    cwd: app,
    env,
  })
  await rm(clerkTest, { force: true })
  try {
    const added = await runCli(['kivo', 'add', 'auth', '--provider', 'workos'], { cwd: app })
    expect(added.code, added.stderr + added.stdout).toBe(0)
    const manifest = JSON.parse(await readFile(join(app, '.kivo', 'manifest.json'), 'utf8'))
    expect(manifest.capabilities.auth).toEqual({ provider: 'workos' })
    await writeFile(workosTest, workosTestFile(runtime))
    await run(biome, ['check', '--write', 'src/workos-auth.test.ts'], { cwd: app, env })
    await run(biome, ['check', '.'], { cwd: app, env })
    await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
      throw new Error(`${error.stdout}${error.stderr}`)
    })
    const tested = await run('npm', ['test'], { cwd: app, env })
    expect(tested.stdout).not.toMatch(/\d+ failed/)
  } finally {
    await rm(workosTest, { force: true })
    const restored = await runCli(['kivo', 'add', 'auth', '--provider', 'clerk'], { cwd: app })
    await writeFile(clerkTest, authTestFile(runtime))
    await run(biome, ['check', '--write', 'src/auth.test.ts'], { cwd: app, env })
    expect(restored.code, restored.stderr + restored.stdout).toBe(0)
  }
}
