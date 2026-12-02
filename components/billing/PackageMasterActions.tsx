"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { openPackageDraftAction, retirePackageAction } from "@/app/(dashboard)/billing/packages/actions";

export function PackageMasterActions({ packageId, canOpenDraft, canRetire }: { packageId: string; canOpenDraft: boolean; canRetire: boolean }) {
  const router = useRouter();
  const [err, setErr] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const go = (fn: () => Promise<{ ok: boolean; error?: string }>) =>
    start(async () => {
      const r = await fn();
      setErr(r.ok ? null : (r.error ?? "Could not save"));
      if (r.ok) router.refresh();
    });
  return (
    <div className="flex items-center gap-2">
      {canOpenDraft && (
        <button type="button" className="cara-btn" disabled={pending} onClick={() => go(() => openPackageDraftAction(packageId))}>
          Change (new version)
        </button>
      )}
      {canRetire && (
        <button
          type="button"
          className="cara-btn cara-btn-danger"
          disabled={pending}
          onClick={() => {
            const reason = window.prompt("Why is this package no longer sold? Patients who bought it keep everything.");
            if (reason?.trim()) go(() => retirePackageAction(packageId, reason));
          }}
        >
          Stop selling
        </button>
      )}
      {err && <span className="text-sm text-danger">{err}</span>}
    </div>
  );
}
