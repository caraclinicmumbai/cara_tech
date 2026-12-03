"use server";

// Reconciliation, cash drawer and period actions (§3.4 PAY13–PAY16, G07). Each re-checks its
// own capability; the services refuse self-review and backward period moves.
import { revalidatePath } from "next/cache";
import { requireCapability } from "@/lib/authz";
import { logger } from "@/lib/logger";
import type { Capability } from "@/lib/rbac";
import { BillingError } from "@/lib/billing/errors";
import { matchSettlement } from "@/lib/billing/reconcile";
import { openShift, addMovement, closeShift, reviewShift } from "@/lib/billing/cash";
import { lockPeriod } from "@/lib/billing/period";
import { recordUnidentifiedDeposit, assignException } from "@/lib/billing/reversals";

type Result = { ok: boolean; error?: string; info?: string };
const actorOf = (u: { id?: string; email?: string | null }) => ({ id: u.id ?? null, email: u.email ?? null });

async function run<T>(cap: Capability, context: string, paths: string[], fn: (a: ReturnType<typeof actorOf>) => Promise<T>, info: string | ((r: T) => string)): Promise<Result> {
  const user = await requireCapability(cap);
  try {
    const r = await fn(actorOf(user));
    for (const p of paths) revalidatePath(p);
    return { ok: true, info: typeof info === "function" ? info(r) : info };
  } catch (err) {
    if (err instanceof BillingError) return { ok: false, error: err.message };
    logger.error(`${context}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    return { ok: false, error: "Something went wrong — nothing was changed" };
  }
}

export async function matchSettlementAction(input: { operationKey: string; entityId: string; sourceIds: string[]; bankDate: string; bankReference: string; net: string; fee: string; note: string }) {
  return run("billing.reconcile", "matchSettlement", ["/billing/reconcile", "/billing/payments"], (a) => matchSettlement({ ...input, actor: a }), (r) =>
    Number(r.unexplained) === 0 ? "Matched — those payments are settled" : `Matched — ₹${Math.abs(Number(r.unexplained)).toFixed(2)} unexplained, sent to Accounts review`,
  );
}

export async function lockPeriodAction(entityId: string, through: string) {
  return run("billing.period", `lockPeriod ${entityId}`, ["/billing/reconcile"], (a) => lockPeriod({ entityId, through, actor: a }), `Books closed through ${through}`);
}

export async function unidentifiedDepositAction(input: { amount: string; bankDate: string; bankReference: string; note: string }) {
  return run("billing.reconcile", "unidentified", ["/billing/exceptions", "/billing/reconcile"], (a) => recordUnidentifiedDeposit({ ...input, actor: a }), "Added to Accounts review — not credited to anyone");
}

export async function assignExceptionAction(id: string) {
  return run("billing.exception.resolve", `assign ${id}`, ["/billing/exceptions"], (a) => assignException({ id, actor: a }), "It's yours");
}

export async function openShiftAction(branchId: string, openingFloat: string) {
  return run("billing.cash", `openShift ${branchId}`, ["/billing/cash"], (a) => openShift({ branchId, openingFloat, actor: a }), "Cash shift opened");
}

export async function cashMovementAction(shiftId: string, kind: string, amount: string, note: string) {
  return run("billing.cash", `movement ${shiftId}`, ["/billing/cash"], (a) => addMovement({ shiftId, kind, amount, note, actor: a }), "Recorded");
}

export async function closeShiftAction(shiftId: string, counted: string, note: string) {
  return run("billing.cash", `closeShift ${shiftId}`, ["/billing/cash"], (a) => closeShift({ shiftId, counted, note, actor: a }), (r) =>
    Number(r.variance) === 0 ? "Closed — the drawer balances" : `Closed — ₹${Math.abs(Number(r.variance)).toFixed(2)} ${Number(r.variance) < 0 ? "short" : "over"}, sent for review`,
  );
}

export async function reviewShiftAction(shiftId: string, note: string) {
  return run("billing.cash.review", `reviewShift ${shiftId}`, ["/billing/cash"], (a) => reviewShift({ shiftId, note, actor: a }), "Reviewed");
}
