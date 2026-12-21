"use client";

// The verdict buttons under one shared phone number (/leads/shared-numbers): same person,
// different people, or take a verdict back. Records a decision only — no lead changes.
import { useState, useTransition } from "react";
import { clearSharedNumberReviewAction, reviewSharedNumberAction } from "@/app/(dashboard)/leads/shared-numbers/actions";
import type { ReviewVerdict } from "@/lib/sharedPhones";

export function SharedNumberReview({ leadId, current }: { leadId: string; current: ReviewVerdict | null }) {
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function review(verdict: ReviewVerdict) {
    setError(null);
    start(async () => {
      const r = await reviewSharedNumberAction(leadId, verdict, note);
      if (!r.ok) setError(r.error);
      else setNote("");
    });
  }

  function clear() {
    setError(null);
    start(async () => {
      const r = await clearSharedNumberReviewAction(leadId);
      if (!r.ok) setError(r.error);
    });
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <input
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="Note (optional), e.g. mother and son"
        maxLength={500}
        className="cara-input w-72!"
        disabled={pending}
      />
      <button
        type="button"
        className={`cara-btn${current === "same_person" ? " cara-btn-primary" : ""}`}
        disabled={pending}
        onClick={() => review("same_person")}
      >
        Same person
      </button>
      <button
        type="button"
        className={`cara-btn${current === "different_people" ? " cara-btn-primary" : ""}`}
        disabled={pending}
        onClick={() => review("different_people")}
      >
        Different people
      </button>
      {current && (
        <button type="button" className="cara-btn" disabled={pending} onClick={clear}>
          Undo
        </button>
      )}
      {error && <span className="cara-note text-red-600">{error}</span>}
    </div>
  );
}
