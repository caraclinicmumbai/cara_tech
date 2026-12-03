# Module 3.4 — Billing, Invoicing, Packages & Payments: build plan

Source: *CARA Billing Invoicing Packages and Payments PRD v5.2* (14 Nov 2026), 84
requirements + worked cases + acceptance tests T01–T34, C01–C10, D01–D08, P01–P12,
X01–X22. The PRD calls the CRM "Enori"; here that is Cara.

This file is the build plan and the decision log. The behaviour actually built is
documented in [flows/17-billing-invoicing.md](flows/17-billing-invoicing.md) as each phase
lands (code wins over this file).

## What exists today, and how the module relates to it

| Existing piece | What it does now | What happens to it |
|---|---|---|
| `Invoice` + `lib/invoices.ts` + `POST /api/webhooks/invoice` | Records an invoice raised by an **external** billing system (or by hand) against one quote; its existence converts the quote and sets branch credit. Whole rupees, no lines, no tax. | Kept as-is for legacy/external invoices. Cara-issued invoices are a **new** model (`BillingInvoice`). Issuing one that references a quote calls the same conversion path, so "converted = an invoice exists" still holds (ENO02: a shampoo invoice never converts an unrelated surgery quote). |
| `Quote` / `QuoteVersion` / `computeQuoteTotals` | One treatment per quote; whole rupees; one GST rate; discount then GST; no inclusive mode. | Quote authoring, versions and lifecycle stay (BIL05). Its maths moves onto the shared engine in Phase 3 (ENO01). A quote can be **copied** into a billing preview; it never gates or locks money. |
| `CatalogItem` (182 services + 189 packages) | The quote picker. `gstRate` is 5 or 0, and the master list's "NA" was imported as **0**. | Can't be the tax master: BIL03/INV02 forbid treating a missing rate as zero, and it has no HSN/SAC or price mode. Services are copied into the new master as **drafts** that Admin must complete and publish; packages wait for the package master (Phase 4). |
| `Branch.legalName` / `gstin` | Printed on quote PDFs. | Becomes a proper billing entity (legal name, GSTIN, state, invoice series) in Phase 2; prepaid scope and invoice numbering key off it (PC01, INV06, PKG12). |
| `PatientCredit`, `BookingPayment` (Razorpay deposits) | Online consultation deposits kept as credit after a missed visit. | Folded into the prepaid ledger in Phase 2 as confirmed sources (migration, PC08). |
| `RevenueEvent`, `Encounter`, appointments | Completed session → revenue event; check-in opens an encounter. | Package session ledger (Phase 4) consumes signed completion; scheduling reserves units (PKG06/07). |

## Cross-cutting rules (apply to every phase)

- **Money is `Decimal(14,2)`** (paise precision) with decimal.js intermediates (G03). The
  existing modules' whole-rupee `Int`s are not reused for new money.
- **Append-only ledger.** Payments, prepaid credits, holds, redemptions, refunds,
  invoices and session events are never updated in place; corrections are linked
  reversals (G02).
- **Idempotency keys + DB constraints + row locks in a fixed order** on every money
  mutation, enforced in the service layer so UI, API, imports and scripts all pass
  through the same checks (G05, ENO17).
- **Every money action re-checks capability on the server** and is audited through the
  existing hash-chained `writeAudit` (ENO03, ENO18).
- **Staff never type a GST amount.** Only the engine produces tax (INV01, ENO01).
- Asia/Kolkata for business dates; UTC for timestamps (G07).

## Phases

Each phase ships on `dev`, with a `npm run check:billing` suite growing to cover the
PRD's acceptance tests for that phase. Nothing financial is switched on for staff until
Finance's launch decisions (bottom of this file) are recorded.

### Phase 1 — Item & tax master + the one calculation engine ✅ built on `dev`
BIL01, BIL02, BIL03, BIL06, BIL07, BIL08, BIL09 (fixed surgery items), INV01, INV02,
INV03, INV04 (rate groups), ENO01, ENO16, G03; upload contract; T01, T04, T05, T08, T09,
T10, T15, P11, UC I01.
- `BillingItem` + immutable `BillingItemVersion` (draft → published → retired, effective
  dates) + `BillingBranchPrice` (branch price overrides with their own dates).
- Validation: explicit rate (blank ≠ zero; zero needs a reference), HSN for products / SAC
  for services, explicit inclusive/exclusive mode, products exclusive, price ≥ 0.
- Pure engine `lib/billing/calc.ts`: inclusive → base, line discount, bill discount
  allocated deterministically, GST on the discounted base, CGST/SGST equal halves or IGST,
  rate-group summary, explicit round-off line, effective-discount-vs-reference (so an
  override can't hide a discount), honest savings, calculation hash.
- Admin screens `/billing/items`: list, edit/version/publish, CSV template + upload
  preview with row-level errors.
- Capability `billing.master` (Admin by default). Settings: IGST profile (off),
  round-to-rupee (on).

### Phase 2 — Billing entities, payments and the digital prepaid ledger ✅ built on `dev`
PC01–PC07, PAY01–PAY06, PAY09, PAY16, ENO11, ENO13, ENO15, G01, G04, G05; P01–P10, T25–T27,
D02, D05.
- `BillingEntity` (legal name, GSTIN, state, invoice series) linked from `Branch`.
- `PaymentSource` (mode, payer, original date, confirmation basis: cash / bank-verified /
  POS successful / EMI DO; proof; separate settlement status) and `FundingPortion`
  (advance vs direct, disjoint, never exceeding the source).
- `PrepaidRecord` unique on (patient, IST date, entity, GSTIN, currency) +
  `PrepaidEvent` ledger (credit, hold, release, redemption, refund, reversal). Balances
  are derived, never stored as an editable number.
- EMI partners (Bajaj, Arthsutra, Fatakpay — configurable) with mandatory DO attach +
  verify (PAY08). Screenshot-only evidence stays pending.
- Prepaid register screen; record/confirm payment screens.

### Phase 3 — Billing preview and paid B2C invoice ✅ built on `dev`
BIL04, BIL05, BIL10, BIL11, BIL12, INV05, INV06, INV07, INV08, INV09, INV10, INV12,
PAY06, ENO02, ENO04; T02, T03, T07, T11–T13, C01, X01–X05.
- `BillingPreview` (own snapshot, optional quote copy, final price overrides with reason
  + approval limits, hash). Funding selector: prepaid portions + confirmed direct
  payments; shortfall.
- `FinalizeInvoice` operation: idempotent operation key, lock sources in id order,
  re-verify hash/availability/coverage, allocate a per-entity per-financial-year number,
  commit invoice + redemptions + direct applications atomically; resumable (INV10).
- Invoice PDF (Rule 46 fields), reprint from snapshot, WhatsApp delivery via existing
  transport. Quote maths moves to the shared engine. Quote conversion via the existing
  path when an invoice references a quote.

### Phase 4 — Packages and the session ledger ✅ built on `dev`
PKG01–PKG11, PKG13–PKG15, ENO07, ENO14; T16–T24, C06.
- Package master (components, allocation, validity), patient package created on paid
  invoice, unit ledger (grant/reserve/release/consume/reverse/retire) with the
  granted = available + reserved + consumed + retired invariant.
- Scheduling reserves a unit on booking; signed clinical completion consumes it once;
  delivered-value events replace the current `RevenueEvent` for packages.

### Phase 5 — Cancellation/reissue, refunds, reversals ✅ built on `dev`
INV11, PAY10, PAY11, PAY12, PC06, ENO09; T14, T29, T32, T33, C02–C10.
- Request → independent approval → cancelled original + restricted replacement hold →
  reissue (top-up if higher, restricted residual if lower). No credit-note or invoice
  refund route anywhere.
- Unused-advance refunds per source portion with independent approval, provider-outcome
  tracking, holds while unknown.

### Phase 6 — Reconciliation, cash close, exceptions, reports ✅ built on `dev`
PAY13, PAY14, PAY15, ENO10, INV12 export; T30, T31, D01, D07, report definitions.
- Bank/provider/lender settlement matching (fees separate), cash shift close with
  variance, "Needs checking" queue with owners, the report set.

### Phase 7 — Cross-GSTIN transfers, migration, hardening ✅ built on `dev`
PKG12, PC08, ENO08, ENO20, NFR; D06, X09.
- Transfer-approval request (moves nothing by itself; money reserved), two-sided approval
  with arrangement, one-time execution; legacy prepaid import with true residuals and
  quarantine; reviewed merge of duplicates holding money; WhatsApp invoice delivery;
  ledger health checker.
- Not built: a load/concurrency harness (X18–X22) and ENO19 checkout capacity during
  migration — see flow 17 limitations.

## Decisions taken by default (change any of these by saying so)

| # | Decision | Default used | Why |
|---|---|---|---|
| D1 | Is Cara now THE billing system for patient invoices? | Yes — Cara issues B2C invoices; the old external `Invoice` path stays for legacy/manual records. | PRD ENO15: "Billing is the single financial record". |
| D2 | Starting item master | Copy the existing **services** from `CatalogItem` as drafts (rate 5 kept as a draft value, "NA"/0 left **blank**, HSN/SAC and price mode left **blank** — the catalogue never said whether its prices include GST). Admin completes and publishes, or uploads CARA's approved CSV instead. | BIL03 forbids a missing rate becoming zero; avoids retyping 182 names. |
| D3 | Rounding | Each tax component rounded half-up to the paisa; invoice total rounded to the nearest rupee with an explicit "Round off" line (switchable). | G03 asks for one explicit rule; rupee round-off is the norm on Indian B2C bills. |
| D4 | CGST/SGST split | Each half computed separately on the taxable value, so the two amounts are always equal. | INV03 "splitting the total GST rate equally". |
| D5 | Inclusive line, no discount | Taxable value = listed gross ÷ (1 + rate), rounded to the paisa; any 1-paisa drift goes to the round-off line. | Keeps the halves equal and every figure reproducible. |
| D6 | Products' price mode | Must be Exclusive (validation), per the launch master rule in BIL07. | Can be relaxed by Admin later if CARA approves. |
| D7 | Who maintains masters | New capability `billing.master`, granted to CRM Admin only by default; grant it to others in Hierarchy. | PRD: "authorized Admin". |
| D9 | Who verifies money | New role **Accounts** (bank/UPI verification, DO verification). Cash and a Successful POS are confirmed by the desk that records them. DO verification is its own capability so it can be given to a cashier deliberately. | PAY02, PAY08 and the PRD's Cashier/Accounts split. |
| D10 | Statutory cash check | Refuse cash that would take one patient's cash on one day to ₹2,00,000 or more (setting `billing.cashDailyLimit`). | PAY01; Income-tax Act s.269ST. |
| D11 | Lender changes a DO after verification | Not editable here — an Accounts exception (later phase). Before verification a revision replaces the pending DO. | D05: one DO can never fund twice. |
| D12 | Leads with money | Can't be permanently deleted or auto-merged. | ENO08; financial retention outranks erasure. |
| D8 | Invoice number format | `<prefix>/<yyYY>/<5-digit serial>`, e.g. `MH/2627/00001` — a separate ≤5-char invoice prefix per entity, because the entity code would push numbers past 16 characters. One series per GSTIN per financial year; numbers allocated inside the issuing transaction, never reused. | Rule 46 (≤16 chars, unique per FY). |
| D13 | Issuing | One database transaction (no external call in B2C), so an invoice either fully exists or doesn't; retry returns it. Holds are kept for refunds/disputes. | INV07, INV10. |
| D14 | Discount authority | One limit (10% below the approved price, override + discounts combined, per line); beyond it a different person with `billing.discount.approve` approves that exact calculation. | BIL06, T03 — per-role limits await CARA's numbers. |
| D15 | Stocked products | The desk confirms "in hand to supply" per line until inventory exists. | BIL04/BIL11 without a stock module. |
| D16 | Package pricing | Components carry an allocated tax-exclusive base per unit; each is taxed at its own item rate; quantities and prices fixed on the bill (discounts allowed); only a product may be ₹0. | INV04, PKG01, BIL11. |
| D17 | When a session counts as used | Only a clinician's signed sign-off (with attestation) — appointment "completed" is not enough. Booking is done from the package page. | PKG07, ENO07. |
| D18 | Bookings vs failed hooks | A booking counts only while its appointment is live, so a failed cancel/reschedule hook frees the session rather than double-holding it. | PKG06, G05. |
| D19 | Where a cancelled invoice's money goes | A separate, source-traced restricted hold (`ReplacementFunding`), never back into the prepaid ledger — so "no spendable reload" is structural. Lower replacement → residual as an Accounts exception. | INV11, C04, G04. |
| D20 | Who approves | Cancellations: Accounts (never the requester). Refunds: Sales Head or Accounts approve, Accounts executes. Reversals: Accounts. | ENO03; the PRD has no separate Finance role yet. |
| D21 | Late entries in a closed period | Keep the original date (grouping, history); post on today's date (`postedDate`). Locks move forward only. | G07, PC02, "closed periods retain current permitted posting with the original received date stored separately". |
| D22 | Settlement gaps | Patients paid − documented fee − deposit ≠ 0 → Accounts exception; the patient never owes it. | PAY13, T30. |
| D23 | Transfer approvals | Source and destination each approve (two different people, not the requester); the second approval must record the arrangement. Approvers: branch manager, sales head, Accounts; Accounts executes. | PKG12, D06. |
| D24 | Where transferred money lands | A new advance portion of the original payment, on a destination record dated with that payment's date — never a new collection. | PKG12, ENO10. |
| D25 | Legacy identity | `lead_id`, or a phone matching exactly one patient; anything else quarantined. | PC08, ENO11. |
| D26 | Merging a duplicate holding money | Accounts attests same person; all billing records move; refused on a same-GSTIN same-date record clash. | ENO08. |
| D27 | Invoice delivery | WhatsApp document in the 24h window, else the `WHATSAPP_TEMPLATE_INVOICE` template; failures go to Accounts review. | INV12, ENO20. |

## Decisions only CARA can make (needed before go-live, not before building)

From the PRD's "Required decisions and owners": the approved item upload (codes, HSN/SAC,
rates, modes, fixed surgery prices); Finance's classification of the prepaid
arrangement (R1); itemized package treatment (R2); discount authority and floors per
role; EMI partner list, DO template and verifier permission; cancellation/reissue
authority and the external statutory-adjustment route (R6); invoice series per GSTIN;
Mumbai/Karnataka transfer approvers.
