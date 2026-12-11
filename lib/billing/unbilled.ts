// Money taken that isn't on an invoice yet, and which invoice a payment ended up on
// (§3.4 PAY06, INV06). An invoice exists only once a bill is made and paid, so a payment
// on its own has no invoice number — these answer "where's the invoice for that payment?"
// on the Payments and Invoices screens instead of leaving it to the patient's money page.
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { directLeft } from "@/lib/billing/directFunds";
import { recordBalances } from "@/lib/billing/ledger";

const D = Prisma.Decimal;

/// For each payment: the invoices its money paid for (oldest first).
export async function invoicesForPayments(sourceIds: string[]): Promise<Map<string, { id: string; number: string }[]>> {
  const out = new Map<string, { id: string; number: string }[]>();
  if (!sourceIds.length) return out;
  const apps = await prisma.invoiceFunding.findMany({
    where: { portion: { sourceId: { in: sourceIds } } },
    orderBy: { createdAt: "asc" },
    select: { portion: { select: { sourceId: true } }, invoice: { select: { id: true, number: true } } },
  });
  for (const a of apps) {
    const list = out.get(a.portion.sourceId) ?? [];
    if (!list.some((i) => i.id === a.invoice.id)) list.push(a.invoice);
    out.set(a.portion.sourceId, list);
  }
  return out;
}

export type UnbilledRow = { leadId: string; patientName: string; entityCode: string; forBill: string; advance: string; lastPaid: string };

/// Patients holding confirmed money not yet used on an invoice, per GSTIN: payments taken
/// for a bill that was never made, and prepaid advances still available. Newest first.
export async function unbilledMoney(limit = 100): Promise<UnbilledRow[]> {
  const [portions, records] = await Promise.all([
    prisma.fundingPortion.findMany({
      where: { purpose: "direct", source: { status: "confirmed" } },
      select: { id: true, source: { select: { leadId: true, recordedAt: true, entity: { select: { code: true } }, lead: { select: { name: true } } } } },
    }),
    prisma.prepaidRecord.findMany({
      select: { id: true, leadId: true, businessDate: true, entity: { select: { code: true } }, lead: { select: { name: true } } },
    }),
  ]);
  const [left, rb] = await Promise.all([directLeft(portions.map((p) => p.id)), recordBalances(records.map((r) => r.id))]);

  const rows = new Map<string, { leadId: string; patientName: string; entityCode: string; forBill: Prisma.Decimal; advance: Prisma.Decimal; lastPaid: Date }>();
  const row = (leadId: string, name: string, code: string, at: Date) => {
    const k = `${leadId}|${code}`;
    const r = rows.get(k) ?? { leadId, patientName: name, entityCode: code, forBill: new D(0), advance: new D(0), lastPaid: at };
    if (at > r.lastPaid) r.lastPaid = at;
    rows.set(k, r);
    return r;
  };
  for (const p of portions) {
    const l = left.get(p.id);
    if (l?.greaterThan(0)) {
      const x = row(p.source.leadId, p.source.lead.name, p.source.entity.code, p.source.recordedAt);
      x.forBill = x.forBill.plus(l);
    }
  }
  for (const r of records) {
    const a = rb.get(r.id)?.available;
    if (a?.greaterThan(0)) {
      const x = row(r.leadId, r.lead.name, r.entity.code, r.businessDate);
      x.advance = x.advance.plus(a);
    }
  }
  return [...rows.values()]
    .sort((a, b) => b.lastPaid.getTime() - a.lastPaid.getTime())
    .slice(0, limit)
    .map((r) => ({ ...r, forBill: r.forBill.toFixed(2), advance: r.advance.toFixed(2), lastPaid: r.lastPaid.toISOString() }));
}
