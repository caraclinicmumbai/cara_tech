// Matching bank deposits to confirmed payments (§3.4 PAY13, PAY16, D01, D07, T30).
//
// Confirmation and settlement are different events. A Successful POS or a verified EMI DO
// already covered the patient's bill; when the provider or lender later deposits the money,
// Accounts matches that deposit to the original payments here. That CLOSES a receivable —
// it is never another patient payment, never a new prepaid credit, never a reason to
// reissue a bill. A provider fee is the clinic's cost, not a patient debt: ₹10,000 paid by
// card, ₹9,800 deposited and a documented ₹200 fee closes the ₹10,000 exactly. Anything
// unexplained becomes an Accounts exception with an owner.
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { writeAudit } from "@/lib/audit";
import { istDateKey } from "@/lib/datetime";
import { dateColumn, keyOfDateColumn } from "@/lib/scheduling/time";
import { BillingError } from "@/lib/billing/errors";
import type { Actor } from "@/lib/billing/ledger";

const D = Prisma.Decimal;

function money(raw: string, what: string, allowZero = false): Prisma.Decimal {
  const s = String(raw ?? "").trim().replace(/,/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new BillingError(`${what} must be in rupees, up to 2 decimals`);
  const d = new D(s);
  if (!allowZero && !d.greaterThan(0)) throw new BillingError(`${what} must be more than zero`);
  return d;
}

export async function matchSettlement(input: {
  operationKey: string;
  entityId: string;
  sourceIds: string[];
  bankDate: string;
  bankReference: string;
  net: string;
  fee: string;
  note?: string | null;
  actor: Actor;
}): Promise<{ matchId: string; created: boolean; unexplained: string }> {
  const prior = await prisma.settlementMatch.findUnique({ where: { operationKey: input.operationKey } });
  if (prior) return { matchId: prior.id, created: false, unexplained: prior.unexplained.toFixed(2) };
  const ids = [...new Set(input.sourceIds)];
  if (ids.length === 0) throw new BillingError("Choose the payments this deposit settles");
  if (!input.bankReference?.trim()) throw new BillingError("Enter the bank statement reference");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.bankDate ?? "") || input.bankDate > istDateKey(new Date())) throw new BillingError("The bank date must be a real date, not in the future");
  const net = money(input.net, "Amount deposited");
  const fee = money(input.fee || "0", "Fee", true);
  const bankDate = dateColumn(input.bankDate);

  try {
    const result = await prisma.$transaction(async (tx) => {
      const sorted = [...ids].sort();
      await tx.$queryRaw`SELECT id FROM "PaymentSource" WHERE id IN (${Prisma.join(sorted)}) ORDER BY id FOR UPDATE`;
      const sources = await tx.paymentSource.findMany({ where: { id: { in: ids } } });
      if (sources.length !== ids.length) throw new BillingError("A selected payment no longer exists");
      for (const s of sources) {
        if (s.entityId !== input.entityId) throw new BillingError("All payments in one deposit must be under the same GSTIN");
        if (s.status !== "confirmed") throw new BillingError("Only confirmed payments can be settled");
        if (s.settlementStatus !== "pending") throw new BillingError(`${s.reference ?? "A payment"} is already settled — a deposit can't settle it twice`);
        if (s.businessDate > bankDate) throw new BillingError("The bank date can't be before the payment date");
      }
      const gross = sources.reduce((a, s) => a.plus(s.amount), new D(0));
      const unexplained = gross.minus(fee).minus(net);
      const m = await tx.settlementMatch.create({
        data: {
          entityId: input.entityId,
          bankDate,
          bankReference: input.bankReference.trim(),
          gross,
          fee,
          net,
          unexplained,
          note: input.note?.trim() || null,
          operationKey: input.operationKey,
          matchedById: input.actor.id ?? null,
          lines: { create: sources.map((s) => ({ sourceId: s.id, amount: s.amount })) },
        },
      });
      // Closes the receivable on the ORIGINAL payment; its date and amount don't change.
      await tx.paymentSource.updateMany({ where: { id: { in: ids } }, data: { settlementStatus: "settled", settledAt: bankDate } });
      if (!unexplained.isZero()) {
        await tx.accountsException.create({
          data: {
            kind: "settlement_difference",
            amount: unexplained.abs(),
            refType: "settlement",
            refId: m.id,
            summary: `Deposit ${input.bankReference.trim()} on ${input.bankDate}: payments ₹${gross.toFixed(2)}, fee ₹${fee.toFixed(2)}, deposited ₹${net.toFixed(2)} — ₹${unexplained.abs().toFixed(2)} ${unexplained.greaterThan(0) ? "short" : "over"} and unexplained. Not a patient debt; take it up with the provider.`,
          },
        });
      }
      return { matchId: m.id, unexplained: unexplained.toFixed(2) };
    });
    await writeAudit({
      actorId: input.actor.id,
      actorEmail: input.actor.email,
      action: "billing.settlement.match",
      entityType: "settlement",
      entityId: result.matchId,
      newValue: input.bankReference.trim(),
      meta: { sourceIds: ids, net: net.toFixed(2), fee: fee.toFixed(2), unexplained: result.unexplained },
    });
    return { ...result, created: true };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const again = await prisma.settlementMatch.findUnique({ where: { operationKey: input.operationKey } });
      if (again) return { matchId: again.id, created: false, unexplained: again.unexplained.toFixed(2) };
      throw new BillingError("One of those payments was settled a moment ago — refresh");
    }
    throw err;
  }
}

/// Confirmed payments still waiting for their money to reach the bank, oldest first.
/// "Overdue" when the expected date (POS: next day; EMI: 7 days by default) has passed.
export async function pendingSettlements(entityId?: string | null) {
  const rows = await prisma.paymentSource.findMany({
    where: { status: "confirmed", settlementStatus: "pending", ...(entityId ? { entityId } : {}) },
    orderBy: [{ businessDate: "asc" }, { recordedAt: "asc" }],
    include: { lead: { select: { id: true, name: true } }, entity: { select: { code: true } }, branch: { select: { name: true } } },
  });
  const today = istDateKey(new Date());
  return rows.map((s) => {
    const expected = s.expectedSettlementDate ? keyOfDateColumn(s.expectedSettlementDate) : istDateKey(new Date(s.businessDate.getTime() + (s.mode === "emi" ? 7 : 1) * 86_400_000));
    return {
      id: s.id,
      mode: s.mode,
      amount: s.amount.toFixed(2),
      reference: s.reference,
      businessDate: keyOfDateColumn(s.businessDate),
      expected,
      overdue: expected < today,
      patient: s.lead.name,
      leadId: s.lead.id,
      entityId: s.entityId,
      entityCode: s.entity.code,
      branch: s.branch.name,
    };
  });
}

export async function recentMatches(limit = 30) {
  const rows = await prisma.settlementMatch.findMany({ orderBy: { createdAt: "desc" }, take: limit, include: { lines: true } });
  return rows.map((m) => ({
    id: m.id,
    bankDate: keyOfDateColumn(m.bankDate),
    bankReference: m.bankReference,
    gross: m.gross.toFixed(2),
    fee: m.fee.toFixed(2),
    net: m.net.toFixed(2),
    unexplained: m.unexplained.toFixed(2),
    payments: m.lines.length,
  }));
}
