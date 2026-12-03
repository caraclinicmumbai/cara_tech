import { requireCapability } from "@/lib/authz";
import { prisma } from "@/lib/prisma";
import { istDateKey } from "@/lib/datetime";
import { billingReport } from "@/lib/billing/reports";
import { MODE_LABELS } from "@/lib/billing/payments";

export const dynamic = "force-dynamic";

// Billing reports (§3.4 ENO10, "Report definitions"). Each block says what it counts and by
// which date, so a quote is never read as money and a bank match is never read as a new
// payment. Route-guarded to billing.reports.

const inr = (v: string | number) => `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const KIND: Record<string, string> = {
  replacement_residual: "Replacement residuals",
  reversal_after_use: "Reversals of spent money",
  settlement_difference: "Settlement differences",
  unidentified_deposit: "Unidentified deposits",
};

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="cara-stat">
      <div className="cara-label">{label}</div>
      <div className="cara-stat-value">{value}</div>
      {hint && <div className="cara-note">{hint}</div>}
    </div>
  );
}

export default async function BillingReportsPage({ searchParams }: { searchParams: Promise<{ [k: string]: string | string[] | undefined }> }) {
  await requireCapability("billing.reports");
  const sp = await searchParams;
  const today = istDateKey(new Date());
  const valid = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
  const from = valid(sp.from) ?? `${today.slice(0, 8)}01`;
  const to = valid(sp.to) ?? today;
  const entities = await prisma.billingEntity.findMany({ orderBy: { code: "asc" }, select: { id: true, code: true } });
  const entityId = typeof sp.entity === "string" && entities.some((e) => e.id === sp.entity) ? sp.entity : null;
  const r = await billingReport({ from, to, entityId });
  const qs = new URLSearchParams({ from, to, ...(entityId ? { entityId } : {}) }).toString();

  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <div className="cara-eyebrow">Billing</div>
        <h1 className="cara-title">Money reports</h1>
        <form action="/billing/reports" className="flex flex-wrap items-end gap-2">
          <label className="space-y-1">
            <span className="cara-label">From</span>
            <input type="date" name="from" defaultValue={from} className="cara-input w-40!" />
          </label>
          <label className="space-y-1">
            <span className="cara-label">To</span>
            <input type="date" name="to" defaultValue={to} className="cara-input w-40!" />
          </label>
          <label className="space-y-1">
            <span className="cara-label">GSTIN</span>
            <select name="entity" defaultValue={entityId ?? ""} className="cara-select w-44!">
              <option value="">All</option>
              {entities.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.code}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" className="cara-btn cara-btn-primary">
            Show
          </button>
          <a href={`/api/billing/export?${qs}`} className="cara-btn">
            Export invoices (CSV)
          </a>
        </form>
      </div>

      <div className="cara-card space-y-3 p-5">
        <div className="cara-sec-hd">Collections — confirmed patient payments, by the date they were paid</div>
        <div className="flex flex-wrap gap-3">
          <Stat label="Collected" value={inr(r.collections.total)} hint={`${r.collections.count} payments`} />
          <Stat label="In the bank" value={inr(r.collections.inBank)} hint="cash, verified transfers, settled cards/EMI" />
          <Stat label="Card — awaiting deposit" value={inr(r.collections.cardAwaitingDeposit)} />
          <Stat label="EMI — lender receivable" value={inr(r.collections.lenderReceivable)} />
        </div>
        <p className="cara-note">
          Paying a bill from prepaid money is not a collection, and a later bank deposit is not one either.
          {r.collections.latePosted > 0 && ` ${r.collections.latePosted} payment(s) dated in a closed period were posted in the open one.`}
        </p>
        <div className="flex flex-wrap gap-6 text-sm">
          <div>
            {r.collections.byMode.map((m) => (
              <div key={m.mode}>
                {MODE_LABELS[m.mode] ?? m.mode}: {inr(m.amount)}
              </div>
            ))}
          </div>
          <div>
            {r.collections.byBranch.map((b) => (
              <div key={b.branch}>
                {b.branch}: {inr(b.amount)}
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="cara-card cara-scroll-x space-y-3 p-5">
        <div className="cara-sec-hd">Invoices & GST — issued in the range</div>
        <div className="flex flex-wrap gap-3">
          <Stat label="Invoiced" value={inr(r.invoices.issuedTotal)} hint={`${r.invoices.issuedCount} invoices`} />
          <Stat label="Cancelled (approved in range)" value={inr(r.invoices.cancelledTotal)} hint={`${r.invoices.cancelledCount}`} />
          <Stat label="Net sales" value={inr(r.invoices.netSales)} hint="cancellations excluded once" />
        </div>
        <table className="cara-table">
          <thead>
            <tr>
              <th>GST rate</th>
              <th className="text-right">Taxable</th>
              <th className="text-right">CGST</th>
              <th className="text-right">SGST</th>
              <th className="text-right">IGST</th>
              <th className="text-right">Total</th>
            </tr>
          </thead>
          <tbody>
            {r.invoices.rates.map((g) => (
              <tr key={g.rate}>
                <td>{g.rate}%</td>
                <td className="text-right">{inr(g.taxable)}</td>
                <td className="text-right">{inr(g.cgst)}</td>
                <td className="text-right">{inr(g.sgst)}</td>
                <td className="text-right">{inr(g.igst)}</td>
                <td className="text-right">{inr(g.gross)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="cara-note">Cancelling an invoice here doesn&apos;t change GST already reported — that needs Accounts&apos; statutory adjustment.</p>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="cara-card space-y-3 p-5">
          <div className="cara-sec-hd">Treatment delivered vs still to deliver</div>
          <div className="flex flex-wrap gap-3">
            <Stat label="Delivered in range" value={inr(r.revenue.delivered)} hint="signed sessions, before GST" />
            <Stat label="Still to deliver (now)" value={inr(r.revenue.deferredActive)} />
          </div>
          {Number(r.revenue.deferredStopped) > 0 && <p className="cara-note">{inr(r.revenue.deferredStopped)} of stopped packages is unresolved — for Accounts, not income or refund.</p>}
          {r.revenue.byItem.map((i) => (
            <div key={i.item} className="text-sm">
              {i.item}: {i.units} session(s) · {inr(i.value)}
            </div>
          ))}
        </div>
        <div className="cara-card space-y-3 p-5">
          <div className="cara-sec-hd">Prepaid money held for patients (now)</div>
          <div className="flex flex-wrap gap-3">
            <Stat label="Available" value={inr(r.prepaid.available)} />
            <Stat label="Reserved" value={inr(r.prepaid.held)} hint="refunds under review, open bills" />
          </div>
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="cara-card space-y-2 p-5 text-sm">
          <div className="cara-sec-hd">Card & lender clearing</div>
          <div>Deposits matched in range: {inr(r.clearing.matchedNet)} (patients paid {inr(r.clearing.matchedGross)}, fees {inr(r.clearing.matchedFees)})</div>
          {Number(r.clearing.unexplained) !== 0 && <div className="text-danger">Unexplained: {inr(r.clearing.unexplained)}</div>}
          <div>Waiting for the bank now: cards {inr(r.clearing.pendingCard)} · lenders {inr(r.clearing.pendingLender)}</div>
        </div>
        <div className="cara-card space-y-2 p-5 text-sm">
          <div className="cara-sec-hd">Refunds, reversals, open items</div>
          <div>
            Unused-advance refunds paid: {inr(r.refunds.total)} ({r.refunds.count})
          </div>
          <div>
            Reversed by banks: {inr(r.reversals.total)} {Number(r.reversals.uncovered) > 0 && <span className="text-danger">({inr(r.reversals.uncovered)} already spent)</span>}
          </div>
          {r.exceptions.map((e) => (
            <div key={e.kind}>
              Open — {KIND[e.kind] ?? e.kind}: {e.count} ({inr(e.amount)})
            </div>
          ))}
        </div>
      </div>

      {r.quoteVsFinal.length > 0 && (
        <div className="cara-card cara-scroll-x space-y-3 p-5">
          <div className="cara-sec-hd">Quoted vs billed</div>
          <table className="cara-table">
            <thead>
              <tr>
                <th>Invoice</th>
                <th>Treatment</th>
                <th className="text-right">Quoted (estimate)</th>
                <th className="text-right">Billed</th>
              </tr>
            </thead>
            <tbody>
              {r.quoteVsFinal.map((q) => (
                <tr key={q.number}>
                  <td className="font-mono">{q.number}</td>
                  <td>{q.treatment}</td>
                  <td className="text-right">{q.quoted != null ? inr(q.quoted) : "—"}</td>
                  <td className="text-right">{inr(q.billed)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="cara-note">A quote is an estimate — never counted as money.</p>
        </div>
      )}
    </div>
  );
}
