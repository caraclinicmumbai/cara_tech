// Call data CRUD. (Guide §5: app/api/calls/route.ts; contract §7.3)
// n8n Agent 2 POSTs processed call data here. We store the Call, update the
// Lead's status, and — after an INITIAL call — schedule the re-confirmation.
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { writeCallSchema } from "@/lib/contracts";
import { recordCall } from "@/lib/callIntake";
import { verifyWebhookSecret } from "@/lib/verify";
import { requireApiCapability } from "@/lib/apiAuth";
import { currentUser, leadWhereForUser } from "@/lib/authz";
import { withPhoneFor } from "@/lib/phoneMask";

// Staff read of the call log. Gated and scoped like the /calls page — it used to return
// every call with the whole lead record (phone included) to any signed-in user.
export async function GET() {
  const { denied } = await requireApiCapability("calls.view");
  if (denied) return denied;
  const user = await currentUser();

  const calls = await prisma.call.findMany({
    where: { lead: leadWhereForUser(user!) },
    orderBy: { createdAt: "desc" },
    include: { lead: { select: { id: true, name: true, phone: true, stage: true, status: true } } },
  });
  return NextResponse.json(calls.map((c) => ({ ...c, lead: withPhoneFor(user!.role, c.lead) })));
}

export async function POST(req: Request) {
  if (!verifyWebhookSecret(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const parsed = writeCallSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid payload", issues: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const result = await recordCall(parsed.data);
  if (!result.ok) {
    return NextResponse.json({ error: "Lead not found" }, { status: 404 });
  }
  return NextResponse.json(result.call, { status: 201 });
}
