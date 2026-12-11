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

// ── Part 3: payments and the prepaid ledger (Phase 2) ────────────────────────

async function paymentChecks() {
  console.log("Payments & prepaid ledger (database)");
  const { prisma } = await import("../lib/prisma");
  const ent = await import("../lib/billing/entities");
  const pay = await import("../lib/billing/payments");
  const ledger = await import("../lib/billing/ledger");
  const { istDateKey } = await import("../lib/datetime");
  const actor = { id: null, email: "check:billing" };
  const TAG = "ZZCHK-PAY";
  const today = istDateKey(new Date());
  const yesterday = istDateKey(new Date(Date.now() - 86_400_000));
  let n = 0;
  const key = () => `${TAG}-${Date.now()}-${n++}`;
  const pdf = { fileName: "do.pdf", mime: "application/pdf", bytes: Buffer.from("%PDF-1.4 test") };

  // A valid GSTIN for a state: brute-force the check character with the module's own rule.
  const CH = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const gstin = (state: string, pan: string) => {
    for (const c of CH) if (!ent.gstinProblem(`${state}${pan}1Z${c}`)) return `${state}${pan}1Z${c}`;
    throw new Error("no check char");
  };

  async function cleanup() {
    const leads = (await prisma.lead.findMany({ where: { name: { startsWith: TAG } }, select: { id: true } })).map((l) => l.id);
    const records = (await prisma.prepaidRecord.findMany({ where: { leadId: { in: leads } }, select: { id: true } })).map((r) => r.id);
    await prisma.ledgerEntry.deleteMany({ where: { recordId: { in: records } } });
    await prisma.billingHold.deleteMany({ where: { leadId: { in: leads } } });
    const sources = (await prisma.paymentSource.findMany({ where: { leadId: { in: leads } }, select: { id: true, attachmentId: true } }));
    await prisma.fundingPortion.deleteMany({ where: { sourceId: { in: sources.map((x) => x.id) } } });
    await prisma.prepaidQuoteLink.deleteMany({ where: { recordId: { in: records } } });
    await prisma.prepaidRecord.deleteMany({ where: { id: { in: records } } });
    await prisma.paymentSource.deleteMany({ where: { leadId: { in: leads } } });
    const dos = await prisma.emiDeliveryOrder.findMany({ where: { leadId: { in: leads } }, select: { attachmentId: true } });
    await prisma.emiDeliveryOrder.deleteMany({ where: { leadId: { in: leads } } });
    const att = [...sources.map((x) => x.attachmentId), ...dos.map((d) => d.attachmentId)].filter((x): x is string => !!x);
    await prisma.billingAttachment.deleteMany({ where: { id: { in: att } } });
    await prisma.lead.deleteMany({ where: { id: { in: leads } } });
    await prisma.branch.deleteMany({ where: { code: { startsWith: "ZZCK" } } });
    await prisma.billingEntity.deleteMany({ where: { code: { startsWith: "ZZCK" } } });
  }
  await cleanup();

  try {
    await check("GSTIN: a known valid number passes; a typo in the check character or state fails", () => {
      assert.equal(ent.gstinProblem("27AAPFU0939F1ZV"), null);
      assert.match(ent.gstinProblem("27AAPFU0939F1ZW")!, /check character/);
      assert.match(ent.gstinProblem("99AAPFU0939F1ZV")!, /state code/);
      assert.ok(ent.gstinProblem("27AAPFU0939F1Z"));
    });

    const mh = await prisma.billingEntity.findUniqueOrThrow({
      where: { id: await ent.createEntity({ code: "ZZCK-MH", legalName: "Check MH", gstin: gstin("27", "ZZZZZ1234Z") }, actor) },
    });
    const ka = await prisma.billingEntity.findUniqueOrThrow({
      where: { id: await ent.createEntity({ code: "ZZCK-KA", legalName: "Check KA", gstin: gstin("29", "ZZZZZ1234Z") }, actor) },
    });
    const bMh = await prisma.branch.create({ data: { code: "ZZCK1", name: "ZZ Check Mumbai", billingEntityId: mh.id } });
    const bMh2 = await prisma.branch.create({ data: { code: "ZZCK2", name: "ZZ Check Mumbai 2", billingEntityId: mh.id } });
    const bKa = await prisma.branch.create({ data: { code: "ZZCK3", name: "ZZ Check Bengaluru", billingEntityId: ka.id } });
    const bNone = await prisma.branch.create({ data: { code: "ZZCK4", name: "ZZ Check No Entity" } });
    const A = await prisma.lead.create({ data: { name: `${TAG} Daughter`, phone: "+910000000101" } });
    const B = await prisma.lead.create({ data: { name: `${TAG} Father`, phone: "+910000000101" } }); // same phone (ENO11)

    const cash = (leadId: string, amount: string, extra: Partial<Parameters<typeof pay.recordPayment>[0]> = {}) =>
      pay.recordPayment({ idempotencyKey: key(), leadId, branchId: bMh.id, mode: "cash", purpose: "advance", amount, payerName: "Payer", actor, ...extra });
    const records = (leadId: string) => prisma.prepaidRecord.findMany({ where: { leadId }, orderBy: { businessDate: "asc" } });
    const avail = async (recordId: string) => (await ledger.recordBalances([recordId])).get(recordId)!;

    await check("A branch with no billing entity can't take money (it must say whose GSTIN)", async () => {
      await assert.rejects(pay.recordPayment({ idempotencyKey: key(), leadId: A.id, branchId: bNone.id, mode: "cash", purpose: "advance", amount: "100", payerName: "x", actor }), /no billing entity/);
    });

    await check("P02 PAY03: ₹10,000 cash + ₹10,000 POS today → ONE record, two lines, ₹20,000", async () => {
      await cash(A.id, "10000");
      const pos = await pay.recordPayment({ idempotencyKey: key(), leadId: A.id, branchId: bMh2.id, mode: "card_pos", purpose: "advance", amount: "10000", payerName: "Father", payerRelation: "parent", reference: "POS-777", posResult: "successful", actor });
      assert.equal(pos.status, "confirmed");
      const rs = await records(A.id);
      assert.equal(rs.length, 1);
      const b = await avail(rs[0].id);
      assert.equal(b.available.toFixed(2), "20000.00");
      // INV08/PC07: face value, no GST deducted.
      assert.equal(b.credited.toFixed(2), "20000.00");
      const src = await prisma.paymentSource.findUniqueOrThrow({ where: { id: pos.id } });
      assert.equal(src.settlementStatus, "pending"); // POS confirmed today, bank settlement separate
    });

    await check("P01: money on another date → a second record; days are never merged", async () => {
      await cash(A.id, "10000", { businessDate: yesterday });
      const rs = await records(A.id);
      assert.equal(rs.length, 2);
    });

    await check("T26: failed POS adds nothing; the retry with the same reference succeeds into today's record", async () => {
      const f = await pay.recordPayment({ idempotencyKey: key(), leadId: A.id, branchId: bMh.id, mode: "card_pos", purpose: "advance", amount: "5000", payerName: "P", reference: "POS-900", posResult: "failed", actor });
      assert.equal(f.status, "failed");
      const todayRec = (await records(A.id)).find((r) => r.businessDate.toISOString().slice(0, 10) === today)!;
      assert.equal((await avail(todayRec.id)).available.toFixed(2), "20000.00");
      await pay.recordPayment({ idempotencyKey: key(), leadId: A.id, branchId: bMh.id, mode: "card_pos", purpose: "advance", amount: "5000", payerName: "P", reference: "POS-900", posResult: "successful", actor });
      assert.equal((await avail(todayRec.id)).available.toFixed(2), "25000.00");
      assert.equal((await records(A.id)).length, 2);
    });

    await check("PAY01: one provider reference is one payment; a retried form is the same payment", async () => {
      await assert.rejects(
        pay.recordPayment({ idempotencyKey: key(), leadId: A.id, branchId: bMh.id, mode: "card_pos", purpose: "advance", amount: "5000", payerName: "P", reference: "pos-900", posResult: "successful", actor }),
        /already recorded/,
      );
      const k = key();
      const a = await cash(A.id, "100", { idempotencyKey: k });
      const b = await cash(A.id, "100", { idempotencyKey: k });
      assert.equal(a.id, b.id);
      assert.equal(b.created, false);
    });

    await check("T25 PAY02: a UPI claimed with a screenshot stays pending and credits nothing", async () => {
      const before = (await ledger.recordBalances((await records(A.id)).map((r) => r.id)));
      const u = await pay.recordPayment({ idempotencyKey: key(), leadId: A.id, branchId: bMh.id, mode: "upi", purpose: "advance", amount: "3000", payerName: "P", reference: "UTR-SCREEN-1", evidenceNote: "patient screenshot", actor });
      assert.equal(u.status, "pending");
      const after = await ledger.recordBalances((await records(A.id)).map((r) => r.id));
      for (const [id, b] of before) assert.equal(after.get(id)!.available.toFixed(2), b.available.toFixed(2));
    });

    await check("P03 PC02: a transfer verified today lands on its bank-received date's record, once", async () => {
      const B2 = await prisma.lead.create({ data: { name: `${TAG} Transfer`, phone: "+910000000102" } });
      const u = await pay.recordPayment({ idempotencyKey: key(), leadId: B2.id, branchId: bMh.id, mode: "bank_transfer", purpose: "advance", amount: "7000", payerName: "P", reference: "UTR-555", actor });
      const v1 = await pay.verifyBankPayment({ paymentId: u.id, receivedDate: yesterday, actor });
      const v2 = await pay.verifyBankPayment({ paymentId: u.id, receivedDate: yesterday, actor });
      assert.equal(v1.changed, true);
      assert.equal(v2.changed, false);
      const rs = await records(B2.id);
      assert.equal(rs.length, 1);
      assert.equal(rs[0].businessDate.toISOString().slice(0, 10), yesterday);
      assert.equal((await avail(rs[0].id)).available.toFixed(2), "7000.00");
      const src = await prisma.paymentSource.findUniqueOrThrow({ where: { id: u.id } });
      assert.ok(src.confirmedAt && src.recordedAt); // verification time kept apart from the payment date
    });

    await check("PC01: five same-day confirmations at once → exactly one record", async () => {
      const C = await prisma.lead.create({ data: { name: `${TAG} Concurrent`, phone: "+910000000103" } });
      await Promise.all([1, 2, 3, 4, 5].map(() => cash(C.id, "1000")));
      const rs = await records(C.id);
      assert.equal(rs.length, 1);
      assert.equal((await avail(rs[0].id)).available.toFixed(2), "5000.00");
    });

    await check("PAY01: cash from one patient in a day stays below ₹2,00,000 (s.269ST)", async () => {
      const C = await prisma.lead.create({ data: { name: `${TAG} Cash`, phone: "+910000000104" } });
      await cash(C.id, "150000");
      await assert.rejects(cash(C.id, "50000"), /269ST/);
      await cash(C.id, "49999.99");
    });

    await check("P04 PC03/PC04: use ₹12,000 of ₹20,000 → ₹8,000 left; replay is the same hold", async () => {
      const C = await prisma.lead.create({ data: { name: `${TAG} Hold`, phone: "+910000000105" } });
      await cash(C.id, "10000");
      await cash(C.id, "10000");
      const [rec] = await records(C.id);
      const op = key();
      const h = { operationKey: op, leadId: C.id, entityId: mh.id, purpose: "invoice" as const, selections: [{ recordId: rec.id, amount: "12000" }], actor };
      const h1 = await ledger.placeHold(h);
      const h2 = await ledger.placeHold(h);
      assert.equal(h1.holdId, h2.holdId);
      assert.equal(h2.created, false);
      await assert.rejects(ledger.placeHold({ ...h, selections: [{ recordId: rec.id, amount: "11000" }] }), /different amounts/);
      let b = await avail(rec.id);
      assert.equal(b.held.toFixed(2), "12000.00");
      assert.equal(b.available.toFixed(2), "8000.00");
      await ledger.redeemHold(op, { refType: "check", refId: "inv-1" }, actor);
      await ledger.redeemHold(op, { refType: "check", refId: "inv-1" }, actor); // idempotent
      b = await avail(rec.id);
      assert.equal(b.used.toFixed(2), "12000.00");
      assert.equal(b.held.toFixed(2), "0.00");
      assert.equal(b.available.toFixed(2), "8000.00");
      await assert.rejects(ledger.releaseHold(op, "x", actor), /already consumed/);
    });

    await check("P07 PC04: two bills race for the last ₹8,000 → exactly one reserves it", async () => {
      const C = await prisma.lead.create({ data: { name: `${TAG} Race`, phone: "+910000000106" } });
      await cash(C.id, "8000");
      const [rec] = await records(C.id);
      const res = await Promise.allSettled(
        [1, 2].map(() => ledger.placeHold({ operationKey: key(), leadId: C.id, entityId: mh.id, purpose: "invoice", selections: [{ recordId: rec.id, amount: "8000" }], actor })),
      );
      assert.equal(res.filter((r) => r.status === "fulfilled").length, 1);
      const rej = res.find((r) => r.status === "rejected") as PromiseRejectedResult;
      assert.match(String(rej.reason), /Only ₹0.00 is available/);
      const b = await avail(rec.id);
      assert.equal(b.available.toFixed(2), "0.00");
      assert.ok(b.available.greaterThanOrEqualTo(0));
    });

    await check("Release gives the reservation back, once", async () => {
      const C = await prisma.lead.create({ data: { name: `${TAG} Release`, phone: "+910000000107" } });
      await cash(C.id, "5000");
      const [rec] = await records(C.id);
      const op = key();
      await ledger.placeHold({ operationKey: op, leadId: C.id, entityId: mh.id, purpose: "refund", selections: [{ recordId: rec.id, amount: "3000" }], actor });
      assert.equal((await avail(rec.id)).available.toFixed(2), "2000.00");
      assert.equal((await ledger.releaseHold(op, "turned down", actor)).changed, true);
      assert.equal((await ledger.releaseHold(op, "turned down", actor)).changed, false);
      assert.equal((await avail(rec.id)).available.toFixed(2), "5000.00");
    });

    await check("G01/ENO11/PKG12: another patient (same phone) or another GSTIN can't spend the money", async () => {
      const [rec] = await records(A.id);
      await assert.rejects(ledger.placeHold({ operationKey: key(), leadId: B.id, entityId: mh.id, purpose: "invoice", selections: [{ recordId: rec.id, amount: "1" }], actor }), /different patient/);
      await assert.rejects(ledger.placeHold({ operationKey: key(), leadId: A.id, entityId: ka.id, purpose: "invoice", selections: [{ recordId: rec.id, amount: "1" }], actor }), /different GSTIN/);
      // Same patient, same day, Karnataka branch → a separate Karnataka record.
      await pay.recordPayment({ idempotencyKey: key(), leadId: A.id, branchId: bKa.id, mode: "cash", purpose: "advance", amount: "1000", payerName: "P", actor });
      const rs = await records(A.id);
      assert.equal(rs.filter((r) => r.entityId === ka.id).length, 1);
      assert.equal(rs.filter((r) => r.entityId === mh.id).length, 2);
      assert.equal((await records(B.id)).length, 0);
    });

    await check("P10: more same-date money after some was used joins that record; prior use is kept", async () => {
      const C = await prisma.lead.create({ data: { name: `${TAG} Topup`, phone: "+910000000108" } });
      await cash(C.id, "10000");
      const [rec] = await records(C.id);
      const op = key();
      await ledger.placeHold({ operationKey: op, leadId: C.id, entityId: mh.id, purpose: "invoice", selections: [{ recordId: rec.id, amount: "10000" }], actor });
      await ledger.redeemHold(op, { refType: "check", refId: "inv-2" }, actor);
      await cash(C.id, "4000");
      const rs = await records(C.id);
      assert.equal(rs.length, 1);
      const b = await avail(rs[0].id);
      assert.equal(b.used.toFixed(2), "10000.00");
      assert.equal(b.available.toFixed(2), "4000.00");
    });

    await check("PAY03/INV05: a direct bill payment creates no prepaid record", async () => {
      const C = await prisma.lead.create({ data: { name: `${TAG} Direct`, phone: "+910000000109" } });
      await pay.recordPayment({ idempotencyKey: key(), leadId: C.id, branchId: bMh.id, mode: "card_pos", purpose: "direct", amount: "1180", payerName: "P", reference: "POS-DIRECT-1", posResult: "successful", actor });
      assert.equal((await records(C.id)).length, 0);
      const m = await pay.patientMoney(C.id);
      assert.equal(m!.directUnapplied.length, 1);
      assert.equal(m!.directUnapplied[0].available, "1180.00");
    });

    await check("T28/D04 PAY08: a DO covers nothing until verified; no attachment, no DO", async () => {
      const C = await prisma.lead.create({ data: { name: `${TAG} EMI`, phone: "+910000000110" } });
      const partner = await prisma.emiPartner.findUniqueOrThrow({ where: { code: "BAJAJ" } });
      const base = { leadId: C.id, branchId: bMh.id, partnerId: partner.id, doNumber: "DO-ZZ-1", doDate: today, financedAmount: "70000", purpose: "direct" as const, payerName: "Patient", actor };
      await assert.rejects(pay.recordDeliveryOrder({ ...base, idempotencyKey: key(), attachment: null }), /Attach the Delivery Order/);
      const d = await pay.recordDeliveryOrder({ ...base, idempotencyKey: key(), attachment: pdf });
      assert.equal(await prisma.paymentSource.count({ where: { leadId: C.id } }), 0);
      await assert.rejects(pay.verifyDeliveryOrder({ doId: d.id, checks: { readable: true, patientMatches: false, amountMatches: true }, actor }), /match/);

      // D05: the same DO again is refused; a lender revision replaces the pending one.
      await assert.rejects(pay.recordDeliveryOrder({ ...base, idempotencyKey: key(), attachment: pdf }), /already attached/);
      const d2 = await pay.recordDeliveryOrder({ ...base, idempotencyKey: key(), financedAmount: "69000", revise: true, attachment: pdf });
      assert.equal((await prisma.emiDeliveryOrder.findUniqueOrThrow({ where: { id: d.id } })).status, "superseded");
      assert.equal((await prisma.emiDeliveryOrder.findUniqueOrThrow({ where: { id: d2.id } })).revision, 2);

      // D03: verified DO = confirmed EMI payment for the financed amount, settlement pending.
      const v1 = await pay.verifyDeliveryOrder({ doId: d2.id, checks: { readable: true, patientMatches: true, amountMatches: true }, actor });
      const v2 = await pay.verifyDeliveryOrder({ doId: d2.id, checks: { readable: true, patientMatches: true, amountMatches: true }, actor });
      assert.equal(v1.paymentId, v2.paymentId);
      const src = await prisma.paymentSource.findUniqueOrThrow({ where: { id: v1.paymentId } });
      assert.equal(src.status, "confirmed");
      assert.equal(src.basis, "emi_do");
      assert.equal(src.settlementStatus, "pending");
      assert.equal(src.amount.toFixed(2), "69000.00");
      await assert.rejects(pay.recordDeliveryOrder({ ...base, idempotencyKey: key(), revise: true, attachment: pdf }), /already verified/);
    });

    await check("Reject: a pending claim closes with a reason and frees its reference", async () => {
      const C = await prisma.lead.create({ data: { name: `${TAG} Reject`, phone: "+910000000111" } });
      const u = await pay.recordPayment({ idempotencyKey: key(), leadId: C.id, branchId: bMh.id, mode: "upi", purpose: "advance", amount: "500", payerName: "P", reference: "UTR-REJ", actor });
      await pay.rejectPayment({ paymentId: u.id, reason: "not in bank", actor });
      await assert.rejects(pay.verifyBankPayment({ paymentId: u.id, receivedDate: today, actor }), /rejected/);
      const again = await pay.recordPayment({ idempotencyKey: key(), leadId: C.id, branchId: bMh.id, mode: "upi", purpose: "advance", amount: "500", payerName: "P", reference: "UTR-REJ", actor });
      assert.equal(again.status, "pending");
    });

    await check("ENO08: a lead with money history is flagged so delete/merge refuse it", async () => {
      assert.equal(await pay.leadHasMoney(A.id), true);
      assert.equal(await pay.leadHasMoney(B.id), false);
    });

    await check("Entity: GSTIN can't change once money is recorded; a branch with money can't move entity", async () => {
      await assert.rejects(ent.updateEntity(mh.id, { code: "ZZCK-MH", legalName: "x", gstin: ka.gstin }, actor), /can't change/);
      await assert.rejects(ent.setBranchEntity(bMh.id, ka.id, actor), /can't be moved/);
    });
  } finally {
    await cleanup();
  }
}

// ── Part 4: bills and invoices (Phase 3) ─────────────────────────────────────

async function invoiceChecks() {
  console.log("Bills & invoices (database)");
  const { prisma } = await import("../lib/prisma");
  const ent = await import("../lib/billing/entities");
  const items = await import("../lib/billing/items");
  const pay = await import("../lib/billing/payments");
  const ledger = await import("../lib/billing/ledger");
  const bills = await import("../lib/billing/bills");
  const { istDateKey } = await import("../lib/datetime");
  const TAG = "ZZCHK-INV";
  const today = istDateKey(new Date());
  const yesterday = istDateKey(new Date(Date.now() - 86_400_000));
  let n = 0;
  const key = () => `${TAG}-${Date.now()}-${n++}`;
  const CH = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const gstin = (state: string, pan: string) => {
    for (const c of CH) if (!ent.gstinProblem(`${state}${pan}1Z${c}`)) return `${state}${pan}1Z${c}`;
    throw new Error("no check char");
  };

  async function cleanup() {
    const leads = (await prisma.lead.findMany({ where: { name: { startsWith: TAG } }, select: { id: true } })).map((l) => l.id);
    const invoices = (await prisma.billingInvoice.findMany({ where: { leadId: { in: leads } }, select: { id: true, number: true } }));
    await prisma.invoiceFunding.deleteMany({ where: { invoiceId: { in: invoices.map((i) => i.id) } } });
    await prisma.billingInvoiceLine.deleteMany({ where: { invoiceId: { in: invoices.map((i) => i.id) } } });
    await prisma.billingInvoice.deleteMany({ where: { id: { in: invoices.map((i) => i.id) } } });
    await prisma.invoice.deleteMany({ where: { number: { in: invoices.map((i) => i.number) } } });
    await prisma.billingPreview.deleteMany({ where: { leadId: { in: leads } } });
    const records = (await prisma.prepaidRecord.findMany({ where: { leadId: { in: leads } }, select: { id: true } })).map((r) => r.id);
    await prisma.ledgerEntry.deleteMany({ where: { recordId: { in: records } } });
    await prisma.billingHold.deleteMany({ where: { leadId: { in: leads } } });
    const sources = await prisma.paymentSource.findMany({ where: { leadId: { in: leads } }, select: { id: true } });
    await prisma.fundingPortion.deleteMany({ where: { sourceId: { in: sources.map((x) => x.id) } } });
    await prisma.prepaidRecord.deleteMany({ where: { id: { in: records } } });
    await prisma.paymentSource.deleteMany({ where: { leadId: { in: leads } } });
    await prisma.postSalesJourney.deleteMany({ where: { leadId: { in: leads } } });
    await prisma.lead.deleteMany({ where: { id: { in: leads } } });
    const its = (await prisma.billingItem.findMany({ where: { code: { startsWith: "ZZINV-" } }, select: { id: true } })).map((i) => i.id);
    await prisma.billingBranchPrice.deleteMany({ where: { itemId: { in: its } } });
    await prisma.billingItemVersion.deleteMany({ where: { itemId: { in: its } } });
    await prisma.billingItem.deleteMany({ where: { id: { in: its } } });
    await prisma.catalogItem.deleteMany({ where: { name: { startsWith: TAG } } });
    await prisma.branch.deleteMany({ where: { code: { startsWith: "ZZIN" } } });
    const ents = await prisma.billingEntity.findMany({ where: { code: { startsWith: "ZZIN" } }, select: { id: true } });
    await prisma.invoiceSeries.deleteMany({ where: { entityId: { in: ents.map((e) => e.id) } } });
    await prisma.billingEntity.deleteMany({ where: { id: { in: ents.map((e) => e.id) } } });
    await prisma.user.deleteMany({ where: { email: { startsWith: "zzchk-inv" } } });
  }
  await cleanup();

  try {
    await check("INV06: financial year, 16-character number rule, amount in words", () => {
      assert.equal(bills.financialYear("2026-11-30"), "2026-27");
      assert.equal(bills.financialYear("2027-03-31"), "2026-27");
      assert.equal(bills.financialYear("2027-04-01"), "2027-28");
      assert.equal(bills.invoiceNumber("MH", "2026-27", 1), "MH/2627/00001");
      assert.equal(bills.invoiceNumber("CHPMH", "2026-27", 12345), "CHPMH/2627/12345");
      assert.throws(() => bills.invoiceNumber("CHPMH", "2026-27", 123456), /16 characters/);
      assert.equal(bills.amountInWords("10512.00"), "Rupees Ten Thousand Five Hundred Twelve Only");
      assert.equal(bills.amountInWords("150000.50"), "Rupees One Lakh Fifty Thousand and Fifty Paise Only");
    });

    const actor = { id: null, email: "check:billing" };
    const u1 = await prisma.user.create({ data: { email: "zzchk-inv-1@x", name: "Preparer", role: "front_desk", passwordHash: "x" } });
    const u2 = await prisma.user.create({ data: { email: "zzchk-inv-2@x", name: "Manager", role: "branch_manager", passwordHash: "x" } });
    const prep = { id: u1.id, email: u1.email };
    const mgr = { id: u2.id, email: u2.email };

    const e = await ent.createEntity({ code: "ZZIN-MH", legalName: "Check Invoices Pvt Ltd", gstin: gstin("27", "ZZZZY1234Z"), invoicePrefix: "ZZI" }, actor);
    const eKa = await ent.createEntity({ code: "ZZIN-KA", legalName: "Check KA", gstin: gstin("29", "ZZZZY1234Z"), invoicePrefix: "ZZK" }, actor);
    const br = await prisma.branch.create({ data: { code: "ZZIN1", name: "ZZ Inv Branch", billingEntityId: e } });
    const brKa = await prisma.branch.create({ data: { code: "ZZIN2", name: "ZZ Inv KA", billingEntityId: eKa } });

    const mk = async (code: string, kind: string, f: Record<string, string>, extra: Record<string, unknown> = {}) => {
      const { itemId, versionId } = await items.createItem({ code, kind, fields: { name: code, category: "Check", unit: "unit", ...f, ...extra } as never, actor });
      await items.publishVersion({ versionId, reason: "check", actor });
      return itemId;
    };
    const svc = await mk("ZZINV-SVC", "service", { hsnSac: "999722", gstRate: "5", priceMode: "inclusive", price: "10500" });
    const prd = await mk("ZZINV-PRD", "product", { hsnSac: "33051090", gstRate: "18", priceMode: "exclusive", price: "1000" }, { stockTracked: true });
    const big = await mk("ZZINV-BIG", "service", { hsnSac: "999722", gstRate: "0", zeroRateReference: "check fixture", priceMode: "exclusive", price: "100000" });

    const lead = async (name: string) => prisma.lead.create({ data: { name: `${TAG} ${name}`, phone: "+910000000201" } });
    const pos = (leadId: string, amount: string, purpose: "advance" | "direct", date = today, branchId = br.id) =>
      pay.recordPayment({ idempotencyKey: key(), leadId, branchId, mode: "card_pos", purpose, amount, payerName: "P", reference: key(), posResult: "successful", businessDate: date, actor });
    const directPortion = async (leadId: string) => (await prisma.fundingPortion.findMany({ where: { purpose: "direct", source: { leadId } }, orderBy: { createdAt: "desc" } }))[0];
    const issue = async (id: string, by = prep) => {
      const v = (await bills.loadBill(id))!;
      return bills.issueInvoice({ previewId: id, expectedHash: v.calc!.hash, operationKey: key(), actor: by });
    };

    await check("UC I03/T02 BIL10: walk-in shampoo, no quote, no prepaid → paid invoice ZZI/yyYY/00001", async () => {
      const L = await lead("Walkin");
      const b = await bills.createBill({ leadId: L.id, branchId: br.id, actor: prep });
      await bills.addLine({ previewId: b.id, itemId: prd, quantity: "1", actor: prep });
      let v = (await bills.loadBill(b.id))!;
      assert.equal(v.calc!.grandTotal, "1180.00");
      assert.ok(v.blockers.some((x) => /in hand/.test(x)), "stock must be confirmed");
      await bills.updateLine(v.lines[0].id, { stockConfirmed: true }, prep);
      await pos(L.id, "1180", "direct");
      await bills.setFunding(b.id, [{ kind: "direct", portionId: (await directPortion(L.id)).id, amount: "1180" }]);
      v = (await bills.loadBill(b.id))!;
      assert.deepEqual(v.blockers, []);
      const r = await issue(b.id);
      assert.match(r.number, new RegExp(`^ZZI/${today.slice(2, 4)}|^ZZI/`));
      assert.ok(r.number.endsWith("/00001"));
      const inv = await prisma.billingInvoice.findUniqueOrThrow({ where: { id: r.invoiceId }, include: { lines: true, funding: true } });
      assert.equal(inv.grandTotal.toFixed(2), "1180.00");
      assert.equal(inv.funding.reduce((s, f) => s + Number(f.amount), 0).toFixed(2), "1180.00");
      assert.equal(inv.lines[0].cgst.toFixed(2), "90.00");
      assert.equal(await prisma.prepaidRecord.count({ where: { leadId: L.id } }), 0);
    });

    await check("UC I01: mixed modes + 10% bill discount → ₹10,512, within the 10% limit (no approval)", async () => {
      const L = await lead("Mixed");
      const b = await bills.createBill({ leadId: L.id, branchId: br.id, actor: prep });
      await bills.addLine({ previewId: b.id, itemId: svc, quantity: "1", actor: prep });
      await bills.addLine({ previewId: b.id, itemId: prd, quantity: "1", actor: prep });
      await bills.setBillDiscount(b.id, "percent", "10");
      const v = (await bills.loadBill(b.id))!;
      assert.equal(v.calc!.grandTotal, "10512.00");
      assert.equal(v.needsApproval, false);
    });

    await check("T16 INV07: a bill short by ₹0.01 can't issue; neither can an over-funded one", async () => {
      const L = await lead("Short");
      const b = await bills.createBill({ leadId: L.id, branchId: br.id, actor: prep });
      await bills.addLine({ previewId: b.id, itemId: svc, quantity: "1", actor: prep });
      await pos(L.id, "10500", "direct");
      const pid = (await directPortion(L.id)).id;
      await bills.setFunding(b.id, [{ kind: "direct", portionId: pid, amount: "10499.99" }]);
      await assert.rejects(issue(b.id), /still to be paid/);
      await bills.setFunding(b.id, [{ kind: "direct", portionId: pid, amount: "10500.01" }]);
      await assert.rejects(issue(b.id), /exceed|Only/);
      assert.equal(await prisma.billingInvoice.count({ where: { leadId: L.id } }), 0);
    });

    await check("T03 BIL06: a 30% price cut needs approval; never self-approved; a later change voids it", async () => {
      const L = await lead("Approval");
      const b = await bills.createBill({ leadId: L.id, branchId: br.id, actor: prep });
      await bills.addLine({ previewId: b.id, itemId: big, quantity: "1", actor: prep });
      const line = (await bills.loadBill(b.id))!.lines[0];
      await assert.rejects(bills.updateLine(line.id, { finalUnitPrice: "70000" }, prep), /Say why/);
      await bills.updateLine(line.id, { finalUnitPrice: "70000", finalPriceReason: "agreed with patient" }, prep);
      let v = (await bills.loadBill(b.id))!;
      assert.equal(v.needsApproval, true);
      assert.ok(v.blockers.some((x) => /approval/.test(x)));
      await assert.rejects(bills.approveBill({ previewId: b.id, calcHash: v.calc!.hash, reason: "ok", actor: prep }), /someone else/);
      await bills.approveBill({ previewId: b.id, calcHash: v.calc!.hash, reason: "loyal patient", actor: mgr });
      v = (await bills.loadBill(b.id))!;
      assert.ok(v.approved);
      await bills.updateLine(line.id, { quantity: "2" }, prep);
      v = (await bills.loadBill(b.id))!;
      assert.equal(v.approved, null, "a change after approval needs a new approval");
    });

    await check("UC B01/T27 PAY05: Mon ₹10k + Tue ₹10k prepaid + ₹70k direct → one ₹90k invoice, each used once", async () => {
      const L = await lead("B01");
      await pos(L.id, "10000", "advance", yesterday);
      await pos(L.id, "10000", "advance", today);
      await pos(L.id, "70000", "direct");
      const b = await bills.createBill({ leadId: L.id, branchId: br.id, actor: prep });
      await bills.addLine({ previewId: b.id, itemId: big, quantity: "1", actor: prep });
      const line = (await bills.loadBill(b.id))!.lines[0];
      await bills.updateLine(line.id, { finalUnitPrice: "90000", finalPriceReason: "final agreed price" }, prep); // 10% — at the limit
      const recs = await prisma.prepaidRecord.findMany({ where: { leadId: L.id } });
      await bills.setFunding(b.id, [
        ...recs.map((r) => ({ kind: "prepaid" as const, recordId: r.id, amount: "10000" })),
        { kind: "direct", portionId: (await directPortion(L.id)).id, amount: "70000" },
      ]);
      const r = await issue(b.id);
      const bal = await ledger.recordBalances(recs.map((x) => x.id));
      for (const x of recs) {
        assert.equal(bal.get(x.id)!.used.toFixed(2), "10000.00");
        assert.equal(bal.get(x.id)!.available.toFixed(2), "0.00");
      }
      const inv = await prisma.billingInvoice.findUniqueOrThrow({ where: { id: r.invoiceId }, include: { funding: true } });
      assert.equal(inv.funding.length, 3);
      // Redemption isn't a new collection: still exactly three payment sources.
      assert.equal(await prisma.paymentSource.count({ where: { leadId: L.id } }), 3);
    });

    await check("T13 INV10: issuing twice — sequentially and at the same instant — gives ONE invoice", async () => {
      const L = await lead("Twice");
      await pos(L.id, "10500", "direct");
      const b = await bills.createBill({ leadId: L.id, branchId: br.id, actor: prep });
      await bills.addLine({ previewId: b.id, itemId: svc, quantity: "1", actor: prep });
      await bills.setFunding(b.id, [{ kind: "direct", portionId: (await directPortion(L.id)).id, amount: "10500" }]);
      const v = (await bills.loadBill(b.id))!;
      const [a, c] = await Promise.all([
        bills.issueInvoice({ previewId: b.id, expectedHash: v.calc!.hash, operationKey: key(), actor: prep }),
        bills.issueInvoice({ previewId: b.id, expectedHash: v.calc!.hash, operationKey: key(), actor: prep }),
      ]);
      assert.equal(a.invoiceId, c.invoiceId);
      const again = await bills.issueInvoice({ previewId: b.id, expectedHash: v.calc!.hash, operationKey: key(), actor: prep });
      assert.equal(again.invoiceId, a.invoiceId);
      assert.equal(again.created, false);
      assert.equal(await prisma.billingInvoice.count({ where: { leadId: L.id } }), 1);
      assert.equal(await prisma.invoiceFunding.count({ where: { invoice: { leadId: L.id } } }), 1);
    });

    await check("PC04/P07: two bills race for the same last ₹10,500 of prepaid → exactly one issues", async () => {
      const L = await lead("Race");
      await pos(L.id, "10500", "advance");
      const [rec] = await prisma.prepaidRecord.findMany({ where: { leadId: L.id } });
      const mkBill = async () => {
        const b = await bills.createBill({ leadId: L.id, branchId: br.id, actor: prep });
        await bills.addLine({ previewId: b.id, itemId: svc, quantity: "1", actor: prep });
        await bills.setFunding(b.id, [{ kind: "prepaid", recordId: rec.id, amount: "10500" }]);
        return b.id;
      };
      const ids = [await mkBill(), await mkBill()];
      const res = await Promise.allSettled(ids.map((id) => issue(id)));
      assert.equal(res.filter((r) => r.status === "fulfilled").length, 1);
      const bal = (await ledger.recordBalances([rec.id])).get(rec.id)!;
      assert.equal(bal.used.toFixed(2), "10500.00");
      assert.ok(bal.available.greaterThanOrEqualTo(0));
    });

    await check("T11 INV06: concurrent issues at one entity get distinct, consecutive numbers", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) {
        const L = await lead(`Num${i}`);
        await pos(L.id, "1180", "direct");
        const b = await bills.createBill({ leadId: L.id, branchId: br.id, actor: prep });
        await bills.addLine({ previewId: b.id, itemId: prd, quantity: "1", actor: prep });
        const v = (await bills.loadBill(b.id))!;
        await bills.updateLine(v.lines[0].id, { stockConfirmed: true }, prep);
        await bills.setFunding(b.id, [{ kind: "direct", portionId: (await directPortion(L.id)).id, amount: "1180" }]);
        ids.push(b.id);
      }
      const res = await Promise.all(ids.map((id) => issue(id)));
      const nums = res.map((r) => Number(r.number.split("/")[2])).sort((a, b) => a - b);
      assert.equal(new Set(nums).size, 4);
      assert.equal(nums[3] - nums[0], 3);
    });

    await check("X21 INV01/BIL02: a master price change marks the bill stale; refresh updates it", async () => {
      const L = await lead("Stale");
      const b = await bills.createBill({ leadId: L.id, branchId: br.id, actor: prep });
      await bills.addLine({ previewId: b.id, itemId: big, quantity: "1", actor: prep });
      const before = (await bills.loadBill(b.id))!.calc!.hash;
      const d = await items.openDraft(big, actor);
      await items.updateDraft(d, { name: "ZZINV-BIG", category: "Check", unit: "unit", hsnSac: "999722", gstRate: "0", zeroRateReference: "check fixture", priceMode: "exclusive", price: "110000" }, actor);
      await items.publishVersion({ versionId: d, reason: "check rise", actor });
      let v = (await bills.loadBill(b.id))!;
      assert.ok(v.blockers.some((x) => /Price list changed/.test(x)));
      await assert.rejects(bills.issueInvoice({ previewId: b.id, expectedHash: before, operationKey: key(), actor: prep }), /Price list changed|still to be paid/);
      const r = await bills.refreshPrices(b.id, prep);
      assert.equal(r.changed[0].to, "110000.00");
      v = (await bills.loadBill(b.id))!;
      assert.notEqual(v.calc!.hash, before);
      assert.equal(v.calc!.grandTotal, "110000.00");
    });

    await check("Issue refuses a total the person didn't review (expected hash)", async () => {
      const L = await lead("Hash");
      await pos(L.id, "10500", "direct");
      const b = await bills.createBill({ leadId: L.id, branchId: br.id, actor: prep });
      await bills.addLine({ previewId: b.id, itemId: svc, quantity: "1", actor: prep });
      await bills.setFunding(b.id, [{ kind: "direct", portionId: (await directPortion(L.id)).id, amount: "10500" }]);
      await assert.rejects(bills.issueInvoice({ previewId: b.id, expectedHash: "stale", operationKey: key(), actor: prep }), /changed since you reviewed/);
    });

    await check("PKG12/G01: Karnataka money can't fund a Mumbai bill", async () => {
      const L = await lead("Cross");
      await pos(L.id, "10500", "advance", today, brKa.id);
      const [rec] = await prisma.prepaidRecord.findMany({ where: { leadId: L.id } });
      const b = await bills.createBill({ leadId: L.id, branchId: br.id, actor: prep });
      await assert.rejects(bills.setFunding(b.id, [{ kind: "prepaid", recordId: rec.id, amount: "1" }]), /different GSTIN/);
    });

    await check("BIL05/ENO02: billing a copied quote converts THAT quote; a direct bill converts none", async () => {
      const L = await lead("Quote");
      const cat = await prisma.catalogItem.create({ data: { type: "service", category: "Check", name: `${TAG} cat`, price: 10000 } });
      await prisma.billingItem.update({ where: { id: svc }, data: { catalogItemId: cat.id } });
      const q = await prisma.quote.create({ data: { leadId: L.id, treatment: "Check svc", catalogItemId: cat.id, status: "accepted", price: 10500, quantity: 1 } });
      const other = await prisma.quote.create({ data: { leadId: L.id, treatment: "Other", status: "sent", price: 50000 } });
      const b = await bills.createBill({ leadId: L.id, branchId: br.id, quoteId: q.id, actor: prep });
      assert.equal(b.warning, null);
      const v = (await bills.loadBill(b.id))!;
      assert.equal(v.lines.length, 1);
      await pos(L.id, v.calc!.grandTotal, "direct");
      await bills.setFunding(b.id, [{ kind: "direct", portionId: (await directPortion(L.id)).id, amount: v.calc!.grandTotal }]);
      const r = await issue(b.id);
      assert.equal((await prisma.quote.findUniqueOrThrow({ where: { id: q.id } })).status, "converted");
      assert.equal((await prisma.quote.findUniqueOrThrow({ where: { id: other.id } })).status, "sent");
      assert.equal(await prisma.invoice.count({ where: { number: r.number, quoteId: q.id } }), 1);
      await prisma.billingItem.update({ where: { id: svc }, data: { catalogItemId: null } });
    });

    await check("Issued bills are frozen: no edits, no abandon", async () => {
      const issued = await prisma.billingPreview.findFirstOrThrow({ where: { status: "issued", lead: { name: { startsWith: TAG } } }, include: { lines: true } });
      await assert.rejects(bills.updateLine(issued.lines[0].id, { quantity: "3" }, prep), /issued/);
      await assert.rejects(bills.abandonBill(issued.id, prep), /issued/);
    });
  } finally {
    await cleanup();
  }
}

// ── Part 5: packages and the session ledger (Phase 4) ────────────────────────

async function packageChecks() {
  console.log("Packages & sessions (database)");
  const { prisma } = await import("../lib/prisma");
  const ent = await import("../lib/billing/entities");
  const items = await import("../lib/billing/items");
  const pay = await import("../lib/billing/payments");
  const bills = await import("../lib/billing/bills");
  const master = await import("../lib/billing/packageMaster");
  const pk = await import("../lib/billing/packages");
  const TAG = "ZZCHK-PKG";
  let n = 0;
  const key = () => `${TAG}-${Date.now()}-${n++}`;
  const CH = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const gstin = (state: string, pan: string) => {
    for (const c of CH) if (!ent.gstinProblem(`${state}${pan}1Z${c}`)) return `${state}${pan}1Z${c}`;
    throw new Error("no check char");
  };

  async function cleanup() {
    const leads = (await prisma.lead.findMany({ where: { name: { startsWith: TAG } }, select: { id: true } })).map((l) => l.id);
    const pkgs = await prisma.patientPackage.findMany({ where: { leadId: { in: leads } }, select: { id: true } });
    const pitems = await prisma.patientPackageItem.findMany({ where: { packageId: { in: pkgs.map((x) => x.id) } }, select: { id: true } });
    await prisma.packageUnitEvent.deleteMany({ where: { itemId: { in: pitems.map((x) => x.id) } } });
    await prisma.patientPackageItem.deleteMany({ where: { id: { in: pitems.map((x) => x.id) } } });
    await prisma.patientPackageChange.deleteMany({ where: { packageId: { in: pkgs.map((x) => x.id) } } });
    await prisma.patientPackage.deleteMany({ where: { id: { in: pkgs.map((x) => x.id) } } });
    const invoices = await prisma.billingInvoice.findMany({ where: { leadId: { in: leads } }, select: { id: true } });
    await prisma.invoiceFunding.deleteMany({ where: { invoiceId: { in: invoices.map((i) => i.id) } } });
    await prisma.billingInvoiceLine.deleteMany({ where: { invoiceId: { in: invoices.map((i) => i.id) } } });
    await prisma.billingInvoice.deleteMany({ where: { id: { in: invoices.map((i) => i.id) } } });
    await prisma.billingPreview.deleteMany({ where: { leadId: { in: leads } } });
    const sources = await prisma.paymentSource.findMany({ where: { leadId: { in: leads } }, select: { id: true } });
    await prisma.fundingPortion.deleteMany({ where: { sourceId: { in: sources.map((x) => x.id) } } });
    await prisma.paymentSource.deleteMany({ where: { leadId: { in: leads } } });
    await prisma.appointment.deleteMany({ where: { leadId: { in: leads } } });
    await prisma.lead.deleteMany({ where: { id: { in: leads } } });
    await prisma.appointmentType.deleteMany({ where: { name: { startsWith: TAG } } });
    const bp = await prisma.billingPackage.findMany({ where: { code: { startsWith: "ZZPKG-" } }, select: { id: true } });
    const bpv = await prisma.billingPackageVersion.findMany({ where: { packageId: { in: bp.map((x) => x.id) } }, select: { id: true } });
    await prisma.billingPackageComponent.deleteMany({ where: { versionId: { in: bpv.map((x) => x.id) } } });
    await prisma.billingPackageVersion.deleteMany({ where: { id: { in: bpv.map((x) => x.id) } } });
    await prisma.billingPackage.deleteMany({ where: { id: { in: bp.map((x) => x.id) } } });
    const its = (await prisma.billingItem.findMany({ where: { code: { startsWith: "ZZPKI-" } }, select: { id: true } })).map((i) => i.id);
    await prisma.billingItemVersion.deleteMany({ where: { itemId: { in: its } } });
    await prisma.billingItem.deleteMany({ where: { id: { in: its } } });
    await prisma.branch.deleteMany({ where: { code: { startsWith: "ZZPK" } } });
    const ents = await prisma.billingEntity.findMany({ where: { code: { startsWith: "ZZPK" } }, select: { id: true } });
    await prisma.invoiceSeries.deleteMany({ where: { entityId: { in: ents.map((e) => e.id) } } });
    await prisma.billingEntity.deleteMany({ where: { id: { in: ents.map((e) => e.id) } } });
    await prisma.user.deleteMany({ where: { email: { startsWith: "zzchk-pkg" } } });
  }
  await cleanup();

  try {
    const actor = { id: null, email: "check:billing" };
    const mkUser = async (k: string, role: string) => {
      const u = await prisma.user.create({ data: { email: `zzchk-pkg-${k}@x`, name: k, role, passwordHash: "x" } });
      return { id: u.id, email: u.email };
    };
    const desk = await mkUser("desk", "front_desk");
    const doc = await mkUser("doctor", "doctor");
    const mgr = await mkUser("mgr", "branch_manager");

    const eMh = await ent.createEntity({ code: "ZZPK-MH", legalName: "Pkg MH", gstin: gstin("27", "ZZZZX1234Z"), invoicePrefix: "ZZP" }, actor);
    const eKa = await ent.createEntity({ code: "ZZPK-KA", legalName: "Pkg KA", gstin: gstin("29", "ZZZZX1234Z"), invoicePrefix: "ZZQ" }, actor);
    const b1 = await prisma.branch.create({ data: { code: "ZZPK1", name: "ZZ Pkg Mumbai 1", billingEntityId: eMh } });
    const b2 = await prisma.branch.create({ data: { code: "ZZPK2", name: "ZZ Pkg Mumbai 2", billingEntityId: eMh } });
    const bKa = await prisma.branch.create({ data: { code: "ZZPK3", name: "ZZ Pkg Bengaluru", billingEntityId: eKa } });
    const type = await prisma.appointmentType.create({ data: { name: `${TAG} PRP`, durationMin: 30 } });

    const mkItem = async (code: string, kind: string, f: Record<string, unknown>) => {
      const { itemId, versionId } = await items.createItem({ code, kind, fields: { name: code, category: "Check", unit: kind === "service" ? "session" : "unit", ...f } as never, actor });
      await items.publishVersion({ versionId, reason: "check", actor });
      return itemId;
    };
    const prp = await mkItem("ZZPKI-PRP", "service", { hsnSac: "999722", gstRate: "5", priceMode: "exclusive", price: "12000" });
    const kit = await mkItem("ZZPKI-KIT", "product", { hsnSac: "33051090", gstRate: "18", priceMode: "exclusive", price: "500", stockTracked: true });

    let pkgId = "";
    await check("PKG01: a package needs validity, terms and billable components; only a product may be free", async () => {
      const r = await master.createPackage({ code: "ZZPKG-PRP4", fields: { name: "PRP x4 + care kit", components: [{ itemId: prp, units: 4, allocatedUnitBase: "0" }, { itemId: kit, units: 1, allocatedUnitBase: "0" }] }, actor });
      pkgId = r.packageId;
      const v = await prisma.billingPackageVersion.findFirstOrThrow({ where: { packageId: pkgId } });
      await assert.rejects(master.publishPackage(v.id, "x", actor), /Validity|Cancellation|only a product/);
      await master.updatePackageDraft(v.id, { name: "PRP x4 + care kit", validityDays: 180, cancellationTerms: "Unused sessions reviewed by Accounts", components: [{ itemId: prp, units: 4, allocatedUnitBase: "10000" }, { itemId: kit, units: 1, allocatedUnitBase: "0" }] }, actor);
      await master.publishPackage(v.id, "launch", actor);
      const res = await master.resolvePackage(pkgId, { branchId: b1.id, at: new Date() });
      assert.ok(res.ok);
      if (res.ok) assert.equal(res.total, "40000.00");
    });

    const L = await prisma.lead.create({ data: { name: `${TAG} Patient`, phone: "+910000000301" } });
    const appt = async (status = "booked", branchId = b1.id, days = 1) =>
      prisma.appointment.create({ data: { leadId: L.id, branchId, typeId: type.id, startAt: new Date(Date.now() + days * 86_400_000), endAt: new Date(Date.now() + days * 86_400_000 + 1_800_000), status } });
    let itemPrp = "";
    let itemKit = "";

    await check("PKG03/INV04 E02: sell the package — component lines at their own rates; the paid invoice grants it once", async () => {
      const b = await bills.createBill({ leadId: L.id, branchId: b1.id, actor: desk });
      await bills.addPackage({ previewId: b.id, packageId: pkgId, actor: desk });
      const v = (await bills.loadBill(b.id))!;
      assert.equal(v.lines.length, 2);
      assert.equal(v.calc!.grandTotal, "42000.00"); // 40,000 + 5%; the kit is included at nil
      assert.deepEqual(v.calc!.rateGroups.map((g) => g.rate), ["5", "18"]);
      assert.deepEqual(v.blockers.filter((x) => /in hand/.test(x)), [], "an included kit is handed over later, not confirmed now");
      await assert.rejects(bills.updateLine(v.lines[0].id, { quantity: "5" }, desk), /fixed/);
      // Nothing is granted before the invoice exists.
      assert.equal(await prisma.patientPackage.count({ where: { leadId: L.id } }), 0);
      await pay.recordPayment({ idempotencyKey: key(), leadId: L.id, branchId: b1.id, mode: "card_pos", purpose: "direct", amount: "42000", payerName: "P", reference: key(), posResult: "successful", actor });
      const portion = await prisma.fundingPortion.findFirstOrThrow({ where: { source: { leadId: L.id }, purpose: "direct" } });
      await bills.setFunding(b.id, [{ kind: "direct", portionId: portion.id, amount: "42000" }]);
      const v2 = (await bills.loadBill(b.id))!;
      const r1 = await bills.issueInvoice({ previewId: b.id, expectedHash: v2.calc!.hash, operationKey: key(), actor: desk });
      await bills.issueInvoice({ previewId: b.id, expectedHash: v2.calc!.hash, operationKey: key(), actor: desk });
      const pkgs = await prisma.patientPackage.findMany({ where: { leadId: L.id }, include: { items: true } });
      assert.equal(pkgs.length, 1);
      assert.equal(pkgs[0].invoiceId, r1.invoiceId);
      itemPrp = pkgs[0].items.find((i) => i.itemId === prp)!.id;
      itemKit = pkgs[0].items.find((i) => i.itemId === kit)!.id;
      const bal = (await pk.unitBalances([itemPrp])).get(itemPrp)!;
      assert.equal(bal.granted, 4);
      assert.equal(bal.available, 4);
      assert.equal(bal.deferred, "40000.00");
    });

    await check("BIL04/PKG09 T20: billing PRP again shows it's already in their package", async () => {
      const b = await bills.createBill({ leadId: L.id, branchId: b1.id, actor: desk });
      await bills.addLine({ previewId: b.id, itemId: prp, quantity: "1", actor: desk });
      const v = (await bills.loadBill(b.id))!;
      assert.ok(v.notes.some((x) => /4 unused/.test(x)));
      await bills.abandonBill(b.id, desk);
    });

    const A = await appt();
    const B = await appt();
    const C = await appt();
    await check("PKG06: a booking holds one session; holding again is a no-op", async () => {
      assert.equal((await pk.reserveUnit({ itemId: itemPrp, appointmentId: A.id, actor: desk })).created, true);
      assert.equal((await pk.reserveUnit({ itemId: itemPrp, appointmentId: A.id, actor: desk })).created, false);
      await pk.reserveUnit({ itemId: itemPrp, appointmentId: B.id, actor: desk });
      await pk.reserveUnit({ itemId: itemPrp, appointmentId: C.id, actor: desk });
      const b = (await pk.unitBalances([itemPrp])).get(itemPrp)!;
      assert.equal(b.reserved, 3);
      assert.equal(b.available, 1);
    });

    await check("T17 K03: two bookings race for the last session — one wins", async () => {
      const D1 = await appt();
      const D2 = await appt("booked", b2.id);
      const res = await Promise.allSettled([D1, D2].map((a) => pk.reserveUnit({ itemId: itemPrp, appointmentId: a.id, actor: desk })));
      assert.equal(res.filter((r) => r.status === "fulfilled").length, 1);
      assert.match(String((res.find((r) => r.status === "rejected") as PromiseRejectedResult).reason), /No .* sessions left/);
      assert.equal((await pk.unitBalances([itemPrp])).get(itemPrp)!.available, 0);
    });

    await check("PKG06: rescheduling moves the hold — Monday→Thursday is still ONE session", async () => {
      await prisma.appointment.update({ where: { id: B.id }, data: { status: "rescheduled" } });
      const B2 = await appt("booked", b1.id, 4);
      await pk.moveReservations(B.id, B2.id, desk);
      const b = (await pk.unitBalances([itemPrp])).get(itemPrp)!;
      assert.ok(b.reservedFor.includes(B2.id) && !b.reservedFor.includes(B.id));
      assert.equal(b.reserved, 4);
      assert.equal(b.available, 0);
    });

    await check("T19 PKG08: a no-show gives the session back without using it; a dead booking never holds", async () => {
      await prisma.appointment.update({ where: { id: C.id }, data: { status: "no_show" } });
      await pk.releaseForAppointment(C.id, "no_show", desk);
      let b = (await pk.unitBalances([itemPrp])).get(itemPrp)!;
      assert.equal(b.available, 1);
      assert.equal(b.consumed, 0);
      await assert.rejects(pk.recordDelivery({ itemId: itemPrp, appointmentId: C.id, attested: true, actor: doc }), /missed visit/);
      // Fail-safe: a booking cancelled WITHOUT the hook running stops holding at once.
      const D = (await pk.unitBalances([itemPrp])).get(itemPrp)!.reservedFor.find((x) => x !== A.id && x !== B.id && x !== C.id)!;
      await prisma.appointment.update({ where: { id: D }, data: { status: "cancelled" } });
      b = (await pk.unitBalances([itemPrp])).get(itemPrp)!;
      assert.ok(!b.reservedFor.includes(D), "a cancelled booking holds nothing");
      assert.equal(b.available, 2);
    });

    await check("T18 PKG07: a signed completion uses one session once; unsigned or unattested never", async () => {
      await assert.rejects(pk.recordDelivery({ itemId: itemPrp, appointmentId: A.id, attested: false, actor: doc }), /Confirm you performed/);
      await prisma.appointment.update({ where: { id: A.id }, data: { status: "completed" } });
      const before = (await pk.unitBalances([itemPrp])).get(itemPrp)!;
      const [r1, r2] = await Promise.all([1, 2].map(() => pk.recordDelivery({ itemId: itemPrp, appointmentId: A.id, attested: true, actor: doc })));
      assert.equal(r1.eventId, r2.eventId);
      const after = (await pk.unitBalances([itemPrp])).get(itemPrp)!;
      assert.equal(after.consumed, 1);
      assert.equal(after.available, before.available, "used from its own reservation");
      // K01: one of four delivered → ₹10,000 recognised, ₹30,000 still deferred.
      assert.equal(after.delivered, "10000.00");
      assert.equal(after.deferred, "30000.00");
    });

    await check("PKG07: a signed correction reverses one delivery, once", async () => {
      const ev = await prisma.packageUnitEvent.findFirstOrThrow({ where: { itemId: itemPrp, kind: "consume" } });
      await pk.reverseDelivery({ eventId: ev.id, reason: "signed on the wrong patient", actor: doc });
      await assert.rejects(pk.reverseDelivery({ eventId: ev.id, reason: "again", actor: doc }), /already reversed/);
      const b = (await pk.unitBalances([itemPrp])).get(itemPrp)!;
      assert.equal(b.consumed, 0);
      assert.equal(b.delivered, "0.00");
    });

    await check("T22 PKG11: another branch under the same GSTIN can deliver; PKG12 a different GSTIN can't", async () => {
      const r = await pk.recordDelivery({ itemId: itemPrp, branchId: b2.id, operationKey: key(), attested: true, actor: doc });
      assert.equal(r.created, true);
      await assert.rejects(pk.recordDelivery({ itemId: itemPrp, branchId: bKa.id, operationKey: key(), attested: true, actor: doc }), /Transfer approval required/);
      const K = await appt("booked", bKa.id);
      await assert.rejects(pk.reserveUnit({ itemId: itemPrp, appointmentId: K.id, actor: desk }), /Transfer approval required/);
      const none = await prisma.branch.create({ data: { code: "ZZPK4", name: "ZZ Pkg No GSTIN" } });
      await assert.rejects(pk.recordDelivery({ itemId: itemPrp, branchId: none.id, operationKey: key(), attested: true, actor: doc }), /no billing entity/);
    });

    await check("BIL11: the included kit is handed over once, recognising nil value", async () => {
      const op = key();
      const r1 = await pk.recordDelivery({ itemId: itemKit, branchId: b1.id, operationKey: op, attested: true, actor: desk });
      const r2 = await pk.recordDelivery({ itemId: itemKit, branchId: b1.id, operationKey: op, attested: true, actor: desk });
      assert.equal(r1.eventId, r2.eventId);
      const b = (await pk.unitBalances([itemKit])).get(itemKit)!;
      assert.equal(b.consumed, 1);
      assert.equal(b.delivered, "0.00");
    });

    await check("T21 PKG10: an extension needs someone else's approval and keeps the original date", async () => {
      const pkg = await prisma.patientPackage.findFirstOrThrow({ where: { leadId: L.id } });
      const orig = pkg.validUntil!.toISOString().slice(0, 10);
      const later = new Date(pkg.validUntil!.getTime() + 30 * 86_400_000).toISOString().slice(0, 10);
      await pk.requestChange({ packageId: pkg.id, kind: "extend", newValidUntil: later, reason: "medical break", actor: desk });
      const ch = await prisma.patientPackageChange.findFirstOrThrow({ where: { packageId: pkg.id, kind: "extend" } });
      await assert.rejects(pk.decideChange({ changeId: ch.id, approve: true, note: "ok", actor: desk }), /someone else/);
      await pk.decideChange({ changeId: ch.id, approve: true, note: "doctor advised", actor: mgr });
      const p2 = await prisma.patientPackage.findUniqueOrThrow({ where: { id: pkg.id } });
      assert.equal(p2.validUntil!.toISOString().slice(0, 10), later);
      assert.equal(p2.originalValidUntil!.toISOString().slice(0, 10), orig);
    });

    await check("PKG10: an expired package can't be booked", async () => {
      const pkg = await prisma.patientPackage.findFirstOrThrow({ where: { leadId: L.id } });
      const keep = pkg.validUntil;
      await prisma.patientPackage.update({ where: { id: pkg.id }, data: { validUntil: new Date(Date.now() - 2 * 86_400_000) } });
      const E = await appt();
      await assert.rejects(pk.reserveUnit({ itemId: itemPrp, appointmentId: E.id, actor: desk }), /valid until/);
      await prisma.patientPackage.update({ where: { id: pkg.id }, data: { validUntil: keep } });
    });

    await check("T24 PKG15 K02: stopping freezes, then retires unused sessions once — delivered ones and the money untouched", async () => {
      const pkg = await prisma.patientPackage.findFirstOrThrow({ where: { leadId: L.id } });
      const paymentsBefore = await prisma.paymentSource.count({ where: { leadId: L.id } });
      const before = (await pk.unitBalances([itemPrp])).get(itemPrp)!;
      await pk.requestChange({ packageId: pkg.id, kind: "stop", reason: "patient moving abroad", actor: desk });
      const F = await appt();
      await assert.rejects(pk.reserveUnit({ itemId: itemPrp, appointmentId: F.id, actor: desk }), /stop request/);
      const ch = await prisma.patientPackageChange.findFirstOrThrow({ where: { packageId: pkg.id, kind: "stop" } });
      await pk.decideChange({ changeId: ch.id, approve: true, note: "approved per terms", actor: mgr });
      await assert.rejects(pk.decideChange({ changeId: ch.id, approve: true, note: "again", actor: mgr }), /already approved/);
      const after = (await pk.unitBalances([itemPrp])).get(itemPrp)!;
      assert.equal(after.consumed, before.consumed, "delivered sessions preserved");
      assert.equal(after.available, 0);
      assert.equal(after.reserved, 0);
      assert.equal(after.retired, before.available + before.reserved);
      assert.equal(after.granted, after.consumed + after.retired + after.reserved + after.available);
      assert.equal(await prisma.paymentSource.count({ where: { leadId: L.id } }), paymentsBefore, "no refund or credit created");
      assert.equal((await prisma.patientPackage.findUniqueOrThrow({ where: { id: pkg.id } })).status, "stopped");
    });

    await check("PKG14: per-unit value rounds so the units add up exactly to the package value", async () => {
      const p3 = await master.createPackage({ code: "ZZPKG-THREE", fields: { name: "Three", validityDays: 90, cancellationTerms: "t", components: [{ itemId: prp, units: 3, allocatedUnitBase: "3333.33" }] }, actor });
      const v3 = await prisma.billingPackageVersion.findFirstOrThrow({ where: { packageId: p3.packageId } });
      await master.publishPackage(v3.id, "check", actor);
      const L2 = await prisma.lead.create({ data: { name: `${TAG} Three`, phone: "+910000000302" } });
      const b = await bills.createBill({ leadId: L2.id, branchId: b1.id, actor: desk });
      await bills.addPackage({ previewId: b.id, packageId: p3.packageId, actor: desk });
      // 10% off 9,999.99 → 8,999.99 taxable, which doesn't split evenly in three.
      await bills.setBillDiscount(b.id, "percent", "10");
      const v = (await bills.loadBill(b.id))!;
      await pay.recordPayment({ idempotencyKey: key(), leadId: L2.id, branchId: b1.id, mode: "card_pos", purpose: "direct", amount: v.calc!.grandTotal, payerName: "P", reference: key(), posResult: "successful", actor });
      const portion = await prisma.fundingPortion.findFirstOrThrow({ where: { source: { leadId: L2.id }, purpose: "direct" } });
      await bills.setFunding(b.id, [{ kind: "direct", portionId: portion.id, amount: v.calc!.grandTotal }]);
      const v2 = (await bills.loadBill(b.id))!;
      await bills.issueInvoice({ previewId: b.id, expectedHash: v2.calc!.hash, operationKey: key(), actor: desk });
      const it = await prisma.patientPackageItem.findFirstOrThrow({ where: { package: { leadId: L2.id } } });
      for (let i = 0; i < 3; i++) await pk.recordDelivery({ itemId: it.id, branchId: b1.id, operationKey: key(), attested: true, actor: doc });
      const vals = (await prisma.packageUnitEvent.findMany({ where: { itemId: it.id, kind: "consume" }, orderBy: { createdAt: "asc" } })).map((e) => e.value!.toFixed(2));
      assert.equal(it.totalValue.toFixed(2), "8999.99");
      assert.deepEqual(vals, ["3000.00", "2999.99", "3000.00"]);
      const b3 = (await pk.unitBalances([it.id])).get(it.id)!;
      assert.equal(b3.delivered, it.totalValue.toFixed(2));
      assert.equal(b3.deferred, "0.00");
      await assert.rejects(pk.recordDelivery({ itemId: it.id, branchId: b1.id, operationKey: key(), attested: true, actor: doc }), /Only 0/);
    });
  } finally {
    await cleanup();
  }
}

// ── Part 6: corrections, refunds, reversals (Phase 5) ────────────────────────

async function correctionChecks() {
  console.log("Corrections, refunds & reversals (database)");
  const { prisma } = await import("../lib/prisma");
  const ent = await import("../lib/billing/entities");
  const items = await import("../lib/billing/items");
  const pay = await import("../lib/billing/payments");
  const bills = await import("../lib/billing/bills");
  const ledger = await import("../lib/billing/ledger");
  const corr = await import("../lib/billing/corrections");
  const refunds = await import("../lib/billing/refunds");
  const rev = await import("../lib/billing/reversals");
  const master = await import("../lib/billing/packageMaster");
  const pk = await import("../lib/billing/packages");
  const { directLeft } = await import("../lib/billing/directFunds");
  const TAG = "ZZCHK-COR";
  let n = 0;
  const key = () => `${TAG}-${Date.now()}-${n++}`;
  const CH = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const gstin = (state: string, pan: string) => {
    for (const c of CH) if (!ent.gstinProblem(`${state}${pan}1Z${c}`)) return `${state}${pan}1Z${c}`;
    throw new Error("no check char");
  };

  async function cleanup() {
    const leads = (await prisma.lead.findMany({ where: { name: { startsWith: TAG } }, select: { id: true } })).map((l) => l.id);
    await prisma.accountsException.deleteMany({ where: { leadId: { in: leads } } });
    const refs = await prisma.refundRequest.findMany({ where: { leadId: { in: leads } }, select: { id: true } });
    await prisma.refundAllocation.deleteMany({ where: { refundId: { in: refs.map((r) => r.id) } } });
    await prisma.refundRequest.deleteMany({ where: { id: { in: refs.map((r) => r.id) } } });
    const pkgs = await prisma.patientPackage.findMany({ where: { leadId: { in: leads } }, select: { id: true } });
    const pitems = await prisma.patientPackageItem.findMany({ where: { packageId: { in: pkgs.map((x) => x.id) } }, select: { id: true } });
    await prisma.packageUnitEvent.deleteMany({ where: { itemId: { in: pitems.map((x) => x.id) } } });
    await prisma.patientPackageItem.deleteMany({ where: { id: { in: pitems.map((x) => x.id) } } });
    await prisma.patientPackageChange.deleteMany({ where: { packageId: { in: pkgs.map((x) => x.id) } } });
    await prisma.patientPackage.deleteMany({ where: { id: { in: pkgs.map((x) => x.id) } } });
    const invoices = await prisma.billingInvoice.findMany({ where: { leadId: { in: leads } }, select: { id: true } });
    const ids = invoices.map((i) => i.id);
    const cors = await prisma.invoiceCorrection.findMany({ where: { invoiceId: { in: ids } }, select: { id: true } });
    await prisma.invoiceFunding.deleteMany({ where: { invoiceId: { in: ids } } });
    await prisma.replacementFunding.deleteMany({ where: { correctionId: { in: cors.map((c) => c.id) } } });
    await prisma.billingPreview.updateMany({ where: { leadId: { in: leads } }, data: { correctionId: null } });
    await prisma.invoiceCorrection.deleteMany({ where: { id: { in: cors.map((c) => c.id) } } });
    await prisma.billingInvoiceLine.deleteMany({ where: { invoiceId: { in: ids } } });
    await prisma.billingInvoice.updateMany({ where: { id: { in: ids } }, data: { replacesInvoiceId: null } });
    await prisma.billingInvoice.deleteMany({ where: { id: { in: ids } } });
    await prisma.billingPreview.deleteMany({ where: { leadId: { in: leads } } });
    const records = (await prisma.prepaidRecord.findMany({ where: { leadId: { in: leads } }, select: { id: true } })).map((r) => r.id);
    await prisma.ledgerEntry.deleteMany({ where: { recordId: { in: records } } });
    await prisma.billingHold.deleteMany({ where: { leadId: { in: leads } } });
    const sources = await prisma.paymentSource.findMany({ where: { leadId: { in: leads } }, select: { id: true } });
    await prisma.paymentReversal.deleteMany({ where: { sourceId: { in: sources.map((x) => x.id) } } });
    const portions = await prisma.fundingPortion.findMany({ where: { sourceId: { in: sources.map((x) => x.id) } }, select: { id: true } });
    await prisma.portionDeduction.deleteMany({ where: { portionId: { in: portions.map((x) => x.id) } } });
    await prisma.fundingPortion.deleteMany({ where: { id: { in: portions.map((x) => x.id) } } });
    await prisma.prepaidRecord.deleteMany({ where: { id: { in: records } } });
    await prisma.paymentSource.deleteMany({ where: { leadId: { in: leads } } });
    await prisma.appointment.deleteMany({ where: { leadId: { in: leads } } });
    await prisma.lead.deleteMany({ where: { id: { in: leads } } });
    const bp = await prisma.billingPackage.findMany({ where: { code: { startsWith: "ZZCORPKG" } }, select: { id: true } });
    const bpv = await prisma.billingPackageVersion.findMany({ where: { packageId: { in: bp.map((x) => x.id) } }, select: { id: true } });
    await prisma.billingPackageComponent.deleteMany({ where: { versionId: { in: bpv.map((x) => x.id) } } });
    await prisma.billingPackageVersion.deleteMany({ where: { id: { in: bpv.map((x) => x.id) } } });
    await prisma.billingPackage.deleteMany({ where: { id: { in: bp.map((x) => x.id) } } });
    const its = (await prisma.billingItem.findMany({ where: { code: { startsWith: "ZZCOR-" } }, select: { id: true } })).map((i) => i.id);
    await prisma.billingItemVersion.deleteMany({ where: { itemId: { in: its } } });
    await prisma.billingItem.deleteMany({ where: { id: { in: its } } });
    await prisma.branch.deleteMany({ where: { code: { startsWith: "ZZCO" } } });
    const ents = await prisma.billingEntity.findMany({ where: { code: { startsWith: "ZZCO" } }, select: { id: true } });
    await prisma.invoiceSeries.deleteMany({ where: { entityId: { in: ents.map((e) => e.id) } } });
    await prisma.billingEntity.deleteMany({ where: { id: { in: ents.map((e) => e.id) } } });
    await prisma.user.deleteMany({ where: { email: { startsWith: "zzchk-cor" } } });
  }
  await cleanup();

  try {
    const actor = { id: null, email: "check:billing" };
    const mkUser = async (k: string, role: string) => {
      const u = await prisma.user.create({ data: { email: `zzchk-cor-${k}@x`, name: k, role, passwordHash: "x" } });
      return { id: u.id, email: u.email };
    };
    const desk = await mkUser("desk", "front_desk");
    const acct = await mkUser("acct", "accounts");
    const mgr = await mkUser("mgr", "branch_manager");
    const e = await ent.createEntity({ code: "ZZCO-MH", legalName: "Cor MH", gstin: gstin("27", "ZZZZW1234Z"), invoicePrefix: "ZZC" }, actor);
    const br = await prisma.branch.create({ data: { code: "ZZCO1", name: "ZZ Cor Branch", billingEntityId: e } });
    // A 0% item at ₹1,000 a unit keeps the PRD's 12,000 / 10,000 / 13,000 figures exact.
    const { itemId: unit, versionId } = await items.createItem({ code: "ZZCOR-UNIT", kind: "service", fields: { name: "Cor unit", category: "Check", unit: "unit", hsnSac: "999722", gstRate: "0", zeroRateReference: "check", priceMode: "exclusive", price: "1000" }, actor });
    await items.publishVersion({ versionId, reason: "check", actor });

    const lead = (k: string) => prisma.lead.create({ data: { name: `${TAG} ${k}`, phone: "+910000000401" } });
    const pos = (leadId: string, amount: string, purpose: "advance" | "direct") =>
      pay.recordPayment({ idempotencyKey: key(), leadId, branchId: br.id, mode: "card_pos", purpose, amount, payerName: "P", reference: key(), posResult: "successful", actor });
    const issueFrom = async (previewId: string, by = desk) => {
      const v = (await bills.loadBill(previewId))!;
      return bills.issueInvoice({ previewId, expectedHash: v.calc!.hash, operationKey: key(), actor: by });
    };
    // Issue a 12-unit (₹12,000) invoice paid from a ₹20,000 prepaid record.
    const twelve = async (L: { id: string }) => {
      await pos(L.id, "20000", "advance");
      const [rec] = await prisma.prepaidRecord.findMany({ where: { leadId: L.id } });
      const b = await bills.createBill({ leadId: L.id, branchId: br.id, actor: desk });
      await bills.addLine({ previewId: b.id, itemId: unit, quantity: "12", actor: desk });
      await bills.setFunding(b.id, [{ kind: "prepaid", recordId: rec.id, amount: "12000" }]);
      return { inv: await issueFrom(b.id), rec };
    };
    const cancelAndReplace = async (invoiceId: string) => {
      const { correctionId } = await corr.requestCancellation({ invoiceId, reason: "billed an unavailable item", actor: desk });
      await corr.decideCancellation({ correctionId, approve: true, note: "verified", externalTaxRef: "CN-ACC-1", deliveryReviewed: true, actor: acct });
      const { previewId } = await corr.createReplacementBill({ correctionId, actor: desk });
      return { correctionId, previewId };
    };
    const setQty = async (previewId: string, q: string) => {
      const v = (await bills.loadBill(previewId))!;
      await bills.updateLine(v.lines[0].id, { quantity: q }, desk);
    };

    await check("C08 INV11: cancellation needs an independent approver, the tax-adjustment reference and a delivery review", async () => {
      const L = await lead("C08");
      const { inv } = await twelve(L);
      const { correctionId } = await corr.requestCancellation({ invoiceId: inv.invoiceId, reason: "wrong item", actor: desk });
      assert.equal((await prisma.billingInvoice.findUniqueOrThrow({ where: { id: inv.invoiceId } })).status, "cancellation_requested");
      await assert.rejects(corr.requestCancellation({ invoiceId: inv.invoiceId, reason: "again", actor: desk }), /cancellation requested|already in progress/);
      await assert.rejects(corr.decideCancellation({ correctionId, approve: true, note: "x", externalTaxRef: "R", deliveryReviewed: true, actor: desk }), /someone else/);
      await assert.rejects(corr.decideCancellation({ correctionId, approve: true, note: "x", deliveryReviewed: true, actor: acct }), /statutory adjustment/);
      await assert.rejects(corr.decideCancellation({ correctionId, approve: true, note: "x", externalTaxRef: "R", actor: acct }), /delivered/);
      await corr.decideCancellation({ correctionId, approve: false, note: "invoice was right", actor: acct });
      assert.equal((await prisma.billingInvoice.findUniqueOrThrow({ where: { id: inv.invoiceId } })).status, "issued");
    });

    await check("T14 C02: cancel ₹12,000 and reissue ₹12,000 — original kept, new number, same money used once", async () => {
      const L = await lead("C02");
      const { inv, rec } = await twelve(L);
      const sourcesBefore = await prisma.paymentSource.count({ where: { leadId: L.id } });
      const { correctionId, previewId } = await cancelAndReplace(inv.invoiceId);
      const orig = await prisma.billingInvoice.findUniqueOrThrow({ where: { id: inv.invoiceId } });
      assert.equal(orig.status, "cancelled");
      assert.equal(orig.number, inv.number);
      // The held money is NOT back in prepaid (no reload): still ₹8,000 available.
      assert.equal((await ledger.recordBalances([rec.id])).get(rec.id)!.available.toFixed(2), "8000.00");
      const v = (await bills.loadBill(previewId))!;
      assert.equal(v.correction!.held, "12000.00");
      assert.deepEqual(v.blockers, []);
      const r = await issueFrom(previewId);
      const again = await issueFrom(previewId);
      assert.equal(again.invoiceId, r.invoiceId);
      assert.notEqual(r.number, inv.number);
      const repl = await prisma.billingInvoice.findUniqueOrThrow({ where: { id: r.invoiceId }, include: { funding: true } });
      assert.equal(repl.replacesInvoiceId, inv.invoiceId);
      assert.deepEqual(repl.funding.map((f) => [f.kind, f.amount.toFixed(2)]), [["replacement", "12000.00"]]);
      const c = await prisma.invoiceCorrection.findUniqueOrThrow({ where: { id: correctionId } });
      assert.equal(c.status, "reissued");
      assert.equal(c.residualAmount!.toFixed(2), "0.00");
      assert.equal(await prisma.paymentSource.count({ where: { leadId: L.id } }), sourcesBefore, "no new collection");
      await assert.rejects(corr.createReplacementBill({ correctionId, actor: desk }), /already issued/);
    });

    await check("C03: a replacement that rises to ₹13,000 can't issue until ₹1,000 is confirmed", async () => {
      const L = await lead("C03");
      const { inv } = await twelve(L);
      const { previewId } = await cancelAndReplace(inv.invoiceId);
      await setQty(previewId, "13");
      let v = (await bills.loadBill(previewId))!;
      assert.ok(v.blockers.some((b) => /1,000.00 still to be paid/.test(b)));
      await assert.rejects(issueFrom(previewId), /still to be paid/);
      await pos(L.id, "1000", "direct");
      const portion = await prisma.fundingPortion.findFirstOrThrow({ where: { source: { leadId: L.id }, purpose: "direct" } });
      await bills.setFunding(previewId, [{ kind: "direct", portionId: portion.id, amount: "1000" }]);
      v = (await bills.loadBill(previewId))!;
      assert.deepEqual(v.blockers, []);
      const r = await issueFrom(previewId);
      const f = await prisma.invoiceFunding.findMany({ where: { invoiceId: r.invoiceId }, orderBy: { kind: "asc" } });
      assert.deepEqual(f.map((x) => [x.kind, x.amount.toFixed(2)]).sort(), [["direct", "1000.00"], ["replacement", "12000.00"]]);
    });

    await check("C04: a replacement that falls to ₹10,000 leaves ₹2,000 restricted for Accounts — not refundable, not prepaid", async () => {
      const L = await lead("C04");
      const { inv, rec } = await twelve(L);
      const { correctionId, previewId } = await cancelAndReplace(inv.invoiceId);
      await setQty(previewId, "10");
      // Topping up when the held money already covers it is refused.
      await pos(L.id, "500", "direct");
      const portion = await prisma.fundingPortion.findFirstOrThrow({ where: { source: { leadId: L.id }, purpose: "direct" } });
      await bills.setFunding(previewId, [{ kind: "direct", portionId: portion.id, amount: "500" }]);
      await assert.rejects(issueFrom(previewId), /must equal|exceed/);
      await bills.setFunding(previewId, []);
      await issueFrom(previewId);
      const c = await prisma.invoiceCorrection.findUniqueOrThrow({ where: { id: correctionId } });
      assert.equal(c.residualAmount!.toFixed(2), "2000.00");
      const ex = await prisma.accountsException.findFirstOrThrow({ where: { refId: correctionId } });
      assert.equal(ex.kind, "replacement_residual");
      assert.equal(ex.amount!.toFixed(2), "2000.00");
      const refundable = await refunds.refundableFor(L.id, e);
      assert.equal(refundable.prepaid.reduce((s, x) => s + Number(x.available), 0).toFixed(2), "8000.00", "only the genuinely unused ₹8,000");
      assert.equal((await ledger.recordBalances([rec.id])).get(rec.id)!.available.toFixed(2), "8000.00");
    });

    await check("C07/T33 PAY10: money used on an invoice can't be refunded — only unused money", async () => {
      const L = await lead("C07");
      const { rec } = await twelve(L);
      await assert.rejects(
        refunds.requestRefund({ operationKey: key(), leadId: L.id, entityId: e, choices: [{ kind: "prepaid", recordId: rec.id, amount: "8000.01" }], method: "cash", branchId: br.id, beneficiaryName: "P", reason: "asked", actor: desk }),
        /Only ₹8000.00 is available/,
      );
      await pos(L.id, "1180", "direct");
      const portion = await prisma.fundingPortion.findFirstOrThrow({ where: { source: { leadId: L.id }, purpose: "direct" } });
      const b = await bills.createBill({ leadId: L.id, branchId: br.id, actor: desk });
      await bills.addLine({ previewId: b.id, itemId: unit, quantity: "1", actor: desk });
      await bills.setFunding(b.id, [{ kind: "direct", portionId: portion.id, amount: "1000" }]);
      await issueFrom(b.id);
      await assert.rejects(
        refunds.requestRefund({ operationKey: key(), leadId: L.id, entityId: e, choices: [{ kind: "direct", portionId: portion.id, amount: "181" }], method: "cash", branchId: br.id, beneficiaryName: "P", reason: "asked", actor: desk }),
        /Only ₹180.00 of that payment is unused/,
      );
    });

    await check("T29 PAY10/PAY11: refund ₹3,000 of an unused ₹10,000 — only that is held, an unclear outcome keeps it held, success counts once", async () => {
      const L = await lead("Refund");
      await pos(L.id, "10000", "advance");
      const [rec] = await prisma.prepaidRecord.findMany({ where: { leadId: L.id } });
      const op = key();
      const req = { operationKey: op, leadId: L.id, entityId: e, choices: [{ kind: "prepaid" as const, recordId: rec.id, amount: "3000" }], method: "upi", beneficiaryName: "P", beneficiaryDetail: "p@upi", reason: "treatment not needed", actor: desk };
      const r1 = await refunds.requestRefund(req);
      const r2 = await refunds.requestRefund(req);
      assert.equal(r1.refundId, r2.refundId);
      const avail = async () => (await ledger.recordBalances([rec.id])).get(rec.id)!;
      assert.equal((await avail()).available.toFixed(2), "7000.00");
      await assert.rejects(refunds.decideRefund({ refundId: r1.refundId, approve: true, note: "ok", actor: desk }), /someone else/);
      await refunds.decideRefund({ refundId: r1.refundId, approve: true, note: "per policy", actor: mgr });
      await refunds.recordRefundOutcome({ refundId: r1.refundId, outcome: "processing", note: "sent, provider timed out", actor: acct });
      assert.equal((await avail()).held.toFixed(2), "3000.00", "unknown outcome keeps the hold");
      await assert.rejects(refunds.recordRefundOutcome({ refundId: r1.refundId, outcome: "succeeded", actor: acct }), /reference/);
      assert.equal((await refunds.recordRefundOutcome({ refundId: r1.refundId, outcome: "succeeded", providerRef: "UPI-RF-1", actor: acct })).changed, true);
      assert.equal((await refunds.recordRefundOutcome({ refundId: r1.refundId, outcome: "succeeded", providerRef: "UPI-RF-1", actor: acct })).changed, false);
      await assert.rejects(refunds.recordRefundOutcome({ refundId: r1.refundId, outcome: "failed", actor: acct }), /succeeded/);
      const b = await avail();
      assert.equal(b.refunded.toFixed(2), "3000.00");
      assert.equal(b.available.toFixed(2), "7000.00");
      assert.equal(b.held.toFixed(2), "0.00");
      // A failed refund gives the money back.
      const f = await refunds.requestRefund({ ...req, operationKey: key() });
      await refunds.decideRefund({ refundId: f.refundId, approve: true, note: "ok", actor: mgr });
      await refunds.recordRefundOutcome({ refundId: f.refundId, outcome: "failed", note: "account closed", actor: acct });
      assert.equal((await avail()).available.toFixed(2), "7000.00");
    });

    await check("C06 PKG13: correcting a package invoice carries the package — used sessions stay used, nothing granted afresh", async () => {
      const p = await master.createPackage({ code: "ZZCORPKG", fields: { name: "Four units", validityDays: 90, cancellationTerms: "t", components: [{ itemId: unit, units: 4, allocatedUnitBase: "1000" }] }, actor });
      const pv = await prisma.billingPackageVersion.findFirstOrThrow({ where: { packageId: p.packageId } });
      await master.publishPackage(pv.id, "check", actor);
      const L = await lead("C06");
      await pos(L.id, "4000", "advance");
      const [rec] = await prisma.prepaidRecord.findMany({ where: { leadId: L.id } });
      const b = await bills.createBill({ leadId: L.id, branchId: br.id, actor: desk });
      await bills.addPackage({ previewId: b.id, packageId: p.packageId, actor: desk });
      await bills.setFunding(b.id, [{ kind: "prepaid", recordId: rec.id, amount: "4000" }]);
      const inv = await issueFrom(b.id);
      const item = await prisma.patientPackageItem.findFirstOrThrow({ where: { package: { leadId: L.id } } });
      for (let i = 0; i < 2; i++) await pk.recordDelivery({ itemId: item.id, branchId: br.id, operationKey: key(), attested: true, actor: mgr });
      const { previewId } = await cancelAndReplace(inv.invoiceId);
      await assert.rejects(pk.recordDelivery({ itemId: item.id, branchId: br.id, operationKey: key(), attested: true, actor: mgr }), /frozen/);
      await issueFrom(previewId);
      assert.equal(await prisma.patientPackage.count({ where: { leadId: L.id } }), 1, "no second package");
      const bal = (await pk.unitBalances([item.id])).get(item.id)!;
      assert.equal(bal.granted, 4);
      assert.equal(bal.consumed, 2);
      assert.equal(bal.available, 2);
      const pkg = await prisma.patientPackage.findFirstOrThrow({ where: { leadId: L.id } });
      assert.equal(pkg.status, "active");
      assert.notEqual(pkg.invoiceId, inv.invoiceId);
    });

    await check("T32 PAY12: a reversal removes what's unused; spent money becomes an Accounts exception, the invoice stands", async () => {
      const L = await lead("Reverse");
      const { inv, rec } = await twelve(L);
      const src = await prisma.paymentSource.findFirstOrThrow({ where: { leadId: L.id } });
      const r = await rev.reversePayment({ sourceId: src.id, reason: "chargeback", actor: acct });
      assert.equal(r.removed, "8000.00");
      assert.equal(r.uncovered, "12000.00");
      const ex = await prisma.accountsException.findUniqueOrThrow({ where: { id: r.exceptionId! } });
      assert.equal(ex.kind, "reversal_after_use");
      assert.equal((await prisma.billingInvoice.findUniqueOrThrow({ where: { id: inv.invoiceId } })).status, "issued");
      assert.equal((await ledger.recordBalances([rec.id])).get(rec.id)!.available.toFixed(2), "0.00");
      await assert.rejects(rev.reversePayment({ sourceId: src.id, reason: "again", actor: acct }), /already reversed/);
      await rev.resolveException({ id: ex.id, resolution: "Recovered from patient, receipt AR-9", actor: acct });
      await assert.rejects(rev.resolveException({ id: ex.id, resolution: "again", actor: acct }), /Already resolved/);
    });

    await check("PAY09: an overpayment moves into prepaid once, on the payment's own date", async () => {
      const L = await lead("Excess");
      await pos(L.id, "30000", "direct");
      const portion = await prisma.fundingPortion.findFirstOrThrow({ where: { source: { leadId: L.id }, purpose: "direct" } });
      const b = await bills.createBill({ leadId: L.id, branchId: br.id, actor: desk });
      await bills.addLine({ previewId: b.id, itemId: unit, quantity: "25", actor: desk });
      await bills.setFunding(b.id, [{ kind: "direct", portionId: portion.id, amount: "25000" }]);
      await issueFrom(b.id);
      assert.equal((await directLeft([portion.id])).get(portion.id)!.toFixed(2), "5000.00");
      await rev.reclassifyToPrepaid({ portionId: portion.id, amount: "5000", reason: "paid more than the bill", actor: acct });
      await assert.rejects(rev.reclassifyToPrepaid({ portionId: portion.id, amount: "1", reason: "again", actor: acct }), /Only ₹0.00/);
      const [rec] = await prisma.prepaidRecord.findMany({ where: { leadId: L.id } });
      assert.equal((await ledger.recordBalances([rec.id])).get(rec.id)!.available.toFixed(2), "5000.00");
      assert.equal((await directLeft([portion.id])).get(portion.id)!.toFixed(2), "0.00");
    });
  } finally {
    await cleanup();
  }
}

// ── Part 7: reconciliation, cash close, period lock, reports (Phase 6) ───────

async function reconcileChecks() {
  console.log("Reconciliation, cash close, periods & reports (database)");
  const { prisma } = await import("../lib/prisma");
  const ent = await import("../lib/billing/entities");
  const items = await import("../lib/billing/items");
  const pay = await import("../lib/billing/payments");
  const bills = await import("../lib/billing/bills");
  const ledger = await import("../lib/billing/ledger");
  const refunds = await import("../lib/billing/refunds");
  const rec = await import("../lib/billing/reconcile");
  const cash = await import("../lib/billing/cash");
  const period = await import("../lib/billing/period");
  const reports = await import("../lib/billing/reports");
  const master = await import("../lib/billing/packageMaster");
  const pk = await import("../lib/billing/packages");
  const { istDateKey } = await import("../lib/datetime");
  const TAG = "ZZCHK-REC";
  const today = istDateKey(new Date());
  const yesterday = istDateKey(new Date(Date.now() - 86_400_000));
  let n = 0;
  const key = () => `${TAG}-${Date.now()}-${n++}`;
  const CH = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const gstin = (state: string, pan: string) => {
    for (const c of CH) if (!ent.gstinProblem(`${state}${pan}1Z${c}`)) return `${state}${pan}1Z${c}`;
    throw new Error("no check char");
  };

  async function cleanup() {
    const leads = (await prisma.lead.findMany({ where: { name: { startsWith: TAG } }, select: { id: true } })).map((l) => l.id);
    const ents = await prisma.billingEntity.findMany({ where: { code: { startsWith: "ZZRE" } }, select: { id: true } });
    const entIds = ents.map((e) => e.id);
    const matches = await prisma.settlementMatch.findMany({ where: { entityId: { in: entIds } }, select: { id: true } });
    await prisma.accountsException.deleteMany({ where: { OR: [{ leadId: { in: leads } }, { refId: { in: matches.map((m) => m.id) } }] } });
    await prisma.settlementLine.deleteMany({ where: { matchId: { in: matches.map((m) => m.id) } } });
    await prisma.settlementMatch.deleteMany({ where: { id: { in: matches.map((m) => m.id) } } });
    const branches = await prisma.branch.findMany({ where: { code: { startsWith: "ZZRE" } }, select: { id: true } });
    const shifts = await prisma.cashShift.findMany({ where: { branchId: { in: branches.map((b) => b.id) } }, select: { id: true } });
    await prisma.cashMovement.deleteMany({ where: { shiftId: { in: shifts.map((x) => x.id) } } });
    await prisma.cashShift.deleteMany({ where: { id: { in: shifts.map((x) => x.id) } } });
    const refs = await prisma.refundRequest.findMany({ where: { leadId: { in: leads } }, select: { id: true } });
    await prisma.refundAllocation.deleteMany({ where: { refundId: { in: refs.map((r) => r.id) } } });
    await prisma.refundRequest.deleteMany({ where: { id: { in: refs.map((r) => r.id) } } });
    const pkgs = await prisma.patientPackage.findMany({ where: { leadId: { in: leads } }, select: { id: true } });
    const pitems = await prisma.patientPackageItem.findMany({ where: { packageId: { in: pkgs.map((x) => x.id) } }, select: { id: true } });
    await prisma.packageUnitEvent.deleteMany({ where: { itemId: { in: pitems.map((x) => x.id) } } });
    await prisma.patientPackageItem.deleteMany({ where: { id: { in: pitems.map((x) => x.id) } } });
    await prisma.patientPackage.deleteMany({ where: { id: { in: pkgs.map((x) => x.id) } } });
    const invoices = await prisma.billingInvoice.findMany({ where: { leadId: { in: leads } }, select: { id: true } });
    await prisma.invoiceFunding.deleteMany({ where: { invoiceId: { in: invoices.map((i) => i.id) } } });
    await prisma.billingInvoiceLine.deleteMany({ where: { invoiceId: { in: invoices.map((i) => i.id) } } });
    await prisma.billingInvoice.deleteMany({ where: { id: { in: invoices.map((i) => i.id) } } });
    await prisma.billingPreview.deleteMany({ where: { leadId: { in: leads } } });
    const records = (await prisma.prepaidRecord.findMany({ where: { leadId: { in: leads } }, select: { id: true } })).map((r) => r.id);
    await prisma.ledgerEntry.deleteMany({ where: { recordId: { in: records } } });
    await prisma.billingHold.deleteMany({ where: { leadId: { in: leads } } });
    const sources = await prisma.paymentSource.findMany({ where: { leadId: { in: leads } }, select: { id: true, emiDoId: true } });
    await prisma.fundingPortion.deleteMany({ where: { sourceId: { in: sources.map((x) => x.id) } } });
    await prisma.prepaidRecord.deleteMany({ where: { id: { in: records } } });
    await prisma.paymentSource.deleteMany({ where: { leadId: { in: leads } } });
    const dos = await prisma.emiDeliveryOrder.findMany({ where: { leadId: { in: leads } }, select: { attachmentId: true } });
    await prisma.emiDeliveryOrder.deleteMany({ where: { leadId: { in: leads } } });
    await prisma.billingAttachment.deleteMany({ where: { id: { in: dos.map((d) => d.attachmentId) } } });
    await prisma.lead.deleteMany({ where: { id: { in: leads } } });
    const bp = await prisma.billingPackage.findMany({ where: { code: { startsWith: "ZZREPKG" } }, select: { id: true } });
    const bpv = await prisma.billingPackageVersion.findMany({ where: { packageId: { in: bp.map((x) => x.id) } }, select: { id: true } });
    await prisma.billingPackageComponent.deleteMany({ where: { versionId: { in: bpv.map((x) => x.id) } } });
    await prisma.billingPackageVersion.deleteMany({ where: { id: { in: bpv.map((x) => x.id) } } });
    await prisma.billingPackage.deleteMany({ where: { id: { in: bp.map((x) => x.id) } } });
    const its = (await prisma.billingItem.findMany({ where: { code: { startsWith: "ZZREC-" } }, select: { id: true } })).map((i) => i.id);
    await prisma.billingItemVersion.deleteMany({ where: { itemId: { in: its } } });
    await prisma.billingItem.deleteMany({ where: { id: { in: its } } });
    await prisma.branch.deleteMany({ where: { id: { in: branches.map((b) => b.id) } } });
    await prisma.invoiceSeries.deleteMany({ where: { entityId: { in: entIds } } });
    await prisma.billingEntity.deleteMany({ where: { id: { in: entIds } } });
    await prisma.user.deleteMany({ where: { email: { startsWith: "zzchk-rec" } } });
  }
  await cleanup();

  try {
    const actor = { id: null, email: "check:billing" };
    const mkUser = async (k: string, role: string) => {
      const u = await prisma.user.create({ data: { email: `zzchk-rec-${k}@x`, name: k, role, passwordHash: "x" } });
      return { id: u.id, email: u.email };
    };
    const desk = await mkUser("desk", "front_desk");
    const acct = await mkUser("acct", "accounts");
    const e = await ent.createEntity({ code: "ZZRE-MH", legalName: "Rec MH", gstin: gstin("27", "ZZZZV1234Z"), invoicePrefix: "ZZR" }, actor);
    const eOther = await ent.createEntity({ code: "ZZRE-KA", legalName: "Rec KA", gstin: gstin("29", "ZZZZV1234Z"), invoicePrefix: "ZZS" }, actor);
    const br = await prisma.branch.create({ data: { code: "ZZRE1", name: "ZZ Rec Branch", billingEntityId: e } });
    const brKa = await prisma.branch.create({ data: { code: "ZZRE2", name: "ZZ Rec KA", billingEntityId: eOther } });
    const { itemId: unit, versionId } = await items.createItem({ code: "ZZREC-UNIT", kind: "service", fields: { name: "Rec unit", category: "Check", unit: "unit", hsnSac: "999722", gstRate: "0", zeroRateReference: "check", priceMode: "exclusive", price: "1000" }, actor });
    await items.publishVersion({ versionId, reason: "check", actor });
    const lead = (k: string) => prisma.lead.create({ data: { name: `${TAG} ${k}`, phone: "+910000000501" } });
    const pos = (leadId: string, amount: string, purpose: "advance" | "direct" = "advance", date = today, branchId = br.id) =>
      pay.recordPayment({ idempotencyKey: key(), leadId, branchId, mode: "card_pos", purpose, amount, payerName: "P", reference: key(), posResult: "successful", businessDate: date, actor });
    const cashPay = (leadId: string, amount: string, date = today) =>
      pay.recordPayment({ idempotencyKey: key(), leadId, branchId: br.id, mode: "cash", purpose: "advance", amount, payerName: "P", businessDate: date, actor });

    await check("T30 D01 PAY13: card ₹10,000 today; tomorrow ₹9,800 + ₹200 fee closes it once — no patient debt", async () => {
      const L = await lead("T30");
      const p = await pos(L.id, "10000");
      const [record] = await prisma.prepaidRecord.findMany({ where: { leadId: L.id } });
      const op = key();
      const m = await rec.matchSettlement({ operationKey: op, entityId: e, sourceIds: [p.id], bankDate: today, bankReference: "STMT-1", net: "9800", fee: "200", actor: acct });
      assert.equal(m.unexplained, "0.00");
      const again = await rec.matchSettlement({ operationKey: op, entityId: e, sourceIds: [p.id], bankDate: today, bankReference: "STMT-1", net: "9800", fee: "200", actor: acct });
      assert.equal(again.matchId, m.matchId);
      await assert.rejects(rec.matchSettlement({ operationKey: key(), entityId: e, sourceIds: [p.id], bankDate: today, bankReference: "STMT-2", net: "9800", fee: "200", actor: acct }), /already settled/);
      const src = await prisma.paymentSource.findUniqueOrThrow({ where: { id: p.id } });
      assert.equal(src.settlementStatus, "settled");
      assert.equal(src.amount.toFixed(2), "10000.00", "the patient's payment value is unchanged");
      assert.equal((await ledger.recordBalances([record.id])).get(record.id)!.available.toFixed(2), "10000.00", "no extra credit, no ₹200 debt");
      assert.equal(await prisma.paymentSource.count({ where: { leadId: L.id } }), 1, "a bank match is not another payment");
    });

    await check("PAY13: one deposit can settle a batch; a short deposit becomes an Accounts task, not patient debt", async () => {
      const L = await lead("Batch");
      const a = await pos(L.id, "5000");
      const b = await pos(L.id, "3000");
      const m = await rec.matchSettlement({ operationKey: key(), entityId: e, sourceIds: [a.id, b.id], bankDate: today, bankReference: "STMT-B", net: "7850", fee: "150", actor: acct });
      assert.equal(m.unexplained, "0.00");
      const c = await pos(L.id, "10000");
      const short = await rec.matchSettlement({ operationKey: key(), entityId: e, sourceIds: [c.id], bankDate: today, bankReference: "STMT-S", net: "9700", fee: "200", actor: acct });
      assert.equal(short.unexplained, "100.00");
      const ex = await prisma.accountsException.findFirstOrThrow({ where: { refId: short.matchId } });
      assert.equal(ex.kind, "settlement_difference");
      const k = await pos(L.id, "100", "advance", today, brKa.id);
      const d = await pos(L.id, "100");
      await assert.rejects(rec.matchSettlement({ operationKey: key(), entityId: e, sourceIds: [k.id, d.id], bankDate: today, bankReference: "X", net: "200", fee: "0", actor: acct }), /same GSTIN/);
    });

    await check("D07 PAY08: a verified DO's lender settlement with a fee closes the receivable once", async () => {
      const L = await lead("D07");
      const partner = await prisma.emiPartner.findUniqueOrThrow({ where: { code: "BAJAJ" } });
      const d = await pay.recordDeliveryOrder({ idempotencyKey: key(), leadId: L.id, branchId: br.id, partnerId: partner.id, doNumber: `DO-${key()}`, doDate: today, financedAmount: "70000", purpose: "direct", payerName: "P", attachment: { fileName: "do.pdf", mime: "application/pdf", bytes: Buffer.from("%PDF") }, actor });
      const v = await pay.verifyDeliveryOrder({ doId: d.id, checks: { readable: true, patientMatches: true, amountMatches: true }, actor: acct });
      const before = await rec.pendingSettlements(e);
      assert.ok(before.some((x) => x.id === v.paymentId && x.mode === "emi"));
      const m = await rec.matchSettlement({ operationKey: key(), entityId: e, sourceIds: [v.paymentId], bankDate: today, bankReference: "LENDER-1", net: "68600", fee: "1400", actor: acct });
      assert.equal(m.unexplained, "0.00");
      assert.ok(!(await rec.pendingSettlements(e)).some((x) => x.id === v.paymentId));
    });

    await check("T31 P03 PAY14: float ₹2,000 + ₹30,000 − ₹2,000 refund − ₹20,000 to the safe = ₹10,000; counting ₹9,500 records a ₹500 shortage", async () => {
      const L = await lead("Cash");
      const shift = await cash.openShift({ branchId: br.id, openingFloat: "2000", actor: desk });
      await assert.rejects(cash.openShift({ branchId: br.id, openingFloat: "0", actor: desk }), /already has an open/);
      await cashPay(L.id, "30000");
      const [record] = await prisma.prepaidRecord.findMany({ where: { leadId: L.id } });
      const r = await refunds.requestRefund({ operationKey: key(), leadId: L.id, entityId: e, choices: [{ kind: "prepaid", recordId: record.id, amount: "2000" }], method: "cash", branchId: br.id, beneficiaryName: "P", reason: "unused", actor: desk });
      await refunds.decideRefund({ refundId: r.refundId, approve: true, note: "ok", actor: acct });
      await refunds.recordRefundOutcome({ refundId: r.refundId, outcome: "succeeded", actor: acct });
      await cash.addMovement({ shiftId: shift, kind: "safe_drop", amount: "20000", actor: desk });
      // Paying a bill from prepaid moves no cash.
      const b = await bills.createBill({ leadId: L.id, branchId: br.id, actor: desk });
      await bills.addLine({ previewId: b.id, itemId: unit, quantity: "5", actor: desk });
      await bills.setFunding(b.id, [{ kind: "prepaid", recordId: record.id, amount: "5000" }]);
      const v = (await bills.loadBill(b.id))!;
      await bills.issueInvoice({ previewId: b.id, expectedHash: v.calc!.hash, operationKey: key(), actor: desk });
      const fig = await cash.shiftFigures(shift);
      assert.equal(fig.expected, "10000.00");
      await assert.rejects(cash.closeShift({ shiftId: shift, counted: "9500", actor: desk }), /short — record a note/);
      const c = await cash.closeShift({ shiftId: shift, counted: "9500", note: "counted twice", actor: desk });
      assert.equal(c.variance, "-500.00");
      assert.equal((await prisma.paymentSource.findFirstOrThrow({ where: { leadId: L.id, mode: "cash" } })).amount.toFixed(2), "30000.00", "no payment edited to balance");
      await assert.rejects(cash.reviewShift({ shiftId: shift, note: "ok", actor: desk }), /someone else/);
      await cash.reviewShift({ shiftId: shift, note: "shortage logged with the manager", actor: acct });
    });

    await check("G07 PC02: a closed period is never rewritten — a late entry keeps its date but posts today", async () => {
      await assert.rejects(period.lockPeriod({ entityId: e, through: today, actor: acct }), /today is still open/);
      await period.lockPeriod({ entityId: e, through: yesterday, actor: acct });
      await assert.rejects(period.lockPeriod({ entityId: e, through: istDateKey(new Date(Date.now() - 3 * 86_400_000)), actor: acct }), /never reopened/);
      const L = await lead("Late");
      const p = await pay.recordPayment({ idempotencyKey: key(), leadId: L.id, branchId: br.id, mode: "bank_transfer", purpose: "advance", amount: "1000", payerName: "P", reference: key(), actor });
      await pay.verifyBankPayment({ paymentId: p.id, receivedDate: yesterday, actor: acct });
      const src = await prisma.paymentSource.findUniqueOrThrow({ where: { id: p.id } });
      assert.equal(src.businessDate.toISOString().slice(0, 10), yesterday, "original date kept for grouping");
      assert.equal(src.postedDate!.toISOString().slice(0, 10), today, "posted in the open period");
    });

    await check("P01 ENO10: collections count original money once — using prepaid on a bill isn't a collection", async () => {
      const ent2 = await ent.createEntity({ code: "ZZRE-RP", legalName: "Rec Rpt", gstin: gstin("27", "ZZZZU1234Z"), invoicePrefix: "ZZT" }, actor);
      const brR = await prisma.branch.create({ data: { code: "ZZRE3", name: "ZZ Rec Rpt", billingEntityId: ent2 } });
      const L = await lead("P01");
      await pay.recordPayment({ idempotencyKey: key(), leadId: L.id, branchId: brR.id, mode: "cash", purpose: "advance", amount: "10000", payerName: "P", actor });
      await pos(L.id, "10000", "advance", today, brR.id);
      await pos(L.id, "10000", "advance", yesterday, brR.id);
      const recs = await prisma.prepaidRecord.findMany({ where: { leadId: L.id }, orderBy: { businessDate: "desc" } });
      const b = await bills.createBill({ leadId: L.id, branchId: brR.id, actor: desk });
      await bills.addLine({ previewId: b.id, itemId: unit, quantity: "12", actor: desk });
      await bills.setFunding(b.id, [{ kind: "prepaid", recordId: recs[0].id, amount: "12000" }]);
      const v = (await bills.loadBill(b.id))!;
      await bills.issueInvoice({ previewId: b.id, expectedHash: v.calc!.hash, operationKey: key(), actor: desk });
      const r = await reports.billingReport({ from: yesterday, to: today, entityId: ent2 });
      assert.equal(r.collections.total, "30000.00", "not 42,000");
      assert.equal(r.invoices.issuedTotal, "12000.00");
      assert.equal(r.prepaid.available, "18000.00");
      assert.equal(r.collections.cardAwaitingDeposit, "20000.00");
      assert.equal(r.collections.inBank, "10000.00");
    });

    await check("K01 PKG14: one of four sessions delivered → ₹10,000 delivered, ₹30,000 deferred", async () => {
      const ent3 = await ent.createEntity({ code: "ZZRE-PK", legalName: "Rec Pkg", gstin: gstin("27", "ZZZZT1234Z"), invoicePrefix: "ZZU" }, actor);
      const brP = await prisma.branch.create({ data: { code: "ZZRE4", name: "ZZ Rec Pkg", billingEntityId: ent3 } });
      const p = await master.createPackage({ code: "ZZREPKG", fields: { name: "Four", validityDays: 90, cancellationTerms: "t", components: [{ itemId: unit, units: 4, allocatedUnitBase: "10000" }] }, actor });
      const pv = await prisma.billingPackageVersion.findFirstOrThrow({ where: { packageId: p.packageId } });
      await master.publishPackage(pv.id, "check", actor);
      const L = await lead("K01");
      await pos(L.id, "40000", "direct", today, brP.id);
      const portion = await prisma.fundingPortion.findFirstOrThrow({ where: { source: { leadId: L.id }, purpose: "direct" } });
      const b = await bills.createBill({ leadId: L.id, branchId: brP.id, actor: desk });
      await bills.addPackage({ previewId: b.id, packageId: p.packageId, actor: desk });
      await bills.setFunding(b.id, [{ kind: "direct", portionId: portion.id, amount: "40000" }]);
      const v = (await bills.loadBill(b.id))!;
      await bills.issueInvoice({ previewId: b.id, expectedHash: v.calc!.hash, operationKey: key(), actor: desk });
      const it = await prisma.patientPackageItem.findFirstOrThrow({ where: { package: { leadId: L.id } } });
      await pk.recordDelivery({ itemId: it.id, branchId: brP.id, operationKey: key(), attested: true, actor: acct });
      const r = await reports.billingReport({ from: today, to: today, entityId: ent3 });
      assert.equal(r.revenue.delivered, "10000.00");
      assert.equal(r.revenue.deferredActive, "30000.00");
      assert.equal(r.invoices.issuedTotal, "40000.00", "the sale is one thing, delivery another");
      const rows = await reports.invoiceExportRows({ from: today, to: today, entityId: ent3 });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].paidDirect, "40000.00");
    });
  } finally {
    await cleanup();
  }
}

// ── Part 8: transfers, legacy import, reviewed merge, delivery, ledger health (Phase 7) ──

async function launchChecks() {
  console.log("Transfers, legacy import, merge, delivery & ledger health (database)");
  const { prisma } = await import("../lib/prisma");
  const ent = await import("../lib/billing/entities");
  const items = await import("../lib/billing/items");
  const pay = await import("../lib/billing/payments");
  const bills = await import("../lib/billing/bills");
  const ledger = await import("../lib/billing/ledger");
  const master = await import("../lib/billing/packageMaster");
  const pk = await import("../lib/billing/packages");
  const tr = await import("../lib/billing/transfers");
  const legacy = await import("../lib/billing/legacyImport");
  const merge = await import("../lib/billing/merge");
  const delivery = await import("../lib/billing/delivery");
  const health = await import("../lib/billing/invariants");
  const { istDateKey } = await import("../lib/datetime");
  const TAG = "ZZCHK-LCH";
  const today = istDateKey(new Date());
  const yesterday = istDateKey(new Date(Date.now() - 86_400_000));
  let n = 0;
  const key = () => `${TAG}-${Date.now()}-${n++}`;
  const CH = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const gstin = (state: string, pan: string) => {
    for (const c of CH) if (!ent.gstinProblem(`${state}${pan}1Z${c}`)) return `${state}${pan}1Z${c}`;
    throw new Error("no check char");
  };

  async function cleanup() {
    const leads = (await prisma.lead.findMany({ where: { name: { startsWith: TAG } }, select: { id: true } })).map((l) => l.id);
    const ents = await prisma.billingEntity.findMany({ where: { code: { startsWith: "ZZLC" } }, select: { id: true } });
    const entIds = ents.map((e) => e.id);
    await prisma.accountsException.deleteMany({ where: { leadId: { in: leads } } });
    await prisma.transferRequest.deleteMany({ where: { leadId: { in: leads } } });
    await prisma.leadMergeAlias.deleteMany({ where: { mergedLeadId: { in: leads } } });
    const pkgs = await prisma.patientPackage.findMany({ where: { leadId: { in: leads } }, select: { id: true } });
    const pitems = await prisma.patientPackageItem.findMany({ where: { packageId: { in: pkgs.map((x) => x.id) } }, select: { id: true } });
    await prisma.packageUnitEvent.deleteMany({ where: { itemId: { in: pitems.map((x) => x.id) } } });
    await prisma.patientPackageItem.deleteMany({ where: { id: { in: pitems.map((x) => x.id) } } });
    await prisma.patientPackage.deleteMany({ where: { id: { in: pkgs.map((x) => x.id) } } });
    const invoices = await prisma.billingInvoice.findMany({ where: { leadId: { in: leads } }, select: { id: true } });
    await prisma.invoiceDelivery.deleteMany({ where: { invoiceId: { in: invoices.map((i) => i.id) } } });
    await prisma.invoiceFunding.deleteMany({ where: { invoiceId: { in: invoices.map((i) => i.id) } } });
    await prisma.billingInvoiceLine.deleteMany({ where: { invoiceId: { in: invoices.map((i) => i.id) } } });
    await prisma.billingInvoice.deleteMany({ where: { id: { in: invoices.map((i) => i.id) } } });
    await prisma.billingPreview.deleteMany({ where: { leadId: { in: leads } } });
    const records = (await prisma.prepaidRecord.findMany({ where: { leadId: { in: leads } }, select: { id: true } })).map((r) => r.id);
    await prisma.ledgerEntry.deleteMany({ where: { recordId: { in: records } } });
    await prisma.billingHold.deleteMany({ where: { leadId: { in: leads } } });
    const sources = await prisma.paymentSource.findMany({ where: { leadId: { in: leads } }, select: { id: true } });
    await prisma.fundingPortion.deleteMany({ where: { sourceId: { in: sources.map((x) => x.id) } } });
    await prisma.prepaidRecord.deleteMany({ where: { id: { in: records } } });
    await prisma.paymentSource.deleteMany({ where: { leadId: { in: leads } } });
    await prisma.lead.updateMany({ where: { id: { in: leads } }, data: { duplicateOfId: null } });
    await prisma.lead.deleteMany({ where: { id: { in: leads } } });
    const bp = await prisma.billingPackage.findMany({ where: { code: { startsWith: "ZZLCPKG" } }, select: { id: true } });
    const bpv = await prisma.billingPackageVersion.findMany({ where: { packageId: { in: bp.map((x) => x.id) } }, select: { id: true } });
    await prisma.billingPackageComponent.deleteMany({ where: { versionId: { in: bpv.map((x) => x.id) } } });
    await prisma.billingPackageVersion.deleteMany({ where: { id: { in: bpv.map((x) => x.id) } } });
    await prisma.billingPackage.deleteMany({ where: { id: { in: bp.map((x) => x.id) } } });
    const its = (await prisma.billingItem.findMany({ where: { code: { startsWith: "ZZLCH-" } }, select: { id: true } })).map((i) => i.id);
    await prisma.billingItemVersion.deleteMany({ where: { itemId: { in: its } } });
    await prisma.billingItem.deleteMany({ where: { id: { in: its } } });
    await prisma.branch.deleteMany({ where: { code: { startsWith: "ZZLC" } } });
    await prisma.invoiceSeries.deleteMany({ where: { entityId: { in: entIds } } });
    await prisma.billingEntity.deleteMany({ where: { id: { in: entIds } } });
    await prisma.user.deleteMany({ where: { email: { startsWith: "zzchk-lch" } } });
  }
  await cleanup();

  try {
    const actor = { id: null, email: "check:billing" };
    const mkUser = async (k: string, role: string) => {
      const u = await prisma.user.create({ data: { email: `zzchk-lch-${k}@x`, name: k, role, passwordHash: "x" } });
      return { id: u.id, email: u.email };
    };
    const desk = await mkUser("desk", "front_desk");
    const mgrMh = await mkUser("mgr-mh", "branch_manager");
    const mgrKa = await mkUser("mgr-ka", "branch_manager");
    const acct = await mkUser("acct", "accounts");
    const mh = await ent.createEntity({ code: "ZZLC-MH", legalName: "Launch MH", gstin: gstin("27", "ZZZZS1234Z"), invoicePrefix: "ZZL" }, actor);
    const ka = await ent.createEntity({ code: "ZZLC-KA", legalName: "Launch KA", gstin: gstin("29", "ZZZZS1234Z"), invoicePrefix: "ZZK" }, actor);
    const brMh = await prisma.branch.create({ data: { code: "ZZLC1", name: "ZZ Launch MH", billingEntityId: mh } });
    await prisma.branch.create({ data: { code: "ZZLC2", name: "ZZ Launch KA", billingEntityId: ka } });
    const { itemId: unit, versionId } = await items.createItem({ code: "ZZLCH-UNIT", kind: "service", fields: { name: "Launch unit", category: "Check", unit: "unit", hsnSac: "999722", gstRate: "0", zeroRateReference: "check", priceMode: "exclusive", price: "1000" }, actor });
    await items.publishVersion({ versionId, reason: "check", actor });
    const lead = (k: string, phone = "+910000000601") => prisma.lead.create({ data: { name: `${TAG} ${k}`, phone } });
    const pos = (leadId: string, amount: string, purpose: "advance" | "direct" = "advance", date = today) =>
      pay.recordPayment({ idempotencyKey: key(), leadId, branchId: brMh.id, mode: "card_pos", purpose, amount, payerName: "P", reference: key(), posResult: "successful", businessDate: date, actor });
    const avail = async (leadId: string, entityId: string) => {
      const recs = await prisma.prepaidRecord.findMany({ where: { leadId, entityId }, select: { id: true } });
      const b = await ledger.recordBalances(recs.map((r) => r.id));
      return [...b.values()].reduce((s, x) => s.plus(x.available), new Prisma.Decimal(0)).toFixed(2);
    };

    await check("D06 PKG12: a transfer request moves nothing and reserves the money; two different approvers + arrangement; executes once", async () => {
      const L = await lead("D06");
      await pos(L.id, "10000", "advance", yesterday);
      const [record] = await prisma.prepaidRecord.findMany({ where: { leadId: L.id } });
      const op = key();
      const req = { operationKey: op, leadId: L.id, kind: "money" as const, fromEntityId: mh, toEntityId: ka, selections: [{ recordId: record.id, amount: "6000" }], reason: "treatment continues in Bengaluru", actor: desk };
      const r = await tr.requestTransfer(req);
      assert.equal((await tr.requestTransfer(req)).id, r.id, "a retried request is the same request");
      assert.equal(await avail(L.id, mh), "4000.00", "₹6,000 reserved at the source");
      assert.equal(await avail(L.id, ka), "0.00", "nothing usable at the destination yet");
      await assert.rejects(tr.executeTransfer({ id: r.id, actor: acct }), /Both sides must approve/);
      await assert.rejects(tr.approveTransfer({ id: r.id, side: "source", actor: desk }), /someone else must approve/);
      await tr.approveTransfer({ id: r.id, side: "source", actor: mgrMh });
      await assert.rejects(tr.approveTransfer({ id: r.id, side: "destination", arrangementRef: "ARR-1", actor: mgrMh }), /two different people/);
      await assert.rejects(tr.approveTransfer({ id: r.id, side: "destination", actor: mgrKa }), /arrangement reference/);
      assert.equal((await tr.approveTransfer({ id: r.id, side: "destination", arrangementRef: "ARR-1", actor: mgrKa })).status, "approved");
      assert.equal((await tr.executeTransfer({ id: r.id, actor: acct })).changed, true);
      assert.equal((await tr.executeTransfer({ id: r.id, actor: acct })).changed, false, "executes once");
      assert.equal(await avail(L.id, mh), "4000.00");
      assert.equal(await avail(L.id, ka), "6000.00");
      const kaRec = await prisma.prepaidRecord.findFirstOrThrow({ where: { leadId: L.id, entityId: ka } });
      assert.equal(kaRec.businessDate.toISOString().slice(0, 10), yesterday, "traced to the original payment's date");
      assert.equal(await prisma.paymentSource.count({ where: { leadId: L.id } }), 1, "no new collection");
      const ex = await prisma.accountsException.findFirstOrThrow({ where: { refType: "transfer", refId: r.id } });
      assert.equal(ex.kind, "inter_entity_transfer");
      assert.equal(ex.amount!.toFixed(2), "6000.00");
    });

    await check("PKG12: a rejected transfer releases the reserved money", async () => {
      const L = await lead("Reject");
      await pos(L.id, "5000");
      const [record] = await prisma.prepaidRecord.findMany({ where: { leadId: L.id } });
      const r = await tr.requestTransfer({ operationKey: key(), leadId: L.id, kind: "money", fromEntityId: mh, toEntityId: ka, selections: [{ recordId: record.id, amount: "5000" }], reason: "moving", actor: desk });
      assert.equal(await avail(L.id, mh), "0.00");
      await tr.rejectTransfer({ id: r.id, note: "no arrangement in place", actor: mgrMh });
      assert.equal(await avail(L.id, mh), "5000.00");
      await assert.rejects(tr.approveTransfer({ id: r.id, side: "source", actor: mgrMh }), /rejected/);
    });

    await check("PKG12 PKG14: transferred sessions take their undelivered value with them — never counted twice", async () => {
      const p = await master.createPackage({ code: "ZZLCPKG", fields: { name: "Four", validityDays: 90, cancellationTerms: "t", components: [{ itemId: unit, units: 4, allocatedUnitBase: "10000" }] }, actor });
      const pv = await prisma.billingPackageVersion.findFirstOrThrow({ where: { packageId: p.packageId } });
      await master.publishPackage(pv.id, "check", actor);
      const L = await lead("Sessions");
      await pos(L.id, "40000", "direct");
      const portion = await prisma.fundingPortion.findFirstOrThrow({ where: { source: { leadId: L.id }, purpose: "direct" } });
      const b = await bills.createBill({ leadId: L.id, branchId: brMh.id, actor: desk });
      await bills.addPackage({ previewId: b.id, packageId: p.packageId, actor: desk });
      await bills.setFunding(b.id, [{ kind: "direct", portionId: portion.id, amount: "40000" }]);
      const v = (await bills.loadBill(b.id))!;
      await bills.issueInvoice({ previewId: b.id, expectedHash: v.calc!.hash, operationKey: key(), actor: desk });
      const it = await prisma.patientPackageItem.findFirstOrThrow({ where: { package: { leadId: L.id } } });
      await assert.rejects(tr.requestTransfer({ operationKey: key(), leadId: L.id, kind: "sessions", fromEntityId: mh, toEntityId: ka, packageItemId: it.id, units: 5, reason: "x", actor: desk }), /Only 4/);
      const r = await tr.requestTransfer({ operationKey: key(), leadId: L.id, kind: "sessions", fromEntityId: mh, toEntityId: ka, packageItemId: it.id, units: 2, reason: "relocating", actor: desk });
      await tr.approveTransfer({ id: r.id, side: "source", arrangementRef: "ARR-2", actor: mgrMh });
      await tr.approveTransfer({ id: r.id, side: "destination", actor: mgrKa });
      await tr.executeTransfer({ id: r.id, actor: acct });
      const src = (await pk.unitBalances([it.id])).get(it.id)!;
      assert.equal(src.available, 2);
      assert.equal(src.deferred, "20000.00");
      const dest = await prisma.patientPackageItem.findFirstOrThrow({ where: { package: { leadId: L.id, entityId: ka } } });
      const d = (await pk.unitBalances([dest.id])).get(dest.id)!;
      assert.equal(d.available, 2);
      assert.equal(d.deferred, "20000.00", "₹40,000 total deferred, not ₹60,000");
    });

    await check("PC08: legacy prepaid imports the TRUE residual, keeps the original date, quarantines doubt, and re-runs are no-ops", async () => {
      const L = await lead("Legacy", "+910000007701");
      await lead("Shared A", "+910000007702");
      await lead("Shared B", "+910000007702");
      const id = `${TAG}-${Date.now()}`;
      const csv = [
        "legacy_id,lead_id,phone,entity_code,branch_code,payment_date,mode,amount,reference,used_amount,refunded_amount",
        `${id}-1,,+91 00000 07701,zzlc-mh,,${yesterday},upi,"20,000",UTR1,12000,0`,
        `${id}-2,${L.id},,ZZLC-MH,ZZLC1,${yesterday},cash,5000,,1000,500`,
        `${id}-3,,9100000077 02,ZZLC-MH,,${yesterday},cash,1000,,0,0`,
        `${id}-4,${L.id},,NOPE,,${yesterday},cash,1000,,0,0`,
        `${id}-5,${L.id},,ZZLC-MH,,${yesterday},cash,1000,,900,200`,
        `${id}-1,${L.id},,ZZLC-MH,,${yesterday},cash,1000,,0,0`,
      ].join("\n");
      const rows = legacy.parseLegacyCsv(csv);
      const dry = await legacy.importLegacyRows(rows, { apply: false, actor });
      assert.equal(dry.summary.imported, 2);
      assert.equal(await prisma.paymentSource.count({ where: { leadId: L.id } }), 0, "a dry run writes nothing");
      const res = await legacy.importLegacyRows(rows, { apply: true, actor });
      assert.equal(res.summary.imported, 2);
      assert.equal(res.summary.quarantined, 4);
      assert.match(res.rows.find((r) => r.legacyId === `${id}-3`)!.reason!, /share that phone/);
      assert.match(res.rows.find((r) => r.legacyId === `${id}-5`)!.reason!, /more than the amount/);
      assert.equal(res.summary.available, "11500.00", "₹25,000 − ₹13,000 used − ₹500 refunded");
      assert.equal(await avail(L.id, mh), "11500.00");
      const rec = await prisma.prepaidRecord.findFirstOrThrow({ where: { leadId: L.id } });
      assert.equal(rec.businessDate.toISOString().slice(0, 10), yesterday);
      const again = await legacy.importLegacyRows(rows, { apply: true, actor });
      assert.equal(again.summary.imported, 0);
      assert.equal(again.summary.alreadyImported, 2);
      assert.equal(await avail(L.id, mh), "11500.00", "no second credit");
    });

    await check("ENO08 ENO11: a duplicate holding money merges only after an attested review; a same-day clash is refused", async () => {
      const orig = await lead("Orig");
      const dup = await prisma.lead.create({ data: { name: `${TAG} Dup`, phone: "+910000000602", duplicateOfId: orig.id } });
      await pos(orig.id, "3000");
      await pos(dup.id, "2000");
      assert.equal(await pay.leadHasMoney(dup.id), true);
      await assert.rejects(merge.reviewMoneyMerge({ duplicateId: dup.id, reason: "same person, checked ID", attested: false, actor: acct }), /Confirm/);
      await assert.rejects(merge.reviewMoneyMerge({ duplicateId: dup.id, reason: "same person, checked ID", attested: true, actor: acct }), /same entity on/);
      assert.equal(await prisma.paymentSource.count({ where: { leadId: dup.id } }), 1, "a refused merge moves nothing");
      const dup2 = await prisma.lead.create({ data: { name: `${TAG} Dup2`, phone: "+910000000603", duplicateOfId: orig.id } });
      await pos(dup2.id, "1500", "advance", yesterday);
      const m = await merge.reviewMoneyMerge({ duplicateId: dup2.id, reason: "same person — Aadhaar checked at desk", attested: true, actor: acct });
      assert.equal(m.moved.payments, 1);
      assert.equal(m.moved.prepaidRecords, 1);
      assert.equal(await pay.leadHasMoney(dup2.id), false, "the ordinary merge can now go ahead");
      assert.equal(await avail(orig.id, mh), "4500.00", "balances travel intact");
      assert.equal(await merge.survivorOf(dup2.id), orig.id);
    });

    await check("INV12 ENO20: sending an invoice is once per click; a failure goes to Accounts; a cancelled invoice is never sent", async () => {
      const L = await lead("Send");
      await pos(L.id, "2000");
      const [record] = await prisma.prepaidRecord.findMany({ where: { leadId: L.id } });
      const b = await bills.createBill({ leadId: L.id, branchId: brMh.id, actor: desk });
      await bills.addLine({ previewId: b.id, itemId: unit, quantity: "1", actor: desk });
      await bills.setFunding(b.id, [{ kind: "prepaid", recordId: record.id, amount: "1000" }]);
      const v = (await bills.loadBill(b.id))!;
      const inv = await bills.issueInvoice({ previewId: b.id, expectedHash: v.calc!.hash, operationKey: key(), actor: desk });
      // Never a real WhatsApp send from a check — fake senders only.
      let calls = 0;
      const ok: typeof import("../lib/messages").sendLeadDocument = async (_lead, file) => {
        calls++;
        assert.ok(file.buffer.subarray(0, 4).toString() === "%PDF");
        return { ok: true, message: { id: "fake-msg" } as never };
      };
      const fail: typeof ok = async () => ({ ok: false, error: "Outside the 24h window" });
      const op = key();
      assert.equal((await delivery.sendInvoice({ invoiceId: inv.invoiceId, operationKey: op, actor: desk }, ok)).status, "sent");
      const replay = await delivery.sendInvoice({ invoiceId: inv.invoiceId, operationKey: op, actor: desk }, ok);
      assert.equal(replay.replay, true);
      assert.equal(calls, 1, "a double-click sends once");
      const f = await delivery.sendInvoice({ invoiceId: inv.invoiceId, operationKey: key(), actor: desk }, fail);
      assert.equal(f.status, "failed");
      assert.equal(await prisma.accountsException.count({ where: { leadId: L.id, kind: "delivery_failed" } }), 1);
      await prisma.billingInvoice.update({ where: { id: inv.invoiceId }, data: { status: "cancelled" } });
      await assert.rejects(delivery.sendInvoice({ invoiceId: inv.invoiceId, operationKey: key(), actor: desk }, ok), /cancelled/);
      assert.equal(calls, 1);
    });

    const posMod = await import("../lib/billing/pos");
    const unb = await import("../lib/billing/unbilled");
    const posBill = async (k: string, qty = "1") => {
      const L = await lead(k);
      const b = await bills.createBill({ leadId: L.id, branchId: brMh.id, actor: desk });
      await bills.addLine({ previewId: b.id, itemId: unit, quantity: qty, actor: desk });
      return { L, b, v: (await bills.loadBill(b.id))! };
    };

    await check("POS: cash + card split takes the money and issues the invoice in one step; a retry changes nothing", async () => {
      const { L, b, v } = await posBill("POS split", "3");
      assert.equal(v.calc!.grandTotal, "3000.00");
      const op = key();
      const input = {
        previewId: b.id, expectedHash: v.calc!.hash, operationKey: op, existing: [],
        tenders: [{ mode: "card_pos" as const, amount: "2000", reference: key(), posSuccessful: true }, { mode: "cash" as const, amount: "1000" }],
        actor: desk,
      };
      const r = await posMod.checkout(input);
      assert.equal(r.status, "issued");
      const again = await posMod.checkout(input);
      assert.equal(again.status === "issued" && again.invoiceId, r.status === "issued" && r.invoiceId, "a retry returns the same invoice");
      assert.equal(await prisma.paymentSource.count({ where: { leadId: L.id } }), 2, "each payment recorded once");
      const inv = await prisma.billingInvoice.findFirstOrThrow({ where: { leadId: L.id } });
      assert.equal(inv.grandTotal.toFixed(2), "3000.00");
      const srcs = await prisma.paymentSource.findMany({ where: { leadId: L.id }, select: { id: true } });
      const linked = await unb.invoicesForPayments(srcs.map((s) => s.id));
      assert.ok(srcs.every((s) => linked.get(s.id)?.[0]?.number === inv.number), "each payment shows the invoice it paid for");
      assert.equal((await unb.unbilledMoney(1000)).some((u) => u.leadId === L.id), false, "nothing left unbilled");
    });

    await check("POS: refuses before taking money — short, over, unapproved discount, or a card not shown Successful", async () => {
      const { L, b, v } = await posBill("POS refuse");
      const base = { previewId: b.id, expectedHash: v.calc!.hash, existing: [], actor: desk };
      await assert.rejects(posMod.checkout({ ...base, operationKey: key(), tenders: [{ mode: "cash", amount: "900" }] }), /₹100.00 still to pay/);
      await assert.rejects(posMod.checkout({ ...base, operationKey: key(), tenders: [{ mode: "cash", amount: "1100" }] }), /more than the bill/);
      await assert.rejects(posMod.checkout({ ...base, operationKey: key(), tenders: [{ mode: "card_pos", amount: "1000", reference: "R1", posSuccessful: false }] }), /Successful/);
      const line = await prisma.billingPreviewLine.findFirstOrThrow({ where: { previewId: b.id } });
      await bills.updateLine(line.id, { discountType: "percent", discountValue: "50" }, desk);
      const v2 = (await bills.loadBill(b.id))!;
      await assert.rejects(posMod.checkout({ ...base, expectedHash: v2.calc!.hash, operationKey: key(), tenders: [{ mode: "cash", amount: "500" }] }), /needs approval/);
      await assert.rejects(posMod.checkout({ ...base, operationKey: key(), tenders: [{ mode: "cash", amount: "500" }] }), /changed since you reviewed/);
      assert.equal(await prisma.paymentSource.count({ where: { leadId: L.id } }), 0, "no money recorded by a refused checkout");
    });

    await check("POS: uses the patient's prepaid first; a UPI waits for Accounts, then the same screen issues the invoice", async () => {
      const { L, b, v } = await posBill("POS upi", "2");
      await pos(L.id, "500");
      const v1 = (await bills.loadBill(b.id))!;
      const rec = v1.options.find((o) => o.kind === "prepaid")!;
      assert.equal(rec.available, "500.00");
      const r = await posMod.checkout({
        previewId: b.id, expectedHash: v.calc!.hash, operationKey: key(),
        existing: [{ kind: "prepaid", recordId: rec.id, amount: "500" }],
        tenders: [{ mode: "upi", amount: "1500", reference: key() }],
        actor: desk,
      });
      assert.equal(r.status, "awaiting_verification");
      assert.equal(await prisma.billingInvoice.count({ where: { leadId: L.id } }), 0, "an unverified transfer can't pay a bill");
      const upi = await prisma.paymentSource.findFirstOrThrow({ where: { leadId: L.id, mode: "upi" } });
      await pay.verifyBankPayment({ paymentId: upi.id, receivedDate: today, actor: acct });
      const v2 = (await bills.loadBill(b.id))!;
      const portion = v2.options.find((o) => o.kind === "direct")!;
      assert.equal(portion.available, "1500.00");
      const done = await posMod.checkout({
        previewId: b.id, expectedHash: v2.calc!.hash, operationKey: key(),
        existing: [{ kind: "prepaid", recordId: rec.id, amount: "500" }, { kind: "direct", portionId: portion.id, amount: "1500" }],
        tenders: [],
        actor: desk,
      });
      assert.equal(done.status, "issued");
      assert.equal(await avail(L.id, mh), "0.00");
    });

    await check("Paid, not yet invoiced: a bill payment with no bill shows up, with the amount left", async () => {
      const L = await lead("Unbilled");
      await pay.recordPayment({ idempotencyKey: key(), leadId: L.id, branchId: brMh.id, mode: "cash", purpose: "direct", amount: "750", payerName: "P", actor });
      const row = (await unb.unbilledMoney(1000)).find((u) => u.leadId === L.id);
      assert.equal(row?.forBill, "750.00");
      assert.equal(row?.entityCode, "ZZLC-MH");
    });

    await check("NFR: the ledger health check finds nothing wrong after all of the above", async () => {
      const r = await health.checkLedger();
      assert.deepEqual(r.problems, []);
      assert.ok(r.checked.transfers >= 1);
      // … and it does catch a bad row: spend more than a record holds.
      const L = await lead("Health");
      await pos(L.id, "100");
      const p = await prisma.fundingPortion.findFirstOrThrow({ where: { source: { leadId: L.id } } });
      const bad = await prisma.ledgerEntry.create({ data: { recordId: p.recordId!, portionId: p.id, kind: "redeem", amount: new Prisma.Decimal(150), refType: "check" } });
      const r2 = await health.checkLedger();
      await prisma.ledgerEntry.delete({ where: { id: bad.id } });
      assert.ok(r2.problems.some((x) => x.check === "prepaid.available" && x.ref === p.id));
    });
  } finally {
    await cleanup();
  }
}

(async () => {
  await engineChecks();
  if (process.env.CHECK_DB !== "0") {
    await dbChecks();
    await paymentChecks();
    await invoiceChecks();
    await packageChecks();
    await correctionChecks();
    await reconcileChecks();
    await launchChecks();
  }
  console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
  process.exit(process.exitCode ?? 0);
})();
