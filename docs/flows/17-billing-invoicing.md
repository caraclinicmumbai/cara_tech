# 17 — Billing, invoicing, packages & payments (Module 3.4)

Source: CARA's *Billing Invoicing Packages and Payments PRD v5.2*. Build order, decisions
and what's still to come: [billing-plan.md](../billing-plan.md). This file documents what
is **built**, phase by phase.

## Phase 1 — Item & tax master and the calculation engine (built, `dev`)

### Trigger

An Admin (anyone holding `billing.master`) maintains the list of billable services and
products at Sidebar → Administration → **Price & tax master** (`/billing/items`). Nothing
in Phase 1 bills a patient yet; it's the foundation that quotations, billing previews and
invoices (Phase 3) will all calculate through.

### Step by step

1. **An item** is a code plus *service* or *product*. Its terms — name, category, unit,
   HSN/SAC, GST rate, price, price mode (inclusive/exclusive), branches, stock tracking,
   fixed surgery category — live on **versions**.
2. **A draft** may be saved half-filled. It can't be billed.
3. **Publishing** a draft needs every tax field and a reason, and takes effect from now or
   a future date (never backdated). The version in force until then is end-dated at that
   instant. A published version is never edited — changing a price or rate means a new
   version, so a bill that used the old one stays reproducible (BIL02).
4. **Blank is never zero** (BIL03, INV02). An item with no GST rate, HSN/SAC or price mode
   shows **Needs setup** and is refused by the resolver with a message naming what's
   missing. A 0% rate is accepted only with a recorded reference (notification/reason) —
   even on a draft.
5. **Branch prices** override the central price at one branch; the tax terms stay the
   item's. Also immutable: a change closes the old row and adds a new one.
6. **Stop selling** end-dates the version in force; history and past resolution remain.
7. **CSV upload** (`/billing/items/upload`): template download → choose file → server-side
   preview of every row (New item / New version / No change / Rejected, with reasons;
   duplicate codes in one file are rejected) → publish the clean rows with a reason →
   download the rejected rows as an error file to fix and re-upload. The apply step
   re-validates from scratch; it never trusts the preview.
8. **The calculation** (`lib/billing/calc.ts`), in the PRD's order: inclusive price →
   tax-exclusive base; authorized final price recorded beside the reference; line discount;
   bill discount allocated across eligible lines by largest remainder (deterministic);
   GST on the discounted base — CGST and SGST each computed (always equal) or IGST, never
   both; rate-group summary; one explicit round-off line. Each line also reports its
   **effective discount vs the approved price** (so a price override can't hide a
   discount from approval limits) and a **savings** figure only when the patient genuinely
   pays less than the approved price, gross to gross. A SHA-256 hash covers inputs and
   outputs.
9. **Worked example on the item page**: one unit through the real engine with today's tax
   settings, so Admin sees exactly what a bill will show before anyone uses it.

### Key files

| File | Role |
|---|---|
| `lib/billing/calc.ts` | The one engine — pure, no DB, no clock |
| `lib/billing/items.ts` | Validation, create/draft/publish/retire, branch prices, `resolveItems()` (item → engine line at a branch and instant), list read model, `billingCalcOptions()` |
| `lib/billing/upload.ts` | CSV template, preview, apply, error file |
| `lib/billing/settings.ts` | Switch keys + defaults (import-free; `lib/settings.ts` imports them) |
| `app/(dashboard)/billing/items/**` | List, item page, new item, upload; `actions.ts` re-checks `billing.master` on every call |
| `components/billing/*` | Version form, publish/retire/branch-price panels, upload UI |
| `scripts/checkBilling.ts` | `npm run check:billing` — 26 checks (engine + master) |
| `scripts/seedBillingItems.ts` | `npm run seed:billing-items` — copy catalogue services in as drafts (dry run unless `APPLY=1`) |
| `prisma/migrations/20261128120000_billing_item_master` | `BillingItem`, `BillingItemVersion`, `BillingBranchPrice` |

### Configuration

| What | Where | Default |
|---|---|---|
| Who maintains the master | Capability `billing.master` (Hierarchy screen) | CRM Admin only |
| IGST profile | Toggle on `/billing/items` (`billing.igstEnabled`) | Off — CGST + SGST |
| Round bill to the rupee | Toggle on `/billing/items` (`billing.roundToRupee`) | On |
| Accepted GST rates | `GST_RATES` in `lib/billing/items.ts` | 0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28, 40 |

### Seeding from the quote catalogue

`seed:billing-items` copies the 182 active catalogue **services** as drafts, coded
`<catalogue code>-NN` (the catalogue's own code is a category code shared by several
items). It keeps a 5% rate as a draft value but leaves **blank** every rate the catalogue
holds as 0 (those were "NA" in the master list — 40 items), and leaves **HSN/SAC and price
mode blank** because the catalogue never recorded them. Every seeded item is therefore
Needs setup until Admin completes it or uploads CARA's approved list. Packages are not
copied (they need the Phase 4 package master).

### Limitations

- Nothing consumes the master yet: quotes still use `CatalogItem` and
  `computeQuoteTotals()` until Phase 3 moves them onto this engine (ENO01).
- Discount authority (floors, per-role limits, approvals) is reported by the engine
  (`effectiveDiscountPct`) but not yet enforced — that arrives with billing previews.
- Stock-tracked products are flagged, but there is no stock count or reservation yet
  (BIL04/BIL11, Phase 3 with inventory).
- Only one draft per item at a time; a CSV row for an item with an open draft is
  rejected until the draft is published or discarded.
- Products must be priced exclusive of GST (launch rule, BIL07); relaxing it is a code
  change in `validateVersion`.
- Not yet on production: needs `migrate deploy` (automatic on Railway) and, if wanted,
  `APPLY=1 npm run seed:billing-items` against prod.

## Phase 2 — Payments and the digital prepaid ledger (built, `dev`)

### Trigger

The desk opens a patient's money from Sidebar → **Payments** (`/billing/payments`, find the
patient) or from the **Payments & prepaid** card on the lead page, and takes a payment, an
advance or an EMI Delivery Order. Accounts works the same Payments page.

### Step by step

1. **Billing entities first** (`/billing/entities`, `billing.master`). An entity is one
   GSTIN (format, state code and check character validated). Every branch must point at
   one before it can take money — the entity decides whose money is whose. Once money is
   recorded, an entity's GSTIN/code and a branch's entity are fixed.
2. **Record a payment** (`billing.payment.record`): patient, collecting branch, purpose
   (**advance** → prepaid record, or **direct** → waits for a bill), mode, amount, payer
   (may differ from the patient), original date, reference, optional slip.
   - **Cash** — confirmed on the spot. Refused when the patient's cash that day would reach
     the s.269ST limit (₹2,00,000).
   - **Card (POS)** — the cashier says what the terminal showed. *Successful* → confirmed
     now, bank settlement pending (expected next day). *Failed* → kept for the trail, adds
     nothing, and doesn't reserve the reference, so the retry can succeed.
   - **UPI / bank transfer** — recorded **pending**. A screenshot or typed UTR is never
     confirmation. Accounts verifies it (below).
   - One provider reference = one payment (`referenceKey` unique per entity + mode). A
     double-submitted form is one payment (idempotency key per form).
3. **Accounts verifies a transfer** (`billing.payment.verify`): enters the date the bank
   shows it arrived. That date — not today — is the grouping date, so a Monday transfer
   checked on Tuesday credits Monday's record (PC02). Or **rejects** it with a reason
   (which frees the reference for a genuine payment later).
4. **EMI**: attach the lender's **Delivery Order** (PDF/image required, partner, DO number,
   DO date, financed amount, restrictions). It covers nothing until someone with
   `billing.emi.verify` ticks *readable / patient matches / amount matches* and verifies
   it. Verification creates ONE confirmed EMI payment for the financed amount (basis
   `emi_do`), lender settlement pending. The same DO can't be attached twice; a lender
   revision may replace a still-pending DO (revision 2, the old one *superseded*).
5. **Confirmation gives each rupee one disposition** (PAY01): an advance becomes a credit
   on the **daily prepaid record** for (patient, IST payment date, entity, currency) —
   created on first use, unique by key, so simultaneous confirmations share one record.
   A direct payment becomes a portion waiting for an invoice (Phase 3).
6. **The ledger** (`LedgerEntry`, append-only, per funding portion): credit, hold,
   release, redeem, refund, reverse. Balances are derived, never stored. A **hold**
   reserves chosen amounts from chosen records for one operation (operation key =
   idempotent); only that operation can **redeem** it; **release** gives it back.
   Writers lock records `FOR UPDATE` in id order, so two bills racing for the last
   ₹8,000 serialise and the second is told it's gone. Holds refuse money of another
   patient or another GSTIN.
7. **Patient money page** (`/billing/patients/[leadId]`): available per GSTIN, take a
   payment, items waiting for confirmation (with Accounts' verify/reject inline), each
   daily record with its lines and received / used / held / available, bill payments
   waiting for an invoice, history. No GST, no print button — it's an internal record.
8. **Lead safety (ENO08)**: a lead with any payment or DO can't be permanently deleted or
   auto-merged; financial rows are `ON DELETE RESTRICT`.

### Key files

| File | Role |
|---|---|
| `lib/billing/ledger.ts` | Balances, `getOrCreateRecord`, `creditAdvance`, `placeHold` / `releaseHold` / `redeemHold` |
| `lib/billing/payments.ts` | Record / verify / reject payments, DO attach / verify / reject, `patientMoney`, `paymentQueue`, `leadHasMoney` |
| `lib/billing/entities.ts` | Entities + GSTIN validation, branch → entity, EMI partners |
| `app/(dashboard)/billing/payments`, `patients/[leadId]`, `entities` | Screens; `billing/actions.ts` and `entities/actions.ts` re-check capabilities |
| `app/api/billing/attachments/[id]` | DO / slip viewer, `billing.prepaid.view` only |
| `components/billing/RecordPaymentForm.tsx`, `PaymentReview.tsx`, `EntitiesAdmin.tsx`, `LeadMoneyCard.tsx` | UI |
| `prisma/migrations/20261130120000_billing_payments_prepaid`, `…120100_billing_emi_partners_seed` | Tables; Bajaj EMI, Arthsutra, Fatakpay seeded |

### Configuration

| What | Where | Default |
|---|---|---|
| New role **Accounts** | Users screen | prepaid.view, payment.record, payment.verify, emi.verify, audit.view; lands on `/billing/payments` |
| `billing.prepaid.view` | Hierarchy | front desk, telecaller, telecalling head, branch manager, sales head, accounts |
| `billing.payment.record` | Hierarchy | front desk, branch manager, accounts |
| `billing.payment.verify`, `billing.emi.verify` | Hierarchy | accounts (+ admin) |
| Cash limit per patient per day | `billing.cashDailyLimit` | 200000 (refused at or above) |
| Attachment size | `lib/billing/payments.ts`; `next.config.ts` server-action body | 5 MB; 6 MB |

### Limitations

- Holds and redemption exist in the service and are tested, but nothing redeems prepaid
  money from a screen yet — invoices (Phase 3) are the first consumer.
- Direct (bill) payments sit as "waiting for an invoice" until Phase 3 applies them.
- Bank-settlement matching for POS/EMI (fees, actual bank date) is Phase 6; the queue
  lists what's awaiting settlement but there's no "match" action yet.
- A DO changed by the lender **after** verification can't be revised here — it's an
  Accounts exception (Phase 5/6).
- No reversals/chargebacks, refunds, or date corrections yet (Phase 5).
- Optional quote ↔ prepaid record links exist in the schema (`PrepaidQuoteLink`) but have
  no screen yet.
- A reviewed merge of two leads that both hold money isn't built — such merges are
  refused (Phase 7).
- **On production deploy**: migrations run automatically; then run
  `BACKFILL_APPLY=1 npm run backfill:capabilities` so roles with customised permissions
  get the new billing capabilities; create the billing entities and point each branch at
  one before anyone takes money.

## Phase 3 — Bills and the paid B2C invoice (built, `dev`)

### Trigger

From a patient's money page (**Bills & invoices**): **New bill** at a supplying branch, or
**Bill this quote** to start from one of the patient's open quotes. Sidebar → **Invoices**
lists issued invoices and bills in progress.

### Step by step

1. **A bill** (`BillingPreview`) is not an invoice: no number, no PDF. Its supplying branch
   fixes the entity (GSTIN) and invoice series.
2. **Items** come only from what's on sale at that branch now, at that branch's price. A
   line keeps the item version and price it was added with; if the price list changes,
   the line is flagged *Price list changed* and the bill can't issue until **Refresh
   prices** (BIL02, X21).
3. **Final price and discounts.** An authorized final price needs a written reason
   (ENO04). Line and bill discounts come off the base before GST (BIL06). Each line shows
   how far below the approved price it ends up; past the limit (default 10%) the bill
   needs **approval by someone other than its preparer**, bound to that exact
   calculation — any later change needs a fresh approval (T03).
4. **Stocked products** need "In hand to supply now" ticked (BIL04/BIL11 — until the
   inventory module counts stock).
5. **How it's paid**: chosen amounts from the patient's daily prepaid records and from
   confirmed bill payments (same GSTIN only). "Take a payment for this bill" goes to the
   money page. The bill shows what's still to pay; over-funding is refused.
6. **Issue** (`billing.invoice.issue`) — one database transaction, in this order: lock the
   bill → prepaid records → bill-payment portions (id order) → series. Re-check the
   calculation equals what the person saw (hash), every rupee covered exactly, each source
   still available; redeem prepaid amounts (ledger `redeem`, oldest portion first), apply
   bill payments (`InvoiceFunding`, permanent), take the next number, write the invoice
   with a frozen snapshot. All or nothing. A retry / double click / dropped connection
   returns the committed invoice (INV10, T13).
7. **Numbering** (INV06): `<prefix>/<yyYY>/<serial>`, e.g. `MH/2627/00001` — one series per
   entity per financial year (April–March), at most 16 characters, numbers consumed only
   by committed invoices, never reused.
8. **Quote conversion** (ENO02): a bill copied from a quote converts THAT quote through the
   existing `recordInvoice` path (legacy `Invoice` row, branch credit, post-sales
   journey). A bill started from scratch converts nothing.
9. **The invoice** (`/billing/invoices/[id]`, PDF at `/api/billing/invoices/[id]/pdf`)
   renders the frozen snapshot: supplier name/address/GSTIN/state, number, date, place of
   supply, patient, HSN/SAC, quantity, value, discount, taxable value, CGST/SGST (or IGST)
   rate and amount per line, the rate-wise summary, round-off, total in words, and what
   paid it — each prepaid record split into its original payments.

### Key files

| File | Role |
|---|---|
| `lib/billing/bills.ts` | Bills (create, lines, discounts, refresh, funding, approval, abandon), `loadBill` (view + blockers), `issueInvoice`, numbering, amount in words |
| `lib/billing/invoicePdf.ts` | Tax invoice PDF from the snapshot |
| `app/(dashboard)/billing/bills/[id]`, `billing/invoices`, `invoices/[id]` | Screens; `bills/actions.ts` re-checks capabilities |
| `components/billing/BillEditor.tsx`, `StartBill.tsx` | Bill editor; start a bill / bill a quote |
| `prisma/migrations/20261201120000_billing_invoices` | `InvoiceSeries`, `BillingPreview` (+ lines, funding, approvals), `BillingInvoice` (+ lines), `InvoiceFunding`, `BillingEntity.invoicePrefix` |

### Configuration

| What | Where | Default |
|---|---|---|
| `billing.bill` | Hierarchy | front desk, telecaller, telecalling head, branch manager, sales head, accounts |
| `billing.invoice.issue` | Hierarchy | front desk, branch manager, accounts |
| `billing.discount.approve` | Hierarchy | branch manager, sales head |
| Discount limit before approval | setting `billing.discountLimitPct` | 10 (%) |
| Invoice prefix | Billing entities | none — an entity can't issue until set |

### Limitations

- Quotes still calculate with their own whole-rupee maths (`computeQuoteTotals`); moving
  them onto the shared engine (ENO01) is pending. A copied quote contributes its item,
  quantity and discount; the bill shows the quoted total beside its own.
- Quotes whose treatment isn't linked to a price-master item can't be copied
  automatically — the bill says so and the item is added by hand.
- No stock counts or reservations — the desk confirms stocked products by hand.
- No package coverage check yet (BIL04, "already paid in a package") — Phase 4.
- No invoice delivery on WhatsApp yet (INV12) — print/download only.
- No cancellation/reissue (INV11) — Phase 5. An issued invoice can't change.
- Discount approval is per bill, by percentage below the approved price; per-role
  limits, floors and non-stacking rules aren't configurable yet.
- Excess on a bill payment stays as "waiting for an invoice" (usable on the next bill);
  reclassifying it into prepaid or refunding it (PAY09) is Phase 5.

## Phase 4 — Packages and the session ledger (built, `dev`)

### Trigger

Admin defines packages (Administration → **Packages**). The desk sells one by adding it to a
bill. Once the invoice is paid and issued, the patient's package appears on their money
page and under Desk → **Patient packages**, where sessions are booked, signed off and
managed.

### Step by step

1. **Package master** (`/billing/packages`, `billing.master`): code, name, validity in days
   (from the invoice date), cancellation terms, branches, and components — an item from
   the price master, a number of units, and an allocated selling base per unit (before
   GST). Only a product may be included at ₹0 (a care kit). Versioned like items;
   publishing needs validity, terms and every component on sale with complete tax setup.
2. **Selling**: on a bill, the item search also finds packages. Adding one creates a
   group of component lines priced at their allocations, each taxed at its own item's
   rate (INV04). Quantities and prices are fixed (discounts allowed); removing any line
   removes the package. An included kit needs no stock confirmation at sale — it's
   handed over later.
3. **Activation** (PKG03): the patient's package (`PatientPackage` + items + `grant`
   events) is written INSIDE the invoice-issue transaction. No paid invoice, no
   sessions; a replayed issue grants nothing twice. Validity runs from the invoice date.
4. **Session ledger** (PKG05) — append-only `PackageUnitEvent`s: grant, reserve, release,
   consume, reverse, retire. Balances are derived:
   available = granted − (consumed − reversed) − retired − booked.
5. **Booking** (PKG06): on the package page, book a session for one of the patient's
   upcoming appointments at a branch under the package's GSTIN. Item rows are locked, so
   two branches racing for the last session can't both get it. **Rescheduling** moves the
   booking to the new appointment (one session, never two); **cancel / no-show** releases
   it (PKG08). A booking counts only while its appointment is live — if a hook ever
   fails, the session frees itself rather than being held twice.
6. **Sign-off** (PKG07, ENO07): a session is used ONLY when a clinician
   (`billing.package.signoff`) signs it off under their own login with an explicit
   attestation — never from an appointment status or a CRM stage. Signing the same
   appointment twice is one use. A missed visit can't be signed off. A signed
   correction reverses one sign-off, once.
7. **Delivered value** (PKG14): each sign-off recognises its share of the package's net
   (post-discount, pre-GST) value, cumulative and rounded so all units add up exactly to
   the total (e.g. ₹8,999.99 over 3 → 3,000.00 + 2,999.99 + 3,000.00).
8. **Products** in a package are recorded as handed over by the desk — once.
9. **Branches** (PKG11/PKG12): any branch under the same GSTIN can book and deliver; a
   different GSTIN is refused with "Transfer approval required"; a branch with no GSTIN
   set up is refused too.
10. **Extension** (PKG10): requested with a reason and new date, decided by someone else
    (`billing.package.approve`); the original end date is kept. An expired package can't
    be booked or used.
11. **Stopping** (PKG15): a stop request freezes the package at once; approval (by someone
    else) releases its bookings and retires every unused session once. Completed sessions,
    the invoice and all money stay exactly as they were — no refund, credit or prepaid
    reload is created.
12. **Already paid** (BIL04, PKG09): a bill charging for an item the patient has unused
    package sessions of shows a note — not a block, since an add-on can be genuine.

### Key files

| File | Role |
|---|---|
| `lib/billing/packageMaster.ts` | Package versions, validation, publish/retire, `resolvePackage`, `packagesOnSale` |
| `lib/billing/packages.ts` | `grantPackagesInTx`, `unitBalances`, `reserveUnit`, `releaseForAppointment`, `moveReservations`, `recordDelivery`, `reverseDelivery`, `requestChange`/`decideChange`, read models, `coverageFor` |
| `lib/billing/bills.ts` | `addPackage`, package lines, grant at issue, coverage notes |
| `lib/scheduling/billing.ts`, `lib/scheduling/booking.ts` | Release on cancel/no-show; move on reschedule |
| `app/(dashboard)/billing/packages/**`, `billing/patient-packages/**` | Screens + actions |
| `prisma/migrations/20261202120000_billing_packages` | Package master, patient packages, unit events, change requests |

### Configuration

| Capability | Default roles |
|---|---|
| `billing.package.view` | front desk, telecaller, telecalling head, branch manager, sales head, accounts, doctor, OT team, post-sales consultant |
| `billing.package.manage` | front desk, branch manager, post-sales consultant |
| `billing.package.signoff` | doctor, OT team, post-sales consultant |
| `billing.package.approve` | branch manager, sales head |

### Limitations

- Sessions are booked from the package page, not from the appointment booking screen
  (and a booking doesn't yet show its package on the calendar card).
- The older appointment-completion `RevenueEvent` (quote-based, for an external export)
  is unchanged and still fires on "completed"; the PRD's delivered value is the package
  ledger's signed sign-offs. A delivered/deferred revenue report comes in Phase 6.
- No partial-delivery or medically-postponed status of its own (PKG08) — a postponed
  visit is cancelled/rescheduled, which releases the session.
- Upgrades / substitutions (PKG13) and invoice cancellation affecting a package (C06)
  come with Phase 5. Cross-GSTIN transfer requests (PKG12's Accounts request) — Phase 7.
- Membership & loyalty (PKG16, P1) not built.

## Phase 5 — Corrections, refunds and reversals (built, `dev`)

### Trigger

- A wrong **issued invoice**: "Request cancellation" on the invoice page.
- A patient wants **unused money** back: "Refunds" on their money page.
- The **bank or a provider takes a payment back**: Accounts' "bank reversed" on the payment.
- A **bill payment larger than the bill**: Accounts' "move to prepaid".
- Accounts works everything from Sidebar → **Accounts review** (`/billing/exceptions`).

### Step by step

1. **No invoice is ever edited and there is no invoice refund.** A wrong invoice is
   cancelled and replaced (INV11):
   - *Request* (`billing.invoice.cancel.request`) with what's wrong and evidence. The
     invoice stays **issued** (shown as "cancellation requested"); one correction at a time.
   - *Decide* (`billing.invoice.cancel.approve`) — never by the requester; approval needs
     Accounts' **statutory adjustment reference** (R6) and confirmation that delivery,
     money and the tax period were reviewed (C08). Rejecting returns it to issued.
   - On approval the original is **Cancelled** — number, PDF, lines and taxes kept — and
     each of its funding applications is carried, once, into a **restricted held** row
     (`ReplacementFunding`). That money is NOT put back into prepaid and can't be
     refunded: it can only pay the replacement. Packages sold on it are **frozen**.
   - *Replacement*: "Prepare the replacement bill" copies the original's items as a start;
     staff fix what was wrong. The held money pays it **first**: a higher total needs the
     difference paid (C03); a lower total takes no new money and leaves a **residual**,
     reported to Accounts as an exception (C04). It issues with a **new number** linked
     both ways to the original; replays return the same replacement (C05).
   - Packages are **carried, not re-granted** (C06): a package on both invoices keeps its
     used sessions and moves to the replacement (units adjusted only by any difference);
     one dropped from the replacement has its unused sessions retired.
2. **Refunds** (PAY10, PAY11) — only of money that was never used: unused prepaid on a
   daily record, or a bill payment never applied. Money that paid an invoice (including a
   cancellation's held money and residual) is simply not offered (T33, C07).
   - *Request* (`billing.refund.request`): amounts per source, method, beneficiary,
     reason. Only those amounts are reserved immediately.
   - *Approve/reject* (`billing.refund.approve`) — never by the requester.
   - *Execute* (`billing.refund.execute`): "Sent — awaiting outcome" keeps the money
     reserved while the result is unknown; "Paid out" (with the provider reference)
     removes it once; "Failed" releases it. Repeating an outcome changes nothing; a
     contradicting one is refused (T29).
3. **Reversals** (PAY12, `billing.payment.verify`): whatever of the payment is still unused
   is removed (prepaid `reverse`, or a deduction on the bill payment); whatever was
   already spent stays spent — the invoice and delivered treatment stand, no session is
   restored — and becomes an Accounts exception (T32).
4. **Move to prepaid** (PAY09): the unused part of a bill payment is moved, once, onto the
   prepaid record for the payment's own date.
5. **Accounts review**: cancellations to decide, refunds in progress, and open exceptions
   (replacement residuals, reversals of spent money). Resolving records the evidence —
   it moves no money and creates no refund, credit or prepaid balance.

### Key files

| File | Role |
|---|---|
| `lib/billing/corrections.ts` | Request / decide cancellation, held funds, replacement bill |
| `lib/billing/bills.ts` | Replacement coverage (held first, exact top-up, residual), links, exception |
| `lib/billing/packages.ts` | Freeze under correction; carry-over on reissue |
| `lib/billing/refunds.ts` | Request / decide / outcome / withdraw; what's refundable |
| `lib/billing/reversals.ts` | Reversals, move to prepaid, exceptions list and resolve |
| `lib/billing/directFunds.ts` | The one "how much of a bill payment is unused" rule |
| `lib/billing/ledger.ts` | `refundHold`; active hold now closed by refunds as well as redemptions |
| `app/(dashboard)/billing/exceptions/**`, `components/billing/CorrectionPanel.tsx`, `RefundsPanel.tsx` | Screens and actions |
| `prisma/migrations/20261203120000_billing_corrections_refunds` | Corrections, held funds, refunds, deductions, reversals, exceptions |

### Configuration

| Capability | Default roles |
|---|---|
| `billing.invoice.cancel.request` | branch manager, accounts |
| `billing.invoice.cancel.approve` | accounts |
| `billing.refund.request` | front desk, branch manager, accounts |
| `billing.refund.approve` | sales head, accounts |
| `billing.refund.execute` | accounts |
| `billing.exception.resolve` | accounts |

### Limitations

- No period lock yet: a correction in a closed accounting period isn't blocked or routed
  differently (G07, `billing.period` — Phase 6/7).
- No payment-provider integration: refunds and reversals are recorded by hand with the
  provider's reference.
- Stock reservations aren't released on cancellation (there's no stock module).
- A quote converted by the cancelled invoice stays converted; the replacement converts it
  again only through the existing path.
- Package upgrades/substitutions (PKG13) happen through cancel + reissue; there's no
  separate "upgrade" flow.
- The older appointment-deposit refunds (`PatientCredit`, Razorpay) are a separate,
  existing flow and unchanged (ENO09 routes are not merged into this one).
- Cash refunds don't yet feed a cash-drawer close (Phase 6).

## Phase 6 — Reconciliation, cash close, periods and reports (built, `dev`)

### Trigger

- A card batch or an EMI lender deposit lands in the bank → Accounts, **Bank
  reconciliation** (`/billing/reconcile`).
- Start / end of the desk's day → **Cash drawer** (`/billing/cash`).
- Month end → close the period (Bank reconciliation page, `billing.period`).
- Management and Accounts read **Money reports** (`/billing/reports`) and export invoices.

### Step by step

1. **Confirmation ≠ settlement** (PAY13). A Successful POS or verified EMI DO already paid
   the patient's bill. When the money reaches the bank, Accounts ticks the payments the
   deposit covers, enters the bank value date, statement reference, amount deposited and
   the provider's fee. Patients paid − fee = deposit → balanced. The match closes those
   receivables (each payment can be settled once — unique per payment) and changes nothing
   else: not the payment's date or amount, not prepaid, no new payment (T30, D01, D07).
   A gap the fee doesn't explain becomes an Accounts exception — never a patient debt.
2. **Overdue settlements**: the list marks a card payment not deposited by the next day,
   an EMI not settled within 7 days, as overdue.
3. **Unidentified deposits** (PAY15): money nobody can attribute goes on the checking list
   with its reference — credited to no one — until the sender is verified and their bank
   transfer recorded. Exceptions can be taken ("take it") so each has an owner.
4. **Cash drawer** (PAY14): one open drawer per branch. Expected cash = opening float +
   float added + cash payments confirmed at that branch during the shift − cash refunds
   paid from it − moved to the safe − deposited − handed over. Paying a bill from prepaid
   adds no cash. Closing with a count that doesn't match needs a note; the variance is
   recorded as it is (payments are never edited) and reviewed by someone other than the
   closer (T31, UC P03). Cash refunds name the branch whose drawer pays them.
5. **Period lock** (G07): close an entity's books through a past date — forward only,
   never reopened. A payment dated in a closed period (e.g. a transfer verified late)
   keeps its real date for grouping and history but is **posted** today
   (`PaymentSource.postedDate`); the collections report counts how many were posted late.
6. **Money reports** (ENO10): collections by original payment date (in the bank / card
   awaiting deposit / lender receivable, by mode and branch); invoices and GST issued in
   the range, cancellations separately and net sales excluding them once, rate-wise
   summary; prepaid held now; treatment delivered in the range vs still to deliver;
   clearing (deposits matched, fees, what's still waiting); refunds, reversals and open
   exceptions; quoted vs billed. **Export invoices (CSV)** gives Accounts every invoice
   issued or cancelled in the range with taxes and how it was paid (audited; formula
   characters neutralised).

### Key files

| File | Role |
|---|---|
| `lib/billing/reconcile.ts` | `matchSettlement`, `pendingSettlements` (overdue), `recentMatches` |
| `lib/billing/cash.ts` | Shifts: open, movements, expected figures, close, review |
| `lib/billing/period.ts` | `lockPeriod` (forward only), `postingDate` |
| `lib/billing/reports.ts` | `billingReport`, `invoiceExportRows` |
| `lib/billing/reversals.ts` | + unidentified deposits, exception ownership |
| `app/(dashboard)/billing/reconcile`, `cash`, `reports`, `app/api/billing/export` | Screens, actions, CSV |
| `prisma/migrations/20261204120000_billing_reconcile_cash` | Settlement matches, cash shifts, period lock, posted date |

### Configuration

| Capability | Default roles |
|---|---|
| `billing.reconcile` | accounts |
| `billing.cash` | front desk, branch manager, accounts |
| `billing.cash.review` | branch manager, accounts |
| `billing.period` | accounts |
| `billing.reports` | branch manager, sales head, accounts |

### Limitations

- No bank-statement import: deposits are matched by hand from the statement.
- The export is a download — no push to an accounting system, so no acknowledgement or
  retry beyond downloading again.
- Expected settlement dates are rules of thumb (POS next day, EMI 7 days), not per
  provider.
- The period lock affects posting dates of payments; invoices are always issued "now",
  and cancellations post on their approval date. No separate GST-return period is modelled.
- Reports are on-screen for a chosen range; no scheduled delivery yet.

## Phase 7 — Transfers, legacy import, reviewed merge, invoice delivery, ledger health (built, `dev`)

### Trigger

- A patient's money or package sessions are needed under a different GSTIN (e.g. paid in
  Mumbai, treated in Bengaluru) → **Transfers to another GSTIN** on the patient's money page.
- Go-live: prepaid balances from the previous system → `npm run import:legacy-prepaid`.
- A duplicate lead holds money, so the ordinary merge refuses it → Accounts' **reviewed
  merge** on the duplicate's money page.
- An invoice is issued → **Send on WhatsApp** on the invoice page.
- Any time → **Ledger health** on Accounts review, or `npm run check:ledger`.

### Step by step

1. **Transfer request** (PKG12, D06). Choose money (amounts from that GSTIN's prepaid
   records) or sessions (N free units of one package item), the destination GSTIN and the
   reason. Money is **reserved** at once (a `transfer` hold) so it can't be spent while
   under review; nothing moves. Sessions are checked as free but not reserved.
2. **Two approvals**. The source and destination sides each approve — two different
   people, neither the requester. The second approval must carry the **arrangement
   reference** (supplier, contract, tax, settlement). Either approver can reject; a
   rejection releases the reserved money.
3. **Carry out** (Accounts, once — re-running does nothing). Money: the hold is redeemed
   at the source; each part becomes a new advance portion of the SAME original payment on
   a destination record dated with that payment's own date — still one payment, no new
   collection. Sessions: the units are retired at the source, its undelivered value
   reduced proportionally, and a new package at the destination is granted those units
   with that value (deferred value is never counted twice). Either way an **Inter-entity
   transfer to settle** item appears on Accounts review. The destination record shows
   the line as "transferred from <GSTIN>" with only the amount that landed.
4. **Legacy prepaid import** (PC08). CSV: `legacy_id, lead_id (or phone), entity_code,
   branch_code, payment_date, mode, amount, reference, used_amount, refunded_amount`.
   Each row becomes a confirmed payment with its original date (basis `legacy_import`),
   credited in full, then the used and refunded parts are written as ledger movements —
   so only the true remainder is available (₹20,000 with ₹12,000 used → ₹8,000). Rows
   are **quarantined**, not guessed, when the patient can't be identified with certainty
   (no match, or a phone shared by several patients), the entity/branch is unknown, the
   date is invalid or future, or used + refunded exceeds the amount. Dry run by default;
   `APPLY=1` writes; `--report out.csv` lists every row's outcome. Each `legacy_id`
   imports once, so re-running is safe. Rows landing on an existing daily record are
   flagged for review.
5. **Reviewed merge** (ENO08, ENO11). On a duplicate holding money, Accounts states how
   they confirmed it's the same person and ticks the attestation. Every billing record
   (payments, prepaid records, DOs, bills, invoices, packages, holds, refunds, transfers,
   exceptions) moves to the original; ledger entries hang off those records, so balances
   travel intact; issued invoices keep their snapshot. Refused if both patients have a
   prepaid record for the same GSTIN and date. An alias row remembers the merged id. The
   ordinary lead merge then goes ahead.
6. **Sending an invoice** (INV12, ENO20). The PDF from the snapshot goes as a WhatsApp
   document inside the 24-hour window, or via the approved template in
   `WHATSAPP_TEMPLATE_INVOICE` outside it. One key per click (a double-click sends once);
   sending again asks first. A cancelled invoice is never sent. A failure is recorded and
   listed on Accounts review as **Invoice not delivered**.
7. **Ledger health** (NFR). Re-derives every balance and lists anything impossible:
   negative available/held on a prepaid portion, a credit not equal to its portion, a bill
   payment used beyond what was paid, an invoice whose funding ≠ its total, held
   replacement money applied twice, package units or deferred value below zero, a
   transfer that didn't land in full. Active holds older than 30 days are warnings. It
   changes nothing; `check:ledger` exits 1 on a problem so it can gate a deploy.

### Key files

| File | Role |
|---|---|
| `lib/billing/transfers.ts` | `requestTransfer`, `approveTransfer`, `rejectTransfer`, `executeTransfer`, `transfersForLead` |
| `lib/billing/legacyImport.ts`, `scripts/importLegacyPrepaid.ts` | PC08 import (CSV parse, identify, quarantine, apply) |
| `lib/billing/merge.ts` | `reviewMoneyMerge`, `survivorOf` |
| `lib/billing/delivery.ts` | `sendInvoice` (injectable sender), `deliveriesFor` |
| `lib/billing/invariants.ts`, `scripts/checkLedger.ts` | Ledger health |
| `lib/billing/ledger.ts` | + `closeHoldInTx` (close a hold inside a caller's transaction) |
| `components/billing/TransfersPanel.tsx`, `SendInvoice.tsx` | Screens |
| `prisma/migrations/20261205120000_billing_transfers_merge_delivery` | TransferRequest, LeadMergeAlias, InvoiceDelivery |

### Configuration

| Capability | Default roles |
|---|---|
| `billing.transfer.request` | front desk, branch manager, accounts |
| `billing.transfer.approve` | branch manager, sales head, accounts |
| `billing.transfer.execute` | accounts |
| `billing.merge.review` | accounts |
| `billing.invoice.send` | front desk, branch manager, accounts |

Env: `WHATSAPP_TEMPLATE_INVOICE` (approved document-header template, `{{1}}` = patient
name) and `WHATSAPP_TEMPLATE_INVOICE_LANG` (default `en`). Without the template, an invoice
can be sent only inside the 24-hour window.

### Limitations

- Inter-entity settlement is an Accounts item, not automatic (PRD P1).
- A session transfer doesn't reserve the units while it's reviewed; execution re-checks
  and refuses if they were used meanwhile.
- The legacy import is a script, not a screen, and imports advances only (no legacy
  invoices or packages).
- No load/concurrency test harness (X18–X22): correctness under concurrency rests on the
  row locks and unique keys exercised by `check:billing`.
- Ledger health runs on every Accounts review load; fine at clinic scale, worth caching
  if volumes grow.

## After launch — New sale (POS) and finding unbilled money (built, `dev`, 2026-12-11)

Business feedback: staff couldn't see how to add a service to a patient and get it paid,
took a ₹5,000 payment with no bill, and then couldn't find "its invoice" anywhere.

### New sale (`/billing/pos`, `billing.bill`)

One screen: find the patient → **Start sale** at a branch (or from an open quote, or carry
on a sale already started) → add services and packages from the price list (the ordinary
`BillEditor`: quantities, final price with reason, discounts, GST). The item picker is a
dropdown: clicking it lists everything on sale at that branch, packages first, then items
grouped by category; typing narrows it (every word, any order, name/code/category), and
arrow keys + Enter pick (2026-12-21; it was a search box that showed nothing until two
letters were typed) → **Payment** → one
button, *Take ₹X & issue invoice*, which lands on the issued invoice.

The till (`components/billing/PosCheckout.tsx`) offers the patient's own available money
first (prepaid records, unused bill payments — auto-filled, editable), then **Take payment
now** rows: cash, card (reference + "terminal showed Successful"), UPI, bank transfer —
add a row to split across modes. It must add up exactly to the bill.

`checkout()` in `lib/billing/pos.ts` does nothing new to the money — it runs the manual
steps in order:

1. Refuse early, **before any money is recorded**: bill changed (hash), any non-money
   blocker (`BillView.otherBlockers`: items, stock confirmation, discount approval, invoice
   prefix), short or over, card not Successful, missing reference. Replacement bills
   (from a cancelled invoice) are sent to the bill page.
2. Record each tender with `recordPayment` as a **direct** bill payment, cash first (so the
   s.269ST cash limit fails before anything else lands). Idempotency key
   `pos:<operationKey>:<n>` — a double click or retry records each once.
3. A UPI/bank tender is pending until Accounts verifies it → stop: the bill waits (Invoices →
   Bills in progress, reopens in the POS), the pending transfer shows on the till, and once
   verified it appears as the patient's money and the same button issues.
4. `setFunding` (existing choices + the new portions, de-duplicated) → `issueInvoice` with
   key `pos:<operationKey>`. A retry returns the same invoice.

If a later step fails after a payment went in, that payment is an ordinary confirmed,
unused bill payment; the till clears its rows and starts a fresh key, and the money shows
as the patient's own on reload. Capabilities: `billing.bill` to open it, plus
`billing.payment.record` to take money and `billing.invoice.issue` to finish.

Entry points: sidebar **New sale**; Payments page banner; patient money page button;
Invoices → Bills in progress and "Make the bill".

### Where's the invoice for that payment? (`lib/billing/unbilled.ts`)

- **Payments → Recently recorded** has an **Invoice** column: the invoice number(s) the
  payment's money paid for (`invoicesForPayments`, via `InvoiceFunding`), or *not billed
  yet — make the bill* (opens the POS for that patient).
- **Invoices → Paid, not yet invoiced**: per patient and GSTIN, confirmed money not on any
  invoice — unused bill payments (`directLeft`) and available prepaid — with **Make the
  bill**. Invoice search also matches the patient's phone. Empty started sales are hidden
  from Bills in progress.

Checks: four `check:billing` cases (now 102) — split cash+card issues once and a retry
changes nothing; refusals record no money; prepaid + UPI waits, then issues after
verification; unbilled money is listed.

## Quote list vs price list (built, `dev`, 2026-12-21)

Quotes still price from the quote catalogue (`CatalogItem`, 182 services and 189
packages); bills only from items on sale in the price list. `/billing/items/readiness`
(button **Quote list vs price list** on the items page, `billing.master`) shows every
active catalogue row against its linked billing item: on sale, in the price list but not
on sale (with what's missing), or not in the price list. Packages are listed with "Set up
in Packages" — they are built in the package master, not uploaded as items.

**Download the upload file** (`/api/billing/items/prefilled`, audited) gives every
catalogue service not yet linked, in the item upload format: suggested code
(`<catalogue code>-NN`, the same rule as `seed:billing-items`, now
`suggestItemCode()` in `lib/billing/catalogueReadiness.ts`), name, category, unit
`session`, quoted price, the GST rate unless it was 0 ("NA"), and its `quote_item_id`.
HSN/SAC and price mode are blank, so an unfilled row is rejected on upload.

The upload takes the new optional column **`quote_item_id`**. A new item is created
linked to that catalogue service; an existing unlinked item is linked (with the same
terms, nothing is published). Rejected: an unknown or non-service id, the same id twice
in one file, or an id already linked to another item. Files without the column work as
before. Links are audited (`billing.item.link`).

