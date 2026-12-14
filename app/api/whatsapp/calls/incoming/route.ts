// WhatsApp calls ringing right now that the signed-in user may answer (§whatsapp calls).
// Polled every couple of seconds by the call dock in the dashboard layout.
import { NextResponse } from "next/server";
import { currentUser } from "@/lib/authz";
import { ensurePermissions } from "@/lib/permissions";
import { incomingFor } from "@/lib/whatsappCalls";

export const dynamic = "force-dynamic";

export async function GET() {
  const user = await currentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  await ensurePermissions();
  const calls = await incomingFor(user);
  return NextResponse.json({ calls }, { headers: { "Cache-Control": "no-store" } });
}
