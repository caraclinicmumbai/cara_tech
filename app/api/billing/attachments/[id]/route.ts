// A money evidence file — a lender's Delivery Order or a payment slip (§3.4 PAY02,
// PAY08). Staff with `billing.prepaid.view` only; viewed inline, never cached by shared
// caches. `nosniff` + a fixed type list (enforced at upload) keep an uploaded file from
// being served as anything but the PDF/image it claimed to be.
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { currentUser } from "@/lib/authz";
import { can } from "@/lib/rbac";
import { ensurePermissions } from "@/lib/permissions";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await currentUser();
  await ensurePermissions();
  if (!user || !can(user.role, "billing.prepaid.view")) return new NextResponse("Forbidden", { status: 403 });
  const { id } = await params;
  const a = await prisma.billingAttachment.findUnique({ where: { id }, select: { bytes: true, mime: true, fileName: true } });
  if (!a) return new NextResponse("Not found", { status: 404 });
  const name = a.fileName.replace(/[^\w.\- ]/g, "_");
  return new NextResponse(Buffer.from(a.bytes), {
    headers: {
      "Content-Type": a.mime,
      "Content-Disposition": `inline; filename="${name}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
