export const FS_STORAGE_ADAPTER_PATH = 'src/shared/adapters/fs-storage.adapter.ts'
export const FS_STORAGE_TEST_PATH = 'src/shared/adapters/fs-storage.adapter.test.ts'
export const FS_DEFAULT_DIR = './.storage'

export const fsStorageAdapter = () => `import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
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

export class SignedUrlUnsupportedError extends Error {
  constructor() {
    super(
      'The fs provider cannot presign URLs. Route uploads and downloads through your API with put and get, or use the s3 provider',
    )
    this.name = 'SignedUrlUnsupportedError'
  }
}

const metadataSchema = z.object({ contentType: z.string() })

const parseKey = (key: string) => {
  const parsed = storageKeySchema.safeParse(key)
  if (!parsed.success) {
    throw new Error(\`Invalid storage key: \${parsed.error.issues[0]?.message ?? 'invalid'}\`)
  }
  return parsed.data
}

const isMissing = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EISDIR')

const ignoreMissing = async (action: Promise<unknown>) => {
  try {
    await action
  } catch (error) {
    if (!isMissing(error)) throw error
  }
}

const contained = async (base: string, target: string) => {
  const [realBase, realTarget] = await Promise.all([realpath(base), realpath(target)])
  if (realTarget !== realBase && !realTarget.startsWith(realBase + sep)) {
    throw new Error('Invalid storage key: escapes the storage root')
  }
}

// Opens the file on the first read. A body nobody reads (a HEAD request, a 304) would otherwise
// hold its file descriptor forever.
const readLazily = (file: string) => {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        reader ??= (
          Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>
        ).getReader()
        const { done, value } = await reader.read()
        if (done) controller.close()
        else controller.enqueue(value)
      },
      cancel: (reason) => reader?.cancel(reason),
    },
    { highWaterMark: 0 },
  )
}

export function createFsStorage(rootDir: string): Storage {
  const root = resolve(rootDir)
  const objectsDir = join(root, 'objects')
  const metaDir = join(root, 'meta')
  const tmpDir = join(root, 'tmp')

  const locate = (key: string) => {
    const name = parseKey(key)
    const file = resolve(objectsDir, name)
    const meta = resolve(metaDir, \`\${name}.json\`)
    if (!file.startsWith(objectsDir + sep) || !meta.startsWith(metaDir + sep)) {
      throw new Error('Invalid storage key: escapes the storage root')
    }
    return { file, meta }
  }

  const prepare = async (base: string, destination: string) => {
    await mkdir(dirname(destination), { recursive: true })
    await contained(base, dirname(destination))
  }

  const publish = async (destination: string, write: (path: string) => Promise<void>) => {
    await mkdir(tmpDir, { recursive: true })
    await contained(root, tmpDir)
    const temporary = join(tmpDir, \`\${crypto.randomUUID()}.tmp\`)
    try {
      await write(temporary)
      await rename(temporary, destination)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
  }

  const readMetadata = async (meta: string) => {
    try {
      await contained(metaDir, meta)
      return metadataSchema.parse(JSON.parse(await readFile(meta, 'utf8')))
    } catch (error) {
      if (isMissing(error) || error instanceof SyntaxError || error instanceof z.ZodError) {
        return null
      }
      throw error
    }
  }

  return {
    async put(key, body: StorageBody, options: PutOptions = {}) {
      const { file, meta } = locate(key)
      await prepare(objectsDir, file)
      if (options.contentType) await prepare(metaDir, meta)
      await publish(file, (path) =>
        body instanceof ArrayBuffer
          ? writeFile(path, new Uint8Array(body))
          : pipeline(Readable.fromWeb(body as never), createWriteStream(path)),
      )
      if (options.contentType) {
        const contentType = options.contentType
        await publish(meta, (path) => writeFile(path, JSON.stringify({ contentType })))
      } else {
        await ignoreMissing(unlink(meta))
      }
    },
    async get(key): Promise<StoredObject | null> {
      const { file, meta } = locate(key)
      let size: number
      try {
        await contained(objectsDir, file)
        const found = await stat(file)
        if (!found.isFile()) return null
        size = found.size
      } catch (error) {
        if (isMissing(error)) return null
        throw error
      }
      const stored = await readMetadata(meta)
      return {
        body: readLazily(file),
        size,
        ...(stored ? { contentType: stored.contentType } : {}),
      }
    },
    async delete(key) {
      const { file, meta } = locate(key)
      for (const [base, path] of [
        [objectsDir, file],
        [metaDir, meta],
      ] as const) {
        await ignoreMissing(contained(base, dirname(path)).then(() => unlink(path)))
      }
    },
    async signedUrl(key, options: SignedUrlOptions = {}) {
      parseKey(key)
      signedUrlOptionsSchema.parse(options)
      throw new SignedUrlUnsupportedError()
    },
  }
}

const storages = new WeakMap<object, Storage>()

export function createStorage(env: NodeJS.ProcessEnv = process.env): Storage {
  const cached = storages.get(env)
  if (cached) return cached
  const storage = createFsStorage(getConfig(env).storageDir)
  storages.set(env, storage)
  return storage
}
`

export const fsStorageTestFile =
  () => `import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createFsStorage, createStorage, SignedUrlUnsupportedError } from './fs-storage.adapter'

let sandbox: string
let root: string

beforeEach(async () => {
  sandbox = await mkdtemp(join(tmpdir(), 'kivo-fs-storage-'))
  root = join(sandbox, 'root')
})

afterEach(async () => {
  await rm(sandbox, { recursive: true, force: true })
})

const text = (value: string) => new TextEncoder().encode(value).buffer as ArrayBuffer
const read = async (body: ReadableStream<Uint8Array> | undefined) => new Response(body).text()

describe('fs storage', () => {
  it('puts and gets an object with its content type and size', async () => {
    const storage = createFsStorage(root)

    await storage.put('docs/readme.txt', text('hello'), { contentType: 'text/plain' })
    const found = await storage.get('docs/readme.txt')

    expect(found?.contentType).toBe('text/plain')
    expect(found?.size).toBe(5)
    expect(await read(found?.body)).toBe('hello')
  })

  it('puts a stream body', async () => {
    const storage = createFsStorage(root)

    await storage.put('stream.txt', new Blob(['streamed']).stream())

    expect(await read((await storage.get('stream.txt'))?.body)).toBe('streamed')
  })

  it('overwrites an object and drops the old content type', async () => {
    const storage = createFsStorage(root)
    await storage.put('a.txt', text('one'), { contentType: 'text/plain' })

    await storage.put('a.txt', text('two'))
    const found = await storage.get('a.txt')

    expect(await read(found?.body)).toBe('two')
    expect(found?.contentType).toBeUndefined()
  })

  it('returns null for a missing object, a prefix or a path through a file', async () => {
    const storage = createFsStorage(root)
    await storage.put('dir/file.txt', text('x'))

    expect(await storage.get('missing.txt')).toBeNull()
    expect(await storage.get('dir')).toBeNull()
    expect(await storage.get('dir/file.txt/deeper')).toBeNull()
  })

  it('deletes an object and tolerates a missing one', async () => {
    const storage = createFsStorage(root)
    await storage.put('gone.txt', text('x'), { contentType: 'text/plain' })

    await storage.delete('gone.txt')
    await storage.delete('gone.txt')
    await storage.delete('never/existed.txt')

    expect(await storage.get('gone.txt')).toBeNull()
  })

  it('leaves no temporary files behind when a stream fails', async () => {
    const storage = createFsStorage(root)
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('boom'))
      },
    })

    await expect(storage.put('bad.bin', failing)).rejects.toThrow('boom')

    expect(await storage.get('bad.bin')).toBeNull()
    expect(await readdir(join(root, 'objects'))).toEqual([])
    expect(await readdir(join(root, 'tmp'))).toEqual([])
  })

  it.each([
    '',
    '/a',
    'a/',
    'a//b',
    '../a',
    'a/../b',
    './a',
    '..',
    'a\\\\b',
    'a\\u0000b',
    '/etc/passwd',
    'x'.repeat(1025),
  ])('rejects the key %j', async (key) => {
    const storage = createFsStorage(root)

    await expect(storage.put(key, text('x'))).rejects.toThrow('Invalid storage key')
    await expect(storage.get(key)).rejects.toThrow('Invalid storage key')
    await expect(storage.delete(key)).rejects.toThrow('Invalid storage key')
    await expect(storage.signedUrl(key)).rejects.toThrow('Invalid storage key')
  })

  it('never reads or writes outside the root', async () => {
    const storage = createFsStorage(root)
    await mkdir(join(sandbox, 'objects'), { recursive: true })
    await writeFile(join(sandbox, 'secret.txt'), 'secret')

    await expect(storage.get('../../secret.txt')).rejects.toThrow('Invalid storage key')
    await expect(storage.put('../../escape.txt', text('x'))).rejects.toThrow('Invalid storage key')

    expect((await readdir(sandbox)).sort()).toEqual(['objects', 'secret.txt'])
  })

  it('rejects a symlinked directory that points outside the root', async () => {
    const storage = createFsStorage(root)
    const outside = join(sandbox, 'outside')
    await mkdir(outside)
    await writeFile(join(outside, 'secret.txt'), 'secret')
    await storage.put('seed.txt', text('x'))
    await symlink(outside, join(root, 'objects', 'link'))

    await expect(storage.get('link/secret.txt')).rejects.toThrow('escapes the storage root')
    await expect(storage.put('link/new.txt', text('x'))).rejects.toThrow('escapes the storage root')
    await expect(storage.delete('link/secret.txt')).rejects.toThrow('escapes the storage root')

    expect(await readdir(outside)).toEqual(['secret.txt'])
    expect(await readFile(join(outside, 'secret.txt'), 'utf8')).toBe('secret')
  })

  it('rejects a symlinked file that points outside the root', async () => {
    const storage = createFsStorage(root)
    await writeFile(join(sandbox, 'secret.txt'), 'secret')
    await storage.put('seed.txt', text('x'))
    await symlink(join(sandbox, 'secret.txt'), join(root, 'objects', 'leak.txt'))

    await expect(storage.get('leak.txt')).rejects.toThrow('escapes the storage root')
  })

  it('cannot presign urls', async () => {
    const storage = createFsStorage(root)

    await expect(storage.signedUrl('a.txt')).rejects.toBeInstanceOf(SignedUrlUnsupportedError)
    await expect(storage.signedUrl('a.txt', { expiresInSeconds: 0 })).rejects.toThrow()
  })

  it('builds from STORAGE_DIR', async () => {
    const storage = createStorage({ STORAGE_DIR: root })

    await storage.put('bound.txt', text('x'))

    expect(await read((await createFsStorage(root).get('bound.txt'))?.body)).toBe('x')
  })

  it('returns the same instance for the same env', () => {
    const env = { STORAGE_DIR: root }

    expect(createStorage(env)).toBe(createStorage(env))
  })

  it('refuses to build in production without STORAGE_DIR', () => {
    expect(() => createStorage({ APP_ENV: 'production' })).toThrow()
  })
})
`

export const fsConfigSchema = () => `
    STORAGE_DIR: z.preprocess(blankToUndefined, z.string().trim().min(1).optional()),`

export const fsConfigRefine = () => `
  .superRefine((env, ctx) => {
    if (env.APP_ENV !== 'production') return
    if (!env.STORAGE_DIR) {
      ctx.addIssue({ code: 'custom', path: ['STORAGE_DIR'], message: 'required in production' })
    }
  })`

export const fsConfigMapping = () => `
    storageDir: env.STORAGE_DIR ?? '${FS_DEFAULT_DIR}',`

export const fsProviderHints = () => [
  `storage: files live under STORAGE_DIR (required when APP_ENV=production, default ${FS_DEFAULT_DIR} in development). Point it at a persistent volume and add ${FS_DEFAULT_DIR} to .gitignore`,
  'storage: signedUrl is unsupported and throws SignedUrlUnsupportedError (from fs-storage.adapter); serve downloads and accept uploads through your API with get and put, or use --provider s3 for presigned URLs',
]
