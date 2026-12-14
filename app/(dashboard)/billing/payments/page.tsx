import Link from "next/link";
import { requireCapability } from "@/lib/authz";
import { can } from "@/lib/rbac";
import { prisma } from "@/lib/prisma";
import { istDateKey, formatIst } from "@/lib/datetime";
import { paymentQueue, MODE_LABELS, BASIS_LABELS } from "@/lib/billing/payments";
import { invoicesForPayments } from "@/lib/billing/unbilled";
import { VerifyTransfer, VerifyDo } from "@/components/billing/PaymentReview";
import { phoneFor } from "@/lib/phoneMask";

export const dynamic = "force-dynamic";

// The payments desk (§3.4): find a patient to take money, and the Accounts work list —
// transfers waiting for bank verification, Delivery Orders waiting for a verifier, and
// confirmed POS/EMI amounts still awaiting bank settlement. "Unconfirmed" and "confirmed,
// awaiting settlement" are deliberately separate lists: the second can already cover a
// bill (PAY15).

function inr(v: string | number): string {
  return `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function waited(iso: string): string {
  const h = Math.floor((Date.now() - new Date(iso).getTime()) / 3_600_000);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

export default async function PaymentsPage({ searchParams }: { searchParams: Promise<{ [k: string]: string | string[] | undefined }> }) {
  const user = await requireCapability("billing.prepaid.view");
  const sp = await searchParams;
  const q = typeof sp.q === "string" ? sp.q.trim() : "";
  const canVerify = can(user.role, "billing.payment.verify");
  const canVerifyDo = can(user.role, "billing.emi.verify");
  const canSell = can(user.role, "billing.bill");
  const today = istDateKey(new Date());

  const digits = q.replace(/\D/g, "");
  const [found, queue] = await Promise.all([
    q.length >= 2
      ? prisma.lead.findMany({
          where: {
            deletedAt: null,
            OR: [{ name: { contains: q, mode: "insensitive" } }, ...(digits.length >= 4 ? [{ phone: { contains: digits.slice(-10) } }] : [])],
          },
          orderBy: { updatedAt: "desc" },
          take: 20,
          select: { id: true, name: true, phone: true, email: true },
        })
      : Promise.resolve([]),
    paymentQueue(),
  ]);
  // A payment alone has no invoice number; show the one its money went to, if any.
  const invoicedBy = await invoicesForPayments(queue.recent.map((p) => p.id));

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <div className="cara-eyebrow">Billing</div>
        <h1 className="cara-title">Payments</h1>
        <p className="cara-note">Find the patient to take a payment, an advance or an EMI DO. Accounts verifies transfers and DOs below.</p>
      </div>

      {canSell && (
        <div className="cara-callout cara-callout-info flex flex-wrap items-center justify-between gap-3 text-sm">
          <span>Selling a service or package? New sale adds the items, takes the payment and issues the invoice on one screen.</span>
          <Link href="/billing/pos" className="cara-btn cara-btn-primary">
            New sale
          </Link>
        </div>
      )}

      <div className="cara-card space-y-3 p-5">
        <form action="/billing/payments" className="flex gap-2">
          <input name="q" defaultValue={q} placeholder="Patient name or phone" className="cara-input w-80!" autoFocus />
          <button type="submit" className="cara-btn cara-btn-primary">
            Find patient
          </button>
        </form>
        {q.length >= 2 && found.length === 0 && <p className="cara-note">No patient matches “{q}”. Register them as a walk-in first.</p>}
        {found.length > 0 && (
          <ul className="divide-y divide-black/5 text-sm dark:divide-white/10">
            {found.map((l) => (
              <li key={l.id} className="py-2">
                <Link href={`/billing/patients/${l.id}`} className="underline">
                  {l.name}
                </Link>{" "}
                <span className="cara-note">
                  {phoneFor(user.role, l.phone)}
                  {l.email ? ` · ${l.email}` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
        <p className="cara-note">Same phone, different people: pick the patient the treatment is for — the payer is recorded separately.</p>
      </div>

      <div className="cara-card space-y-3 p-5">
        <div className="cara-sec-hd">
          Waiting for bank verification <span className="cara-note">({queue.unverified.length})</span>
        </div>
        {queue.unverified.length === 0 && <p className="cara-note">Nothing waiting.</p>}
        {queue.unverified.map((p) => (
          <div key={p.id} className="space-y-1 border-t border-black/10 pt-2 dark:border-white/10">
            <div className="text-sm">
              <Link href={`/billing/patients/${p.leadId}`} className="underline">
                {p.patientName}
              </Link>{" "}
              · {MODE_LABELS[p.mode]} <strong>{inr(p.amount)}</strong> · <span className="font-mono">{p.reference}</span>
              <span className="cara-note">
                {" "}
                · claimed {p.businessDate} · {p.branchName} ({p.entityCode}) · waiting {waited(p.recordedAt)}
                {p.evidenceNote ? ` · ${p.evidenceNote}` : ""}
                {p.attachmentId && (
                  <>
                    {" · "}
                    <a className="underline" href={`/api/billing/attachments/${p.attachmentId}`} target="_blank" rel="noreferrer">
                      proof
                    </a>
                  </>
                )}
              </span>
            </div>
            {canVerify && <VerifyTransfer paymentId={p.id} leadId={p.leadId} claimedDate={p.businessDate} today={today} />}
          </div>
        ))}
      </div>

      <div className="cara-card space-y-3 p-5">
        <div className="cara-sec-hd">
          EMI Delivery Orders to verify <span className="cara-note">({queue.deliveryOrders.length})</span>
        </div>
        {queue.deliveryOrders.length === 0 && <p className="cara-note">Nothing waiting.</p>}
        {queue.deliveryOrders.map((d) => (
          <div key={d.id} className="space-y-1 border-t border-black/10 pt-2 dark:border-white/10">
            <div className="text-sm">
              <Link href={`/billing/patients/${d.leadId}`} className="underline">
                {d.patientName}
              </Link>{" "}
              · {d.partnerName} DO <span className="font-mono">{d.doNumber}</span>
              {d.revision > 1 && ` rev ${d.revision}`} · <strong>{inr(d.financedAmount)}</strong>
              <span className="cara-note">
                {" "}
                · DO date {d.doDate} · borrower {d.payerName} · waiting {waited(d.createdAt)} ·{" "}
                <a className="underline" href={`/api/billing/attachments/${d.attachmentId}`} target="_blank" rel="noreferrer">
                  open DO
                </a>
              </span>
            </div>
            {canVerifyDo && <VerifyDo doId={d.id} leadId={d.leadId} />}
          </div>
        ))}
      </div>

      <div className="cara-card space-y-3 p-5">
        <div className="cara-sec-hd">
          Confirmed — awaiting bank settlement <span className="cara-note">({queue.awaitingSettlement.length})</span>
        </div>
        <p className="cara-note">
          These already count as paid (a Successful POS or a verified DO). They wait for the provider or lender to deposit the
          money; matching the deposit is never a second payment.
        </p>
        {queue.awaitingSettlement.length > 0 && (
          <table className="cara-table">
            <thead>
              <tr>
                <th>Patient</th>
                <th>Mode</th>
                <th>Amount</th>
                <th>Paid</th>
                <th>Reference</th>
                <th>Expected in bank</th>
              </tr>
            </thead>
            <tbody>
              {queue.awaitingSettlement.map((p) => (
                <tr key={p.id}>
                  <td>
                    <Link href={`/billing/patients/${p.leadId}`} className="underline">
                      {p.patientName}
                    </Link>
                  </td>
                  <td>{MODE_LABELS[p.mode]}</td>
                  <td>{inr(p.amount)}</td>
                  <td>{p.businessDate}</td>
                  <td className="font-mono text-xs">{p.reference}</td>
                  <td>{p.mode === "emi" ? "lender settlement" : "next banking day"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="cara-card cara-scroll-x space-y-3 p-5">
        <div className="cara-sec-hd">Recently recorded</div>
        <table className="cara-table">
          <thead>
            <tr>
              <th>Recorded</th>
              <th>Patient</th>
              <th>Mode</th>
              <th>Amount</th>
              <th>For</th>
              <th>Status</th>
              <th>Confirmed by</th>
              <th>Invoice</th>
            </tr>
          </thead>
          <tbody>
            {queue.recent.map((p) => (
              <tr key={p.id}>
                <td className="whitespace-nowrap text-xs">{formatIst(p.recordedAt)}</td>
                <td>
                  <Link href={`/billing/patients/${p.leadId}`} className="underline">
                    {p.patientName}
                  </Link>
                </td>
                <td>{MODE_LABELS[p.mode]}</td>
                <td>{inr(p.amount)}</td>
                <td>{p.purpose === "advance" ? "Advance" : "Bill"}</td>
                <td>{p.status}</td>
                <td className="text-xs">{p.basis ? BASIS_LABELS[p.basis] : p.rejectedReason ?? "—"}</td>
                <td className="whitespace-nowrap text-xs">
                  {(invoicedBy.get(p.id) ?? []).map((i) => (
                    <Link key={i.id} href={`/billing/invoices/${i.id}`} className="mr-2 font-mono underline">
                      {i.number}
                    </Link>
                  ))}
                  {!invoicedBy.get(p.id)?.length &&
                    p.status === "confirmed" &&
                    (canSell ? (
                      <Link href={`/billing/pos?lead=${p.leadId}`} className="underline">
                        not billed yet — make the bill
                      </Link>
                    ) : (
                      <span className="cara-note">not billed yet</span>
                    ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
