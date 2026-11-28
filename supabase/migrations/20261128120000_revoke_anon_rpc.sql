-- Signed-out visitors (the anon role) have no business calling these three functions.
-- Each already refuses a caller without a session, so this only closes the door one step
-- earlier. Guests keep access: an anonymous sign-in runs as the authenticated role.
REVOKE EXECUTE ON FUNCTION public.create_guest_claim() FROM anon;
REVOKE EXECUTE ON FUNCTION public.redeem_guest_claim(uuid) FROM anon;
REVOKE EXECUTE ON FUNCTION public.waitlist_admin_list() FROM anon;
