"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";
import { getBoardMembership } from "@/lib/associations";

async function requireBoard(associationId: string) {
  const membership = await getBoardMembership(associationId);
  if (!membership) {
    redirect(
      `/a/${associationId}/questions?error=` +
        encodeURIComponent("Only board members can use Questions."),
    );
  }
  return membership;
}

function back(associationId: string, message: string): never {
  redirect(
    `/a/${associationId}/questions?error=` + encodeURIComponent(message),
  );
}

function done(associationId: string, message: string): never {
  redirect(
    `/a/${associationId}/questions?notice=` + encodeURIComponent(message),
  );
}

/**
 * Rule 5 — the board's one-click switch for owner questions. The
 * authenticated role has no UPDATE policy on associations (Phase 1
 * design), so — exactly like the setup wizard — board membership is
 * verified first and the write goes through the service client.
 */
export async function setQuestionsEnabled(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const enabled = String(formData.get("enabled") ?? "") === "true";

  const service = createServiceClient();
  const { error } = await service
    .from("associations")
    .update({ questions_enabled: enabled })
    .eq("id", associationId);
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/questions`);
  revalidatePath(`/a/${associationId}/pay`);
  done(
    associationId,
    enabled
      ? "Owner questions are on — owners can ask the board from their Pay dues page."
      : "Owner questions are off — owners no longer see the Ask the board door. Questions already asked stay on the record.",
  );
}

/**
 * The board's one reply to an owner's question. The RPC records the
 * answer, stamps who answered and when, closes the item, and queues
 * the email copy — a second reply is refused by the database itself.
 */
export async function replyToQuestion(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const questionId = String(formData.get("question_id") ?? "");
  const reply = String(formData.get("reply") ?? "").trim();
  if (!questionId) back(associationId, "Missing question.");
  if (!reply) back(associationId, "Write the answer first.");

  const supabase = await createClient();
  const { error } = await supabase.rpc("reply_to_owner_question", {
    p_question_id: questionId,
    p_reply: reply,
  });
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/questions`);
  revalidatePath(`/a/${associationId}/pay`);
  done(
    associationId,
    "Answer sent and the question is closed. The owner gets the answer by email and on their page.",
  );
}

/** Clear one question's "new" flag on the board list. */
export async function markQuestionRead(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const questionId = String(formData.get("question_id") ?? "");
  if (!questionId) back(associationId, "Missing question.");

  const supabase = await createClient();
  const { error } = await supabase.rpc("mark_owner_question_read", {
    p_question_id: questionId,
  });
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/questions`);
  redirect(`/a/${associationId}/questions`);
}

/**
 * Direction 2 — send one question to every owner. The RPC asserts
 * board membership (owners have no path to it at all) and queues the
 * owner notifications in the same transaction.
 */
export async function askOwners(associationId: string, formData: FormData) {
  await requireBoard(associationId);
  const question = String(formData.get("question") ?? "").trim();
  if (!question) back(associationId, "Write the question first.");

  const supabase = await createClient();
  const { error } = await supabase.rpc("ask_owners_question", {
    p_association_id: associationId,
    p_question: question,
  });
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/questions`);
  revalidatePath(`/a/${associationId}/pay`);
  done(
    associationId,
    "Question sent to every owner. Answers come back here — only the board sees them.",
  );
}

/** Close a broadcast question to new answers. The record stays. */
export async function closeBoardQuestion(
  associationId: string,
  formData: FormData,
) {
  await requireBoard(associationId);
  const questionId = String(formData.get("question_id") ?? "");
  if (!questionId) back(associationId, "Missing question.");

  const supabase = await createClient();
  const { error } = await supabase
    .from("board_questions")
    .update({ status: "closed", closed_at: new Date().toISOString() })
    .eq("id", questionId)
    .eq("association_id", associationId)
    .eq("status", "open");
  if (error) back(associationId, error.message);

  revalidatePath(`/a/${associationId}/questions`);
  revalidatePath(`/a/${associationId}/pay`);
  done(associationId, "Question closed — owners can no longer answer it.");
}
