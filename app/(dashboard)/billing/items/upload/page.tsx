import Link from "next/link";
import { requireCapability } from "@/lib/authz";
import { uploadTemplate, UPLOAD_COLUMNS } from "@/lib/billing/upload";
import { ItemUpload } from "@/components/billing/ItemUpload";

export const dynamic = "force-dynamic";

export default async function BillingItemUploadPage() {
  await requireCapability("billing.master");
  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <Link href="/billing/items" className="cara-note underline">
          ← Services & products
        </Link>
        <h1 className="cara-title">Upload the item master</h1>
        <p className="cara-note">
          One row per item. Every row is checked first and nothing is saved until you publish. A row with a blank GST
          rate, a wrong HSN/SAC or no price mode is rejected — never billed at 0%. <code>branches</code> takes branch
          codes separated by <code>|</code> (blank = every branch); <code>effective_from</code> is YYYY-MM-DD (blank =
          now). The example rates in the template are placeholders, not CARA&apos;s approved rates.
        </p>
      </div>
      <div className="cara-card p-5">
        <ItemUpload template={uploadTemplate()} columns={[...UPLOAD_COLUMNS]} />
      </div>
    </div>
  );
}
