// Ledger health (§3.4 NFR — "balances are derived, never stored, and always add up").
//
// Every balance in billing is computed from append-only rows, so a bug can't overwrite a
// number — but it could write a row that makes the arithmetic impossible. This re-derives
// everything and lists what doesn't add up. It changes nothing. Run it after an import,
// a deploy, or whenever a number looks wrong (`npm run check:ledger`); Accounts sees the
// same result on the review page.
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { portionBalances } from "@/lib/billing/ledger";
import { directLeft } from "@/lib/billing/directFunds";
import { unitBalances } from "@/lib/billing/packages";

const D = Prisma.Decimal;

export type Finding = { check: string; ref: string; detail: string };

/// Active holds older than this are reported as a warning — a booking or refund left
/// money reserved and nobody came back to it.
const STALE_HOLD_DAYS = 30;

export async function checkLedger(): Promise<{ problems: Finding[]; warnings: Finding[]; checked: Record<string, number> }> {
  const problems: Finding[] = [];
  const warnings: Finding[] = [];

  // 1. Prepaid portions: nothing negative — available, held, or used beyond what was paid.
  const advance = await prisma.fundingPortion.findMany({ where: { recordId: { not: null } }, select: { id: true, amount: true, sourceId: true } });
  const pb = await portionBalances(advance.map((p) => p.id));
  for (const p of advance) {
    const b = pb.get(p.id)!;
    if (b.available.isNegative()) problems.push({ check: "prepaid.available", ref: p.id, detail: `available ${b.available.toFixed(2)} is below zero` });
    if (b.held.isNegative()) problems.push({ check: "prepaid.held", ref: p.id, detail: `held ${b.held.toFixed(2)} is below zero (more released than reserved)` });
    if (!b.credited.equals(p.amount) && !b.credited.isZero()) problems.push({ check: "prepaid.credit", ref: p.id, detail: `credited ${b.credited.toFixed(2)} but the portion is ${p.amount.toFixed(2)}` });
  }

  // 2. Bill payments: never applied or refunded beyond what was paid.
  const direct = await prisma.fundingPortion.findMany({ where: { purpose: "direct" }, select: { id: true } });
  const left = await directLeft(direct.map((p) => p.id));
  for (const [id, v] of left) if (v.isNegative()) problems.push({ check: "direct.left", ref: id, detail: `unused ${v.toFixed(2)} is below zero` });

  // 3. Every invoice is paid exactly (INV07): its funding rows sum to its total.
  const invoices = await prisma.billingInvoice.findMany({ select: { id: true, number: true, grandTotal: true, funding: { select: { amount: true } } } });
  for (const inv of invoices) {
    const funded = inv.funding.reduce((s, f) => s.plus(f.amount), new D(0));
    if (!funded.equals(inv.grandTotal)) problems.push({ check: "invoice.funded", ref: inv.number, detail: `funded ${funded.toFixed(2)} ≠ total ${inv.grandTotal.toFixed(2)}` });
  }

  // 4. Money held for a replacement is never applied twice (C04).
  const held = await prisma.replacementFunding.findMany({ select: { id: true, amount: true } });
  if (held.length) {
    const applied = await prisma.invoiceFunding.groupBy({ by: ["replacementFundingId"], where: { replacementFundingId: { in: held.map((h) => h.id) } }, _sum: { amount: true } });
    for (const a of applied) {
      const h = held.find((x) => x.id === a.replacementFundingId)!;
      if (a._sum.amount && a._sum.amount.greaterThan(h.amount)) problems.push({ check: "replacement.applied", ref: h.id, detail: `applied ${a._sum.amount.toFixed(2)} of ${h.amount.toFixed(2)} held` });
    }
  }

  // 5. Package sessions: never more used than granted; deferred value never negative.
  const items = await prisma.patientPackageItem.findMany({ select: { id: true } });
  const ub = await unitBalances(items.map((i) => i.id));
  for (const [id, b] of ub) {
    if (b.available < 0) problems.push({ check: "package.units", ref: id, detail: `${b.available} sessions available (granted ${b.granted}, used ${b.consumed}, retired ${b.retired}, reserved ${b.reserved})` });
    if (new D(b.deferred).isNegative()) problems.push({ check: "package.value", ref: id, detail: `deferred value ${b.deferred} is below zero` });
  }

  // 6. Executed money transfers landed in full at the destination (PKG12).
  const transfers = await prisma.transferRequest.findMany({ where: { kind: "money", status: "executed" }, select: { id: true, amount: true } });
  if (transfers.length) {
    const landed = await prisma.ledgerEntry.groupBy({ by: ["refId"], where: { kind: "credit", refType: "transfer", refId: { in: transfers.map((t) => t.id) } }, _sum: { amount: true } });
    for (const t of transfers) {
      const got = landed.find((l) => l.refId === t.id)?._sum.amount ?? new D(0);
      if (t.amount && !got.equals(t.amount)) problems.push({ check: "transfer.landed", ref: t.id, detail: `credited ${got.toFixed(2)} of ${t.amount.toFixed(2)} at the destination` });
    }
  }

  // 7. Reservations nobody came back to (warning, not an error).
  const cutoff = new Date(Date.now() - STALE_HOLD_DAYS * 86_400_000);
  const stale = await prisma.billingHold.findMany({ where: { status: "active", createdAt: { lt: cutoff } }, select: { id: true, purpose: true, operationKey: true, createdAt: true } });
  for (const h of stale) warnings.push({ check: "hold.stale", ref: h.operationKey, detail: `${h.purpose} hold active since ${h.createdAt.toISOString().slice(0, 10)}` });

  return {
    problems,
    warnings,
    checked: { prepaidPortions: advance.length, billPayments: direct.length, invoices: invoices.length, packageItems: items.length, transfers: transfers.length },
  };
}
