// Fetch the Georgia Department of Audits and Accounts (DOAA) Local Government Compliance Dashboard
// and save it as a dated snapshot. The dashboard is a public Power BI page; we ask for the same fields it
// displays (government, reporting year, year end, due date, extension, received date, status) and nothing else.
// Usage: node scripts/fetch-georgia.mjs
import { p, writeFile, iso, toCSV } from "./lib/util.mjs";

export const PAGE = "https://www.audits2.ga.gov/local-government-compliance/";
const stop = msg => { console.error(`SAFETY STOP: ${msg}`); process.exit(1); };

// The dashboard's address can change, so read it from DOAA's own page each time.
const pageHtml = await (await fetch(PAGE)).text();
const embed = /<iframe[^>]+src="(https:\/\/app\.powerbigov\.us\/view\?r=([^"&]+))"/.exec(pageHtml);
if (!embed) stop(`no dashboard found on ${PAGE}; the page may have changed.`);
const key = JSON.parse(Buffer.from(embed[2], "base64").toString()).k;
const viewer = await (await fetch(embed[1])).text();
const cluster = /resolvedClusterUri\s*=\s*'([^']+)'/.exec(viewer)?.[1];
if (!cluster) stop("the dashboard page no longer names its data address.");
const api = cluster.replace("-redirect", "-api").replace(/\/$/, "");
const headers = { "X-PowerBI-ResourceKey": key, Accept: "application/json", "Content-Type": "application/json" };

const metaRes = await fetch(`${api}/public/reports/${key}/modelsAndExploration?preferReadOnlySession=true`, { headers });
if (!metaRes.ok) stop(`dashboard description returned ${metaRes.status}`);
const meta = await metaRes.json();
const model = meta.models[0];

const LOG = "cr606_nplg_main_log_unpivoted", CAT = "00 Status Category Map", GRP = "00 Entity Group Map";
const FIELDS = [
  ["government", LOG, "GOVERNMENT ENTITY"], ["entity_type", LOG, "ENTITY TYPE"], ["reporting_year", LOG, "REPORTING YEAR"],
  ["fiscal_year_end", LOG, "FULL FYE"], ["statutory_due", LOG, "STATUTORY DUE DATE ROUND"], ["extension_date", LOG, "EXTENSION DATE"],
  ["received", LOG, "DATE REPORT RECEIVED"], ["days_past_due", LOG, "xCol DaysPastDue"], ["status", CAT, "Category"],
  ["eligibility", LOG, "xCol Current Eligibility"],
];

async function query(fields) {
  const alias = new Map([...new Set(fields.map(f => f[1]))].map((t, i) => [t, `t${i}`]));
  const body = {
    version: "1.0.0", cancelQueries: [], modelId: model.id,
    queries: [{
      Query: { Commands: [{ SemanticQueryDataShapeCommand: {
        Query: { Version: 2, From: [...alias].map(([Entity, Name]) => ({ Name, Entity, Type: 0 })),
          Select: fields.map(([name, t, c]) => ({ Column: { Expression: { SourceRef: { Source: alias.get(t) } }, Property: c }, Name: name })) },
        Binding: { Primary: { Groupings: [{ Projections: fields.map((_, i) => i) }] }, DataReduction: { DataVolume: 6, Primary: { Window: { Count: 30000 } } }, Version: 1 },
      } }] },
      QueryId: "", ApplicationContext: { DatasetId: model.dbName, Sources: [{ ReportId: meta.exploration.report?.objectId }] },
    }],
  };
  const res = await fetch(`${api}/public/reports/querydata?synchronous=true`, { method: "POST", headers, body: JSON.stringify(body) });
  if (!res.ok) stop(`dashboard data returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = (await res.json()).results[0].result.data;
  const ds = data.dsr.DS?.[0];
  if (!ds) stop(`dashboard data came back empty: ${JSON.stringify(data.dsr).slice(0, 300)}`);
  if (ds.RT) stop("the dashboard returned only part of its rows.");
  // Power BI sends rows compressed: R marks cells repeated from the row above, Ø marks blanks, and text is
  // an index into a dictionary.
  const out = []; let schema = null, prev = [];
  for (const row of ds.PH[0].DM0) {
    if (row.S) schema = row.S;
    const vals = []; let c = 0;
    for (let i = 0; i < schema.length; i++) {
      if (((row.R || 0) >> i) & 1) vals.push(prev[i]);
      else if (((row["Ø"] || 0) >> i) & 1) vals.push(null);
      else { const v = row.C[c++]; vals.push(schema[i].DN && typeof v === "number" ? ds.ValueDicts[schema[i].DN][v] : v); }
    }
    prev = vals;
    out.push(vals);
  }
  // Columns come back named G0, G1...; map them to our names through the descriptor.
  const order = fields.map(([name]) => schema.findIndex(s => s.N === data.descriptor.Select.find(d => d.Name === name).Value));
  return out.map(r => order.map(i => r[i]));
}

const isDate = new Set(["fiscal_year_end", "statutory_due", "extension_date", "received"]);
const clean = rows => rows.map(r => r.map((v, i) => v === null || v === undefined ? "" : isDate.has(FIELDS[i][0]) && typeof v === "number" ? new Date(v).toISOString().slice(0, 10) : v));
const rows = clean(await query(FIELDS)).sort((a, b) => String(a[0]).localeCompare(String(b[0])) || a[2] - b[2]);
if (rows.length < 4000) stop(`only ${rows.length} rows; expected about 7 years for roughly 700 governments.`);

const day = iso(new Date());
const file = p("data", "raw", "georgia", day, "compliance.csv");
writeFile(file, toCSV([FIELDS.map(f => f[0]), ...rows]));
const refreshed = new Date(+/\d+/.exec(model.lastRefreshTime || "0")[0]).toISOString();
writeFile(p("data", "raw", "georgia", day, "SOURCES.txt"), `compliance.csv\t${PAGE}\tfetched ${new Date().toISOString()}\tdashboard data refreshed ${refreshed}\n`);
console.log(`saved ${file} (${rows.length} rows, dashboard refreshed ${refreshed})`);
