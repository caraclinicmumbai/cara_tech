"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  sendLeadWhatsApp,
  listWhatsAppTemplates,
  sendLeadWhatsAppTemplate,
} from "@/app/(dashboard)/leads/actions";
import type { WhatsAppTemplate } from "@/lib/whatsappTemplates";
import { TemplateSlashMenu, matchTemplates, searchTemplates, slashTokenAt } from "@/components/TemplateSlashMenu";
import {
  suggestTemplateParams,
  previewTemplate,
  SOURCE_LABELS,
  type LeadTemplateContext,
  type ParamSource,
} from "@/lib/templateFill";
import { formatIst } from "@/lib/datetime";
import { ATTACHMENT_ACCEPT, classifyAttachment, formatBytes } from "@/lib/whatsappMedia";

export type ChatMessage = {
  id: string;
  direction: string; // inbound | outbound
  type: string;
  body: string | null;
  mediaId: string | null;
  templateName: string | null;
  status: string | null;
  sentBy: string | null;
  automated: boolean;
  createdAt: string; // ISO
  updatedAt: string; // ISO — the live stream's cursor
};

const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

function senderLabel(m: ChatMessage): string {
  if (m.direction === "inbound") return "Patient";
  if (m.automated) return "Cara (automated)";
  return m.sentBy ?? "Agent";
}

/// Merge streamed rows into the server-rendered thread: newest version of each id
/// wins (a status tick rewrites an existing bubble), new ids are appended, and the
/// result stays in send order.
function mergeMessages(base: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  if (incoming.length === 0) return base;
  const byId = new Map(base.map((m) => [m.id, m]));
  for (const m of incoming) {
    const prev = byId.get(m.id);
    if (!prev || m.updatedAt > prev.updatedAt) byId.set(m.id, m);
  }
  return [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/// One picked attachment in the composer: a thumbnail for a photo, a file chip otherwise.
function AttachmentChip({ file, onRemove, disabled }: { file: File; onRemove: () => void; disabled: boolean }) {
  const isImage = file.type === "image/jpeg" || file.type === "image/png";
  const thumb = useMemo(() => (isImage ? URL.createObjectURL(file) : null), [file, isImage]);
  useEffect(() => () => {
    if (thumb) URL.revokeObjectURL(thumb);
  }, [thumb]);
  return (
    <div className="flex items-center gap-2 rounded border border-black/10 bg-black/5 py-1 pl-1 pr-2 text-xs dark:border-white/15 dark:bg-white/10">
      {thumb ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={thumb} alt="" className="h-10 w-10 rounded object-cover" />
      ) : (
        <span className="flex h-10 w-10 items-center justify-center rounded bg-black/5 text-lg dark:bg-white/10">📄</span>
      )}
      <span className="max-w-48 truncate" title={file.name}>
        {file.name}
        <span className="block text-[10px] text-black/45 dark:text-white/45">{formatBytes(file.size)}</span>
      </span>
      <button
        type="button"
        onClick={onRemove}
        disabled={disabled}
        aria-label={`Remove ${file.name}`}
        className="ml-1 text-black/45 hover:text-black disabled:opacity-50 dark:text-white/45 dark:hover:text-white"
      >
        ✕
      </button>
    </div>
  );
}

function latestCursor(messages: ChatMessage[]): string | null {
  let max: string | null = null;
  for (const m of messages) if (!max || m.updatedAt > max) max = m.updatedAt;
  return max;
}

// One continuous WhatsApp thread (automated + manual) for a lead, plus a composer
// that only lets an agent send free-form text inside the 24h service window. The
// thread is live: an SSE stream pushes inbound replies and delivery receipts in
// as they happen, so two agents (or an agent and the chatbot) see the same chat.
export function WhatsAppChat({
  leadId,
  windowOpen,
  optedOut,
  messages,
  leadContext,
  variant = "card",
}: {
  leadId: string;
  windowOpen: boolean;
  optedOut: boolean;
  messages: ChatMessage[];
  leadContext: LeadTemplateContext;
  /// "card" — a bounded panel on the lead page, sized to its content.
  /// "fill" — takes the height it's given, for the WhatsApp inbox's chat pane.
  variant?: "card" | "fill";
}) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  // ── Attachments ──────────────────────────────────────────────────
  // Picked with the paperclip (or pasted), sent one by one through the attachment
  // route; whatever is typed in the box goes as the first file's caption.
  const fileRef = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [progress, setProgress] = useState<string | null>(null);

  function addFiles(list: FileList | File[]) {
    const accepted: File[] = [];
    const refused: string[] = [];
    for (const f of Array.from(list)) {
      const v = classifyAttachment(f.name, f.type, f.size);
      if (v.ok) accepted.push(f);
      else refused.push(v.error);
    }
    setError(refused.length ? refused.join(" ") : null);
    if (accepted.length) setFiles((prev) => [...prev, ...accepted].slice(0, 10));
  }

  // ── "/" quick replies ────────────────────────────────────────────
  // Fetched the first time someone types a slash. File-header templates are left out,
  // as in TemplatePicker: there's nothing to attach from here.
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const [slashTemplates, setSlashTemplates] = useState<WhatsAppTemplate[] | null>(null);
  const slashLoading = useRef(false);
  const [slash, setSlash] = useState<{ start: number; query: string } | null>(null);
  const [slashActive, setSlashActive] = useState(0);
  const slashHits = slashTemplates ? matchTemplates(slashTemplates, slash?.query ?? "") : null;

  function onComposerChange(value: string, caret: number) {
    setText(value);
    const token = slashTokenAt(value, caret);
    setSlash(token);
    setSlashActive(0);
    if (token && !slashTemplates && !slashLoading.current) {
      slashLoading.current = true;
      listWhatsAppTemplates()
        .then((all) => setSlashTemplates(all.filter((t) => !t.requiresMedia)))
        // Left unloaded, so the next slash tries again rather than showing none for good.
        .catch(() => setSlashTemplates(null))
        .finally(() => {
          slashLoading.current = false;
        });
    }
  }

  function insertTemplate(t: WhatsAppTemplate) {
    if (!slash) return;
    const filled = suggestTemplateParams(t.bodyText, leadContext, t.paramCount).map((f) => f.value);
    const body = previewTemplate(t.bodyText, filled);
    const caret = boxRef.current?.selectionStart ?? text.length;
    const next = text.slice(0, slash.start) + body + text.slice(caret);
    setText(next);
    setSlash(null);
    const at = slash.start + body.length;
    requestAnimationFrame(() => {
      boxRef.current?.focus();
      boxRef.current?.setSelectionRange(at, at);
    });
  }

  // A variable we couldn't fill stays as {{2}}; it must not reach the patient like that.
  const unfilled = /\{\{\d+\}\}/.test(text);
  // Deltas the stream has pushed since the page rendered, laid over the
  // server-rendered thread — so a router.refresh() and the live stream can't
  // fight over the same bubble.
  const [streamed, setStreamed] = useState<ChatMessage[]>([]);
  const [live, setLive] = useState(false);
  const items = useMemo(() => mergeMessages(messages, streamed), [messages, streamed]);

  // ── Live thread ──────────────────────────────────────────────────
  // Reconnects are handled by EventSource itself (it replays Last-Event-ID);
  // we only re-open when the lead changes.
  useEffect(() => {
    const since = latestCursor(messages) ?? new Date(Date.now() - SERVICE_WINDOW_MS).toISOString();
    const source = new EventSource(
      `/api/leads/${leadId}/messages/stream?since=${encodeURIComponent(since)}`,
    );
    source.onopen = () => setLive(true);
    source.onerror = () => setLive(false);
    source.addEventListener("messages", (ev) => {
      try {
        const incoming = JSON.parse((ev as MessageEvent).data) as ChatMessage[];
        setStreamed((current) => mergeMessages(current, incoming));
      } catch {
        /* ignore a malformed frame — the next poll resends it */
      }
    });
    return () => {
      source.close();
      setLive(false);
    };
    // `messages` is only the starting cursor; re-running on every refresh would
    // needlessly tear the connection down.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leadId]);

  // ── Auto-scroll ──────────────────────────────────────────────────
  // Follow the conversation, but don't yank an agent who scrolled up to read.
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }, []);
  useEffect(() => {
    const el = scrollRef.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [items]);

  // ── 24h window ───────────────────────────────────────────────────
  // Derived from the thread, so a patient's reply swaps the template picker for
  // the composer the moment it lands — and the window closing 24h later swaps it
  // back. The minute tick is only there to re-check the clock.
  // `now` is read from a timer, never during render (render must stay pure); it
  // is null until the first tick lands, and the server's verdict holds till then.
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const update = () => setNow(Date.now());
    const first = setTimeout(update, 0);
    const t = setInterval(update, 60_000);
    return () => {
      clearTimeout(first);
      clearInterval(t);
    };
  }, []);
  const isWindowOpen = useMemo(() => {
    if (now === null) return windowOpen;
    let lastInbound = 0;
    for (const m of items) {
      if (m.direction !== "inbound") continue;
      const t = new Date(m.createdAt).getTime();
      if (t > lastInbound) lastInbound = t;
    }
    // No inbound at all in the thread → trust the server's verdict.
    if (lastInbound === 0) return windowOpen;
    return now - lastInbound < SERVICE_WINDOW_MS;
  }, [items, windowOpen, now]);

  function send() {
    const body = text.trim();
    if (files.length) return sendFiles(body);
    if (!body) return;
    setError(null);
    startTransition(async () => {
      const res = await sendLeadWhatsApp(leadId, body);
      if (res.ok) {
        setText("");
        pinnedRef.current = true;
        router.refresh();
      } else {
        setError(res.error ?? "Failed to send");
      }
    });
  }

  function sendFiles(caption: string) {
    setError(null);
    startTransition(async () => {
      const queue = [...files];
      for (let i = 0; i < queue.length; i++) {
        const f = queue[i];
        setProgress(queue.length > 1 ? `Sending ${i + 1} of ${queue.length}…` : "Sending…");
        const form = new FormData();
        form.append("file", f);
        if (i === 0 && caption) form.append("caption", caption);
        let err: string | null = null;
        try {
          const res = await fetch(`/api/leads/${leadId}/whatsapp/attachment`, { method: "POST", body: form });
          if (!res.ok) err = ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `Failed to send "${f.name}"`;
        } catch {
          err = `Failed to send "${f.name}" — check your connection`;
        }
        if (i === 0 && !err) setText("");
        if (err) {
          // Keep what didn't go, so the agent can retry without re-picking.
          setFiles(queue.slice(i));
          setError(err);
          setProgress(null);
          router.refresh();
          return;
        }
      }
      setFiles([]);
      setProgress(null);
      pinnedRef.current = true;
      router.refresh();
    });
  }

  return (
    <div
      className={
        variant === "fill"
          ? "flex h-full min-h-0 flex-col"
          : "rounded border border-black/10 dark:border-white/15"
      }
    >
      <div
        ref={scrollRef}
        onScroll={onScroll}
        className={`space-y-2 overflow-y-auto p-4 ${
          variant === "fill" ? "min-h-0 flex-1" : "max-h-96"
        }`}
      >
        {items.length === 0 ? (
          <p className="py-6 text-center text-sm text-black/50 dark:text-white/50">
            No WhatsApp messages yet.
          </p>
        ) : (
          items.map((m) => {
            const inbound = m.direction === "inbound";
            return (
              <div key={m.id} className={`flex ${inbound ? "justify-start" : "justify-end"}`}>
                <div
                  className={`max-w-[75%] rounded-lg px-3 py-2 text-sm ${
                    inbound
                      ? "bg-black/5 dark:bg-white/10"
                      : "cara-bubble-out"
                  }`}
                >
                  <div className="mb-0.5 flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-black/40 dark:text-white/40">
                    <span>{senderLabel(m)}</span>
                    {m.templateName ? (
                      <span
                        title={`Sent using the approved template "${m.templateName}"`}
                        className="rounded bg-black/10 px-1 py-px normal-case tracking-normal dark:bg-white/15"
                      >
                        template · {m.templateName}
                      </span>
                    ) : null}
                  </div>
                  {m.mediaId && m.type === "image" ? (
                    <a href={`/api/whatsapp/media/${m.mediaId}`} target="_blank" rel="noreferrer">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={`/api/whatsapp/media/${m.mediaId}`}
                        alt={m.body ?? "image"}
                        className="max-h-48 rounded"
                      />
                      {m.body && m.body !== "[image]" ? (
                        <div className="mt-1 whitespace-pre-wrap break-words">{m.body}</div>
                      ) : null}
                    </a>
                  ) : m.mediaId ? (
                    <a
                      href={`/api/whatsapp/media/${m.mediaId}`}
                      target="_blank"
                      rel="noreferrer"
                      className="underline"
                    >
                      {m.body ?? `[${m.type}]`}
                    </a>
                  ) : m.templateName && m.body === `[template] ${m.templateName}` ? (
                    // A template sent before we logged its text, whose template is
                    // no longer approved (scripts/backfillTemplateBodies.ts repairs
                    // the rest). Say so plainly rather than showing the marker.
                    <div className="italic text-black/50 dark:text-white/50">
                      Template message — text not recorded
                    </div>
                  ) : (
                    <div className="whitespace-pre-wrap break-words">{m.body ?? `[${m.type}]`}</div>
                  )}
                  <div
                    suppressHydrationWarning
                    className="mt-0.5 text-right text-[10px] text-black/40 dark:text-white/40"
                  >
                    {formatIst(m.createdAt)}
                    {!inbound && m.status ? ` · ${m.status}` : ""}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* In the fixed-height inbox the composer may take at most ~2/3 of the pane and scrolls
          inside it: an open template picker (search, list, preview, a file to attach) used to
          squeeze the thread to nothing and push its Send button below the clipped edge. */}
      <div
        className={`shrink-0 border-t border-black/10 p-3 dark:border-white/15 ${
          variant === "fill" ? "max-h-[65%] overflow-y-auto" : ""
        }`}
      >
        {optedOut ? (
          <p className="txt-bad text-sm">
            This lead opted out — messaging is disabled.
          </p>
        ) : !isWindowOpen ? (
          <TemplatePicker leadId={leadId} leadContext={leadContext} />
        ) : (
          <div className="space-y-2">
            {files.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {files.map((f, i) => (
                  <AttachmentChip
                    key={`${f.name}:${f.size}:${f.lastModified}:${i}`}
                    file={f}
                    disabled={pending}
                    onRemove={() => setFiles((prev) => prev.filter((_, j) => j !== i))}
                  />
                ))}
              </div>
            )}
            <div className="relative flex gap-2">
              <input
                ref={fileRef}
                type="file"
                multiple
                accept={ATTACHMENT_ACCEPT}
                className="hidden"
                onChange={(e) => {
                  if (e.target.files) addFiles(e.target.files);
                  e.target.value = "";
                }}
              />
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                disabled={pending}
                title="Attach a photo, video or document"
                aria-label="Attach a file"
                className="self-end rounded border border-black/15 px-2.5 py-2 text-base leading-none disabled:opacity-50 dark:border-white/20"
              >
                📎
              </button>
              {slash && <TemplateSlashMenu templates={slashHits} active={slashActive} onPick={insertTemplate} />}
              <textarea
                ref={boxRef}
                value={text}
                disabled={pending}
                onChange={(e) => onComposerChange(e.target.value, e.target.selectionStart)}
                onBlur={() => setSlash(null)}
                onPaste={(e) => {
                  if (e.clipboardData.files.length) {
                    e.preventDefault();
                    addFiles(e.clipboardData.files);
                  }
                }}
                onKeyDown={(e) => {
                  if (slash && slashHits?.length) {
                    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                      e.preventDefault();
                      const step = e.key === "ArrowDown" ? 1 : -1;
                      setSlashActive((i) => (i + step + slashHits.length) % slashHits.length);
                      return;
                    }
                    if (e.key === "Enter" || e.key === "Tab") {
                      e.preventDefault();
                      insertTemplate(slashHits[Math.min(slashActive, slashHits.length - 1)]);
                      return;
                    }
                  }
                  if (slash && e.key === "Escape") {
                    setSlash(null);
                    return;
                  }
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !unfilled) send();
                }}
                placeholder={
                  files.length
                    ? "Add a caption (optional)…  (⌘/Ctrl+Enter to send)"
                    : "Type a reply, or / for templates…  (⌘/Ctrl+Enter to send)"
                }
                rows={2}
                className="flex-1 resize-none rounded border border-black/15 bg-transparent px-3 py-2 text-sm dark:border-white/20"
              />
              <button
                onClick={send}
                disabled={pending || (!text.trim() && !files.length) || unfilled}
                className="self-end rounded bg-foreground px-4 py-2 text-sm font-medium text-background disabled:opacity-50"
              >
                {pending ? (progress ?? "Sending…") : "Send"}
              </button>
            </div>
            {unfilled && (
              <p className="txt-warn text-xs">Replace each {"{{…}}"} with the right detail before sending.</p>
            )}
            {error && <p className="txt-bad text-sm">{error}</p>}
          </div>
        )}
        <p className="mt-2 text-[11px] text-black/35 dark:text-white/35">
          {live ? "● Live — new replies appear here automatically" : "○ Reconnecting to live chat…"}
        </p>
      </div>
    </div>
  );
}

/// What each kind of template file header asks the agent for.
const HEADER_FILES: Record<string, { label: string; accept: string }> = {
  DOCUMENT: { label: "PDF", accept: ".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt" },
  IMAGE: { label: "Photo", accept: "image/jpeg,image/png,.jpg,.jpeg,.png" },
  VIDEO: { label: "Video", accept: "video/mp4,video/3gpp,.mp4,.3gp" },
};

// Re-open a closed 24h window by sending an APPROVED template. Templates are
// fetched lazily (only when the agent opens the picker), and a search box narrows the
// list by name or message text, since a clinic soon has too many to scroll. Body variables are
// pre-filled from the lead — the patient's name, treatment, clinic, rep — and
// the preview shows the exact message that will land on their phone. A template whose
// header is a file (a brochure PDF, a photo) asks for that file before it can be sent.
function TemplatePicker({
  leadId,
  leadContext,
}: {
  leadId: string;
  leadContext: LeadTemplateContext;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [templates, setTemplates] = useState<WhatsAppTemplate[] | null>(null);
  const [loading, setLoading] = useState(false);
  /// "name:language" — one template name can be approved in several languages.
  const [selected, setSelected] = useState("");
  const [query, setQuery] = useState("");
  /// The file a media-header template sends, picked by the agent.
  const [file, setFile] = useState<File | null>(null);
  const [params, setParams] = useState<string[]>([]);
  const [sources, setSources] = useState<ParamSource[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const keyOf = (t: WhatsAppTemplate) => `${t.name}:${t.language}`;
  const current = templates?.find((t) => keyOf(t) === selected);
  const shown = templates ? searchTemplates(templates, query) : [];

  async function loadTemplates() {
    setLoading(true);
    setError(null);
    try {
      setTemplates(await listWhatsAppTemplates());
    } catch {
      // Not "no templates": WhatsApp couldn't be reached. Stay unloaded so a retry works.
      setTemplates(null);
      setError("Couldn't reach WhatsApp to load the templates. Try again in a moment.");
    } finally {
      setLoading(false);
    }
  }

  async function openPicker() {
    setOpen(true);
    if (templates && templates.length > 0) return;
    await loadTemplates();
  }

  function pick(t: WhatsAppTemplate | undefined) {
    setSelected(t ? keyOf(t) : "");
    setFile(null);
    if (!t) {
      setParams([]);
      setSources([]);
      return;
    }
    const filled = suggestTemplateParams(t.bodyText, leadContext, t.paramCount);
    setParams(filled.map((f) => f.value));
    setSources(filled.map((f) => f.source));
  }

  function setParam(i: number, value: string) {
    setParams((prev) => {
      const next = [...prev];
      next[i] = value;
      return next;
    });
  }

  const missing = params.some((p) => !p.trim());
  const header = current?.requiresMedia ? HEADER_FILES[current.headerFormat ?? ""] : undefined;

  // Meta refuses a file-header template without its file ("Format mismatch, expected
  // DOCUMENT, received UNKNOWN"), so it goes with the file through its own route.
  async function sendWithFile(t: WhatsAppTemplate): Promise<{ ok: boolean; error?: string }> {
    if (!file) return { ok: false, error: "Attach the file this template sends" };
    const form = new FormData();
    form.append("file", file);
    form.append("name", t.name);
    form.append("language", t.language);
    form.append("params", JSON.stringify(params));
    try {
      const res = await fetch(`/api/leads/${leadId}/whatsapp/template-media`, { method: "POST", body: form });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      return res.ok ? { ok: true } : { ok: false, error: body.error ?? "Failed to send template" };
    } catch {
      return { ok: false, error: "Couldn't reach the server" };
    }
  }

  function sendTemplate() {
    if (!current) return;
    setError(null);
    startTransition(async () => {
      const res = current.requiresMedia ? await sendWithFile(current) : await sendLeadWhatsAppTemplate(leadId, current.name, current.language, params);
      if (res.ok) {
        setOpen(false);
        setSelected("");
        setFile(null);
        setQuery("");
        setParams([]);
        setSources([]);
        router.refresh();
      } else {
        setError(res.error ?? "Failed to send template");
      }
    });
  }

  if (!open) {
    return (
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm text-black/50 dark:text-white/50">
          ⏳ Outside the 24h reply window — send an approved template to re-open the chat.
        </p>
        <button
          onClick={openPicker}
          className="shrink-0 rounded border border-black/15 px-3 py-1.5 text-sm dark:border-white/20"
        >
          Send template
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {loading ? (
        <p className="text-sm text-black/50 dark:text-white/50">Loading templates…</p>
      ) : templates && templates.length > 0 ? (
        <>
          {current ? (
            // Chosen: the list folds to this one line so the preview, variables, file and
            // Send fit on screen.
            <div className="flex items-center justify-between gap-2 rounded border border-black/15 px-3 py-2 text-sm dark:border-white/20">
              <span className="min-w-0 truncate font-medium">
                {`✓ ${current.name} `}
                <span className="font-normal text-cara-muted">({current.language})</span>
              </span>
              <button type="button" onClick={() => pick(undefined)} className="shrink-0 text-xs underline">
                Change
              </button>
            </div>
          ) : (
            <>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              // Enter takes the top match, so a known template is two keystrokes away.
              if (e.key === "Enter" && shown.length) {
                e.preventDefault();
                pick(shown[0]);
              }
            }}
            placeholder={`Search ${templates.length} templates by name or text…`}
            aria-label="Search templates"
            autoFocus
            className="cara-input"
          />
          <div
            role="listbox"
            aria-label="Approved templates"
            className="max-h-60 overflow-auto rounded border border-black/15 dark:border-white/20"
          >
            {shown.length === 0 ? (
              <p className="px-3 py-2 text-sm text-cara-muted">{`No template matches "${query.trim()}".`}</p>
            ) : (
              shown.map((t) => {
                const on = keyOf(t) === selected;
                return (
                  <button
                    key={keyOf(t)}
                    type="button"
                    role="option"
                    aria-selected={on}
                    onClick={() => pick(on ? undefined : t)}
                    className={`block w-full border-b border-black/5 px-3 py-2 text-left last:border-b-0 hover:bg-black/5 dark:border-white/10 dark:hover:bg-white/10 ${on ? "bg-black/5 dark:bg-white/10" : ""}`}
                  >
                    <span className="block text-sm font-medium">
                      {on ? "✓ " : ""}
                      {t.name} <span className="font-normal text-cara-muted">({t.language})</span>
                      {t.requiresMedia && (
                        <span className="ml-1.5 rounded bg-black/5 px-1.5 py-0.5 text-[10px] font-normal text-cara-muted dark:bg-white/10">
                          {`📎 ${HEADER_FILES[t.headerFormat ?? ""]?.label ?? "file"}`}
                        </span>
                      )}
                    </span>
                    <span className="block truncate text-xs text-cara-muted">{t.bodyText}</span>
                  </button>
                );
              })
            )}
          </div>
            </>
          )}
          {/* The file first: it's what the agent must do, and a long preview hid it. */}
          {current && header && (
            <label className="block space-y-0.5">
              <span className="text-[11px] text-black/45 dark:text-white/45">
                {`This template sends ${header.label === "PDF" ? "a PDF" : `a ${header.label.toLowerCase()}`} with the message. Choose the file:`}
              </span>
              <input
                type="file"
                accept={header.accept}
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                className="block w-full text-sm file:mr-3 file:rounded file:border file:border-black/15 file:bg-transparent file:px-3 file:py-1.5 file:text-sm dark:file:border-white/20"
              />
            </label>
          )}
          {current && (
            <>
              <div className="rounded bg-black/5 px-3 py-2 dark:bg-white/10">
                <div className="mb-1 text-[10px] uppercase tracking-wide text-black/40 dark:text-white/40">
                  Message preview
                </div>
                <p className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words text-sm">
                  {previewTemplate(current.bodyText, params)}
                </p>
              </div>
              {params.map((p, i) => {
                const label = SOURCE_LABELS[sources[i] ?? "manual"];
                return (
                  <label key={i} className="block space-y-0.5">
                    <span className="text-[11px] text-black/45 dark:text-white/45">
                      {`Variable {{${i + 1}}}`}
                      {label ? ` — auto-filled with the ${label}` : ""}
                    </span>
                    <input
                      value={p}
                      placeholder={`Variable {{${i + 1}}}`}
                      onChange={(e) => setParam(i, e.target.value)}
                      className="w-full rounded border border-black/15 bg-transparent px-3 py-2 text-sm dark:border-white/20"
                    />
                  </label>
                );
              })}
              {missing && (
                <p className="txt-warn text-xs">
                  Fill every variable — WhatsApp rejects a template with an empty one.
                </p>
              )}
            </>
          )}
          {current && header && !file && (
            <p className="txt-warn text-xs">{`Choose the ${header.label === "PDF" ? "PDF" : header.label.toLowerCase()} above — Send template turns on once it's attached.`}</p>
          )}
          {/* Pinned to the bottom of the scrolling composer, so Send is always in view. */}
          <div className="sticky bottom-0 flex gap-2 bg-background pt-2">
            <button
              onClick={sendTemplate}
              disabled={pending || !current || missing || (!!header && !file)}
              className="rounded bg-foreground px-4 py-2 text-sm font-medium text-background disabled:opacity-50"
            >
              {pending ? "Sending…" : "Send template"}
            </button>
            <button
              onClick={() => setOpen(false)}
              className="rounded border border-black/15 px-3 py-2 text-sm dark:border-white/20"
            >
              Cancel
            </button>
          </div>
        </>
      ) : templates === null ? (
        <p className="text-sm">
          <button onClick={loadTemplates} className="underline">
            Try again
          </button>
          <button onClick={() => setOpen(false)} className="ml-3 underline">
            Close
          </button>
        </p>
      ) : (
        <p className="text-sm text-black/50 dark:text-white/50">
          No approved templates found — set WHATSAPP_WABA_ID and get a template approved in Meta.
          <button onClick={() => setOpen(false)} className="ml-2 underline">
            Close
          </button>
        </p>
      )}
      {error && <p className="txt-bad text-sm">{error}</p>}
    </div>
  );
}
