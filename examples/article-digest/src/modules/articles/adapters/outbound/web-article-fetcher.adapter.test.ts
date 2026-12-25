import { describe, expect, it, vi } from 'vitest'
import { aPage, htmlResponse, LONG_TEXT } from '../../testing'
import {
  createWebArticleFetcher,
  MAX_PAGE_BYTES,
  MAX_REDIRECTS,
  MAX_TEXT_LENGTH,
} from './web-article-fetcher.adapter'

const LINK = 'https://example.com/post'

const fetcherFor = (respond: (url: string, init?: RequestInit) => Response | Promise<Response>) => {
  const request = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    respond(String(input), init),
  )
  return { request, fetcher: createWebArticleFetcher({ fetch: request, timeoutMs: 50 }) }
}

const redirect = (location: string) => new Response(null, { status: 302, headers: { location } })

describe('webArticleFetcher', () => {
  it('returns the title and text of a page without letting fetch follow redirects', async () => {
    const { request, fetcher } = fetcherFor(() => htmlResponse(aPage()))

    expect(await fetcher.fetch(LINK)).toEqual({ title: 'A post about queues', text: LONG_TEXT })
    expect(request).toHaveBeenCalledExactlyOnceWith(
      LINK,
      expect.objectContaining({ redirect: 'manual' }),
    )
  })

  it('follows a redirect to another public page', async () => {
    const { request, fetcher } = fetcherFor((url) =>
      url === LINK ? redirect('https://www.example.com/post') : htmlResponse(aPage()),
    )

    await fetcher.fetch(LINK)

    expect(request.mock.calls.map(([url]) => url)).toEqual([LINK, 'https://www.example.com/post'])
  })

  it.each([
    'https://169.254.169.254/latest/meta-data/',
    'http://example.com/post',
    'https://localhost/',
  ])('refuses a redirect to %s', async (target) => {
    const { request, fetcher } = fetcherFor(() => redirect(target))

    await expect(fetcher.fetch(LINK)).rejects.toMatchObject({
      reason: 'fetch_failed',
      retryable: false,
    })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('gives up on a redirect loop', async () => {
    const { request, fetcher } = fetcherFor(() => redirect(LINK))

    await expect(fetcher.fetch(LINK)).rejects.toMatchObject({ reason: 'fetch_failed' })
    expect(request).toHaveBeenCalledTimes(MAX_REDIRECTS + 1)
  })

  it('refuses a file that is not a page', async () => {
    const { fetcher } = fetcherFor(
      () => new Response('%PDF', { headers: { 'content-type': 'application/pdf' } }),
    )

    await expect(fetcher.fetch(LINK)).rejects.toMatchObject({ reason: 'unsupported_page' })
  })

  it('refuses a page with almost no text', async () => {
    const { fetcher } = fetcherFor(() => htmlResponse(aPage('<p>Enable JavaScript</p>')))

    await expect(fetcher.fetch(LINK)).rejects.toMatchObject({ reason: 'not_enough_text' })
  })

  it.each([
    [404, false],
    [429, true],
    [503, true],
  ])('marks status %i as retryable: %s', async (status, retryable) => {
    const { fetcher } = fetcherFor(() => new Response('no', { status }))

    await expect(fetcher.fetch(LINK)).rejects.toMatchObject({ reason: 'fetch_failed', retryable })
  })

  it('times out on a server that never answers', async () => {
    const { fetcher } = fetcherFor(
      (_url, init) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        }),
    )

    await expect(fetcher.fetch(LINK)).rejects.toMatchObject({
      reason: 'fetch_failed',
      retryable: true,
    })
  })

  it.each([
    ['of markup', '<div></div>', MAX_PAGE_BYTES],
    ['of text', `<p>${'word '.repeat(200)}</p>`, MAX_TEXT_LENGTH * 2],
  ])('stops reading an endless page %s', async (_name, piece, limit) => {
    const chunk = new TextEncoder().encode(piece.repeat(Math.ceil(4_096 / piece.length)))
    let sent = 0
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += chunk.byteLength
        controller.enqueue(chunk)
      },
      cancel,
    })
    const { fetcher } = fetcherFor(
      () => new Response(body, { headers: { 'content-type': 'text/html' } }),
    )

    await fetcher.fetch(LINK).catch(() => undefined)

    expect(cancel).toHaveBeenCalledOnce()
    expect(sent).toBeLessThan(limit + 4 * chunk.byteLength)
  })

  it('decodes the charset the server declares', async () => {
    const text = 'Uma página em português. '.repeat(12)
    const bytes = Uint8Array.from(`<p>${text}</p>`, (char) => char.charCodeAt(0))
    const { fetcher } = fetcherFor(
      () => new Response(bytes, { headers: { 'content-type': 'text/html; charset=ISO-8859-1' } }),
    )

    expect((await fetcher.fetch(LINK)).text).toBe(text.trim())
  })
})
