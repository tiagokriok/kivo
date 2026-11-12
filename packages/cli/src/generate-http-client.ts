import { CONFIG_PATH } from './capabilities.js'
import { applyGenerated, type GenerateOptions, validateName } from './generate.js'
import {
  HTTP_CLIENT_PATH,
  httpClientExampleFiles,
  httpClientExamplePath,
  httpClientExampleTestPath,
  httpClientsOf,
  MAX_HTTP_CLIENT_NAME,
} from './http-templates.js'
import { type CliIo, UsageError } from './io.js'
import type { Manifest } from './manifest.js'
import type { PlannedChange } from './plan.js'
import { toPascalCase } from './render.js'

export function validateHttpClientName(name: string | undefined): string {
  const valid = validateName('http-client', name)
  if (valid.length > MAX_HTTP_CLIENT_NAME) {
    throw new UsageError(
      `http-client name "${valid}" is longer than ${MAX_HTTP_CLIENT_NAME} characters`,
    )
  }
  return valid
}

function parseBaseUrl(value: string | undefined): string {
  const raw = value?.trim()
  if (!raw) throw new UsageError('missing --base-url <url>')
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new UsageError(`invalid --base-url "${raw}": not a URL`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UsageError(`invalid --base-url "${raw}": use http or https`)
  }
  if (url.username || url.password) {
    throw new UsageError('invalid --base-url: credentials do not belong in the URL, use the token')
  }
  return raw
}

export async function generateHttpClient(
  root: string,
  manifest: Manifest,
  name: string,
  baseUrlInput: string | undefined,
  options: GenerateOptions,
  io: CliIo,
): Promise<{ changes: PlannedChange[]; hints: string[] }> {
  if (!manifest.capabilities.http) {
    throw new UsageError('http-client requires http. Run: kivo add http --provider fetch')
  }
  const baseUrl = parseBaseUrl(baseUrlInput)
  const clients = httpClientsOf(manifest)
  const pascal = toPascalCase(name)
  const clash = clients.find(
    (client) => client.name !== name && toPascalCase(client.name) === pascal,
  )
  if (clash) {
    throw new UsageError(`http-client "${name}" collides with "${clash.name}" (same identifier)`)
  }
  const recorded = clients.some((client) => client.name === name)
  const next: Manifest = {
    ...manifest,
    httpClients: recorded
      ? clients.map((client) => (client.name === name ? { name, baseUrl } : client))
      : [...clients, { name, baseUrl }],
  }
  const targets = [
    ...(recorded ? [] : [httpClientExamplePath(name), httpClientExampleTestPath(name)]),
    CONFIG_PATH,
    HTTP_CLIENT_PATH,
  ]
  const { changes } = await applyGenerated(
    root,
    manifest,
    next,
    targets,
    options,
    io,
    [],
    (current) =>
      httpClientsOf(current).some((client) => client.name === name)
        ? httpClientExampleFiles(name)
        : {},
  )
  const prefix = `HTTP_${name.toUpperCase().replaceAll('-', '_')}`
  return {
    changes,
    hints: [
      `http-client: ${prefix}_BASE_URL overrides the base url, ${prefix}_TOKEN (bearer, required when APP_ENV=production). Call getHttpClient(env, '${name}') from src/shared/http/client`,
    ],
  }
}
