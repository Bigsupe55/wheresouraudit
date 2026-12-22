// Fetch North Carolina's lists of annual audits submitted to the Local Government Commission (LGC) and save them
// as one dated table. Two public pages of the Department of State Treasurer hold them:
//   fiscal years 2022 to 2025: https://lgcportal.nctreasurer.com/AnnualAuditReports/
//   fiscal year 2026 on:       https://logos.nctreasurer.gov/Audit/StampedAuditFiles/index
// We read each list page by page, the way the pages themselves do, and keep only the columns they show.
// Usage: node scripts/fetch-north-carolina.mjs
import { p, writeFile, iso, toCSV } from "./lib/util.mjs";

export const PORTAL = "https://lgcportal.nctreasurer.com", LOGOS = "https://logos.nctreasurer.gov/Audit/StampedAuditFiles/";
const stop = msg => { console.error(`SAFETY STOP: ${msg}`); process.exit(1); };
let shifted = 0;
const pause = ms => new Promise(r => setTimeout(r, ms));
const cookies = res => res.headers.getSetCookie().map(c => c.split(";")[0]);
const clean = s => String(s ?? "").replace(/\s+/g, " ").trim();
const nyDate = ms => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));

async function portal() {
  const page = await fetch(`${PORTAL}/AnnualAuditReports/`);
  if (!page.ok) stop(`the FY2022-2025 list returned ${page.status}`);
  const html = await page.text();
  const url = /data-get-url="?([^"\s]+)/.exec(html)?.[1], layouts = /data-view-layouts=["']([^"']+)/.exec(html)?.[1];
  if (!url || !layouts) stop("the FY2022-2025 list page changed shape.");
  const view = JSON.parse(Buffer.from(layouts, "base64").toString())[0];
  const jar = cookies(page);
  const tokenPage = await fetch(`${PORTAL}/_layout/tokenhtml`, { headers: { Cookie: jar.join("; ") } });
  jar.push(...cookies(tokenPage));
  const token = /value="([^"]+)"/.exec(await tokenPage.text())?.[1];
  const rows = []; let n = 1, pages = 1, total = 0, pagingCookie = "";
  do {
    const res = await fetch(PORTAL + url, {
      method: "POST",
      headers: { Cookie: jar.join("; "), "Content-Type": "application/json; charset=utf-8", "X-Requested-With": "XMLHttpRequest", __RequestVerificationToken: token },
      body: JSON.stringify({ base64SecureConfiguration: view.Base64SecureConfiguration, sortExpression: view.SortExpression, search: "", page: n, pageSize: 50, pagingCookie, filter: null, metaFilter: null, nlSearchFilter: "", timezoneOffset: 300, customParameters: [] }),
    });
    if (!res.ok) stop(`page ${n} of the FY2022-2025 list returned ${res.status}`);
    const j = await res.json();
    pages = j.PageCount; total = j.ItemCount; pagingCookie = j.PageInfo?.PagingCookie || j.PagingCookie || "";
    for (const rec of j.Records) {
      const a = Object.fromEntries(rec.Attributes.map(x => [x.Name.replace("cr9fa_", ""), x]));
      const text = k => clean(a[k]?.DisplayValue ?? a[k]?.Value?.Name ?? a[k]?.Value);
      const ms = /Date\((\d+)/.exec(a.dateauditsubmitted?.Value)?.[1], m = /^(\d+)\/(\d+)\/(\d{4})/.exec(text("dateauditsubmitted"));
      const shown = m ? `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}` : "";
      // The list shows dates in UTC, so a report sent in the evening shows the next day. Keep the North Carolina date,
      // which can only be the same day or the day before.
      if (!ms || !shown) stop(`${text("title")} FY${text("fiscalyear")}: no submission date.`);
      const submitted = nyDate(+ms);
      if (submitted !== shown) { shifted++; if (Date.parse(shown) - Date.parse(submitted) !== 86400000) stop(`${text("title")} FY${text("fiscalyear")}: the submission date reads two ways (${shown}, ${submitted}).`); }
      rows.push([text("fiscalyear"), text("title"), "", text("countyname"), text("unittype"), submitted, text("reissued") || "No", rec.Id, "lgcportal"]);
    }
    n++; await pause(200);
  } while (n <= pages);
  if (rows.length !== total || new Set(rows.map(r => r[7])).size !== total) stop(`read ${rows.length} rows of the FY2022-2025 list, which says it has ${total}.`);
  return rows;
}

async function logos() {
  const page = await fetch(`${LOGOS}index`);
  if (!page.ok) stop(`the FY2026 list returned ${page.status}`);
  await page.text();
  const Cookie = cookies(page).join("; ");
  const rows = []; let n = 1, total = 1;
  while (rows.length < total) {
    const res = await fetch(`${LOGOS}StampedAuditFilesGrid_Read`, { method: "POST", headers: { Cookie, "Content-Type": "application/x-www-form-urlencoded", "X-Requested-With": "XMLHttpRequest" }, body: new URLSearchParams({ page: n, pageSize: 100 }) });
    if (!res.ok) stop(`page ${n} of the FY2026 list returned ${res.status}`);
    const j = await res.json();
    if (j.Errors || !Array.isArray(j.Data)) stop("the FY2026 list changed shape.");
    total = j.Total;
    if (!j.Data.length) break;
    for (const r of j.Data) rows.push([r.FiscalYear, clean(r.UnitName), r.UnitCode, clean(r.CountyName), clean(r.UnitClassificationDescription), String(r.DateAFSSubmitted || "").slice(0, 10), clean(r.Reissued) || "No", r.AuditFileId, "logos"]);
    n++; await pause(200);
  }
  if (rows.length !== total || new Set(rows.map(r => r[7])).size !== total) stop(`read ${rows.length} rows of the FY2026 list, which says it has ${total}.`);
  return rows;
}

const [older, newer] = await Promise.all([portal(), logos()]);
if (older.length < 2600) stop(`only ${older.length} rows for FY2022-2025; expected about 2,700.`);
const rows = [...older, ...newer].sort((a, b) => a[1].localeCompare(b[1]) || a[0] - b[0] || String(a[7]).localeCompare(String(b[7])));
const day = iso(new Date());
const file = p("data", "raw", "north-carolina", day, "audits.csv");
writeFile(file, toCSV([["fiscal_year", "unit_name", "unit_code", "county", "unit_type", "submitted", "reissued", "record_id", "list"], ...rows]));
writeFile(p("data", "raw", "north-carolina", day, "SOURCES.txt"), `audits.csv\t${PORTAL}/AnnualAuditReports/ (${older.length} rows) and ${LOGOS}index (${newer.length} rows)\tfetched ${new Date().toISOString()}\n`);
console.log(`saved ${file} (${older.length} rows for FY2022-2025, ${newer.length} for FY2026 on; ${shifted} evening submissions moved to their North Carolina date)`);
