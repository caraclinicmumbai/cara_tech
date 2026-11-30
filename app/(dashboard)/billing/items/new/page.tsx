import Link from "next/link";
import { requireCapability } from "@/lib/authz";
import { prisma } from "@/lib/prisma";
import { ItemVersionForm } from "@/components/billing/ItemVersionForm";

export const dynamic = "force-dynamic";

export default async function NewBillingItemPage() {
  await requireCapability("billing.master");
  const branches = await prisma.branch.findMany({ where: { active: true }, orderBy: { name: "asc" }, select: { id: true, name: true } });
  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <Link href="/billing/items" className="cara-note underline">
          ← Services & products
        </Link>
        <h1 className="cara-title">New item</h1>
        <p className="cara-note">Saved as a draft. It can be billed only after every tax field is set and you publish it.</p>
      </div>
      <div className="cara-card p-5">
        <ItemVersionForm mode="new" branches={branches} />
      </div>
    </div>
  );
}
