// The billing item master (§3.4 BIL01, BIL02, BIL03, INV01, INV02, ENO16).
//
// An item is an identity (code + service/product); everything that can change — name,
// price, GST rate, HSN/SAC, price mode, branches — lives on an immutable VERSION. Admin
// edits a draft, then publishes it from a date; the previous version stops at that date.
// A published version is never edited, so an invoice that used it can always be
// reproduced exactly (BIL02 "changing a master never changes an issued invoice").
//
// The rule this file exists to enforce is BIL03: an item with no explicit GST rate, code
// or price mode cannot be billed. Blank is NEVER zero. A zero rate is a deliberate value
// with a reference recorded against it.
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { writeAudit } from "@/lib/audit";
import { getBoolSetting } from "@/lib/settings";
import { BILLING_IGST_ENABLED, BILLING_ROUND_TO_RUPEE } from "@/lib/billing/settings";
import type { CalcLineInput, PriceMode, TaxProfile } from "@/lib/billing/calc";

const D = Prisma.Decimal;

export class ItemMasterError extends Error {}

export type Actor = { id?: string | null; email?: string | null };

export const ITEM_KINDS = ["service", "product"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];
export const PRICE_MODES = ["inclusive", "exclusive"] as const;
export const SURGERY_CATEGORIES = ["half_day", "full_day"] as const;
export const SURGERY_CATEGORY_LABELS: Record<string, string> = { half_day: "Half day surgery", full_day: "Full day surgery" };

/// GST rates the master accepts. A typo like 81 or 1.8 is refused rather than billed.
/// Extend this list only when a new rate is notified.
export const GST_RATES = ["0", "0.1", "0.25", "1", "1.5", "3", "5", "6", "7.5", "12", "18", "28", "40"];

/// Read the billing switches that shape every calculation.
export async function billingCalcOptions(): Promise<{ taxProfile: TaxProfile; roundToRupee: boolean }> {
  const [igst, round] = await Promise.all([getBoolSetting(BILLING_IGST_ENABLED), getBoolSetting(BILLING_ROUND_TO_RUPEE)]);
  return { taxProfile: igst ? "igst" : "cgst_sgst", roundToRupee: round };
}

// ── Validation ────────────────────────────────────────────────────────

/// The editable terms of a version, as typed (strings straight from a form or CSV row).
export type VersionFields = {
  name: string;
  category: string;
  unit: string;
  surgeryCategory?: string | null;
  hsnSac?: string | null;
  gstRate?: string | null;
  zeroRateReference?: string | null;
  priceMode?: string | null;
  price?: string | null;
  branchIds?: string[];
  stockTracked?: boolean;
  completionSource?: string | null;
};

export type FieldError = { field: string; message: string };

const CODE_RE = /^[A-Z0-9][A-Z0-9._/-]{0,31}$/;

export function normaliseCode(code: string): string {
  return code.trim().toUpperCase();
}

export function validateCode(code: string): FieldError[] {
  const c = normaliseCode(code);
  if (!c) return [{ field: "code", message: "Item code is required" }];
  if (!CODE_RE.test(c)) return [{ field: "code", message: "Item code: letters, digits and . _ / - only, up to 32 characters" }];
  return [];
}

function blank(v: string | null | undefined): boolean {
  return v === null || v === undefined || v.trim() === "";
}

/// Everything wrong with a version. `forPublish` adds the completeness rules (BIL03):
/// a draft may be saved half-filled, but only a complete one can be published.
export function validateVersion(kind: string, f: VersionFields, forPublish: boolean): FieldError[] {
  const errs: FieldError[] = [];
  if (!(ITEM_KINDS as readonly string[]).includes(kind)) errs.push({ field: "kind", message: "Type must be Service or Product" });
  if (blank(f.name)) errs.push({ field: "name", message: "Name is required" });
  if (blank(f.category)) errs.push({ field: "category", message: "Category is required" });
  if (blank(f.unit)) errs.push({ field: "unit", message: "Unit is required (session, surgery, unit …)" });

  if (!blank(f.surgeryCategory) && !(SURGERY_CATEGORIES as readonly string[]).includes(f.surgeryCategory!.trim())) {
    errs.push({ field: "surgeryCategory", message: "Surgery category must be half_day or full_day" });
  }
  if (!blank(f.surgeryCategory) && kind !== "service") {
    errs.push({ field: "surgeryCategory", message: "Only a service can be a surgery category" });
  }

  // HSN for goods, SAC for services — not a product HSN forced onto every service.
  if (!blank(f.hsnSac)) {
    const code = f.hsnSac!.trim();
    if (kind === "product" && !/^(\d{4}|\d{6}|\d{8})$/.test(code)) {
      errs.push({ field: "hsnSac", message: "A product needs an HSN code of 4, 6 or 8 digits" });
    }
    if (kind === "service" && !/^99\d{4}$/.test(code)) {
      errs.push({ field: "hsnSac", message: "A service needs a 6-digit SAC code starting 99" });
    }
  } else if (forPublish) {
    errs.push({ field: "hsnSac", message: kind === "product" ? "HSN code is required" : "SAC code is required" });
  }

  if (!blank(f.gstRate)) {
    const r = f.gstRate!.trim();
    let rate: Prisma.Decimal | null = null;
    try {
      rate = new D(r);
    } catch {
      rate = null;
    }
    if (!rate || !GST_RATES.some((g) => new D(g).equals(rate!))) {
      errs.push({ field: "gstRate", message: `GST rate must be one of ${GST_RATES.join(", ")} (%)` });
    } else if (rate.isZero() && blank(f.zeroRateReference)) {
      // INV02: zero is used only when explicitly configured, with its basis recorded.
      errs.push({ field: "zeroRateReference", message: "A 0% rate needs its reference (notification or reason)" });
    }
  } else if (forPublish) {
    errs.push({ field: "gstRate", message: "GST rate is required — a blank rate is never treated as 0%" });
  }

  if (!blank(f.priceMode)) {
    const m = f.priceMode!.trim();
    if (!(PRICE_MODES as readonly string[]).includes(m)) {
      errs.push({ field: "priceMode", message: "Price mode must be inclusive or exclusive" });
    } else if (kind === "product" && m !== "exclusive") {
      // BIL07: products use exclusive prices in the launch master.
      errs.push({ field: "priceMode", message: "Products are priced exclusive of GST" });
    }
  } else if (forPublish) {
    errs.push({ field: "priceMode", message: "Say whether the price includes GST (inclusive) or not (exclusive)" });
  }

  if (!blank(f.price)) {
    const p = f.price!.trim().replace(/,/g, "");
    if (!/^\d+(\.\d{1,2})?$/.test(p)) errs.push({ field: "price", message: "Price must be a number of rupees, up to 2 decimals" });
  } else if (forPublish) {
    errs.push({ field: "price", message: "Price is required" });
  }
  return errs;
}

function toData(f: VersionFields) {
  const t = (v: string | null | undefined) => (blank(v) ? null : v!.trim());
  return {
    name: f.name.trim(),
    category: f.category.trim(),
    unit: f.unit.trim(),
    surgeryCategory: t(f.surgeryCategory),
    hsnSac: t(f.hsnSac),
    gstRate: blank(f.gstRate) ? null : new D(f.gstRate!.trim()),
    zeroRateReference: t(f.zeroRateReference),
    priceMode: t(f.priceMode),
    price: blank(f.price) ? null : new D(f.price!.trim().replace(/,/g, "")),
    branchIds: [...new Set(f.branchIds ?? [])],
    stockTracked: !!f.stockTracked,
    completionSource: t(f.completionSource),
  };
}

async function assertBranches(ids: string[] | undefined): Promise<void> {
  if (!ids || ids.length === 0) return;
  const n = await prisma.branch.count({ where: { id: { in: ids } } });
  if (n !== new Set(ids).size) throw new ItemMasterError("One of the selected branches no longer exists");
}

function firstError(errs: FieldError[]): never {
  throw new ItemMasterError(errs.map((e) => e.message).join("; "));
}

// ── Mutations ─────────────────────────────────────────────────────────

/// Create an item with its first (draft) version.
export async function createItem(input: {
  code: string;
  kind: string;
  fields: VersionFields;
  catalogItemId?: string | null;
  actor: Actor;
}): Promise<{ itemId: string; versionId: string }> {
  const errs = [...validateCode(input.code), ...validateVersion(input.kind, input.fields, false)];
  if (errs.length) firstError(errs);
  await assertBranches(input.fields.branchIds);
  const code = normaliseCode(input.code);
  if (await prisma.billingItem.findUnique({ where: { code }, select: { id: true } })) {
    throw new ItemMasterError(`Item code ${code} already exists`);
  }
  const item = await prisma.billingItem.create({
    data: {
      code,
      kind: input.kind,
      catalogItemId: input.catalogItemId ?? null,
      createdById: input.actor.id ?? null,
      versions: {
        create: {
          version: 1,
          status: "draft",
          effectiveFrom: new Date(),
          createdById: input.actor.id ?? null,
          ...toData(input.fields),
        },
      },
    },
    include: { versions: { select: { id: true } } },
  });
  await writeAudit({
    actorId: input.actor.id,
    actorEmail: input.actor.email,
    action: "billing.item.create",
    entityType: "billing_item",
    entityId: item.id,
    newValue: code,
    meta: { kind: input.kind, ...auditFields(toData(input.fields)) },
  });
  return { itemId: item.id, versionId: item.versions[0].id };
}

function auditFields(d: ReturnType<typeof toData>): Record<string, unknown> {
  return {
    name: d.name,
    category: d.category,
    unit: d.unit,
    surgeryCategory: d.surgeryCategory,
    hsnSac: d.hsnSac,
    gstRate: d.gstRate?.toString() ?? null,
    zeroRateReference: d.zeroRateReference,
    priceMode: d.priceMode,
    price: d.price?.toFixed(2) ?? null,
    branchIds: d.branchIds,
    stockTracked: d.stockTracked,
  };
}

/// Start a new draft from the item's latest version, or return the draft already open
/// (one draft per item at a time, so two admins can't publish competing edits).
export async function openDraft(itemId: string, actor: Actor): Promise<string> {
  const existing = await prisma.billingItemVersion.findFirst({ where: { itemId, status: "draft" }, select: { id: true } });
  if (existing) return existing.id;
  const latest = await prisma.billingItemVersion.findFirst({
    where: { itemId, status: "published" },
    orderBy: { version: "desc" },
  });
  if (!latest) throw new ItemMasterError("This item has no version to copy");
  const max = await prisma.billingItemVersion.aggregate({ where: { itemId }, _max: { version: true } });
  const draft = await prisma.billingItemVersion.create({
    data: {
      itemId,
      version: (max._max.version ?? 0) + 1,
      status: "draft",
      name: latest.name,
      category: latest.category,
      unit: latest.unit,
      surgeryCategory: latest.surgeryCategory,
      hsnSac: latest.hsnSac,
      gstRate: latest.gstRate,
      zeroRateReference: latest.zeroRateReference,
      priceMode: latest.priceMode,
      price: latest.price,
      branchIds: latest.branchIds,
      stockTracked: latest.stockTracked,
      completionSource: latest.completionSource,
      effectiveFrom: new Date(),
      createdById: actor.id ?? null,
    },
  });
  return draft.id;
}

/// Save changes to a draft. Published versions are immutable — this refuses them.
export async function updateDraft(versionId: string, fields: VersionFields, actor: Actor): Promise<void> {
  const v = await prisma.billingItemVersion.findUnique({ where: { id: versionId }, include: { item: true } });
  if (!v) throw new ItemMasterError("Version not found");
  if (v.status !== "draft") throw new ItemMasterError("Only a draft can be edited — open a new version instead");
  const errs = validateVersion(v.item.kind, fields, false);
  if (errs.length) firstError(errs);
  await assertBranches(fields.branchIds);
  const data = toData(fields);
  await prisma.billingItemVersion.update({ where: { id: versionId }, data });
  await writeAudit({
    actorId: actor.id,
    actorEmail: actor.email,
    action: "billing.item.draft",
    entityType: "billing_item",
    entityId: v.itemId,
    meta: { versionId, version: v.version, ...auditFields(data) },
  });
}

export async function discardDraft(versionId: string, actor: Actor): Promise<void> {
  const res = await prisma.billingItemVersion.updateMany({ where: { id: versionId, status: "draft" }, data: { status: "discarded" } });
  if (res.count === 0) throw new ItemMasterError("Only a draft can be discarded");
  const v = await prisma.billingItemVersion.findUniqueOrThrow({ where: { id: versionId }, select: { itemId: true, version: true } });
  await writeAudit({
    actorId: actor.id,
    actorEmail: actor.email,
    action: "billing.item.discard",
    entityType: "billing_item",
    entityId: v.itemId,
    meta: { versionId, version: v.version },
  });
}

/// Publish a draft from `effectiveFrom` (now, or a future date — never backdated, so a
/// past bill's terms can't be changed after the fact). The version in force until then is
/// end-dated at that instant. Runs under a row lock on the item so two publishes can't
/// both close the same predecessor (G05).
export async function publishVersion(input: {
  versionId: string;
  effectiveFrom?: Date | null;
  reason: string;
  actor: Actor;
}): Promise<void> {
  const reason = input.reason?.trim();
  if (!reason) throw new ItemMasterError("Say why this version is being published");
  const now = new Date();
  const from = input.effectiveFrom && input.effectiveFrom > now ? input.effectiveFrom : now;

  const result = await prisma.$transaction(async (tx) => {
    const v = await tx.billingItemVersion.findUnique({ where: { id: input.versionId }, include: { item: true } });
    if (!v) throw new ItemMasterError("Version not found");
    await tx.$queryRaw`SELECT id FROM "BillingItem" WHERE id = ${v.itemId} FOR UPDATE`;
    const fresh = await tx.billingItemVersion.findUniqueOrThrow({ where: { id: v.id } });
    if (fresh.status !== "draft") throw new ItemMasterError("This version has already been published or discarded");

    const errs = validateVersion(v.item.kind, versionToFields(fresh), true);
    if (errs.length) firstError(errs);

    const latest = await tx.billingItemVersion.findFirst({
      where: { itemId: v.itemId, status: "published" },
      orderBy: { effectiveFrom: "desc" },
    });
    if (latest && latest.effectiveFrom >= from) {
      throw new ItemMasterError(
        `Version ${latest.version} is already scheduled from ${latest.effectiveFrom.toISOString().slice(0, 16).replace("T", " ")} UTC — the new version must start after it`,
      );
    }
    if (latest && (!latest.effectiveTo || latest.effectiveTo > from)) {
      await tx.billingItemVersion.update({ where: { id: latest.id }, data: { effectiveTo: from } });
    }
    await tx.billingItemVersion.update({
      where: { id: v.id },
      data: { status: "published", effectiveFrom: from, effectiveTo: null, reason, publishedAt: now, publishedById: input.actor.id ?? null },
    });
    return { itemId: v.itemId, code: v.item.code, version: v.version, previous: latest };
  });

  await writeAudit({
    actorId: input.actor.id,
    actorEmail: input.actor.email,
    action: "billing.item.publish",
    entityType: "billing_item",
    entityId: result.itemId,
    reason,
    oldValue: result.previous ? `v${result.previous.version}` : null,
    newValue: `v${result.version}`,
    meta: {
      code: result.code,
      versionId: input.versionId,
      effectiveFrom: from.toISOString(),
      before: result.previous ? auditFields(toData(versionToFields(result.previous))) : null,
    },
  });
}

/// Stop selling an item from now: end-date the version in force. History stays.
export async function retireItem(itemId: string, reason: string, actor: Actor): Promise<void> {
  if (!reason?.trim()) throw new ItemMasterError("Say why the item is being retired");
  const now = new Date();
  const res = await prisma.billingItemVersion.updateMany({
    where: { itemId, status: "published", OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] },
    data: { effectiveTo: now },
  });
  if (res.count === 0) throw new ItemMasterError("This item isn't on sale");
  await writeAudit({
    actorId: actor.id,
    actorEmail: actor.email,
    action: "billing.item.retire",
    entityType: "billing_item",
    entityId: itemId,
    reason: reason.trim(),
  });
}

/// Set (or with price null, remove) a branch's own price from now. Closes the branch's
/// current price row and adds a new one; never edits a price that may already be billed.
export async function setBranchPrice(input: {
  itemId: string;
  branchId: string;
  price: string | null;
  reason: string;
  actor: Actor;
}): Promise<void> {
  const reason = input.reason?.trim();
  if (!reason) throw new ItemMasterError("Say why the branch price is changing");
  const raw = input.price?.trim().replace(/,/g, "") ?? "";
  if (raw && !/^\d+(\.\d{1,2})?$/.test(raw)) throw new ItemMasterError("Price must be a number of rupees, up to 2 decimals");
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "BillingItem" WHERE id = ${input.itemId} FOR UPDATE`;
    await tx.billingBranchPrice.updateMany({
      where: { itemId: input.itemId, branchId: input.branchId, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] },
      data: { effectiveTo: now },
    });
    if (raw) {
      await tx.billingBranchPrice.create({
        data: { itemId: input.itemId, branchId: input.branchId, price: new D(raw), effectiveFrom: now, reason, createdById: input.actor.id ?? null },
      });
    }
  });
  await writeAudit({
    actorId: input.actor.id,
    actorEmail: input.actor.email,
    action: "billing.item.branchPrice",
    entityType: "billing_item",
    entityId: input.itemId,
    reason,
    newValue: raw || "removed",
    meta: { branchId: input.branchId },
  });
}

export function versionToFields(v: {
  name: string;
  category: string;
  unit: string;
  surgeryCategory: string | null;
  hsnSac: string | null;
  gstRate: Prisma.Decimal | null;
  zeroRateReference: string | null;
  priceMode: string | null;
  price: Prisma.Decimal | null;
  branchIds: string[];
  stockTracked: boolean;
  completionSource: string | null;
}): VersionFields {
  return {
    name: v.name,
    category: v.category,
    unit: v.unit,
    surgeryCategory: v.surgeryCategory,
    hsnSac: v.hsnSac,
    gstRate: v.gstRate?.toString() ?? null,
    zeroRateReference: v.zeroRateReference,
    priceMode: v.priceMode,
    price: v.price?.toFixed(2) ?? null,
    branchIds: v.branchIds,
    stockTracked: v.stockTracked,
    completionSource: v.completionSource,
  };
}

// ── Resolution for billing ────────────────────────────────────────────

export type ResolvedItem = {
  ok: true;
  /// Everything the engine needs except the document's key, quantity and discounts.
  line: Omit<CalcLineInput, "key" | "quantity" | "finalUnitPrice" | "lineDiscount" | "billDiscountEligible">;
  version: number;
  unit: string;
  /// The item's category, for grouping in pickers.
  category: string;
  surgeryCategory: string | null;
  stockTracked: boolean;
  /// Where the price came from — the central master or this branch's override.
  priceSource: "central" | "branch";
};

export type UnresolvedItem = { ok: false; itemId: string; code: string; reason: string };

/// The terms an item is sold on at `branchId` at instant `at`: the published version in
/// force then, with the branch's own price if it has one. Refuses — with a reason a person
/// can act on — an item that isn't on sale, isn't sold at that branch, or isn't fully set
/// up (BIL03: the item is blocked, not guessed).
export async function resolveItems(itemIds: string[], opts: { branchId: string | null; at: Date }): Promise<Map<string, ResolvedItem | UnresolvedItem>> {
  const ids = [...new Set(itemIds)];
  const out = new Map<string, ResolvedItem | UnresolvedItem>();
  if (ids.length === 0) return out;
  const items = await prisma.billingItem.findMany({
    where: { id: { in: ids } },
    include: {
      versions: {
        where: { status: "published", effectiveFrom: { lte: opts.at }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: opts.at } }] },
        orderBy: { effectiveFrom: "desc" },
        take: 1,
      },
      branchPrices: opts.branchId
        ? {
            where: { branchId: opts.branchId, effectiveFrom: { lte: opts.at }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: opts.at } }] },
            orderBy: { effectiveFrom: "desc" },
            take: 1,
          }
        : { where: { id: "__none__" } },
    },
  });
  for (const id of ids) {
    const item = items.find((i) => i.id === id);
    if (!item) {
      out.set(id, { ok: false, itemId: id, code: "?", reason: "Item not found" });
      continue;
    }
    const v = item.versions[0];
    if (!v) {
      out.set(id, { ok: false, itemId: id, code: item.code, reason: `${item.code} is not on sale (no published version in force)` });
      continue;
    }
    if (opts.branchId && v.branchIds.length > 0 && !v.branchIds.includes(opts.branchId)) {
      out.set(id, { ok: false, itemId: id, code: item.code, reason: `${item.code} is not sold at this branch` });
      continue;
    }
    // Published versions passed full validation, but re-check: a missing value is a
    // hard stop, never a default.
    const problems = validateVersion(item.kind, versionToFields(v), true);
    if (problems.length) {
      out.set(id, { ok: false, itemId: id, code: item.code, reason: `${item.code} needs Admin to fix: ${problems.map((p) => p.message).join("; ")}` });
      continue;
    }
    const branch = item.branchPrices[0];
    out.set(id, {
      ok: true,
      line: {
        itemId: item.id,
        itemVersionId: v.id,
        itemCode: item.code,
        name: v.name,
        kind: item.kind as "service" | "product",
        hsnSac: v.hsnSac,
        priceMode: v.priceMode as PriceMode,
        gstRate: v.gstRate!.toString(),
        unitPrice: (branch?.price ?? v.price!).toFixed(2),
      },
      version: v.version,
      unit: v.unit,
      category: v.category,
      surgeryCategory: v.surgeryCategory,
      stockTracked: v.stockTracked,
      priceSource: branch ? "branch" : "central",
    });
  }
  return out;
}

// ── Read models for the admin screens ─────────────────────────────────

export type ItemStatus = "on_sale" | "needs_setup" | "draft_only" | "scheduled" | "retired";

export const ITEM_STATUS_LABELS: Record<ItemStatus, string> = {
  on_sale: "On sale",
  needs_setup: "Needs setup",
  draft_only: "Draft",
  scheduled: "Scheduled",
  retired: "Retired",
};

export type ItemRow = {
  id: string;
  code: string;
  kind: string;
  name: string;
  category: string;
  hsnSac: string | null;
  gstRate: string | null;
  priceMode: string | null;
  price: string | null;
  status: ItemStatus;
  version: number;
  hasDraft: boolean;
  /// What still blocks billing, for draft-only items.
  missing: string[];
};

/// Every item with the version that best describes it today: the one in force, else the
/// next scheduled one, else the open draft, else the last published.
export async function listItems(filter: { q?: string; status?: ItemStatus | null; kind?: string | null } = {}): Promise<ItemRow[]> {
  const now = new Date();
  const items = await prisma.billingItem.findMany({
    where: {
      ...(filter.kind ? { kind: filter.kind } : {}),
      ...(filter.q
        ? {
            OR: [
              { code: { contains: filter.q, mode: "insensitive" } },
              { versions: { some: { name: { contains: filter.q, mode: "insensitive" }, status: { not: "discarded" } } } },
            ],
          }
        : {}),
    },
    include: { versions: { where: { status: { in: ["draft", "published"] } }, orderBy: { version: "desc" } } },
    orderBy: { code: "asc" },
  });
  const rows: ItemRow[] = [];
  for (const item of items) {
    const pub = item.versions.filter((v) => v.status === "published");
    const draft = item.versions.find((v) => v.status === "draft") ?? null;
    const inForce = pub.find((v) => v.effectiveFrom <= now && (!v.effectiveTo || v.effectiveTo > now));
    const scheduled = pub.filter((v) => v.effectiveFrom > now).sort((a, b) => +a.effectiveFrom - +b.effectiveFrom)[0];
    const shown = inForce ?? scheduled ?? draft ?? pub[0];
    if (!shown) continue;
    let status: ItemStatus;
    if (inForce) status = "on_sale";
    else if (scheduled) status = "scheduled";
    else if (draft && pub.length === 0) {
      status = validateVersion(item.kind, versionToFields(draft), true).length ? "needs_setup" : "draft_only";
    } else status = "retired";
    const missing = status === "needs_setup" ? validateVersion(item.kind, versionToFields(draft!), true).map((e) => e.field) : [];
    rows.push({
      id: item.id,
      code: item.code,
      kind: item.kind,
      name: shown.name,
      category: shown.category,
      hsnSac: shown.hsnSac,
      gstRate: shown.gstRate?.toString() ?? null,
      priceMode: shown.priceMode,
      price: shown.price?.toFixed(2) ?? null,
      status,
      version: shown.version,
      hasDraft: !!draft,
      missing,
    });
  }
  return filter.status ? rows.filter((r) => r.status === filter.status) : rows;
}

/// Everything that can be added to a bill at `branchId` right now, at that branch's price,
/// for the item pickers (the bill page and the POS). Items not sold here are left out.
export async function itemsOnSale(branchId: string): Promise<{ id: string; code: string; name: string; category: string; price: string; priceMode: string; unit: string; gstRate: string }[]> {
  const now = new Date();
  const inForce = await prisma.billingItemVersion.findMany({
    where: { status: "published", effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] },
    select: { itemId: true },
  });
  const resolved = await resolveItems(inForce.map((v) => v.itemId), { branchId, at: now });
  return [...resolved.values()]
    .flatMap((r) =>
      r.ok
        ? [{ id: r.line.itemId, code: r.line.itemCode, name: r.line.name, category: r.category, price: String(r.line.unitPrice), priceMode: String(r.line.priceMode), unit: r.unit, gstRate: String(r.line.gstRate) }]
        : [],
    )
    .sort((a, b) => a.name.localeCompare(b.name));
}
