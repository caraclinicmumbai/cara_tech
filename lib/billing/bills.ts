// Bills and invoices (§3.4 BIL04, BIL05, BIL06, BIL10, BIL11, BIL12, INV05–INV10, PAY06,
// ENO02, ENO04).
//
// A BILL (BillingPreview) is prepared freely: add items, set quantities, an authorized
// final price with its reason, discounts; choose what pays for it — amounts from the
// patient's daily prepaid records and confirmed direct payments. It has no number and no
// PDF. A quotation is optional; copying one never locks its price.
//
// ISSUING turns it into an INVOICE in ONE database transaction: re-check the
// calculation, item availability, approvals and full coverage; lock the money in a fixed
// order (bill → prepaid records → direct portions → series); redeem the prepaid amounts,
// apply the direct ones, take the next number, write the frozen invoice. Either all of it
// commits or none of it does — there is no half-issued state to recover from, and a
// retried click finds the committed invoice and returns it (INV10).
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { writeAudit } from "@/lib/audit";
import { logger } from "@/lib/logger";
import { istDateKey } from "@/lib/datetime";
import { keyOfDateColumn } from "@/lib/scheduling/time";
import { getNumberSetting } from "@/lib/settings";
import { BILLING_DISCOUNT_LIMIT_PCT } from "@/lib/billing/settings";
import { BillingError } from "@/lib/billing/errors";
import { calculate, CalcError, type CalcResult, type CalcLineInput, type PriceMode } from "@/lib/billing/calc";
import { billingCalcOptions, resolveItems } from "@/lib/billing/items";
import { entityForBranch } from "@/lib/billing/entities";
import { lockRecords, portionBalances, recordBalances, type Actor } from "@/lib/billing/ledger";
import { directLeft, lockPortions } from "@/lib/billing/directFunds";
import { MODE_LABELS } from "@/lib/billing/payments";
import { recordInvoice } from "@/lib/invoices";
import { randomUUID } from "node:crypto";
import { resolvePackage } from "@/lib/billing/packageMaster";
import { grantPackagesInTx, coverageFor, type GrantLine } from "@/lib/billing/packages";

const D = Prisma.Decimal;
type Dec = Prisma.Decimal;
type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

// ── Small helpers ─────────────────────────────────────────────────────

/// ₹ with Indian digit grouping, for messages people read.
function rupees(v: Dec | string | number): string {
  return `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function parseMoney(raw: string | number | null | undefined, what: string): Dec | null {
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  const s = String(raw).trim().replace(/,/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new BillingError(`${what} must be in rupees, up to 2 decimals`);
  return new D(s);
}

function parseQty(raw: string | number): Dec {
  const s = String(raw).trim();
  if (!/^\d+(\.\d{1,3})?$/.test(s) || !new D(s).greaterThan(0)) throw new BillingError("Quantity must be more than zero");
  return new D(s);
}

/// Indian financial year of an IST date key: "2026-11-30" → "2026-27".
export function financialYear(dateKey: string): string {
  const [y, m] = dateKey.split("-").map(Number);
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}

/// The printed number: <prefix>/<yyYY>/<serial> — "MH/2627/00001". Rule 46 allows at most
/// 16 characters of letters, digits, "-" and "/" — refused rather than truncated.
export function invoiceNumber(prefix: string, fy: string, serial: number): string {
  const short = fy.slice(2, 4) + fy.slice(5, 7);
  const n = `${prefix}/${short}/${String(serial).padStart(5, "0")}`;
  if (n.length > 16) throw new BillingError(`Invoice number ${n} would exceed 16 characters — shorten the entity's invoice prefix`);
  return n;
}

const ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
function words(n: number): string {
  if (n < 20) return ONES[n];
  if (n < 100) return `${TENS[Math.floor(n / 10)]}${n % 10 ? " " + ONES[n % 10] : ""}`;
  if (n < 1000) return `${ONES[Math.floor(n / 100)]} Hundred${n % 100 ? " " + words(n % 100) : ""}`;
  const parts: [number, string][] = [
    [10_000_000, "Crore"],
    [100_000, "Lakh"],
    [1000, "Thousand"],
  ];
  for (const [v, name] of parts) if (n >= v) return `${words(Math.floor(n / v))} ${name}${n % v ? " " + words(n % v) : ""}`;
  return "";
}

/// "Rupees Ten Thousand Five Hundred Twelve Only" (Indian numbering: lakh, crore).
export function amountInWords(amount: string): string {
  const d = new D(amount);
  const rupees = d.floor().toNumber();
  const paise = d.minus(d.floor()).times(100).toDecimalPlaces(0).toNumber();
  const r = rupees === 0 ? "Zero" : words(rupees);
  return `Rupees ${r}${paise ? ` and ${words(paise)} Paise` : ""} Only`;
}

// ── Calculation from a bill ───────────────────────────────────────────

type LineRow = Prisma.BillingPreviewLineGetPayload<object>;

/// Build engine lines from a bill's stored lines and the item versions they captured.
async function engineLines(lines: LineRow[], db: Db): Promise<{ input: CalcLineInput[]; meta: Map<string, { unit: string; stockTracked: boolean; surgeryCategory: string | null }> }> {
  const versions = await db.billingItemVersion.findMany({
    where: { id: { in: lines.map((l) => l.itemVersionId) } },
    include: { item: { select: { code: true, kind: true } } },
  });
  const meta = new Map<string, { unit: string; stockTracked: boolean; surgeryCategory: string | null }>();
  const input = lines.map((l) => {
    const v = versions.find((x) => x.id === l.itemVersionId);
    if (!v) throw new BillingError("An item on this bill no longer exists");
    meta.set(l.id, { unit: v.unit, stockTracked: v.stockTracked, surgeryCategory: v.surgeryCategory });
    return {
      key: l.id,
      itemId: l.itemId,
      itemVersionId: v.id,
      itemCode: v.item.code,
      name: v.name,
      kind: v.item.kind as "service" | "product",
      hsnSac: v.hsnSac,
      // A package component is priced at its allocated base, which is always tax-exclusive.
      priceMode: (l.priceMode ?? v.priceMode) as PriceMode | null,
      gstRate: v.gstRate?.toString() ?? null,
      unitPrice: l.unitPrice.toFixed(2),
      quantity: l.quantity.toString(),
      finalUnitPrice: l.finalUnitPrice?.toFixed(2) ?? null,
      lineDiscount: l.discountType && l.discountValue ? { type: l.discountType as "percent" | "amount", value: l.discountValue.toString() } : null,
    };
  });
  return { input, meta };
}

async function calcBill(previewId: string, db: Db): Promise<{ calc: CalcResult | null; error: string | null; meta: Map<string, { unit: string; stockTracked: boolean; surgeryCategory: string | null }> }> {
  const p = await db.billingPreview.findUniqueOrThrow({ where: { id: previewId }, include: { lines: { orderBy: [{ sortOrder: "asc" }, { id: "asc" }] } } });
  if (p.lines.length === 0) return { calc: null, error: "Add at least one item", meta: new Map() };
  const { input, meta } = await engineLines(p.lines, db);
  try {
    const calc = calculate({
      ...(await billingCalcOptions()),
      lines: input,
      billDiscount: p.billDiscountType && p.billDiscountValue ? { type: p.billDiscountType as "percent" | "amount", value: p.billDiscountValue.toString() } : null,
    });
    return { calc, error: null, meta };
  } catch (err) {
    if (err instanceof CalcError) return { calc: null, error: err.message, meta };
    throw err;
  }
}

/// Recompute and store the bill's hash after any change. A changed hash voids approvals
/// (they're bound to the old hash) and readiness — nothing else needs clearing.
async function touch(previewId: string): Promise<void> {
  const { calc } = await calcBill(previewId, prisma);
  await prisma.billingPreview.update({ where: { id: previewId }, data: { calcHash: calc?.hash ?? null } });
}

async function draftOf(previewId: string) {
  const p = await prisma.billingPreview.findUnique({ where: { id: previewId } });
  if (!p) throw new BillingError("Bill not found");
  if (p.status !== "draft") throw new BillingError(p.status === "issued" ? "This bill has been issued — it can't change" : "This bill was abandoned");
  return p;
}

// ── Preparing a bill ──────────────────────────────────────────────────

/// Start a bill for a patient at a branch — from scratch, or by copying a quote. A copied
/// quote contributes its item and quantity (and discount); the bill then stands on its
/// own: changing its price needs no new quote, and the quote is never edited (BIL05).
export async function createBill(input: { leadId: string; branchId: string; quoteId?: string | null; actor: Actor }): Promise<{ id: string; warning: string | null }> {
  const lead = await prisma.lead.findUnique({ where: { id: input.leadId }, select: { deletedAt: true } });
  if (!lead) throw new BillingError("Patient not found");
  if (lead.deletedAt) throw new BillingError("This patient is in the trash — restore them before billing");
  const entity = await entityForBranch(input.branchId);
  let warning: string | null = null;
  let quote: Prisma.QuoteGetPayload<object> | null = null;
  if (input.quoteId) {
    quote = await prisma.quote.findUnique({ where: { id: input.quoteId } });
    if (!quote || quote.leadId !== input.leadId) throw new BillingError("That quote belongs to a different patient");
  }
  const bill = await prisma.billingPreview.create({
    data: { leadId: input.leadId, branchId: input.branchId, entityId: entity.id, quoteId: quote?.id ?? null, createdById: input.actor.id ?? null },
  });
  if (quote) {
    const item = quote.catalogItemId ? await prisma.billingItem.findUnique({ where: { catalogItemId: quote.catalogItemId }, select: { id: true } }) : null;
    if (!item) {
      warning = `“${quote.treatment}” isn't linked to an item in the price master — add the item by hand.`;
    } else {
      try {
        await addLine({ previewId: bill.id, itemId: item.id, quantity: String(quote.quantity || 1), actor: input.actor });
        if (quote.discountType && quote.discountValue) {
          const line = await prisma.billingPreviewLine.findFirstOrThrow({ where: { previewId: bill.id } });
          await prisma.billingPreviewLine.update({
            where: { id: line.id },
            data: { discountType: quote.discountType === "percent" ? "percent" : "amount", discountValue: new D(quote.discountValue) },
          });
        }
      } catch (err) {
        warning = err instanceof BillingError ? `Couldn't copy the quote's item: ${err.message}` : "Couldn't copy the quote's item";
      }
    }
  }
  await touch(bill.id);
  await writeAudit({
    actorId: input.actor.id,
    actorEmail: input.actor.email,
    action: "billing.bill.create",
    entityType: "lead",
    entityId: input.leadId,
    meta: { previewId: bill.id, branchId: input.branchId, quoteId: quote?.id ?? null },
  });
  return { id: bill.id, warning };
}

/// Add an item at the terms it's sold on at the bill's branch right now.
export async function addLine(input: { previewId: string; itemId: string; quantity: string; actor: Actor }): Promise<void> {
  const p = await draftOf(input.previewId);
  const qty = parseQty(input.quantity);
  const r = (await resolveItems([input.itemId], { branchId: p.branchId, at: new Date() })).get(input.itemId)!;
  if (!r.ok) throw new BillingError(r.reason);
  const max = await prisma.billingPreviewLine.aggregate({ where: { previewId: p.id }, _max: { sortOrder: true } });
  await prisma.billingPreviewLine.create({
    data: {
      previewId: p.id,
      sortOrder: (max._max.sortOrder ?? 0) + 1,
      itemId: input.itemId,
      itemVersionId: r.line.itemVersionId,
      unitPrice: new D(String(r.line.unitPrice)),
      priceSource: r.priceSource,
      quantity: qty,
    },
  });
  await touch(p.id);
}

export type LineEdit = {
  quantity?: string;
  finalUnitPrice?: string | null;
  finalPriceReason?: string | null;
  discountType?: "percent" | "amount" | null;
  discountValue?: string | null;
  stockConfirmed?: boolean;
};

/// Change a line. An authorized final price needs a reason (ENO04); whether it needs a
/// second person's approval is decided on the resulting effective discount, not on which
/// field produced it (BIL06, T03).
export async function updateLine(lineId: string, edit: LineEdit, actor: Actor): Promise<void> {
  const line = await prisma.billingPreviewLine.findUnique({ where: { id: lineId } });
  if (!line) throw new BillingError("Line not found");
  await draftOf(line.previewId);
  // A package's units and allocated prices ARE the package (PKG01): changing them would be
  // selling something else. Discounts are still allowed — they're visible and approved.
  if (line.packageGroup && (edit.quantity !== undefined || edit.finalUnitPrice !== undefined)) {
    throw new BillingError("A package's quantities and prices are fixed — use a discount, or add the item separately");
  }
  const data: Prisma.BillingPreviewLineUpdateInput = {};
  if (edit.quantity !== undefined) data.quantity = parseQty(edit.quantity);
  if (edit.finalUnitPrice !== undefined) {
    const fp = parseMoney(edit.finalUnitPrice, "Final price");
    if (fp && !edit.finalPriceReason?.trim()) throw new BillingError("Say why the final price differs from the approved price");
    data.finalUnitPrice = fp;
    data.finalPriceReason = fp ? edit.finalPriceReason!.trim().slice(0, 300) : null;
  }
  if (edit.discountType !== undefined) {
    const v = edit.discountType ? parseMoney(edit.discountValue, "Discount") : null;
    if (edit.discountType === "percent" && v && v.greaterThan(100)) throw new BillingError("A discount can't exceed 100%");
    data.discountType = v && !v.isZero() ? edit.discountType : null;
    data.discountValue = v && !v.isZero() ? v : null;
  }
  if (edit.stockConfirmed !== undefined) data.stockConfirmed = edit.stockConfirmed;
  await prisma.billingPreviewLine.update({ where: { id: lineId }, data });
  await touch(line.previewId);
  if (edit.finalUnitPrice !== undefined && data.finalUnitPrice) {
    await writeAudit({
      actorId: actor.id,
      actorEmail: actor.email,
      action: "billing.bill.finalPrice",
      entityType: "billing_preview",
      entityId: line.previewId,
      oldValue: line.unitPrice.toFixed(2),
      newValue: String(data.finalUnitPrice),
      reason: (data.finalPriceReason as string) ?? null,
      meta: { lineId },
    });
  }
}

export async function removeLine(lineId: string): Promise<void> {
  const line = await prisma.billingPreviewLine.findUnique({ where: { id: lineId } });
  if (!line) return;
  await draftOf(line.previewId);
  // Removing any line of a package removes the whole package.
  if (line.packageGroup) await prisma.billingPreviewLine.deleteMany({ where: { previewId: line.previewId, packageGroup: line.packageGroup } });
  else await prisma.billingPreviewLine.delete({ where: { id: lineId } });
  await touch(line.previewId);
}

/// Add a package (PKG01): one line per component, at its allocated base, taxed at the
/// component item's own rate (INV04). All its lines share one group — the package is
/// added, discounted and removed as a whole.
export async function addPackage(input: { previewId: string; packageId: string; actor: Actor }): Promise<void> {
  const p = await draftOf(input.previewId);
  const r = await resolvePackage(input.packageId, { branchId: p.branchId, at: new Date() });
  if (!r.ok) throw new BillingError(r.reason);
  const group = randomUUID();
  const max = await prisma.billingPreviewLine.aggregate({ where: { previewId: p.id }, _max: { sortOrder: true } });
  let order = (max._max.sortOrder ?? 0) + 1;
  await prisma.billingPreviewLine.createMany({
    data: r.components.map((c) => ({
      previewId: p.id,
      sortOrder: order++,
      itemId: c.item.line.itemId,
      itemVersionId: c.item.line.itemVersionId,
      unitPrice: new D(c.allocatedUnitBase),
      priceSource: "package",
      quantity: new D(c.units),
      packageVersionId: r.versionId,
      packageGroup: group,
      priceMode: "exclusive",
    })),
  });
  await touch(p.id);
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.bill.addPackage", entityType: "billing_preview", entityId: p.id, newValue: r.name, meta: { packageId: r.packageId, versionId: r.versionId, group } });
}

export async function setBillDiscount(previewId: string, type: "percent" | "amount" | null, value: string | null): Promise<void> {
  await draftOf(previewId);
  const v = type ? parseMoney(value, "Bill discount") : null;
  if (type === "percent" && v && v.greaterThan(100)) throw new BillingError("A discount can't exceed 100%");
  await prisma.billingPreview.update({
    where: { id: previewId },
    data: { billDiscountType: v && !v.isZero() ? type : null, billDiscountValue: v && !v.isZero() ? v : null },
  });
  await touch(previewId);
}

/// Re-resolve every line to the terms in force now (BIL02 — "final billing explicitly
/// refreshes"). Returns what changed so the screen can show old vs current.
export async function refreshPrices(previewId: string, actor: Actor): Promise<{ changed: { name: string; from: string; to: string }[] }> {
  const p = await draftOf(previewId);
  const lines = await prisma.billingPreviewLine.findMany({ where: { previewId } });
  const res = await resolveItems(lines.map((l) => l.itemId), { branchId: p.branchId, at: new Date() });
  const changed: { name: string; from: string; to: string }[] = [];
  for (const l of lines) {
    const r = res.get(l.itemId)!;
    if (!r.ok) throw new BillingError(r.reason);
    // A package line keeps its allocated price; only the item's tax terms refresh.
    const price = l.packageGroup ? l.unitPrice : new D(String(r.line.unitPrice));
    if (r.line.itemVersionId !== l.itemVersionId || !price.equals(l.unitPrice)) {
      changed.push({ name: r.line.name, from: l.unitPrice.toFixed(2), to: price.toFixed(2) });
      await prisma.billingPreviewLine.update({ where: { id: l.id }, data: { itemVersionId: r.line.itemVersionId, unitPrice: price, priceSource: r.priceSource } });
    }
  }
  await touch(previewId);
  if (changed.length) {
    await writeAudit({ actorId: actor.id, actorEmail: actor.email, action: "billing.bill.refresh", entityType: "billing_preview", entityId: previewId, meta: { changed } });
  }
  return { changed };
}

export type FundingChoice = { kind: "prepaid" | "direct"; recordId?: string | null; portionId?: string | null; amount: string };

/// Replace the bill's chosen funding. Checked loosely here (belongs to the patient and
/// entity, amounts sensible) and strictly — under lock, against the ledger — at issue.
export async function setFunding(previewId: string, choices: FundingChoice[]): Promise<void> {
  const p = await draftOf(previewId);
  const rows: Prisma.BillingPreviewFundingCreateManyInput[] = [];
  for (const c of choices) {
    const amount = parseMoney(c.amount, "Amount");
    if (!amount || amount.isZero()) continue;
    if (c.kind === "prepaid") {
      const r = c.recordId ? await prisma.prepaidRecord.findUnique({ where: { id: c.recordId } }) : null;
      if (!r || r.leadId !== p.leadId) throw new BillingError("That prepaid record belongs to a different patient");
      if (r.entityId !== p.entityId) throw new BillingError("That prepaid money is under a different GSTIN — it needs an approved transfer first");
      rows.push({ previewId, kind: "prepaid", recordId: r.id, amount });
    } else {
      const portion = c.portionId ? await prisma.fundingPortion.findUnique({ where: { id: c.portionId }, include: { source: true } }) : null;
      if (!portion || portion.purpose !== "direct" || portion.source.leadId !== p.leadId) throw new BillingError("That payment belongs to a different patient");
      if (portion.source.entityId !== p.entityId) throw new BillingError("That payment was taken under a different GSTIN");
      rows.push({ previewId, kind: "direct", portionId: portion.id, amount });
    }
  }
  await prisma.$transaction([prisma.billingPreviewFunding.deleteMany({ where: { previewId } }), prisma.billingPreviewFunding.createMany({ data: rows })]);
}

/// Approve this exact bill's discounts (BIL06). Never by the person who prepared it.
export async function approveBill(input: { previewId: string; calcHash: string; reason: string; actor: Actor }): Promise<void> {
  const p = await draftOf(input.previewId);
  if (!input.reason?.trim()) throw new BillingError("Say why the discount is approved");
  if (!p.calcHash || p.calcHash !== input.calcHash) throw new BillingError("The bill changed while you were looking at it — review it again");
  if (input.actor.id && input.actor.id === p.createdById) throw new BillingError("You prepared this bill — someone else must approve its discount");
  if (!input.actor.id) throw new BillingError("Approver unknown");
  await prisma.billingApproval.create({ data: { previewId: p.id, calcHash: p.calcHash, approvedById: input.actor.id, reason: input.reason.trim().slice(0, 300) } });
  await writeAudit({
    actorId: input.actor.id,
    actorEmail: input.actor.email,
    action: "billing.bill.approve",
    entityType: "billing_preview",
    entityId: p.id,
    reason: input.reason.trim(),
    meta: { calcHash: p.calcHash },
  });
}

export async function abandonBill(previewId: string, actor: Actor): Promise<void> {
  const p = await draftOf(previewId);
  await prisma.billingPreview.update({ where: { id: p.id }, data: { status: "abandoned" } });
  await writeAudit({ actorId: actor.id, actorEmail: actor.email, action: "billing.bill.abandon", entityType: "lead", entityId: p.leadId, meta: { previewId } });
}

// ── Reading a bill ────────────────────────────────────────────────────

export type FundingOption = {
  kind: "prepaid" | "direct";
  id: string; // recordId or portionId
  label: string;
  available: string;
};

export type BillView = {
  id: string;
  status: string;
  leadId: string;
  patientName: string;
  branchId: string;
  branchName: string;
  entity: { code: string; gstin: string; legalName: string; invoicePrefix: string | null };
  quote: { id: string; treatment: string; totalPayable: number | null } | null;
  calc: CalcResult | null;
  calcError: string | null;
  lines: {
    id: string;
    itemId: string;
    unit: string;
    stockTracked: boolean;
    surgeryCategory: string | null;
    quantity: string;
    unitPrice: string;
    priceSource: string;
    finalUnitPrice: string | null;
    finalPriceReason: string | null;
    discountType: string | null;
    discountValue: string | null;
    stockConfirmed: boolean;
    /// The terms in force now differ from what the line captured.
    stale: string | null;
    /// Set for a package's component lines — shown and removed as one package.
    packageGroup: string | null;
    packageName: string | null;
  }[];
  /// Things worth knowing that don't block issuing — e.g. "already in their package".
  notes: string[];
  billDiscountType: string | null;
  billDiscountValue: string | null;
  funding: { kind: string; id: string; label: string; amount: string; available: string }[];
  options: FundingOption[];
  fundedTotal: string;
  shortfall: string;
  limitPct: number;
  needsApproval: boolean;
  approved: { by: string; reason: string } | null;
  blockers: string[];
  /// The blockers that aren't about money (what's chosen to pay, what's left to pay) —
  /// the POS clears these before taking a payment, then pays and issues in one go.
  otherBlockers: string[];
  invoiceId: string | null;
  /// For a replacement bill: the cancelled invoice and its restricted held money.
  correction: { id: string; invoiceId: string; invoiceNumber: string; held: string; applied: string; residual: string } | null;
  createdById: string | null;
};

async function fundingOptions(leadId: string, entityId: string, db: Db = prisma): Promise<FundingOption[]> {
  const records = await db.prepaidRecord.findMany({ where: { leadId, entityId }, orderBy: { businessDate: "asc" } });
  const rb = await recordBalances(records.map((r) => r.id), db);
  const portions = await db.fundingPortion.findMany({
    where: { purpose: "direct", source: { leadId, entityId, status: "confirmed" } },
    include: { source: true },
    orderBy: { createdAt: "asc" },
  });
  const leftMap = await directLeft(portions.map((x) => x.id), db);
  const out: FundingOption[] = [];
  for (const r of records) {
    const a = rb.get(r.id)!.available;
    if (a.greaterThan(0)) out.push({ kind: "prepaid", id: r.id, label: `Prepaid record ${keyOfDateColumn(r.businessDate)}`, available: a.toFixed(2) });
  }
  for (const p of portions) {
    const left = leftMap.get(p.id)!;
    if (left.greaterThan(0)) {
      out.push({
        kind: "direct",
        id: p.id,
        label: `${MODE_LABELS[p.source.mode]} ${keyOfDateColumn(p.source.businessDate)}${p.source.reference ? ` · ${p.source.reference}` : ""}`,
        available: left.toFixed(2),
      });
    }
  }
  return out;
}

export async function loadBill(previewId: string): Promise<BillView | null> {
  const p = await prisma.billingPreview.findUnique({
    where: { id: previewId },
    include: {
      lines: { orderBy: [{ sortOrder: "asc" }, { id: "asc" }] },
      funding: true,
      approvals: { orderBy: { createdAt: "desc" } },
      lead: { select: { name: true } },
      invoice: { select: { id: true } },
    },
  });
  if (!p) return null;
  const [branch, entity, quote] = await Promise.all([
    prisma.branch.findUnique({ where: { id: p.branchId }, select: { name: true } }),
    prisma.billingEntity.findUniqueOrThrow({ where: { id: p.entityId }, select: { code: true, gstin: true, legalName: true, invoicePrefix: true } }),
    p.quoteId ? prisma.quote.findUnique({ where: { id: p.quoteId }, select: { id: true, treatment: true, totalPayable: true } }) : null,
  ]);
  const { calc, error, meta } = await calcBill(p.id, prisma);
  const limitPct = await getNumberSetting(BILLING_DISCOUNT_LIMIT_PCT);
  const options = p.status === "draft" ? await fundingOptions(p.leadId, p.entityId) : [];
  const current = p.status === "draft" ? await resolveItems(p.lines.map((l) => l.itemId), { branchId: p.branchId, at: new Date() }) : new Map();
  const now = new Date();
  const pkgVersions = await prisma.billingPackageVersion.findMany({
    where: { id: { in: [...new Set(p.lines.map((l) => l.packageVersionId).filter((x): x is string => !!x))] } },
    select: { id: true, name: true, status: true, effectiveTo: true },
  });

  const lines = p.lines.map((l) => {
    const m = meta.get(l.id);
    const r = current.get(l.itemId);
    const pv = l.packageVersionId ? pkgVersions.find((x) => x.id === l.packageVersionId) : undefined;
    let stale: string | null = null;
    if (p.status === "draft" && r) {
      if (!r.ok) stale = r.reason;
      else if (l.packageGroup) {
        if (!pv || pv.status !== "published" || (pv.effectiveTo && pv.effectiveTo <= now)) stale = `${pv?.name ?? "This package"} is no longer sold — remove it and add the current one`;
        else if (r.line.itemVersionId !== l.itemVersionId) stale = `${r.line.name}'s tax terms changed — refresh prices`;
      } else if (r.line.itemVersionId !== l.itemVersionId || !new D(String(r.line.unitPrice)).equals(l.unitPrice)) {
        stale = `Price list changed: now ${rupees(new D(String(r.line.unitPrice)))} (bill has ${rupees(l.unitPrice)}) — refresh prices`;
      }
    }
    return {
      id: l.id,
      itemId: l.itemId,
      unit: m?.unit ?? "",
      stockTracked: m?.stockTracked ?? false,
      surgeryCategory: m?.surgeryCategory ?? null,
      quantity: l.quantity.toString(),
      unitPrice: l.unitPrice.toFixed(2),
      priceSource: l.priceSource,
      finalUnitPrice: l.finalUnitPrice?.toFixed(2) ?? null,
      finalPriceReason: l.finalPriceReason,
      discountType: l.discountType,
      discountValue: l.discountValue?.toString() ?? null,
      stockConfirmed: l.stockConfirmed,
      stale,
      packageGroup: l.packageGroup,
      packageName: pv?.name ?? null,
    };
  });

  // BIL04 / PKG09: say so before charging for something the patient already has paid,
  // unused sessions of under this GSTIN. Not a block — an add-on can be genuine.
  const notes: string[] = [];
  if (p.status === "draft") {
    const single = p.lines.filter((l) => !l.packageGroup);
    const cover = await coverageFor(p.leadId, p.entityId, single.map((l) => l.itemId));
    for (const l of single) {
      const c = cover.get(l.itemId);
      const name = calc?.lines.find((x) => x.key === l.id)?.name ?? "This item";
      if (c) notes.push(`${name}: ${p.lead.name} already has ${c.map((x) => `${x.available} unused in “${x.packageName}”`).join(", ")} — use a package session instead of charging again, unless this is a separate add-on.`);
    }
  }

  const funding = p.funding.map((f) => {
    const id = (f.kind === "prepaid" ? f.recordId : f.portionId)!;
    const o = options.find((x) => x.kind === f.kind && x.id === id);
    return { kind: f.kind, id, label: o?.label ?? (f.kind === "prepaid" ? "Prepaid record" : "Payment"), amount: f.amount.toFixed(2), available: o?.available ?? "0.00" };
  });
  const correction = p.correctionId
    ? await prisma.invoiceCorrection.findUnique({ where: { id: p.correctionId }, include: { heldFunds: true, invoice: { select: { id: true, number: true } } } })
    : null;
  const heldTotal = (correction?.heldFunds ?? []).reduce((s, h) => s.plus(h.amount), new D(0));
  const total = calc ? new D(calc.grandTotal) : new D(0);
  const heldApplied = D.min(heldTotal, total);
  const fundedTotal = p.funding.reduce((s, f) => s.plus(f.amount), new D(0)).plus(heldApplied);
  const needsApproval = !!calc && calc.lines.some((l) => new D(l.effectiveDiscountPct).greaterThan(limitPct));
  const approval = calc ? p.approvals.find((a) => a.calcHash === calc.hash) : undefined;
  let approvedBy: string | null = null;
  if (approval) approvedBy = (await prisma.user.findUnique({ where: { id: approval.approvedById }, select: { name: true, email: true } }))?.name ?? "approver";

  const blockers: string[] = [];
  if (p.status === "draft") {
    if (error) blockers.push(error);
    for (const l of lines) if (l.stale) blockers.push(l.stale);
    // An included package product (a care kit) is handed over later through the package,
    // so only separately sold products need confirming now.
    for (const l of lines) if (l.stockTracked && !l.packageGroup && !l.stockConfirmed) blockers.push("Confirm each stocked product is in hand to supply");
    if (needsApproval && !approval) blockers.push(`A discount goes beyond ${limitPct}% of the approved price — needs approval from someone else`);
    if (!entity.invoicePrefix) blockers.push(`${entity.code} has no invoice prefix yet — set it under Billing entities`);
    if (correction && correction.status !== "approved") blockers.push("The cancellation of the original invoice isn't approved");
  }
  const otherBlockers = [...new Set(blockers)];
  if (p.status === "draft") {
    for (const f of funding) if (new D(f.amount).greaterThan(f.available)) blockers.push(`Only ${rupees(f.available)} is available on ${f.label}`);
    if (calc) {
      const diff = total.minus(fundedTotal);
      if (diff.greaterThan(0)) blockers.push(`${rupees(diff)} still to be paid`);
      if (diff.lessThan(0)) blockers.push(`The chosen payments exceed the bill by ${rupees(diff.negated())} — use only what the bill needs`);
    }
  }

  return {
    id: p.id,
    status: p.status,
    leadId: p.leadId,
    patientName: p.lead.name,
    branchId: p.branchId,
    branchName: branch?.name ?? "",
    entity,
    quote,
    calc,
    calcError: error,
    lines,
    billDiscountType: p.billDiscountType,
    billDiscountValue: p.billDiscountValue?.toString() ?? null,
    funding,
    options,
    fundedTotal: fundedTotal.toFixed(2),
    shortfall: D.max(total.minus(fundedTotal), 0).toFixed(2),
    limitPct,
    needsApproval,
    approved: approval ? { by: approvedBy ?? "approver", reason: approval.reason } : null,
    blockers: [...new Set(blockers)],
    otherBlockers,
    notes,
    invoiceId: p.invoice?.id ?? null,
    correction: correction
      ? {
          id: correction.id,
          invoiceId: correction.invoice.id,
          invoiceNumber: correction.invoice.number,
          held: heldTotal.toFixed(2),
          applied: heldApplied.toFixed(2),
          residual: heldTotal.minus(heldApplied).toFixed(2),
        }
      : null,
    createdById: p.createdById,
  };
}

// ── Issuing ───────────────────────────────────────────────────────────

/// Issue the invoice (INV07). `expectedHash` is the calculation the person saw: if the
/// bill changed since, nothing is issued. Idempotent per bill — a retry, a double click
/// or a dropped connection returns the invoice that committed (INV10, T13).
export async function issueInvoice(input: { previewId: string; expectedHash: string; operationKey: string; actor: Actor }): Promise<{ invoiceId: string; number: string; created: boolean }> {
  const done = await prisma.billingInvoice.findUnique({ where: { previewId: input.previewId }, select: { id: true, number: true } });
  if (done) return { invoiceId: done.id, number: done.number, created: false };

  // Everything checkable before taking locks — fails fast with the screen's own reasons.
  const view = await loadBill(input.previewId);
  if (!view) throw new BillingError("Bill not found");
  if (view.status !== "draft") throw new BillingError("This bill was abandoned");
  if (!view.calc || view.calc.hash !== input.expectedHash) throw new BillingError("The bill changed since you reviewed it — check the total again");
  if (view.blockers.length) throw new BillingError(view.blockers[0]);
  const lead = await prisma.lead.findUniqueOrThrow({ where: { id: view.leadId }, select: { name: true, phone: true, email: true } });
  const branch = await prisma.branch.findUniqueOrThrow({ where: { id: view.branchId } });

  let result: { invoiceId: string; number: string; created: boolean };
  try {
    result = await prisma.$transaction(
      async (tx) => {
        // 1. The bill.
        await tx.$queryRaw`SELECT id FROM "BillingPreview" WHERE id = ${input.previewId} FOR UPDATE`;
        const p = await tx.billingPreview.findUniqueOrThrow({ where: { id: input.previewId }, include: { funding: true, lines: true, invoice: { select: { id: true, number: true } } } });
        const lineById = new Map(p.lines.map((l) => [l.id, l]));
        if (p.invoice) return { invoiceId: p.invoice.id, number: p.invoice.number, created: false };
        if (p.status !== "draft") throw new BillingError("This bill was abandoned");
        const { calc } = await calcBill(p.id, tx);
        if (!calc || calc.hash !== input.expectedHash || calc.hash !== p.calcHash) throw new BillingError("The bill changed since you reviewed it — check the total again");
        const total = new D(calc.grandTotal);
        // A replacement (INV11) is paid FIRST from its correction's restricted hold.
        let correction: Prisma.InvoiceCorrectionGetPayload<{ include: { heldFunds: true; invoice: { select: { number: true } } } }> | null = null;
        if (p.correctionId) {
          await tx.$queryRaw`SELECT id FROM "InvoiceCorrection" WHERE id = ${p.correctionId} FOR UPDATE`;
          correction = await tx.invoiceCorrection.findUniqueOrThrow({
            where: { id: p.correctionId },
            include: { heldFunds: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] }, invoice: { select: { number: true } } },
          });
          if (correction.status !== "approved") throw new BillingError(correction.status === "reissued" ? "The replacement was already issued" : "The cancellation isn't approved");
        }
        const heldTotal = (correction?.heldFunds ?? []).reduce((s, h) => s.plus(h.amount), new D(0));
        const heldApplied = D.min(heldTotal, total);
        const funded = p.funding.reduce((s, f) => s.plus(f.amount), new D(0)).plus(heldApplied);
        // The full-payment gate (INV07, T16): applied sources equal the total exactly — and
        // a replacement takes no new money while its held money already covers it (C04).
        if (!funded.equals(total)) throw new BillingError(`Payments chosen (${rupees(funded)}) must equal the bill (${rupees(total)})`);

        // 2. Prepaid records, then direct portions — always in id order.
        const recordIds = [...new Set(p.funding.filter((f) => f.kind === "prepaid").map((f) => f.recordId!))];
        await lockRecords(tx, recordIds);
        const portionIds = [...new Set(p.funding.filter((f) => f.kind === "direct").map((f) => f.portionId!))].sort();
        await lockPortions(tx, portionIds);

        const rb = await recordBalances(recordIds, tx);
        const recordPortions = await tx.fundingPortion.findMany({ where: { recordId: { in: recordIds } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
        const pb = await portionBalances(recordPortions.map((x) => x.id), tx);
        const records = await tx.prepaidRecord.findMany({ where: { id: { in: recordIds } } });
        type Apply = { kind: "prepaid" | "direct"; portionId: string; recordId: string | null; amount: Dec };
        const applies: Apply[] = [];
        for (const f of p.funding.filter((x) => x.kind === "prepaid")) {
          const r = records.find((x) => x.id === f.recordId)!;
          if (r.leadId !== p.leadId || r.entityId !== p.entityId) throw new BillingError("A chosen prepaid record isn't this patient's under this GSTIN");
          const avail = rb.get(r.id)!.available;
          if (avail.lessThan(f.amount)) throw new BillingError(`Only ${rupees(avail)} is left on prepaid record ${keyOfDateColumn(r.businessDate)} — someone may have just used it`);
          rb.get(r.id)!.available = avail.minus(f.amount);
          let left = f.amount;
          for (const po of recordPortions.filter((x) => x.recordId === r.id)) {
            if (left.isZero()) break;
            const b = pb.get(po.id)!;
            const take = D.min(left, b.available);
            if (take.lessThanOrEqualTo(0)) continue;
            b.available = b.available.minus(take);
            applies.push({ kind: "prepaid", portionId: po.id, recordId: r.id, amount: take });
            left = left.minus(take);
          }
          if (!left.isZero()) throw new BillingError("Prepaid balance changed while issuing — try again");
        }
        const directs = await tx.fundingPortion.findMany({ where: { id: { in: portionIds } }, include: { source: true } });
        const leftNow = await directLeft(portionIds, tx);
        for (const f of p.funding.filter((x) => x.kind === "direct")) {
          const d = directs.find((x) => x.id === f.portionId)!;
          if (d.purpose !== "direct" || d.source.leadId !== p.leadId || d.source.entityId !== p.entityId || d.source.status !== "confirmed") {
            throw new BillingError("A chosen payment isn't a confirmed bill payment for this patient under this GSTIN");
          }
          const left = leftNow.get(d.id)!;
          if (left.lessThan(f.amount)) throw new BillingError(`Only ${rupees(left)} of that ${MODE_LABELS[d.source.mode]} payment is unused`);
          leftNow.set(d.id, left.minus(f.amount));
          applies.push({ kind: "direct", portionId: d.id, recordId: null, amount: f.amount });
        }

        // 3. The number (Rule 46: unique within the financial year, never reused).
        const entity = await tx.billingEntity.findUniqueOrThrow({ where: { id: p.entityId } });
        if (!entity.invoicePrefix) throw new BillingError(`${entity.code} has no invoice prefix yet`);
        const issuedAt = new Date();
        const fy = financialYear(istDateKey(issuedAt));
        await tx.invoiceSeries.createMany({ data: [{ entityId: entity.id, financialYear: fy }], skipDuplicates: true });
        const [{ lastNumber }] = await tx.$queryRaw<{ lastNumber: number }[]>`
          UPDATE "InvoiceSeries" SET "lastNumber" = "lastNumber" + 1
          WHERE "entityId" = ${entity.id} AND "financialYear" = ${fy} RETURNING "lastNumber"`;
        const number = invoiceNumber(entity.invoicePrefix, fy, lastNumber);

        // 4. Funding descriptions for the document.
        const srcIds = [...new Set(applies.map((a) => a.portionId))];
        const portionsFull = await tx.fundingPortion.findMany({ where: { id: { in: srcIds } }, include: { source: true, record: true } });
        // Held money applied oldest-first; whatever the replacement doesn't need stays
        // restricted as a residual (C04) — never refunded, never reloaded as prepaid.
        const replApplies: { held: NonNullable<typeof correction>["heldFunds"][number]; amount: Dec }[] = [];
        {
          let left = heldApplied;
          for (const h of correction?.heldFunds ?? []) {
            if (left.isZero()) break;
            const take = D.min(left, h.amount);
            replApplies.push({ held: h, amount: take });
            left = left.minus(take);
          }
        }
        const heldPortions = replApplies.length
          ? await tx.fundingPortion.findMany({ where: { id: { in: replApplies.map((r) => r.held.portionId) } }, include: { source: true } })
          : [];
        const replLines = replApplies.map((r) => {
          const po = heldPortions.find((x) => x.id === r.held.portionId)!;
          return {
            kind: "replacement",
            label: `Carried from cancelled invoice ${correction!.invoice.number} (${MODE_LABELS[po.source.mode]} ${keyOfDateColumn(po.source.businessDate)}${po.source.reference ? ` ${po.source.reference}` : ""})`,
            amount: r.amount.toFixed(2),
          };
        });
        const fundingLines = applies.map((a) => {
          const po = portionsFull.find((x) => x.id === a.portionId)!;
          return {
            kind: a.kind,
            label:
              a.kind === "prepaid"
                ? `Prepaid record ${keyOfDateColumn(po.record!.businessDate)} (${MODE_LABELS[po.source.mode]}${po.source.reference ? ` ${po.source.reference}` : ""})`
                : `${MODE_LABELS[po.source.mode]} ${keyOfDateColumn(po.source.businessDate)}${po.source.reference ? ` · ${po.source.reference}` : ""}`,
            amount: a.amount.toFixed(2),
          };
        });

        const snapshot = {
          number,
          issuedAt: issuedAt.toISOString(),
          issueDate: istDateKey(issuedAt),
          financialYear: fy,
          supplier: {
            legalName: entity.legalName,
            gstin: entity.gstin,
            stateCode: entity.stateCode,
            stateName: entity.stateName,
            address: [entity.addressLine1, entity.addressLine2, [entity.city, entity.pincode].filter(Boolean).join(" ")].filter(Boolean).join(", "),
            branchName: branch.name,
            branchAddress: [branch.addressLine1, branch.addressLine2, [branch.city, branch.pincode].filter(Boolean).join(" ")].filter(Boolean).join(", "),
            branchPhone: branch.phone,
          },
          recipient: { name: lead.name, phone: lead.phone, email: lead.email, patientId: p.leadId },
          // A local B2C supply: the place of supply is the supplier's state (INV03, R3).
          placeOfSupply: `${entity.stateName} (${entity.stateCode})`,
          calc,
          amountInWords: amountInWords(calc.grandTotal),
          funding: [...replLines, ...fundingLines],
          quoteId: p.quoteId,
          replaces: correction?.invoice.number ?? null,
        };

        const inv = await tx.billingInvoice.create({
          data: {
            number,
            entityId: entity.id,
            branchId: p.branchId,
            leadId: p.leadId,
            previewId: p.id,
            quoteId: p.quoteId,
            financialYear: fy,
            issuedAt,
            taxProfile: calc.taxProfile,
            taxableValue: new D(calc.taxableValue),
            cgst: new D(calc.cgst),
            sgst: new D(calc.sgst),
            igst: new D(calc.igst),
            roundOff: new D(calc.roundOff),
            grandTotal: total,
            calcHash: calc.hash,
            snapshot: snapshot as unknown as Prisma.InputJsonValue,
            operationKey: input.operationKey,
            issuedById: input.actor.id ?? null,
            replacesInvoiceId: correction?.invoiceId ?? null,
            lines: {
              create: calc.lines.map((l, i) => ({
                sortOrder: i,
                itemId: l.itemId,
                itemVersionId: l.itemVersionId,
                itemCode: l.itemCode,
                name: l.name,
                kind: l.kind,
                hsnSac: l.hsnSac,
                quantity: new D(l.quantity),
                priceMode: l.priceMode,
                unitPrice: new D(l.unitPrice),
                finalUnitPrice: l.finalUnitPrice ? new D(l.finalUnitPrice) : null,
                referenceBase: new D(l.referenceBase),
                discount: new D(l.referenceBase).minus(l.taxableValue),
                taxableValue: new D(l.taxableValue),
                gstRate: new D(l.gstRate),
                cgst: new D(l.cgst),
                sgst: new D(l.sgst),
                igst: new D(l.igst),
                gross: new D(l.gross),
                packageVersionId: lineById.get(l.key)?.packageVersionId ?? null,
                packageGroup: lineById.get(l.key)?.packageGroup ?? null,
              })),
            },
          },
        });
        // 5. Money: every application permanent; prepaid also leaves the ledger.
        for (const a of applies) {
          await tx.invoiceFunding.create({ data: { invoiceId: inv.id, kind: a.kind, portionId: a.portionId, recordId: a.recordId, amount: a.amount } });
          if (a.kind === "prepaid") {
            await tx.ledgerEntry.create({
              data: { recordId: a.recordId!, portionId: a.portionId, kind: "redeem", amount: a.amount, refType: "invoice", refId: inv.id, createdById: input.actor.id ?? null },
            });
          }
        }
        if (correction) {
          for (const r of replApplies) {
            await tx.invoiceFunding.create({ data: { invoiceId: inv.id, kind: "replacement", portionId: r.held.portionId, recordId: r.held.recordId, amount: r.amount, replacementFundingId: r.held.id } });
          }
          const residual = heldTotal.minus(heldApplied);
          await tx.invoiceCorrection.update({ where: { id: correction.id }, data: { status: "reissued", replacementInvoiceId: inv.id, residualAmount: residual } });
          if (residual.greaterThan(0)) {
            await tx.accountsException.create({
              data: {
                leadId: p.leadId,
                kind: "replacement_residual",
                amount: residual,
                refType: "invoice_correction",
                refId: correction.id,
                summary: `Replacement ${number} for cancelled ${correction.invoice.number} used ${rupees(heldApplied)} of ${rupees(heldTotal)} held. ${rupees(residual)} stays restricted — resolve it in Accounts (it can't be refunded or reloaded as prepaid from here).`,
              },
            });
          }
        }
        // 6. Packages: granted HERE, with the paid invoice, or not at all (PKG03).
        const grants: GrantLine[] = [];
        calc.lines.forEach((l, i) => {
          const pl = lineById.get(l.key);
          if (pl?.packageGroup && pl.packageVersionId) {
            grants.push({ packageGroup: pl.packageGroup, packageVersionId: pl.packageVersionId, itemId: l.itemId, itemVersionId: l.itemVersionId, name: l.name, kind: l.kind, units: Number(l.quantity), taxableValue: l.taxableValue, lineIndex: i });
          }
        });
        if (grants.length || correction) {
          await grantPackagesInTx(tx, {
            invoiceId: inv.id,
            leadId: p.leadId,
            entityId: p.entityId,
            branchId: p.branchId,
            issuedAt,
            lines: grants,
            actorId: input.actor.id ?? null,
            carryFromInvoiceId: correction?.invoiceId ?? null,
          });
        }
        await tx.billingPreview.update({ where: { id: p.id }, data: { status: "issued" } });
        return { invoiceId: inv.id, number, created: true };
      },
      { timeout: 20_000 },
    );
  } catch (err) {
    // The same bill issued twice at the same instant: the loser finds the winner.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const again = await prisma.billingInvoice.findUnique({ where: { previewId: input.previewId }, select: { id: true, number: true } });
      if (again) return { invoiceId: again.id, number: again.number, created: false };
    }
    throw err;
  }

  if (result.created) {
    await writeAudit({
      actorId: input.actor.id,
      actorEmail: input.actor.email,
      action: "billing.invoice.issue",
      entityType: "lead",
      entityId: view.leadId,
      newValue: `${result.number} ₹${view.calc!.grandTotal}`,
      meta: { invoiceId: result.invoiceId, previewId: input.previewId, quoteId: view.quote?.id ?? null, funding: view.funding.map((f) => ({ kind: f.kind, id: f.id, amount: f.amount })) },
    });
  }
  // A bill copied from a quote converts THAT quote, through the existing path — and only
  // that one (ENO02). Idempotent on the invoice number, so a replay repeats it safely.
  if (view.quote) {
    try {
      await recordInvoice({
        number: result.number,
        externalId: result.invoiceId,
        quoteId: view.quote.id,
        branchId: view.branchId,
        amount: Math.round(Number(view.calc!.grandTotal)),
        issuedAt: new Date(),
        source: "cara_billing",
        actorId: input.actor.id ?? null,
        actorEmail: input.actor.email ?? null,
      });
    } catch (err) {
      logger.error(`Invoice ${result.number} issued but converting quote ${view.quote.id} failed: ${String(err)}`);
    }
  }
  return result;
}

// ── Invoice read model ────────────────────────────────────────────────

export type InvoiceSnapshot = {
  number: string;
  issuedAt: string;
  issueDate: string;
  financialYear: string;
  supplier: { legalName: string; gstin: string; stateCode: string; stateName: string; address: string; branchName: string; branchAddress: string; branchPhone: string | null };
  recipient: { name: string; phone: string; email: string | null; patientId: string };
  placeOfSupply: string;
  calc: CalcResult;
  amountInWords: string;
  funding: { kind: string; label: string; amount: string }[];
  quoteId: string | null;
  replaces?: string | null;
};

export async function loadInvoice(id: string) {
  const inv = await prisma.billingInvoice.findUnique({
    where: { id },
    select: { id: true, number: true, status: true, leadId: true, snapshot: true, issuedById: true, replacesInvoiceId: true, cancelledAt: true },
  });
  if (!inv) return null;
  const [replaces, replacedBy] = await Promise.all([
    inv.replacesInvoiceId ? prisma.billingInvoice.findUnique({ where: { id: inv.replacesInvoiceId }, select: { id: true, number: true } }) : null,
    prisma.billingInvoice.findUnique({ where: { replacesInvoiceId: inv.id }, select: { id: true, number: true } }),
  ]);
  return { ...inv, replaces, replacedBy, snapshot: inv.snapshot as unknown as InvoiceSnapshot };
}
