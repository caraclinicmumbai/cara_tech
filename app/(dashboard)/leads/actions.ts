"use server";

// Server Actions for staff edits to a lead's pipeline stage and tag (§3.1).
// Server Functions are reachable via direct POST, so EVERY action re-checks the
// session (see Next.js data-security guide) before touching the database.
import { mergeWouldDelete } from "@/lib/leadMergeGuard";
import { requireCapability, requireUser, userCanAccessLead } from "@/lib/authz";
import { ensurePermissions } from "@/lib/permissions";
import { getBoolSetting } from "@/lib/settings";
import { PATIENT_FLAGS_ENABLED } from "@/lib/scheduling/toggles";
import { applyPatientFlag } from "@/lib/patientFlags";
import { can, leadScope } from "@/lib/rbac";
import { prisma } from "@/lib/prisma";
import { revalidatePath } from "next/cache";
import { LOST_STAGE, isPreConsultation, isLostTag } from "@/lib/leadStages";
import { getPipeline, isActiveStage } from "@/lib/pipeline";
import { notifyCounsellor } from "@/lib/counsellor";
import { runStageChange } from "@/lib/chatbotRuntime";
import { applyStageChangeToRoadmap } from "@/lib/followups";
import { sendLeadText, sendLeadTemplate } from "@/lib/messages";
import { listUsableTemplates, buildTemplateComponents, type WhatsAppTemplate } from "@/lib/whatsappTemplates";
import { startClickToCall, isCallingConfigured } from "@/lib/providers/calling";
import { cancelUpcomingForLead } from "@/lib/scheduling/booking";
import { deleteRecording } from "@/lib/providers/recordings";
import { toDialable } from "@/lib/phone";
import { canViewPhone, maskPhone } from "@/lib/phoneMask";
import { beginConsultation } from "@/lib/presence";
import { cancelScheduledCalls } from "@/lib/queue";
import { writeAudit, auditLeadFieldUpdate, auditLeadFieldChanges } from "@/lib/audit";
import { logger } from "@/lib/logger";
import { syncLeadRemark } from "@/lib/leadRemarks";
import { leadHasMoney } from "@/lib/billing/payments";

const TAG_MAX = 120;
const REMARK_MAX = 500;
const REASON_MAX = 300;
const MESSAGE_MAX = 4096; // WhatsApp text body limit
const COMMENT_MAX = 4000;

export async function setLeadStage(
  leadId: string,
  stage: string,
  opts?: { lostTag?: string; reason?: string },
): Promise<void> {
  const isLostStage = stage === LOST_STAGE;
  const user = await requireCapability(isLostStage ? "leads.markLost" : "leads.editStage");
  if (!(await isActiveStage(stage))) throw new Error("Invalid stage");

  // Moving to "Lost" needs a preset tag AND/OR a written review. A tag makes the
  // review optional; with neither we reject. Any other stage clears a prior loss.
  const isLost = stage === LOST_STAGE;
  const lostTag = opts?.lostTag?.trim();
  const lostReason = opts?.reason?.trim().slice(0, REASON_MAX);
  if (isLost && lostTag && !isLostTag(lostTag)) throw new Error("Invalid lost tag");
  if (isLost && !lostTag && !lostReason) {
    throw new Error("Pick a preset tag or write a reason to mark a lead lost");
  }

  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    select: { stage: true, name: true, phone: true, assignedRepId: true },
  });
  if (!lead) throw new Error("Lead not found");
  const stageChanged = lead.stage !== stage;
  const isPremature = isLost && isPreConsultation(lead.stage);

  await prisma.lead.update({
    where: { id: leadId },
    data: {
      stage,
      lostTag: isLost ? (lostTag || null) : null,
      lostReason: isLost ? (lostReason || null) : null,
      lostAt: isLost ? new Date() : null,
      // Flag premature losses for the daily digest; clear it when un-lost.
      prematureLost: isLost ? isPremature : false,
      // Reset the stage-age clock + stuck-alert dedup whenever the stage moves.
      ...(stageChanged ? { stageChangedAt: new Date(), stageStuckNotifiedAt: null } : {}),
    },
  });
  const lostSummary = [lostTag, lostReason].filter(Boolean).join(" — ");
  // Audit: pipeline stage move (from → to), with the lost reason when marking lost.
  if (stageChanged) {
    await writeAudit({
      actorId: user.id,
      actorEmail: user.email,
      action: "lead.stage.move",
      entityType: "lead",
      entityId: leadId,
      oldValue: lead.stage,
      newValue: stage,
      reason: isLost ? (lostSummary || null) : null,
    });
  }
  logger.info(
    `Lead ${leadId} stage set to ${stage}${isLost ? ` (lost: ${lostSummary})` : ""} by ${user.email ?? "?"}`,
  );

  // §matrix: a stage change may auto-fire a chatbot flow for the new stage
  // (matched by stage × the lead's latest campaign). Best-effort; never blocks.
  if (stageChanged) {
    await runStageChange(leadId, stage).catch((err) =>
      logger.error(`Stage-change chatbot trigger failed for ${leadId}: ${String(err)}`),
    );
  }

  // Follow-up roadmap (§follow-up roadmap, dynamic) — moving a lead to Appointment
  // Scheduled is the human-call equivalent of a booked consultation: complete the
  // roadmap + add the "Consultation booked" milestone (idempotent). Best-effort.
  if (stageChanged) {
    await applyStageChangeToRoadmap({ leadId, stage, assignedRepId: lead.assignedRepId });
  }

  // Premature lost (§3.1): the lead was marked Lost before ever completing a
  // consultation — alert the counsellor for a possible save.
  if (isPremature) {
    await notifyCounsellor({
      kind: "premature_lost",
      lead: { id: leadId, name: lead.name, phone: lead.phone },
      reason: lostSummary || undefined,
      extra: [`Marked lost at *${(await getPipeline()).stageLabel(lead.stage)}* — never completed a consultation.`],
    });
  }

  revalidatePath("/leads");
  revalidatePath(`/leads/${leadId}`);
}

/// Manual WhatsApp reply from an agent (free-form, inside the 24h window). The
/// message is logged to the lead's thread stamped with the sending agent.
export async function sendLeadWhatsApp(
  leadId: string,
  body: string,
): Promise<{ ok: boolean; error?: string }> {
  const user = await requireCapability("leads.whatsapp");

  const text = body.trim().slice(0, MESSAGE_MAX);
  if (!text) return { ok: false, error: "Message is empty" };

  const res = await sendLeadText(leadId, text, { sentBy: user.email ?? undefined });
  revalidatePath(`/leads/${leadId}`);
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}

/// Start a recorded click-to-call for a handed-over lead (§3.1). Twilio rings the
/// assigned rep's phone; when they answer it dials the lead, records, and the
/// recording is stored on the lead. Session-checked.
export async function callLeadAndRecord(
  leadId: string,
): Promise<{ ok: boolean; error?: string; repName?: string }> {
  const user = await requireCapability("leads.call");
  if (!isCallingConfigured()) return { ok: false, error: "Calling is not configured yet" };

  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    include: { assignedRep: true },
  });
  if (!lead) return { ok: false, error: "Lead not found" };

  // Ring the person who PRESSED the button — never a colleague's handset. Click-to-call
  // is "put me on the phone with this patient": whoever clicked is the one holding a
  // phone and expecting it to ring, whether they own the lead, are covering it, or are
  // a manager stepping in. It also makes attribution honest — the recording, the Call
  // row and the In-Consultation status all belong to the person who actually spoke.
  const rep = user.salesRepId
    ? await prisma.salesRep.findUnique({ where: { id: user.salesRepId } })
    : null;
  if (!rep) {
    return {
      ok: false,
      error:
        "Your login isn't linked to a counsellor profile, so there's no phone to ring. Ask an admin to link it under Users.",
    };
  }
  if (!rep.phone?.trim()) {
    return { ok: false, error: `No phone number on your counsellor profile (${rep.name}) — add one under Users.` };
  }

  // Check BOTH numbers before dialling. Twilio's answer to a number it can't reach
  // is a leg that fails silently: the rep hears "connecting you…", then nothing, and
  // no trace of it reaches the CRM. Better to refuse here and say which number is
  // wrong — that's a two-second fix on the record instead of a mystery dropped call.
  const repDial = toDialable(rep.phone);
  if (!repDial.ok) return { ok: false, error: `Your number ${repDial.reason}` };
  const leadDial = toDialable(lead.phone);
  if (!leadDial.ok) {
    // The reason quotes the number, so a role that can't see it gets the gist only.
    return canViewPhone(user.role)
      ? { ok: false, error: `This lead's number ${leadDial.reason}` }
      : { ok: false, error: `This lead's number (${maskPhone(lead.phone)}) can't be dialled — ask a manager to correct it.` };
  }

  const res = await startClickToCall(repDial.e164, leadId, rep.id, { id: user.id, email: user.email });
  if (!res.ok) return { ok: false, error: res.error };
  // §presence auto-detect: the rep is now on a call on their work number — mark them
  // In-Consultation without asking. The Twilio recording webhook reverts them when
  // the call ends. Best-effort; never blocks the call.
  void beginConsultation(rep.id);
  logger.info(
    `Click-to-call started for lead ${leadId} by ${user.email} (ringing ${rep.name} on ${repDial.e164})` +
      (lead.assignedRepId && lead.assignedRepId !== rep.id
        ? ` — lead is owned by ${lead.assignedRep?.name ?? "someone else"}`
        : ""),
  );
  return { ok: true, repName: rep.name };
}

/// List APPROVED templates for the re-engagement picker (used when the 24h
/// window is closed). Session-checked since it hits the WABA via our token.
/// The picker's list. Throws when Meta can't be reached and no earlier list exists, so the
/// picker offers a retry instead of saying there are no templates.
export async function listWhatsAppTemplates(): Promise<WhatsAppTemplate[]> {
  await requireCapability("leads.whatsapp");
  return listUsableTemplates({ strict: true });
}

/// Send an approved template to re-open the chat (works outside the 24h window).
/// `params` fills the template's {{1}}, {{2}}… body variables, in order.
export async function sendLeadWhatsAppTemplate(
  leadId: string,
  templateName: string,
  languageCode: string,
  params: string[] = [],
): Promise<{ ok: boolean; error?: string }> {
  const user = await requireCapability("leads.whatsapp");
  if (!templateName) return { ok: false, error: "No template selected" };

  const components = buildTemplateComponents(params);
  const res = await sendLeadTemplate(leadId, templateName, languageCode, components, {
    automated: false,
    sentBy: user.email ?? undefined,
  });
  revalidatePath(`/leads/${leadId}`);
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}

export async function setLeadTag(leadId: string, tag: string): Promise<void> {
  const user = await requireCapability("leads.editTag");

  const trimmed = tag.trim().slice(0, TAG_MAX);
  const before = await prisma.lead.findUnique({ where: { id: leadId }, select: { tag: true } });
  await prisma.lead.update({
    where: { id: leadId },
    data: { tag: trimmed || null },
  });
  await auditLeadFieldUpdate(user, leadId, "tag", before?.tag ?? null, trimmed || null);

  revalidatePath("/leads");
  revalidatePath(`/leads/${leadId}`);
}

/// Add a remark inline from the leads dashboard. It's a comment like any other — it
/// lands in the lead's Notes & comments with its author and time — and becomes the
/// dashboard's Remark (lib/leadRemarks.ts). A blank or unchanged remark does nothing:
/// earlier remarks stay in the thread and are removed there, one by one.
export async function setLeadRemark(leadId: string, remark: string): Promise<{ ok: boolean; error?: string }> {
  const user = await requireCapability("leads.comment");
  if (!(await userCanAccessLead(user, leadId))) return { ok: false, error: "Not found" };
  const text = remark.trim().slice(0, REMARK_MAX);
  if (!text) return { ok: true };
  const current = await prisma.lead.findUnique({ where: { id: leadId }, select: { remark: true } });
  if (current?.remark?.trim() === text) return { ok: true };
  return addLeadComment(leadId, text);
}

/// Edit a lead's core details (name / phone / email / interest). Each changed field is
/// audited (old → new). Changing the phone number requires a written reason
/// (compliance-sensitive — consent is tied to the number).
export async function editLead(
  leadId: string,
  input: {
    name: string;
    phone: string;
    alternatePhone?: string | null;
    email?: string | null;
    interest?: string | null;
    reason?: string | null;
  },
): Promise<{ ok: boolean; error?: string }> {
  const user = await requireCapability("leads.edit");
  if (!(await userCanAccessLead(user, leadId))) return { ok: false, error: "Not found" };

  const before = await prisma.lead.findUnique({
    where: { id: leadId },
    select: { name: true, phone: true, alternatePhone: true, email: true, interest: true },
  });
  if (!before) return { ok: false, error: "Lead not found" };

  const name = input.name.trim();
  const email = (input.email ?? "").trim() || null;
  const interest = (input.interest ?? "").trim() || null;
  let alternatePhone = (input.alternatePhone ?? "").trim().slice(0, 40) || null;
  if (!name) return { ok: false, error: "Name is required" };
  if (!input.phone.trim()) return { ok: false, error: "Phone is required" };

  // A role without `leads.viewPhone` was shown masked numbers, and the forms send back
  // what they were shown. The mask coming back unchanged means "unchanged", not a new
  // number. A number they typed themselves is a real edit and goes through as usual.
  const masked = !canViewPhone(user.role);
  const keepPhone = masked && input.phone.trim() === maskPhone(before.phone);
  if (masked && before.alternatePhone && alternatePhone === maskPhone(before.alternatePhone)) {
    alternatePhone = before.alternatePhone;
  }

  // Store the number in the shape a carrier accepts, and refuse one nobody can
  // reach — a staff edit is the one place we can catch a bad number while the
  // person who knows the patient is still looking at the screen.
  const dial = keepPhone ? ({ ok: true, e164: before.phone } as const) : toDialable(input.phone);
  if (!dial.ok) return { ok: false, error: `Phone ${dial.reason}` };
  const phone = dial.e164;

  const reason = (input.reason ?? "").trim() || null;
  const phoneChanged = phone !== before.phone;
  if (phoneChanged && !reason) return { ok: false, error: "A reason is required to change the phone number" };

  await prisma.lead.update({ where: { id: leadId }, data: { name, phone, alternatePhone, email, interest } });

  // Audit each changed field; the phone change carries its mandatory reason.
  await auditLeadFieldChanges(user, leadId, before, { name, alternatePhone, email, interest }, ["name", "alternatePhone", "email", "interest"]);
  await auditLeadFieldUpdate(user, leadId, "phone", before.phone, phone, reason);

  logger.info(`Lead ${leadId} details edited by ${user.email ?? "?"}${phoneChanged ? " (phone changed)" : ""}`);
  revalidatePath("/leads");
  revalidatePath(`/leads/${leadId}`);
  return { ok: true };
}

/// Merge a duplicate lead into its original (§3.1.1). Moves the duplicate's calls,
/// messages, and any leads that pointed at it onto the original, backfills fields
/// the original is missing from the duplicate (never overwrites existing data),
/// then deletes the duplicate. Returns the original's id so the UI can navigate.
export async function mergeDuplicateLead(
  leadId: string,
): Promise<{ ok: true; originalId: string } | { ok: false; error: string }> {
  const user = await requireCapability("leads.merge");

  const dup = await prisma.lead.findUnique({
    where: { id: leadId },
    include: { duplicateOf: { include: { assignedRep: { select: { id: true, name: true } } } } },
  });
  if (!dup) return { ok: false, error: "Lead not found" };
  if (!dup.duplicateOfId || !dup.duplicateOf) {
    return { ok: false, error: "This lead isn't marked as a duplicate of another" };
  }
  const original = dup.duplicateOf;
  const originalId = original.id;
  // A duplicate holding payments or prepaid money is not merged automatically: combining
  // two people's balances on a phone match alone is exactly what ENO08/ENO11 forbid. The
  // money stays on its own record until a reviewed merge exists.
  if (await leadHasMoney(dup.id)) {
    return { ok: false, error: "This lead has payments recorded against it — it can't be merged automatically. Accounts reviews it on the patient's money page first." };
  }
  const kept = await mergeWouldDelete(dup.id);
  if (kept.length) {
    return {
      ok: false,
      error: `This duplicate has ${kept.join(", ")} that merging would delete, so it can't be merged here. Keep both records, or ask for them to be moved first.`,
    };
  }

  // Ownership after a merge belongs to the counsellor who was already working the
  // patient — the ORIGINAL's owner (§3.1.1). The re-enquiry that came in as this
  // duplicate was round-robined to whoever was next on the rota, which would
  // otherwise hand a relationship to a second person mid-conversation. Backfill
  // semantics apply only when the original has nobody: then the duplicate's owner
  // is better than none.
  const keepRepId = original.assignedRepId ?? dup.assignedRepId;
  const ownerChanged = keepRepId !== original.assignedRepId;

  try {
    await prisma.$transaction(async (tx) => {
      // Re-parent the duplicate's call + message history onto the original.
      await tx.call.updateMany({ where: { leadId: dup.id }, data: { leadId: originalId } });
      await tx.message.updateMany({ where: { leadId: dup.id }, data: { leadId: originalId } });
      // Any lead that considered THIS one its original now points at the survivor.
      await tx.lead.updateMany({ where: { duplicateOfId: dup.id }, data: { duplicateOfId: originalId } });
      // Backfill only the fields the original is missing (don't clobber its data).
      await tx.lead.update({
        where: { id: originalId },
        data: {
          email: original.email ?? dup.email,
          alternatePhone: original.alternatePhone ?? dup.alternatePhone,
          interest: original.interest ?? dup.interest,
          tag: original.tag ?? dup.tag,
          campaign: original.campaign ?? dup.campaign,
          adId: original.adId ?? dup.adId,
          externalId: original.externalId ?? dup.externalId,
          // Stays with the original's counsellor; only filled from the duplicate
          // when the original had no owner at all.
          ...(ownerChanged && keepRepId
            ? { assignedRepId: keepRepId, assignedAt: new Date() }
            : {}),
        },
      });
      await tx.lead.delete({ where: { id: dup.id } });
    });
  } catch (err) {
    logger.error(`Merge lead ${dup.id} → ${originalId} failed: ${String(err)}`);
    return { ok: false, error: "Merge failed — please try again" };
  }

  await writeAudit({
    actorId: user.id,
    actorEmail: user.email,
    action: "lead.merge",
    entityType: "lead",
    entityId: originalId,
    oldValue: dup.name,
    newValue: original.name,
    meta: {
      mergedFromId: dup.id,
      mergedFromPhone: dup.phone,
      // The merged record's patient ID ends here; the survivor's is kept.
      mergedFromUhid: dup.uhid,
      keptUhid: original.uhid,
      // Who the merged record belongs to afterwards, and whether that was inherited
      // from the duplicate because the original had no owner.
      ownerRepId: keepRepId,
      ownerFilledFromDuplicate: ownerChanged,
    },
  });
  logger.info(
    `Merged duplicate lead ${dup.id} into ${originalId} by ${user.email ?? "?"}` +
      ` (owner ${original.assignedRep?.name ?? (ownerChanged ? "inherited from the duplicate" : "none")})`,
  );
  revalidatePath("/leads");
  revalidatePath(`/leads/${originalId}`);
  return { ok: true, originalId };
}

/// Soft-delete a lead (§3.1) — move it to the Deleted section. It's hidden from the
/// leads list, metrics, dedup, and calling; any pending calls are cancelled. It can
/// be restored or permanently removed from the Deleted page.
export async function softDeleteLead(leadId: string): Promise<{ ok: boolean; error?: string }> {
  const user = await requireCapability("leads.softDelete");

  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { deletedAt: true } });
  if (!lead) return { ok: false, error: "Lead not found" };
  if (lead.deletedAt) return { ok: true }; // already in trash

  await prisma.lead.update({
    where: { id: leadId },
    data: { deletedAt: new Date(), deletedBy: user.email ?? null },
  });
  await cancelScheduledCalls(leadId).catch((err) =>
    logger.error(`Failed to cancel calls for deleted lead ${leadId}: ${String(err)}`),
  );
  // …and its upcoming appointments, which would otherwise keep their rooms and reminders.
  const cancelled = await cancelUpcomingForLead(leadId, "Patient record moved to the trash", {
    id: user.id,
    email: user.email,
  }).catch((err) => {
    logger.error(`Failed to cancel appointments for deleted lead ${leadId}: ${String(err)}`);
    return 0;
  });
  await writeAudit({
    actorId: user.id,
    actorEmail: user.email,
    action: "lead.softDelete",
    entityType: "lead",
    entityId: leadId,
    meta: cancelled ? { appointmentsCancelled: cancelled } : null,
  });
  logger.info(`Lead ${leadId} moved to trash by ${user.email ?? "?"}`);
  revalidatePath("/leads");
  revalidatePath("/leads/deleted");
  return { ok: true };
}

/// Restore a soft-deleted lead back into the active list.
export async function restoreLead(leadId: string): Promise<{ ok: boolean; error?: string }> {
  const user = await requireCapability("leads.restore");

  await prisma.lead.update({
    where: { id: leadId },
    data: { deletedAt: null, deletedBy: null },
  });
  await writeAudit({ actorId: user.id, actorEmail: user.email, action: "lead.restore", entityType: "lead", entityId: leadId });
  logger.info(`Lead ${leadId} restored by ${user.email ?? "?"}`);
  revalidatePath("/leads");
  revalidatePath("/leads/deleted");
  return { ok: true };
}

/// Permanently delete a lead (and its calls/messages, via cascade). Guarded: only
/// leads already in the trash can be permanently removed.
export async function permanentlyDeleteLead(leadId: string): Promise<{ ok: boolean; error?: string }> {
  const user = await requireCapability("leads.permanentDelete");

  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { deletedAt: true, name: true, phone: true } });
  if (!lead) return { ok: false, error: "Lead not found" };
  if (!lead.deletedAt) return { ok: false, error: "Move the lead to trash first" };
  // Financial records must outlive the lead (ENO08, G02): payments, prepaid history and
  // EMI DOs are retained even under an erasure request, so the lead stays in the trash.
  if (await leadHasMoney(leadId)) {
    return { ok: false, error: "This lead has payment records, which must be kept — it can stay in the trash but can't be permanently deleted" };
  }

  // Right-to-erasure (§compliance C3): delete the actual call recordings at the provider
  // BEFORE we drop the DB rows — otherwise the audio lingers on the provider with no
  // reference to clean it up. Best-effort; the DB delete proceeds regardless.
  const recordings = await prisma.call.findMany({
    where: { leadId, recordingUrl: { not: null } },
    select: { id: true, recordingUrl: true, provider: true },
  });
  for (const c of recordings) {
    // Dispatch on the row's OWN provider, not the one calling today: audio made on Twilio
    // stays on Twilio after the switch, and erasing it needs Twilio's credentials.
    if (c.recordingUrl && !(await deleteRecording(c.recordingUrl, c.provider))) {
      logger.error(
        `Erasure: FAILED to delete the recording for call ${c.id} at ${c.provider} ` +
          `(${c.recordingUrl}). The lead row is being deleted anyway — that audio must be ` +
          `removed by hand.`,
      );
    }
  }

  await prisma.lead.delete({ where: { id: leadId } });
  await writeAudit({
    actorId: user.id, actorEmail: user.email, action: "lead.permanentDelete",
    entityType: "lead", entityId: leadId, oldValue: `${lead.name} (${lead.phone})`,
  });
  logger.info(`Lead ${leadId} permanently deleted by ${user.email ?? "?"}`);
  revalidatePath("/leads/deleted");
  return { ok: true };
}

/// Add a staff note / comment to a lead (§notes). Anyone who works the lead (and can
/// access it under the ownership scope) may comment. The author's name is snapshotted
/// so attribution survives if the login is later removed.
export async function addLeadComment(
  leadId: string,
  body: string,
): Promise<{ ok: boolean; error?: string }> {
  const user = await requireCapability("leads.comment");
  if (!(await userCanAccessLead(user, leadId))) return { ok: false, error: "Not found" };

  const text = body.trim().slice(0, COMMENT_MAX);
  if (!text) return { ok: false, error: "Comment can't be empty" };

  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { id: true } });
  if (!lead) return { ok: false, error: "Lead not found" };

  await prisma.leadComment.create({
    data: { leadId, authorId: user.id, authorName: user.name ?? user.email ?? null, body: text },
  });
  await syncLeadRemark(leadId);
  await writeAudit({
    actorId: user.id, actorEmail: user.email, action: "lead.comment.add",
    entityType: "lead", entityId: leadId,
  });
  logger.info(`Comment added to lead ${leadId} by ${user.email ?? "?"}`);
  revalidatePath("/leads");
  revalidatePath(`/leads/${leadId}`);
  return { ok: true };
}

/// Delete a lead comment (§notes). The author may delete their own; a manager (all-leads
/// scope) may delete anyone's.
export async function deleteLeadComment(
  commentId: string,
): Promise<{ ok: boolean; error?: string }> {
  const user = await requireCapability("leads.comment");

  const comment = await prisma.leadComment.findUnique({
    where: { id: commentId },
    select: { id: true, leadId: true, authorId: true },
  });
  if (!comment) return { ok: false, error: "Comment not found" };
  if (!(await userCanAccessLead(user, comment.leadId))) return { ok: false, error: "Not found" };

  const isAuthor = !!comment.authorId && comment.authorId === user.id;
  const isManager = leadScope(user.role ?? "") === "all";
  if (!isAuthor && !isManager) return { ok: false, error: "You can only delete your own comments" };

  await prisma.leadComment.delete({ where: { id: commentId } });
  await syncLeadRemark(comment.leadId);
  await writeAudit({
    actorId: user.id, actorEmail: user.email, action: "lead.comment.delete",
    entityType: "lead", entityId: comment.leadId, meta: { commentId },
  });
  revalidatePath("/leads");
  revalidatePath(`/leads/${comment.leadId}`);
  return { ok: true };
}

/// Pin / unpin a patient flag from the lead page (§3.2). Anyone who can edit this lead's
/// details or tag may, on a lead they can see — a telecaller flags their own patients.
export async function setLeadFlag(leadId: string, flagId: string, on: boolean): Promise<{ ok: boolean; error?: string }> {
  const user = await requireUser();
  await ensurePermissions();
  if (!can(user.role, "leads.edit") && !can(user.role, "leads.editTag")) {
    return { ok: false, error: "You don't have permission for that" };
  }
  if (!(await userCanAccessLead(user, leadId))) return { ok: false, error: "You don't have access to this lead" };
  if (!(await getBoolSetting(PATIENT_FLAGS_ENABLED))) return { ok: false, error: "Patient flags are switched off" };
  try {
    const res = await applyPatientFlag({ leadId, flagId, on, actor: { id: user.id, email: user.email } });
    if (res.ok) revalidatePath(`/leads/${leadId}`);
    return res;
  } catch (err) {
    logger.error(`setLeadFlag failed: ${String(err)}`);
    return { ok: false, error: "Could not update the flag" };
  }
}
