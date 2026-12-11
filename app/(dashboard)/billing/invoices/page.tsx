import Link from "next/link";
import { requireCapability } from "@/lib/authz";
import { prisma } from "@/lib/prisma";
import { formatIst } from "@/lib/datetime";
import { can } from "@/lib/rbac";
import { unbilledMoney } from "@/lib/billing/unbilled";

export const dynamic = "force-dynamic";

// Issued invoices, newest first (§3.4 INV06). Search by number, patient name or phone.
// Above them: money taken that isn't on an invoice yet — a payment alone has no invoice
// number until a bill is made and paid, and that is what people come here looking for.
const inr = (v: string | number) => `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default async function InvoicesPage({ searchParams }: { searchParams: Promise<{ [k: string]: string | string[] | undefined }> }) {
  const user = await requireCapability("billing.prepaid.view");
  const sp = await searchParams;
  const q = typeof sp.q === "string" ? sp.q.trim() : "";
  const digits = q.replace(/\D/g, "");
  const canSell = can(user.role, "billing.bill");
  const [invoices, drafts, unbilled] = await Promise.all([
    prisma.billingInvoice.findMany({
      where: q
        ? {
            OR: [
              { number: { contains: q, mode: "insensitive" } },
              { lead: { name: { contains: q, mode: "insensitive" } } },
              ...(digits.length >= 4 ? [{ lead: { phone: { contains: digits.slice(-10) } } }] : []),
            ],
          }
        : {},
      orderBy: { issuedAt: "desc" },
      take: 100,
      select: { id: true, number: true, issuedAt: true, grandTotal: true, status: true, lead: { select: { name: true } }, entity: { select: { code: true } } },
    }),
    prisma.billingPreview.findMany({
      // A sale started and left with nothing on it isn't a bill in progress.
      where: { status: "draft", lines: { some: {} } },
      orderBy: { updatedAt: "desc" },
      take: 30,
      select: { id: true, updatedAt: true, correctionId: true, lead: { select: { name: true } }, _count: { select: { lines: true } } },
    }),
    unbilledMoney(),
  ]);
  const needle = q.toLowerCase();
  const unbilledShown = q ? unbilled.filter((u) => u.patientName.toLowerCase().includes(needle)) : unbilled;
  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <div className="cara-eyebrow">Billing</div>
        <h1 className="cara-title">Invoices</h1>
        <p className="cara-note">
          An invoice exists only once its bill is made and paid in full. Taking a payment alone doesn&apos;t create one — use <strong>New sale</strong> to add the
          services, take the payment and issue the invoice together.
        </p>
      </div>

      {unbilledShown.length > 0 && (
        <div className="cara-card cara-scroll-x space-y-3 p-5">
          <div className="cara-sec-hd">
            Paid, not yet invoiced <span className="cara-note">({unbilledShown.length})</span>
          </div>
          <p className="cara-note">Money taken that isn&apos;t on an invoice yet. Make the bill to issue the invoice — the money already taken pays for it.</p>
          <table className="cara-table">
            <thead>
              <tr>
                <th>Patient</th>
                <th>Entity</th>
                <th className="text-right">Paid for a bill</th>
                <th className="text-right">Advance</th>
                <th>Last paid</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {unbilledShown.map((u) => (
                <tr key={`${u.leadId}|${u.entityCode}`}>
                  <td>
                    <Link href={`/billing/patients/${u.leadId}`} className="underline">
                      {u.patientName}
                    </Link>
                  </td>
                  <td className="font-mono text-xs">{u.entityCode}</td>
                  <td className="text-right">{Number(u.forBill) > 0 ? inr(u.forBill) : "—"}</td>
                  <td className="text-right">{Number(u.advance) > 0 ? inr(u.advance) : "—"}</td>
                  <td className="whitespace-nowrap text-xs">{formatIst(u.lastPaid)}</td>
                  <td>
                    {canSell && (
                      <Link href={`/billing/pos?lead=${u.leadId}`} className="cara-btn">
                        Make the bill
                      </Link>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {drafts.length > 0 && (
        <div className="cara-card space-y-2 p-5">
          <div className="cara-sec-hd">Bills in progress</div>
          {drafts.map((d) => (
            <div key={d.id} className="text-sm">
              {/* A replacement bill is paid from the cancelled invoice's money, on the bill page. */}
              <Link href={d.correctionId ? `/billing/bills/${d.id}` : `/billing/pos?bill=${d.id}`} className="underline">
                {d.lead.name}
              </Link>{" "}
              <span className="cara-note">
                · {d._count.lines} item(s) · last changed {formatIst(d.updatedAt)}
              </span>
            </div>
          ))}
        </div>
      )}

      <div className="cara-card cara-scroll-x space-y-3 p-5">
        <form action="/billing/invoices">
          <input name="q" defaultValue={q} placeholder="Invoice number, patient name or phone" className="cara-input w-80!" />
        </form>
        <table className="cara-table">
          <thead>
            <tr>
              <th>Number</th>
              <th>Issued</th>
              <th>Patient</th>
              <th>Entity</th>
              <th className="text-right">Total</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {invoices.length === 0 && (
              <tr>
                <td colSpan={6} className="cara-note">
                  No invoices{q ? " match" : " yet"}.
                </td>
              </tr>
            )}
            {invoices.map((i) => (
              <tr key={i.id}>
                <td className="font-mono">
                  <Link href={`/billing/invoices/${i.id}`} className="underline">
                    {i.number}
                  </Link>
                </td>
                <td className="whitespace-nowrap text-xs">{formatIst(i.issuedAt)}</td>
                <td>{i.lead.name}</td>
                <td className="font-mono text-xs">{i.entity.code}</td>
                <td className="text-right">{inr(i.grandTotal.toFixed(2))}</td>
                <td>{i.status}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
