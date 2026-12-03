// Refunds of unused money (§3.4 PAY10, PAY11, PC06, ENO09).
//
// Only two kinds of money can ever be refunded: an UNUSED advance on a daily prepaid
// record, and a confirmed bill payment that was NEVER applied to an invoice. Money that
// paid an issued invoice — including a cancelled invoice's restricted hold and residual —
// isn't in either pot, so it can't be selected at all (T33). There is no invoice refund.
//
//   request  — choose amounts per source; ONLY those amounts are reserved at once (a
//              prepaid hold, or a refund allocation on a bill payment)
//   decide   — approve or reject, never by the requester
//   execute  — mark processing (sent to the bank/provider), then succeeded or failed.
//              An unclear outcome stays processing and keeps the money reserved until
//              someone records the real result; repeating an outcome changes nothing.
//   success  — the prepaid hold leaves the ledger as `refund`; failure/rejection/
//              cancellation releases it.
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { writeAudit } from "@/lib/audit";
import { BillingError } from "@/lib/billing/errors";
import { recordBalances, placeHold, releaseHold, refundHold, type Actor } from "@/lib/billing/ledger";
import { directLeft, lockPortions } from "@/lib/billing/directFunds";

const D = Prisma.Decimal;

export const REFUND_METHODS = ["cash", "bank_transfer", "upi", "card_reversal"] as const;
export const REFUND_METHOD_LABELS: Record<string, string> = { cash: "Cash", bank_transfer: "Bank transfer", upi: "UPI", card_reversal: "Card reversal" };

export type RefundChoice = { kind: "prepaid" | "direct"; recordId?: string | null; portionId?: string | null; amount: string };

function money(raw: string): Prisma.Decimal {
  const s = String(raw).trim().replace(/,/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(s) || !new D(s).greaterThan(0)) throw new BillingError("Amounts are in rupees, more than zero, up to 2 decimals");
  return new D(s);
}

export async function requestRefund(input: {
  operationKey: string;
  leadId: string;
  entityId: string;
  choices: RefundChoice[];
  method: string;
  beneficiaryName: string;
  beneficiaryDetail?: string | null;
  reason: string;
  /// Cash refunds: the branch whose drawer pays it out (cash close).
  branchId?: string | null;
  actor: Actor;
}): Promise<{ refundId: string; created: boolean }> {
  const prior = await prisma.refundRequest.findUnique({ where: { operationKey: input.operationKey }, select: { id: true } });
  if (prior) return { refundId: prior.id, created: false };
  if (!(REFUND_METHODS as readonly string[]).includes(input.method)) throw new BillingError("Choose how the money goes back");
  if (!input.beneficiaryName?.trim()) throw new BillingError("Who receives the refund?");
  if (input.method !== "cash" && !input.beneficiaryDetail?.trim()) throw new BillingError("Enter the account / UPI / card the refund goes to");
  if (!input.reason?.trim()) throw new BillingError("Say why the money is being refunded");
  if (input.method === "cash" && !input.branchId) throw new BillingError("Say which branch's cash drawer pays this refund");
  const choices = input.choices.map((c) => ({ ...c, amount: money(c.amount) }));
  if (choices.length === 0) throw new BillingError("Choose which unused money to refund");

  // Prepaid part: an ordinary ledger hold, keyed to this refund (only this amount).
  const prepaid = choices.filter((c) => c.kind === "prepaid");
  const holdKey = prepaid.length ? `refund:${input.operationKey}` : null;
  if (holdKey) {
    await placeHold({
      operationKey: holdKey,
      leadId: input.leadId,
      entityId: input.entityId,
      purpose: "refund",
      refType: "refund",
      selections: prepaid.map((c) => ({ recordId: c.recordId!, amount: c.amount.toFixed(2) })),
      actor: input.actor,
    });
  }
  try {
    const id = await prisma.$transaction(async (tx) => {
      const direct = choices.filter((c) => c.kind === "direct");
      await lockPortions(tx, direct.map((c) => c.portionId!));
      const left = await directLeft(direct.map((c) => c.portionId!), tx);
      for (const c of direct) {
        const po = await tx.fundingPortion.findUnique({ where: { id: c.portionId! }, include: { source: true } });
        if (!po || po.purpose !== "direct" || po.source.leadId !== input.leadId || po.source.entityId !== input.entityId || po.source.status !== "confirmed") {
          throw new BillingError("That payment isn't an unused bill payment of this patient under this GSTIN");
        }
        const l = left.get(po.id)!;
        if (l.lessThan(c.amount)) throw new BillingError(`Only ₹${l.toFixed(2)} of that payment is unused — money used on an invoice can't be refunded`);
        left.set(po.id, l.minus(c.amount));
      }
      const total = choices.reduce((s, c) => s.plus(c.amount), new D(0));
      const r = await tx.refundRequest.create({
        data: {
          leadId: input.leadId,
          entityId: input.entityId,
          amount: total,
          method: input.method,
          beneficiaryName: input.beneficiaryName.trim(),
          beneficiaryDetail: input.beneficiaryDetail?.trim() || null,
          reason: input.reason.trim(),
          holdOperationKey: holdKey,
          operationKey: input.operationKey,
          branchId: input.method === "cash" ? input.branchId : null,
          requestedById: input.actor.id ?? null,
          allocations: { create: choices.map((c) => ({ kind: c.kind, recordId: c.recordId ?? null, portionId: c.portionId ?? null, amount: c.amount })) },
        },
      });
      return r.id;
    });
    await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.refund.request", entityType: "lead", entityId: input.leadId, reason: input.reason.trim(), meta: { refundId: id } });
    return { refundId: id, created: true };
  } catch (err) {
    // Nothing was recorded: give the prepaid reservation back.
    if (holdKey) await releaseHold(holdKey, "refund request not recorded", input.actor).catch(() => undefined);
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const again = await prisma.refundRequest.findUnique({ where: { operationKey: input.operationKey }, select: { id: true } });
      if (again) return { refundId: again.id, created: false };
    }
    throw err;
  }
}

async function load(refundId: string) {
  const r = await prisma.refundRequest.findUnique({ where: { id: refundId } });
  if (!r) throw new BillingError("Refund not found");
  return r;
}

async function moveStatus(refundId: string, from: string[], data: Prisma.RefundRequestUpdateManyMutationInput): Promise<boolean> {
  const res = await prisma.refundRequest.updateMany({ where: { id: refundId, status: { in: from } }, data });
  return res.count > 0;
}

/// Approve or reject — never your own request (PAY10).
export async function decideRefund(input: { refundId: string; approve: boolean; note: string; actor: Actor }): Promise<void> {
  if (!input.note?.trim()) throw new BillingError("Record the reason for the decision");
  const r = await load(input.refundId);
  if (!input.actor.id || input.actor.id === r.requestedById) throw new BillingError("You requested this refund — someone else must decide it");
  const ok = await moveStatus(r.id, ["requested"], { status: input.approve ? "approved" : "rejected", decidedById: input.actor.id, decidedAt: new Date(), decisionNote: input.note.trim() });
  if (!ok) throw new BillingError(`This refund is already ${r.status}`);
  if (!input.approve && r.holdOperationKey) await releaseHold(r.holdOperationKey, "refund rejected", input.actor);
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: input.approve ? "billing.refund.approve" : "billing.refund.reject", entityType: "lead", entityId: r.leadId, reason: input.note.trim(), meta: { refundId: r.id, amount: r.amount.toFixed(2) } });
}

/// Record what happened to an approved refund (PAY11).
///   processing — sent; outcome not known yet (money stays reserved)
///   succeeded  — paid out: the prepaid hold leaves the ledger as `refund`, once
///   failed     — not paid: the reservation is released, the money is available again
/// Repeating the outcome already recorded is a no-op; contradicting it is refused.
export async function recordRefundOutcome(input: { refundId: string; outcome: "processing" | "succeeded" | "failed"; providerRef?: string | null; note?: string | null; actor: Actor }): Promise<{ changed: boolean }> {
  const r = await load(input.refundId);
  if (r.status === input.outcome) return { changed: false };
  const from = input.outcome === "processing" ? ["approved"] : ["approved", "processing"];
  if (!from.includes(r.status)) throw new BillingError(`This refund is ${r.status} — it can't become ${input.outcome}`);
  if (input.outcome === "succeeded" && r.method !== "cash" && !(input.providerRef?.trim() || r.providerRef)) throw new BillingError("Enter the bank / UPI / provider reference of the refund");
  const ok = await moveStatus(r.id, from, {
    status: input.outcome,
    executedById: input.actor.id ?? null,
    executedAt: new Date(),
    providerRef: input.providerRef?.trim() || r.providerRef,
    outcomeNote: input.note?.trim() || r.outcomeNote,
  });
  if (!ok) return { changed: false };
  if (r.holdOperationKey) {
    if (input.outcome === "succeeded") await refundHold(r.holdOperationKey, { refType: "refund", refId: r.id }, input.actor);
    if (input.outcome === "failed") await releaseHold(r.holdOperationKey, "refund failed", input.actor);
  }
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: `billing.refund.${input.outcome}`, entityType: "lead", entityId: r.leadId, newValue: input.providerRef ?? null, reason: input.note ?? null, meta: { refundId: r.id, amount: r.amount.toFixed(2) } });
  return { changed: true };
}

/// Withdraw a refund request before it's sent. Releases the reservation.
export async function cancelRefund(input: { refundId: string; note: string; actor: Actor }): Promise<void> {
  const r = await load(input.refundId);
  const ok = await moveStatus(r.id, ["requested", "approved"], { status: "cancelled", outcomeNote: input.note?.trim() || null });
  if (!ok) throw new BillingError(`A ${r.status} refund can't be withdrawn`);
  if (r.holdOperationKey) await releaseHold(r.holdOperationKey, "refund withdrawn", input.actor);
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.refund.cancel", entityType: "lead", entityId: r.leadId, reason: input.note ?? null, meta: { refundId: r.id } });
}

/// What could be refunded for a patient under an entity right now.
export async function refundableFor(leadId: string, entityId: string) {
  const records = await prisma.prepaidRecord.findMany({ where: { leadId, entityId }, orderBy: { businessDate: "asc" } });
  const rb = await recordBalances(records.map((r) => r.id));
  const portions = await prisma.fundingPortion.findMany({ where: { purpose: "direct", source: { leadId, entityId, status: "confirmed" } }, include: { source: true } });
  const left = await directLeft(portions.map((p) => p.id));
  return {
    prepaid: records.map((r) => ({ recordId: r.id, date: r.businessDate.toISOString().slice(0, 10), available: rb.get(r.id)!.available.toFixed(2) })).filter((x) => Number(x.available) > 0),
    direct: portions.map((p) => ({ portionId: p.id, label: `${p.source.mode} ${p.source.businessDate.toISOString().slice(0, 10)}${p.source.reference ? ` · ${p.source.reference}` : ""}`, available: left.get(p.id)!.toFixed(2) })).filter((x) => Number(x.available) > 0),
  };
}

export async function refundsForLead(leadId: string) {
  const rows = await prisma.refundRequest.findMany({ where: { leadId }, orderBy: { requestedAt: "desc" }, include: { allocations: true } });
  const users = await prisma.user.findMany({ where: { id: { in: rows.flatMap((r) => [r.requestedById, r.decidedById, r.executedById]).filter((x): x is string => !!x) } }, select: { id: true, name: true, email: true } });
  const who = (id: string | null) => (id ? (users.find((u) => u.id === id)?.name ?? users.find((u) => u.id === id)?.email ?? "staff") : null);
  return rows.map((r) => ({
    id: r.id,
    amount: r.amount.toFixed(2),
    method: r.method,
    beneficiaryName: r.beneficiaryName,
    beneficiaryDetail: r.beneficiaryDetail,
    reason: r.reason,
    status: r.status,
    requestedBy: who(r.requestedById),
    requestedById: r.requestedById,
    requestedAt: r.requestedAt.toISOString(),
    decidedBy: who(r.decidedById),
    decisionNote: r.decisionNote,
    providerRef: r.providerRef,
    outcomeNote: r.outcomeNote,
  }));
}

