// Billing reports (§3.4 ENO10, "Report definitions"). Every figure is counted from its
// source records — never from quote labels or CRM stages — and each one says what it
// counts and by which date:
//
//   Collections        confirmed patient payments, by ORIGINAL payment date. Spending
//                      prepaid on a bill is not a collection; a bank match is not one either.
//   Invoices & GST     invoices issued in the range; cancellations shown separately, in the
//                      range they were approved; operational net sales excludes them once.
//   Prepaid liability  unused advances held right now (and what's reserved).
//   Delivered revenue  value of package sessions signed off in the range (net of GST);
//                      deferred = paid treatment not yet delivered, as of now.
//   Clearing           card / EMI amounts confirmed but not yet in the bank; deposits
//                      matched in the range, with fees.
//   Refunds, reversals and open Accounts exceptions.
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { dateColumn } from "@/lib/scheduling/time";
import { recordBalances } from "@/lib/billing/ledger";
import { unitBalances } from "@/lib/billing/packages";

const D = Prisma.Decimal;
type Dec = Prisma.Decimal;
const z = () => new D(0);
const f = (d: Dec) => d.toFixed(2);

/// IST day keys → [from 00:00 IST, to+1 00:00 IST) as instants, and as @db.Date bounds.
function bounds(from: string, to: string) {
  const startInstant = new Date(Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8, 10)) - 5.5 * 3_600_000);
  const endInstant = new Date(Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10)) - 5.5 * 3_600_000 + 86_400_000);
  return { startInstant, endInstant, fromDate: dateColumn(from), toDate: dateColumn(to) };
}

export type BillingReport = Awaited<ReturnType<typeof billingReport>>;

export async function billingReport(input: { from: string; to: string; entityId?: string | null }) {
  const { startInstant, endInstant, fromDate, toDate } = bounds(input.from, input.to);
  const ent = input.entityId ? { entityId: input.entityId } : {};

  // ── Collections, by original payment date ──
  const sources = await prisma.paymentSource.findMany({
    where: { ...ent, status: "confirmed", businessDate: { gte: fromDate, lte: toDate } },
    select: { mode: true, basis: true, amount: true, settlementStatus: true, businessDate: true, postedDate: true, branch: { select: { name: true } } },
  });
  const byMode = new Map<string, Dec>();
  const byBranch = new Map<string, Dec>();
  let inBank = z();
  let awaitingCard = z();
  let lenderReceivable = z();
  let latePosted = 0;
  for (const s of sources) {
    byMode.set(s.mode, (byMode.get(s.mode) ?? z()).plus(s.amount));
    byBranch.set(s.branch.name, (byBranch.get(s.branch.name) ?? z()).plus(s.amount));
    if (s.settlementStatus === "pending" && s.mode === "emi") lenderReceivable = lenderReceivable.plus(s.amount);
    else if (s.settlementStatus === "pending") awaitingCard = awaitingCard.plus(s.amount);
    else inBank = inBank.plus(s.amount);
    if (s.postedDate && s.postedDate.getTime() !== s.businessDate.getTime()) latePosted++;
  }
  const collected = sources.reduce((a, s) => a.plus(s.amount), z());

  // ── Invoices & GST ──
  const issued = await prisma.billingInvoice.findMany({
    where: { ...ent, issuedAt: { gte: startInstant, lt: endInstant } },
    select: { id: true, status: true, taxableValue: true, cgst: true, sgst: true, igst: true, grandTotal: true, quoteId: true, number: true },
  });
  const cancelledInRange = await prisma.billingInvoice.findMany({
    where: { ...ent, status: "cancelled", cancelledAt: { gte: startInstant, lt: endInstant } },
    select: { taxableValue: true, cgst: true, sgst: true, igst: true, grandTotal: true },
  });
  const sum = <K extends string>(rows: Record<K, Dec>[], k: K) => rows.reduce((a, r) => a.plus(r[k]), z());
  const lines = await prisma.billingInvoiceLine.findMany({
    where: { invoiceId: { in: issued.filter((i) => i.status !== "cancelled").map((i) => i.id) } },
    select: { gstRate: true, taxableValue: true, cgst: true, sgst: true, igst: true, gross: true },
  });
  const rates = new Map<string, { taxable: Dec; cgst: Dec; sgst: Dec; igst: Dec; gross: Dec }>();
  for (const l of lines) {
    const k = l.gstRate.toString();
    const g = rates.get(k) ?? { taxable: z(), cgst: z(), sgst: z(), igst: z(), gross: z() };
    g.taxable = g.taxable.plus(l.taxableValue);
    g.cgst = g.cgst.plus(l.cgst);
    g.sgst = g.sgst.plus(l.sgst);
    g.igst = g.igst.plus(l.igst);
    g.gross = g.gross.plus(l.gross);
    rates.set(k, g);
  }
  const issuedTotal = sum(issued, "grandTotal");
  const cancelledTotal = sum(cancelledInRange, "grandTotal");

  // ── Quoted vs final (only invoices billed from a quote) ──
  const quoted = await prisma.quote.findMany({ where: { id: { in: issued.map((i) => i.quoteId).filter((x): x is string => !!x) } }, select: { id: true, treatment: true, totalPayable: true } });
  const quoteRows = issued
    .filter((i) => i.quoteId)
    .map((i) => {
      const q = quoted.find((x) => x.id === i.quoteId);
      return { number: i.number, treatment: q?.treatment ?? "", quoted: q?.totalPayable ?? null, billed: f(i.grandTotal) };
    });

  // ── Prepaid liability, as of now ──
  const records = await prisma.prepaidRecord.findMany({ where: ent, select: { id: true } });
  const rb = await recordBalances(records.map((r) => r.id));
  let available = z();
  let held = z();
  for (const b of rb.values()) {
    available = available.plus(b.available);
    held = held.plus(b.held);
  }

  // ── Delivered treatment revenue (range) and deferred (now) ──
  const pkgFilter = input.entityId ? { package: { entityId: input.entityId } } : {};
  const delivered = await prisma.packageUnitEvent.findMany({
    where: { kind: { in: ["consume", "reverse"] }, createdAt: { gte: startInstant, lt: endInstant }, item: pkgFilter },
    select: { value: true, units: true, kind: true, item: { select: { name: true } } },
  });
  const deliveredByItem = new Map<string, { value: Dec; units: number }>();
  for (const e of delivered) {
    const g = deliveredByItem.get(e.item.name) ?? { value: z(), units: 0 };
    g.value = g.value.plus(e.value ?? 0);
    g.units += e.kind === "consume" ? e.units : -e.units;
    deliveredByItem.set(e.item.name, g);
  }
  const pitems = await prisma.patientPackageItem.findMany({ where: pkgFilter, select: { id: true, package: { select: { status: true } } } });
  const ub = await unitBalances(pitems.map((i) => i.id));
  let deferredActive = z();
  let deferredStopped = z();
  for (const i of pitems) {
    const d = new D(ub.get(i.id)!.deferred);
    if (i.package.status === "stopped") deferredStopped = deferredStopped.plus(d);
    else deferredActive = deferredActive.plus(d);
  }

  // ── Clearing, refunds, reversals, exceptions ──
  const [matches, refunds, reversals, openEx, pendingAll] = await Promise.all([
    prisma.settlementMatch.findMany({ where: { ...ent, bankDate: { gte: fromDate, lte: toDate } }, select: { gross: true, fee: true, net: true, unexplained: true } }),
    prisma.refundRequest.findMany({ where: { ...ent, status: "succeeded", executedAt: { gte: startInstant, lt: endInstant } }, select: { amount: true, method: true } }),
    prisma.paymentReversal.findMany({ where: { createdAt: { gte: startInstant, lt: endInstant }, ...(input.entityId ? { sourceId: { in: (await prisma.paymentSource.findMany({ where: ent, select: { id: true } })).map((x) => x.id) } } : {}) }, select: { amount: true, removed: true, uncovered: true } }),
    prisma.accountsException.groupBy({ by: ["kind"], where: { status: "open" }, _sum: { amount: true }, _count: true }),
    prisma.paymentSource.findMany({ where: { ...ent, status: "confirmed", settlementStatus: "pending" }, select: { amount: true, mode: true } }),
  ]);

  return {
    range: { from: input.from, to: input.to },
    collections: {
      total: f(collected),
      count: sources.length,
      inBank: f(inBank),
      cardAwaitingDeposit: f(awaitingCard),
      lenderReceivable: f(lenderReceivable),
      byMode: [...byMode.entries()].map(([mode, v]) => ({ mode, amount: f(v) })),
      byBranch: [...byBranch.entries()].map(([branch, v]) => ({ branch, amount: f(v) })),
      latePosted,
    },
    invoices: {
      issuedCount: issued.length,
      issuedTotal: f(issuedTotal),
      taxable: f(sum(issued, "taxableValue")),
      cgst: f(sum(issued, "cgst")),
      sgst: f(sum(issued, "sgst")),
      igst: f(sum(issued, "igst")),
      cancelledCount: cancelledInRange.length,
      cancelledTotal: f(cancelledTotal),
      netSales: f(issuedTotal.minus(cancelledTotal)),
      rates: [...rates.entries()].sort((a, b) => Number(a[0]) - Number(b[0])).map(([rate, g]) => ({ rate, taxable: f(g.taxable), cgst: f(g.cgst), sgst: f(g.sgst), igst: f(g.igst), gross: f(g.gross) })),
    },
    quoteVsFinal: quoteRows,
    prepaid: { available: f(available), held: f(held) },
    revenue: {
      delivered: f([...deliveredByItem.values()].reduce((a, g) => a.plus(g.value), z())),
      byItem: [...deliveredByItem.entries()].map(([item, g]) => ({ item, units: g.units, value: f(g.value) })),
      deferredActive: f(deferredActive),
      deferredStopped: f(deferredStopped),
    },
    clearing: {
      matchedGross: f(matches.reduce((a, m) => a.plus(m.gross), z())),
      matchedFees: f(matches.reduce((a, m) => a.plus(m.fee), z())),
      matchedNet: f(matches.reduce((a, m) => a.plus(m.net), z())),
      unexplained: f(matches.reduce((a, m) => a.plus(m.unexplained), z())),
      pendingCard: f(pendingAll.filter((p) => p.mode !== "emi").reduce((a, p) => a.plus(p.amount), z())),
      pendingLender: f(pendingAll.filter((p) => p.mode === "emi").reduce((a, p) => a.plus(p.amount), z())),
    },
    refunds: { total: f(refunds.reduce((a, r) => a.plus(r.amount), z())), count: refunds.length },
    reversals: { total: f(reversals.reduce((a, r) => a.plus(r.amount), z())), uncovered: f(reversals.reduce((a, r) => a.plus(r.uncovered), z())) },
    exceptions: openEx.map((e) => ({ kind: e.kind, count: e._count, amount: f(e._sum.amount ?? z()) })),
  };
}

/// Issued and cancelled invoices for the Accounts export (INV12), one row per invoice.
export async function invoiceExportRows(input: { from: string; to: string; entityId?: string | null }) {
  const { startInstant, endInstant } = bounds(input.from, input.to);
  const rows = await prisma.billingInvoice.findMany({
    where: { ...(input.entityId ? { entityId: input.entityId } : {}), OR: [{ issuedAt: { gte: startInstant, lt: endInstant } }, { cancelledAt: { gte: startInstant, lt: endInstant } }] },
    orderBy: { issuedAt: "asc" },
    include: { entity: { select: { gstin: true } }, lead: { select: { name: true } }, funding: true },
  });
  const replaced = await prisma.billingInvoice.findMany({ where: { id: { in: rows.map((r) => r.replacesInvoiceId).filter((x): x is string => !!x) } }, select: { id: true, number: true } });
  return rows.map((r) => ({
    number: r.number,
    issuedAt: r.issuedAt.toISOString(),
    gstin: r.entity.gstin,
    patient: r.lead.name,
    status: r.status,
    cancelledAt: r.cancelledAt?.toISOString() ?? "",
    replaces: replaced.find((x) => x.id === r.replacesInvoiceId)?.number ?? "",
    taxable: f(r.taxableValue),
    cgst: f(r.cgst),
    sgst: f(r.sgst),
    igst: f(r.igst),
    roundOff: f(r.roundOff),
    total: f(r.grandTotal),
    paidPrepaid: f(r.funding.filter((x) => x.kind === "prepaid").reduce((a, x) => a.plus(x.amount), z())),
    paidDirect: f(r.funding.filter((x) => x.kind === "direct").reduce((a, x) => a.plus(x.amount), z())),
    paidCarried: f(r.funding.filter((x) => x.kind === "replacement").reduce((a, x) => a.plus(x.amount), z())),
  }));
}
