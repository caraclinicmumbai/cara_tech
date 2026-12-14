// An issued invoice's PDF (§3.4 INV12). Staff with `billing.prepaid.view`. Rendered on
// demand from the frozen snapshot — a reprint is the original document, with the same
// number (INV06). Opening it is a record view, so it's audited.
import { NextResponse } from "next/server";
import { currentUser } from "@/lib/authz";
import { can } from "@/lib/rbac";
import { ensurePermissions } from "@/lib/permissions";
import { writeAudit } from "@/lib/audit";
import { loadInvoice } from "@/lib/billing/bills";
import { buildInvoicePdf } from "@/lib/billing/invoicePdf";
import { phoneFor } from "@/lib/phoneMask";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await currentUser();
  await ensurePermissions();
  if (!user || !can(user.role, "billing.prepaid.view")) return new NextResponse("Forbidden", { status: 403 });
  const { id } = await params;
  const inv = await loadInvoice(id);
  if (!inv) return new NextResponse("Not found", { status: 404 });
  // A staff reprint: masked without leads.viewPhone. The patient's copy is sent by
  // lib/billing/delivery.ts from the untouched snapshot.
  const snapshot = { ...inv.snapshot, recipient: { ...inv.snapshot.recipient, phone: phoneFor(user.role, inv.snapshot.recipient.phone) } };
  const pdf = await buildInvoicePdf(snapshot, { cancelled: inv.status === "cancelled" });
  await writeAudit({
    actorId: user.id,
    actorEmail: user.email,
    action: "record.view",
    entityType: "billing_invoice",
    entityId: inv.id,
    newValue: inv.number,
    ip: req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || null,
    userAgent: req.headers.get("user-agent"),
  });
  const name = inv.number.replace(/\//g, "-");
  return new NextResponse(new Uint8Array(pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="Invoice-${name}.pdf"`,
      "Cache-Control": "private, no-store",
    },
  });
}
