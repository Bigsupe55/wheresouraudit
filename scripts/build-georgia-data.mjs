// Turn the latest Georgia compliance snapshot into data/derived/georgia.json.
// The Georgia Department of Audits and Accounts (DOAA) judges each report itself: on time, late, delinquent,
// not accepted, or not due. We show the state's own status and due dates, including extensions it granted.
// Usage: node scripts/build-georgia-data.mjs [--snapshot=YYYY-MM-DD] [--approve]
import fs from "node:fs";
import { p, readText, writeJSON, csvObjects, slug, latestDir, yearRange, fmtDate, cleanWebsite } from "./lib/util.mjs";
import { ITEMS, item1Points, item2Points, checkPoints, letterGrade, STATUS_CLASS, RUBRIC_VERSION } from "./lib/rubric.mjs";
import { brakeAndLog } from "./lib/brake.mjs";

const args = Object.fromEntries(process.argv.slice(2).map(a => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v ?? true]));
const RAW = p("data", "raw", "georgia");
const snapshot = args.snapshot || latestDir(RAW);
const asOf = snapshot;
const PAGE = "https://www.audits2.ga.gov/local-government-compliance/";
export const GA_LABELS = { on_time: "Filed on time", late: "Filed late", overdue: "Not filed, past the legal deadline", not_accepted: "Filed, not accepted by the state", not_due: "Not due yet" };
const CLS = { ...STATUS_CLASS, not_accepted: "bad" };
const STATE_STATUS = { "On Time": "on_time", Late: "late", Delinquent: "overdue", "Not Accepted": "not_accepted", TBD: "not_due" };
const WORSE = ["not_due", "on_time", "late", "not_accepted", "overdue"]; // least to most serious

const manual = name => { const f = p("data", "manual", name); return fs.existsSync(f) ? csvObjects(readText(f)) : []; };
const checks = manual("website-checks.csv");
const replies = manual("replies.csv");
const websites = new Map(manual("website-overrides.csv").map(r => [r.entity_id, r.website]));
// Cities dissolved by state law, confirmed by hand from the signed act: no grade, and no report owed for later years.
const endedManual = new Map(manual("dissolved-overrides.csv").map(r => [r.id, r]));
// A person found no official website: drop the address on file, which may now belong to someone else.
const noWebsite = new Set(checks.filter(r => r.item === "website" && r.result === "fail").map(r => r.entity_id));

// ---------- the snapshot ----------
const rows = csvObjects(readText(p("data", "raw", "georgia", snapshot, "compliance.csv")));
const unknown = [...new Set(rows.map(r => r.status))].filter(s => !STATE_STATUS[s]);
if (unknown.length || rows.some(r => !/^\d{4}-\d\d-\d\d$/.test(r.fiscal_year_end) || !/^\d{4}-\d\d-\d\d$/.test(r.statutory_due)))
  throw new Error(`SAFETY BRAKE: the Georgia data changed shape (unknown statuses: ${JSON.stringify(unknown)}). Review before publishing.`);
const byGov = new Map();
for (const r of rows) { if (!byGov.has(r.government)) byGov.set(r.government, []); byGov.get(r.government).push(r); }

// ---------- Census list: county, FIPS code and website for each government ----------
const key = s => s.toLowerCase().replace(/^(city|town|county|consolidated government) of /, "").replace(/\bsaint\b/g, "st").replace(/[^a-z0-9]/g, "");
const census = csvObjects(readText(p("data", "reference", "census-govt-units-2022.csv"))).filter(c => c.STATE === "GA" && c.IS_ACTIVE !== "N");
const censusById = new Map(census.map(c => [c.CENSUS_ID_PID6, c]));
const censusIndex = new Map();
for (const c of census) { const k = `${c.UNIT_TYPE[0] === "1" ? "county" : "city"}|${key(c.UNIT_NAME)}`; censusIndex.set(k, censusIndex.has(k) ? null : c); } // null marks a duplicate name: never attach
// Governments whose names differ between the two lists (data/manual/aliases-ga.csv: ga_name,census_id,county).
const aliases = new Map(manual("aliases-ga.csv").map(r => [r.ga_name, r]));
const titleCounty = s => s.toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase()).replace(/^Mc([a-z])/, (_, c) => "Mc" + c.toUpperCase()).replace(/^Dekalb$/, "DeKalb");

const TYPE = { County: "county", "Consolidated County": "county", City: "city", "Regional Commission": "other" };
const entities = [], unmatched = [];
const usedUrls = new Set();
for (const [govName, list] of byGov) {
  const type = TYPE[list[0].entity_type];
  if (!type) throw new Error(`SAFETY BRAKE: new Georgia government type "${list[0].entity_type}"`);
  const consolidated = list[0].entity_type === "Consolidated County";
  const name = govName.replace(/^(City|Town) of /, "");
  const base = type === "county" ? name.replace(/ County$/, "") : name;
  const id = `ga-${type}-${slug(base)}`;
  const url = `/ga/${type}/${slug(base)}/`;
  if (usedUrls.has(url)) throw new Error(`two Georgia governments share the address ${url}`);
  usedUrls.add(url);

  const alias = aliases.get(govName);
  const c = type === "other" ? null : alias ? censusById.get(alias.census_id) || null : censusIndex.get(`${type}|${key(type === "county" ? base : name)}`) || null;
  if (type !== "other" && !c && !alias) unmatched.push({ state: "GA", source: "Georgia Department of Audits and Accounts", sourceName: govName, reason: "no exact match in the Census list (its filing status is still shown)" });
  const county = type === "other" ? null : alias?.county || (c ? titleCounty(c.COUNTY_AREA_NAME) : type === "county" ? base : null);

  const ended = endedManual.get(id) || null, dissolved = ended?.date || null;
  // One record per reporting year. A government that changes its fiscal year can owe two reports for one
  // reporting year: show the more serious status, or the later period when they tie.
  const byYear = new Map();
  for (const r of list) {
    const due = r.extension_date > r.statutory_due ? r.extension_date : r.statutory_due;
    const y = { fy: r.reporting_year, fye: r.fiscal_year_end, due, statutoryDue: r.statutory_due, extended: due !== r.statutory_due, filed: r.received || null, status: ended && !r.received && ended.date <= due ? "not_due" : STATE_STATUS[r.status], daysLate: r.status === "Late" ? +r.days_past_due : null };
    const was = byYear.get(y.fy);
    const d = was ? WORSE.indexOf(y.status) - WORSE.indexOf(was.status) : 1;
    if (d > 0 || (d === 0 && y.fye > was.fye)) byYear.set(y.fy, y);
  }
  const years = [...byYear.values()].sort((a, b) => a.fy.localeCompare(b.fy));
  const due = years.filter(y => y.status !== "not_due");
  const latest = due[due.length - 1] || null;
  const prior = latest ? due.filter(y => y.fy < latest.fy).slice(-3) : [];
  const overdue = due.filter(y => y.status === "overdue"), late = due.filter(y => y.status === "late"), rejected = due.filter(y => y.status === "not_accepted");

  // ---------- flags ----------
  const RULE = "Due 180 days after the fiscal year ends, or by the later date if the state grants an extension (O.C.G.A. s.36-81-7).";
  const DOAA = "the Georgia Department of Audits and Accounts";
  const s = l => l.length > 1 ? "s" : "";
  const flags = [];
  const push = (k, status, sentence, rule = RULE, label = GA_LABELS[status], cls = CLS[status]) => flags.push({ key: k, cls, label, sentence, rule, ourRule: false, source: PAGE, sourceCopy: `/sources/georgia/${snapshot}/`, asOf, reply: replies.find(r => r.entity_id === id && r.flag_key === k) || null });
  const keyOf = (status, l) => `${status}-${l.map(y => y.fy).join("-")}`;
  if (overdue.length) push(keyOf("overdue", overdue), "overdue", `${DOAA.replace(/^t/, "T")} lists ${name}'s annual audit report${s(overdue)} for ${yearRange(overdue.map(y => y.fy))} as not submitted, and the deadline has passed (${overdue.map(y => `FY${y.fy} was due ${fmtDate(y.due)}`).join("; ")}).`);
  if (rejected.length) push(keyOf("not_accepted", rejected), "not_accepted", `${name} sent ${rejected.length > 1 ? "reports" : "a report"} for ${yearRange(rejected.map(y => y.fy))}, but ${DOAA} lists ${rejected.length > 1 ? "them" : "it"} as not accepted. The state uses that status when a report does not meet its requirements, for example when information is missing.`);
  if (late.length) push(keyOf("late", late), "late", `${name}'s annual audit report${s(late)} for ${yearRange(late.map(y => y.fy))} reached ${DOAA} after the deadline (${late.map(y => `FY${y.fy}: ${y.daysLate} ${y.daysLate === 1 ? "day" : "days"} after`).join("; ")}).`);
  if (latest?.status === "on_time") push(keyOf("on_time", [latest]), "on_time", `${name}'s annual audit report for fiscal year ${latest.fy} reached ${DOAA} on ${fmtDate(latest.filed)}, ${latest.filed > latest.statutoryDue ? `within the extension the state granted (from ${fmtDate(latest.statutoryDue)} to ${fmtDate(latest.due)})` : `${latest.filed === latest.statutoryDue ? "on the day of" : "before"} the ${fmtDate(latest.statutoryDue)} deadline`}.`);
  const ineligible = !dissolved && list.some(r => r.eligibility === "Ineligible");
  if (ineligible) push("ineligible", "overdue", `${DOAA.replace(/^t/, "T")} lists ${name} as ineligible to receive state grant funds.`, "The state marks a local government eligible when it has met its audit report and grant certification form requirements (O.C.G.A. s.36-81-8.1).", "Ineligible for state grants");

  let headline;
  const span = l => `FY${l[0].fy}${l.length > 1 ? ` to FY${l[l.length - 1].fy}` : ""}`;
  if (dissolved) headline = `Dissolved on ${fmtDate(dissolved)}`;
  else if (overdue.length) headline = `${overdue.length} annual ${overdue.length > 1 ? "reports" : "report"} not filed (${span(overdue)})`;
  else if (rejected.length) headline = `${rejected.length} annual ${rejected.length > 1 ? "reports" : "report"} not accepted by the state (${span(rejected)})`;
  else if (latest?.status === "late") headline = `Latest report filed ${latest.daysLate} ${latest.daysLate === 1 ? "day" : "days"} late (FY${latest.fy})`;
  else if (latest && late.length) headline = `FY${latest.fy} filed on time, after ${late.length} late ${late.length > 1 ? "years" : "year"}`;
  else if (latest) headline = `Latest report filed on time (FY${latest.fy})`;
  else headline = "No report due yet";

  // ---------- rubric (counties and cities; regional commissions get status only) ----------
  const gradable = type !== "other" && !dissolved;
  const pts = ITEMS.map(() => null);
  pts[0] = latest ? item1Points(latest.status) : null;
  pts[1] = item2Points(prior.map(y => y.status));
  const mine = checks.filter(c => c.entity_id === id).sort((a, b) => a.checked_on.localeCompare(b.checked_on));
  const evidence = Object.fromEntries(ITEMS.slice(2).map(it => [it.key, mine.filter(c => c.item === it.key).pop() || null]));
  for (const it of ITEMS.slice(2)) if (evidence[it.key]) pts[it.n - 1] = checkPoints(it, evidence[it.key]);
  const graded = gradable && pts.every(v => v !== null);
  const score = graded ? pts.reduce((a, b) => a + b, 0) : null;

  const ly = overdue[overdue.length - 1] || latest || years[years.length - 1];
  const statusKey = latest?.status || "not_due";
  entities.push({
    id, state: "GA", type, typeLabel: consolidated ? "Consolidated city-county government" : { county: "County", city: govName.startsWith("Town of ") ? "Town" : "City", other: "Regional commission" }[type],
    name, sourceName: govName, county, fips: c ? c.FIPS_STATE + c.FIPS_COUNTY + c.FIPS_PLACE : null, population: c ? +c.POPULATION || null : null, website: noWebsite.has(id) ? null : websites.get(id) || (c ? cleanWebsite(c.WEB_ADDRESS) : null), url,
    status: { key: statusKey, cls: CLS[statusKey], label: GA_LABELS[statusKey] },
    worst: due.length ? due.map(y => y.status).sort((a, b) => WORSE.indexOf(b) - WORSE.indexOf(a))[0] : "not_due",
    headline, years, latestFy: latest?.fy || null, flags, ineligible, pts, graded, gradable, score, grade: graded ? letterGrade(score) : null, evidence,
    letter: { fy: ly.fy, fye: ly.fye, due: ly.due, missing: !ly.filed },
    contact: { office: `Open records officer, ${name}`, detail: "Georgia law says a government that names an open records officer must show it prominently on its website, if it has one (O.C.G.A. s.50-18-71). Look there first.", source: null },
    sourcePage: PAGE,
    ...(dissolved ? { dissolved, endedSource: ended.document } : {}),
  });
}

brakeAndLog({ scope: "georgia", snapshot, entities, approve: args.approve });
entities.sort((a, b) => a.name.localeCompare(b.name));
const reportYears = [...new Set(rows.map(r => r.reporting_year))].sort();
writeJSON(p("data", "derived", "georgia.json"), { state: "GA", snapshot, asOf, rubric: RUBRIC_VERSION, reportYears, sources: { dashboard: PAGE }, entities, unmatched });

const n = k => entities.filter(e => e.worst === k).length, t = k => entities.filter(e => e.type === k).length;
console.log(`snapshot ${snapshot}: ${entities.length} entities (${t("county")} counties, ${t("city")} cities and towns, ${t("other")} regional commissions), ${unmatched.length} not in the Census list`);
for (const u of unmatched) console.log("  " + u.sourceName);
console.log(`worst status: not filed ${n("overdue")}, not accepted ${n("not_accepted")}, late ${n("late")}, on time ${n("on_time")}, not due ${n("not_due")}; ineligible for grants ${entities.filter(e => e.ineligible).length}; graded ${entities.filter(e => e.graded).length}`);
