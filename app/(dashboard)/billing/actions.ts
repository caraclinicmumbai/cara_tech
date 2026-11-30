"use server";

// Server Actions for payments and prepaid money (§3.4 Phase 2). Each one re-checks its
// capability on the server — the PRD's ENO03 "enforce role … on the server for every
// screen, direct API request and bulk upload", and Next's own rule that a Server
// Function is reachable by direct POST.
import { revalidatePath } from "next/cache";
import { requireCapability } from "@/lib/authz";
import { logger } from "@/lib/logger";
import { BillingError } from "@/lib/billing/errors";
import {
  recordPayment,
  verifyBankPayment,
  rejectPayment,
  recordDeliveryOrder,
  verifyDeliveryOrder,
  rejectDeliveryOrder,
  type AttachmentInput,
} from "@/lib/billing/payments";

type Result = { ok: boolean; error?: string; info?: string };

function fail(err: unknown, context: string): Result {
  if (err instanceof BillingError) return { ok: false, error: err.message };
  logger.error(`${context}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  return { ok: false, error: "Something went wrong — nothing was recorded. Try again, or tell the admin." };
}

function actorOf(u: { id?: string; email?: string | null }) {
  return { id: u.id ?? null, email: u.email ?? null };
}

function refresh(leadId?: string | null) {
  revalidatePath("/billing/payments");
  if (leadId) {
    revalidatePath(`/billing/patients/${leadId}`);
    revalidatePath(`/leads/${leadId}`);
  }
}

function str(fd: FormData, k: string): string {
  const v = fd.get(k);
  return typeof v === "string" ? v : "";
}

async function fileOf(fd: FormData, k: string): Promise<AttachmentInput | null> {
  const f = fd.get(k);
  if (!f || typeof f === "string" || f.size === 0) return null;
  return { fileName: f.name || "attachment", mime: f.type, bytes: Buffer.from(await f.arrayBuffer()) };
}

/// Take a payment at the desk (cash / POS / UPI / bank transfer).
export async function recordPaymentAction(fd: FormData): Promise<Result> {
  const user = await requireCapability("billing.payment.record");
  const leadId = str(fd, "leadId");
  try {
    const mode = str(fd, "mode") as "cash" | "card_pos" | "upi" | "bank_transfer";
    const r = await recordPayment({
      idempotencyKey: str(fd, "idempotencyKey"),
      leadId,
      branchId: str(fd, "branchId"),
      mode,
      purpose: str(fd, "purpose") as "advance" | "direct",
      amount: str(fd, "amount"),
      payerName: str(fd, "payerName"),
      payerRelation: str(fd, "payerRelation") || null,
      businessDate: str(fd, "businessDate") || null,
      reference: str(fd, "reference") || null,
      posResult: (str(fd, "posResult") || null) as "successful" | "failed" | null,
      evidenceNote: str(fd, "evidenceNote") || null,
      attachment: await fileOf(fd, "attachment"),
      actor: actorOf(user),
    });
    refresh(leadId);
    const info =
      r.status === "confirmed"
        ? "Payment confirmed"
        : r.status === "failed"
          ? "Recorded as a failed POS attempt — nothing was added"
          : "Recorded — waiting for Accounts to find it in the bank";
    return { ok: true, info: r.created ? info : "Already recorded (same form submitted twice)" };
  } catch (err) {
    return fail(err, `recordPayment ${leadId}`);
  }
}

export async function verifyBankPaymentAction(input: { paymentId: string; leadId: string; receivedDate: string; note?: string }): Promise<Result> {
  const user = await requireCapability("billing.payment.verify");
  try {
    const r = await verifyBankPayment({ paymentId: input.paymentId, receivedDate: input.receivedDate, note: input.note, actor: actorOf(user) });
    refresh(input.leadId);
    return { ok: true, info: r.changed ? "Verified" : "Already verified" };
  } catch (err) {
    return fail(err, `verifyBankPayment ${input.paymentId}`);
  }
}

export async function rejectPaymentAction(input: { paymentId: string; leadId: string; reason: string }): Promise<Result> {
  const user = await requireCapability("billing.payment.verify");
  try {
    await rejectPayment({ paymentId: input.paymentId, reason: input.reason.slice(0, 500), actor: actorOf(user) });
    refresh(input.leadId);
    return { ok: true, info: "Rejected" };
  } catch (err) {
    return fail(err, `rejectPayment ${input.paymentId}`);
  }
}

/// Attach a lender's Delivery Order (EMI).
export async function recordDeliveryOrderAction(fd: FormData): Promise<Result> {
  const user = await requireCapability("billing.payment.record");
  const leadId = str(fd, "leadId");
  try {
    const r = await recordDeliveryOrder({
      idempotencyKey: str(fd, "idempotencyKey"),
      leadId,
      branchId: str(fd, "branchId"),
      partnerId: str(fd, "partnerId"),
      doNumber: str(fd, "doNumber"),
      doDate: str(fd, "doDate"),
      financedAmount: str(fd, "financedAmount"),
      purpose: str(fd, "purpose") as "advance" | "direct",
      payerName: str(fd, "payerName"),
      useRestrictions: str(fd, "useRestrictions") || null,
      revise: str(fd, "revise") === "on",
      attachment: await fileOf(fd, "attachment"),
      actor: actorOf(user),
    });
    refresh(leadId);
    return { ok: true, info: r.created ? "DO attached — it covers nothing until a verifier checks it" : "Already attached" };
  } catch (err) {
    return fail(err, `recordDeliveryOrder ${leadId}`);
  }
}

export async function verifyDeliveryOrderAction(input: {
  doId: string;
  leadId: string;
  checks: { readable: boolean; patientMatches: boolean; amountMatches: boolean };
}): Promise<Result> {
  const user = await requireCapability("billing.emi.verify");
  try {
    const r = await verifyDeliveryOrder({ doId: input.doId, checks: input.checks, actor: actorOf(user) });
    refresh(input.leadId);
    return { ok: true, info: r.created ? "DO verified — the financed amount is confirmed" : "Already verified" };
  } catch (err) {
    return fail(err, `verifyDeliveryOrder ${input.doId}`);
  }
}

export async function rejectDeliveryOrderAction(input: { doId: string; leadId: string; reason: string }): Promise<Result> {
  const user = await requireCapability("billing.emi.verify");
  try {
    await rejectDeliveryOrder({ doId: input.doId, reason: input.reason.slice(0, 500), actor: actorOf(user) });
    refresh(input.leadId);
    return { ok: true, info: "DO rejected" };
  } catch (err) {
    return fail(err, `rejectDeliveryOrder ${input.doId}`);
  }
}
