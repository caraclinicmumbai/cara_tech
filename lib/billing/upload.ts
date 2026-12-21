// Bulk item upload (§3.4 BIL01 + "Admin upload and calculation contract").
//
// Two passes over the same CSV, and the second never trusts the first:
//   preview — validate every row, detect duplicates, say what each row WOULD do
//             (create / update / unchanged), write nothing
//   apply   — re-validate from scratch and publish only the clean rows; every rejected
//             row comes back with its reasons (the "error file"), nothing is dropped silently
//
// A row is one item's complete terms. Applying it publishes a new version from the row's
// effective date, so an upload is exactly as auditable as an edit on screen.
import { prisma } from "@/lib/prisma";
import { writeAudit } from "@/lib/audit";
import {
  createItem,
  openDraft,
  updateDraft,
  publishVersion,
  validateCode,
  validateVersion,
  normaliseCode,
  versionToFields,
  ItemMasterError,
  type Actor,
  type VersionFields,
} from "@/lib/billing/items";

export const UPLOAD_COLUMNS = [
  "code",
  "kind",
  "name",
  "category",
  "unit",
  "hsn_sac",
  "gst_rate",
  "zero_rate_reference",
  "price_mode",
  "price",
  "surgery_category",
  "branches",
  "stock_tracked",
  "completion_source",
  "effective_from",
  "reason",
  // Optional: the quote catalogue row this item is (lib/billing/catalogueReadiness.ts
  // pre-fills it), so the quote and the bill know they mean the same treatment.
  "quote_item_id",
] as const;

const OPTIONAL_COLUMNS = ["zero_rate_reference", "surgery_category", "branches", "stock_tracked", "completion_source", "effective_from", "reason", "quote_item_id"];

/// The downloadable template: the header plus two illustrative rows. The example rates
/// are fixtures, not advice — CARA's approved master decides the real ones.
export function uploadTemplate(): string {
  return [
    UPLOAD_COLUMNS.join(","),
    "HT-FULL,service,Full day surgery,Hair transplant,surgery,999722,5,,exclusive,150000,full_day,,no,doctor,,Launch master,",
    "PRD-SHAMPOO-200,product,Anti-hairfall shampoo 200ml,Hair care,unit,33051090,18,,exclusive,1000,,,yes,,,Launch master,",
  ].join("\n");
}

export type RowAction = "create" | "update" | "unchanged" | "error";

export type UploadRow = {
  line: number; // 1-based line in the file, header = 1
  code: string;
  name: string;
  action: RowAction;
  errors: string[];
  raw: Record<string, string>;
};

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let field = "";
  let record: string[] = [];
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") {
      record.push(field);
      field = "";
    } else if (c === "\n") {
      record.push(field);
      rows.push(record);
      record = [];
      field = "";
    } else if (c !== "\r") field += c;
  }
  if (field || record.length) {
    record.push(field);
    rows.push(record);
  }
  return rows;
}

function csvCell(v: string): string {
  return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/// The rejected rows as a CSV with an `errors` column, ready to fix and re-upload.
export function errorFile(rows: UploadRow[]): string {
  const bad = rows.filter((r) => r.action === "error");
  return [
    [...UPLOAD_COLUMNS, "errors"].join(","),
    ...bad.map((r) => [...UPLOAD_COLUMNS.map((c) => csvCell(r.raw[c] ?? "")), csvCell(r.errors.join("; "))].join(",")),
  ].join("\n");
}

/// A YYYY-MM-DD date as IST midnight, or null for "now". Undefined = invalid.
function parseEffective(v: string): Date | null | undefined {
  const s = v.trim();
  if (!s) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return undefined;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]) - 5.5 * 3_600_000);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function yesNo(v: string): boolean | undefined {
  const s = v.trim().toLowerCase();
  if (!s || s === "no" || s === "n" || s === "false" || s === "0") return false;
  if (s === "yes" || s === "y" || s === "true" || s === "1") return true;
  return undefined;
}

type Planned = UploadRow & {
  kind: string;
  fields: VersionFields;
  effectiveFrom: Date | null;
  itemId: string | null;
  catalogItemId: string | null;
  /// Set the existing item's catalogue link on apply (it had none).
  linkExisting: boolean;
};

function sameTerms(a: VersionFields, b: VersionFields): boolean {
  const norm = (f: VersionFields) =>
    JSON.stringify([
      f.name.trim(),
      f.category.trim(),
      f.unit.trim(),
      f.surgeryCategory || null,
      f.hsnSac || null,
      f.gstRate ? Number(f.gstRate) : null,
      f.zeroRateReference || null,
      f.priceMode || null,
      f.price ? Number(f.price.replace(/,/g, "")) : null,
      [...(f.branchIds ?? [])].sort(),
      !!f.stockTracked,
      f.completionSource || null,
    ]);
  return norm(a) === norm(b);
}

async function plan(csv: string): Promise<{ rows: Planned[]; fileError: string | null }> {
  const table = parseCsv(csv.replace(/^﻿/, "")).filter((r) => r.some((c) => c.trim() !== ""));
  if (table.length === 0) return { rows: [], fileError: "The file is empty" };
  const header = table[0].map((h) => h.trim().toLowerCase());
  const missingCols = UPLOAD_COLUMNS.filter((c) => !header.includes(c) && !OPTIONAL_COLUMNS.includes(c));
  if (missingCols.length) return { rows: [], fileError: `Missing column(s): ${missingCols.join(", ")} — download the template` };

  const branches = await prisma.branch.findMany({ select: { id: true, code: true } });
  const branchByCode = new Map(branches.map((b) => [b.code.toUpperCase(), b.id]));

  const parsed: Planned[] = table.slice(1).map((cells, i) => {
    const raw: Record<string, string> = {};
    header.forEach((h, j) => (raw[h] = (cells[j] ?? "").trim()));
    const errors: string[] = [];
    const kind = (raw.kind ?? "").toLowerCase();
    const branchCodes = (raw.branches ?? "").split(/[|;]/).map((s) => s.trim().toUpperCase()).filter(Boolean);
    const branchIds: string[] = [];
    for (const c of branchCodes) {
      const id = branchByCode.get(c);
      if (id) branchIds.push(id);
      else errors.push(`Unknown branch code ${c}`);
    }
    const stock = yesNo(raw.stock_tracked ?? "");
    if (stock === undefined) errors.push("stock_tracked must be yes or no");
    const effectiveFrom = parseEffective(raw.effective_from ?? "");
    if (effectiveFrom === undefined) errors.push("effective_from must be YYYY-MM-DD (or blank for now)");
    const fields: VersionFields = {
      name: raw.name ?? "",
      category: raw.category ?? "",
      unit: raw.unit ?? "",
      surgeryCategory: raw.surgery_category || null,
      hsnSac: raw.hsn_sac || null,
      gstRate: raw.gst_rate ?? null,
      zeroRateReference: raw.zero_rate_reference || null,
      priceMode: (raw.price_mode ?? "").toLowerCase() || null,
      price: raw.price ?? null,
      branchIds,
      stockTracked: !!stock,
      completionSource: raw.completion_source || null,
    };
    // An upload publishes, so every row must be complete — blank is an error, never zero.
    for (const e of [...validateCode(raw.code ?? ""), ...validateVersion(kind, fields, true)]) errors.push(e.message);
    return {
      line: i + 2,
      code: normaliseCode(raw.code ?? ""),
      name: fields.name.trim(),
      action: "create" as RowAction,
      errors,
      raw,
      kind,
      fields,
      effectiveFrom: effectiveFrom ?? null,
      itemId: null,
      catalogItemId: raw.quote_item_id || null,
      linkExisting: false,
    };
  });

  // The quote catalogue link: a real, active catalogue service, named once in the file.
  const quoteIds = [...new Set(parsed.map((r) => r.catalogItemId).filter((v): v is string => !!v))];
  const catalogue = new Map(
    (await prisma.catalogItem.findMany({ where: { id: { in: quoteIds } }, select: { id: true, type: true, active: true } })).map((c) => [c.id, c]),
  );
  const linkedTo = new Map(
    (await prisma.billingItem.findMany({ where: { catalogItemId: { in: quoteIds } }, select: { code: true, catalogItemId: true } })).map((i) => [i.catalogItemId!, i.code]),
  );
  const quoteSeen = new Map<string, number>();
  for (const r of parsed) if (r.catalogItemId) quoteSeen.set(r.catalogItemId, (quoteSeen.get(r.catalogItemId) ?? 0) + 1);
  for (const r of parsed) {
    if (!r.catalogItemId) continue;
    const c = catalogue.get(r.catalogItemId);
    if (!c) r.errors.push("quote_item_id is not an item in the quote list");
    else if (c.type !== "service" || !c.active) r.errors.push("quote_item_id must be an active service in the quote list");
    if ((quoteSeen.get(r.catalogItemId) ?? 0) > 1) r.errors.push("quote_item_id appears more than once in this file");
    const owner = linkedTo.get(r.catalogItemId);
    if (owner && owner !== r.code) r.errors.push(`That quote item is already linked to ${owner}`);
  }

  // Duplicate codes inside the file: neither row is safe to guess between.
  const seen = new Map<string, number[]>();
  parsed.forEach((r, i) => r.code && seen.set(r.code, [...(seen.get(r.code) ?? []), i]));
  for (const [code, idx] of seen) {
    if (idx.length > 1) for (const i of idx) parsed[i].errors.push(`Code ${code} appears ${idx.length} times in this file`);
  }

  const existing = await prisma.billingItem.findMany({
    where: { code: { in: parsed.map((r) => r.code).filter(Boolean) } },
    include: { versions: { where: { status: { in: ["draft", "published"] } }, orderBy: { version: "desc" } } },
  });
  const now = new Date();
  for (const r of parsed) {
    const item = existing.find((e) => e.code === r.code);
    if (item) {
      r.itemId = item.id;
      if (item.kind !== r.kind) r.errors.push(`${r.code} is already a ${item.kind}; the type can't change`);
      if (r.catalogItemId && item.catalogItemId && item.catalogItemId !== r.catalogItemId) {
        r.errors.push(`${r.code} is already linked to a different quote item`);
      }
      r.linkExisting = !!r.catalogItemId && !item.catalogItemId;
      const draft = item.versions.find((v) => v.status === "draft");
      const inForce = item.versions.find((v) => v.status === "published" && v.effectiveFrom <= now && (!v.effectiveTo || v.effectiveTo > now));
      const scheduled = item.versions.some((v) => v.status === "published" && v.effectiveFrom > now);
      if (scheduled) r.errors.push(`${r.code} already has a future version scheduled`);
      // A draft opened on screen and never published would be overwritten — make a
      // person decide instead (one bulk upload may only add versions the clinic chose).
      if (draft && inForce) r.errors.push(`${r.code} has an unpublished draft — publish or discard it first`);
      if (r.errors.length === 0) {
        r.action = inForce && sameTerms(versionToFields(inForce), r.fields) ? "unchanged" : "update";
      }
    }
    if (r.errors.length) r.action = "error";
  }
  return { rows: parsed, fileError: null };
}

function publicRow(r: Planned): UploadRow {
  return { line: r.line, code: r.code, name: r.name, action: r.action, errors: r.errors, raw: r.raw };
}

export async function previewUpload(csv: string): Promise<{ rows: UploadRow[]; fileError: string | null }> {
  const { rows, fileError } = await plan(csv);
  return { rows: rows.map(publicRow), fileError };
}

async function linkToQuoteItem(r: Planned, actor: Actor): Promise<void> {
  // Only an unlinked item is linked, and `catalogItemId` is unique: a link made by someone
  // else since the preview fails here rather than moving the quote item between two items.
  const { count } = await prisma.billingItem.updateMany({ where: { id: r.itemId!, catalogItemId: null }, data: { catalogItemId: r.catalogItemId } });
  if (count === 0) throw new ItemMasterError(`${r.code} was linked to a quote item since the preview — upload again`);
  await writeAudit({
    actorId: actor.id,
    actorEmail: actor.email,
    action: "billing.item.link",
    entityType: "billing_item",
    entityId: r.itemId!,
    field: "catalogItemId",
    newValue: r.catalogItemId,
    meta: { code: r.code, via: "upload" },
  });
}

/// Publish every clean row. Rows are applied one by one, so a failure on one (say, an
/// admin published the same item a moment ago) is reported on that row and the rest go
/// through — the upload is resumable by re-uploading the error file.
export async function applyUpload(csv: string, batchReason: string, actor: Actor): Promise<{ rows: UploadRow[]; fileError: string | null; published: number }> {
  if (!batchReason?.trim()) throw new ItemMasterError("Give a reason for this upload (it's recorded on every version)");
  const { rows, fileError } = await plan(csv);
  if (fileError) return { rows: [], fileError, published: 0 };
  let published = 0;
  for (const r of rows) {
    // Same terms, newly linked to its quote item: link it, publish nothing.
    if (r.action === "unchanged" && r.linkExisting) {
      try {
        await linkToQuoteItem(r, actor);
      } catch (err) {
        r.action = "error";
        r.errors.push(err instanceof Error ? err.message : String(err));
      }
      continue;
    }
    if (r.action !== "create" && r.action !== "update") continue;
    const reason = r.raw.reason?.trim() || batchReason.trim();
    try {
      let versionId: string;
      if (r.action === "create") {
        versionId = (await createItem({ code: r.code, kind: r.kind, fields: r.fields, catalogItemId: r.catalogItemId, actor })).versionId;
      } else {
        if (r.linkExisting) await linkToQuoteItem(r, actor);
        versionId = await openDraft(r.itemId!, actor);
        await updateDraft(versionId, r.fields, actor);
      }
      await publishVersion({ versionId, effectiveFrom: r.effectiveFrom, reason, actor });
      published++;
    } catch (err) {
      r.action = "error";
      r.errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  return { rows: rows.map(publicRow), fileError: null, published };
}
