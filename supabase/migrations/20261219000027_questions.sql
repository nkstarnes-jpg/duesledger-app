-- DuesLedger — Migration 27: Questions, both directions (Dec 19, 2026)
--
-- Nick's design, locked Dec 19, 2026 (docs/ASK_THE_BOARD_SPEC.md):
--
-- Direction 1 — "Ask the board" (owner → board). A roster owner asks
-- the board a private question; the board answers once and the item
-- closes. THE FIVE LOCKED RULES, enforced here at the database layer
-- (not just in the UI):
--   1. Strictly private: RLS lets only the asking unit's owner and the
--      association's board read a question. Nobody else — not another
--      owner, not another association — can select the row at all.
--   2. One question, one reply, then CLOSED: status, reply and
--      replied_at move together (check constraints), the board reply
--      happens exactly once inside reply_to_owner_question, and a
--      freeze trigger refuses any later change to the question, the
--      reply, or the stamps — for every role, service_role included.
--      There is no column and no code path for a second message.
--   3. Calm framing: the helper text lives in the owner UI verbatim
--      (static suite pins it); it promises replies by email, which is
--      why the email outbox below exists and why the switch in rule 5
--      defaults OFF until email sending is verified live (see the
--      questions_enabled comment).
--   4. At most 2 OPEN questions per unit: enforced inside
--      ask_board_question, with the refusal written in plain words.
--   5. Board on/off switch: associations.questions_enabled, flipped by
--      the board in one click. When it is off, the RPC refuses new
--      questions and the owner UI does not render the door at all.
--
-- Direction 2 — "Ask the owners" (board → all owners, private
-- answers). Nick's own design, ruled the same evening:
--   * Only board members can send a question out (ask_owners_question
--     asserts board membership; there is no owner path — the question
--     itself is the megaphone, and owners do not get one).
--   * Each unit answers once, in free text: unique (question, unit).
--   * Owners see ONLY the question and their own unit's answer — RLS
--     on the answers table is board-or-own-unit, and no totals or
--     counts are ever exposed to owners. The anti-drama core.
--   * The WHOLE BOARD reads every answer, with unit + owner name.
--   * The board can close a question to new answers.
--
-- Email outbox: rule 3 promises email, and both directions notify by
-- email (new question → board; board reply → the owner, full answer
-- in the body; new broadcast → owners). Rows are queued in the SAME
-- transaction as the event that caused them, so a notification can
-- never be lost between "the thing happened" and "the email was
-- queued". A drain (lib/email + /api/cron/email) sends them through
-- a provider (Resend) once RESEND_API_KEY is configured; until then
-- rows simply wait in 'queued'. Owners flagged paper_only, and owners
-- with no email on file, never get a row — paper means paper.
--
-- Writes are RPC-only for both directions (the ballots pattern):
-- authenticated gets SELECT and nothing else on the question tables,
-- so no client can route around the cap, the closure, or the
-- fan-out. The export (generate_full_export) gains the Q&A sections
-- at the end of this file, so the log rides the handover ZIP.

-- ---------------------------------------------------------------------------
-- Rule 5 — the switch. Default FALSE in this migration, deliberately:
-- the locked spec's default is ON, but rule 3's helper text promises
-- email replies, and email sending is not verified live yet. The
-- default flips to true (and existing associations are switched on)
-- in the same change that verifies the Resend wiring — until then a
-- board may still flip its own switch on, and the owner door ALSO
-- waits for email readiness in the app, so the promise is never
-- shown before it is true.
-- ---------------------------------------------------------------------------

alter table public.associations
  add column questions_enabled boolean not null default false;

-- ---------------------------------------------------------------------------
-- Direction 1 — owner_questions
-- ---------------------------------------------------------------------------

create type owner_question_status as enum ('open', 'answered');

create table public.owner_questions (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  unit_id uuid not null references public.units (id) on delete cascade,
  owner_id uuid not null references public.owners (id) on delete cascade,
  asked_by_user_id uuid references public.profiles (id) on delete set null,
  question text not null
    check (char_length(question) between 1 and 2000),
  status owner_question_status not null default 'open',
  reply text
    check (reply is null or char_length(reply) between 1 and 4000),
  replied_by_user_id uuid references public.profiles (id) on delete set null,
  replied_at timestamptz,
  board_read_at timestamptz,
  created_at timestamptz not null default now(),
  -- Rule 2, as table facts: a question is answered exactly when it has
  -- a reply, a replier, and a reply time. No half-states exist.
  check ((status = 'answered') = (reply is not null)),
  check ((status = 'answered') = (replied_at is not null)),
  check ((status = 'answered') = (replied_by_user_id is not null))
);

create index owner_questions_association_idx
  on public.owner_questions (association_id, created_at desc);
create index owner_questions_unit_idx
  on public.owner_questions (unit_id, created_at desc);
create index owner_questions_open_idx
  on public.owner_questions (unit_id) where status = 'open';

-- The owner row, the unit, and the association on a question must
-- agree with each other — the same cross-row scope rule the ledger
-- and expenses enforce.
create or replace function public.check_owner_question_scope()
returns trigger
language plpgsql
as $$
declare
  owner_assoc uuid;
  owner_unit uuid;
  unit_assoc uuid;
begin
  select association_id, unit_id into owner_assoc, owner_unit
  from public.owners where id = new.owner_id;
  if owner_assoc is null or owner_assoc <> new.association_id
     or owner_unit is null or owner_unit <> new.unit_id then
    raise exception 'question owner must belong to the question unit and association'
      using errcode = 'check_violation';
  end if;

  select association_id into unit_assoc
  from public.units where id = new.unit_id;
  if unit_assoc is null or unit_assoc <> new.association_id then
    raise exception 'question unit must belong to the question association'
      using errcode = 'check_violation';
  end if;

  return new;
end;
$$;

create trigger owner_questions_check_scope
  before insert or update on public.owner_questions
  for each row execute function public.check_owner_question_scope();

-- Rule 2's freeze: once a question is answered, its record cannot
-- change — not the question, not the reply, not the stamps, not the
-- status, not whose it is. The only field that may still move is
-- board_read_at (a board member opening the closed item to read it
-- is not a change to the record). This binds every role, including
-- service_role: closure is a database fact, not a UI habit.
create or replace function public.freeze_owner_question_reply()
returns trigger
language plpgsql
as $$
begin
  if old.status = 'answered' then
    if new.association_id is distinct from old.association_id
       or new.unit_id is distinct from old.unit_id
       or new.owner_id is distinct from old.owner_id
       or new.asked_by_user_id is distinct from old.asked_by_user_id
       or new.question is distinct from old.question
       or new.status is distinct from old.status
       or new.reply is distinct from old.reply
       or new.replied_by_user_id is distinct from old.replied_by_user_id
       or new.replied_at is distinct from old.replied_at
       or new.created_at is distinct from old.created_at then
      raise exception 'This question has been answered and is closed — its record cannot be changed.'
        using errcode = 'check_violation';
    end if;
  end if;
  if old.reply is not null and new.reply is distinct from old.reply then
    raise exception 'This question has been answered and is closed — its record cannot be changed.'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger owner_questions_freeze_reply
  before update on public.owner_questions
  for each row execute function public.freeze_owner_question_reply();

-- ---------------------------------------------------------------------------
-- Direction 2 — board_questions + board_question_answers
-- ---------------------------------------------------------------------------

create type board_question_status as enum ('open', 'closed');

create table public.board_questions (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  question text not null
    check (char_length(question) between 1 and 2000),
  status board_question_status not null default 'open',
  created_by_user_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  closed_at timestamptz,
  check ((status = 'closed') = (closed_at is not null))
);

create index board_questions_association_idx
  on public.board_questions (association_id, created_at desc);

create table public.board_question_answers (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  board_question_id uuid not null references public.board_questions (id) on delete cascade,
  unit_id uuid not null references public.units (id) on delete cascade,
  owner_id uuid not null references public.owners (id) on delete cascade,
  answered_by_user_id uuid references public.profiles (id) on delete set null,
  answer text not null
    check (char_length(answer) between 1 and 4000),
  created_at timestamptz not null default now(),
  -- One unit, one answer — the same one-vote-per-unit fact as ballots.
  unique (board_question_id, unit_id)
);

create index board_question_answers_question_idx
  on public.board_question_answers (board_question_id, created_at);
create index board_question_answers_association_idx
  on public.board_question_answers (association_id);

-- Same cross-row scope rule for answers.
create or replace function public.check_board_answer_scope()
returns trigger
language plpgsql
as $$
declare
  owner_assoc uuid;
  owner_unit uuid;
  question_assoc uuid;
begin
  select association_id, unit_id into owner_assoc, owner_unit
  from public.owners where id = new.owner_id;
  if owner_assoc is null or owner_assoc <> new.association_id
     or owner_unit is null or owner_unit <> new.unit_id then
    raise exception 'answer owner must belong to the answer unit and association'
      using errcode = 'check_violation';
  end if;

  select association_id into question_assoc
  from public.board_questions where id = new.board_question_id;
  if question_assoc is null or question_assoc <> new.association_id then
    raise exception 'answer question must belong to the answer association'
      using errcode = 'check_violation';
  end if;

  return new;
end;
$$;

create trigger board_question_answers_check_scope
  before insert or update on public.board_question_answers
  for each row execute function public.check_board_answer_scope();

-- ---------------------------------------------------------------------------
-- Email outbox
-- ---------------------------------------------------------------------------

create type email_outbox_kind as enum (
  'owner_question_to_board',
  'board_reply_to_owner',
  'board_question_to_owners'
);

create type email_outbox_status as enum (
  'queued', 'sending', 'sent', 'failed'
);

create table public.email_outbox (
  id uuid primary key default gen_random_uuid(),
  association_id uuid not null references public.associations (id) on delete cascade,
  kind email_outbox_kind not null,
  recipient_email citext not null,
  recipient_name text,
  subject text not null,
  body text not null,
  owner_question_id uuid references public.owner_questions (id) on delete cascade,
  board_question_id uuid references public.board_questions (id) on delete cascade,
  status email_outbox_status not null default 'queued',
  attempts int not null default 0,
  last_error text,
  provider_id text,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  check (num_nonnulls(owner_question_id, board_question_id) <= 1)
);

create index email_outbox_queue_idx
  on public.email_outbox (created_at) where status = 'queued';
create index email_outbox_association_idx
  on public.email_outbox (association_id);

-- Queue one email. Internal helper for the definer RPCs below — it is
-- never granted to authenticated; the RPCs are the only doors in.
create or replace function public.queue_email(
  p_association_id uuid,
  p_kind email_outbox_kind,
  p_recipient_email citext,
  p_recipient_name text,
  p_subject text,
  p_body text,
  p_owner_question_id uuid default null,
  p_board_question_id uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  insert into public.email_outbox (
    association_id, kind, recipient_email, recipient_name,
    subject, body, owner_question_id, board_question_id
  ) values (
    p_association_id, p_kind, p_recipient_email, p_recipient_name,
    p_subject, p_body, p_owner_question_id, p_board_question_id
  )
  returning id into v_id;
  return v_id;
end;
$$;

revoke execute on function public.queue_email(
  uuid, email_outbox_kind, citext, text, text, text, uuid, uuid
) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Direction 1 RPCs
-- ---------------------------------------------------------------------------

-- ask_board_question — the owner's one door in. Resolves the caller's
-- CURRENT owner row for the unit from auth.uid() (a former owner's
-- portal link ends with their ownership — ownership_end is set, the
-- row no longer matches, the question is refused). Enforces the
-- switch (rule 5) and the open-question cap (rule 4), then queues the
-- board notification in the same transaction.
create or replace function public.ask_board_question(
  p_association_id uuid,
  p_unit_id uuid,
  p_question text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_assoc public.associations%rowtype;
  v_owner public.owners%rowtype;
  v_unit_label text;
  v_question text := trim(coalesce(p_question, ''));
  v_open int;
  v_id uuid;
  v_member record;
begin
  if v_user is null then
    raise exception 'not authenticated' using errcode = 'insufficient_privilege';
  end if;

  select * into v_assoc from public.associations where id = p_association_id;
  if not found then
    raise exception 'association not found' using errcode = 'no_data_found';
  end if;

  if not v_assoc.questions_enabled then
    raise exception 'Questions are turned off for this association right now.'
      using errcode = 'check_violation';
  end if;

  select * into v_owner
  from public.owners
  where unit_id = p_unit_id
    and association_id = p_association_id
    and portal_user_id = v_user
    and ownership_end is null;
  if not found then
    raise exception 'Only the current owner of this unit can ask its board a question.'
      using errcode = 'insufficient_privilege';
  end if;

  if v_question = '' then
    raise exception 'Write your question first.' using errcode = 'check_violation';
  end if;
  if char_length(v_question) > 2000 then
    raise exception 'Keep the question under 2,000 characters, please.'
      using errcode = 'check_violation';
  end if;

  -- Rule 4: at most two questions waiting on the board per unit.
  select count(*) into v_open
  from public.owner_questions
  where unit_id = p_unit_id and status = 'open';
  if v_open >= 2 then
    raise exception 'Your unit already has two questions waiting for the board. Once the board answers one, you can ask another.'
      using errcode = 'check_violation';
  end if;

  select unit_label into v_unit_label
  from public.units where id = p_unit_id;

  insert into public.owner_questions (
    association_id, unit_id, owner_id, asked_by_user_id, question
  ) values (
    p_association_id, p_unit_id, v_owner.id, v_user, v_question
  )
  returning id into v_id;

  -- Notify every board member at the email on their profile. Queued,
  -- not sent — the drain sends when email is configured.
  for v_member in
    select pr.email, pr.full_name
    from public.memberships m
    join public.profiles pr on pr.id = m.user_id
    where m.association_id = p_association_id
      and public.is_board_role(m.role)
      and pr.email is not null
  loop
    perform public.queue_email(
      p_association_id,
      'owner_question_to_board',
      v_member.email,
      v_member.full_name,
      'New question from ' || v_unit_label || ' — ' || v_assoc.display_name,
      v_owner.display_name || ' (' || v_unit_label || ') asked your board a question:'
        || E'\n\n' || v_question
        || E'\n\nAnswer it in DuesLedger — Questions is under More, in the Owners group:'
        || E'\nhttps://duesledger.com/a/' || p_association_id || '/questions',
      v_id,
      null
    );
  end loop;

  perform public.log_audit(
    p_association_id, 'owner_question_asked', 'owner_question', v_id,
    jsonb_build_object('unit_id', p_unit_id)
  );

  return v_id;
end;
$$;

grant execute on function public.ask_board_question(uuid, uuid, text)
  to authenticated;

-- reply_to_owner_question — the board's one answer. The status guard
-- plus the freeze trigger make a second reply impossible: the first
-- reply closes the item in the same update that records it. The full
-- answer is emailed to the owner (queued here, same transaction).
create or replace function public.reply_to_owner_question(
  p_question_id uuid,
  p_reply text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_q public.owner_questions%rowtype;
  v_reply text := trim(coalesce(p_reply, ''));
  v_owner public.owners%rowtype;
  v_replier text;
  v_unit_label text;
  v_assoc_name text;
begin
  if v_user is null then
    raise exception 'not authenticated' using errcode = 'insufficient_privilege';
  end if;

  select * into v_q from public.owner_questions where id = p_question_id;
  if not found then
    raise exception 'question not found' using errcode = 'no_data_found';
  end if;

  perform public.assert_board_member(v_q.association_id);

  if v_q.status <> 'open' then
    raise exception 'This question has already been answered, and answered questions are closed.'
      using errcode = 'check_violation';
  end if;

  if v_reply = '' then
    raise exception 'Write the answer first.' using errcode = 'check_violation';
  end if;
  if char_length(v_reply) > 4000 then
    raise exception 'Keep the answer under 4,000 characters, please.'
      using errcode = 'check_violation';
  end if;

  update public.owner_questions
  set reply = v_reply,
      replied_by_user_id = v_user,
      replied_at = now(),
      status = 'answered',
      board_read_at = coalesce(board_read_at, now())
  where id = p_question_id;

  select * into v_owner from public.owners where id = v_q.owner_id;
  select full_name into v_replier from public.profiles where id = v_user;
  select unit_label into v_unit_label
  from public.units where id = v_q.unit_id;
  select display_name into v_assoc_name
  from public.associations where id = v_q.association_id;

  -- The owner's copy, with the full answer in it (rule 3's promise).
  -- Paper-only owners and owners with no email on file get no row —
  -- their answer waits for them on their page, and the paper pack is
  -- the board's channel for everything else.
  if v_owner.email is not null and not v_owner.paper_only then
    perform public.queue_email(
      v_q.association_id,
      'board_reply_to_owner',
      v_owner.email,
      v_owner.display_name,
      'The board answered your question — ' || v_assoc_name,
      'You asked your board (' || v_unit_label || '):'
        || E'\n\n' || v_q.question
        || E'\n\n' || coalesce(v_replier, 'The board') || ' answered:'
        || E'\n\n' || v_reply
        || E'\n\nYou can also read this on your DuesLedger page:'
        || E'\nhttps://duesledger.com/a/' || v_q.association_id || '/pay',
      p_question_id,
      null
    );
  end if;

  perform public.log_audit(
    v_q.association_id, 'owner_question_answered', 'owner_question',
    p_question_id, jsonb_build_object('unit_id', v_q.unit_id)
  );

  return p_question_id;
end;
$$;

grant execute on function public.reply_to_owner_question(uuid, text)
  to authenticated;

-- mark_owner_question_read — clears one question's unread flag for
-- the board list. The only write anyone can make to an answered
-- question, and the freeze trigger lets exactly this field move.
create or replace function public.mark_owner_question_read(
  p_question_id uuid
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_assoc uuid;
begin
  if auth.uid() is null then
    raise exception 'not authenticated' using errcode = 'insufficient_privilege';
  end if;

  select association_id into v_assoc
  from public.owner_questions where id = p_question_id;
  if not found then
    raise exception 'question not found' using errcode = 'no_data_found';
  end if;

  perform public.assert_board_member(v_assoc);

  update public.owner_questions
  set board_read_at = now()
  where id = p_question_id and board_read_at is null;
end;
$$;

grant execute on function public.mark_owner_question_read(uuid)
  to authenticated;

-- ---------------------------------------------------------------------------
-- Direction 2 RPCs
-- ---------------------------------------------------------------------------

-- ask_owners_question — a board member sends one question to every
-- unit. Board-only by construction (assert_board_member; there is no
-- other caller path). Queues the owner notification for every current
-- owner with an email who is not paper-only, same transaction.
create or replace function public.ask_owners_question(
  p_association_id uuid,
  p_question text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_question text := trim(coalesce(p_question, ''));
  v_assoc_name text;
  v_id uuid;
  v_owner record;
begin
  if v_user is null then
    raise exception 'not authenticated' using errcode = 'insufficient_privilege';
  end if;

  perform public.assert_board_member(p_association_id);

  if v_question = '' then
    raise exception 'Write the question first.' using errcode = 'check_violation';
  end if;
  if char_length(v_question) > 2000 then
    raise exception 'Keep the question under 2,000 characters, please.'
      using errcode = 'check_violation';
  end if;

  select display_name into v_assoc_name
  from public.associations where id = p_association_id;

  insert into public.board_questions (
    association_id, question, created_by_user_id
  ) values (
    p_association_id, v_question, v_user
  )
  returning id into v_id;

  for v_owner in
    select o.email, o.display_name, u.unit_label
    from public.owners o
    join public.units u on u.id = o.unit_id
    where o.association_id = p_association_id
      and o.ownership_end is null
      and o.email is not null
      and not o.paper_only
  loop
    perform public.queue_email(
      p_association_id,
      'board_question_to_owners',
      v_owner.email,
      v_owner.display_name,
      'A question from your board — ' || v_assoc_name,
      'Your board at ' || v_assoc_name || ' is asking every owner ('
        || v_owner.unit_label || '):'
        || E'\n\n' || v_question
        || E'\n\nAnswer on your DuesLedger page — only the board sees the answers:'
        || E'\nhttps://duesledger.com/a/' || p_association_id || '/pay',
      null,
      v_id
    );
  end loop;

  perform public.log_audit(
    p_association_id, 'board_question_asked', 'board_question', v_id,
    jsonb_build_object()
  );

  return v_id;
end;
$$;

grant execute on function public.ask_owners_question(uuid, text)
  to authenticated;

-- answer_board_question — one unit's free-text answer. The caller is
-- resolved to their current owner row for the unit they name; the
-- unique (question, unit) index is the race-proof backstop, and its
-- violation is translated into plain words here.
create or replace function public.answer_board_question(
  p_board_question_id uuid,
  p_unit_id uuid,
  p_answer text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_bq public.board_questions%rowtype;
  v_owner public.owners%rowtype;
  v_answer text := trim(coalesce(p_answer, ''));
  v_id uuid;
begin
  if v_user is null then
    raise exception 'not authenticated' using errcode = 'insufficient_privilege';
  end if;

  select * into v_bq from public.board_questions where id = p_board_question_id;
  if not found then
    raise exception 'question not found' using errcode = 'no_data_found';
  end if;

  select * into v_owner
  from public.owners
  where unit_id = p_unit_id
    and association_id = v_bq.association_id
    and portal_user_id = v_user
    and ownership_end is null;
  if not found then
    raise exception 'Only the current owner of this unit can answer for it.'
      using errcode = 'insufficient_privilege';
  end if;

  if v_bq.status <> 'open' then
    raise exception 'This question is closed — the board is not taking more answers.'
      using errcode = 'check_violation';
  end if;

  if v_answer = '' then
    raise exception 'Write your answer first.' using errcode = 'check_violation';
  end if;
  if char_length(v_answer) > 4000 then
    raise exception 'Keep the answer under 4,000 characters, please.'
      using errcode = 'check_violation';
  end if;

  begin
    insert into public.board_question_answers (
      association_id, board_question_id, unit_id, owner_id,
      answered_by_user_id, answer
    ) values (
      v_bq.association_id, p_board_question_id, p_unit_id, v_owner.id,
      v_user, v_answer
    )
    returning id into v_id;
  exception when unique_violation then
    raise exception 'Your unit has already answered this question.'
      using errcode = 'check_violation';
  end;

  perform public.log_audit(
    v_bq.association_id, 'board_question_answered', 'board_question',
    p_board_question_id, jsonb_build_object('unit_id', p_unit_id)
  );

  return v_id;
end;
$$;

grant execute on function public.answer_board_question(uuid, uuid, text)
  to authenticated;

-- ---------------------------------------------------------------------------
-- RLS — rule zero, plus this feature's privacy rules.
--
-- owner_questions (rule 1): the board reads all of its association's;
-- an owner reads only rows for a unit they currently own. Another
-- owner's rows do not exist as far as their session is concerned.
-- Writes: none directly — the RPCs above are the only doors.
--
-- board_questions: every association member (board + claimed owners)
-- reads the questions themselves (a question is not a secret — its
-- ANSWERS are). Board members update (to close). Creation is
-- RPC-only.
--
-- board_question_answers (the anti-drama core): the board reads all;
-- an owner reads only their own unit's answer. No counts, no totals,
-- no other unit's row ever crosses to an owner session. Writes are
-- RPC-only.
--
-- email_outbox: no authenticated access at all. The drain runs as
-- service_role; nobody's mail queue is another user's business.
-- ---------------------------------------------------------------------------

alter table public.owner_questions enable row level security;
alter table public.board_questions enable row level security;
alter table public.board_question_answers enable row level security;
alter table public.email_outbox enable row level security;

create policy owner_questions_select_board_or_own_unit
  on public.owner_questions
  for select to authenticated
  using (
    public.is_association_board_member(association_id)
    or public.is_unit_owner(unit_id)
  );

create policy board_questions_select_member
  on public.board_questions
  for select to authenticated
  using (public.is_association_member(association_id));

create policy board_questions_update_board
  on public.board_questions
  for update to authenticated
  using (public.is_association_board_member(association_id))
  with check (public.is_association_board_member(association_id));

create policy board_question_answers_select_board_or_own_unit
  on public.board_question_answers
  for select to authenticated
  using (
    public.is_association_board_member(association_id)
    or public.is_unit_owner(unit_id)
  );

revoke all on public.owner_questions, public.board_questions,
  public.board_question_answers, public.email_outbox
  from anon, authenticated;
grant select on public.owner_questions to authenticated;
grant select, update on public.board_questions to authenticated;
grant select on public.board_question_answers to authenticated;
grant all on public.owner_questions, public.board_questions,
  public.board_question_answers, public.email_outbox to service_role;

-- ---------------------------------------------------------------------------
-- Export — the Q&A log rides the handover ZIP (spec: "the paper trail
-- never disappears when a board turns over"). generate_full_export is
-- recreated from migration 17 with exactly three sections added
-- (owner_questions, board_questions, board_question_answers) and the
-- counts extended to match. Nothing else changes.
-- ---------------------------------------------------------------------------

create or replace function public.generate_full_export(
  p_association_id uuid,
  p_scope export_scope default 'full'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_payload jsonb;
  v_export uuid;
  v_expires timestamptz := now() + interval '7 days';
  v_counts jsonb;
begin
  perform public.assert_board_member(p_association_id);

  if p_scope = 'owner_ledger' then
    raise exception 'owner-ledger exports are served from the owner portal, not the full export'
      using errcode = 'check_violation';
  end if;

  v_payload := jsonb_build_object(
    'export', jsonb_build_object(
      'scope', p_scope,
      'generated_at', now(),
      'generated_by_user_id', v_user,
      'association_id', p_association_id
    ),
    'association', (
      select to_jsonb(a) - 'pilot_terms'
      from public.associations a where a.id = p_association_id
    ),
    'units', coalesce((
      select jsonb_agg(to_jsonb(u) order by u.unit_label)
      from public.units u where u.association_id = p_association_id
    ), '[]'::jsonb),
    'owners', coalesce((
      select jsonb_agg(to_jsonb(o) order by o.unit_label, o.ownership_start)
      from (
        select ow.*, u.unit_label
        from public.owners ow
        join public.units u on u.id = ow.unit_id
        where ow.association_id = p_association_id
      ) o
    ), '[]'::jsonb),
    'funds', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', f.id, 'name', f.name, 'fund_type', f.fund_type,
        'is_system', f.is_system,
        'balance', coalesce((
          select sum(le.amount) from public.ledger_entries le
          where le.fund_id = f.id), 0)
      ) order by f.fund_type, f.name)
      from public.funds f where f.association_id = p_association_id
    ), '[]'::jsonb),
    'dues_schedules', coalesce((
      select jsonb_agg(to_jsonb(s) order by s.effective_from)
      from public.dues_schedules s
      where s.association_id = p_association_id
    ), '[]'::jsonb),
    'charges', coalesce((
      select jsonb_agg(to_jsonb(c) order by c.due_date)
      from public.charges c where c.association_id = p_association_id
    ), '[]'::jsonb),
    'payments', coalesce((
      select jsonb_agg(to_jsonb(p) order by p.created_at)
      from public.payments p where p.association_id = p_association_id
    ), '[]'::jsonb),
    'ledger_entries', coalesce((
      select jsonb_agg(to_jsonb(le) order by le.created_at)
      from public.ledger_entries le
      where le.association_id = p_association_id
    ), '[]'::jsonb),
    'documents', coalesce((
      select jsonb_agg(to_jsonb(d) order by d.posted_at)
      from public.documents d where d.association_id = p_association_id
    ), '[]'::jsonb),
    'deadlines', coalesce((
      select jsonb_agg(to_jsonb(cd) order by cd.due_date)
      from public.compliance_deadlines cd
      where cd.association_id = p_association_id
    ), '[]'::jsonb),
    'board', coalesce((
      select jsonb_agg(jsonb_build_object(
        'name', pr.full_name, 'email', pr.email, 'role', m.role,
        'is_primary_contact', m.is_primary_contact
      ) order by m.role)
      from public.memberships m
      join public.profiles pr on pr.id = m.user_id
      where m.association_id = p_association_id
        and public.is_board_role(m.role)
    ), '[]'::jsonb),
    'reserve_status', (
      select jsonb_build_object(
        'reserve_balance', coalesce(sum(le.amount), 0)
      )
      from public.ledger_entries le
      join public.funds f on f.id = le.fund_id
      where le.association_id = p_association_id
        and f.fund_type = 'reserve'
    ),
    'owner_questions', coalesce((
      select jsonb_agg(to_jsonb(s) order by s.asked_at)
      from (
        select q.id, u.unit_label, o.display_name as owner_name,
               q.question, q.status, q.created_at as asked_at,
               q.reply, q.replied_at,
               (select pr.full_name from public.profiles pr
                where pr.id = q.replied_by_user_id) as replied_by_name
        from public.owner_questions q
        join public.units u on u.id = q.unit_id
        join public.owners o on o.id = q.owner_id
        where q.association_id = p_association_id
      ) s
    ), '[]'::jsonb),
    'board_questions', coalesce((
      select jsonb_agg(to_jsonb(s) order by s.asked_at)
      from (
        select bq.id, bq.question, bq.status, bq.created_at as asked_at,
               bq.closed_at,
               (select pr.full_name from public.profiles pr
                where pr.id = bq.created_by_user_id) as asked_by_name
        from public.board_questions bq
        where bq.association_id = p_association_id
      ) s
    ), '[]'::jsonb),
    'board_question_answers', coalesce((
      select jsonb_agg(to_jsonb(s) order by s.answered_at)
      from (
        select a.id, a.board_question_id, u.unit_label,
               o.display_name as owner_name, a.answer,
               a.created_at as answered_at
        from public.board_question_answers a
        join public.units u on u.id = a.unit_id
        join public.owners o on o.id = a.owner_id
        where a.association_id = p_association_id
      ) s
    ), '[]'::jsonb)
  );

  v_counts := jsonb_build_object(
    'units', jsonb_array_length(v_payload -> 'units'),
    'owners', jsonb_array_length(v_payload -> 'owners'),
    'ledger_entries', jsonb_array_length(v_payload -> 'ledger_entries'),
    'documents', jsonb_array_length(v_payload -> 'documents'),
    'deadlines', jsonb_array_length(v_payload -> 'deadlines'),
    'owner_questions', jsonb_array_length(v_payload -> 'owner_questions'),
    'board_questions', jsonb_array_length(v_payload -> 'board_questions'),
    'board_question_answers', jsonb_array_length(v_payload -> 'board_question_answers')
  );

  insert into public.exports (
    association_id, requested_by_user_id, scope, payload, download_expires_at
  ) values (
    p_association_id, v_user, p_scope, v_payload, v_expires
  )
  returning id into v_export;

  perform public.log_audit(
    p_association_id, 'export_generated', 'export', v_export,
    jsonb_build_object('scope', p_scope, 'counts', v_counts)
  );

  return jsonb_build_object(
    'export_id', v_export, 'scope', p_scope,
    'generated_at', now(), 'download_expires_at', v_expires,
    'counts', v_counts
  );
end;
$$;

grant execute on function public.generate_full_export(uuid, export_scope)
  to authenticated;
