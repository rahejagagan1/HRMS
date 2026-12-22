// WFH ↔ leave clash rule (server only).
//
// A WFH and a leave may never OVERLAP on a date. Each request occupies a part
// of the day, read from the marker in its reason:
//   full day                         → the whole day
//   [First Half]  / Morning short     → first half
//   [Second Half] / Evening short     → second half
//   generic [Half Day] (no side), or a multi-day leave → the whole day
// Two requests overlap when either takes the whole day, or both take the SAME
// half. A first-half leave + second-half WFH (or the reverse) is allowed.
//
// The request APPLIED FIRST wins:
//   • Apply: a new WFH / leave is refused when an overlapping request of the
//     other kind is already live (pending / partially_approved / approved).
//   • Approve: approving the LATER request of an overlapping pair rejects it
//     automatically (CLASH_REASON) instead; final approval of the EARLIER
//     request rejects every later overlapping request, even an approved one.
// Pairs that are never acted on again (past, payroll-settled days) are left
// alone — the rule only fires on apply / approve.
//
// Same-kind rules (two halves of WFH, half + short leave, …) are unchanged:
// they live in the WFH route and in sameDayLeaveConflict.

import prisma from "@/lib/prisma";
import { notifyUsers } from "@/lib/notifications";
import { leaveSegment } from "@/lib/hr/short-leave";

const LIVE = ["pending", "partially_approved", "approved"];

export const CLASH_REASON =
  "Rejected automatically: 2 attendance requests (WFH and leave) were applied for the same day / half. Only the one applied first is kept.";

const ymd = (d: Date | string) => new Date(d).toISOString().slice(0, 10);
const dayStart = (d: Date | string) => new Date(`${ymd(d)}T00:00:00Z`);

export const fmtClashDate = (d: Date | string) =>
  dayStart(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });

// ── Day segments ───────────────────────────────────────────────────────────

type Part = "full" | "first" | "second";

/** Part of the day a leave occupies. Half / short markers only count on a
 *  single-day leave; anything longer is whole days. */
function leavePart(l: { fromDate: Date | string; toDate: Date | string; reason: string | null }): Part {
  if (ymd(l.fromDate) !== ymd(l.toDate)) return "full";
  const seg = leaveSegment(l.reason);
  if (seg === "first" || seg === "sl-morning") return "first";
  if (seg === "second" || seg === "sl-evening") return "second";
  return "full";
}

/** Part of the day a WFH occupies (generic [Half Day] names no side → full). */
function wfhPart(reason: string | null | undefined): Part {
  const m = /\[(First Half|Second Half)\]/i.exec(String(reason ?? ""));
  if (!m) return "full";
  return /first/i.test(m[1]) ? "first" : "second";
}

const overlaps = (a: Part, b: Part) => a === "full" || b === "full" || a === b;

const partLabel = (p: Part) => (p === "first" ? " (first half)" : p === "second" ? " (second half)" : "");

// ── Lookups ────────────────────────────────────────────────────────────────

/** Dates (YYYY-MM-DD) among `days` where a live leave of `userId` overlaps a
 *  WFH with reason `wfhReason`. */
export async function datesWithLiveLeave(userId: number, days: Date[], wfhReason: string | null): Promise<Set<string>> {
  const out = new Set<string>();
  if (days.length === 0) return out;
  const times = days.map((d) => dayStart(d).getTime());
  const leaves = await prisma.leaveApplication.findMany({
    where: {
      userId, status: { in: LIVE },
      fromDate: { lte: new Date(Math.max(...times)) },
      toDate:   { gte: new Date(Math.min(...times)) },
    },
    select: { fromDate: true, toDate: true, reason: true },
  });
  const part = wfhPart(wfhReason);
  for (const d of days) {
    const k = ymd(d);
    if (leaves.some((l) => ymd(l.fromDate) <= k && k <= ymd(l.toDate) && overlaps(part, leavePart(l)))) out.add(k);
  }
  return out;
}

/** Live WFH rows of `userId` in [from, to] that overlap a leave with this shape. */
async function overlappingWfh(
  userId: number,
  leave: { fromDate: Date; toDate: Date; reason: string | null },
  createdAt?: { lt?: Date; gt?: Date },
) {
  const rows = await prisma.wFHRequest.findMany({
    where: {
      userId, status: { in: LIVE },
      date: { gte: dayStart(leave.fromDate), lte: dayStart(leave.toDate) },
      ...(createdAt ? { createdAt } : {}),
    },
  });
  const part = leavePart(leave);
  return rows.filter((w) => overlaps(part, wfhPart(w.reason)));
}

/** Live leaves of `userId` on `wfh.date` that overlap that WFH. */
async function overlappingLeaves(
  userId: number,
  wfh: { date: Date; reason: string | null },
  appliedAt?: { lt?: Date; gt?: Date },
) {
  const day = dayStart(wfh.date);
  const rows = await prisma.leaveApplication.findMany({
    where: {
      userId, status: { in: LIVE },
      fromDate: { lte: day }, toDate: { gte: day },
      ...(appliedAt ? { appliedAt } : {}),
    },
    include: { leaveType: { select: { name: true } } },
  });
  const part = wfhPart(wfh.reason);
  return rows.filter((l) => overlaps(part, leavePart(l)));
}

// ── Apply-time messages ────────────────────────────────────────────────────

/** Error text for a leave that would overlap a live WFH, or null when it's clear. */
export async function leaveBlockedByWfh(userId: number, from: Date, to: Date, reason: string | null): Promise<string | null> {
  const rows = await overlappingWfh(userId, { fromDate: from, toDate: to, reason });
  if (rows.length === 0) return null;
  const dates = Array.from(new Set(rows.map((w) => `${fmtClashDate(w.date)}${partLabel(wfhPart(w.reason))}`))).join(", ");
  return `A Work From Home request already exists for ${dates}. `
    + `2 attendance requests (WFH and leave) can't be applied for the same day or the same half.`;
}

/** Error text for a WFH on `date` that would overlap a live leave, or null. */
export async function wfhBlockedByLeave(userId: number, date: Date, reason: string | null): Promise<string | null> {
  const rows = await overlappingLeaves(userId, { date, reason });
  if (rows.length === 0) return null;
  return `A ${rows[0].leaveType?.name || "leave"} request already exists for ${fmtClashDate(date)}${partLabel(leavePart(rows[0]))}. `
    + `2 attendance requests (WFH and leave) can't be applied for the same day or the same half.`;
}

// ── Auto-rejection ─────────────────────────────────────────────────────────

/** Reject one WFH request for a clash. Returns false if it was no longer live. */
export async function rejectWfhForClash(wfhId: number, actorId: number | null): Promise<boolean> {
  const w = await prisma.wFHRequest.findUnique({ where: { id: wfhId } });
  if (!w) return false;
  const { count } = await prisma.wFHRequest.updateMany({
    where: { id: wfhId, status: { in: LIVE } },
    data:  { status: "rejected", approvalNote: CLASH_REASON },
  });
  if (count === 0) return false;
  await notifyUsers({
    actorId,
    userIds:   [w.userId],
    subjectId: w.userId,
    type:      "wfh",
    entityId:  w.id,
    title:     `Your Work From Home for ${fmtClashDate(w.date)} was rejected`,
    body:      `\nNote: ${CLASH_REASON}`,
    linkUrl:   "/dashboard/hr/attendance",
    emailData: {
      date:         w.date,
      reason:       w.reason || undefined,
      stageLabel:   "Rejected by",
      approverName: "the system",
      approvalNote: CLASH_REASON,
    } as any,
  });
  return true;
}

/** Reject one leave application for a clash, releasing its balance the same
 *  way a manual reject (pending) or cancel (approved) does. Attendance rows
 *  are not rewritten — same as the cancel flow. */
export async function rejectLeaveForClash(leaveId: number, actorId: number | null): Promise<boolean> {
  const l = await prisma.leaveApplication.findUnique({
    where: { id: leaveId },
    include: { leaveType: { select: { name: true } } },
  });
  if (!l || !LIVE.includes(l.status)) return false;
  const totalDays = parseFloat(l.totalDays.toString()) || 0;
  const year = new Date(l.fromDate).getFullYear();
  const wasApproved = l.status === "approved";
  const done = await prisma.$transaction(async (tx) => {
    const { count } = await tx.leaveApplication.updateMany({
      where: { id: leaveId, status: l.status },
      data:  { status: "rejected", finalApprovalNote: CLASH_REASON, finalApprovedAt: new Date() },
    });
    if (count === 0) return false;
    await tx.leaveBalance.updateMany({
      where: { userId: l.userId, leaveTypeId: l.leaveTypeId, year },
      data:  wasApproved ? { usedDays: { decrement: totalDays } } : { pendingDays: { decrement: totalDays } },
    });
    return true;
  });
  if (!done) return false;
  const typeName = l.leaveType?.name || "leave";
  await notifyUsers({
    actorId,
    userIds:   [l.userId],
    subjectId: l.userId,
    type:      "leave",
    entityId:  l.id,
    title:     `Your ${typeName} request was rejected`,
    body:      `${fmtClashDate(l.fromDate)}${ymd(l.fromDate) !== ymd(l.toDate) ? ` – ${fmtClashDate(l.toDate)}` : ""}\nNote: ${CLASH_REASON}`,
    linkUrl:   "/dashboard/hr/leaves",
    emailData: {
      leaveType:    typeName,
      fromDate:     l.fromDate,
      toDate:       l.toDate,
      totalDays,
      reason:       l.reason || undefined,
      stageLabel:   "Rejected by",
      approverName: "the system",
      approvalNote: CLASH_REASON,
    } as any,
  });
  return true;
}

// ── Approve-time rule ──────────────────────────────────────────────────────

type WfhRow   = { id: number; userId: number; date: Date; reason: string | null; createdAt: Date };
type LeaveRow = { id: number; userId: number; fromDate: Date; toDate: Date; reason: string | null; appliedAt: Date };

/** Before approving a WFH: if an overlapping leave was applied EARLIER, the
 *  WFH loses — reject it and return the message for the approver. */
export async function rejectWfhIfLater(wfh: WfhRow, actorId: number | null): Promise<string | null> {
  const earlier = await overlappingLeaves(wfh.userId, wfh, { lt: wfh.createdAt });
  if (earlier.length === 0) return null;
  await rejectWfhForClash(wfh.id, actorId);
  return `This WFH was rejected automatically: a ${earlier[0].leaveType?.name || "leave"} for ${fmtClashDate(wfh.date)}${partLabel(leavePart(earlier[0]))} `
    + `was applied first. 2 attendance requests can't overlap — only the first one applied stays.`;
}

/** Before approving a leave: if an overlapping WFH was applied EARLIER, the
 *  leave loses — reject it and return the message. */
export async function rejectLeaveIfLater(leave: LeaveRow, actorId: number | null): Promise<string | null> {
  const earlier = await overlappingWfh(leave.userId, leave, { lt: leave.appliedAt });
  if (earlier.length === 0) return null;
  await rejectLeaveForClash(leave.id, actorId);
  const dates = Array.from(new Set(earlier.map((w) => `${fmtClashDate(w.date)}${partLabel(wfhPart(w.reason))}`))).join(", ");
  return `This leave was rejected automatically: a Work From Home request for ${dates} was applied first. `
    + `2 attendance requests can't overlap — only the first one applied stays.`;
}

/** After a WFH's FINAL approval: reject every later-applied overlapping leave. */
export async function rejectLeavesAppliedAfterWfh(wfh: WfhRow, actorId: number | null): Promise<number> {
  const later = await overlappingLeaves(wfh.userId, wfh, { gt: wfh.createdAt });
  let n = 0;
  for (const l of later) if (await rejectLeaveForClash(l.id, actorId)) n++;
  return n;
}

/** After a leave's FINAL approval: reject every later-applied overlapping WFH. */
export async function rejectWfhAppliedAfterLeave(leave: LeaveRow, actorId: number | null): Promise<number> {
  const later = await overlappingWfh(leave.userId, leave, { gt: leave.appliedAt });
  let n = 0;
  for (const w of later) if (await rejectWfhForClash(w.id, actorId)) n++;
  return n;
}
