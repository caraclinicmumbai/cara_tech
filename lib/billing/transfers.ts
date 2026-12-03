// Using a patient's money or sessions under a DIFFERENT GSTIN (§3.4 PKG12, D06).
//
// The same CARA name does not mean the same GSTIN: Mumbai's prepaid money and package
// sessions can't be used in Karnataka just because the patient and the brand are the same.
// Everywhere else in billing that use is simply refused ("Transfer approval required").
// This is the approved route:
//
//   request  — what (exact money from chosen records, or N sessions of one package item),
//              from which entity to which, why. Money is RESERVED at once so it can't be
//              spent while the request is reviewed; the request itself moves nothing.
//   approve  — a SOURCE approval and a DESTINATION approval, by two different people,
//              neither the requester; plus the recorded arrangement (supplier, contract,
//              tax and settlement) before anything can be used.
//   execute  — Accounts moves exactly the approved amount / units, once, in one
//              transaction: out of the source, into the destination, traced to the
//              original payment or purchase. No new collection is counted, no balance is
//              duplicated, and the inter-entity balance becomes an Accounts item to settle
//              under the arrangement (automatic settlement is P1).
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { writeAudit } from "@/lib/audit";
import { BillingError } from "@/lib/billing/errors";
import { placeHold, releaseHold, closeHoldInTx, getOrCreateRecord, lockRecords, type Actor } from "@/lib/billing/ledger";
import { unitBalances } from "@/lib/billing/packages";

const D = Prisma.Decimal;

export type TransferSelection = { recordId: string; amount: string };

export async function requestTransfer(input: {
  operationKey: string;
  leadId: string;
  kind: "money" | "sessions";
  fromEntityId: string;
  toEntityId: string;
  selections?: TransferSelection[];
  packageItemId?: string | null;
  units?: number | null;
  reason: string;
  evidence?: string | null;
  actor: Actor;
}): Promise<{ id: string; created: boolean }> {
  const prior = await prisma.transferRequest.findUnique({ where: { operationKey: input.operationKey }, select: { id: true } });
  if (prior) return { id: prior.id, created: false };
  if (!input.reason?.trim()) throw new BillingError("Say why the patient's money or sessions are needed at the other GSTIN");
  if (input.fromEntityId === input.toEntityId) throw new BillingError("That's the same GSTIN — no transfer is needed");
  const [from, to] = await Promise.all([
    prisma.billingEntity.findUnique({ where: { id: input.fromEntityId } }),
    prisma.billingEntity.findUnique({ where: { id: input.toEntityId } }),
  ]);
  if (!from || !to || !to.active) throw new BillingError("Choose two valid billing entities");

  let amount: Prisma.Decimal | null = null;
  let holdKey: string | null = null;
  if (input.kind === "money") {
    const sel = (input.selections ?? []).filter((s) => Number(s.amount) > 0);
    if (!sel.length) throw new BillingError("Choose the prepaid amounts to transfer");
    amount = sel.reduce((a, s) => a.plus(new D(String(s.amount).replace(/,/g, ""))), new D(0));
    holdKey = `transfer:${input.operationKey}`;
    // Reserve now — the request moves nothing, but the money mustn't be spent meanwhile.
    await placeHold({ operationKey: holdKey, leadId: input.leadId, entityId: from.id, purpose: "transfer", refType: "transfer", selections: sel, actor: input.actor });
  } else {
    const units = Number(input.units);
    if (!Number.isInteger(units) || units < 1) throw new BillingError("Choose how many sessions");
    const it = input.packageItemId ? await prisma.patientPackageItem.findUnique({ where: { id: input.packageItemId }, include: { package: true } }) : null;
    if (!it || it.package.leadId !== input.leadId) throw new BillingError("Choose one of this patient's package items");
    if (it.package.entityId !== from.id) throw new BillingError("That package was bought under a different GSTIN");
    const b = (await unitBalances([it.id])).get(it.id)!;
    if (b.available < units) throw new BillingError(`Only ${b.available} session(s) are free to transfer`);
  }
  try {
    const t = await prisma.transferRequest.create({
      data: {
        leadId: input.leadId,
        kind: input.kind,
        fromEntityId: from.id,
        toEntityId: to.id,
        amount,
        selections: input.kind === "money" ? (input.selections as unknown as Prisma.InputJsonValue) : undefined,
        packageItemId: input.kind === "sessions" ? input.packageItemId : null,
        units: input.kind === "sessions" ? Number(input.units) : null,
        reason: input.reason.trim(),
        evidence: input.evidence?.trim() || null,
        holdOperationKey: holdKey,
        requestedById: input.actor.id ?? null,
        operationKey: input.operationKey,
      },
    });
    await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.transfer.request", entityType: "lead", entityId: input.leadId, reason: input.reason.trim(), meta: { transferId: t.id, from: from.code, to: to.code, kind: input.kind, amount: amount?.toFixed(2) ?? null, units: input.units ?? null } });
    return { id: t.id, created: true };
  } catch (err) {
    if (holdKey) await releaseHold(holdKey, "transfer request not recorded", input.actor).catch(() => undefined);
    throw err;
  }
}

/// One side's approval. The source and destination approvers must be two different
/// people and neither may be the requester. The arrangement reference may come with
/// either approval; the request is APPROVED only with both sides and the arrangement.
export async function approveTransfer(input: { id: string; side: "source" | "destination"; arrangementRef?: string | null; note?: string | null; actor: Actor }): Promise<{ status: string }> {
  const t = await prisma.transferRequest.findUnique({ where: { id: input.id } });
  if (!t) throw new BillingError("Transfer request not found");
  if (t.status !== "requested") throw new BillingError(`This request is ${t.status}`);
  if (!input.actor.id || input.actor.id === t.requestedById) throw new BillingError("You raised this request — someone else must approve it");
  const other = input.side === "source" ? t.destApprovedById : t.sourceApprovedById;
  if (other && other === input.actor.id) throw new BillingError("The source and destination approvals must come from two different people");
  if ((input.side === "source" ? t.sourceApprovedById : t.destApprovedById)) throw new BillingError(`The ${input.side} side has already approved`);
  const arrangementRef = input.arrangementRef?.trim() || t.arrangementRef;
  const data: Prisma.TransferRequestUpdateInput =
    input.side === "source"
      ? { sourceApprovedById: input.actor.id, sourceApprovedAt: new Date() }
      : { destApprovedById: input.actor.id, destApprovedAt: new Date() };
  data.arrangementRef = arrangementRef ?? null;
  if (input.note?.trim()) data.decisionNote = input.note.trim();
  const both = input.side === "source" ? !!t.destApprovedById : !!t.sourceApprovedById;
  // The second approval completes the request, so it can't go in without the arrangement.
  if (both && !arrangementRef) throw new BillingError("Record the arrangement reference (supplier, contract, tax and settlement) with this approval");
  if (both) data.status = "approved";
  const res = await prisma.transferRequest.updateMany({
    where: { id: t.id, status: "requested", ...(input.side === "source" ? { sourceApprovedById: null } : { destApprovedById: null }) },
    data: data as Prisma.TransferRequestUpdateManyMutationInput,
  });
  if (res.count === 0) throw new BillingError("Someone else just approved this side — refresh");
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: `billing.transfer.approve.${input.side}`, entityType: "lead", entityId: t.leadId, reason: input.note ?? null, meta: { transferId: t.id, arrangementRef } });
  const now = await prisma.transferRequest.findUniqueOrThrow({ where: { id: t.id }, select: { status: true } });
  return { status: now.status };
}

export async function rejectTransfer(input: { id: string; note: string; actor: Actor }): Promise<void> {
  if (!input.note?.trim()) throw new BillingError("Say why it's rejected");
  const t = await prisma.transferRequest.findUnique({ where: { id: input.id } });
  if (!t) throw new BillingError("Transfer request not found");
  const res = await prisma.transferRequest.updateMany({ where: { id: t.id, status: { in: ["requested", "approved"] } }, data: { status: "rejected", decisionNote: input.note.trim() } });
  if (res.count === 0) throw new BillingError(`This request is ${t.status}`);
  if (t.holdOperationKey) await releaseHold(t.holdOperationKey, "transfer rejected", input.actor);
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.transfer.reject", entityType: "lead", entityId: t.leadId, reason: input.note.trim(), meta: { transferId: t.id } });
}

/// Move exactly what was approved, once (Accounts).
export async function executeTransfer(input: { id: string; actor: Actor }): Promise<{ changed: boolean }> {
  const t0 = await prisma.transferRequest.findUnique({ where: { id: input.id } });
  if (!t0) throw new BillingError("Transfer request not found");
  if (t0.status === "executed") return { changed: false };
  if (t0.status !== "approved") throw new BillingError("Both sides must approve, with the arrangement recorded, before anything moves");
  const [from, to] = await Promise.all([
    prisma.billingEntity.findUniqueOrThrow({ where: { id: t0.fromEntityId } }),
    prisma.billingEntity.findUniqueOrThrow({ where: { id: t0.toEntityId } }),
  ]);
  const changed = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "TransferRequest" WHERE id = ${t0.id} FOR UPDATE`;
    const t = await tx.transferRequest.findUniqueOrThrow({ where: { id: t0.id } });
    if (t.status === "executed") return false;
    if (t.status !== "approved") throw new BillingError("This request isn't approved");
    let summary: string;
    if (t.kind === "money") {
      // Out of the source: the reservation is used, once …
      const parts = await closeHoldInTx(tx, t.holdOperationKey!, "redeem", { refType: "transfer", refId: t.id }, input.actor);
      if (!parts.length) throw new BillingError("The reserved money was already used");
      // … into the destination: a new advance portion of the SAME original payment, on a
      // record dated with that payment's own date. Still one payment; no new collection.
      for (const part of parts) {
        const portion = await tx.fundingPortion.findUniqueOrThrow({ where: { id: part.portionId }, include: { source: true } });
        const recordId = await getOrCreateRecord(tx, { leadId: t.leadId, entityId: to.id, currency: portion.source.currency, businessDate: portion.source.businessDate });
        await lockRecords(tx, [recordId]);
        const dest = await tx.fundingPortion.create({ data: { sourceId: portion.sourceId, purpose: "advance", amount: part.amount, recordId } });
        await tx.ledgerEntry.create({ data: { recordId, portionId: dest.id, kind: "credit", amount: part.amount, refType: "transfer", refId: t.id, reason: `Approved transfer from ${from.code}`, createdById: input.actor.id ?? null } });
      }
      summary = `₹${t.amount!.toFixed(2)} of ${from.code}'s prepaid money was moved to ${to.code} for this patient`;
    } else {
      await tx.$queryRaw`SELECT id FROM "PatientPackageItem" WHERE id = ${t.packageItemId!} FOR UPDATE`;
      const it = await tx.patientPackageItem.findUniqueOrThrow({ where: { id: t.packageItemId! }, include: { package: true } });
      const b = (await unitBalances([it.id], tx)).get(it.id)!;
      const units = t.units!;
      if (b.available < units) throw new BillingError(`Only ${b.available} session(s) are free now — they may have been used since the request`);
      // The value travels with the sessions, so deferred treatment isn't counted twice.
      const value = new D(b.deferred).times(units).div(b.available).toDecimalPlaces(2, D.ROUND_HALF_UP);
      await tx.packageUnitEvent.create({ data: { itemId: it.id, kind: "retire", units, reason: `Transferred to ${to.code}`, sourceKey: `transfer:${t.id}`, createdById: input.actor.id ?? null } });
      await tx.patientPackageItem.update({ where: { id: it.id }, data: { totalValue: it.totalValue.minus(value) } });
      await tx.patientPackage.create({
        data: {
          leadId: t.leadId,
          invoiceId: it.package.invoiceId,
          packageGroup: `transfer:${t.id}`,
          packageVersionId: it.package.packageVersionId,
          name: `${it.package.name} (from ${from.code})`,
          entityId: to.id,
          sellingBranchId: it.package.sellingBranchId,
          validFrom: it.package.validFrom,
          validUntil: it.package.validUntil,
          originalValidUntil: it.package.originalValidUntil,
          cancellationTerms: it.package.cancellationTerms,
          items: {
            create: [
              {
                itemId: it.itemId,
                itemVersionId: it.itemVersionId,
                name: it.name,
                kind: it.kind,
                unit: it.unit,
                unitsGranted: units,
                totalValue: value,
                events: { create: [{ kind: "grant", units, sourceKey: `transfer-grant:${t.id}`, reason: `Approved transfer from ${from.code}`, createdById: input.actor.id ?? null }] },
              },
            ],
          },
        },
      });
      summary = `${units} ${it.name} session(s) (₹${value.toFixed(2)} of undelivered value) moved from ${from.code} to ${to.code}`;
    }
    const ex = await tx.accountsException.create({
      data: {
        leadId: t.leadId,
        kind: "inter_entity_transfer",
        amount: t.kind === "money" ? t.amount : null,
        refType: "transfer",
        refId: t.id,
        summary: `${summary}. Settle between the entities under arrangement ${t.arrangementRef}.`,
      },
    });
    await tx.transferRequest.update({ where: { id: t.id }, data: { status: "executed", executedById: input.actor.id ?? null, executedAt: new Date(), exceptionId: ex.id } });
    return true;
  });
  if (changed) await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.transfer.execute", entityType: "lead", entityId: t0.leadId, meta: { transferId: t0.id } });
  return { changed };
}

export async function transfersForLead(leadId: string) {
  const rows = await prisma.transferRequest.findMany({ where: { leadId }, orderBy: { createdAt: "desc" } });
  const ents = await prisma.billingEntity.findMany({ where: { id: { in: rows.flatMap((r) => [r.fromEntityId, r.toEntityId]) } }, select: { id: true, code: true } });
  const users = await prisma.user.findMany({ where: { id: { in: rows.flatMap((r) => [r.requestedById, r.sourceApprovedById, r.destApprovedById]).filter((x): x is string => !!x) } }, select: { id: true, name: true, email: true } });
  const who = (id: string | null) => (id ? (users.find((u) => u.id === id)?.name ?? users.find((u) => u.id === id)?.email ?? "staff") : null);
  const code = (id: string) => ents.find((e) => e.id === id)?.code ?? "?";
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    from: code(r.fromEntityId),
    to: code(r.toEntityId),
    amount: r.amount?.toFixed(2) ?? null,
    units: r.units,
    reason: r.reason,
    status: r.status,
    requestedBy: who(r.requestedById),
    requestedById: r.requestedById,
    sourceApprovedBy: who(r.sourceApprovedById),
    sourceApprovedById: r.sourceApprovedById,
    destApprovedBy: who(r.destApprovedById),
    destApprovedById: r.destApprovedById,
    arrangementRef: r.arrangementRef,
  }));
}
