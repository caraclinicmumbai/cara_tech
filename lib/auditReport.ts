// The /audit screen and its CSV export (§compliance), with the lead each event is about.
//
// Events are filed against whatever changed — a lead, a quote, an appointment, a bill —
// so a bare entity id told the reader nothing. Here each row is resolved back to its
// lead (name, phone, stage, owner, branch) and its actor to a name, and the log can be
// searched by a patient's name or phone. The screen and the export share one query so
// the file is exactly what the filters show, only longer.
import { prisma } from "@/lib/prisma";
import { actionLabel, type AuditEntry } from "@/lib/audit";
import { getPipeline } from "@/lib/pipeline";
import { istDateTimeLocal } from "@/lib/datetime";
import type { Prisma } from "@prisma/client";

export type AuditReportFilters = {
  action?: string; // exact action, or a prefix ending in "." (e.g. "lead.")
  actor?: string; // email contains
  lead?: string; // lead id, or a patient's name / phone
  from?: Date;
  to?: Date;
};

/// The screen's GET params → filters (dates are IST calendar days, inclusive).
export function parseAuditFilters(get: (k: string) => string | undefined): AuditReportFilters {
  const day = (v: string | undefined, end: boolean) => {
    if (!v) return undefined;
    const d = new Date(`${v}T${end ? "23:59:59.999" : "00:00:00"}+05:30`);
    return isNaN(d.getTime()) ? undefined : d;
  };
  return {
    action: get("action") || undefined,
    actor: get("actor")?.trim() || undefined,
    lead: get("lead")?.trim() || undefined,
    from: day(get("from"), false),
    to: day(get("to"), true),
  };
}

export type AuditLeadContext = {
  id: string;
  name: string;
  phone: string;
  stage: string;
  owner: string | null;
  branch: string | null;
  source: string | null;
};

export type AuditReportRow = AuditEntry & {
  actorName: string | null;
  userAgent: string | null;
  lead: AuditLeadContext | null;
};

/// Entity types whose row carries a leadId — their events belong to that lead.
const LEAD_CHILDREN = {
  quote: (ids: string[]) => prisma.quote.findMany({ where: { id: { in: ids } }, select: { id: true, leadId: true } }),
  appointment: (ids: string[]) => prisma.appointment.findMany({ where: { id: { in: ids } }, select: { id: true, leadId: true } }),
  billing_invoice: (ids: string[]) => prisma.billingInvoice.findMany({ where: { id: { in: ids } }, select: { id: true, leadId: true } }),
  billing_preview: (ids: string[]) => prisma.billingPreview.findMany({ where: { id: { in: ids } }, select: { id: true, leadId: true } }),
} as const;
type ChildType = keyof typeof LEAD_CHILDREN;

/// Leads matching a name/phone search (or an exact id), and every record of theirs the
/// log files events under.
async function leadScope(term: string): Promise<Prisma.AuditLogWhereInput[]> {
  const digits = term.replace(/\D/g, "");
  const leads = await prisma.lead.findMany({
    where: {
      OR: [
        { id: term },
        { name: { contains: term, mode: "insensitive" } },
        ...(digits.length >= 4 ? [{ phone: { contains: digits.slice(-10) } }] : []),
      ],
    },
    select: { id: true },
    take: 500,
  });
  const leadIds = leads.map((l) => l.id);
  if (!leadIds.length) return [{ id: "__none__" }];
  const where = { leadId: { in: leadIds } };
  const [quotes, appts, invoices, bills] = await Promise.all([
    prisma.quote.findMany({ where, select: { id: true } }),
    prisma.appointment.findMany({ where, select: { id: true } }),
    prisma.billingInvoice.findMany({ where, select: { id: true } }),
    prisma.billingPreview.findMany({ where, select: { id: true } }),
  ]);
  const of = (entityType: string, rows: { id: string }[]) => (rows.length ? [{ entityType, entityId: { in: rows.map((r) => r.id) } }] : []);
  return [
    { entityType: "lead", entityId: { in: leadIds } },
    ...of("quote", quotes),
    ...of("appointment", appts),
    ...of("billing_invoice", invoices),
    ...of("billing_preview", bills),
  ];
}

async function whereFor(f: AuditReportFilters): Promise<Prisma.AuditLogWhereInput> {
  const where: Prisma.AuditLogWhereInput = {};
  if (f.action) where.action = f.action.endsWith(".") ? { startsWith: f.action } : f.action;
  if (f.actor) where.actorEmail = { contains: f.actor, mode: "insensitive" };
  if (f.from || f.to) where.at = { ...(f.from ? { gte: f.from } : {}), ...(f.to ? { lte: f.to } : {}) };
  if (f.lead?.trim()) where.OR = await leadScope(f.lead.trim());
  return where;
}

/// The filtered log, newest first, each row with its lead and actor resolved.
export async function auditReport(f: AuditReportFilters, take: number): Promise<AuditReportRow[]> {
  const rows = await prisma.auditLog.findMany({
    where: await whereFor(f),
    orderBy: { at: "desc" },
    take,
    select: {
      id: true, at: true, action: true, actorId: true, actorEmail: true, entityType: true, entityId: true,
      field: true, oldValue: true, newValue: true, reason: true, ip: true, meta: true,
    },
  });

  // entity → lead, for the record types that hang off a lead.
  const leadOf = new Map<string, string>();
  const byType = new Map<ChildType, string[]>();
  for (const r of rows) {
    if (!r.entityId) continue;
    if (r.entityType === "lead") leadOf.set(`lead:${r.entityId}`, r.entityId);
    else if (r.entityType in LEAD_CHILDREN) {
      const t = r.entityType as ChildType;
      byType.set(t, [...(byType.get(t) ?? []), r.entityId]);
    }
  }
  await Promise.all(
    [...byType].map(async ([t, ids]) => {
      for (const c of await LEAD_CHILDREN[t]([...new Set(ids)])) leadOf.set(`${t}:${c.id}`, c.leadId);
    }),
  );

  const [leads, actors, pipeline] = await Promise.all([
    prisma.lead.findMany({
      where: { id: { in: [...new Set(leadOf.values())] } },
      select: {
        id: true, name: true, phone: true, stage: true, source: true,
        assignedRep: { select: { name: true } },
        branch: { select: { name: true } },
      },
    }),
    prisma.user.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.actorId).filter((x): x is string => !!x))] } },
      select: { id: true, name: true },
    }),
    getPipeline(),
  ]);
  const leadById = new Map(leads.map((l) => [l.id, l]));
  const actorName = new Map(actors.map((a) => [a.id, a.name]));

  return rows.map((r) => {
    const meta = (r.meta as Record<string, unknown> | null) ?? null;
    const l = r.entityId ? leadById.get(leadOf.get(`${r.entityType}:${r.entityId}`) ?? "") : undefined;
    return {
      id: r.id,
      at: r.at.toISOString(),
      action: r.action,
      actorEmail: r.actorEmail,
      entityType: r.entityType,
      entityId: r.entityId,
      field: r.field,
      oldValue: r.oldValue,
      newValue: r.newValue,
      reason: r.reason,
      ip: r.ip,
      meta,
      actorName: r.actorId ? actorName.get(r.actorId) ?? null : null,
      userAgent: typeof meta?.userAgent === "string" ? meta.userAgent : null,
      lead: l
        ? {
            id: l.id,
            name: l.name,
            phone: l.phone,
            stage: pipeline.stageLabel(l.stage),
            owner: l.assignedRep?.name ?? null,
            branch: l.branch?.name ?? null,
            source: l.source,
          }
        : null,
    };
  });
}

function csvCell(v: unknown): string {
  const s = v == null ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/// The export file: one row per event, the same columns the screen shows plus the raw ids.
export function auditCsv(rows: AuditReportRow[]): string {
  const header = [
    "when_ist", "event", "action_code", "lead_name", "lead_phone", "lead_stage", "lead_owner", "lead_branch",
    "lead_source", "field", "old_value", "new_value", "reason", "by_name", "by_email", "ip", "device",
    "record_type", "record_id", "lead_id", "event_id",
  ];
  const body = rows.map((r) => [
    istDateTimeLocal(new Date(r.at)).replace("T", " "),
    actionLabel(r.action),
    r.action,
    r.lead?.name, r.lead?.phone, r.lead?.stage, r.lead?.owner, r.lead?.branch, r.lead?.source,
    r.field, r.oldValue, r.newValue, r.reason,
    r.actorName, r.actorEmail ?? "system", r.ip, r.userAgent,
    r.entityType, r.entityId, r.lead?.id, r.id,
  ]);
  return [header, ...body].map((row) => row.map(csvCell).join(",")).join("\r\n");
}
