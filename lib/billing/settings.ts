// Billing operating switches (§3.4). Admin-editable through AppSetting (lib/settings.ts),
// declared here beside the module that reads them. Deliberately import-free, because
// lib/settings.ts imports these defaults (a cycle would leave them undefined at load).

/// Charge IGST instead of CGST + SGST (INV03). OFF by default: every current CARA sale is
/// a local supply. Turning it on is for a validated inter-state profile only —
/// nationality or a home address elsewhere is never a reason (R3).
export const BILLING_IGST_ENABLED = "billing.igstEnabled";

/// Round the grand total to the nearest rupee with an explicit "Round off" line (G03).
export const BILLING_ROUND_TO_RUPEE = "billing.roundToRupee";

/// Cash from one patient on one day may not reach this many rupees (PAY01 "statutory
/// cash aggregation checks"; Income-tax Act s.269ST bars receiving ₹2,00,000 or more in
/// cash from one person in a day). The desk is stopped before it records the payment.
export const BILLING_CASH_DAILY_LIMIT = "billing.cashDailyLimit";

/// How far below the approved price a line may be billed — by final-price override and
/// discounts combined — before a second person must approve it (BIL06, ENO03). Percent.
export const BILLING_DISCOUNT_LIMIT_PCT = "billing.discountLimitPct";

export const BILLING_SETTING_DEFAULTS: Record<string, unknown> = {
  [BILLING_DISCOUNT_LIMIT_PCT]: 10,
  [BILLING_IGST_ENABLED]: false,
  [BILLING_ROUND_TO_RUPEE]: true,
  [BILLING_CASH_DAILY_LIMIT]: 200000,
};
