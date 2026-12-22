"use client";
import { useMemo, useState } from "react";
import useSWR from "swr";
import { fetcher } from "@/lib/swr";
import { wfhSegment, wfhDayWeight } from "@/lib/hr/wfh-day-kind";

// Read-only view of one employee's work-from-home record, shown inside the
// employee profile (Attendance → WFH). Only rendered for Gagan's developer
// account; the API behind it (/api/hr/wfh/employee/:userId) enforces the
// same gate on its own.

type WfhRequest = {
  id: number;
  date: string;
  reason: string;
  status: string;
  approvalNote: string | null;
  workStatus: string | null;
  createdAt: string;
  approver: { id: number; name: string } | null;
  poc: { id: number; name: string } | null;
};

type WfhData = {
  balance: { monthKey: string; credited: number; used: number; remaining: number; limitEnabled: boolean };
  requests: WfhRequest[];
};

const fmt = (n: number) => String(parseFloat(Number(n).toFixed(2)));

const STATUS_STYLE: Record<string, { label: string; cls: string }> = {
  approved:           { label: "Approved",           cls: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  pending:            { label: "Pending",            cls: "bg-amber-50 text-amber-700 border-amber-200" },
  partially_approved: { label: "Partially approved", cls: "bg-sky-50 text-sky-700 border-sky-200" },
  rejected:           { label: "Rejected",           cls: "bg-rose-50 text-rose-700 border-rose-200" },
  cancelled:          { label: "Cancelled",          cls: "bg-slate-50 text-slate-500 border-slate-200" },
};

function statusBadge(status: string) {
  const s = STATUS_STYLE[status] ?? { label: status.replace(/_/g, " "), cls: "bg-slate-50 text-slate-600 border-slate-200" };
  return (
    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold capitalize ${s.cls}`}>
      {s.label}
    </span>
  );
}

function segmentLabel(reason: string) {
  const seg = wfhSegment(reason);
  if (seg === "first_half") return "First half";
  if (seg === "second_half") return "Second half";
  return "Full day";
}

// Reason text without the leading "[First Half]" style marker.
function cleanReason(reason: string) {
  return (reason || "").replace(/^\s*\[(?:First Half|Second Half|Half Day)\]\s*/i, "").trim();
}

function formatDate(d: string) {
  return new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });
}

function monthLabel(monthKey: string) {
  const [y, m] = monthKey.split("-M").map(Number);
  if (!y || !m) return monthKey;
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });
}

export default function EmployeeWfhPanel({ userId, userName }: { userId: number; userName: string }) {
  const { data, error, isLoading } = useSWR<WfhData>(`/api/hr/wfh/employee/${userId}`, fetcher);

  const years = useMemo(() => {
    const set = new Set<number>([new Date().getFullYear()]);
    for (const r of data?.requests ?? []) set.add(new Date(r.date).getUTCFullYear());
    return Array.from(set).sort((a, b) => b - a);
  }, [data]);
  const [year, setYear] = useState(new Date().getFullYear());

  const yearRequests = useMemo(
    () => (data?.requests ?? []).filter((r) => new Date(r.date).getUTCFullYear() === year),
    [data, year],
  );
  const approvedDays = yearRequests
    .filter((r) => r.status === "approved")
    .reduce((sum, r) => sum + wfhDayWeight(r.reason), 0);
  const pendingCount = yearRequests.filter((r) => r.status === "pending" || r.status === "partially_approved").length;

  if (error) {
    return (
      <div className="rounded-xl border border-rose-200 bg-rose-50 p-5 text-[13px] text-rose-700">
        Could not load WFH details for {userName}.
      </div>
    );
  }
  if (isLoading || !data) {
    return <div className="rounded-xl border border-slate-200 p-5 text-[13px] text-slate-500">Loading WFH details…</div>;
  }

  const { balance } = data;

  return (
    <div className="space-y-6">
      {/* This month's allowance */}
      <div>
        <h3 className="mb-3 text-[15px] font-semibold text-slate-800">
          WFH balance · {monthLabel(balance.monthKey)}
        </h3>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {[
            { label: "Allowed this month", value: balance.limitEnabled ? fmt(balance.credited) : "No limit" },
            { label: "Used (incl. pending)", value: fmt(balance.used) },
            { label: "Remaining", value: balance.limitEnabled ? fmt(balance.remaining) : "—" },
          ].map((c) => (
            <div key={c.label} className="rounded-xl border border-slate-200 p-4">
              <p className="text-[11.5px] font-medium uppercase tracking-wide text-slate-500">{c.label}</p>
              <p className="mt-1 text-[22px] font-semibold text-slate-800">{c.value}</p>
            </div>
          ))}
        </div>
      </div>

      {/* Request history */}
      <div>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-[15px] font-semibold text-slate-800">WFH requests</h3>
            <p className="text-[12px] text-slate-500">
              {fmt(approvedDays)} approved day{approvedDays === 1 ? "" : "s"} in {year}
              {pendingCount > 0 ? ` · ${pendingCount} awaiting approval` : ""}
            </p>
          </div>
          <select
            value={year}
            onChange={(e) => setYear(Number(e.target.value))}
            className="h-9 rounded-lg border border-slate-200 bg-white px-3 text-[13px] text-slate-700"
          >
            {years.map((y) => <option key={y} value={y}>{y}</option>)}
          </select>
        </div>

        {yearRequests.length === 0 ? (
          <div className="rounded-xl border border-slate-200 p-6 text-center text-[13px] text-slate-500">
            {userName} has no WFH requests in {year}.
          </div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-slate-200">
            <table className="w-full text-left text-[13px]">
              <thead className="bg-slate-50 text-[11.5px] uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-2.5 font-medium">Date</th>
                  <th className="px-4 py-2.5 font-medium">Type</th>
                  <th className="px-4 py-2.5 font-medium">Reason</th>
                  <th className="px-4 py-2.5 font-medium">Status</th>
                  <th className="px-4 py-2.5 font-medium">Approver</th>
                  <th className="px-4 py-2.5 font-medium">Point of contact</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {yearRequests.map((r) => (
                  <tr key={r.id} className="align-top">
                    <td className="whitespace-nowrap px-4 py-3 font-medium text-slate-700">{formatDate(r.date)}</td>
                    <td className="whitespace-nowrap px-4 py-3 text-slate-600">{segmentLabel(r.reason)}</td>
                    <td className="px-4 py-3 text-slate-600">
                      {cleanReason(r.reason) || "—"}
                      {r.approvalNote ? (
                        <p className="mt-1 text-[12px] text-slate-400">Note: {r.approvalNote}</p>
                      ) : null}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3">{statusBadge(r.status)}</td>
                    <td className="whitespace-nowrap px-4 py-3 text-slate-600">{r.approver?.name ?? "—"}</td>
                    <td className="whitespace-nowrap px-4 py-3 text-slate-600">{r.poc?.name ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
