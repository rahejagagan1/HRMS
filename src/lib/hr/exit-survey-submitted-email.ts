// Emails a submitted Exit Survey to the employee's brand HR managers + the
// CEO. Called from POST /api/hr/exit-survey right after a successful submit.
//
// Recipients (deduped, the employee themselves excluded):
//   • HR managers — MANAGE_HR designation-holders (CEO / special_access
//     designations excluded, same rule as the PIP-review fan-out) plus the
//     legacy orgLevel/role = hr_manager fallback — scoped to the employee's
//     brand (NB Media / YT Labs).
//   • The CEO (every active orgLevel = ceo account — one CEO for both brands).
// The reporting manager is deliberately NOT included: the survey rates them.
// Developers aren't copied either — exit feedback is HR + leadership only.
//
// Gated by the `exit_survey_submitted` toggle (Admin → Emails Automation),
// including its per-role (CEO / HR Manager) overrides. Never throws: a mail
// failure must not fail the employee's submission.
import prisma from "@/lib/prisma";
import { sendEmail } from "@/lib/email/sender";
import { exitSurveySubmittedEmail } from "@/lib/email/templates";
import { getEmailToggleState, shouldIncludeRecipient } from "@/lib/email/toggles";
import { brandBucket } from "@/lib/notifications";
import { userIdsWithPermission } from "@/lib/permissions/resolve-permissions";

export async function sendExitSurveySubmittedEmail(userId: number): Promise<void> {
  try {
    const state = await getEmailToggleState();
    if (state.global.exit_survey_submitted === false) return;

    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT u.name, ep."employeeId" AS "employeeCode", ep.designation, ep.department,
              ep."businessUnit", m.name AS "managerName",
              e."exitType", to_char(e."lastWorkingDay", 'YYYY-MM-DD') AS "lastWorkingDay",
              s."employeeResponses" AS answers, s."employeeSubmittedAt" AS "submittedAt"
         FROM "User" u
         JOIN "EmployeeExit" e     ON e."userId" = u.id
         JOIN "ExitSurvey" s       ON s."exitId" = e.id
    LEFT JOIN "EmployeeProfile" ep ON ep."userId" = u.id
    LEFT JOIN "User" m             ON m.id = u."managerId"
        WHERE u.id = $1 AND s."employeeSubmittedAt" IS NOT NULL
        LIMIT 1`,
      userId,
    );
    const r = rows[0];
    if (!r) return;

    // HR managers (designation + legacy) and the CEO. There is a single CEO
    // for both brands, so every active orgLevel=ceo account gets it
    // regardless of the employee's brand (a brand-matched lookup would miss
    // YT Labs leavers when the CEO's profile sits under NB Media).
    const [hrByPerm, hrLegacy, ceos] = await Promise.all([
      userIdsWithPermission("MANAGE_HR", { excludeDesignationKeys: ["ceo", "ceo_yt_labs", "special_access"] }),
      prisma.$queryRawUnsafe<{ id: number }[]>(
        `SELECT id FROM "User" WHERE "isActive" = true AND ("orgLevel" = 'hr_manager' OR role = 'hr_manager')`,
      ),
      prisma.user.findMany({ where: { isActive: true, orgLevel: "ceo" }, select: { id: true } }),
    ]);
    const ceoIds = new Set<number>(ceos.map((c) => c.id));
    const hrIds = new Set<number>([...hrByPerm, ...hrLegacy.map((x) => Number(x.id))]);
    const candidateIds = Array.from(new Set([...hrIds, ...ceoIds])).filter((id) => id !== userId);
    if (candidateIds.length === 0) return;

    const people = await prisma.user.findMany({
      where: { id: { in: candidateIds }, isActive: true },
      select: { id: true, email: true, orgLevel: true, role: true, employeeProfile: { select: { businessUnit: true } } },
    });
    const empBrand = brandBucket(r.businessUnit);
    const to = Array.from(new Set(
      people
        // HR is brand-scoped; the CEO always receives it.
        .filter((p) => ceoIds.has(p.id) || brandBucket(p.employeeProfile?.businessUnit) === empBrand)
        .filter((p) => shouldIncludeRecipient(p, "exit_survey_submitted", state))
        .map((p) => p.email)
        .filter(Boolean),
    ));
    if (to.length === 0) return;

    await sendEmail({
      to,
      content: exitSurveySubmittedEmail({
        userId,
        employeeName: r.name,
        employeeCode: r.employeeCode ?? null,
        designation: r.designation ?? null,
        department: r.department ?? null,
        managerName: r.managerName ?? null,
        exitType: r.exitType ?? null,
        lastWorkingDay: r.lastWorkingDay ?? null,
        submittedAt: new Date(r.submittedAt),
        answers: (r.answers ?? {}) as Record<string, unknown>,
      }),
    });
  } catch (e) {
    console.warn(`[exit-survey-submitted] email failed for user #${userId}:`, e);
  }
}
