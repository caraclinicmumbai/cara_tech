"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { resolveExceptionAction } from "@/app/(dashboard)/billing/exceptions/actions";

/// Record how Accounts settled an exception — evidence, reference, approval. It moves no
/// money and creates no refund, credit or prepaid balance.
export function ExceptionResolve({ id }: { id: string }) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <input className="cara-input w-96!" placeholder="How it was resolved (evidence, reference, approval)" value={text} onChange={(e) => setText(e.target.value)} />
      <button
        type="button"
        className="cara-btn"
        disabled={pending || !text.trim()}
        onClick={() =>
          start(async () => {
            const r = await resolveExceptionAction(id, text);
            setMsg(r.ok ? null : (r.error ?? "Could not save"));
            if (r.ok) router.refresh();
          })
        }
      >
        Mark resolved
      </button>
      {msg && <span className="text-sm text-danger">{msg}</span>}
    </div>
  );
}
