// Billing entities and EMI partners (§3.4 ENO13, PKG12, PAY08).
//
// An entity is one GSTIN. Branches point at it, and that pointer decides whose money is
// whose: a payment at a branch belongs to the branch's entity, and prepaid money never
// crosses entities without an approved transfer — "CARA Mumbai" and "CARA Karnataka"
// are different scopes even under one brand and one company.
import { prisma } from "@/lib/prisma";
import { writeAudit } from "@/lib/audit";
import { BillingError } from "@/lib/billing/errors";
import type { Actor } from "@/lib/billing/ledger";

/// GST state codes → names (first two digits of a GSTIN).
export const GST_STATES: Record<string, string> = {
  "01": "Jammu and Kashmir", "02": "Himachal Pradesh", "03": "Punjab", "04": "Chandigarh",
  "05": "Uttarakhand", "06": "Haryana", "07": "Delhi", "08": "Rajasthan", "09": "Uttar Pradesh",
  "10": "Bihar", "11": "Sikkim", "12": "Arunachal Pradesh", "13": "Nagaland", "14": "Manipur",
  "15": "Mizoram", "16": "Tripura", "17": "Meghalaya", "18": "Assam", "19": "West Bengal",
  "20": "Jharkhand", "21": "Odisha", "22": "Chhattisgarh", "23": "Madhya Pradesh", "24": "Gujarat",
  "26": "Dadra and Nagar Haveli and Daman and Diu", "27": "Maharashtra", "29": "Karnataka",
  "30": "Goa", "31": "Lakshadweep", "32": "Kerala", "33": "Tamil Nadu", "34": "Puducherry",
  "35": "Andaman and Nicobar Islands", "36": "Telangana", "37": "Andhra Pradesh", "38": "Ladakh",
};

const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/// The GSTIN's 15th character, from the first 14 (the published mod-36 algorithm).
function gstinCheckChar(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const v = CHARS.indexOf(first14[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(v / 36) + (v % 36);
  }
  return CHARS[(36 - (sum % 36)) % 36];
}

/// Why a GSTIN is unacceptable, or null when it is well-formed, checksummed and in a
/// known state. A typo here would print a wrong tax identity on every invoice.
export function gstinProblem(raw: string): string | null {
  const g = raw.trim().toUpperCase();
  if (!GSTIN_RE.test(g)) return "A GSTIN is 15 characters: 2-digit state, 10-character PAN, entity number, Z, check character";
  if (!GST_STATES[g.slice(0, 2)]) return `Unknown GST state code ${g.slice(0, 2)}`;
  if (gstinCheckChar(g.slice(0, 14)) !== g[14]) return "That GSTIN's check character doesn't match — check for a typo";
  return null;
}

export type EntityInput = {
  code: string;
  legalName: string;
  gstin: string;
  /// ≤5 characters; the invoice number series (MH/2627/00001).
  invoicePrefix?: string | null;
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  pincode?: string | null;
};

const CODE_RE = /^[A-Z0-9][A-Z0-9-]{1,11}$/;

function clean(input: EntityInput) {
  const t = (v: string | null | undefined) => (v && v.trim() ? v.trim() : null);
  const code = input.code.trim().toUpperCase();
  const gstin = input.gstin.trim().toUpperCase();
  if (!CODE_RE.test(code)) throw new BillingError("Entity code: 2–12 letters, digits or -, e.g. CHPL-MH (it prefixes invoice numbers)");
  if (!input.legalName.trim()) throw new BillingError("Legal name is required");
  const problem = gstinProblem(gstin);
  if (problem) throw new BillingError(problem);
  const prefix = (input.invoicePrefix ?? "").trim().toUpperCase() || null;
  if (prefix && !/^[A-Z0-9][A-Z0-9-]{0,4}$/.test(prefix)) {
    throw new BillingError("Invoice prefix: 1–5 letters, digits or - (an invoice number may be at most 16 characters)");
  }
  return {
    code,
    legalName: input.legalName.trim(),
    gstin,
    invoicePrefix: prefix,
    stateCode: gstin.slice(0, 2),
    stateName: GST_STATES[gstin.slice(0, 2)],
    addressLine1: t(input.addressLine1),
    addressLine2: t(input.addressLine2),
    city: t(input.city),
    pincode: t(input.pincode),
  };
}

export async function createEntity(input: EntityInput, actor: Actor): Promise<string> {
  const data = clean(input);
  const clash = await prisma.billingEntity.findFirst({
    where: { OR: [{ code: data.code }, { gstin: data.gstin }, ...(data.invoicePrefix ? [{ invoicePrefix: data.invoicePrefix }] : [])] },
    select: { code: true, gstin: true },
  });
  if (clash) throw new BillingError(clash.gstin === data.gstin ? `GSTIN ${data.gstin} is already an entity` : clash.code === data.code ? `Code ${data.code} is taken` : `Invoice prefix ${data.invoicePrefix} is taken`);
  const e = await prisma.billingEntity.create({ data: { ...data, createdById: actor.id ?? null } });
  await writeAudit({ actorId: actor.id, actorEmail: actor.email, action: "billing.entity.create", entityType: "billing_entity", entityId: e.id, newValue: `${data.code} ${data.gstin}` });
  return e.id;
}

/// Edit an entity's name/address. The GSTIN and code can't change once money has been
/// recorded under it — that history is tied to the tax identity it was collected under.
export async function updateEntity(id: string, input: EntityInput, actor: Actor): Promise<void> {
  const data = clean(input);
  const before = await prisma.billingEntity.findUnique({ where: { id } });
  if (!before) throw new BillingError("Entity not found");
  if (before.gstin !== data.gstin || before.code !== data.code) {
    const used = await prisma.paymentSource.count({ where: { entityId: id } });
    if (used > 0) throw new BillingError("Money has been recorded under this GSTIN — its GSTIN and code can't change. Create a new entity instead.");
  }
  if (before.invoicePrefix !== data.invoicePrefix) {
    // A series in use can't be renamed: issued numbers must stay unique and traceable.
    if (await prisma.billingInvoice.count({ where: { entityId: id } })) throw new BillingError("Invoices have been issued in this series — its prefix can't change");
    if (data.invoicePrefix && (await prisma.billingEntity.findFirst({ where: { invoicePrefix: data.invoicePrefix, NOT: { id } } }))) {
      throw new BillingError(`Invoice prefix ${data.invoicePrefix} is taken`);
    }
  }
  await prisma.billingEntity.update({ where: { id }, data });
  await writeAudit({
    actorId: actor.id,
    actorEmail: actor.email,
    action: "billing.entity.update",
    entityType: "billing_entity",
    entityId: id,
    oldValue: `${before.code} ${before.gstin} ${before.legalName}`,
    newValue: `${data.code} ${data.gstin} ${data.legalName}`,
  });
}

export async function setEntityActive(id: string, active: boolean, actor: Actor): Promise<void> {
  await prisma.billingEntity.update({ where: { id }, data: { active } });
  await writeAudit({ actorId: actor.id, actorEmail: actor.email, action: "billing.entity.active", entityType: "billing_entity", entityId: id, newValue: String(active) });
}

/// Point a branch at an entity (or none). Refused once the branch has collected money:
/// moving it would silently re-scope that history to a different GSTIN.
export async function setBranchEntity(branchId: string, entityId: string | null, actor: Actor): Promise<void> {
  const branch = await prisma.branch.findUnique({ where: { id: branchId }, select: { billingEntityId: true, name: true } });
  if (!branch) throw new BillingError("Branch not found");
  if (branch.billingEntityId === entityId) return;
  if (branch.billingEntityId) {
    const used = await prisma.paymentSource.count({ where: { branchId } });
    if (used > 0) throw new BillingError(`${branch.name} has already collected money under its current GSTIN — it can't be moved`);
  }
  if (entityId) {
    const e = await prisma.billingEntity.findUnique({ where: { id: entityId }, select: { active: true } });
    if (!e?.active) throw new BillingError("Choose an active entity");
  }
  await prisma.branch.update({ where: { id: branchId }, data: { billingEntityId: entityId } });
  await writeAudit({
    actorId: actor.id,
    actorEmail: actor.email,
    action: "billing.entity.branch",
    entityType: "branch",
    entityId: branchId,
    oldValue: branch.billingEntityId,
    newValue: entityId,
  });
}

/// The entity a branch collects under, or a refusal naming what to set up.
export async function entityForBranch(branchId: string): Promise<{ id: string; code: string; gstin: string }> {
  const b = await prisma.branch.findUnique({
    where: { id: branchId },
    select: { name: true, active: true, billingEntity: { select: { id: true, code: true, gstin: true, active: true } } },
  });
  if (!b) throw new BillingError("Branch not found");
  if (!b.billingEntity) throw new BillingError(`${b.name} has no billing entity (GSTIN) yet — set it under Billing entities`);
  if (!b.billingEntity.active) throw new BillingError(`${b.name}'s billing entity is inactive`);
  return b.billingEntity;
}

export async function addEmiPartner(name: string, code: string, actor: Actor): Promise<void> {
  const c = code.trim().toUpperCase();
  if (!/^[A-Z0-9]{2,16}$/.test(c)) throw new BillingError("Partner code: 2–16 letters or digits");
  if (!name.trim()) throw new BillingError("Partner name is required");
  if (await prisma.emiPartner.findUnique({ where: { code: c } })) throw new BillingError(`Partner ${c} already exists`);
  const p = await prisma.emiPartner.create({ data: { code: c, name: name.trim() } });
  await writeAudit({ actorId: actor.id, actorEmail: actor.email, action: "billing.emiPartner.create", entityType: "emi_partner", entityId: p.id, newValue: `${c} ${p.name}` });
}

export async function setEmiPartnerActive(id: string, active: boolean, actor: Actor): Promise<void> {
  await prisma.emiPartner.update({ where: { id }, data: { active } });
  await writeAudit({ actorId: actor.id, actorEmail: actor.email, action: "billing.emiPartner.active", entityType: "emi_partner", entityId: id, newValue: String(active) });
}
