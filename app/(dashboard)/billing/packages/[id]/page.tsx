import Link from "next/link";
import { notFound } from "next/navigation";
import { requireCapability } from "@/lib/authz";
import { prisma } from "@/lib/prisma";
import { formatIst } from "@/lib/datetime";
import { packageProblems } from "@/lib/billing/packageMaster";
import { packageItemChoices } from "@/lib/billing/packageAdmin";
import { PackageEditor } from "@/components/billing/PackageEditor";
import { PackageMasterActions } from "@/components/billing/PackageMasterActions";

export const dynamic = "force-dynamic";

const inr = (v: number) => `₹${v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default async function PackageMasterPage({ params }: { params: Promise<{ id: string }> }) {
  await requireCapability("billing.master");
  const { id } = await params;
  const pkg = await prisma.billingPackage.findUnique({
    where: { id },
    include: { versions: { where: { status: { not: "discarded" } }, orderBy: { version: "desc" }, include: { components: { orderBy: { sortOrder: "asc" } } } } },
  });
  if (!pkg) notFound();
  const now = new Date();
  const [items, branches] = await Promise.all([
    packageItemChoices(),
    prisma.branch.findMany({ where: { active: true }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
  ]);
  const draft = pkg.versions.find((v) => v.status === "draft") ?? null;
  const inForce = pkg.versions.find((v) => v.status === "published" && v.effectiveFrom <= now && (!v.effectiveTo || v.effectiveTo > now)) ?? null;
  const problems = draft ? await packageProblems(draft) : [];
  const itemName = new Map((await prisma.billingItemVersion.findMany({ where: { itemId: { in: pkg.versions.flatMap((v) => v.components.map((c) => c.itemId)) }, status: "published" }, orderBy: { version: "desc" }, select: { itemId: true, name: true } })).map((x) => [x.itemId, x.name]));

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <Link href="/billing/packages" className="cara-note underline">
          ← Packages
        </Link>
        <div className="cara-eyebrow">Package</div>
        <h1 className="cara-title">
          <span className="font-mono">{pkg.code}</span> · {(inForce ?? draft ?? pkg.versions[0])?.name}
        </h1>
      </div>

      <div className="cara-card space-y-3 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="cara-sec-hd">On sale now</div>
          <PackageMasterActions packageId={pkg.id} canOpenDraft={!draft && pkg.versions.some((v) => v.status === "published")} canRetire={!!inForce} />
        </div>
        {inForce ? (
          <>
            <p className="text-sm">
              v{inForce.version} since {formatIst(inForce.effectiveFrom)} · valid {inForce.validityDays} days from the invoice
            </p>
            <ul className="text-sm">
              {inForce.components.map((c) => (
                <li key={c.id}>
                  {c.units} × {itemName.get(c.itemId) ?? c.itemId} at {inr(Number(c.allocatedUnitBase))} {Number(c.allocatedUnitBase) === 0 && "(included)"}
                </li>
              ))}
            </ul>
            <p className="cara-note">Cancellation terms: {inForce.cancellationTerms}</p>
          </>
        ) : (
          <p className="cara-note">Not on sale.</p>
        )}
      </div>

      {draft && (
        <div className="cara-card space-y-3 p-5">
          <div className="cara-sec-hd">Draft v{draft.version}</div>
          <PackageEditor
            mode="draft"
            packageId={pkg.id}
            versionId={draft.id}
            items={items}
            branches={branches}
            problems={problems}
            initial={{
              name: draft.name,
              description: draft.description ?? "",
              validityDays: draft.validityDays != null ? String(draft.validityDays) : "",
              cancellationTerms: draft.cancellationTerms ?? "",
              branchIds: draft.branchIds,
              components: draft.components.map((c) => ({ itemId: c.itemId, units: String(c.units), allocatedUnitBase: c.allocatedUnitBase.toFixed(2) })),
            }}
          />
        </div>
      )}
    </div>
  );
}
