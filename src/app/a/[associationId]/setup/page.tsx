import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";
import { fixtureMode } from "@/lib/stripe/server";
import { formatMoney } from "@/lib/format";
import type { Association, DuesSchedule, Unit } from "@/lib/types";
import DuesScheduleForm from "../dues/DuesScheduleForm";
import { createScheduleFromSetup } from "../dues/actions";
import {
  refreshConnectStatus,
  startOnboarding,
} from "../payments/actions";
import {
  addUnitWithOwner,
  inviteOwnersFromSetup,
  updateAssociationDetails,
} from "./actions";
import PasteRoster from "./PasteRoster";

const STEP_TITLES = [
  "Your association",
  "Add your units",
  "Set the dues",
  "Connect the bank",
  "Invite your owners",
];

export default async function SetupPage({
  params,
  searchParams,
}: {
  params: Promise<{ associationId: string }>;
  searchParams: Promise<{ step?: string; error?: string; notice?: string }>;
}) {
  const { associationId } = await params;
  const sp = await searchParams;

  const board = await getBoardMembership(associationId);
  if (!board) notFound();

  const supabase = await createClient();

  const { data: associationData } = await supabase
    .from("associations")
    .select(
      "id, legal_name, display_name, association_type, city, state, unit_count, fiscal_year_start_month, subscription_status, created_at, stripe_connect_account_id, stripe_onboarding_status",
    )
    .eq("id", associationId)
    .maybeSingle();
  const association = associationData as
    | (Association & {
        stripe_connect_account_id: string | null;
        stripe_onboarding_status: string;
      })
    | null;
  if (!association) notFound();

  const { data: unitsData } = await supabase
    .from("units")
    .select("id, unit_label")
    .eq("association_id", associationId)
    .order("unit_label", { ascending: true });
  const units = (unitsData ?? []) as Pick<Unit, "id" | "unit_label">[];

  const { data: schedulesData } = await supabase
    .from("dues_schedules")
    .select(
      "id, association_id, name, amount_per_unit, cadence, operating_portion, reserve_portion, effective_from, effective_to, special_assessment, late_fee_rule, created_at",
    )
    .eq("association_id", associationId)
    .is("effective_to", null)
    .order("effective_from", { ascending: false });
  const schedules = (schedulesData ?? []) as unknown as DuesSchedule[];
  const currentSchedule = schedules[0] ?? null;

  // Step 5 state: the invite buckets, counted with the same tests
  // invite_owners uses (migration 28) — current owners only; an
  // owner still to invite has an email, is not paper-only, has not
  // signed in, and has no invite stamp yet.
  const { data: inviteOwnersData } = await supabase
    .from("owners")
    .select("id, email, paper_only, portal_user_id, invited_at")
    .eq("association_id", associationId)
    .is("ownership_end", null);
  const inviteOwners = (inviteOwnersData ?? []) as {
    id: string;
    email: string | null;
    paper_only: boolean;
    portal_user_id: string | null;
    invited_at: string | null;
  }[];
  const invite = {
    total: inviteOwners.length,
    toInvite: inviteOwners.filter(
      (o) =>
        !o.portal_user_id &&
        o.email &&
        o.email.trim() !== "" &&
        !o.paper_only &&
        !o.invited_at,
    ).length,
    noEmail: inviteOwners.filter(
      (o) => !o.portal_user_id && (!o.email || o.email.trim() === ""),
    ).length,
    invited: inviteOwners.filter((o) => !o.portal_user_id && o.invited_at)
      .length,
    claimed: inviteOwners.filter((o) => o.portal_user_id).length,
  };

  const done = {
    units: units.length > 0,
    dues: schedules.length > 0,
    bank: association.stripe_onboarding_status === "active",
    invites: invite.total > 0 && invite.toInvite === 0,
  };
  const allDone = done.units && done.dues && done.bank && done.invites;

  // No step asked for: resume at the first unfinished step, rendered
  // right here. This used to redirect to ?step=N — and anything that
  // doesn't chase the redirect (a read of the bare /setup URL) got
  // the app shell with no step in it: navigation only, a blank
  // wizard. Rendering the step directly makes every state of the
  // association show its content on the first response. An explicit
  // step is always honored — every step can be revisited. A finished
  // association lands on step 5, which is its "all done" screen —
  // the invite is the finishing step, so a board that has done
  // everything else lands there whether or not anyone is left to
  // invite.
  const requested = Number(sp.step ?? "");
  const step =
    Number.isInteger(requested) && requested >= 1 && requested <= 5
      ? requested
      : allDone
        ? 5
        : !done.units
          ? 2
          : !done.dues
            ? 3
            : !done.bank
              ? 4
              : 5;

  const fixture = fixtureMode();
  const detailsBound = updateAssociationDetails.bind(null, associationId);
  const addUnitBound = addUnitWithOwner.bind(null, associationId);
  const setupScheduleBound = createScheduleFromSetup.bind(null, associationId);
  const onboardingBound = startOnboarding.bind(null, associationId);
  const refreshBound = refreshConnectStatus.bind(null, associationId);
  const inviteBound = inviteOwnersFromSetup.bind(null, associationId);

  // Step 1 (name/city) has no tracked state, so it never shows a ✓.
  const stepDone = [false, done.units, done.dues, done.bank, done.invites];

  return (
    <>
      <p className="small muted no-print" style={{ marginBottom: "0.25rem" }}>
        <Link href={`/a/${associationId}`}>
          Skip setup — go to the full app →
        </Link>
      </p>
      <h1 style={{ marginTop: 0 }}>Finish setting up</h1>
      <p className="muted">
        Step {step} of 5 — {STEP_TITLES[step - 1]}. One thing at a time;
        you can leave and pick up right here whenever you come back.
      </p>
      <p className="small" style={{ marginBottom: "1.5rem" }}>
        {STEP_TITLES.map((title, i) => (
          <span key={title} style={{ marginRight: "1rem" }}>
            {stepDone[i] ? "✓ " : ""}
            {i + 1 === step ? (
              <strong>{title}</strong>
            ) : (
              <Link href={`/a/${associationId}/setup?step=${i + 1}`}>
                {title}
              </Link>
            )}
          </span>
        ))}
      </p>

      {sp.error ? <div className="notice error">{sp.error}</div> : null}
      {sp.notice ? <div className="notice info">{sp.notice}</div> : null}

      {step === 1 ? (
        <div className="card">
          <h2>Is this the right name and town?</h2>
          <p className="muted">
            This is the name owners will see. Fix anything that&rsquo;s
            wrong, then tap Continue.
          </p>
          <form action={detailsBound}>
            <label>
              Association name
              <input
                type="text"
                name="display_name"
                required
                defaultValue={association.display_name}
              />
            </label>
            <label>
              City
              <input type="text" name="city" defaultValue={association.city ?? ""} />
            </label>
            <label>
              State
              <input type="text" name="state" defaultValue={association.state ?? ""} />
            </label>
            <div className="btn-row">
              <button className="btn" type="submit">
                Continue →
              </button>
              <Link
                className="btn secondary"
                href={`/a/${associationId}/setup?step=2`}
              >
                Do this later
              </Link>
            </div>
          </form>
        </div>
      ) : null}

      {step === 2 ? (
        <>
          <div className="card">
            <h2>
              {units.length > 0
                ? `${units.length} unit${units.length === 1 ? "" : "s"} so far`
                : "Add your first unit"}
            </h2>
            {units.length > 0 ? (
              <p className="muted small">
                On the list:{" "}
                {units.slice(0, 50).map((u) => u.unit_label).join(", ")}
                {units.length > 50 ? ", …" : ""}
              </p>
            ) : null}
            <form action={addUnitBound}>
              <label>
                Unit (like 1, 12, or 4B)
                <input type="text" name="unit_label" required placeholder="1" />
              </label>
              <label>
                Owner&rsquo;s name
                <input type="text" name="owner_name" required placeholder="Jane Doe" />
              </label>
              <label>
                Owner&rsquo;s email (optional — needed for online paying)
                <input type="email" name="email" placeholder="jane@example.com" />
              </label>
              <div className="btn-row">
                <button className="btn" type="submit">
                  Add this unit
                </button>
              </div>
            </form>
            <div className="btn-row" style={{ marginTop: "1rem" }}>
              <Link
                className="btn secondary"
                href={`/a/${associationId}/setup?step=3`}
              >
                {units.length > 0 ? "Continue →" : "Do this later"}
              </Link>
            </div>
          </div>

          <div className="card">
            <h2>Have a list already? Paste it</h2>
            <p className="muted">
              If your units and owners are in a spreadsheet or a note,
              paste them here instead of typing one by one.
            </p>
            <PasteRoster associationId={associationId} />
          </div>
        </>
      ) : null}

      {step === 3 ? (
        <div className="card">
          <h2>How much does each unit pay?</h2>
          {currentSchedule ? (
            <p className="muted">
              Right now: <strong>{formatMoney(currentSchedule.amount_per_unit)}</strong>{" "}
              per unit, {currentSchedule.cadence} —{" "}
              {formatMoney(currentSchedule.operating_portion)} to operating and{" "}
              {formatMoney(currentSchedule.reserve_portion)} to reserves.
              Adding a new schedule below replaces it from its start date.
            </p>
          ) : (
            <p className="muted">
              Three numbers. The operating part pays the everyday bills;
              the reserve part is set aside for the roof and big repairs.
              The two parts must add up to the dues.
            </p>
          )}
          <DuesScheduleForm
            action={setupScheduleBound}
            submitLabel="Save dues and continue →"
          />
          <div className="btn-row">
            <Link
              className="btn secondary"
              href={`/a/${associationId}/setup?step=4`}
            >
              Do this later
            </Link>
          </div>
        </div>
      ) : null}

      {step === 4 ? (
        <div className="card">
          <h2>Connect the bank so owners can pay online</h2>
          {done.bank ? (
            <>
              <p>
                <span className="badge ok">Connected</span> — owners can
                pay online, and the money goes straight to this
                association&rsquo;s own bank account. DuesLedger never
                holds it.
              </p>
              <div className="btn-row">
                <Link
                  className="btn"
                  href={`/a/${associationId}/setup?step=5`}
                >
                  Continue →
                </Link>
                <Link
                  className="btn secondary"
                  href={`/a/${associationId}`}
                >
                  Go to Home
                </Link>
              </div>
            </>
          ) : (
            <>
              <p className="muted">
                {association.stripe_onboarding_status === "not_started"
                  ? "Stripe — the payment company — walks you through it on its own screens: the association's tax ID and a board member's details. That information goes to Stripe, never to DuesLedger. When Stripe brings you back, come back to this step and tap “Check the bank connection.”"
                  : "You started this and Stripe still needs a little more before owners can pay. Tap below to pick up where you left off."}
              </p>
              <div className="btn-row">
                <form action={onboardingBound}>
                  <button className="btn" type="submit" disabled={fixture}>
                    {association.stripe_connect_account_id
                      ? "Continue at Stripe →"
                      : "Connect the bank →"}
                  </button>
                </form>
                {association.stripe_connect_account_id ? (
                  <form action={refreshBound}>
                    <button className="btn secondary" type="submit" disabled={fixture}>
                      Check the bank connection
                    </button>
                  </form>
                ) : null}
                <Link
                  className="btn secondary"
                  href={`/a/${associationId}/setup?step=5`}
                >
                  Do this later
                </Link>
              </div>
              {fixture ? (
                <p className="small muted">
                  This install has no Stripe keys yet, so the button is
                  off — the step lights up once the keys are in.
                </p>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {step === 5 ? (
        <div className="card">
          <h2>Your board is set up — now invite your owners</h2>
          {invite.total === 0 ? (
            <>
              <p className="muted">
                There are no owners on the roster yet, so there is
                nobody to invite. Add your units and owners first —
                the invites go to the email address on each
                owner&rsquo;s record.
              </p>
              <div className="btn-row">
                <Link
                  className="btn"
                  href={`/a/${associationId}/setup?step=2`}
                >
                  ← Back to adding units
                </Link>
              </div>
            </>
          ) : invite.toInvite > 0 ? (
            <>
              <p className="muted">
                One email to each owner who has not signed in yet,
                saying how to see their balance and pay online: sign
                in at www.duesledger.com with the email address on their
                record, then tap the card that asks if their unit is
                theirs. Nothing about how they pay changes until they
                sign in — owners who pay by check can ignore the
                email.
              </p>
              <p>
                <strong>
                  {invite.toInvite} owner{invite.toInvite === 1 ? "" : "s"}
                </strong>{" "}
                will get the email.
                {invite.noEmail > 0
                  ? ` ${invite.noEmail} owner${invite.noEmail === 1 ? " has" : "s have"} no email on file — they keep getting paper statements.`
                  : ""}
                {invite.invited > 0
                  ? ` ${invite.invited} already invited.`
                  : ""}
                {invite.claimed > 0
                  ? ` ${invite.claimed} already signed in.`
                  : ""}
              </p>
              {!done.bank ? (
                <p className="small muted">
                  Your bank is not connected yet (step 4). Owners can
                  sign in and see their balance as soon as they are
                  invited; paying online turns on once the bank is
                  connected.
                </p>
              ) : null}
              <div className="btn-row">
                <form action={inviteBound}>
                  <button className="btn" type="submit">
                    Invite {invite.toInvite} owner
                    {invite.toInvite === 1 ? "" : "s"} →
                  </button>
                </form>
                <Link className="btn secondary" href={`/a/${associationId}`}>
                  Do this later
                </Link>
              </div>
              <p className="small muted">
                Skipping is fine — the same button waits on the People
                page whenever you are ready.
              </p>
            </>
          ) : (
            <>
              <p>
                <span className="badge ok">All invited</span> — every
                owner with an email on file has been invited or has
                already signed in.
                {invite.noEmail > 0
                  ? ` ${invite.noEmail} owner${invite.noEmail === 1 ? " has" : "s have"} no email — they get paper statements.`
                  : ""}
              </p>
              <div className="btn-row">
                <Link className="btn" href={`/a/${associationId}`}>
                  All done — go to Home →
                </Link>
                <Link
                  className="btn secondary"
                  href={`/a/${associationId}/roster`}
                >
                  People page
                </Link>
              </div>
              <p className="small muted">
                Invited someone who never got it? Resend a single
                invite from their Edit panel on the People page.
              </p>
            </>
          )}
        </div>
      ) : null}
    </>
  );
}
