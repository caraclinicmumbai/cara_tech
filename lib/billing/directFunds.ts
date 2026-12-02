// How much of a confirmed bill payment ("direct" portion) is still unused (§3.4 PAY01,
// PAY06, PAY09, PAY10, PAY12). One answer, used by billing, refunds, reversals and the
// money page alike, so they can never disagree:
//
//   left = amount − applied to invoices − refunds in flight or done − reversed − moved to prepaid
//
// Money a cancelled invoice used stays counted as applied: it now sits in that
// correction's restricted hold, and is not free for anything else (INV11).
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

const D = Prisma.Decimal;
type Db = Prisma.TransactionClient | typeof prisma;

/// Refund statuses that hold or have used the money.
export const LIVE_REFUND_STATUSES = ["requested", "approved", "processing", "succeeded"];

export async function directLeft(portionIds: string[], db: Db = prisma): Promise<Map<string, Prisma.Decimal>> {
  const out = new Map<string, Prisma.Decimal>();
  if (portionIds.length === 0) return out;
  const [portions, applied, deductions, refunds] = await Promise.all([
    db.fundingPortion.findMany({ where: { id: { in: portionIds } }, select: { id: true, amount: true } }),
    db.invoiceFunding.groupBy({ by: ["portionId"], where: { portionId: { in: portionIds }, kind: "direct" }, _sum: { amount: true } }),
    db.portionDeduction.groupBy({ by: ["portionId"], where: { portionId: { in: portionIds } }, _sum: { amount: true } }),
    db.refundAllocation.groupBy({ by: ["portionId"], where: { portionId: { in: portionIds }, kind: "direct", refund: { status: { in: LIVE_REFUND_STATUSES } } }, _sum: { amount: true } }),
  ]);
  const sum = (rows: { portionId: string | null; _sum: { amount: Prisma.Decimal | null } }[], id: string) => rows.find((r) => r.portionId === id)?._sum.amount ?? new D(0);
  for (const p of portions) {
    out.set(p.id, p.amount.minus(sum(applied, p.id)).minus(sum(deductions, p.id)).minus(sum(refunds, p.id)));
  }
  return out;
}

/// Lock direct portions for update, in id order (same order rule as prepaid records).
export async function lockPortions(tx: Prisma.TransactionClient, ids: string[]): Promise<void> {
  const sorted = [...new Set(ids)].sort();
  if (sorted.length) await tx.$queryRaw`SELECT id FROM "FundingPortion" WHERE id IN (${Prisma.join(sorted)}) ORDER BY id FOR UPDATE`;
}
