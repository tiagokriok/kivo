import { beforeEach, describe, expect, it, vi } from 'vitest'
import { app } from './app'
import { createArticlesTestDb } from './modules/articles/testing'

const send = vi.fn(async (_message: unknown) => {})
const limit = vi.fn(async (_options: { key: string }) => ({ success: true }))
let env: Record<string, unknown>

const request = (path: string, init: RequestInit = {}) => app.request(path, init, env as never)

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })

const signIn = async () => {
  const response = await post('/api/auth/sign-in/anonymous', {})
  expect(response.status).toBe(200)
  return { authorization: `Bearer ${response.headers.get('set-auth-token')}` }
}

const link = { url: 'https://example.com/post' }

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  send.mockClear()
  limit.mockReset().mockResolvedValue({ success: true })
  env = {
    DB: (await createArticlesTestDb()).$client,
    QUEUE: { send },
    BURST_LIMITER: { limit },
    BETTER_AUTH_SECRET: 'a-secret-only-for-these-tests-1234',
    BETTER_AUTH_URL: 'http://localhost',
    VISITOR_DAILY_LIMIT: '2',
  }
})

describe('app', () => {
  it('reports its health', async () => {
    const response = await request('/health')

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'ok' })
  })

  it('documents the articles routes', async () => {
    const document = (await (await request('/openapi.json')).json()) as { paths: object }

    expect(Object.keys(document.paths)).toEqual(['/articles', '/articles/{id}'])
  })

  it('asks for a session', async () => {
    expect((await request('/articles')).status).toBe(401)
    expect((await post('/articles', link)).status).toBe(401)
  })

  it('has no email sign-up', async () => {
    const account = { email: 'a@example.com', password: 'long-enough-1', name: 'A' }

    expect((await post('/api/auth/sign-up/email', account)).status).toBe(400)
  })

  it('does not let a guest edit a profile', async () => {
    const response = await post('/api/auth/update-user', { name: 'New name' }, await signIn())

    expect(response.status).toBe(404)
  })

  it('refuses a large body', async () => {
    const url = `https://example.com/${'a'.repeat(9_000)}`

    expect((await post('/articles', { url }, await signIn())).status).toBe(413)
  })

  it('queues a link of a guest and hides it from the next guest', async () => {
    const [ana, bia] = [await signIn(), await signIn()]

    const response = await post('/articles', link, ana)

    expect(response.status).toBe(202)
    const article = (await response.json()) as { id: string }
    expect(send).toHaveBeenCalledExactlyOnceWith({
      job: 'summarize-article',
      payload: { id: article.id },
    })
    const path = `/articles/${article.id}`
    expect((await request(path, { headers: ana })).status).toBe(200)
    expect(await (await request('/articles', { headers: bia })).json()).toEqual([])
    expect((await request(path, { headers: bia })).status).toBe(404)
    expect((await request(path, { method: 'DELETE', headers: bia })).status).toBe(404)
  })

  it('keeps the daily limit of a visitor who comes back as a new guest', async () => {
    const visitor = { 'cf-connecting-ip': '203.0.113.7' }
    const statuses: number[] = []
    for (let guest = 0; guest < 3; guest += 1) {
      const response = await post('/articles', link, { ...(await signIn()), ...visitor })
      statuses.push(response.status)
    }

    expect(statuses).toEqual([202, 202, 429])
  })

  it('stops a burst before it reaches the database', async () => {
    limit.mockResolvedValue({ success: false })
    env.DB = undefined

    expect((await post('/api/auth/sign-in/anonymous', {})).status).toBe(429)
    expect((await post('/articles', link, { authorization: 'Bearer x' })).status).toBe(429)
  })
})
