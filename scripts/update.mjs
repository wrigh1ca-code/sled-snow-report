// Sled Snow Report updater.
// Pulls current snow depth from NRCS SNOTEL and forecast snowfall from
// Open-Meteo (GFS, ECMWF, ECMWF AI and Canadian GEM models), then writes
// data/conditions.json for the website. Run with Node 20+:  node scripts/update.mjs

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const AWDB = "https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1";
const MODELS = ["ecmwf_ifs025", "ecmwf_aifs025_single", "gfs_seamless", "gem_seamless"];
const MODEL_LABEL = { ecmwf_ifs025: "ECMWF (Euro)", ecmwf_aifs025_single: "ECMWF AI", gfs_seamless: "GFS (US)", gem_seamless: "GEM (Canada)" };
const MODEL_SHORT = { ecmwf_ifs025: "Euro", ecmwf_aifs025_single: "Euro AI", gfs_seamless: "GFS", gem_seamless: "Canada" };
const TOMER_CHANNEL = "UCb8JPkld8YoOd2n6qAZ2aoQ";
const STATES = ["MT", "WY", "ID", "UT", "CO"];
const UA = { "User-Agent": "sled-snow-report/1.0 (snowmobile conditions site)" };

const MM_PER_IN = 25.4;
const M_PER_FT = 0.3048;

async function getJSON(url, tries = 4) {
  for (let i = 1; ; i++) {
    let wait = 2000 * i;
    try {
      const r = await fetch(url, { headers: UA });
      if (!r.ok) {
        const body = (await r.text().catch(() => "")).slice(0, 200);
        // Rate limited (busy shared servers): back off much longer before retrying.
        if (r.status === 429 || r.status >= 500) wait = 15000 * i;
        // A daily quota won't reset in a few minutes, so retrying only burns the run's time.
        if (r.status === 429 && /daily|hourly|limit exceeded/i.test(body)) {
          const err = new Error(`HTTP 429 from ${new URL(url).host}: ${body}`);
          err.quota = true;
          throw err;
        }
        throw new Error(`HTTP ${r.status} from ${new URL(url).host}${body ? ": " + body : ""}`);
      }
      return await r.json();
    } catch (e) {
      if (e.quota || i >= tries) throw e;
      await new Promise((res) => setTimeout(res, wait));
    }
  }
}

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
function km(aLat, aLon, bLat, bLon) {
  const R = 6371, t = Math.PI / 180;
  const dLat = (bLat - aLat) * t, dLon = (bLon - aLon) * t;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * t) * Math.cos(bLat * t) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
const isoDate = (d) => d.toISOString().slice(0, 10);

// ---------- SNOTEL ----------

async function loadStations() {
  const all = [];
  for (const st of STATES) {
    const url = `${AWDB}/stations?stationTriplets=*:${st}:SNTL&returnForecastPointMetadata=false&returnReservoirMetadata=false&returnStationElements=false`;
    const data = await getJSON(url);
    const list = Array.isArray(data) ? data : data.stations || [];
    for (const s of list) {
      if (s.endDate && new Date(s.endDate) < new Date()) continue; // retired station
      all.push({
        triplet: s.stationTriplet,
        name: s.name,
        lat: Number(s.latitude),
        lon: Number(s.longitude),
        elevFt: Number(s.elevation),
      });
    }
  }
  return all;
}

function pickStation(zone, stations) {
  const near = stations
    .map((s) => ({ ...s, km: Math.min(...zone.spots.map((p) => km(p.lat, p.lon, s.lat, s.lon))) }))
    .filter((s) => Number.isFinite(s.km));
  if (zone.snotel) {
    const want = norm(zone.snotel);
    const named = near.filter((s) => s.km < 60 && (norm(s.name) === want || norm(s.name).startsWith(want)));
    if (named.length) return { ...named.sort((a, b) => a.km - b.km)[0], how: "named" };
  }
  // Station closest to any riding spot, favoring ones near riding elevation.
  // Stations well below riding elevation are penalized harder than ones above.
  const scored = near
    .filter((s) => s.km < 45)
    .map((s) => {
      const below = Math.max(0, zone.rideElevFt - (s.elevFt || 0));
      const above = Math.max(0, (s.elevFt || 0) - zone.rideElevFt);
      return { ...s, score: s.km + below / 150 + above / 400 };
    })
    .sort((a, b) => a.score - b.score);
  if (scored.length) return { ...scored[0], how: "nearest" };
  const closest = near.sort((a, b) => a.km - b.km)[0];
  return closest ? { ...closest, how: "nearest" } : null;
}

async function loadSnowDepth(triplets) {
  const end = new Date();
  const begin = new Date(end.getTime() - 9 * 86400000);
  const out = {};
  // AWDB accepts a comma-separated list; chunk to keep URLs short.
  for (let i = 0; i < triplets.length; i += 10) {
    const chunk = triplets.slice(i, i + 10);
    const url = `${AWDB}/data?stationTriplets=${encodeURIComponent(chunk.join(","))}&elements=SNWD,WTEQ&duration=DAILY&beginDate=${isoDate(begin)}&endDate=${isoDate(end)}&ordinal=1`;
    const data = await getJSON(url);
    for (const station of Array.isArray(data) ? data : []) {
      const series = {};
      for (const d of station.data || []) {
        const code = d.stationElement?.elementCode;
        series[code] = (d.values || [])
          .filter((v) => v.value !== null && v.value !== undefined && Number.isFinite(Number(v.value)))
          .map((v) => ({ date: String(v.date).slice(0, 10), value: Number(v.value) }))
          .sort((a, b) => a.date.localeCompare(b.date));
      }
      out[station.stationTriplet] = series;
    }
  }
  return out;
}

// Hourly snow depth. SNOTEL hourly readings are stamped in Pacific Standard
// Time (UTC-8) all year. They aren't quality-checked in real time, so a single
// reading can spike; we smooth with the median of the latest few.
const SNOTEL_UTC_OFFSET = "-08:00";
const HOURLY_MAX_AGE_H = 12; // older than this, fall back to the daily value

async function loadHourlyDepth(triplets) {
  const now = new Date();
  const begin = new Date(now.getTime() - 3 * 86400000);
  const end = new Date(now.getTime() + 86400000);
  const out = {};
  for (let i = 0; i < triplets.length; i += 10) {
    const chunk = triplets.slice(i, i + 10);
    const url = `${AWDB}/data?stationTriplets=${encodeURIComponent(chunk.join(","))}&elements=SNWD&duration=HOURLY&beginDate=${isoDate(begin)}&endDate=${isoDate(end)}&ordinal=1`;
    const data = await getJSON(url);
    for (const station of Array.isArray(data) ? data : []) {
      const d = (station.data || []).find((x) => x.stationElement?.elementCode === "SNWD");
      out[station.stationTriplet] = (d?.values || [])
        .filter((v) => v.value !== null && v.value !== undefined && Number.isFinite(Number(v.value)) && Number(v.value) >= 0)
        .map((v) => {
          const s = String(v.date).trim().replace(" ", "T");
          const t = Date.parse((s.length === 13 ? s + ":00" : s.slice(0, 16)) + ":00" + SNOTEL_UTC_OFFSET);
          return { t, value: Number(v.value) };
        })
        .filter((v) => Number.isFinite(v.t))
        .sort((a, b) => a.t - b.t);
    }
  }
  return out;
}

const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// Smoothed depth from the readings in the few hours up to time `at`.
function hourlyAt(hourly, at, windowH = 6) {
  const near = hourly.filter((v) => v.t <= at + 30 * 60000 && v.t >= at - windowH * 3600000);
  if (!near.length) return null;
  return median(near.slice(-3).map((v) => v.value));
}

// New snow over the past 48 hours, measured at the SNOTEL station: today's depth
// minus the lowest depth in the window (so settling before a storm doesn't hide
// it). Fresh snow also settles, so this can read a little under the true total.
function newSnow48(hourly, latestT, now) {
  const from = latestT - 48 * 3600000;
  const pts = hourly.filter((v) => v.t >= from - 30 * 60000 && v.t <= latestT + 30 * 60000);
  if (!pts.length || pts[0].t > from + 6 * 3600000) return null; // not enough history
  const smooth = pts.map((_, i) => median(pts.slice(Math.max(0, i - 1), i + 2).map((v) => v.value)));
  return Math.max(0, Math.round(now - Math.min(...smooth)));
}

function summarizeDepth(series, hourly = []) {
  const snwd = series?.SNWD || [];
  const wteq = series?.WTEQ || [];
  const sweIn = wteq.length ? Number(wteq[wteq.length - 1].value.toFixed(1)) : null;
  const dailyOn = (date) => snwd.find((v) => v.date === date)?.value;

  // Prefer the latest hourly reading when it's recent.
  const latest = hourly[hourly.length - 1];
  if (latest && Date.now() - latest.t < HOURLY_MAX_AGE_H * 3600000) {
    const now = hourlyAt(hourly, latest.t);
    const dayAgo = hourlyAt(hourly, latest.t - 24 * 3600000, 3);
    // 7-day change: compare with the daily reading from a week earlier (station's local date).
    const weekAgoDate = isoDate(new Date(latest.t - 8 * 3600000 - 7 * 86400000));
    const d7 = dailyOn(weekAgoDate);
    return {
      depthIn: Math.max(0, Math.round(now)),
      asOf: isoDate(new Date(latest.t - 8 * 3600000)),
      asOfTime: new Date(latest.t).toISOString(),
      source: "hourly",
      change24hIn: dayAgo === null ? null : Math.round(now - dayAgo),
      change7dIn: d7 === undefined ? null : Math.round(now - d7),
      new48hIn: newSnow48(hourly, latest.t, now),
      sweIn,
    };
  }

  // Fallback: last daily value.
  if (!snwd.length) return null;
  const last = snwd[snwd.length - 1];
  const daysBack = (n) => isoDate(new Date(new Date(last.date + "T12:00:00Z").getTime() - n * 86400000));
  const d1 = dailyOn(daysBack(1));
  const d2 = dailyOn(daysBack(2));
  const d7 = dailyOn(daysBack(7));
  const prior = [d1, d2].filter((v) => v !== undefined);
  return {
    depthIn: Math.max(0, Math.round(last.value)),
    asOf: last.date,
    source: "daily",
    change24hIn: d1 === undefined ? null : Math.round(last.value - d1),
    change7dIn: d7 === undefined ? null : Math.round(last.value - d7),
    new48hIn: prior.length === 2 ? Math.max(0, Math.round(last.value - Math.min(...prior))) : null,
    sweIn,
  };
}

// ---------- Forecast ----------

const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const r1 = (n) => (n === null ? null : Math.round(n * 10) / 10);
const WINDOWS = { d1: 24, d7: 168, d10: 240 };

// Snow-to-liquid ratio from the air temperature at riding elevation (°C).
// The forecast service's own snowfall number assumes about 7 inches of snow per
// inch of water all the time, which is right for wet coastal snow but far too low
// for cold Rockies storms. Typical mountain values: ~10:1 near freezing, rising to
// ~17:1 in cold air. Capped there, because very cold air makes small, dense flakes.
function snowRatio(t) {
  if (t >= 0) return 10;
  if (t >= -4) return 10 + (-t / 4) * 3;          // 10 -> 13
  if (t >= -10) return 13 + ((-t - 4) / 6) * 4;   // 13 -> 17
  return 17;
}
// Share of precipitation falling as snow: all snow at or below 0.5°C, all rain
// at 2.5°C and above, a mix in between.
// Backtest correction. Scored against SNOTEL for Dec 2025 - Mar 2026, the raw
// numbers above ran about 1.5x the measured depth gain (light snows mostly
// settle away), while big storms came in close. Scaling to 80% made totals match
// and still caught most big storms. Each zone's snowFactor in zones.json refines
// this (e.g. higher at Wolf Creek, where the models ran dry). Applied to every
// forecast number on the site.
const DEFAULT_SNOW_FACTOR = 0.8;

const snowShare = (t) => (t <= 0.5 ? 1 : t >= 2.5 ? 0 : (2.5 - t) / 2);

// One model's hourly snowfall in inches at one spot, from its precipitation (mm
// of water) and temperature. If a model hour has no precipitation or temperature
// but does have the service's snowfall (cm), fall back to that at 10:1.
function hourlySnowIn(h, m) {
  const p = h?.[`precipitation_${m}`], t = h?.[`temperature_2m_${m}`], sf = h?.[`snowfall_${m}`];
  const n = Math.max(p?.length || 0, sf?.length || 0);
  const out = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const pi = p?.[i], ti = t?.[i], si = sf?.[i];
    if (pi != null && ti != null) out[i] = (pi * snowShare(ti) * snowRatio(ti)) / MM_PER_IN;
    else if (si != null) out[i] = (si / 0.7) * 10 / MM_PER_IN;
  }
  return out;
}

// Sum hourly snowfall (inches) over a window. Returns null if the model doesn't
// cover (nearly) the whole window.
function windowSum(series, start, hrs, minShare = 0.9) {
  if (!Array.isArray(series)) return null;
  const valid = series.slice(start, start + hrs).filter((v) => v !== null && v !== undefined);
  return valid.length >= hrs * minShare ? valid.reduce((a, b) => a + b, 0) : null;
}

// One request per zone: Open-Meteo takes a list of points, each with its own
// elevation, so every riding spot gets its own downscaled forecast.
async function loadForecast(zone) {
  const spots = zone.spots;
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${spots.map((s) => s.lat).join(",")}` +
    `&longitude=${spots.map((s) => s.lon).join(",")}` +
    `&elevation=${spots.map((s) => Math.round(s.elevFt * M_PER_FT)).join(",")}` +
    `&hourly=precipitation,temperature_2m,snowfall&models=${MODELS.join(",")}&forecast_days=11&timezone=GMT`;
  let data = await getJSON(url);
  if (!Array.isArray(data)) data = [data];
  return summarizeForecast(spots, data, zone.snowFactor ?? DEFAULT_SNOW_FACTOR);
}

// Kept separate from the download so it can be tested on saved data.
function summarizeForecast(spots, data, factor = DEFAULT_SNOW_FACTOR) {
  const nowHour = new Date().toISOString().slice(0, 13); // "YYYY-MM-DDTHH"
  const times = data[0]?.hourly?.time || [];
  let start = times.findIndex((t) => t.slice(0, 13) >= nowHour);
  if (start < 0) start = 0;

  // snowIn[spotIndex][model] = hourly inches of snow
  const snowIn = data.map((loc) => Object.fromEntries(MODELS.map((m) => [m, hourlySnowIn(loc.hourly, m).map((v) => (v === null ? null : v * factor))])));

  // perSpotModel[spotIndex][model][window] = inches
  const perSpotModel = snowIn.map((bySpot) => {
    const out = {};
    for (const m of MODELS) {
      const series = bySpot[m];
      out[m] = {};
      for (const [k, hrs] of Object.entries(WINDOWS)) out[m][k] = windowSum(series, start, hrs);
    }
    return out;
  });

  const result = {};
  for (const k of Object.keys(WINDOWS)) {
    // Zone value for each model = average of that model across the riding spots.
    const modelZone = MODELS.map((m) => mean(perSpotModel.map((p) => p[m][k]).filter((v) => v !== null))).filter((v) => v !== null);
    if (!modelZone.length) { result[k] = null; continue; }
    result[k] = { in: r1(mean(modelZone)), low: r1(Math.min(...modelZone)), high: r1(Math.max(...modelZone)), models: modelZone.length };
  }

  // Each model's zone total, so a big storm in one model isn't hidden by the average.
  result.byModel = MODELS.map((m) => {
    const o = { model: MODEL_SHORT[m] };
    for (const k of Object.keys(WINDOWS)) o[k] = r1(mean(perSpotModel.map((p) => p[m][k]).filter((v) => v !== null)));
    return o;
  }).filter((o) => o.d10 !== null);

  // Per-spot consensus (average of models) for the breakdown line.
  result.spots = spots.map((s, i) => {
    const o = { name: s.name, elevFt: s.elevFt };
    for (const k of Object.keys(WINDOWS)) o[k] = r1(mean(MODELS.map((m) => perSpotModel[i]?.[m]?.[k]).filter((v) => v !== null && v !== undefined)));
    return o;
  });

  // Daily totals for the 10-day strip: average over spots and models.
  result.daily = [];
  for (let d = 0; d < 10; d++) {
    const vals = [];
    for (const bySpot of snowIn) for (const m of MODELS) {
      const v = windowSum(bySpot[m], start + d * 24, 24, 0.8);
      if (v !== null) vals.push(v);
    }
    result.daily.push(r1(mean(vals)));
  }
  // Make the headline totals equal the sum of the bars, so the strip and the
  // 24-hr / 7-day / 10-day numbers always agree. The model range is kept, but
  // widened if needed so it still contains the headline number.
  const sumDays = (n) => {
    const v = result.daily.slice(0, n).filter((x) => x !== null);
    return v.length ? r1(v.reduce((a, b) => a + b, 0)) : null;
  };
  for (const [k, n] of [["d1", 1], ["d7", 7], ["d10", 10]]) {
    const total = sumDays(n);
    if (!result[k] || total === null) continue;
    result[k].in = total;
    result[k].low = Math.min(result[k].low, total);
    result[k].high = Math.max(result[k].high, total);
  }
  result.startsAt = times[start] ? times[start] + "Z" : null;
  result.fetchedAt = new Date().toISOString();
  return result;
}

// ---------- Chris Tomer latest video ----------

async function loadTomer() {
  try {
    const r = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${TOMER_CHANNEL}`, { headers: UA });
    if (!r.ok) return null;
    const xml = await r.text();
    const entry = xml.split("<entry>")[1];
    if (!entry) return null;
    const pick = (re) => (entry.match(re) || [])[1];
    const decode = (s) => (s || "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
    return {
      title: decode(pick(/<title>([\s\S]*?)<\/title>/)),
      url: pick(/<link rel="alternate" href="([^"]+)"/),
      published: pick(/<published>([^<]+)<\/published>/),
    };
  } catch {
    return null;
  }
}

// ---------- Main ----------

async function main() {
  const { zones } = JSON.parse(await readFile(join(ROOT, "zones.json"), "utf8"));
  // Last published data, so a failed pull (SNOTEL or forecast) can fall back to the
  // previous numbers instead of blanking the site or skipping the whole update.
  const prev = {};
  try {
    const old = JSON.parse(await readFile(join(ROOT, "data", "conditions.json"), "utf8"));
    for (const z of old.zones || []) {
      prev[z.id] = {
        station: z.station,
        snow: z.snow ? { ...z.snow, fetchedAt: z.snow.fetchedAt || old.updatedAt } : null,
        forecast: z.forecast,
        at: z.forecast?.fetchedAt || old.updatedAt,
      };
    }
  } catch {}
  const FORECAST_MAX_AGE_H = 24;
  const SNOW_MAX_AGE_H = 72; // keep showing last-known depth (marked stale) this long

  for (const z of zones) z.rideElevFt = Math.round(mean(z.spots.map((s) => s.elevFt)) / 100) * 100;

  // SNOTEL. If the USDA server is down, reuse last run's station picks and depths.
  let snotelOk = true;
  let picks;
  try {
    const stations = await loadStations();
    console.log(`Loaded ${stations.length} active SNOTEL stations`);
    picks = zones.map((z) => ({ zone: z, station: pickStation(z, stations) }));
  } catch (e) {
    snotelOk = false;
    console.error("SNOTEL station list failed, reusing previous stations:", e.message);
    picks = zones.map((z) => ({ zone: z, station: prev[z.id]?.station || null }));
  }
  const triplets = [...new Set(picks.map((p) => p.station?.triplet).filter(Boolean))];
  let depth = {}, hourly = {};
  if (snotelOk) {
    let dailyOk = true, hourlyOk = true;
    try { depth = await loadSnowDepth(triplets); } catch (e) { dailyOk = false; console.error("SNOTEL data failed:", e.message); }
    try { hourly = await loadHourlyDepth(triplets); } catch (e) { hourlyOk = false; console.error("SNOTEL hourly data failed, using daily:", e.message); }
    if (!dailyOk && !hourlyOk) snotelOk = false;
  }

  const out = [];
  let freshForecasts = 0;
  let forecastQuotaHit = false; // once Open-Meteo says the quota is used up, stop asking this run
  for (const { zone, station } of picks) {
    let forecast = null;
    if (!forecastQuotaHit) {
      try { forecast = await loadForecast(zone); freshForecasts++; } catch (e) {
        console.error(`Forecast failed for ${zone.name}:`, e.message);
        if (e.quota) { forecastQuotaHit = true; console.error("Open-Meteo quota used up: keeping previous forecasts for the rest of this run."); }
      }
    }
    if (!forecast && prev[zone.id]?.forecast && Date.now() - Date.parse(prev[zone.id].at) < FORECAST_MAX_AGE_H * 3600000) {
      forecast = { ...prev[zone.id].forecast, fetchedAt: prev[zone.id].at, stale: true };
      console.error(`  -> keeping the previous forecast for ${zone.name} from ${prev[zone.id].at}`);
    }

    let snow = null;
    if (snotelOk && station) {
      snow = summarizeDepth(depth[station.triplet], hourly[station.triplet]);
      if (snow) snow.fetchedAt = new Date().toISOString();
    } else if (!snotelOk) {
      const p = prev[zone.id]?.snow;
      if (p && Date.now() - Date.parse(p.fetchedAt) < SNOW_MAX_AGE_H * 3600000) {
        snow = { ...p, stale: true };
        console.error(`  -> keeping the previous snow depth for ${zone.name} from ${p.fetchedAt}`);
      }
    }

    console.log(`${zone.state} ${zone.name.padEnd(28)} -> ${station ? `${station.name} (${station.triplet}${station.how ? `, ${station.how}` : ""}, ${Number(station.km ?? station.kmFromSpots).toFixed(0)} km)` : "no station"} | depth ${snow?.depthIn ?? "–"} in${snow?.stale ? " (stale)" : ""} | 7d ${forecast?.d7?.in ?? "–"} in`);
    out.push({
      ...zone,
      station: station ? (station.url ? station : {
        name: station.name,
        triplet: station.triplet,
        elevFt: station.elevFt,
        kmFromSpots: Math.round(station.km),
        url: `https://wcc.sc.egov.usda.gov/nwcc/site?sitenum=${station.triplet.split(":")[0]}`,
      }) : null,
      snow,
      forecast,
    });
  }

  // Nothing new at all: fail so the site isn't stamped "updated just now" with old numbers.
  if (!snotelOk && freshForecasts === 0) throw new Error("Both SNOTEL and the forecast failed; nothing new to publish.");

  const payload = {
    updatedAt: new Date().toISOString(),
    sample: false,
    snotelDown: !snotelOk,
    models: MODELS.map((m) => MODEL_LABEL[m]),
    tomer: await loadTomer(),
    zones: out,
  };
  await mkdir(join(ROOT, "data"), { recursive: true });
  await writeFile(join(ROOT, "data", "conditions.json"), JSON.stringify(payload, null, 1));
  console.log(snotelOk ? "Wrote data/conditions.json" : "Wrote data/conditions.json (SNOTEL down: snow depths are from the last good pull)");
}

export { summarizeForecast, snowRatio, newSnow48 };
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
