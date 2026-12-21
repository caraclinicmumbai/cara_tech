import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { StageSelect } from "@/components/StageSelect";
import { TagField } from "@/components/TagField";
import { WhatsAppChat } from "@/components/WhatsAppChat";
import { CallButton } from "@/components/CallButton";
import { WhatsAppCallButton } from "@/components/WhatsAppCallButton";
import { MergeLeadButton } from "@/components/MergeLeadButton";
import { QuotesPanel } from "@/components/QuotesPanel";
import { isServiceWindowOpen, leadIdsSharingPhone } from "@/lib/messages";
import { formatIst, formatIstDate, istDateTimeLocal } from "@/lib/datetime";
import { FollowUpField } from "@/components/FollowUpField";
import { FollowUpList } from "@/components/FollowUpList";
import { BackToLeads } from "@/components/BackToLeads";
import { currentUser, canSeeLead } from "@/lib/authz";
import { phoneFor } from "@/lib/phoneMask";
import { can, leadScope } from "@/lib/rbac";
import { summariseQuotes } from "@/lib/quotes";
import { getPipeline } from "@/lib/pipeline";
import { listCatalogGroups } from "@/lib/catalog";
import { listInvoicesForQuotes } from "@/lib/invoices";
import { resolveQuoteDocTemplate } from "@/lib/whatsappTemplates";
import { getCreditState } from "@/lib/branchCredit";
import { readLeadTimeline, readLeadHistory } from "@/lib/audit";
import { leadSchedulingTimeline } from "@/lib/scheduling/leadTimeline";
import { istDateKey } from "@/lib/scheduling/time";
import {
  listActiveGrants,
  recentHandoverForViewer,
  type HandedOverNotice,
} from "@/lib/leadOwnership";
import { LeadOwnershipPanel } from "@/components/LeadOwnershipPanel";
import { LeadEditForm } from "@/components/LeadEditForm";
import { LeadNameField } from "@/components/LeadNameField";
import { AuditTable } from "@/components/AuditTable";
import { RecordViewLogger } from "@/components/RecordViewLogger";
import { LeadQueueNav } from "@/components/LeadQueueNav";
import { getLeadCampaign } from "@/lib/campaigns/enrollments";
import { LeadCampaignCard } from "@/components/LeadCampaignCard";
import { LeadMoneyCard } from "@/components/billing/LeadMoneyCard";
import { LeadComments } from "@/components/LeadComments";
import { LeadFlagsField } from "@/components/LeadFlagsField";
import { getBoolSetting } from "@/lib/settings";
import { PATIENT_FLAGS_ENABLED } from "@/lib/scheduling/toggles";
import { pendingFollowUps } from "@/lib/followups";
import { callOutcomeLabel } from "@/lib/clickToCallLog";
import { callTypeLabel, isInboundCallType } from "@/lib/inboundCallLog";
import { ASSIGNABLE_REP } from "@/lib/salesReps";

export const dynamic = "force-dynamic";

const SOURCE_LABELS: Record<string, string> = {
  web_form: "Website",
  facebook: "Facebook",
  instagram: "Instagram",
  google: "Google",
  referral: "Referral",
  manual: "Manual",
  walk_in: "Walk-in",
  whatsapp: "WhatsApp",
};

function Pill({ children }: { children: React.ReactNode }) {
  return (
    <span className="rounded-full bg-black/5 px-2 py-0.5 text-xs dark:bg-white/10">
      {children}
    </span>
  );
}

function Field({
  label,
  value,
  className,
  inline,
}: {
  label: string;
  value: React.ReactNode;
  /// Extra classes on the cell — used to let a field span the whole grid row.
  className?: string;
  /// Label beside the value instead of above it, so the field is one line tall.
  inline?: boolean;
}) {
  return (
    <div
      className={`${inline ? "flex flex-wrap items-center gap-x-3 gap-y-1" : "space-y-0.5"} ${
        className ?? ""
      }`}
    >
      <dt className="text-xs uppercase tracking-wide text-black/40 dark:text-white/40">
        {label}
      </dt>
      <dd className="text-sm">{value || "—"}</dd>
    </div>
  );
}

/// Shown to the counsellor who just handed a lead away, in place of the 404 their
/// own action would otherwise produce.
function HandedOverPage({ notice }: { notice: HandedOverNotice }) {
  return (
    <div className="mx-auto max-w-lg space-y-4 py-16 text-center">
      <h1 className="text-xl font-semibold">
        {notice.leadName} is now with {notice.toRepName}
      </h1>
      <p className="text-sm text-black/55 dark:text-white/55">
        You handed this lead over on {formatIst(notice.at)}, so it&apos;s left your list and you
        no longer have access to it.
        {notice.reason ? ` Reason given: “${notice.reason}”.` : ""}
      </p>
      <p className="text-sm text-black/55 dark:text-white/55">
        {notice.toRepName} has been notified. Ask a manager if you need it back or need
        temporary access to keep working on it.
      </p>
      <Link
        href="/leads"
        className="inline-block rounded bg-foreground px-4 py-2 text-sm font-medium text-background"
      >
        Back to leads
      </Link>
    </div>
  );
}

export default async function LeadDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;

  const lead = await prisma.lead.findUnique({
    where: { id },
    include: {
      calls: { orderBy: { createdAt: "desc" }, include: { handledBy: { select: { name: true } } } },
      // The original's counsellor is shown on the merge control — merging hands the
      // patient back to them (§3.1.1).
      duplicateOf: { include: { assignedRep: { select: { name: true } } } },
      duplicates: { orderBy: { createdAt: "desc" } },
      messages: { orderBy: { createdAt: "asc" } },
      assignedRep: true,
      // Branch name feeds the WhatsApp template auto-fill (a {{clinic}} slot).
      branch: { select: { name: true } },
      quotes: { orderBy: { createdAt: "desc" }, include: { ownerRep: { select: { name: true } } } },
      // Active grants — makes the ownership scope check (canSeeLead) honour a covering
      // colleague, and feeds the ownership panel.
      accessGrants: { where: { revokedAt: null }, select: { granteeId: true, revokedAt: true, expiresAt: true } },
    },
  });

  if (!lead) notFound();

  // Ownership scope (§3.1 RBAC): front-desk/telecaller may only open their own
  // leads. Treat others as not found rather than leaking the record's existence.
  const viewer = await currentUser();
  if (!viewer) notFound();
  if (!canSeeLead(viewer, lead)) {
    // …with one exception: the person who JUST handed this lead over. They lost
    // access by their own action a second ago, and a 404 reads like the app broke.
    // Tell them where the lead went (§handover). Everyone else still gets not-found.
    const handed = await recentHandoverForViewer(lead.id, viewer);
    if (handed) return <HandedOverPage notice={handed} />;
    notFound();
  }

  // §leads.viewPhone — a role without it sees masked numbers everywhere on this page,
  // including the props handed to client components (they ride in the RSC payload).
  const shownPhone = phoneFor(viewer.role, lead.phone);
  const shownAltPhone = lead.alternatePhone ? phoneFor(viewer.role, lead.alternatePhone) : null;

  // §whatsapp — the conversation belongs to the NUMBER, not to this record. Where a
  // patient has been filed more than once, every record shows the one complete thread
  // (inbound replies are routed to the oldest record, so the others used to look
  // silent). `sharedLeadIds` always contains this lead.
  const sharedLeadIds = await leadIdsSharingPhone(lead.id);
  const sharedThread = sharedLeadIds.length > 1;
  const threadMessages = sharedThread
    ? await prisma.message.findMany({
        where: { leadId: { in: sharedLeadIds } },
        orderBy: { createdAt: "asc" },
      })
    : lead.messages;
  // The other records for this person, so the counsellor can see them and merge.
  const samePhoneLeads = sharedThread
    ? await prisma.lead.findMany({
        where: { id: { in: sharedLeadIds.filter((x) => x !== lead.id) } },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          name: true,
          createdAt: true,
          stage: true,
          assignedRep: { select: { name: true } },
        },
      })
    : [];

  const windowOpen = await isServiceWindowOpen(lead.id);
  const canViewQuotes = can(viewer.role, "quotes.view");
  const canManageQuotes = can(viewer.role, "quotes.manage");
  // The internal history summary carries call transcripts, so it needs `calls.view`
  // on top of `quotes.view` — matching the route that serves it.
  const canViewQuoteHistory = canViewQuotes && can(viewer.role, "calls.view");
  const quoteSummary = summariseQuotes(lead.quotes);
  // Assignable owners for the per-quote owner picker (active, non-sales-head, with a login).
  const quoteReps = canManageQuotes
    ? await prisma.salesRep.findMany({
        where: ASSIGNABLE_REP,
        select: { id: true, name: true },
        orderBy: { name: "asc" },
      })
    : [];
  // Treatment catalog for the quote picker (Services + Packages, grouped by category).
  const catalog = canManageQuotes ? await listCatalogGroups() : [];
  // §billing — the invoices behind each quote (what makes it converted, and which
  // branch earns the credit), plus the branch list for an Admin recording one by hand.
  const quoteInvoices = canViewQuotes
    ? await listInvoicesForQuotes(lead.quotes.map((q) => q.id))
    : new Map();
  // Can a quote go out while the 24h window is shut? That needs an approved
  // document-header template, resolved from the WABA (§quote lifecycle) rather than
  // from an env var that has to be remembered per environment.
  const quoteDocTemplate = canManageQuotes ? !!(await resolveQuoteDocTemplate()) : false;
  // §branch credit — who holds the credit for each quote and any dispute on it.
  const creditState = canViewQuotes ? await getCreditState(lead.quotes.map((q) => q.id)) : new Map();
  const invoiceBranches = can(viewer.role, "settings.manage")
    ? await prisma.branch.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: { name: "asc" } })
    : [];

  // ── Ownership & access (§handover) ──
  const isManagerScope = leadScope(viewer.role) === "all";
  const canHandover = can(viewer.role, "leads.handover") && (isManagerScope || viewer.salesRepId === lead.assignedRepId);
  const canGrant = can(viewer.role, "leads.grantAccess");
  const [handoverReps, granteeUsers, activeGrants, ownershipHistory] = await Promise.all([
    canHandover
      ? prisma.salesRep.findMany({
          where: ASSIGNABLE_REP,
          select: { id: true, name: true, team: true, branchId: true, branch: { select: { name: true } } },
          orderBy: { name: "asc" },
        })
      : Promise.resolve([]),
    canGrant
      ? prisma.user.findMany({
          where: { role: { in: ["front_desk", "telecaller", "branch_manager", "sales_head"] } },
          select: { id: true, name: true, email: true },
          orderBy: { createdAt: "asc" },
        })
      : Promise.resolve([]),
    listActiveGrants(lead.id),
    readLeadTimeline(lead.id),
  ]);
  const canEditLead = can(viewer.role, "leads.edit");
  // §3.2 patient flags: every flag the clinic defined, with the ones this patient carries on.
  const flagOptions = (await getBoolSetting(PATIENT_FLAGS_ENABLED))
    ? await prisma.flagDefinition
        .findMany({
          where: { active: true },
          orderBy: { sortOrder: "asc" },
          select: { id: true, label: true, description: true, icon: true, tone: true, leadFlags: { where: { leadId: lead.id }, select: { flagId: true } } },
        })
        .then((defs) => defs.map(({ leadFlags, ...d }) => ({ ...d, on: leadFlags.length > 0 })))
    : [];
  const canCall = can(viewer.role, "leads.call");
  // Follow-up campaign (§follow-up): the lead's active/most-recent enrollment + who may stop it.
  const leadCampaign = await getLeadCampaign(lead.id);
  const canManageCampaigns = can(viewer.role, "campaigns.manage");
  // Appointment events are audited against the appointment; readLeadHistory folds them in.
  // Phone edits record the old and new number; mask them like the rest of the page.
  const changeHistory = (await readLeadHistory(lead.id)).map((e) =>
    e.field === "phone" || e.field === "alternatePhone"
      ? {
          ...e,
          oldValue: e.oldValue == null ? e.oldValue : phoneFor(viewer.role, e.oldValue),
          newValue: e.newValue == null ? e.newValue : phoneFor(viewer.role, e.newValue),
        }
      : e,
  );
  // §3 (3.1/3.3) — the patient's visits, plans and intake forms.
  const scheduling = can(viewer!.role, "appointments.view") ? await leadSchedulingTimeline(lead.id, viewer!) : null;
  // Staff notes / comments (§notes). Author or a manager (all-leads scope) may delete.
  const pipeline = await getPipeline();
  const canComment = can(viewer.role, "leads.comment");
  const comments = await prisma.leadComment.findMany({
    where: { leadId: lead.id },
    orderBy: { createdAt: "desc" },
  });
  const commentViews = comments.map((c) => ({
    id: c.id,
    authorName: c.authorName,
    body: c.body,
    createdAt: formatIst(c.createdAt),
    canDelete: canComment && (c.authorId === viewer.id || isManagerScope),
  }));
  // Follow-up (§follow-up roadmap): the roadmap still schedules the steps, but the
  // lead page shows only WHEN the next one is due — the interactive panel was more
  // machinery than the desk wanted. The steps remain the source of that date (and of
  // the leads table's Follow up column).
  const followUps = await pendingFollowUps(lead.id);
  // The soonest is the lead's next follow-up (the leads table's date); any others are
  // extra ones staff added, listed under it.
  const nextFollowUp = followUps[0] ?? null;
  const ownershipReps = handoverReps.map((r) => ({ id: r.id, name: r.name, team: r.team, branchId: r.branchId, branchName: r.branch?.name ?? null }));
  const granteeOptions = granteeUsers
    .filter((u) => u.id !== viewer.id)
    .map((u) => ({ id: u.id, label: u.name ? `${u.name} (${u.email})` : u.email }));

  return (
    <div className="space-y-8">
      <RecordViewLogger entityType="lead" entityId={lead.id} />
      <div className="flex flex-wrap items-center gap-3">
        <BackToLeads className="text-sm text-black/50 hover:underline dark:text-white/50">
          ← Leads
        </BackToLeads>
        {/* §leads table — step to the next lead in the filtered list without going back
            to re-apply the filter. Renders nothing unless this lead came from one. */}
        <div className="min-w-0 flex-1">
          <LeadQueueNav leadId={lead.id} />
        </div>
      </div>

      <section className="space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <LeadNameField
            leadId={lead.id}
            name={lead.name}
            phone={shownPhone}
            email={lead.email}
            interest={lead.interest}
            canEdit={canEditLead}
          />
          <span className="font-mono text-xs text-black/50 dark:text-white/50" title="Patient ID">
            {lead.uhid}
          </span>
          <Pill>{lead.status}</Pill>
          <StageSelect
            leadId={lead.id}
            stage={lead.stage}
            options={pipeline.leadStages.map((s) => ({ key: s.key, label: s.label, color: s.color }))}
          />
          {canViewQuotes && lead.quotes.length > 0 && (
            <span className="rounded-full bg-black/5 px-2 py-0.5 text-xs text-black/60 dark:bg-white/10 dark:text-white/60">
              {quoteSummary.label}
            </span>
          )}
        </div>
        <LeadFlagsField
          leadId={lead.id}
          flags={flagOptions}
          canEdit={can(viewer.role, "leads.edit") || can(viewer.role, "leads.editTag")}
        />

        {lead.optedOut && (
          <div className="cara-notice is-bad">
            <span className="font-medium">Opted out — all outreach suppressed.</span>
            {lead.optedOutReason ? ` ${lead.optedOutReason}.` : ""}
            {lead.optedOutAt ? ` (${formatIst(lead.optedOutAt)})` : ""}
          </div>
        )}

        {lead.needsHandover && (
          <div className="cara-notice is-violet">
            <span className="font-medium">Handover to sales.</span>
            {lead.handoverReason ? ` ${lead.handoverReason}.` : ""}
            {lead.assignedRep ? ` Assigned to ${lead.assignedRep.name}.` : ""}
            {lead.handoverAt ? ` (${formatIst(lead.handoverAt)})` : ""}
          </div>
        )}

        {/* Manual rep call — shown for any lead the viewer can call (incl. brand-new
            unassigned leads and opted-out ones). The callLeadAndRecord action falls
            back to an active rep when the lead has no assignee; opt-out only
            suppresses AUTOMATED calls, a human rep may still dial back. */}
        {canCall && (
          <div className="space-y-1">
            <CallButton leadId={lead.id} />
            <WhatsAppCallButton leadId={lead.id} leadName={lead.name} />
            {lead.optedOut && !lead.assignedRep && (
              <p className="text-xs text-black/40 dark:text-white/40">
                Manual call — automated outreach stays suppressed for this opted-out lead.
              </p>
            )}
          </div>
        )}

        {lead.stage === "lost" && (
          <div className="cara-notice is-bad">
            <span className="font-medium">Marked lost.</span>
            {lead.lostTag ? ` Reason: ${lead.lostTag}.` : ""}
            {lead.lostReason ? ` Review: ${lead.lostReason}.` : ""}
            {lead.lostAt ? ` (${formatIst(lead.lostAt)})` : ""}
          </div>
        )}

        {lead.heldForReview && (
          <div className="cara-notice is-warn">
            <span className="font-medium">Held for review</span> — no AI call was placed.
            {lead.heldReason ? ` ${lead.heldReason}.` : ""}
            {lead.heldAt ? ` (${formatIst(lead.heldAt)})` : ""} Vet this lead before contacting.
          </div>
        )}

        {lead.duplicateOf && (
          <div className="cara-notice is-warn space-y-2">
            <div>
              <span className="font-medium">Possible duplicate</span> of an existing lead —{" "}
              <Link href={`/leads/${lead.duplicateOf.id}`} className="font-medium underline">
                {lead.duplicateOf.name} ({lead.duplicateOf.uhid}, {phoneFor(viewer.role, lead.duplicateOf.phone)})
              </Link>
              . No AI call was placed; review/merge before contacting.
              {lead.duplicateOf.assignedRep ? (
                <>
                  {" "}
                  That record is with{" "}
                  <span className="font-medium">{lead.duplicateOf.assignedRep.name}</span>.
                </>
              ) : null}
            </div>
            <MergeLeadButton
              leadId={lead.id}
              originalName={lead.duplicateOf.name}
              originalOwnerName={lead.duplicateOf.assignedRep?.name ?? null}
              currentOwnerName={lead.assignedRep?.name ?? null}
            />
          </div>
        )}

        {lead.duplicates.length > 0 && (
          <div className="rounded border border-black/15 bg-black/5 px-3 py-2 text-sm dark:border-white/20 dark:bg-white/5">
            {lead.duplicates.length} later enquir{lead.duplicates.length === 1 ? "y" : "ies"} matched this record:{" "}
            {lead.duplicates.map((d, i) => (
              <span key={d.id}>
                {i > 0 && ", "}
                <Link href={`/leads/${d.id}`} className="underline">
                  {d.name}
                </Link>
              </span>
            ))}
          </div>
        )}

        {lead.callbackAt && (
          <div className="cara-notice is-info">
            <span className="font-medium">Follow-up requested</span> for{" "}
            {formatIst(lead.callbackAt)} — auto-retries cancelled, a call is scheduled for this time.
          </div>
        )}

        {leadCampaign && <LeadCampaignCard campaign={leadCampaign} canStop={canManageCampaigns} />}

        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
          {/* Its own full-width row, at the top: the date is the prompt the whole desk
              works from, and it needs the width to stay one line tall. */}
          <Field
            label="Follow Up"
            inline
            className="col-span-2 sm:col-span-3"
            value={
              <span className="flex flex-col gap-1.5">
              <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                {/* Editable for anyone who works this lead (§follow-up). Keyed on the step
                    and its date so the field reloads when a different follow-up becomes
                    the next one. */}
                {canEditLead ? (
                  <FollowUpField
                    key={nextFollowUp ? `${nextFollowUp.id}:${nextFollowUp.dueAt.getTime()}` : "none"}
                    leadId={lead.id}
                    dueAtLocal={nextFollowUp ? istDateTimeLocal(nextFollowUp.dueAt) : ""}
                    title={nextFollowUp?.title ?? null}
                    overdue={!!nextFollowUp?.overdue}
                  />
                ) : nextFollowUp ? (
                  <span className={nextFollowUp.overdue ? "txt-bad" : ""} title={nextFollowUp.title}>
                    {formatIstDate(nextFollowUp.dueAt)} · {nextFollowUp.title}
                    {nextFollowUp.overdue ? " (overdue)" : ""}
                  </span>
                ) : null}
                {/* What the patient themselves asked for, when they named a time. */}
                {lead.callbackAt ? (
                  <span className="text-xs text-black/45 dark:text-white/45">
                    Callback requested {formatIst(lead.callbackAt)}
                  </span>
                ) : null}
              </span>
              {canEditLead ? (
                <FollowUpList
                  leadId={lead.id}
                  next={nextFollowUp ? { id: nextFollowUp.id, when: formatIst(nextFollowUp.dueAt), title: nextFollowUp.title, overdue: nextFollowUp.overdue } : null}
                  later={followUps.slice(1).map((f) => ({ id: f.id, when: formatIst(f.dueAt), title: f.title, overdue: f.overdue }))}
                />
              ) : (
                followUps.slice(1).map((f) => (
                  <span key={f.id} className={`text-xs ${f.overdue ? "txt-bad" : "text-cara-muted"}`}>
                    Then {formatIst(f.dueAt)} · {f.title}
                  </span>
                ))
              )}
              </span>
            }
          />
          <Field label="Phone" value={shownPhone} />
          {shownAltPhone && <Field label="Alternate number" value={shownAltPhone} />}
          <Field label="Email" value={lead.email} />
          <Field
            label="Source"
            value={lead.source ? (SOURCE_LABELS[lead.source] ?? lead.source) : null}
          />
          <Field label="Treatment" value={lead.interest} />
          <Field label="Interest level" value={lead.interestLevel} />
          <Field
            label="Tag (asked for)"
            value={<TagField leadId={lead.id} tag={lead.tag} className="px-0" />}
          />
          <Field label="Campaign" value={lead.campaign} />
          <Field label="Ad ID" value={lead.adId} />
          <Field label="Created" value={formatIst(lead.createdAt)} />
          <Field label="Updated" value={formatIst(lead.updatedAt)} />
        </dl>

        {canEditLead && (
          <LeadEditForm
            leadId={lead.id}
            name={lead.name}
            phone={shownPhone}
            alternatePhone={shownAltPhone}
            email={lead.email}
            interest={lead.interest}
          />
        )}
      </section>

      <section className="space-y-4">
        <h2 className="text-lg font-semibold">Notes &amp; comments ({comments.length})</h2>
        <LeadComments leadId={lead.id} comments={commentViews} canComment={canComment} />
      </section>

      <section className="space-y-4">
        <h2 className="text-lg font-semibold">Ownership &amp; access</h2>
        <LeadOwnershipPanel
          leadId={lead.id}
          ownerName={lead.assignedRep?.name ?? "Unassigned"}
          ownerRepId={lead.assignedRepId}
          ownerBranchId={lead.assignedRep?.branchId ?? null}
          reps={ownershipReps}
          users={granteeOptions}
          activeGrants={activeGrants}
          history={ownershipHistory}
          canHandover={canHandover}
          canGrant={canGrant}
        />
      </section>

      {scheduling && (
        <section className="space-y-4">
          <h2 className="text-lg font-semibold">
            Appointments &amp; treatment plans ({scheduling.appointments.length})
          </h2>
          {scheduling.appointments.length === 0 && scheduling.plans.length === 0 && scheduling.intake.length === 0 ? (
            <p className="rounded border border-black/10 px-3 py-6 text-center text-sm text-black/50 dark:border-white/15 dark:text-white/50">
              No appointments yet.
            </p>
          ) : (
            <div className="space-y-4">
              {scheduling.plans.map((p) => (
                <div key={p.id} className="rounded border border-black/10 p-3 text-sm dark:border-white/15">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link href={`/appointments/plans/${p.id}`} className="font-medium hover:underline">{p.name}</Link>
                    <span className="text-black/50 dark:text-white/50">
                      {p.done} of {p.total} sessions done · {p.status}
                    </span>
                    {p.needsReview && <span className="tag tag-tangerine">needs review</span>}
                  </div>
                  {p.next && (
                    <div className="mt-1 text-xs text-black/50 dark:text-white/50">
                      Next: {p.next.label}, from {formatIstDate(p.next.dueFrom)}
                      {p.next.booked ? " (booked)" : " (not booked yet)"}
                    </div>
                  )}
                </div>
              ))}
              {scheduling.appointments.length > 0 && (
                <div className="overflow-x-auto rounded border border-black/10 dark:border-white/15">
                  <table className="min-w-full text-sm">
                    <thead className="bg-black/5 text-left dark:bg-white/10">
                      <tr>
                        <th className="px-3 py-2">When</th>
                        <th className="px-3 py-2">Appointment</th>
                        <th className="px-3 py-2">Doctor</th>
                        <th className="px-3 py-2">Branch</th>
                        <th className="px-3 py-2">Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {scheduling.appointments.map((a) => (
                        <tr key={a.id} className="border-t border-black/5 dark:border-white/10">
                          <td className="whitespace-nowrap px-3 py-2">
                            <Link href={`/appointments?date=${istDateKey(a.startAt)}&branch=${a.branchId}`} className="hover:underline">
                              {formatIst(a.startAt)}
                            </Link>
                          </td>
                          <td className="px-3 py-2">{a.visible ? a.typeName : <span className="text-black/40 dark:text-white/40">Booked</span>}</td>
                          <td className="px-3 py-2">{a.doctorName ?? "—"}</td>
                          <td className="px-3 py-2">{a.branchName}</td>
                          <td className="px-3 py-2">
                            {a.statusLabel}
                            {a.cancelReason && <span className="text-xs text-black/50 dark:text-white/50"> — {a.cancelReason}</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {scheduling.intake.length > 0 && (
                <ul className="space-y-1 text-sm">
                  {scheduling.intake.map((r) => (
                    <li key={r.id}>
                      Intake form: {r.formName}, {formatIst(r.submittedAt)}
                      {r.redFlags > 0 && <span className="tag tag-tangerine ml-2">{r.redFlags} red flag{r.redFlags === 1 ? "" : "s"}</span>}
                      {r.canOpen && can(viewer!.role, "appointments.viewIntake") && (
                        <Link href={`/appointments/intake/${r.id}`} className="tone-link ml-2">View answers</Link>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>
      )}

      <section className="space-y-4">
        <h2 className="text-lg font-semibold">Change history</h2>
        <AuditTable entries={changeHistory} />
      </section>

      {can(viewer.role, "billing.prepaid.view") && <LeadMoneyCard leadId={lead.id} />}

      {canViewQuotes && (
        <section className="space-y-4">
          <div className="flex items-center gap-2">
            <h2 className="text-lg font-semibold">Quotes ({lead.quotes.length})</h2>
            <span className="text-sm text-black/50 dark:text-white/50">{quoteSummary.label}</span>
          </div>
          <QuotesPanel
            leadId={lead.id}
            canManage={canManageQuotes}
            canRecordInvoice={can(viewer.role, "settings.manage")}
            branches={invoiceBranches}
            canDisputeCredit={can(viewer.role, "quotes.disputeRaise")}
            canDecideDispute={can(viewer.role, "quotes.disputeDecide")}
            credit={Object.fromEntries(creditState)}
            canViewHistory={canViewQuoteHistory}
            windowOpen={windowOpen}
            templateConfigured={quoteDocTemplate}
            reps={quoteReps}
            catalog={catalog}
            statuses={pipeline.quoteStatuses.map((s) => ({ key: s.key, label: s.label, system: s.system, color: s.color }))}
            quotes={lead.quotes.map((q) => ({
              id: q.id,
              treatment: q.treatment,
              status: q.status,
              cycle: q.cycle,
              price: q.price,
              quantity: q.quantity,
              currency: q.currency,
              gstRate: q.gstRate,
              discountType: q.discountType,
              discountValue: q.discountValue,
              totalPayable: q.totalPayable,
              source: q.source,
              ownerRepId: q.ownerRepId,
              ownerName: q.ownerRep?.name ?? null,
              expiresAt: q.expiresAt?.toISOString() ?? null,
              convertedAt: q.convertedAt?.toISOString() ?? null,
              lockedAt: q.lockedAt?.toISOString() ?? null,
              createdAt: q.createdAt.toISOString(),
              invoices: quoteInvoices.get(q.id) ?? [],
            }))}
          />
        </section>
      )}

      <section className="space-y-4">
        <div className="flex items-center gap-2">
          <h2 className="text-lg font-semibold">WhatsApp</h2>
          <span
            className={`rounded-full px-2 py-0.5 text-xs ${
              windowOpen
                ? "tag tag-aqua"
                : "bg-black/5 text-black/50 dark:bg-white/10 dark:text-white/50"
            }`}
          >
            {windowOpen ? "24h window open" : "window closed"}
          </span>
        </div>

        {/* §whatsapp — this patient is filed more than once. WhatsApp has one
            conversation per number, so the thread below is the combined one; saying so
            explains why messages appear here that were never sent from this record. */}
        {samePhoneLeads.length > 0 && (
          <div className="cara-callout cara-callout-info space-y-2">
            <div>
              <strong>This number has {samePhoneLeads.length + 1} lead records.</strong> WhatsApp
              keeps one conversation per number, so the thread below is the whole
              conversation — replies land on whichever record is oldest, and every record
              shows them.
            </div>
            <ul className="space-y-1">
              {samePhoneLeads.map((d) => (
                <li key={d.id}>
                  <Link href={`/leads/${d.id}`} className="font-medium underline">
                    {d.name}
                  </Link>
                  <span className="ml-2 text-[12px] opacity-80">
                    {pipeline.stageLabel(d.stage)} · {d.assignedRep?.name ?? "unassigned"} · created{" "}
                    {formatIstDate(d.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
            <p className="text-[12px]">
              Merging them onto one record keeps quotes, calls and ownership in one place —
              open a duplicate and use its Merge control.
            </p>
          </div>
        )}

        <WhatsAppChat
          leadId={lead.id}
          windowOpen={windowOpen}
          optedOut={lead.optedOut}
          // Everything we know about the patient, so a template's {{n}} variables
          // are pre-filled instead of retyped (§3.1.3).
          leadContext={{
            name: lead.name,
            phone: shownPhone,
            interest: lead.interest,
            treatment: lead.tag,
            repName: lead.assignedRep?.name ?? null,
            branchName: lead.branch?.name ?? null,
            clinicName: process.env.CLINIC_NAME ?? "Cara Clinic",
          }}
          messages={threadMessages.map((m) => ({
            id: m.id,
            direction: m.direction,
            type: m.type,
            body: m.body,
            mediaId: m.mediaId,
            templateName: m.templateName,
            status: m.status,
            sentBy: m.sentBy,
            automated: m.automated,
            createdAt: m.createdAt.toISOString(),
            updatedAt: m.updatedAt.toISOString(),
          }))}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-lg font-semibold">Calls ({lead.calls.length})</h2>

        {lead.calls.length === 0 ? (
          <p className="rounded border border-black/10 px-3 py-6 text-center text-sm text-black/50 dark:border-white/15 dark:text-white/50">
            No calls yet for this lead.
          </p>
        ) : (
          <ul className="space-y-3">
            {lead.calls.map((call) => (
              <li
                key={call.id}
                className="rounded border border-black/10 p-4 dark:border-white/15"
              >
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
                  <span className="font-medium">{callTypeLabel(call.callType, call.outcome)}</span>
                  {(call.callType === "human_handover" ||
                    (isInboundCallType(call.callType) && call.handledBy)) && (
                    <span className="tag tag-blue">
                      Handled by {call.handledBy?.name ?? "—"}
                    </span>
                  )}
                  <span>Outcome: {callOutcomeLabel(call.outcome, call.createdAt)}</span>
                  <span>Sentiment: {call.sentiment ?? "—"}</span>
                  <span>Duration: {call.duration ? `${call.duration}s` : "—"}</span>
                  {typeof call.cqs === "number" && (
                    <span
                      title="Conversation Quality Score"
                      className={`rounded-full px-2 py-0.5 text-xs ${
                        call.cqs >= 75
                          ? "tag tag-aqua"
                          : call.cqs >= 50
                            ? "tag tag-citric"
                            : "tag tag-tangerine"
                      }`}
                    >
                      CQS {call.cqs}
                    </span>
                  )}
                  <span className="ml-auto text-black/50 dark:text-white/50">
                    {formatIst(call.createdAt)}
                  </span>
                </div>

                {call.recordingUrl && (
                  <audio
                    controls
                    preload="none"
                    className="mt-3 w-full"
                    src={`/api/twilio/recording/${call.id}`}
                  />
                )}

                {/* AI (ElevenLabs) call recording — fetched on demand from ElevenLabs. */}
                {!call.recordingUrl && call.elevenlabsId && (
                  <audio
                    controls
                    preload="none"
                    className="mt-3 w-full"
                    src={`/api/elevenlabs/recording/${call.id}`}
                  />
                )}

                {call.transcript ? (
                  <details className="mt-3 group">
                    <summary className="cursor-pointer text-sm text-black/60 hover:underline dark:text-white/60">
                      Transcript
                    </summary>
                    <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap rounded bg-black/5 p-3 text-xs leading-relaxed dark:bg-white/10">
                      {call.transcript}
                    </pre>
                  </details>
                ) : (
                  <p className="mt-3 text-xs text-black/40 dark:text-white/40">
                    No transcript captured.
                  </p>
                )}

                {call.elevenlabsId && (
                  <p className="mt-2 text-xs text-black/30 dark:text-white/30">
                    ElevenLabs ID: {call.elevenlabsId}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
