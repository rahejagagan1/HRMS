"use client";

// Exit Survey inbox — every submitted exit survey in one place. Left: the
// list (search + brand filter); right: the selected survey, rendered with
// the same ExitSurveyTab the profile uses. Developers, CEO and HR managers
// only (canViewExitSurveyInbox — the API enforces the same rule).

import { useMemo, useState } from "react";
import Link from "next/link";
import useSWR from "swr";
import { useSession } from "next-auth/react";
import { ClipboardList, Search, Star } from "lucide-react";
import { fetcher } from "@/lib/swr";
import { canViewExitSurveyInbox } from "@/lib/exit-survey-inbox-access";
import { EXIT_SURVEY } from "@/lib/hr/exit-survey-spec";
import ExitSurveyTab from "@/components/hr/ExitSurveyTab";

type Item = {
    userId: number;
    name: string;
    profilePictureUrl: string | null;
    employeeCode: string | null;
    designation: string | null;
    department: string | null;
    businessUnit: string | null;
    exitType: string | null;
    lastWorkingDay: string | null;
    submittedAt: string | null;
    answers: Record<string, any>;
};

const OVERALL_IDS = (EXIT_SURVEY[0]?.questions ?? []).filter((q) => q.type === "rating5").map((q) => q.id);

function overallAvg(a: Record<string, any>): number | null {
    const v = OVERALL_IDS.map((id) => Number(a?.[id])).filter((n) => n >= 1 && n <= 5);
    return v.length ? v.reduce((s, n) => s + n, 0) / v.length : null;
}

function fmtDate(d: string | null) {
    if (!d) return "—";
    const dt = new Date(d.length <= 10 ? `${d}T00:00:00Z` : d);
    return dt.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: d.length <= 10 ? "UTC" : undefined });
}

const BRANDS = ["All", "NB Media", "YT Labs"] as const;

export default function ExitSurveyInboxPage() {
    const { data: session, status } = useSession();
    const allowed = canViewExitSurveyInbox(session?.user as any);

    const { data, error, isLoading } = useSWR<{ items: Item[] }>(
        status === "authenticated" && allowed ? "/api/hr/exit-survey/inbox" : null,
        fetcher,
    );
    const [q, setQ] = useState("");
    const [brand, setBrand] = useState<(typeof BRANDS)[number]>("All");
    const [selectedId, setSelectedId] = useState<number | null>(null);

    const items = useMemo(() => {
        const s = q.trim().toLowerCase();
        return (data?.items ?? []).filter((it) => {
            if (brand !== "All" && (it.businessUnit ?? "NB Media") !== brand) return false;
            if (!s) return true;
            return [it.name, it.employeeCode, it.designation, it.department]
                .some((v) => (v ?? "").toLowerCase().includes(s));
        });
    }, [data, q, brand]);

    const selected = items.find((it) => it.userId === selectedId) ?? items[0] ?? null;

    if (status === "loading") return <div className="p-8 text-slate-400 text-sm">Loading…</div>;

    if (!allowed) {
        return (
            <div className="p-8 max-w-lg">
                <h1 className="text-xl font-bold text-slate-900 mb-2">Exit survey inbox</h1>
                <p className="text-slate-500 text-sm">You don&apos;t have access to this page.</p>
                <Link href="/dashboard/hr/home" className="text-violet-600 text-sm mt-4 inline-block hover:underline">← Back to HR Home</Link>
            </div>
        );
    }

    return (
        <div className="p-6 mx-auto max-w-7xl space-y-5">
            <div>
                <h1 className="text-2xl md:text-3xl font-bold text-slate-900">Exit survey inbox</h1>
                <p className="text-slate-500 text-sm mt-1">
                    Every exit survey submitted by a leaving employee. Visible to developers, the CEO and HR managers only.
                </p>
            </div>

            <div className="flex flex-col sm:flex-row gap-3 sm:items-center">
                <div className="relative flex-1 max-w-sm">
                    <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                    <input
                        value={q}
                        onChange={(e) => setQ(e.target.value)}
                        placeholder="Search name, code, designation, department"
                        className="w-full h-9 pl-8 pr-3 rounded-lg border border-slate-200 bg-white text-[13px] focus:outline-none focus:border-[#008CFF]"
                    />
                </div>
                <div className="flex gap-1 rounded-lg bg-slate-100 p-1">
                    {BRANDS.map((b) => (
                        <button
                            key={b}
                            type="button"
                            onClick={() => setBrand(b)}
                            className={`px-3 h-7 rounded-md text-[12px] font-medium ${brand === b ? "bg-white text-slate-900 shadow-sm" : "text-slate-500 hover:text-slate-700"}`}
                        >
                            {b}
                        </button>
                    ))}
                </div>
                <span className="text-[12px] text-slate-400">{items.length} survey{items.length === 1 ? "" : "s"}</span>
            </div>

            {isLoading ? (
                <p className="text-slate-500 text-sm">Loading surveys…</p>
            ) : error ? (
                <p className="text-rose-600 text-sm">Could not load exit surveys.</p>
            ) : items.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/50 px-5 py-10 text-center">
                    <ClipboardList className="mx-auto mb-2 h-6 w-6 text-slate-300" />
                    <p className="text-[13px] text-slate-500">No exit surveys found.</p>
                </div>
            ) : (
                <div className="grid grid-cols-1 lg:grid-cols-[340px_1fr] gap-5 items-start">
                    {/* List */}
                    <div className="rounded-xl border border-slate-200 bg-white overflow-hidden divide-y divide-slate-100 lg:max-h-[calc(100vh-220px)] lg:overflow-y-auto">
                        {items.map((it) => {
                            const avg = overallAvg(it.answers);
                            const rec = Number(it.answers?.recommend);
                            const active = selected?.userId === it.userId;
                            return (
                                <button
                                    key={it.userId}
                                    type="button"
                                    onClick={() => setSelectedId(it.userId)}
                                    className={`w-full text-left px-4 py-3 transition-colors ${active ? "bg-[#eef4fb]" : "hover:bg-slate-50"}`}
                                >
                                    <div className="flex items-start gap-3">
                                        {it.profilePictureUrl ? (
                                            // eslint-disable-next-line @next/next/no-img-element
                                            <img src={it.profilePictureUrl} alt="" className="h-8 w-8 rounded-full object-cover shrink-0" />
                                        ) : (
                                            <span className="h-8 w-8 rounded-full bg-slate-200 text-slate-600 text-[12px] font-semibold flex items-center justify-center shrink-0">
                                                {it.name?.charAt(0)?.toUpperCase() ?? "?"}
                                            </span>
                                        )}
                                        <div className="min-w-0 flex-1">
                                            <div className="flex items-center justify-between gap-2">
                                                <p className="truncate text-[13px] font-semibold text-slate-800">{it.name}</p>
                                                <span className="shrink-0 text-[11px] text-slate-400">{fmtDate(it.submittedAt)}</span>
                                            </div>
                                            <p className="truncate text-[11.5px] text-slate-500">
                                                {[it.designation, it.department].filter(Boolean).join(" · ") || "—"}
                                            </p>
                                            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                                                {avg !== null && (
                                                    <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[10.5px] font-bold text-amber-700 ring-1 ring-amber-200">
                                                        <Star size={10} className="fill-amber-400 text-amber-400" /> {avg.toFixed(1)}/5
                                                    </span>
                                                )}
                                                {Number.isFinite(rec) && rec > 0 && (
                                                    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10.5px] font-semibold text-slate-600">Recommend {rec}/10</span>
                                                )}
                                                {it.businessUnit === "YT Labs" && (
                                                    <span className="rounded-full bg-violet-50 px-2 py-0.5 text-[10.5px] font-semibold text-violet-700">YT Labs</span>
                                                )}
                                            </div>
                                        </div>
                                    </div>
                                </button>
                            );
                        })}
                    </div>

                    {/* Selected survey */}
                    {selected && (
                        <div className="space-y-3 min-w-0">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <div>
                                    <p className="text-[15px] font-bold text-slate-900">{selected.name}</p>
                                    <p className="text-[12px] text-slate-500">
                                        {[selected.employeeCode, selected.designation, selected.department, selected.businessUnit].filter(Boolean).join(" · ")}
                                    </p>
                                </div>
                                <Link href={`/dashboard/hr/people/${selected.userId}`} className="text-[12px] font-medium text-[#008CFF] hover:underline">
                                    Open profile →
                                </Link>
                            </div>
                            <ExitSurveyTab
                                key={selected.userId}
                                userId={selected.userId}
                                view={{
                                    lastWorkingDay: selected.lastWorkingDay,
                                    exitType: selected.exitType,
                                    submittedAt: selected.submittedAt,
                                    answers: selected.answers,
                                }}
                            />
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
