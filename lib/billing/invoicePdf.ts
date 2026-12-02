// The tax invoice PDF (§3.4 INV06, INV12). Rendered from the invoice's frozen snapshot —
// never from today's master — so a reprint is the document that was issued. Carries the
// Rule 46 particulars for a B2C supply: supplier name, address and GSTIN; serial number
// and date; recipient; HSN/SAC; quantity; value; discount; taxable value; rate and
// amount of each tax; place of supply; the rate-wise summary; amount in words.
// pdfkit's standard fonts can't draw ₹, so amounts read "Rs." as on the quote PDF.
import PDFDocument from "pdfkit";
import type { InvoiceSnapshot } from "@/lib/billing/bills";

const CLINIC_NAME = process.env.CLINIC_NAME ?? "Cara Clinic";

function rs(v: string | number): string {
  return `Rs. ${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function num(v: string | number): string {
  return Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function istDate(iso: string): string {
  return new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }).format(new Date(iso));
}

export function buildInvoicePdf(s: InvoiceSnapshot, opts: { cancelled?: boolean } = {}): Promise<Buffer> {
  const c = s.calc;
  const igst = c.taxProfile === "igst";
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 40 });
    const chunks: Buffer[] = [];
    doc.on("data", (b: Buffer) => chunks.push(b));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const left = 40;
    const right = doc.page.width - 40;
    const width = right - left;

    // ── Supplier ──
    doc.font("Helvetica-Bold").fontSize(16).fillColor("#111").text(CLINIC_NAME, left, 40, { width: width * 0.6 });
    doc.font("Helvetica").fontSize(8.5).fillColor("#444");
    doc.text(s.supplier.legalName, { width: width * 0.6 });
    if (s.supplier.address) doc.text(s.supplier.address, { width: width * 0.6 });
    doc.text(`GSTIN: ${s.supplier.gstin}   ·   State: ${s.supplier.stateName} (${s.supplier.stateCode})`, { width: width * 0.6 });
    const supBranch = [s.supplier.branchName, s.supplier.branchAddress, s.supplier.branchPhone].filter(Boolean).join(" — ");
    if (supBranch) doc.text(`Supplied at: ${supBranch}`, { width: width * 0.6 });
    const leftBottom = doc.y;
    doc.font("Helvetica-Bold").fontSize(13).fillColor("#111").text("TAX INVOICE", left, 42, { width, align: "right" });
    doc.font("Helvetica").fontSize(9).fillColor("#444");
    doc.text(`Invoice No.  ${s.number}`, left, 62, { width, align: "right" });
    doc.text(`Date  ${istDate(s.issuedAt)}`, { width, align: "right" });
    doc.text(`Place of supply  ${s.placeOfSupply}`, { width, align: "right" });
    if (s.replaces) doc.text(`Replaces cancelled invoice  ${s.replaces}`, { width, align: "right" });
    if (opts.cancelled) {
      doc.font("Helvetica-Bold").fontSize(11).fillColor("#b00").text("CANCELLED", { width, align: "right" });
    }

    let y = Math.max(leftBottom, doc.y) + 10;
    doc.moveTo(left, y).lineTo(right, y).strokeColor("#ccc").stroke();
    y += 8;
    doc.font("Helvetica").fontSize(8).fillColor("#888").text("BILLED TO", left, y);
    doc.font("Helvetica-Bold").fontSize(10).fillColor("#111").text(s.recipient.name, left, y + 10);
    doc.font("Helvetica").fontSize(8.5).fillColor("#444").text([s.recipient.phone, s.recipient.email].filter(Boolean).join("   ·   "), left, y + 23);
    y += 44;

    // ── Lines ──
    const cols = igst
      ? [
          { k: "item", t: "Item", w: 0.30 },
          { k: "hsn", t: "HSN/SAC", w: 0.10 },
          { k: "qty", t: "Qty", w: 0.06, r: true },
          { k: "val", t: "Value", w: 0.12, r: true },
          { k: "disc", t: "Discount", w: 0.10, r: true },
          { k: "tax", t: "Taxable", w: 0.12, r: true },
          { k: "igst", t: "IGST", w: 0.10, r: true },
          { k: "tot", t: "Total", w: 0.10, r: true },
        ]
      : [
          { k: "item", t: "Item", w: 0.26 },
          { k: "hsn", t: "HSN/SAC", w: 0.09 },
          { k: "qty", t: "Qty", w: 0.05, r: true },
          { k: "val", t: "Value", w: 0.11, r: true },
          { k: "disc", t: "Discount", w: 0.09, r: true },
          { k: "tax", t: "Taxable", w: 0.11, r: true },
          { k: "cgst", t: "CGST", w: 0.095, r: true },
          { k: "sgst", t: "SGST", w: 0.095, r: true },
          { k: "tot", t: "Total", w: 0.10, r: true },
        ];
    const drawRow = (cells: Record<string, string>, opts2: { bold?: boolean; fill?: string; size?: number } = {}) => {
      doc.font(opts2.bold ? "Helvetica-Bold" : "Helvetica").fontSize(opts2.size ?? 8);
      const h = Math.max(...cols.map((col) => doc.heightOfString(cells[col.k] ?? "", { width: col.w * width - 6 }))) + 8;
      if (y + h > doc.page.height - 60) {
        doc.addPage();
        y = 40;
      }
      if (opts2.fill) doc.rect(left, y, width, h).fill(opts2.fill);
      doc.fillColor("#111");
      let x = left;
      for (const col of cols) {
        doc.text(cells[col.k] ?? "", x + 3, y + 4, { width: col.w * width - 6, align: col.r ? "right" : "left" });
        x += col.w * width;
      }
      y += h;
      doc.moveTo(left, y).lineTo(right, y).strokeColor("#eee").stroke();
    };
    drawRow(Object.fromEntries(cols.map((col) => [col.k, col.t])), { bold: true, fill: "#f2f2f2" });
    for (const l of c.lines) {
      const disc = Number(l.referenceBase) - Number(l.taxableValue);
      drawRow({
        item: `${l.name}\n${l.itemCode} · GST ${l.gstRate}%${l.priceMode === "inclusive" ? " · price incl. GST" : ""}`,
        hsn: l.hsnSac,
        qty: l.quantity,
        val: num(l.referenceBase),
        disc: disc > 0 ? num(disc) : disc < 0 ? `+${num(-disc)}` : "-",
        tax: num(l.taxableValue),
        cgst: `${num(l.cgst)}\n@${Number(l.gstRate) / 2}%`,
        sgst: `${num(l.sgst)}\n@${Number(l.gstRate) / 2}%`,
        igst: `${num(l.igst)}\n@${l.gstRate}%`,
        tot: num(l.gross),
      });
    }

    // ── Rate-wise summary (INV04) ──
    y += 12;
    doc.font("Helvetica-Bold").fontSize(9).fillColor("#111").text("Tax summary by rate", left, y);
    y += 14;
    const sumCols = igst ? ["GST rate", "Taxable", "IGST", "Total"] : ["GST rate", "Taxable", "CGST", "SGST", "Total"];
    // Narrower than the totals column start (0.62) so the two blocks never touch.
    const sw = (width * 0.54) / sumCols.length;
    const sumRow = (vals: string[], bold = false) => {
      doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(8).fillColor("#111");
      vals.forEach((v, i) => doc.text(v, left + i * sw, y, { width: sw - 4, align: i === 0 ? "left" : "right" }));
      y += 13;
    };
    sumRow(sumCols, true);
    for (const g of c.rateGroups) sumRow(igst ? [`${g.rate}%`, num(g.taxableValue), num(g.igst), num(g.gross)] : [`${g.rate}%`, num(g.taxableValue), num(g.cgst), num(g.sgst), num(g.gross)]);

    // ── Totals ──
    const tx = left + width * 0.62;
    const tw = width * 0.38;
    let ty = y - 13 * (c.rateGroups.length + 1) - 14;
    const tot = (label: string, v: string, bold = false) => {
      doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(bold ? 11 : 9).fillColor("#111");
      doc.text(label, tx, ty, { width: tw * 0.55 });
      doc.text(v, tx + tw * 0.55, ty, { width: tw * 0.45, align: "right" });
      ty += bold ? 18 : 14;
    };
    tot("Taxable value", rs(c.taxableValue));
    if (igst) tot("IGST", rs(c.igst));
    else {
      tot("CGST", rs(c.cgst));
      tot("SGST", rs(c.sgst));
    }
    if (c.roundOff !== "0.00") tot("Round off", rs(c.roundOff));
    tot("Invoice total", rs(c.grandTotal), true);
    y = Math.max(y, ty) + 6;
    doc.font("Helvetica").fontSize(8.5).fillColor("#333").text(s.amountInWords, left, y, { width });
    y = doc.y + 12;

    // ── Paid by ──
    doc.font("Helvetica-Bold").fontSize(9).fillColor("#111").text("Paid in full", left, y);
    y += 13;
    for (const f of s.funding) {
      doc.font("Helvetica").fontSize(8).fillColor("#333").text(f.label, left, y, { width: width * 0.7 });
      doc.text(rs(f.amount), left + width * 0.7, y, { width: width * 0.3, align: "right" });
      y += 12;
    }

    y += 18;
    doc.font("Helvetica").fontSize(7.5).fillColor("#888").text(
      "This is a computer-generated tax invoice. Tax is not payable on reverse charge. Supply of services/goods to an unregistered person (B2C).",
      left,
      Math.min(y, doc.page.height - 70),
      { width },
    );
    doc.end();
  });
}
