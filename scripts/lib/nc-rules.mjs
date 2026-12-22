// North Carolina due dates and status rules, shared by the data build and the checks.
// G.S. 159-34 requires an audit every year but names no due date. The Local Government Commission (LGC) sets it:
// 4 months after the June 30 year end through FY2024, 6 months from FY2025
// (https://www.nctreasurer.gov/blog/2024/12/20/fy2025-audit-due-dates).
import { addMonthsEnd, iso } from "./util.mjs";

export const NC_LABELS = { on_time: "Filed on time", late: "Filed late", overdue: "Not on the state's list, past due", unclear: "Filed, first date not shown", not_due: "Not due yet" };

// Later dates the LGC gave for one year. Some apply only to governments that need a single audit. The state's list
// doesn't say which those are, so every government gets the later date (decided 2026-12-22).
export const NC_DUE_NOTICES = {
  2025: { county: "2026-02-12", city: "2026-02-12", why: "That date was for governments that need a single audit. The state's list doesn't show which do, so we give it to everyone.", source: "https://www.nctreasurer.gov/blog/2025/11/25/update-delayed-release-final-2025-omb-compliance-supplement-update-blog-post-published-october-16" },
  2026: { county: "2027-02-28", city: "2027-01-31", why: "For cities and towns, that date was for governments that need a single audit. The state's list doesn't show which do, so we give it to everyone.", source: "https://www.nctreasurer.gov/blog/2026/12/09/omb-compliance-supplement-update-audit-due-date-extension-counties" },
};

// The state lists an audit after staff review it, which it says can take several weeks. An audit that isn't listed
// is shown as past due only once this many days have passed since the due date (our rule).
export const LISTING_DAYS = 45;

export function dueFor(fy, type) {
  const official = addMonthsEnd(`${fy}-06-30`, fy <= 2024 ? 4 : 6);
  return { official, due: NC_DUE_NOTICES[fy]?.[type] || official };
}
const plusDays = (d, n) => iso(new Date(Date.parse(d) + n * 86400000));
export function statusFor({ submitted, reissued, due, asOf }) {
  if (!submitted) return asOf > plusDays(due, LISTING_DAYS) ? "overdue" : "not_due";
  if (submitted <= due) return "on_time";
  return reissued ? "unclear" : "late"; // a corrected version's date hides when the first version arrived
}
