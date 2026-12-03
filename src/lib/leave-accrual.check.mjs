// Self-check for accrualMarkerBefore + the accrual arithmetic it feeds.
// Run: node src/lib/leave-accrual.check.mjs
//
// Guards the rehire fix: a re-baselined LeaveBalance row must be stamped so
// that the NEXT accrual run credits the rejoin month itself. Getting this
// wrong is silent — the person just quietly ends up a day short.
import assert from "node:assert/strict";

// Mirrors accrualMarkerBefore in ./leave-accrual.ts
const accrualMarkerBefore = (from) => {
  const y = from.getUTCFullYear();
  const m = from.getUTCMonth();
  return m === 0 ? `${y - 1}-12` : `${y}-${String(m).padStart(2, "0")}`;
};

// Mirrors monthsBetween in ./leave-accrual.ts
const monthsBetween = (fromYm, toYm) => {
  if (!fromYm) return 0;
  const [fy, fm] = fromYm.split("-").map(Number);
  const [ty, tm] = toYm.split("-").map(Number);
  return Math.max(0, (ty - fy) * 12 + (tm - fm));
};

const d = (iso) => new Date(`${iso}T00:00:00.000Z`);

// The marker is the month before the rejoin, zero-padded, with a year wrap.
assert.equal(accrualMarkerBefore(d("2026-09-03")), "2026-08");
assert.equal(accrualMarkerBefore(d("2026-10-01")), "2026-09");
assert.equal(accrualMarkerBefore(d("2026-01-15")), "2025-12", "January must wrap to the prior year");
assert.equal(accrualMarkerBefore(d("2026-11-30")), "2026-10", "two-digit month stays unpadded-safe");
assert.equal(accrualMarkerBefore(d("2026-02-01")), "2026-01", "single-digit month must zero-pad");

// The point of the whole thing: the rejoin month gets exactly ONE credit,
// and each later month exactly one more — never zero, never double.
const rejoin = d("2026-09-03");
const marker = accrualMarkerBefore(rejoin);
assert.equal(monthsBetween(marker, "2026-09"), 1, "rejoin month must be credited");
assert.equal(monthsBetween(marker, "2026-10"), 2, "rejoin + next month = 2 credits");

// Re-running accrual inside the same month must not double-credit: after the
// September run stamps "2026-09", a second September pass adds nothing.
assert.equal(monthsBetween("2026-09", "2026-09"), 0, "same-month re-run must be a no-op");

// A NULL marker is what the bug looked like — it credits nothing at all.
assert.equal(monthsBetween(null, "2026-09"), 0, "NULL marker credits nothing (the old bug)");

// Year wrap end-to-end: rejoin 5 Jan 2027 must be credited for January 2027.
const janMarker = accrualMarkerBefore(d("2027-01-05"));
assert.equal(janMarker, "2026-12");
assert.equal(monthsBetween(janMarker, "2027-01"), 1, "January rejoin must be credited");

console.log("leave-accrual check: all assertions passed");
