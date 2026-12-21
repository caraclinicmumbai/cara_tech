// What a duplicate-lead merge would destroy (§3.1.1). `mergeDuplicateLead` moves only calls
// and messages onto the original, then deletes the duplicate — and these rows are deleted
// with it (onDelete: Cascade). A duplicate holding any of them is refused, never merged.
import { prisma } from "@/lib/prisma";

/// Human-readable counts of what deleting this lead would take with it; empty = safe.
export async function mergeWouldDelete(leadId: string): Promise<string[]> {
  const held = await prisma.lead.findUnique({
    where: { id: leadId },
    select: {
      _count: {
        select: {
          quotes: true,
          appointments: true,
          postSalesJourneys: true,
          consents: true,
          credits: true,
          intakeResponses: true,
          treatmentPlans: true,
        },
      },
    },
  });
  const c = held?._count;
  if (!c) return [];
  return [
    c.quotes && `${c.quotes} quote(s)`,
    c.appointments && `${c.appointments} appointment(s)`,
    c.postSalesJourneys && `${c.postSalesJourneys} post-sales journey(s)`,
    c.consents && `${c.consents} consent record(s)`,
    c.credits && `${c.credits} credit(s)`,
    c.intakeResponses && `${c.intakeResponses} intake form(s)`,
    c.treatmentPlans && `${c.treatmentPlans} treatment plan(s)`,
  ].filter((v): v is string => !!v);
}
