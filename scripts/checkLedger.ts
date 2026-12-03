// Re-derive every billing balance and report anything that doesn't add up (read-only).
// See lib/billing/invariants.ts. Exit code 1 when a problem is found, so it can gate a deploy.
//
// Usage: npm run check:ledger
import { checkLedger } from "../lib/billing/invariants";

(async () => {
  const r = await checkLedger();
  console.log("Checked:", r.checked);
  for (const w of r.warnings) console.log(`WARN  ${w.check} ${w.ref}: ${w.detail}`);
  for (const p of r.problems) console.log(`FAIL  ${p.check} ${p.ref}: ${p.detail}`);
  console.log(r.problems.length ? `\n${r.problems.length} problem(s).` : "\nLedger adds up.");
  process.exit(r.problems.length ? 1 : 0);
})();
