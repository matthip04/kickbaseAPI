// Rückrechnung der Punkte-Prognose: für jeden Spieltag nur mit Daten davor vorhersagen und mit echten Punkten vergleichen.
// Läuft im Container: `node tools/backtest.mjs [vonTag] [bisTag]`  (braucht KICKBASE_EMAIL / KICKBASE_PASSWORD)
// Rohdaten werden in DATA_DIR/bt-data.json zwischengespeichert, Ergebnis in DATA_DIR/bt-result.json.
import fs from 'node:fs/promises';
import path from 'node:path';
import { MODEL, parsePerf, teamRatings, buildDvp, playerForecast, PEN_EVENTS } from '../worker.js';

const DIR = process.env.DATA_DIR || './data';
const FROM = Number(process.argv[2]) || 5;
const TO = Number(process.argv[3]) || 99;
const B = 'https://api.kickbase.com';
let H;
async function login() {
  const r = await fetch(B + '/v4/user/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ em: process.env.KICKBASE_EMAIL, pass: process.env.KICKBASE_PASSWORD, loy: false, rep: {}, ext: true }),
  });
  H = { authorization: 'Bearer ' + (await r.json()).tkn };
}
async function get(u, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const r = await fetch(B + u, { headers: H });
    if (r.ok) return r.json();
    await new Promise((s) => setTimeout(s, 800 * (i + 1)));
  }
  throw new Error('HTTP Fehler ' + u);
}
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const x = items[i++]; try { await fn(x); } catch (e) { /* Lücke */ } } }));
}

async function loadData() {
  const file = path.join(DIR, 'bt-data.json');
  let d = null;
  try { d = JSON.parse(await fs.readFile(file, 'utf8')); } catch {}
  await login();
  const md = await get('/v4/competitions/1/matchdays');
  if (d && d.mdDay === md.day) return { ...d, md };
  d = { mdDay: md.day, posOf: {}, tcDays: {}, perf: {}, pens: {} };
  const teams = new Set();
  for (const g of md.it) for (const m of g.it) { teams.add(String(m.t1)); teams.add(String(m.t2)); }
  await pool([...teams], 4, async (tid) => {
    const tp = await get('/v4/competitions/1/teams/' + tid + '/teamprofile');
    for (const p of tp.it || []) d.posOf[String(p.i)] = Number(p.pos);
  });
  const jobs = [];
  for (const g of md.it) if (g.it.some((m) => m.st === 2)) { d.tcDays[g.day] = {}; for (const m of g.it) jobs.push([g.day, String(m.t1)], [g.day, String(m.t2)]); }
  await pool(jobs, 5, async ([day, tid]) => {
    const tc = await get('/v4/competitions/1/teams/' + tid + '/teamcenter?dayNumber=' + day);
    d.tcDays[day][tid] = (tc.it || []).map((x) => ({ i: String(x.i), p: x.p == null ? null : Number(x.p), mdst: x.mdst, k: x.k || [] }));
  });
  const ids = new Set();
  for (const day in d.tcDays) for (const tid in d.tcDays[day]) for (const x of d.tcDays[day][tid]) if (x.mdst === 5 && d.posOf[x.i]) ids.add(x.i);
  console.log('Spieler', ids.size);
  await pool([...ids], 6, async (id) => { d.perf[id] = parsePerf(await get('/v4/competitions/1/players/' + id + '/performance')); });
  const goalDays = [];
  for (const id in d.perf) for (const g of d.perf[id]) if (g.k.includes(1)) goalDays.push([id, g.day]);
  console.log('Tor-Tage', goalDays.length);
  await pool(goalDays, 6, async ([id, day]) => {
    const pc = await get('/v4/competitions/1/playercenter/' + id + '?dayNumber=' + day);
    const ev = pc.events || [];
    const cancelled = new Set(ev.filter((e) => e.cei != null).map((e) => String(e.cei)));
    const n = ev.filter((e) => e.cei == null && !cancelled.has(String(e.ei)) && PEN_EVENTS.has(Number(e.eti))).length;
    if (n) (d.pens[id] = d.pens[id] || {})[day] = n;
  });
  await fs.mkdir(DIR, { recursive: true });
  await fs.writeFile(file, JSON.stringify(d));
  return { ...d, md };
}

function cases(d) {
  const out = [];
  for (const g of d.md.it) {
    const D = g.day;
    if (D < FROM || D > TO || !d.tcDays[D]) continue;
    const R = teamRatings(d.md, D);
    const dvp = buildDvp(d.md, d.tcDays, d.posOf, D);
    for (const m of g.it) {
      if (m.st !== 2) continue;
      for (const tid of [String(m.t1), String(m.t2)]) {
        for (const x of d.tcDays[D][tid] || []) {
          const pos = d.posOf[x.i];
          if (x.mdst !== 5 || x.p == null || !pos || !d.perf[x.i]) continue;
          const past = d.perf[x.i].filter((y) => y.day < D);
          const ps = past.filter((y) => y.p != null);
          if (ps.length < 2) continue;
          const avg = ps.reduce((s, y) => s + y.p, 0) / ps.length;
          out.push({ pos, act: x.p, avg, past, meta: { pos, avg, teamId: tid, s11: 'sicher', status: 0 }, ctx: { ratings: R, match: m, dvp, pens: { byDay: d.pens[x.i] || {} }, calib: { 1: 0, 2: 0, 3: 0, 4: 0 } } });
        }
      }
    }
  }
  return out;
}

function score(rows, key) {
  // je Position Ausgleich (mittlere Abweichung) abziehen, dann MAE und Korrelation
  const bias = {};
  for (const pos of [1, 2, 3, 4]) { const r = rows.filter((x) => x.pos === pos); bias[pos] = r.length ? r.reduce((s, x) => s + (x.act - x[key]), 0) / r.length : 0; }
  let ae = 0; const n = rows.length;
  const pred = rows.map((x) => x[key] + bias[x.pos]);
  const mp = pred.reduce((a, b) => a + b, 0) / n, ma = rows.reduce((s, x) => s + x.act, 0) / n;
  let sxy = 0, sx = 0, sy = 0;
  rows.forEach((x, i) => { ae += Math.abs(x.act - pred[i]); sxy += (pred[i] - mp) * (x.act - ma); sx += (pred[i] - mp) ** 2; sy += (x.act - ma) ** 2; });
  return { mae: ae / n, corr: sxy / Math.sqrt(sx * sy), bias: Object.fromEntries(Object.entries(bias).map(([k, v]) => [k, Math.round(v)])) };
}

const d = await loadData();
const rows = cases(d);
console.log('Fälle', rows.length);
const base = score(rows, 'avg');
const run = (P) => { for (const r of rows) r.fc = playerForecast(r.past, r.meta, r.ctx, P).raw; return score(rows, 'fc'); };
const old = run({ ...MODEL, dvpW: 0, minW: 0, penK: 1e9 });
const cur = run(MODEL);
let best = null;
const tried = [];
for (const decay of [0.85, 0.95])
  for (const coreK of [2, 4])
    for (const goalK of [10, 16])
      for (const dvpW of [0.5, 1])
        for (const cardK of [0, 4, 8, 16]) {
          const P = { ...MODEL, decay, coreK, goalK, dvpW, cardK };
          const s = run(P);
          tried.push({ decay, coreK, goalK, dvpW, cardK, mae: +s.mae.toFixed(2), corr: +s.corr.toFixed(4) });
          if (!best || s.mae < best.s.mae) best = { P, s };
        }
const ohneKarten = run({ ...best.P, cardK: 0 });
const result = {
  faelle: rows.length,
  tage: FROM + '–' + Math.min(TO, d.mdDay),
  schnitt: base,
  bisher: old,
  aktuell: cur,
  beste: { decay: best.P.decay, coreK: best.P.coreK, goalK: best.P.goalK, dvpW: best.P.dvpW, minW: best.P.minW, penK: best.P.penK, cardK: best.P.cardK, ...best.s },
  besteOhneKarten: ohneKarten,
};
await fs.writeFile(path.join(DIR, 'bt-result.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
