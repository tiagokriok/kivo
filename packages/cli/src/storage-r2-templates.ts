export const R2_STORAGE_ADAPTER_PATH = 'src/shared/adapters/r2-storage.adapter.ts'
export const R2_STORAGE_TEST_PATH = 'src/shared/adapters/r2-storage.adapter.test.ts'
export const R2_DEFAULT_BINDING = 'BUCKET'

export const r2StorageAdapter = () => `import { z } from 'zod'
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

export type R2StorageOptions = {
  maxBufferBytes?: number
}

export const MAX_BUFFER_BYTES = 10 * 1024 * 1024

export class SignedUrlUnsupportedError extends Error {
  constructor() {
    super(
      'R2 bindings cannot presign URLs. Route uploads and downloads through your API with put and get, or use the s3 provider with R2 access keys',
    )
    this.name = 'SignedUrlUnsupportedError'
  }
}

const r2Schema = z.custom<R2Bucket>(
  (value) =>
    typeof value === 'object' &&
    value !== null &&
    'put' in value &&
    'get' in value &&
    'delete' in value,
)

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

export function createR2Storage(bucket: R2Bucket, options: R2StorageOptions = {}): Storage {
  const { maxBufferBytes = MAX_BUFFER_BYTES } = options

  const payload = async (key: string, body: StorageBody, contentLength: number | undefined) => {
    if (body instanceof ArrayBuffer) return body
    if (contentLength !== undefined && typeof FixedLengthStream !== 'undefined') {
      return body.pipeThrough(new FixedLengthStream(contentLength))
    }
    return buffer(body, maxBufferBytes, key)
  }

  return {
    async put(key, body, putOptions: PutOptions = {}) {
      const name = parseKey(key)
      const { contentType, contentLength } = putOptions
      await bucket.put(
        name,
        await payload(name, body, contentLength),
        contentType ? { httpMetadata: { contentType } } : undefined,
      )
    },
    async get(key): Promise<StoredObject | null> {
      const object = await bucket.get(parseKey(key))
      if (!object) return null
      const contentType = object.httpMetadata?.contentType
      return {
        body: object.body,
        size: object.size,
        ...(contentType ? { contentType } : {}),
      }
    },
    async delete(key) {
      await bucket.delete(parseKey(key))
    },
    async signedUrl(key, signedOptions: SignedUrlOptions = {}) {
      parseKey(key)
      signedUrlOptionsSchema.parse(signedOptions)
      throw new SignedUrlUnsupportedError()
    },
  }
}

const storages = new WeakMap<object, Storage>()

export function createStorage(env: object): Storage {
  const cached = storages.get(env)
  if (cached) return cached
  const { r2Binding } = getConfig(env)
  const bucket = r2Schema.safeParse((env as Record<string, unknown>)[r2Binding])
  if (!bucket.success) {
    throw new Error(
      \`R2 binding "\${r2Binding}" not found. Declare it under r2_buckets in wrangler.jsonc\`,
    )
  }
  const storage = createR2Storage(bucket.data)
  storages.set(env, storage)
  return storage
}
`

export const r2StorageTestFile =
  () => `import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createR2Storage, createStorage, SignedUrlUnsupportedError } from './r2-storage.adapter'

const BINDING = '${R2_DEFAULT_BINDING}'

let instance: Miniflare
let bucket: R2Bucket

beforeAll(async () => {
  instance = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default { fetch: () => new Response("ok") }',
      r2Buckets: { [BINDING]: 'test' },
    }),
  )
  bucket = (await instance.getR2Bucket(BINDING)) as unknown as R2Bucket
})

afterAll(async () => {
  await instance.dispose()
})

const text = (value: string) => new TextEncoder().encode(value).buffer as ArrayBuffer

describe('r2 storage', () => {
  it('puts and gets an object with its content type and size', async () => {
    const storage = createR2Storage(bucket)

    await storage.put('docs/readme.txt', text('hello'), { contentType: 'text/plain' })
    const found = await storage.get('docs/readme.txt')

    expect(found?.contentType).toBe('text/plain')
    expect(found?.size).toBe(5)
    expect(await new Response(found?.body).text()).toBe('hello')
  })

  it('puts a stream body', async () => {
    const storage = createR2Storage(bucket)

    await storage.put('stream.txt', new Blob(['streamed']).stream())

    expect(await new Response((await storage.get('stream.txt'))?.body).text()).toBe('streamed')
  })

  it('rejects an unknown-length stream above maxBufferBytes', async () => {
    const storage = createR2Storage(bucket, { maxBufferBytes: 4 })

    await expect(storage.put('big.bin', new Blob(['12345']).stream())).rejects.toThrow(
      'exceeds 4 bytes',
    )
    expect(await storage.get('big.bin')).toBeNull()
  })

  it('returns null for a missing object', async () => {
    expect(await createR2Storage(bucket).get('missing.txt')).toBeNull()
  })

  it('deletes an object and tolerates a missing one', async () => {
    const storage = createR2Storage(bucket)
    await storage.put('gone.txt', text('x'))

    await storage.delete('gone.txt')
    await storage.delete('gone.txt')

    expect(await storage.get('gone.txt')).toBeNull()
  })

  it.each(['', '/a', 'a/', 'a//b', '../a', 'a/../b', './a', 'a\\\\b', 'a\\u0000b', 'x'.repeat(1025)])(
    'rejects the key %j',
    async (key) => {
      const storage = createR2Storage(bucket)

      await expect(storage.put(key, text('x'))).rejects.toThrow('Invalid storage key')
      await expect(storage.get(key)).rejects.toThrow('Invalid storage key')
      await expect(storage.delete(key)).rejects.toThrow('Invalid storage key')
      await expect(storage.signedUrl(key)).rejects.toThrow('Invalid storage key')
    },
  )

  it('cannot presign urls', async () => {
    const storage = createR2Storage(bucket)

    await expect(storage.signedUrl('a.txt')).rejects.toBeInstanceOf(SignedUrlUnsupportedError)
    await expect(storage.signedUrl('a.txt', { expiresInSeconds: 0 })).rejects.toThrow()
  })

  it('builds from the configured binding name', async () => {
    const storage = createStorage({ [BINDING]: bucket })

    await storage.put('bound.txt', text('x'))

    expect(await new Response((await storage.get('bound.txt'))?.body).text()).toBe('x')
  })

  it('reads a custom binding name from R2_BINDING', async () => {
    const storage = createStorage({ R2_BINDING: 'FILES', FILES: bucket })

    await storage.put('custom.txt', text('y'))

    expect(await new Response((await storage.get('custom.txt'))?.body).text()).toBe('y')
  })

  it('returns the same instance for the same env', () => {
    const env = { [BINDING]: bucket }

    expect(createStorage(env)).toBe(createStorage(env))
  })

  it('refuses to build without the binding', () => {
    expect(() => createStorage({})).toThrow('R2 binding "${R2_DEFAULT_BINDING}" not found')
  })
})
`

export const r2ConfigSchema = () => `
    R2_BINDING: z.preprocess(blankToUndefined, z.string().trim().min(1).default('${R2_DEFAULT_BINDING}')),`

export const r2ConfigMapping = () => `
    r2Binding: env.R2_BINDING,`

export const r2ProviderHints = () => [
  `wrangler.jsonc: add "r2_buckets": [{ "binding": "${R2_DEFAULT_BINDING}", "bucket_name": "<bucket_name>" }], create the bucket with: wrangler r2 bucket create <bucket_name>`,
  `the binding name is read from R2_BINDING (default ${R2_DEFAULT_BINDING}); set it under "vars" in wrangler.jsonc if you use another name. No access keys needed`,
  'storage: R2 bindings cannot presign URLs. signedUrl throws SignedUrlUnsupportedError (from r2-storage.adapter); route uploads and downloads through your API, or use --provider s3 with R2 access keys for presigned URLs',
]
