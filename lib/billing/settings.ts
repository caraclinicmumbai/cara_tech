// Billing operating switches (§3.4). Admin-editable through AppSetting (lib/settings.ts),
// declared here beside the module that reads them. Deliberately import-free, because
// lib/settings.ts imports these defaults (a cycle would leave them undefined at load).

/// Charge IGST instead of CGST + SGST (INV03). OFF by default: every current CARA sale is
/// a local supply. Turning it on is for a validated inter-state profile only —
/// nationality or a home address elsewhere is never a reason (R3).
export const BILLING_IGST_ENABLED = "billing.igstEnabled";

/// Round the grand total to the nearest rupee with an explicit "Round off" line (G03).
export const BILLING_ROUND_TO_RUPEE = "billing.roundToRupee";

export const BILLING_SETTING_DEFAULTS: Record<string, unknown> = {
  [BILLING_IGST_ENABLED]: false,
  [BILLING_ROUND_TO_RUPEE]: true,
};
