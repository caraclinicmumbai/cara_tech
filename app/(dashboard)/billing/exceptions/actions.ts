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
