import Link from "next/link";
import { requireCapability } from "@/lib/authz";
import { prisma } from "@/lib/prisma";
import { packagesForLead } from "@/lib/billing/packages";
import { phoneFor } from "@/lib/phoneMask";

export const dynamic = "force-dynamic";

// Find a patient's packages (§3.4 PKG05). For the clinical team as much as the desk:
// sessions left, booked and used — no payment details here.
export default async function PatientPackagesPage({ searchParams }: { searchParams: Promise<{ [k: string]: string | string[] | undefined }> }) {
  const user = await requireCapability("billing.package.view");
  const sp = await searchParams;
  const q = typeof sp.q === "string" ? sp.q.trim() : "";
  const digits = q.replace(/\D/g, "");
  const leads =
    q.length >= 2
      ? await prisma.lead.findMany({
          where: {
            deletedAt: null,
            patientPackages: { some: {} },
            OR: [{ name: { contains: q, mode: "insensitive" } }, ...(digits.length >= 4 ? [{ phone: { contains: digits.slice(-10) } }] : [])],
          },
          take: 20,
          select: { id: true, name: true, phone: true },
        })
      : await prisma.lead.findMany({ where: { deletedAt: null, patientPackages: { some: { status: { not: "stopped" } } } }, orderBy: { updatedAt: "desc" }, take: 20, select: { id: true, name: true, phone: true } });
  const rows = await Promise.all(leads.map(async (l) => ({ lead: l, pkgs: await packagesForLead(l.id) })));
  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <div className="cara-eyebrow">Billing</div>
        <h1 className="cara-title">Patient packages</h1>
        <p className="cara-note">Sessions bought, booked, used and left. A session is used only when a clinician signs the treatment off.</p>
      </div>
      <div className="cara-card space-y-3 p-5">
        <form action="/billing/patient-packages">
          <input name="q" defaultValue={q} placeholder="Patient name or phone" className="cara-input w-80!" />
        </form>
        {rows.length === 0 && <p className="cara-note">{q ? "No patient with a package matches." : "No active packages yet."}</p>}
        {rows.map(({ lead, pkgs }) => (
          <div key={lead.id} className="space-y-1 border-t border-black/10 pt-2 dark:border-white/10">
            <div className="font-medium">
              {lead.name} <span className="cara-note">{phoneFor(user.role, lead.phone)}</span>
            </div>
            {pkgs.map((p) => (
              <div key={p.id} className="text-sm">
                <Link href={`/billing/patient-packages/${p.id}`} className="underline">
                  {p.name}
                </Link>{" "}
                <span className="cara-note">
                  · {p.status === "active" ? (p.expired ? "expired" : `valid until ${p.validUntil ?? "—"}`) : p.status.replace("_", " ")} ·{" "}
                  {p.items.map((i) => `${i.name}: ${i.available} left, ${i.reserved} booked, ${i.consumed} used`).join(" · ")}
                </span>
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
