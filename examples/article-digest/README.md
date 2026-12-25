# Article Digest

Paste a link, get a short summary. A [Hono](https://hono.dev) API on Cloudflare Workers with guest sessions, D1, Queues and Workers AI, scaffolded with [Kivo](https://github.com/tiagokriok/kivo).

```text
POST /articles ──> checks the link, the guest and the daily limits ──> D1 + Queue ──> 202
                                                                           │
GET /articles/:id <── D1 <── typed summary <── Workers AI <── page text <── job
```

| Route                                       |                                                                            |
| ------------------------------------------- | -------------------------------------------------------------------------- |
| `GET /`                                     | Page to try it in the browser                                              |
| `POST /api/auth/sign-in/anonymous`          | Guest session: a cookie, and a bearer token in the `set-auth-token` header |
| `POST /articles` `{ "url": "https://..." }` | `202` with the queued article                                              |
| `GET /articles`, `GET /articles/:id`        | Your articles: `queued`, `processing`, `done` or `failed`                  |
| `DELETE /articles/:id`                      | Deletes one of your articles                                               |
| `GET /docs`, `GET /openapi.json`            | API reference                                                              |

## What Kivo generated

The first commit of this folder is the untouched output of these commands, plus the packages they said to install. The second one is the feature.

```bash
kivo create article-digest --package-manager pnpm
kivo add config --provider zod
kivo add logger --provider console
kivo add rate-limit --provider memory
kivo add db --provider drizzle-d1
kivo add auth --provider better-auth
kivo add openapi --provider zod-openapi
kivo add queue --provider cloudflare-queues
kivo add resilience --provider native
kivo add ai --provider workers-ai
kivo add scheduler --provider native
kivo g resource articles --entity article --adapter db --protected
kivo g port articles/article-fetcher
kivo g port articles/summary-quota
kivo g adapter articles/web-article-fetcher --port article-fetcher
kivo g adapter articles/d1-summary-quota --port summary-quota
kivo g use-case articles/submit-article --uses article-repository,summary-quota
kivo g use-case articles/delete-article --uses article-repository
kivo g use-case articles/summarize-article --uses article-repository,article-fetcher,summary-quota
kivo g job summarize-article
kivo g schedule purge-expired --cron "17 4 * * *"
```

Written by hand:

- `src/modules/articles`: the entity, the link rules, the use cases and adapters inside the generated files, and the owner on every query. `--protected` checks that someone is signed in, not who owns a row.
- `src/jobs` and `src/schedules`: the bodies of the job and of the cleanup.
- `src/shared/auth`: guest sessions instead of email and password.
- `src/app.ts`, `src/limits.ts`, `src/shared/client-ip.ts`, `src/shared/middleware/burst-limit.middleware.ts`: limits for a public URL.
- `public/` and `wrangler.jsonc`.

`better-auth.middleware.ts` is a file Kivo manages, so a later `kivo add` stops at a conflict there. Run it with `--force` and reapply the edit. `kivo g` is not affected.

## Limits of the public demo

- **AI budget:** 40 model calls per day for everyone (`DAILY_SUMMARY_LIMIT`), counted in D1 by the job right before each call. `0` turns new summaries off.
- **Per visitor:** 5 links per day (`VISITOR_DAILY_LIMIT`), by IP address or IPv6 `/64`, because a new guest session is free. D1 only holds a keyed hash that changes every day.
- **Bursts:** 10 `POST`s per minute per visitor, with the Workers rate limiting binding.
- **Fetching:** only public `https` hostnames on the default port. Redirects are followed by hand, three at most, and each one is checked again. A page is read up to 512 KB or 10,000 characters of text, within 10 seconds, and its content is never sent back to the visitor. A deployed Worker also cannot reach private addresses. `wrangler dev` has no such protection.
- **Prompt injection:** the page is a user message, the model has no tools, and the answer must match a Zod schema. The page shows it as text, never as HTML.
- **Retention:** guests, their sessions and articles are deleted after 7 days.

## Run it

You need Node >= 22 and pnpm.

```bash
pnpm install
pnpm typecheck && pnpm test   # offline, with a local D1 and a fake model
```

To use the app, copy `.dev.vars.example` to `.dev.vars` and fill it in. Workers AI has no local version, so `pnpm dev` asks for a Cloudflare login and uses the account's AI allowance:

```bash
pnpm exec wrangler d1 migrations apply DB --local
pnpm dev
```

## Deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/tiagokriok/kivo/tree/main/examples/article-digest)

The button copies this folder to a new repository in your GitHub account, creates the D1 database and the queue, asks for `BETTER_AUTH_SECRET` (32 or more random characters) and deploys. Later pushes to your copy deploy again. Your copy does not follow changes made here.

To deploy from a repository you already have, such as a fork, import it in the Cloudflare dashboard with `examples/article-digest` as the root directory and `pnpm run deploy` as the deploy command. Then add `BETTER_AUTH_SECRET` in the Worker's settings.

If either build stops with an authentication error or asks for a `database_id`, its API token cannot manage the database or the queue. Add **D1: Edit** and **Queues: Edit** to that token under **My Profile > API Tokens** and retry the build.

From a terminal:

```bash
pnpm exec wrangler login
pnpm run deploy                                         # also creates the database and the queue
pnpm exec wrangler secret put BETTER_AUTH_SECRET        # openssl rand -base64 32
```

`pnpm run deploy` uploads the code first and then applies the D1 migrations, so new code meets the old schema for a few seconds. The app answers with errors until the secret is set.

`public/samples.json` holds the summaries shown to a first-time visitor, as `[{ "url", "digest" }]` copied from `GET /articles/:id`. The section stays hidden while it is empty.
