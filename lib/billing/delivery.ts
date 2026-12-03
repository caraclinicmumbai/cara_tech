// Sending an issued invoice to the patient on WhatsApp (§3.4 INV12, ENO20).
//
// The PDF is rendered from the frozen snapshot, exactly as the download. Every attempt is
// an InvoiceDelivery row keyed by the operation key the screen generated, so a
// double-click or a retried request sends ONCE; sending again is a separate, explicit
// action (a new key). A cancelled invoice is never sent. Inside the 24-hour window it goes
// as a plain document; outside it needs the approved document template named in
// WHATSAPP_TEMPLATE_INVOICE (language WHATSAPP_TEMPLATE_INVOICE_LANG, default "en"). A
// failed send is listed for Accounts so the patient isn't silently left without a copy.
import { prisma } from "@/lib/prisma";
import { writeAudit } from "@/lib/audit";
import { sendLeadDocument } from "@/lib/messages";
import { loadInvoice } from "@/lib/billing/bills";
import { buildInvoicePdf } from "@/lib/billing/invoicePdf";
import { BillingError } from "@/lib/billing/errors";
import type { Actor } from "@/lib/billing/ledger";

export type DocumentSender = typeof sendLeadDocument;

export async function sendInvoice(
  input: { invoiceId: string; operationKey: string; actor: Actor },
  /// Tests pass a fake — the default really messages the patient's phone.
  send: DocumentSender = sendLeadDocument,
): Promise<{ status: "sent" | "failed" | "sending"; error?: string | null; replay: boolean }> {
  const prior = await prisma.invoiceDelivery.findUnique({ where: { operationKey: input.operationKey } });
  if (prior) return { status: prior.status as "sent" | "failed" | "sending", error: prior.error, replay: true };

  const inv = await loadInvoice(input.invoiceId);
  if (!inv) throw new BillingError("Invoice not found");
  if (inv.status === "cancelled") throw new BillingError("This invoice was cancelled — send its replacement instead");

  // Claim the key first: a concurrent second click loses on the unique key and replays.
  let row;
  try {
    row = await prisma.invoiceDelivery.create({ data: { invoiceId: inv.id, operationKey: input.operationKey, sentById: input.actor.id ?? null } });
  } catch {
    const again = await prisma.invoiceDelivery.findUniqueOrThrow({ where: { operationKey: input.operationKey } });
    return { status: again.status as "sent" | "failed" | "sending", error: again.error, replay: true };
  }

  let error: string | null = null;
  let messageId: string | null = null;
  try {
    const pdf = await buildInvoicePdf(inv.snapshot);
    const tpl = process.env.WHATSAPP_TEMPLATE_INVOICE;
    const res = await send(
      inv.leadId,
      { buffer: pdf, filename: `Invoice-${inv.number.replace(/\//g, "-")}.pdf`, mime: "application/pdf" },
      `Your tax invoice ${inv.number}. Thank you for visiting.`,
      {
        sentBy: input.actor.email ?? undefined,
        fallbackTemplate: tpl ? { name: tpl, lang: process.env.WHATSAPP_TEMPLATE_INVOICE_LANG || "en", bodyParams: [inv.snapshot.recipient.name] } : undefined,
      },
    );
    if (res.ok) messageId = res.message.id;
    else error = res.error;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  const status = error ? "failed" : "sent";
  await prisma.invoiceDelivery.update({ where: { id: row.id }, data: { status, error, messageId } });
  if (error) {
    await prisma.accountsException.create({
      data: {
        kind: "delivery_failed",
        leadId: inv.leadId,
        refType: "invoice_delivery",
        refId: row.id,
        summary: `Invoice ${inv.number} could not be sent on WhatsApp: ${error}. Give the patient a copy another way, or send again.`,
      },
    });
  }
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.invoice.send", entityType: "billing_invoice", entityId: inv.id, newValue: status, reason: error });
  return { status, error, replay: false };
}

export async function deliveriesFor(invoiceId: string) {
  const rows = await prisma.invoiceDelivery.findMany({ where: { invoiceId }, orderBy: { createdAt: "desc" } });
  const users = await prisma.user.findMany({ where: { id: { in: rows.map((r) => r.sentById!).filter(Boolean) } }, select: { id: true, name: true } });
  return rows.map((r) => ({ id: r.id, status: r.status, error: r.error, at: r.createdAt.toISOString(), by: users.find((u) => u.id === r.sentById)?.name ?? null }));
}
