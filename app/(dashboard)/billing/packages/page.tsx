import Link from "next/link";
import { requireCapability } from "@/lib/authz";
import { listPackages } from "@/lib/billing/packageMaster";

export const dynamic = "force-dynamic";

// The package master (§3.4 PKG01). Route-guarded to billing.master.
const inr = (v: string) => `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const BADGE: Record<string, string> = { on_sale: "cara-badge cara-badge-success", draft: "cara-badge cara-badge-warning", retired: "cara-badge" };
const LABEL: Record<string, string> = { on_sale: "On sale", draft: "Draft", retired: "Not sold" };

export default async function PackagesPage() {
  await requireCapability("billing.master");
  const rows = await listPackages();
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="cara-eyebrow">Billing</div>
          <h1 className="cara-title">Packages</h1>
          <p className="cara-note">
            What each package includes, how many sessions, and each item&apos;s share of the price. Every item is taxed at its own
            rate on the bill; the package activates only when its invoice is fully paid.
          </p>
        </div>
        <Link href="/billing/packages/new" className="cara-btn cara-btn-primary">
          New package
        </Link>
      </div>
      <div className="cara-card cara-scroll-x p-0">
        <table className="cara-table">
          <thead>
            <tr>
              <th>Code</th>
              <th>Name</th>
              <th>Items</th>
              <th className="text-right">Price before GST</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={5} className="cara-note">
                  No packages yet.
                </td>
              </tr>
            )}
            {rows.map((r) => (
              <tr key={r.id}>
                <td className="font-mono text-xs">
                  <Link href={`/billing/packages/${r.id}`} className="underline">
                    {r.code}
                  </Link>
                </td>
                <td>{r.name}</td>
                <td>{r.components}</td>
                <td className="text-right">{r.total ? inr(r.total) : "—"}</td>
                <td>
                  <span className={BADGE[r.status]}>{LABEL[r.status]}</span>
                  {r.hasDraft && r.status === "on_sale" && <div className="cara-note">draft open</div>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
