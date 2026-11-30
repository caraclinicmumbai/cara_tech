import { requireCapability } from "@/lib/authz";
import { prisma } from "@/lib/prisma";
import { EntitiesAdmin } from "@/components/billing/EntitiesAdmin";

export const dynamic = "force-dynamic";

// Billing entities, branch → GSTIN, EMI partners (§3.4 ENO13). Route-guarded to billing.master.
export default async function BillingEntitiesPage() {
  await requireCapability("billing.master");
  const [entities, branches, partners, moneyByEntity, moneyByBranch] = await Promise.all([
    prisma.billingEntity.findMany({ orderBy: { code: "asc" }, include: { branches: { select: { name: true } } } }),
    prisma.branch.findMany({ where: { active: true }, orderBy: { name: "asc" }, select: { id: true, name: true, billingEntityId: true } }),
    prisma.emiPartner.findMany({ orderBy: { name: "asc" } }),
    prisma.paymentSource.groupBy({ by: ["entityId"], _count: true }),
    prisma.paymentSource.groupBy({ by: ["branchId"], _count: true }),
  ]);
  const entityHasMoney = new Set(moneyByEntity.map((m) => m.entityId));
  const branchHasMoney = new Set(moneyByBranch.map((m) => m.branchId));
  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <div className="cara-eyebrow">Billing</div>
        <h1 className="cara-title">Billing entities & EMI partners</h1>
        <p className="cara-note">
          Every branch must belong to a billing entity (its GSTIN) before it can take money; that GSTIN decides whose prepaid
          money is whose and, later, which invoice series a bill is numbered in.
        </p>
      </div>
      <EntitiesAdmin
        entities={entities.map((e) => ({
          id: e.id,
          code: e.code,
          legalName: e.legalName,
          gstin: e.gstin,
          invoicePrefix: e.invoicePrefix ?? "",
          stateName: e.stateName,
          addressLine1: e.addressLine1 ?? "",
          addressLine2: e.addressLine2 ?? "",
          city: e.city ?? "",
          pincode: e.pincode ?? "",
          active: e.active,
          branchNames: e.branches.map((b) => b.name),
          hasMoney: entityHasMoney.has(e.id),
        }))}
        branches={branches.map((b) => ({ id: b.id, name: b.name, entityId: b.billingEntityId, hasMoney: branchHasMoney.has(b.id) }))}
        partners={partners.map((p) => ({ id: p.id, code: p.code, name: p.name, active: p.active }))}
      />
    </div>
  );
}
