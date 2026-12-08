// Leave & Attendance Policy PDF, rendered page-by-page to PNG with mupdf
// (same WASM lib as ocr-pdf.ts) so the app shows it as plain images instead
// of the browser's PDF viewer. Server-only. Kept outside public/ because the
// doc is marked confidential. To publish a new version, replace the file and
// restart the server (renders are cached in memory).
import { readFile } from "fs/promises";
import path from "path";

const FILE = path.join(process.cwd(), "docs", "policies", "leave-attendance-policy-2026.pdf");

let pdfBytes: Buffer | null = null;
let pngs: Buffer[] | null = null;

export async function policyPdf(): Promise<Buffer> {
  return (pdfBytes ??= await readFile(FILE));
}

export async function policyPages(): Promise<Buffer[]> {
  if (pngs) return pngs;
  const mupdf: any = await import("mupdf");
  const doc = mupdf.Document.openDocument(new Uint8Array(await policyPdf()), "application/pdf");
  const out: Buffer[] = [];
  for (let i = 0; i < doc.countPages(); i++) {
    const page = doc.loadPage(i);
    // 2× ≈ 144 DPI: sharp on high-DPI screens at the ~900px display width.
    const pix = page.toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB);
    out.push(Buffer.from(pix.asPNG()));
    page.destroy?.();
  }
  doc.destroy?.();
  return (pngs = out);
}
