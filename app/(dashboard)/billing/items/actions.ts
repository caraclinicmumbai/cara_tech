"use server";

// Server Actions for the billing item master (§3.4 BIL01–03, INV01–03). Every function
// re-checks `billing.master`: Server Functions are reachable by direct POST, so the
// route guard and a hidden button are not the control — this is (ENO03).
import { revalidatePath } from "next/cache";
import { requireCapability } from "@/lib/authz";
import { writeAudit } from "@/lib/audit";
import { logger } from "@/lib/logger";
import { setBoolSetting } from "@/lib/settings";
import { BILLING_IGST_ENABLED, BILLING_ROUND_TO_RUPEE } from "@/lib/billing/settings";
import {
  createItem,
  openDraft,
  updateDraft,
  discardDraft,
  publishVersion,
  retireItem,
  setBranchPrice,
  ItemMasterError,
  type VersionFields,
} from "@/lib/billing/items";
import { previewUpload, applyUpload, type UploadRow } from "@/lib/billing/upload";

type Result = { ok: boolean; error?: string; info?: string };

const MAX_CSV_BYTES = 2_000_000;

function fail(err: unknown, context: string): Result {
  if (err instanceof ItemMasterError) return { ok: false, error: err.message };
  logger.error(`${context}: ${String(err)}`);
  return { ok: false, error: "Something went wrong — nothing was changed" };
}

function actorOf(u: { id?: string; email?: string | null }) {
  return { id: u.id ?? null, email: u.email ?? null };
}

/// A YYYY-MM-DD date as IST midnight; blank = now.
function parseIstDate(v: string | null | undefined): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((v ?? "").trim());
  if (!m) return null;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]) - 5.5 * 3_600_000);
}

function revalidate(itemId?: string) {
  revalidatePath("/billing/items");
  if (itemId) revalidatePath(`/billing/items/${itemId}`);
}

export async function createItemAction(input: { code: string; kind: string; fields: VersionFields }): Promise<Result & { itemId?: string }> {
  const user = await requireCapability("billing.master");
  try {
    const { itemId } = await createItem({ code: input.code, kind: input.kind, fields: input.fields, actor: actorOf(user) });
    revalidate(itemId);
    return { ok: true, itemId };
  } catch (err) {
    return fail(err, "createItem");
  }
}

export async function openDraftAction(itemId: string): Promise<Result> {
  const user = await requireCapability("billing.master");
  try {
    await openDraft(itemId, actorOf(user));
    revalidate(itemId);
    return { ok: true };
  } catch (err) {
    return fail(err, `openDraft ${itemId}`);
  }
}

export async function saveDraftAction(itemId: string, versionId: string, fields: VersionFields): Promise<Result> {
  const user = await requireCapability("billing.master");
  try {
    await updateDraft(versionId, fields, actorOf(user));
    revalidate(itemId);
    return { ok: true, info: "Draft saved" };
  } catch (err) {
    return fail(err, `saveDraft ${versionId}`);
  }
}

export async function discardDraftAction(itemId: string, versionId: string): Promise<Result> {
  const user = await requireCapability("billing.master");
  try {
    await discardDraft(versionId, actorOf(user));
    revalidate(itemId);
    return { ok: true };
  } catch (err) {
    return fail(err, `discardDraft ${versionId}`);
  }
}

export async function publishAction(input: { itemId: string; versionId: string; effectiveFrom: string; reason: string }): Promise<Result> {
  const user = await requireCapability("billing.master");
  try {
    await publishVersion({
      versionId: input.versionId,
      effectiveFrom: parseIstDate(input.effectiveFrom),
      reason: input.reason.slice(0, 500),
      actor: actorOf(user),
    });
    revalidate(input.itemId);
    return { ok: true, info: "Published" };
  } catch (err) {
    return fail(err, `publish ${input.versionId}`);
  }
}

export async function retireAction(itemId: string, reason: string): Promise<Result> {
  const user = await requireCapability("billing.master");
  try {
    await retireItem(itemId, reason.slice(0, 500), actorOf(user));
    revalidate(itemId);
    return { ok: true };
  } catch (err) {
    return fail(err, `retire ${itemId}`);
  }
}

export async function setBranchPriceAction(input: { itemId: string; branchId: string; price: string; reason: string }): Promise<Result> {
  const user = await requireCapability("billing.master");
  try {
    await setBranchPrice({
      itemId: input.itemId,
      branchId: input.branchId,
      price: input.price.trim() || null,
      reason: input.reason.slice(0, 500),
      actor: actorOf(user),
    });
    revalidate(input.itemId);
    return { ok: true, info: input.price.trim() ? "Branch price set" : "Branch price removed" };
  } catch (err) {
    return fail(err, `branchPrice ${input.itemId}`);
  }
}

export async function previewUploadAction(csv: string): Promise<{ ok: boolean; error?: string; rows?: UploadRow[] }> {
  await requireCapability("billing.master");
  if (csv.length > MAX_CSV_BYTES) return { ok: false, error: "File too large (2 MB max)" };
  try {
    const r = await previewUpload(csv);
    if (r.fileError) return { ok: false, error: r.fileError };
    return { ok: true, rows: r.rows };
  } catch (err) {
    return fail(err, "previewUpload");
  }
}

export async function applyUploadAction(csv: string, reason: string): Promise<{ ok: boolean; error?: string; rows?: UploadRow[]; published?: number }> {
  const user = await requireCapability("billing.master");
  if (csv.length > MAX_CSV_BYTES) return { ok: false, error: "File too large (2 MB max)" };
  try {
    const r = await applyUpload(csv, reason.slice(0, 500), actorOf(user));
    if (r.fileError) return { ok: false, error: r.fileError };
    await writeAudit({
      actorId: user.id ?? null,
      actorEmail: user.email ?? null,
      action: "billing.item.upload",
      entityType: "billing_item",
      reason,
      meta: { rows: r.rows.length, published: r.published, rejected: r.rows.filter((x) => x.action === "error").length },
    });
    revalidate();
    return { ok: true, rows: r.rows, published: r.published };
  } catch (err) {
    return fail(err, "applyUpload");
  }
}

async function setBillingSwitch(key: string, value: boolean, label: string): Promise<Result> {
  const user = await requireCapability("billing.master");
  try {
    await setBoolSetting(key, value, user.id ?? null);
    await writeAudit({
      actorId: user.id ?? null,
      actorEmail: user.email ?? null,
      action: "setting.change",
      entityType: "setting",
      entityId: key,
      oldValue: String(!value),
      newValue: String(value),
      meta: { label },
    });
    revalidate();
    return { ok: true };
  } catch (err) {
    return fail(err, `setting ${key}`);
  }
}

export async function setIgstEnabledAction(value: boolean): Promise<Result> {
  return setBillingSwitch(BILLING_IGST_ENABLED, value, "IGST profile");
}

export async function setRoundToRupeeAction(value: boolean): Promise<Result> {
  return setBillingSwitch(BILLING_ROUND_TO_RUPEE, value, "Round invoice total to the rupee");
}
