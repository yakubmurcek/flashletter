import { createHmac } from 'node:crypto'
import { expect, type APIRequestContext, test } from '@playwright/test'
import { fakeSecret } from '../playwright.config'
import { LOCAL_ANON_KEY, LOCAL_SERVICE_ROLE_KEY, LOCAL_SUPABASE_URL } from './local-supabase'

// Same secret the e2e build runs with (playwright.config.ts), same format as
// lib/utils/unsubscribe-token.ts: the link a real waitlist email carries.
const SECRET = fakeSecret('unsubscribe-')
const sign = (email: string) =>
  `${Buffer.from(email).toString('base64url')}.${createHmac('sha256', SECRET).update(email).digest('base64url')}`

// The database's own API, to check the outcome and to try it directly the way an attacker could.
const REST = `${LOCAL_SUPABASE_URL}/rest/v1`
const as = (key: string) => ({ apikey: key, Authorization: `Bearer ${key}` })

async function isOnWaitlist(request: APIRequestContext, email: string) {
  const res = await request.get(
    `${REST}/waitlist?select=id&email=eq.${encodeURIComponent(email)}`,
    {
      headers: as(LOCAL_SERVICE_ROLE_KEY),
    },
  )
  expect(res.ok()).toBe(true)
  return ((await res.json()) as unknown[]).length === 1
}

async function joinWaitlist(request: APIRequestContext): Promise<string> {
  const email = `e2e-waitlist-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`
  const res = await request.post('/api/waitlist', { data: { email, privacyConsent: true } })
  expect(res.ok()).toBe(true)
  expect(await isOnWaitlist(request, email)).toBe(true)
  return email
}

test('typing someone else’s email never removes them from the waitlist', async ({
  page,
  request,
}) => {
  const email = await joinWaitlist(request)

  // The page offers no form, only the link or the contact address.
  await page.goto('/unsubscribe')
  await expect(page.getByText('Use the unsubscribe link')).toBeVisible()
  await expect(page.getByRole('textbox')).toHaveCount(0)

  // Neither the route nor the database function takes a bare email.
  const viaRoute = await request.post('/api/waitlist/unsubscribe', { data: { email } })
  expect(viaRoute.status()).toBe(400)
  const viaDatabase = await request.post(`${REST}/rpc/waitlist_unsubscribe`, {
    headers: as(LOCAL_ANON_KEY),
    data: { p_email: email },
  })
  // Permission denied for the anon role, not a typo'd URL.
  expect([401, 403]).toContain(viaDatabase.status())

  expect(await isOnWaitlist(request, email)).toBe(true)
})

test('the link from a waitlist email removes the subscriber', async ({ page, request }) => {
  const email = await joinWaitlist(request)

  await page.goto(`/unsubscribe?token=${sign(email)}`)
  await expect(page.getByText('successfully removed from our waitlist')).toBeVisible()

  expect(await isOnWaitlist(request, email)).toBe(false)
})

test('a signed-out visitor may not call the waitlist admin list', async ({ request }) => {
  const res = await request.post(`${REST}/rpc/waitlist_admin_list`, {
    headers: as(LOCAL_ANON_KEY),
    data: {},
  })
  expect([401, 403]).toContain(res.status())
  expect(await res.text()).toContain('permission denied for function waitlist_admin_list')
})
