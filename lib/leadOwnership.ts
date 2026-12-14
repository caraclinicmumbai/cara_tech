// Lead handover + temporary access grants (§handover). Ownership = Lead.assignedRepId
// (a SalesRep). A handover transfers it; a grant lets a colleague ACT on the lead
// without changing the owner. Both are recorded to AuditLog (the lead timeline) and
// best-effort Slack-DM the counsellor.
//
// Rules:
//  - Handover: only the current owner or a manager/admin may do it. "Same branch"
//    (owner rep's branch == target rep's branch) is fine; "cross-branch" (both branches
//    known and different) requires a manager/admin AND a written reason.
//  - Grant/revoke: managers/admin only (gated by the leads.grantAccess capability at the
//    action layer).
import { prisma } from "@/lib/prisma";
import { writeAudit } from "@/lib/audit";
import { sendSlack, isSlackConfigured, repSlackTarget } from "@/lib/slack";
import { notifyRep, notifyUser } from "@/lib/notifications";
import { logger } from "@/lib/logger";
import { maskPhone } from "@/lib/phoneMask";
import { ASSIGNABLE_REP } from "@/lib/salesReps";

export class OwnershipError extends Error {}

type Actor = { id?: string; email?: string | null; salesRepId?: string | null; isManager: boolean };

/// Best-effort Slack message to a counsellor — their own channel if they have one, else a
/// DM (`repSlackTarget`). Never throws.
async function dm(target: string | undefined, text: string): Promise<void> {
  if (!target || !isSlackConfigured()) return;
  await sendSlack({ text, channel: target }).catch(() => {});
}

/// Transfer a lead's owner to another counsellor (rep). Enforces the owner/manager +
/// cross-branch rules. Returns whether it was a cross-branch move.
export async function handoverLead(input: {
  leadId: string;
  toRepId: string;
  reason?: string | null;
  actor: Actor;
}): Promise<{ crossBranch: boolean; toRepName: string }> {
  const lead = await prisma.lead.findUnique({
    where: { id: input.leadId },
    select: { id: true, name: true, phone: true, assignedRepId: true, assignedRep: { select: { name: true, branchId: true } } },
  });
  if (!lead) throw new OwnershipError("Lead not found");

  const toRep = await prisma.salesRep.findFirst({
    where: { ...ASSIGNABLE_REP, id: input.toRepId },
    select: { id: true, name: true, active: true, branchId: true, slackUserId: true, slackChannelId: true },
  });
  // Same rule as the rota: the picker only offers these, but the action is reachable directly.
  if (!toRep) throw new OwnershipError("That counsellor can't take leads (inactive, or no login)");
  if (lead.assignedRepId === toRep.id) throw new OwnershipError("That counsellor already owns this lead");

  // Only the current owner or a manager/admin may hand over (a covering colleague can't).
  const isOwner = !!input.actor.salesRepId && input.actor.salesRepId === lead.assignedRepId;
  if (!input.actor.isManager && !isOwner) {
    throw new OwnershipError("Only the lead's owner or a manager can hand it over");
  }

  // Cross-branch only when BOTH branches are known and differ (permissive while branches
  // are still being assigned). Then a manager + written reason are required.
  const ownerBranch = lead.assignedRep?.branchId ?? null;
  const crossBranch = !!ownerBranch && !!toRep.branchId && ownerBranch !== toRep.branchId;
  const reason = (input.reason ?? "").trim();
  if (crossBranch) {
    if (!input.actor.isManager) throw new OwnershipError("Cross-branch handovers need a manager or admin");
    if (!reason) throw new OwnershipError("A written reason is required for a cross-branch handover");
  }

  // The lead's pending follow-ups go with it. Left behind, they kept reminding the previous
  // owner about a patient they no longer had — and the new owner never saw them due.
  const [, movedSteps] = await prisma.$transaction([
    prisma.lead.update({ where: { id: lead.id }, data: { assignedRepId: toRep.id, assignedAt: new Date() } }),
    prisma.leadFollowUpStep.updateMany({
      where: {
        leadId: lead.id,
        status: "pending",
        ownerKind: "rep",
        ownerRepId: lead.assignedRepId,
      },
      data: { ownerRepId: toRep.id },
    }),
  ]);
  await writeAudit({
    actorId: input.actor.id,
    actorEmail: input.actor.email,
    action: "lead.handover",
    entityType: "lead",
    entityId: lead.id,
    oldValue: lead.assignedRep?.name ?? "Unassigned",
    newValue: toRep.name,
    reason: reason || null,
    // fromRepId lets the lead page recognise the person who just gave the lead away
    // and show them "handed over to X" instead of a bare 404 (§handover).
    meta: { crossBranch, toRepId: toRep.id, fromRepId: lead.assignedRepId, followUpsMoved: movedSteps.count },
  });
  // In-app bell first — a colleague handing you a lead is exactly the kind of thing
  // you must see in the software, not only in Slack. Skipped when a manager hands the
  // lead to their OWN rep identity (they just did it; they don't need telling).
  if (input.actor.salesRepId !== toRep.id) {
    await notifyRep(toRep.id, {
      kind: "handover",
      title: `🔁 Lead handed to you — ${lead.name}`,
      body: [
        `From ${lead.assignedRep?.name ?? "Unassigned"}`,
        input.actor.email ? `by ${input.actor.email}` : null,
        reason || null,
      ]
        .filter(Boolean)
        .join(" · "),
      leadId: lead.id,
    });
  }
  await dm(repSlackTarget(toRep), `🔁 You've been handed lead *${lead.name}* (${maskPhone(lead.phone)})${reason ? ` — ${reason}` : ""}.`);
  logger.info(`Lead ${lead.id} handed to rep ${toRep.id} by ${input.actor.email ?? "?"}${crossBranch ? " (cross-branch)" : ""}`);
  return { crossBranch, toRepName: toRep.name };
}

/// Most leads one bulk handover moves. Every lead gets its own audit row (the lead page's
/// ownership history and "handed over to X" read them), so a run stays bounded.
export const BULK_HANDOVER_MAX = 1000;

/// Hand many leads to one counsellor at once — someone leaving, or rebalancing a team.
/// Managers/admin only (the action layer gates leads.handover.bulk). Same rules as a single
/// handover: the counsellor must be able to take leads, a cross-branch move needs a written
/// reason, pending follow-ups move with each lead, and each lead's history records it.
/// Leads the counsellor already owns are skipped. The new owner gets ONE notification.
export async function bulkHandoverLeads(input: {
  leadIds: string[];
  toRepId: string;
  reason?: string | null;
  /// In words, for the audit trail and the bell ("Source: Facebook" / "42 selected leads").
  scopeLabel: string;
  actor: { id?: string; email?: string | null; salesRepId?: string | null };
}): Promise<{ moved: number; skipped: number; crossBranch: number; toRepName: string }> {
  if (input.leadIds.length > BULK_HANDOVER_MAX) {
    throw new OwnershipError(`At most ${BULK_HANDOVER_MAX.toLocaleString("en-IN")} leads at a time — narrow the filters and do it in batches`);
  }
  const toRep = await prisma.salesRep.findFirst({
    where: { ...ASSIGNABLE_REP, id: input.toRepId },
    select: { id: true, name: true, branchId: true, slackUserId: true, slackChannelId: true },
  });
  if (!toRep) throw new OwnershipError("That counsellor can't take leads (inactive, or no login)");

  const leads = await prisma.lead.findMany({
    where: { id: { in: input.leadIds } },
    select: { id: true, assignedRepId: true, assignedRep: { select: { name: true, branchId: true } } },
  });
  const moving = leads.filter((l) => l.assignedRepId !== toRep.id);
  const isCross = (l: (typeof leads)[number]) => !!l.assignedRep?.branchId && !!toRep.branchId && l.assignedRep.branchId !== toRep.branchId;
  const crossBranch = moving.filter(isCross).length;
  const reason = (input.reason ?? "").trim();
  if (crossBranch && !reason) {
    throw new OwnershipError(`${crossBranch} of these leads are owned in another branch — a written reason is required for a cross-branch handover`);
  }

  // Per previous owner, so each lead's pending follow-ups move from its own old owner.
  const byOwner = new Map<string | null, string[]>();
  for (const l of moving) byOwner.set(l.assignedRepId, [...(byOwner.get(l.assignedRepId) ?? []), l.id]);
  const now = new Date();
  const followUpsMoved = new Map<string | null, number>();
  for (const [fromRepId, ids] of byOwner) {
    const [, steps] = await prisma.$transaction([
      prisma.lead.updateMany({ where: { id: { in: ids } }, data: { assignedRepId: toRep.id, assignedAt: now } }),
      prisma.leadFollowUpStep.updateMany({
        where: { leadId: { in: ids }, status: "pending", ownerKind: "rep", ownerRepId: fromRepId },
        data: { ownerRepId: toRep.id },
      }),
    ]);
    followUpsMoved.set(fromRepId, steps.count);
  }

  for (const l of moving) {
    await writeAudit({
      actorId: input.actor.id,
      actorEmail: input.actor.email,
      action: "lead.handover",
      entityType: "lead",
      entityId: l.id,
      oldValue: l.assignedRep?.name ?? "Unassigned",
      newValue: toRep.name,
      reason: reason || null,
      meta: { crossBranch: isCross(l), toRepId: toRep.id, fromRepId: l.assignedRepId, bulk: true },
    });
  }
  await writeAudit({
    actorId: input.actor.id,
    actorEmail: input.actor.email,
    action: "lead.handover.bulk",
    entityType: "lead",
    newValue: toRep.name,
    reason: reason || null,
    meta: {
      toRepId: toRep.id,
      moved: moving.length,
      skipped: input.leadIds.length - moving.length,
      crossBranch,
      followUpsMoved: [...followUpsMoved.values()].reduce((a, b) => a + b, 0),
      scope: input.scopeLabel,
    },
  });

  if (moving.length > 0 && input.actor.salesRepId !== toRep.id) {
    await notifyRep(toRep.id, {
      kind: "handover",
      title: `🔁 ${moving.length} lead${moving.length === 1 ? "" : "s"} handed to you`,
      body: [input.scopeLabel, input.actor.email ? `by ${input.actor.email}` : null, reason || null].filter(Boolean).join(" · "),
    });
    await dm(repSlackTarget(toRep), `🔁 You've been handed ${moving.length} lead(s) (${input.scopeLabel})${reason ? ` — ${reason}` : ""}.`);
  }
  logger.info(`Bulk handover: ${moving.length} lead(s) to rep ${toRep.id} by ${input.actor.email ?? "?"} (${input.scopeLabel})`);
  return { moved: moving.length, skipped: input.leadIds.length - moving.length, crossBranch, toRepName: toRep.name };
}

/// Grant a colleague temporary access to a lead (no ownership change), with an optional
/// expiry. Recorded + Slack-DM'd. The action layer gates this to leads.grantAccess.
export async function grantLeadAccess(input: {
  leadId: string;
  granteeUserId: string;
  reason?: string | null;
  durationDays?: number | null;
  actor: { id?: string; email?: string | null };
}): Promise<void> {
  const lead = await prisma.lead.findUnique({ where: { id: input.leadId }, select: { id: true, name: true, phone: true } });
  if (!lead) throw new OwnershipError("Lead not found");
  const grantee = await prisma.user.findUnique({
    where: { id: input.granteeUserId },
    select: { id: true, name: true, email: true, salesRep: { select: { slackUserId: true, slackChannelId: true } } },
  });
  if (!grantee) throw new OwnershipError("User not found");

  const days = input.durationDays ?? null;
  const expiresAt = days && days > 0 ? new Date(Date.now() + days * 24 * 60 * 60 * 1000) : null;
  const reason = (input.reason ?? "").trim() || null;

  await prisma.leadAccessGrant.create({
    data: { leadId: lead.id, granteeId: grantee.id, grantedById: input.actor.id ?? null, reason, expiresAt },
  });
  await writeAudit({
    actorId: input.actor.id,
    actorEmail: input.actor.email,
    action: "lead.access.grant",
    entityType: "lead",
    entityId: lead.id,
    newValue: grantee.name ?? grantee.email,
    reason,
    meta: { granteeId: grantee.id, expiresAt: expiresAt?.toISOString() ?? null },
  });
  // Same rule as a handover: the person who can now act on the lead is told in-app.
  await notifyUser({
    userId: grantee.id,
    kind: "access_grant",
    title: `🔓 Access granted — ${lead.name}`,
    body: [
      expiresAt ? `Until ${expiresAt.toDateString()}` : "Until revoked",
      input.actor.email ? `by ${input.actor.email}` : null,
      reason,
    ]
      .filter(Boolean)
      .join(" · "),
    leadId: lead.id,
  });
  await dm(
    repSlackTarget(grantee.salesRep),
    `🔓 You've been granted temporary access to lead *${lead.name}* (${maskPhone(lead.phone)})${expiresAt ? ` until ${expiresAt.toDateString()}` : ""}${reason ? ` — ${reason}` : ""}.`,
  );
  logger.info(`Access to lead ${lead.id} granted to user ${grantee.id} by ${input.actor.email ?? "?"}`);
}

/// Above this many leads a bulk change writes only its summary to the audit trail. The grant
/// rows themselves still record who, when, why and who revoked; but the audit chain inserts
/// one row at a time under a lock, and thousands of them would stall every other audited
/// action in the system.
const BULK_PER_LEAD_AUDIT_MAX = 100;
const BULK_CHUNK = 1000;

/// Grant one colleague access to many leads at once (no ownership change), with the same
/// options as the single grant. Leads they already hold a live grant on are skipped. One bell
/// and one Slack DM, not one per lead. Returns how many grants were added and skipped.
export async function grantBulkLeadAccess(input: {
  leadIds: string[];
  granteeUserId: string;
  reason?: string | null;
  durationDays?: number | null;
  /// In words, for the audit trail and the bell ("Source: Facebook" / "42 selected leads").
  scopeLabel: string;
  actor: { id?: string; email?: string | null };
}): Promise<{ granted: number; skipped: number }> {
  const grantee = await prisma.user.findUnique({
    where: { id: input.granteeUserId },
    select: { id: true, name: true, email: true, salesRep: { select: { slackUserId: true, slackChannelId: true } } },
  });
  if (!grantee) throw new OwnershipError("User not found");

  const days = input.durationDays ?? null;
  const expiresAt = days && days > 0 ? new Date(Date.now() + days * 24 * 60 * 60 * 1000) : null;
  const reason = (input.reason ?? "").trim() || null;

  const live = await prisma.leadAccessGrant.findMany({
    where: {
      granteeId: grantee.id,
      revokedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    select: { leadId: true },
  });
  const holding = new Set(live.map((g) => g.leadId));
  const toGrant = input.leadIds.filter((id) => !holding.has(id));

  for (let i = 0; i < toGrant.length; i += BULK_CHUNK) {
    await prisma.leadAccessGrant.createMany({
      data: toGrant.slice(i, i + BULK_CHUNK).map((leadId) => ({
        leadId,
        granteeId: grantee.id,
        grantedById: input.actor.id ?? null,
        reason,
        expiresAt,
      })),
    });
  }

  const granteeName = grantee.name ?? grantee.email;
  const meta = { granteeId: grantee.id, expiresAt: expiresAt?.toISOString() ?? null, bulk: true };
  if (toGrant.length <= BULK_PER_LEAD_AUDIT_MAX) {
    for (const leadId of toGrant) {
      await writeAudit({
        actorId: input.actor.id, actorEmail: input.actor.email,
        action: "lead.access.grant", entityType: "lead", entityId: leadId,
        newValue: granteeName, reason, meta,
      });
    }
  }
  await writeAudit({
    actorId: input.actor.id, actorEmail: input.actor.email,
    action: "lead.access.grant.bulk", entityType: "lead",
    newValue: granteeName, reason,
    meta: { ...meta, granted: toGrant.length, skipped: input.leadIds.length - toGrant.length, scope: input.scopeLabel },
  });

  if (toGrant.length > 0) {
    await notifyUser({
      userId: grantee.id,
      kind: "access_grant",
      title: `🔓 Access granted to ${toGrant.length} lead${toGrant.length === 1 ? "" : "s"}`,
      body: [input.scopeLabel, expiresAt ? `Until ${expiresAt.toDateString()}` : "Until revoked", input.actor.email ? `by ${input.actor.email}` : null, reason]
        .filter(Boolean)
        .join(" · "),
    });
    await dm(
      repSlackTarget(grantee.salesRep),
      `🔓 You've been granted access to ${toGrant.length} lead(s) (${input.scopeLabel})${expiresAt ? ` until ${expiresAt.toDateString()}` : ""}${reason ? ` — ${reason}` : ""}.`,
    );
  }
  logger.info(`Bulk access: ${toGrant.length} lead(s) granted to user ${grantee.id} by ${input.actor.email ?? "?"} (${input.scopeLabel})`);
  return { granted: toGrant.length, skipped: input.leadIds.length - toGrant.length };
}

/// Take one colleague's access away from many leads at once — the way back from a bulk
/// grant, which nobody could otherwise undo one lead at a time.
export async function revokeBulkLeadAccess(input: {
  leadIds: string[];
  granteeUserId: string;
  scopeLabel: string;
  actor: { id?: string; email?: string | null };
}): Promise<{ revoked: number }> {
  const grantee = await prisma.user.findUnique({
    where: { id: input.granteeUserId },
    select: { id: true, name: true, email: true },
  });
  if (!grantee) throw new OwnershipError("User not found");

  let revoked = 0;
  const auditLeads: string[] = [];
  for (let i = 0; i < input.leadIds.length; i += BULK_CHUNK) {
    const where = {
      granteeId: grantee.id,
      revokedAt: null,
      leadId: { in: input.leadIds.slice(i, i + BULK_CHUNK) },
    };
    if (auditLeads.length <= BULK_PER_LEAD_AUDIT_MAX) {
      const rows = await prisma.leadAccessGrant.findMany({ where, select: { leadId: true } });
      auditLeads.push(...rows.map((r) => r.leadId));
    }
    const res = await prisma.leadAccessGrant.updateMany({
      where,
      data: { revokedAt: new Date(), revokedById: input.actor.id ?? null },
    });
    revoked += res.count;
  }

  const granteeName = grantee.name ?? grantee.email;
  if (revoked <= BULK_PER_LEAD_AUDIT_MAX) {
    for (const leadId of auditLeads) {
      await writeAudit({
        actorId: input.actor.id, actorEmail: input.actor.email,
        action: "lead.access.revoke", entityType: "lead", entityId: leadId,
        oldValue: granteeName, meta: { bulk: true },
      });
    }
  }
  await writeAudit({
    actorId: input.actor.id, actorEmail: input.actor.email,
    action: "lead.access.revoke.bulk", entityType: "lead",
    oldValue: granteeName,
    meta: { granteeId: grantee.id, revoked, scope: input.scopeLabel },
  });
  logger.info(`Bulk access: ${revoked} grant(s) revoked from user ${grantee.id} by ${input.actor.email ?? "?"} (${input.scopeLabel})`);
  return { revoked };
}

/// How long a presence-driven cover grant lasts. Long enough to work the lead over a
/// couple of shifts, short enough that access lapses on its own once the owner is back.
export const COVER_GRANT_DAYS = 2;

/// Let a colleague ACT on a lead whose owner is unavailable (§presence + §handover),
/// WITHOUT moving ownership: the lead still belongs to the counsellor it was assigned
/// at intake, and this access expires by itself. Used by the automated handover, so
/// there's no human actor — it's audited as a system grant.
///
/// Idempotent: an existing live grant for the same colleague is reused. Returns false
/// when that rep has no CRM login to grant (Slack-only rep) — they can still be pinged,
/// they just can't open the record.
export async function grantCoverAccess(input: {
  leadId: string;
  coverRepId: string;
  reason: string;
}): Promise<boolean> {
  const user = await prisma.user.findFirst({
    where: { salesRepId: input.coverRepId },
    select: { id: true, name: true, email: true, salesRep: { select: { slackUserId: true, slackChannelId: true } } },
  });
  if (!user) {
    logger.warn(`Cover access for lead ${input.leadId}: rep ${input.coverRepId} has no linked login`);
    return false;
  }

  const live = await prisma.leadAccessGrant.findFirst({
    where: {
      leadId: input.leadId,
      granteeId: user.id,
      revokedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    select: { id: true },
  });
  if (live) return true;

  const expiresAt = new Date(Date.now() + COVER_GRANT_DAYS * 24 * 60 * 60 * 1000);
  await prisma.leadAccessGrant.create({
    data: { leadId: input.leadId, granteeId: user.id, grantedById: null, reason: input.reason, expiresAt },
  });
  await writeAudit({
    action: "lead.access.grant",
    entityType: "lead",
    entityId: input.leadId,
    newValue: user.name ?? user.email,
    reason: input.reason,
    meta: { granteeId: user.id, expiresAt: expiresAt.toISOString(), system: true, cover: true },
  });
  logger.info(`Cover access to lead ${input.leadId} granted to ${user.email ?? user.id} (${input.reason})`);
  return true;
}

/// Revoke an access grant early. Idempotent (already-revoked is a no-op).
export async function revokeLeadAccess(input: {
  grantId: string;
  actor: { id?: string; email?: string | null };
}): Promise<{ leadId: string }> {
  const grant = await prisma.leadAccessGrant.findUnique({
    where: { id: input.grantId },
    select: { id: true, leadId: true, revokedAt: true, grantee: { select: { name: true, email: true } } },
  });
  if (!grant) throw new OwnershipError("Grant not found");
  if (grant.revokedAt) return { leadId: grant.leadId };

  await prisma.leadAccessGrant.update({
    where: { id: grant.id },
    data: { revokedAt: new Date(), revokedById: input.actor.id ?? null },
  });
  await writeAudit({
    actorId: input.actor.id,
    actorEmail: input.actor.email,
    action: "lead.access.revoke",
    entityType: "lead",
    entityId: grant.leadId,
    oldValue: grant.grantee.name ?? grant.grantee.email,
  });
  return { leadId: grant.leadId };
}

export type HandedOverNotice = {
  leadName: string;
  toRepName: string;
  at: string;
  reason: string | null;
};

/// Did THIS viewer just hand this lead away? Handing a lead over usually costs the
/// previous owner their access to it, so the page they were looking at would answer
/// 404 the moment the transfer lands. This lets it say what actually happened
/// instead — but only to the two people who already know the lead exists: the
/// previous owner and whoever performed the transfer. Anyone else still gets the
/// plain not-found, so the record's existence isn't leaked.
///
/// Reads the most recent handover from the audit trail; returns null when this
/// viewer wasn't part of it (or the entry predates `meta.fromRepId`).
export async function recentHandoverForViewer(
  leadId: string,
  viewer: { id?: string; salesRepId?: string | null },
): Promise<HandedOverNotice | null> {
  const entry = await prisma.auditLog.findFirst({
    where: { entityType: "lead", entityId: leadId, action: "lead.handover" },
    orderBy: { at: "desc" },
    select: { actorId: true, newValue: true, reason: true, at: true, meta: true },
  });
  if (!entry) return null;

  const meta = (entry.meta ?? {}) as { fromRepId?: string | null };
  const wasOwner = !!viewer.salesRepId && meta.fromRepId === viewer.salesRepId;
  const didIt = !!viewer.id && entry.actorId === viewer.id;
  if (!wasOwner && !didIt) return null;

  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true } });
  if (!lead) return null;

  return {
    leadName: lead.name,
    toRepName: entry.newValue ?? "another counsellor",
    at: entry.at.toISOString(),
    reason: entry.reason,
  };
}

export type ActiveGrantView = {
  id: string;
  granteeName: string;
  grantedByName: string | null;
  reason: string | null;
  expiresAt: string | null;
  createdAt: string;
};

/// Active (non-revoked, non-expired) grants on a lead, for the ownership panel.
export async function listActiveGrants(leadId: string): Promise<ActiveGrantView[]> {
  const rows = await prisma.leadAccessGrant.findMany({
    where: { leadId, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      reason: true,
      expiresAt: true,
      createdAt: true,
      grantedById: true,
      grantee: { select: { name: true, email: true } },
    },
  });
  // grantedById is a bare User.id (no relation) — resolve the granter names in one query.
  const granterIds = [...new Set(rows.map((r) => r.grantedById).filter((v): v is string => !!v))];
  const granters = granterIds.length
    ? await prisma.user.findMany({ where: { id: { in: granterIds } }, select: { id: true, name: true, email: true } })
    : [];
  const nameOf = (id: string | null) => {
    const g = id ? granters.find((x) => x.id === id) : null;
    return g ? (g.name ?? g.email) : null;
  };

  return rows.map((r) => ({
    id: r.id,
    granteeName: r.grantee.name ?? r.grantee.email,
    grantedByName: nameOf(r.grantedById),
    reason: r.reason,
    expiresAt: r.expiresAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
  }));
}
