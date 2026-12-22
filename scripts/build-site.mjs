// Build the static site into dist/ from data/derived/*.json (Maine, Florida, Georgia, North Carolina and federal audits).
// Usage: node scripts/build-site.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import { p, readJSON, readText, writeFile, esc, fmtDate, slug, csvObjects } from "./lib/util.mjs";
import { ITEMS, RUBRIC_VERSION } from "./lib/rubric.mjs";
import { NC_DUE_NOTICES } from "./lib/nc-rules.mjs";
import { maineSchools } from "./lib/me-schools.mjs";

const DIST = p("dist");
fs.rmSync(DIST, { recursive: true, force: true });
const CONFIG = readJSON(p("site.config.json"));
const SITE = CONFIG.site;
const MAILTO = CONFIG.correctionsEmail;
const BUILT = new Date().toISOString().slice(0, 10);
const ME = readJSON(p("data", "derived", "maine.json"));
const FL = readJSON(p("data", "derived", "florida.json"));
const GA = readJSON(p("data", "derived", "georgia.json"));
const NC = readJSON(p("data", "derived", "north-carolina.json"));
const US = fs.existsSync(p("data", "derived", "us.json")) ? readJSON(p("data", "derived", "us.json")) : null;

// ---------- per-state settings ----------
const law = s => `Required by law here (${s})`;
const BEST = "Best practice here";
const STATES = {
  ME: {
    code: "ME", slug: "me", name: "Maine", data: ME,
    deadline: "12 months (our rule)",
    basis: (e, n) => n <= 2
      ? (e.type === "county" ? "Law for audits due from July 29, 2026 (30-A s.951); our rule before" : "Our rule here (Maine sets no deadline)")
      : "Best practice here (not required online in Maine)",
    ombudsman: "Stuck? Maine's Public Access Ombudsman can help: (207) 626-8577.",
    sentNote: "In Maine, the office should acknowledge it within 5 working days.",
    legend: [["bad", "Not posted, over 12 months"], ["warn", "Posted late"], ["good", "Posted on time"], ["none", "No town government listed"]],
  },
  FL: {
    code: "FL", slug: "fl", name: "Florida", data: FL,
    deadline: "9 months (Florida law)",
    basis: (e, n) => {
      const t = e.type;
      if (n <= 2) return law("s.218.39, s.218.32");
      if (n === 3) return t === "district" ? law("s.189.069") : BEST;
      if (n === 4) return t === "county" ? law("s.129.03") : t === "city" ? law("s.166.241") : t === "district" ? law("s.189.069") : BEST;
      if (n === 5) return law(t === "district" ? "s.218.32(1)(g), s.189.069" : "s.218.32(1)(g)");
      if (n === 6) return t === "district" ? law("s.189.069") : BEST;
      return "Best practice here (Florida asks for it, s.119.12(2))";
    },
    ombudsman: "Florida's Office of the Attorney General publishes the Government-in-the-Sunshine Manual, which explains your rights.",
    sentNote: "Florida law requires a prompt, good faith response. Keep your dated copy: the 5-business-day notice in s.119.12 counts from when the office receives it.",
    legend: [["bad", "10% or more not filed (at least 2)"], ["warn", "Some not filed"], ["good", "All filed"]],
  },
  GA: {
    code: "GA", slug: "ga", name: "Georgia", data: GA,
    deadline: "180 days, plus any state extension (Georgia law)",
    basis: (e, n) => n <= 2 ? law("s.36-81-7")
      : n === 4 || n === 5 ? "Best practice here. Georgia sends budgets and audits to a state university site when the budget is over $1 million (s.36-80-21)"
      : n === 7 ? "Required by law here once it names an open records officer and has a website (s.50-18-71)"
      : BEST,
    ombudsman: "Stuck? The Georgia Attorney General's Office runs an Open Government Mediation Program for records disputes with local governments.",
    sentNote: "Georgia law gives the office 3 business days to produce the records, or to describe them and say when they will be ready.",
    legend: [["bad", "10% or more not filed (at least 2)"], ["warn", "Some not filed"], ["good", "All filed"]],
  },
  NC: {
    code: "NC", slug: "nc", name: "North Carolina", data: NC,
    deadline: "6 months (Local Government Commission)",
    basis: (e, n) => n <= 2 ? "Audit required by law here (G.S. 159-34). The state's Local Government Commission sets the due date"
      : n === 6 ? "Best practice here. The law requires minutes and makes them public records (G.S. 143-318.10), but not online"
      : BEST,
    ombudsman: "Stuck? North Carolina law lets both sides of a public records dispute agree to mediation, which starts with the clerk of superior court (G.S. 7A-38.3E).",
    sentNote: "North Carolina law says copies must be provided as promptly as possible, but sets no number of days.",
    legend: [["bad", "10% or more missing (at least 2)"], ["warn", "Some missing"], ["good", "None missing"]],
  },
};
// The state office whose filing records drive each state's pages.
const STATE_RECORDS = { ME: "the State Auditor's records", FL: "Florida's state filing records", GA: "the Georgia Department of Audits and Accounts' records", NC: "the North Carolina Local Government Commission's records" };
// ---------- federal single audits for the states with full pages (from build-us-data.mjs) ----------
// Attach each federal record to the matching state page by exact keys only:
// Maine towns by Census GEOID, Florida cities by Census place code, counties by name,
// Florida districts by exact name. Filers with no state page get a federal-only page.
const FED = new Map();
const fedOnly = [];
let schoolUnits = [], schoolFed = new Set();
if (US?.mefl) {
  const norm = s => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const countyKey = n => norm(n.replace(/^county of /i, "").replace(/ county$/i, ""));
  const meByGeoid = new Map(ME.entities.filter(e => e.geoid).map(e => [e.geoid, e]));
  const counties = { ME: new Map(ME.entities.filter(e => e.type === "county").map(e => [countyKey(e.name), e])), FL: new Map(FL.entities.filter(e => e.type === "county").map(e => [countyKey(e.name), e])) };
  const gaByFips = new Map(GA.entities.filter(e => e.fips).map(e => [e.fips, e]));
  const ncByFips = new Map(NC.entities.filter(e => e.fips).map(e => [e.fips, e]));
  const flByPlace = new Map(FL.entities.filter(e => e.placeFips).map(e => [e.placeFips, e]));
  const flByName = new Map();
  for (const e of FL.entities) { const k = norm(e.sourceName); flByName.set(k, flByName.has(k) ? null : e); } // null marks a duplicate name: never attach
  const used = new Set();
  // Maine school units take their federal records first (exact RSU/MSAD number or CSD name).
  ({ units: schoolUnits, usedFed: schoolFed } = maineSchools(US.mefl));
  for (const r of US.mefl) {
    if (schoolFed.has(r)) continue;
    let target = null;
    if (r.state === "GA") target = (r.fips ? gaByFips.get(r.fips) : GA.entities.find(e => e.type === "other" && norm(e.name) === norm(r.name))) || null;
    else if (r.state === "NC") target = (r.fips && ncByFips.get(r.fips)) || null;
    else if (r.fips) target = r.typeLabel === "County" ? counties[r.state].get(countyKey(r.name)) : r.state === "ME" ? meByGeoid.get(r.fips) : flByPlace.get(r.fips);
    else if (r.state === "FL") target = flByName.get(norm(r.name)) || null;
    if (target && !FED.has(target.id)) { if (r.years.length) FED.set(target.id, r); continue; }
    if (!r.years.length) continue; // Census unit with no filing and no state page: nothing to show
    const st = r.state.toLowerCase();
    let s = slug(r.name); while (used.has(`${st}/${s}`)) s += "-x"; used.add(`${st}/${s}`);
    const latest = r.years.filter(y => y.accepted).at(-1);
    fedOnly.push({
      id: `${st}-federal-${s}`, state: r.state, type: "federal", typeLabel: "Local body with a federal audit", name: r.name, county: r.county, url: `/${st}/federal/${s}/`,
      status: r.status, worst: r.worst, headline: r.headline, gradable: false, graded: false, pts: [], evidence: {},
      flags: r.flags.map((f, i) => ({ ...f, key: `federal-${i}`, sourceCopy: null })),
      letter: { fy: latest?.fy || "", fye: latest?.fyEnd || "", due: latest?.due || "", missing: false, generic: true },
      contact: { office: `Records custodian, ${r.name}`, detail: "Look for its records contact on its official website.", source: null },
      sourcePage: "https://app.fac.gov/dissemination/search/", fedRecord: r,
    });
  }
}
// Maine school units: status-only pages (federal single audit status; the state audit list is not public).
const schools = schoolUnits.map(({ unit, slug: s, typeLabel, fed }) => {
  const latest = fed?.years.filter(y => y.accepted).at(-1);
  return {
    id: `me-school-${s}`, state: "ME", type: "school", typeLabel, name: unit.name, url: `/me/school/${s}/`, doeId: unit.doe_id,
    status: fed ? fed.status : { key: "none", cls: "none", label: "No federal audit on file" }, worst: fed ? fed.worst : "none",
    headline: fed ? fed.headline : "No federal single audit on file since 2021", gradable: false, graded: false, pts: [], evidence: {},
    flags: fed ? fed.flags.map((f, i) => ({ ...f, key: `federal-${i}`, sourceCopy: null, sentence: f.sentence.split(fed.name).join(unit.name) })) : [],
    letter: { fy: latest?.fy || "", fye: latest?.fyEnd || "", due: latest?.due || "", missing: false, generic: true },
    contact: { office: `Superintendent's office, ${unit.name}`, detail: "Look for its records contact on the unit's website.", source: null },
    sourcePage: "https://app.fac.gov/dissemination/search/", fedRecord: fed,
  };
});
const ALL = [...ME.entities, ...FL.entities, ...GA.entities, ...NC.entities, ...fedOnly, ...schools];
const FED_NOTE = "A federal single audit is required only when a government spends $1 million or more in federal money in a year ($750,000 for years that began before October 1, 2024). It is due 9 months after the year ends (2 CFR 200.512).";
function federalHTML(e) {
  const r = e.fedRecord || FED.get(e.id);
  if (!r) return `<h2>Federal single audit</h2><div class="flag none"><span class="pill s-none">No federal audit on file</span><div class="sentence">We found no federal single audit for ${esc(e.name)} since 2021. That is normal if it spent less than $1 million in federal money in a year.</div><div class="meta"><span>Source: <a href="https://app.fac.gov/dissemination/search/">Federal Audit Clearinghouse</a>, copied ${esc(US?.snapshot || "")}</span></div></div>`;
  const rows = r.years.map(y => `<tr><td>${y.fy}</td><td>${fmtDate(y.fyEnd)}</td><td>${fmtDate(y.due)}</td><td>${y.accepted ? fmtDate(y.accepted) : ""}${y.status === "late" ? ` <span class="pill s-warn">${y.daysLate} days late</span>` : ""}${y.report ? ` <a class="small" href="https://app.fac.gov/dissemination/summary/${esc(y.report)}" aria-label="Federal audit report for fiscal year ${y.fy}">report</a>` : ""}</td><td>$${(+y.spent).toLocaleString("en-US")}</td></tr>`).join("");
  return `<h2>Federal single audit</h2>
${e.fedRecord ? "" : r.flags.map((f, i) => flagHTML({ ...f, key: `federal-${i}`, sourceCopy: null, sentence: f.sentence.split(r.name).join(e.name) })).join("\n")}
<table><tr><th>Fiscal year</th><th>Year ended</th><th>Due</th><th>Filed</th><th>Federal money spent</th></tr>${rows}</table>
<p class="small muted">${esc(FED_NOTE)} Lateness is judged from fiscal year ${US.firstJudgedYear}; an agency may have granted an extension we can't see. This does not change the grade, which uses ${STATE_RECORDS[e.state]}.</p>`;
}

// ---------- layout ----------
const DISCLOSURE = "Built by Nick Hernandez, founder of Civic-Chain, which sells financial transparency software to governments. Every town is graded the same way, customer or not. Civic-Chain never uses this site for sales.";
// Share image for a page: written once to dist/share/<name>.png, referenced by og:image.
// Drawing is slow, so finished images are kept in .cache/share under a key made from their content and the drawing
// code. Only new or changed ones are drawn, at the end of the build, on several cores.
let imageCount = 0;
const shareJobs = [], SHARE_CODE = readText(p("scripts", "lib", "share-image.mjs"));
async function drawShareImages() {
  const todo = [...new Map(shareJobs.filter(j => !fs.existsSync(j.file)).map(j => [j.file, { card: j.card, file: j.file }])).values()];
  const n = Math.min(todo.length, Math.max(1, Math.floor(os.availableParallelism() / 2)));
  await Promise.all(Array.from({ length: n }, (_, i) => new Promise((ok, bad) => {
    const w = new Worker(new URL("./lib/share-worker.mjs", import.meta.url), { workerData: todo.filter((_, k) => k % n === i) });
    w.on("error", bad); w.on("exit", code => code ? bad(new Error(`share image worker stopped (${code})`)) : ok());
  })));
  for (const j of shareJobs) { fs.mkdirSync(path.dirname(j.out), { recursive: true }); fs.copyFileSync(j.file, j.out); }
  console.log(`share images: ${todo.length} drawn, ${shareJobs.length - todo.length} reused`);
}
function shareImage(name, card) {
  const footerUrl = `${SITE}${card.path || ""}`;
  const footer = footerUrl.length <= 62 ? `${footerUrl} · sourced to public records` : `${SITE} · sourced to public records`;
  const full = { ...card, footer };
  shareJobs.push({ card: full, out: p("dist", "share", `${name}.png`), file: p(".cache", "share", `${createHash("sha256").update(SHARE_CODE + JSON.stringify(full)).digest("hex")}.png`) });
  imageCount++;
  return `/share/${name}.png`;
}
function page({ title, description, body, path, image = "/share/default.png", imageAlt = "Where's Our Audit? See if your town filed its audit." }) {
  const full = title === "Where's Our Audit?" ? title : `${title} | Where's Our Audit?`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(full)}</title>
<meta name="description" content="${esc(description)}">
<meta property="og:title" content="${esc(full)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="https://${SITE}${path}">
<meta property="og:type" content="website">
<meta property="og:image" content="https://${SITE}${image}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${esc(imageAlt)}">
<meta name="twitter:card" content="summary_large_image">
<link rel="canonical" href="https://${SITE}${path}">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/site.css">
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="site"><a class="logo" href="/">Where's Our Audit?</a>
<nav><a href="/me/">Maine</a><a href="/fl/">Florida</a><a href="/ga/">Georgia</a><a href="/nc/">North Carolina</a><a href="/us/">Other states</a><a href="/how-we-grade/">How we grade</a><a href="/corrections/">Corrections</a></nav></header>
<main id="main" tabindex="-1">
${body}
</main>
<footer class="disclosure">${esc(DISCLOSURE)} · <a href="/how-we-grade/">How we grade</a> · <a href="/corrections/">Corrections log</a> · <a href="/unmatched/">Records we couldn't match</a> · <a href="/audits-that-showed-up/">Audits that showed up</a></footer>
<script src="/assets/app.js" defer></script>
</body>
</html>
`;
}
// Every public page goes into sitemap.xml, except utility pages search engines shouldn't list.
const SITEMAP = [];
const out = (path, html) => {
  if (!/^\/(sent|sources)\//.test(path)) SITEMAP.push(path);
  writeFile(p("dist", ...path.split("/").filter(Boolean), "index.html"), html);
};

// ---------- pieces ----------
function flagHTML(f) {
  return `<div class="flag ${f.cls}">
  <span class="pill s-${f.cls}">${esc(f.label)}</span>
  <div class="sentence">${esc(f.sentence)}</div>
  <div class="meta">
    <span>Rule: ${esc(f.rule)} ${f.ourRule ? '<span class="badge">Our rule</span>' : ""}</span>
    <a href="${esc(f.source)}" rel="noopener" aria-label="Source for: ${esc(f.label)}">Source</a>
    ${f.sourceCopy ? `<a href="${esc(f.sourceCopy)}" aria-label="Our dated copy of the source for: ${esc(f.label)}">Our dated copy</a>` : ""}
    <span>As of ${esc(f.asOf)}</span>
    <a href="mailto:${MAILTO}?subject=${encodeURIComponent("Correction: " + f.key)}">Something wrong? Report a correction</a>
  </div>
  ${f.reply ? `<div class="reply"><b>Official reply</b> (${esc(f.reply.from_office)}, ${esc(f.reply.received_on)}): ${esc(f.reply.reply_text)}</div>` : ""}
</div>`;
}
function checklistHTML(e, S) {
  if (e.dissolved) return `<p class="small muted">No grade: ${esc(e.name)} was ${e.inactive ? "declared inactive" : "dissolved"} on ${fmtDate(e.dissolved)}${e.endedSource ? ` (source: ${esc(e.endedSource)})` : ""}.</p>`;
  if (e.gradable === false) return `<p class="small muted">Status only. We don't grade this kind of entity (${esc(e.typeLabel.toLowerCase())}).</p>`;
  return `<table>
<tr><th>#</th><th>Item</th><th style="min-width:6.5em">Points</th><th>Basis</th></tr>
${ITEMS.map((it, i) => {
    const v = e.pts[i];
    const ev = e.evidence[it.key];
    return `<tr><td>${it.n}</td><td>${esc(it.label)}${ev?.url ? ` <a class="small" href="${esc(ev.url)}" aria-label="Evidence for: ${esc(it.label)}">evidence</a>` : ""}</td><td>${v === null ? `<span class="muted">${it.n < 3 ? "No report due yet" : "Not checked yet"}</span>` : `${v} / ${it.max}`}${ev?.result === "partial" && ev.note ? `<div class="small muted">${esc(ev.note)}</div>` : ""}</td><td class="small muted">${esc(S.basis(e, it.n))}</td></tr>`;
  }).join("\n")}
<tr><th></th><th>Total</th><th>${e.graded ? `${e.score} / 100` : "Not graded yet"}</th><th class="small muted">Rubric v${RUBRIC_VERSION}</th></tr>
</table>
${e.graded ? "" : e.pts.slice(2).every(v => v !== null) ? `<p class="small muted">We checked ${esc(e.name)}'s website, but it hasn't had enough reports come due to score items 1 and 2. We show no grade until it has.</p>` : `<p class="small muted">Items 3 to 7 need a person to check ${esc(e.name)}'s website. Until all 7 are checked, we show no grade.</p>`}`;
}
const shareHTML = e => `<div class="share" aria-label="Share card preview"><div class="q">Where's Our Audit?</div><div class="fact"><b>${esc(e.name)}, ${e.state}:</b> ${esc(e.headline)}</div><div class="foot">${SITE}${e.url} · sourced to public records</div></div>`;

function letterHTML(e, S) {
  const data = { state: e.letter.generic ? "GEN" : e.state, stateName: S.name, entity: e.name, type: e.type, fy: e.letter.fy, fyeText: e.letter.fye ? fmtDate(e.letter.fye) : "", dueText: e.letter.due ? fmtDate(e.letter.due) : "", missing: e.letter.missing, sourcePage: e.sourcePage };
  return `<form data-letter class="card" onsubmit="return false">
  <p class="small muted">Send it yourself. We never send anything for you. Copy it into an email or print it for:<br><b>${esc(e.contact.office)}</b>${e.contact.detail ? `<br>${esc(e.contact.detail)}` : ""}${e.contact.source ? `<br><span class="small">Contact from the ${esc(e.contact.source)}.</span>` : ""}</p>
  <div class="letter-grid">
    <div><label for="l-name">Your name${e.state === "FL" ? " (optional in Florida)" : ""}</label><input id="l-name" name="name" autocomplete="name"></div>
    <div><label for="l-email">Your email (to receive the records)</label><input id="l-email" name="email" type="email" autocomplete="email"></div>
    <div><label for="l-cap">Contact me before charges over $</label><input id="l-cap" name="cap" type="number" min="0" value="25"></div>
    <div><label><input name="waive" type="checkbox" checked style="width:auto"> Ask for a fee waiver</label></div>
  </div>
  <label for="l-text">Your letter</label>
  <textarea id="l-text" readonly></textarea>
  <div class="actions no-print">
    <button type="button" data-copy>Copy letter</button>
    <button type="button" class="ghost" data-mail>Open in my email app</button>
    <button type="button" class="ghost" data-print>Print</button>
  </div>
  <p class="small muted">${esc(S.ombudsman)} Your name and email stay in your browser; this page does not save or send them.</p>
  <script type="application/json" id="letter-data">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>
</form>`;
}

// ---------- "Who's responsible": elected county boards (names and roles only, from public directories) ----------
const BOARDS = new Map();
if (fs.existsSync(p("data", "reference", "county-commissioners.csv"))) {
  for (const r of csvObjects(readText(p("data", "reference", "county-commissioners.csv")))) {
    const k = `${r.state}|${r.county.toLowerCase().replace(/^st\.? /, "st ")}`;
    if (!BOARDS.has(k)) BOARDS.set(k, []);
    BOARDS.get(k).push(r);
  }
}
const SOURCE_NAME = { ME: "Maine County Commissioners Association directory", FL: "Florida Association of Counties directory" };
// Officials a person confirmed on the government's own website (data/manual/officials-confirmed.csv):
// Florida mayors (one row each) and Maine town boards (one row per member, same page and date).
const CONFIRMED = new Map();
if (fs.existsSync(p("data", "manual", "officials-confirmed.csv"))) {
  for (const r of csvObjects(readText(p("data", "manual", "officials-confirmed.csv")))) if (r.decision === "confirmed" || r.decision === "corrected") CONFIRMED.set(r.entity_id, [...(CONFIRMED.get(r.entity_id) || []), r]);
}
function responsibleHTML(e) {
  const offs = CONFIRMED.get(e.id);
  if (offs) {
    const off = offs[0];
    const who = offs.length === 1 ? `<p style="margin:0">${esc(off.name)}, ${esc(off.role)}</p>`
      : `<p style="margin:0 0 6px">The elected board that oversees ${esc(e.name)}'s finances:</p><ul style="margin:0;padding-left:18px">${offs.map(r => `<li>${esc(r.name)}, ${esc(r.role)}</li>`).join("")}</ul>`;
    return `${who}<p class="muted" style="margin:6px 0 0">Checked on <a href="${esc(off.url)}" rel="noopener">${esc(e.name)}'s own website</a> on ${esc(off.checked_on)}${off.archive_url ? ` (<a href="${esc(off.archive_url)}" rel="noopener">archived copy</a>)` : ""}. ${offs.length > 1 ? "Boards change after elections; if" : "If"} this is out of date, report a correction.</p>`;
  }
  const list = e.type === "county" ? BOARDS.get(`${e.state}|${e.name.replace(/ County$/, "").toLowerCase().replace(/^st\.? /, "st ")}`) : null;
  if (!list) return `<span class="muted">Not listed yet. We list elected county boards, and town boards and mayors once a person has confirmed them on the government's own website.</span>`;
  const people = list.map(r => `<li>${esc(r.name)}, ${esc(r.role)}${r.district ? `, ${/^district|^at.large|^seat/i.test(r.district) ? "" : "District "}${esc(r.district)}` : ""}</li>`).join("");
  return `<p style="margin:0 0 6px">The elected board that oversees ${esc(e.name)}'s finances:</p><ul style="margin:0;padding-left:18px">${people}</ul><p class="muted" style="margin:6px 0 0">As listed in the <a href="${esc(list[0].source)}">${SOURCE_NAME[e.state]}</a> (${esc(list[0].source_date)}). Boards change after elections; if this is out of date, report a correction.</p>`;
}

// ---------- entity pages ----------
for (const e of ALL) {
  const S = STATES[e.state];
  const gradeBox = e.dissolved ? `<div class="grade ng">${e.inactive ? "Inactive" : "Dissolved"}</div>`
    : e.gradable === false ? '<div class="grade ng">Status only</div>'
    : `<div class="grade ${e.graded ? "" : "ng"}">${e.graded ? e.grade : "Not graded yet"}</div>`;
  const d = e.district;
  const where = (["FL", "GA", "NC"].includes(e.state) && e.county && e.type !== "county" ? ` · ${esc(e.county)} County` : "")
    + (d && !e.county && d.counties.length > 1 ? ` · ${esc(d.counties.join(", "))} counties` : "")
    + (d?.dependent ? ` · Part of ${d.parentUrl ? `<a href="${d.parentUrl}">${esc(d.parentLabel)}</a>` : esc(d.parentName)}` : "");
  const body = `
<p class="crumb"><a href="/${S.slug}/">${S.name}</a> › ${esc(e.typeLabel)}${where}</p>
<div class="top">
  ${gradeBox}
  <div>
    <h1 style="margin:0 0 6px">${esc(e.name)}, ${e.state}</h1>
    <span class="pill s-${e.status.cls}">${esc(e.status.label)}</span>
    <p style="margin:10px 0 0">${esc(e.headline)}.</p>
    ${e.type === "village" ? '<p class="small muted">A village corporation is a small local district inside a town, with its own budget.</p>' : ""}
    ${e.type === "school" ? `<p class="small muted">Maine school units send their annual audit to the Maine Department of Education by December 30 (20-A M.R.S. s.6051). The department doesn't publish which audits it has received, so this page shows the federal single audit only, and no grade.</p>` : ""}
    ${e.type === "federal" ? `<p class="small muted">We know about ${esc(e.name)} only from its federal single audits. It has no ${{ ME: "State Auditor", FL: "Florida state filing", GA: "Georgia state filing", NC: "North Carolina state filing" }[e.state]} record we could match, so it isn't graded.</p>` : ""}
    ${e.type === "district" ? '<p class="small muted">A special district is a local government with one job, such as water, fire, roads or a community development district.</p>' : ""}
    <p class="small muted">${e.graded ? `Score ${e.score} / 100 · ` : ""}As of ${esc(S.data.asOf)} · <a href="/how-we-grade/">How we grade</a></p>
  </div>
</div>
<div class="cols">
  <div>
    <h2>What we found</h2>
    ${e.flags.map(flagHTML).join("\n") || '<p class="muted">Nothing due yet.</p>'}
    ${US ? federalHTML(e) : ""}
    <h2>Ask for it</h2>
    ${letterHTML(e, S)}
  </div>
  <div>
    <h2>Report card</h2>
    <div class="card">${checklistHTML(e, S)}</div>
    <h2>Share</h2>
    ${shareHTML(e)}
    <h2>Who's responsible</h2>
    <div class="card small">${responsibleHTML(e)}</div>
    <h2>Who to ask</h2>
    <div class="card small">${esc(e.contact.office)}${e.contact.detail ? `<br>${esc(e.contact.detail)}` : ""}${e.firm ? `<br><span class="muted">Audit firm on record with the State Auditor: ${esc(e.firm)}</span>` : ""}${e.dfsId ? `<br><span class="muted">Florida DFS entity ID: ${esc(e.dfsId)}</span>` : ""}</div>
  </div>
</div>`;
  const image = shareImage(e.url.replace(/^\/|\/$/g, ""), { title: `${e.name}, ${e.state}`, subtitle: e.headline, pill: e.status.label, cls: e.status.cls, path: e.url });
  out(e.url, page({ title: `${e.name}, ${e.state}`, description: `${e.name}, ${S.name}: ${e.headline}. See the record and ask for it in one click.`, body, path: e.url, image, imageAlt: `${e.name}, ${e.state}: ${e.headline}` }));
}

// ---------- maps (static SVG) ----------
function geoSVG(features, { label, fillFor, hrefFor, titleFor }) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  const rings = f => f.geometry.type === "Polygon" ? f.geometry.coordinates : f.geometry.coordinates.flat();
  for (const f of features) for (const r of rings(f)) for (const [x, y] of r) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  const kx = Math.cos(((minY + maxY) / 2) * Math.PI / 180), W = 600, scale = W / ((maxX - minX) * kx), H = Math.round((maxY - minY) * scale);
  const proj = ([x, y]) => [(x - minX) * kx * scale, (maxY - y) * scale];
  // Drop points closer than 1 px to the last kept point: invisible at this size, and it cuts page weight a lot.
  const ringPath = r => {
    const pts = r.map(proj), kept = [pts[0]];
    for (const q of pts.slice(1)) { const l = kept[kept.length - 1]; if (Math.hypot(q[0] - l[0], q[1] - l[1]) >= 1) kept.push(q); }
    return kept.length < 3 ? "" : "M" + kept.map(([a, b]) => `${a.toFixed(1)},${b.toFixed(1)}`).join("L") + "Z";
  };
  const paths = features.map(f => {
    const d = rings(f).map(ringPath).join("");
    const href = hrefFor(f), path = `<path class="f-${fillFor(f)}" d="${d}"><title>${esc(titleFor(f))}</title></path>`;
    return href ? `<a href="${href}">${path}</a>` : path;
  });
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}">${paths.join("")}</svg>`;
}
const CLS = { overdue: "bad", not_accepted: "bad", late: "warn", on_time: "good", not_due: "none" };
function maineMap() {
  const geo = readJSON(p("data", "reference", "me-municipalities.geojson"));
  const byGeoid = new Map(ME.entities.filter(e => e.geoid).map(e => [e.geoid, e]));
  return geoSVG(geo.features, {
    label: "Map of Maine towns colored by audit status",
    fillFor: f => { const e = byGeoid.get(f.properties.GEOID); return e ? CLS[e.worst] : "none"; },
    hrefFor: f => byGeoid.get(f.properties.GEOID)?.url,
    titleFor: f => { const e = byGeoid.get(f.properties.GEOID); return e ? `${e.name}: ${e.headline}` : `${f.properties.NAME}: no town government on the State Auditor's list`; },
  });
}
const countyGroups = data => {
  const groups = new Map();
  for (const e of data.entities.filter(e => e.county && !e.dissolved)) { if (!groups.has(e.county)) groups.set(e.county, []); groups.get(e.county).push(e); }
  return groups;
};
const countySlug = n => n.toLowerCase().replace(/[^a-z0-9]+/g, "-");
function countyMap(groups, { file, state, what }) {
  const geo = readJSON(p("data", "reference", file));
  const key = n => n.replace(/^St\.? /, "St. ").toLowerCase();
  const byName = new Map([...groups].map(([k, v]) => [key(k), v]));
  return geoSVG(geo.features, {
    label: `Map of ${state} counties colored by how many local governments have not filed`,
    // Share, not count: a county with 170 governments shouldn't turn red for 3 misses (1.8%). The minimum of 2
    // keeps one late district from turning a small county red. Decided 2026-11-24.
    fillFor: f => { const g = byName.get(key(f.properties.NAME)) || []; const n = g.filter(e => e.worst === "overdue").length; return n >= 2 && n / g.length >= 0.10 ? "bad" : n >= 1 ? "warn" : g.length ? "good" : "none"; },
    hrefFor: f => byName.has(key(f.properties.NAME)) ? `#county-${countySlug(f.properties.NAME)}` : null,
    titleFor: f => { const g = byName.get(key(f.properties.NAME)) || []; return `${f.properties.NAME} County: ${g.filter(e => e.worst === "overdue").length} of ${g.length} local governments (${what}) with a report not filed`; },
  });
}

// ---------- state pages ----------
const ORDER = { overdue: 0, not_accepted: 0.5, late: 1, on_time: 2, not_due: 3, none: 4 };
const rowHTML = e => `<tr><td><a href="${e.url}">${esc(e.name)}</a></td><td><span class="pill s-${e.status.cls}">${esc(e.status.label)}</span></td><td class="small">${esc(e.headline)}</td><td>${e.dissolved ? `<span class="muted small">${e.inactive ? "Inactive" : "Dissolved"}</span>` : e.gradable === false ? '<span class="muted small">Status only</span>' : e.graded ? e.grade : '<span class="muted small">Not graded yet</span>'}</td></tr>`;
const tableOf = list => `<table><tr><th>Name</th><th>Latest due</th><th>Summary</th><th>Grade</th></tr>${list.sort((a, b) => ORDER[a.worst] - ORDER[b.worst] || a.name.localeCompare(b.name)).map(rowHTML).join("")}</table>`;
const searchBox = `<div class="search sans" data-search="/data/search.json"><label for="q">Find your town</label><input id="q" type="search" placeholder="Start typing a town, county or district" autocomplete="off"><ul class="hidden"></ul></div>`;
const legendHTML = S => `<div class="legend">${S.legend.map(([c, t]) => `<span style="--c:var(--map-${c})">${esc(t)}</span>`).join("")}</div>`;
{
  const E = ME.entities, n = k => E.filter(e => e.worst === k).length;
  const groups = [["county", "Counties"], ["city", "Cities"], ["town", "Towns"], ["plantation", "Plantations"], ["village", "Village corporations"]];
  const body = `
<h1>Maine: who posted their audit?</h1>
<p>Every Maine town, city, plantation and county sends its annual audit to the State Auditor, who posts it online. Maine law sets no deadline after the year ends, so we use <b>our 12-month rule</b>: an audit not posted within 12 months of year end shows as overdue. Counties have had a 12-month legal deadline since July 29, 2026.</p>
<div class="stats">
  <div><b>${E.length}</b> governments</div>
  <div><b style="color:var(--bad)">${n("overdue")}</b> with an audit not posted, over 12 months</div>
  <div><b style="color:var(--warn)">${n("late")}</b> posted at least one recent audit after 12 months</div>
  <div><b style="color:var(--good)">${n("on_time")}</b> all recent audits posted within 12 months</div>
</div>
${searchBox}
<h2>Map</h2>
${legendHTML(STATES.ME)}
<div class="map-wrap">${maineMap()}</div>
<p class="small muted">Colors show each town's worst status across the years the State Auditor shows (fiscal years ${E[0].years[0].fy} to ${E[0].years.at(-1).fy}). Counties and village corporations are in the lists below. Source: Maine State Auditor, copied ${esc(ME.snapshot)}.</p>
${groups.map(([t, label]) => { const l = E.filter(e => e.type === t); return l.length ? `<h2>${label} (${l.length})</h2>${tableOf(l)}` : ""; }).join("\n")}
${schools.length ? `<h2>School units (${schools.length})</h2><p class="small muted">Regional school units, school administrative districts and consolidated school districts, from the Maine Department of Education's list. Their state audits go to the department, which doesn't publish them, so we show federal single audit status only. Town-run school departments are part of their town's audit.</p>${tableOf(schools)}` : ""}
${fedOnly.some(e => e.state === "ME") ? `<h2>Other local bodies with a federal audit (${fedOnly.filter(e => e.state === "ME").length})</h2><p class="small muted">Water and sewer districts, transit districts and similar bodies we know about only from federal single audits. Status only, no grade.</p>${tableOf(fedOnly.filter(e => e.state === "ME"))}` : ""}`;
  out("/me/", page({ title: "Maine", description: `${n("overdue")} Maine governments have an audit not posted more than 12 months after year end. Find yours.`, body, path: "/me/", image: shareImage("me", { title: "Maine: who posted their audit?", subtitle: `${n("overdue")} of ${E.length} Maine governments have an audit not posted more than 12 months after year end.`, cls: "bad", path: "/me/" }) }));
}
{
  const E = FL.entities.filter(e => !e.dissolved), n = k => E.filter(e => e.worst === k).length;
  const groups = countyGroups(FL);
  const districts = E.filter(e => e.type === "district"), other = E.filter(e => e.type === "other");
  const overdueDistricts = districts.filter(e => e.worst === "overdue");
  const body = `
<h1>Florida: who filed on time?</h1>
<p>Florida law gives every county, city and special district <b>9 months</b> after its fiscal year ends to file its annual financial report, and its audit if one is required (s.218.32 and s.218.39, Florida Statutes). The state's Department of Financial Services records when each one arrives. We show fiscal years ${FL.reportYears[0]} to ${FL.reportYears.at(-1)}.</p>
<div class="stats">
  <div><b>${E.length}</b> active local governments</div>
  <div><b style="color:var(--bad)">${n("overdue")}</b> with a report not filed, past the legal deadline</div>
  <div><b style="color:var(--warn)">${n("late")}</b> filed at least one recent report late</div>
  <div><b style="color:var(--good)">${n("on_time")}</b> filed every recent report on time</div>
</div>
${searchBox}
<h2>Map: counties, cities and special districts</h2>
${legendHTML(STATES.FL)}
<div class="map-wrap">${countyMap(groups, { file: "fl-counties.geojson", state: "Florida", what: "county, cities and special districts" })}</div>
<p class="small muted">Each county is colored by the share of its local governments (the county, its cities and its special districts) that have a report not filed: red when it's 10% or more and at least 2 governments, amber when any have not filed. Hover or tap a county for the exact count. Districts that span several counties are not counted on the map. Duval County and Jacksonville are one consolidated government, listed as Jacksonville. Sources: Florida DFS LOGERx public reports, copied ${esc(FL.snapshot)}; district counties from FloridaCommerce's Official List of Special Districts.</p>
<h2>Special districts with a report not filed (${overdueDistricts.length} of ${districts.length})</h2>
${tableOf(overdueDistricts)}
<p class="small"><a href="/fl/districts/">All ${districts.length} special districts</a> · <a href="/fl/other/">Other local entities (${other.length})</a> · <a href="/fl/federal/">Bodies known only from federal audits (${fedOnly.filter(e => e.state === "FL").length})</a></p>
<h2>By county</h2>
${[...groups.keys()].sort().map(c => {
    const g = groups.get(c), gov = g.filter(e => e.type !== "district" && e.type !== "other"), dist = g.filter(e => e.type === "district" || e.type === "other");
    const od = dist.filter(e => e.worst === "overdue").length;
    return `<h3 id="county-${countySlug(c)}">${esc(c)} County</h3>${tableOf(gov)}${dist.length ? `<details><summary class="small">Special districts in ${esc(c)} County (${dist.length}${od ? `, ${od} with a report not filed` : ""})</summary>${tableOf(dist)}</details>` : ""}`;
  }).join("\n")}`;
  out("/fl/", page({ title: "Florida", description: `${n("overdue")} Florida local governments have a report not filed past the legal deadline. Find yours.`, body, path: "/fl/", image: shareImage("fl", { title: "Florida: who filed on time?", subtitle: `${n("overdue")} of ${E.length} Florida local governments have a report not filed past the legal deadline.`, cls: "bad", path: "/fl/" }) }));
  out("/fl/districts/", page({ title: "Florida special districts", path: "/fl/districts/", description: "Every Florida special district and its filing status.", body: `<p class="crumb"><a href="/fl/">Florida</a></p><h1>Florida special districts (${districts.length})</h1>${searchBox}${tableOf(districts)}` }));
  out("/fl/federal/", page({ title: "Florida bodies known from federal audits", path: "/fl/federal/", description: "Florida school districts, housing authorities and similar bodies with federal single audits.", body: `<p class="crumb"><a href="/fl/">Florida</a></p><h1>Bodies known only from federal audits (${fedOnly.filter(e => e.state === "FL").length})</h1><p>School districts, housing authorities, charter schools and similar bodies that filed a federal single audit but have no Florida state filing record we could match. Status only, no grade.</p>${tableOf(fedOnly.filter(e => e.state === "FL"))}` }));
  out("/fl/other/", page({ title: "Other Florida local entities", path: "/fl/other/", description: "Other Florida local entities that file annual financial reports.", body: `<p class="crumb"><a href="/fl/">Florida</a></p><h1>Other local entities (${other.length})</h1><p>Planning organizations, workforce boards and similar bodies that file with the state. We show their filing status but don't grade them.</p>${tableOf(other)}` }));
  const gone = FL.entities.filter(e => e.dissolved);
  out("/fl/dissolved/", page({ title: "Dissolved and inactive Florida entities", path: "/fl/dissolved/", description: "Florida local governments dissolved or declared inactive in the years we show.", body: `<p class="crumb"><a href="/fl/">Florida</a></p><h1>Dissolved or inactive (${gone.length})</h1><p>These pages stay up for the record. No new flags appear after the date a government was dissolved or declared inactive. Dates come from the state finance department or from FloridaCommerce's Official List of Special Districts.</p>${tableOf(gone)}` }));
}

{
  const E = GA.entities.filter(e => !e.dissolved), n = k => E.filter(e => e.worst === k).length;
  const groups = countyGroups(GA), other = E.filter(e => e.type === "other"), fed = fedOnly.filter(e => e.state === "GA");
  const missing = E.filter(e => e.worst === "overdue" || e.worst === "not_accepted");
  const body = `
<h1>Georgia: who filed on time?</h1>
<p>Georgia law gives every county, city and town <b>180 days</b> after its fiscal year ends to send its annual audit report to the state (O.C.G.A. s.36-81-7). The state can grant an extension, and we count a report filed within one as on time. Places with 1,500 people or fewer that spend less than $550,000 a year may choose an audit every two years or a simpler yearly review. The Department of Audits and Accounts records when each report arrives. We show fiscal years ${GA.reportYears[0]} to ${GA.reportYears.at(-1)}.</p>
<div class="stats">
  <div><b>${E.length}</b> local governments</div>
  <div><b style="color:var(--bad)">${n("overdue")}</b> with a report not filed, past the legal deadline</div>
  <div><b style="color:var(--warn)">${n("late")}</b> filed at least one recent report late</div>
  <div><b style="color:var(--good)">${n("on_time")}</b> filed every recent report on time</div>
</div>
${searchBox}
<h2>Map: counties and cities</h2>
${legendHTML(STATES.GA)}
<div class="map-wrap">${countyMap(groups, { file: "ga-counties.geojson", state: "Georgia", what: "county, cities and towns" })}</div>
<p class="small muted">Each county is colored by the share of its local governments (the county, its cities and its towns) that have a report not filed: red when it's 10% or more and at least 2 governments, amber when any have not filed. A city that crosses county lines is listed in its main county. Source: Georgia Department of Audits and Accounts, <a href="${GA.sources.dashboard}">Local Government Compliance Dashboard</a>, copied ${esc(GA.snapshot)}. Special districts, authorities and school systems aren't in that dashboard.</p>
<h2>Report not filed or not accepted (${missing.length})</h2>
${tableOf(missing)}
<h2>By county</h2>
${[...groups.keys()].sort().map(c => `<h3 id="county-${countySlug(c)}">${esc(c)} County</h3>${tableOf(groups.get(c))}`).join("\n")}
<h2>Regional commissions (${other.length})</h2>
<p class="small muted">Planning bodies shared by several counties. We show their filing status but don't grade them.</p>
${tableOf(other)}
<p class="small"><a href="/ga/federal/">Bodies known only from federal audits (${fed.length})</a></p>`;
  out("/ga/", page({ title: "Georgia", description: `${n("overdue")} Georgia local governments have a report not filed past the legal deadline. Find yours.`, body, path: "/ga/", image: shareImage("ga", { title: "Georgia: who filed on time?", subtitle: `${n("overdue")} of ${E.length} Georgia local governments have a report not filed past the legal deadline.`, cls: "bad", path: "/ga/" }) }));
  out("/ga/federal/", page({ title: "Georgia bodies known from federal audits", path: "/ga/federal/", description: "Georgia school districts, housing authorities and similar bodies with federal single audits.", body: `<p class="crumb"><a href="/ga/">Georgia</a></p><h1>Bodies known only from federal audits (${fed.length})</h1><p>School districts, housing authorities, charter schools and similar bodies that filed a federal single audit but aren't in the state's local government dashboard. Status only, no grade.</p>${tableOf(fed)}` }));
}

{
  const E = NC.entities.filter(e => !e.dissolved), n = k => E.filter(e => e.worst === k).length;
  const groups = countyGroups({ entities: E }), fed = fedOnly.filter(e => e.state === "NC"), gone = NC.entities.filter(e => e.dissolved);
  const missing = E.filter(e => e.worst === "overdue");
  const next = Math.max(...NC.reportYears), nextIn = E.filter(e => e.years.some(y => +y.fy === next && y.filed)).length;
  const body = `
<h1>North Carolina: who filed on time?</h1>
<p>North Carolina law requires every county, city and town to have an audit each year and send it to the state's Local Government Commission (G.S. 159-34). The commission sets the due date: <b>6 months</b> after the June 30 year end, or 4 months for fiscal years through 2024. It publishes each audit with the date it was submitted. We show fiscal years ${NC.reportYears[0]} to ${NC.reportYears.at(-1)}.</p>
<div class="stats">
  <div><b>${E.length}</b> counties, cities and towns</div>
  <div><b style="color:var(--bad)">${n("overdue")}</b> with an audit not on the state's list, past due</div>
  <div><b style="color:var(--warn)">${n("late")}</b> filed at least one recent audit late</div>
  <div><b style="color:var(--good)">${n("on_time") + n("unclear")}</b> with no recent audit counted late or missing</div>
</div>
${searchBox}
<h2>Map: counties and cities</h2>
${legendHTML(STATES.NC)}
<div class="map-wrap">${countyMap(groups, { file: "nc-counties.geojson", state: "North Carolina", what: "county, cities and towns" })}</div>
<p class="small muted">Each county is colored by the share of its local governments (the county, its cities and its towns) with an audit not on the state's list: red when it's 10% or more and at least 2 governments, amber when any are missing. A town that crosses county lines is listed in the county the state gives. Sources: North Carolina Department of State Treasurer, audits submitted for <a href="${NC.sources.listOld}">fiscal years 2022 to 2025</a> and <a href="${NC.sources.listNew}">2026 on</a>, copied ${esc(NC.snapshot)}. Water and sewer districts, authorities and school systems aren't covered here.</p>
<p>Fiscal year ${next} audits aren't late yet: ${nextIn} of ${E.length} are already in. They're due December 31, ${next}. Governments that need a single audit have until January 31, ${next + 1}, and counties until February 28, ${next + 1}.</p>
<h2>Not on the state's list (${missing.length})</h2>
${tableOf(missing)}
<h2>By county</h2>
${[...groups.keys()].sort().map(c => `<h3 id="county-${countySlug(c)}">${esc(c)} County</h3>${tableOf(groups.get(c))}`).join("\n")}
${gone.length ? `<h2>Dissolved (${gone.length})</h2>${tableOf(gone)}` : ""}
<p class="small"><a href="/nc/federal/">Bodies known only from federal audits (${fed.length})</a></p>`;
  out("/nc/", page({ title: "North Carolina", description: `${n("overdue")} North Carolina local governments have an audit that isn't on the state's list and is past due. Find yours.`, body, path: "/nc/", image: shareImage("nc", { title: "North Carolina: who filed on time?", subtitle: `${n("overdue")} of ${E.length} North Carolina local governments have an audit that isn't on the state's list and is past due.`, cls: "bad", path: "/nc/" }) }));
  out("/nc/federal/", page({ title: "North Carolina bodies known from federal audits", path: "/nc/federal/", description: "North Carolina school districts, housing authorities and similar bodies with federal single audits.", body: `<p class="crumb"><a href="/nc/">North Carolina</a></p><h1>Bodies known only from federal audits (${fed.length})</h1><p>School districts, housing authorities, charter schools and similar bodies that filed a federal single audit but aren't among the counties, cities and towns we cover. Status only, no grade.</p>${tableOf(fed)}` }));
}

// ---------- other states (federal single audit status; one page per state, data loaded in the browser) ----------
if (US) {
  const byState = new Map();
  for (const e of US.entities) { if (!byState.has(e.state)) byState.set(e.state, []); byState.get(e.state).push(e); }
  const rows = [];
  for (const [st, list] of [...byState].sort()) {
    const name = US.stateNames[st];
    const compact = list.map(e => ({ i: e.id, n: e.name, t: e.typeLabel, c: e.county, p: e.pop, w: e.web, s: e.status.key, h: e.headline, wo: e.worst,
      f: e.flags.map(f => ({ c: f.cls, l: f.label, x: f.sentence, u: f.source })),
      y: e.years.map(y => [y.fy, y.fyEnd, y.due, y.accepted, y.status, y.daysLate, y.report, y.spent]) }));
    const rule = list.flatMap(e => e.flags).find(f => f.rule)?.rule || "";
    writeFile(p("dist", "data", "us", `${st.toLowerCase()}.json`), JSON.stringify({ st, name, asOf: US.asOf, rule, e: compact }));
    const gov = list.filter(e => e.typeLabel !== "Other local entity");
    const withFac = gov.filter(e => e.years.length).length, lateLatest = list.filter(e => e.status.key === "late").length;
    rows.push(`<tr><td><a href="/us/${st.toLowerCase()}/">${esc(name)}</a></td><td>${gov.length.toLocaleString("en-US")}</td><td>${withFac.toLocaleString("en-US")}</td><td>${(list.length - gov.length).toLocaleString("en-US")}</td><td>${lateLatest.toLocaleString("en-US")}</td></tr>`);
    out(`/us/${st.toLowerCase()}/`, page({ title: `${name}: federal audits`, path: `/us/${st.toLowerCase()}/`, image: shareImage(`us-${st.toLowerCase()}`, { title: `${name}: federal audits`, subtitle: `Did your county, city or town file its federal single audit on time? ${withFac.toLocaleString("en-US")} of ${gov.length.toLocaleString("en-US")} have one on file.`, cls: "none", path: `/us/${st.toLowerCase()}/` }), description: `Federal single audit status for every county, city and town in ${name}.`,
      body: `<p class="crumb"><a href="/us/">Other states</a></p>
<h1>${esc(name)}: federal audits</h1>
<p>For ${esc(name)} we show one thing so far: whether each local government filed the <b>federal single audit</b> required when it spends $1 million or more in federal money in a year ($750,000 for years that began before October 1, 2024), and whether it was on time. The federal deadline is 9 months after the fiscal year ends (2 CFR 200.512). Governments are not graded yet in ${esc(name)}.</p>
<p class="small muted">"No federal audit on file" is normal for a government that spent less than the threshold. It only matters if it spent more. Source: Federal Audit Clearinghouse (fac.gov), copied ${esc(US.snapshot)}. Lateness is judged from fiscal year ${US.firstJudgedYear}.</p>
<div data-us="/data/us/${st.toLowerCase()}.json" data-mailto="${esc(MAILTO)}" class="sans">
  <label for="usq">Find your town, city, county or township</label>
  <input id="usq" type="search" placeholder="Start typing a name" autocomplete="off">
  <div data-us-detail class="hidden"></div>
  <p class="small muted" data-us-count></p>
  <table><thead><tr><th>Name</th><th>Type</th><th>Federal audit</th><th>Summary</th></tr></thead><tbody data-us-list><tr><td colspan="4" class="muted">Loading...</td></tr></tbody></table>
</div>
<noscript><p>This page needs JavaScript to show the list. The data file is at <a href="/data/us/${st.toLowerCase()}.json">/data/us/${st.toLowerCase()}.json</a>.</p></noscript>` }));
  }
  out("/us/", page({ title: "Other states", path: "/us/", description: "Federal single audit status for local governments in every state.",
    body: `<h1>Other states</h1>
<p>Maine, Florida, Georgia and North Carolina have full pages, with state filing records and the report card. For every other state we show federal single audit status from the Federal Audit Clearinghouse, for every county, city, town and township in the Census list, plus other local bodies that filed one (school districts, authorities and similar).</p>
<p><a href="/me/">Maine</a> · <a href="/fl/">Florida</a> · <a href="/ga/">Georgia</a> · <a href="/nc/">North Carolina</a></p>
<table><tr><th>State</th><th>Governments</th><th>With a federal audit on file</th><th>Other local filers</th><th>Latest filed late</th></tr>${rows.join("")}</table>` }));
}

// ---------- home ----------
{
  const nME = ME.entities.filter(e => e.worst === "overdue").length;
  const nFL = FL.entities.filter(e => e.worst === "overdue" && !e.dissolved).length;
  const nNC = NC.entities.filter(e => e.worst === "overdue" && !e.dissolved).length;
  const nGA = GA.entities.filter(e => e.worst === "overdue").length;
  const body = `
<h1 style="font-size:42px;margin-bottom:6px">Where's our audit?</h1>
<p style="font-size:20px">See if your town filed its audit. If it didn't, ask for it in one click.</p>
${searchBox}
<div class="stats">
  <div><a href="/me/"><b>Maine</b></a> ${ME.entities.length} governments · <b style="display:inline;font-size:inherit;color:var(--bad)">${nME}</b> with an audit not posted</div>
  <div><a href="/fl/"><b>Florida</b></a> ${FL.entities.filter(e => !e.dissolved).length} local governments · <b style="display:inline;font-size:inherit;color:var(--bad)">${nFL}</b> with a report not filed</div>
  <div><a href="/ga/"><b>Georgia</b></a> ${GA.entities.filter(e => !e.dissolved).length} local governments · <b style="display:inline;font-size:inherit;color:var(--bad)">${nGA}</b> with a report not filed</div>
  <div><a href="/nc/"><b>North Carolina</b></a> ${NC.entities.filter(e => !e.dissolved).length} local governments · <b style="display:inline;font-size:inherit;color:var(--bad)">${nNC}</b> with an audit not on the state's list</div>
  <div><a href="/us/"><b>Other states</b></a> federal single audit status for ${US ? US.entities.length.toLocaleString("en-US") : "every"} local governments and filers</div>
</div>
<h2>How it works</h2>
<ol>
<li>We copy public records: the Maine State Auditor's list of posted audits, Florida's and Georgia's state records of filed annual reports, and North Carolina's list of submitted audits.</li>
<li>We show, for every government, which audits are on time, late, or missing.</li>
<li>If one is missing, we write the public records request for you. You send it.</li>
</ol>
<p>Every fact links to its source and to our dated copy. Officials can reply on their page, and we fix mistakes within 5 business days. <a href="/how-we-grade/">How we grade</a>.</p>`;
  out("/", page({ title: "Where's Our Audit?", description: "See if your town filed its audit. If it didn't, ask for it in one click.", body, path: "/", image: shareImage("home", { title: "See if your town filed its audit.", subtitle: "If it didn't, ask for it in one click. Maine, Florida, Georgia, North Carolina, and federal audits in every state.", cls: "none", path: "/" }) }));
}

// ---------- methodology ----------
out("/how-we-grade/", page({
  title: "How we grade", path: "/how-we-grade/", description: "What we check, where the data comes from, and what each status means.",
  body: `
<h1>How we grade</h1>
<h2>1. What we check</h2>
<p>Whether each local government's annual audit or financial report is public and on time, and how much of its money information it puts online. One checklist applies to every government, customer of anyone or not. Rubric version ${RUBRIC_VERSION}.</p>
<table><tr><th>#</th><th>Item</th><th style="min-width:6.5em">Points</th></tr>
${ITEMS.map(it => `<tr><td>${it.n}</td><td>${esc(it.label)}</td><td>${it.max}</td></tr>`).join("")}
</table>
<p>Item 1: on time 40, late 20, overdue or not filed 0. Item 2: 20 times the share of the 3 years before the latest that were on time; late and missing years both count 0. When the source shows fewer than 3 earlier years, we use the years it shows. A is 90 or more, B 80, C 70, D 60, F below 60. Each item is labelled "required by law here" or "best practice here" for that government's state and type.</p>
<p>A person checks items 3 to 7 on each government's live website and saves a dated archive copy. Until all 7 items are checked, the page shows "Not graded yet" and only the filing status. Entities that aren't counties, cities, towns or districts (such as planning organizations) get a status but no grade.</p>
<ul>
<li>Item 3: the government's own site. Placeholder pages don't count, and a Facebook page counts only for item 6.</li>
<li>Item 4: the adopted budget for the year in progress. Town meeting results or minutes count when they show the amounts voted; a warrant, which only proposes, does not.</li>
<li>Item 5: the latest audit that is due, or a newer one, on the government's own site or linked from it. People should be able to read every year's audit, so if one of the last 3 due years is missing from the site, item 5 earns 5 of its 10 points and the page names the missing year.</li>
<li>Item 6: agendas or minutes dated within the 12 months before the check.</li>
<li>Item 7: the site says who handles public records requests (in Maine, freedom of access requests): an officer, an email address or a form. A contact page that only names the clerk is not enough.</li>
</ul>
<h2>2. Our sources</h2>
<ul>
<li>Maine State Auditor, municipal audit reports: <a href="${ME.sources.municipal}">${ME.sources.municipal}</a>, and county audit reports: <a href="${ME.sources.county}">${ME.sources.county}</a>. Last copied ${esc(ME.snapshot)}.</li>
<li>Florida Department of Financial Services, LOGERx public Compliant and Non-Compliant reports, fiscal years ${FL.reportYears[0]} to ${FL.reportYears.at(-1)}: <a href="${FL.sources.logerx}">${FL.sources.logerx}</a>. Last copied ${esc(FL.snapshot)}.</li>
<li>Florida Auditor General, yearly report on local governments' late and missing audits (Report No. 2026-049, status as of October 10, 2025): <a href="https://flauditor.gov/pages/pdf_files/2026-049.pdf">https://flauditor.gov/pages/pdf_files/2026-049.pdf</a>. Shown as a dated second source. Where it disagrees with the state finance department, both dates are shown.</li>
<li>Georgia Department of Audits and Accounts, Local Government Compliance Dashboard, fiscal years ${GA.reportYears[0]} to ${GA.reportYears.at(-1)}: <a href="${GA.sources.dashboard}">${GA.sources.dashboard}</a>. Last copied ${esc(GA.snapshot)}.</li>
<li>North Carolina Department of State Treasurer, audits submitted to the Local Government Commission, fiscal years 2022 to 2025: <a href="${NC.sources.listOld}">${NC.sources.listOld}</a>, and 2026 on: <a href="${NC.sources.listNew}">${NC.sources.listNew}</a>. Last copied ${esc(NC.snapshot)}.</li>
<li>Names, IDs and map shapes: US Census Bureau (2024 Gazetteer, 2020 place-by-county file, TIGER/Line and cartographic boundary files). Maine clerk contacts: Maine Secretary of State clerk list.</li>
</ul>
<p>We copy these sources weekly and keep every dated copy, so each fact can be checked against what the source showed that day.</p>
<h2>3. What each status means</h2>
<h3>Maine</h3>
<ul><li><b>Posted</b>: on the State Auditor's site within 12 months of year end.</li>
<li><b>Posted after 12 months</b>: on the site, but later than 12 months.</li>
<li><b>Not posted yet, over 12 months</b>: not on the site, and more than 12 months have passed.</li>
<li><b>Not due yet</b>: less than 12 months since year end.</li></ul>
<p>The 12-month line is <b>our rule</b>, because Maine law (30-A M.R.S. s.5823) sets no deadline after year end. For counties, 30-A M.R.S. s.951 sets a 12-month deadline for audits due from July 29, 2026.</p>
<h3>Florida</h3>
<ul><li><b>Filed on time</b>: the state received the annual financial report (and the audit, when one is required) within 9 months of year end.</li>
<li><b>Filed late</b>: received after the 9-month deadline. We count the days from the later of the two receipt dates.</li>
<li><b>Not filed, past the legal deadline</b>: the state has no annual financial report and the deadline has passed.</li></ul>
<p>The 9-month deadline is Florida law (s.218.39 and s.218.32, Florida Statutes). A fiscal year labelled 2024 by the state is the one ending in the state's 2023-24 year (for example September 30, 2024, or December 31, 2023).</p>
<h3>Georgia</h3>
<ul><li><b>Filed on time</b>: the state received the annual audit report within 180 days of year end, or by the later date if it granted an extension.</li>
<li><b>Filed late</b>: received after that date. We show the state's own count of days.</li>
<li><b>Not filed, past the legal deadline</b>: the state lists the report as delinquent.</li>
<li><b>Filed, not accepted by the state</b>: a report was sent, but the state says it does not meet its requirements. It earns no points until the state accepts a report.</li>
<li><b>Ineligible for state grants</b>: the state's own label for a government that has not met its reporting requirements. It does not change the grade.</li></ul>
<p>The deadline is Georgia law (O.C.G.A. s.36-81-7). We show the state's own status and dates and do not recalculate them. When a government changed its fiscal year and owed two reports for one year, we show the more serious status of the two.</p>
<h3>North Carolina</h3>
<ul><li><b>Filed on time</b>: the state's list shows the audit was submitted by the due date, or by a later date the state gave.</li>
<li><b>Filed late</b>: submitted after that date. We count the days.</li>
<li><b>Not on the state's list, past due</b>: the state's list has no audit for that year, and more than ${NC.listingDays} days have passed since the due date. The wait is <b>our rule</b>, because the state lists an audit only after staff review it, which it says can take several weeks.</li>
<li><b>Filed, first date not shown</b>: the list shows only a corrected version, dated after the deadline. We don't count it as late.</li></ul>
<p>State law requires an audit every year (G.S. 159-34) but names no due date. The Local Government Commission sets it: 4 months after the June 30 year end for fiscal years through 2024, and 6 months <a href="https://www.nctreasurer.gov/blog/2024/12/20/fy2025-audit-due-dates">from fiscal year 2025</a>. Federal audit rules came out late in 2025 and 2026, so the state gave some governments more time: until <a href="${NC_DUE_NOTICES[2025].source}">February 12, 2026</a> for fiscal year 2025, and until <a href="${NC_DUE_NOTICES[2026].source}">January 31, 2027, or February 28, 2027, for counties</a>, for fiscal year 2026. Some of those dates cover only governments that need a single audit. The list doesn't say which do, so we give the later date to everyone. The list shows dates in UTC; we use the North Carolina date, so an audit sent on the evening it was due counts as on time.</p>
<p>After Hurricane Helene in September 2024 the state offered affected governments flexibility but set no new dates, so we use the normal due date and say so on those pages. Spencer Mountain isn't shown: state law has suspended its charter and it owes no audits.</p>
<h2>4. What we can't know</h2>
<p>In Maine, "not posted" is not the same as "not filed": a town may have sent its audit and the State Auditor's office may not have posted it yet. In Florida, the state's records show when reports arrived; they don't show extensions or the reasons for a delay. Georgia's records do show extensions, but not why a report is late. If a government posts an audit on its own website, we count it from the date of its earliest archived copy.</p>
<h2>5. Corrections</h2>
<p>If something is wrong, use the "Report a correction" link on any flag. Evidence-backed corrections get an "Under review" badge right away and are fixed or answered within 5 business days. Every change is listed on the <a href="/corrections/">corrections log</a>. Officials writing from a government email can add a reply of up to 300 words, shown word for word.</p>
<h2>6. Who built this, and how it's funded</h2>
<p>${esc(DISCLOSURE)} The site is free, has no ads, and is paid for by its builder. Its code and data are public.</p>`,
}));

// ---------- trust pages ----------
out("/corrections/", page({ title: "Corrections log", path: "/corrections/", description: "Every change we make to a flag, with its date.",
  body: `<h1>Corrections log</h1><p>Every change to a flag or grade is listed here with its date and reason.</p><p class="muted">No corrections yet.</p>` }));
const unmatched = [...ME.unmatched, ...FL.unmatched, ...GA.unmatched, ...NC.unmatched, ...(US ? US.unmatched : [])];
out("/unmatched/", page({ title: "Records we couldn't match", path: "/unmatched/", description: "Source records we could not tie to exactly one government.",
  body: `<h1>Records we couldn't match</h1><p>We only attach a record to a government when the names or IDs match exactly, or a person has confirmed the match. These records didn't, so we show them here instead of guessing.</p>
<table><tr><th>State</th><th>Source</th><th>Name in the source</th><th>Why</th></tr>${unmatched.map(u => `<tr><td>${u.state}</td><td>${esc(u.source)}</td><td>${esc(u.sourceName)}</td><td>${esc(u.reason)}</td></tr>`).join("") || '<tr><td colspan="4" class="muted">None.</td></tr>'}</table>` }));
{
  const logFile = p("data", "derived", "status-log.csv");
  const rows = fs.existsSync(logFile) ? readText(logFile).trim().split("\n").slice(1).map(l => l.split(",")).filter(r => r[3] === "overdue" && ["on_time", "late"].includes(r[4])) : [];
  const byId = new Map(ALL.map(e => [e.id, e]));
  out("/audits-that-showed-up/", page({ title: "Audits that showed up", path: "/audits-that-showed-up/", description: "Audits and reports that appeared after we flagged them as missing.",
    body: `<h1>Audits that showed up</h1><p>Each week we check the sources again. When an audit or report we showed as missing appears, it is listed here.</p>
<p><b>${rows.length}</b> so far.</p>
${rows.length ? `<table><tr><th>Date seen</th><th>Government</th><th>Fiscal year</th></tr>${rows.map(r => { const e = byId.get(r[1]); return `<tr><td>${r[0]}</td><td>${e ? `<a href="${e.url}">${esc(e.name)}, ${e.state}</a>` : esc(r[1])}</td><td>${r[2]}</td></tr>`; }).join("")}</table>` : '<p class="muted">None yet. This list starts with our first weekly update.</p>'}` }));
}
out("/sent/", page({ title: "Thank you", path: "/sent/", description: "Thank you for asking for your town's records.",
  body: `<h1>Thank you for asking.</h1><p>Keep a dated copy of your request. ${esc(STATES.ME.sentNote)} ${esc(STATES.FL.sentNote)} ${esc(STATES.GA.sentNote)} ${esc(STATES.NC.sentNote)}</p><p><a href="/">Back to the start</a></p>` }));

// ---------- data, assets, dated source copies ----------
writeFile(p("dist", "data", "search.json"), JSON.stringify(ALL.map(e => ({ n: e.name, s: e.state, t: e.typeLabel + (e.county && e.type !== "county" ? `, ${e.county} County` : ""), u: e.url }))));
writeFile(p("dist", "assets", "site.css"), readText(p("src", "site.css")));
writeFile(p("dist", "assets", "app.js"), readText(p("src", "app.js")));
for (const [st, dirName] of [["maine", "maine"], ["florida", "florida"], ["georgia", "georgia"], ["north-carolina", "north-carolina"]]) {
  const base = p("data", "raw", dirName);
  if (!fs.existsSync(base)) continue;
  for (const day of fs.readdirSync(base).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d))) {
    const files = fs.readdirSync(p("data", "raw", dirName, day)).filter(f => /\.(x?html|txt|csv)$/.test(f));
    fs.mkdirSync(p("dist", "sources", st, day), { recursive: true });
    for (const f of files) fs.copyFileSync(p("data", "raw", dirName, day, f), p("dist", "sources", st, day, f));
    if (st === "georgia") out(`/sources/georgia/${day}/`, page({ title: `Georgia source copy, ${day}`, path: `/sources/georgia/${day}/`, description: "Dated copy of the Georgia Local Government Compliance Dashboard data.", body: `<h1>Georgia source copy, ${day}</h1><p>The data shown in the Georgia Department of Audits and Accounts' Local Government Compliance Dashboard, as we copied it on ${day}, saved as a table. The live dashboard is at <a href="${GA.sources.dashboard}">${GA.sources.dashboard}</a>.</p><ul>${files.map(f => `<li><a href="/sources/georgia/${day}/${f}">${f}</a></li>`).join("")}</ul>` }));
    if (st === "north-carolina") out(`/sources/north-carolina/${day}/`, page({ title: `North Carolina source copy, ${day}`, path: `/sources/north-carolina/${day}/`, description: "Dated copy of North Carolina's lists of submitted audits.", body: `<h1>North Carolina source copy, ${day}</h1><p>The two lists of audits submitted to the Local Government Commission, as we copied them on ${day}, saved as one table. The live lists cover <a href="${NC.sources.listOld}">fiscal years 2022 to 2025</a> and <a href="${NC.sources.listNew}">2026 on</a>.</p><ul>${files.map(f => `<li><a href="/sources/north-carolina/${day}/${f}">${f}</a></li>`).join("")}</ul>` }));
    if (st === "florida") out(`/sources/florida/${day}/`, page({ title: `Florida source copies, ${day}`, path: `/sources/florida/${day}/`, description: "Dated copies of the Florida DFS LOGERx public reports.", body: `<h1>Florida source copies, ${day}</h1><p>Exact copies of the Florida Department of Financial Services LOGERx public reports as we downloaded them on ${day}. The live versions are at <a href="${FL.sources.logerx}">${FL.sources.logerx}</a>.</p><ul>${files.map(f => `<li><a href="/sources/florida/${day}/${f}">${f}</a></li>`).join("")}</ul>` }));
  }
}
writeFile(p("dist", "404.html"), page({ title: "Not found", path: "/404", description: "Page not found.", body: `<h1>We couldn't find that page.</h1><p><a href="/">Find your town</a></p>` }));
// Georgia and North Carolina moved from the "other states" pages to their own sections.
writeFile(p("dist", "_redirects"), "/us/ga/ /ga/ 301\n/us/nc/ /nc/ 301\n");
writeFile(p("dist", "robots.txt"), `User-agent: *\nAllow: /\nDisallow: /sent/\nSitemap: https://${SITE}/sitemap.xml\n`);
writeFile(p("dist", "sitemap.xml"), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${SITEMAP.map(u => `<url><loc>https://${SITE}${esc(u)}</loc><lastmod>${BUILT}</lastmod></url>`).join("\n")}\n</urlset>\n`);
shareImage("default", { title: "Where's our audit?", subtitle: "See if your town filed its audit. If it didn't, ask for it in one click.", cls: "none" });
writeFile(p("dist", "favicon.svg"), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#1b1d21"/><text x="16" y="23" font-family="Georgia,serif" font-size="20" font-weight="700" fill="#fbfaf7" text-anchor="middle">?</text></svg>`);

await drawShareImages();
let count = 0;
const walk = d => { for (const f of fs.readdirSync(d, { withFileTypes: true })) f.isDirectory() ? walk(`${d}/${f.name}`) : count++; };
walk(DIST);
console.log(`built ${count} files into dist/ (${ME.entities.length} Maine + ${FL.entities.length} Florida + ${GA.entities.length} Georgia + ${NC.entities.length} North Carolina entity pages, ${imageCount} share images), ${BUILT}`);
