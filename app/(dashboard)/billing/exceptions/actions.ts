"use server";

// Server Actions for corrections, refunds, reversals and Accounts exceptions (§3.4
// Phase 5). Each re-checks its own capability; the services additionally refuse anyone
// approving their own request.
import { revalidatePath } from "next/cache";
import { requireCapability } from "@/lib/authz";
import { logger } from "@/lib/logger";
import type { Capability } from "@/lib/rbac";
import { BillingError } from "@/lib/billing/errors";
import { requestCancellation, decideCancellation, createReplacementBill } from "@/lib/billing/corrections";
import { requestRefund, decideRefund, recordRefundOutcome, cancelRefund, type RefundChoice } from "@/lib/billing/refunds";
import { reversePayment, reclassifyToPrepaid, resolveException } from "@/lib/billing/reversals";
import { requestTransfer, approveTransfer, rejectTransfer, executeTransfer } from "@/lib/billing/transfers";
import { reviewMoneyMerge } from "@/lib/billing/merge";
import { sendInvoice } from "@/lib/billing/delivery";

type Result = { ok: boolean; error?: string; info?: string };
const actorOf = (u: { id?: string; email?: string | null }) => ({ id: u.id ?? null, email: u.email ?? null });

async function run<T>(cap: Capability, context: string, paths: string[], fn: (a: ReturnType<typeof actorOf>) => Promise<T>, info: string | ((r: T) => string)): Promise<Result & { data?: T }> {
  const user = await requireCapability(cap);
  try {
    const data = await fn(actorOf(user));
    for (const p of paths) revalidatePath(p);
    revalidatePath("/billing/exceptions");
    return { ok: true, data, info: typeof info === "function" ? info(data) : info };
  } catch (err) {
    if (err instanceof BillingError) return { ok: false, error: err.message };
    logger.error(`${context}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    return { ok: false, error: "Something went wrong — nothing was changed" };
  }
}

// ── Invoice cancellation & reissue (INV11) ──

export async function requestCancellationAction(invoiceId: string, reason: string, evidence: string) {
  return run("billing.invoice.cancel.request", `cancelRequest ${invoiceId}`, [`/billing/invoices/${invoiceId}`], (a) => requestCancellation({ invoiceId, reason: reason.slice(0, 500), evidence: evidence.slice(0, 1000), actor: a }), "Cancellation requested — the invoice stays issued until it's approved");
}

export async function decideCancellationAction(invoiceId: string, input: { correctionId: string; approve: boolean; note: string; externalTaxRef: string; deliveryReviewed: boolean }) {
  return run("billing.invoice.cancel.approve", `cancelDecide ${input.correctionId}`, [`/billing/invoices/${invoiceId}`], (a) => decideCancellation({ ...input, note: input.note.slice(0, 500), actor: a }), input.approve ? "Cancelled — its money is held for the replacement" : "Request rejected — the invoice stands");
}

export async function createReplacementAction(invoiceId: string, correctionId: string) {
  return run("billing.bill", `replacement ${correctionId}`, [`/billing/invoices/${invoiceId}`], (a) => createReplacementBill({ correctionId, actor: a }), (r) => (r.warnings.length ? `Replacement started — check: ${r.warnings.join("; ")}` : "Replacement bill started"));
}

// ── Refunds of unused money (PAY10, PAY11) ──

export async function requestRefundAction(leadId: string, input: { operationKey: string; entityId: string; choices: RefundChoice[]; method: string; beneficiaryName: string; beneficiaryDetail: string; reason: string; branchId: string | null }) {
  return run("billing.refund.request", `refundRequest ${leadId}`, [`/billing/patients/${leadId}`], (a) => requestRefund({ ...input, leadId, actor: a }), "Refund requested — the amount is reserved until it's decided");
}

export async function decideRefundAction(leadId: string, refundId: string, approve: boolean, note: string) {
  return run("billing.refund.approve", `refundDecide ${refundId}`, [`/billing/patients/${leadId}`], (a) => decideRefund({ refundId, approve, note: note.slice(0, 500), actor: a }), approve ? "Approved" : "Rejected — the money is available again");
}

export async function refundOutcomeAction(leadId: string, refundId: string, outcome: "processing" | "succeeded" | "failed", providerRef: string, note: string) {
  return run("billing.refund.execute", `refundOutcome ${refundId}`, [`/billing/patients/${leadId}`], (a) => recordRefundOutcome({ refundId, outcome, providerRef, note, actor: a }), (r) => (r.changed ? `Recorded: ${outcome}` : "Already recorded"));
}

export async function cancelRefundAction(leadId: string, refundId: string, note: string) {
  return run("billing.refund.request", `refundCancel ${refundId}`, [`/billing/patients/${leadId}`], (a) => cancelRefund({ refundId, note, actor: a }), "Withdrawn — the money is available again");
}

// ── Reversals and reclassification (PAY12, PAY09) ──

export async function reversePaymentAction(leadId: string, sourceId: string, amount: string, reason: string) {
  return run("billing.payment.verify", `reverse ${sourceId}`, [`/billing/patients/${leadId}`], (a) => reversePayment({ sourceId, amount: amount || null, reason: reason.slice(0, 500), actor: a }), (r) => `Reversed: ₹${r.removed} removed${Number(r.uncovered) > 0 ? `; ₹${r.uncovered} was already used — sent to Accounts review` : ""}`);
}

export async function reclassifyAction(leadId: string, portionId: string, amount: string, reason: string) {
  return run("billing.payment.verify", `reclass ${portionId}`, [`/billing/patients/${leadId}`], (a) => reclassifyToPrepaid({ portionId, amount, reason: reason.slice(0, 300), actor: a }), "Moved to the prepaid record for the payment's date");
}

// ── Accounts exceptions ──

export async function resolveExceptionAction(id: string, resolution: string) {
  return run("billing.exception.resolve", `resolve ${id}`, [], (a) => resolveException({ id, resolution: resolution.slice(0, 1000), actor: a }), "Resolved");
}

// ── Transfers to another GSTIN (PKG12) ──

export async function requestTransferAction(input: Omit<Parameters<typeof requestTransfer>[0], "actor">) {
  return run("billing.transfer.request", `transferRequest ${input.leadId}`, [`/billing/patients/${input.leadId}`], (a) => requestTransfer({ ...input, reason: input.reason.slice(0, 500), actor: a }), (r) => (r.created ? "Requested — nothing moves until both sides approve" : "Already requested"));
}

export async function approveTransferAction(leadId: string, input: { id: string; side: "source" | "destination"; arrangementRef: string; note: string }) {
  return run("billing.transfer.approve", `transferApprove ${input.id}`, [`/billing/patients/${leadId}`], (a) => approveTransfer({ ...input, arrangementRef: input.arrangementRef.slice(0, 200), note: input.note.slice(0, 500), actor: a }), (r) => (r.status === "approved" ? "Approved — Accounts can now carry it out" : "Approved for this side"));
}

export async function rejectTransferAction(leadId: string, id: string, note: string) {
  return run("billing.transfer.approve", `transferReject ${id}`, [`/billing/patients/${leadId}`], (a) => rejectTransfer({ id, note: note.slice(0, 500), actor: a }), "Rejected — any reserved money is back");
}

export async function executeTransferAction(leadId: string, id: string) {
  return run("billing.transfer.execute", `transferExecute ${id}`, [`/billing/patients/${leadId}`], (a) => executeTransfer({ id, actor: a }), (r) => (r.changed ? "Transferred — the settlement between entities is on Accounts review" : "Already transferred"));
}

// ── Reviewed merge of a duplicate holding money (ENO08) ──

export async function reviewMergeAction(duplicateId: string, reason: string, attested: boolean) {
  return run("billing.merge.review", `mergeReview ${duplicateId}`, [`/billing/patients/${duplicateId}`, `/leads/${duplicateId}`], (a) => reviewMoneyMerge({ duplicateId, reason: reason.slice(0, 500), attested, actor: a }), "Money moved to the original record — the duplicate can now be merged from the lead page");
}

// ── Sending an invoice (INV12) ──

export async function sendInvoiceAction(invoiceId: string, operationKey: string) {
  return run("billing.invoice.send", `sendInvoice ${invoiceId}`, [`/billing/invoices/${invoiceId}`], (a) => sendInvoice({ invoiceId, operationKey, actor: a }), (r) => (r.status === "sent" ? (r.replay ? "Already sent" : "Sent on WhatsApp") : `Not sent: ${r.error ?? "unknown error"} — it's on Accounts review`));
}
