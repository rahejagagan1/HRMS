// Leave & Attendance Policy PDF, rendered page-by-page to PNG with mupdf
// (same WASM lib as ocr-pdf.ts) so the app shows it as plain images instead
// of the browser's PDF viewer. Server-only. Kept outside public/ because the
// doc is marked confidential. To publish a new version, replace the file and
// restart the server (the PDF and renders are cached in memory).
import { readFile, stat } from "fs/promises";
import path from "path";

const FILE = path.join(process.cwd(), "docs", "policies", "leave-attendance-policy-2026.pdf");

let pdfBytes: Buffer | null = null;
let version = "";
let mupdf: any = null;
let doc: any = null;
const pngs = new Map<number, Buffer>();

export async function policyPdf(): Promise<Buffer> {
  if (!pdfBytes) {
    const [bytes, st] = await Promise.all([readFile(FILE), stat(FILE)]);
    version = String(Math.floor(st.mtimeMs));
    pdfBytes = bytes;
  }
  return pdfBytes;
}

async function openDoc() {
  if (doc) return doc;
  const bytes = await policyPdf();
  mupdf ??= await import("mupdf");
  return (doc = mupdf.Document.openDocument(new Uint8Array(bytes), "application/pdf"));
}

// Page count without rendering anything, plus a version that changes when
// the file does, so page URLs can be cached by the browser forever.
export async function policyInfo(): Promise<{ pages: number; v: string }> {
  return { pages: (await openDoc()).countPages(), v: version };
}

// One page (1-based), rendered on first request only.
export async function policyPage(n: number): Promise<Buffer | null> {
  const d = await openDoc();
  if (!Number.isInteger(n) || n < 1 || n > d.countPages()) return null;
  let png = pngs.get(n);
  if (!png) {
    const page = d.loadPage(n - 1);
    // 2× ≈ 144 DPI: sharp on high-DPI screens at the ~900px display width.
    const pix = page.toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB);
    png = Buffer.from(pix.asPNG());
    page.destroy?.();
    pngs.set(n, png);
  }
  return png;
}
