import { rm } from 'node:fs/promises'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { type Server, stopServer, waitForHealth } from './full-stack-fixture.js'
import {
  closeResources,
  exerciseV06,
  makeRoot,
  scaffoldV06,
  signingKeys,
  startResources,
  startV06Server,
  type V06Resources,
} from './full-stack-v06-fixture.js'

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'v0.6 full stack on workers via wrangler dev (integration)',
  () => {
    let root: string | undefined
    let resources: V06Resources | undefined
    let server: Server | undefined

    beforeAll(async () => {
      root = await makeRoot()
      resources = await startResources()
    })

    afterAll(async () => {
      await stopServer(server)
      await closeResources(resources)
      if (root) await rm(root, { recursive: true, force: true })
    })

    it('runs websocket, ai and mcp with auth, resilience, logger, telemetry and the v0.5 stack', {
      timeout: 900_000,
    }, async () => {
      if (!root || !resources) throw new Error('resources not started')
      const app = await scaffoldV06(root, 'cloudflare-workers', resources)
      const keys = signingKeys()
      const started = await startV06Server(app, 'cloudflare-workers', resources, keys)
      server = started.server
      await waitForHealth(`http://127.0.0.1:${started.port}`, server)
      await exerciseV06(app, started.port, server, resources, keys)
    })
  },
)
