-- Signed-out visitors (the anon role) have no business calling the waitlist admin list. The
-- function already returns nothing to a caller who is not an admin, so this only closes the door
-- one step earlier.
REVOKE EXECUTE ON FUNCTION public.waitlist_admin_list() FROM anon;
