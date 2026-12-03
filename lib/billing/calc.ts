// The one price / discount / GST calculation (§3.4 ENO01, BIL06, BIL07, BIL08, INV03,
// INV04, G03). Quotations, billing previews and invoices all call THIS — a second
// engine anywhere is a bug, because two engines eventually disagree by a paisa and then
// nobody can say which bill is right.
//
// Pure: no database, no clock. It is handed already-resolved item versions (see
// lib/billing/items.ts) and returns every figure plus a hash of the inputs and outputs,
// so the same inputs always give the same bill and a funded preview can prove it hasn't
// changed since the money was selected.
//
// The order is the PRD's "Automatic calculation order", and it matters:
//   1. reference base — an inclusive price has its GST taken OUT first
//      (base = gross ÷ (1 + rate)); an exclusive price is already the base
//   2. an authorized final price (override) replaces the working base, recorded beside
//      the reference so an override can never hide a discount (BIL06, T03)
//   3. line discount, then the bill discount allocated across eligible bases
//   4. GST on what's left — CGST + SGST halves (each computed, so they're always equal),
//      or IGST when that profile is enabled; never all three
//   5. rate groups, totals, and ONE explicit round-off line
//
// Staff enter prices, quantities and discounts. Nothing here accepts a tax amount.
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";

const D = Prisma.Decimal;
type Dec = Prisma.Decimal;

export class CalcError extends Error {
  /// Item codes that need an Admin correction before they can be billed (BIL03).
  constructor(message: string, readonly itemCodes: string[] = []) {
    super(message);
  }
}

export type PriceMode = "inclusive" | "exclusive";
export type TaxProfile = "cgst_sgst" | "igst";
export type DiscountInput = { type: "percent" | "amount"; value: string | number };

/// One line, as resolved from a published item version. `unitPrice` is in the item's
/// own price mode — the listed gross for an inclusive item, the base for an exclusive one.
export type CalcLineInput = {
  /// Stable key for the line within the document (survives re-ordering).
  key: string;
  itemId: string;
  itemVersionId: string;
  itemCode: string;
  name: string;
  kind: "service" | "product";
  hsnSac: string | null;
  priceMode: PriceMode | null;
  /// Total GST %, e.g. "5" or "18". Null = not configured → the line can't be billed.
  gstRate: string | number | null;
  /// The approved (reference) unit price in `priceMode`.
  unitPrice: string | number | null;
  quantity: string | number;
  /// An authorized final unit price, in the same mode as the item. Null = reference.
  finalUnitPrice?: string | number | null;
  lineDiscount?: DiscountInput | null;
  /// Whether a bill-level discount may be spread onto this line. Default true.
  billDiscountEligible?: boolean;
};

export type CalcInput = {
  lines: CalcLineInput[];
  billDiscount?: DiscountInput | null;
  taxProfile: TaxProfile;
  /// Round the grand total to the nearest rupee with an explicit round-off line.
  roundToRupee: boolean;
};

export type CalcLine = {
  key: string;
  itemId: string;
  itemVersionId: string;
  itemCode: string;
  name: string;
  kind: "service" | "product";
  hsnSac: string;
  priceMode: PriceMode;
  gstRate: string;
  quantity: string;
  unitPrice: string;
  finalUnitPrice: string | null;
  /// Tax-exclusive value at the approved price (before override and discounts).
  referenceBase: string;
  /// Tax-exclusive value at the price actually charged, before discounts.
  workingBase: string;
  lineDiscount: string;
  billDiscountShare: string;
  /// What GST is charged on.
  taxableValue: string;
  cgst: string;
  sgst: string;
  igst: string;
  tax: string;
  gross: string;
  /// Gross at the approved price with no override or discount — the comparison point.
  referenceGross: string;
  /// How far below the reference base this line was sold, % — the number approval
  /// limits are checked against, whatever mix of override and discount produced it.
  effectiveDiscountPct: string;
  /// Savings to SHOW the patient: only a genuine reduction against the same item's
  /// approved price, on the same tax basis (gross vs gross). Null when there's none.
  savings: string | null;
};

export type RateGroup = {
  rate: string;
  taxableValue: string;
  cgst: string;
  sgst: string;
  igst: string;
  tax: string;
  gross: string;
};

export type CalcResult = {
  lines: CalcLine[];
  rateGroups: RateGroup[];
  taxProfile: TaxProfile;
  referenceBase: string;
  totalDiscount: string;
  taxableValue: string;
  cgst: string;
  sgst: string;
  igst: string;
  tax: string;
  /// Sum of line grosses, before round-off.
  subtotal: string;
  roundOff: string;
  grandTotal: string;
  savings: string | null;
  hash: string;
};

const HUNDRED = new D(100);

function paise(x: Dec): Dec {
  return x.toDecimalPlaces(2, D.ROUND_HALF_UP);
}

function money(x: Dec): string {
  return paise(x).toFixed(2);
}

function parseDec(v: string | number | null | undefined, what: string): Dec {
  if (v === null || v === undefined || (typeof v === "string" && v.trim() === "")) {
    throw new CalcError(`${what} is missing`);
  }
  let d: Dec;
  try {
    d = new D(typeof v === "string" ? v.trim() : v);
  } catch {
    throw new CalcError(`${what} is not a number`);
  }
  if (!d.isFinite()) throw new CalcError(`${what} is not a number`);
  return d;
}

/// What makes an item unbillable, in words an Admin can act on. Empty = billable.
export function lineSetupProblems(l: Pick<CalcLineInput, "hsnSac" | "priceMode" | "gstRate" | "unitPrice">): string[] {
  const out: string[] = [];
  if (!l.hsnSac || !l.hsnSac.trim()) out.push("HSN/SAC code");
  if (l.priceMode !== "inclusive" && l.priceMode !== "exclusive") out.push("price mode");
  if (l.gstRate === null || l.gstRate === undefined || String(l.gstRate).trim() === "") out.push("GST rate");
  if (l.unitPrice === null || l.unitPrice === undefined || String(l.unitPrice).trim() === "") out.push("price");
  return out;
}

function discountAmount(base: Dec, d: DiscountInput | null | undefined, what: string): Dec {
  if (!d) return new D(0);
  const value = parseDec(d.value, `${what} value`);
  if (value.isNegative()) throw new CalcError(`${what} can't be negative`);
  if (d.type === "percent") {
    if (value.greaterThan(HUNDRED)) throw new CalcError(`${what} can't exceed 100%`);
    return paise(base.times(value).div(HUNDRED));
  }
  if (d.type === "amount") {
    // A flat discount larger than the base would make a negative taxable value.
    return D.min(paise(value), base);
  }
  throw new CalcError(`${what} has an unknown type`);
}

/// Spread `total` over `weights` in proportion, to the paisa, so the parts sum EXACTLY to
/// the total. Largest remainder; ties go to the earlier line — deterministic, so the same
/// bill always allocates the same way (BIL06 "allocate … deterministically").
export function allocate(total: Dec, weights: Dec[]): Dec[] {
  const sum = weights.reduce((a, w) => a.plus(w), new D(0));
  if (sum.isZero() || total.isZero()) return weights.map(() => new D(0));
  const totalP = total.times(HUNDRED).toNumber();
  const raw = weights.map((w) => total.times(w).div(sum).times(HUNDRED));
  const floors = raw.map((r) => r.floor());
  let left = totalP - floors.reduce((a, f) => a + f.toNumber(), 0);
  const order = raw
    .map((r, i) => ({ i, rem: r.minus(r.floor()) }))
    .sort((a, b) => b.rem.comparedTo(a.rem) || a.i - b.i);
  const parts = floors.map((f) => f.toNumber());
  for (const { i } of order) {
    if (left <= 0) break;
    parts[i] += 1;
    left -= 1;
  }
  return parts.map((p) => new D(p).div(HUNDRED));
}

/// Tax-exclusive base of `price × qty` in the item's mode.
function baseOf(price: Dec, qty: Dec, mode: PriceMode, rate: Dec): Dec {
  const gross = price.times(qty);
  return paise(mode === "inclusive" ? gross.div(rate.div(HUNDRED).plus(1)) : gross);
}

function taxes(taxable: Dec, rate: Dec, profile: TaxProfile): { cgst: Dec; sgst: Dec; igst: Dec } {
  if (profile === "igst") return { cgst: new D(0), sgst: new D(0), igst: paise(taxable.times(rate).div(HUNDRED)) };
  // Each half computed on its own, so CGST and SGST are always equal to the paisa.
  const half = paise(taxable.times(rate).div(200));
  return { cgst: half, sgst: half, igst: new D(0) };
}

function stable(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(stable).join(",") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).sort().map((k) => JSON.stringify(k) + ":" + stable(o[k])).join(",") + "}";
}

export function calculate(input: CalcInput): CalcResult {
  if (input.lines.length === 0) throw new CalcError("Add at least one item");
  const keys = new Set<string>();

  // ── Steps 1–3a: base, override, line discount ──
  const unbillable: string[] = [];
  const staged = input.lines.map((l) => {
    if (keys.has(l.key)) throw new CalcError(`Duplicate line key ${l.key}`);
    keys.add(l.key);
    if (lineSetupProblems(l).length > 0) unbillable.push(l.itemCode);
    return l;
  });
  if (unbillable.length > 0) {
    throw new CalcError(
      `These items need Admin to complete their price/tax setup before they can be billed: ${unbillable.join(", ")}`,
      unbillable,
    );
  }

  const work = staged.map((l) => {
    const rate = parseDec(l.gstRate, `GST rate for ${l.itemCode}`);
    if (rate.isNegative() || rate.greaterThan(HUNDRED)) throw new CalcError(`GST rate for ${l.itemCode} is out of range`);
    const qty = parseDec(l.quantity, `Quantity for ${l.itemCode}`);
    if (!qty.greaterThan(0)) throw new CalcError(`Quantity for ${l.itemCode} must be more than zero`);
    const unit = parseDec(l.unitPrice, `Price for ${l.itemCode}`);
    if (unit.isNegative()) throw new CalcError(`Price for ${l.itemCode} can't be negative`);
    const hasOverride = l.finalUnitPrice !== null && l.finalUnitPrice !== undefined && String(l.finalUnitPrice).trim() !== "";
    const finalUnit = hasOverride ? parseDec(l.finalUnitPrice, `Final price for ${l.itemCode}`) : null;
    if (finalUnit?.isNegative()) throw new CalcError(`Final price for ${l.itemCode} can't be negative`);
    const mode = l.priceMode as PriceMode;

    const referenceBase = baseOf(unit, qty, mode, rate);
    const workingBase = finalUnit ? baseOf(finalUnit, qty, mode, rate) : referenceBase;
    const lineDiscount = discountAmount(workingBase, l.lineDiscount, `Discount on ${l.itemCode}`);
    return { l, rate, qty, unit, finalUnit, mode, referenceBase, workingBase, lineDiscount, afterLine: workingBase.minus(lineDiscount) };
  });

  // ── Step 3b: bill discount, on the after-line-discount bases of eligible lines ──
  const eligible = work.map((w) => (w.l.billDiscountEligible === false ? new D(0) : w.afterLine));
  const eligibleTotal = eligible.reduce((a, b) => a.plus(b), new D(0));
  const billTotal = input.billDiscount
    ? discountAmount(eligibleTotal, input.billDiscount, "Bill discount")
    : new D(0);
  const shares = allocate(billTotal, eligible);

  // ── Step 4: tax per line ──
  const lines: CalcLine[] = work.map((w, i) => {
    const share = shares[i];
    const taxable = w.afterLine.minus(share);
    const t = taxes(taxable, w.rate, input.taxProfile);
    const tax = t.cgst.plus(t.sgst).plus(t.igst);
    const gross = taxable.plus(tax);
    const refT = taxes(w.referenceBase, w.rate, input.taxProfile);
    const referenceGross = w.referenceBase.plus(refT.cgst).plus(refT.sgst).plus(refT.igst);
    const reduction = w.referenceBase.minus(taxable);
    const effectivePct = w.referenceBase.isZero() ? new D(0) : reduction.div(w.referenceBase).times(HUNDRED);
    const saved = referenceGross.minus(gross);
    return {
      key: w.l.key,
      itemId: w.l.itemId,
      itemVersionId: w.l.itemVersionId,
      itemCode: w.l.itemCode,
      name: w.l.name,
      kind: w.l.kind,
      hsnSac: (w.l.hsnSac ?? "").trim(),
      priceMode: w.mode,
      gstRate: w.rate.toString(),
      quantity: w.qty.toString(),
      unitPrice: money(w.unit),
      finalUnitPrice: w.finalUnit ? money(w.finalUnit) : null,
      referenceBase: money(w.referenceBase),
      workingBase: money(w.workingBase),
      lineDiscount: money(w.lineDiscount),
      billDiscountShare: money(share),
      taxableValue: money(taxable),
      cgst: money(t.cgst),
      sgst: money(t.sgst),
      igst: money(t.igst),
      tax: money(tax),
      gross: money(gross),
      referenceGross: money(referenceGross),
      effectiveDiscountPct: effectivePct.toDecimalPlaces(2, D.ROUND_HALF_UP).toFixed(2),
      // A savings claim only when the patient genuinely pays less than the approved
      // price for the same item (BIL08). A price RAISED by override is not a saving.
      savings: saved.greaterThan(0) ? money(saved) : null,
    };
  });

  // ── Step 5: rate groups and totals ──
  const groups = new Map<string, { taxable: Dec; cgst: Dec; sgst: Dec; igst: Dec }>();
  for (const l of lines) {
    const g = groups.get(l.gstRate) ?? { taxable: new D(0), cgst: new D(0), sgst: new D(0), igst: new D(0) };
    g.taxable = g.taxable.plus(l.taxableValue);
    g.cgst = g.cgst.plus(l.cgst);
    g.sgst = g.sgst.plus(l.sgst);
    g.igst = g.igst.plus(l.igst);
    groups.set(l.gstRate, g);
  }
  const rateGroups: RateGroup[] = [...groups.entries()]
    .sort((a, b) => new D(a[0]).comparedTo(new D(b[0])))
    .map(([rate, g]) => {
      const tax = g.cgst.plus(g.sgst).plus(g.igst);
      return {
        rate,
        taxableValue: money(g.taxable),
        cgst: money(g.cgst),
        sgst: money(g.sgst),
        igst: money(g.igst),
        tax: money(tax),
        gross: money(g.taxable.plus(tax)),
      };
    });

  const sum = (f: (l: CalcLine) => string) => lines.reduce((a, l) => a.plus(f(l)), new D(0));
  const subtotal = sum((l) => l.gross);
  const grandTotal = input.roundToRupee ? subtotal.toDecimalPlaces(0, D.ROUND_HALF_UP) : subtotal;
  const roundOff = grandTotal.minus(subtotal);
  const totalSavings = sum((l) => l.savings ?? "0");

  const result = {
    lines,
    rateGroups,
    taxProfile: input.taxProfile,
    referenceBase: money(sum((l) => l.referenceBase)),
    totalDiscount: money(sum((l) => l.lineDiscount).plus(sum((l) => l.billDiscountShare))),
    taxableValue: money(sum((l) => l.taxableValue)),
    cgst: money(sum((l) => l.cgst)),
    sgst: money(sum((l) => l.sgst)),
    igst: money(sum((l) => l.igst)),
    tax: money(sum((l) => l.tax)),
    subtotal: money(subtotal),
    roundOff: money(roundOff),
    grandTotal: money(grandTotal),
    savings: totalSavings.greaterThan(0) ? money(totalSavings) : null,
  };
  // The hash covers what went in AND what came out: re-running identical inputs on the
  // same engine reproduces it, and any change to price, rate, item version, quantity,
  // discount or rounding changes it — which is what invalidates a funded preview.
  const hash = createHash("sha256").update(stable({ v: 1, input, result })).digest("hex");
  return { ...result, hash };
}
