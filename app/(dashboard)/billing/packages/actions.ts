"use server";

// Package master actions (§3.4 PKG01). `billing.master` on every call.
import { revalidatePath } from "next/cache";
import { requireCapability } from "@/lib/authz";
import { logger } from "@/lib/logger";
import { BillingError } from "@/lib/billing/errors";
import {
  createPackage,
  openPackageDraft,
  updatePackageDraft,
  discardPackageDraft,
  publishPackage,
  retirePackage,
  type PackageFields,
} from "@/lib/billing/packageMaster";

type Result = { ok: boolean; error?: string; info?: string };

function fail(err: unknown, context: string): Result {
  if (err instanceof BillingError) return { ok: false, error: err.message };
  logger.error(`${context}: ${String(err)}`);
  return { ok: false, error: "Something went wrong — nothing was changed" };
}
const actorOf = (u: { id?: string; email?: string | null }) => ({ id: u.id ?? null, email: u.email ?? null });

async function run(packageId: string | null, context: string, fn: (a: ReturnType<typeof actorOf>) => Promise<unknown>, info?: string): Promise<Result> {
  const user = await requireCapability("billing.master");
  try {
    await fn(actorOf(user));
    revalidatePath("/billing/packages");
    if (packageId) revalidatePath(`/billing/packages/${packageId}`);
    return { ok: true, info };
  } catch (err) {
    return fail(err, context);
  }
}

export async function createPackageAction(code: string, fields: PackageFields): Promise<Result & { packageId?: string }> {
  const user = await requireCapability("billing.master");
  try {
    const r = await createPackage({ code, fields, actor: actorOf(user) });
    revalidatePath("/billing/packages");
    return { ok: true, packageId: r.packageId };
  } catch (err) {
    return fail(err, "createPackage");
  }
}

export async function savePackageDraftAction(packageId: string, versionId: string, fields: PackageFields) {
  return run(packageId, `savePackage ${versionId}`, (a) => updatePackageDraft(versionId, fields, a), "Draft saved");
}
export async function openPackageDraftAction(packageId: string) {
  return run(packageId, `openPackageDraft ${packageId}`, (a) => openPackageDraft(packageId, a));
}
export async function discardPackageDraftAction(packageId: string, versionId: string) {
  return run(packageId, `discardPackage ${versionId}`, (a) => discardPackageDraft(versionId, a));
}
export async function publishPackageAction(packageId: string, versionId: string, reason: string) {
  return run(packageId, `publishPackage ${versionId}`, (a) => publishPackage(versionId, reason.slice(0, 500), a), "Published");
}
export async function retirePackageAction(packageId: string, reason: string) {
  return run(packageId, `retirePackage ${packageId}`, (a) => retirePackage(packageId, reason.slice(0, 500), a), "No longer sold");
}
