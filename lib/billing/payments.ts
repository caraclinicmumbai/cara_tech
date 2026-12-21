// Payments: recording, confirming and verifying patient money (§3.4 PAY01, PAY02,
// PAY03, PAY08, PC01, PC02, ENO11, ENO15).
//
// Two questions are kept apart on purpose:
//   CONFIRMED — may this money cover a bill / be credited as prepaid? Cash counted by the
//               desk, a POS slip showing Successful, a transfer Accounts found in the bank,
//               or a verified lender Delivery Order. A patient's screenshot is NOT
//               confirmation — it stays pending until Accounts checks (T25).
//   SETTLED   — has the provider/lender amount reached CARA's bank? Tracked separately; a
//               successful POS or verified DO covers a bill today while settlement is
//               still pending (PAY13).
//
// Grouping is by the ORIGINAL payment date in IST (the POS date, the bank-evidenced
// received date, the DO date) — never the day someone verified it.
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { writeAudit } from "@/lib/audit";
import { istDateKey } from "@/lib/datetime";
import { dateColumn, keyOfDateColumn } from "@/lib/scheduling/time";
import { getNumberSetting } from "@/lib/settings";
import { BILLING_CASH_DAILY_LIMIT } from "@/lib/billing/settings";
import { BillingError } from "@/lib/billing/errors";
import { entityForBranch } from "@/lib/billing/entities";
import { creditAdvance, recordBalances, type Actor, type Balance } from "@/lib/billing/ledger";
import { directLeft } from "@/lib/billing/directFunds";
import { postingDate } from "@/lib/billing/period";

const D = Prisma.Decimal;
type Tx = Prisma.TransactionClient;

export const PAYMENT_MODES = ["cash", "card_pos", "upi", "bank_transfer", "emi"] as const;
export type PaymentMode = (typeof PAYMENT_MODES)[number];
export const MODE_LABELS: Record<string, string> = {
  cash: "Cash",
  card_pos: "Card (POS)",
  upi: "UPI",
  bank_transfer: "Bank transfer",
  emi: "EMI",
};
export const BASIS_LABELS: Record<string, string> = {
  cash: "Cash counted",
  bank_verified: "Accounts verified in bank",
  pos_successful: "POS Successful",
  emi_do: "Verified EMI DO",
};
export const PURPOSES = ["advance", "direct"] as const;

const MAX_ATTACHMENT = 5 * 1024 * 1024;
const ATTACHMENT_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp"];

function parseAmount(raw: string | number): Prisma.Decimal {
  const s = String(raw).trim().replace(/,/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new BillingError("Amount must be in rupees, up to 2 decimals");
  const d = new D(s);
  if (!d.greaterThan(0)) throw new BillingError("Amount must be more than zero");
  return d;
}

/// A YYYY-MM-DD IST date, not in the future.
function parseBusinessDate(raw: string | null | undefined, what: string): Date {
  const key = (raw ?? "").trim() || istDateKey(new Date());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) throw new BillingError(`${what} must be a date`);
  if (key > istDateKey(new Date())) throw new BillingError(`${what} can't be in the future`);
  return dateColumn(key);
}

function refKey(entityId: string, mode: string, ref: string): string {
  return `${entityId}:${mode}:${ref.trim().toUpperCase().replace(/\s+/g, "")}`;
}

async function assertPatient(leadId: string): Promise<{ name: string }> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true, deletedAt: true } });
  if (!lead) throw new BillingError("Patient not found");
  if (lead.deletedAt) throw new BillingError("This patient is in the trash — restore them before taking money");
  return lead;
}

export type AttachmentInput = { fileName: string; mime: string; bytes: Buffer };

async function saveAttachment(tx: Tx, kind: "emi_do" | "payment_proof", a: AttachmentInput, actor: Actor): Promise<string> {
  if (!ATTACHMENT_TYPES.includes(a.mime)) throw new BillingError("Attach a PDF or an image (JPG, PNG, WebP)");
  if (a.bytes.length === 0) throw new BillingError("The attached file is empty");
  if (a.bytes.length > MAX_ATTACHMENT) throw new BillingError("Attachment too large (5 MB max)");
  const row = await tx.billingAttachment.create({
    data: { kind, fileName: a.fileName.slice(0, 200), mime: a.mime, size: a.bytes.length, bytes: new Uint8Array(a.bytes), uploadedById: actor.id ?? null },
  });
  return row.id;
}

/// Confirm a pending source inside a transaction: claim it (so two confirmations can't
/// both win), then give it its one disposition — an advance credit on the daily record,
/// or a direct portion waiting for a bill (PAY01 "never both").
async function confirmInTx(
  tx: Tx,
  sourceId: string,
  patch: { basis: string; businessDate?: Date; settlementStatus: string; expectedSettlementDate?: Date | null; settledAt?: Date | null },
  actor: Actor,
): Promise<boolean> {
  const claimed = await tx.paymentSource.updateMany({
    where: { id: sourceId, status: "pending" },
    data: {
      status: "confirmed",
      basis: patch.basis,
      confirmedById: actor.id ?? null,
      confirmedAt: new Date(),
      settlementStatus: patch.settlementStatus,
      expectedSettlementDate: patch.expectedSettlementDate ?? null,
      settledAt: patch.settledAt ?? null,
      ...(patch.businessDate ? { businessDate: patch.businessDate } : {}),
    },
  });
  if (claimed.count === 0) return false;
  let s = await tx.paymentSource.findUniqueOrThrow({ where: { id: sourceId } });
  // G07: a payment dated in a closed period keeps its date but posts in the open one.
  const ent = await tx.billingEntity.findUniqueOrThrow({ where: { id: s.entityId }, select: { periodLockedThrough: true } });
  s = await tx.paymentSource.update({ where: { id: s.id }, data: { postedDate: postingDate(s.businessDate, ent.periodLockedThrough) } });
  if (s.purpose === "advance") await creditAdvance(tx, s, actor);
  else await tx.fundingPortion.create({ data: { sourceId: s.id, purpose: "direct", amount: s.amount } });
  return true;
}

/// The day after `d` (a POS settles the next banking day as a rule; Accounts records the
/// actual date when it lands).
function nextDay(d: Date): Date {
  return new Date(d.getTime() + 86_400_000);
}

async function cashCheck(tx: Tx, leadId: string, businessDate: Date, amount: Prisma.Decimal): Promise<void> {
  const limit = await getNumberSetting(BILLING_CASH_DAILY_LIMIT);
  if (!limit || limit <= 0) return;
  const agg = await tx.paymentSource.aggregate({
    where: { leadId, mode: "cash", businessDate, status: { in: ["pending", "confirmed"] } },
    _sum: { amount: true },
  });
  const total = (agg._sum.amount ?? new D(0)).plus(amount);
  if (total.greaterThanOrEqualTo(limit)) {
    throw new BillingError(
      `Cash from one patient in one day must stay below ₹${limit.toLocaleString("en-IN")} (Income-tax Act s.269ST). ` +
        `This would make ₹${total.toFixed(2)} — take the rest by card, UPI or bank transfer.`,
    );
  }
}

export type RecordPaymentInput = {
  /// One per submitted form — a double-click or retry returns the same payment.
  idempotencyKey: string;
  leadId: string;
  branchId: string;
  mode: "cash" | "card_pos" | "upi" | "bank_transfer";
  purpose: "advance" | "direct";
  amount: string;
  payerName: string;
  payerRelation?: string | null;
  /// The ORIGINAL transaction date, YYYY-MM-DD IST. Blank = today.
  businessDate?: string | null;
  reference?: string | null;
  /// Card only: what the POS terminal showed.
  posResult?: "successful" | "failed" | null;
  evidenceNote?: string | null;
  attachment?: AttachmentInput | null;
  actor: Actor;
};

/// Record a payment. Cash and a Successful POS are confirmed on the spot by the person
/// recording them (PAY02); a failed POS is kept for the trail and adds nothing; a UPI or
/// bank transfer waits for Accounts to find it in the bank.
export async function recordPayment(input: RecordPaymentInput): Promise<{ id: string; status: string; created: boolean }> {
  const prior = await prisma.paymentSource.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true, status: true } });
  if (prior) return { ...prior, created: false };

  if (!(["cash", "card_pos", "upi", "bank_transfer"] as const).includes(input.mode)) throw new BillingError("Choose a payment mode");
  if (!(PURPOSES as readonly string[]).includes(input.purpose)) throw new BillingError("Say whether this is an advance or a bill payment");
  const amount = parseAmount(input.amount);
  const businessDate = parseBusinessDate(input.businessDate, "Payment date");
  const payerName = input.payerName?.trim();
  if (!payerName) throw new BillingError("Who paid? (the patient, or the family member who paid for them)");
  const reference = input.reference?.trim() || null;
  if (input.mode !== "cash" && !reference) {
    throw new BillingError(input.mode === "card_pos" ? "Enter the POS transaction reference" : "Enter the UTR / transaction reference");
  }
  if (input.mode === "card_pos" && input.posResult !== "successful" && input.posResult !== "failed") {
    throw new BillingError("What did the POS terminal show — Successful or Failed?");
  }
  await assertPatient(input.leadId);
  const entity = await entityForBranch(input.branchId);
  // A failed POS attempt is recorded for the trail but must not reserve its reference:
  // the retry on the same terminal can carry the same reference and succeed.
  const failed = input.mode === "card_pos" && input.posResult === "failed";
  const referenceKey = reference && !failed ? refKey(entity.id, input.mode, reference) : null;

  try {
    const result = await prisma.$transaction(async (tx) => {
      if (referenceKey) {
        const dup = await tx.paymentSource.findUnique({ where: { referenceKey }, select: { id: true, lead: { select: { name: true } }, businessDate: true } });
        if (dup) throw new BillingError(`Reference ${reference} is already recorded (${dup.lead.name}, ${keyOfDateColumn(dup.businessDate)}) — one provider reference is one payment`);
      }
      if (input.mode === "cash") await cashCheck(tx, input.leadId, businessDate, amount);
      const attachmentId = input.attachment ? await saveAttachment(tx, "payment_proof", input.attachment, input.actor) : null;
      const src = await tx.paymentSource.create({
        data: {
          idempotencyKey: input.idempotencyKey,
          leadId: input.leadId,
          entityId: entity.id,
          branchId: input.branchId,
          mode: input.mode,
          purpose: input.purpose,
          amount,
          payerName,
          payerRelation: input.payerRelation?.trim() || null,
          businessDate,
          reference,
          referenceKey,
          status: failed ? "failed" : "pending",
          evidenceNote: input.evidenceNote?.trim() || null,
          attachmentId,
          recordedById: input.actor.id ?? null,
        },
      });
      if (input.mode === "cash") {
        await confirmInTx(tx, src.id, { basis: "cash", settlementStatus: "not_applicable" }, input.actor);
      } else if (input.mode === "card_pos" && !failed) {
        await confirmInTx(tx, src.id, { basis: "pos_successful", settlementStatus: "pending", expectedSettlementDate: nextDay(businessDate) }, input.actor);
      }
      return tx.paymentSource.findUniqueOrThrow({ where: { id: src.id }, select: { id: true, status: true } });
    });
    await writeAudit({
      actorId: input.actor.id,
      actorEmail: input.actor.email,
      action: "billing.payment.record",
      entityType: "lead",
      entityId: input.leadId,
      newValue: `${MODE_LABELS[input.mode]} ₹${amount.toFixed(2)} ${input.purpose} — ${result.status}`,
      meta: { paymentId: result.id, mode: input.mode, purpose: input.purpose, reference, businessDate: keyOfDateColumn(businessDate), branchId: input.branchId, entityId: entity.id },
    });
    return { ...result, created: true };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const again = await prisma.paymentSource.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true, status: true } });
      if (again) return { ...again, created: false };
      throw new BillingError(`Reference ${reference} is already recorded — one provider reference is one payment`);
    }
    throw err;
  }
}

/// Accounts confirms a UPI / bank transfer after finding it in the clinic's bank account
/// (PAY02). The bank-evidenced RECEIVED date becomes the grouping date — a transfer made
/// Monday and checked Tuesday credits Monday's record (PC02, P03). Repeating it changes
/// nothing (the original confirmation stands).
export async function verifyBankPayment(input: { paymentId: string; receivedDate: string; note?: string | null; actor: Actor }): Promise<{ changed: boolean }> {
  const src = await prisma.paymentSource.findUnique({ where: { id: input.paymentId } });
  if (!src) throw new BillingError("Payment not found");
  if (src.mode !== "upi" && src.mode !== "bank_transfer") throw new BillingError("Only a UPI or bank transfer is verified against the bank");
  if (src.status === "confirmed") return { changed: false };
  if (src.status !== "pending") throw new BillingError(`This payment is ${src.status}`);
  const businessDate = parseBusinessDate(input.receivedDate, "Received date");
  const changed = await prisma.$transaction((tx) =>
    confirmInTx(tx, src.id, { basis: "bank_verified", businessDate, settlementStatus: "settled", settledAt: new Date() }, input.actor),
  );
  if (changed) {
    await writeAudit({
      actorId: input.actor.id,
      actorEmail: input.actor.email,
      action: "billing.payment.verify",
      entityType: "lead",
      entityId: src.leadId,
      oldValue: keyOfDateColumn(src.businessDate),
      newValue: keyOfDateColumn(businessDate),
      reason: input.note?.trim() || null,
      meta: { paymentId: src.id, reference: src.reference, amount: src.amount.toFixed(2) },
    });
  }
  return { changed };
}

/// Accounts couldn't find it, or it doesn't match: the claim is closed with a reason and
/// adds nothing. (Money genuinely found later is recorded again with its reference.)
export async function rejectPayment(input: { paymentId: string; reason: string; actor: Actor }): Promise<void> {
  const reason = input.reason?.trim();
  if (!reason) throw new BillingError("Say why the payment is being rejected");
  const src = await prisma.paymentSource.findUnique({ where: { id: input.paymentId } });
  if (!src) throw new BillingError("Payment not found");
  const res = await prisma.paymentSource.updateMany({
    where: { id: src.id, status: "pending" },
    // Free the reference so a genuine payment with it can be recorded later.
    data: { status: "rejected", rejectedReason: reason, referenceKey: null },
  });
  if (res.count === 0) throw new BillingError(`Only a pending payment can be rejected (this one is ${src.status})`);
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.payment.reject", entityType: "lead", entityId: src.leadId, reason, meta: { paymentId: src.id } });
}

// ── EMI Delivery Orders (PAY08) ───────────────────────────────────────

export type RecordDoInput = {
  idempotencyKey: string;
  leadId: string;
  branchId: string;
  partnerId: string;
  doNumber: string;
  doDate: string;
  financedAmount: string;
  purpose: "advance" | "direct";
  payerName: string;
  useRestrictions?: string | null;
  /// A pending DO with the same number is being replaced by the lender's revision.
  revise?: boolean;
  attachment: AttachmentInput | null;
  actor: Actor;
};

/// Attach a lender's Delivery Order. It covers nothing until a verifier checks it. The
/// same DO uploaded twice is one DO (D05); a corrected DO replaces a still-pending one
/// as a revision, keeping the history.
export async function recordDeliveryOrder(input: RecordDoInput): Promise<{ id: string; created: boolean }> {
  const prior = await prisma.emiDeliveryOrder.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true } });
  if (prior) return { id: prior.id, created: false };
  if (!input.attachment) throw new BillingError("Attach the Delivery Order (PDF or image) — EMI can't cover a bill without it");
  const doNumber = input.doNumber?.trim().toUpperCase();
  if (!doNumber) throw new BillingError("Enter the DO number");
  const financed = parseAmount(input.financedAmount);
  const doDate = parseBusinessDate(input.doDate, "DO date");
  if (!input.payerName?.trim()) throw new BillingError("Whose loan is it? Enter the borrower's name");
  if (!(PURPOSES as readonly string[]).includes(input.purpose)) throw new BillingError("Say whether the DO is an advance or pays a bill");
  const partner = await prisma.emiPartner.findUnique({ where: { id: input.partnerId } });
  if (!partner?.active) throw new BillingError("Choose a configured EMI partner");
  await assertPatient(input.leadId);
  const entity = await entityForBranch(input.branchId);

  const id = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "EmiPartner" WHERE id = ${partner.id} FOR UPDATE`;
    const family = await tx.emiDeliveryOrder.findMany({
      where: { partnerId: partner.id, doNumber },
      orderBy: { revision: "desc" },
    });
    const live = family.find((d) => d.status === "pending" || d.status === "verified");
    if (live) {
      if (live.status === "verified") throw new BillingError(`${partner.name} DO ${doNumber} is already verified — a lender change after verification goes to Accounts`);
      if (!input.revise) throw new BillingError(`${partner.name} DO ${doNumber} is already attached and awaiting verification — tick "replaces the pending DO" if the lender issued a revision`);
      await tx.emiDeliveryOrder.update({ where: { id: live.id }, data: { status: "superseded" } });
    }
    const attachmentId = await saveAttachment(tx, "emi_do", input.attachment!, input.actor);
    const row = await tx.emiDeliveryOrder.create({
      data: {
        idempotencyKey: input.idempotencyKey,
        partnerId: partner.id,
        doNumber,
        revision: (family[0]?.revision ?? 0) + 1,
        leadId: input.leadId,
        entityId: entity.id,
        branchId: input.branchId,
        doDate,
        financedAmount: financed,
        useRestrictions: input.useRestrictions?.trim() || null,
        purpose: input.purpose,
        payerName: input.payerName.trim(),
        attachmentId,
        createdById: input.actor.id ?? null,
      },
    });
    return row.id;
  });
  await writeAudit({
    actorId: input.actor.id,
    actorEmail: input.actor.email,
    action: "billing.emi.attach",
    entityType: "lead",
    entityId: input.leadId,
    newValue: `${partner.name} DO ${doNumber} ₹${financed.toFixed(2)}`,
    meta: { doId: id, revise: !!input.revise },
  });
  return { id, created: true };
}

/// A verifier checks the readable DO against the patient and amount, and confirms it.
/// That — not a loan approval, not the lender's deposit — is EMI confirmation (PAY08):
/// it creates one confirmed EMI payment for the financed amount, with the lender
/// settlement pending. Idempotent: verifying again returns the original payment.
export async function verifyDeliveryOrder(input: {
  doId: string;
  checks: { readable: boolean; patientMatches: boolean; amountMatches: boolean };
  actor: Actor;
}): Promise<{ paymentId: string; created: boolean }> {
  const d = await prisma.emiDeliveryOrder.findUnique({ where: { id: input.doId }, include: { partner: true, payment: { select: { id: true } } } });
  if (!d) throw new BillingError("Delivery Order not found");
  if (d.status === "verified" && d.payment) return { paymentId: d.payment.id, created: false };
  if (d.status !== "pending") throw new BillingError(`This DO is ${d.status}`);
  const { readable, patientMatches, amountMatches } = input.checks;
  if (!readable || !patientMatches || !amountMatches) {
    throw new BillingError("Confirm the DO is readable and its patient and amount match — otherwise reject it with the reason");
  }
  const paymentId = await prisma.$transaction(async (tx) => {
    const claimed = await tx.emiDeliveryOrder.updateMany({
      where: { id: d.id, status: "pending" },
      data: { status: "verified", verifiedById: input.actor.id ?? null, verifiedAt: new Date() },
    });
    if (claimed.count === 0) throw new BillingError("Someone else just changed this DO — refresh");
    const src = await tx.paymentSource.create({
      data: {
        idempotencyKey: `emi-do:${d.id}`,
        leadId: d.leadId,
        entityId: d.entityId,
        branchId: d.branchId,
        currency: d.currency,
        mode: "emi",
        purpose: d.purpose,
        amount: d.financedAmount,
        payerName: d.payerName,
        payerRelation: "lender",
        businessDate: d.doDate,
        reference: `${d.partner.code} DO ${d.doNumber}`,
        referenceKey: refKey(d.entityId, "emi", `${d.partner.code}:${d.doNumber}`),
        status: "pending",
        evidenceNote: d.useRestrictions ? `DO restrictions: ${d.useRestrictions}` : null,
        attachmentId: d.attachmentId,
        emiDoId: d.id,
        recordedById: input.actor.id ?? null,
      },
    });
    await confirmInTx(tx, src.id, { basis: "emi_do", settlementStatus: "pending" }, input.actor);
    return src.id;
  });
  await writeAudit({
    actorId: input.actor.id,
    actorEmail: input.actor.email,
    action: "billing.emi.verify",
    entityType: "lead",
    entityId: d.leadId,
    newValue: `${d.partner.name} DO ${d.doNumber} ₹${d.financedAmount.toFixed(2)}`,
    meta: { doId: d.id, paymentId, checks: input.checks },
  });
  return { paymentId, created: true };
}

export async function rejectDeliveryOrder(input: { doId: string; reason: string; actor: Actor }): Promise<void> {
  const reason = input.reason?.trim();
  if (!reason) throw new BillingError("Say why the DO is rejected (unreadable, patient or amount mismatch, cancelled …)");
  const d = await prisma.emiDeliveryOrder.findUnique({ where: { id: input.doId } });
  if (!d) throw new BillingError("Delivery Order not found");
  const res = await prisma.emiDeliveryOrder.updateMany({ where: { id: d.id, status: "pending" }, data: { status: "rejected", rejectedReason: reason } });
  if (res.count === 0) throw new BillingError(`Only a pending DO can be rejected (this one is ${d.status})`);
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.emi.reject", entityType: "lead", entityId: d.leadId, reason, meta: { doId: d.id } });
}

// ── Read models ───────────────────────────────────────────────────────

export type MoneyBalance = { credited: string; used: string; held: string; refunded: string; reversed: string; available: string };

function view(b: Balance): MoneyBalance {
  return {
    credited: b.credited.toFixed(2),
    used: b.used.toFixed(2),
    held: b.held.toFixed(2),
    refunded: b.refunded.toFixed(2),
    reversed: b.reversed.toFixed(2),
    available: b.available.toFixed(2),
  };
}

export type PaymentLine = {
  id: string;
  mode: string;
  purpose: string;
  amount: string;
  /// Set on a record that received this payment's money by an approved transfer
  /// (PKG12): `amount` is then only the part that landed on that record.
  transferredFrom?: string;
  payerName: string;
  payerRelation: string | null;
  businessDate: string;
  reference: string | null;
  status: string;
  basis: string | null;
  settlementStatus: string;
  branchName: string;
  entityCode: string;
  recordedAt: string;
  confirmedAt: string | null;
  rejectedReason: string | null;
  evidenceNote: string | null;
  attachmentId: string | null;
};

export type PrepaidRecordView = {
  id: string;
  businessDate: string;
  entityCode: string;
  entityGstin: string;
  currency: string;
  balance: MoneyBalance;
  lines: PaymentLine[];
  quoteIds: string[];
};

export type DoView = {
  id: string;
  partnerName: string;
  doNumber: string;
  revision: number;
  doDate: string;
  financedAmount: string;
  purpose: string;
  payerName: string;
  useRestrictions: string | null;
  status: string;
  rejectedReason: string | null;
  attachmentId: string;
  createdAt: string;
};

export type PatientMoney = {
  leadId: string;
  name: string;
  phone: string;
  /// The permanent patient ID (Lead.uhid).
  uhid: string;
  records: PrepaidRecordView[];
  /// Confirmed bill payments not yet applied to an invoice.
  directUnapplied: { portionId: string; line: PaymentLine; available: string }[];
  pending: PaymentLine[];
  other: PaymentLine[];
  deliveryOrders: DoView[];
  /// Available prepaid per entity (a different GSTIN is a different pot — PKG12).
  availableByEntity: { entityCode: string; available: string }[];
};

type SourceRow = Prisma.PaymentSourceGetPayload<{ include: { branch: { select: { name: true } }; entity: { select: { code: true } } } }>;

function line(s: SourceRow): PaymentLine {
  return {
    id: s.id,
    mode: s.mode,
    purpose: s.purpose,
    amount: s.amount.toFixed(2),
    payerName: s.payerName,
    payerRelation: s.payerRelation,
    businessDate: keyOfDateColumn(s.businessDate),
    reference: s.reference,
    status: s.status,
    basis: s.basis,
    settlementStatus: s.settlementStatus,
    branchName: s.branch.name,
    entityCode: s.entity.code,
    recordedAt: s.recordedAt.toISOString(),
    confirmedAt: s.confirmedAt?.toISOString() ?? null,
    rejectedReason: s.rejectedReason,
    evidenceNote: s.evidenceNote,
    attachmentId: s.attachmentId,
  };
}

/// Everything about one patient's money, read from the ledger (G08, ENO15).
export async function patientMoney(leadId: string): Promise<PatientMoney | null> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { id: true, name: true, phone: true, uhid: true } });
  if (!lead) return null;
  const [sources, records, dos] = await Promise.all([
    prisma.paymentSource.findMany({
      where: { leadId },
      orderBy: [{ businessDate: "desc" }, { recordedAt: "desc" }],
      include: { branch: { select: { name: true } }, entity: { select: { code: true } }, portions: { select: { id: true, recordId: true, purpose: true, amount: true } } },
    }),
    prisma.prepaidRecord.findMany({
      where: { leadId },
      orderBy: { businessDate: "desc" },
      include: { entity: { select: { code: true, gstin: true } }, quoteLinks: { where: { removedAt: null }, select: { quoteId: true } } },
    }),
    prisma.emiDeliveryOrder.findMany({ where: { leadId }, orderBy: { createdAt: "desc" }, include: { partner: { select: { name: true } } } }),
  ]);
  const bal = await recordBalances(records.map((r) => r.id));
  const directPortions = sources.filter((s) => s.status === "confirmed").flatMap((s) => s.portions.filter((p) => p.purpose === "direct").map((p) => ({ p, s })));
  const directMap = await directLeft(directPortions.map((x) => x.p.id));

  const recordViews: PrepaidRecordView[] = records.map((r) => ({
    id: r.id,
    businessDate: keyOfDateColumn(r.businessDate),
    entityCode: r.entity.code,
    entityGstin: r.entity.gstin,
    currency: r.currency,
    balance: view(bal.get(r.id)!),
    lines: sources
      .filter((s) => s.portions.some((p) => p.recordId === r.id))
      .map((s) => {
        if (s.entityId === r.entityId) return line(s);
        const landed = s.portions.filter((p) => p.recordId === r.id).reduce((a, p) => a.plus(p.amount), new D(0));
        return { ...line(s), amount: landed.toFixed(2), transferredFrom: s.entity.code };
      }),
    quoteIds: r.quoteLinks.map((q) => q.quoteId),
  }));

  const byEntity = new Map<string, Prisma.Decimal>();
  for (const r of recordViews) byEntity.set(r.entityCode, (byEntity.get(r.entityCode) ?? new D(0)).plus(r.balance.available));

  return {
    leadId: lead.id,
    name: lead.name,
    phone: lead.phone,
    uhid: lead.uhid,
    records: recordViews,
    // A direct portion isn't prepaid money — it never enters the prepaid ledger. It waits
    // whole until an invoice applies it (Phase 3 tracks that application on the invoice).
    directUnapplied: directPortions
      .map(({ p, s }) => ({ portionId: p.id, line: line(s), available: (directMap.get(p.id) ?? new D(0)).toFixed(2) }))
      .filter((x) => Number(x.available) > 0),
    pending: sources.filter((s) => s.status === "pending").map(line),
    other: sources.filter((s) => s.status === "failed" || s.status === "rejected").map(line),
    deliveryOrders: dos.map((d) => ({
      id: d.id,
      partnerName: d.partner.name,
      doNumber: d.doNumber,
      revision: d.revision,
      doDate: keyOfDateColumn(d.doDate),
      financedAmount: d.financedAmount.toFixed(2),
      purpose: d.purpose,
      payerName: d.payerName,
      useRestrictions: d.useRestrictions,
      status: d.status,
      rejectedReason: d.rejectedReason,
      attachmentId: d.attachmentId,
      createdAt: d.createdAt.toISOString(),
    })),
    availableByEntity: [...byEntity.entries()].map(([entityCode, v]) => ({ entityCode, available: v.toFixed(2) })),
  };
}

export type QueueRow = PaymentLine & { leadId: string; patientName: string };

/// The Accounts work list (PAY15 in part): transfers awaiting bank verification, DOs
/// awaiting verification, and confirmed POS/EMI amounts awaiting bank settlement — kept
/// apart, because the last group can already cover a bill.
export async function paymentQueue(filter: { entityId?: string | null } = {}) {
  const where = filter.entityId ? { entityId: filter.entityId } : {};
  const include = { branch: { select: { name: true } }, entity: { select: { code: true } }, lead: { select: { name: true } } } as const;
  const [unverified, awaitingSettlement, recent, dos] = await Promise.all([
    prisma.paymentSource.findMany({ where: { ...where, status: "pending" }, orderBy: { recordedAt: "asc" }, include }),
    prisma.paymentSource.findMany({ where: { ...where, status: "confirmed", settlementStatus: "pending" }, orderBy: { businessDate: "asc" }, include }),
    prisma.paymentSource.findMany({ where: { ...where, status: { in: ["confirmed", "failed", "rejected"] } }, orderBy: { recordedAt: "desc" }, take: 50, include }),
    prisma.emiDeliveryOrder.findMany({
      where: { ...where, status: "pending" },
      orderBy: { createdAt: "asc" },
      include: { partner: { select: { name: true } }, lead: { select: { name: true } } },
    }),
  ]);
  const q = (rows: (SourceRow & { lead: { name: string } })[]): QueueRow[] => rows.map((s) => ({ ...line(s), leadId: s.leadId, patientName: s.lead.name }));
  return {
    unverified: q(unverified),
    awaitingSettlement: q(awaitingSettlement),
    recent: q(recent),
    deliveryOrders: dos.map((d) => ({
      id: d.id,
      leadId: d.leadId,
      patientName: d.lead.name,
      partnerName: d.partner.name,
      doNumber: d.doNumber,
      revision: d.revision,
      doDate: keyOfDateColumn(d.doDate),
      financedAmount: d.financedAmount.toFixed(2),
      payerName: d.payerName,
      createdAt: d.createdAt.toISOString(),
      attachmentId: d.attachmentId,
    })),
  };
}

/// Does this lead have any money history? Lead delete and merge refuse when it does
/// (ENO08): a payment, a prepaid record or a DO must never disappear with a lead.
export async function leadHasMoney(leadId: string): Promise<boolean> {
  const counts = await Promise.all([
    prisma.paymentSource.count({ where: { leadId } }),
    prisma.emiDeliveryOrder.count({ where: { leadId } }),
    prisma.billingInvoice.count({ where: { leadId } }),
    prisma.patientPackage.count({ where: { leadId } }),
    prisma.billingPreview.count({ where: { leadId } }),
  ]);
  return counts.some((n) => n > 0);
}
