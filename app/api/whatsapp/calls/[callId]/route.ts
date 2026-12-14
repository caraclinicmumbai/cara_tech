// One WhatsApp call's live state — for the browser that placed or picked it up, and nobody
// else (§whatsapp calls). Carries Meta's SDP answer once it arrives on the webhook.
import { NextResponse } from "next/server";
import { currentUser } from "@/lib/authz";
import { liveCallFor } from "@/lib/whatsappCalls";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: Promise<{ callId: string }> }) {
  const user = await currentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { callId } = await params;
  const call = await liveCallFor(user, callId);
  if (!call) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json({ call }, { headers: { "Cache-Control": "no-store" } });
}
