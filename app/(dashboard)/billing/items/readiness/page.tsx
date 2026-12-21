import Link from "next/link";
import { requireCapability } from "@/lib/authz";
import { ITEM_STATUS_LABELS, type ItemStatus } from "@/lib/billing/items";
import { catalogueReadiness, type CatalogueRow } from "@/lib/billing/catalogueReadiness";

export const dynamic = "force-dynamic";

// Quote list vs price list: which quoted treatments can be billed, and which still need
// an item on sale. Read-only. Route-guarded to `billing.master` (/billing/items prefix).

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

const VIEWS = {
  missing: "Not in the price list",
  not_ready: "In the price list, not on sale",
  on_sale: "On sale",
  packages: "Packages",
} as const;
type View = keyof typeof VIEWS;

function viewOf(r: CatalogueRow): View {
  if (r.type !== "service") return "packages";
  if (!r.item) return "missing";
  return r.item.status === "on_sale" ? "on_sale" : "not_ready";
}

export default async function CatalogueReadinessPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  await requireCapability("billing.master");
  const sp = await searchParams;
  const view = typeof sp.view === "string" && sp.view in VIEWS ? (sp.view as View) : null;
  const { rows: all, services, packages } = await catalogueReadiness();
  const counts = all.reduce<Record<string, number>>((a, r) => ((a[viewOf(r)] = (a[viewOf(r)] ?? 0) + 1), a), {});
  const rows = view ? all.filter((r) => viewOf(r) === view) : all;

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <Link href="/billing/items" className="cara-note underline">
          ← Services & products
        </Link>
        <h1 className="cara-title">Quote list vs price list</h1>
        <p className="cara-note">
          Quotes are priced from the quote list; bills and invoices only from items on sale in the price list. A quoted
          treatment with no item on sale can&apos;t be billed until one is added.
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-4">
        <div className="cara-card p-4">
          <div className="cara-note">Quoted services</div>
          <div className="text-2xl font-semibold">{services.total}</div>
        </div>
        <div className="cara-card p-4">
          <div className="cara-note">On sale in the price list</div>
          <div className="text-2xl font-semibold">{services.onSale}</div>
        </div>
        <div className="cara-card p-4">
          <div className="cara-note">In the price list, not on sale</div>
          <div className="text-2xl font-semibold">{services.notReady}</div>
        </div>
        <div className="cara-card p-4">
          <div className="cara-note">Not in the price list</div>
          <div className="text-2xl font-semibold">{services.missing}</div>
        </div>
      </div>

      {services.missing > 0 && (
        <div className="cara-card space-y-3 p-5">
          <div className="cara-sec-hd">Add the missing services</div>
          <p className="cara-note">
            Download the {services.missing} missing services as an upload file, already filled with their name, category
            and quoted price. Add the HSN/SAC code, GST rate and price mode (<code>inclusive</code> or{" "}
            <code>exclusive</code>) for each, change the suggested code if you like, then upload it. Rows left incomplete
            are rejected and come back in an error file; nothing is billed at 0%. Each uploaded row stays linked to its
            quote item.
          </p>
          <div className="flex gap-2">
            <a href="/api/billing/items/prefilled" className="cara-btn cara-btn-primary">
              Download the upload file
            </a>
            <Link href="/billing/items/upload" className="cara-btn">
              Upload it
            </Link>
          </div>
        </div>
      )}

      {packages > 0 && (
        <div className="cara-callout">
          The quote list also has {packages} packages. A package is billed from the package master, where it is built from
          price-list items with the sessions or products it includes — set those up under{" "}
          <Link href="/billing/packages" className="underline">
            Packages
          </Link>{" "}
          once their services are on sale.
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Link href="/billing/items/readiness" className={`cara-pill${!view ? " on" : ""}`}>
          All ({all.length})
        </Link>
        {(Object.keys(VIEWS) as View[]).map((v) => (
          <Link
            key={v}
            href={view === v ? "/billing/items/readiness" : `/billing/items/readiness?view=${v}`}
            className={`cara-pill${view === v ? " on" : ""}`}
          >
            {VIEWS[v]} ({counts[v] ?? 0})
          </Link>
        ))}
      </div>

      <div className="cara-card cara-scroll-x p-0">
        <table className="cara-table">
          <thead>
            <tr>
              <th>Quote item</th>
              <th>Type</th>
              <th>Quoted price</th>
              <th>Price list</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={4} className="cara-note">
                  Nothing here.
                </td>
              </tr>
            )}
            {rows.map((r) => (
              <tr key={r.id}>
                <td>
                  {r.name}
                  <div className="cara-note">
                    {r.category}
                    {r.code ? ` · ${r.code}` : ""}
                  </div>
                </td>
                <td className="capitalize">{r.type}</td>
                <td className="whitespace-nowrap">₹{r.price.toLocaleString("en-IN")}</td>
                <td>
                  {r.item ? (
                    <>
                      <Link href={`/billing/items/${r.item.id}`} className="font-mono text-xs underline">
                        {r.item.code}
                      </Link>{" "}
                      <span className={STATUS_BADGE[r.item.status]}>{ITEM_STATUS_LABELS[r.item.status]}</span>
                      {r.item.missing.length > 0 && (
                        <div className="cara-note">Missing: {r.item.missing.map((m) => FIELD_LABELS[m] ?? m).join(", ")}</div>
                      )}
                    </>
                  ) : r.type === "service" ? (
                    <span className="cara-note">Not in the price list</span>
                  ) : (
                    <span className="cara-note">Set up in Packages</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
