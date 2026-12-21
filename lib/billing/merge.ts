// Reviewed merge of a duplicate patient who holds money (§3.4 ENO08, ENO11).
//
// The ordinary duplicate merge refuses a lead with payments: combining two balances on a
// phone match alone could hand one person's money to another. Accounts reviews the pair
// and ATTESTS they are the same person; only then does this move every billing record
// (payments, daily prepaid records, DOs, bills, invoices, packages, holds, refunds,
// transfers, exceptions) from the duplicate onto the original. Nothing is recomputed:
// ledger entries hang off the records, so balances travel intact. Issued invoices keep
// their snapshot (the name printed on them doesn't change). An alias row remembers the
// merged id so an old link or a legacy import naming it still finds the survivor.
//
// Refused when both patients have a daily prepaid record for the same entity, currency
// and date — that would need two records combined, which is a correction, not a merge.
import { prisma } from "@/lib/prisma";
import { writeAudit } from "@/lib/audit";
import { keyOfDateColumn } from "@/lib/scheduling/time";
import { BillingError } from "@/lib/billing/errors";
import type { Actor } from "@/lib/billing/ledger";

export async function reviewMoneyMerge(input: { duplicateId: string; reason: string; attested: boolean; actor: Actor }) {
  const reason = input.reason.trim();
  if (!input.attested) throw new BillingError("Confirm you have checked these are the same person");
  if (reason.length < 10) throw new BillingError("Say how you confirmed it is the same person (at least 10 characters)");

  const dup = await prisma.lead.findUnique({ where: { id: input.duplicateId }, select: { id: true, name: true, phone: true, uhid: true, duplicateOfId: true } });
  if (!dup) throw new BillingError("Lead not found");
  if (!dup.duplicateOfId) throw new BillingError("This lead isn't marked as a duplicate of another");
  const originalId = dup.duplicateOfId;

  const moved = await prisma.$transaction(async (tx) => {
    // Both patients' records locked so a payment landing mid-merge can't create a clash.
    await tx.$queryRaw`SELECT id FROM "Lead" WHERE id IN (${dup.id}, ${originalId}) ORDER BY id FOR UPDATE`;
    const [mine, theirs] = await Promise.all([
      tx.prepaidRecord.findMany({ where: { leadId: dup.id }, select: { entityId: true, currency: true, businessDate: true } }),
      tx.prepaidRecord.findMany({ where: { leadId: originalId }, select: { entityId: true, currency: true, businessDate: true } }),
    ]);
    const k = (r: { entityId: string; currency: string; businessDate: Date }) => `${r.entityId}|${r.currency}|${keyOfDateColumn(r.businessDate)}`;
    const taken = new Set(theirs.map(k));
    const clash = mine.find((r) => taken.has(k(r)));
    if (clash) throw new BillingError(`Both patients paid under the same entity on ${keyOfDateColumn(clash.businessDate)} — Accounts must correct one of those records first`);

    const where = { leadId: dup.id };
    const data = { leadId: originalId };
    const counts = {
      payments: (await tx.paymentSource.updateMany({ where, data })).count,
      prepaidRecords: (await tx.prepaidRecord.updateMany({ where, data })).count,
      deliveryOrders: (await tx.emiDeliveryOrder.updateMany({ where, data })).count,
      bills: (await tx.billingPreview.updateMany({ where, data })).count,
      invoices: (await tx.billingInvoice.updateMany({ where, data })).count,
      packages: (await tx.patientPackage.updateMany({ where, data })).count,
      holds: (await tx.billingHold.updateMany({ where, data })).count,
      refunds: (await tx.refundRequest.updateMany({ where, data })).count,
      transfers: (await tx.transferRequest.updateMany({ where, data })).count,
      exceptions: (await tx.accountsException.updateMany({ where, data })).count,
    };
    await tx.leadMergeAlias.upsert({
      where: { mergedLeadId: dup.id },
      create: { survivingLeadId: originalId, mergedLeadId: dup.id, mergedName: dup.name, mergedPhone: dup.phone, reason, moved: counts, reviewedById: input.actor.id ?? null },
      update: { survivingLeadId: originalId, reason, moved: counts, reviewedById: input.actor.id ?? null },
    });
    return counts;
  });

  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.merge.review", entityType: "lead", entityId: originalId, oldValue: dup.id, newValue: originalId, reason, meta: { ...moved, mergedUhid: dup.uhid } });
  return { originalId, moved };
}

/// Where a merged-away lead's money went, if anywhere.
export async function survivorOf(leadId: string): Promise<string | null> {
  const a = await prisma.leadMergeAlias.findUnique({ where: { mergedLeadId: leadId }, select: { survivingLeadId: true } });
  return a?.survivingLeadId ?? null;
}
