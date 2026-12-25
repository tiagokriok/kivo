import { Parser } from 'htmlparser2'
import type { ArticlePage } from '../../domain/ports/article-fetcher.port'

const TEXT_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'li', 'blockquote', 'pre'])
const SKIPPED_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'nav',
  'header',
  'footer',
  'aside',
  'form',
])
const MAX_TITLE_LENGTH = 300

const collapse = (text: string) => text.replace(/\s+/g, ' ').trim()

// Reads a page in one pass and stops asking for more once it has enough text.
export function createPageReader(maxTextLength: number) {
  const blocks: string[] = []
  let length = 0
  let title = ''
  let block = ''
  let inTitle = false
  let inMain = false
  let textDepth = 0
  let skipDepth = 0

  const flush = () => {
    const text = collapse(block)
    block = ''
    if (!text || length >= maxTextLength) return
    blocks.push(text)
    length += text.length + 1
  }

  const parser = new Parser({
    onopentagname(name) {
      if (name === 'title') inTitle = title === ''
      if (SKIPPED_TAGS.has(name)) skipDepth += 1
      if ((name === 'main' || name === 'article') && !inMain) {
        // Whatever came before the main content was navigation.
        inMain = true
        blocks.length = 0
        length = 0
        block = ''
      }
      if (TEXT_TAGS.has(name)) {
        flush()
        textDepth += 1
      }
    },
    ontext(text) {
      if (inTitle && title.length < MAX_TITLE_LENGTH) title += text
      if (textDepth > 0 && skipDepth === 0) block += text
    },
    onclosetag(name) {
      if (name === 'title') inTitle = false
      if (SKIPPED_TAGS.has(name)) skipDepth -= 1
      if (TEXT_TAGS.has(name)) {
        flush()
        textDepth -= 1
      }
    },
  })

  return {
    write: (chunk: string) => parser.write(chunk),
    isFull: () => length >= maxTextLength,
    end(): ArticlePage {
      parser.end()
      flush()
      return {
        title: collapse(title).slice(0, MAX_TITLE_LENGTH),
        text: blocks.join('\n').slice(0, maxTextLength),
      }
    },
  }
}
