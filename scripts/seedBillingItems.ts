// Copy the quote catalogue's SERVICES into the billing item master as DRAFTS
// (§3.4, docs/billing-plan.md decision D2) so Admin completes them instead of retyping
// 182 names. Nothing here is billable until a person sets the SAC code, confirms the GST
// rate and price mode, and publishes.
//
// What is deliberately NOT carried over:
//   • a 0 rate — the master list's "NA" was imported into the catalogue as 0, and BIL03
//     forbids a missing rate becoming zero. Those drafts get a BLANK rate.
//   • the price mode — the catalogue never said whether its prices include GST; BIL07
//     wants that stated explicitly, so it's left blank for Admin.
//   • packages — they need the component structure of the package master (Phase 4).
//
// Item codes: the catalogue's `code` is a category code shared by several items (HIFU,
// LHR …), so each item gets `<code>-NN`, numbered by name within that code.
// Re-runnable: items already copied (linked by catalogItemId) are skipped.
//
// Usage: npm run seed:billing-items            (dry run — prints what it would do)
//        APPLY=1 npm run seed:billing-items    (writes)
import { prisma } from "../lib/prisma";
import { createItem, normaliseCode } from "../lib/billing/items";

const APPLY = process.env.APPLY === "1";

(async () => {
  const services = await prisma.catalogItem.findMany({
    where: { type: "service", active: true },
    orderBy: [{ code: "asc" }, { name: "asc" }],
  });
  const linked = new Set(
    (await prisma.billingItem.findMany({ where: { catalogItemId: { not: null } }, select: { catalogItemId: true } })).map((i) => i.catalogItemId),
  );
  const taken = new Set((await prisma.billingItem.findMany({ select: { code: true } })).map((i) => i.code));

  let created = 0;
  let skipped = 0;
  let blankRate = 0;
  for (const s of services) {
    if (linked.has(s.id)) {
      skipped++;
      continue;
    }
    const prefix = normaliseCode((s.code || "SVC").replace(/[^A-Za-z0-9]/g, "")).slice(0, 24) || "SVC";
    let n = 1;
    let code = `${prefix}-${String(n).padStart(2, "0")}`;
    while (taken.has(code)) code = `${prefix}-${String(++n).padStart(2, "0")}`;
    taken.add(code);
    const rate = s.gstRate > 0 ? String(s.gstRate) : null;
    if (!rate) blankRate++;
    console.log(`${APPLY ? "create" : "would create"} ${code.padEnd(14)} ${s.name}  ₹${s.price}  GST ${rate ?? "(blank)"}`);
    if (APPLY) {
      await createItem({
        code,
        kind: "service",
        catalogItemId: s.id,
        fields: { name: s.name, category: s.category, unit: "session", gstRate: rate, price: String(s.price), priceMode: null, hsnSac: null },
        actor: { id: null, email: "script:seedBillingItems" },
      });
    }
    created++;
  }
  console.log(
    `\n${APPLY ? "Created" : "Would create"} ${created} draft item(s); ${skipped} already copied; ${blankRate} with a blank GST rate (was "NA"/0 in the catalogue).` +
      (APPLY ? "" : "\nDry run — set APPLY=1 to write."),
  );
  process.exit(0);
})();
