// The POS checkout (§3.4): take the money for a bill and issue its invoice in one step.
//
// Nothing new happens to the money here — it is the same three things the desk could do
// by hand, in order: record each payment as a bill payment (recordPayment), choose what
// pays for the bill (setFunding), issue the invoice (issueInvoice). Every rule those
// enforce still applies: the cash limit, POS references, discount approval, the
// calculation the person saw (its hash), full coverage, one invoice per bill.
//
// Order matters. Everything that could stop the invoice is checked BEFORE any money is
// recorded, so a refused checkout normally leaves nothing behind. Each payment carries
// an idempotency key derived from the checkout's own key, so a double click or a retry
// records it once. If something does fail after a payment is in, that payment is a
// confirmed, unused bill payment — it shows as money the patient already has, and the
// next attempt uses it.
//
// A UPI or bank transfer isn't money until Accounts finds it in the bank (PAY02). It's
// recorded, the bill waits under Bills in progress, and the invoice is issued once it's
// verified — from this same screen.
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { BillingError } from "@/lib/billing/errors";
import { loadBill, setFunding, issueInvoice, type FundingChoice } from "@/lib/billing/bills";
import { recordPayment } from "@/lib/billing/payments";
import type { Actor } from "@/lib/billing/ledger";

const D = Prisma.Decimal;
/// The modes the desk takes at the counter, in the order they're recorded. An EMI comes
/// with a lender's Delivery Order and is taken on the patient's money page.
const ORDER = { cash: 0, card_pos: 1, upi: 2, bank_transfer: 3 } as const;

export type Tender = {
  mode: "cash" | "card_pos" | "upi" | "bank_transfer";
  amount: string;
  reference?: string | null;
  /// Card only: the desk ticked that the terminal showed Successful.
  posSuccessful?: boolean;
};

export type CheckoutResult =
  | { status: "issued"; invoiceId: string; number: string }
  | { status: "awaiting_verification"; pending: number };

function money(raw: string, what: string): Prisma.Decimal {
  const s = String(raw ?? "").trim().replace(/,/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new BillingError(`${what} must be in rupees, up to 2 decimals`);
  return new D(s);
}

export async function checkout(input: {
  previewId: string;
  /// The calculation on screen — the bill must not have changed underneath.
  expectedHash: string;
  /// One per checkout attempt on screen; payments and the invoice key off it.
  operationKey: string;
  /// Money the patient already has (prepaid, or an unused bill payment) to use.
  existing: FundingChoice[];
  /// Money taken now.
  tenders: Tender[];
  actor: Actor;
}): Promise<CheckoutResult> {
  const done = await prisma.billingInvoice.findUnique({ where: { previewId: input.previewId }, select: { id: true, number: true } });
  if (done) return { status: "issued", invoiceId: done.id, number: done.number };

  const bill = await loadBill(input.previewId);
  if (!bill) throw new BillingError("Bill not found");
  if (bill.status !== "draft") throw new BillingError("This bill was abandoned");
  if (bill.correction) throw new BillingError("A replacement bill is paid from the cancelled invoice's money — finish it on the bill page");
  if (!bill.calc || bill.calc.hash !== input.expectedHash) throw new BillingError("The bill changed since you reviewed it — check the total again");
  if (bill.otherBlockers.length) throw new BillingError(bill.otherBlockers[0]);

  // ── Check the money adds up before recording any of it ──
  const total = new D(bill.calc.grandTotal);
  const existing = input.existing.filter((c) => money(c.amount, "Amount").greaterThan(0));
  for (const c of existing) {
    const id = c.kind === "prepaid" ? c.recordId : c.portionId;
    const o = bill.options.find((x) => x.kind === c.kind && x.id === id);
    if (!o) throw new BillingError("Some of the patient's money shown is no longer available — reload and try again");
    if (money(c.amount, "Amount").greaterThan(o.available)) throw new BillingError(`Only ₹${o.available} is available on ${o.label}`);
  }
  const tenders = input.tenders.filter((t) => money(t.amount, "Amount").greaterThan(0));
  for (const t of tenders) {
    if (!(t.mode in ORDER)) throw new BillingError("Choose how each payment was made");
    if (t.mode !== "cash" && !t.reference?.trim()) {
      throw new BillingError(t.mode === "card_pos" ? "Enter the POS transaction reference" : "Enter the UTR / transaction reference");
    }
    if (t.mode === "card_pos" && !t.posSuccessful) throw new BillingError("Only a card payment the terminal showed as Successful can pay a bill");
  }
  const sum = (xs: { amount: string }[]) => xs.reduce((s, x) => s.plus(money(x.amount, "Amount")), new D(0));
  const covered = sum(existing).plus(sum(tenders));
  if (covered.lessThan(total)) throw new BillingError(`₹${total.minus(covered).toFixed(2)} still to pay`);
  if (covered.greaterThan(total)) {
    throw new BillingError(`That's ₹${covered.minus(total).toFixed(2)} more than the bill — take only the bill amount (record anything extra as an advance on the patient's money page)`);
  }

  // ── Record the payments: cash first, so the cash-limit check fails before anything else lands ──
  const lead = await prisma.lead.findUniqueOrThrow({ where: { id: bill.leadId }, select: { name: true } });
  const recorded: { id: string; status: string; amount: string }[] = [];
  for (const [i, t] of [...tenders].sort((a, b) => ORDER[a.mode] - ORDER[b.mode]).entries()) {
    const r = await recordPayment({
      idempotencyKey: `pos:${input.operationKey}:${i}`,
      leadId: bill.leadId,
      branchId: bill.branchId,
      mode: t.mode,
      purpose: "direct",
      amount: t.amount,
      payerName: lead.name,
      payerRelation: "self",
      reference: t.reference?.trim() || null,
      posResult: t.mode === "card_pos" ? "successful" : null,
      actor: input.actor,
    });
    recorded.push({ id: r.id, status: r.status, amount: t.amount });
  }

  const pending = recorded.filter((r) => r.status !== "confirmed").length;
  if (pending) return { status: "awaiting_verification", pending };

  // ── Choose what pays, then issue ──
  const portions = await prisma.fundingPortion.findMany({
    where: { sourceId: { in: recorded.map((r) => r.id) }, purpose: "direct" },
    select: { id: true, sourceId: true },
  });
  const fresh: FundingChoice[] = recorded.map((r) => {
    const p = portions.find((x) => x.sourceId === r.id);
    if (!p) throw new BillingError("A payment didn't confirm — check it on the patient's money page");
    return { kind: "direct", portionId: p.id, amount: r.amount };
  });
  // A retried checkout may list a payment it already recorded as existing money too.
  const freshIds = new Set(fresh.map((f) => f.portionId));
  const choices = [...existing.filter((c) => c.kind !== "direct" || !freshIds.has(c.portionId!)), ...fresh];
  await setFunding(bill.id, choices);
  const inv = await issueInvoice({ previewId: bill.id, expectedHash: input.expectedHash, operationKey: `pos:${input.operationKey}`, actor: input.actor });
  return { status: "issued", invoiceId: inv.invoiceId, number: inv.number };
}
