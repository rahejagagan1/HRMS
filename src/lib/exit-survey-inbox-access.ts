/** Who may open the Exit Survey inbox (sidebar link, page and
 *  GET /api/hr/exit-survey/inbox): developers, CEO accounts and HR
 *  managers (role = hr_manager). Other HR team members are deliberately
 *  left out — exit feedback rates managers and leadership. Client-safe. */
export function canViewExitSurveyInbox(
    user: { orgLevel?: string | null; role?: string | null; isDeveloper?: boolean } | null | undefined,
): boolean {
    if (!user) return false;
    if (user.isDeveloper === true) return true;
    if (user.orgLevel === "ceo") return true;
    return user.role === "hr_manager";
}
