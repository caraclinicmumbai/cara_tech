// Import prepaid money from the previous system (§3.4 PC08). See lib/billing/legacyImport.ts
// for the rules: original dates kept, used and refunded amounts applied so only the TRUE
// remaining balance is available, uncertain rows quarantined, re-runs are no-ops.
//
// CSV columns: legacy_id, lead_id (or phone), entity_code, branch_code (optional),
//              payment_date (YYYY-MM-DD), mode (cash|card_pos|upi|bank_transfer), amount,
//              reference, used_amount, refunded_amount
//
// Usage: npm run import:legacy-prepaid -- path/to/file.csv            (dry run)
//        APPLY=1 npm run import:legacy-prepaid -- path/to/file.csv    (writes)
//        … --report out.csv   writes every row's outcome (quarantine reasons included)
import { readFileSync, writeFileSync } from "node:fs";
import { importLegacyRows, parseLegacyCsv } from "../lib/billing/legacyImport";

const APPLY = process.env.APPLY === "1";

(async () => {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith("--"));
  const reportIdx = args.indexOf("--report");
  const report = reportIdx >= 0 ? args[reportIdx + 1] : null;
  if (!file) {
    console.error("Usage: import:legacy-prepaid -- <file.csv> [--report out.csv]");
    process.exit(1);
  }
  const rows = parseLegacyCsv(readFileSync(file, "utf8"));
  const res = await importLegacyRows(rows, { apply: APPLY, actor: { id: null, email: "script:importLegacyPrepaid" } });
  for (const r of res.rows.filter((x) => x.outcome === "quarantined")) console.log(`QUARANTINE ${r.legacyId}: ${r.reason}`);
  for (const r of res.rows.filter((x) => x.joinedExisting)) console.log(`REVIEW     ${r.legacyId}: joined an existing daily record`);
  console.log("\n", res.summary);
  if (report) {
    const cell = (v: unknown) => {
      const s = String(v ?? "");
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    writeFileSync(report, ["legacy_id,outcome,reason,lead_id,amount,available,joined_existing", ...res.rows.map((r) => [r.legacyId, r.outcome, r.reason, r.leadId, r.amount, r.available, r.joinedExisting].map(cell).join(","))].join("\n"));
    console.log(`Report written to ${report}`);
  }
  if (!APPLY) console.log("\nDry run — set APPLY=1 to write.");
  process.exit(0);
})();
