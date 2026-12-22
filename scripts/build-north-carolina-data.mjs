// Turn the latest North Carolina snapshot into data/derived/north-carolina.json.
// The Local Government Commission (LGC) publishes which audits it has and when each was submitted, not a status.
// We compare those dates with the LGC's own due dates (see dueFor below).
// Usage: node scripts/build-north-carolina-data.mjs [--snapshot=YYYY-MM-DD] [--approve]
import fs from "node:fs";
import { p, readText, writeJSON, csvObjects, slug, latestDir, yearRange, fmtDate, cleanWebsite, daysBetween } from "./lib/util.mjs";
import { ITEMS, item1Points, item2Points, checkPoints, letterGrade, STATUS_CLASS, RUBRIC_VERSION } from "./lib/rubric.mjs";
import { brakeAndLog } from "./lib/brake.mjs";
import { NC_LABELS, NC_DUE_NOTICES, LISTING_DAYS, dueFor, statusFor } from "./lib/nc-rules.mjs";

const args = Object.fromEntries(process.argv.slice(2).map(a => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v ?? true]));
const RAW = p("data", "raw", "north-carolina");
const snapshot = args.snapshot || latestDir(RAW);
const asOf = snapshot;
const PAGE = "https://www.nctreasurer.gov/divisions/state-and-local-government-finance/lgc/local-fiscal-management/annual-audit/audit-reports-local-governments";
const LIST_OLD = "https://lgcportal.nctreasurer.com/AnnualAuditReports/", LIST_NEW = "https://logos.nctreasurer.gov/Audit/StampedAuditFiles/index";
const CLS = { ...STATUS_CLASS, unclear: "none" };
const WORSE = ["not_due", "unclear", "on_time", "late", "overdue"]; // least to most serious

const manual = name => { const f = p("data", "manual", name); return fs.existsSync(f) ? csvObjects(readText(f)) : []; };
const checks = manual("website-checks.csv");
const replies = manual("replies.csv");
const websites = new Map(manual("website-overrides.csv").map(r => [r.entity_id, r.website]));
const endedManual = new Map(manual("dissolved-overrides.csv").map(r => [r.id, r]));
const exempt = new Map(manual("nc-audit-exemptions.csv").map(r => [`${r.nc_name}|${r.fiscal_year}`, r]));
const helene = new Set(csvObjects(readText(p("data", "reference", "nc-helene-counties.csv"))).map(r => r.county));
// A person found no official website: drop the address on file, which may now belong to someone else.
const noWebsite = new Set(checks.filter(r => r.item === "website" && r.result === "fail").map(r => r.entity_id));

// ---------- the snapshot: counties and municipalities only ----------
const rows = csvObjects(readText(p("data", "raw", "north-carolina", snapshot, "audits.csv")));
if (rows.some(r => !/^\d{4}$/.test(r.fiscal_year) || !/^\d{4}-\d\d-\d\d$/.test(r.submitted) || !["Yes", "No", "N/A"].includes(r.reissued)))
  throw new Error("SAFETY BRAKE: the North Carolina data changed shape. Review before publishing.");
const cleanName = s => s.replace(/’/g, "'").replace(/\s*\(\d+\)$/, "").replace(/\s*& TDA$/, "").trim();
const key = s => s.toLowerCase().replace(/^(city|town|village|county) of /, "").replace(/ county$/, "").replace(/\bsaint\b/g, "st").replace(/[^a-z0-9]/g, "");
const TYPE = { County: "county", Municipality: "city" };
const govs = new Map();
for (const r of rows) {
  const type = TYPE[r.unit_type];
  if (!type) continue;
  const name = cleanName(r.unit_name), k = `${type}|${key(name)}`;
  if (!govs.has(k)) govs.set(k, { type, name, sourceName: r.unit_name, list: [], stateCounty: r.county });
  govs.get(k).list.push(r);
}
// Towns the state counts but has no audit from since fiscal year 2022: they can't appear in a list of audits received.
for (const r of manual("nc-units-without-audits.csv")) {
  const k = `city|${key(r.nc_name)}`;
  if (!govs.has(k)) govs.set(k, { type: "city", name: r.nc_name, sourceName: r.nc_name, list: [], stateCounty: `${r.county} County` });
}
const allYears = [...new Set(rows.filter(r => TYPE[r.unit_type]).map(r => r.fiscal_year))].sort();

// ---------- Census list: county, FIPS code and website for each government ----------
const census = csvObjects(readText(p("data", "reference", "census-govt-units-2022.csv"))).filter(c => c.STATE === "NC" && c.IS_ACTIVE !== "N");
const censusByName = new Map(census.map(c => [c.UNIT_NAME, c]));
const censusIndex = new Map();
for (const c of census) { const k = `${c.UNIT_TYPE[0] === "1" ? "county" : "city"}|${key(c.UNIT_NAME)}`; censusIndex.set(k, censusIndex.has(k) ? null : c); } // null marks a duplicate name: never attach
const aliases = new Map(manual("aliases-nc.csv").map(r => [key(r.nc_name), r.census_name]));

const entities = [], unmatched = [], usedUrls = new Set();
for (const { type, name, sourceName, list, stateCounty } of govs.values()) {
  const base = type === "county" ? name.replace(/ County$/, "") : name;
  const id = `nc-${type}-${slug(base)}`, url = `/nc/${type}/${slug(base)}/`;
  if (usedUrls.has(url)) throw new Error(`two North Carolina governments share the address ${url}`);
  usedUrls.add(url);
  const c = (type === "city" && aliases.has(key(name)) ? censusByName.get(aliases.get(key(name))) : censusIndex.get(`${type}|${key(name)}`)) || null;
  if (!c) unmatched.push({ state: "NC", source: "North Carolina Local Government Commission", sourceName, reason: "no exact match in the Census list (its filing status is still shown)" });
  const county = type === "county" ? base : stateCounty.replace(/ County$/, "");
  const ended = endedManual.get(id) || null, dissolved = ended?.date || null;

  const years = allYears.map(fy => {
    const mine = list.filter(r => r.fiscal_year === fy).sort((a, b) => a.submitted.localeCompare(b.submitted))[0] || null;
    const { official, due } = dueFor(+fy, type);
    const ex = !mine && exempt.get(`${name}|${fy}`) || null;
    let status = statusFor({ submitted: mine?.submitted || null, reissued: mine?.reissued === "Yes", due, asOf: snapshot });
    if (ex || (dissolved && !mine && dissolved <= due)) status = "not_due";
    return { fy, fye: `${fy}-06-30`, due, statutoryDue: official, extended: due !== official, filed: mine?.submitted || null, status, daysLate: status === "late" ? daysBetween(due, mine.submitted) : null, ...(ex ? { exempt: ex.reason, exemptSource: ex.source_url } : {}) };
  });
  const due = years.filter(y => y.status !== "not_due");
  const latest = due[due.length - 1] || null;
  const prior = latest ? due.filter(y => y.fy < latest.fy).slice(-3) : [];
  const overdue = due.filter(y => y.status === "overdue"), late = due.filter(y => y.status === "late"), unclear = due.filter(y => y.status === "unclear");

  // ---------- flags ----------
  const LGC = "the state's Local Government Commission";
  const RULE = "State law requires an audit every year (G.S. 159-34). The Local Government Commission sets the due date: 6 months after the fiscal year ends, or 4 months for fiscal years through 2024, plus any later date it gives.";
  const s = l => l.length > 1 ? "s" : "";
  const flags = [];
  const push = (status, l, sentence) => flags.push({ key: `${status}-${l.map(y => y.fy).join("-")}`, cls: CLS[status], label: NC_LABELS[status], sentence, rule: RULE, ourRule: false, source: l.every(y => +y.fy >= 2026) ? LIST_NEW : LIST_OLD, sourceCopy: `/sources/north-carolina/${snapshot}/`, asOf, reply: replies.find(r => r.entity_id === id && r.flag_key === `${status}-${l.map(y => y.fy).join("-")}`) || null });
  const storm = l => l.some(y => y.fy === "2024") && helene.has(county) ? ` ${type === "county" ? name : `${county} County`} was in the federal disaster area for Hurricane Helene, which hit a month before the FY2024 due date. The state offered affected governments flexibility but set no new date.` : "";
  if (overdue.length) push("overdue", overdue, `The list of audits submitted to ${LGC} shows none from ${name} for ${yearRange(overdue.map(y => y.fy))}, and the due date${s(overdue)} ha${overdue.length > 1 ? "ve" : "s"} passed (${overdue.map(y => `FY${y.fy} was due ${fmtDate(y.statutoryDue)}`).join("; ")}). The state adds an audit after staff review it, which can take several weeks.${storm(overdue)}`);
  if (late.length) push("late", late, `${name}'s audit${s(late)} for ${yearRange(late.map(y => y.fy))} reached ${LGC} after the due date (${late.map(y => `FY${y.fy}: ${y.daysLate} ${y.daysLate === 1 ? "day" : "days"} after ${fmtDate(y.due)}`).join("; ")}).${storm(late)}`);
  if (unclear.length) push("unclear", unclear, `${name} filed its audit${s(unclear)} for ${yearRange(unclear.map(y => y.fy))}, but the state's list shows only the date of a corrected version (${unclear.map(y => `FY${y.fy}: ${fmtDate(y.filed)}`).join("; ")}). We can't tell when the first version arrived, so we don't count it as late.`);
  if (latest?.status === "on_time") push("on_time", [latest], `${name}'s audit for fiscal year ${latest.fy} reached ${LGC} on ${fmtDate(latest.filed)}, ${latest.filed > latest.statutoryDue ? `by the later date the state gave (${fmtDate(latest.due)}). ${NC_DUE_NOTICES[latest.fy].why}` : `${latest.filed === latest.statutoryDue ? "on" : "before"} the ${fmtDate(latest.statutoryDue)} due date.`}`);

  const excused = years.filter(y => y.exempt);
  if (excused.length) flags.push({ key: `exempt-${excused.map(y => y.fy).join("-")}`, cls: "none", label: "No audit counted", sentence: `${name}: ${excused.map(y => `in FY${y.fy}, ${y.exempt}`).join("; ")}.`, rule: RULE, ourRule: false, source: excused[0].exemptSource, sourceCopy: null, asOf, reply: null });

  let headline;
  const span = l => `FY${l[0].fy}${l.length > 1 ? ` to FY${l[l.length - 1].fy}` : ""}`;
  if (dissolved) headline = `Dissolved on ${fmtDate(dissolved)}`;
  else if (overdue.length) headline = `${overdue.length} annual ${overdue.length > 1 ? "audits" : "audit"} not on the state's list (${span(overdue)})`;
  else if (latest?.status === "late") headline = `Latest audit filed ${latest.daysLate} ${latest.daysLate === 1 ? "day" : "days"} late (FY${latest.fy})`;
  else if (latest?.status === "unclear") headline = `Latest audit filed; first date not shown (FY${latest.fy})`;
  else if (latest && late.length) headline = `FY${latest.fy} filed on time, after ${late.length} late ${late.length > 1 ? "years" : "year"}`;
  else if (latest) headline = `Latest audit filed on time (FY${latest.fy})`;
  else headline = "No audit due yet";

  // ---------- rubric ----------
  const gradable = !dissolved;
  const forPoints = st => st === "unclear" ? "on_time" : st;
  const pts = ITEMS.map(() => null);
  pts[0] = latest ? item1Points(forPoints(latest.status)) : null;
  pts[1] = item2Points(prior.map(y => forPoints(y.status)));
  const mineChecks = checks.filter(x => x.entity_id === id).sort((a, b) => a.checked_on.localeCompare(b.checked_on));
  const evidence = Object.fromEntries(ITEMS.slice(2).map(it => [it.key, mineChecks.filter(x => x.item === it.key).pop() || null]));
  for (const it of ITEMS.slice(2)) if (evidence[it.key]) pts[it.n - 1] = checkPoints(it, evidence[it.key]);
  const graded = gradable && pts.every(v => v !== null);
  const score = graded ? pts.reduce((a, b) => a + b, 0) : null;

  const ly = overdue[overdue.length - 1] || latest || years[years.length - 1];
  const statusKey = latest?.status || "not_due";
  entities.push({
    id, state: "NC", type, typeLabel: type === "county" ? "County" : /^TOWN/.test(c?.UNIT_NAME) ? "Town" : /^VILLAGE/.test(c?.UNIT_NAME) ? "Village" : "City",
    name, sourceName, county, fips: c ? c.FIPS_STATE + c.FIPS_COUNTY + c.FIPS_PLACE : null, population: c ? +c.POPULATION || null : null,
    website: noWebsite.has(id) ? null : websites.get(id) || (c ? cleanWebsite(c.WEB_ADDRESS) : null), url,
    status: { key: statusKey, cls: CLS[statusKey], label: NC_LABELS[statusKey] },
    worst: due.length ? due.map(y => y.status).sort((a, b) => WORSE.indexOf(b) - WORSE.indexOf(a))[0] : "not_due",
    headline, years, latestFy: latest?.fy || null, flags, pts, graded, gradable, score, grade: graded ? letterGrade(score) : null, evidence,
    letter: { fy: ly.fy, fye: ly.fye, due: ly.statutoryDue, missing: !ly.filed },
    contact: { office: `Public records custodian, ${name}`, detail: `Often the ${type === "county" ? "clerk to the board of commissioners" : "town or city clerk"}. Look for a public records page or contact on its official website.`, source: null },
    sourcePage: PAGE,
    ...(dissolved ? { dissolved, endedSource: ended.document } : {}),
  });
}

brakeAndLog({ scope: "north-carolina", snapshot, entities, approve: args.approve });
entities.sort((a, b) => a.name.localeCompare(b.name));
writeJSON(p("data", "derived", "north-carolina.json"), { state: "NC", snapshot, asOf, rubric: RUBRIC_VERSION, reportYears: allYears, listingDays: LISTING_DAYS, sources: { page: PAGE, listOld: LIST_OLD, listNew: LIST_NEW }, entities, unmatched });

const n = k => entities.filter(e => e.worst === k).length, t = k => entities.filter(e => e.type === k).length;
console.log(`snapshot ${snapshot}: ${entities.length} entities (${t("county")} counties, ${t("city")} cities, towns and villages), ${unmatched.length} not in the Census list`);
for (const u of unmatched) console.log("  " + u.sourceName);
console.log(`worst status: not on the list ${n("overdue")}, late ${n("late")}, on time ${n("on_time")}, date unclear ${n("unclear")}, not due ${n("not_due")}; graded ${entities.filter(e => e.graded).length}`);
