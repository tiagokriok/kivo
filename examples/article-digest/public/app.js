const POLL_MS = 2_000
const POLL_LIMIT_MS = 120_000

const ERRORS = {
  invalid_url: 'Use a public link that starts with https://.',
  visitor_limit: 'You reached the limit of links for today. Come back tomorrow.',
  daily_limit: 'This demo spent its AI allowance for today. Come back tomorrow.',
  'Too Many Requests': 'Too many requests. Wait a minute and try again.',
}

const FAILURES = {
  fetch_failed: 'The site did not answer, or refused to serve the page.',
  unsupported_page: 'This link is not a web page with text.',
  not_enough_text: 'No article text was found. The page may need JavaScript or a login.',
  daily_limit: ERRORS.daily_limit,
  summary_failed: 'The model could not summarize this page.',
}

const PROGRESS = {
  queued: 'Waiting in the queue…',
  processing: 'Reading the page…',
}

const form = document.querySelector('#submit-form')
const message = document.querySelector('#message')
const template = document.querySelector('#article-template')
const articles = document.querySelector('#articles')
const cards = new Map()

const api = async (path, method = 'GET', body = undefined) => {
  const response = await fetch(path, {
    method,
    ...(body && {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  })
  const data = await response.json().catch(() => ({}))
  return { ok: response.ok, status: response.status, data }
}

// Everything shown comes from a page someone submitted, so it is only ever set as text.
const fill = (card, article) => {
  const { digest, failure, status, url } = article
  card.classList.toggle('failed', status === 'failed')
  card.querySelector('h3').textContent = digest?.title ?? new URL(url).hostname
  card.querySelector('.source').textContent = url
  card.querySelector('.summary').textContent =
    digest?.summary ?? (failure ? FAILURES[failure] : PROGRESS[status])
  card.querySelector('.points').replaceChildren(
    ...(digest?.keyPoints ?? []).map((point) => {
      const item = document.createElement('li')
      item.textContent = point
      return item
    }),
  )
  return card
}

const newCard = () => template.content.firstElementChild.cloneNode(true)

const show = (article, place = 'append') => {
  if (!cards.has(article.id)) {
    cards.set(article.id, newCard())
    articles[place](cards.get(article.id))
    document.querySelector('#yours').hidden = false
  }
  fill(cards.get(article.id), article)
}

const isPending = ({ status }) => status in PROGRESS

const follow = async (article) => {
  const deadline = Date.now() + POLL_LIMIT_MS
  let current = article
  while (isPending(current) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
    const { ok, data } = await api(`/articles/${article.id}`)
    if (ok) {
      current = data
      show(current)
    }
  }
  if (isPending(current)) {
    cards.get(article.id).querySelector('.summary').textContent =
      'This is taking longer than usual. Reload the page later to see the result.'
  }
}

const submit = async (url) => {
  const first = await api('/articles', 'POST', { url })
  if (first.status !== 401) return first
  const guest = await api('/api/auth/sign-in/anonymous', 'POST', {})
  if (!guest.ok) return guest
  localStorage.setItem('guest', '1')
  return api('/articles', 'POST', { url })
}

form.addEventListener('submit', async (event) => {
  event.preventDefault()
  const button = form.querySelector('button')
  button.disabled = true
  message.hidden = true
  try {
    const { ok, data } = await submit(form.elements.url.value.trim())
    if (!ok) throw new Error(ERRORS[data.error] ?? 'Something went wrong. Try again.')
    form.reset()
    show(data, 'prepend')
    follow(data)
  } catch (error) {
    message.textContent =
      error instanceof TypeError ? 'The server is out of reach. Try again.' : error.message
    message.hidden = false
  } finally {
    button.disabled = false
  }
})

const loadSamples = async () => {
  const { data } = await api('/samples.json')
  if (!Array.isArray(data) || data.length === 0) return
  document
    .querySelector('#sample-list')
    .append(...data.map((sample) => fill(newCard(), { status: 'done', ...sample })))
  document.querySelector('#samples').hidden = false
}

const loadArticles = async () => {
  // Only ask when this browser had a guest session, a first visit has nothing to list.
  if (!localStorage.getItem('guest')) return
  const { ok, data } = await api('/articles')
  if (!ok) return
  for (const article of data) show(article)
  for (const article of data.filter(isPending)) follow(article)
}

loadSamples()
loadArticles()
