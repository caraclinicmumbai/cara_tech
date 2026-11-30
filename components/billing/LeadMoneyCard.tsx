import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { recordBalances } from "@/lib/billing/ledger";

// The lead page's view of a patient's money (§3.4 G08): available prepaid per GSTIN and
// anything waiting for Accounts, with a link to the full money page. Read from the
// ledger — the CRM never keeps its own copy of a balance (ENO15).
export async function LeadMoneyCard({ leadId }: { leadId: string }) {
  const [records, pending] = await Promise.all([
    prisma.prepaidRecord.findMany({ where: { leadId }, select: { id: true, entity: { select: { code: true } } } }),
    prisma.paymentSource.count({ where: { leadId, status: "pending" } }),
  ]);
  const pendingDos = await prisma.emiDeliveryOrder.count({ where: { leadId, status: "pending" } });
  const bal = await recordBalances(records.map((r) => r.id));
  const byEntity = new Map<string, number>();
  for (const r of records) byEntity.set(r.entity.code, (byEntity.get(r.entity.code) ?? 0) + Number(bal.get(r.id)!.available));
  const inr = (n: number) => `₹${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  return (
    <section className="cara-card flex flex-wrap items-center justify-between gap-3 p-4">
      <div className="text-sm">
        <span className="font-semibold">Payments & prepaid</span>
        <span className="cara-note">
          {" "}
          ·{" "}
          {byEntity.size === 0
            ? "no advances"
            : [...byEntity.entries()].map(([code, v]) => `${inr(v)} available (${code})`).join(" · ")}
          {pending + pendingDos > 0 && ` · ${pending + pendingDos} waiting for Accounts`}
        </span>
      </div>
      <Link href={`/billing/patients/${leadId}`} className="cara-btn">
        Open money
      </Link>
    </section>
  );
}
