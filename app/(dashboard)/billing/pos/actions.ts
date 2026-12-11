"use server";

// POS checkout (§3.4). Preparing the bill uses the ordinary bill actions; this one takes
// the money and issues the invoice. It needs all three of the capabilities the desk would
// use doing it by hand: preparing a bill, recording a payment, issuing an invoice.
import { revalidatePath } from "next/cache";
import { requireCapability } from "@/lib/authz";
import { can } from "@/lib/rbac";
import { prisma } from "@/lib/prisma";
import { logger } from "@/lib/logger";
import { BillingError } from "@/lib/billing/errors";
import { checkout, type Tender } from "@/lib/billing/pos";
import type { FundingChoice } from "@/lib/billing/bills";

type Result = { ok: boolean; error?: string; info?: string; invoiceId?: string; awaiting?: boolean; recorded?: number };

export async function checkoutAction(input: {
  previewId: string;
  expectedHash: string;
  operationKey: string;
  existing: FundingChoice[];
  tenders: Tender[];
}): Promise<Result> {
  const user = await requireCapability("billing.bill");
  if (input.tenders.length && !can(user.role, "billing.payment.record")) return { ok: false, error: "Your role can't record payments" };
  if (!can(user.role, "billing.invoice.issue")) return { ok: false, error: "Your role can't issue invoices" };
  try {
    const r = await checkout({ ...input, actor: { id: user.id ?? null, email: user.email ?? null } });
    revalidatePath("/billing/pos");
    revalidatePath("/billing/invoices");
    if (r.status === "issued") return { ok: true, invoiceId: r.invoiceId, info: `Invoice ${r.number} issued` };
    return {
      ok: true,
      awaiting: true,
      info: "Payment recorded. A UPI or bank transfer counts once Accounts finds it in the bank — the invoice is issued from here after that. The bill waits under Invoices → Bills in progress.",
    };
  } catch (err) {
    // Tell the screen whether any payment went in, so it starts the next attempt clean
    // (that money now shows as the patient's own, ready to use).
    const recorded = await prisma.paymentSource.count({ where: { idempotencyKey: { startsWith: `pos:${input.operationKey}:` } } }).catch(() => 0);
    if (recorded) revalidatePath("/billing/pos");
    if (err instanceof BillingError) {
      return { ok: false, recorded, error: recorded ? `${err.message}. The payment taken so far is saved and listed as the patient's money.` : err.message };
    }
    logger.error(`pos checkout ${input.previewId}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    return { ok: false, recorded, error: "Something went wrong. Reload the page to see what was saved, then try again or tell the admin." };
  }
}
