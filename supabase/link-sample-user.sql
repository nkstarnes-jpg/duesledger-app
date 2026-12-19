-- DuesLedger — link-sample-user.sql (LOCAL DEV ONLY)
-- ============================================================================
-- seed.sql cannot create a Supabase Auth login (GoTrue owns auth.users),
-- so after you sign up in the app with your own email, run this once in
-- the Supabase SQL editor (or psql) to make yourself treasurer of the
-- SAMPLE association (Sunset Palms Condos). Replace the email below with
-- the one you signed up with.
-- ============================================================================

insert into public.memberships (
  association_id, user_id, role, is_primary_contact,
  invited_at, accepted_at, portal_login_status
)
select
  '11111111-1111-4111-8111-111111111111',
  p.id,
  'treasurer',
  true,
  now(), now(), 'active'
from public.profiles p
where p.email = 'you@example.com'  -- <-- your signup email
on conflict (association_id, user_id) do nothing;
