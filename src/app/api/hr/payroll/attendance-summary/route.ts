// GET /api/hr/payroll/attendance-summary?month=N&year=YYYY&kind=no_attendance|lop|lop_reversal
//
// Three Step 1 sub-steps share one endpoint, differentiated by ?kind=.
//   no_attendance : every active employee whose Attendance.absent count == 0
//                   AND present count == 0 for the cycle. Means HR forgot
//                   to mark them, or they were never clocked in.
//   lop           : per-user absent + half-day counts contributing to LOP.
//   lop_reversal  : approved leaves on a paid LeaveType that overlap the
//                   cycle — these should reverse any LOP otherwise stamped
//                   by an absent attendance row on the same date.
//
// HR-admin only.

import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { requireAuth, canViewSalary, serverError } from "@/lib/api-auth";
import { resolveBrandScope } from "@/lib/hr/brand-scope";
import { priceMissedSwipes, findTamperedRows, shiftContextForUsers, isPayrollWorkingDay, longLwpDates, payrollDueDayTest, pricePendingRequests } from "@/lib/hr/lop-integrity";
import { unpaidLeaveDayWeight, isHalfDayLeave } from "@/lib/hr/short-leave";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const { session, errorResponse } = await requireAuth();
  if (errorResponse) return errorResponse;
  if (!canViewSalary(session!.user)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    const { searchParams } = new URL(req.url);
    const month = parseInt(searchParams.get("month") ?? "");
    const year  = parseInt(searchParams.get("year")  ?? "");
    const kind  = String(searchParams.get("kind") ?? "");
    if (!Number.isFinite(month) || month < 0 || month > 11)
      return NextResponse.json({ error: "Bad month" }, { status: 400 });
    if (!Number.isFinite(year))
      return NextResponse.json({ error: "Bad year" }, { status: 400 });
    if (!["no_attendance", "lop", "lop_reversal"].includes(kind))
      return NextResponse.json({ error: "Bad kind" }, { status: 400 });

    const monthStart = new Date(Date.UTC(year, month, 1));
    const monthEnd   = new Date(Date.UTC(year, month + 1, 0));

    // Brand-scope: filter to the caller's brand, or — for a cross-brand /
    // developer caller — to the brand chosen via the Run Payroll toggle
    // (?brand=). Without this, Step 1 leaked the OTHER brand's attendance,
    // LOP, and leave data. $3 carries the brand when scoped.
    const scope = resolveBrandScope(session!.user, searchParams.get("brand"));
    if (!scope.allBrands && !scope.brand) return NextResponse.json({ items: [] });
    const brandClause = scope.allBrands ? "" : ` AND ep."businessUnit" = $3`;
    const brandArgs = scope.allBrands ? [] : [scope.brand];

    if (kind === "no_attendance") {
      const rows = await prisma.$queryRawUnsafe<{
        userId: number; userName: string; employeeId: string | null;
      }[]>(
        `SELECT u.id AS "userId", u.name AS "userName", ep."employeeId"
           FROM "User" u
      LEFT JOIN "EmployeeProfile" ep ON ep."userId" = u.id
          WHERE u."isActive" = TRUE
            ${brandClause}
            AND NOT EXISTS (
              SELECT 1 FROM "Attendance" a
               WHERE a."userId" = u.id
                 AND a.date >= $1 AND a.date <= $2
            )
          ORDER BY u.name ASC`,
        monthStart, monthEnd, ...brandArgs,
      );
      return NextResponse.json({ items: rows });
    }

    if (kind === "lop") {
      // One LOP-contributing day with WHEN it was and WHY (so HR can see the
      // exact date + reason behind each employee's LOP, not just the totals).
      type LopDate = { date: string; reason: string; weight: number };
      type LopRow = {
        userId: number; userName: string; employeeId: string | null;
        absentDays: number; halfDays: number; lwpDays: number; lopDays: number;
        dates: LopDate[];
      };
      // Human reason + LOP weight for each attendance status. 'lop' /
      // 'half_day_lop' come from the auto-LOP job (missed clock-in/out
      // auto-marked), so they read "Auto-LOP" to distinguish them from a
      // manually-marked absent / half day.
      const STATUS_META: Record<string, { reason: string; weight: number }> = {
        absent:       { reason: "Absent",              weight: 1 },
        lop:          { reason: "Auto-LOP (absent)",   weight: 1 },
        half_day:     { reason: "Half day",            weight: 0.5 },
        half_day_lop: { reason: "Auto-LOP (half day)", weight: 0.5 },
        short_lop:    { reason: "Short-leave shortfall (¼ day)", weight: 0.25 },
      };
      const ymd = (d: Date) => new Date(d).toISOString().slice(0, 10);

      // 1) Attendance-based LOP — pull the INDIVIDUAL rows (date + status) so
      // we can surface the exact day and reason. Mirrors payroll/generate:
      // full-day = absent + lop (1.0 each); half-day = half_day + half_day_lop
      // (0.5 each).
      const attRowsAll = await prisma.$queryRawUnsafe<{
        userId: number; userName: string; employeeId: string | null; date: Date; status: string;
      }[]>(
        `SELECT a."userId", u.name AS "userName", ep."employeeId", a.date, a.status
           FROM "Attendance" a
           JOIN "User" u ON u.id = a."userId"
      LEFT JOIN "EmployeeProfile" ep ON ep."userId" = a."userId"
          WHERE a.date >= $1 AND a.date <= $2
            AND a.status IN ('absent', 'lop', 'half_day', 'half_day_lop', 'short_lop')
            AND a."isRegularized" = FALSE
            ${brandClause}
          ORDER BY a."userId", a.date ASC`,
        monthStart, monthEnd, ...brandArgs,
      );
      // Off days never charge — same test payroll/generate applies.
      const isDueDay = await payrollDueDayTest(Array.from(new Set(attRowsAll.map((r) => r.userId))), monthStart, monthEnd);
      const attRows = attRowsAll.filter((r) => isDueDay(r.userId, new Date(r.date)));
      const byUser = new Map<number, LopRow>();
      const getRow = (userId: number, userName: string, employeeId: string | null): LopRow => {
        let row = byUser.get(userId);
        if (!row) {
          row = { userId, userName, employeeId, absentDays: 0, halfDays: 0, lwpDays: 0, lopDays: 0, dates: [] };
          byUser.set(userId, row);
        }
        return row;
      };
      // Half-day EXCUSE — same rule as payroll/generate + exit F&F: a half_day
      // row isn't LOP when an approved half-day leave covers the other half
      // (paid → that half is paid; unpaid → the LWP walk below charges its 0.5).
      // Without it this pre-check showed 0.5 LOP the payslip never charged.
      const halfLeaves = attRows.length ? await prisma.leaveApplication.findMany({
        where: {
          userId: { in: Array.from(new Set(attRows.map((r) => r.userId))) }, status: "approved",
          fromDate: { lte: monthEnd }, toDate: { gte: monthStart },
        },
        select: { userId: true, fromDate: true, toDate: true, reason: true, totalDays: true },
      }) : [];
      const excusedHalf = new Set(halfLeaves.filter(isHalfDayLeave).map((lv) => `${lv.userId}|${ymd(lv.fromDate)}`));
      for (const r of attRows) {
        if (r.status === "half_day" && excusedHalf.has(`${r.userId}|${ymd(r.date)}`)) continue;
        const meta = STATUS_META[r.status] ?? { reason: r.status, weight: 1 };
        const row = getRow(r.userId, r.userName, r.employeeId);
        if (meta.weight >= 1) row.absentDays += 1; else row.halfDays += 1;
        row.lopDays += meta.weight;
        row.dates.push({ date: ymd(r.date), reason: meta.reason, weight: meta.weight });
      }

      // 1b) Unresolved missed clock-outs — priced by the SAME shared engine
      // payroll/generate uses (shift-aware, half-day-leave aware), so what
      // this pre-check shows is exactly what the payslips will charge. These
      // rows used to be invisible here AND free in payroll — the silent-
      // free-day hole. Tampered rows (penalty note without the penalty
      // status) come back as warnings so drift is caught before generating.
      const scopedUsers = await prisma.$queryRawUnsafe<{
        userId: number; userName: string; employeeId: string | null;
      }[]>(
        // Active users too, not only those with a row this month: someone on a
        // pending leave all month has no row but is still charged (1c).
        `SELECT u.id AS "userId", u.name AS "userName", ep."employeeId"
           FROM "User" u
      LEFT JOIN "EmployeeProfile" ep ON ep."userId" = u.id
          WHERE (u."isActive" = TRUE
                 OR EXISTS (SELECT 1 FROM "Attendance" a WHERE a."userId" = u.id AND a.date >= $1 AND a.date <= $2))
            ${brandClause}`,
        monthStart, monthEnd, ...brandArgs,
      );
      const scopedById = new Map(scopedUsers.map((u) => [u.userId, u]));
      const scopedIds = Array.from(scopedById.keys());
      const [swipeCharges, tampered] = await Promise.all([
        priceMissedSwipes({ userIds: scopedIds, firstDay: monthStart, lastDay: monthEnd }),
        findTamperedRows({ firstDay: monthStart, lastDay: monthEnd, userIds: scopedIds }),
      ]);
      const warnings: Array<{ userId: number; userName: string; date: string; kind: string; detail: string }> = [];
      for (const c of swipeCharges) {
        const u = scopedById.get(c.userId);
        if (!u) continue;
        if (c.charge > 0) {
          const row = getRow(c.userId, u.userName, u.employeeId);
          row.halfDays += 1;
          row.lopDays += c.charge;
          row.dates.push({ date: c.date, reason: c.reason, weight: c.charge });
        }
        if (c.pendingDecision) {
          warnings.push({
            userId: c.userId, userName: u.userName, date: c.date,
            kind: c.pendingDecision === "open_request" ? "open_request" : "stale_status",
            detail: c.reason,
          });
        }
      }
      // 1c) Unworked days only a request awaiting FINAL approval covers —
      // unpaid until approved, same shared rule payroll/generate charges.
      for (const c of await pricePendingRequests({ userIds: scopedIds, firstDay: monthStart, lastDay: monthEnd })) {
        const u = scopedById.get(c.userId);
        if (!u) continue;
        const row = getRow(c.userId, u.userName, u.employeeId);
        row.absentDays += 1;
        row.lopDays += c.charge;
        row.dates.push({ date: c.date, reason: c.reason, weight: c.charge });
        warnings.push({ userId: c.userId, userName: u.userName, date: c.date, kind: "open_request", detail: c.reason });
      }
      for (const t of tampered) {
        warnings.push({
          userId: t.userId, userName: t.userName ?? String(t.userId), date: t.date,
          kind: "status_mismatch",
          detail: `Auto-LOP charged "${t.expectedStatus}" here, but the status is now "${t.status}" with no waive on record — check how it was cleared; if the day is genuinely covered, use LOP waive.`,
        });
      }

      // 2) Unpaid-leave (LWP) days — approved leaves on an UNPAID leave type
      // that overlap the cycle. Payroll counts these weekdays as LOP too;
      // expand each to its individual weekdays with the leave type as the
      // reason so the date-level view is complete. A single-date HALF-day
      // LWP weighs 0.5 and a short-leave LWP 0.25 — shared unpaidLeaveDayWeight,
      // same as payroll/generate.
      const lwpRows = await prisma.$queryRawUnsafe<{
        userId: number; userName: string; employeeId: string | null; leaveType: string;
        fromDate: Date; toDate: Date; reason: string | null; totalDays: string;
      }[]>(
        `SELECT la."userId", u.name AS "userName", ep."employeeId", lt.name AS "leaveType",
                la."fromDate", la."toDate", la.reason, la."totalDays"::text AS "totalDays"
           FROM "LeaveApplication" la
           JOIN "User" u ON u.id = la."userId"
      LEFT JOIN "EmployeeProfile" ep ON ep."userId" = la."userId"
           JOIN "LeaveType" lt ON lt.id = la."leaveTypeId"
          WHERE la.status = 'approved' AND lt."isPaid" = FALSE
            AND la."fromDate" <= $2 AND la."toDate" >= $1
            ${brandClause}`,
        monthStart, monthEnd, ...brandArgs,
      );
      const lwpUserIds = Array.from(new Set(lwpRows.map((r) => r.userId)));
      const lwpShiftCtx = await shiftContextForUsers(lwpUserIds);
      const longLwp = await longLwpDates(lwpUserIds, monthStart, monthEnd);
      for (const lv of lwpRows) {
        const weight = unpaidLeaveDayWeight(lv);
        const from = new Date(lv.fromDate), to = new Date(lv.toDate);
        const start = from > monthStart ? from : monthStart;
        const end   = to   < monthEnd   ? to   : monthEnd;
        const cur = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
        const stop = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()));
        const row = getRow(lv.userId, lv.userName, lv.employeeId);
        while (cur.getTime() <= stop.getTime()) {
          // Shift-aware (mirrors payroll/generate): a working Saturday per
          // the employee's OWN shift counts; a Mon–Fri fallback applies when
          // no shift is assigned.
          // Inside a >15-day LWP stretch, weekends + holidays charge too.
          if (isPayrollWorkingDay(cur, lwpShiftCtx.get(lv.userId)) || longLwp.get(lv.userId)?.has(ymd(cur))) {
            row.lwpDays += weight;
            row.lopDays += weight;
            row.dates.push({
              date: ymd(cur),
              reason: weight === 0.5 ? `Unpaid leave (${lv.leaveType}, half day)`
                : weight === 0.25 ? `Unpaid leave (${lv.leaveType}, short leave)` : `Unpaid leave (${lv.leaveType})`,
              weight,
            });
          }
          cur.setUTCDate(cur.getUTCDate() + 1);
        }
      }

      const items = Array.from(byUser.values())
        .filter(r => r.lopDays > 0)
        .sort((a, b) => b.lopDays - a.lopDays)
        .map(r => ({
          userId: r.userId, userName: r.userName, employeeId: r.employeeId,
          absentDays: String(r.absentDays),
          halfDays:   String(r.halfDays),
          lwpDays:    String(r.lwpDays),
          lopDays:    String(r.lopDays),
          dates:      r.dates.sort((a, b) => a.date.localeCompare(b.date)),
        }));
      return NextResponse.json({ items, warnings });
    }

    // lop_reversal — leaves approved on a paid LeaveType during the cycle
    const rows = await prisma.$queryRawUnsafe<{
      id: number; userId: number; userName: string; employeeId: string | null;
      leaveType: string; fromDate: Date; toDate: Date; totalDays: string;
    }[]>(
      `SELECT la.id, la."userId", u.name AS "userName", ep."employeeId",
              lt.name AS "leaveType", la."fromDate", la."toDate",
              la."totalDays"::text AS "totalDays"
         FROM "LeaveApplication" la
         JOIN "User" u ON u.id = la."userId"
    LEFT JOIN "EmployeeProfile" ep ON ep."userId" = la."userId"
         JOIN "LeaveType" lt ON lt.id = la."leaveTypeId"
        WHERE la.status = 'approved'
          AND lt."isPaid" = TRUE
          AND la."fromDate" <= $2
          AND la."toDate"   >= $1
          ${brandClause}
        ORDER BY la."fromDate" DESC`,
      monthStart, monthEnd, ...brandArgs,
    );
    return NextResponse.json({ items: rows });
  } catch (e) { return serverError(e, "GET /api/hr/payroll/attendance-summary"); }
}
