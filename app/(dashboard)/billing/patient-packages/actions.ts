"use server";

// Patient package actions (§3.4 PKG05–PKG15). Booking/releasing a session, handing over an
// included product and requesting changes need `billing.package.manage`; recording a
// treatment performed needs `billing.package.signoff` (PKG07 — clinical sign-off is the
// only way a session is used); deciding changes needs `billing.package.approve`, and the
// service refuses anyone deciding their own request.
import { revalidatePath } from "next/cache";
import { requireCapability } from "@/lib/authz";
import { logger } from "@/lib/logger";
import type { Capability } from "@/lib/rbac";
import { BillingError } from "@/lib/billing/errors";
import { reserveUnit, releaseForAppointment, recordDelivery, reverseDelivery, requestChange, decideChange } from "@/lib/billing/packages";

type Result = { ok: boolean; error?: string; info?: string };

const actorOf = (u: { id?: string; email?: string | null }) => ({ id: u.id ?? null, email: u.email ?? null });

async function run(cap: Capability, packageId: string, context: string, fn: (a: ReturnType<typeof actorOf>) => Promise<unknown>, info: string): Promise<Result> {
  const user = await requireCapability(cap);
  try {
    await fn(actorOf(user));
    revalidatePath(`/billing/patient-packages/${packageId}`);
    return { ok: true, info };
  } catch (err) {
    if (err instanceof BillingError) return { ok: false, error: err.message };
    logger.error(`${context}: ${String(err)}`);
    return { ok: false, error: "Something went wrong — nothing was changed" };
  }
}

export async function reserveAction(packageId: string, itemId: string, appointmentId: string) {
  return run("billing.package.manage", packageId, `reserve ${itemId}`, (a) => reserveUnit({ itemId, appointmentId, actor: a }), "Session booked for that appointment");
}

export async function releaseAction(packageId: string, appointmentId: string) {
  return run("billing.package.manage", packageId, `release ${appointmentId}`, (a) => releaseForAppointment(appointmentId, "released by staff", a), "Session released");
}

/// A product handed over (a care kit). The desk does this; it's not clinical treatment.
export async function handOverAction(packageId: string, itemId: string, branchId: string, operationKey: string) {
  return run("billing.package.manage", packageId, `handover ${itemId}`, (a) => recordDelivery({ itemId, branchId, operationKey, attested: true, actor: a }), "Recorded as handed over");
}

/// A treatment performed — signed by the clinician under their own login.
export async function signOffAction(packageId: string, input: { itemId: string; appointmentId: string | null; branchId: string | null; attested: boolean; note: string; operationKey: string }) {
  return run(
    "billing.package.signoff",
    packageId,
    `signoff ${input.itemId}`,
    (a) => recordDelivery({ itemId: input.itemId, appointmentId: input.appointmentId, branchId: input.branchId, attested: input.attested, note: input.note, operationKey: input.operationKey, actor: a }),
    "Signed off — one session used",
  );
}

export async function reverseAction(packageId: string, eventId: string, reason: string) {
  return run("billing.package.signoff", packageId, `reverse ${eventId}`, (a) => reverseDelivery({ eventId, reason: reason.slice(0, 300), actor: a }), "Sign-off reversed");
}

export async function requestChangeAction(packageId: string, kind: "extend" | "stop", reason: string, newValidUntil: string | null) {
  return run("billing.package.manage", packageId, `request ${kind}`, (a) => requestChange({ packageId, kind, reason: reason.slice(0, 500), newValidUntil, actor: a }), kind === "stop" ? "Stop requested — sessions frozen for review" : "Extension requested");
}

export async function decideChangeAction(packageId: string, changeId: string, approve: boolean, note: string) {
  return run("billing.package.approve", packageId, `decide ${changeId}`, (a) => decideChange({ changeId, approve, note: note.slice(0, 500), actor: a }), approve ? "Approved" : "Rejected");
}
