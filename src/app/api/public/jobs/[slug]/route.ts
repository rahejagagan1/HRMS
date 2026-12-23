// Public single-job endpoint — no auth, CORS-open. Looked up by slug,
// not numeric id, so the URL we hand out stays stable and human-
// readable even if HR renames the job internally.
//
//   GET /api/public/jobs/[slug]      → full job detail
//   POST                              → 405 (use /api/jobs/apply)
//   OPTIONS                           → CORS preflight
//
// Returns 404 unless status='published' AND closesAt is in the future
// (or null). Soft 410-style behaviour for closed jobs is overkill —
// 404 with the same body keeps the careers page simple.

import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { appUrl } from "@/lib/email/transport";
import { PUBLIC_JOB_COLUMNS, PUBLIC_JOB_WHERE, toPublicJob } from "@/lib/hiring/public-job";

export const dynamic = "force-dynamic";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin":  "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control":                "public, max-age=60, s-maxage=300",
};

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  try {
    const { slug } = await params;
    if (!slug || typeof slug !== "string") {
      return NextResponse.json({ error: "Bad slug" }, { status: 400, headers: CORS_HEADERS });
    }

    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT ${PUBLIC_JOB_COLUMNS}
         FROM "JobOpening" o
        WHERE o."publicSlug" = $1
          AND ${PUBLIC_JOB_WHERE}
        LIMIT 1`,
      slug,
    );
    const row = rows[0];
    if (!row) {
      return NextResponse.json({ error: "Job not found or no longer accepting applications" },
        { status: 404, headers: CORS_HEADERS });
    }

    // Same fields as each item of /api/public/jobs; `status` kept for
    // callers that read it (always "published" here).
    const job = { ...toPublicJob(row, appUrl()), status: "published" };
    return NextResponse.json({ job }, { headers: CORS_HEADERS });
  } catch (e: any) {
    console.error("[GET /api/public/jobs/[slug]] failed:", e);
    return NextResponse.json({ error: "Could not load job" },
      { status: 500, headers: CORS_HEADERS });
  }
}
