import { expect, test } from '@playwright/test'
import { PASSWORD } from './helpers'
import { LOCAL_ANON_KEY, LOCAL_SUPABASE_URL } from './local-supabase'

/**
 * Signed-out callers (the anon role) may not run the guest-claim or waitlist-admin
 * functions at all; signed-in users (guests included) still can. Database only, so
 * it runs once, not per device.
 */

const RPC = `${LOCAL_SUPABASE_URL}/rest/v1/rpc`
const SIGNED_OUT = {
  apikey: LOCAL_ANON_KEY,
  Authorization: `Bearer ${LOCAL_ANON_KEY}`,
}

test.skip(({ isMobile }) => isMobile, 'database only, runs on desktop')

for (const [fn, args] of [
  ['create_guest_claim', {}],
  ['redeem_guest_claim', { p_token: '00000000-0000-0000-0000-000000000000' }],
  ['waitlist_admin_list', {}],
] as const) {
  test(`a signed-out caller may not run ${fn}`, async ({ request }) => {
    const res = await request.post(`${RPC}/${fn}`, { headers: SIGNED_OUT, data: args })
    expect(res.ok()).toBe(false)
    expect((await res.json()).message).toContain(`permission denied for function ${fn}`)
  })
}

test('a signed-in user can still run waitlist_admin_list and redeem_guest_claim', async ({
  request,
}) => {
  const login = await request.post(`${LOCAL_SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    headers: { apikey: LOCAL_ANON_KEY },
    data: { email: 'alice@example.com', password: PASSWORD },
  })
  expect(login.ok()).toBe(true)
  const { access_token } = await login.json()
  const signedIn = { apikey: LOCAL_ANON_KEY, Authorization: `Bearer ${access_token}` }

  const list = await request.post(`${RPC}/waitlist_admin_list`, { headers: signedIn, data: {} })
  expect(list.status()).toBe(200)

  // An unknown token moves nothing, but the call itself is allowed.
  const redeem = await request.post(`${RPC}/redeem_guest_claim`, {
    headers: signedIn,
    data: { p_token: '00000000-0000-0000-0000-000000000000' },
  })
  expect(redeem.status()).toBe(200)
  expect(await redeem.json()).toBe(0)
})
