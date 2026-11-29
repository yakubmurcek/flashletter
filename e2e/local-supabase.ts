/**
 * The local Supabase stack (`pnpm db:start`) the end-to-end tests run against.
 * Never live: both values are the fixed demo values every local stack uses.
 */
export const LOCAL_SUPABASE_URL = 'http://127.0.0.1:54321'
// Supabase's public demo anon key, the same on every local stack.
export const LOCAL_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0' // gitleaks:allow (public local demo key)
