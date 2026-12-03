// The prepaid ledger (§3.4 PAY05, PC03, PC04, G04, G05).
//
// Balances are never stored. Every movement is an append-only LedgerEntry on one funding
// portion, and every balance is derived from them:
//
//   available = credit − reverse − refund − redeem − activeHold
//   activeHold = hold − release − (redeem + refund) made from that hold
//
// Count each rupee once: money held for one operation can't be spent by another, and
// only the operation that placed a hold can redeem it.
//
// Concurrency: every writer locks the affected PrepaidRecord rows (`FOR UPDATE`, in id
// order so two operations can't deadlock) BEFORE reading balances, so two bills racing
// for the last ₹8,000 serialise and the second sees it already reserved (PC04, P07).
// Operation keys make every placement idempotent — a retried request gets the original.
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { writeAudit } from "@/lib/audit";
import { BillingError } from "@/lib/billing/errors";

const D = Prisma.Decimal;
type Dec = Prisma.Decimal;
type Tx = Prisma.TransactionClient;

export type Actor = { id?: string | null; email?: string | null };

export type Balance = {
  credited: Dec;
  reversed: Dec;
  refunded: Dec;
  used: Dec;
  held: Dec;
  available: Dec;
};

const ZERO = (): Balance => ({ credited: new D(0), reversed: new D(0), refunded: new D(0), used: new D(0), held: new D(0), available: new D(0) });

function finish(b: Balance, holdGross: Dec, released: Dec, redeemedFromHold: Dec): Balance {
  b.held = holdGross.minus(released).minus(redeemedFromHold);
  b.available = b.credited.minus(b.reversed).minus(b.refunded).minus(b.used).minus(b.held);
  return b;
}

/// Balances per funding portion. Pass a transaction to read inside a lock.
export async function portionBalances(portionIds: string[], tx: Tx | typeof prisma = prisma): Promise<Map<string, Balance>> {
  const out = new Map<string, Balance>();
  if (portionIds.length === 0) return out;
  const rows = await tx.$queryRaw<{ portionId: string; kind: string; fromHold: boolean; total: Prisma.Decimal }[]>`
    SELECT "portionId", kind, ("holdId" IS NOT NULL) AS "fromHold", SUM(amount) AS total
    FROM "LedgerEntry" WHERE "portionId" IN (${Prisma.join(portionIds)})
    GROUP BY 1, 2, 3`;
  const acc = new Map<string, { b: Balance; hold: Dec; release: Dec; redeemHold: Dec }>();
  for (const id of portionIds) acc.set(id, { b: ZERO(), hold: new D(0), release: new D(0), redeemHold: new D(0) });
  for (const r of rows) {
    const a = acc.get(r.portionId)!;
    const t = new D(r.total);
    if (r.kind === "credit") a.b.credited = a.b.credited.plus(t);
    else if (r.kind === "reverse") a.b.reversed = a.b.reversed.plus(t);
    else if (r.kind === "refund") {
      a.b.refunded = a.b.refunded.plus(t);
      // A refund paid out FROM a reservation closes that reservation, exactly as a
      // redemption does — otherwise the same rupee counts as refunded AND still held.
      if (r.fromHold) a.redeemHold = a.redeemHold.plus(t);
    }
    else if (r.kind === "redeem") {
      a.b.used = a.b.used.plus(t);
      if (r.fromHold) a.redeemHold = a.redeemHold.plus(t);
    } else if (r.kind === "hold") a.hold = a.hold.plus(t);
    else if (r.kind === "release") a.release = a.release.plus(t);
  }
  for (const [id, a] of acc) out.set(id, finish(a.b, a.hold, a.release, a.redeemHold));
  return out;
}

/// Balances per prepaid record (the sum of its advance portions).
export async function recordBalances(recordIds: string[], tx: Tx | typeof prisma = prisma): Promise<Map<string, Balance>> {
  const out = new Map<string, Balance>();
  if (recordIds.length === 0) return out;
  const portions = await tx.fundingPortion.findMany({ where: { recordId: { in: recordIds } }, select: { id: true, recordId: true } });
  const pb = await portionBalances(portions.map((p) => p.id), tx);
  for (const id of recordIds) out.set(id, ZERO());
  for (const p of portions) {
    const b = out.get(p.recordId!)!;
    const x = pb.get(p.id)!;
    b.credited = b.credited.plus(x.credited);
    b.reversed = b.reversed.plus(x.reversed);
    b.refunded = b.refunded.plus(x.refunded);
    b.used = b.used.plus(x.used);
    b.held = b.held.plus(x.held);
    b.available = b.available.plus(x.available);
  }
  return out;
}

/// Lock prepaid records for update, always in id order.
export async function lockRecords(tx: Tx, recordIds: string[]): Promise<void> {
  const ids = [...new Set(recordIds)].sort();
  if (ids.length === 0) return;
  await tx.$queryRaw`SELECT id FROM "PrepaidRecord" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
}

/// The daily record for (patient, IST date, entity, currency) — created if it doesn't
/// exist. Race-safe: `ON CONFLICT DO NOTHING` then read, so two concurrent confirmations
/// for the same patient-day land on the SAME record (PC01).
export async function getOrCreateRecord(
  tx: Tx,
  key: { leadId: string; entityId: string; currency: string; businessDate: Date },
): Promise<string> {
  await tx.prepaidRecord.createMany({ data: [key], skipDuplicates: true });
  const r = await tx.prepaidRecord.findUniqueOrThrow({
    where: { leadId_entityId_currency_businessDate: key },
    select: { id: true },
  });
  return r.id;
}

/// Credit a confirmed advance to its daily record (inside the confirming transaction).
/// Full face value — there is no tax on a prepaid record (INV08, PC07).
export async function creditAdvance(
  tx: Tx,
  source: { id: string; leadId: string; entityId: string; currency: string; businessDate: Date; amount: Dec },
  actor: Actor,
): Promise<{ recordId: string; portionId: string }> {
  const recordId = await getOrCreateRecord(tx, {
    leadId: source.leadId,
    entityId: source.entityId,
    currency: source.currency,
    businessDate: source.businessDate,
  });
  await lockRecords(tx, [recordId]);
  const portion = await tx.fundingPortion.create({ data: { sourceId: source.id, purpose: "advance", amount: source.amount, recordId } });
  await tx.ledgerEntry.create({
    data: { recordId, portionId: portion.id, kind: "credit", amount: source.amount, refType: "payment", refId: source.id, createdById: actor.id ?? null },
  });
  return { recordId, portionId: portion.id };
}

// ── Holds ─────────────────────────────────────────────────────────────

export type HoldSelection = { recordId: string; amount: string | number };

function canonical(sel: HoldSelection[]): string {
  const m = new Map<string, Dec>();
  for (const s of sel) m.set(s.recordId, (m.get(s.recordId) ?? new D(0)).plus(new D(s.amount)));
  return [...m.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}:${v.toFixed(2)}`).join("|");
}

/// Reserve chosen amounts from chosen daily records for ONE operation (PC03, PC04).
/// Only the selected amount is reserved, never the whole record. Within a record the
/// oldest portion is used first (deterministic, so the funding trail is reproducible).
///
/// Idempotent on `operationKey`: the same key with the same selection returns the
/// original hold; the same key with a different selection is refused (G05).
export async function placeHold(input: {
  operationKey: string;
  leadId: string;
  entityId: string;
  currency?: string;
  purpose: "invoice" | "refund" | "dispute" | "check" | "transfer";
  refType?: string | null;
  refId?: string | null;
  selections: HoldSelection[];
  actor: Actor;
}): Promise<{ holdId: string; created: boolean }> {
  const currency = input.currency ?? "INR";
  const sel = input.selections.filter((s) => new D(s.amount).greaterThan(0));
  if (sel.length === 0) throw new BillingError("Choose an amount to use");
  for (const s of sel) {
    if (new D(s.amount).decimalPlaces() > 2) throw new BillingError("Amounts are in rupees and paise (2 decimals)");
  }
  const want = canonical(sel);

  const existing = await prisma.billingHold.findUnique({ where: { operationKey: input.operationKey }, include: { entries: true } });
  if (existing) return replay(existing, want);

  try {
    const holdId = await prisma.$transaction(async (tx) => {
      const recordIds = [...new Set(sel.map((s) => s.recordId))];
      await lockRecords(tx, recordIds);
      const records = await tx.prepaidRecord.findMany({ where: { id: { in: recordIds } } });
      for (const id of recordIds) {
        const r = records.find((x) => x.id === id);
        if (!r) throw new BillingError("A selected prepaid record no longer exists");
        // Different patients never share money; different entities/GSTINs need an approved
        // transfer, not a silent spend (G01, PKG12).
        if (r.leadId !== input.leadId) throw new BillingError("That prepaid money belongs to a different patient");
        if (r.entityId !== input.entityId) throw new BillingError("That prepaid money is held under a different GSTIN — it needs an approved transfer first");
        if (r.currency !== currency) throw new BillingError("That prepaid money is in a different currency");
      }
      const portions = await tx.fundingPortion.findMany({
        where: { recordId: { in: recordIds } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      const bal = await portionBalances(portions.map((p) => p.id), tx);

      const hold = await tx.billingHold.create({
        data: {
          operationKey: input.operationKey,
          leadId: input.leadId,
          purpose: input.purpose,
          refType: input.refType ?? null,
          refId: input.refId ?? null,
          createdById: input.actor.id ?? null,
        },
      });
      const perRecord = new Map<string, Dec>();
      for (const s of sel) perRecord.set(s.recordId, (perRecord.get(s.recordId) ?? new D(0)).plus(new D(s.amount)));
      for (const [recordId, amount] of perRecord) {
        let left = amount;
        const recPortions = portions.filter((p) => p.recordId === recordId);
        const available = recPortions.reduce((a, p) => a.plus(bal.get(p.id)!.available), new D(0));
        if (available.lessThan(amount)) {
          throw new BillingError(
            `Only ₹${available.toFixed(2)} is available on that prepaid record now — someone may have just used or reserved it`,
          );
        }
        for (const p of recPortions) {
          if (left.isZero()) break;
          const take = D.min(left, bal.get(p.id)!.available);
          if (take.lessThanOrEqualTo(0)) continue;
          await tx.ledgerEntry.create({
            data: { recordId, portionId: p.id, kind: "hold", amount: take, holdId: hold.id, refType: input.refType ?? null, refId: input.refId ?? null, createdById: input.actor.id ?? null },
          });
          left = left.minus(take);
        }
      }
      return hold.id;
    });
    await writeAudit({
      actorId: input.actor.id,
      actorEmail: input.actor.email,
      action: "billing.prepaid.hold",
      entityType: "lead",
      entityId: input.leadId,
      newValue: want,
      meta: { holdId, operationKey: input.operationKey, purpose: input.purpose, refType: input.refType, refId: input.refId },
    });
    return { holdId, created: true };
  } catch (err) {
    // The same operation arriving twice at once: the loser of the unique race replays.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const again = await prisma.billingHold.findUnique({ where: { operationKey: input.operationKey }, include: { entries: true } });
      if (again) return replay(again, want);
    }
    throw err;
  }
}

function replay(hold: { id: string; entries: { kind: string; recordId: string; amount: Dec }[] }, want: string): { holdId: string; created: boolean } {
  const placed = canonical(hold.entries.filter((e) => e.kind === "hold").map((e) => ({ recordId: e.recordId, amount: e.amount.toString() })));
  if (placed !== want) throw new BillingError("This operation was already started with different amounts — refresh and start again");
  return { holdId: hold.id, created: false };
}

/// What is still reserved under a hold, per portion.
async function activeHoldByPortion(tx: Tx, holdId: string): Promise<{ recordId: string; portionId: string; amount: Dec }[]> {
  const entries = await tx.ledgerEntry.findMany({ where: { holdId } });
  const m = new Map<string, { recordId: string; amount: Dec }>();
  for (const e of entries) {
    const cur = m.get(e.portionId) ?? { recordId: e.recordId, amount: new D(0) };
    cur.amount = e.kind === "hold" ? cur.amount.plus(e.amount) : cur.amount.minus(e.amount);
    m.set(e.portionId, cur);
  }
  return [...m.entries()].map(([portionId, v]) => ({ portionId, ...v })).filter((x) => x.amount.greaterThan(0));
}

/// Close a hold INSIDE the caller's transaction, so the close and whatever it pays for
/// commit together. Returns the per-portion amounts it closed (empty = already closed the
/// same way — a replay).
export async function closeHoldInTx(
  tx: Tx,
  operationKey: string,
  kind: "release" | "redeem" | "refund",
  extra: { refType?: string | null; refId?: string | null; reason?: string | null },
  actor: Actor,
): Promise<{ recordId: string; portionId: string; amount: Dec }[]> {
  const hold = await tx.billingHold.findUnique({ where: { operationKey } });
  if (!hold) throw new BillingError("No such reservation");
  await tx.$queryRaw`SELECT id FROM "BillingHold" WHERE id = ${hold.id} FOR UPDATE`;
  const fresh = await tx.billingHold.findUniqueOrThrow({ where: { id: hold.id } });
  if (fresh.status !== "active") {
    // Replay of the same close is a no-op; the opposite close is a conflict.
    if ((kind === "release" && fresh.status === "released") || (kind !== "release" && fresh.status === "consumed")) return [];
    throw new BillingError(`That reservation was already ${fresh.status}`);
  }
  const parts = await activeHoldByPortion(tx, hold.id);
  await lockRecords(tx, parts.map((p) => p.recordId));
  for (const p of parts) {
    await tx.ledgerEntry.create({
      data: {
        recordId: p.recordId,
        portionId: p.portionId,
        kind,
        amount: p.amount,
        holdId: hold.id,
        refType: extra.refType ?? hold.refType,
        refId: extra.refId ?? hold.refId,
        reason: extra.reason ?? null,
        createdById: actor.id ?? null,
      },
    });
  }
  await tx.billingHold.update({ where: { id: hold.id }, data: { status: kind === "release" ? "released" : "consumed", closedAt: new Date() } });
  return parts;
}

async function closeHold(
  operationKey: string,
  kind: "release" | "redeem" | "refund",
  extra: { refType?: string | null; refId?: string | null; reason?: string | null },
  actor: Actor,
): Promise<{ changed: boolean }> {
  const hold = await prisma.billingHold.findUnique({ where: { operationKey } });
  if (!hold) throw new BillingError("No such reservation");
  const changed = await prisma.$transaction(async (tx) => (await closeHoldInTx(tx, operationKey, kind, extra, actor)).length > 0);
  if (changed) {
    await writeAudit({
      actorId: actor.id,
      actorEmail: actor.email,
      action: `billing.prepaid.${kind}`,
      entityType: "lead",
      entityId: hold.leadId,
      reason: extra.reason ?? null,
      meta: { holdId: hold.id, operationKey, refType: extra.refType ?? hold.refType, refId: extra.refId ?? hold.refId },
    });
  }
  return { changed };
}

/// Give a reservation back (a proven abort, a refund turned down). Idempotent.
export function releaseHold(operationKey: string, reason: string, actor: Actor) {
  return closeHold(operationKey, "release", { reason }, actor);
}

/// Use a reservation for the operation that placed it — the only way held money is
/// spent. Idempotent. (Invoices redeem inside their own transaction; this is for holds.)
export function redeemHold(operationKey: string, ref: { refType: string; refId: string }, actor: Actor) {
  return closeHold(operationKey, "redeem", ref, actor);
}

/// A refund paid out from a reservation (PAY10/PAY11): the held amount leaves the record
/// as `refund`, once. Idempotent.
export function refundHold(operationKey: string, ref: { refType: string; refId: string }, actor: Actor) {
  return closeHold(operationKey, "refund", ref, actor);
}
