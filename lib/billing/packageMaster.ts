// The package master (§3.4 PKG01). A package is a list of COMPONENTS — services and
// products from the item master — each with a number of units and an allocated selling
// base per unit. There is no package-level price or tax rate: the bill prices each
// component at its allocation and taxes it at its own item's rate (INV04), so a package
// can never hide a missing item tax setup.
//
// Versions work like items: edit a draft, publish it from now; a published version is
// immutable, and a patient's purchased package keeps the exact version they bought.
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { writeAudit } from "@/lib/audit";
import { BillingError } from "@/lib/billing/errors";
import { resolveItems, type ResolvedItem } from "@/lib/billing/items";
import type { Actor } from "@/lib/billing/ledger";

const D = Prisma.Decimal;

export type ComponentInput = { itemId: string; units: string | number; allocatedUnitBase: string };

export type PackageFields = {
  name: string;
  description?: string | null;
  validityDays?: string | number | null;
  cancellationTerms?: string | null;
  branchIds?: string[];
  components: ComponentInput[];
};

const CODE_RE = /^[A-Z0-9][A-Z0-9._/-]{0,31}$/;

function cleanComponents(list: ComponentInput[]) {
  const seen = new Set<string>();
  return list.map((c, i) => {
    const units = Number(String(c.units).trim());
    if (!Number.isInteger(units) || units < 1) throw new BillingError(`Component ${i + 1}: units must be a whole number, at least 1`);
    const base = String(c.allocatedUnitBase ?? "").trim().replace(/,/g, "");
    if (!/^\d+(\.\d{1,2})?$/.test(base)) throw new BillingError(`Component ${i + 1}: allocated price must be in rupees, up to 2 decimals`);
    if (!c.itemId) throw new BillingError(`Component ${i + 1}: choose an item`);
    if (seen.has(c.itemId)) throw new BillingError("The same item appears twice — use one component with more units");
    seen.add(c.itemId);
    return { itemId: c.itemId, units, allocatedUnitBase: new D(base), sortOrder: i };
  });
}

function cleanFields(f: PackageFields) {
  if (!f.name?.trim()) throw new BillingError("Package name is required");
  const vd = f.validityDays === null || f.validityDays === undefined || String(f.validityDays).trim() === "" ? null : Number(f.validityDays);
  if (vd !== null && (!Number.isInteger(vd) || vd < 1 || vd > 3650)) throw new BillingError("Validity must be a whole number of days (1–3650)");
  return {
    name: f.name.trim(),
    description: f.description?.trim() || null,
    validityDays: vd,
    cancellationTerms: f.cancellationTerms?.trim() || null,
    branchIds: [...new Set(f.branchIds ?? [])],
  };
}

/// Everything that blocks publishing (PKG01 "missing component units, rates, codes or
/// allocated selling value blocks publication"). Empty = publishable.
export async function packageProblems(v: { validityDays: number | null; cancellationTerms: string | null; components: { itemId: string; units: number; allocatedUnitBase: Prisma.Decimal }[] }): Promise<string[]> {
  const out: string[] = [];
  if (!v.validityDays) out.push("Validity (days) is required");
  if (!v.cancellationTerms) out.push("Cancellation terms are required — they're part of what the patient buys");
  if (v.components.length === 0) out.push("Add at least one component");
  const res = await resolveItems(v.components.map((c) => c.itemId), { branchId: null, at: new Date() });
  let total = new D(0);
  for (const c of v.components) {
    const r = res.get(c.itemId);
    if (!r || !r.ok) out.push(r && !r.ok ? r.reason : "A component item no longer exists");
    else if (c.allocatedUnitBase.isZero() && r.line.kind !== "product") {
      // A free service is a promise of treatment with no recognisable value; only an
      // included product (a care kit) may be complimentary.
      out.push(`${r.line.name}: only a product can be included at no charge`);
    }
    total = total.plus(c.allocatedUnitBase.times(c.units));
  }
  if (v.components.length && total.isZero()) out.push("The package's allocated value can't be zero");
  return out;
}

export async function createPackage(input: { code: string; fields: PackageFields; actor: Actor }): Promise<{ packageId: string }> {
  const code = input.code.trim().toUpperCase();
  if (!CODE_RE.test(code)) throw new BillingError("Package code: letters, digits and . _ / - only, up to 32 characters");
  if (await prisma.billingPackage.findUnique({ where: { code } })) throw new BillingError(`Package code ${code} already exists`);
  const data = cleanFields(input.fields);
  const comps = cleanComponents(input.fields.components);
  const pkg = await prisma.billingPackage.create({
    data: {
      code,
      createdById: input.actor.id ?? null,
      versions: { create: { version: 1, status: "draft", effectiveFrom: new Date(), createdById: input.actor.id ?? null, ...data, components: { create: comps } } },
    },
  });
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.package.create", entityType: "billing_package", entityId: pkg.id, newValue: code });
  return { packageId: pkg.id };
}

/// The open draft, or a new one copied from the latest published version.
export async function openPackageDraft(packageId: string, actor: Actor): Promise<string> {
  const draft = await prisma.billingPackageVersion.findFirst({ where: { packageId, status: "draft" }, select: { id: true } });
  if (draft) return draft.id;
  const latest = await prisma.billingPackageVersion.findFirst({ where: { packageId, status: "published" }, orderBy: { version: "desc" }, include: { components: true } });
  if (!latest) throw new BillingError("This package has no version to copy");
  const max = await prisma.billingPackageVersion.aggregate({ where: { packageId }, _max: { version: true } });
  const v = await prisma.billingPackageVersion.create({
    data: {
      packageId,
      version: (max._max.version ?? 0) + 1,
      status: "draft",
      name: latest.name,
      description: latest.description,
      validityDays: latest.validityDays,
      cancellationTerms: latest.cancellationTerms,
      branchIds: latest.branchIds,
      effectiveFrom: new Date(),
      createdById: actor.id ?? null,
      components: { create: latest.components.map((c) => ({ itemId: c.itemId, units: c.units, allocatedUnitBase: c.allocatedUnitBase, sortOrder: c.sortOrder })) },
    },
  });
  return v.id;
}

export async function updatePackageDraft(versionId: string, fields: PackageFields, actor: Actor): Promise<void> {
  const v = await prisma.billingPackageVersion.findUnique({ where: { id: versionId } });
  if (!v) throw new BillingError("Version not found");
  if (v.status !== "draft") throw new BillingError("Only a draft can be edited — open a new version");
  const data = cleanFields(fields);
  const comps = cleanComponents(fields.components);
  await prisma.$transaction([
    prisma.billingPackageComponent.deleteMany({ where: { versionId } }),
    prisma.billingPackageVersion.update({ where: { id: versionId }, data: { ...data, components: { create: comps } } }),
  ]);
  await writeAudit({ actorId: actor.id, actorEmail: actor.email, action: "billing.package.draft", entityType: "billing_package", entityId: v.packageId, meta: { versionId, components: comps.map((c) => ({ itemId: c.itemId, units: c.units, base: c.allocatedUnitBase.toFixed(2) })) } });
}

export async function discardPackageDraft(versionId: string, actor: Actor): Promise<void> {
  const res = await prisma.billingPackageVersion.updateMany({ where: { id: versionId, status: "draft" }, data: { status: "discarded" } });
  if (res.count === 0) throw new BillingError("Only a draft can be discarded");
  const v = await prisma.billingPackageVersion.findUniqueOrThrow({ where: { id: versionId } });
  await writeAudit({ actorId: actor.id, actorEmail: actor.email, action: "billing.package.discard", entityType: "billing_package", entityId: v.packageId, meta: { versionId } });
}

/// Publish a draft from now, closing the version in force. Row-locked like items.
export async function publishPackage(versionId: string, reason: string, actor: Actor): Promise<void> {
  if (!reason?.trim()) throw new BillingError("Say why this version is being published");
  const v = await prisma.billingPackageVersion.findUnique({ where: { id: versionId }, include: { components: true } });
  if (!v) throw new BillingError("Version not found");
  const problems = await packageProblems(v);
  if (problems.length) throw new BillingError(problems.join("; "));
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "BillingPackage" WHERE id = ${v.packageId} FOR UPDATE`;
    const fresh = await tx.billingPackageVersion.findUniqueOrThrow({ where: { id: versionId } });
    if (fresh.status !== "draft") throw new BillingError("This version was already published or discarded");
    await tx.billingPackageVersion.updateMany({
      where: { packageId: v.packageId, status: "published", OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] },
      data: { effectiveTo: now },
    });
    await tx.billingPackageVersion.update({ where: { id: versionId }, data: { status: "published", effectiveFrom: now, effectiveTo: null, reason: reason.trim(), publishedAt: now, publishedById: actor.id ?? null } });
  });
  await writeAudit({ actorId: actor.id, actorEmail: actor.email, action: "billing.package.publish", entityType: "billing_package", entityId: v.packageId, reason: reason.trim(), newValue: `v${v.version}` });
}

/// Stop selling a package. Patients who bought it keep everything they bought.
export async function retirePackage(packageId: string, reason: string, actor: Actor): Promise<void> {
  if (!reason?.trim()) throw new BillingError("Say why the package is no longer sold");
  const now = new Date();
  const res = await prisma.billingPackageVersion.updateMany({ where: { packageId, status: "published", OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] }, data: { effectiveTo: now } });
  if (res.count === 0) throw new BillingError("This package isn't on sale");
  await writeAudit({ actorId: actor.id, actorEmail: actor.email, action: "billing.package.retire", entityType: "billing_package", entityId: packageId, reason: reason.trim() });
}

export type ResolvedPackage = {
  ok: true;
  packageId: string;
  versionId: string;
  code: string;
  name: string;
  components: { item: ResolvedItem; units: number; allocatedUnitBase: string }[];
  total: string; // allocated, pre-tax
};

/// A package as it can be sold at `branchId` right now — every component item must
/// itself be on sale there with complete tax setup, or the package is refused.
export async function resolvePackage(packageId: string, opts: { branchId: string; at: Date }): Promise<ResolvedPackage | { ok: false; reason: string }> {
  const pkg = await prisma.billingPackage.findUnique({
    where: { id: packageId },
    include: {
      versions: {
        where: { status: "published", effectiveFrom: { lte: opts.at }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: opts.at } }] },
        include: { components: { orderBy: { sortOrder: "asc" } } },
        take: 1,
      },
    },
  });
  if (!pkg) return { ok: false, reason: "Package not found" };
  const v = pkg.versions[0];
  if (!v) return { ok: false, reason: `${pkg.code} is not on sale` };
  if (v.branchIds.length && !v.branchIds.includes(opts.branchId)) return { ok: false, reason: `${v.name} is not sold at this branch` };
  const res = await resolveItems(v.components.map((c) => c.itemId), { branchId: opts.branchId, at: opts.at });
  const components: ResolvedPackage["components"] = [];
  let total = new D(0);
  for (const c of v.components) {
    const r = res.get(c.itemId);
    if (!r || !r.ok) return { ok: false, reason: `${v.name}: ${r && !r.ok ? r.reason : "a component is missing"}` };
    components.push({ item: r, units: c.units, allocatedUnitBase: c.allocatedUnitBase.toFixed(2) });
    total = total.plus(c.allocatedUnitBase.times(c.units));
  }
  return { ok: true, packageId: pkg.id, versionId: v.id, code: pkg.code, name: v.name, components, total: total.toFixed(2) };
}

export type PackageRow = { id: string; code: string; name: string; status: "on_sale" | "draft" | "retired"; version: number; total: string | null; components: number; hasDraft: boolean };

export async function listPackages(): Promise<PackageRow[]> {
  const now = new Date();
  const pkgs = await prisma.billingPackage.findMany({
    orderBy: { code: "asc" },
    include: { versions: { where: { status: { in: ["draft", "published"] } }, orderBy: { version: "desc" }, include: { components: true } } },
  });
  return pkgs.map((p) => {
    const inForce = p.versions.find((v) => v.status === "published" && v.effectiveFrom <= now && (!v.effectiveTo || v.effectiveTo > now));
    const draft = p.versions.find((v) => v.status === "draft");
    const shown = inForce ?? draft ?? p.versions[0];
    const total = shown ? shown.components.reduce((s, c) => s.plus(c.allocatedUnitBase.times(c.units)), new D(0)).toFixed(2) : null;
    return {
      id: p.id,
      code: p.code,
      name: shown?.name ?? p.code,
      status: inForce ? "on_sale" : draft && !p.versions.some((v) => v.status === "published") ? "draft" : "retired",
      version: shown?.version ?? 0,
      total,
      components: shown?.components.length ?? 0,
      hasDraft: !!draft,
    };
  });
}

/// Packages on sale at a branch right now, for the bill's picker.
export async function packagesOnSale(branchId: string): Promise<{ id: string; code: string; name: string; total: string; summary: string }[]> {
  const now = new Date();
  const ids = await prisma.billingPackageVersion.findMany({
    where: { status: "published", effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] },
    select: { packageId: true },
  });
  const out = [];
  for (const { packageId } of ids) {
    const r = await resolvePackage(packageId, { branchId, at: now });
    if (r.ok) out.push({ id: r.packageId, code: r.code, name: r.name, total: r.total, summary: r.components.map((c) => `${c.units} × ${c.item.line.name}`).join(", ") });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
