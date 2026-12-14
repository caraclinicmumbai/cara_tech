// Patient phone masking (`leads.viewPhone`, lib/rbac.ts).
//
// A telecaller who can read a patient's number can dial it from their own handset, and
// that call never reaches the call log, the recording, or the CQS. So for roles without
// `leads.viewPhone` the number is masked BEFORE it leaves the server — in the page, in
// the props handed to client components (which ride in the RSC payload even when not
// rendered), in action results and in staff Slack alerts. Masking in the browser would
// only hide it from someone who doesn't open dev tools.
//
// The mask keeps enough to recognise a patient on the phone ("ends 123") without being
// dialable: the country code, the first two digits and the last three.
import { can } from "@/lib/rbac";

/// "+91 98XXX XX123" for a +91 mobile; other shapes keep the first and last few digits.
export function maskPhone(phone: string | null | undefined): string {
  const raw = (phone ?? "").trim();
  if (!raw) return raw;
  const digits = raw.match(/\d/g)?.join("") ?? "";
  if (digits.length < 6) return "XXXX";
  // Indian mobile with or without the country code.
  const national = digits.length === 12 && digits.startsWith("91") ? digits.slice(2) : digits;
  if (national.length === 10) {
    const cc = digits.length === 12 || raw.startsWith("+") ? "+91 " : "";
    return `${cc}${national.slice(0, 2)}XXX XX${national.slice(7)}`;
  }
  return `${raw.startsWith("+") ? "+" : ""}${digits.slice(0, 2)}${"X".repeat(digits.length - 5)}${digits.slice(-3)}`;
}

/// Can this role see full patient numbers?
export function canViewPhone(role: string | null | undefined): boolean {
  return can(role, "leads.viewPhone");
}

/// The number as this role may see it.
export function phoneFor(role: string | null | undefined, phone: string | null | undefined): string {
  return canViewPhone(role) ? (phone ?? "") : maskPhone(phone);
}

/// Mask the `phone` field of a record for this role. Leaves the object untouched when
/// the role may see numbers.
export function withPhoneFor<T extends { phone?: string | null }>(role: string | null | undefined, row: T): T {
  if (canViewPhone(role) || row.phone == null) return row;
  return { ...row, phone: maskPhone(row.phone) };
}
