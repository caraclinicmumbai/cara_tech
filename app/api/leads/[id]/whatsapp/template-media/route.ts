// Send an approved template whose HEADER is a file (a brochure PDF, a photo, a video) to a
// lead (§WhatsApp templates). Meta refuses such a template without the file, so the agent
// picks one in the template picker and it travels here with the template's name, language
// and body variables. A route handler rather than a Server Action for the same reason as
// the chat attachment route: the file can be larger than a Server Action body allows.
import { NextResponse } from "next/server";
import { requireApiCapability } from "@/lib/apiAuth";
import { sendLeadTemplate } from "@/lib/messages";
import { uploadWhatsAppMedia } from "@/lib/providers/whatsapp";
import { classifyAttachment } from "@/lib/whatsappMedia";
import { buildTemplateComponents, listUsableTemplates } from "@/lib/whatsappTemplates";

/// The kind of file each media header takes.
const HEADER_KIND = { DOCUMENT: "document", IMAGE: "image", VIDEO: "video" } as const;

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { denied, email } = await requireApiCapability("leads.whatsapp");
  if (denied) return denied;
  const { id } = await params;

  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  const name = String(form?.get("name") ?? "");
  const language = String(form?.get("language") ?? "");
  let bodyParams: string[] = [];
  try {
    const raw = JSON.parse(String(form?.get("params") ?? "[]"));
    if (Array.isArray(raw)) bodyParams = raw.map(String);
  } catch {
    return NextResponse.json({ error: "Bad template variables" }, { status: 400 });
  }
  if (!(file instanceof File)) return NextResponse.json({ error: "Attach the file this template sends" }, { status: 400 });

  const template = (await listUsableTemplates()).find((t) => t.name === name && t.language === language);
  if (!template) return NextResponse.json({ error: `Template "${name}" isn't approved or has been disabled` }, { status: 400 });
  const kind = HEADER_KIND[template.headerFormat as keyof typeof HEADER_KIND];
  if (!kind) return NextResponse.json({ error: `Template "${name}" doesn't take a file` }, { status: 400 });

  const filename = file.name || "attachment";
  const verdict = classifyAttachment(filename, file.type, file.size);
  if (!verdict.ok) return NextResponse.json({ error: verdict.error }, { status: 400 });
  if (verdict.kind !== kind) {
    const wanted = kind === "document" ? "a PDF or other document" : kind === "image" ? "a JPG or PNG photo" : "an MP4 video";
    return NextResponse.json({ error: `"${name}" sends ${wanted}; "${filename}" isn't one` }, { status: 400 });
  }

  const mediaId = await uploadWhatsAppMedia(Buffer.from(await file.arrayBuffer()), verdict.mime, filename);
  if (!mediaId) return NextResponse.json({ error: `Could not upload "${filename}" to WhatsApp` }, { status: 502 });

  // Only a document carries a filename; it's what the patient sees on the attachment.
  const media = kind === "document" ? { id: mediaId, filename } : { id: mediaId };
  const components = [
    { type: "header", parameters: [{ type: kind, [kind]: media }] },
    ...(buildTemplateComponents(bodyParams) ?? []),
  ];
  const res = await sendLeadTemplate(id, name, language, components, {
    automated: false,
    sentBy: email,
    headerMediaId: mediaId,
  });
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: 502 });
  return NextResponse.json({ ok: true }, { status: 200 });
}
