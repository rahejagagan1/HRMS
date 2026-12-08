import { NextRequest, NextResponse } from "next/server";
import { requireAuth, serverError } from "@/lib/api-auth";
import { policyPdf, policyInfo, policyPage } from "@/lib/hr/policy-doc";

// GET              → the PDF (download)
// GET ?count=1     → { pages: n, v: version }
// GET ?page=N&v=…  → page N (1-based) as PNG; the URL carries the version,
//                    so the browser keeps it until the PDF changes
export async function GET(req: NextRequest) {
  const { errorResponse } = await requireAuth();
  if (errorResponse) return errorResponse;
  try {
    const sp = req.nextUrl.searchParams;
    if (sp.has("count")) return NextResponse.json(await policyInfo());
    if (sp.has("page")) {
      const png = await policyPage(Number(sp.get("page")));
      if (!png) return NextResponse.json({ error: "No such page" }, { status: 404 });
      return new NextResponse(new Uint8Array(png), {
        headers: { "Content-Type": "image/png", "Cache-Control": "private, max-age=31536000, immutable" },
      });
    }
    return new NextResponse(new Uint8Array(await policyPdf()), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": 'attachment; filename="Leave & Attendance Policy 2026.pdf"',
        "Cache-Control": "private, max-age=3600",
      },
    });
  } catch (e) {
    return serverError(e, "GET /api/hr/leaves/policy-doc");
  }
}
