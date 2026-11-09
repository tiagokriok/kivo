import { expect } from 'vitest'

const credentials = { email: 'ada@example.com', password: 'correct-horse-battery', name: 'Ada' }

const cookieOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ')

export async function exerciseBetterAuth(base: string) {
  const post = (path: string, body: object) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify(body),
    })
  const notes = (headers: Record<string, string> = {}) => fetch(`${base}/notes`, { headers })

  const anonymous = await notes()
  expect(anonymous.status).toBe(401)
  expect(await anonymous.json()).toEqual({ error: 'Unauthorized' })

  const signedUp = await post('/api/auth/sign-up/email', credentials)
  expect(signedUp.status, await signedUp.clone().text()).toBe(200)

  const wrong = await post('/api/auth/sign-in/email', {
    email: credentials.email,
    password: 'wrong-password-123',
  })
  expect(wrong.status).toBe(401)
  expect((await notes()).status).toBe(401)

  const signedIn = await post('/api/auth/sign-in/email', {
    email: credentials.email,
    password: credentials.password,
  })
  expect(signedIn.status, await signedIn.clone().text()).toBe(200)
  const cookie = cookieOf(signedIn)
  const token = signedIn.headers.get('set-auth-token')
  expect(cookie).not.toBe('')
  expect(token).toBeTruthy()

  const withCookie = await notes({ cookie })
  expect(withCookie.status).toBe(200)
  expect(await withCookie.json()).toEqual([])
  expect((await notes({ authorization: `Bearer ${token}` })).status).toBe(200)
  expect((await notes({ authorization: 'Bearer forged' })).status).toBe(401)

  const session = await fetch(`${base}/api/auth/get-session`, { headers: { cookie } })
  expect(await session.json()).toMatchObject({ user: { email: credentials.email } })
}
