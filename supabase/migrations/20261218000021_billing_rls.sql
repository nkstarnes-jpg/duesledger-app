-- ============================================================================
-- DuesLedger — Stage 2 (with Phase 5): $39/mo platform billing — RLS
-- Migration 21.
--
-- subscriptions: board members of the association can READ the row (the
-- billing page). Owners never see platform billing. All writes go
-- through the two RPCs in migration 20 (board-gated link, service-only
-- webhook sync) — there are deliberately no insert/update/delete
-- policies.
-- ============================================================================

alter table public.subscriptions enable row level security;

create policy subscriptions_select_board on public.subscriptions
  for select to authenticated
  using (public.is_association_board_member(association_id));

grant select on public.subscriptions to authenticated;
grant all on public.subscriptions to service_role;
