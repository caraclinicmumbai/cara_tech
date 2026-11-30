import Link from "next/link";
import { notFound } from "next/navigation";
import { requireCapability } from "@/lib/authz";
import { prisma } from "@/lib/prisma";
import { formatIst } from "@/lib/datetime";
import { calculate, CalcError, type CalcResult } from "@/lib/billing/calc";
import { billingCalcOptions, resolveItems, validateVersion, versionToFields, SURGERY_CATEGORY_LABELS } from "@/lib/billing/items";
import { ItemVersionForm } from "@/components/billing/ItemVersionForm";
import { OpenDraftButton, PublishPanel, RetireButton, BranchPriceForm } from "@/components/billing/ItemActions";

export const dynamic = "force-dynamic";

// One billing item (§3.4 BIL01–03): the terms in force, what one unit actually bills at,
// the open draft, every version ever published, and branch prices.

function inr(v: string | null | undefined): string {
  return v == null ? "—" : `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export default async function BillingItemPage({ params }: { params: Promise<{ id: string }> }) {
  await requireCapability("billing.master");
  const { id } = await params;
  const item = await prisma.billingItem.findUnique({
    where: { id },
    include: {
      versions: { where: { status: { not: "discarded" } }, orderBy: { version: "desc" } },
      branchPrices: { orderBy: { effectiveFrom: "desc" }, include: { branch: { select: { name: true } } } },
    },
  });
  if (!item) notFound();

  const now = new Date();
  const branches = await prisma.branch.findMany({ where: { active: true }, orderBy: { name: "asc" }, select: { id: true, name: true } });
  const draft = item.versions.find((v) => v.status === "draft") ?? null;
  const published = item.versions.filter((v) => v.status === "published");
  const inForce = published.find((v) => v.effectiveFrom <= now && (!v.effectiveTo || v.effectiveTo > now)) ?? null;
  const scheduled = published.filter((v) => v.effectiveFrom > now);

  // A worked example with the real engine: one unit, central price, today's tax settings.
  let example: CalcResult | null = null;
  let exampleError: string | null = null;
  if (inForce) {
    const resolved = (await resolveItems([item.id], { branchId: null, at: now })).get(item.id);
    if (resolved?.ok) {
      try {
        example = calculate({ ...(await billingCalcOptions()), lines: [{ ...resolved.line, key: "example", quantity: 1 }] });
      } catch (err) {
        exampleError = err instanceof CalcError ? err.message : "Could not calculate";
      }
    } else if (resolved) exampleError = resolved.reason;
  }

  const activeBranchPrices = item.branchPrices.filter((p) => p.effectiveFrom <= now && (!p.effectiveTo || p.effectiveTo > now));
  const blockers = draft ? validateVersion(item.kind, versionToFields(draft), true).map((e) => e.message) : [];

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <Link href="/billing/items" className="cara-note underline">
          ← Services & products
        </Link>
        <div className="cara-eyebrow capitalize">{item.kind}</div>
        <h1 className="cara-title">
          <span className="font-mono">{item.code}</span> · {(inForce ?? draft ?? published[0])?.name}
        </h1>
      </div>

      <div className="cara-card space-y-3 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="cara-sec-hd">On sale now</div>
          <div className="flex gap-2">
            {!draft && published.length > 0 && <OpenDraftButton itemId={item.id} />}
            {inForce && <RetireButton itemId={item.id} />}
          </div>
        </div>
        {!inForce ? (
          <p className="cara-note">
            {scheduled.length > 0
              ? `Not on sale yet — version ${scheduled[scheduled.length - 1].version} starts ${formatIst(scheduled[scheduled.length - 1].effectiveFrom)}.`
              : published.length > 0
                ? "Not on sale — this item was retired."
                : "Not on sale — publish the draft below to start billing it."}
          </p>
        ) : (
          <>
            <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-4">
              <div>
                <dt className="cara-label">Version</dt>
                <dd>v{inForce.version} since {formatIst(inForce.effectiveFrom)}</dd>
              </div>
              <div>
                <dt className="cara-label">{item.kind === "product" ? "HSN" : "SAC"}</dt>
                <dd className="font-mono">{inForce.hsnSac}</dd>
              </div>
              <div>
                <dt className="cara-label">GST</dt>
                <dd>
                  {inForce.gstRate?.toString()}%
                  {inForce.zeroRateReference && <span className="cara-note"> — {inForce.zeroRateReference}</span>}
                </dd>
              </div>
              <div>
                <dt className="cara-label">Price</dt>
                <dd>
                  {inr(inForce.price?.toFixed(2))} {inForce.priceMode === "inclusive" ? "incl. GST" : "+ GST"} / {inForce.unit}
                </dd>
              </div>
              {inForce.surgeryCategory && (
                <div>
                  <dt className="cara-label">Fixed surgery</dt>
                  <dd>{SURGERY_CATEGORY_LABELS[inForce.surgeryCategory]} — graft count never changes the price</dd>
                </div>
              )}
            </dl>
            {example && (
              <div className="cara-tint rounded p-3 text-sm">
                <div className="cara-label mb-1">One {inForce.unit} bills as</div>
                Taxable {inr(example.lines[0].taxableValue)}
                {example.taxProfile === "igst"
                  ? ` + IGST ${inr(example.lines[0].igst)}`
                  : ` + CGST ${inr(example.lines[0].cgst)} + SGST ${inr(example.lines[0].sgst)}`}{" "}
                = <strong>{inr(example.lines[0].gross)}</strong>
                {example.roundOff !== "0.00" && <span className="cara-note"> (bill rounds to {inr(example.grandTotal)})</span>}
              </div>
            )}
            {exampleError && <div className="cara-callout cara-callout-danger">{exampleError}</div>}
          </>
        )}
      </div>

      {draft && (
        <div className="cara-card space-y-4 p-5">
          <div className="cara-sec-hd">
            Draft v{draft.version} <span className="cara-note">— not billed until published</span>
          </div>
          <ItemVersionForm
            mode="draft"
            itemId={item.id}
            versionId={draft.id}
            kind={item.kind}
            initial={{
              ...versionToFields(draft),
              hsnSac: draft.hsnSac ?? "",
              gstRate: draft.gstRate?.toString() ?? "",
              zeroRateReference: draft.zeroRateReference ?? "",
              priceMode: draft.priceMode ?? "",
              price: draft.price?.toFixed(2) ?? "",
              completionSource: draft.completionSource ?? "",
            }}
            branches={branches}
          />
          <hr className="border-black/10 dark:border-white/10" />
          <PublishPanel itemId={item.id} versionId={draft.id} blockers={blockers} />
        </div>
      )}

      {branches.length > 1 && published.length > 0 && (
        <div className="cara-card space-y-3 p-5">
          <div className="cara-sec-hd">Branch prices</div>
          <p className="cara-note">A branch may sell at its own price. The tax terms stay the item&apos;s, identical everywhere.</p>
          {activeBranchPrices.length > 0 && (
            <ul className="text-sm">
              {activeBranchPrices.map((p) => (
                <li key={p.id}>
                  {p.branch.name}: <strong>{inr(p.price.toFixed(2))}</strong> <span className="cara-note">since {formatIst(p.effectiveFrom)} — {p.reason}</span>
                </li>
              ))}
            </ul>
          )}
          <BranchPriceForm
            itemId={item.id}
            branches={branches.map((b) => ({ ...b, price: activeBranchPrices.find((p) => p.branchId === b.id)?.price.toFixed(2) ?? null }))}
          />
        </div>
      )}

      <div className="cara-card cara-scroll-x space-y-3 p-5">
        <div className="cara-sec-hd">Version history</div>
        <table className="cara-table">
          <thead>
            <tr>
              <th>Version</th>
              <th>Status</th>
              <th>Effective</th>
              <th>Name</th>
              <th>HSN/SAC</th>
              <th>GST</th>
              <th>Price</th>
              <th>Reason</th>
            </tr>
          </thead>
          <tbody>
            {item.versions.map((v) => (
              <tr key={v.id}>
                <td>v{v.version}</td>
                <td>{v === inForce ? "In force" : v.status === "draft" ? "Draft" : v.effectiveFrom > now ? "Scheduled" : "Ended"}</td>
                <td className="whitespace-nowrap text-xs">
                  {v.status === "draft" ? "—" : `${formatIst(v.effectiveFrom)} → ${v.effectiveTo ? formatIst(v.effectiveTo) : "open"}`}
                </td>
                <td>{v.name}</td>
                <td className="font-mono text-xs">{v.hsnSac ?? "—"}</td>
                <td>{v.gstRate == null ? "—" : `${v.gstRate.toString()}%`}</td>
                <td className="whitespace-nowrap">
                  {inr(v.price?.toFixed(2))} {v.priceMode ? (v.priceMode === "inclusive" ? "incl." : "+GST") : ""}
                </td>
                <td className="text-xs">{v.reason ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
