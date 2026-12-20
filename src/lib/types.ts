// Hand-written row types mirroring supabase/migrations. When a live
// Supabase project exists, these can be replaced by generated types:
//   supabase gen types typescript --local > src/lib/database.types.ts

export type AssociationType = "condo" | "hoa" | "co_op" | "other";

export type MembershipRole =
  | "president"
  | "treasurer"
  | "secretary"
  | "board_member"
  | "owner"
  | "bookkeeper_view";

export const BOARD_ROLES: MembershipRole[] = [
  "president",
  "treasurer",
  "secretary",
  "board_member",
];

export function isBoardRole(role: MembershipRole): boolean {
  return BOARD_ROLES.includes(role);
}

export interface Association {
  id: string;
  legal_name: string;
  display_name: string;
  association_type: AssociationType;
  address_line: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  unit_count: number;
  fiscal_year_start_month: number;
  subscription_status: string;
  created_at: string;
}

export interface Membership {
  id: string;
  association_id: string;
  user_id: string;
  role: MembershipRole;
  is_primary_contact: boolean;
}

export interface BoardInvite {
  id: string;
  association_id: string;
  email: string;
  role: MembershipRole;
  invited_by_user_id: string | null;
  created_at: string;
  accepted_at: string | null;
  accepted_by_user_id: string | null;
}

/** One row of the my_pending_board_invites RPC (the claim surface). */
export interface PendingBoardInvite {
  invite_id: string;
  association_id: string;
  association_name: string;
  role: MembershipRole;
  created_at: string;
}

export interface FundBalance {
  association_id: string;
  fund_id: string;
  fund_type: "operating" | "reserve";
  name: string;
  parent_fund_id: string | null;
  is_system: boolean;
  balance: number; // numeric comes back from PostgREST as a string; coerced in queries
}

export interface Unit {
  id: string;
  association_id: string;
  unit_label: string;
  building: string | null;
  dues_amount_override: number | null;
  created_at: string;
}

export interface Owner {
  id: string;
  association_id: string;
  unit_id: string;
  display_name: string;
  email: string | null;
  phone: string | null;
  mailing_address: string | null;
  ownership_start: string;
  ownership_end: string | null;
  portal_user_id: string | null;
  /** Board-set flag: this owner does not use email — paper only. */
  paper_only: boolean;
  /** When the owner was last emailed their sign-in invite (migration 28). */
  invited_at: string | null;
}

export interface UnitBalance {
  association_id: string;
  unit_id: string;
  unit_label: string;
  balance: number;
}

export type ImportBatchStatus =
  | "in_review"
  | "signed_off"
  | "committed"
  | "rejected";

export interface ImportBatch {
  id: string;
  association_id: string;
  source: "csv" | "founder_white_glove";
  file_name: string | null;
  status: ImportBatchStatus;
  total_rows: number;
  error_rows: number;
  warning_rows: number;
  treasurer_signoff_at: string | null;
  signed_off_by_user_id: string | null;
  committed_at: string | null;
  created_at: string;
}

/** Association columns the Phase 2 payment pages select explicitly. */
export interface AssociationPayments extends Association {
  stripe_connect_account_id: string | null;
  stripe_onboarding_status: "not_started" | "pending" | "active" | "restricted";
  cards_enabled: boolean;
}

// ---------------------------------------------------------------------------
// Phase 2: dues, payments, autopay, delinquency.
// ---------------------------------------------------------------------------

export type ChargeStatus =
  | "open"
  | "partially_paid"
  | "paid"
  | "written_off";

export interface Charge {
  id: string;
  association_id: string;
  unit_id: string;
  schedule_id: string | null;
  period: string;
  amount: number;
  operating_portion: number;
  reserve_portion: number;
  due_date: string;
  status: ChargeStatus;
  created_at: string;
  updated_at: string;
}

export interface DuesSchedule {
  id: string;
  association_id: string;
  name: string;
  amount_per_unit: number;
  cadence: "monthly" | "quarterly";
  operating_portion: number;
  reserve_portion: number;
  effective_from: string;
  effective_to: string | null;
  late_fee_rule: LateFeeRule;
  special_assessment: boolean;
  created_at: string;
  updated_at: string;
}

export interface LateFeeRule {
  grace_days?: number;
  fee_type?: "flat" | "percent";
  fee_amount?: number;
  fee_percent?: number;
  cap_amount?: number;
}

export type PaymentStatus =
  | "pending"
  | "processing"
  | "succeeded"
  | "failed"
  | "returned"
  | "refunded"
  | "canceled";

export type PaymentMethod = "ach" | "card" | "check" | "cash" | "other";

export interface Payment {
  id: string;
  association_id: string;
  unit_id: string;
  owner_id: string | null;
  charge_id: string | null;
  method: PaymentMethod;
  stripe_payment_intent_id: string | null;
  stripe_checkout_session_id: string | null;
  stripe_connect_account_id: string | null;
  amount: number;
  processing_fee: number;
  fee_disclosed_at: string | null;
  status: PaymentStatus;
  failure_code: string | null;
  failure_reason: string | null;
  is_autopay: boolean;
  check_number: string | null;
  posted_at: string | null;
  received_at: string | null;
  created_at: string;
  updated_at: string;
}

export type AutopayStatus = "active" | "paused" | "cancelled" | "failed";

export interface AutopayEnrollment {
  id: string;
  association_id: string;
  unit_id: string;
  owner_id: string;
  stripe_customer_id: string;
  stripe_payment_method_id: string;
  method: PaymentMethod;
  status: AutopayStatus;
  consent_at: string;
  created_at: string;
  updated_at: string;
}

export type ReminderKind = "payment_reminder" | "late_fee_notice";

export interface ReminderDraft {
  id: string;
  association_id: string;
  unit_id: string;
  owner_id: string | null;
  charge_id: string | null;
  kind: ReminderKind;
  subject: string;
  body: string;
  status: "draft" | "sent" | "discarded";
  created_by_user_id: string | null;
  sent_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ReconciliationRun {
  id: string;
  association_id: string;
  period_from: string | null;
  period_to: string | null;
  mirror_total: number;
  ledger_total: number;
  difference: number;
  status: "matched" | "mismatch";
  details: Record<string, unknown>;
  created_by_user_id: string | null;
  created_at: string;
}

export interface UnitAgeing {
  association_id: string;
  unit_id: string;
  unit_label: string;
  total_balance: number;
  current_amount: number;
  days_1_30: number;
  days_31_60: number;
  days_61_90: number;
  days_over_90: number;
  total_outstanding: number;
  oldest_due_date: string | null;
}

// ---------------------------------------------------------------------------
// Phase 3: reserve tracker, fund transfers, balance cache + verification,
// bank reconciliation, treasurer packets, documents.
// ---------------------------------------------------------------------------

export type ReserveStudyType = "sirs" | "traditional" | "none_recorded";

export interface ReserveStudy {
  id: string;
  association_id: string;
  study_type: ReserveStudyType;
  study_date: string;
  next_due_date: string | null;
  prepared_by: string | null;
  document_id: string | null;
  created_at: string;
}

export interface ReserveComponent {
  id: string;
  association_id: string;
  study_id: string;
  name: string;
  useful_life_years: number | null;
  remaining_life_years: number | null;
  replacement_cost: number | null;
  required_balance: number;
  fund_id: string | null;
  created_at: string;
}

/** Row of the association_reserve_status view (latest study + ledger). */
export interface ReserveStatus {
  association_id: string;
  reserve_balance: number;
  study_id: string | null;
  study_type: ReserveStudyType | null;
  study_date: string | null;
  next_due_date: string | null;
  component_count: number | null;
  required_total: number | null;
  percent_funded: number | null;
  shortfall: number | null;
  underfunded: boolean | null;
}

export interface Fund {
  id: string;
  association_id: string;
  fund_type: "operating" | "reserve";
  name: string;
  parent_fund_id: string | null;
  is_system: boolean;
  created_at: string;
}

export interface FundTransfer {
  id: string;
  association_id: string;
  from_fund_id: string;
  to_fund_id: string;
  amount: number;
  memo: string;
  out_of_reserve: boolean;
  created_at: string;
}

export interface FundBalanceCacheRow {
  fund_id: string;
  association_id: string;
  cached_balance: number;
  refreshed_at: string;
}

export interface BalanceVerificationRun {
  id: string;
  association_id: string;
  status: "matched" | "mismatch";
  funds_checked: number;
  funds_mismatched: number;
  details: {
    funds?: Array<{
      fund_id: string;
      name: string;
      fund_type: string;
      ledger_total: number;
      cached_balance: number | null;
      difference: number | null;
      problem: string | null;
    }>;
  };
  created_at: string;
}

export type BankLineStatus = "unmatched" | "matched" | "ignored";

export interface BankImportBatch {
  id: string;
  association_id: string;
  source: string;
  file_name: string | null;
  line_count: number;
  total_in: number;
  total_out: number;
  created_at: string;
}

export interface BankStatementLine {
  id: string;
  association_id: string;
  import_batch_id: string | null;
  posted_date: string;
  description: string;
  amount: number;
  external_ref: string | null;
  status: BankLineStatus;
  match_method: "auto" | "manual" | null;
  matched_payment_id: string | null;
  matched_ledger_entry_id: string | null;
  matched_at: string | null;
  note: string | null;
  created_at: string;
}

/**
 * One row of bank_statement_line_matches (migration 25): a statement
 * line matched to one payment OR one expense ledger entry. A line can
 * have many matches; a payment/entry can be claimed by only one line.
 */
export interface BankStatementLineMatch {
  id: string;
  association_id: string;
  statement_line_id: string;
  payment_id: string | null;
  ledger_entry_id: string | null;
  match_method: "auto" | "manual";
  matched_by_user_id: string | null;
  created_at: string;
}

/** Derived per line (migration 25): never stored, always recomputed. */
export type BankLineMatchState =
  | "unmatched"
  | "partly_matched"
  | "matched"
  | "ignored";

export interface BankReconciliationRun {
  id: string;
  association_id: string;
  period_from: string | null;
  period_to: string | null;
  statement_in: number;
  statement_out: number;
  lines_total: number;
  lines_matched: number;
  lines_ignored: number;
  lines_unmatched: number;
  status: "matched" | "mismatch";
  created_at: string;
}

export type TreasurerPacketKind = "treasurer_packet" | "handover_packet";

export interface TreasurerPacket {
  id: string;
  association_id: string;
  kind: TreasurerPacketKind;
  period_from: string | null;
  period_to: string | null;
  snapshot: PacketSnapshot;
  created_at: string;
}

/** The frozen jsonb assembled by generate_treasurer_packet. */
export interface PacketSnapshot {
  kind: TreasurerPacketKind;
  generated_at: string;
  period: { from: string | null; to: string | null };
  association: {
    legal_name: string;
    display_name: string;
    association_type: string;
    address_line: string | null;
    city: string | null;
    state: string | null;
    zip: string | null;
    unit_count: number;
  };
  fund_balances: Array<{
    fund_id: string;
    fund_type: string;
    name: string;
    parent_fund_id: string | null;
    is_system: boolean;
    balance: number;
  }>;
  fund_totals: { operating: number; reserve: number; all: number };
  ledger_summary: {
    period: Record<string, number>;
    all_time: Record<string, number>;
  };
  budget_vs_actual: {
    charges_count: number;
    billed: number;
    billed_operating: number;
    billed_reserve: number;
    collected: number;
    collection_rate: number | null;
  };
  delinquency: {
    total_outstanding: number;
    units: Array<{
      unit_label: string;
      owner_name: string | null;
      total_balance: number;
      current: number;
      days_1_30: number;
      days_31_60: number;
      days_61_90: number;
      days_over_90: number;
      total_outstanding: number;
      oldest_due_date: string | null;
    }>;
  };
  roster: Array<{
    unit_label: string;
    owner_name: string | null;
    email: string | null;
    phone: string | null;
    mailing_address: string | null;
    balance: number;
  }>;
  reserve: {
    reserve_balance: number;
    study: {
      study_type: string;
      study_date: string;
      next_due_date: string | null;
      prepared_by: string | null;
    } | null;
    components: Array<{
      name: string;
      useful_life_years: number | null;
      remaining_life_years: number | null;
      replacement_cost: number | null;
      required_balance: number;
    }>;
    required_total: number;
    percent_funded: number | null;
    shortfall: number | null;
    underfunded: boolean | null;
  };
  transfers_out_of_reserve: Array<{
    transfer_id: string;
    from_fund: string;
    to_fund: string;
    amount: number;
    memo: string;
    created_at: string;
  }>;
  bank: {
    unmatched_lines: Array<{
      line_id: string;
      posted_date: string;
      description: string;
      amount: number;
    }>;
    latest_bank_run: {
      status: string;
      created_at: string;
      lines_unmatched: number;
    } | null;
    latest_stripe_reconciliation: {
      status: string;
      created_at: string;
      mirror_total: number;
      ledger_total: number;
      difference: number;
    } | null;
    latest_balance_verification: {
      status: string;
      created_at: string;
      funds_checked: number;
      funds_mismatched: number;
    } | null;
  };
  handover: {
    board: Array<{
      name: string | null;
      email: string | null;
      role: string;
      is_primary_contact: boolean;
    }>;
    stripe: {
      connected: boolean;
      onboarding_status: string;
      cards_enabled: boolean;
    };
    subscription_status: string;
    active_autopay_enrollments: number;
    documents_on_file: number;
    checklist: string[];
  } | null;
}

export type DocumentCategory =
  | "declaration"
  | "bylaws"
  | "rules"
  | "budget"
  | "financial_report"
  | "minutes"
  | "agenda"
  | "notice"
  | "insurance"
  | "contract"
  | "reserve_study"
  | "inspection_report"
  | "resale_packet"
  | "other";

export interface AssociationDocument {
  id: string;
  association_id: string;
  category: DocumentCategory;
  title: string;
  storage_key: string | null;
  file_name: string | null;
  content_type: string | null;
  size_bytes: number | null;
  visibility: "board_only" | "owners";
  posted_at: string;
  redacted: boolean;
  redaction_attested_at: string | null;
  redaction_attested_by_user_id: string | null;
  uploaded_by_user_id: string | null;
  created_at: string;
}

// ---------------------------------------------------------------------------
// Phase 4: votes, ballots, expenses.
// ---------------------------------------------------------------------------

export type VoteStatus = "draft" | "open" | "closed";

export interface Vote {
  id: string;
  association_id: string;
  question: string;
  description: string | null;
  options: string[];
  status: VoteStatus;
  opens_at: string | null;
  closes_at: string | null;
  exclude_delinquent: boolean;
  created_by_user_id: string | null;
  created_at: string;
  closed_at: string | null;
}

export interface Ballot {
  id: string;
  vote_id: string;
  association_id: string;
  unit_id: string;
  choice: string;
  cast_by_user_id: string;
  cast_at: string;
}

export type OwnerQuestionStatus = "open" | "answered";

/**
 * Direction 1 — an owner's private question to the board. One
 * question, one reply, then closed (migration 27 enforces all of it:
 * the cap, the closure, and the freeze are database facts).
 */
export interface OwnerQuestion {
  id: string;
  association_id: string;
  unit_id: string;
  owner_id: string;
  asked_by_user_id: string | null;
  question: string;
  status: OwnerQuestionStatus;
  reply: string | null;
  replied_by_user_id: string | null;
  replied_at: string | null;
  board_read_at: string | null;
  created_at: string;
}

export type BoardQuestionStatus = "open" | "closed";

/**
 * Direction 2 — a board question sent to every owner, with private
 * free-text answers. Owners see the question and their own unit's
 * answer only; the board sees every answer.
 */
export interface BoardQuestion {
  id: string;
  association_id: string;
  question: string;
  status: BoardQuestionStatus;
  created_by_user_id: string | null;
  created_at: string;
  closed_at: string | null;
}

export interface BoardQuestionAnswer {
  id: string;
  association_id: string;
  board_question_id: string;
  unit_id: string;
  owner_id: string;
  answered_by_user_id: string | null;
  answer: string;
  created_at: string;
}

export interface Expense {
  id: string;
  association_id: string;
  fund_id: string;
  amount: number;
  category: string;
  vendor: string | null;
  expense_date: string;
  notes: string | null;
  receipt_document_id: string | null;
  ledger_entry_id: string;
  reversal_entry_id: string | null;
  created_by_user_id: string | null;
  created_at: string;
}

export interface ImportRow {
  id: string;
  batch_id: string;
  row_number: number;
  unit_label: string | null;
  owner_name: string | null;
  email: string | null;
  phone: string | null;
  mailing_address: string | null;
  opening_balance: number | null;
  errors: string[];
  warnings: string[];
  created_unit_id: string | null;
  created_owner_id: string | null;
}

// ---------------------------------------------------------------------------
// Phase 5: compliance deadlines, resale packets, exports, projects,
// announcements, and the owner-portal summary reads.
// ---------------------------------------------------------------------------

export type DeadlineType =
  | "annual_meeting"
  | "budget_adoption"
  | "state_annual_report"
  | "insurance_renewal"
  | "sirs_due"
  | "milestone_inspection"
  | "records_posting"
  | "resale_packet_due"
  | "custom";

export type DeadlineStatus = "upcoming" | "due_soon" | "overdue" | "done";

export interface ComplianceDeadline {
  id: string;
  association_id: string;
  deadline_type: DeadlineType;
  due_date: string;
  source: string;
  source_ref: string | null;
  status: DeadlineStatus;
  reminder_schedule: { days?: number[] } | null;
  completed_at: string | null;
  completed_by_user_id: string | null;
  created_by_user_id: string | null;
  created_at: string;
}

export interface DeadlineReminderSend {
  id: string;
  association_id: string;
  deadline_id: string;
  days_before: number;
  recipient_roles: string[];
  sent_at: string;
}

export type ResalePacketStatus =
  | "requested"
  | "generated"
  | "delivered"
  | "expired";

export interface ResalePacket {
  id: string;
  association_id: string;
  unit_id: string;
  requested_by: string;
  requested_by_contact: string | null;
  requested_at: string;
  due_at: string;
  status: ResalePacketStatus;
  snapshot: ResalePacketSnapshot | null;
  document_id: string | null;
  delivered_to: string | null;
  delivered_at: string | null;
  created_by_user_id: string | null;
  created_at: string;
}

export interface ResalePacketSnapshot {
  packet: {
    kind: string;
    generated_at: string;
    requested_at: string;
    due_at: string;
    requested_by: string;
    turnaround: string;
  };
  association: {
    legal_name: string;
    display_name: string;
    association_type: string;
    address_line: string | null;
    city: string | null;
    state: string | null;
    zip: string | null;
    unit_count: number;
  };
  unit: { unit_label: string; building: string | null };
  owner: {
    display_name: string;
    mailing_address: string | null;
    ownership_start: string;
  } | null;
  balance: { amount_due: number; as_of: string };
  open_charges: Array<{
    period: string;
    amount: number;
    operating_portion: number;
    reserve_portion: number;
    due_date: string;
    status: string;
  }>;
  dues: Array<{
    name: string;
    amount_per_unit: number;
    cadence: string;
    operating_portion: number;
    reserve_portion: number;
    special_assessment: boolean;
    effective_from: string;
    effective_to: string | null;
    late_fee_rule: unknown;
  }>;
  funds: Array<{ name: string; fund_type: string; balance: number }>;
  pending_items: string[];
}

export type ExportScope = "full" | "treasurer_handover" | "owner_ledger";

export interface AssociationExport {
  id: string;
  association_id: string;
  requested_by_user_id: string | null;
  scope: ExportScope;
  format: string;
  payload: ExportPayload;
  generated_at: string;
  download_expires_at: string;
}

export interface ExportPayload {
  export: {
    scope: ExportScope;
    generated_at: string;
    generated_by_user_id: string | null;
    association_id: string;
  };
  association: Record<string, unknown> | null;
  units: Array<Record<string, unknown>>;
  owners: Array<Record<string, unknown>>;
  funds: Array<{
    id: string;
    name: string;
    fund_type: string;
    is_system: boolean;
    balance: number;
  }>;
  dues_schedules: Array<Record<string, unknown>>;
  charges: Array<Record<string, unknown>>;
  payments: Array<Record<string, unknown>>;
  ledger_entries: Array<Record<string, unknown>>;
  documents: Array<Record<string, unknown>>;
  deadlines: Array<Record<string, unknown>>;
  board: Array<{
    name: string | null;
    email: string | null;
    role: string;
    is_primary_contact: boolean;
  }>;
  reserve_status: { reserve_balance: number } | null;
  // Questions sections (migration 27). Optional: exports frozen
  // before the questions build do not carry them, and the ZIP
  // builder treats a missing section as an empty one.
  owner_questions?: Array<Record<string, unknown>>;
  board_questions?: Array<Record<string, unknown>>;
  board_question_answers?: Array<Record<string, unknown>>;
}

export type ProjectStatus =
  | "planned"
  | "scheduled"
  | "in_progress"
  | "on_hold"
  | "completed";

export interface Project {
  id: string;
  association_id: string;
  title: string;
  status: ProjectStatus;
  scheduled_date: string | null;
  note: string;
  created_by_user_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface Announcement {
  id: string;
  association_id: string;
  title: string;
  body: string;
  published_at: string;
  created_by_user_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface OwnerAssociationSummary {
  association: { display_name: string; unit_count: number };
  funds: { operating_balance: number; reserve_balance: number };
  reserve: {
    study_type: string;
    study_date: string;
    next_due_date: string | null;
    required_total: number;
    reserve_balance: number;
    percent_funded: number | null;
    shortfall: number | null;
  } | null;
  budget: {
    schedules: Array<{
      name: string;
      amount_per_unit: number;
      cadence: string;
      operating_portion: number;
      reserve_portion: number;
      special_assessment: boolean;
      annual_per_unit: number;
    }>;
    unit_count: number;
    annual_dues_total: number;
  };
}

export interface BoardDirectoryEntry {
  name: string | null;
  role: string;
  is_primary_contact: boolean;
}

// ---------------------------------------------------------------------------
// Stage 2 — $39/mo platform billing (DATA_MODEL §16)
// ---------------------------------------------------------------------------

export type BillingInterval = "monthly" | "annual";

export type SubscriptionStatus =
  | "pilot"
  | "active"
  | "past_due"
  | "cancelled";

export interface Subscription {
  id: string;
  association_id: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  plan: string;
  billing_interval: BillingInterval;
  status: SubscriptionStatus;
  is_pilot: boolean;
  founding_board: boolean;
  current_period_end: string | null;
  trial_end: string | null;
  created_at: string;
  updated_at: string;
}
