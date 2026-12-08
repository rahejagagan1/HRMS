"use client";
import Link from "next/link";
import useSWR from "swr";
import { fetcher } from "@/lib/swr";

const SRC = "/api/hr/leaves/policy-doc";

const TOP_TABS = [
  { key: "home",        label: "HOME",              href: "/dashboard/hr/home"  },
  { key: "attendance",  label: "ATTENDANCE",        href: "/dashboard/hr/attendance" },
  { key: "leave",       label: "LEAVE",             href: "/dashboard/hr/leaves"     },
  { key: "policy",      label: "LEAVE & ATTENDANCE POLICY",      href: "/dashboard/hr/leaves/policy" },
  { key: "performance", label: "PERFORMANCE",       href: "/dashboard/hr/goals"      },
  { key: "apps",        label: "APPS",              href: "/dashboard/hr/apps"       },
];

export default function LeavePolicyDocPage() {
  const { data, error } = useSWR(`${SRC}?count=1`, fetcher);
  const pages: number | null = error ? 0 : data ? Number(data.pages) || 0 : null;
  return (
    <div className="space-y-0">
      <div className="flex items-center gap-0 bg-[#f4f7f8] dark:bg-[#001529] border-b border-slate-200 dark:border-white/[0.06] px-6">
        {TOP_TABS.map((t) => (
          <Link key={t.key} href={t.href}
            className={`px-5 py-3 text-[12px] font-semibold tracking-wider transition-colors border-b-2 ${
              t.key === "policy" ? "border-[#008CFF] text-[#008CFF]" : "border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:text-white"
            }`}>
            {t.label}
          </Link>
        ))}
      </div>

      <div className="px-6 py-6 bg-[#f4f7f8] dark:bg-[#001529] min-h-[calc(100vh-110px)] space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-[18px] font-semibold text-slate-800 dark:text-white">Leave &amp; Attendance Policy</h1>
            <p className="text-[12px] text-slate-500 dark:text-slate-400">Effective 01 Jan 2026</p>
          </div>
          <a href={SRC} className="h-9 px-4 inline-flex items-center rounded-lg bg-[#008CFF] hover:bg-[#0077dd] text-white text-[13px] font-semibold">
            Download PDF
          </a>
        </div>
        <div className="max-w-[900px] mx-auto space-y-4">
          {pages === null && <p className="text-center text-[13px] text-slate-500 py-10">Loading policy…</p>}
          {pages === 0 && <p className="text-center text-[13px] text-red-500 py-10">Couldn&apos;t load the policy. Try Download PDF.</p>}
          {Array.from({ length: pages ?? 0 }, (_, i) => (
            // eslint-disable-next-line @next/next/no-img-element
            <img key={i} src={`${SRC}?page=${i + 1}&v=${data?.v ?? ""}`} alt={`Leave & Attendance Policy, page ${i + 1}`} loading={i < 2 ? "eager" : "lazy"}
              className="w-full rounded-lg bg-white shadow-sm border border-slate-200 dark:border-white/[0.08]" />
          ))}
        </div>
      </div>
    </div>
  );
}
