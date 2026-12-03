// Accounting period lock (§3.4 G07, PC02, PAY16).
//
// Closing a period means nothing dated in it is rewritten. Real life still produces late
// entries — a transfer Accounts verifies in December that the bank received in November —
// so a late entry KEEPS its original date (prepaid grouping, the patient's history) but is
// POSTED in the current open period (`postedDate`). Closed periods are never reopened here.
import { prisma } from "@/lib/prisma";
import { writeAudit } from "@/lib/audit";
import { istDateKey } from "@/lib/datetime";
import { dateColumn, keyOfDateColumn } from "@/lib/scheduling/time";
import { BillingError } from "@/lib/billing/errors";
import type { Actor } from "@/lib/billing/ledger";

/// The accounting date for something that happened on `businessDate` under this lock.
export function postingDate(businessDate: Date, lockedThrough: Date | null): Date {
  if (lockedThrough && businessDate <= lockedThrough) return dateColumn(istDateKey(new Date()));
  return businessDate;
}

/// Close the books through `through` (inclusive). Forward only.
export async function lockPeriod(input: { entityId: string; through: string; actor: Actor }): Promise<void> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.through ?? "")) throw new BillingError("Choose the last date to close");
  if (input.through >= istDateKey(new Date())) throw new BillingError("Only past days can be closed — today is still open");
  const e = await prisma.billingEntity.findUnique({ where: { id: input.entityId } });
  if (!e) throw new BillingError("Entity not found");
  const through = dateColumn(input.through);
  if (e.periodLockedThrough && through <= e.periodLockedThrough) {
    throw new BillingError(`Already closed through ${keyOfDateColumn(e.periodLockedThrough)} — a closed period is never reopened`);
  }
  await prisma.billingEntity.update({ where: { id: e.id }, data: { periodLockedThrough: through } });
  await writeAudit({
    actorId: input.actor.id,
    actorEmail: input.actor.email,
    action: "billing.period.lock",
    entityType: "billing_entity",
    entityId: e.id,
    oldValue: e.periodLockedThrough ? keyOfDateColumn(e.periodLockedThrough) : null,
    newValue: input.through,
  });
}
