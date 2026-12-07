// Reference: FloridaCommerce "Official List of Special Districts" lists of districts that have ended:
// every dissolved district (with its dissolution document and date) and every district declared inactive
// under s.189.062, Florida Statutes. The build uses them to stop grading and flagging districts that no
// longer operate, since DFS (LOGERx) only sometimes carries a dissolved date.
// Downloads: https://www.floridajobs.org/OfficialList ("DISSOLUTIONS" and "INACTIVE" sections, Excel).
// The site refuses requests without a browser user agent.
// Usage: node scripts/reference/make-fl-district-ended.mjs
import { p, writeFile, toCSV, iso } from "../lib/util.mjs";
import { readXlsx } from "../lib/xlsx.mjs";

const BASE = "https://specialdistrictreports.floridajobs.org/OfficialList/";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

async function table(report, nameHeader) {
  const res = await fetch(BASE + report, { headers: { "User-Agent": UA } });
  const type = res.headers.get("content-type") || "";
  if (!res.ok || !/sheet|excel|octet/i.test(type)) { console.error(`FAILED ${report}: HTTP ${res.status}, ${type}`); process.exit(1); }
  const rows = readXlsx(Buffer.from(await res.arrayBuffer()));
  const headAt = rows.findIndex(r => r.some(c => (c || "").trim() === nameHeader));
  if (headAt < 0) { console.error(`${report}: header "${nameHeader}" not found; the report layout may have changed`); process.exit(1); }
  const head = rows[headAt].map(h => (h || "").trim());
  const col = k => { const i = head.indexOf(k); if (i < 0) { console.error(`${report}: column missing: ${k}`); process.exit(1); } return i; };
  const total = +(/\((\d+)\)/.exec(rows.slice(0, headAt).flat().join(" "))?.[1] || 0);
  const data = rows.slice(headAt + 1).filter(r => (r[col(nameHeader)] || "").trim());
  if (total && data.length !== total) { console.error(`${report}: title says ${total} districts, read ${data.length}`); process.exit(1); }
  return { data, col };
}
const mdy = s => { const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec((s || "").trim()); return m ? `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}` : ""; };

const out = [["district", "ended", "date", "status", "counties", "document"]];
const d = await table("DissolvedDistrictExcel", "Dissolved District");
for (const r of d.data) out.push([r[d.col("Dissolved District")], "dissolved", mdy(r[d.col("Date Dissolved")]), r[d.col("Status")], r[d.col("County")], r[d.col("Dissolution Document")]]);
const i = await table("InactiveDistrictsExcel", "District Name");
for (const r of i.data) out.push([r[i.col("District Name")], "inactive", mdy(r[i.col("Date Declared Inactive")]), r[i.col("Status")], r[i.col("County(ies)")], r[i.col("Enabling Law(s) to be Repealed")]]);
const rows = out.slice(1).map(r => r.map(c => (c ?? "").trim()));
const undated = rows.filter(r => !r[2]).length;
writeFile(p("data", "reference", "fl-district-ended.csv"), toCSV([out[0], ...rows]));
writeFile(p("data", "reference", "fl-district-ended.SOURCE.txt"), `${BASE}DissolvedDistrictExcel (all dissolved special districts)\n${BASE}InactiveDistrictsExcel (declared inactive, s.189.062)\nfetched ${iso(new Date())}\n`);
console.log(`${d.data.length} dissolved, ${i.data.length} inactive${undated ? `, ${undated} without a date` : ""}`);
