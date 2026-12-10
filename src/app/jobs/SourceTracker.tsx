"use client";

import { useEffect } from "react";

// Remembers where a candidate came from (social post, job board) when
// they first land on any /jobs page, so /api/jobs/apply can tag the
// application even after they've clicked through to the apply form.
// Explicit tag wins: share links as /jobs/<slug>?src=instagram.
// Fallback: the external referrer's hostname (l.instagram.com etc.).
// Only overwrites on a new external signal, never on internal navigation.
export default function SourceTracker() {
  useEffect(() => {
    const qs = new URLSearchParams(window.location.search);
    let src = qs.get("src") || qs.get("utm_source") || "";
    if (!src && document.referrer) {
      try {
        const host = new URL(document.referrer).hostname;
        if (host !== window.location.hostname) src = host;
      } catch {}
    }
    src = src.toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 40);
    if (src) document.cookie = `job_src=${src}; path=/; max-age=${60 * 60 * 24 * 30}; SameSite=Lax`;
  }, []);
  return null;
}
