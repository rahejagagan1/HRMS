// Shared shape for the public careers API (/api/public/jobs and
// /api/public/jobs/[slug]) so the list and the single-job route always
// send the same fields. Only public-safe columns are read here — never
// internal notes, recruiter ids or candidate counts.

/** Columns to SELECT from "JobOpening" aliased as `o`. */
export const PUBLIC_JOB_COLUMNS = `
  o.id, o.title, o."publicSlug" AS slug, o.department, o.location,
  o."isPriority", o.description, o."jdText", o."jdFileUrl", o."updatedAt",
  o."employmentType", o."experienceLevel", o."salaryRange", o."salaryUnit",
  o.vacancies, o."closesAt"`;

/** Rows a public route may return: published and not past closesAt. */
export const PUBLIC_JOB_WHERE =
  `o."status" = 'published' AND (o."closesAt" IS NULL OR o."closesAt" > NOW())`;

// Same rule as the /jobs pages: add the unit HR picked ("LPA" by
// default) unless the figure already names one.
function fmtSalary(range: unknown, unit: unknown): string | null {
  const trimmed = typeof range === "string" ? range.trim() : "";
  if (!trimmed) return null;
  if (/lpa|per\s*annum|annual|p\.?\s*a\.?|monthly|per\s*month|p\.?\s*m\.?|\/month|\/year|crore|cr\b|\bk\b|\$|€|£/i.test(trimmed)) {
    return trimmed;
  }
  const suffix = unit === "monthly" ? "monthly" : unit === "annual" ? "annual" : "LPA";
  return `${trimmed} ${suffix}`;
}

export function toPublicJob(r: any, base: string) {
  // The rich-text editor saves &nbsp; between words; send plain spaces.
  const raw = typeof r.jdText === "string" ? r.jdText.replace(/&nbsp;| /g, " ") : "";
  const jd = raw.trim() ? raw : null;
  const rev = r.updatedAt ? new Date(r.updatedAt).getTime() : 0;
  const salary = fmtSalary(r.salaryRange, r.salaryUnit);
  return {
    title:          r.title,
    slug:           r.slug,
    department:     r.department,
    location:       r.location,
    isPriority:     r.isPriority,
    employmentType: r.employmentType ?? null,
    experience:     r.experienceLevel ?? null,
    // Left out entirely when HR gave no salary, so the site hides it.
    ...(salary ? { salary } : {}),
    openings:       Number(r.vacancies) || 1,
    closesAt:       r.closesAt ? new Date(r.closesAt).toISOString() : null,
    description:    r.description ?? null,
    // Full JD as HR edited it: HTML for most jobs, plain text for older ones.
    jd,
    jdFormat:       jd ? (/<[a-z][a-z0-9]*[\s>/]/i.test(jd) ? "html" : "text") : null,
    // Uploaded JD file (PDF/DOC), served inline by /api/public/jd.
    jdFileUrl:      r.jdFileUrl ? `${base}/api/public/jd/${encodeURIComponent(r.slug)}?v=${rev}` : null,
    // Same apply form the /jobs/[slug] page links to.
    applyUrl:       `${base}/jobs/apply?role=${r.id}`,
  };
}
