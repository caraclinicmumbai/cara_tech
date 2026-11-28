// Self-check for the billing module (§3.4, docs/billing-plan.md). Grows phase by phase;
// each check names the PRD acceptance test or requirement it proves.
//
//   1. ENGINE — the one calculation (lib/billing/calc.ts), no database: the PRD's worked
//      figures to the paisa, discounts before GST, mixed modes, rate groups, IGST,
//      round-off, honest savings, override-can't-hide-a-discount, the hash.
//   2. DATABASE — the item master (lib/billing/items.ts, upload.ts): blank is never zero,
//      publish/version/effective dates, branch prices, resolution, the upload preview.
//      Creates its own ZZCHK- fixtures and removes them after (audit rows stay — the
//      audit log is append-only by design).
//
// Usage: npm run check:billing            (both parts)
//        CHECK_DB=0 npm run check:billing (engine only)
import assert from "node:assert/strict";
import { calculate, allocate, CalcError, type CalcLineInput } from "../lib/billing/calc";
import { Prisma } from "@prisma/client";

let passed = 0;
function check(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(
      () => {
        passed++;
        console.log(`  ok   ${name}`);
      },
      (err) => {
        console.error(`  FAIL ${name}\n       ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 1;
      },
    );
}

// ── Part 1: engine ───────────────────────────────────────────────────────────

// Test fixtures use the PRD's illustrative rates — not CARA's live ones.
const service = (over: Partial<CalcLineInput> = {}): CalcLineInput => ({
  key: "svc",
  itemId: "i-svc",
  itemVersionId: "v-svc",
  itemCode: "SVC",
  name: "Service",
  kind: "service",
  hsnSac: "999722",
  priceMode: "inclusive",
  gstRate: "5",
  unitPrice: "10500",
  quantity: 1,
  ...over,
});
const product = (over: Partial<CalcLineInput> = {}): CalcLineInput => ({
  key: "prd",
  itemId: "i-prd",
  itemVersionId: "v-prd",
  itemCode: "PRD",
  name: "Shampoo",
  kind: "product",
  hsnSac: "33051090",
  priceMode: "exclusive",
  gstRate: "18",
  unitPrice: "1000",
  quantity: 1,
  ...over,
});
const local = { taxProfile: "cgst_sgst" as const, roundToRupee: true };

async function engineChecks() {
  console.log("Engine");

  await check("T04 BIL07: inclusive ₹10,500 @5% with 10% base discount → base 9,000 + GST 450 = 9,450", () => {
    const r = calculate({ ...local, lines: [service({ lineDiscount: { type: "percent", value: 10 } })] });
    const l = r.lines[0];
    assert.equal(l.referenceBase, "10000.00");
    assert.equal(l.taxableValue, "9000.00");
    assert.equal(l.tax, "450.00");
    assert.equal(l.gross, "9450.00");
  });

  await check("BIL07: inclusive service stays ₹10,500, exclusive product becomes ₹1,180", () => {
    const r = calculate({ ...local, lines: [service(), product()] });
    assert.equal(r.lines[0].gross, "10500.00");
    assert.equal(r.lines[1].gross, "1180.00");
    assert.equal(r.grandTotal, "11680.00");
  });

  await check("UC I01: mixed modes + 10% bill discount → 9,450 + 1,062 = 10,512 with 5% and 18% groups", () => {
    const r = calculate({ ...local, lines: [service(), product()], billDiscount: { type: "percent", value: 10 } });
    assert.deepEqual(
      r.lines.map((l) => [l.taxableValue, l.cgst, l.sgst, l.gross]),
      [
        ["9000.00", "225.00", "225.00", "9450.00"],
        ["900.00", "81.00", "81.00", "1062.00"],
      ],
    );
    assert.equal(r.taxableValue, "9900.00");
    assert.equal(r.cgst, "306.00");
    assert.equal(r.sgst, "306.00");
    assert.equal(r.grandTotal, "10512.00");
    assert.deepEqual(r.rateGroups.map((g) => [g.rate, g.taxableValue, g.tax]), [
      ["5", "9000.00", "450.00"],
      ["18", "900.00", "162.00"],
    ]);
  });

  await check("T15 INV04: package lines 10,000 @5% + 1,000 @18% → GST 680, gross 11,680, separate groups", () => {
    const r = calculate({ ...local, lines: [service({ priceMode: "exclusive", unitPrice: "10000" }), product()] });
    assert.equal(r.tax, "680.00");
    assert.equal(r.grandTotal, "11680.00");
    assert.equal(r.rateGroups.length, 2);
    // Rate groups sum back to the invoice exactly.
    const g = r.rateGroups.reduce((a, x) => a.plus(x.gross), new Prisma.Decimal(0));
    assert.equal(g.toFixed(2), r.subtotal);
  });

  await check("BIL06: discount reduces the base, never the calculated tax", () => {
    const r = calculate({ ...local, lines: [product({ unitPrice: "10000", gstRate: "5" })], billDiscount: { type: "amount", value: 1000 } });
    assert.equal(r.lines[0].taxableValue, "9000.00");
    assert.equal(r.lines[0].tax, "450.00"); // 5% of 9,000 — not (500 − anything)
  });

  await check("BIL06: bill discount allocates deterministically and sums to the paisa", () => {
    const lines = [
      product({ key: "a", itemCode: "A", unitPrice: "333.33" }),
      product({ key: "b", itemCode: "B", unitPrice: "333.33" }),
      product({ key: "c", itemCode: "C", unitPrice: "333.34" }),
    ];
    const r1 = calculate({ ...local, lines, billDiscount: { type: "amount", value: "100" } });
    const r2 = calculate({ ...local, lines, billDiscount: { type: "amount", value: "100" } });
    const shares = r1.lines.map((l) => l.billDiscountShare);
    assert.equal(shares.reduce((a, s) => a + Number(s), 0).toFixed(2), "100.00");
    assert.deepEqual(shares, r2.lines.map((l) => l.billDiscountShare));
    assert.equal(r1.hash, r2.hash);
  });

  await check("allocate(): largest remainder, ties to the earlier line", () => {
    const parts = allocate(new Prisma.Decimal("0.01"), [new Prisma.Decimal(1), new Prisma.Decimal(1)]);
    assert.deepEqual(parts.map((p) => p.toFixed(2)), ["0.01", "0.00"]);
  });

  await check("T03 BIL06: an override that undercuts the price shows as an effective discount", () => {
    // 30% "price change" with no discount field — the approval check sees 30%, not 0%.
    const r = calculate({ ...local, lines: [product({ unitPrice: "1000", finalUnitPrice: "700" })] });
    assert.equal(r.lines[0].effectiveDiscountPct, "30.00");
    assert.equal(r.lines[0].lineDiscount, "0.00");
  });

  await check("T05 BIL08: no discount → no savings claim; a raised price is not a saving", () => {
    assert.equal(calculate({ ...local, lines: [service()] }).savings, null);
    assert.equal(calculate({ ...local, lines: [product({ finalUnitPrice: "1200" })] }).savings, null);
    const disc = calculate({ ...local, lines: [product({ lineDiscount: { type: "percent", value: 10 } })] });
    assert.equal(disc.savings, "118.00"); // gross vs gross, same tax basis
  });

  await check("T10 INV03: CGST+SGST equal halves now; IGST replaces both, never all three", () => {
    const l = calculate({ ...local, lines: [product()] }).lines[0];
    assert.equal(l.cgst, "90.00");
    assert.equal(l.sgst, "90.00");
    assert.equal(l.igst, "0.00");
    const i = calculate({ taxProfile: "igst", roundToRupee: true, lines: [product()] }).lines[0];
    assert.equal(i.igst, "180.00");
    assert.equal(i.cgst, "0.00");
    assert.equal(i.sgst, "0.00");
  });

  await check("D4: halves stay equal even on an odd-paisa tax", () => {
    const l = calculate({ ...local, lines: [product({ unitPrice: "100.01" })] }).lines[0];
    assert.equal(l.cgst, l.sgst);
  });

  await check("G03: one explicit round-off line; total = subtotal + round-off", () => {
    const r = calculate({ ...local, lines: [product({ unitPrice: "100.30" })] }); // 118.354 → 118.35 + 0?
    assert.equal(new Prisma.Decimal(r.subtotal).plus(r.roundOff).toFixed(2), r.grandTotal);
    assert.equal(new Prisma.Decimal(r.grandTotal).decimalPlaces(), 0);
    const exact = calculate({ taxProfile: "cgst_sgst", roundToRupee: false, lines: [product({ unitPrice: "100.30" })] });
    assert.equal(exact.roundOff, "0.00");
    assert.equal(exact.grandTotal, exact.subtotal);
  });

  await check("T08 BIL03: blank GST rate is refused; explicit 0% bills at zero", () => {
    assert.throws(() => calculate({ ...local, lines: [product({ gstRate: null })] }), (e) => e instanceof CalcError && e.itemCodes.includes("PRD"));
    assert.throws(() => calculate({ ...local, lines: [product({ gstRate: "" })] }), CalcError);
    assert.throws(() => calculate({ ...local, lines: [product({ priceMode: null })] }), CalcError);
    assert.throws(() => calculate({ ...local, lines: [product({ hsnSac: "" })] }), CalcError);
    const z = calculate({ ...local, lines: [product({ gstRate: "0" })] });
    assert.equal(z.tax, "0.00");
    assert.equal(z.grandTotal, "1000.00");
  });

  await check("ENO01: identical inputs → identical totals and hash; any change → new hash", () => {
    const a = calculate({ ...local, lines: [service(), product()] });
    const b = calculate({ ...local, lines: [service(), product()] });
    assert.equal(a.hash, b.hash);
    const c = calculate({ ...local, lines: [service(), product({ quantity: 2 })] });
    const d = calculate({ ...local, lines: [service(), product({ itemVersionId: "v-prd-2" })] });
    assert.notEqual(a.hash, c.hash);
    assert.notEqual(a.hash, d.hash);
  });

  await check("BIL08: changing quantity refreshes calculation and comparison together", () => {
    const r = calculate({ ...local, lines: [product({ quantity: 3, lineDiscount: { type: "amount", value: 300 } })] });
    assert.equal(r.lines[0].referenceBase, "3000.00");
    assert.equal(r.lines[0].taxableValue, "2700.00");
    assert.equal(r.lines[0].referenceGross, "3540.00");
    assert.equal(r.lines[0].savings, "354.00");
  });

  await check("Guards: a flat discount can't exceed the base; >100% and negatives refused", () => {
    const r = calculate({ ...local, lines: [product({ lineDiscount: { type: "amount", value: 5000 } })] });
    assert.equal(r.lines[0].taxableValue, "0.00");
    assert.throws(() => calculate({ ...local, lines: [product({ lineDiscount: { type: "percent", value: 101 } })] }), CalcError);
    assert.throws(() => calculate({ ...local, lines: [product({ quantity: 0 })] }), CalcError);
    assert.throws(() => calculate({ ...local, lines: [] }), CalcError);
  });
}

// ── Part 2: database ─────────────────────────────────────────────────────────

async function dbChecks() {
  console.log("Item master (database)");
  const { prisma } = await import("../lib/prisma");
  const items = await import("../lib/billing/items");
  const upload = await import("../lib/billing/upload");
  const actor = { id: null, email: "check:billing" };
  const P = "ZZCHK-";

  async function cleanup() {
    const ids = (await prisma.billingItem.findMany({ where: { code: { startsWith: P } }, select: { id: true } })).map((i) => i.id);
    await prisma.billingBranchPrice.deleteMany({ where: { itemId: { in: ids } } });
    await prisma.billingItemVersion.deleteMany({ where: { itemId: { in: ids } } });
    await prisma.billingItem.deleteMany({ where: { id: { in: ids } } });
  }
  await cleanup();

  const base = { name: "Check shampoo", category: "Hair care", unit: "unit", hsnSac: "33051090", gstRate: "18", priceMode: "exclusive", price: "1000" };

  try {
    await check("BIL01/BIL03: a draft may be incomplete, but it can't be published or billed", async () => {
      const { itemId, versionId } = await items.createItem({ code: `${P}blank`, kind: "product", fields: { ...base, gstRate: null }, actor });
      await assert.rejects(items.publishVersion({ versionId, reason: "x", actor }), /blank rate is never treated as 0%/);
      const r = (await items.resolveItems([itemId], { branchId: null, at: new Date() })).get(itemId)!;
      assert.equal(r.ok, false);
      const row = (await items.listItems({ q: `${P}BLANK` }))[0];
      assert.equal(row.status, "needs_setup");
      assert.ok(row.missing.includes("gstRate"));
    });

    await check("T08 INV02: explicit 0% needs a reference; with one it publishes and bills at zero", async () => {
      // A bare 0 is refused even as a draft — it must never be saved looking like a decision.
      await assert.rejects(items.createItem({ code: `${P}zero`, kind: "product", fields: { ...base, gstRate: "0" }, actor }), /0% rate needs its reference/);
      const { itemId, versionId } = await items.createItem({
        code: `${P}zero`,
        kind: "product",
        fields: { ...base, gstRate: "0", zeroRateReference: "Notification 2/2017 (test)" },
        actor,
      });
      await items.publishVersion({ versionId, reason: "check", actor });
      const r = (await items.resolveItems([itemId], { branchId: null, at: new Date() })).get(itemId)!;
      assert.ok(r.ok);
      if (r.ok) assert.equal(Number(r.line.gstRate), 0);
    });

    await check("BIL01: HSN for products, SAC for services; products exclusive; unknown rates refused", async () => {
      const e1 = items.validateVersion("service", { ...base, hsnSac: "33051090" }, true);
      assert.ok(e1.some((e) => e.field === "hsnSac"));
      const e2 = items.validateVersion("product", { ...base, priceMode: "inclusive" }, true);
      assert.ok(e2.some((e) => e.field === "priceMode"));
      const e3 = items.validateVersion("product", { ...base, gstRate: "81" }, true);
      assert.ok(e3.some((e) => e.field === "gstRate"));
      assert.deepEqual(items.validateVersion("service", { ...base, hsnSac: "999722", priceMode: "inclusive", gstRate: "5" }, true), []);
    });

    await check("T01 BIL02: a future version applies from its date; the current one stays until then", async () => {
      const { itemId, versionId } = await items.createItem({ code: `${P}future`, kind: "product", fields: base, actor });
      await items.publishVersion({ versionId, reason: "launch", actor });
      const v2 = await items.openDraft(itemId, actor);
      await items.updateDraft(v2, { ...base, price: "1100" }, actor);
      const from = new Date(Date.now() + 7 * 86_400_000);
      await items.publishVersion({ versionId: v2, effectiveFrom: from, reason: "price rise", actor });
      const now = (await items.resolveItems([itemId], { branchId: null, at: new Date() })).get(itemId)!;
      const later = (await items.resolveItems([itemId], { branchId: null, at: new Date(from.getTime() + 1000) })).get(itemId)!;
      assert.ok(now.ok && later.ok);
      if (now.ok && later.ok) {
        assert.equal(now.line.unitPrice, "1000.00");
        assert.equal(later.line.unitPrice, "1100.00");
        assert.notEqual(now.line.itemVersionId, later.line.itemVersionId);
      }
      // The earlier version is end-dated exactly at the new one's start, and never edited otherwise.
      const v1 = await prisma.billingItemVersion.findUniqueOrThrow({ where: { id: versionId } });
      assert.equal(v1.effectiveTo?.getTime(), from.getTime());
      assert.equal(v1.price?.toFixed(2), "1000.00");
    });

    await check("BIL02: published versions are immutable", async () => {
      const it = await prisma.billingItem.findUniqueOrThrow({ where: { code: `${P}FUTURE` }, include: { versions: true } });
      const pub = it.versions.find((v) => v.status === "published")!;
      await assert.rejects(items.updateDraft(pub.id, base, actor), /Only a draft can be edited/);
    });

    await check("BIL02: a branch price overrides the central price at that branch only", async () => {
      const branch = await prisma.branch.findFirst({ select: { id: true } });
      if (!branch) return; // no branches locally — nothing to test
      const { itemId, versionId } = await items.createItem({ code: `${P}branch`, kind: "product", fields: base, actor });
      await items.publishVersion({ versionId, reason: "launch", actor });
      await items.setBranchPrice({ itemId, branchId: branch.id, price: "950", reason: "local pricing", actor });
      const at = (await items.resolveItems([itemId], { branchId: branch.id, at: new Date() })).get(itemId)!;
      const central = (await items.resolveItems([itemId], { branchId: null, at: new Date() })).get(itemId)!;
      assert.ok(at.ok && central.ok);
      if (at.ok && central.ok) {
        assert.equal(at.line.unitPrice, "950.00");
        assert.equal(at.priceSource, "branch");
        assert.equal(central.line.unitPrice, "1000.00");
      }
    });

    await check("BIL02: retiring takes an item off sale without touching its history", async () => {
      const it = await prisma.billingItem.findUniqueOrThrow({ where: { code: `${P}ZERO` } });
      const onSaleAt = new Date();
      await new Promise((r) => setTimeout(r, 5));
      await items.retireItem(it.id, "discontinued", actor);
      const r = (await items.resolveItems([it.id], { branchId: null, at: new Date() })).get(it.id)!;
      assert.equal(r.ok, false);
      const past = (await items.resolveItems([it.id], { branchId: null, at: onSaleAt })).get(it.id)!;
      assert.ok(past.ok); // a bill calculated before retirement still resolves the same terms
    });

    await check("Upload: preview validates every row, flags duplicates, writes nothing", async () => {
      const csv = [
        upload.UPLOAD_COLUMNS.join(","),
        `${P}up1,product,Up one,Hair care,unit,33051090,18,,exclusive,500,,,no,,,`,
        `${P}up2,product,Up two,Hair care,unit,33051090,,,exclusive,500,,,no,,,`, // blank rate
        `${P}up3,service,Up three,Hair,session,999722,5,,inclusive,2000,,,no,,,`,
        `${P}up3,service,Up three again,Hair,session,999722,5,,inclusive,2000,,,no,,,`,
        `${P}future,product,Check shampoo,Hair care,unit,33051090,18,,exclusive,1000,,,no,,,`, // has a scheduled version
      ].join("\n");
      const before = await prisma.billingItem.count();
      const p = await upload.previewUpload(csv);
      assert.equal(await prisma.billingItem.count(), before);
      const by = (c: string) => p.rows.filter((r) => r.code === c.toUpperCase());
      assert.equal(by(`${P}up1`)[0].action, "create");
      assert.equal(by(`${P}up2`)[0].action, "error");
      assert.ok(by(`${P}up2`)[0].errors.some((e) => /never treated as 0%/.test(e)));
      assert.ok(by(`${P}up3`).every((r) => r.action === "error" && r.errors.some((e) => /appears 2 times/.test(e))));
      assert.equal(by(`${P}future`)[0].action, "error");
      assert.match(upload.errorFile(p.rows), /errors/);
    });

    await check("Upload: apply publishes clean rows, reports the rest, and a re-upload is 'unchanged'", async () => {
      const csv = [
        upload.UPLOAD_COLUMNS.join(","),
        `${P}up4,product,Up four,Hair care,unit,33051090,18,,exclusive,750,,,yes,,,`,
        `${P}up5,product,Up five,Hair care,unit,3305,,,exclusive,750,,,no,,,`,
      ].join("\n");
      const r = await upload.applyUpload(csv, "check upload", actor);
      assert.equal(r.published, 1);
      assert.equal(r.rows.find((x) => x.code === `${P}UP5`)!.action, "error");
      const again = await upload.previewUpload(csv);
      assert.equal(again.rows.find((x) => x.code === `${P}UP4`)!.action, "unchanged");
      await assert.rejects(upload.applyUpload(csv, "  ", actor), /reason/);
    });

    await check("Resolve → calculate: master terms flow into the engine unchanged", async () => {
      const it = await prisma.billingItem.findUniqueOrThrow({ where: { code: `${P}UP4` } });
      const r = (await items.resolveItems([it.id], { branchId: null, at: new Date() })).get(it.id)!;
      assert.ok(r.ok);
      if (r.ok) {
        const c = calculate({ ...local, lines: [{ ...r.line, key: "x", quantity: 2 }] });
        assert.equal(c.grandTotal, "1770.00"); // 1,500 + 18%
      }
    });
  } finally {
    await cleanup();
  }
}

(async () => {
  await engineChecks();
  if (process.env.CHECK_DB !== "0") await dbChecks();
  console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
  process.exit(process.exitCode ?? 0);
})();
