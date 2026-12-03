import Link from "next/link";
import { requireCapability } from "@/lib/authz";
import { prisma } from "@/lib/prisma";
import { packageItemChoices } from "@/lib/billing/packageAdmin";
import { PackageEditor } from "@/components/billing/PackageEditor";

export const dynamic = "force-dynamic";

export default async function NewPackagePage() {
  await requireCapability("billing.master");
  const [items, branches] = await Promise.all([
    packageItemChoices(),
    prisma.branch.findMany({ where: { active: true }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
  ]);
  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <Link href="/billing/packages" className="cara-note underline">
          ← Packages
        </Link>
        <h1 className="cara-title">New package</h1>
        <p className="cara-note">Only items already on sale in the price master can be included.</p>
      </div>
      <div className="cara-card p-5">
        <PackageEditor mode="new" items={items} branches={branches} />
      </div>
    </div>
  );
}
