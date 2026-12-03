import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { requireCapability } from "@/lib/authz";
import { can } from "@/lib/rbac";
import { prisma } from "@/lib/prisma";
import { loadBill } from "@/lib/billing/bills";
import { resolveItems } from "@/lib/billing/items";
import { BillEditor, type ItemOption, type PackageOption } from "@/components/billing/BillEditor";
import { packagesOnSale } from "@/lib/billing/packageMaster";

export const dynamic = "force-dynamic";

// A bill being prepared (§3.4 BIL10): not an invoice — no number, no PDF — until it is
// fully paid and issued. Route-guarded to billing.prepaid.view; editing needs
// billing.bill, issuing billing.invoice.issue.
export default async function BillPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ [k: string]: string | string[] | undefined }>;
}) {
  const user = await requireCapability("billing.prepaid.view");
  const { id } = await params;
  const sp = await searchParams;
  const warning = typeof sp.warning === "string" ? sp.warning.slice(0, 300) : null;
  const bill = await loadBill(id);
  if (!bill) notFound();
  if (bill.invoiceId) redirect(`/billing/invoices/${bill.invoiceId}`);

  // What can be added: items on sale at THIS branch right now, at this branch's price.
  let options: ItemOption[] = [];
  let packages: PackageOption[] = [];
  if (bill.status === "draft") {
    packages = await packagesOnSale(bill.branchId);
    const now = new Date();
    const inForce = await prisma.billingItemVersion.findMany({
      where: { status: "published", effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] },
      select: { itemId: true },
    });
    const resolved = await resolveItems(inForce.map((v) => v.itemId), { branchId: bill.branchId, at: now });
    options = [...resolved.values()]
      .filter((r) => r.ok)
      .map((r) => {
        if (!r.ok) throw new Error("unreachable");
        return {
          id: r.line.itemId,
          code: r.line.itemCode,
          name: r.line.name,
          price: String(r.line.unitPrice),
          priceMode: String(r.line.priceMode),
          unit: r.unit,
          gstRate: String(r.line.gstRate),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <Link href={`/billing/patients/${bill.leadId}`} className="cara-note underline">
          ← {bill.patientName}
        </Link>
        <div className="cara-eyebrow">{bill.status === "abandoned" ? "Abandoned bill" : "Bill — not yet an invoice"}</div>
        <h1 className="cara-title">{bill.patientName}</h1>
        <p className="cara-note">
          Supplied by {bill.branchName} · {bill.entity.legalName} · GSTIN <span className="font-mono">{bill.entity.gstin}</span>
        </p>
      </div>
      {warning && <div className="cara-callout cara-callout-warning">{warning}</div>}
      <BillEditor
        bill={bill}
        options={options}
        packages={packages}
        canEdit={can(user.role, "billing.bill")}
        canIssue={can(user.role, "billing.invoice.issue")}
        canApprove={can(user.role, "billing.discount.approve")}
        viewerId={user.id ?? null}
      />
    </div>
  );
}
