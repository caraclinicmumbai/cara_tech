// Patient packages and the session ledger (§3.4 PKG02–PKG11, PKG14, PKG15, ENO07, ENO14).
//
// A package is GRANTED only inside the transaction that issues its fully paid invoice.
// Its units then move by append-only events, and every balance is derived:
//
//   available = granted − (consumed − reversed) − retired − activeReservations
//
// A reservation is active only while its appointment is live (booked … completed and
// awaiting sign-off). So if the reschedule/cancel hook ever fails, the unit frees itself
// rather than being held twice. Consumption needs a SIGNED clinical event — a status
// change or a stage move is never evidence (PKG07, ENO07) — and the same sign-off twice
// is one use (`sourceKey`). Package money and session counts never touch each other:
// redeeming prepaid money uses no session, and a session uses no money (PKG05).
//
// Every writer locks the PatientPackageItem row first, so two branches racing for the last
// session serialise and the second is told it's gone (PKG06, T17).
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { writeAudit } from "@/lib/audit";
import { logger } from "@/lib/logger";
import { istDateKey } from "@/lib/datetime";
import { dateColumn, keyOfDateColumn } from "@/lib/scheduling/time";
import { BillingError } from "@/lib/billing/errors";
import type { Actor } from "@/lib/billing/ledger";

const D = Prisma.Decimal;
type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

/// Appointment statuses during which a reserved unit stays held. `completed` is included:
/// the visit happened and is waiting for the clinician's sign-off.
const LIVE = ["tentative", "booked", "confirmed", "checked_in", "in_progress", "completed"];

export type UnitBalance = {
  granted: number;
  reserved: number;
  consumed: number;
  retired: number;
  available: number;
  /// Net value recognised so far / still deferred (PKG14).
  delivered: string;
  deferred: string;
  /// Appointments currently holding a unit.
  reservedFor: string[];
};

/// Balances for package items, read from their events.
export async function unitBalances(itemIds: string[], db: Db = prisma): Promise<Map<string, UnitBalance>> {
  const out = new Map<string, UnitBalance>();
  if (itemIds.length === 0) return out;
  const [items, events] = await Promise.all([
    db.patientPackageItem.findMany({ where: { id: { in: itemIds } }, select: { id: true, totalValue: true } }),
    db.packageUnitEvent.findMany({ where: { itemId: { in: itemIds } }, orderBy: { createdAt: "asc" } }),
  ]);
  const apptIds = [...new Set(events.filter((e) => e.appointmentId).map((e) => e.appointmentId!))];
  const appts = apptIds.length ? await db.appointment.findMany({ where: { id: { in: apptIds } }, select: { id: true, status: true } }) : [];
  const live = new Set(appts.filter((a) => LIVE.includes(a.status)).map((a) => a.id));
  for (const it of items) {
    const ev = events.filter((e) => e.itemId === it.id);
    const sum = (k: string) => ev.filter((e) => e.kind === k).reduce((s, e) => s + e.units, 0);
    // A reservation is open from `reserve` until a `release` or a `consume` for the same
    // appointment — and counts only while that appointment is live.
    const open = new Map<string, number>();
    for (const e of ev) {
      if (!e.appointmentId) continue;
      if (e.kind === "reserve") open.set(e.appointmentId, (open.get(e.appointmentId) ?? 0) + e.units);
      if (e.kind === "release" || e.kind === "consume") open.set(e.appointmentId, Math.max(0, (open.get(e.appointmentId) ?? 0) - e.units));
    }
    const reservedFor = [...open.entries()].filter(([a, n]) => n > 0 && live.has(a)).map(([a]) => a);
    const reserved = reservedFor.reduce((s, a) => s + open.get(a)!, 0);
    const granted = sum("grant");
    const consumed = sum("consume") - sum("reverse");
    const retired = sum("retire");
    const delivered = ev.reduce((s, e) => (e.value ? s.plus(e.value) : s), new D(0));
    out.set(it.id, {
      granted,
      reserved,
      consumed,
      retired,
      available: granted - consumed - retired - reserved,
      delivered: delivered.toFixed(2),
      deferred: it.totalValue.minus(delivered).toFixed(2),
      reservedFor,
    });
  }
  return out;
}

async function lockItem(tx: Tx, itemId: string) {
  await tx.$queryRaw`SELECT id FROM "PatientPackageItem" WHERE id = ${itemId} FOR UPDATE`;
  return tx.patientPackageItem.findUniqueOrThrow({ where: { id: itemId }, include: { package: true } });
}

function todayDate(): Date {
  return dateColumn(istDateKey(new Date()));
}

/// Is the package open for normal use on `onDate`? (PKG10 expiry, PKG15 stoppage)
function usable(pkg: { status: string; validUntil: Date | null; name: string }, onDate: Date): void {
  if (pkg.status === "under_correction") throw new BillingError(`${pkg.name}'s invoice is being cancelled and replaced — its sessions are frozen until the replacement is issued`);
  if (pkg.status === "stop_requested") throw new BillingError(`${pkg.name} has a stop request under review — its sessions are frozen`);
  if (pkg.status === "stopped") throw new BillingError(`${pkg.name} was stopped — its unused sessions were retired`);
  if (pkg.validUntil && onDate > pkg.validUntil) {
    throw new BillingError(`${pkg.name} was valid until ${keyOfDateColumn(pkg.validUntil)} — an approved extension is needed`);
  }
}

/// Sessions are used only under the entity (GSTIN) the package was sold under (PKG11,
/// PKG12): another branch of the same entity is fine; a different GSTIN needs an approved
/// transfer — even under the same CARA name.
async function sameEntity(branchId: string, entityId: string): Promise<void> {
  const b = await prisma.branch.findUnique({ where: { id: branchId }, select: { name: true, billingEntityId: true } });
  if (!b) throw new BillingError("Branch not found");
  if (!b.billingEntityId) throw new BillingError(`${b.name} has no billing entity (GSTIN) set up yet — package sessions can't be used there`);
  if (b.billingEntityId !== entityId) {
    throw new BillingError(`Transfer approval required — this package was bought under a different GSTIN from ${b.name}'s`);
  }
}

// ── Granting (called inside the invoice-issue transaction) ────────────

export type GrantLine = {
  packageGroup: string;
  packageVersionId: string;
  itemId: string;
  itemVersionId: string;
  name: string;
  kind: string;
  units: number;
  taxableValue: string;
  lineIndex: number;
};

/// Create the patient's packages for an invoice being issued (PKG03). Inside the issue
/// transaction — so the package exists exactly when the paid invoice does.
export async function grantPackagesInTx(
  tx: Tx,
  input: {
    invoiceId: string;
    leadId: string;
    entityId: string;
    branchId: string;
    issuedAt: Date;
    lines: GrantLine[];
    actorId: string | null;
    /// A replacement invoice (INV11): the cancelled invoice whose packages it takes over.
    carryFromInvoiceId?: string | null;
  },
): Promise<void> {
  const groups = new Map<string, GrantLine[]>();
  for (const l of input.lines) groups.set(l.packageGroup, [...(groups.get(l.packageGroup) ?? []), l]);

  // C06 / PKG13: a corrected invoice carries the patient's packages — never re-grants them.
  // A package on BOTH invoices keeps its sessions (delivered ones stay delivered) and moves
  // to the replacement; its units are adjusted only by the difference. A package dropped
  // from the replacement has its unused sessions retired. Only genuinely new packages are
  // granted fresh.
  const originals = input.carryFromInvoiceId
    ? await tx.patientPackage.findMany({ where: { invoiceId: input.carryFromInvoiceId }, include: { items: true } })
    : [];
  const originalPkgId = new Map<string, string>(); // patient package id → BillingPackage id
  for (const o of originals) {
    const v = await tx.billingPackageVersion.findUnique({ where: { id: o.packageVersionId }, select: { packageId: true } });
    if (v) originalPkgId.set(o.id, v.packageId);
  }
  const claimed = new Set<string>();
  for (const [group, lines] of [...groups]) {
    const v = await tx.billingPackageVersion.findUniqueOrThrow({ where: { id: lines[0].packageVersionId }, select: { packageId: true } });
    const orig = originals.find((o) => !claimed.has(o.id) && originalPkgId.get(o.id) === v.packageId);
    if (!orig) continue;
    claimed.add(orig.id);
    groups.delete(group);
    for (const l of lines) {
      const it = orig.items.find((i) => i.itemId === l.itemId);
      if (!it) throw new BillingError(`${l.name} wasn't in the original package — sell it as a separate item`);
      await lockItem(tx, it.id);
      const b = (await unitBalances([it.id], tx)).get(it.id)!;
      const diff = l.units - b.granted + b.retired;
      if (diff > 0) {
        await tx.packageUnitEvent.create({ data: { itemId: it.id, kind: "grant", units: diff, sourceKey: `grant:${input.invoiceId}:${l.lineIndex}`, reason: "corrected invoice", createdById: input.actorId } });
      } else if (diff < 0) {
        if (b.available < -diff) throw new BillingError(`${l.name}: the corrected package has fewer sessions than were already used or booked`);
        await tx.packageUnitEvent.create({ data: { itemId: it.id, kind: "retire", units: -diff, sourceKey: `retire:${input.invoiceId}:${l.lineIndex}`, reason: "corrected invoice", createdById: input.actorId } });
      }
      // Delivered value already recognised stays; what remains is measured against the
      // corrected net value (PKG14).
      await tx.patientPackageItem.update({ where: { id: it.id }, data: { totalValue: new D(l.taxableValue), unitsGranted: l.units } });
    }
    await tx.patientPackage.update({ where: { id: orig.id }, data: { invoiceId: input.invoiceId, packageGroup: group, status: "active" } });
  }
  for (const o of originals.filter((x) => !claimed.has(x.id))) {
    for (const it of o.items) {
      await lockItem(tx, it.id);
      const b = (await unitBalances([it.id], tx)).get(it.id)!;
      for (const a of b.reservedFor) await tx.packageUnitEvent.create({ data: { itemId: it.id, kind: "release", units: 1, appointmentId: a, reason: "invoice cancelled", createdById: input.actorId } });
      const left = b.available + b.reserved;
      if (left > 0) await tx.packageUnitEvent.create({ data: { itemId: it.id, kind: "retire", units: left, sourceKey: `retire:${input.invoiceId}:${it.id}`, reason: "invoice cancelled; package not on the replacement", createdById: input.actorId } });
    }
    await tx.patientPackage.update({ where: { id: o.id }, data: { status: "stopped" } });
  }

  for (const [group, lines] of groups) {
    const v = await tx.billingPackageVersion.findUniqueOrThrow({ where: { id: lines[0].packageVersionId } });
    const validFrom = dateColumn(istDateKey(input.issuedAt));
    const validUntil = v.validityDays ? new Date(validFrom.getTime() + v.validityDays * 86_400_000) : null;
    const units = await tx.billingItemVersion.findMany({ where: { id: { in: lines.map((l) => l.itemVersionId) } }, select: { id: true, unit: true } });
    await tx.patientPackage.create({
      data: {
        leadId: input.leadId,
        invoiceId: input.invoiceId,
        packageGroup: group,
        packageVersionId: v.id,
        name: v.name,
        entityId: input.entityId,
        sellingBranchId: input.branchId,
        validFrom,
        validUntil,
        originalValidUntil: validUntil,
        cancellationTerms: v.cancellationTerms,
        items: {
          create: lines.map((l) => ({
            itemId: l.itemId,
            itemVersionId: l.itemVersionId,
            name: l.name,
            kind: l.kind,
            unit: units.find((u) => u.id === l.itemVersionId)?.unit ?? "unit",
            unitsGranted: l.units,
            totalValue: new D(l.taxableValue),
            events: { create: [{ kind: "grant", units: l.units, sourceKey: `grant:${input.invoiceId}:${l.lineIndex}`, createdById: input.actorId }] },
          })),
        },
      },
    });
  }
}

// ── Reservations (PKG06) ──────────────────────────────────────────────

/// Hold one unit for an appointment. Two appointments racing for the last unit: one wins.
export async function reserveUnit(input: { itemId: string; appointmentId: string; actor: Actor }): Promise<{ created: boolean }> {
  const appt = await prisma.appointment.findUnique({ where: { id: input.appointmentId }, select: { id: true, leadId: true, branchId: true, status: true, startAt: true } });
  if (!appt) throw new BillingError("Appointment not found");
  if (!LIVE.includes(appt.status) || appt.status === "completed") throw new BillingError(`A ${appt.status.replace("_", " ")} appointment can't hold a session`);
  const created = await prisma.$transaction(async (tx) => {
    const it = await lockItem(tx, input.itemId);
    if (it.package.leadId !== appt.leadId) throw new BillingError("That appointment is for a different patient");
    usable(it.package, dateColumn(istDateKey(appt.startAt)));
    await sameEntity(appt.branchId, it.package.entityId);
    const b = (await unitBalances([it.id], tx)).get(it.id)!;
    if (b.reservedFor.includes(appt.id)) return false; // already held — a replay
    if (b.available < 1) throw new BillingError(`No ${it.name} sessions left to book — they're all used or already booked`);
    await tx.packageUnitEvent.create({ data: { itemId: it.id, kind: "reserve", units: 1, appointmentId: appt.id, branchId: appt.branchId, createdById: input.actor.id ?? null } });
    return true;
  });
  if (created) {
    await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.package.reserve", entityType: "lead", entityId: appt.leadId, meta: { itemId: input.itemId, appointmentId: appt.id } });
  }
  return { created };
}

/// Give back every unit an appointment holds (cancelled, no-show, or done by hand).
export async function releaseForAppointment(appointmentId: string, reason: string, actor: Actor): Promise<number> {
  const evs = await prisma.packageUnitEvent.findMany({ where: { appointmentId, kind: "reserve" }, select: { itemId: true } });
  let n = 0;
  for (const itemId of [...new Set(evs.map((e) => e.itemId))]) {
    n += await prisma.$transaction(async (tx) => {
      await lockItem(tx, itemId);
      const all = await tx.packageUnitEvent.findMany({ where: { itemId, appointmentId } });
      const open = all.reduce((s, e) => s + (e.kind === "reserve" ? e.units : e.kind === "release" || e.kind === "consume" ? -e.units : 0), 0);
      if (open <= 0) return 0;
      await tx.packageUnitEvent.create({ data: { itemId, kind: "release", units: open, appointmentId, reason, createdById: actor.id ?? null } });
      return open;
    });
  }
  return n;
}

/// A rescheduled appointment takes its reservations with it (PKG06): Monday → Thursday
/// is still ONE session booked. If the new slot can't hold it (another GSTIN, expired
/// package), the unit is released instead — never held twice.
export async function moveReservations(oldAppointmentId: string, newAppointmentId: string, actor: Actor): Promise<void> {
  const evs = await prisma.packageUnitEvent.findMany({ where: { appointmentId: oldAppointmentId, kind: "reserve" }, select: { itemId: true } });
  for (const itemId of [...new Set(evs.map((e) => e.itemId))]) {
    const released = await prisma.$transaction(async (tx) => {
      await lockItem(tx, itemId);
      const all = await tx.packageUnitEvent.findMany({ where: { itemId, appointmentId: oldAppointmentId } });
      const open = all.reduce((s, e) => s + (e.kind === "reserve" ? e.units : e.kind === "release" || e.kind === "consume" ? -e.units : 0), 0);
      if (open <= 0) return false;
      await tx.packageUnitEvent.create({ data: { itemId, kind: "release", units: open, appointmentId: oldAppointmentId, reason: "rescheduled", createdById: actor.id ?? null } });
      return true;
    });
    if (!released) continue;
    try {
      await reserveUnit({ itemId, appointmentId: newAppointmentId, actor });
    } catch (err) {
      logger.warn(`Reservation for package item ${itemId} not carried to appointment ${newAppointmentId}: ${String(err)}`);
    }
  }
}

// ── Delivery (PKG07, PKG14) ───────────────────────────────────────────

/// Record a unit delivered — a signed clinical sign-off for a service, or a product handed
/// over. `sourceKey` makes it idempotent: the same appointment signed twice is one use
/// (T18). The value recognised is cumulative and rounded per unit, so all units together
/// recognise exactly the package's allocated value (PKG14).
export async function recordDelivery(input: {
  itemId: string;
  appointmentId?: string | null;
  branchId?: string | null;
  units?: number;
  attested: boolean;
  /// Required when there's no appointment: one per submitted form.
  operationKey?: string | null;
  note?: string | null;
  actor: Actor;
}): Promise<{ eventId: string; created: boolean }> {
  if (!input.attested) throw new BillingError("Confirm you performed (or handed over) this, under your own name");
  if (!input.actor.id) throw new BillingError("A sign-off needs a signed-in person");
  const units = input.units ?? 1;
  if (!Number.isInteger(units) || units < 1) throw new BillingError("Units must be a whole number");
  const sourceKey = input.appointmentId ? `consume:${input.appointmentId}:${input.itemId}` : input.operationKey ? `consume:op:${input.operationKey}` : null;
  if (!sourceKey) throw new BillingError("Link the sign-off to an appointment, or retry from the form");
  const prior = await prisma.packageUnitEvent.findUnique({ where: { sourceKey } });
  if (prior) return { eventId: prior.id, created: false };

  const appt = input.appointmentId
    ? await prisma.appointment.findUnique({ where: { id: input.appointmentId }, select: { id: true, leadId: true, branchId: true, status: true, encounter: { select: { id: true } } } })
    : null;
  if (input.appointmentId && !appt) throw new BillingError("Appointment not found");
  if (appt && ["cancelled", "no_show", "rescheduled"].includes(appt.status)) {
    throw new BillingError(`The appointment was ${appt.status.replace("_", " ")} — a missed visit doesn't use a session`);
  }
  const branchId = appt?.branchId ?? input.branchId;
  if (!branchId) throw new BillingError("Say which branch the treatment was given at");

  try {
    const ev = await prisma.$transaction(async (tx) => {
      const it = await lockItem(tx, input.itemId);
      if (appt && it.package.leadId !== appt.leadId) throw new BillingError("That appointment is for a different patient");
      usable(it.package, todayDate());
      await sameEntity(branchId, it.package.entityId);
      const all = await tx.packageUnitEvent.findMany({ where: { itemId: it.id } });
      const b = (await unitBalances([it.id], tx)).get(it.id)!;
      const heldHere = appt ? all.filter((e) => e.appointmentId === appt.id).reduce((s, e) => s + (e.kind === "reserve" ? e.units : e.kind === "release" || e.kind === "consume" ? -e.units : 0), 0) : 0;
      // A unit reserved for THIS appointment is used from the reservation; anything more
      // must still be available.
      const fromReservation = Math.min(Math.max(heldHere, 0), units);
      if (b.available < units - fromReservation) throw new BillingError(`Only ${b.available} ${it.name} session(s) left`);
      const consumedAfter = b.consumed + units;
      const target = it.totalValue.times(consumedAfter).div(it.unitsGranted).toDecimalPlaces(2, D.ROUND_HALF_UP);
      const value = target.minus(b.delivered);
      return tx.packageUnitEvent.create({
        data: {
          itemId: it.id,
          kind: "consume",
          units,
          appointmentId: appt?.id ?? null,
          encounterId: appt?.encounter?.id ?? null,
          branchId,
          value,
          signedById: input.actor.id,
          reason: input.note?.trim() || null,
          sourceKey,
          createdById: input.actor.id,
        },
      });
    });
    const pkg = await prisma.patientPackageItem.findUniqueOrThrow({ where: { id: input.itemId }, select: { package: { select: { leadId: true } }, name: true } });
    await writeAudit({
      actorId: input.actor.id,
      actorEmail: input.actor.email,
      action: "billing.package.consume",
      entityType: "lead",
      entityId: pkg.package.leadId,
      newValue: `${units} × ${pkg.name}`,
      meta: { itemId: input.itemId, eventId: ev.id, appointmentId: appt?.id ?? null, value: ev.value?.toFixed(2), branchId },
    });
    return { eventId: ev.id, created: true };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const again = await prisma.packageUnitEvent.findUnique({ where: { sourceKey } });
      if (again) return { eventId: again.id, created: false };
    }
    throw err;
  }
}

/// A signed correction: this delivery didn't happen (PKG07). Restores the unit and takes
/// back exactly the value it recognised. Once per delivery.
export async function reverseDelivery(input: { eventId: string; reason: string; actor: Actor }): Promise<void> {
  if (!input.reason?.trim()) throw new BillingError("Say why the sign-off is being reversed");
  if (!input.actor.id) throw new BillingError("A correction needs a signed-in person");
  const ev = await prisma.packageUnitEvent.findUnique({ where: { id: input.eventId } });
  if (!ev || ev.kind !== "consume") throw new BillingError("Only a delivery can be reversed");
  try {
    await prisma.$transaction(async (tx) => {
      await lockItem(tx, ev.itemId);
      await tx.packageUnitEvent.create({
        data: { itemId: ev.itemId, kind: "reverse", units: ev.units, appointmentId: null, branchId: ev.branchId, value: ev.value ? ev.value.negated() : null, signedById: input.actor.id, reversesId: ev.id, reason: input.reason.trim(), createdById: input.actor.id },
      });
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new BillingError("That sign-off was already reversed");
    throw err;
  }
  const it = await prisma.patientPackageItem.findUniqueOrThrow({ where: { id: ev.itemId }, select: { package: { select: { leadId: true } } } });
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: "billing.package.reverse", entityType: "lead", entityId: it.package.leadId, reason: input.reason.trim(), meta: { eventId: ev.id } });
}

// ── Extensions and stoppage (PKG10, PKG15) ────────────────────────────

export async function requestChange(input: { packageId: string; kind: "extend" | "stop"; newValidUntil?: string | null; reason: string; actor: Actor }): Promise<void> {
  if (!input.reason?.trim()) throw new BillingError("A reason is required");
  const pkg = await prisma.patientPackage.findUnique({ where: { id: input.packageId } });
  if (!pkg) throw new BillingError("Package not found");
  if (pkg.status === "stopped") throw new BillingError("This package was already stopped");
  if (await prisma.patientPackageChange.findFirst({ where: { packageId: pkg.id, kind: input.kind, status: "requested" } })) {
    throw new BillingError("A request of this kind is already waiting for a decision");
  }
  let newValidUntil: Date | null = null;
  if (input.kind === "extend") {
    if (!input.newValidUntil || !/^\d{4}-\d{2}-\d{2}$/.test(input.newValidUntil)) throw new BillingError("Choose the new end date");
    newValidUntil = dateColumn(input.newValidUntil);
    if (pkg.validUntil && newValidUntil <= pkg.validUntil) throw new BillingError("The new end date must be later than the current one");
  }
  await prisma.$transaction(async (tx) => {
    await tx.patientPackageChange.create({ data: { packageId: pkg.id, kind: input.kind, newValidUntil, reason: input.reason.trim(), requestedById: input.actor.id ?? null } });
    // A stop request freezes the unused sessions at once (PKG15) — nothing new is booked
    // or used while it's reviewed.
    if (input.kind === "stop") await tx.patientPackage.update({ where: { id: pkg.id }, data: { status: "stop_requested" } });
  });
  await writeAudit({ actorId: input.actor.id, actorEmail: input.actor.email, action: `billing.package.${input.kind}.request`, entityType: "lead", entityId: pkg.leadId, reason: input.reason.trim(), meta: { packageId: pkg.id, newValidUntil: input.newValidUntil ?? null } });
}

/// Decide a request — never by the person who asked. Approving a stop releases the
/// package's reservations and retires every unused unit ONCE: completed sessions and the
/// invoice stay exactly as they were; no refund, credit or prepaid money is created
/// (PKG15). Approving an extension moves the end date and keeps the original (PKG10).
export async function decideChange(input: { changeId: string; approve: boolean; note: string; actor: Actor }): Promise<void> {
  if (!input.note?.trim()) throw new BillingError("Record the reason for the decision");
  const ch = await prisma.patientPackageChange.findUnique({ where: { id: input.changeId }, include: { package: { include: { items: true } } } });
  if (!ch) throw new BillingError("Request not found");
  if (ch.status !== "requested") throw new BillingError(`This request was already ${ch.status}`);
  if (input.actor.id && input.actor.id === ch.requestedById) throw new BillingError("You raised this request — someone else must decide it");
  const pkg = ch.package;
  if (ch.kind === "stop" && input.approve) {
    for (const it of pkg.items) {
      const b = (await unitBalances([it.id])).get(it.id)!;
      for (const a of b.reservedFor) await releaseForAppointment(a, "package stopped", input.actor);
    }
  }
  await prisma.$transaction(async (tx) => {
    const claimed = await tx.patientPackageChange.updateMany({
      where: { id: ch.id, status: "requested" },
      data: { status: input.approve ? "approved" : "rejected", decidedById: input.actor.id ?? null, decidedAt: new Date(), decisionNote: input.note.trim() },
    });
    if (claimed.count === 0) throw new BillingError("Someone else just decided this request");
    if (ch.kind === "extend" && input.approve) {
      await tx.patientPackage.update({ where: { id: pkg.id }, data: { validUntil: ch.newValidUntil, originalValidUntil: pkg.originalValidUntil ?? pkg.validUntil } });
    }
    if (ch.kind === "stop") {
      if (!input.approve) {
        await tx.patientPackage.update({ where: { id: pkg.id }, data: { status: "active" } });
        return;
      }
      for (const it of pkg.items) {
        await lockItem(tx, it.id);
        const b = (await unitBalances([it.id], tx)).get(it.id)!;
        if (b.available > 0) {
          await tx.packageUnitEvent.create({ data: { itemId: it.id, kind: "retire", units: b.available, reason: ch.reason, sourceKey: `retire:${ch.id}:${it.id}`, createdById: input.actor.id ?? null } });
        }
      }
      await tx.patientPackage.update({ where: { id: pkg.id }, data: { status: "stopped" } });
    }
  });
  await writeAudit({
    actorId: input.actor.id,
    actorEmail: input.actor.email,
    action: `billing.package.${ch.kind}.${input.approve ? "approve" : "reject"}`,
    entityType: "lead",
    entityId: pkg.leadId,
    reason: input.note.trim(),
    meta: { packageId: pkg.id, changeId: ch.id },
  });
}

// ── Read models ───────────────────────────────────────────────────────

export type PackageView = Awaited<ReturnType<typeof packageView>>;

export async function packageView(id: string) {
  const p = await prisma.patientPackage.findUnique({
    where: { id },
    include: {
      lead: { select: { id: true, name: true, phone: true } },
      items: { include: { events: { orderBy: { createdAt: "asc" } } } },
      changes: { orderBy: { requestedAt: "desc" } },
    },
  });
  if (!p) return null;
  const bal = await unitBalances(p.items.map((i) => i.id));
  const invoice = await prisma.billingInvoice.findUnique({ where: { id: p.invoiceId }, select: { id: true, number: true } });
  const userIds = [...new Set([...p.items.flatMap((i) => i.events.map((e) => e.signedById ?? e.createdById)), ...p.changes.flatMap((c) => [c.requestedById, c.decidedById])].filter((x): x is string => !!x))];
  const users = await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true } });
  const who = (id: string | null) => (id ? (users.find((u) => u.id === id)?.name ?? users.find((u) => u.id === id)?.email ?? "staff") : "system");
  const apptIds = [...new Set(p.items.flatMap((i) => i.events.map((e) => e.appointmentId)).filter((x): x is string => !!x))];
  const appts = apptIds.length ? await prisma.appointment.findMany({ where: { id: { in: apptIds } }, select: { id: true, startAt: true, status: true, branch: { select: { name: true } } } }) : [];
  // Only visits the package can actually serve: at a branch under the package's own GSTIN
  // (PKG11/PKG12), and either still to come (to book) or attended in the last two weeks
  // (to sign off). Old bookings nobody closed would only invite mistakes.
  const since = new Date(Date.now() - 14 * 86_400_000);
  const upcoming = await prisma.appointment.findMany({
    where: {
      leadId: p.leadId,
      branch: { billingEntityId: p.entityId },
      OR: [
        { status: { in: ["tentative", "booked", "confirmed"] }, startAt: { gte: new Date(Date.now() - 12 * 3_600_000) } },
        { status: { in: ["checked_in", "in_progress", "completed"] }, startAt: { gte: since } },
      ],
    },
    orderBy: { startAt: "asc" },
    select: { id: true, startAt: true, status: true, branch: { select: { name: true } }, type: { select: { name: true } } },
  });
  const today = todayDate();
  const expired = !!p.validUntil && today > p.validUntil;
  return {
    id: p.id,
    name: p.name,
    status: p.status,
    expired,
    lead: p.lead,
    invoice,
    validFrom: keyOfDateColumn(p.validFrom),
    validUntil: p.validUntil ? keyOfDateColumn(p.validUntil) : null,
    originalValidUntil: p.originalValidUntil ? keyOfDateColumn(p.originalValidUntil) : null,
    cancellationTerms: p.cancellationTerms,
    items: p.items.map((i) => ({
      id: i.id,
      name: i.name,
      kind: i.kind,
      unit: i.unit,
      totalValue: i.totalValue.toFixed(2),
      balance: bal.get(i.id)!,
      events: i.events.map((e) => {
        const a = appts.find((x) => x.id === e.appointmentId);
        return {
          id: e.id,
          kind: e.kind,
          units: e.units,
          value: e.value?.toFixed(2) ?? null,
          at: e.createdAt.toISOString(),
          by: who(e.signedById ?? e.createdById),
          reason: e.reason,
          appointment: a ? { id: a.id, startAt: a.startAt.toISOString(), status: a.status, branch: a.branch.name } : null,
          reversed: i.events.some((x) => x.reversesId === e.id),
        };
      }),
    })),
    changes: p.changes.map((c) => ({
      id: c.id,
      kind: c.kind,
      status: c.status,
      newValidUntil: c.newValidUntil ? keyOfDateColumn(c.newValidUntil) : null,
      reason: c.reason,
      requestedBy: who(c.requestedById),
      requestedById: c.requestedById,
      requestedAt: c.requestedAt.toISOString(),
      decidedBy: c.decidedById ? who(c.decidedById) : null,
      decisionNote: c.decisionNote,
    })),
    appointments: upcoming.map((a) => ({ id: a.id, startAt: a.startAt.toISOString(), status: a.status, branch: a.branch.name, type: a.type.name })),
  };
}

export type PackageSummary = { id: string; name: string; status: string; validUntil: string | null; expired: boolean; items: { name: string; available: number; reserved: number; consumed: number; granted: number }[] };

export async function packagesForLead(leadId: string, db: Db = prisma): Promise<PackageSummary[]> {
  const pkgs = await db.patientPackage.findMany({ where: { leadId }, orderBy: { createdAt: "desc" }, include: { items: true } });
  const bal = await unitBalances(pkgs.flatMap((p) => p.items.map((i) => i.id)), db);
  const today = todayDate();
  return pkgs.map((p) => ({
    id: p.id,
    name: p.name,
    status: p.status,
    validUntil: p.validUntil ? keyOfDateColumn(p.validUntil) : null,
    expired: !!p.validUntil && today > p.validUntil,
    items: p.items.map((i) => {
      const b = bal.get(i.id)!;
      return { name: i.name, available: b.available, reserved: b.reserved, consumed: b.consumed, granted: b.granted };
    }),
  }));
}

/// Which of these items the patient already has paid, unused units of under this entity —
/// so the desk sees "already in their package" before charging again (BIL04, PKG09).
export async function coverageFor(leadId: string, entityId: string, itemIds: string[]): Promise<Map<string, { packageName: string; available: number }[]>> {
  const out = new Map<string, { packageName: string; available: number }[]>();
  if (itemIds.length === 0) return out;
  const items = await prisma.patientPackageItem.findMany({
    where: { itemId: { in: itemIds }, package: { leadId, entityId, status: "active" } },
    include: { package: { select: { name: true, validUntil: true } } },
  });
  const bal = await unitBalances(items.map((i) => i.id));
  const today = todayDate();
  for (const i of items) {
    if (i.package.validUntil && today > i.package.validUntil) continue;
    const b = bal.get(i.id)!;
    if (b.available > 0) out.set(i.itemId, [...(out.get(i.itemId) ?? []), { packageName: i.package.name, available: b.available }]);
  }
  return out;
}

