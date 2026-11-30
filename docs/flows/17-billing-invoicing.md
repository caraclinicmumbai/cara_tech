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
