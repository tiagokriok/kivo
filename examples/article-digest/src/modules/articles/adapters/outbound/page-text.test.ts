import { describe, expect, it } from 'vitest'
import { createPageReader } from './page-text'

const read = (html: string, maxTextLength = 1_000) => {
  const page = createPageReader(maxTextLength)
  page.write(html)
  return page.end()
}

describe('page reader', () => {
  it('keeps the title and the text blocks', () => {
    const page = read(
      '<title> My  post </title><h1>Hello</h1><p>One &amp; <b>two</b>\n three</p><ul><li>Four</li></ul>',
    )

    expect(page).toEqual({ title: 'My post', text: 'Hello\nOne & two three\nFour' })
  })

  it('skips scripts, navigation and forms', () => {
    const page = read(
      '<nav><li>Home</li></nav><p>Kept</p><script>var p = "<p>no</p>"</script><form><p>Email</p></form><footer><p>Legal</p></footer>',
    )

    expect(page.text).toBe('Kept')
  })

  it('drops what came before the main content', () => {
    expect(read('<p>Cookie notice</p><article><p>Story</p></article>').text).toBe('Story')
  })

  it('reads tags split between chunks', () => {
    const page = createPageReader(1_000)
    for (const chunk of ['<ti', 'tle>Split</tit', 'le><p>He', 'llo</', 'p>']) page.write(chunk)

    expect(page.end()).toEqual({ title: 'Split', text: 'Hello' })
  })

  it('reports when it has enough text and cuts the rest', () => {
    const page = createPageReader(10)
    expect(page.isFull()).toBe(false)

    page.write('<p>123456789012345</p><p>more</p>')

    expect(page.isFull()).toBe(true)
    expect(page.end().text).toBe('1234567890')
  })

  it('stays fast on a hostile page', () => {
    const start = performance.now()

    read('<script><p><div '.repeat(32_000))

    expect(performance.now() - start).toBeLessThan(2_000)
  })
})
