// The item upload file pre-filled from the quote catalogue (lib/billing/catalogueReadiness.ts):
// every quoted service not yet in the price list, with its name, category and price, for
// the clinic to complete with HSN/SAC, GST rate and price mode. `billing.master` only.
import { NextResponse } from "next/server";
import { currentUser } from "@/lib/authz";
import { can } from "@/lib/rbac";
import { ensurePermissions } from "@/lib/permissions";
import { writeAudit } from "@/lib/audit";
import { prefilledUploadCsv } from "@/lib/billing/catalogueReadiness";

export async function GET() {
  const user = await currentUser();
  await ensurePermissions();
  if (!user || !can(user.role, "billing.master")) return new NextResponse("Forbidden", { status: 403 });
  const { csv, rows } = await prefilledUploadCsv();
  await writeAudit({ actorId: user.id, actorEmail: user.email, action: "billing.export", entityType: "export", newValue: "quote catalogue upload file", meta: { rows } });
  return new NextResponse(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="price-list-from-quote-catalogue.csv"`,
      "Cache-Control": "private, no-store",
    },
  });
}
