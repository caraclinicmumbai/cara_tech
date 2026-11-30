"use client";

// Bulk upload of the item master (§3.4 BIL01, upload contract): choose a CSV → preview
// (validated on the server, nothing written) → publish the clean rows with a reason.
// Rejected rows come back as a downloadable error file to fix and re-upload.
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { previewUploadAction, applyUploadAction } from "@/app/(dashboard)/billing/items/actions";
import type { UploadRow } from "@/lib/billing/upload";

const ACTION_LABEL: Record<UploadRow["action"], string> = {
  create: "New item",
  update: "New version",
  unchanged: "No change",
  error: "Rejected",
};
const ACTION_BADGE: Record<UploadRow["action"], string> = {
  create: "cara-badge cara-badge-success",
  update: "cara-badge cara-badge-info",
  unchanged: "cara-badge",
  error: "cara-badge cara-badge-danger",
};

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

export function ItemUpload({ template, columns }: { template: string; columns: string[] }) {
  const router = useRouter();
  const [csv, setCsv] = useState("");
  const [fileName, setFileName] = useState("");
  const [rows, setRows] = useState<UploadRow[] | null>(null);
  const [applied, setApplied] = useState<number | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const toApply = rows?.filter((r) => r.action === "create" || r.action === "update").length ?? 0;
  const rejected = rows?.filter((r) => r.action === "error") ?? [];

  function preview(text: string) {
    setError(null);
    setApplied(null);
    start(async () => {
      const r = await previewUploadAction(text);
      if (r.ok) setRows(r.rows ?? []);
      else {
        setRows(null);
        setError(r.error ?? "Could not read the file");
      }
    });
  }

  function apply() {
    setError(null);
    start(async () => {
      const r = await applyUploadAction(csv, reason);
      if (r.ok) {
        setRows(r.rows ?? []);
        setApplied(r.published ?? 0);
        router.refresh();
      } else setError(r.error ?? "Could not publish");
    });
  }

  function errorCsv(): string {
    const cell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    return [
      [...columns, "errors"].join(","),
      ...rejected.map((r) => [...columns.map((c) => cell(r.raw[c] ?? "")), cell(r.errors.join("; "))].join(",")),
    ].join("\n");
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="cara-btn" onClick={() => download("billing-items-template.csv", template)}>
          Download template
        </button>
        <label className="cara-btn cursor-pointer">
          Choose CSV…
          <input
            type="file"
            accept=".csv,text/csv"
            className="hidden"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              if (!file) return;
              const text = await file.text();
              setFileName(file.name);
              setCsv(text);
              preview(text);
              e.target.value = "";
            }}
          />
        </label>
        {fileName && <span className="cara-note">{fileName}</span>}
        {pending && <span className="cara-note">Working…</span>}
      </div>

      {error && <div className="cara-callout cara-callout-danger">{error}</div>}

      {applied !== null && (
        <div className="cara-callout cara-callout-success">
          Published {applied} item version(s).{rejected.length > 0 && ` ${rejected.length} row(s) were rejected — download them below, fix and re-upload.`}
        </div>
      )}

      {rows && (
        <>
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span>{rows.length} row(s):</span>
            {(["create", "update", "unchanged", "error"] as const).map((a) => (
              <span key={a} className={ACTION_BADGE[a]}>
                {ACTION_LABEL[a]} {rows.filter((r) => r.action === a).length}
              </span>
            ))}
            {rejected.length > 0 && (
              <button type="button" className="cara-btn" onClick={() => download("billing-items-errors.csv", errorCsv())}>
                Download rejected rows
              </button>
            )}
          </div>

          {applied === null && toApply > 0 && (
            <div className="flex flex-wrap items-end gap-3">
              <label className="min-w-[18rem] flex-1 space-y-1">
                <span className="cara-label">Reason (recorded on every version)</span>
                <input className="cara-input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Approved master list v6" />
              </label>
              <button type="button" className="cara-btn cara-btn-primary" disabled={pending || !reason.trim()} onClick={apply}>
                Publish {toApply} row(s)
              </button>
            </div>
          )}

          <div className="cara-card cara-scroll-x p-0">
            <table className="cara-table">
              <thead>
                <tr>
                  <th>Line</th>
                  <th>Code</th>
                  <th>Name</th>
                  <th>Result</th>
                  <th>Problems</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.line}>
                    <td>{r.line}</td>
                    <td className="font-mono text-xs">{r.code || "—"}</td>
                    <td>{r.name || "—"}</td>
                    <td>
                      <span className={ACTION_BADGE[r.action]}>{ACTION_LABEL[r.action]}</span>
                    </td>
                    <td className="text-xs">{r.errors.join("; ")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
