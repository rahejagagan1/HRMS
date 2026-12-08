import prisma from "@/lib/prisma";
import { istTodayDateOnly } from "@/lib/ist-date";
import { ACTIVE_REQUEST_STATUSES, OPEN_REQUEST_STATUSES, HALF_MARKER_RE, dayBars, isWorkingDayForShift } from "@/lib/hr/day-rules";
import { isShortLeaveReason, SHORT_LEAVE_MINUTES, SHORT_LOP_DAYS } from "@/lib/hr/short-leave";

/**
 * LOP integrity engine — the single place that prices UNRESOLVED attendance
 * state at payroll time and detects rows whose stored status contradicts
 * their own history.
 *
 * Why this exists (2026-08-03, the "Sheril 16 Jul" incident): a day's LOP
 * verdict used to be decided once, at write time, by whichever job touched
 * the row last (clock-out route / sweep / auto-LOP / manual edit) — and
 * payroll then trusted the stored status string weeks later. Any late
 * reversal (a manual DB edit, a job that never re-scanned an aged-out day)
 * silently turned a penalised day into a FREE day, while the LWP counter
 * kept the charge. This module closes that hole from the consumer side:
 *
 *   • priceMissedSwipes() — every `missed_clock_out` row still unresolved at
 *     payroll time is priced by the SAME rules auto-LOP applies (0.5 day,
 *     shift-aware, half-day-leave aware), instead of silently costing 0.
 *     Stored statuses stop being load-bearing for money: even if a row is
 *     reverted or the auto-LOP window aged out, payroll reprices it.
 *
 *   • findTamperedRows() — rows whose auto-LOP note asserts a penalty the
 *     current status no longer carries (the exact fingerprint a raw-SQL
 *     revert leaves behind). Surfaced as pre-check warnings so drift is seen
 *     BEFORE a run is generated, never after payday.
 *
 * Both payroll/generate and payroll/attendance-summary consume this module,
 * so the pre-check table and the actual payslip math cannot disagree.
 */

export type MissedSwipeCharge = {
  attendanceId: number;
  userId: number;
  /** YYYY-MM-DD */
  date: string;
  totalMinutes: number;
  /** 0 | 0.5 — LOP days this row contributes at generate time. */
  charge: number;
  /** Human reason for the pre-check table / payslip trace. */
  reason: string;
  /** Set when the row is NOT charged because a request/leave shields it —
   *  surfaced as a warning so HR resolves it before locking the run. */
  pendingDecision?: string;
};

export type TamperedRow = {
  attendanceId: number;
  userId: number;
  userName?: string;
  date: string;
  status: string;
  note: string;
  /** What the note says the status should have been. */
  expectedStatus: string;
};

type ShiftCtx = {
  workDays: unknown;
  saturdayPolicy: string | null;
  saturdayWeeks: number[] | null;
  saturdayDates: string[] | null;
  satStartTime: string | null;
  satEndTime: string | null;
  startTime: string | null;
  endTime: string | null;
  breakMinutes: number | null;
  effectiveFrom: Date | null;
  shiftCreatedAt: Date | null;
};

const ymd = (d: Date) => new Date(d).toISOString().slice(0, 10);
/** Missed clock-out on a short-leave day costs ½ (not ¼) from this date. */
const MISSED_SWIPE_HALF_FROM = "2026-11-01";

/** One query: shift work-rules for a set of users (raw SQL so new Shift
 *  columns work even if the generated client is stale — same reason as
 *  /api/hr/me/shift). Users absent from the map have no shift assigned. */
export async function shiftContextForUsers(userIds: number[]): Promise<Map<number, ShiftCtx>> {
  if (userIds.length === 0) return new Map();
  const rows = await prisma.$queryRawUnsafe<Array<ShiftCtx & { userId: number }>>(
    `SELECT us."userId", s."workDays", s."saturdayPolicy", s."saturdayWeeks",
            COALESCE(s."saturdayDates", '{}') AS "saturdayDates",
            s."satStartTime", s."satEndTime", s."startTime", s."endTime",
            s."breakMinutes", us."effectiveFrom", s."createdAt" AS "shiftCreatedAt"
       FROM "UserShift" us JOIN "Shift" s ON s.id = us."shiftId"
      WHERE us."userId" = ANY($1::int[])`,
    userIds,
  );
  return new Map(rows.map((r) => [r.userId, r]));
}

/** Long-LWP sandwich rule (2026-10-06): an unbroken unpaid-leave stretch of
 *  MORE than 15 calendar days charges every day in it — weekends and holidays
 *  included. Shorter stretches keep the working-days-only charge. Approved
 *  LWP applications that touch or overlap chain into one stretch, and the
 *  stretch is measured in full even where it spills outside the window.
 *  Returns, per user, the YYYY-MM-DD dates in [firstDay, lastDay] the rule
 *  covers — the unpaid-leave loops charge those regardless of the calendar.
 *  ponytail: applications separated by an off-day gap (LWP Mon–Fri, next
 *  LWP Mon–Fri) don't chain — add gap bridging if that case shows up. */
export const LONG_LWP_DAYS = 15;
export async function longLwpDates(userIds: number[], firstDay: Date, lastDay: Date): Promise<Map<number, Set<string>>> {
  const out = new Map<number, Set<string>>();
  if (userIds.length === 0) return out;
  // Unbounded by date on purpose: a stretch that started months earlier
  // still counts toward the 15 days.
  const rows = await prisma.leaveApplication.findMany({
    where: { userId: { in: userIds }, status: "approved", leaveType: { isPaid: false } },
    select: { userId: true, fromDate: true, toDate: true, totalDays: true },
    orderBy: { fromDate: "asc" },
  });
  const DAY = 86_400_000;
  const lo = Date.UTC(firstDay.getUTCFullYear(), firstDay.getUTCMonth(), firstDay.getUTCDate());
  const hi = Date.UTC(lastDay.getUTCFullYear(), lastDay.getUTCMonth(), lastDay.getUTCDate());
  const flush = (userId: number, s: number, e: number) => {
    if ((e - s) / DAY + 1 <= LONG_LWP_DAYS || e < lo || s > hi) return;
    const set = out.get(userId) ?? new Set<string>();
    for (let t = Math.max(s, lo); t <= Math.min(e, hi); t += DAY) set.add(ymd(new Date(t)));
    out.set(userId, set);
  };
  const byUser = new Map<number, typeof rows>();
  for (const r of rows) byUser.set(r.userId, [...(byUser.get(r.userId) ?? []), r]);
  for (const [userId, list] of byUser) {
    let s = -1, e = -1;
    for (const r of list) {
      // A half-day LWP is a single date — never part of a long stretch.
      if (Number(r.totalDays) <= 0.5) continue;
      const f = r.fromDate.getTime(), t = r.toDate.getTime();
      if (s >= 0 && f <= e + DAY) { e = Math.max(e, t); continue; }
      if (s >= 0) flush(userId, s, e);
      s = f; e = t;
    }
    if (s >= 0) flush(userId, s, e);
  }
  return out;
}

/** A shift assignment governs only dates ON/AFTER its effectiveFrom. Days
 *  before it were lived under a different (since-overwritten) shift, so
 *  current-shift rules must not re-judge them — they fall back to the
 *  legacy defaults, and stored verdicts stand (2026-09-03: a YT shift
 *  change re-priced August under the new calendar). */
export function shiftIfGoverns(date: Date, shift: ShiftCtx | undefined): ShiftCtx | undefined {
  if (!shift?.effectiveFrom) return shift;
  const eff = new Date(shift.effectiveFrom);
  const effDay = Date.UTC(eff.getUTCFullYear(), eff.getUTCMonth(), eff.getUTCDate());
  return date.getTime() < effDay ? undefined : shift;
}

/** Shift-aware working-day test with the same legacy fallback payroll always
 *  used (Mon–Fri) for users with no shift. Exported so the unpaid-leave loops
 *  in generate + attendance-summary count LWP days off the SAME calendar. */
export function isPayrollWorkingDay(date: Date, shiftIn: ShiftCtx | undefined): boolean {
  const shift = shiftIfGoverns(date, shiftIn);
  if (!shift) {
    const dow = date.getUTCDay();
    return dow !== 0 && dow !== 6;
  }
  return isWorkingDayForShift(
    date,
    { workDays: shift.workDays, saturdayPolicy: shift.saturdayPolicy, saturdayWeeks: shift.saturdayWeeks, saturdayDates: shift.saturdayDates },
    { alternateAnchor: shift.shiftCreatedAt ?? shift.effectiveFrom },
  );
}

/** Builds the test every pay path (generate, Step 1 LOP list, exit salary)
 *  applies before charging an attendance penalty row: the date must be one
 *  the employee was due to work — their shift's working day and not a
 *  public/company holiday. Coming in on a day off is the employee's choice;
 *  whatever status the clock stamped (a 6h Sunday reads `half_day` against
 *  the 9h bar), it never costs pay.
 *   • Optional holidays are NOT days off (same as auto-LOP).
 *   • A date before the employee's current shift took effect is not
 *     re-judged (shiftIfGoverns): the stored status stands, so a working
 *     Saturday under the old calendar keeps its charge. */
export async function payrollDueDayTest(
  userIds: number[], firstDay: Date, lastDay: Date,
): Promise<(userId: number, date: Date) => boolean> {
  const [shifts, holidays] = await Promise.all([
    shiftContextForUsers(userIds),
    prisma.holidayCalendar.findMany({
      where: { date: { gte: firstDay, lte: lastDay }, NOT: { type: "optional" } },
      select: { date: true },
    }),
  ]);
  const holidaySet = new Set(holidays.map((h) => ymd(h.date)));
  return (userId, date) => {
    if (holidaySet.has(ymd(date))) return false;
    const shift = shifts.get(userId);
    if (shift && !shiftIfGoverns(date, shift)) return true;
    return isPayrollWorkingDay(date, shift);
  };
}

/** True when `date` is a day off for the user (same rule as payrollDueDayTest).
 *  Punch / clock-out paths use it so work on a day off is stamped `present`,
 *  never `late` / `half_day` — coming in on a day off is the employee's choice. */
export async function isOffDay(userId: number, date: Date): Promise<boolean> {
  return !(await payrollDueDayTest([userId], date, date))(userId, date);
}

/**
 * Price every unresolved missed clock-out in [firstDay, lastDay] for the
 * given users. Mirrors auto-LOP's decision table, evaluated fresh at call
 * time (so it doesn't matter whether the auto-LOP job ran, aged out, or was
 * reverted):
 *   worked ≥ full bar        → 0   (ghost session — day demonstrably done)
 *   holiday / non-working    → 0
 *   open request in flight   → 0 + pendingDecision warning (HR must decide)
 *   approved full-day leave  → 0   (paid leave covers the day)
 *   approved half-day leave  → 0 if worked ≥ half bar, else 0.5
 *   otherwise                → 0.5 (the standard missed-swipe penalty)
 * Rows with isRegularized=true are never charged (that's the explicit,
 * audited waive/regularize path).
 */
export async function priceMissedSwipes(opts: {
  userIds: number[];
  firstDay: Date;
  lastDay: Date;
}): Promise<MissedSwipeCharge[]> {
  const { userIds, firstDay, lastDay } = opts;
  if (userIds.length === 0) return [];

  const rows = await prisma.attendance.findMany({
    where: {
      userId: { in: userIds },
      date: { gte: firstDay, lte: lastDay },
      status: "missed_clock_out",
      isRegularized: false,
    },
    select: { id: true, userId: true, date: true, totalMinutes: true },
  });
  if (rows.length === 0) return [];

  const affectedIds = Array.from(new Set(rows.map((r) => r.userId)));
  const ACTIVE = [...ACTIVE_REQUEST_STATUSES];
  const [shifts, leaves, regs, wfhs, ods, compOffs, holidays] = await Promise.all([
    shiftContextForUsers(affectedIds),
    prisma.leaveApplication.findMany({
      // Rejected SHORT leaves ride along: before 1 Nov 2026 the "applied" fact
      // alone softened a missed-swipe charge to ¼ day (agreed 2026-08-04), so
      // pricing those days must see them even though rejected rows grant no leave.
      where: {
        userId: { in: affectedIds }, fromDate: { lte: lastDay }, toDate: { gte: firstDay },
        OR: [
          { status: { in: ACTIVE } },
          { status: "rejected", reason: { contains: "[Short Leave", mode: "insensitive" } },
        ],
      },
      select: { userId: true, status: true, reason: true, fromDate: true, toDate: true, totalDays: true, leaveType: { select: { name: true } } },
    }),
    prisma.attendanceRegularization.findMany({
      where: { userId: { in: affectedIds }, date: { gte: firstDay, lte: lastDay }, status: { in: ACTIVE } },
      select: { userId: true, date: true, status: true },
    }),
    prisma.wFHRequest.findMany({
      where: { userId: { in: affectedIds }, date: { gte: firstDay, lte: lastDay }, status: { in: ACTIVE } },
      select: { userId: true, date: true, status: true, reason: true },
    }),
    prisma.onDutyRequest.findMany({
      where: { userId: { in: affectedIds }, date: { gte: firstDay, lte: lastDay }, status: { in: ACTIVE } },
      select: { userId: true, date: true, status: true },
    }),
    prisma.compOffRequest.findMany({
      where: { userId: { in: affectedIds }, workedDate: { gte: firstDay, lte: lastDay }, status: { in: ACTIVE } },
      select: { userId: true, workedDate: true, status: true },
    }),
    prisma.holidayCalendar.findMany({
      where: { date: { gte: firstDay, lte: lastDay } },
      select: { date: true },
    }),
  ]);
  const holidaySet = new Set(holidays.map((h) => ymd(h.date)));
  const isOpen = (s: string) => (OPEN_REQUEST_STATUSES as readonly string[]).includes(s);
  const openRequestRows = new Set<number>();

  const out: MissedSwipeCharge[] = [];
  for (const r of rows) {
    const key = ymd(r.date);
    // Only the shift in force ON that date judges it (legacy bars otherwise).
    const shift = shiftIfGoverns(r.date, shifts.get(r.userId));
    const worked = r.totalMinutes ?? 0;
    const bars = dayBars(r.date, shift ?? null);
    const base = { attendanceId: r.id, userId: r.userId, date: key, totalMinutes: worked };

    if (holidaySet.has(key) || !isPayrollWorkingDay(r.date, shift)) {
      continue; // off-day rows never charge and need no warning
    }
    if (worked >= bars.full) {
      // Closed sessions already cover the full day — the open session is a
      // ghost (double-scan). Free, but the status is stale; flag it.
      out.push({ ...base, charge: 0, reason: "Worked full day — stale missed-clock-out status", pendingDecision: "stale_status" });
      continue;
    }

    // A request still awaiting FINAL approval protects nothing (HR 2026-12-08):
    // the day is priced as if it didn't exist, and flagged so HR can get it
    // decided. Only final (approved / rejected) requests feed the rules below.
    const final = <T extends { status: string }>(x: T | undefined) => (x && !isOpen(x.status) ? x : undefined);
    const allLeaves = leaves.filter((l) => l.userId === r.userId && key >= ymd(l.fromDate) && key <= ymd(l.toDate));
    const sameDay = (x: { userId: number; date: Date }) => x.userId === r.userId && ymd(x.date) === key;
    const regAny = regs.find(sameDay), odAny = ods.find(sameDay), wfhAny = wfhs.find(sameDay);
    const coAny = compOffs.find((x) => x.userId === r.userId && ymd(x.workedDate) === key);
    if ([regAny, odAny, coAny, wfhAny, ...allLeaves].some((x) => x && isOpen(x.status))) openRequestRows.add(r.id);
    const reg = final(regAny), od = final(odAny), co = final(coAny);
    const dayLeaves = allLeaves.filter((l) => !isOpen(l.status));
    if (reg || od || co) {
      // Approved regularization / OD / comp-off asserts the day was worked.
      out.push({ ...base, charge: 0, reason: "Covered by approved regularization / OD / comp-off" });
      continue;
    }
    // Short-leave day. When the APPROVED excuse plus recorded minutes already
    // cover the reduced bar, the row is a stale artefact like the ghost-
    // session case: free, but flagged. Otherwise, from 1 Nov 2026 (HR,
    // 2026-11-25) a forgotten punch costs ½ like any day — capped at ¼ on a
    // half + short combo, where not coming at all costs only ¼. Earlier days
    // keep the old rule: any application, even a rejected one → ¼.
    const slRows = dayLeaves.filter((l) => isShortLeaveReason(l.reason));
    if (slRows.length > 0) {
      const approvedMin = slRows.filter((l) => l.status === "approved").length * SHORT_LEAVE_MINUTES;
      // Half + short day (HR, 2026-11-25): an approved half-day leave pays
      // the other half, so the bar is the working half. (A pure short-leave
      // day reaching the full bar already returned free above.)
      const halfApproved = dayLeaves.some((l) => l.status === "approved" && HALF_MARKER_RE.test(String(l.reason ?? "")) && Number(l.totalDays) <= 0.5);
      if (worked >= (halfApproved ? bars.half : bars.full) - approvedMin) {
        out.push({ ...base, charge: 0, reason: "Short leave honored — reduced day completed; stale missed-clock-out status", pendingDecision: "stale_status" });
      } else if (key < MISSED_SWIPE_HALF_FROM) {
        out.push({ ...base, charge: SHORT_LOP_DAYS, reason: "Missed clock-out on a short-leave day (auto ¼ day)" });
      } else if (halfApproved && approvedMin > 0) {
        out.push({ ...base, charge: SHORT_LOP_DAYS, reason: "Missed clock-out on a half-day + short leave day (¼ — capped at what not coming costs)" });
      } else {
        out.push({ ...base, charge: 0.5, reason: "Missed clock-out, not regularized (auto ½ day)" });
      }
      continue;
    }
    const halfLeave = dayLeaves.find((l) => HALF_MARKER_RE.test(String(l.reason ?? "")) && Number(l.totalDays) <= 0.5);
    const fullLeave = dayLeaves.find((l) => !(HALF_MARKER_RE.test(String(l.reason ?? "")) && Number(l.totalDays) <= 0.5));
    if (fullLeave) {
      out.push({ ...base, charge: 0, reason: `Covered by approved ${fullLeave.leaveType?.name ?? "leave"}`, pendingDecision: "stale_status" });
      continue;
    }
    if (halfLeave) {
      if (worked >= bars.half) {
        out.push({ ...base, charge: 0, reason: "Half-day leave + worked half completed" });
      } else {
        out.push({ ...base, charge: 0.5, reason: "Half-day leave — worked half not completed (missed clock-out)" });
      }
      continue;
    }
    out.push({ ...base, charge: 0.5, reason: "Missed clock-out, not regularized (auto ½ day)" });
  }
  // Flag every row a pending request touches, whatever it was priced at.
  for (const c of out) {
    if (!openRequestRows.has(c.attendanceId)) continue;
    c.pendingDecision = "open_request";
    c.reason += " — a request is awaiting final approval; unpaid until approved";
  }
  return out;
}

export type PendingRequestCharge = { userId: number; date: string; charge: number; reason: string };

/**
 * Days nobody worked that only a request still awaiting FINAL approval covers
 * (leave of any type, regularization, WFH, on-duty) — unpaid until that
 * approval lands (HR 2026-12-08). Auto-LOP leaves such days without a row
 * (an in-flight request shields them), so before this payroll paid them
 * for free: Riya's 5-day CL and Yuvraj's 4-day LWP in Nov 2026.
 *   • Only due days (payrollDueDayTest) up to today; 1 day each.
 *   • Days with an attendance row are left to the attendance rules: the
 *     person came in, and a pending half-day leave on a `half_day` row
 *     already costs its 0.5 (the half-day excuse needs approval).
 * ponytail: no automatic pay-back — a request approved after the month is
 * locked has to be paid back by HR (ad-hoc) until arrears are built.
 */
export async function pricePendingRequests(opts: { userIds: number[]; firstDay: Date; lastDay: Date }): Promise<PendingRequestCharge[]> {
  const { userIds, firstDay, lastDay } = opts;
  if (userIds.length === 0) return [];
  const OPEN = [...OPEN_REQUEST_STATUSES];
  const inRange = { userId: { in: userIds }, date: { gte: firstDay, lte: lastDay }, status: { in: OPEN } };
  const [leaves, regs, wfhs, ods, rows, isDue] = await Promise.all([
    prisma.leaveApplication.findMany({
      where: { userId: { in: userIds }, status: { in: OPEN }, fromDate: { lte: lastDay }, toDate: { gte: firstDay } },
      select: { userId: true, fromDate: true, toDate: true, leaveType: { select: { name: true } } },
    }),
    prisma.attendanceRegularization.findMany({ where: inRange, select: { userId: true, date: true } }),
    prisma.wFHRequest.findMany({ where: inRange, select: { userId: true, date: true } }),
    prisma.onDutyRequest.findMany({ where: inRange, select: { userId: true, date: true } }),
    prisma.attendance.findMany({ where: { userId: { in: userIds }, date: { gte: firstDay, lte: lastDay } }, select: { userId: true, date: true } }),
    payrollDueDayTest(userIds, firstDay, lastDay),
  ]);
  const today = istTodayDateOnly();
  const hasRow = new Set(rows.map((r) => `${r.userId}|${ymd(r.date)}`));
  const out = new Map<string, PendingRequestCharge>();
  const add = (userId: number, d: Date, what: string) => {
    const key = `${userId}|${ymd(d)}`;
    if (d < firstDay || d > lastDay || d > today || hasRow.has(key) || out.has(key) || !isDue(userId, d)) return;
    out.set(key, { userId, date: ymd(d), charge: 1, reason: `${what} awaiting final approval — unpaid until approved` });
  };
  for (const l of leaves) {
    for (let d = new Date(l.fromDate); d <= l.toDate; d = new Date(d.getTime() + 86_400_000)) add(l.userId, d, l.leaveType?.name ?? "Leave");
  }
  for (const r of regs) add(r.userId, r.date, "Regularization");
  for (const r of wfhs) add(r.userId, r.date, "WFH request");
  for (const r of ods) add(r.userId, r.date, "On-duty request");
  return [...out.values()];
}

/**
 * Rows whose own note says a penalty was applied but whose status no longer
 * carries it — the fingerprint an out-of-band revert (raw SQL edit) leaves
 * behind. Excluded, because the app clears penalties there legitimately:
 *   • isRegularized=true — the audited waive / regularization path;
 *   • on_leave with an APPROVED leave covering the date — a leave approved
 *     after auto-LOP flips the day to on_leave + refunds the LWP but keeps
 *     the old note (4 false alarms in Nov 2026);
 *   • missed_clock_out — payroll re-prices every one via priceMissedSwipes,
 *     so a reverted penalty there can't become a free day.
 */
export async function findTamperedRows(opts: { firstDay: Date; lastDay: Date; userIds?: number[] }): Promise<TamperedRow[]> {
  const { firstDay, lastDay, userIds } = opts;
  const rows = await prisma.$queryRawUnsafe<Array<{
    id: number; userId: number; userName: string; date: Date; status: string; notes: string;
  }>>(
    `SELECT a.id, a."userId", u.name AS "userName", a.date, a.status, a.notes
       FROM "Attendance" a JOIN "User" u ON u.id = a."userId"
      WHERE a.date >= $1 AND a.date <= $2
        AND a."isRegularized" = FALSE
        AND a.notes IS NOT NULL
        AND a.notes NOT ILIKE '%LOP waived%'
        AND a.status <> 'missed_clock_out'
        AND NOT (a.status = 'on_leave' AND EXISTS (
              SELECT 1 FROM "LeaveApplication" la
               WHERE la."userId" = a."userId" AND la.status = 'approved'
                 AND la."fromDate" <= a.date AND la."toDate" >= a.date))
        AND (
              (a.notes ILIKE 'Auto-marked half-day LOP%' AND a.status <> 'half_day_lop')
           OR (a.notes ILIKE 'Auto-marked LOP%'          AND a.status <> 'lop')
           OR (a.notes ILIKE 'Auto-marked quarter-day LOP%' AND a.status <> 'short_lop')
           OR (a.notes ILIKE 'Auto-LOP:%half-day%'       AND a.status NOT IN ('half_day_lop'))
           OR (a.notes ILIKE 'Auto-LOP: approved full-day%' AND a.status <> 'lop')
        )
        ${userIds && userIds.length ? `AND a."userId" = ANY($3::int[])` : ""}`,
    ...(userIds && userIds.length ? [firstDay, lastDay, userIds] : [firstDay, lastDay]),
  );
  return rows.map((r) => ({
    attendanceId: r.id,
    userId: r.userId,
    userName: r.userName,
    date: ymd(r.date),
    status: r.status,
    note: r.notes,
    expectedStatus: /^Auto-marked quarter-day LOP/i.test(r.notes) ? "short_lop"
      : /^Auto-marked LOP|^Auto-LOP: approved full-day/i.test(r.notes) ? "lop" : "half_day_lop",
  }));
}

/** Adjust the LWP (Leave Without Pay) usage counter — the leave-balance side
 *  of an LOP charge. Positive delta charges, negative reverses; usage never
 *  goes below zero. Kept here so the waive endpoint and any future charge
 *  path move the counter through ONE function. */
export async function adjustLwpUsage(userId: number, year: number, delta: number): Promise<void> {
  const lwpType = await prisma.leaveType.findFirst({ where: { code: "LWP" }, select: { id: true } });
  if (!lwpType) return;
  const bal = await prisma.leaveBalance.findUnique({
    where: { userId_leaveTypeId_year: { userId, leaveTypeId: lwpType.id, year } },
    select: { usedDays: true },
  });
  const current = bal ? Number(bal.usedDays) : 0;
  const next = Math.max(0, current + delta);
  await prisma.leaveBalance.upsert({
    where: { userId_leaveTypeId_year: { userId, leaveTypeId: lwpType.id, year } },
    create: { userId, leaveTypeId: lwpType.id, year, totalDays: 0, usedDays: next, pendingDays: 0 },
    update: { usedDays: next },
  });
}
