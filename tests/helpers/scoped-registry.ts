import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

type Release = { version: string; tarball: string; dependencies: Record<string, string> }

// An npm registry with the given releases of one package. Set as the registry of that package's
// scope, everything else still comes from the default one.
export async function scopedRegistry(name: string, releases: Release[]) {
  const server = createServer(async (request, response) => {
    const { port } = server.address() as AddressInfo
    const url = decodeURIComponent(request.url ?? '')
    const requested = releases.find(({ version }) => url === `/${version}.tgz`)
    if (requested) return void response.end(await readFile(requested.tarball))
    if (url !== `/${name}`) return void response.writeHead(404).end()
    const versions = await Promise.all(
      releases.map(async ({ version, tarball, dependencies }) => {
        const integrity = createHash('sha512')
          .update(await readFile(tarball))
          .digest('base64')
        const dist = {
          tarball: `http://127.0.0.1:${port}/${version}.tgz`,
          integrity: `sha512-${integrity}`,
        }
        return [version, { name, version, dependencies, dist }] as const
      }),
    )
    response.setHeader('content-type', 'application/json')
    const latest = releases.at(-1)?.version
    response.end(
      JSON.stringify({ name, 'dist-tags': { latest }, versions: Object.fromEntries(versions) }),
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const scope = name.split('/')[0]
  return {
    env: { [`npm_config_${scope}:registry`]: `http://127.0.0.1:${port}/` },
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}
