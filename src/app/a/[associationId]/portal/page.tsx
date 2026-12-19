import { redirect } from "next/navigation";

/**
 * My portal is gone as a separate page: everything it carried —
 * balance, documents, polls & votes, the board directory, the budget
 * picture — now lives on the Pay dues page, the owner's one door.
 * This route stays as a redirect so old links and bookmarks land in
 * the right place. (Receipts keep their own route under
 * /portal/receipts — those links are printed on payment records.)
 */
export default async function PortalPage({
  params,
}: {
  params: Promise<{ associationId: string }>;
}) {
  const { associationId } = await params;
  redirect(`/a/${associationId}/pay`);
}
