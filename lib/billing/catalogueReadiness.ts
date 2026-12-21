// How far the quote catalogue is from the billing price list.
//
// Quotes still price from `CatalogItem` (371 rows: services and packages); bills and
// invoices price only from the versioned `BillingItem` master. Until every quoted
// treatment has an item on sale, a quote can't become a bill without someone adding the
// item by hand. This module reports the gap and produces the item upload file pre-filled
// with what the catalogue already knows, so the clinic only adds the tax terms.
//
// Read-only: nothing here writes. Linking happens when the filled file is uploaded
// (the `quote_item_id` column in lib/billing/upload.ts).
import { prisma } from "@/lib/prisma";
import { listItems, normaliseCode, type ItemStatus } from "@/lib/billing/items";
import { UPLOAD_COLUMNS } from "@/lib/billing/upload";

export type CatalogueRow = {
  id: string;
  type: string; // service | package
  category: string;
  code: string | null;
  name: string;
  price: number;
  /// The billing item copied from this catalogue row, when there is one.
  item: { id: string; code: string; status: ItemStatus; missing: string[] } | null;
};

export type Readiness = {
  rows: CatalogueRow[];
  services: { total: number; onSale: number; notReady: number; missing: number };
  packages: number;
};

export async function catalogueReadiness(): Promise<Readiness> {
  const [catalogue, items, links] = await Promise.all([
    prisma.catalogItem.findMany({
      where: { active: true },
      orderBy: [{ type: "desc" }, { category: "asc" }, { name: "asc" }],
      select: { id: true, type: true, category: true, code: true, name: true, price: true },
    }),
    listItems(),
    prisma.billingItem.findMany({ where: { catalogItemId: { not: null } }, select: { id: true, catalogItemId: true } }),
  ]);
  const itemById = new Map(items.map((i) => [i.id, i]));
  const itemByCatalogue = new Map(links.map((l) => [l.catalogItemId!, itemById.get(l.id)]));

  const rows: CatalogueRow[] = catalogue.map((c) => {
    const i = itemByCatalogue.get(c.id);
    return { ...c, item: i ? { id: i.id, code: i.code, status: i.status, missing: i.missing } : null };
  });
  const services = rows.filter((r) => r.type === "service");
  const onSale = services.filter((r) => r.item?.status === "on_sale").length;
  const missing = services.filter((r) => !r.item).length;
  return {
    rows,
    services: { total: services.length, onSale, missing, notReady: services.length - onSale - missing },
    packages: rows.length - services.length,
  };
}

/// A free item code for a catalogue row: the catalogue's own code is a category code
/// shared by several items (HIFU, LHR …), so each item gets `<code>-NN`. `taken` is
/// updated so a batch never hands out the same code twice.
export function suggestItemCode(catalogueCode: string | null, taken: Set<string>): string {
  const prefix = normaliseCode((catalogueCode || "SVC").replace(/[^A-Za-z0-9]/g, "")).slice(0, 24) || "SVC";
  let n = 1;
  let code = `${prefix}-${String(n).padStart(2, "0")}`;
  while (taken.has(code)) code = `${prefix}-${String(++n).padStart(2, "0")}`;
  taken.add(code);
  return code;
}

function csvCell(v: string): string {
  const safe = /^[=+\-@]/.test(v) ? `'${v}` : v;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/// The item upload file for every active catalogue SERVICE not yet in the price list,
/// filled with its name, category and price. HSN/SAC and price mode are left blank —
/// the catalogue never recorded them — and so is a 0% rate (it was "NA" in the source
/// list, and a blank must never become zero). Uploaded as-is, every row is rejected
/// until those are filled in, which is the point.
export async function prefilledUploadCsv(): Promise<{ csv: string; rows: number }> {
  const [services, existing] = await Promise.all([
    prisma.catalogItem.findMany({
      where: { type: "service", active: true },
      orderBy: [{ code: "asc" }, { name: "asc" }],
      select: { id: true, code: true, name: true, category: true, price: true, gstRate: true },
    }),
    prisma.billingItem.findMany({ select: { code: true, catalogItemId: true } }),
  ]);
  const linked = new Set(existing.map((i) => i.catalogItemId).filter(Boolean));
  const taken = new Set(existing.map((i) => i.code));
  const lines = services
    .filter((s) => !linked.has(s.id))
    .map((s) => {
      const row: Record<(typeof UPLOAD_COLUMNS)[number], string> = {
        code: suggestItemCode(s.code, taken),
        kind: "service",
        name: s.name,
        category: s.category,
        unit: "session",
        hsn_sac: "",
        gst_rate: s.gstRate > 0 ? String(s.gstRate) : "",
        zero_rate_reference: "",
        price_mode: "",
        price: String(s.price),
        surgery_category: "",
        branches: "",
        stock_tracked: "no",
        completion_source: "",
        effective_from: "",
        reason: "",
        quote_item_id: s.id,
      };
      return UPLOAD_COLUMNS.map((c) => csvCell(row[c])).join(",");
    });
  return { csv: [UPLOAD_COLUMNS.join(","), ...lines].join("\n"), rows: lines.length };
}
