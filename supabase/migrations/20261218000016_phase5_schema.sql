-- DuesLedger — Migration 16: Phase 5 schema — the FL compliance
-- calendar, resale/estoppel packets, the standalone export record,
-- projects & repairs, and board announcements (BUILD_ORDER Phase 5;
-- DATA_MODEL §§11, 12, 14).
--
-- Design rules carried over from Phases 1–4:
-- * Dates are never asserted from thin air. A deadline exists because
--   an association fact produced it (a study's next-due date, the
--   fiscal-year start, a packet request) or because a board member
--   entered it with its source. SIRS and milestone rows additionally
--   require the building facts to be VERIFIED (see the new columns on
--   associations below) — an unverified story count seeds nothing.
-- * A generated resale packet is a frozen snapshot, like the
--   treasurer packets of Phase 3: once generated it cannot be edited,
--   only delivered or expired. A trigger enforces the freeze for
--   every role, service_role included.
-- * Announcements are one-way by construction: there is no comments
--   table, no reply column, nothing to bolt one onto later by
--   accident.

-- ---------------------------------------------------------------------------
-- associations — verified building facts (DATA_MODEL §1: the story
-- count is "only set when verified; gates SIRS features"). The count
-- alone was settable since Phase 1; Phase 5 adds WHEN a board member
-- verified it, plus the board-entered milestone inspection due date.
-- Both SIRS and milestone deadlines derive only when the verification
-- timestamp is present and the verified count is 3 or more.
-- ---------------------------------------------------------------------------

alter table public.associations
  add column buildings_stories_verified_at timestamptz,
  add column milestone_inspection_due_date date;

-- ---------------------------------------------------------------------------
-- compliance_deadlines (DATA_MODEL §11)
-- ---------------------------------------------------------------------------

create type deadline_type as enum (
  'annual_meeting', 'budget_adoption', 'state_annual_report',
  'insurance_renewal', 'sirs_due', 'milestone_inspection',
  'records_posting', 'resale_packet_due', 'custom'
);

create type deadline_status as enum (
  'upcoming', 'due_soon', 'overdue', 'done'
);

create table public.compliance_deadlines (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  deadline_type deadline_type not null,
  due_date date not null,
  -- Where the date came from — a study, the bylaws, the statute pack,
  -- a packet request. Shown in the UI next to the date; a deadline
  -- without a source is a claim, and claims are not the product.
  source text not null,
  -- Dedupe key for engine-derived rows ('sirs_study:<id>',
  -- 'fl_annual_report:<year>', …). Null for board-entered rows.
  source_ref text,
  status deadline_status not null default 'upcoming',
  reminder_schedule jsonb not null default '{"days": [90, 30, 7]}'::jsonb,
  completed_at timestamptz,
  completed_by_user_id uuid references public.profiles (id) on delete set null,
  created_by_user_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index compliance_deadlines_association_idx
  on public.compliance_deadlines (association_id);
create index compliance_deadlines_due_idx
  on public.compliance_deadlines (association_id, due_date);

create unique index compliance_deadlines_source_ref_key
  on public.compliance_deadlines (association_id, deadline_type, source_ref)
  where source_ref is not null;

create trigger compliance_deadlines_set_updated_at
  before update on public.compliance_deadlines
  for each row execute function public.set_updated_at();

-- One row per (deadline, threshold) nag actually generated, so the
-- 90/30/7 schedule can never double-send: the unique pair is the
-- idempotency key, the same trick as stripe_events in Phase 2.
create table public.deadline_reminder_sends (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  deadline_id uuid not null references public.compliance_deadlines (id) on delete cascade,
  days_before int not null check (days_before in (90, 30, 7)),
  recipient_roles jsonb not null default '["president","treasurer","secretary","board_member"]'::jsonb,
  sent_at timestamptz not null default now(),
  unique (deadline_id, days_before)
);

create index deadline_reminder_sends_association_idx
  on public.deadline_reminder_sends (association_id);

-- ---------------------------------------------------------------------------
-- resale_packets (DATA_MODEL §12) — the estoppel packet. Intake records
-- the request and its statutory due date (FL: 10 business days);
-- generation freezes the snapshot from the live books; delivery is
-- tracked. requested_by / delivered_to are PII (seller/realtor
-- contacts) — board-only table, never owner-visible.
-- ---------------------------------------------------------------------------

create type resale_packet_status as enum (
  'requested', 'generated', 'delivered', 'expired'
);

create table public.resale_packets (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  unit_id uuid not null references public.units (id) on delete restrict,
  requested_by text not null,
  requested_by_contact text,
  requested_at timestamptz not null default now(),
  due_at timestamptz not null,
  status resale_packet_status not null default 'requested',
  snapshot jsonb,
  document_id uuid references public.documents (id) on delete set null,
  delivered_to text,
  delivered_at timestamptz,
  created_by_user_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index resale_packets_association_idx
  on public.resale_packets (association_id);
create index resale_packets_unit_idx
  on public.resale_packets (unit_id);

create trigger resale_packets_set_updated_at
  before update on public.resale_packets
  for each row execute function public.set_updated_at();

-- The freeze. Once a snapshot exists it never changes — not by the
-- app, not by the service role, not by a later "regeneration" (a
-- corrected packet is a NEW packet; the request that produced the
-- wrong one stays on the record). Status moves one way only:
-- requested → generated → delivered, with expiry allowed from
-- requested or generated. Delivery facts land in the same update
-- that moves generated → delivered and nowhere else.
create or replace function public.guard_resale_packet_update()
returns trigger
language plpgsql
as $$
begin
  if old.snapshot is not null
     and new.snapshot is distinct from old.snapshot then
    raise exception 'a generated resale packet snapshot is frozen and cannot be changed'
      using errcode = 'check_violation';
  end if;

  if new.status is distinct from old.status
     and not (
       (old.status = 'requested' and new.status in ('generated', 'expired'))
       or (old.status = 'generated' and new.status in ('delivered', 'expired'))
     ) then
    raise exception 'resale packet status cannot move from % to %', old.status, new.status
      using errcode = 'check_violation';
  end if;

  if new.document_id is distinct from old.document_id
     and old.document_id is not null then
    raise exception 'a generated resale packet keeps its document'
      using errcode = 'check_violation';
  end if;

  return new;
end;
$$;

create trigger resale_packets_guard_update
  before update on public.resale_packets
  for each row execute function public.guard_resale_packet_update();

-- ---------------------------------------------------------------------------
-- exports (DATA_MODEL §14) — the record of a standalone full export /
-- treasurer handover. The payload is kept on the row (frozen at
-- generation, like every other snapshot) so the download can be
-- re-issued until it expires; the close-association handover keeps
-- using treasurer_packets exactly as Phase 4 built it.
-- ---------------------------------------------------------------------------

create type export_scope as enum ('full', 'treasurer_handover', 'owner_ledger');

create table public.exports (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  requested_by_user_id uuid references public.profiles (id) on delete set null,
  scope export_scope not null default 'full',
  format text not null default 'zip_csv_pdf',
  payload jsonb not null,
  generated_at timestamptz not null default now(),
  download_expires_at timestamptz not null default (now() + interval '7 days')
);

create index exports_association_idx on public.exports (association_id);

-- ---------------------------------------------------------------------------
-- projects — the repairs/status list owners asked for. Deliberately
-- small: a title, a status, a date, a note. No workflow engine, no
-- assignees, no tickets (the maintenance-form ruling, Dec 19, 2026).
-- ---------------------------------------------------------------------------

create type project_status as enum (
  'planned', 'scheduled', 'in_progress', 'on_hold', 'completed'
);

create table public.projects (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  title text not null,
  status project_status not null default 'planned',
  scheduled_date date,
  note text not null default '',
  created_by_user_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index projects_association_idx on public.projects (association_id);

create trigger projects_set_updated_at
  before update on public.projects
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- announcements — one-way board → owners. A title, a body, a publish
-- stamp. There is intentionally no reply/comment machinery anywhere
-- in this schema.
-- ---------------------------------------------------------------------------

create table public.announcements (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  title text not null,
  body text not null default '',
  published_at timestamptz not null default now(),
  created_by_user_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index announcements_association_idx
  on public.announcements (association_id);

create trigger announcements_set_updated_at
  before update on public.announcements
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- add_business_days — the estoppel clock. Counts forward n business
-- days (Mon–Fri) starting the day AFTER p_from, so a request received
-- on a Monday is due the Monday two weeks on for n = 10. Federal
-- holidays are not modelled (the statute counts business days; the
-- board sees the date and can expire/re-request if a holiday ever
-- matters — the packet page shows the countdown either way).
-- ---------------------------------------------------------------------------

create or replace function public.add_business_days(p_from date, p_days int)
returns date
language plpgsql
immutable
as $$
declare
  v_date date := p_from;
  v_left int := p_days;
begin
  if p_days < 0 then
    raise exception 'business days cannot be negative' using errcode = 'check_violation';
  end if;
  while v_left > 0 loop
    v_date := v_date + 1;
    if extract(isodow from v_date) < 6 then
      v_left := v_left - 1;
    end if;
  end loop;
  return v_date;
end;
$$;
