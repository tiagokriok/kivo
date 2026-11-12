import type { Manifest } from './manifest.js'

export const STORAGE_PORT_PATH = 'src/shared/ports/storage.port.ts'
export const STORAGE_CLIENT_PATH = 'src/shared/storage/client.ts'
export const S3_STORAGE_ADAPTER_PATH = 'src/shared/adapters/s3-storage.adapter.ts'
export const S3_STORAGE_TEST_PATH = 'src/shared/adapters/s3-storage.adapter.test.ts'

export const storagePort = () => `import { z } from 'zod'

export const MAX_KEY_BYTES = 1024

export const storageKeySchema = z
  .string()
  .min(1)
  .refine((key) => new TextEncoder().encode(key).length <= MAX_KEY_BYTES, {
    message: \`must be at most \${MAX_KEY_BYTES} bytes\`,
  })
  .refine((key) => [...key].every((char) => char >= ' ' && char !== '\\u007f' && char !== '\\\\'), {
    message: 'must not contain control characters or backslashes',
  })
  .refine(
    (key) =>
      key.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..'),
    {
      message: 'must not start or end with "/" or contain empty, "." or ".." segments',
    },
  )

export const signedUrlOptionsSchema = z.object({
  method: z.enum(['GET', 'PUT']).default('GET'),
  expiresInSeconds: z.number().int().min(1).max(604_800).default(3600),
})

export type StorageBody = ReadableStream<Uint8Array> | ArrayBuffer

export type PutOptions = { contentType?: string; contentLength?: number }

export type SignedUrlOptions = z.input<typeof signedUrlOptionsSchema>

export type StoredObject = {
  body: ReadableStream<Uint8Array>
  contentType?: string
  size?: number
}

export type Storage = {
  put(key: string, body: StorageBody, options?: PutOptions): Promise<void>
  get(key: string): Promise<StoredObject | null>
  delete(key: string): Promise<void>
  signedUrl(key: string, options?: SignedUrlOptions): Promise<string>
}
`

export const storageClientFile = (
  adapter: 's3' | 'r2' | 'fs',
  runtime: Manifest['runtime'],
) => `import { createStorage } from '../adapters/${adapter}-storage.adapter'
import type { Storage } from '../ports/storage.port'

const storages = new WeakMap<object, Storage>()

export function getStorage(${
  runtime === 'node' ? 'env: NodeJS.ProcessEnv = process.env' : 'env: object'
}): Storage {
  const cached = storages.get(env)
  if (cached) return cached
  const storage = createStorage(env)
  storages.set(env, storage)
  return storage
}
`

export const storageClientHints = () => [
  'storage: import getStorage from src/shared/storage/client (not the provider adapter) so swapping providers keeps your imports working',
]

export const s3StorageAdapter = (manifest: Manifest) => {
  const envType =
    manifest.runtime === 'node' ? 'env: NodeJS.ProcessEnv = process.env' : 'env: object'
  return `import { AwsClient } from 'aws4fetch'
import { getConfig } from '../../config'
import {
  type PutOptions,
  type SignedUrlOptions,
  type Storage,
  type StorageBody,
  type StoredObject,
  signedUrlOptionsSchema,
  storageKeySchema,
} from '../ports/storage.port'

export type S3StorageOptions = {
  endpoint?: string
  region: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  fetch?: (request: Request) => Promise<Response>
  maxBufferBytes?: number
  now?: () => number
}

export const MAX_BUFFER_BYTES = 10 * 1024 * 1024

const amzDate = (time: number) => new Date(time).toISOString().replace(/[:-]|\\.\\d{3}/g, '')

const parseKey = (key: string) => {
  const parsed = storageKeySchema.safeParse(key)
  if (!parsed.success) {
    throw new Error(\`Invalid storage key: \${parsed.error.issues[0]?.message ?? 'invalid'}\`)
  }
  return parsed.data
}

async function buffer(body: StorageBody, maxBytes: number, key: string) {
  if (body instanceof ArrayBuffer) return body
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = body.getReader()
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    size += chunk.value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      throw new Error(
        \`Storage put "\${key}" body exceeds \${maxBytes} bytes. Pass contentLength to stream it\`,
      )
    }
    chunks.push(chunk.value)
  }
  const joined = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    joined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return joined.buffer
}

export function createS3Storage(options: S3StorageOptions): Storage {
  const {
    endpoint,
    region,
    bucket,
    maxBufferBytes = MAX_BUFFER_BYTES,
    now = () => Date.now(),
  } = options
  const send = options.fetch ?? ((request: Request) => fetch(request))
  const client = new AwsClient({
    accessKeyId: options.accessKeyId,
    secretAccessKey: options.secretAccessKey,
    service: 's3',
    region,
    retries: 0,
  })

  const objectUrl = (key: string) => {
    const path = parseKey(key).split('/').map(encodeURIComponent).join('/')
    return endpoint
      ? \`\${endpoint.replace(/\\/+$/, '')}/\${encodeURIComponent(bucket)}/\${path}\`
      : \`https://\${bucket}.s3.\${region}.amazonaws.com/\${path}\`
  }

  const request = async (method: string, key: string, init: RequestInit = {}) => {
    const signed = await client.sign(objectUrl(key), {
      ...init,
      method,
      aws: { datetime: amzDate(now()) },
    })
    return send(signed)
  }

  const fail = (action: string, key: string, response: Response) =>
    new Error(\`Storage \${action} "\${key}" failed with status \${response.status}\`)

  return {
    async put(key, body, putOptions: PutOptions = {}) {
      const { contentType, contentLength } = putOptions
      const streamed = !(body instanceof ArrayBuffer) && contentLength !== undefined
      const headers: Record<string, string> = {
        ...(contentType ? { 'content-type': contentType } : {}),
        ...(streamed
          ? {
              'content-length': String(contentLength),
              'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
            }
          : {}),
      }
      const response = await request('PUT', key, {
        body: streamed ? body : await buffer(body, maxBufferBytes, key),
        headers,
      })
      if (!response.ok) throw fail('put', key, response)
    },
    async get(key): Promise<StoredObject | null> {
      const response = await request('GET', key)
      if (response.status === 404) return null
      if (!response.ok) throw fail('get', key, response)
      const contentType = response.headers.get('content-type') ?? undefined
      const size = Number.parseInt(response.headers.get('content-length') ?? '', 10)
      return {
        body: response.body ?? new Blob([]).stream(),
        ...(contentType ? { contentType } : {}),
        ...(Number.isNaN(size) ? {} : { size }),
      }
    },
    async delete(key) {
      const response = await request('DELETE', key)
      if (!response.ok && response.status !== 404) throw fail('delete', key, response)
    },
    async signedUrl(key, signedOptions: SignedUrlOptions = {}) {
      const { method, expiresInSeconds } = signedUrlOptionsSchema.parse(signedOptions)
      const url = new URL(objectUrl(key))
      url.searchParams.set('X-Amz-Expires', String(expiresInSeconds))
      const signed = await client.sign(url, {
        method,
        aws: { signQuery: true, datetime: amzDate(now()) },
      })
      return signed.url
    },
  }
}

export function createStorage(${envType}): Storage {
  const config = getConfig(env)
  const { s3Bucket, s3AccessKeyId, s3SecretAccessKey } = config
  if (!s3Bucket || !s3AccessKeyId || !s3SecretAccessKey) {
    throw new Error(
      'S3 storage is not configured. Set S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY',
    )
  }
  return createS3Storage({
    ...(config.s3Endpoint ? { endpoint: config.s3Endpoint } : {}),
    region: config.s3Region,
    bucket: s3Bucket,
    accessKeyId: s3AccessKeyId,
    secretAccessKey: s3SecretAccessKey,
  })
}
`
}

export const s3StorageTestFile = () => `import { describe, expect, it } from 'vitest'
import { createS3Storage, createStorage } from './s3-storage.adapter'

const NOW = Date.UTC(2026, 0, 31, 23, 59, 58)

type Stored = { body: ArrayBuffer; contentType: string | null }

function fakeS3() {
  const objects = new Map<string, Stored>()
  const requests: Request[] = []
  const fetcher = async (request: Request) => {
    requests.push(request)
    const key = new URL(request.url).pathname
    if (request.method === 'PUT') {
      objects.set(key, {
        body: await request.arrayBuffer(),
        contentType: request.headers.get('content-type'),
      })
      return new Response(null, { status: 200 })
    }
    if (request.method === 'DELETE') {
      objects.delete(key)
      return new Response(null, { status: 204 })
    }
    const found = objects.get(key)
    if (!found) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 })
    return new Response(found.body, {
      headers: found.contentType ? { 'content-type': found.contentType } : {},
    })
  }
  return { objects, requests, fetcher }
}

const base = {
  region: 'auto',
  bucket: 'files',
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'secret',
}

const pathStyle = (s3 = fakeS3()) => ({
  s3,
  storage: createS3Storage({
    ...base,
    endpoint: 'http://localhost:9000/',
    fetch: s3.fetcher,
    now: () => NOW,
  }),
})

const text = (value: string) => new TextEncoder().encode(value).buffer as ArrayBuffer

describe('s3 storage', () => {
  it('puts and gets an object with its content type', async () => {
    const { storage, s3 } = pathStyle()

    await storage.put('docs/readme.txt', text('hello'), { contentType: 'text/plain' })
    const found = await storage.get('docs/readme.txt')

    expect(s3.objects.get('/files/docs/readme.txt')?.contentType).toBe('text/plain')
    expect(found?.contentType).toBe('text/plain')
    expect(await new Response(found?.body).text()).toBe('hello')
  })

  it('puts a stream body', async () => {
    const { storage } = pathStyle()
    const body = new Blob(['streamed']).stream()

    await storage.put('stream.txt', body)

    expect(await new Response((await storage.get('stream.txt'))?.body).text()).toBe('streamed')
  })

  it('signs requests for the pinned date and region', async () => {
    const { storage, s3 } = pathStyle()

    await storage.put('a.txt', text('x'))

    const authorization = s3.requests[0]?.headers.get('authorization') ?? ''
    expect(authorization).toContain('Credential=AKIDEXAMPLE/20260131/auto/s3/aws4_request')
    expect(s3.requests[0]?.headers.get('x-amz-date')).toBe('20260131T235958Z')
  })

  it('encodes keys in the url', async () => {
    const { storage, s3 } = pathStyle()

    await storage.put('a b/ü+?#.txt', text('x'))

    expect(new URL(s3.requests[0]?.url ?? '').pathname).toBe('/files/a%20b/%C3%BC%2B%3F%23.txt')
  })

  it('uses virtual-hosted urls without an endpoint', async () => {
    const s3 = fakeS3()
    const storage = createS3Storage({
      ...base,
      region: 'eu-west-1',
      fetch: s3.fetcher,
      now: () => NOW,
    })

    await storage.put('a.txt', text('x'))

    expect(s3.requests[0]?.url).toBe('https://files.s3.eu-west-1.amazonaws.com/a.txt')
  })

  it('streams a body with a known length without buffering it', async () => {
    const { storage, s3 } = pathStyle()
    const pulls: number[] = []
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls.push(pulls.length)
        if (pulls.length > 2) return controller.close()
        controller.enqueue(new TextEncoder().encode('ab'))
      },
    })

    await storage.put('big.bin', body, { contentLength: 4 })

    const request = s3.requests[0]
    expect(request?.headers.get('content-length')).toBe('4')
    expect(request?.headers.get('x-amz-content-sha256')).toBe('UNSIGNED-PAYLOAD')
    expect(await new Response((await storage.get('big.bin'))?.body).text()).toBe('abab')
  })

  it('rejects an unknown-length stream above maxBufferBytes', async () => {
    const s3 = fakeS3()
    const storage = createS3Storage({
      ...base,
      endpoint: 'http://localhost:9000',
      fetch: s3.fetcher,
      maxBufferBytes: 4,
    })

    await expect(storage.put('big.bin', new Blob(['12345']).stream())).rejects.toThrow(
      'exceeds 4 bytes',
    )
    await storage.put('ok.bin', new Blob(['1234']).stream())

    expect(s3.requests).toHaveLength(1)
  })

  it('returns null for a missing object', async () => {
    const { storage } = pathStyle()

    expect(await storage.get('missing.txt')).toBeNull()
  })

  it('deletes an object and tolerates a missing one', async () => {
    const { storage, s3 } = pathStyle()
    await storage.put('a.txt', text('x'))

    await storage.delete('a.txt')
    await storage.delete('a.txt')

    expect(s3.objects.size).toBe(0)
  })

  it('throws on a failed request without leaking the response body', async () => {
    const storage = createS3Storage({
      ...base,
      endpoint: 'http://localhost:9000',
      fetch: async () => new Response('secret detail', { status: 500 }),
    })

    await expect(storage.put('a.txt', text('x'))).rejects.toThrow(
      'Storage put "a.txt" failed with status 500',
    )
  })

  it.each(['', '/a', 'a/', 'a//b', '../a', 'a/../b', './a', 'a\\\\b', 'a\\u0000b', 'x'.repeat(1025)])(
    'rejects the key %j',
    async (key) => {
      const { storage, s3 } = pathStyle()

      await expect(storage.put(key, text('x'))).rejects.toThrow('Invalid storage key')
      await expect(storage.get(key)).rejects.toThrow('Invalid storage key')
      await expect(storage.delete(key)).rejects.toThrow('Invalid storage key')
      await expect(storage.signedUrl(key)).rejects.toThrow('Invalid storage key')
      expect(s3.requests).toHaveLength(0)
    },
  )

  it('presigns a GET url with the default expiry', async () => {
    const { storage } = pathStyle()

    const url = new URL(await storage.signedUrl('docs/a.txt'))

    expect(url.origin + url.pathname).toBe('http://localhost:9000/files/docs/a.txt')
    expect(url.searchParams.get('X-Amz-Date')).toBe('20260131T235958Z')
    expect(url.searchParams.get('X-Amz-Expires')).toBe('3600')
    expect(url.searchParams.get('X-Amz-Credential')).toBe(
      'AKIDEXAMPLE/20260131/auto/s3/aws4_request',
    )
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/)
  })

  it('presigns different signatures per method and key', async () => {
    const { storage } = pathStyle()

    const signatures = await Promise.all(
      [
        storage.signedUrl('a.txt'),
        storage.signedUrl('a.txt', { method: 'PUT' }),
        storage.signedUrl('b.txt'),
      ].map(async (url) => new URL(await url).searchParams.get('X-Amz-Signature')),
    )

    expect(new Set(signatures).size).toBe(3)
  })

  it('honours the requested expiry and rejects out-of-range ones', async () => {
    const { storage } = pathStyle()

    const url = new URL(await storage.signedUrl('a.txt', { expiresInSeconds: 60 }))

    expect(url.searchParams.get('X-Amz-Expires')).toBe('60')
    await expect(storage.signedUrl('a.txt', { expiresInSeconds: 0 })).rejects.toThrow()
    await expect(storage.signedUrl('a.txt', { expiresInSeconds: 604_801 })).rejects.toThrow()
  })

  it('refuses to build a storage without credentials', () => {
    expect(() => createStorage({})).toThrow('S3 storage is not configured')
  })
})
`

export const storageConfigSchema = () => `
    S3_ENDPOINT: z.preprocess(blankToUndefined, z.url().optional()),
    S3_REGION: z.preprocess(blankToUndefined, z.string().default('us-east-1')),
    S3_BUCKET: z.preprocess(blankToUndefined, z.string().optional()),
    S3_ACCESS_KEY_ID: z.preprocess(blankToUndefined, z.string().optional()),
    S3_SECRET_ACCESS_KEY: z.preprocess(blankToUndefined, z.string().optional()),`

export const storageConfigRefine = () => `
  .superRefine((env, ctx) => {
    if (env.APP_ENV !== 'production') return
    for (const key of ['S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const) {
      if (!env[key])
        ctx.addIssue({ code: 'custom', path: [key], message: 'required in production' })
    }
  })`

export const storageConfigMapping = () => `
    s3Endpoint: env.S3_ENDPOINT,
    s3Region: env.S3_REGION,
    s3Bucket: env.S3_BUCKET,
    s3AccessKeyId: env.S3_ACCESS_KEY_ID,
    s3SecretAccessKey: env.S3_SECRET_ACCESS_KEY,`

export const s3ProviderHints = () => [
  'storage: set S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY (required when APP_ENV=production), optional S3_REGION (default us-east-1) and S3_ENDPOINT',
  'storage: for R2 use S3_ENDPOINT=https://<account_id>.r2.cloudflarestorage.com and S3_REGION=auto, for MinIO use S3_ENDPOINT=http://localhost:9000. With S3_ENDPOINT the bucket goes in the path (path-style), without it the adapter uses https://<bucket>.s3.<region>.amazonaws.com',
  'storage: on Workers store the secret with: wrangler secret put S3_SECRET_ACCESS_KEY. Browser uploads through signedUrl(key, { method: "PUT" }) need a CORS rule on the bucket',
]
