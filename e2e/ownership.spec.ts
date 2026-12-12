import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { expect, test } from '@playwright/test'
import { PASSWORD, signIn } from './helpers'
import { LOCAL_ANON_KEY, LOCAL_SUPABASE_URL } from './local-supabase'

/**
 * The ID swap: Alice, signed in, puts Bob's campaign id where her own belongs.
 * Asked two ways, because either guard alone can be lost in a refactor:
 * through our API routes (the session and ownership checks in the route) and
 * straight at the database with her own token (row-level security), which is
 * what anyone can do from the browser console with the public anon key.
 * After every attempt Bob's campaign must be exactly as the seed left it.
 */

const ALICE = 'alice@example.com'
const BOB = 'bob@example.com'
const ALICE_ID = '11111111-1111-1111-1111-111111111111'
const BOB_ID = '22222222-2222-2222-2222-222222222222'
const BOB_CAMPAIGN_ID = 'bbbbbbbb-0000-0000-0000-000000000001'
const BOB_EMAILS = [1, 2, 3].map((day) => ({
  subject: `Bob onboarding: day ${day}`,
  preview: `Preview ${day}`,
  content: `Body of email ${day}`,
}))

/** Postgres' "row-level security refused this write", as opposed to any other failure. */
const REFUSED_BY_RLS = '42501'

const sessions = new Map<string, Promise<SupabaseClient>>()

/**
 * The database as that user sees it. One sign-in per user and worker: the local
 * auth server allows 30 sign-ins per 5 minutes, shared with every other spec.
 */
function databaseAs(email: string): Promise<SupabaseClient> {
  let session = sessions.get(email)
  if (!session) {
    session = (async () => {
      const client = createClient(LOCAL_SUPABASE_URL, LOCAL_ANON_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      })
      const { error } = await client.auth.signInWithPassword({ email, password: PASSWORD })
      expect(error, `${email} signs in to the local database`).toBeNull()
      return client
    })()
    sessions.set(email, session)
  }
  return session
}

/** Bob's own view of his campaign: the proof that nothing Alice tried went through. */
async function expectBobsCampaignUntouched() {
  const bob = await databaseAs(BOB)
  const campaign = await bob
    .from('campaigns')
    .select('name, user_id')
    .eq('id', BOB_CAMPAIGN_ID)
    .maybeSingle()
  expect(campaign.error).toBeNull()
  expect(campaign.data).toEqual({ name: 'Bob onboarding', user_id: BOB_ID })
  const emails = await bob
    .from('emails')
    .select('subject, preview, content')
    .eq('campaign_id', BOB_CAMPAIGN_ID)
    .order('day')
  expect(emails.error).toBeNull()
  expect(emails.data).toEqual(BOB_EMAILS)
}

test.afterEach(expectBobsCampaignUntouched)

test("our API refuses another user's campaign id", async ({ page }) => {
  await signIn(page, ALICE)

  const deleted = await page.request.delete(`/api/campaigns/${BOB_CAMPAIGN_ID}`)
  expect([403, 404]).toContain(deleted.status())

  // Regenerating into a campaign replaces its emails, so it must own-check first.
  const body = {
    landingUrl: 'https://example.com',
    config: { tone: 'friendly', campaignType: 'launch', days: 1 },
    campaignId: BOB_CAMPAIGN_ID,
  }
  for (const route of ['/api/generate-emails', '/api/generate-emails/stream']) {
    const generated = await page.request.post(route, { data: body })
    expect(generated.status(), route).toBe(403)
  }
})

test("the database hides another user's campaign, emails and versions", async () => {
  const alice = await databaseAs(ALICE)
  const bob = await databaseAs(BOB)

  const campaigns = await alice.from('campaigns').select('id').eq('id', BOB_CAMPAIGN_ID)
  expect(campaigns.error).toBeNull()
  expect(campaigns.data).toEqual([])

  const emails = await alice.from('emails').select('id').eq('campaign_id', BOB_CAMPAIGN_ID)
  expect(emails.error).toBeNull()
  expect(emails.data).toEqual([])

  // A saved version of Bob's first email, made by Bob, removed again at the end.
  const bobEmail = await bob
    .from('emails')
    .select('id')
    .eq('campaign_id', BOB_CAMPAIGN_ID)
    .eq('day', 1)
    .single()
  expect(bobEmail.error).toBeNull()
  const emailId: string = bobEmail.data?.id
  const version = await bob
    .from('email_versions')
    .insert({ email_id: emailId, subject: 'Bob draft', content: 'Bob only' })
    .select('id')
    .single()
  expect(version.error).toBeNull()
  try {
    const versions = await alice.from('email_versions').select('id').eq('email_id', emailId)
    expect(versions.error).toBeNull()
    expect(versions.data).toEqual([])

    const removed = await alice.from('email_versions').delete().eq('email_id', emailId).select('id')
    expect(removed.data ?? []).toEqual([])
    const added = await alice
      .from('email_versions')
      .insert({ email_id: emailId, subject: 'Alice was here', content: 'x' })
    expect(added.error?.code).toBe(REFUSED_BY_RLS)
  } finally {
    const cleanup = await bob.from('email_versions').delete().eq('id', version.data?.id)
    expect(cleanup.error).toBeNull()
  }
})

test("the database refuses writes to another user's campaign", async () => {
  const alice = await databaseAs(ALICE)

  // An update or delete that row-level security filters out is no error: it changes no rows.
  const renamed = await alice
    .from('campaigns')
    .update({ name: 'Alice was here' })
    .eq('id', BOB_CAMPAIGN_ID)
    .select('id')
  expect(renamed.data ?? []).toEqual([])

  const taken = await alice
    .from('campaigns')
    .update({ user_id: ALICE_ID })
    .eq('id', BOB_CAMPAIGN_ID)
    .select('id')
  expect(taken.data ?? []).toEqual([])

  const edited = await alice
    .from('emails')
    .update({ subject: 'Alice was here' })
    .eq('campaign_id', BOB_CAMPAIGN_ID)
    .select('id')
  expect(edited.data ?? []).toEqual([])

  const emailsDeleted = await alice
    .from('emails')
    .delete()
    .eq('campaign_id', BOB_CAMPAIGN_ID)
    .select('id')
  expect(emailsDeleted.data ?? []).toEqual([])

  const campaignDeleted = await alice
    .from('campaigns')
    .delete()
    .eq('id', BOB_CAMPAIGN_ID)
    .select('id')
  expect(campaignDeleted.data ?? []).toEqual([])

  const planted = await alice
    .from('emails')
    .insert({ campaign_id: BOB_CAMPAIGN_ID, day: 30, subject: 'Alice was here', content: 'x' })
  expect(planted.error?.code).toBe(REFUSED_BY_RLS)

  // Nor may she file a campaign under Bob's account.
  const forged = await alice.from('campaigns').insert({
    user_id: BOB_ID,
    name: 'Alice was here',
    landing_page_url: 'https://example.com/forged',
    tone: 'friendly',
    campaign_type: 'launch',
    days: 1,
    status: 'draft',
  })
  expect(forged.error?.code).toBe(REFUSED_BY_RLS)
})
