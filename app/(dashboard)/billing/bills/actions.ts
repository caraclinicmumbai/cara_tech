"use server";

// Server Actions for bills and invoices (§3.4 Phase 3). Each re-checks its capability:
// preparing needs `billing.bill`, approving a discount `billing.discount.approve`,
// issuing `billing.invoice.issue` — and the service refuses self-approval regardless.
import { revalidatePath } from "next/cache";
import { requireCapability } from "@/lib/authz";
import { logger } from "@/lib/logger";
import { BillingError } from "@/lib/billing/errors";
import {
  createBill,
  addLine,
  addPackage,
  updateLine,
  removeLine,
  setBillDiscount,
  refreshPrices,
  setFunding,
  approveBill,
  abandonBill,
  issueInvoice,
  type LineEdit,
  type FundingChoice,
} from "@/lib/billing/bills";

type Result = { ok: boolean; error?: string; info?: string };

function fail(err: unknown, context: string): Result {
  if (err instanceof BillingError) return { ok: false, error: err.message };
  logger.error(`${context}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  return { ok: false, error: "Something went wrong — nothing was changed. Try again, or tell the admin." };
}

const actorOf = (u: { id?: string; email?: string | null }) => ({ id: u.id ?? null, email: u.email ?? null });

function refresh(previewId: string) {
  revalidatePath(`/billing/bills/${previewId}`);
}

async function editing<T>(previewId: string, context: string, fn: (actor: ReturnType<typeof actorOf>) => Promise<T>): Promise<Result & { data?: T }> {
  const user = await requireCapability("billing.bill");
  try {
    const data = await fn(actorOf(user));
    refresh(previewId);
    return { ok: true, data };
  } catch (err) {
    return fail(err, context);
  }
}

export async function createBillAction(input: { leadId: string; branchId: string; quoteId?: string | null }): Promise<Result & { id?: string; warning?: string | null }> {
  const user = await requireCapability("billing.bill");
  try {
    const r = await createBill({ ...input, actor: actorOf(user) });
    revalidatePath(`/billing/patients/${input.leadId}`);
    return { ok: true, id: r.id, warning: r.warning };
  } catch (err) {
    return fail(err, `createBill ${input.leadId}`);
  }
}

export async function addLineAction(previewId: string, itemId: string, quantity: string) {
  return editing(previewId, `addLine ${previewId}`, (a) => addLine({ previewId, itemId, quantity, actor: a }));
}

export async function addPackageAction(previewId: string, packageId: string) {
  return editing(previewId, `addPackage ${previewId}`, (a) => addPackage({ previewId, packageId, actor: a }));
}

export async function updateLineAction(previewId: string, lineId: string, edit: LineEdit) {
  return editing(previewId, `updateLine ${lineId}`, (a) => updateLine(lineId, edit, a));
}

export async function removeLineAction(previewId: string, lineId: string) {
  return editing(previewId, `removeLine ${lineId}`, () => removeLine(lineId));
}

export async function setBillDiscountAction(previewId: string, type: "percent" | "amount" | null, value: string | null) {
  return editing(previewId, `billDiscount ${previewId}`, () => setBillDiscount(previewId, type, value));
}

export async function refreshPricesAction(previewId: string) {
  const r = await editing(previewId, `refresh ${previewId}`, (a) => refreshPrices(previewId, a));
  if (r.ok) r.info = r.data?.changed.length ? `Updated: ${r.data.changed.map((c) => `${c.name} ₹${c.from} → ₹${c.to}`).join(", ")}` : "Prices are current";
  return r;
}

export async function setFundingAction(previewId: string, choices: FundingChoice[]) {
  const r = await editing(previewId, `funding ${previewId}`, () => setFunding(previewId, choices));
  if (r.ok) r.info = "Payment selection saved";
  return r;
}

export async function abandonBillAction(previewId: string) {
  return editing(previewId, `abandon ${previewId}`, (a) => abandonBill(previewId, a));
}

export async function approveBillAction(previewId: string, calcHash: string, reason: string): Promise<Result> {
  const user = await requireCapability("billing.discount.approve");
  try {
    await approveBill({ previewId, calcHash, reason: reason.slice(0, 300), actor: actorOf(user) });
    refresh(previewId);
    return { ok: true, info: "Approved" };
  } catch (err) {
    return fail(err, `approve ${previewId}`);
  }
}

export async function issueInvoiceAction(previewId: string, expectedHash: string, operationKey: string): Promise<Result & { invoiceId?: string }> {
  const user = await requireCapability("billing.invoice.issue");
  try {
    const r = await issueInvoice({ previewId, expectedHash, operationKey, actor: actorOf(user) });
    refresh(previewId);
    return { ok: true, invoiceId: r.invoiceId, info: r.created ? `Invoice ${r.number} issued` : `Already issued as ${r.number}` };
  } catch (err) {
    return fail(err, `issue ${previewId}`);
  }
}
