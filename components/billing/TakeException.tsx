"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { assignExceptionAction } from "@/app/(dashboard)/billing/reconcile/actions";

/// Become the person working an Accounts item (PAY15).
export function TakeException({ id }: { id: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <button type="button" className="text-xs underline" disabled={pending} onClick={() => start(async () => { const r = await assignExceptionAction(id); if (r.ok) router.refresh(); })}>
      take it
    </button>
  );
}
