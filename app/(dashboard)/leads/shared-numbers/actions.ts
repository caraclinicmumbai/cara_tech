"use server";

// Review marks for shared phone numbers (lib/sharedPhones.ts). Who may review: anyone who
// can merge duplicates AND sees every lead — a reviewer must see the whole group, and an
// own-leads role would only see part of it.
import { revalidatePath } from "next/cache";
import { requireCapability } from "@/lib/authz";
import { leadScope } from "@/lib/rbac";
import { prisma } from "@/lib/prisma";
import { clearPhoneGroupReview, phoneKey, reviewPhoneGroup, type ReviewVerdict } from "@/lib/sharedPhones";

type Result = { ok: true } | { ok: false; error: string };

async function reviewer() {
  const user = await requireCapability("leads.merge");
  if (leadScope(user.role) !== "all") throw new Error("Forbidden");
  return { id: user.id ?? null, email: user.email ?? null };
}

// The screen names a group by one of its leads, never by the number itself: the number
// would ride in the page payload to a role that may see it masked.
async function keyFor(leadId: string): Promise<string | null> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { phone: true } });
  return lead ? phoneKey(lead.phone) : null;
}

export async function reviewSharedNumberAction(leadId: string, verdict: ReviewVerdict, note: string): Promise<Result> {
  const actor = await reviewer();
  const key = await keyFor(leadId);
  if (!key) return { ok: false, error: "Lead not found" };
  try {
    await reviewPhoneGroup({ key, verdict, note, actor });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Could not save the review" };
  }
  revalidatePath("/leads/shared-numbers");
  return { ok: true };
}

export async function clearSharedNumberReviewAction(leadId: string): Promise<Result> {
  const actor = await reviewer();
  const key = await keyFor(leadId);
  if (!key) return { ok: false, error: "Lead not found" };
  await clearPhoneGroupReview(key, actor);
  revalidatePath("/leads/shared-numbers");
  return { ok: true };
}
