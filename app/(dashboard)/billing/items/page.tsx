import Link from "next/link";
import { requireCapability } from "@/lib/authz";
import { getBoolSetting } from "@/lib/settings";
import { BILLING_IGST_ENABLED, BILLING_ROUND_TO_RUPEE } from "@/lib/billing/settings";
import { listItems, ITEM_STATUS_LABELS, type ItemStatus } from "@/lib/billing/items";
import { SettingToggle } from "@/components/SettingToggle";
import { setIgstEnabledAction, setRoundToRupeeAction } from "./actions";

export const dynamic = "force-dynamic";

// The billing item master (§3.4 BIL01–03). Every service and product the clinic can bill,
// with the version in force today. Route-guarded to `billing.master`.

const STATUS_BADGE: Record<ItemStatus, string> = {
  on_sale: "cara-badge cara-badge-success",
  needs_setup: "cara-badge cara-badge-danger",
  draft_only: "cara-badge cara-badge-warning",
  scheduled: "cara-badge cara-badge-info",
  retired: "cara-badge",
};

const FIELD_LABELS: Record<string, string> = {
  hsnSac: "HSN/SAC",
  gstRate: "GST rate",
  priceMode: "price mode",
  price: "price",
  zeroRateReference: "0% reference",
};

function inr(v: string | null): string {
  return v == null ? "—" : `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export default async function BillingItemsPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  await requireCapability("billing.master");
  const sp = await searchParams;
  const q = typeof sp.q === "string" ? sp.q.trim() : "";
  const status = typeof sp.status === "string" && sp.status in ITEM_STATUS_LABELS ? (sp.status as ItemStatus) : null;
  const kind = sp.kind === "service" || sp.kind === "product" ? sp.kind : null;

  const [all, igst, round] = await Promise.all([
    listItems({ q: q || undefined, kind }),
    getBoolSetting(BILLING_IGST_ENABLED),
    getBoolSetting(BILLING_ROUND_TO_RUPEE),
  ]);
  const counts = all.reduce<Record<string, number>>((a, r) => ((a[r.status] = (a[r.status] ?? 0) + 1), a), {});
  const rows = status ? all.filter((r) => r.status === status) : all;

  const qs = (patch: Record<string, string | null>) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ q: q || null, status, kind, ...patch })) if (v) p.set(k, v);
    const s = p.toString();
    return s ? `/billing/items?${s}` : "/billing/items";
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="cara-eyebrow">Billing</div>
          <h1 className="cara-title">Services & products</h1>
          <p className="cara-note">
            The approved price and tax master. Only an item <strong>on sale</strong> can go on a quotation or bill; an
            item missing its GST rate, HSN/SAC or price mode is blocked until it&apos;s completed here — a blank rate is
            never treated as 0%.
          </p>
        </div>
        <div className="flex gap-2">
          <Link href="/billing/items/readiness" className="cara-btn">
            Quote list vs price list
          </Link>
          <Link href="/billing/items/upload" className="cara-btn">
            Upload CSV
          </Link>
          <Link href="/billing/items/new" className="cara-btn cara-btn-primary">
            New item
          </Link>
        </div>
      </div>

      {(counts.needs_setup ?? 0) > 0 && (
        <div className="cara-callout cara-callout-warning">
          {counts.needs_setup} item(s) need setup before they can be billed.{" "}
          <Link href={qs({ status: "needs_setup" })} className="underline">
            Show them
          </Link>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <form action="/billing/items" className="flex gap-2">
          {status && <input type="hidden" name="status" value={status} />}
          {kind && <input type="hidden" name="kind" value={kind} />}
          <input name="q" defaultValue={q} placeholder="Search code or name" className="cara-input w-56!" />
        </form>
        <Link href={qs({ status: null })} className={`cara-pill${!status ? " on" : ""}`}>
          All ({all.length})
        </Link>
        {(Object.keys(ITEM_STATUS_LABELS) as ItemStatus[]).map((s) => (
          <Link key={s} href={qs({ status: status === s ? null : s })} className={`cara-pill${status === s ? " on" : ""}`}>
            {ITEM_STATUS_LABELS[s]} ({counts[s] ?? 0})
          </Link>
        ))}
        <span className="mx-1 text-black/20 dark:text-white/20">|</span>
        <Link href={qs({ kind: kind === "service" ? null : "service" })} className={`cara-pill${kind === "service" ? " on" : ""}`}>
          Services
        </Link>
        <Link href={qs({ kind: kind === "product" ? null : "product" })} className={`cara-pill${kind === "product" ? " on" : ""}`}>
          Products
        </Link>
      </div>

      <div className="cara-card cara-scroll-x p-0">
        <table className="cara-table">
          <thead>
            <tr>
              <th>Code</th>
              <th>Name</th>
              <th>Type</th>
              <th>HSN/SAC</th>
              <th>GST</th>
              <th>Price</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={7} className="cara-note">
                  No items{q || status || kind ? " match these filters" : " yet — add one or upload the master list"}.
                </td>
              </tr>
            )}
            {rows.map((r) => (
              <tr key={r.id}>
                <td className="whitespace-nowrap font-mono text-xs">
                  <Link href={`/billing/items/${r.id}`} className="underline">
                    {r.code}
                  </Link>
                </td>
                <td>
                  {r.name}
                  <div className="cara-note">{r.category}</div>
                </td>
                <td className="capitalize">{r.kind}</td>
                <td className="font-mono text-xs">{r.hsnSac ?? "—"}</td>
                <td>{r.gstRate == null ? "—" : `${r.gstRate}%`}</td>
                <td className="whitespace-nowrap">
                  {inr(r.price)}
                  {r.priceMode && <div className="cara-note">{r.priceMode === "inclusive" ? "incl. GST" : "+ GST"}</div>}
                </td>
                <td>
                  <span className={STATUS_BADGE[r.status]}>{ITEM_STATUS_LABELS[r.status]}</span>
                  {r.hasDraft && r.status !== "needs_setup" && r.status !== "draft_only" && (
                    <div className="cara-note">draft open</div>
                  )}
                  {r.missing.length > 0 && (
                    <div className="cara-note">Missing: {r.missing.map((m) => FIELD_LABELS[m] ?? m).join(", ")}</div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="cara-card space-y-4 p-5">
        <div className="cara-sec-hd">Tax settings</div>
        <SettingToggle
          label="IGST profile"
          checked={igst}
          action={setIgstEnabledAction}
          description={
            <>
              Charge IGST instead of CGST + SGST. Leave <strong>off</strong> for every current clinic sale — turn it on
              only for a Finance-validated inter-state supply. A patient&apos;s nationality or home address is never a
              reason.
            </>
          }
        />
        <SettingToggle
          label="Round the bill total to the rupee"
          checked={round}
          action={setRoundToRupeeAction}
          description="Adds an explicit “Round off” line to the bill. Line taxes are always exact to the paisa."
        />
      </div>
    </div>
  );
}
