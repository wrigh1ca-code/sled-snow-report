// Backtest: rebuild what the site would have forecast last season from saved
// model runs (Open-Meteo Previous Runs API) and pair it with what each zone's
// SNOTEL station measured, for setting the snowFactor values in zones.json.
// Run with Node 20+:  GROUP=0/1 node scripts/backtest.mjs   (writes out/<zone>.json)
// The full run is slow; split it across machines with GROUP=k/n (e.g. 0/5 ... 4/5).

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const AWDB = "https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1";
const MODELS = ["ecmwf_ifs025", "gfs_seamless", "gem_seamless"]; // ECMWF AI has no saved runs this far back
const LEADS = [0, 1, 2, 3, 4, 5, 6];
const FIRST_DAY = "2025-12-01"; // first forecast day (Pacific time, like SNOTEL)
const LAST_DAY = "2026-04-06";  // 7-day windows issued through Mar 31
const PST_MS = 8 * 3600000;
const DAY_MS = 86400000;
const M_PER_FT = 0.3048;
const UA = { "User-Agent": "sled-snow-report/1.0 (backtest)" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJSON(url, tries = 6) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { headers: UA });
      if (!r.ok) {
        const body = (await r.text().catch(() => "")).slice(0, 300);
        const e = new Error(`HTTP ${r.status} from ${new URL(url).host}: ${body}`);
        e.status = r.status;
        throw e;
      }
      return await r.json();
    } catch (e) {
      if (i >= tries) throw e;
      const wait = e.status === 429 ? 30000 : 5000 * i;
      console.error(`  retry ${i} in ${wait / 1000}s: ${e.message}`);
      await sleep(wait);
    }
  }
}

// Same snow math as the site (scripts/update.mjs).
function snowRatio(t) {
  if (t >= 0) return 10;
  if (t >= -4) return 10 + (-t / 4) * 3;
  if (t >= -10) return 13 + ((-t - 4) / 6) * 4;
  return 17;
}
const snowShare = (t) => (t <= 0.5 ? 1 : t >= 2.5 ? 0 : (2.5 - t) / 2);

const dayKey = (ms) => new Date(Math.floor((ms - PST_MS) / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
const addDays = (iso, n) => new Date(Date.parse(iso + "T00:00:00Z") + n * DAY_MS).toISOString().slice(0, 10);
const days = [];
for (let d = FIRST_DAY; d <= LAST_DAY; d = addDays(d, 1)) days.push(d);
const dayIdx = Object.fromEntries(days.map((d, i) => [d, i]));

// Month-sized chunks (in UTC dates) covering the Pacific-time days.
function chunks() {
  const out = [];
  let s = FIRST_DAY;
  const end = addDays(LAST_DAY, 1);
  while (s <= end) {
    const e = addDays(s, 30) < end ? addDays(s, 30) : end;
    out.push([s, e]);
    s = addDays(e, 1);
  }
  return out;
}

const suf = (lead) => (lead === 0 ? "" : `_previous_day${lead}`);
const VARS = LEADS.flatMap((l) => [`precipitation${suf(l)}`, `temperature_2m${suf(l)}`]);

async function zoneForecast(zone) {
  const n = days.length;
  // acc[model][lead] = { p: mm water, sn: in snow (new method), so: in snow (old 7:1), pr: precip*ratio }
  const acc = {};
  for (const m of MODELS) {
    acc[m] = {};
    for (const l of LEADS) acc[m][l] = { p: new Array(n).fill(0), sn: new Array(n).fill(0), so: new Array(n).fill(0), pr: new Array(n).fill(0), hrs: new Array(n).fill(0) };
  }
  const sp = zone.spots;
  for (const [s, e] of chunks()) {
    const url =
      `https://previous-runs-api.open-meteo.com/v1/forecast?latitude=${sp.map((x) => x.lat).join(",")}` +
      `&longitude=${sp.map((x) => x.lon).join(",")}` +
      `&elevation=${sp.map((x) => Math.round(x.elevFt * M_PER_FT)).join(",")}` +
      `&hourly=${VARS.join(",")}&models=${MODELS.join(",")}&start_date=${s}&end_date=${e}&timezone=GMT`;
    let data = await getJSON(url);
    if (!Array.isArray(data)) data = [data];
    for (const loc of data) {
      const h = loc.hourly || {};
      const times = h.time || [];
      for (let i = 0; i < times.length; i++) {
        const di = dayIdx[dayKey(Date.parse(times[i] + "Z"))];
        if (di === undefined) continue;
        for (const m of MODELS) for (const l of LEADS) {
          const p = h[`precipitation${suf(l)}_${m}`]?.[i];
          const t = h[`temperature_2m${suf(l)}_${m}`]?.[i];
          if (p == null || t == null) continue;
          const a = acc[m][l], share = snowShare(t), r = snowRatio(t);
          a.p[di] += p / sp.length;
          a.sn[di] += (p * share * r) / 25.4 / sp.length;
          a.so[di] += (p * share * 7) / 25.4 / sp.length;
          a.pr[di] += (p * share * r) / sp.length;
          a.hrs[di] += 1 / sp.length;
        }
      }
    }
    await sleep(1500);
  }
  // Round and drop days a model didn't (nearly) cover.
  const r2 = (x) => Math.round(x * 100) / 100;
  for (const m of MODELS) for (const l of LEADS) {
    const a = acc[m][l];
    for (let i = 0; i < n; i++) {
      const ok = a.hrs[i] >= 21;
      a.p[i] = ok ? r2(a.p[i] / 25.4) : null; // inches of water
      a.sn[i] = ok ? r2(a.sn[i]) : null;
      a.so[i] = ok ? r2(a.so[i]) : null;
      a.pr[i] = ok ? r2(a.pr[i] / 25.4) : null; // inches of water x ratio (snow-weighted)
    }
    delete a.hrs;
  }
  return acc;
}

async function stationObs(triplets) {
  const begin = FIRST_DAY, end = addDays(LAST_DAY, 1);
  const out = {};
  for (let i = 0; i < triplets.length; i += 8) {
    const chunk = triplets.slice(i, i + 8);
    const url = `${AWDB}/data?stationTriplets=${encodeURIComponent(chunk.join(","))}&elements=PREC,WTEQ,SNWD&duration=DAILY&beginDate=${begin}&endDate=${end}&ordinal=1`;
    const data = await getJSON(url);
    for (const st of Array.isArray(data) ? data : []) {
      const byEl = {};
      for (const d of st.data || []) {
        const code = d.stationElement?.elementCode;
        const map = {};
        for (const v of d.values || []) if (v.value != null && Number.isFinite(Number(v.value))) map[String(v.date).slice(0, 10)] = Number(v.value);
        byEl[code] = map;
      }
      // Daily values are start-of-day readings, so day D's change = value(D+1) - value(D).
      const diff = (map) => days.map((d) => (map?.[d] != null && map?.[addDays(d, 1)] != null ? Math.round((map[addDays(d, 1)] - map[d]) * 100) / 100 : null));
      out[st.stationTriplet] = { dPrec: diff(byEl.PREC), dSwe: diff(byEl.WTEQ), dDepth: diff(byEl.SNWD), depth: days.map((d) => byEl.SNWD?.[d] ?? null) };
    }
    await sleep(1000);
  }
  return out;
}

async function main() {
  const { zones } = JSON.parse(await readFile(join(ROOT, "zones.json"), "utf8"));
  const cond = JSON.parse(await readFile(join(ROOT, "data", "conditions.json"), "utf8"));
  const stationOf = Object.fromEntries(cond.zones.map((z) => [z.id, z.station]));
  const triplets = [...new Set(zones.map((z) => stationOf[z.id]?.triplet).filter(Boolean))];
  console.log(`SNOTEL: ${triplets.length} stations`);
  const obs = await stationObs(triplets);

  // GROUP=k/n runs every n-th zone starting at k, so the work can be split across runners.
  const [gk, gn] = (process.env.GROUP || "0/1").split("/").map(Number);
  const only = zones.filter((_, i) => i % gn === gk).map((z) => z.id);
  const out = [];
  for (const z of zones) {
    if (only && !only.includes(z.id)) continue;
    const st = stationOf[z.id];
    let fc = null;
    try { fc = await zoneForecast(z); } catch (e) { console.error(`Forecast failed for ${z.name}: ${e.message}`); }
    console.log(`${z.state} ${z.name} -> ${st?.name || "no station"}${fc ? "" : " (no forecast)"}`);
    const rec = { id: z.id, name: z.name, state: z.state, station: st ? { name: st.name, triplet: st.triplet, elevFt: st.elevFt } : null,
      rideElevFt: Math.round(z.spots.reduce((a, s) => a + s.elevFt, 0) / z.spots.length), fc, obs: st ? obs[st.triplet] || null : null };
    // One file per zone, written as soon as it's done, so a cut-off run keeps what it finished.
    await mkdir(join(ROOT, "out"), { recursive: true });
    await writeFile(join(ROOT, "out", `${z.id}.json`), JSON.stringify({ days, models: MODELS, leads: LEADS, zone: rec }));
    out.push(rec);
  }
  console.log("done");
}

main().catch((e) => { console.error(e); process.exit(1); });
