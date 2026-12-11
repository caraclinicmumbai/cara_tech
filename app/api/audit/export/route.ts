// CSV export of the audit log (§compliance), with the same filters as the /audit screen.
// Gated to audit.view. Exporting the log is itself logged (audit.export) — who took a copy,
// how many rows, under which filters.
import { NextResponse } from "next/server";
import { requireApiCapability } from "@/lib/apiAuth";
import { writeAudit } from "@/lib/audit";
import { auditReport, auditCsv, parseAuditFilters } from "@/lib/auditReport";

/// Generous, but bounded: a year of a busy clinic's events fits; the whole history may not.
const MAX_ROWS = 50_000;

export async function GET(req: Request) {
  const { denied, userId, email } = await requireApiCapability("audit.view");
  if (denied) return denied;

  const url = new URL(req.url);
  const filters = parseAuditFilters((k) => url.searchParams.get(k) ?? undefined);
  const rows = await auditReport(filters, MAX_ROWS);

  await writeAudit({
    actorId: userId, actorEmail: email,
    action: "audit.export", entityType: "export", entityId: null,
    newValue: `${rows.length} audit rows`,
    meta: {
      count: rows.length,
      capped: rows.length === MAX_ROWS,
      filters: Object.fromEntries([...url.searchParams].filter(([, v]) => v)),
    },
  });

  const stamp = new Date().toISOString().slice(0, 10);
  return new NextResponse(auditCsv(rows), {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="cara-audit-${stamp}.csv"`,
      "Cache-Control": "private, no-store",
    },
  });
}
