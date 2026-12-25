import { describe, expect, it } from 'vitest'
import { parseArticleUrl } from './article-url'

describe('parseArticleUrl', () => {
  it('accepts a public https link and drops the fragment', () => {
    expect(parseArticleUrl('https://example.com/post?page=2#top')?.href).toBe(
      'https://example.com/post?page=2',
    )
  })

  it('resolves a relative redirect against the page it came from', () => {
    const base = new URL('https://example.com/old')

    expect(parseArticleUrl('/new', base)?.href).toBe('https://example.com/new')
  })

  it.each([
    'not a url',
    '',
    'http://example.com',
    'ftp://example.com/file',
    'file:///etc/passwd',
    'data:text/html,hello',
    'https://example.com:8443/',
    'https://user:pass@example.com/',
    'https://127.0.0.1/',
    'https://169.254.169.254/latest/meta-data/',
    'https://0x7f000001/',
    'https://2130706433/',
    'https://127.1/',
    'https://[::1]/',
    'https://[::ffff:10.0.0.1]/',
    'https://localhost/',
    'https://localhost./',
    'https://app.localhost/',
    'https://printer.local/',
    'https://metadata.google.internal/',
    'https://intranet/',
    `https://example.com/${'a'.repeat(3_000)}`,
  ])('refuses %s', (link) => {
    expect(parseArticleUrl(link)).toBeUndefined()
  })

  it('refuses a redirect to a private host', () => {
    expect(parseArticleUrl('//10.0.0.1/admin', new URL('https://example.com/'))).toBeUndefined()
  })
})
