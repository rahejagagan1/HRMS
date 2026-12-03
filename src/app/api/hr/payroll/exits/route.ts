// GET /api/hr/payroll/exits?month=N&year=YYYY
//
// Two-bucket response used by Run Payroll Step 2 sub-step 2 (Exit Process)
// and sub-step 3 (Full & Final).
//   thisMonth: EmployeeExit rows whose lastWorkingDay is inside the cycle
//   alreadyExited: rows whose lastWorkingDay is earlier than the cycle
//                  and finalSettlementDone is still false.
//
// HR-admin only.

import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { requireAuth, canViewSalary, serverError } from "@/lib/api-auth";
import { resolveBrandScope } from "@/lib/hr/brand-scope";
import { readBrandStatus, brandOfBusinessUnit } from "@/lib/hr/payroll-run-status";
import { writeAuditLog } from "@/lib/audit-log";

export const dynamic = "force-dynamic";

type Row = {
  id: number;
  userId: number;
  userName: string;
  employeeId: string | null;
  designation: string | null;
  department: string | null;
  exitType: string;
  resignationDate: Date;
  lastWorkingDay: Date;
  noticePeriodDays: number;
  status: string;
  assetsReturned: boolean;
  documentsHandled: boolean;
  finalSettlementDone: boolean;
  exitInterviewDone: boolean;
  ffPaidOutsidePayroll: boolean;
  ctc: string | null;
};

export async function GET(req: NextRequest) {
  const { session, errorResponse } = await requireAuth();
  if (errorResponse) return errorResponse;
  if (!canViewSalary(session!.user)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    const { searchParams } = new URL(req.url);
    const month = parseInt(searchParams.get("month") ?? "");
    const year  = parseInt(searchParams.get("year")  ?? "");
    if (!Number.isFinite(month) || month < 0 || month > 11) {
      return NextResponse.json({ error: "Bad month" }, { status: 400 });
    }
    if (!Number.isFinite(year)) {
      return NextResponse.json({ error: "Bad year" }, { status: 400 });
    }
    const monthStart = new Date(Date.UTC(year, month, 1));
    const monthEnd   = new Date(Date.UTC(year, month + 1, 0));

    const scope = resolveBrandScope(session!.user, searchParams.get("brand"));
    if (!scope.allBrands && !scope.brand) return NextResponse.json({ thisMonth: [], alreadyExited: [] });

    const brandClause = scope.allBrands ? "" : `WHERE ep."businessUnit" = $1`;
    const sql = `SELECT e.id, e."userId", u.name AS "userName",
                        ep."employeeId", ep.designation, ep.department,
                        e."exitType", e."resignationDate", e."lastWorkingDay",
                        e."noticePeriodDays", e.status,
                        e."assetsReturned", e."documentsHandled",
                        e."finalSettlementDone", e."exitInterviewDone",
                        e."ffPaidOutsidePayroll",
                        ss.ctc::text AS ctc
                   FROM "EmployeeExit" e
                   JOIN "User" u ON u.id = e."userId"
              LEFT JOIN "EmployeeProfile" ep ON ep."userId" = e."userId"
              LEFT JOIN "SalaryStructure" ss ON ss."userId" = e."userId"
                  ${brandClause}
                  ORDER BY e."lastWorkingDay" DESC`;
    const rows = scope.allBrands
      ? await prisma.$queryRawUnsafe<Row[]>(sql)
      : await prisma.$queryRawUnsafe<Row[]>(sql, scope.brand);

    const thisMonth: Row[] = [];
    const alreadyExited: Row[] = [];
    for (const r of rows) {
      const lwd = new Date(r.lastWorkingDay);
      if (lwd >= monthStart && lwd <= monthEnd) thisMonth.push(r);
      else if (lwd < monthStart && !r.finalSettlementDone) alreadyExited.push(r);
    }
    return NextResponse.json({ thisMonth, alreadyExited });
  } catch (e) { return serverError(e, "GET /api/hr/payroll/exits"); }
}

// PATCH /api/hr/payroll/exits   Body: { exitId, paidOutside: boolean }
//   Run Payroll Step 2 → F&F: "F&F paid outside payroll". When on, generate
//   skips the employee's exit-month payslip (the F&F already paid that
//   salary). Refused once that brand's run for the LWD month is locked/paid —
//   the payslip can't change any more, so the flag would only mislead.
export async function PATCH(req: NextRequest) {
  const { session, errorResponse } = await requireAuth();
  if (errorResponse) return errorResponse;
  if (!canViewSalary(session!.user)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    const body = await req.json();
    const exitId = parseInt(body?.exitId);
    const paidOutside = body?.paidOutside === true;
    if (!Number.isFinite(exitId)) return NextResponse.json({ error: "Bad exitId" }, { status: 400 });

    const exit = await prisma.employeeExit.findUnique({
      where: { id: exitId },
      select: { userId: true, lastWorkingDay: true, user: { select: { employeeProfile: { select: { businessUnit: true } } } } },
    });
    if (!exit) return NextResponse.json({ error: "Exit not found" }, { status: 404 });

    const brand = brandOfBusinessUnit(exit.user.employeeProfile?.businessUnit);
    const scope = resolveBrandScope(session!.user, brand);
    if (!scope.allBrands && scope.brand !== brand) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    const lwd = exit.lastWorkingDay;
    const run = await prisma.payrollRun.findUnique({
      where: { month_year: { month: lwd.getUTCMonth(), year: lwd.getUTCFullYear() } },
    });
    const st = readBrandStatus(run as any, brand).status;
    if (run && (st === "locked" || st === "paid"))
      return NextResponse.json({ error: `${brand} payroll for this month is ${st} — unlock it first` }, { status: 409 });

    await prisma.employeeExit.update({ where: { id: exitId }, data: { ffPaidOutsidePayroll: paidOutside } });
    await writeAuditLog({
      req,
      actorId: (session!.user as any)?.dbId ?? null,
      actorEmail: (session!.user as any)?.email ?? null,
      action: "payroll.exit.ff_paid_outside",
      entityType: "EmployeeExit",
      entityId: exitId,
      after: { userId: exit.userId, paidOutside },
    });
    return NextResponse.json({ ok: true });
  } catch (e) { return serverError(e, "PATCH /api/hr/payroll/exits"); }
}
