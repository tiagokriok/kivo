import { ArticleFailure } from '../../domain/article-failure'
import { parseArticleUrl } from '../../domain/article-url'
import type { ArticleFetcher } from '../../domain/ports/article-fetcher.port'
import { createPageReader } from './page-text'

export const MAX_REDIRECTS = 3
export const MAX_PAGE_BYTES = 512 * 1024
export const MAX_TEXT_LENGTH = 10_000
const MIN_TEXT_LENGTH = 200
const TIMEOUT_MS = 10_000
const USER_AGENT = 'article-digest (+https://github.com/tiagokriok/kivo)'

export type WebArticleFetcherOptions = {
  fetch?: typeof fetch
  timeoutMs?: number
}

const decoderFor = (contentType: string) => {
  const charset = /charset="?([\w-]+)/.exec(contentType)?.[1] ?? 'utf-8'
  try {
    return new TextDecoder(charset)
  } catch {
    return new TextDecoder()
  }
}

const isRedirect = (status: number) => [301, 302, 303, 307, 308].includes(status)

export function createWebArticleFetcher(options: WebArticleFetcherOptions = {}): ArticleFetcher {
  const { timeoutMs = TIMEOUT_MS } = options
  const request = options.fetch ?? ((input, init) => fetch(input, init))

  // Redirects are followed by hand so every hop goes through parseArticleUrl.
  const open = async (link: string, signal: AbortSignal) => {
    let url = parseArticleUrl(link)
    for (let hop = 0; url && hop <= MAX_REDIRECTS; hop += 1) {
      const response = await request(url.href, {
        redirect: 'manual',
        signal,
        headers: { accept: 'text/html,text/plain;q=0.9', 'user-agent': USER_AGENT },
      })
      if (!isRedirect(response.status)) return response
      await response.body?.cancel()
      url = parseArticleUrl(response.headers.get('location') ?? '', url)
    }
    throw new ArticleFailure('fetch_failed')
  }

  const readText = async (response: Response) => {
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    const type = contentType.split(';')[0]?.trim()
    const isHtml = type === 'text/html' || type === 'application/xhtml+xml'
    if (!response.body || !(isHtml || type === 'text/plain')) {
      await response.body?.cancel()
      throw new ArticleFailure('unsupported_page')
    }
    const page = createPageReader(MAX_TEXT_LENGTH)
    const decoder = decoderFor(contentType)
    const reader = response.body.getReader()
    let plain = ''
    let bytes = 0
    while (bytes < MAX_PAGE_BYTES && !page.isFull() && plain.length < MAX_TEXT_LENGTH) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      const chunk = decoder.decode(value, { stream: true })
      if (isHtml) page.write(chunk)
      else plain += chunk
    }
    await reader.cancel()
    return isHtml ? page.end() : { title: '', text: plain.trim().slice(0, MAX_TEXT_LENGTH) }
  }

  return {
    async fetch(link) {
      try {
        const response = await open(link, AbortSignal.timeout(timeoutMs))
        if (!response.ok) {
          await response.body?.cancel()
          const retryable = response.status === 429 || response.status >= 500
          throw new ArticleFailure('fetch_failed', { retryable })
        }
        const page = await readText(response)
        if (page.text.length < MIN_TEXT_LENGTH) throw new ArticleFailure('not_enough_text')
        return page
      } catch (error) {
        if (error instanceof ArticleFailure) throw error
        throw new ArticleFailure('fetch_failed', { retryable: true, cause: error })
      }
    },
  }
}
