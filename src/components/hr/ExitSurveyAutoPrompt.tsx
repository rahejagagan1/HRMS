"use client";

// Opens the Exit Survey popup on its own (no clock-out click needed) for an
// employee who is in the exit process and hasn't submitted yet. Mounted once
// in LayoutShell, so it shows on whichever dashboard page they land on.
// "Not now" hides it until the next full page load; the clock-out gate still
// blocks them server-side until the survey is submitted.

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { useSession } from "next-auth/react";
import ExitSurveyGateModal from "@/components/hr/ExitSurveyGateModal";

const SURVEY_URL = "/dashboard/hr/exit-survey";

export default function ExitSurveyAutoPrompt() {
  const pathname = usePathname();
  const { status } = useSession();
  const [due, setDue] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  // Check once per page load. Only while the survey is still due do we
  // re-check on navigation (so it stops right after they submit) — everyone
  // else costs a single request.
  const [checked, setChecked] = useState(false);
  useEffect(() => {
    if (status !== "authenticated" || dismissed) return;
    if (checked && !due) return;
    let cancelled = false;
    fetch("/api/hr/exit-survey")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (!cancelled) { setDue(!!d?.inWindow && !d?.submitted); setChecked(true); } })
      .catch(() => { /* non-critical — the clock-out gate still applies */ });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, pathname, dismissed]);

  if (!due || dismissed || pathname === SURVEY_URL) return null;

  return (
    <ExitSurveyGateModal
      gate={{
        message: "You're in the exit process. Please fill your Exit Survey — you won't be able to clock out until it's submitted.",
        exitSurveyUrl: SURVEY_URL,
      }}
      onDismiss={() => setDismissed(true)}
    />
  );
}
