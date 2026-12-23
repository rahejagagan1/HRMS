// Exit Survey inbox — every submitted exit survey, newest first.
//   GET → { items: [{ userId, name, …, submittedAt, answers }] }
// Developers, CEO accounts and HR managers only (canViewExitSurveyInbox).
import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { requireAuth, serverError } from "@/lib/api-auth";
import { canViewExitSurveyInbox } from "@/lib/exit-survey-inbox-access";

export const dynamic = "force-dynamic";

export async function GET() {
  const { session, errorResponse } = await requireAuth();
  if (errorResponse) return errorResponse;
  if (!canViewExitSurveyInbox(session!.user as any)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  try {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT u.id AS "userId", u.name, u."profilePictureUrl",
              ep."employeeId" AS "employeeCode",
              COALESCE(dg.label, ep.designation) AS designation,
              ep.department, ep."businessUnit",
              e."exitType", to_char(e."lastWorkingDay", 'YYYY-MM-DD') AS "lastWorkingDay",
              s."employeeSubmittedAt" AS "submittedAt", s."employeeResponses" AS answers
         FROM "ExitSurvey" s
         JOIN "EmployeeExit" e      ON e.id = s."exitId"
         JOIN "User" u              ON u.id = e."userId"
    LEFT JOIN "EmployeeProfile" ep  ON ep."userId" = u.id
    LEFT JOIN "Designation" dg      ON dg.id = u."designationId"
        WHERE s."employeeSubmittedAt" IS NOT NULL
        ORDER BY s."employeeSubmittedAt" DESC`,
    );
    return NextResponse.json({
      items: rows.map((r) => ({
        ...r,
        submittedAt: r.submittedAt ? new Date(r.submittedAt).toISOString() : null,
        answers: r.answers ?? {},
      })),
    });
  } catch (e) {
    return serverError(e, "GET /api/hr/exit-survey/inbox");
  }
}
