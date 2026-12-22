/**
 * The local Supabase stack (`pnpm db:start`) the end-to-end tests run against.
 * Never live: these are the fixed demo values every local stack uses.
 */
export const LOCAL_SUPABASE_URL = 'http://127.0.0.1:54321'
// Supabase's public demo anon key, the same on every local stack.
export const LOCAL_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0' // gitleaks:allow (public local demo key)
// Supabase's public demo service-role key, the same on every local stack. Server only: the
// bundle scan fails the build if it reaches the browser.
export const LOCAL_SERVICE_ROLE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU' // gitleaks:allow (public local demo key)
