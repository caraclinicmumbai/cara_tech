// Importing prepaid money from the previous system (§3.4 PC08, "Launch migration").
//
// Each legacy row is one original payment: who paid, under which entity, on what date,
// how much, and how much of it was already used and refunded. It becomes a confirmed
// payment with its ORIGINAL date (so daily grouping holds), credited at full value, then
// the used and refunded parts are written as ledger movements — so the patient shows the
// TRUE remaining balance, never the original deposit again ("an old ₹20,000 with ₹12,000
// used imports as ₹8,000 available").
//
// Nothing is guessed. A row is QUARANTINED — reported, not imported — when the patient
// can't be identified with certainty (no match, or a phone shared by several patients),
// the entity or branch is unknown, the date is invalid, or used + refunded exceeds the
// amount. Re-running is safe: each legacy id imports once, so restoring a lead or
// re-running the file can't create another credit.
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { writeAudit } from "@/lib/audit";
import { istDateKey } from "@/lib/datetime";
import { dateColumn } from "@/lib/scheduling/time";
import { creditAdvance, type Actor } from "@/lib/billing/ledger";

const D = Prisma.Decimal;

export const LEGACY_COLUMNS = ["legacy_id", "lead_id", "phone", "entity_code", "branch_code", "payment_date", "mode", "amount", "reference", "used_amount", "refunded_amount"] as const;
export type LegacyRow = Partial<Record<(typeof LEGACY_COLUMNS)[number], string>>;

export type RowOutcome = {
  legacyId: string;
  outcome: "imported" | "would_import" | "already_imported" | "quarantined";
  reason?: string;
  leadId?: string;
  amount?: string;
  available?: string;
  /// The row joined a daily record that already existed — worth a human look.
  joinedExisting?: boolean;
};

function money(raw: string | undefined, allowZero = true): Prisma.Decimal | null {
  const s = String(raw ?? "").trim().replace(/,/g, "") || "0";
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const d = new D(s);
  if (!allowZero && !d.greaterThan(0)) return null;
  return d;
}

const last10 = (p: string) => p.replace(/\D/g, "").slice(-10);

async function identify(row: LegacyRow): Promise<{ leadId: string } | { reason: string }> {
  if (row.lead_id?.trim()) {
    const l = await prisma.lead.findUnique({ where: { id: row.lead_id.trim() }, select: { id: true, deletedAt: true } });
    if (!l) return { reason: "lead_id not found" };
    return { leadId: l.id };
  }
  const digits = last10(row.phone ?? "");
  if (digits.length !== 10) return { reason: "no lead_id and no usable phone" };
  const matches = await prisma.lead.findMany({ where: { phone: { endsWith: digits } }, select: { id: true } });
  // A shared phone is not an identity (ENO11): two people on one number are quarantined.
  if (matches.length === 0) return { reason: "no patient with that phone" };
  if (matches.length > 1) return { reason: `${matches.length} patients share that phone — give lead_id` };
  return { leadId: matches[0].id };
}

export async function importLegacyRows(rows: LegacyRow[], opts: { apply: boolean; actor: Actor }) {
  const out: RowOutcome[] = [];
  const entities = await prisma.billingEntity.findMany({ include: { branches: { where: { active: true }, select: { id: true, code: true } } } });
  const today = istDateKey(new Date());
  const seen = new Set<string>();
  let amount = new D(0);
  let used = new D(0);
  let refunded = new D(0);

  for (const row of rows) {
    const legacyId = row.legacy_id?.trim() ?? "";
    const q = (reason: string) => out.push({ legacyId: legacyId || "(blank)", outcome: "quarantined", reason });
    if (!legacyId) { q("legacy_id is required"); continue; }
    if (seen.has(legacyId)) { q("legacy_id appears twice in the file"); continue; }
    seen.add(legacyId);
    const key = `legacy:${legacyId}`;
    if (await prisma.paymentSource.findUnique({ where: { idempotencyKey: key }, select: { id: true } })) {
      out.push({ legacyId, outcome: "already_imported" });
      continue;
    }
    const who = await identify(row);
    if ("reason" in who) { q(who.reason); continue; }
    const ent = entities.find((e) => e.code === row.entity_code?.trim().toUpperCase());
    if (!ent) { q(`unknown entity_code ${row.entity_code ?? ""}`); continue; }
    const branch = row.branch_code?.trim() ? ent.branches.find((b) => b.code === row.branch_code!.trim().toUpperCase()) : ent.branches[0];
    if (!branch) { q("no active branch under that entity (or unknown branch_code)"); continue; }
    const date = row.payment_date?.trim() ?? "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > today) { q("payment_date must be YYYY-MM-DD, not in the future"); continue; }
    const mode = (row.mode ?? "").trim().toLowerCase();
    if (!["cash", "card_pos", "upi", "bank_transfer"].includes(mode)) { q("mode must be cash, card_pos, upi or bank_transfer"); continue; }
    const amt = money(row.amount, false);
    const u = money(row.used_amount);
    const r = money(row.refunded_amount);
    if (!amt || !u || !r) { q("amounts must be rupees with up to 2 decimals"); continue; }
    if (u.plus(r).greaterThan(amt)) { q("used + refunded is more than the amount — fix the source data"); continue; }
    const available = amt.minus(u).minus(r);
    const businessDate = dateColumn(date);
    const joinedExisting = !!(await prisma.prepaidRecord.findUnique({ where: { leadId_entityId_currency_businessDate: { leadId: who.leadId, entityId: ent.id, currency: "INR", businessDate } }, select: { id: true } }));

    if (!opts.apply) {
      out.push({ legacyId, outcome: "would_import", leadId: who.leadId, amount: amt.toFixed(2), available: available.toFixed(2), joinedExisting });
    } else {
      await prisma.$transaction(async (tx) => {
        const src = await tx.paymentSource.create({
          data: {
            idempotencyKey: key,
            leadId: who.leadId,
            entityId: ent.id,
            branchId: branch.id,
            mode,
            purpose: "advance",
            amount: amt,
            payerName: "Imported",
            businessDate,
            postedDate: businessDate,
            reference: row.reference?.trim() || null,
            status: "confirmed",
            basis: "legacy_import",
            evidenceNote: `Imported from the previous system (id ${legacyId})`,
            confirmedAt: new Date(),
            confirmedById: opts.actor.id ?? null,
            recordedById: opts.actor.id ?? null,
            settlementStatus: "not_applicable",
          },
        });
        const { recordId, portionId } = await creditAdvance(tx, src, opts.actor);
        if (u.greaterThan(0)) await tx.ledgerEntry.create({ data: { recordId, portionId, kind: "redeem", amount: u, refType: "legacy_use", refId: legacyId, reason: "Used in the previous system", createdById: opts.actor.id ?? null } });
        if (r.greaterThan(0)) await tx.ledgerEntry.create({ data: { recordId, portionId, kind: "refund", amount: r, refType: "legacy_refund", refId: legacyId, reason: "Refunded in the previous system", createdById: opts.actor.id ?? null } });
      });
      out.push({ legacyId, outcome: "imported", leadId: who.leadId, amount: amt.toFixed(2), available: available.toFixed(2), joinedExisting });
    }
    amount = amount.plus(amt);
    used = used.plus(u);
    refunded = refunded.plus(r);
  }

  const summary = {
    rows: rows.length,
    imported: out.filter((o) => o.outcome === "imported" || o.outcome === "would_import").length,
    alreadyImported: out.filter((o) => o.outcome === "already_imported").length,
    quarantined: out.filter((o) => o.outcome === "quarantined").length,
    joinedExisting: out.filter((o) => o.joinedExisting).length,
    // Opening credits − used − refunded = what patients can now use (PC08 acceptance).
    amount: amount.toFixed(2),
    used: used.toFixed(2),
    refunded: refunded.toFixed(2),
    available: amount.minus(used).minus(refunded).toFixed(2),
  };
  if (opts.apply) {
    await writeAudit({ actorId: opts.actor.id, actorEmail: opts.actor.email, action: "billing.legacy.import", entityType: "import", newValue: `${summary.imported} rows`, meta: summary });
  }
  return { summary, rows: out };
}

/// Minimal CSV reader (quoted fields, embedded commas/newlines).
export function parseLegacyCsv(text: string): LegacyRow[] {
  const rows: string[][] = [];
  let field = "";
  let record: string[] = [];
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") { record.push(field); field = ""; }
    else if (c === "\n") { record.push(field); rows.push(record); record = []; field = ""; }
    else if (c !== "\r") field += c;
  }
  if (field || record.length) { record.push(field); rows.push(record); }
  const [header, ...body] = rows.filter((r) => r.some((c) => c.trim()));
  if (!header) return [];
  const h = header.map((x) => x.replace(/^﻿/, "").trim().toLowerCase());
  return body.map((r) => Object.fromEntries(h.map((k, i) => [k, (r[i] ?? "").trim()])) as LegacyRow);
}
