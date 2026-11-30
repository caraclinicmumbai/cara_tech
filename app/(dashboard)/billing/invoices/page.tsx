import Link from "next/link";
import { requireCapability } from "@/lib/authz";
import { prisma } from "@/lib/prisma";
import { formatIst } from "@/lib/datetime";

export const dynamic = "force-dynamic";

// Issued invoices, newest first (§3.4 INV06). Search by number or patient.
const inr = (v: string | number) => `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default async function InvoicesPage({ searchParams }: { searchParams: Promise<{ [k: string]: string | string[] | undefined }> }) {
  await requireCapability("billing.prepaid.view");
  const sp = await searchParams;
  const q = typeof sp.q === "string" ? sp.q.trim() : "";
  const [invoices, drafts] = await Promise.all([
    prisma.billingInvoice.findMany({
      where: q ? { OR: [{ number: { contains: q, mode: "insensitive" } }, { lead: { name: { contains: q, mode: "insensitive" } } }] } : {},
      orderBy: { issuedAt: "desc" },
      take: 100,
      select: { id: true, number: true, issuedAt: true, grandTotal: true, status: true, lead: { select: { name: true } }, entity: { select: { code: true } } },
    }),
    prisma.billingPreview.findMany({
      where: { status: "draft" },
      orderBy: { updatedAt: "desc" },
      take: 30,
      select: { id: true, updatedAt: true, lead: { select: { name: true } }, _count: { select: { lines: true } } },
    }),
  ]);
  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <div className="cara-eyebrow">Billing</div>
        <h1 className="cara-title">Invoices</h1>
        <p className="cara-note">Bills are started from a patient&apos;s money page. An invoice exists only once its bill is paid in full.</p>
      </div>

      {drafts.length > 0 && (
        <div className="cara-card space-y-2 p-5">
          <div className="cara-sec-hd">Bills in progress</div>
          {drafts.map((d) => (
            <div key={d.id} className="text-sm">
              <Link href={`/billing/bills/${d.id}`} className="underline">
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
          <input name="q" defaultValue={q} placeholder="Invoice number or patient" className="cara-input w-72!" />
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
