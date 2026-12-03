// Invoice export for Accounts (§3.4 INV12): every invoice issued or cancelled in the range,
// with taxes and how it was paid. `billing.reports` only; every export is audited.
import { NextResponse } from "next/server";
import { currentUser } from "@/lib/authz";
import { can } from "@/lib/rbac";
import { ensurePermissions } from "@/lib/permissions";
import { writeAudit } from "@/lib/audit";
import { invoiceExportRows } from "@/lib/billing/reports";

const COLS = ["number", "issuedAt", "gstin", "patient", "status", "cancelledAt", "replaces", "taxable", "cgst", "sgst", "igst", "roundOff", "total", "paidPrepaid", "paidDirect", "paidCarried"] as const;

function cell(v: string): string {
  // Defuse spreadsheet formulas (a patient name starting with "=" must stay text).
  const safe = /^[=+\-@]/.test(v) ? `'${v}` : v;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export async function GET(req: Request) {
  const user = await currentUser();
  await ensurePermissions();
  if (!user || !can(user.role, "billing.reports")) return new NextResponse("Forbidden", { status: 403 });
  const url = new URL(req.url);
  const from = url.searchParams.get("from") ?? "";
  const to = url.searchParams.get("to") ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) return new NextResponse("Bad range", { status: 400 });
  const entityId = url.searchParams.get("entityId");
  const rows = await invoiceExportRows({ from, to, entityId });
  const csv = [COLS.join(","), ...rows.map((r) => COLS.map((c) => cell(String(r[c] ?? ""))).join(","))].join("\n");
  await writeAudit({ actorId: user.id, actorEmail: user.email, action: "billing.export", entityType: "export", newValue: `invoices ${from}..${to}`, meta: { rows: rows.length, entityId } });
  return new NextResponse(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="invoices-${from}-to-${to}.csv"`,
      "Cache-Control": "private, no-store",
    },
  });
}
