// GET /api/hr/wfh/employee/:userId
//
// One employee's WFH picture for the employee-profile Attendance → WFH
// sub-view: this month's allowance (credited / used / remaining) and every
// WFH request they have filed, newest first.
//
// Restricted to the single developer account (Gagan) — see src/lib/gagan-dev.
// Not isDeveloper, not HR, not the CEO. The WFH button is only rendered for
// that same account, but this endpoint enforces it on its own: a hidden
// button is not a security boundary.

import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { requireAuth, serverError } from "@/lib/api-auth";
import { isGaganDeveloper } from "@/lib/gagan-dev";
import { getBalance } from "@/lib/hr/wfh-balance";

export const dynamic = "force-dynamic";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ userId: string }> },
) {
  const { session, errorResponse } = await requireAuth();
  if (errorResponse) return errorResponse;
  if (!isGaganDeveloper((session!.user as any)?.email)) {
    return NextResponse.json({ error: "Not authorized" }, { status: 403 });
  }

  try {
    const { userId: raw } = await params;
    const userId = parseInt(raw, 10);
    if (!Number.isInteger(userId) || userId <= 0) {
      return NextResponse.json({ error: "Bad userId" }, { status: 400 });
    }

    const subject = await prisma.$queryRawUnsafe<Array<{ id: number; businessUnit: string | null }>>(
      `SELECT u.id, ep."businessUnit"
         FROM "User" u
         LEFT JOIN "EmployeeProfile" ep ON ep."userId" = u.id
        WHERE u.id = $1
        LIMIT 1`,
      userId,
    );
    if (!subject[0]) return NextResponse.json({ error: "User not found" }, { status: 404 });

    const [balance, requests] = await Promise.all([
      getBalance(userId, subject[0].businessUnit),
      prisma.wFHRequest.findMany({
        where: { userId },
        include: {
          approver: { select: { id: true, name: true } },
          poc:      { select: { id: true, name: true } },
        },
        orderBy: [{ date: "desc" }, { createdAt: "desc" }],
      }),
    ]);

    return NextResponse.json({
      balance: {
        monthKey:     balance.monthKey,
        credited:     balance.credited,
        used:         balance.used,
        remaining:    balance.remaining,
        limitEnabled: balance.policy.limitEnabled,
      },
      requests,
    });
  } catch (e) {
    return serverError(e, "GET /api/hr/wfh/employee/[userId]");
  }
}
