// Cancelling and replacing a wrong issued invoice (§3.4 INV11, C02–C10).
//
// There is no other way to change an issued invoice, and no invoice refund. The flow:
//   1. request  — reason + evidence; the invoice stays ISSUED, frozen for correction
//   2. decide   — by someone OTHER than the requester, with Accounts' statutory
//                 adjustment reference (R6) and confirmation that delivery was reviewed.
//                 Approving marks the original CANCELLED (number, PDF, lines, taxes all
//                 kept) and carries each of its funding applications into a restricted,
//                 source-traced hold (ReplacementFunding) — not back into prepaid
//   3. reissue  — a replacement bill, paid FIRST from that hold. A higher total needs a
//                 confirmed top-up; a lower one leaves a residual for Accounts (bills.ts)
//
// Packages sold on the cancelled invoice are frozen at approval and mapped onto the
// replacement when it issues — delivered sessions are never restored or granted afresh.
import { prisma } from "@/lib/prisma";
import { writeAudit } from "@/lib/audit";
import { BillingError } from "@/lib/billing/errors";
import { addLine, addPackage, updateLine } from "@/lib/billing/bills";
import type { Actor } from "@/lib/billing/ledger";

const OPEN = ["requested", "approved"];

export async function requestCancellation(input: { invoiceId: string; reason: string; evidence?: string | null; actor: Actor }): Promise<{ correctionId: string }> {
  const reason = input.reason?.trim();
  if (!reason) throw new BillingError("Say what is wrong with the invoice");
  const inv = await prisma.billingInvoice.findUnique({ where: { id: input.invoiceId } });
  if (!inv) throw new BillingError("Invoice not found");
  if (inv.status !== "issued") throw new BillingError(`This invoice is ${inv.status.replace("_", " ")}`);
  const c = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "BillingInvoice" WHERE id = ${inv.id} FOR UPDATE`;
    // One active correction chain per invoice.
    if (await tx.invoiceCorrection.findFirst({ where: { invoiceId: inv.id, status: { in: OPEN } } })) throw new BillingError("A correction for this invoice is already in progress");
    const row = await tx.invoiceCorrection.create({ data: { invoiceId: inv.id, reason, evidence: input.evidence?.trim() || null, requestedById: input.actor.id ?? null } });
    await tx.billingInvoice.update({ where: { id: inv.id }, data: { status: "cancellation_requested" } });
    return row;
  });
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.invoice.cancel.request", entityType: "lead", entityId: inv.leadId, newValue: inv.number, reason, meta: { invoiceId: inv.id, correctionId: c.id } });
  return { correctionId: c.id };
}

export async function decideCancellation(input: {
  correctionId: string;
  approve: boolean;
  note: string;
  externalTaxRef?: string | null;
  deliveryReviewed?: boolean;
  actor: Actor;
}): Promise<void> {
  const note = input.note?.trim();
  if (!note) throw new BillingError("Record the reason for the decision");
  const c = await prisma.invoiceCorrection.findUnique({ where: { id: input.correctionId }, include: { invoice: { include: { funding: true } } } });
  if (!c) throw new BillingError("Correction not found");
  if (c.status !== "requested") throw new BillingError(`This request was already ${c.status}`);
  // C08: independent approval — never by the person who asked.
  if (!input.actor.id || input.actor.id === c.requestedById) throw new BillingError("You raised this request — someone else must decide it");
  if (input.approve) {
    if (!input.externalTaxRef?.trim()) throw new BillingError("Record Accounts' statutory adjustment reference before cancelling — the clinic system's cancellation alone doesn't adjust GST");
    if (!input.deliveryReviewed) throw new BillingError("Confirm you reviewed what was delivered (sessions, goods) on this invoice");
  }
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "BillingInvoice" WHERE id = ${c.invoiceId} FOR UPDATE`;
    const claimed = await tx.invoiceCorrection.updateMany({
      where: { id: c.id, status: "requested" },
      data: {
        status: input.approve ? "approved" : "rejected",
        decidedById: input.actor.id,
        decidedAt: new Date(),
        decisionNote: note,
        externalTaxRef: input.approve ? input.externalTaxRef!.trim() : null,
        deliveryReviewed: !!input.deliveryReviewed,
      },
    });
    if (claimed.count === 0) throw new BillingError("Someone else just decided this request");
    if (!input.approve) {
      await tx.billingInvoice.update({ where: { id: c.invoiceId }, data: { status: "issued" } });
      return;
    }
    await tx.billingInvoice.update({ where: { id: c.invoiceId }, data: { status: "cancelled", cancelledAt: new Date(), cancelledById: input.actor.id } });
    // Each original application → one restricted held row (unique per application, so a
    // replay can't carry money twice). The originals stay; this is the appended reversal.
    for (const f of c.invoice.funding) {
      await tx.replacementFunding.create({
        data: { correctionId: c.id, originalApplicationId: f.id, kind: f.kind === "replacement" ? "replacement" : f.kind, portionId: f.portionId, recordId: f.recordId, amount: f.amount },
      });
    }
    // Sessions sold on it are frozen until the replacement decides what carries over.
    await tx.patientPackage.updateMany({ where: { invoiceId: c.invoiceId, status: { in: ["active", "stop_requested"] } }, data: { status: "under_correction" } });
  });
  await writeAudit({
    actorId: input.actor.id,
    actorEmail: input.actor.email,
    action: input.approve ? "billing.invoice.cancel.approve" : "billing.invoice.cancel.reject",
    entityType: "lead",
    entityId: c.invoice.leadId,
    newValue: c.invoice.number,
    reason: note,
    meta: { correctionId: c.id, externalTaxRef: input.externalTaxRef ?? null, held: c.invoice.funding.reduce((s, f) => s + Number(f.amount), 0).toFixed(2) },
  });
}

/// Start (or return) the replacement bill for an approved cancellation. The original's
/// items are copied as a starting point — fix what was wrong, check prices and discounts.
export async function createReplacementBill(input: { correctionId: string; actor: Actor }): Promise<{ previewId: string; warnings: string[] }> {
  const c = await prisma.invoiceCorrection.findUnique({ where: { id: input.correctionId }, include: { invoice: { include: { lines: { orderBy: { sortOrder: "asc" } } } } } });
  if (!c) throw new BillingError("Correction not found");
  if (c.status !== "approved") throw new BillingError(c.status === "reissued" ? "The replacement was already issued" : "The cancellation must be approved first");
  const existing = await prisma.billingPreview.findUnique({ where: { correctionId: c.id }, select: { id: true, status: true } });
  if (existing && existing.status === "draft") return { previewId: existing.id, warnings: [] };
  if (existing) throw new BillingError("The replacement bill was abandoned — ask an admin to restart the correction");
  const inv = c.invoice;
  const bill = await prisma.billingPreview.create({
    data: { leadId: inv.leadId, branchId: inv.branchId, entityId: inv.entityId, quoteId: inv.quoteId, correctionId: c.id, createdById: input.actor.id ?? null },
  });
  const warnings: string[] = [];
  const doneGroups = new Set<string>();
  for (const l of inv.lines) {
    try {
      if (l.packageGroup && l.packageVersionId) {
        if (doneGroups.has(l.packageGroup)) continue;
        doneGroups.add(l.packageGroup);
        const v = await prisma.billingPackageVersion.findUniqueOrThrow({ where: { id: l.packageVersionId }, select: { packageId: true } });
        await addPackage({ previewId: bill.id, packageId: v.packageId, actor: input.actor });
      } else {
        await addLine({ previewId: bill.id, itemId: l.itemId, quantity: l.quantity.toString(), actor: input.actor });
        if (l.finalUnitPrice) {
          const added = await prisma.billingPreviewLine.findFirstOrThrow({ where: { previewId: bill.id }, orderBy: { sortOrder: "desc" } });
          await updateLine(added.id, { finalUnitPrice: l.finalUnitPrice.toFixed(2), finalPriceReason: `As on cancelled invoice ${inv.number}` }, input.actor);
        }
      }
    } catch (err) {
      warnings.push(`${l.name}: ${err instanceof BillingError ? err.message : "couldn't be copied"}`);
    }
  }
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.invoice.reissue.start", entityType: "lead", entityId: inv.leadId, meta: { correctionId: c.id, previewId: bill.id } });
  return { previewId: bill.id, warnings };
}

export type CorrectionView = {
  id: string;
  status: string;
  reason: string;
  evidence: string | null;
  requestedBy: string;
  requestedById: string | null;
  requestedAt: string;
  decidedBy: string | null;
  decisionNote: string | null;
  externalTaxRef: string | null;
  held: string;
  residual: string | null;
  replacement: { id: string; number: string } | null;
  replacementBillId: string | null;
};

export async function correctionsForInvoice(invoiceId: string): Promise<CorrectionView[]> {
  const rows = await prisma.invoiceCorrection.findMany({ where: { invoiceId }, orderBy: { requestedAt: "desc" }, include: { heldFunds: true } });
  const users = await prisma.user.findMany({ where: { id: { in: rows.flatMap((r) => [r.requestedById, r.decidedById]).filter((x): x is string => !!x) } }, select: { id: true, name: true, email: true } });
  const who = (id: string | null) => (id ? (users.find((u) => u.id === id)?.name ?? users.find((u) => u.id === id)?.email ?? "staff") : "—");
  const out: CorrectionView[] = [];
  for (const r of rows) {
    const repl = r.replacementInvoiceId ? await prisma.billingInvoice.findUnique({ where: { id: r.replacementInvoiceId }, select: { id: true, number: true } }) : null;
    const bill = await prisma.billingPreview.findUnique({ where: { correctionId: r.id }, select: { id: true, status: true } });
    out.push({
      id: r.id,
      status: r.status,
      reason: r.reason,
      evidence: r.evidence,
      requestedBy: who(r.requestedById),
      requestedById: r.requestedById,
      requestedAt: r.requestedAt.toISOString(),
      decidedBy: r.decidedById ? who(r.decidedById) : null,
      decisionNote: r.decisionNote,
      externalTaxRef: r.externalTaxRef,
      held: r.heldFunds.reduce((s, f) => s + Number(f.amount), 0).toFixed(2),
      residual: r.residualAmount?.toFixed(2) ?? null,
      replacement: repl,
      replacementBillId: bill?.status === "draft" ? bill.id : null,
    });
  }
  return out;
}
