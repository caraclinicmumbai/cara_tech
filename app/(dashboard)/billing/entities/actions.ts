"use server";

// Billing entities (GSTINs), branch → entity, EMI partners (§3.4 ENO13, PAY08).
// `billing.master` on every call.
import { revalidatePath } from "next/cache";
import { requireCapability } from "@/lib/authz";
import { logger } from "@/lib/logger";
import { BillingError } from "@/lib/billing/errors";
import {
  createEntity,
  updateEntity,
  setEntityActive,
  setBranchEntity,
  addEmiPartner,
  setEmiPartnerActive,
  type EntityInput,
} from "@/lib/billing/entities";

type Result = { ok: boolean; error?: string; info?: string };

function fail(err: unknown, context: string): Result {
  if (err instanceof BillingError) return { ok: false, error: err.message };
  logger.error(`${context}: ${String(err)}`);
  return { ok: false, error: "Something went wrong — nothing was changed" };
}

const actorOf = (u: { id?: string; email?: string | null }) => ({ id: u.id ?? null, email: u.email ?? null });

async function run(context: string, fn: (actor: { id: string | null; email: string | null }) => Promise<unknown>, info = "Saved"): Promise<Result> {
  const user = await requireCapability("billing.master");
  try {
    await fn(actorOf(user));
    revalidatePath("/billing/entities");
    return { ok: true, info };
  } catch (err) {
    return fail(err, context);
  }
}

export async function saveEntityAction(id: string | null, input: EntityInput): Promise<Result> {
  return run(`saveEntity ${id ?? "new"}`, (a) => (id ? updateEntity(id, input, a) : createEntity(input, a)));
}

export async function setEntityActiveAction(id: string, active: boolean): Promise<Result> {
  return run(`entityActive ${id}`, (a) => setEntityActive(id, active, a));
}

export async function setBranchEntityAction(branchId: string, entityId: string | null): Promise<Result> {
  return run(`branchEntity ${branchId}`, (a) => setBranchEntity(branchId, entityId, a));
}

export async function addEmiPartnerAction(name: string, code: string): Promise<Result> {
  return run(`addEmiPartner ${code}`, (a) => addEmiPartner(name, code, a), "Partner added");
}

export async function setEmiPartnerActiveAction(id: string, active: boolean): Promise<Result> {
  return run(`emiPartnerActive ${id}`, (a) => setEmiPartnerActive(id, active, a));
}
