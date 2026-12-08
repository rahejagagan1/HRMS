import { NextRequest, NextResponse } from "next/server";
import { requireAuth, serverError } from "@/lib/api-auth";
import { policyPdf, policyPages } from "@/lib/hr/policy-doc";

// GET              → the PDF (download)
// GET ?count=1     → { pages: n }
// GET ?page=N      → page N (1-based) as PNG, for the in-app viewer
export async function GET(req: NextRequest) {
  const { errorResponse } = await requireAuth();
  if (errorResponse) return errorResponse;
  try {
    const sp = req.nextUrl.searchParams;
    if (sp.has("count")) return NextResponse.json({ pages: (await policyPages()).length });
    if (sp.has("page")) {
      const png = (await policyPages())[Number(sp.get("page")) - 1];
      if (!png) return NextResponse.json({ error: "No such page" }, { status: 404 });
      return new NextResponse(new Uint8Array(png), {
        headers: { "Content-Type": "image/png", "Cache-Control": "private, max-age=3600" },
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
