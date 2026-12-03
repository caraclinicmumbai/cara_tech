// Cash drawer close (§3.4 PAY14, T31, UC P03).
//
// One open shift per branch. What the drawer SHOULD hold is computed from the records:
//
//   expected = opening float + float added + cash payments confirmed at this branch
//              − cash refunds paid out here − safe drops − bank deposits − handovers
//
// Paying a bill from prepaid money moves no cash and isn't counted. Collections are
// counted once, whether they came in as an advance or a bill payment. At close the counted
// cash is compared and the variance recorded — never "fixed" by editing a payment — and
// someone other than the closer reviews it.
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { writeAudit } from "@/lib/audit";
import { BillingError } from "@/lib/billing/errors";
import type { Actor } from "@/lib/billing/ledger";

const D = Prisma.Decimal;
export const MOVEMENT_KINDS = ["safe_drop", "bank_deposit", "handover", "float_add"] as const;
export const MOVEMENT_LABELS: Record<string, string> = { safe_drop: "Moved to the safe", bank_deposit: "Deposited in the bank", handover: "Handed over", float_add: "Float added" };

function money(raw: string, what: string, allowZero = false): Prisma.Decimal {
  const s = String(raw ?? "").trim().replace(/,/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new BillingError(`${what} must be in rupees, up to 2 decimals`);
  const d = new D(s);
  if (!allowZero && !d.greaterThan(0)) throw new BillingError(`${what} must be more than zero`);
  return d;
}

export async function openShift(input: { branchId: string; openingFloat: string; actor: Actor }): Promise<string> {
  const float = money(input.openingFloat, "Opening float", true);
  const id = await prisma.$transaction(async (tx) => {
    // Serialise per branch so two people can't open two drawers at once.
    await tx.$queryRaw`SELECT id FROM "Branch" WHERE id = ${input.branchId} FOR UPDATE`;
    if (await tx.cashShift.findFirst({ where: { branchId: input.branchId, status: "open" } })) throw new BillingError("This branch already has an open cash shift — close it first");
    const s = await tx.cashShift.create({ data: { branchId: input.branchId, openingFloat: float, openedById: input.actor.id ?? null } });
    return s.id;
  });
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.cash.open", entityType: "branch", entityId: input.branchId, newValue: float.toFixed(2), meta: { shiftId: id } });
  return id;
}

export async function addMovement(input: { shiftId: string; kind: string; amount: string; note?: string | null; actor: Actor }): Promise<void> {
  if (!(MOVEMENT_KINDS as readonly string[]).includes(input.kind)) throw new BillingError("Choose what happened to the cash");
  const amount = money(input.amount, "Amount");
  const s = await prisma.cashShift.findUnique({ where: { id: input.shiftId } });
  if (!s || s.status !== "open") throw new BillingError("That cash shift isn't open");
  await prisma.cashMovement.create({ data: { shiftId: s.id, kind: input.kind, amount, note: input.note?.trim() || null, byId: input.actor.id ?? null } });
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.cash.movement", entityType: "branch", entityId: s.branchId, newValue: `${input.kind} ${amount.toFixed(2)}`, meta: { shiftId: s.id } });
}

export type ShiftFigures = {
  openingFloat: string;
  floatAdded: string;
  cashIn: string;
  cashRefunds: string;
  drops: string;
  deposits: string;
  handovers: string;
  expected: string;
  collections: number;
};

/// What the drawer should hold for a shift, from the records, up to `until`.
export async function shiftFigures(shiftId: string, until: Date = new Date()): Promise<ShiftFigures> {
  const s = await prisma.cashShift.findUniqueOrThrow({ where: { id: shiftId }, include: { movements: true } });
  const end = s.closedAt ?? until;
  const [cashIn, refunds] = await Promise.all([
    prisma.paymentSource.aggregate({
      where: { branchId: s.branchId, mode: "cash", status: "confirmed", confirmedAt: { gte: s.openedAt, lte: end } },
      _sum: { amount: true },
      _count: true,
    }),
    prisma.refundRequest.aggregate({ where: { branchId: s.branchId, method: "cash", status: "succeeded", executedAt: { gte: s.openedAt, lte: end } }, _sum: { amount: true } }),
  ]);
  const mv = (k: string) => s.movements.filter((m) => m.kind === k).reduce((a, m) => a.plus(m.amount), new D(0));
  const inSum = cashIn._sum.amount ?? new D(0);
  const out = refunds._sum.amount ?? new D(0);
  const expected = s.openingFloat.plus(mv("float_add")).plus(inSum).minus(out).minus(mv("safe_drop")).minus(mv("bank_deposit")).minus(mv("handover"));
  return {
    openingFloat: s.openingFloat.toFixed(2),
    floatAdded: mv("float_add").toFixed(2),
    cashIn: inSum.toFixed(2),
    cashRefunds: out.toFixed(2),
    drops: mv("safe_drop").toFixed(2),
    deposits: mv("bank_deposit").toFixed(2),
    handovers: mv("handover").toFixed(2),
    expected: expected.toFixed(2),
    collections: cashIn._count,
  };
}

/// Close with the counted cash. The variance is recorded as it is.
export async function closeShift(input: { shiftId: string; counted: string; note?: string | null; actor: Actor }): Promise<{ expected: string; variance: string }> {
  const counted = money(input.counted, "Counted cash", true);
  const closedAt = new Date();
  const f = await shiftFigures(input.shiftId, closedAt);
  const expected = new D(f.expected);
  const variance = counted.minus(expected);
  if (!variance.isZero() && !input.note?.trim()) throw new BillingError(`The drawer is ₹${variance.abs().toFixed(2)} ${variance.isNegative() ? "short" : "over"} — record a note for the review`);
  const res = await prisma.cashShift.updateMany({
    where: { id: input.shiftId, status: "open" },
    data: { status: "closed", closedAt, closedById: input.actor.id ?? null, expectedCash: expected, countedCash: counted, variance, closeNote: input.note?.trim() || null },
  });
  if (res.count === 0) throw new BillingError("That cash shift is already closed");
  const s = await prisma.cashShift.findUniqueOrThrow({ where: { id: input.shiftId } });
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.cash.close", entityType: "branch", entityId: s.branchId, newValue: `expected ${expected.toFixed(2)} counted ${counted.toFixed(2)}`, reason: input.note ?? null, meta: { shiftId: s.id, variance: variance.toFixed(2) } });
  return { expected: expected.toFixed(2), variance: variance.toFixed(2) };
}

/// A different person reviews a closed shift (and its variance).
export async function reviewShift(input: { shiftId: string; note: string; actor: Actor }): Promise<void> {
  if (!input.note?.trim()) throw new BillingError("Record the review");
  const s = await prisma.cashShift.findUnique({ where: { id: input.shiftId } });
  if (!s || s.status !== "closed") throw new BillingError("Only a closed shift can be reviewed");
  if (!input.actor.id || input.actor.id === s.closedById) throw new BillingError("You closed this shift — someone else must review it");
  await prisma.cashShift.update({ where: { id: s.id }, data: { status: "reviewed", reviewedById: input.actor.id, reviewedAt: new Date(), reviewNote: input.note.trim() } });
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.cash.review", entityType: "branch", entityId: s.branchId, reason: input.note.trim(), meta: { shiftId: s.id } });
}
