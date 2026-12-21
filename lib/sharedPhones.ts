// Phone numbers shared by more than one lead, for a person to review (/leads/shared-numbers).
//
// The same number on two leads is either the same patient entered twice or two people
// who share a phone — family members often do, and a match on the number alone can't
// tell them apart. Merging the wrong pair would combine two people's quotes, money and
// medical notes, so this only records a person's verdict per number. It never changes a
// lead; merging stays a separate, deliberate step.
//
// Numbers are compared by their last 10 digits, so "+91 98765 43210" and "9876543210"
// are one number. Deleted leads are left out.
import { prisma } from "@/lib/prisma";
import { writeAudit } from "@/lib/audit";

export const REVIEW_VERDICTS = {
  same_person: "Same person",
  different_people: "Different people",
} as const;
export type ReviewVerdict = keyof typeof REVIEW_VERDICTS;

/// to_review: never reviewed · changed: a lead joined or left since the review.
export type GroupState = "to_review" | "changed" | ReviewVerdict;

export type SharedLead = {
  id: string;
  name: string;
  phone: string;
  source: string | null;
  stage: string;
  createdAt: Date;
  owner: string | null;
  quotes: number;
  appointments: number;
  hasMoney: boolean;
  /// Intake already flagged it as a duplicate of another lead in this group.
  markedDuplicate: boolean;
};

export type SharedGroup = {
  key: string;
  leads: SharedLead[];
  state: GroupState;
  review: { verdict: ReviewVerdict; note: string | null; reviewedAt: Date; reviewedBy: string | null } | null;
};

export function phoneKey(phone: string): string {
  return phone.replace(/\D/g, "").slice(-10);
}

export async function sharedPhoneGroups(): Promise<SharedGroup[]> {
  const keyed = await prisma.$queryRaw<{ key: string; ids: string[] }[]>`
    SELECT right(regexp_replace(phone, '\\D', '', 'g'), 10) AS key, array_agg(id ORDER BY "createdAt") AS ids
    FROM "Lead"
    WHERE "deletedAt" IS NULL AND length(regexp_replace(phone, '\\D', '', 'g')) >= 10
    GROUP BY 1
    HAVING count(*) > 1
    ORDER BY count(*) DESC, 1`;
  if (keyed.length === 0) return [];

  const ids = keyed.flatMap((k) => k.ids);
  const [leads, reviews] = await Promise.all([
    prisma.lead.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        name: true,
        phone: true,
        source: true,
        stage: true,
        createdAt: true,
        duplicateOfId: true,
        assignedRep: { select: { name: true } },
        _count: {
          select: {
            quotes: true,
            appointments: true,
            payments: true,
            deliveryOrders: true,
            billingInvoices: true,
            patientPackages: true,
            billingPreviews: true,
          },
        },
      },
    }),
    prisma.phoneGroupReview.findMany({ where: { phoneKey: { in: keyed.map((k) => k.key) } } }),
  ]);
  const reviewers = new Map(
    (
      await prisma.user.findMany({
        where: { id: { in: reviews.map((r) => r.reviewedById).filter((v): v is string => !!v) } },
        select: { id: true, name: true, email: true },
      })
    ).map((u) => [u.id, u.name ?? u.email]),
  );
  const leadById = new Map(leads.map((l) => [l.id, l]));
  const reviewByKey = new Map(reviews.map((r) => [r.phoneKey, r]));

  return keyed.map(({ key, ids: groupIds }) => {
    const group = groupIds.map((id) => leadById.get(id)!).filter(Boolean);
    const inGroup = new Set(groupIds);
    const r = reviewByKey.get(key);
    const same = !!r && r.leadIds.length === groupIds.length && r.leadIds.every((id) => inGroup.has(id));
    return {
      key,
      leads: group.map((l) => {
        const c = l._count;
        return {
          id: l.id,
          name: l.name,
          phone: l.phone,
          source: l.source,
          stage: l.stage,
          createdAt: l.createdAt,
          owner: l.assignedRep?.name ?? null,
          quotes: c.quotes,
          appointments: c.appointments,
          hasMoney: c.payments + c.deliveryOrders + c.billingInvoices + c.patientPackages + c.billingPreviews > 0,
          markedDuplicate: !!l.duplicateOfId && inGroup.has(l.duplicateOfId),
        };
      }),
      state: !r ? "to_review" : same ? (r.verdict as ReviewVerdict) : "changed",
      review: r
        ? {
            verdict: r.verdict as ReviewVerdict,
            note: r.note,
            reviewedAt: r.reviewedAt,
            reviewedBy: r.reviewedById ? (reviewers.get(r.reviewedById) ?? null) : null,
          }
        : null,
    };
  });
}

/// Record (or replace) the verdict for one number. The group is re-read here, not taken
/// from the screen, so the review covers exactly the leads that share it now.
export async function reviewPhoneGroup(input: {
  key: string;
  verdict: ReviewVerdict;
  note: string | null;
  actor: { id: string | null; email: string | null };
}): Promise<void> {
  if (!/^\d{10}$/.test(input.key)) throw new Error("Not a phone number");
  if (!(input.verdict in REVIEW_VERDICTS)) throw new Error("Unknown verdict");
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Lead"
    WHERE "deletedAt" IS NULL AND right(regexp_replace(phone, '\\D', '', 'g'), 10) = ${input.key}`;
  if (rows.length < 2) throw new Error("This number is no longer shared by several leads");
  const leadIds = rows.map((r) => r.id);
  const note = input.note?.trim().slice(0, 500) || null;
  const before = await prisma.phoneGroupReview.findUnique({ where: { phoneKey: input.key } });
  await prisma.phoneGroupReview.upsert({
    where: { phoneKey: input.key },
    create: { phoneKey: input.key, verdict: input.verdict, leadIds, note, reviewedById: input.actor.id },
    update: { verdict: input.verdict, leadIds, note, reviewedById: input.actor.id, reviewedAt: new Date() },
  });
  await writeAudit({
    actorId: input.actor.id,
    actorEmail: input.actor.email,
    action: "lead.sharedPhone.review",
    entityType: "phone_group",
    // The masked tail only: the audit log is readable by roles without leads.viewPhone.
    entityId: `…${input.key.slice(-3)}`,
    oldValue: before?.verdict ?? null,
    newValue: input.verdict,
    meta: { leadIds, note },
  });
}

/// Take a verdict back (it was recorded by mistake). The number returns to "to review".
export async function clearPhoneGroupReview(key: string, actor: { id: string | null; email: string | null }): Promise<void> {
  const before = await prisma.phoneGroupReview.findUnique({ where: { phoneKey: key } });
  if (!before) return;
  await prisma.phoneGroupReview.delete({ where: { phoneKey: key } });
  await writeAudit({
    actorId: actor.id,
    actorEmail: actor.email,
    action: "lead.sharedPhone.review",
    entityType: "phone_group",
    entityId: `…${key.slice(-3)}`,
    oldValue: before.verdict,
    newValue: null,
    meta: { leadIds: before.leadIds, cleared: true },
  });
}
