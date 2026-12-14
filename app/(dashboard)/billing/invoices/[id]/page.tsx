import Link from "next/link";
import { notFound } from "next/navigation";
import { requireCapability } from "@/lib/authz";
import { formatIst } from "@/lib/datetime";
import { loadInvoice } from "@/lib/billing/bills";
import { can } from "@/lib/rbac";
import { correctionsForInvoice } from "@/lib/billing/corrections";
import { CorrectionPanel } from "@/components/billing/CorrectionPanel";
import { deliveriesFor } from "@/lib/billing/delivery";
import { SendInvoice } from "@/components/billing/SendInvoice";
import { phoneFor } from "@/lib/phoneMask";

export const dynamic = "force-dynamic";

// An issued invoice (§3.4 INV06): the frozen snapshot, exactly as issued. Nothing here
// edits it — a wrong invoice is cancelled and replaced (Phase 5), never changed.

const inr = (v: string | number) => `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default async function InvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireCapability("billing.prepaid.view");
  const { id } = await params;
  const inv = await loadInvoice(id);
  if (!inv) notFound();
  const [corrections, deliveries] = await Promise.all([correctionsForInvoice(inv.id), deliveriesFor(inv.id)]);
  const s = inv.snapshot;
  const c = s.calc;
  const igst = c.taxProfile === "igst";

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <Link href={`/billing/patients/${inv.leadId}`} className="cara-note underline">
            ← {s.recipient.name}
          </Link>
          <div className="cara-eyebrow">Tax invoice · {inv.status === "cancelled" ? "cancelled" : inv.status === "cancellation_requested" ? "cancellation requested" : "paid"}</div>
          <h1 className="cara-title font-mono">{s.number}</h1>
          <p className="cara-note">
            Issued {formatIst(s.issuedAt)} · {s.supplier.legalName} · GSTIN <span className="font-mono">{s.supplier.gstin}</span> · place of supply {s.placeOfSupply}
          </p>
        </div>
        <a href={`/api/billing/invoices/${inv.id}/pdf`} target="_blank" rel="noreferrer" className="cara-btn cara-btn-primary">
          Download / print PDF
        </a>
      </div>

      {inv.status === "cancelled" && (
        <div className="cara-callout cara-callout-danger">
          This invoice is <strong>cancelled</strong>. It stays on record exactly as issued, with its number.
          {inv.replacedBy ? (
            <>
              {" "}Replaced by{" "}
              <Link href={`/billing/invoices/${inv.replacedBy.id}`} className="font-mono underline">
                {inv.replacedBy.number}
              </Link>
              .
            </>
          ) : (
            " Its money is held for the replacement."
          )}
        </div>
      )}
      {inv.replaces && (
        <div className="cara-callout cara-callout-info">
          Replaces cancelled invoice{" "}
          <Link href={`/billing/invoices/${inv.replaces.id}`} className="font-mono underline">
            {inv.replaces.number}
          </Link>
          .
        </div>
      )}

      <div className="cara-card cara-scroll-x space-y-3 p-5">
        <div className="cara-sec-hd">Billed to {s.recipient.name}</div>
        <table className="cara-table">
          <thead>
            <tr>
              <th>Item</th>
              <th>HSN/SAC</th>
              <th className="text-right">Qty</th>
              <th className="text-right">Value</th>
              <th className="text-right">Discount</th>
              <th className="text-right">Taxable</th>
              <th className="text-right">GST</th>
              <th className="text-right">Total</th>
            </tr>
          </thead>
          <tbody>
            {c.lines.map((l) => (
              <tr key={l.key}>
                <td>
                  {l.name}
                  <div className="cara-note font-mono">{l.itemCode}</div>
                </td>
                <td className="font-mono text-xs">{l.hsnSac}</td>
                <td className="text-right">{l.quantity}</td>
                <td className="text-right">{inr(l.referenceBase)}</td>
                <td className="text-right">{Number(l.referenceBase) > Number(l.taxableValue) ? inr(Number(l.referenceBase) - Number(l.taxableValue)) : "—"}</td>
                <td className="text-right">{inr(l.taxableValue)}</td>
                <td className="text-right">
                  {inr(l.tax)}
                  <div className="cara-note">{igst ? `IGST ${l.gstRate}%` : `CGST+SGST ${l.gstRate}%`}</div>
                </td>
                <td className="text-right font-medium">{inr(l.gross)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="cara-card space-y-2 p-5 text-sm">
          <div className="cara-sec-hd">Tax by rate</div>
          {c.rateGroups.map((g) => (
            <div key={g.rate} className="flex justify-between">
              <span>{g.rate}% on {inr(g.taxableValue)}</span>
              <span>{igst ? `IGST ${inr(g.igst)}` : `CGST ${inr(g.cgst)} + SGST ${inr(g.sgst)}`}</span>
            </div>
          ))}
          {c.roundOff !== "0.00" && (
            <div className="flex justify-between">
              <span>Round off</span>
              <span>{inr(c.roundOff)}</span>
            </div>
          )}
          <div className="flex justify-between border-t border-black/10 pt-2 text-base font-semibold dark:border-white/10">
            <span>Invoice total</span>
            <span>{inr(c.grandTotal)}</span>
          </div>
          <div className="cara-note">{s.amountInWords}</div>
        </div>
        <div className="cara-card space-y-2 p-5 text-sm">
          <div className="cara-sec-hd">Paid in full by</div>
          {s.funding.map((f, i) => (
            <div key={i} className="flex justify-between gap-3">
              <span>{f.label}</span>
              <span>{inr(f.amount)}</span>
            </div>
          ))}
          <p className="cara-note">Using prepaid money is not a new payment, and no GST is charged on the act of paying from it.</p>
        </div>
      </div>
      {(deliveries.length > 0 || (inv.status !== "cancelled" && can(user.role, "billing.invoice.send"))) && (
        <div className="cara-card space-y-3 p-5">
          <div className="cara-sec-hd">Sent to the patient</div>
          <SendInvoice invoiceId={inv.id} phone={phoneFor(user.role, s.recipient.phone)} deliveries={deliveries} canSend={inv.status !== "cancelled" && can(user.role, "billing.invoice.send")} />
        </div>
      )}
      {(corrections.length > 0 || (inv.status === "issued" && can(user.role, "billing.invoice.cancel.request"))) && (
        <div className="cara-card space-y-3 p-5">
          <div className="cara-sec-hd">Correction</div>
          <CorrectionPanel
            invoiceId={inv.id}
            status={inv.status}
            corrections={corrections}
            canRequest={can(user.role, "billing.invoice.cancel.request")}
            canApprove={can(user.role, "billing.invoice.cancel.approve")}
            canBill={can(user.role, "billing.bill")}
            viewerId={user.id ?? null}
          />
        </div>
      )}
    </div>
  );
}
