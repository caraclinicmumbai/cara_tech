// When money goes back the other way (§3.4 PAY09, PAY12, PAY15).
//
// REVERSAL — the bank or provider took a confirmed payment back (chargeback, a transfer
// recalled, a lender repudiating its DO). Whatever of it is still unused is removed: a
// `reverse` on the prepaid ledger, or a deduction on an unapplied bill payment. Whatever
// was already spent stays spent — the paid invoice and any delivered treatment stand, no
// session is restored and no second refund follows — and the shortfall becomes an
// Accounts exception (T32).
//
// RECLASSIFY — a bill payment that came in larger than the bill (PAY09): the unused part
// is moved, once and audited, into the patient's prepaid record for the payment's
// original date — never both applied to a bill and credited as prepaid.
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { writeAudit } from "@/lib/audit";
import { BillingError } from "@/lib/billing/errors";
import { getOrCreateRecord, lockRecords, portionBalances, type Actor } from "@/lib/billing/ledger";
import { directLeft, lockPortions } from "@/lib/billing/directFunds";

const D = Prisma.Decimal;

function money(raw: string): Prisma.Decimal {
  const s = String(raw).trim().replace(/,/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(s) || !new D(s).greaterThan(0)) throw new BillingError("Amount must be in rupees, more than zero");
  return new D(s);
}

export async function reversePayment(input: { sourceId: string; amount?: string | null; reason: string; actor: Actor }): Promise<{ removed: string; uncovered: string; exceptionId: string | null }> {
  const reason = input.reason?.trim();
  if (!reason) throw new BillingError("Say what happened (chargeback, transfer recalled, DO repudiated …)");
  const src = await prisma.paymentSource.findUnique({ where: { id: input.sourceId }, include: { portions: true } });
  if (!src) throw new BillingError("Payment not found");
  if (src.status !== "confirmed") throw new BillingError(src.status === "pending" ? "A pending payment is rejected, not reversed" : `This payment is ${src.status}`);
  const already = (await prisma.paymentReversal.aggregate({ where: { sourceId: src.id }, _sum: { amount: true } }))._sum.amount ?? new D(0);
  const amount = input.amount ? money(input.amount) : src.amount.minus(already);
  if (amount.greaterThan(src.amount.minus(already))) throw new BillingError(`Only ₹${src.amount.minus(already).toFixed(2)} of this payment hasn't been reversed already`);
  if (!amount.greaterThan(0)) throw new BillingError("This payment was already reversed in full");

  const result = await prisma.$transaction(async (tx) => {
    const advance = src.portions.filter((p) => p.purpose === "advance" && p.recordId);
    const direct = src.portions.filter((p) => p.purpose === "direct");
    await lockRecords(tx, advance.map((p) => p.recordId!));
    await lockPortions(tx, direct.map((p) => p.id));
    let left = amount;
    const pb = await portionBalances(advance.map((p) => p.id), tx);
    for (const p of advance) {
      if (left.isZero()) break;
      const take = D.min(left, D.max(pb.get(p.id)!.available, 0));
      if (take.lessThanOrEqualTo(0)) continue;
      await tx.ledgerEntry.create({ data: { recordId: p.recordId!, portionId: p.id, kind: "reverse", amount: take, refType: "reversal", reason, createdById: input.actor.id ?? null } });
      left = left.minus(take);
    }
    const dl = await directLeft(direct.map((p) => p.id), tx);
    for (const p of direct) {
      if (left.isZero()) break;
      const take = D.min(left, D.max(dl.get(p.id)!, 0));
      if (take.lessThanOrEqualTo(0)) continue;
      await tx.portionDeduction.create({ data: { portionId: p.id, kind: "reversal", amount: take, reason, createdById: input.actor.id ?? null } });
      left = left.minus(take);
    }
    const removed = amount.minus(left);
    let exceptionId: string | null = null;
    if (left.greaterThan(0)) {
      const ex = await tx.accountsException.create({
        data: {
          leadId: src.leadId,
          kind: "reversal_after_use",
          amount: left,
          refType: "payment",
          refId: src.id,
          summary: `₹${amount.toFixed(2)} of a ${src.mode} payment (${src.reference ?? "no reference"}) was reversed: ${reason}. ₹${left.toFixed(2)} had already been used — the invoice and any treatment stand; recover or write off in Accounts.`,
        },
      });
      exceptionId = ex.id;
    }
    await tx.paymentReversal.create({ data: { sourceId: src.id, amount, removed, uncovered: left, reason, exceptionId, createdById: input.actor.id ?? null } });
    return { removed: removed.toFixed(2), uncovered: left.toFixed(2), exceptionId };
  });
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.payment.reverse", entityType: "lead", entityId: src.leadId, reason, meta: { sourceId: src.id, amount: amount.toFixed(2), ...result } });
  return result;
}

/// Move an unused bill payment into prepaid (PAY09). The record is the payment's own
/// original date — grouping never uses the day this was done.
export async function reclassifyToPrepaid(input: { portionId: string; amount: string; reason: string; actor: Actor }): Promise<void> {
  const amount = money(input.amount);
  if (!input.reason?.trim()) throw new BillingError("Say why (e.g. paid more than the bill)");
  const po = await prisma.fundingPortion.findUnique({ where: { id: input.portionId }, include: { source: true } });
  if (!po || po.purpose !== "direct" || po.source.status !== "confirmed") throw new BillingError("Only a confirmed bill payment can be moved to prepaid");
  await prisma.$transaction(async (tx) => {
    await lockPortions(tx, [po.id]);
    const left = (await directLeft([po.id], tx)).get(po.id)!;
    if (left.lessThan(amount)) throw new BillingError(`Only ₹${left.toFixed(2)} of that payment is unused`);
    const recordId = await getOrCreateRecord(tx, { leadId: po.source.leadId, entityId: po.source.entityId, currency: po.source.currency, businessDate: po.source.businessDate });
    await lockRecords(tx, [recordId]);
    const adv = await tx.fundingPortion.create({ data: { sourceId: po.sourceId, purpose: "advance", amount, recordId } });
    await tx.portionDeduction.create({ data: { portionId: po.id, kind: "reclass", amount, reason: input.reason.trim(), refId: adv.id, createdById: input.actor.id ?? null } });
    await tx.ledgerEntry.create({ data: { recordId, portionId: adv.id, kind: "credit", amount, refType: "reclass", refId: po.id, reason: input.reason.trim(), createdById: input.actor.id ?? null } });
  });
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.payment.reclass", entityType: "lead", entityId: po.source.leadId, reason: input.reason.trim(), meta: { portionId: po.id, amount: amount.toFixed(2) } });
}

/// Accounts' list of things to settle (residuals, spent reversals).
export async function openExceptions() {
  const rows = await prisma.accountsException.findMany({ orderBy: [{ status: "asc" }, { createdAt: "asc" }], take: 200 });
  const leads = await prisma.lead.findMany({ where: { id: { in: rows.map((r) => r.leadId).filter((x): x is string => !!x) } }, select: { id: true, name: true } });
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    amount: r.amount?.toFixed(2) ?? null,
    summary: r.summary,
    status: r.status,
    resolution: r.resolution,
    leadId: r.leadId,
    patientName: leads.find((l) => l.id === r.leadId)?.name ?? null,
    assignedToId: r.assignedToId,
    createdAt: r.createdAt.toISOString(),
    resolvedAt: r.resolvedAt?.toISOString() ?? null,
  }));
}

/// Record how Accounts settled an exception. Records only — it moves no money, creates no
/// refund, credit or prepaid balance (RecordAccountsResolution).
export async function resolveException(input: { id: string; resolution: string; actor: Actor }): Promise<void> {
  if (!input.resolution?.trim()) throw new BillingError("Record how it was resolved (evidence, reference, approval)");
  const ex = await prisma.accountsException.findUnique({ where: { id: input.id } });
  if (!ex) throw new BillingError("Not found");
  const res = await prisma.accountsException.updateMany({ where: { id: ex.id, status: "open" }, data: { status: "resolved", resolution: input.resolution.trim(), resolvedById: input.actor.id ?? null, resolvedAt: new Date() } });
  if (res.count === 0) throw new BillingError("Already resolved");
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.exception.resolve", entityType: "lead", entityId: ex.leadId, reason: input.resolution.trim(), meta: { exceptionId: ex.id, kind: ex.kind } });
}

/// Money in the bank that nobody can attribute yet (PAY15). It goes on the list with its
/// reference — it is NOT credited to anyone. Once someone verifies the sender, they record
/// the patient's bank transfer with the same reference (Accounts verifies it as usual) and
/// resolve this item.
export async function recordUnidentifiedDeposit(input: { amount: string; bankDate: string; bankReference: string; note?: string | null; actor: Actor }): Promise<string> {
  const amount = money(input.amount);
  if (!input.bankReference?.trim()) throw new BillingError("Enter the bank statement reference");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.bankDate ?? "")) throw new BillingError("Enter the bank date");
  const ex = await prisma.accountsException.create({
    data: {
      kind: "unidentified_deposit",
      amount,
      refType: "bank",
      refId: input.bankReference.trim(),
      summary: `₹${amount.toFixed(2)} received ${input.bankDate}, reference ${input.bankReference.trim()} — sender not identified.${input.note?.trim() ? ` ${input.note.trim()}` : ""} Don't guess the patient: verify the sender, then record their bank transfer with this reference.`,
      assignedToId: input.actor.id ?? null,
    },
  });
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.exception.unidentified", entityType: "exception", entityId: ex.id, newValue: `${amount.toFixed(2)} ${input.bankReference.trim()}` });
  return ex.id;
}

/// Take ownership of an exception (PAY15 "responsible staff member").
export async function assignException(input: { id: string; actor: Actor }): Promise<void> {
  if (!input.actor.id) throw new BillingError("Sign in to take this");
  const res = await prisma.accountsException.updateMany({ where: { id: input.id, status: "open" }, data: { assignedToId: input.actor.id } });
  if (res.count === 0) throw new BillingError("That item is already resolved");
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.exception.assign", entityType: "exception", entityId: input.id });
}
