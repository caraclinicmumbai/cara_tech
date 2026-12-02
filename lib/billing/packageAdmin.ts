// Read helpers for the package master screens.
import { prisma } from "@/lib/prisma";
import { resolveItems } from "@/lib/billing/items";

/// Items that can go into a package: every item on sale centrally right now.
export async function packageItemChoices() {
  const now = new Date();
  const inForce = await prisma.billingItemVersion.findMany({
    where: { status: "published", effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] },
    select: { itemId: true },
  });
  const res = await resolveItems(inForce.map((v) => v.itemId), { branchId: null, at: now });
  return [...res.values()]
    .flatMap((r) =>
      r.ok
        ? [{ id: r.line.itemId, code: r.line.itemCode, name: r.line.name, kind: r.line.kind, gstRate: String(r.line.gstRate), price: String(r.line.unitPrice), priceMode: String(r.line.priceMode) }]
        : [],
    )
    .sort((a, b) => a.name.localeCompare(b.name));
}
