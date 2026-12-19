import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getBoardMembership } from "@/lib/associations";

// The final export: a fresh handover packet, frozen from the live
// books at click time and streamed to the board member's browser as a
// JSON download. The packet also stays on file (frozen) under Packet
// until the association is actually closed. The close page requires
// this step before the close form will submit.
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ associationId: string }> },
) {
  const { associationId } = await params;

  const membership = await getBoardMembership(associationId);
  if (!membership) {
    return NextResponse.json(
      { error: "Only board members can export association data." },
      { status: 403 },
    );
  }

  const supabase = await createClient();
  const { data: packet, error } = await supabase.rpc(
    "generate_treasurer_packet",
    {
      p_association_id: associationId,
      p_kind: "handover_packet",
      p_from: null,
      p_to: null,
    },
  );
  if (error || !packet) {
    return NextResponse.json(
      { error: error?.message ?? "Could not generate the export." },
      { status: 500 },
    );
  }

  const packetId = (packet as { packet_id?: string }).packet_id;
  const { data: row } = await supabase
    .from("treasurer_packets")
    .select("snapshot")
    .eq("id", packetId ?? "")
    .maybeSingle();
  if (!row?.snapshot) {
    return NextResponse.json(
      { error: "The export was generated but could not be read back." },
      { status: 500 },
    );
  }

  const stamp = new Date().toISOString().slice(0, 10);
  return new NextResponse(JSON.stringify(row.snapshot, null, 2), {
    headers: {
      "Content-Type": "application/json",
      "Content-Disposition": `attachment; filename="duesledger-export-${associationId}-${stamp}.json"`,
    },
  });
}
