/*
 * Bousching Live – Live-Punkte deiner Kickbase-Liga als API + Handy-Seite
 * ------------------------------------------------------------------------
 * Läuft als Cloudflare Worker (Free-Plan reicht) oder lokal/Docker mit `node server.mjs`.
 * Datenquelle: inoffizielle Kickbase-API v4 (Community-Doku kevinskyba/kickbase-api-doc).
 * Kickbase kann die Schnittstelle jederzeit ändern – dann hilft /api/raw beim Nachjustieren.
 *
 * Öffentlich (ohne Schlüssel):
 *   /                        Live-Seite fürs Handy
 *   /?demo=1                 Seite mit erfundenen Daten (ohne Kickbase)
 *   /api/live                Alles in einem JSON: Manager, Aufstellungen, Live-Punkte, Events
 *   /api/overview            Liga, Spieltag, Spiele, Manager + Aufstellungen (ohne Live-Punkte)
 *   /api/players?ids=1,2     Live-Punkte + Events aufgestellter Spieler (max. PLAYER_BATCH pro Aufruf)
 *   /api/news                LigaInsider-News zu Spielern aus den Kadern der Liga (Titel + Link)
 * Intern (nur mit ?key=ACCESS_KEY, sonst 404):
 *   /api/leagues             Deine Ligen mit ID
 *   /api/raw?path=/v4/...    Kickbase-Rohdaten zum Debuggen (zusätzlich ?debug=DEBUG_KEY)
 *   Optional überall: ?day=N für einen anderen Spieltag.
 *
 * Einstellungen (Cloudflare: Worker → Settings → Variables and Secrets)
 *   KICKBASE_EMAIL, KICKBASE_PASSWORD  Pflicht, als Secret anlegen
 *   LEAGUE_NAME oder LEAGUE_ID         welche Liga (ohne Angabe: die erste)
 *   ACCESS_KEY                         schützt die internen Endpunkte (ohne: komplett gesperrt)
 *   DEBUG_KEY                          schaltet /api/raw frei
 *   PLAYER_BATCH                       Spieler pro /api/players-Aufruf (Standard 30)
 *   SUBREQUEST_LIMIT                   Kickbase-Aufrufe pro /api/live-Request (Standard 40, Free-Plan erlaubt 50)
 *   KV (Binding, optional)             merkt sich das Kickbase-Token über Neustarts hinweg
 */

const DEFAULT_BASE = 'https://api.kickbase.com';
const CDN = 'https://kickbase.b-cdn.net/';
const HEADERS = { accept: 'application/json', 'accept-language': 'de-DE,de;q=0.9', 'user-agent': 'BouschingLive/1.0' };
const ROLE = { 5: 'start', 3: 'sub', 4: 'bench' };
const POS = { 1: 'TW', 2: 'ABW', 3: 'MF', 4: 'ST' };
// Key-Event-Codes aus den Kickbase-Matchdaten: 1 Tor, 3 Vorlage, 4 Gelb, 8 eingewechselt, 9 ausgewechselt
const KEY_CODES = { 1: 'goal', 3: 'assist', 4: 'yellow', 5: 'yellowred', 6: 'red', 8: 'in', 9: 'out' };
const MAX_MATCH_MS = 4 * 3600 * 1000;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------- Cache pro Worker-Instanz

const memo = new Map();
let tokenState = null; // { tkn, exp, uid }
let loginPromise = null;

function cached(key, ttl, fn) {
  const now = Date.now();
  const hit = memo.get(key);
  if (hit && hit.pending) return hit.pending;
  if (hit && hit.exp > now) return Promise.resolve(hit.val);
  const pending = Promise.resolve()
    .then(fn)
    .then(
      (val) => {
        memo.set(key, { val, at: Date.now(), exp: Date.now() + (typeof ttl === 'function' ? ttl(val) : ttl) });
        return val;
      },
      (err) => {
        memo.delete(key);
        throw err;
      },
    );
  memo.set(key, { pending, val: hit ? hit.val : undefined, at: hit ? hit.at : undefined }); // alter Wert bleibt lesbar
  if (memo.size > 5000) for (const [k, v] of memo) if (!v.pending && v.exp < now) memo.delete(k);
  return pending;
}

// "Jetzt aktualisieren": Cache-Eintrag verwerfen, wenn er älter als ms ist (Mindestabstand schützt Kickbase vor Dauerklicks)
function dropIfOlder(key, ms) {
  const hit = memo.get(key);
  if (hit && !hit.pending && hit.at && Date.now() - hit.at > ms) memo.delete(key);
}

function isFresh(key) {
  const hit = memo.get(key);
  return !!hit && !hit.pending && hit.exp > Date.now();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const str = (v) => (v == null || v === '' ? null : String(v));
const num = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
const img = (p) => (p ? (/^https?:/.test(p) ? p : CDN + String(p).replace(/^\/+/, '')) : null);
const parseDay = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 60 ? n : null;
};
const batchSize = (env) => Math.max(1, Math.min(200, Number(env.PLAYER_BATCH) || 30));

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return out;
}

// ---------------------------------------------------------------- Kickbase-Client

class Kickbase {
  constructor(env) {
    this.env = env;
    this.base = String(env.KICKBASE_BASE_URL || DEFAULT_BASE).replace(/\/+$/, '');
    this.calls = 0; // Aufrufe in diesem Request (Cloudflare Free: max. 50)
  }

  async session(force) {
    if (!force) {
      if (tokenState && tokenState.exp - Date.now() > 120000) return tokenState;
      if (this.env.KV && !tokenState) {
        try {
          const saved = await this.env.KV.get('kickbase_token', 'json');
          if (saved && saved.exp - Date.now() > 120000) return (tokenState = saved);
        } catch (_) {
          // KV ist optional
        }
      }
    }
    if (!loginPromise) loginPromise = this.login().finally(() => (loginPromise = null));
    return loginPromise;
  }

  async login() {
    const em = this.env.KICKBASE_EMAIL;
    const pass = this.env.KICKBASE_PASSWORD;
    if (!em || !pass) {
      throw new HttpError(500, 'KICKBASE_EMAIL und KICKBASE_PASSWORD sind nicht gesetzt (Worker → Settings → Variables and Secrets).');
    }
    this.calls++;
    const res = await fetch(this.base + '/v4/user/login', {
      method: 'POST',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      body: JSON.stringify({ em, pass, loy: false, rep: {}, ext: true }),
    });
    if ([400, 401, 403].includes(res.status)) {
      throw new HttpError(502, 'Kickbase hat den Login abgelehnt. Prüf KICKBASE_EMAIL und KICKBASE_PASSWORD.');
    }
    if (!res.ok) throw new HttpError(502, 'Kickbase-Login fehlgeschlagen (HTTP ' + res.status + ').');
    const data = await res.json();
    if (!data.tkn) throw new HttpError(502, 'Kickbase hat beim Login kein Token geliefert.');
    let exp = Date.parse(data.tknex || '');
    if (!(exp > Date.now())) exp = Date.now() + 12 * 3600 * 1000;
    tokenState = { tkn: data.tkn, exp, uid: data.u && data.u.id != null ? String(data.u.id) : '' };
    if (this.env.KV) {
      try {
        const ttl = Math.max(120, Math.floor((exp - Date.now()) / 1000));
        await this.env.KV.put('kickbase_token', JSON.stringify(tokenState), { expirationTtl: ttl });
      } catch (_) {
        // egal, dann eben nur im Speicher
      }
    }
    return tokenState;
  }

  async get(path, params, lang) {
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(params || {})) if (v != null && v !== '') url.searchParams.set(k, String(v));
    let relogged = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const s = await this.session(false);
      this.calls++;
      const res = await fetch(url, {
        headers: {
          ...HEADERS,
          ...(lang ? { 'accept-language': lang } : {}),
          authorization: 'Bearer ' + s.tkn,
          cookie: 'kkstrauth=' + s.tkn + ';',
        },
      });
      if (res.status === 401 && !relogged) {
        relogged = true;
        tokenState = null;
        await this.session(true);
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        await sleep(500 * (attempt + 1));
        continue;
      }
      if (!res.ok) throw new HttpError(res.status === 404 ? 404 : 502, 'Kickbase ' + path + ' antwortet mit HTTP ' + res.status + '.');
      return res.json();
    }
    throw new HttpError(502, 'Kickbase ' + path + ' antwortet nicht.');
  }
}

// ---------------------------------------------------------------- Liga, Spieltag, Spiele

function getLeague(kb, env) {
  return cached('league', 3600 * 1000, async () => {
    const sel = await kb.get('/v4/leagues/selection');
    const list = (sel.it || []).map((l) => ({ id: String(l.i), name: String(l.n || '').trim(), cid: String(l.cpi || '1') }));
    if (!list.length) throw new HttpError(404, 'Dein Kickbase-Account ist in keiner Liga.');
    const names = list.map((l) => l.name + ' (' + l.id + ')').join(', ');
    const wantId = String(env.LEAGUE_ID || '').trim();
    const wantName = String(env.LEAGUE_NAME || '').trim().toLowerCase();
    if (wantId) {
      const hit = list.find((l) => l.id === wantId);
      if (!hit) throw new HttpError(404, 'Liga-ID ' + wantId + ' nicht gefunden. Deine Ligen: ' + names);
      return hit;
    }
    if (wantName) {
      const hit = list.find((l) => l.name.toLowerCase() === wantName);
      if (!hit) throw new HttpError(404, 'Liga "' + env.LEAGUE_NAME + '" nicht gefunden. Deine Ligen: ' + names);
      return hit;
    }
    return list[0];
  });
}

function matchdays(kb, league) {
  return cached('md:' + league.cid, 20000, () => kb.get('/v4/competitions/' + league.cid + '/matchdays'));
}

function matchState(st, minute, kickoff) {
  const s = Number(st);
  if (s === 2) return 'done';
  const started = (Number.isFinite(s) && s !== 0) || (/^\d/.test(minute) && minute !== '0');
  if (!started) return 'upcoming';
  const ko = Date.parse(kickoff || '');
  if (ko && Date.now() - ko > MAX_MATCH_MS) return 'done'; // Kickbase hängt manchmal auf "läuft"
  return 'live';
}

// Kickbase liefert die Spielminute nicht immer mit – dann aus dem Anstoß schätzen
// (45 Min. + ca. 2 Nachspielzeit, 15 Min. Pause).
function estMinute(kickoff) {
  const ko = Date.parse(kickoff || '');
  if (!ko) return '';
  const e = Math.floor((Date.now() - ko) / 60000);
  if (e < 0) return '';
  if (e <= 45) return String(Math.max(1, e));
  if (e <= 48) return "45+";
  if (e < 63) return 'HZ';
  const m = e - 17;
  return m > 90 ? "90+" : String(m);
}
function liveMinute(raw, state, kickoff) {
  const m = raw == null ? '' : String(raw).trim();
  if (m && m !== '0') return m;
  return state === 'live' ? estMinute(kickoff) : '';
}

function normMatch(m) {
  const rawMin = m.mtd != null ? String(m.mtd) : '';
  const state = matchState(m.st, rawMin, m.dt);
  const minute = liveMinute(rawMin, state, m.dt);
  return {
    id: String(m.mi),
    kickoff: m.dt || null,
    state,
    minute,
    home: { id: str(m.t1), sym: m.t1sy || '', goals: num(m.t1g), logo: img(m.t1im) },
    away: { id: str(m.t2), sym: m.t2sy || '', goals: num(m.t2g), logo: img(m.t2im) },
  };
}

async function overview(kb, env, dayParam) {
  const league = await getLeague(kb, env);
  const md = await matchdays(kb, league);
  const currentDay = num(md.day);
  const day = parseDay(dayParam) || currentDay;
  if (!day) throw new HttpError(502, 'Kickbase liefert keinen aktuellen Spieltag.');

  const group = (md.it || []).find((g) => Number(g.day) === day);
  const matches = (group ? group.it || [] : [])
    .map(normMatch)
    .sort((a, b) => String(a.kickoff).localeCompare(String(b.kickoff)));

  const rk = await cached('rk:' + league.id + ':' + day, 20000, () =>
    kb.get('/v4/leagues/' + league.id + '/ranking', { dayNumber: day }),
  );
  const users = rk.us || [];

  // Kader liefern Namen + Positionen für alle aufgestellten Spieler (ändern sich selten)
  const squads = await mapLimit(users, 6, (u) =>
    cached('sq:' + league.id + ':' + u.i, 5 * 60000, () => kb.get('/v4/leagues/' + league.id + '/managers/' + u.i + '/squad')).catch(
      () => null,
    ),
  );
  const known = {};
  for (const sq of squads) {
    for (const p of (sq && sq.it) || [])
      known[String(p.pi)] = { name: String(p.pn || '').trim(), pos: num(p.pos), teamId: str(p.tid), avg: num(p.ap), status: num(p.st) };
  }

  const players = {};
  const managers = users.map((u, i) => {
    const lineup = (u.lp || []).map((x) => (x == null || x === '' ? null : String(x)));
    for (const id of lineup) if (id) players[id] = known[id] || { name: '', pos: null, teamId: null };
    // Bank = Kader ohne Aufstellung. Der Kader ist der aktuelle, deshalb nur für den laufenden Spieltag.
    const inLineup = new Set(lineup.filter(Boolean));
    const bench =
      day === currentDay && squads[i] && squads[i].it
        ? squads[i].it.map((p) => String(p.pi)).filter((id) => !inLineup.has(id))
        : [];
    for (const id of bench) players[id] = known[id];
    return {
      id: String(u.i),
      name: String(u.n || u.unm || '').trim(),
      image: img(u.uim),
      lineup,
      bench,
      official: { day: num(u.mdp), season: num(u.sp), seasonRank: num(u.spl), dayRank: num(u.mdpl) },
    };
  });

  // Startelf-Prognose von LigaInsider (die Quelle, die auch Kickbase anzeigt) – nur für den laufenden Spieltag
  if (day === currentDay) {
    const s11 = await insiderLineups(kb, league, Object.keys(players), players);
    for (const id in s11) if (players[id]) players[id] = { ...players[id], s11: s11[id] };
    try {
      const fc = await forecasts(kb, league, md, day, players, env);
      for (const id in fc) if (players[id]) players[id] = { ...players[id], fc: fc[id] };
    } catch (e) {
      console.error('[prognose] ' + e.message);
    }
  }

  return {
    league: { id: league.id, name: league.name },
    day,
    currentDay,
    days: num(rk.nd) || 34,
    season: rk.sn || null,
    matches,
    managers,
    players,
    batch: batchSize(env),
    updatedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------- Live-Punkte pro Spieler

function eventNames(kb) {
  return cached('et', 12 * 3600 * 1000, async () => {
    const r = await kb.get('/v4/live/eventtypes', null, 'de-DE');
    const map = {};
    for (const t of r.it || []) map[t.i] = String(t.ti || '').trim();
    return map;
  }).catch(() => ({}));
}

function keyKind(e, name) {
  const code = Number(e.ke);
  if (KEY_CODES[code]) return KEY_CODES[code];
  const n = name.toLowerCase();
  if (/gelb-?rot|yellow.?red|second yellow|2nd yellow/.test(n)) return 'yellowred';
  if (/rote karte|red card|platzverweis/.test(n)) return 'red';
  if (/eigentor|own goal/.test(n) && !/forced|erzwungen|provoziert/.test(n)) return 'owngoal';
  return null;
}

function normPlayer(id, pc, names) {
  const raw = Array.isArray(pc.events) ? pc.events : [];
  // Korrekturen: ein Event mit "cei" hebt das Event mit dieser ID auf – beide fliegen raus
  const cancelled = new Set(raw.filter((e) => e.cei != null).map((e) => String(e.cei)));
  const effective = raw.filter((e) => e.cei == null && !cancelled.has(String(e.ei)));

  const keys = [];
  const seen = new Set();
  const events = [];
  for (const e of effective) {
    const name = names[e.eti] || '';
    const p = Number(e.p) || 0;
    const min = num(e.mt);
    const kind = keyKind(e, name);
    if (kind && !seen.has(kind + '@' + min)) {
      seen.add(kind + '@' + min);
      keys.push({ kind, min, p });
    }
    if (p !== 0) events.push({ min, name: name || 'Ereignis ' + e.eti, p });
  }
  if (!keys.length && Array.isArray(pc.k)) {
    for (const c of pc.k) if (KEY_CODES[c]) keys.push({ kind: KEY_CODES[c], min: null, p: 0 });
  }
  const byMin = (a, b) => (a.min == null ? -1 : a.min) - (b.min == null ? -1 : b.min);
  keys.sort(byMin);
  events.sort(byMin);

  const rawMin = pc.mtd != null ? String(pc.mtd) : '';
  const state = matchState(pc.mst, rawMin, pc.md);
  return {
    id: String(id),
    name: String(pc.n || '').trim(),
    teamId: str(pc.tid),
    points: pc.p != null ? Number(pc.p) : events.reduce((s, e) => s + e.p, 0),
    state,
    minute: liveMinute(rawMin, state, pc.md),
    kickoff: pc.md || null,
    role: ROLE[Number(pc.st)] || null,
    keys,
    events,
  };
}

const pcKey = (league, day, id) => 'pc:' + league.cid + ':' + day + ':' + id;

async function livePlayers(kb, env, ids, day) {
  const league = await getLeague(kb, env);
  const names = await eventNames(kb);
  const players = {};
  await mapLimit(ids, 6, async (id) => {
    try {
      const pc = await cached(
        pcKey(league, day, id),
        // Nach Abpfiff bucht Kickbase noch Boni (Sieg, Zu Null) und Korrekturen nach –
        // deshalb in den ersten 4 Std. nach Anstoß weiter kurz cachen, erst danach länger.
        (v) => {
          if (!v || Number(v.mst) !== 2) return 20000;
          const ko = Date.parse(v.md || '');
          return ko && Date.now() - ko < 4 * 3600000 ? 30000 : 5 * 60000;
        },
        () => kb.get('/v4/competitions/' + league.cid + '/playercenter/' + encodeURIComponent(id), { dayNumber: day, leagueId: league.id }),
      );
      players[id] = normPlayer(id, pc, names);
    } catch (e) {
      players[id] = { id, error: e.message || 'Fehler' };
    }
  });
  return players;
}

async function playersEndpoint(kb, env, url) {
  const ids = [
    ...new Set(
      String(url.searchParams.get('ids') || '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => /^\w{1,24}$/.test(s)),
    ),
  ];
  if (!ids.length) throw new HttpError(400, 'ids fehlt, z. B. /api/players?ids=7226,8329');
  const max = batchSize(env);
  if (ids.length > max) throw new HttpError(400, 'Höchstens ' + max + ' Spieler pro Aufruf (PLAYER_BATCH).');
  // Nur Spieler, die in dieser Liga aufgestellt sind – die Seite ist öffentlich,
  // damit niemand über deinen Account beliebige Abfragen auslösen kann.
  const ov = await overview(kb, env, url.searchParams.get('day'));
  const allowed = ids.filter((id) => ov.players[id]);
  if (url.searchParams.get('fresh') === '1') {
    const league = await getLeague(kb, env);
    for (const id of allowed) dropIfOlder(pcKey(league, ov.day, id), 5000);
  }
  return { day: ov.day, players: await livePlayers(kb, env, allowed, ov.day), updatedAt: new Date().toISOString() };
}

// ---------------------------------------------------------------- Tabelle (für /api/live)

const STATE_ORDER = { upcoming: 0, live: 1, done: 2 };
const later = (a, b) => (!a ? b : !b ? a : STATE_ORDER[a] >= STATE_ORDER[b] ? a : b);
const POS_RANK = { TW: 1, ABW: 2, MF: 3, ST: 4 };

function teamIndex(matches) {
  const t = {};
  for (const m of matches) {
    if (m.home.id) t[m.home.id] = m;
    if (m.away.id) t[m.away.id] = m;
  }
  return t;
}

// Größter verpasster Gewinn: Bankspieler statt schwächstem Startspieler derselben Position
function bestSwap(players, bench) {
  let best = null;
  for (const b of bench) {
    if (b.state === 'upcoming' || !b.loaded) continue;
    for (const s of players) {
      if (s.pos !== b.pos || s.state === 'upcoming') continue;
      const gain = b.points - s.points;
      if (gain > 0 && (!best || gain > best.gain)) best = { in: b.name, out: s.name, gain };
    }
  }
  return best;
}

function standings(ov, live) {
  const tm = teamIndex(ov.matches);
  const current = ov.day === ov.currentDay;
  const row = (id, slot) => {
    const meta = ov.players[id] || {};
    const lv = live[id] && !live[id].error ? live[id] : null;
    const teamId = (lv && lv.teamId) || meta.teamId || null;
    const match = teamId ? tm[teamId] : null;
    const state = later(lv && lv.state, match && match.state) || 'upcoming';
    return {
      id,
      slot,
      name: (lv && lv.name) || meta.name || '',
      pos: POS[meta.pos] || null,
      team: match ? (match.home.id === teamId ? match.home.sym : match.away.sym) : null,
      points: lv ? lv.points : 0,
      state,
      loaded: !!lv,
      minute: state === 'live' ? (lv && lv.minute) || (match && match.minute) || '' : '',
      role: lv ? lv.role : null,
      keys: lv ? lv.keys : [],
      events: lv ? lv.events : [],
    };
  };
  const byPos = (a, b) => (POS_RANK[a.pos] || 5) - (POS_RANK[b.pos] || 5) || a.slot - b.slot;
  const rows = ov.managers.map((m) => {
    const players = [];
    m.lineup.forEach((id, slot) => id && players.push(row(id, slot)));
    players.sort(byPos);
    const points = players.reduce((s, p) => s + p.points, 0);
    const played = players.filter((p) => p.state !== 'upcoming').length;
    const missing = players.filter((p) => p.state !== 'upcoming' && !p.loaded).length;
    const bench = (m.bench || []).map((id, i) => row(id, 100 + i)).sort((a, b) => b.points - a.points);
    const o = m.official;
    const season = o.season == null ? null : current ? o.season - (o.day || 0) + points : o.season;
    return {
      id: m.id,
      name: m.name,
      points,
      officialPoints: o.day,
      seasonPoints: season,
      played,
      lineupSize: players.length,
      missing,
      players,
      bench,
      benchPoints: bench.reduce((s, p) => s + p.points, 0),
      bestSwap: bestSwap(players, bench),
    };
  });
  rows.sort((a, b) => b.points - a.points || (b.seasonPoints || 0) - (a.seasonPoints || 0));
  rows.forEach((r, i) => (r.rank = i > 0 && rows[i - 1].points === r.points ? rows[i - 1].rank : i + 1));
  rows
    .slice()
    .sort((a, b) => (b.seasonPoints == null ? -1e12 : b.seasonPoints) - (a.seasonPoints == null ? -1e12 : a.seasonPoints))
    .forEach((r, i) => (r.seasonRank = i + 1));
  return rows;
}

async function liveAll(kb, env, dayParam) {
  const ov = await overview(kb, env, dayParam);
  const league = await getLeague(kb, env);
  const tm = teamIndex(ov.matches);
  // Cloudflare Free erlaubt 50 externe Aufrufe pro Request. 40 lässt Luft für Wiederholungen,
  // der Rest kommt beim nächsten Aufruf (dann aus dem Cache) – siehe "complete" und "pending".
  let budget = Math.max(0, (Number(env.SUBREQUEST_LIMIT) || 40) - kb.calls - 3);
  const prio = { live: 0, done: 1, unknown: 2 };
  const candidates = Object.keys(ov.players)
    .map((id) => {
      const t = ov.players[id].teamId;
      return { id, st: t && tm[t] ? tm[t].state : 'unknown' };
    })
    .filter((c) => c.st !== 'upcoming')
    .sort((a, b) => prio[a.st] - prio[b.st]);
  const take = [];
  const pending = [];
  for (const c of candidates) {
    if (isFresh(pcKey(league, ov.day, c.id))) take.push(c.id);
    else if (budget > 0) {
      take.push(c.id);
      budget--;
    } else pending.push(c.id);
  }
  const live = take.length ? await livePlayers(kb, env, take, ov.day) : {};
  return {
    league: ov.league,
    day: ov.day,
    currentDay: ov.currentDay,
    season: ov.season,
    updatedAt: new Date().toISOString(),
    complete: pending.length === 0,
    pending,
    matches: ov.matches,
    managers: standings(ov, live),
  };
}

// ---------------------------------------------------------------- Manager-Akte (Easter Egg)
//
// Kontostand = Buchungsliste mit Datum: Startbudget, Transfers, täglicher Login-Bonus,
// Punkteprämie pro Spieltag und Erfolgsprämien. Erfolge rechnen wir aus öffentlichen Daten nach
// (Bedingungen + Prämien aus /user/achievements, geprüft gegen die echten Erfolge des eigenen Accounts).
// Mit einer Korrektur ("Stand am Tag X war Y €") wird ab dort nur noch weitergerechnet.

const M = 1000000;
const ACH = {
  dayWin: { n: 'Spieltagssieger', er: 1 * M },
  dayWinTiers: [[3, 'Spieltagssieger Bronze', 0.5 * M], [5, 'Spieltagssieger Silber', 1 * M], [10, 'Spieltagssieger Gold', 1.5 * M], [25, 'The Special One', 2 * M]],
  dayPts: [[500, 'Spieltagspunkte Bronze', 0.1 * M, false], [1000, 'Spieltagspunkte Silber', 0.25 * M, true], [1500, 'Spieltagspunkte Gold', 1 * M, true], [2000, 'Jahrhundertspiel', 2 * M, true]],
  seasonPts: [[1000, 'Saisonpunkte Bronze', 0.1 * M], [5000, 'Saisonpunkte Silber', 0.25 * M], [15000, 'Saisonpunkte Gold', 0.5 * M], [30000, 'Saisonpunkte Platin', 1 * M], [40000, 'Weltpokalsieger', 2 * M]],
  topPlayer: [[200, 'Topscorer', 0.1 * M], [300, 'Matchwinner', 0.5 * M], [400, 'Weltklasse', 1 * M], [500, 'Fussballgott', 2 * M]],
  teamValue: [[125 * M, 'Mannschaftswert Bronze', 0.1 * M], [150 * M, 'Mannschaftswert Silber', 0.25 * M], [200 * M, 'Mannschaftswert Gold', 0.5 * M], [250 * M, 'Mannschaftswert Platin', 1 * M], [350 * M, 'Die Galaktischen', 2 * M]],
  transfers: [[1, 'Erster Deal', 0.1 * M], [50, 'Transferkönig Bronze', 0.25 * M], [250, 'Transferkönig Silber', 0.5 * M], [500, 'Transferkönig Gold', 1 * M], [1000, 'F. Magath', 2 * M]],
  leagueSize: [[3, 'Kreisliga', 1 * M], [6, 'Regionalliga', 1 * M], [12, '2. Liga', 1 * M], [18, '1. Liga', 1 * M]],
  firstProfit: [1 * M, 'Glückliches Händchen', 0.1 * M],
  profit: [[3 * M, 'Bronzenes Händchen', 0.25 * M], [5 * M, 'Silbernes Händchen', 0.5 * M], [10 * M, 'Goldenes Händchen', 1 * M], [25 * M, 'Königstransfer', 2 * M]],
  mvp: { n: 'MVP', er: 1 * M },
  goals: { n: 'Tormaschine', er: 0.25 * M },
  longBench: [25, 'Lange Bank', 0.1 * M],
  panini: { n: 'Panini', er: 0.1 * M },
};
const LONG = 7 * 24 * 3600 * 1000;

function mdGroups(md) {
  const out = {};
  for (const g of md.it || []) {
    const ms = (g.it || []).map(normMatch);
    const kick = ms.map((m) => Date.parse(m.kickoff || '')).filter(Number.isFinite);
    out[Number(g.day)] = {
      done: ms.length > 0 && ms.every((m) => m.state === 'done'),
      end: kick.length ? Math.max(...kick) + 2.5 * 3600 * 1000 : null,
      teams: [...new Set(ms.flatMap((m) => [m.home.id, m.away.id]).filter(Boolean))],
    };
  }
  return out;
}

function transfersOf(kb, league, uid) {
  return cached('tx:' + league.id + ':' + uid, 5 * 60000, async () => {
    const all = [];
    for (let start = 0, page = 0; page < 60; page++) {
      const t = await kb.get('/v4/leagues/' + league.id + '/managers/' + uid + '/transfer', { start });
      const it = t.it || [];
      if (!it.length) break;
      all.push(...it);
      start += it.length;
    }
    return all
      .map((t) => ({
        date: t.dt || null,
        pid: String(t.pi),
        player: String(t.pn || '').trim(),
        kind: Number(t.tty) === 2 ? 'sell' : 'buy',
        price: Number(t.trp) || 0,
        other: t.othnm ? String(t.othnm) : null,
      }))
      .filter((t) => t.date)
      .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  });
}

// ---------------------------------------------------------------- Marktwert-Tag: 22 bis 22 Uhr deutscher Zeit
//
// Kickbase ändert die Marktwerte abends um 22 Uhr. Der Verlaufseintrag dt = D gilt ab 22 Uhr von Tag D.

const BERLIN = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Europe/Berlin', hourCycle: 'h23',
  year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
});
function berlinOffset(t) {
  const p = {};
  for (const x of BERLIN.formatToParts(new Date(t))) p[x.type] = Number(x.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000;
}
function mvDay(t) {
  return Math.floor((t + berlinOffset(t) - 22 * 3600000) / 86400000);
}
function mvDayStart(day) {
  const local = day * 86400000 + 22 * 3600000;
  return local - berlinOffset(local - berlinOffset(local));
}
// Marktwertverlauf: gültig bis zum nächsten Update um 22 Uhr; fehlt das letzte Update noch, bald nochmal fragen
function mvTtl(hist) {
  const day = mvDay(Date.now());
  const last = hist.length ? hist[hist.length - 1][0] : 0;
  if (last < day && last >= day - 2) return 5 * 60000;
  return Math.max(60000, Math.min(12 * 3600000, mvDayStart(day + 1) - Date.now()));
}

// Tagesbilanz je Manager seit dem letzten Update um 22 Uhr. Startwert ist immer der Marktwert VOR diesem Update.
//   Trading   = Spieler, die in dem Zeitraum gekauft oder verkauft wurden:
//               Verkauf = Verkaufspreis − Startwert (bzw. Kaufpreis), Kauf = Marktwert jetzt − Kaufpreis
//   Marktwert = Änderung aller Spieler, die durchgehend im Kader sind (davon Elf = aufgestellte Spieler)
async function dailyBalance(kb, env, fresh) {
  const league = await getLeague(kb, env);
  const md = await matchdays(kb, league);
  const rk = await cached('rk:' + league.id + ':' + num(md.day), 20000, () =>
    kb.get('/v4/leagues/' + league.id + '/ranking', { dayNumber: num(md.day) }),
  );
  const day = mvDay(Date.now());
  const from = mvDayStart(day);
  let gaps = 0, updated = 0, seen = 0;
  const managers = await mapLimit(rk.us || [], 3, async (u) => {
    const uid = String(u.i);
    const txKey = 'txd:' + league.id + ':' + uid + ':' + day;
    const sqKey = 'sq:' + league.id + ':' + uid;
    if (fresh) {
      dropIfOlder(txKey, 5000);
      dropIfOlder(sqKey, 5000);
    }
    const [sq, raw] = await Promise.all([
      cached(sqKey, 5 * 60000, () => kb.get('/v4/leagues/' + league.id + '/managers/' + uid + '/squad')),
      // Neueste zuerst: nur so viele Seiten holen, bis ein Transfer von vor 22 Uhr auftaucht
      cached(txKey, 60000, async () => {
        const out = [];
        for (let start = 0, page = 0; page < 8; page++) {
          const t = await kb.get('/v4/leagues/' + league.id + '/managers/' + uid + '/transfer', { start });
          const it = t.it || [];
          if (!it.length) break;
          let older = false;
          for (const x of it) {
            const ts = Date.parse(x.dt || '');
            if (!ts) continue;
            if (ts < from) { older = true; continue; }
            out.push({ date: x.dt, pid: String(x.pi), player: String(x.pn || '').trim(), kind: Number(x.tty) === 2 ? 'sell' : 'buy', price: Number(x.trp) || 0, other: x.othnm ? String(x.othnm) : null });
          }
          if (older) break;
          start += it.length;
        }
        return out.sort((a, b) => String(a.date).localeCompare(String(b.date)));
      }),
    ]);
    const list = raw.map((x) => ({ ...x, gain: null }));
    const squad = new Map((sq.it || []).map((p) => [String(p.pi), p]));
    let trading = 0, market = 0, eleven = 0;
    await mapLimit([...new Set([...squad.keys(), ...list.map((x) => x.pid)])], 4, async (pid) => {
      const mine = list.filter((x) => x.pid === pid);
      let hist;
      try {
        hist = await mvHistory(kb, league, pid);
      } catch (e) {
        gaps++;
        return;
      }
      seen++;
      if (hist.length && hist[hist.length - 1][0] >= day) updated++;
      const before = mvAt(hist, day - 1), now = mvAt(hist, day);
      if (!mine.length) {
        const p = squad.get(pid);
        market += now - before;
        if (p && p.lo != null) eleven += now - before;
        return;
      }
      let cur = mine[0].kind === 'sell' ? before : null; // schon vor 22 Uhr im Kader?
      let bought = null;
      for (const x of mine) {
        if (x.kind === 'buy') {
          cur = x.price;
          bought = x;
        } else {
          x.gain = x.price - (cur == null ? x.price : cur);
          trading += x.gain;
          cur = null;
          bought = null;
        }
      }
      if (bought) {
        bought.gain = now - bought.price;
        trading += bought.gain;
      }
    });
    return {
      id: uid,
      name: String(u.n || '').trim(),
      count: list.length,
      trading,
      market,
      eleven,
      total: trading + market,
      list: list.reverse().map(({ pid, ...x }) => x),
    };
  });
  managers.sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  return {
    from: new Date(from).toISOString(),
    to: new Date(mvDayStart(day + 1)).toISOString(),
    marketUpdated: updated * 2 > seen, // kurz nach 22 Uhr sind die neuen Marktwerte evtl. noch nicht da
    complete: gaps === 0,
    managers,
    updatedAt: new Date().toISOString(),
  };
}

// Pro abgeschlossenem Spieltag: bester Aufstellungsspieler + Tore je Manager, stärkster Spieler der Bundesliga
function dayHistory(kb, league, day, group) {
  return cached('hd:' + league.id + ':' + day, LONG, async () => {
    const rk = await kb.get('/v4/leagues/' + league.id + '/ranking', { dayNumber: day });
    const byUser = {};
    for (const u of rk.us || []) {
      const ids = (u.lp || []).filter((x) => x != null && x !== '').map(String);
      const stats = await mapLimit(ids, 6, (id) =>
        cached(pcKey(league, day, id), LONG, () =>
          kb.get('/v4/competitions/' + league.cid + '/playercenter/' + id, { dayNumber: day, leagueId: league.id }),
        ).then(
          (pc) => {
            const ev = (pc.events || []).filter((e) => e.cei == null);
            const cancelled = new Set((pc.events || []).filter((e) => e.cei != null).map((e) => String(e.cei)));
            return { p: Number(pc.p) || 0, goals: ev.filter((e) => Number(e.ke) === 1 && !cancelled.has(String(e.ei))).length };
          },
          () => ({ p: 0, goals: 0 }),
        ),
      );
      byUser[String(u.i)] = {
        best: stats.reduce((m, s) => Math.max(m, s.p), 0),
        goals: stats.reduce((m, s) => m + s.goals, 0),
      };
    }
    let top = { p: -1, ids: [] };
    const teams = await mapLimit(group.teams, 6, (tid) =>
      kb.get('/v4/competitions/' + league.cid + '/teams/' + tid + '/teamcenter', { dayNumber: day }).catch(() => null),
    );
    for (const t of teams) {
      for (const p of (t && t.it) || []) {
        const pts = Number(p.p) || 0;
        if (pts > top.p) top = { p: pts, ids: [String(p.i)] };
        else if (pts === top.p) top.ids.push(String(p.i));
      }
    }
    return { byUser, top };
  });
}

// Hatte der Manager den Spieler zum Zeitpunkt t im Kader? (aus seinen Transfers + aktuellem Kader)
function owned(txs, squadIds, pid, t) {
  const mine = txs.filter((x) => x.pid === pid);
  const before = mine.filter((x) => Date.parse(x.date) <= t);
  if (before.length) return before[before.length - 1].kind === 'buy';
  const after = mine.find((x) => Date.parse(x.date) > t);
  if (after) return after.kind === 'sell';
  return squadIds.has(pid);
}

async function calibrations(env) {
  try {
    if (env.STORE) return (await env.STORE.get('calibrations')) || {};
    if (env.KV) return (await env.KV.get('calibrations', 'json')) || {};
  } catch (_) {
    // egal
  }
  return memo.get('calibrations-mem') ? memo.get('calibrations-mem').val : {};
}

async function saveCalibrations(env, data) {
  if (env.STORE) return env.STORE.put('calibrations', data);
  if (env.KV) return env.KV.put('calibrations', JSON.stringify(data));
  memo.set('calibrations-mem', { val: data, exp: Infinity });
}

async function teamValueAchievements(kb, league, txs, squadIds, E, cal, ach) {
  if (!txs.length) return;
  const pids = new Set(txs.map((x) => x.pid));
  for (const id of squadIds) pids.add(id);
  const hist = {};
  await mapLimit([...pids], 6, async (pid) => {
    hist[pid] = await mvHistoryLong(kb, league, pid).catch(() => null);
  });
  const calT = cal ? Date.parse(cal.at) : null;
  const timed = E.filter((e) => e.t != null).sort((a, b) => a.t - b.t);
  const tiers = ACH.teamValue.slice();
  let extra = 0; // schon vergebene Teamwert-Erfolge
  for (const x of txs) {
    if (!tiers.length) break;
    const t = Date.parse(x.date);
    // Kontostand direkt nach dem Transfer (ab einer Korrektur von deren Betrag aus)
    let konto = extra;
    if (calT != null && t >= calT) {
      konto += cal.amount;
      for (const e of timed) if (e.t > calT && e.t <= t && e.cat !== 'start') konto += e.amount;
    } else {
      for (const e of timed) if (e.t <= t) konto += e.amount;
    }
    if (konto < 0) continue;
    const day = mvDay(t);
    let tv = 0;
    for (const pid of pids) {
      if (!hist[pid] || !owned(txs, squadIds, pid, t + 1)) continue;
      tv += mvAt(hist[pid], day);
    }
    while (tiers.length && tv >= tiers[0][0]) {
      const [, name, er] = tiers.shift();
      ach(t, name, er, false);
      extra += er;
    }
  }
}

function mvHistoryLong(kb, league, pid) {
  return cached('mvh365:' + pid, mvTtl, async () => {
    const r = await kb.get('/v4/competitions/' + league.cid + '/players/' + encodeURIComponent(pid) + '/marketvalue/365');
    return (r.it || []).map((x) => [Number(x.dt), Number(x.mv) || 0]).sort((a, b) => a[0] - b[0]);
  });
}

async function ledger(kb, env, league, uid, cal) {
  const md = await matchdays(kb, league);
  const groups = mdGroups(md);
  const info = await cached('lo:' + league.id, 3600 * 1000, () => kb.get('/v4/leagues/' + league.id + '/overview'));
  const rk = await cached('rk:' + league.id + ':' + num(md.day), 20000, () =>
    kb.get('/v4/leagues/' + league.id + '/ranking', { dayNumber: num(md.day) }),
  );
  const users = rk.us || [];
  const user = users.find((u) => String(u.i) === uid);
  if (!user) throw new HttpError(404, 'Diesen Manager gibt es in der Liga nicht.');

  const [dash, perf, txs, sq] = await Promise.all([
    cached('dash:' + league.id + ':' + uid, 5 * 60000, () => kb.get('/v4/leagues/' + league.id + '/managers/' + uid + '/dashboard')),
    cached('perf:' + league.id + ':' + uid, 5 * 60000, () => kb.get('/v4/leagues/' + league.id + '/managers/' + uid + '/performance')),
    transfersOf(kb, league, uid),
    cached('sq:' + league.id + ':' + uid, 5 * 60000, () => kb.get('/v4/leagues/' + league.id + '/managers/' + uid + '/squad')).catch(() => ({ it: [] })),
  ]);
  const squadIds = new Set((sq.it || []).map((p) => String(p.pi)));

  const created = Date.parse(info.dt || '');
  const since = Number.isFinite(created) ? created : txs.length ? Date.parse(txs[0].date) : Date.now();
  const start = num(info.b) != null ? num(info.b) : 50 * M;
  const loginBonus = Number(env.LOGIN_BONUS) || 100000;
  const pointMoney = env.POINT_MONEY != null && env.POINT_MONEY !== '' ? Number(env.POINT_MONEY) : 1000;
  const now = Date.now();
  const E = []; // { t, cat, label, amount }
  const add = (t, cat, label, amount) => amount && E.push({ t, cat, label, amount });

  add(since, 'start', 'Startbudget', start);
  for (const x of txs) add(Date.parse(x.date), x.kind, x.player, x.kind === 'sell' ? x.price : -x.price);
  // Login-Bonus: Die Login-Serie zählt pro Kickbase-Account, nicht pro Liga. Wer schon vorher gespielt hat,
  // bekommt ab Ligastart sofort 100.000 €. Nur ein neuer Account startet mit 10.000 €, 20.000 €, … (LOGIN_RAMP=1).
  const ramp = String(env.LOGIN_RAMP || '') === '1';
  for (let t = since, k = 1; t <= now && k < 1000; t += 86400000, k++) {
    add(t, 'login', 'Login-Bonus', ramp ? Math.min(k, 10) * (loginBonus / 10) : loginBonus);
  }

  // Spieltage der Saison (nur abgeschlossene, an denen die Liga schon lief)
  const season = (perf.it && perf.it[0] && perf.it[0].it) || [];
  const days = season
    .filter((d) => groups[d.day] && groups[d.day].done && groups[d.day].end && groups[d.day].end > since)
    .map((d) => ({ day: Number(d.day), pts: Number(d.mdp) || 0, win: !!d.tw, end: groups[d.day].end }))
    .sort((a, b) => a.day - b.day);

  let wins = 0;
  let total = 0;
  const once = new Set();
  const ach = (t, name, er, repeat) => {
    if (!repeat) {
      if (once.has(name)) return;
      once.add(name);
    }
    add(t, 'ach', name, er);
  };
  for (const [min, name, er] of ACH.leagueSize) if (users.length >= min) ach(since, name, er, false);
  if (user.uim) ach(since, ACH.panini.n, ACH.panini.er, false);

  const histories = {};
  await mapLimit(days, 2, async (d) => {
    histories[d.day] = await dayHistory(kb, league, d.day, groups[d.day]).catch(() => null);
  });
  for (const d of days) {
    add(d.end, 'points', 'Punkteprämie Spieltag ' + d.day, d.pts * pointMoney);
    if (d.win) {
      wins++;
      ach(d.end, ACH.dayWin.n, ACH.dayWin.er, true);
      for (const [min, name, er] of ACH.dayWinTiers) if (wins >= min) ach(d.end, name, er, false);
    }
    for (const [min, name, er, rep] of ACH.dayPts) if (d.pts >= min) ach(d.end, name, er, rep);
    total += d.pts;
    for (const [min, name, er] of ACH.seasonPts) if (total >= min) ach(d.end, name, er, false);
    const h = histories[d.day];
    if (h) {
      const mine = h.byUser[uid];
      if (mine) {
        for (const [min, name, er] of ACH.topPlayer) if (mine.best >= min) ach(d.end, name, er, true);
        const others = Object.entries(h.byUser).filter(([id]) => id !== uid).map(([, s]) => s.goals);
        if (mine.goals > 0 && others.every((g) => mine.goals > g)) ach(d.end, ACH.goals.n, ACH.goals.er, true);
      }
      if (h.top.ids.some((pid) => owned(txs, squadIds, pid, d.end))) ach(d.end, ACH.mvp.n, ACH.mvp.er, true);
    }
  }

  // Transfer-Anzahl und Gewinne mit einem Spieler (nur Markt, keine Deals unter Managern)
  const lastBuy = {};
  txs.forEach((x, i) => {
    const t = Date.parse(x.date);
    for (const [min, name, er] of ACH.transfers) if (i + 1 >= min) ach(t, name, er, false);
    if (x.kind === 'buy') lastBuy[x.pid] = x;
    else {
      const b = lastBuy[x.pid];
      delete lastBuy[x.pid];
      if (!b || b.other || x.other) return;
      const gain = x.price - b.price;
      if (gain >= ACH.firstProfit[0]) ach(t, ACH.firstProfit[1], ACH.firstProfit[2], false);
      let tier = null;
      for (const tr of ACH.profit) if (gain >= tr[0]) tier = tr;
      if (tier) ach(t, tier[1], tier[2], true);
    }
  });

  // Teamwert-Erfolge: Kickbase vergibt sie nur im Moment eines Transfers, und nur wenn der Kontostand
  // danach nicht im Minus ist ("Besitze eine Mannschaft …"). Geprüft an Matthis echten Vergabezeitpunkten
  // (Bronze 08.10., Silber 23.10., Gold 20.11., Platin 11.12. – jeweils sekundengenau ein Transfer).
  // Darum hier: an jedem Transfer Teamwert (Marktwerte von damals) und geschätzten Kontostand prüfen.
  await teamValueAchievements(kb, league, txs, squadIds, E, cal, ach);
  if (squadIds.size >= ACH.longBench[0]) add(null, 'ach', ACH.longBench[1], ACH.longBench[2]);

  return { dash, user, since, start, loginBonus, pointMoney, txs, events: E, wins, now };
}

async function managerFile(kb, env, url) {
  const uid = String(url.searchParams.get('id') || '');
  const league = await getLeague(kb, env);
  const file = await managerFileEstimate(kb, env, league, uid);
  // Eigener Account (der, mit dem die Seite eingeloggt ist): echten Kontostand direkt von Kickbase
  const me = await kb.session(false);
  if (me && me.uid && me.uid === uid) {
    try {
      const b = await cached('budget:' + league.id, 60000, () => kb.get('/v4/leagues/' + league.id + '/me/budget'));
      const real = Number(b.b);
      if (Number.isFinite(real)) {
        return { ...file, money: { ...file.money, real, estimate: real, room: real - file.money.maxDebt } };
      }
    } catch (e) {
      console.error('[akte] budget: ' + e.message);
    }
  }
  return file;
}

function managerFileEstimate(kb, env, league, uid) {
  return cached('mf:' + league.id + ':' + uid, 5 * 60000, async () => {
    const cal = (await calibrations(env))[uid] || null;
    const L = await ledger(kb, env, league, uid, cal);
    const calT = cal ? Date.parse(cal.at) : null;
    // Mit Korrektur: nur Buchungen danach. Ereignisse ohne Zeitpunkt (Teamwert) stecken dann im korrigierten Stand.
    const used = L.events.filter((e) => (calT == null ? true : e.t != null && e.t > calT));
    const sum = (cat) => used.filter((e) => e.cat === cat).reduce((s, e) => s + e.amount, 0);
    const count = (cat) => used.filter((e) => e.cat === cat).length;
    const achList = {};
    for (const e of used.filter((x) => x.cat === 'ach')) {
      achList[e.label] = achList[e.label] || { name: e.label, count: 0, amount: 0 };
      achList[e.label].count++;
      achList[e.label].amount += e.amount;
    }
    const base = cal ? Number(cal.amount) : 0;
    const estimate = base + used.reduce((s, e) => s + e.amount, 0);
    const d = L.dash;
    // Kickbase erlaubt höchstens 33 % des Teamwerts im Minus
    const maxDebt = -Math.round(0.33 * (num(d.tv) || 0));
    return {
      id: uid,
      name: String(d.unm || L.user.n || '').trim(),
      placement: num(d.pl),
      seasonPoints: num(d.tp),
      averagePoints: num(d.ap),
      matchdayWins: num(d.mdw),
      teamValue: num(d.tv),
      since: new Date(L.since).toISOString(),
      calibration: cal,
      money: {
        start: sum('start'),
        sold: sum('sell'),
        bought: -sum('buy'),
        loginDays: count('login'),
        loginBonus: L.loginBonus,
        login: sum('login'),
        pointMoney: L.pointMoney,
        points: sum('points'),
        achievements: sum('ach'),
        estimate,
        maxDebt,
        room: estimate - maxDebt,
      },
      counts: { buys: count('buy'), sells: count('sell') },
      achievements: Object.values(achList).sort((a, b) => b.amount - a.amount),
      transfers: L.txs
        .slice()
        .reverse()
        .slice(0, 300)
        .map((x) => ({ date: x.date, player: x.player, kind: x.kind, price: x.price, other: x.other })),
      updatedAt: new Date().toISOString(),
    };
  });
}

// Transfermarkt: Spieler, Preis, Marktwert, Ablauf und Anzahl Gebote. Wer wie viel bietet, gibt Kickbase nicht heraus.
async function market(kb, env) {
  const league = await getLeague(kb, env);
  return cached('mk:' + league.id, 60000, async () => {
    const md = await matchdays(kb, league);
    const rk = await cached('rk:' + league.id + ':' + num(md.day), 20000, () =>
      kb.get('/v4/leagues/' + league.id + '/ranking', { dayNumber: num(md.day) }),
    );
    const names = {};
    for (const u of rk.us || []) names[String(u.i)] = String(u.n || '').trim();
    const mk = await kb.get('/v4/leagues/' + league.id + '/market');
    const now = Date.now();
    const players = (mk.it || [])
      .map((p) => ({
        id: String(p.i),
        name: [p.fn, p.n].filter(Boolean).join(' ').trim(),
        short: String(p.n || p.fn || '').trim(),
        first: String(p.fn || '').trim(),
        last: String(p.n || '').trim(),
        pos: POS[Number(p.pos)] || null,
        teamId: str(p.tid),
        price: num(p.prc),
        value: num(p.mv),
        trend: num(p.mvt),
        points: num(p.p),
        average: num(p.ap),
        ends: p.exs != null ? new Date(now + Number(p.exs) * 1000).toISOString() : null,
        seller: p.u && names[String(p.u)] ? names[String(p.u)] : null,
      }))
      .sort((a, b) => String(a.ends).localeCompare(String(b.ends)));
    // Marktwert-Änderung gestern / vorgestern (letzte zwei Tagesupdates) + Startelf-Prognose
    await mapLimit(players, 4, async (p) => {
      try {
        const h = await mvHistory(kb, league, p.id);
        const v = h.map((x) => x[1]);
        const k = v.length;
        p.change1 = k >= 2 ? v[k - 1] - v[k - 2] : null;
        p.change2 = k >= 3 ? v[k - 2] - v[k - 3] : null;
      } catch (e) {
        p.change1 = p.change2 = null;
      }
    });
    try {
      const names = {};
      for (const p of players) names[p.id] = { first: p.first, last: p.last };
      const li = await insiderByNames(names);
      for (const p of players) p.s11 = li[p.id] ? li[p.id].s11 : null;
    } catch (e) {
      console.error('[market] s11: ' + e.message);
    }
    return { players, updatedAt: new Date().toISOString() };
  });
}

async function calibrate(kb, env, request) {
  let body = {};
  try {
    body = await request.json();
  } catch (_) {
    throw new HttpError(400, 'Erwarte JSON: {"id":"…","amount":-12345678}');
  }
  const uid = String(body.id || '');
  const league = await getLeague(kb, env);
  const md = await matchdays(kb, league);
  const rk = await cached('rk:' + league.id + ':' + num(md.day), 20000, () =>
    kb.get('/v4/leagues/' + league.id + '/ranking', { dayNumber: num(md.day) }),
  );
  if (!(rk.us || []).some((u) => String(u.i) === uid)) throw new HttpError(400, 'Diesen Manager gibt es in der Liga nicht.');
  const all = await calibrations(env);
  if (body.amount == null || body.amount === '') delete all[uid];
  else {
    const amount = Math.round(Number(body.amount));
    if (!Number.isFinite(amount) || Math.abs(amount) > 2e9) throw new HttpError(400, 'Betrag ungültig.');
    const at = body.at ? new Date(body.at) : new Date();
    if (isNaN(at) || at.getTime() > Date.now() + 60000) throw new HttpError(400, 'Zeitpunkt ungültig.');
    all[uid] = { amount, at: at.toISOString() };
  }
  await saveCalibrations(env, all);
  memo.delete('mf:' + league.id + ':' + uid);
  return { ok: true, calibration: all[uid] || null };
}

// ---------------------------------------------------------------- Debug

// ---------------------------------------------------------------- Punkte-Prognose vor dem Spiel
//
// Pro Spieler aus seinen Bundesliga-Spielen dieser Saison (/v4/competitions/{cid}/players/{pid}/performance):
//   Basis      = Punkte in Startelf-Spielen OHNE Tore, Vorlagen, Sieg/Niederlage und Zu-Null-Bonus,
//                neuere Spiele stärker gewichtet, bei wenigen Spielen Richtung 60 % seines Schnitts gezogen.
//                → ein Abwehrspieler mit einem Glückstor wird nicht hochgerechnet.
//   Minuten    = Basis pro 90 Min. × erwartete Spielzeit (Schnitt der letzten Startelf-Einsätze).
//   Gegner     = wie viele Basis-Punkte der Gegner Spielern dieser Position im Schnitt zulässt
//                (aus allen Teamcenter-Daten der Saison, Richtung Ligaschnitt gezogen).
//   Tore/Vorl. = Tor- und Vorlagenquote aus dem Spiel heraus, stark Richtung Positions-Normalwert gezogen,
//                mal Abwehrschwäche des Gegners und Heim/Auswärts, mal Kickbase-Wert (Tor ABW 100, MF 90, ST 80 …).
//   Elfmeter   = verwandelte Elfmeter pro Startelf-Spiel (Elfmeterschützen), getrennt von den übrigen Toren.
//   Ergebnis   = Sieg/Remis/Niederlage und Zu-Null-Wahrscheinlichkeit per Poisson aus den Toren aller
//                bisherigen Saisonspiele (Angriff/Abwehr beider Teams, Heimvorteil).
//   Einsatz    = Startelf-Chance (LigaInsider, Verletzung/Sperre von Kickbase) und Joker-Chance aus seiner Historie.
//   Abgleich   = je Position ein Ausgleich, der sich aus mitgeschriebenen Prognosen vs. echten Punkten nachstellt.
// Die Stellschrauben in MODEL sind per Rückrechnung (tools/backtest.mjs) auf Spieltag 5–14 eingestellt.

const GOAL_PTS = { 1: 112, 2: 112, 3: 102, 4: 92 }; // Tor + Schuss aufs Tor (TW grob wie ABW)
const ASSIST_PTS = { 1: 55, 2: 55, 3: 45, 4: 45 }; // Vorlage + "Absichtliche Vorlage"-Bonus
const CLEAN_PTS = { 1: 50, 2: 30, 3: 20, 4: 10 };
const GOAL_PRIOR = { 1: 0, 2: 0.05, 3: 0.12, 4: 0.3 };
const ASSIST_PRIOR = { 1: 0.01, 2: 0.07, 3: 0.12, 4: 0.12 };
const START_CHANCE = { sicher: 0.92, wackelt: 0.6, alternative: 0.25, raus: 0.06 };
const PEN_EVENTS = new Set([87, 3351, 4045]); // "Elfmeter verwandelt"
// Karten (Kickbase-Werte aus echten Spielen): Gelb −10, Gelb-Rot −50 (zusätzlich zur Gelben), Rot −75.
// Grundquoten pro Startelf-Einsatz aus Spieltag 1–14 (Codes in performance.k: 4 Gelb, 5 Gelb-Rot, 6 Rot).
const CARD_PTS = { y: -10, yr: -50, r: -75 };
const YELLOW_PRIOR = { 1: 0.04, 2: 0.176, 3: 0.151, 4: 0.088 };
const YR_PRIOR = { 1: 0.001, 2: 0.0066, 3: 0.003, 4: 0.0045 };
const RED_PRIOR = { 1: 0.001, 2: 0.0057, 3: 0.002, 4: 0.001 };
function cardsOf(k) {
  const y = k.filter((v) => v === 4).length, yr = k.filter((v) => v === 5).length, r = k.filter((v) => v === 6).length;
  return { y, yr, r, pts: y * CARD_PTS.y + yr * CARD_PTS.yr + r * CARD_PTS.r };
}
const MODEL = {
  // eingestellt per Rückrechnung Spieltag 5–14 (1.926 Startelf-Einsätze, tools/backtest.mjs)
  decay: 0.85, // Gewicht pro älterem Spiel
  coreK: 2, // so viele "Spiele" Richtung 60 % des Schnitts ziehen
  goalK: 16, // so viele "Spiele" Richtung Positions-Torquote ziehen
  dvpW: 0.5, // wie stark der Gegner-pro-Position-Faktor wirkt (0 = gar nicht)
  dvpK: 4, // Gegner-Faktor: so viele Spiele Richtung Ligaschnitt ziehen
  minW: 0, // Spielminuten vor dem Spiel: brachte in der Rückrechnung nichts, wirkt nur live für die Restzeit
  penK: 2, // Elfmeterquote: so viele Spiele Richtung 0 ziehen
  cardK: 16, // Kartenquote: so viele Spiele Richtung Positions-Normalwert ziehen (0 = Karten nicht getrennt rechnen)
  calib: { 1: 6, 2: 9, 3: 11, 4: 4 }, // Ausgleich je Position (mittlere Abweichung in der Rückrechnung)
};

function perfOf(kb, league, id) {
  return cached('perf:' + id, 6 * 3600 * 1000, async () => {
    const r = await kb.get('/v4/competitions/' + league.cid + '/players/' + encodeURIComponent(id) + '/performance');
    return parsePerf(r);
  });
}

function parsePerf(r) {
  const seasons = (r && r.it) || [];
  const cur = seasons[seasons.length - 1] || { ph: [] };
  return (cur.ph || [])
    .filter((x) => Number(x.mdst) === 2)
    .map((x) => ({
      day: num(x.day),
      p: x.p == null ? null : Number(x.p),
      min: parseInt(String(x.mp || '0'), 10) || 0,
      st: num(x.st),
      team: str(x.pt),
      home: str(x.t1),
      hg: num(x.t1g),
      ag: num(x.t2g),
      k: Array.isArray(x.k) ? x.k.map(Number) : [],
    }));
}

// Punkte eines Einsatzes ohne Tore, Vorlagen und Ergebnis-Boni
function coreOf(p, pos, gf, ga, share, ng, na, cardPts) {
  const bonus = 15 * Math.sign(gf - ga) + (ga === 0 ? CLEAN_PTS[pos] * (pos <= 2 ? 1 : share) : 0);
  return p - bonus - ng * GOAL_PTS[pos] - na * ASSIST_PTS[pos] - (cardPts || 0);
}

function teamRatings(md, beforeDay) {
  const done = [];
  for (const g of md.it || []) {
    if (beforeDay && num(g.day) >= beforeDay) continue;
    for (const m of g.it || []) if (Number(m.st) === 2 && m.t1g != null) done.push(m);
  }
  if (!done.length) return null;
  let hs = 0, as = 0;
  const t = {};
  const add = (id, gf, ga) => {
    const x = (t[id] = t[id] || { gf: 0, ga: 0, n: 0 });
    x.gf += gf; x.ga += ga; x.n++;
  };
  for (const m of done) {
    hs += Number(m.t1g); as += Number(m.t2g);
    add(String(m.t1), Number(m.t1g), Number(m.t2g));
    add(String(m.t2), Number(m.t2g), Number(m.t1g));
  }
  const muH = hs / done.length, muA = as / done.length, mu = (muH + muA) / 2;
  const K = 3;
  const att = (id) => { const x = t[id] || { gf: 0, n: 0 }; return (x.gf + K * mu) / (x.n + K) / mu; };
  const def = (id) => { const x = t[id] || { ga: 0, n: 0 }; return (x.ga + K * mu) / (x.n + K) / mu; };
  return { mu, muH, muA, att, def };
}

// Gegner pro Position: Basis-Punkte, die Startelf-Spieler einer Position gegen dieses Team holen.
// tcDays = { tag: { teamId: teamcenter-Liste } }, posOf = { spielerId: 1..4 }
function buildDvp(md, tcDays, posOf, beforeDay) {
  const per = {}; // per[opp][pos] = [Spiel-Mittelwerte]
  const league = { 1: [], 2: [], 3: [], 4: [] };
  for (const g of md.it || []) {
    const day = num(g.day);
    if (!tcDays[day] || (beforeDay && day >= beforeDay)) continue;
    for (const m of g.it || []) {
      if (Number(m.st) !== 2 || m.t1g == null) continue;
      for (const [tid, opp, gf, ga] of [[String(m.t1), String(m.t2), +m.t1g, +m.t2g], [String(m.t2), String(m.t1), +m.t2g, +m.t1g]]) {
        const list = tcDays[day][tid];
        if (!list) continue;
        const sums = {};
        for (const x of list) {
          const pos = posOf[String(x.i)];
          if (!pos || Number(x.mdst) !== 5 || x.p == null) continue;
          const k = Array.isArray(x.k) ? x.k.map(Number) : [];
          const c = coreOf(Number(x.p), pos, gf, ga, 0.85, k.filter((v) => v === 1).length, k.filter((v) => v === 3).length, cardsOf(k).pts);
          (sums[pos] = sums[pos] || []).push(c);
        }
        for (const pos in sums) {
          const mean = sums[pos].reduce((a, b) => a + b, 0) / sums[pos].length;
          ((per[opp] = per[opp] || {})[pos] = per[opp][pos] || []).push(mean);
          league[pos].push(mean);
        }
      }
    }
  }
  const avg = {};
  for (const pos in league) avg[pos] = league[pos].length ? league[pos].reduce((a, b) => a + b, 0) / league[pos].length : null;
  return (opp, pos, K) => {
    const L = avg[pos];
    if (!L || L <= 5) return 1;
    const xs = (per[opp] && per[opp][pos]) || [];
    const m = (xs.reduce((a, b) => a + b, 0) + K * L) / (xs.length + K);
    return Math.max(0.5, Math.min(1.6, m / L));
  };
}

function poissonOutcome(l1, l2, g1, g2) {
  // Endstand-Wahrscheinlichkeiten ab aktuellem Stand g1:g2 mit l1/l2 erwarteten weiteren Toren
  const pmf = (l, k) => { let f = Math.exp(-l); for (let i = 1; i <= k; i++) f *= l / i; return f; };
  let w = 0, d = 0, l = 0;
  g1 = g1 || 0; g2 = g2 || 0;
  for (let a = 0; a <= 10; a++) for (let b = 0; b <= 10; b++) {
    const pr = pmf(l1, a) * pmf(l2, b);
    const x = g1 + a, y = g2 + b;
    if (x > y) w += pr; else if (x === y) d += pr; else l += pr;
  }
  return { win: w, draw: d, loss: l, cs: g2 > 0 ? 0 : Math.exp(-l2) };
}

// perf: Spiele des Spielers; meta: {pos, avg, teamId, s11, status}; ctx: {ratings, match, dvp, pens, calib}; P: MODEL
function playerForecast(perf, meta, ctx, P) {
  P = P || MODEL;
  const pos = num(meta.pos) || 3;
  const avg = num(meta.avg) || 0;
  const games = perf.filter((g) => g.team === meta.teamId || !meta.teamId);
  const starts = games.filter((g) => g.st === 5 && g.p != null);
  const subs = games.filter((g) => g.st === 3 && g.p != null);
  const benched = games.filter((g) => g.st === 4);
  const pensByDay = (ctx.pens && ctx.pens.byDay) || {};

  // Basis pro Einsatz (auf 90 Min. hochgerechnet, so stark wie minW), neuere Spiele stärker
  let sw = 0, sc = 0, goals = 0, assists = 0, pens = 0, shareW = 0, shareSum = 0, ys = 0, yrs = 0, rs = 0;
  const sepCards = P.cardK > 0;
  starts.forEach((g, i) => {
    const mine = g.team === g.home;
    const gf = mine ? g.hg : g.ag, ga = mine ? g.ag : g.hg;
    const share = Math.min(1, g.min / 90);
    const ng = g.k.filter((k) => k === 1).length, na = g.k.filter((k) => k === 3).length;
    const np = Math.min(ng, pensByDay[g.day] || 0);
    const c = cardsOf(g.k);
    ys += c.y; yrs += c.yr; rs += c.r;
    const core = coreOf(g.p, pos, gf, ga, share, ng, na, sepCards ? c.pts : 0) / Math.pow(Math.max(0.4, share), P.minW);
    const w = Math.pow(P.decay, starts.length - 1 - i);
    sw += w; sc += w * core;
    goals += ng - np; assists += na; pens += np;
    const recent = i >= starts.length - 5;
    if (recent) { shareW += 1; shareSum += share; }
  });
  const n = starts.length;
  const expShare = shareW ? shareSum / shareW : 0.85;
  const prior = 0.6 * avg;
  let core = ((sc + P.coreK * prior) / (sw + P.coreK)) * Math.pow(expShare, P.minW);
  const gRate = (goals + P.goalK * GOAL_PRIOR[pos]) / (n + P.goalK);
  const aRate = (assists + P.goalK * ASSIST_PRIOR[pos]) / (n + P.goalK);
  const pRate = pens / (n + P.penK);
  // Karten: eigene Quote Richtung Positions-Normalwert; wer oft Gelb sieht, fliegt auch öfter vom Platz
  const yRate = (ys + P.cardK * YELLOW_PRIOR[pos]) / (n + P.cardK || 1);
  const hot = YELLOW_PRIOR[pos] ? yRate / YELLOW_PRIOR[pos] : 1;
  const yrRate = (yrs + P.cardK * YR_PRIOR[pos] * hot) / (n + P.cardK || 1);
  const rRate = (rs + P.cardK * RED_PRIOR[pos] * hot) / (n + P.cardK || 1);
  const seasonYellows = games.reduce((s, g) => s + g.k.filter((v) => v === 4).length, 0);

  // Gegner & Ergebnis
  let opp = null, home = null, res = { win: 0.37, draw: 0.26, loss: 0.37, cs: 0.27 }, atk = 1, lf = 1.5, la = 1.5, dv = 1;
  const m = ctx.match;
  if (m && ctx.ratings) {
    home = String(m.t1) === meta.teamId;
    const R = ctx.ratings;
    const lh = R.muH * R.att(String(m.t1)) * R.def(String(m.t2));
    const lA = R.muA * R.att(String(m.t2)) * R.def(String(m.t1));
    const o = ctx._o || (ctx._o = poissonOutcome(lh, lA)); // je Fall nur einmal rechnen
    res = home ? o : { win: o.loss, draw: o.draw, loss: o.win, cs: Math.exp(-lh) };
    opp = home ? m.t2sy : m.t1sy;
    lf = home ? lh : lA;
    la = home ? lA : lh;
    atk = lf / (R.mu * R.att(meta.teamId)); // Abwehr des Gegners + Heim/Auswärts
    if (ctx.dvp && P.dvpW) {
      dv = ctx.dvp(String(home ? m.t2 : m.t1), pos, P.dvpK);
      core *= Math.pow(dv, P.dvpW);
    }
  }
  const goalPts = (gRate * atk * GOAL_PTS[pos] + aRate * atk * ASSIST_PTS[pos]) * Math.pow(expShare, P.minW);
  const penPts = pRate * GOAL_PTS[pos];
  const resultPts = 15 * (res.win - res.loss);
  // Kartenpunkte + bei Platzverweis verlorene Restzeit (im Schnitt rund ein Drittel des Spiels)
  const cardPts = sepCards
    ? yRate * CARD_PTS.y + yrRate * CARD_PTS.yr + rRate * CARD_PTS.r - (yrRate + rRate) * 0.35 * Math.max(0, core + goalPts)
    : 0;
  const cleanPts = CLEAN_PTS[pos] * res.cs * (pos <= 2 ? 1 : expShare);
  const calib = (ctx.calib || P.calib)[pos] || 0;
  const raw = core + goalPts + penPts + resultPts + cleanPts + cardPts;
  const eStart = raw + calib;

  // Joker-Chance und -Punkte
  const pSub = (subs.length + 0.6) / (subs.length + benched.length + 2);
  const subMean = subs.length ? subs.reduce((s, g) => s + g.p, 0) / subs.length : 0;
  const eSub = (subMean * subs.length + 0.25 * eStart * 2) / (subs.length + 2);

  // Startelf-Chance
  let pStart = START_CHANCE[meta.s11];
  if (pStart == null) {
    const last = games.slice(-5);
    pStart = last.length ? (last.filter((g) => g.st === 5).length + 0.7) / (last.length + 1) : 0.6;
  }
  const status = num(meta.status) || 0;
  if (status === 1 || status === 8) pStart = 0;
  else if (status === 2) pStart *= 0.75;
  else if (status === 4) pStart *= 0.6;
  const out = status === 1 || status === 8;

  const r2 = (x) => Math.round(x * 100) / 100;
  return {
    exp: Math.round(out ? 0 : pStart * eStart + (1 - pStart) * pSub * eSub),
    pStart: r2(pStart),
    pSub: out ? 0 : r2(pSub),
    eStart: Math.round(eStart),
    raw: Math.round(raw),
    eSub: Math.round(eSub),
    perf: Math.round(core / Math.max(0.4, Math.pow(expShare, P.minW)) + goalPts + penPts + calib), // Leistung über 90 Min. ohne Ergebnis-Boni (Restzeit im Spiel)
    core: Math.round(core + calib),
    goals: Math.round(goalPts),
    pen: Math.round(penPts),
    result: Math.round(resultPts),
    clean: Math.round(cleanPts),
    cards: Math.round(cardPts),
    yPct: Math.round(yRate * 100),
    yellows: seasonYellows,
    win: Math.round(res.win * 100),
    draw: Math.round(res.draw * 100),
    loss: Math.round(res.loss * 100),
    cs: Math.round(res.cs * 100),
    lf: r2(lf),
    la: r2(la),
    dvp: r2(dv),
    mins: Math.round(expShare * 90),
    starts: n,
    opp,
    home,
  };
}

// Daten für den Gegner-Faktor: Positionen aller Bundesliga-Spieler + Teamcenter jedes beendeten Spieltags
function modelData(kb, league, md) {
  return background('modeldata:' + num(md.day), 6 * 3600 * 1000, async () => {
    const teams = new Set();
    for (const g of md.it || []) for (const m of g.it || []) { teams.add(String(m.t1)); teams.add(String(m.t2)); }
    const posOf = {};
    await mapLimit([...teams], 3, async (tid) => {
      const tp = await cached('tp:' + tid, 12 * 3600 * 1000, () => kb.get('/v4/competitions/' + league.cid + '/teams/' + tid + '/teamprofile'));
      for (const p of tp.it || []) posOf[String(p.i)] = num(p.pos);
    });
    const tcDays = {};
    const jobs = [];
    for (const g of md.it || []) {
      const day = num(g.day);
      if (!(g.it || []).some((m) => Number(m.st) === 2)) continue;
      tcDays[day] = {};
      for (const m of g.it || []) if (Number(m.st) === 2) jobs.push([day, String(m.t1)], [day, String(m.t2)]);
    }
    await mapLimit(jobs, 3, async ([day, tid]) => {
      try {
        const tc = await cached('tc:' + tid + ':' + day, 7 * 24 * 3600 * 1000, () =>
          kb.get('/v4/competitions/' + league.cid + '/teams/' + tid + '/teamcenter', { dayNumber: day }),
        );
        tcDays[day][tid] = (tc.it || []).map((x) => ({ i: String(x.i), p: x.p == null ? null : Number(x.p), mdst: num(x.mdst), k: x.k || [] }));
      } catch (e) {
        /* einzelne Lücke ist egal */
      }
    });
    return { dvp: buildDvp(md, tcDays, posOf) };
  }, 0);
}

// Elfmeter-Tore eines Spielers: an Tagen mit Tor die Ereignisse prüfen (vergangene Tage ändern sich nicht)
function penaltyDays(kb, league, id, perf) {
  const byDay = {};
  let complete = true;
  let started = 0;
  for (const g of perf) {
    if (!g.k.includes(1)) continue;
    const key = 'pen:' + id + ':' + g.day;
    const hit = memo.get(key);
    if (hit && hit.val != null) {
      if (hit.val) byDay[g.day] = hit.val;
      continue;
    }
    complete = false;
    if (started++ >= 4) continue; // nicht zu viele auf einmal, der Rest kommt beim nächsten Aufruf
    cached(key, 30 * 24 * 3600 * 1000, async () => {
      const pc = await kb.get('/v4/competitions/' + league.cid + '/playercenter/' + id, { dayNumber: g.day, leagueId: league.id });
      const ev = pc.events || [];
      const cancelled = new Set(ev.filter((e) => e.cei != null).map((e) => String(e.cei)));
      return ev.filter((e) => e.cei == null && !cancelled.has(String(e.ei)) && PEN_EVENTS.has(Number(e.eti))).length;
    }).catch(() => {});
  }
  return { byDay, complete };
}

// Mitgeschriebene Prognosen → Ausgleich je Position
async function calibration(kb, league, env) {
  const v = await background('calib', 6 * 3600 * 1000, async () => {
    const log = (env.STORE && (await env.STORE.get('fclog'))) || {};
    const acc = { 1: [0, 0], 2: [0, 0], 3: [0, 0], 4: [0, 0] };
    for (const day of Object.keys(log)) {
      for (const [id, x] of Object.entries(log[day])) {
        let perf;
        try {
          perf = await perfOf(kb, league, id);
        } catch (e) {
          continue;
        }
        const g = perf.find((y) => y.day === Number(day));
        if (!g || g.st !== 5 || g.p == null || !acc[x.pos]) continue; // nur Startelf-Einsätze vergleichen
        acc[x.pos][0] += g.p - x.raw;
        acc[x.pos][1]++;
      }
    }
    const out = {};
    for (const pos of [1, 2, 3, 4]) {
      const [sum, n] = acc[pos];
      out[pos] = Math.round((MODEL.calib[pos] * 30 + sum) / (30 + n)); // je mehr Daten, desto mehr zählen sie
    }
    return { calib: out, n: Object.values(acc).reduce((s, x) => s + x[1], 0) };
  }, 0);
  return v;
}

const fcLog = { pending: {}, savedAt: 0 };
async function logForecasts(env, day, entries) {
  if (!env.STORE) return;
  Object.assign((fcLog.pending[day] = fcLog.pending[day] || {}), entries);
  if (Date.now() - fcLog.savedAt < 5 * 60000) return;
  fcLog.savedAt = Date.now();
  try {
    const log = (await env.STORE.get('fclog')) || {};
    for (const d in fcLog.pending) log[d] = Object.assign(log[d] || {}, fcLog.pending[d]);
    const days = Object.keys(log).map(Number).sort((a, b) => b - a);
    for (const d of days.slice(12)) delete log[d]; // die letzten 12 Spieltage reichen
    await env.STORE.put('fclog', log);
    fcLog.pending = {};
  } catch (e) {
    console.error('[prognose] log: ' + e.message);
  }
}

async function forecasts(kb, league, md, day, players, env) {
  const R = await cached('ratings:' + league.cid + ':' + num(md.day), 30 * 60000, async () => teamRatings(md));
  const data = await modelData(kb, league, md);
  const cal = env ? await calibration(kb, league, env) : null;
  const group = (md.it || []).find((g) => num(g.day) === day) || { it: [] };
  const byTeam = {};
  for (const m of group.it || []) { byTeam[String(m.t1)] = m; byTeam[String(m.t2)] = m; }
  const ids = Object.keys(players);
  const missing = ids.filter((id) => !isFresh('perf:' + id));
  if (missing.length) mapLimit(missing, 3, (id) => perfOf(kb, league, id).catch(() => null)).catch(() => {});
  const out = {};
  const toLog = {};
  for (const id of ids) {
    const hit = memo.get('perf:' + id);
    if (!hit || !Array.isArray(hit.val)) continue; // noch nicht geladen → Seite rechnet vorerst grob
    const meta = players[id];
    try {
      const match = byTeam[meta.teamId];
      const f = playerForecast(hit.val, meta, {
        ratings: R,
        match,
        dvp: data && data.dvp,
        pens: penaltyDays(kb, league, id, hit.val),
        calib: cal && cal.calib,
      });
      out[id] = f;
      // vor Anpfiff mitschreiben (letzter Stand vor dem Spiel zählt)
      if (match && Number(match.st) === 0 && Date.parse(match.dt || '') > Date.now()) toLog[id] = { pos: num(meta.pos), raw: f.raw, e: f.eStart };
    } catch (e) {
      console.error('[prognose] ' + id + ': ' + e.message);
    }
  }
  if (env && Object.keys(toLog).length) logForecasts(env, day, toLog);
  return out;
}

// Für Werkzeuge (tools/backtest.mjs)
export { MODEL, parsePerf, teamRatings, buildDvp, playerForecast, PEN_EVENTS };

// ---------------------------------------------------------------- LigaInsider: Startelf-Prognose + News
//
// Kickbase selbst liefert die Startelf-Wahrscheinlichkeit nur an Kickbase-Pro-Accounts (das Feld fehlt sonst).
// Die Daten stammen von LigaInsider; die "voraussichtliche Aufstellung" dort ist öffentlich:
//   normaler Platz            → sicher in der Startelf
//   Platz mit Alternative     → erster Name wackelt, zweiter ist die Alternative
//   nicht in der Aufstellung  → eher Bank/Tribüne
// News: Überschriften + Links aus der Bundesliga-News-Übersicht, gefiltert auf Spieler aus unseren Kadern.

const LI = 'https://www.ligainsider.de';
const LI_HEADERS = { 'user-agent': 'Mozilla/5.0 (compatible; BouschingLive/1.0)', accept: 'text/html', 'accept-language': 'de-DE' };
const liState = {};

// Liefert sofort den letzten Stand und lädt im Hintergrund neu, wenn er älter als ttl ist.
async function background(key, ttl, fn, waitMs) {
  const s = liState[key] || (liState[key] = { val: null, at: 0, pending: null });
  if (!s.pending && Date.now() - s.at > ttl) {
    s.pending = Promise.resolve()
      .then(fn)
      .then(
        (v) => {
          s.val = v;
          s.at = Date.now();
        },
        (e) => {
          console.error('[ligainsider] ' + key + ': ' + ((e && e.message) || e));
          s.at = Date.now() - ttl + 5 * 60000; // in 5 Minuten nochmal
        },
      )
      .finally(() => (s.pending = null));
  }
  if (s.val == null && s.pending && waitMs) await Promise.race([s.pending, sleep(waitMs)]);
  return s.val;
}

async function liGet(path) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 12000);
  try {
    const r = await fetch(LI + path, { headers: LI_HEADERS, signal: ctl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status + ' für ' + path);
    return await r.text();
  } finally {
    clearTimeout(t);
  }
}

function canon(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/ø/g, 'o').replace(/æ/g, 'ae').replace(/å/g, 'a').replace(/ß/g, 'ss').replace(/đ/g, 'd').replace(/ł/g, 'l').replace(/ı/g, 'i')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/ae/g, 'a').replace(/oe/g, 'o').replace(/ue/g, 'u')
    .replace(/[^a-z0-9]/g, '');
}

function decode(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&shy;|\u00ad/g, '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&bdquo;/g, '„').replace(/&ldquo;/g, '“').replace(/&rdquo;/g, '”')
    .replace(/&ndash;/g, '–').replace(/&mdash;/g, '—').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

// Vorname + Nachname von Kickbase (Kader liefert nur den Nachnamen); ändert sich praktisch nie.
function fullName(kb, league, id) {
  return cached('fn:' + id, 24 * 3600 * 1000, async () => {
    const d = await kb.get('/v4/competitions/' + league.cid + '/players/' + encodeURIComponent(id));
    return { first: String(d.fn || '').trim(), last: String(d.ln || '').trim() };
  }).catch(() => null);
}

async function namesOf(kb, league, ids, meta) {
  const out = {};
  // Im Hintergrund nachladen, was fehlt; bis dahin reicht der Nachname
  const missing = ids.filter((id) => !isFresh('fn:' + id));
  if (missing.length) mapLimit(missing, 3, (id) => fullName(kb, league, id)).catch(() => {});
  for (const id of ids) {
    const hit = memo.get('fn:' + id);
    out[id] = hit && hit.val ? hit.val : { first: '', last: (meta[id] && meta[id].name) || '' };
  }
  return out;
}

// LigaInsider-Spieler (Slug wie "albert-groenbaek") einem Kickbase-Spieler zuordnen
function finder(slugs) {
  const list = slugs.map((s) => ({ slug: s, c: canon(s) }));
  const exact = new Map(list.map((x) => [x.c, x.slug]));
  return (n) => {
    if (!n || !n.last) return null;
    const first = canon(n.first), last = canon(n.last);
    if (!last) return null;
    const full = exact.get(first + last);
    if (full) return full;
    let cands = list.filter((x) => x.c.endsWith(last));
    if (first && cands.length > 1) cands = cands.filter((x) => x.c.startsWith(first.slice(0, 3)));
    if (first && cands.length === 1 && !cands[0].c.startsWith(first.slice(0, 1))) return null;
    return cands.length === 1 ? cands[0].slug : null;
  };
}

function parseLineup(html) {
  const a = html.indexOf('player_position_row');
  if (a < 0) return {};
  let b = html.indexOf('league_name_holder', a);
  if (b < 0) b = a + 60000;
  const out = {};
  const cols = html.slice(a, b).split('class="player_position_column');
  for (const col of cols.slice(1)) {
    const links = [...col.matchAll(/href="\/([a-z0-9-]+)_(\d+)\/"/g)].map((m) => m[1]);
    const uniq = [...new Set(links)];
    if (!uniq.length) continue;
    if (col.includes('sub_child')) {
      uniq.forEach((slug, i) => {
        if (!out[slug]) out[slug] = i === 0 ? 'wackelt' : 'alternative';
      });
    } else if (!out[uniq[0]]) out[uniq[0]] = 'sicher';
  }
  return out;
}

function lineupsAll() {
  return background('lineups', 30 * 60000, async () => {
    const page = await liGet('/bundesliga/spieltage/');
    const teams = [...new Set([...page.matchAll(/\/bundesliga\/team\/([a-z0-9-]+)\/(\d+)\//g)].map((m) => m[1] + '/' + m[2]))];
    if (teams.length < 10) throw new Error('Nur ' + teams.length + ' Vereine gefunden – Seite geändert?');
    const players = {};
    const known = {};
    let ok = 0;
    await mapLimit(teams, 4, async (t) => {
      try {
        const page = await liGet('/' + t + '/');
        for (const m of page.matchAll(/href="\/([a-z0-9-]+)_(\d+)\/"/g)) known[m[1]] = m[2];
        Object.assign(players, parseLineup(page));
        ok++;
      } catch (e) {
        console.error('[ligainsider] ' + t + ': ' + e.message);
      }
    });
    if (!ok) throw new Error('Keine Aufstellung geladen');
    return { players, known: Object.keys(known), ids: known, teams: ok, at: new Date().toISOString() };
  }, 4000);
}

async function insiderLineups(kb, league, ids, meta) {
  try {
    const li = await lineupsAll();
    if (!li) return {};
    const names = await namesOf(kb, league, ids, meta);
    const find = finder([...new Set(Object.keys(li.players).concat(li.known))]);
    const out = {};
    for (const id of ids) {
      const slug = find(names[id]);
      // Bekannter Spieler, aber in keiner voraussichtlichen Elf → eher draußen. Unbekannt → keine Angabe.
      if (slug) out[id] = li.players[slug] || 'raus';
    }
    return out;
  } catch (e) {
    console.error('[ligainsider] lineups: ' + e.message);
    return {};
  }
}

// Startelf-Prognose + LigaInsider-Slug für Spieler mit bekanntem Vor-/Nachnamen
async function insiderByNames(names) {
  const li = await lineupsAll();
  if (!li) return {};
  const find = finder([...new Set(Object.keys(li.players).concat(li.known))]);
  const out = {};
  for (const id in names) {
    const slug = find(names[id]);
    if (slug) out[id] = { s11: li.players[slug] || 'raus', slug, liId: li.ids ? li.ids[slug] : null };
  }
  return out;
}

async function playerNews(kb, env, url) {
  const pid = String(url.searchParams.get('id') || '');
  if (!/^\w{1,24}$/.test(pid)) throw new HttpError(400, 'id fehlt');
  const league = await getLeague(kb, env);
  const [mk, ov] = await Promise.all([market(kb, env), overview(kb, env, null)]);
  const mp = mk.players.find((p) => p.id === pid);
  if (!mp && !ov.players[pid]) throw new HttpError(404, 'Spieler nicht in dieser Liga.');
  const n = mp ? { first: mp.first, last: mp.last } : await fullName(kb, league, pid);
  const hit = (await insiderByNames({ [pid]: n }))[pid];
  if (!hit || !hit.liId) return { items: [], found: false };
  const path = '/' + hit.slug + '_' + hit.liId + '/';
  const items = await cached('pn2:' + path, 30 * 60000, async () =>
    parseNews(await liGet(path), Date.now())
      .filter((x) => x.slug === hit.slug)
      .sort((a, b) => b.n - a.n)
      .slice(0, 8)
      .map((x) => ({ title: x.title, url: x.url, at: x.at, when: x.when || null, date: x.date || null })),
  );
  return { items, found: true, page: LI + path };
}

function agoToIso(txt, now) {
  const t = String(txt || '').toLowerCase();
  let m;
  if ((m = /vor\s+(\d+)\s*sek/.exec(t))) return new Date(now - m[1] * 1000).toISOString();
  if ((m = /vor\s+(\d+)\s*min/.exec(t))) return new Date(now - m[1] * 60000).toISOString();
  if ((m = /vor\s+(\d+)\s*st/.exec(t))) return new Date(now - m[1] * 3600000).toISOString();
  if ((m = /vor\s+(\d+)\s*tag/.exec(t))) return new Date(now - m[1] * 86400000).toISOString();
  if ((m = /(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\D+(\d{1,2}):(\d{2}))?/.exec(t)))
    return new Date(Number(m[3]), m[2] - 1, Number(m[1]), Number(m[4] || 12), Number(m[5] || 0)).toISOString();
  return null;
}

function parseNews(html, now) {
  const items = new Map();
  const re = /href="\/([a-z0-9-]+)_(\d+)\/([a-z0-9-]+-\d+)\/"[^>]*>([\s\S]{0,400}?)<\/a>/g;
  let m;
  while ((m = re.exec(html))) {
    const url = LI + '/' + m[1] + '_' + m[2] + '/' + m[3] + '/';
    const text = decode(m[4]);
    let it = items.get(url);
    if (!it) {
      it = { url, slug: m[1], title: '', at: null, when: '', n: Number((/-(\d+)$/.exec(m[3]) || [])[1]) || 0 };
      items.set(url, it);
    }
    // längster Linktext ist die Überschrift (der kürzere ist der Spielername)
    if (text.length > it.title.length && !/^\d+$/.test(text)) it.title = text;
    if (!it.at) {
      const tail = html.slice(m.index, m.index + 1500);
      const t = /<small class="float-start">([^<]{2,40})<\/small>/.exec(tail);
      if (t) {
        it.at = agoToIso(t[1], now);
        it.when = t[1].trim();
      }
      // Spielerseiten: <div class="news_column_mid ..."><span>27.10.2026 - 14:57</span>
      const d = /news_column_mid[^>]*>\s*<span>\s*(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s*-\s*(\d{1,2}):(\d{2}))?/.exec(tail.slice(0, 600));
      if (d) it.date = d[1].padStart(2, '0') + '.' + d[2].padStart(2, '0') + '.' + d[3] + (d[4] ? ', ' + d[4].padStart(2, '0') + ':' + d[5] + ' Uhr' : '');
    }
  }
  return [...items.values()].filter((x) => x.title.length > 8);
}

function newsAll() {
  return background('news', 15 * 60000, async () => {
    const now = Date.now();
    // Übersicht (neueste) + News-Seite jedes Vereins (je ca. 15 Meldungen der letzten Tage)
    const plan = await liGet('/bundesliga/spieltage/');
    const teams = [...new Set([...plan.matchAll(/\/bundesliga\/team\/([a-z0-9-]+)\/(\d+)\//g)].map((m) => m[1] + '/' + m[2]))];
    const pages = ['/bundesliga-news/uebersicht/'].concat(teams.map((t) => '/' + t + '/verein/news/'));
    const byUrl = new Map();
    let ok = 0;
    await mapLimit(pages, 4, async (p) => {
      try {
        for (const it of parseNews(await liGet(p), now)) {
          const old = byUrl.get(it.url);
          if (!old || (!old.at && it.at)) byUrl.set(it.url, it);
        }
        ok++;
      } catch (e) {
        console.error('[ligainsider] ' + p + ': ' + e.message);
      }
    });
    if (!ok) throw new Error('Keine News-Seite geladen');
    const items = [...byUrl.values()].sort((a, b) => b.n - a.n);
    return { items, at: new Date(now).toISOString() };
  }, 9000);
}

async function news(kb, env) {
  const league = await getLeague(kb, env);
  const ov = await overview(kb, env, null);
  const owner = {};
  const meta = {};
  for (const m of ov.managers) {
    for (const id of m.lineup.concat(m.bench || [])) {
      if (!id) continue;
      (owner[id] = owner[id] || []).push(m.name);
      meta[id] = ov.players[id] || {};
    }
  }
  const ids = Object.keys(owner);
  const [li, names] = [await newsAll(), await namesOf(kb, league, ids, meta)];
  if (!li) return { items: [], ready: false, updatedAt: new Date().toISOString() };
  const find = finder([...new Set(li.items.map((x) => x.slug))]);
  const bySlug = {};
  for (const id of ids) {
    const slug = find(names[id]);
    if (slug) bySlug[slug] = id;
  }
  const items = li.items
    .filter((x) => bySlug[x.slug])
    .map((x) => {
      const id = bySlug[x.slug];
      const n = names[id];
      return {
        title: x.title,
        url: x.url,
        at: x.at,
        when: x.when || null,
        date: x.date || null,
        player: ((n.first ? n.first + ' ' : '') + n.last).trim() || (meta[id] && meta[id].name) || '',
        playerId: id,
        pos: POS[meta[id] && meta[id].pos] || null,
        managers: owner[id],
      };
    });
  return { items, ready: true, source: 'LigaInsider', fetchedAt: li.at, updatedAt: new Date().toISOString() };
}

// ---------------------------------------------------------------- Marktwerte der letzten 7 Tage
//
// Teamwert ±7 T  = Teamwert jetzt − Teamwert vor 7 Tagen (Kader von damals, Marktwerte von damals)
// Transferplus   = Teamwert ±7 T − Käufe + Verkäufe in den 7 Tagen
//                = Marktwertgewinn der gehaltenen Spieler + Gewinn aus Käufen/Verkäufen in der Woche
// Marktwertverlauf: /v4/competitions/{cid}/players/{pid}/marketvalue/92 → it[{dt: Tage seit 1970, mv}]

const DAY_MS = 86400000;

function mvHistory(kb, league, pid) {
  return cached('mvh:' + pid, mvTtl, async () => {
    const r = await kb.get('/v4/competitions/' + league.cid + '/players/' + encodeURIComponent(pid) + '/marketvalue/92');
    return (r.it || []).map((x) => [Number(x.dt), Number(x.mv) || 0]).sort((a, b) => a[0] - b[0]);
  });
}
function mvAt(hist, day) {
  let v = null;
  for (const [d, mv] of hist) {
    if (d > day) break;
    v = mv;
  }
  return v == null && hist.length ? hist[0][1] : v || 0;
}

// Zeitraum: Anpfiff des letzten Spieltags (meist Fr 20:30) bis Anpfiff des aktuellen Spieltags.
// Marktwerte ändern sich nachts gegen 22 Uhr, der Tageswert gilt also zum Anpfiff am Abend.
function windowFromMatchdays(md) {
  const starts = (md.it || [])
    .map((g) => ({
      day: num(g.day),
      ko: Math.min(...(g.it || []).map((m) => Date.parse(m.dt || '') || Infinity)),
    }))
    .filter((x) => x.day && Number.isFinite(x.ko) && x.ko <= Date.now())
    .sort((a, b) => a.ko - b.ko);
  if (starts.length < 2) return null;
  const cur = starts[starts.length - 1];
  const prev = starts[starts.length - 2];
  return { from: prev.ko, to: cur.ko, fromDay: prev.day, toDay: cur.day };
}

function values(kb, env) {
  return background('values3', 30 * 60000, async () => {
    const league = await getLeague(kb, env);
    const md = await matchdays(kb, league);
    const win = windowFromMatchdays(md);
    if (!win) throw new Error('Noch keine zwei Spieltage gestartet');
    const rk = await cached('rk:' + league.id + ':' + num(md.day), 20000, () =>
      kb.get('/v4/leagues/' + league.id + '/ranking', { dayNumber: num(md.day) }),
    );
    const t0 = win.from, t1 = win.to;
    // Kickbase-Eintrag mit dt = D gilt ab dem Update am Abend von Tag D (~22 Uhr dt. Zeit, 21 Uhr UTC)
    const d0 = mvDay(t0), d1 = mvDay(t1);
    let gaps = 0;
    const rows = await mapLimit(rk.us || [], 2, async (u) => {
      const uid = String(u.i);
      const [sq, txs] = await Promise.all([
        cached('sq:' + league.id + ':' + uid, 5 * 60000, () => kb.get('/v4/leagues/' + league.id + '/managers/' + uid + '/squad')),
        transfersOf(kb, league, uid),
      ]);
      const ids = new Set((sq.it || []).map((p) => String(p.pi)));
      const inWin = txs.filter((x) => { const t = Date.parse(x.date); return t > t0 && t <= t1; });
      const cands = new Set([...inWin.map((x) => x.pid)]);
      for (const pid of ids) cands.add(pid);
      for (const x of txs) cands.add(x.pid);
      let teamValue = 0, total = 0, trading = 0, kept = 0, keptCount = 0;
      await mapLimit([...cands], 4, async (pid) => {
        const at0 = owned(txs, ids, pid, t0);
        const at1 = owned(txs, ids, pid, t1);
        const mine = inWin.filter((x) => x.pid === pid).sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
        if (!at0 && !at1 && !mine.length) return;
        let hist;
        try {
          hist = await mvHistory(kb, league, pid);
        } catch (e) {
          gaps++;
          return;
        }
        const mv0 = mvAt(hist, d0), mv1 = mvAt(hist, d1);
        // Gewinn dieses Spielers im Zeitraum: Start = Marktwert (oder Kaufpreis), Ende = Marktwert (oder Verkaufspreis)
        let gain = 0;
        let cur = at0 ? mv0 : null;
        for (const x of mine) {
          if (x.kind === 'buy') cur = x.price;
          else {
            gain += x.price - (cur == null ? x.price : cur);
            cur = null;
          }
        }
        if (at1) {
          gain += mv1 - (cur == null ? mv1 : cur);
          teamValue += mv1;
        }
        total += gain;
        if (at0 && at1 && !mine.length) {
          kept += gain;
          keptCount++;
        } else trading += gain;
      });
      return {
        id: uid,
        name: String(u.n || u.unm || '').trim(),
        teamValue,
        total,
        kept,
        keptCount,
        trading,
        transfers: inWin.length,
      };
    });
    rows.sort((a, b) => b.total - a.total);
    return {
      from: new Date(t0).toISOString(),
      to: new Date(t1).toISOString(),
      fromDay: win.fromDay,
      toDay: win.toDay,
      managers: rows,
      complete: gaps === 0,
      updatedAt: new Date().toISOString(),
    };
  }, 20000);
}

async function raw(kb, env, url) {
  if (!env.DEBUG_KEY || url.searchParams.get('debug') !== String(env.DEBUG_KEY)) {
    throw new HttpError(403, '/api/raw ist nur mit DEBUG_KEY freigeschaltet (?debug=...).');
  }
  let path = String(url.searchParams.get('path') || '');
  if (path.includes('{league}') || path.includes('{cid}')) {
    const league = await getLeague(kb, env);
    path = path.split('{league}').join(league.id).split('{cid}').join(league.cid);
  }
  if (!/^\/v4\/[A-Za-z0-9_\-/]+$/.test(path)) {
    throw new HttpError(400, 'path muss mit /v4/ beginnen, z. B. /v4/leagues/{league}/ranking');
  }
  const params = {};
  for (const [k, v] of url.searchParams) if (!['path', 'debug', 'key'].includes(k)) params[k] = v;
  return kb.get(path, params);
}

// ---------------------------------------------------------------- HTTP

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    },
  });
}

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex',
    },
  });
}

function authorized(url, request, env) {
  if (!env.ACCESS_KEY) return true;
  const given = String(url.searchParams.get('key') || request.headers.get('x-access-key') || '');
  const want = String(env.ACCESS_KEY);
  if (given.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= given.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'x-access-key, content-type', 'access-control-allow-methods': 'GET, POST' },
        });
      }
      if (path === '/api/calibrate' && request.method === 'POST') {
        if (!env.ACCESS_KEY || !authorized(url, request, env)) return json({ error: 'Schlüssel falsch.' }, 403);
        return json(await calibrate(new Kickbase(env), env, request));
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'Nur GET.' }, 405);
      if (path === '/favicon.ico') return new Response(null, { status: 204 });
      if (path === '/robots.txt') return new Response('User-agent: *\nDisallow: /\n', { headers: { 'content-type': 'text/plain' } });

      // Seite + Live-Daten sind öffentlich. Interne Endpunkte nur mit ACCESS_KEY (ohne Key: gesperrt).
      if (ADMIN.has(path) && (!env.ACCESS_KEY || !authorized(url, request, env))) {
        return json({ error: 'Gibt es nicht.' }, 404);
      }

      const kb = new Kickbase(env);
      const day = url.searchParams.get('day');
      switch (path) {
        case '/':
          return html(PAGE);
        case '/api/live':
          return json(await liveAll(kb, env, day));
        case '/api/overview':
          if (url.searchParams.get('fresh') === '1') {
            const lg = await getLeague(kb, env);
            dropIfOlder('md:' + lg.cid, 5000);
            const d = parseDay(day);
            for (const k of memo.keys()) if (k.startsWith('rk:' + lg.id + ':') && (!d || k.endsWith(':' + d))) dropIfOlder(k, 5000);
          }
          return json(await overview(kb, env, day));
        case '/api/players':
          return json(await playersEndpoint(kb, env, url));
        case '/api/market':
          return json(await market(kb, env));
        case '/api/manager':
          return json(await managerFile(kb, env, url));
        case '/api/news':
          return json(await news(kb, env));
        case '/api/playernews':
          return json(await playerNews(kb, env, url));
        case '/api/trades':
          return json(await dailyBalance(kb, env, url.searchParams.get('fresh') === '1'));
        case '/api/values': {
          const v = await values(kb, env);
          return json(v || { managers: [], ready: false });
        }
        case '/api/leagues': {
          const sel = await kb.get('/v4/leagues/selection');
          return json({ leagues: (sel.it || []).map((l) => ({ id: str(l.i), name: l.n, competitionId: str(l.cpi) })) });
        }
        case '/api/raw':
          return json(await raw(kb, env, url));
        default:
          return json({ error: 'Gibt es nicht. Probier / oder /api/live.' }, 404);
      }
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      const msg = (e && e.message) || String(e);
      console.error('[' + path + '] ' + status + ': ' + msg);
      // Öffentlich keine Details (Ligen, Login-Probleme) – die stehen in den Logs
      if (ADMIN.has(path) || path === '/api/calibrate' || status === 400) return json({ error: msg }, status);
      return json({ error: 'Kickbase-Daten sind gerade nicht abrufbar. Versuch es gleich nochmal.' }, status >= 500 ? 502 : status);
    }
  },
};

const ADMIN = new Set(['/api/leagues', '/api/raw']);

// ---------------------------------------------------------------- Seiten


// Hinweis: Im Seiten-Code keine Backticks und kein Dollar-Klammer-Muster verwenden (Template-String).
const PAGE = String.raw`<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<meta name="theme-color" content="#0e1a2e">
<title>Bousching Live</title>
<link rel="icon" href="data:,">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@62..125,400..800&family=Doto:wght@900&display=swap">
<style>
:root{
  --bg:#f2f4f8;--surface:#ffffff;--ink:#131c2e;--muted:#5d6779;--line:#dce1ea;--chip:#e5e9f1;
  --board:#13294b;--board-ink:#ffe7a8;--live:#b25600;--minus:#c62f2f;--plus:#16775a;--focus:#1f5fd6;--warn:#8a6a00;
  color-scheme:light;
}
@media (prefers-color-scheme: dark){
  :root:not([data-theme="light"]){
    --bg:#0e1420;--surface:#171f2e;--ink:#e9edf4;--muted:#93a0b5;--line:#263042;--chip:#1d2637;
    --board:#1b3560;--board-ink:#ffe7a8;--live:#ffb347;--minus:#ff7d70;--plus:#6fd1a8;--focus:#8fb4ff;--warn:#f0c75e;
    color-scheme:dark;
  }
}
:root[data-theme="dark"]{
  --bg:#0e1420;--surface:#171f2e;--ink:#e9edf4;--muted:#93a0b5;--line:#263042;--chip:#1d2637;
  --board:#1b3560;--board-ink:#ffe7a8;--live:#ffb347;--minus:#ff7d70;--plus:#6fd1a8;--focus:#8fb4ff;--warn:#f0c75e;
  color-scheme:dark;
}
*{box-sizing:border-box}
[hidden]{display:none!important}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:400 16px/1.4 "Archivo",system-ui,-apple-system,"Segoe UI",sans-serif;font-variant-numeric:tabular-nums}
button{font:inherit;color:inherit}
.wrap{max-width:560px;margin:0 auto;padding-left:max(16px, env(safe-area-inset-left, 0px));padding-right:max(16px, env(safe-area-inset-right, 0px));padding-bottom:calc(28px + env(safe-area-inset-bottom, 0px))}
body::before{content:"";position:fixed;inset:0 0 auto;height:env(safe-area-inset-top, 0px);z-index:10;background:var(--bg)}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px;border-radius:6px}

.top{display:flex;align-items:flex-end;justify-content:space-between;gap:12px;padding:22px 0 14px}
.top h1{margin:0;font-weight:800;font-stretch:72%;font-size:30px;line-height:1;letter-spacing:.01em;-webkit-touch-callout:none;-webkit-user-select:none;user-select:none}
.dayline{display:flex;align-items:center;gap:2px;margin:6px 0 0 -8px;color:var(--muted);font-size:15px}
.dayline button{border:0;background:none;cursor:pointer;width:36px;height:36px;border-radius:8px;font-size:22px;line-height:1;color:var(--ink)}
.dayline button:disabled{opacity:.25;cursor:default}
.status{border:0;cursor:pointer;display:inline-flex;align-items:center;gap:8px;padding:9px 13px;border-radius:999px;background:var(--chip);font-size:13px;color:var(--muted);white-space:nowrap}
.status .dot{width:8px;height:8px;border-radius:50%;background:var(--muted)}
.is-live .status .dot{background:var(--live);animation:pulse 2s infinite}
.busy .status .dot{opacity:.45}
.status.bad{color:var(--minus)}
.status.bad .dot{background:var(--minus);animation:none}
@keyframes pulse{0%{box-shadow:0 0 0 0 rgba(255,179,71,.65)}70%{box-shadow:0 0 0 9px rgba(255,179,71,0)}100%{box-shadow:0 0 0 0 rgba(255,179,71,0)}}

.demo{margin:0 0 12px;padding:10px 13px;border-radius:10px;background:var(--board);color:var(--board-ink);font-size:14px;line-height:1.35}
.error{margin:0 0 12px;padding:10px 13px;border-radius:10px;border:1px solid var(--minus);color:var(--minus);font-size:14px}

.matches{display:flex;gap:8px;overflow-x:auto;margin:0 -16px;padding:2px 16px 14px;scroll-snap-type:x proximity;scrollbar-width:none}
.matches::-webkit-scrollbar{display:none}
.match{flex:0 0 auto;scroll-snap-align:start;display:grid;grid-template-columns:auto auto auto;column-gap:8px;align-items:center;justify-items:center;padding:8px 12px 7px;border-radius:10px;background:var(--surface);border:1px solid var(--line)}
.match .t{font-weight:700;font-stretch:78%;font-size:14px}
.match .score{font-family:"Doto","Archivo",monospace;font-weight:900;font-size:21px;line-height:1}
.match .sub{grid-column:1/-1;font-size:12px;color:var(--muted);margin-top:2px}
.match.live{border-color:var(--live)}
.match.live .score,.match.live .sub{color:var(--live)}
.match.upcoming .score{color:var(--muted)}

.tabs{position:sticky;top:env(safe-area-inset-top, 0px);z-index:5;display:flex;gap:4px;padding:8px 0;background:var(--bg)}
.tabs button{flex:1;border:0;background:none;cursor:pointer;padding:10px 0;border-radius:10px;font-weight:700;font-size:15px;color:var(--muted)}
.tabs button[aria-selected="true"]{background:var(--surface);color:var(--ink);box-shadow:inset 0 0 0 1px var(--line)}

.managers,.players,.events,.ticker,.news{list-style:none;margin:0;padding:0}
.mgr{border-bottom:1px solid var(--line)}
.mrow{border:0;background:none;cursor:pointer;width:100%;text-align:left;display:grid;grid-template-columns:30px 1fr auto;align-items:center;gap:10px;padding:14px 0}
.rank{font-weight:800;font-stretch:75%;font-size:19px;color:var(--muted);text-align:center}
.who{min-width:0}
.name{display:block;font-weight:700;font-size:17px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tag{display:inline-block;font-size:11px;font-weight:800;padding:1px 7px;border-radius:999px;background:var(--board);color:var(--board-ink);vertical-align:2px}
.meta{display:flex;flex-wrap:wrap;gap:2px 12px;font-size:13px;color:var(--muted);margin-top:2px}
.meta .up{color:var(--plus);font-weight:700}
.meta .down{color:var(--minus);font-weight:700}
.board{font-family:"Doto","Archivo",monospace;font-weight:900;font-size:30px;line-height:1;color:var(--board-ink);background:var(--board);padding:8px 10px 6px;border-radius:8px;min-width:4.2ch;text-align:right;text-shadow:0 0 8px rgba(255,231,168,.35)}
.board.neg{color:#ff8a7a;text-shadow:0 0 8px rgba(255,138,122,.3)}
.board.flash{animation:flip 1s ease-out}
@keyframes flip{0%{background:var(--board-ink);color:var(--board)}35%{background:var(--board-ink);color:var(--board)}100%{background:var(--board);color:var(--board-ink)}}

.players{margin:0 0 14px;padding:2px 0;border-radius:12px;background:var(--surface);border:1px solid var(--line)}
.pl+.pl,.slot{border-top:1px solid var(--line)}
.prow{border:0;background:none;cursor:pointer;width:100%;text-align:left;display:grid;grid-template-columns:32px 1fr auto 50px;align-items:center;gap:8px;padding:9px 12px}
.pos{font-size:12px;font-weight:700;color:var(--muted)}
.pname{min-width:0}
.pname .n{display:block;font-weight:600;font-stretch:90%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pmeta{display:flex;flex-wrap:wrap;align-items:center;gap:1px 8px;font-size:13px;color:var(--muted);min-height:18px}
.club{font-weight:700;font-stretch:80%;letter-spacing:.02em}
.k{white-space:nowrap}
.k small{font-size:11px;color:var(--muted);margin-left:1px}
.k b{font-size:10px;font-weight:800;color:var(--minus);margin-left:1px}
.k-in{color:var(--plus);font-weight:800}
.k-out{color:var(--minus);font-weight:800}
.st{font-size:13px;color:var(--muted);text-align:right;white-space:nowrap}
.st.live{color:var(--live);font-weight:800}
.pts{font-weight:800;font-size:16px;text-align:right}
.pts.neg{color:var(--minus)}
.pts.zero{color:var(--muted);font-weight:600}
.pl.upcoming .n{color:var(--muted)}
.slot{padding:9px 12px;font-size:13px;color:var(--muted)}
.detail{padding:0 12px 12px 52px;font-size:13px}
.dinfo{display:flex;flex-wrap:wrap;align-items:center;gap:4px 14px;color:var(--muted);margin:0 0 8px}
.dinfo b{color:var(--ink);font-weight:700}
.dinfo button{margin-left:auto;border:1px solid var(--line);background:var(--bg);border-radius:999px;padding:3px 10px;font-size:12px;font-weight:700;cursor:pointer;color:var(--ink)}
.events{font-size:13px}
.events li{display:grid;grid-template-columns:34px 1fr 40px;gap:8px;align-items:baseline;padding:4px 0;border-top:1px dashed var(--line)}
.events li:first-child{border-top:0}
.events .tm{text-align:right;font-weight:800;color:var(--muted)}
.events .te{display:flex;flex-wrap:wrap;gap:2px 10px;min-width:0;color:var(--muted)}
.events .ev b{color:var(--plus);font-weight:700}
.events .ev b.neg{color:var(--minus)}
.events .ev.big{color:var(--ink);font-weight:700}
.events .tr{text-align:right;font-weight:700;color:var(--ink)}
.events.sum li{grid-template-columns:34px 1fr auto}
.events .ec{text-align:right;font-weight:700;color:var(--muted)}
.events .ep{text-align:right;color:var(--ink);font-weight:700}
.events .ep.neg{color:var(--minus)}
.evhead{display:grid;grid-template-columns:34px 1fr 40px;gap:8px;font-size:11px;color:var(--muted);padding-bottom:2px}
.evhead span:last-child{text-align:right}
.noev{margin:0;color:var(--muted)}
.s11{display:inline-flex;align-items:center;gap:4px;font-size:12px;font-weight:700;white-space:nowrap}
.s11::before{content:"";width:7px;height:7px;border-radius:50%;background:currentColor}
.s11.ok{color:var(--plus)}
.s11.warn{color:var(--warn)}
.s11.alt{color:var(--live)}
.s11.bad{color:var(--minus)}
.meta .prog{color:var(--ink)}
.news li{padding:12px 0;border-bottom:1px solid var(--line)}
.news li.empty{color:var(--muted);border:0}
.news a{color:var(--ink);text-decoration:none;font-weight:700;font-size:16px;line-height:1.3;display:block}
.news a:hover{text-decoration:underline}
.news .nm{display:flex;flex-wrap:wrap;gap:2px 10px;margin-top:4px;font-size:13px;color:var(--muted)}
.news .nm .who{color:var(--ink);font-weight:600}
.news .nm .mg{padding:0 7px;border-radius:999px;background:var(--chip);color:var(--ink);font-size:12px;font-weight:700}
.newsnote{font-size:12px;color:var(--muted);margin:10px 0 0}
.values{margin-top:26px}
#trange,#vrange{margin:0 0 8px}
.values h2{margin:0 0 8px;font-size:19px;font-weight:800;font-stretch:78%}
.vwrap{overflow-x:auto;border:1px solid var(--line);border-radius:12px;background:var(--surface)}
.vt{width:100%;border-collapse:collapse;font-size:13px}
.vt th{font-size:12px;font-weight:700;color:var(--muted);text-align:right;padding:9px 7px 6px;white-space:nowrap}
.vt th:first-child,.vt td:first-child{text-align:left}
.vt td{padding:9px 7px;border-top:1px solid var(--line);text-align:right;white-space:nowrap}
.vt td:first-child{font-weight:700;max-width:9em;overflow:hidden;text-overflow:ellipsis}
.vt td.plus{color:var(--plus);font-weight:700}
.vt td.minus{color:var(--minus);font-weight:700}
.vt td.big{font-size:15px;font-weight:800}
.vt .vempty{text-align:left;color:var(--muted)}
.vt small{display:block;font-size:11px;font-weight:400;color:var(--muted)}
.tt tr.trow{cursor:pointer}
.tt tr.trow.has .tn::after{content:" ▸";color:var(--muted);font-size:11px}
.tt tr.trow.has.open .tn::after{content:" ▾"}
.tt tr.tlist td{padding:0 7px 10px;border-top:0;text-align:left;white-space:normal}
.tt .tl{list-style:none;margin:0;padding:0;display:grid;gap:4px;font-size:13px}
.tt .tl li{display:grid;grid-template-columns:44px 1fr auto;gap:8px;align-items:baseline}
.tt .tl .tm{color:var(--muted);font-variant-numeric:tabular-nums}
.tt .tl b{font-weight:700}
.meta .trd{font-weight:600}
.meta .trd.plus,.tt .tl .plus{color:var(--plus)}
.meta .trd.minus,.tt .tl .minus{color:var(--minus)}
.tt .tl small{display:block}
.tt .tl .g{font-weight:700;white-space:nowrap}

.ticker li{display:grid;grid-template-columns:38px 30px 1fr auto;align-items:center;gap:8px;padding:12px 0;border-bottom:1px solid var(--line)}
.ticker li.empty{display:block;color:var(--muted);border:0}
.tmin{font-weight:800;color:var(--muted);text-align:right}
.ticon{font-size:19px;text-align:center}
.twho{min-width:0}
.twho .n{font-weight:700}
.twho .club{font-size:13px;color:var(--muted);margin-left:4px}
.twho .m{display:block;font-size:13px;color:var(--muted)}
.tp{font-weight:800}
.tp.neg{color:var(--minus)}

.note{color:var(--muted);font-size:15px;padding:18px 0 0;margin:0}
footer{color:var(--muted);font-size:12px;padding:28px 0 0}
.meta .benchsum{color:var(--ink);font-weight:600}
.benchhead{display:flex;justify-content:space-between;align-items:baseline;margin:2px 0 6px;padding:0 12px;font-size:13px;font-weight:700;color:var(--muted)}
.benchhead .bsum{color:var(--ink)}
.benchhead .bsum.neg{color:var(--minus)}
.swap{margin:0 0 8px;padding:8px 12px;border-radius:10px;background:var(--chip);font-size:14px}
.players.bench{opacity:.82}
.mrow{-webkit-touch-callout:none;-webkit-user-select:none;user-select:none;position:relative}
body.egg-open{overflow:hidden}
.egg{position:fixed;inset:0;z-index:50;display:flex;align-items:flex-end;justify-content:center;background:rgba(6,10,20,.55)}
.egg-sheet{width:100%;max-width:560px;max-height:88vh;overflow:auto;background:var(--surface);color:var(--ink);border-radius:18px 18px 0 0;padding:16px max(16px, env(safe-area-inset-right, 0px)) calc(24px + env(safe-area-inset-bottom, 0px)) max(16px, env(safe-area-inset-left, 0px));box-shadow:0 -8px 30px rgba(0,0,0,.25)}
.egg-top{display:flex;justify-content:space-between;align-items:center;gap:12px;position:sticky;top:-16px;background:var(--surface);padding:4px 0 8px}
.egg-top h2{margin:0;font-size:22px;font-weight:800;font-stretch:75%}
#egg-close{border:0;background:var(--chip);width:36px;height:36px;border-radius:50%;font-size:22px;line-height:1;cursor:pointer}
.egg-hero{display:flex;flex-direction:column;align-items:flex-start;gap:6px;margin:6px 0 14px}
.egg-label{font-size:13px;color:var(--muted)}
.egg-money{font-family:"Doto","Archivo",monospace;font-weight:900;font-size:clamp(22px,7.5vw,34px);max-width:100%;line-height:1;color:var(--board-ink);background:var(--board);padding:10px 12px 8px;border-radius:10px}
.egg-money.neg{color:#ff9a8c}
.egg h3{margin:18px 0 6px;font-size:15px}
.egg-calc,.egg-tx{list-style:none;margin:0;padding:0}
.egg-calc li{display:flex;justify-content:space-between;gap:12px;padding:7px 0;border-bottom:1px solid var(--line);font-size:14px}
.egg-calc li span:first-child{color:var(--muted);min-width:0}
.egg-calc li span:last-child{font-weight:700;white-space:nowrap}
.egg .plus{color:var(--plus)}
.egg .minus{color:var(--minus)}
.egg-note{margin:8px 0 0;font-size:13px;color:var(--muted)}
.egg-tx li{display:grid;grid-template-columns:44px 1fr auto;gap:8px;align-items:center;padding:7px 0;border-bottom:1px solid var(--line);font-size:14px}
.tx-d{color:var(--muted);font-size:13px}
.tx-n{min-width:0;font-weight:600}
.tx-n small{display:block;font-weight:400;font-size:12px;color:var(--muted)}
.egg-tx li span:last-child{font-weight:700;white-space:nowrap}
.egg-facts{margin-top:12px}
.egg-tx.mk li{grid-template-columns:34px 1fr auto}
.egg-tx.mk li.mk-item{display:block;padding:0}
.mk-row{border:0;background:none;cursor:pointer;width:100%;text-align:left;display:grid;grid-template-columns:1fr auto;gap:8px;align-items:center;padding:9px 0;font-size:14px}
.mk-row .s11{margin-top:3px}
.s11.none{color:var(--muted);font-weight:600}
.mk-tr{display:block;font-size:12px;color:var(--muted);margin-top:2px}
.mk-tr b.plus{color:var(--plus)}
.mk-tr b.minus{color:var(--minus)}
.mk-news{padding:0 0 12px 0;font-size:13px;color:var(--muted)}
.mk-news ul{list-style:none;margin:0;padding:0;display:grid;gap:8px}
.egg-tx.mk .mk-news li{display:block;padding:0;border:0}
.mk-tr b{white-space:nowrap}
.mk-row .s11{display:flex;width:max-content}
.mk-news a{color:var(--ink);font-weight:600;text-decoration:none}
.mk-news a:hover{text-decoration:underline}
.mk-news small{display:block;font-size:12px;color:var(--muted)}
.mk-n{font-family:"Doto","Archivo",monospace;font-weight:900;font-size:22px;color:var(--muted);text-align:center}
.mk-n.hot{color:var(--live)}
.mk-p{text-align:right;font-weight:700;white-space:nowrap}
.mk-p small{display:block;font-weight:400;font-size:12px;color:var(--muted)}
.egg-debt{margin-top:10px;border-top:2px solid var(--line)}
.egg-fix{margin-top:22px;font-size:14px}
.egg-fix summary{cursor:pointer;color:var(--muted)}
.egg-fix form{display:grid;gap:6px;margin-top:10px}
.egg-fix label{font-size:13px;color:var(--muted)}
.egg-fix input{font:inherit;color:var(--ink);background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:9px 10px;width:100%}
.egg-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:6px}
.egg-actions button{font:inherit;font-weight:700;border:0;border-radius:8px;padding:9px 14px;cursor:pointer;background:var(--board);color:var(--board-ink)}
.egg-actions #egg-reset{background:var(--chip);color:var(--ink)}
@media (prefers-reduced-motion: reduce){*{animation:none!important}}
</style>
</head>
<body>
<div class="wrap">
  <header class="top">
    <div>
      <h1 id="league">Live</h1>
      <div class="dayline">
        <button type="button" id="prev" aria-label="Vorheriger Spieltag">‹</button>
        <span id="day">Spieltag</span>
        <button type="button" id="next" aria-label="Nächster Spieltag">›</button>
      </div>
    </div>
    <button type="button" class="status" id="status" title="Jetzt aktualisieren"><span class="dot" aria-hidden="true"></span><span id="stamp">Lädt …</span></button>
  </header>
  <p class="demo" id="demo" hidden>Demo mit erfundenen Daten. Nach dem Deploy siehst du hier deine echte Liga.</p>
  <p class="error" id="error" hidden></p>
  <div class="matches" id="matches" aria-label="Spiele des Spieltags"></div>
  <div class="tabs" role="tablist">
    <button type="button" role="tab" id="tab-table" aria-selected="true" aria-controls="tablebox">Tabelle</button>
    <button type="button" role="tab" id="tab-ticker" aria-selected="false" aria-controls="ticker">Ticker</button>
    <button type="button" role="tab" id="tab-news" aria-selected="false" aria-controls="newsbox">News</button>
  </div>
  <div id="tablebox" role="tabpanel" aria-labelledby="tab-table">
    <ol class="managers" id="table"></ol>
    <section class="values" id="trades" aria-labelledby="trades-h">
      <h2 id="trades-h">Tagesbilanz</h2>
      <p class="newsnote" id="trange"></p>
      <div class="vwrap"><table class="vt tt"><thead><tr><th>Manager</th><th>Trading</th><th>Marktwert</th><th>Gesamt</th></tr></thead><tbody id="tbody"><tr><td colspan="4" class="vempty">Lädt …</td></tr></tbody></table></div>
      <p class="newsnote">Trading: Gewinn oder Verlust mit Spielern, die seit 22 Uhr gekauft oder verkauft wurden. Marktwert: Änderung der übrigen Spieler im Kader, darunter der Anteil der aufgestellten Elf. Beträge in Mio. €. Tippe auf einen Manager für seine Transfers.</p>
    </section>
    <section class="values" id="values" aria-labelledby="values-h">
      <h2 id="values-h">Marktwerte, Spieltag zu Spieltag</h2>
      <p class="newsnote" id="vrange"></p>
      <div class="vwrap"><table class="vt"><thead><tr><th>Manager</th><th>Teamwert</th><th>Kader-Plus</th><th>Trading</th></tr></thead><tbody id="vbody"><tr><td colspan="4" class="vempty">Lädt …</td></tr></tbody></table></div>
      <p class="newsnote">Teamwert: Marktwert des Kaders zum Anpfiff des aktuellen Spieltags. Kader-Plus: was alle Spieler, die man im Zeitraum hatte, an Wert gewonnen haben, inklusive Gewinn aus Verkäufen (Startwert = Marktwert zum letzten Anpfiff oder Kaufpreis). Trading: dasselbe ohne die Spieler, die man die ganze Zeit behalten hat, also nur Käufe und Verkäufe. Beträge in Mio. €.</p>
    </section>
  </div>
  <ol class="ticker" id="ticker" role="tabpanel" aria-labelledby="tab-ticker" hidden></ol>
  <div id="newsbox" role="tabpanel" aria-labelledby="tab-news" hidden>
    <ul class="news" id="news"><li class="empty">Lädt News …</li></ul>
    <p class="newsnote">Meldungen von LigaInsider zu Spielern aus euren Kadern. Ein Tipp öffnet den Artikel auf ligainsider.de.</p>
  </div>
  <p class="note" id="note" hidden></p>
  <footer>Live-Punkte über die inoffizielle Kickbase-API. Tippe auf einen Manager für seine Elf, auf einen Spieler für alle Punkte-Ereignisse. Startelf-Prognose: LigaInsider, „fest“ erst wenn Kickbase die offizielle Aufstellung hat. Punkte-Prognose: selbst gerechnet. Vor dem Spiel aus Basisleistung ohne Tore, erwarteten Spielminuten, Gegner pro Position, Tor-/Vorlagenquote, Elfmetern, Karten-Risiko, Heim/Auswärts, Ergebnis- und Zu-Null-Wahrscheinlichkeit, Startelf-Chance und Verletzung; im Spiel bisherige Punkte + Leistung für seine Restzeit + Sieg/Niederlage (±15) und Zu Null, gerechnet ab dem aktuellen Spielstand.</footer>
  <div class="egg" id="egg" hidden role="dialog" aria-modal="true" aria-labelledby="egg-title">
    <div class="egg-sheet">
      <div class="egg-top"><h2 id="egg-title">Akte</h2><button type="button" id="egg-close" aria-label="Schließen">×</button></div>
      <div id="egg-body"></div>
    </div>
  </div>
</div>
<noscript>Diese Seite braucht JavaScript.</noscript>
<script>
(function () {
  'use strict';
  var Q = new URLSearchParams(location.search);
  var KEY = Q.get('key') || '';
  var DEMO = window.__DEMO__ === true || Q.has('demo');
  var POS = { 1: 'TW', 2: 'ABW', 3: 'MF', 4: 'ST' };
  var POS_RANK = { TW: 1, ABW: 2, MF: 3, ST: 4 };
  var ORDER = { upcoming: 0, live: 1, done: 2 };
  var KIND = {
    goal: ['⚽', 'Tor'], owngoal: ['⚽', 'Eigentor'], assist: ['👟', 'Vorlage'],
    yellow: ['🟨', 'Gelbe Karte'], yellowred: ['🟨🟥', 'Gelb-Rote Karte'], red: ['🟥', 'Rote Karte'],
    'in': ['↑', 'Eingewechselt'], out: ['↓', 'Ausgewechselt']
  };
  var S = { day: Number(Q.get('day')) || null, ov: null, live: {}, at: {}, openM: {}, openP: {}, shown: {},
    tab: 'table', trades: null, tradesAt: 0, tradesBusy: false, trOpen: {}, sumP: {}, mk: null, mkOpen: {}, mkNews: {}, vals: null, valAt: 0, valBusy: false, news: null, newsAt: 0, newsBusy: false, busy: false, again: false, timer: 0, okAt: null, err: '', gen: 0, init: false };
  var Demo = DEMO ? makeDemo() : null;

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function pts(n) { return n == null ? '–' : (n < 0 ? '−' : '') + Math.abs(n).toLocaleString('de-DE'); }
  function delta(n) { return (n > 0 ? '+' : n < 0 ? '−' : '±') + Math.abs(n).toLocaleString('de-DE'); }
  function minute(m) { m = String(m == null ? '' : m); return /^\d+$/.test(m) ? m + '’' : m; }
  // Falls Kickbase keine Minute schickt: aus dem Anstoß schätzen (Pause 15 Min.)
  function estMinute(iso) {
    var ko = Date.parse(iso || ''); if (!ko) return '';
    var e = Math.floor((Date.now() - ko) / 60000);
    if (e < 0) return ''; if (e <= 45) return String(Math.max(1, e)); if (e <= 48) return '45+'; if (e < 63) return 'HZ';
    return e - 17 > 90 ? '90+' : String(e - 17);
  }
  function liveMin(m, iso) { var s = String(m == null ? '' : m); return s && s !== '0' ? minute(s) : minute(estMinute(iso)); }
  // Datum einer Meldung: festes Datum von LigaInsider, sonst aus "vor X Min." berechnet
  function when(it) {
    if (it.date) return it.date;
    var t = Date.parse(it.at || '');
    if (t) {
      var d = new Date(t), today = new Date();
      var hm = d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }) + ' Uhr';
      if (d.toDateString() === today.toDateString()) return 'heute, ' + hm;
      return d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' }) + ', ' + hm;
    }
    return it.when || '';
  }
  function ago(iso) {
    var t = Date.parse(iso || ''); if (!t) return '';
    var m = Math.round((Date.now() - t) / 60000);
    if (m < 1) return 'gerade eben'; if (m < 60) return 'vor ' + m + ' Min.';
    var h = Math.round(m / 60); if (h < 24) return 'vor ' + h + ' Std.';
    var d = Math.round(h / 24); return d === 1 ? 'gestern' : 'vor ' + d + ' Tagen';
  }
  var S11 = { sicher: ['Prognose: Startelf', 'ok'], wackelt: ['Prognose: Startelf wackelt', 'warn'], alternative: ['Prognose: nur Alternative', 'alt'], raus: ['Prognose: nicht in der Startelf', 'bad'] };
  var FIT = { 1: 'verletzt', 2: 'angeschlagen', 4: 'Aufbautraining', 8: 'Rotsperre' };
  function chance(p) {
    if (p.role === 'start') return 1;
    if (p.fc && !p.role) return p.fc.pStart;
    if (p.role === 'bench' || p.role === 'sub') return 0.15;
    if (p.status === 1 || p.status === 8) return 0;
    var f = { sicher: 1, wackelt: 0.65, alternative: 0.3, raus: 0.08 }[p.s11];
    if (f == null) f = 0.85;
    if (p.status === 2 || p.status === 4) f *= 0.8;
    return f;
  }
  // Erwartete Punkte: fertig = echte Punkte; live = bisher + Schnitt × Restspielzeit; offen = Schnitt × Startelf-Chance
  // Kickbase-Boni am Spielende (aus echten Spieldaten): Sieg +15, Niederlage −15, Remis 0.
  // Zu Null: TW 50, ABW 30 (voll), MF bis 20, ST bis 10 (anteilig nach Spielminuten).
  var CLEAN = { TW: 50, ABW: 30, MF: 20, ST: 10 };
  // Prognose mit Aufschlüsselung: fertig = echte Punkte;
  // live = bisher + Schnitt × Restzeit + Sieg/Niederlage und Zu-Null, falls es beim aktuellen Stand bleibt;
  // offen = Schnitt × Startelf-Chance.
  function forecast(p) {
    var avg = p.avg || 0;
    if (p.state === 'done') return { total: p.points, parts: null };
    if (p.state !== 'live') {
      if (p.fc) {
        var ps = chance(p), sub = p.fc.pSub;
        if (p.role === 'bench' || p.role === 'sub') { ps = 0; sub = Math.max(sub, 0.5); }
        return { total: ps * p.fc.eStart + (1 - ps) * sub * p.fc.eSub, parts: null };
      }
      return { total: avg * chance(p), parts: null };
    }
    if (!p.loaded) return { total: (p.fc ? p.fc.eStart : avg) * chance(p), parts: null };
    if (p.fc) avg = p.fc.perf; // Leistung über 90 Min. ohne Ergebnis-Boni
    var keys = p.keys || [];
    var kin = keys.filter(function (k) { return k.kind === 'in'; })[0];
    var kout = keys.filter(function (k) { return k.kind === 'out' || k.kind === 'red' || k.kind === 'yellowred'; })[0];
    var mn = parseInt(liveMin(p.minute, p.kickoff), 10);
    if (isNaN(mn)) mn = 45;
    var played = p.role !== 'bench' || !!kin;
    var left = Math.max(0, 90 - mn) / 90; // Restzeit des Spiels
    // Restzeit des Spielers: wer meist nach ~70 Min. raus muss, spielt wohl nicht bis zum Ende
    var usual = p.fc && p.fc.mins ? p.fc.mins : 90;
    var mine = kout ? 0 : !played ? left * 0.15 : Math.max(Math.max(0, usual - mn), (90 - mn) * 0.3) / 90;
    mine = Math.min(mine, left);
    var parts = { now: p.points, rest: avg * mine, result: 0, clean: 0, card: 0, score: null, live: !!p.fc };
    // Schon Gelb gesehen: Risiko Gelb-Rot (rund 9 % auf 90 Min., Kickbase −50 plus verlorene Restzeit)
    if (!kout && keys.some(function (k) { return k.kind === 'yellow'; })) parts.card = -0.09 * left * (50 + avg * mine * 0.5);
    if (played && p.gf != null && p.ga != null) {
      parts.score = p.gf + ':' + p.ga;
      var from = kin && kin.min != null ? kin.min : 0;
      var to = kout && kout.min != null ? kout.min : Math.max(mn, Math.min(90, usual));
      var share = p.pos === 'TW' || p.pos === 'ABW' ? 1 : Math.max(0, Math.min(1, (to - from) / 90));
      if (p.fc && p.fc.lf != null) {
        // Endstand aus aktuellem Stand + erwarteten Toren in der Restzeit (Poisson)
        var o = outcome(p.fc.lf * left, p.fc.la * left, p.gf, p.ga);
        parts.pw = o.win; parts.pd = o.draw; parts.pl = o.loss; parts.pcs = o.cs;
        parts.result = 15 * (o.win - o.loss);
        parts.clean = CLEAN[p.pos] ? CLEAN[p.pos] * share * o.cs : 0;
      } else {
        parts.result = p.gf > p.ga ? 15 : p.gf < p.ga ? -15 : 0;
        if (p.ga === 0 && CLEAN[p.pos]) parts.clean = Math.round(CLEAN[p.pos] * share);
      }
    }
    return { total: parts.now + parts.rest + parts.result + parts.clean + parts.card, parts: parts };
  }
  function outcome(l1, l2, g1, g2) {
    var pmf = function (l, k) { var f = Math.exp(-l); for (var i = 1; i <= k; i++) f *= l / i; return f; };
    var w = 0, d = 0, l = 0;
    for (var a = 0; a <= 8; a++) for (var b = 0; b <= 8; b++) {
      var pr = pmf(l1, a) * pmf(l2, b), x = g1 + a, y = g2 + b;
      if (x > y) w += pr; else if (x === y) d += pr; else l += pr;
    }
    return { win: w, draw: d, loss: l, cs: g2 > 0 ? 0 : Math.exp(-l2) };
  }
  function expected(p) {
    var f = forecast(p);
    p.expParts = f.parts;
    return f.total;
  }
  function hhmm(d) { return d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }); }
  function kickoff(iso) {
    var d = new Date(iso || '');
    if (isNaN(d)) return '';
    if (d.toDateString() === new Date().toDateString()) return hhmm(d);
    return d.toLocaleDateString('de-DE', { weekday: 'short' }).replace('.', '') + ' ' + hhmm(d);
  }
  function later(a, b) { return !a ? b : !b ? a : ORDER[a] >= ORDER[b] ? a : b; }
  function teamIndex(matches) {
    var t = {};
    matches.forEach(function (m) { if (m.home.id) t[m.home.id] = m; if (m.away.id) t[m.away.id] = m; });
    return t;
  }
  function sym(match, teamId) {
    if (!match || !teamId) return '';
    return match.home.id === teamId ? match.home.sym : match.away.sym;
  }

  function api(path, params) {
    if (DEMO) { try { return Promise.resolve(Demo.api(path, params || {})); } catch (e) { return Promise.reject(e); } }
    var u = new URL(path, location.href);
    Object.keys(params || {}).forEach(function (k) {
      var v = params[k];
      if (v != null && v !== '') u.searchParams.set(k, v);
    });
    if (KEY) u.searchParams.set('key', KEY);
    return fetch(u.toString(), { cache: 'no-store' }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) throw new Error(j.error || ('Server antwortet mit HTTP ' + r.status));
        return j;
      });
    });
  }

  // ---------------------------------------------------------- Laden

  function refresh(force) {
    if (S.busy) { S.again = true; return; }
    S.busy = true;
    clearTimeout(S.timer);
    var gen = S.gen;
    document.body.classList.add('busy');
    var fresh = S.fresh ? 1 : null;
    S.fresh = false;
    api('/api/overview', { day: S.day, fresh: fresh }).then(function (ov) {
      if (gen !== S.gen) return;
      if (!S.ov || S.ov.day !== ov.day || S.ov.league.id !== ov.league.id) { S.live = {}; S.at = {}; S.shown = {}; }
      S.ov = ov;
      S.day = ov.day;
      if (!S.init) {
        S.init = true;
      }
      render(false);
      return loadPlayers(due(ov, force), ov.day, gen, fresh);
    }).then(function () {
      if (gen === S.gen) { S.okAt = new Date(); S.err = ''; }
    }).catch(function (e) {
      if (gen === S.gen) S.err = (e && e.message) || 'Unbekannter Fehler';
    }).then(function () {
      S.busy = false;
      document.body.classList.remove('busy');
      if (S.again) { S.again = false; refresh(true); return; }
      loadTrades(!!fresh);
      render(true);
      schedule();
    });
  }

  // Welche Spieler brauchen frische Live-Daten?
  function due(ov, force) {
    var tm = teamIndex(ov.matches), now = Date.now(), live = [], rest = [];
    Object.keys(ov.players).forEach(function (id) {
      var meta = ov.players[id], m = meta.teamId ? tm[meta.teamId] : null, st = m ? m.state : null;
      var prev = S.live[id], age = now - (S.at[id] || 0);
      if (st === 'upcoming') {
        // ab 75 Min. vor Anpfiff nach der offiziellen Aufstellung fragen
        var ko = m && Date.parse(m.kickoff || '');
        if (ko && ko - now < 75 * 60000 && (force || age > 120000)) rest.push(id);
        return;
      }
      if (st === 'live') { if (force || age > 20000) live.push(id); return; }
      // Kurz nach Abpfiff kommen noch Boni und Korrekturen → 4 Std. nach Anstoß minütlich nachladen
      var recent = m && Date.parse(m.kickoff || '') && now - Date.parse(m.kickoff) < 4 * 3600000;
      if (!prev || prev.error || force || prev.state === 'live' || age > (recent ? 60000 : 600000)) { rest.push(id); return; }
      if (prev.state === 'upcoming' && prev.kickoff && Date.parse(prev.kickoff) <= now) rest.push(id);
    });
    return live.concat(rest);
  }

  function loadPlayers(ids, day, gen, fresh) {
    if (!ids.length) return Promise.resolve();
    var size = (S.ov && S.ov.batch) || 30, chunks = [], i = 0, failed = '';
    for (var k = 0; k < ids.length; k += size) chunks.push(ids.slice(k, k + size));
    function next() {
      if (i >= chunks.length || gen !== S.gen) return Promise.resolve();
      var chunk = chunks[i++];
      return api('/api/players', { ids: chunk.join(','), day: day, fresh: fresh }).then(function (r) {
        if (gen !== S.gen) return;
        var now = Date.now(), got = r.players || {};
        Object.keys(got).forEach(function (id) { S.live[id] = got[id]; S.at[id] = now; });
        render(false);
      }, function (e) { failed = e.message; }).then(next);
    }
    return Promise.all([next(), next()]).then(function () { if (failed) throw new Error(failed); });
  }

  function schedule() {
    clearTimeout(S.timer);
    if (document.hidden || !S.ov) return;
    var now = Date.now();
    var hot = S.ov.matches.some(function (m) {
      if (m.state === 'live') return true;
      var ko = Date.parse(m.kickoff || '');
      if (m.state === 'done' && ko && now - ko < 4 * 3600000) return true;
      return m.state === 'upcoming' && ko && ko - now < 15 * 60000 && now - ko < 3 * 3600000;
    });
    var wait = DEMO ? 60000 : S.err ? 60000 : hot ? 30000 : 300000;
    S.timer = setTimeout(function () { refresh(false); }, wait);
  }

  // ---------------------------------------------------------- Rechnen

  function standings() {
    var ov = S.ov, tm = teamIndex(ov.matches), current = ov.day === ov.currentDay;
    function row(id, slot) {
      var meta = ov.players[id] || {};
      var lv = S.live[id] && !S.live[id].error ? S.live[id] : null;
      var teamId = (lv && lv.teamId) || meta.teamId || null;
      var match = teamId ? tm[teamId] : null;
      var state = later(lv && lv.state, match && match.state) || 'upcoming';
      return {
        id: id, slot: slot, name: (lv && lv.name) || meta.name || ('Spieler ' + id),
        pos: POS[meta.pos] || '', team: sym(match, teamId), points: lv ? lv.points : 0, state: state,
        minute: (lv && lv.minute) || (match && match.minute) || '',
        kickoff: (match && match.kickoff) || (lv && lv.kickoff) || null,
        role: lv ? lv.role : null, keys: lv ? lv.keys : [], events: lv ? lv.events : [], loaded: !!lv,
        avg: meta.avg == null ? null : meta.avg, status: meta.status || 0, s11: meta.s11 || null, fc: meta.fc || null,
        gf: match && match.state !== 'upcoming' ? Number((match.home.id === teamId ? match.home.goals : match.away.goals) || 0) : null,
        ga: match && match.state !== 'upcoming' ? Number((match.home.id === teamId ? match.away.goals : match.home.goals) || 0) : null
      };
    }
    var rows = ov.managers.map(function (m) {
      var players = [];
      m.lineup.forEach(function (id, slot) { if (id) players.push(row(id, slot)); });
      players.sort(function (a, b) { return ((POS_RANK[a.pos] || 5) - (POS_RANK[b.pos] || 5)) || (a.slot - b.slot); });
      var points = 0, played = 0, missing = 0, prog = 0, open = 0, avgSum = 0;
      players.forEach(function (p) {
        points += p.points;
        p.exp = Math.round(expected(p));
        prog += p.exp;
        avgSum += p.avg || 0;
        if (p.state !== 'done') open++;
        if (p.state !== 'upcoming') { played++; if (!p.loaded) missing++; }
      });
      var bench = (m.bench || []).map(function (id, i) { return row(id, 100 + i); })
        .sort(function (a, b) { return (b.points - a.points) || ((POS_RANK[a.pos] || 5) - (POS_RANK[b.pos] || 5)); });
      var benchPlayed = bench.filter(function (p) { return p.state !== 'upcoming' && p.loaded; });
      var o = m.official || {};
      var season = o.season == null ? null : current ? o.season - (o.day || 0) + points : o.season;
      bench.forEach(function (p) { p.exp = Math.round(expected(p)); });
      return { id: m.id, name: m.name, points: points, season: season, officialRank: o.seasonRank, prog: prog, open: open, avgSum: avgSum,
        played: played, size: players.length, missing: missing, players: players, bench: bench,
        benchPoints: benchPlayed.reduce(function (s, p) { return s + p.points; }, 0),
        benchPlayed: benchPlayed.length, swap: bestSwap(players, bench) };
    });
    rows.sort(function (a, b) { return (b.points - a.points) || ((b.season || 0) - (a.season || 0)); });
    rows.forEach(function (r, i) { r.rank = i > 0 && rows[i - 1].points === r.points ? rows[i - 1].rank : i + 1; });
    rows.slice().sort(function (a, b) {
      return (b.season == null ? -1e12 : b.season) - (a.season == null ? -1e12 : a.season);
    }).forEach(function (r, i) { r.seasonRank = i + 1; });
    return rows;
  }

  // Größter verpasster Gewinn: Bankspieler statt schwächstem Startspieler derselben Position
  function bestSwap(players, bench) {
    var best = null;
    bench.forEach(function (b) {
      if (b.state === 'upcoming' || !b.loaded) return;
      players.forEach(function (s) {
        if (s.pos !== b.pos || s.state === 'upcoming') return;
        var gain = b.points - s.points;
        if (gain > 0 && (!best || gain > best.gain)) best = { inName: b.name, outName: s.name, gain: gain };
      });
    });
    return best;
  }

  // ---------------------------------------------------------- Anzeigen

  function render(final) {
    if (S.press) { S.renderLater = S.renderLater || final || 'yes'; return; }
    var ov = S.ov;
    $('stamp').textContent = S.err ? (S.okAt ? 'Fehler, Stand ' + hhmm(S.okAt) : 'Fehler')
      : S.okAt ? 'Stand ' + S.okAt.toLocaleTimeString('de-DE') : 'Lädt …';
    $('status').classList.toggle('bad', !!S.err);
    $('error').hidden = !S.err;
    $('error').textContent = S.err ? S.err + ' Tippe oben rechts, um es nochmal zu versuchen.' : '';
    if (!ov) return;
    $('league').textContent = ov.league.name || 'Liga';
    $('day').textContent = 'Spieltag ' + ov.day;
    $('prev').disabled = DEMO || ov.day <= 1;
    $('next').disabled = DEMO || ov.day >= (ov.currentDay || ov.days || 34);
    document.body.classList.toggle('is-live', ov.matches.some(function (m) { return m.state === 'live'; }));
    renderMatches(ov);
    renderTable(standings(), final);
    renderTicker(ov);
    var note = '';
    if (!ov.managers.length) note = 'In dieser Liga gibt es keine Manager.';
    else if (!ov.managers.some(function (m) { return m.lineup.some(Boolean); })) note = 'Für diesen Spieltag sind noch keine Aufstellungen sichtbar.';
    $('note').hidden = !note;
    $('note').textContent = note;
  }

  function renderMatches(ov) {
    $('matches').innerHTML = ov.matches.map(function (m) {
      var score = m.state === 'upcoming' ? '–:–' : (m.home.goals == null ? 0 : m.home.goals) + ':' + (m.away.goals == null ? 0 : m.away.goals);
      var sub = m.state === 'live' ? (liveMin(m.minute, m.kickoff) || 'läuft') : m.state === 'done' ? 'Ende' : kickoff(m.kickoff);
      return '<div class="match ' + m.state + '"><span class="t">' + esc(m.home.sym) + '</span><span class="score">' + score +
        '</span><span class="t">' + esc(m.away.sym) + '</span><span class="sub">' + esc(sub) + '</span></div>';
    }).join('');
  }

  function trend(r) {
    if (!r.officialRank || S.ov.day !== S.ov.currentDay) return '';
    var d = r.officialRank - r.seasonRank;
    return d > 0 ? ' <span class="up">↑' + d + '</span>' : d < 0 ? ' <span class="down">↓' + (-d) + '</span>' : '';
  }

  function renderTable(rows, final) {
    var current = S.ov.day === S.ov.currentDay;
    $('table').innerHTML = rows.map(function (r) {
      var open = !!S.openM[r.id];
      var flash = false;
      if (final) {
        flash = S.shown[r.id] != null && S.shown[r.id] !== r.points;
        S.shown[r.id] = r.points;
      }
      var meta = r.size
        ? '<span>' + r.played + '/' + r.size + ' gespielt</span>' +
          (r.season != null ? '<span>Gesamt ' + pts(r.season) + ', Platz ' + r.seasonRank + trend(r) + '</span>' : '') +
          (r.open && current ? '<span class="prog" title="Grobe Schätzung aus Saisonschnitt und Startelf-Chance">Prognose ≈ ' + pts(r.prog) + ' · Kaderschnitt ' + pts(r.avgSum) + '</span>' : '') +
          (r.benchPlayed ? '<span class="benchsum">Bank ' + delta(r.benchPoints) + '</span>' : '') +
          (current && tradesOf(r.id) ? '<span class="trd ' + signCls(tradesOf(r.id).total) + '">Seit 22 Uhr ' + mio(tradesOf(r.id).total, true) + ' Mio. €</span>' : '') +
          (r.missing ? '<span>' + r.missing + ' laden noch</span>' : '')
        : '<span>Aufstellung nicht sichtbar</span>';
      var head = '<button type="button" class="mrow" data-m="' + esc(r.id) + '" aria-expanded="' + open + '">' +
        '<span class="rank">' + r.rank + '</span>' +
        '<span class="who"><span class="name">' + esc(r.name) +
        '</span><span class="meta">' + meta + '</span></span>' +
        '<span class="board' + (r.points < 0 ? ' neg' : '') + (flash ? ' flash' : '') + '">' + pts(r.points) + '</span></button>';
      var body = '';
      if (open) {
        var empty = r.size && r.size < 11 ? 11 - r.size : 0;
        body = '<ul class="players">' + r.players.map(renderPlayer).join('') +
          (empty ? '<li class="slot">' + empty + (empty === 1 ? ' Platz' : ' Plätze') + ' in der Elf leer</li>' : '') +
          (!r.size ? '<li class="slot">Keine Aufstellung sichtbar.</li>' : '') + '</ul>';
        if (r.bench.length) {
          body += '<div class="benchhead"><span>Auf der Bank</span><span class="bsum' + (r.benchPoints < 0 ? ' neg' : '') + '">' +
            (r.benchPlayed ? delta(r.benchPoints) : '') + '</span></div>' +
            (r.swap ? '<p class="swap">Mit <b>' + esc(r.swap.inName) + '</b> statt ' + esc(r.swap.outName) +
              ' wären es <b>' + delta(r.swap.gain) + '</b> gewesen.</p>' : '') +
            '<ul class="players bench">' + r.bench.map(renderPlayer).join('') + '</ul>';
        }
      }
      return '<li class="mgr' + (open ? ' open' : '') + '">' + head + body + '</li>';
    }).join('');
  }

  function badge(k) {
    var d = KIND[k.kind];
    if (!d) return '';
    var m = k.min != null ? minute(k.min) : '';
    return '<span class="k k-' + k.kind + '" title="' + d[1] + (m ? ' ' + m : '') + '">' + d[0] +
      (k.kind === 'owngoal' ? '<b>ET</b>' : '') + (m ? '<small>' + esc(m) + '</small>' : '') + '</span>';
  }

  function renderPlayer(p) {
    var open = !!S.openP[p.id], status;
    if (p.state === 'live') status = p.role === 'bench' ? '<span class="st">Bank</span>' : '<span class="st live">' + esc(liveMin(p.minute, p.kickoff) || 'läuft') + '</span>';
    else if (p.state === 'done') status = '<span class="st">' + (!p.loaded ? '…' : p.role === 'bench' ? 'Bank' : p.role ? 'Ende' : 'nicht dabei') + '</span>';
    else status = '<span class="st">' + esc(kickoff(p.kickoff)) + '</span>';
    var cls = p.points < 0 ? ' neg' : p.points === 0 ? ' zero' : '';
    var chip = '';
    if (p.state === 'upcoming') {
      // Kickbase kennt die offizielle Aufstellung ca. 1 Std. vor Anpfiff → dann "fest"
      if (p.role === 'start') chip = '<span class="s11 ok fix">Startelf fest</span>';
      else if (p.role === 'bench' || p.role === 'sub') chip = '<span class="s11 alt fix">Bank fest</span>';
      else if (FIT[p.status] && (p.status === 1 || p.status === 8)) chip = '<span class="s11 bad">' + FIT[p.status] + '</span>';
      else if (S11[p.s11]) chip = '<span class="s11 ' + S11[p.s11][1] + '">' + S11[p.s11][0] + '</span>';
    }
    var row = '<button type="button" class="prow" data-p="' + esc(p.id) + '" aria-expanded="' + open + '">' +
      '<span class="pos">' + esc(p.pos) + '</span>' +
      '<span class="pname"><span class="n">' + esc(p.name) + '</span><span class="pmeta">' +
      (p.team ? '<span class="club">' + esc(p.team) + '</span>' : '') + chip + (p.keys || []).map(badge).join('') + '</span></span>' +
      status + '<span class="pts' + cls + '">' + pts(p.points) + '</span></button>';
    var detail = '';
    if (open) {
      var info = [];
      if (p.avg != null) {
        if (p.state === 'done' || p.exp == null || p.exp === p.avg) info.push('Schnitt <b>' + pts(p.avg) + '</b>');
        else info.push('Prognose ≈ <b>' + pts(p.exp) + '</b> (Schnitt ' + pts(p.avg) + ')');
      }
      var f = p.state === 'upcoming' ? p.fc : null;
      if (f) {
        var pct = function (x) { return Math.round(x * 100) + ' %'; };
        info.push('Startelf ' + pct(p.role === 'start' ? 1 : p.role ? 0 : f.pStart) + (f.opp ? ' · gegen ' + esc(f.opp) + (f.home ? ' (H)' : ' (A)') : ''));
        info.push('Wenn er startet ≈ ' + pts(f.eStart) + ': Basis ' + pts(f.core) + (f.mins && f.mins < 85 ? ' (meist ' + f.mins + ' Min.)' : '') +
          (f.dvp && Math.abs(f.dvp - 1) >= 0.05 ? ' · Gegner ' + (f.dvp > 1 ? 'lässt viel zu' : 'lässt wenig zu') : '') +
          ' · Tore/Vorlagen ' + delta(f.goals) + (f.pen ? ' · Elfmeter ' + delta(f.pen) : '') +
          ' · Ergebnis ' + delta(f.result) + ' (S ' + f.win + ' / U ' + f.draw + ' / N ' + f.loss + ' %)' +
          (f.clean ? ' · zu Null ' + delta(f.clean) + ' (' + f.cs + ' %)' : '') +
          (f.cards <= -1 ? ' · Karten ' + delta(f.cards) + ' (Gelb-Risiko ' + f.yPct + ' %)' : ''));
        if (f.yellows && f.yellows % 5 === 4) info.push('<b>' + f.yellows + ' Gelbe</b>: bei der nächsten Gelben ein Spiel gesperrt');
      }
      var xp = p.state === 'live' ? p.expParts : null;
      if (xp) {
        var bits = ['bisher ' + pts(xp.now)];
        if (Math.round(xp.rest)) bits.push('Restzeit ' + delta(Math.round(xp.rest)));
        if (Math.round(xp.card)) bits.push('Gelb-Rot-Risiko ' + delta(Math.round(xp.card)));
        if (xp.score && xp.pw != null) {
          bits.push('Ergebnis ' + delta(Math.round(xp.result)) + ' (beim ' + xp.score + ': S ' + Math.round(xp.pw * 100) + ' / U ' + Math.round(xp.pd * 100) + ' / N ' + Math.round(xp.pl * 100) + ' %)');
          if (xp.clean >= 0.5) bits.push('zu Null ' + delta(Math.round(xp.clean)) + ' (' + Math.round(xp.pcs * 100) + ' %)');
        } else if (xp.score) {
          bits.push((xp.result > 0 ? 'Sieg ' : xp.result < 0 ? 'Niederlage ' : 'Remis ') + delta(xp.result) + ' (beim ' + xp.score + ')');
          if (xp.clean) bits.push('zu Null ' + delta(xp.clean));
        }
        info.push(bits.join(' · '));
      }
      if (FIT[p.status] && p.state === 'upcoming') info.push('<b>' + FIT[p.status] + '</b>');
      var evs = (p.events || []).filter(function (e) { return e.p; });
      var sum = !!S.sumP[p.id];
      if (evs.length) info.push('<button type="button" data-sum="' + esc(p.id) + '">' + (sum ? 'Nach Zeit' : 'Nach Art') + '</button>');
      var body;
      if (!evs.length) body = '<p class="noev">' + (p.state === 'upcoming' ? 'Das Spiel hat noch nicht begonnen.' : p.loaded ? 'Noch keine Punkte-Ereignisse.' : 'Wird geladen …') + '</p>';
      else if (sum) body = '<ol class="events sum">' + grouped(evs).map(function (g) {
          return '<li><span class="ec">' + (g.n > 1 ? g.n + '×' : '') + '</span><span>' + esc(g.name) +
            '</span><span class="ep' + (g.p < 0 ? ' neg' : '') + '">' + delta(g.p) + '</span></li>';
        }).join('') + '</ol>';
      else body = '<div class="evhead"><span>Min.</span><span>Ereignis</span><span>Stand</span></div><ol class="events">' + timeline(evs) + '</ol>';
      detail = '<div class="detail">' + (info.length ? '<div class="dinfo">' + info.map(function (x) { return x.charAt(0) === '<' && x.indexOf('<button') === 0 ? x : '<span>' + x + '</span>'; }).join('') + '</div>' : '') + body + '</div>';
    }
    return '<li class="pl ' + p.state + (open ? ' open' : '') + '">' + row + detail + '</li>';
  }

  // Zeitstrahl: pro Minute eine Zeile, rechts der Zwischenstand
  function timeline(events) {
    var groups = [], byMin = {};
    events.forEach(function (e) {
      var k = e.min == null ? 'x' : String(e.min);
      if (!byMin[k]) { byMin[k] = { min: e.min, list: [] }; groups.push(byMin[k]); }
      byMin[k].list.push(e);
    });
    groups.sort(function (a, b) { return (a.min == null ? 999 : a.min) - (b.min == null ? 999 : b.min); });
    var run = 0;
    return groups.map(function (g) {
      g.list.forEach(function (e) { run += e.p; });
      var label = g.min == null ? '–' : g.min === 0 ? 'Start' : minute(g.min);
      return '<li><span class="tm">' + esc(label) + '</span><span class="te">' + g.list.map(function (e) {
        var big = Math.abs(e.p) >= 40 || /tor|vorlage|karte|elfmeter|platzverweis/i.test(e.name);
        return '<span class="ev' + (big ? ' big' : '') + '">' + esc(e.name) + ' <b' + (e.p < 0 ? ' class="neg"' : '') + '>' + delta(e.p) + '</b></span>';
      }).join('') + '</span><span class="tr">' + pts(run) + '</span></li>';
    }).join('');
  }

  // Gleiche Ereignisse zusammenfassen (Ansicht "Nach Art")
  function grouped(events) {
    var map = {}, list = [];
    events.forEach(function (e) {
      if (!map[e.name]) { map[e.name] = { name: e.name, n: 0, p: 0 }; list.push(map[e.name]); }
      map[e.name].n++;
      map[e.name].p += e.p;
    });
    return list.filter(function (g) { return g.p !== 0; })
      .sort(function (a, b) { return (Math.abs(b.p) - Math.abs(a.p)) || (b.n - a.n); });
  }

  // ---------------------------------------------------------- Tagesbilanz (22 bis 22 Uhr)

  function signCls(n) { return n > 0 ? 'plus' : n < 0 ? 'minus' : ''; }
  function loadTrades(force) {
    if (S.tradesBusy || (!force && S.trades && Date.now() - S.tradesAt < 60000)) return;
    S.tradesBusy = true;
    api('/api/trades', { fresh: force ? 1 : null }).then(function (r) { S.trades = r; S.tradesAt = Date.now(); },
      function () { S.tradesAt = Date.now() - 30000; S.tradesErr = !S.trades; })
      .then(function () { S.tradesBusy = false; renderTrades(); if (S.ov) render(false); });
  }
  function tradesOf(id) {
    if (!S.trades) return null;
    for (var i = 0; i < S.trades.managers.length; i++) if (S.trades.managers[i].id === id) return S.trades.managers[i];
    return null;
  }
  function renderTrades() {
    var t = S.trades, b = $('tbody');
    if (!t) { b.innerHTML = '<tr><td colspan="4" class="vempty">' + (S.tradesErr ? 'Gerade nicht abrufbar.' : 'Lädt …') + '</td></tr>'; return; }
    var from = new Date(t.from), same = from.toDateString() === new Date().toDateString();
    $('trange').textContent = 'Seit ' + (same ? 'heute' : 'gestern') + ', ' + hhmm(from) + ' Uhr. ' +
      (t.marketUpdated === false ? 'Die neuen Marktwerte sind noch nicht da.' : 'Beginnt ' + (same ? 'morgen' : 'heute') + ' um ' + hhmm(new Date(t.to)) + ' Uhr neu.');
    b.innerHTML = t.managers.map(function (m) {
      var open = !!S.trOpen[m.id] && m.count > 0;
      var row = '<tr class="trow' + (m.count ? ' has' : '') + (open ? ' open' : '') + '" data-tr="' + esc(m.id) + '"><td><span class="tn">' + esc(m.name) + '</span><small>' +
        (m.count ? m.count + (m.count === 1 ? ' Transfer' : ' Transfers') : 'keine Transfers') + '</small></td>' +
        '<td class="' + signCls(m.trading) + '">' + (m.count ? mio(m.trading, true) : '–') + '</td>' +
        '<td class="' + signCls(m.market) + '">' + mio(m.market, true) + '<small>Elf ' + mio(m.eleven, true) + '</small></td>' +
        '<td class="big ' + signCls(m.total) + '">' + mio(m.total, true) + '</td></tr>';
      if (!open) return row;
      return row + '<tr class="tlist"><td colspan="4"><ul class="tl">' + m.list.map(function (x) {
        var buy = x.kind === 'buy';
        return '<li><span class="tm">' + hhmm(new Date(x.date)) + '</span><span><b>' + esc(x.player) + '</b><small>' + (buy ? 'gekauft' : 'verkauft') +
          (x.other ? (buy ? ' von ' : ' an ') + esc(x.other) : '') + ' für ' + money(x.price) + '</small></span>' +
          '<span class="g ' + signCls(x.gain) + '">' + (x.gain == null ? '' : (x.gain > 0 ? '+' : '') + money(x.gain)) + '</span></li>';
      }).join('') + '</ul></td></tr>';
    }).join('');
  }

  // ---------------------------------------------------------- Marktwerte (7 Tage)

  function mio(n, sign) {
    if (n == null || isNaN(n)) return '–';
    var v = (Math.abs(n) / 1e6).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return (n < 0 ? '−' : sign && n > 0 ? '+' : '') + v;
  }
  function loadValues(force) {
    if (S.valBusy || (!force && S.vals && Date.now() - S.valAt < 10 * 60000)) return;
    S.valBusy = true;
    api('/api/values').then(function (r) {
      S.vals = r; S.valAt = r && r.ready === false ? 0 : Date.now();
    }, function (e) { S.vals = { error: e.message, managers: [] }; S.valAt = Date.now() - 8 * 60000; })
      .then(function () { S.valBusy = false; renderValues(); if (S.vals && S.vals.ready === false) setTimeout(function () { loadValues(true); }, 15000); });
  }
  function renderValues() {
    var v = S.vals, b = $('vbody');
    if (!v || v.ready === false) { b.innerHTML = '<tr><td colspan="4" class="vempty">Marktwerte werden berechnet …</td></tr>'; return; }
    if (v.error) { b.innerHTML = '<tr><td colspan="4" class="vempty">Gerade nicht abrufbar.</td></tr>'; return; }
    var fmt = function (iso) { var d = new Date(iso); return d.toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit' }) + ' ' + hhmm(d); };
    $('vrange').textContent = v.from ? 'Anpfiff Spieltag ' + v.fromDay + ' (' + fmt(v.from) + ') bis Anpfiff Spieltag ' + v.toDay + ' (' + fmt(v.to) + ')' : '';
    b.innerHTML = v.managers.map(function (m) {
      var cls = function (n) { return n > 0 ? 'plus' : n < 0 ? 'minus' : ''; };
      var tx = '<small>' + (m.transfers ? m.transfers + (m.transfers === 1 ? ' Transfer' : ' Transfers') : 'keine Transfers') + '</small>';
      var keptTxt = '<small>behalten ' + mio(m.kept, true) + '</small>';
      return '<tr><td>' + esc(m.name) + '</td><td>' + mio(m.teamValue) + '</td><td class="' + cls(m.total) + '">' + mio(m.total, true) + keptTxt +
        '</td><td class="big ' + cls(m.trading) + '">' + mio(m.trading, true) + tx + '</td></tr>';
    }).join('');
  }

  // ---------------------------------------------------------- News (LigaInsider)

  function loadNews(force) {
    if (S.newsBusy || (!force && S.news && Date.now() - S.newsAt < 5 * 60000)) return;
    S.newsBusy = true;
    api('/api/news').then(function (r) {
      S.news = r; S.newsAt = Date.now();
      if (r && r.ready === false) S.newsAt = Date.now() - 4 * 60000; // gleich nochmal versuchen
    }, function (e) {
      S.news = { error: e.message || 'Fehler', items: [] };
    }).then(function () { S.newsBusy = false; renderNews(); });
  }
  function renderNews() {
    var n = S.news, el = $('news');
    if (!n) { el.innerHTML = '<li class="empty">Lädt News …</li>'; return; }
    if (n.error) { el.innerHTML = '<li class="empty">News gerade nicht abrufbar. ' + esc(n.error) + '</li>'; return; }
    if (n.ready === false) { el.innerHTML = '<li class="empty">LigaInsider wird gerade geladen, gleich nochmal reinschauen.</li>'; return; }
    if (!n.items.length) { el.innerHTML = '<li class="empty">Gerade keine LigaInsider-Meldungen zu Spielern aus euren Kadern.</li>'; return; }
    el.innerHTML = n.items.map(function (it) {
      return '<li><a href="' + esc(it.url) + '" target="_blank" rel="noopener noreferrer">' + esc(it.title) + '</a>' +
        '<span class="nm"><span class="who">' + esc(it.player) + (it.pos ? ' · ' + esc(it.pos) : '') + '</span>' +
        (it.managers || []).map(function (m) { return '<span class="mg">' + esc(m) + '</span>'; }).join('') +
        (when(it) ? '<span>' + esc(when(it)) + '</span>' : '') + '</span></li>';
    }).join('');
  }

  function renderTicker(ov) {
    var tm = teamIndex(ov.matches), items = [];
    ov.managers.forEach(function (m) {
      m.lineup.forEach(function (id) {
        var lv = id && S.live[id];
        if (!lv || lv.error) return;
        var match = lv.teamId ? tm[lv.teamId] : null;
        var ko = Date.parse((match && match.kickoff) || lv.kickoff || '') || 0;
        (lv.keys || []).forEach(function (k) {
          if (k.kind === 'in' || k.kind === 'out' || !KIND[k.kind]) return;
          var mi = k.min || 0;
          items.push({ k: k, lv: lv, m: m, team: sym(match, lv.teamId), t: ko + (mi + (mi > 45 ? 15 : 0)) * 60000 });
        });
      });
    });
    items.sort(function (a, b) { return b.t - a.t; });
    $('ticker').innerHTML = items.length ? items.slice(0, 120).map(function (it) {
      var d = KIND[it.k.kind];
      return '<li><span class="tmin">' + (it.k.min == null ? '' : esc(minute(it.k.min))) + '</span>' +
        '<span class="ticon" aria-hidden="true">' + d[0] + '</span>' +
        '<span class="twho"><span class="n">' + esc(it.lv.name) + (it.team ? ' <span class="club">' + esc(it.team) + '</span>' : '') +
        '</span><span class="m">' + d[1] + ' bei ' + esc(it.m.name) + '</span></span>' +
        '<span class="tp' + (it.k.p < 0 ? ' neg' : '') + '">' + (it.k.p ? delta(it.k.p) : '') + '</span></li>';
    }).join('') : '<li class="empty">Noch keine Tore, Vorlagen oder Karten bei aufgestellten Spielern.</li>';
  }

  function setTab(t) {
    S.tab = t;
    $('tab-table').setAttribute('aria-selected', String(t === 'table'));
    $('tab-ticker').setAttribute('aria-selected', String(t === 'ticker'));
    $('tab-news').setAttribute('aria-selected', String(t === 'news'));
    $('tablebox').hidden = t !== 'table';
    if (t === 'table') { loadValues(false); loadTrades(false); }
    $('ticker').hidden = t !== 'ticker';
    $('newsbox').hidden = t !== 'news';
    if (t === 'news') { renderNews(); loadNews(false); }
  }

  // ---------------------------------------------------------- 🥚 5 Sekunden auf einen Manager drücken

  var HOLD = 5000, HOLD_LEAGUE = 3000;
  function money(n) {
    if (n == null || isNaN(n)) return '–';
    var a = Math.abs(n), s = n < 0 ? '−' : '';
    return s + Math.round(a).toLocaleString('de-DE') + ' €';
  }
  function dmy(iso) {
    var d = new Date(iso || '');
    return isNaN(d) ? '' : d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' });
  }
  function pressEnd(fired) {
    if (!S.press) return;
    clearTimeout(S.press.timer);
    S.press = null;
    if (fired) S.eggFired = true;
    if (S.renderLater) { var f = S.renderLater === true; S.renderLater = null; render(f); }
  }
  document.addEventListener('pointerdown', function (e) {
    var el = e.target.closest && e.target.closest('.mrow, #league');
    if (!el || (e.pointerType === 'mouse' && e.button !== 0)) return;
    pressEnd(false);
    S.eggFired = false;
    S.press = {
      el: el, id: el.dataset.m || null, x: e.clientX, y: e.clientY,
      timer: setTimeout(function () {
        var id = S.press && S.press.id;
        pressEnd(true);
        if (navigator.vibrate) { try { navigator.vibrate([30, 40, 60]); } catch (_) {} }
        if (id) openEgg(id); else openMarket();
      }, el.dataset.m ? HOLD : HOLD_LEAGUE)
    };
  });
  document.addEventListener('pointermove', function (e) {
    if (S.press && Math.abs(e.clientX - S.press.x) + Math.abs(e.clientY - S.press.y) > 14) pressEnd(false);
  });
  ['pointerup', 'pointercancel'].forEach(function (t) { document.addEventListener(t, function () { pressEnd(false); }); });
  document.addEventListener('contextmenu', function (e) { if (e.target.closest && e.target.closest('.mrow, #league')) e.preventDefault(); });

  function openMarket() {
    $('egg-title').textContent = 'Transfermarkt';
    $('egg-body').innerHTML = '<p class="egg-note">Lade den Markt …</p>';
    $('egg').hidden = false;
    document.body.classList.add('egg-open');
    $('egg-close').focus();
    api('/api/market').then(renderMarket, function (e) {
      $('egg-body').innerHTML = '<p class="egg-note">' + esc(e.message) + '</p>';
    });
  }
  function left(iso) {
    var ms = Date.parse(iso || '') - Date.now();
    if (!(ms > 0)) return 'läuft ab';
    var h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000);
    return h >= 24 ? 'noch ' + Math.floor(h / 24) + ' T ' + (h % 24) + ' Std' : h ? 'noch ' + h + ' Std ' + m + ' Min' : 'noch ' + m + ' Min';
  }
  function euroDelta(n) {
    if (n == null || isNaN(n)) return '–';
    return (n > 0 ? '+' : n < 0 ? '−' : '±') + Math.abs(Math.round(n)).toLocaleString('de-DE') + ' €';
  }
  function trendCls(n) { return n > 0 ? 'plus' : n < 0 ? 'minus' : ''; }
  function renderMarket(mk) {
    if (mk) S.mk = mk;
    mk = S.mk || { players: [] };
    var list = mk.players || [];
    $('egg-body').innerHTML =
      '<p class="egg-note">' + list.length + ' Spieler auf dem Markt, sortiert nach Ablauf. Tippe auf einen Spieler für seine News.</p>' +
      (list.length ? '<ol class="egg-tx mk">' + list.map(function (p) {
        var open = !!S.mkOpen[p.id];
        var chip = S11[p.s11] ? '<span class="s11 ' + S11[p.s11][1] + '">' + S11[p.s11][0] + '</span>' : '<span class="s11 none">Prognose: keine Angabe</span>';
        var news = '';
        if (open) {
          var n = S.mkNews[p.id];
          news = '<div class="mk-news">' + (!n ? 'Lädt News …' : n.error ? esc(n.error) : !n.items.length
            ? 'Keine aktuellen LigaInsider-News zu diesem Spieler.'
            : '<ul>' + n.items.map(function (it) {
                return '<li><a href="' + esc(it.url) + '" target="_blank" rel="noopener noreferrer">' + esc(it.title) + '</a>' +
                  (when(it) ? '<small>' + esc(when(it)) + '</small>' : '') + '</li>';
              }).join('') + '</ul>') + '</div>';
        }
        return '<li class="mk-item' + (open ? ' open' : '') + '"><button type="button" class="mk-row" data-mk="' + esc(p.id) + '" aria-expanded="' + open + '">' +
          '<span class="tx-n">' + esc(p.name) + '<small>' + [p.pos, p.seller ? 'von ' + esc(p.seller) : null, left(p.ends)].filter(Boolean).join(', ') + '</small>' +
          chip +
          '<small class="mk-tr">gestern <b class="' + trendCls(p.change1) + '">' + euroDelta(p.change1) + '</b> · vorgestern <b class="' + trendCls(p.change2) + '">' + euroDelta(p.change2) + '</b></small></span>' +
          '<span class="mk-p">' + money(p.price) + '</span></button>' + news + '</li>';
      }).join('') + '</ol>' : '<p class="egg-note">Gerade ist niemand auf dem Markt.</p>');
  }
  function toggleMarketNews(id) {
    S.mkOpen[id] = !S.mkOpen[id];
    renderMarket();
    if (!S.mkOpen[id] || S.mkNews[id]) return;
    api('/api/playernews', { id: id }).then(function (r) { S.mkNews[id] = r; }, function (e) { S.mkNews[id] = { error: e.message, items: [] }; })
      .then(function () { if (!$('egg').hidden && $('egg-title').textContent === 'Transfermarkt') renderMarket(); });
  }

  function openEgg(id) {
    var m = S.ov && S.ov.managers.filter(function (x) { return x.id === id; })[0];
    $('egg-title').textContent = 'Akte ' + (m ? m.name : '');
    $('egg-body').innerHTML = '<p class="egg-note">Lade die Akte …</p>';
    $('egg').hidden = false;
    document.body.classList.add('egg-open');
    $('egg-close').focus();
    api('/api/manager', { id: id }).then(renderEgg, function (e) {
      $('egg-body').innerHTML = '<p class="egg-note">' + esc(e.message) + '</p>';
    });
  }
  function closeEgg() {
    $('egg').hidden = true;
    document.body.classList.remove('egg-open');
  }
  function renderEgg(f) {
    S.egg = f;
    var M = f.money, cal = f.calibration;
    var line = function (label, val, cls) {
      return '<li><span>' + label + '</span><span class="' + (cls || '') + '">' + val + '</span></li>';
    };
    var signed = function (n) { return (n >= 0 ? '+' : '') + money(n); };
    var ach = (f.achievements || []).map(function (a) {
      return '<li><span>' + esc(a.name) + (a.count > 1 ? ' ×' + a.count : '') + '</span><span class="plus">+' + money(a.amount) + '</span></li>';
    }).join('');
    var real = M.real != null;
    $('egg-body').innerHTML =
      '<div class="egg-hero"><span class="egg-label">Kontostand, ' + (real ? 'laut Kickbase' : cal ? 'hochgerechnet' : 'geschätzt') + '</span>' +
      '<span class="egg-money' + (M.estimate < 0 ? ' neg' : '') + '">' + money(M.estimate) + '</span></div>' +
      (real ? '' : '<ul class="egg-calc">' +
        (cal ? line('Korrigierter Stand am ' + dmy(cal.at), money(cal.amount))
             : line('Startbudget', money(M.start))) +
        line('Verkäufe (' + f.counts.sells + ')', '+' + money(M.sold), 'plus') +
        line('Käufe (' + f.counts.buys + ')', '−' + money(M.bought), 'minus') +
        line('Login-Bonus (' + M.loginDays + ' Tage × ' + money(M.loginBonus) + ')', '+' + money(M.login), 'plus') +
        line('Punkteprämie (' + money(M.pointMoney) + ' pro Punkt)', signed(M.points), M.points < 0 ? 'minus' : 'plus') +
        line('Erfolgsprämien', '+' + money(M.achievements), 'plus') +
      '</ul>') +
      (M.maxDebt != null ? '<ul class="egg-calc egg-debt">' +
        line('Max. Minus (33 % vom Teamwert)', money(M.maxDebt), 'minus') +
        line('Spielraum für Käufe/Gebote', money(Math.max(0, M.room)), M.room > 0 ? 'plus' : 'minus') +
      '</ul>' : '') +
      (real ? '<p class="egg-note">Direkt aus dem Kickbase-Konto, aktuell auf den Euro.</p>' :
      '<p class="egg-note">' + (cal ? 'Seit der Korrektur am ' + dmy(cal.at) + ' weitergerechnet. ' : 'Ab Ligastart am ' + dmy(f.since) + ' gerechnet. ') +
        'Annahme: jeden Tag eingeloggt. Erfolge sind aus Aufstellungen, Punkten, Toren und Transfers nachgerechnet.</p>' +
      '<h3>Erfolge' + (cal ? ' seit der Korrektur' : '') + '</h3><ul class="egg-calc">' +
        (ach || '<li><span>Keine</span><span></span></li>') +
      '</ul>') +
      '<ul class="egg-calc egg-facts">' +
        line('Platz in der Liga', f.placement || '–') +
        line('Spieltagssiege', f.matchdayWins == null ? '–' : f.matchdayWins) +
        line('Saisonpunkte', pts(f.seasonPoints) + (f.averagePoints ? ' (Ø ' + pts(f.averagePoints) + ')' : '')) +
        line('Teamwert', money(f.teamValue)) +
      '</ul>' +
      '<h3>Transfers</h3>' +
      (f.transfers.length ? '<ol class="egg-tx">' + f.transfers.map(function (t) {
        var buy = t.kind === 'buy';
        return '<li><span class="tx-d">' + dmy(t.date) + '</span><span class="tx-n">' + esc(t.player) +
          '<small>' + (buy ? 'gekauft' : 'verkauft') + (t.other ? (buy ? ' von ' : ' an ') + esc(t.other) : '') + '</small></span>' +
          '<span class="' + (buy ? 'minus' : 'plus') + '">' + (buy ? '−' : '+') + money(t.price) + '</span></li>';
      }).join('') + '</ol>' : '<p class="egg-note">Noch keine Transfers.</p>') +
      '<details class="egg-fix"><summary>Kontostand korrigieren</summary>' +
        '<form id="egg-form" autocomplete="off">' +
          '<label for="egg-amount">Echter Kontostand in €</label>' +
          '<input id="egg-amount" inputmode="decimal" placeholder="z. B. -47.248.029" value="' + (cal ? cal.amount : '') + '">' +
          '<label for="egg-at">Stand vom</label>' +
          '<input id="egg-at" type="datetime-local" value="' + localInput(cal ? cal.at : null) + '">' +
          '<label for="egg-key">Schlüssel</label>' +
          '<input id="egg-key" type="password" value="' + esc(savedKey()) + '">' +
          '<div class="egg-actions"><button type="submit">Speichern</button>' +
          (cal ? '<button type="button" id="egg-reset">Korrektur löschen</button>' : '') + '</div>' +
          '<p class="egg-note" id="egg-msg"></p>' +
        '</form></details>';
  }

  function localInput(iso) {
    var d = iso ? new Date(iso) : new Date();
    d = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
    return d.toISOString().slice(0, 16);
  }
  function savedKey() { try { return localStorage.getItem('bousching-key') || ''; } catch (_) { return ''; } }
  function saveCal(amount) {
    var key = $('egg-key').value.trim();
    try { localStorage.setItem('bousching-key', key); } catch (_) {}
    $('egg-msg').textContent = 'Speichere …';
    var at = $('egg-at').value ? new Date($('egg-at').value).toISOString() : null;
    var body = JSON.stringify({ id: S.egg.id, amount: amount, at: at });
    var req = DEMO ? Promise.resolve({ ok: true, json: function () { return {}; } })
      : fetch('/api/calibrate', { method: 'POST', headers: { 'content-type': 'application/json', 'x-access-key': key }, body: body });
    req.then(function (r) {
      if (!r.ok) return r.json().catch(function () { return {}; }).then(function (j) { throw new Error(j.error || 'Fehler ' + r.status); });
      $('egg-msg').textContent = DEMO ? 'In der Demo wird nichts gespeichert.' : 'Gespeichert.';
      if (!DEMO) return api('/api/manager', { id: S.egg.id }).then(renderEgg);
    }).catch(function (e) { $('egg-msg').textContent = e.message; });
  }
  document.addEventListener('submit', function (e) {
    if (e.target.id !== 'egg-form') return;
    e.preventDefault();
    var raw = $('egg-amount').value.replace(/\s|€/g, '').replace(/[−–]/g, '-').replace(/\./g, '').replace(',', '.');
    var n = Number(raw);
    if (raw === '' || !isFinite(n)) { $('egg-msg').textContent = 'Bitte einen Betrag eingeben, z. B. -47.248.029'; return; }
    saveCal(Math.round(n));
  });

  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !$('egg').hidden) closeEgg(); });

  document.addEventListener('click', function (e) {
    if (e.target.id === 'egg' || (e.target.closest && e.target.closest('#egg-close'))) { closeEgg(); return; }
    if (e.target.id === 'egg-reset') { saveCal(null); return; }
    var tr = e.target.closest && e.target.closest('tr[data-tr]');
    if (tr) { S.trOpen[tr.dataset.tr] = !S.trOpen[tr.dataset.tr]; renderTrades(); return; }
    var el = e.target.closest('button');
    if (!el) return;
    if (el.dataset.m) {
      if (S.eggFired) { S.eggFired = false; return; }
      S.openM[el.dataset.m] = !S.openM[el.dataset.m]; render(false); return;
    }
    if (el.dataset.mk) { toggleMarketNews(el.dataset.mk); return; }
    if (el.dataset.sum) { S.sumP[el.dataset.sum] = !S.sumP[el.dataset.sum]; render(false); return; }
    if (el.dataset.p) { S.openP[el.dataset.p] = !S.openP[el.dataset.p]; render(false); return; }
    if (el.id === 'tab-table') return setTab('table');
    if (el.id === 'tab-ticker') return setTab('ticker');
    if (el.id === 'tab-news') return setTab('news');
    if (el.id === 'status') { S.fresh = true; $('stamp').textContent = 'Aktualisiere …'; if (S.tab === 'news') loadNews(true); if (S.tab === 'table') loadValues(true); return refresh(true); }
    if ((el.id === 'prev' || el.id === 'next') && S.ov) {
      S.day = S.ov.day + (el.id === 'prev' ? -1 : 1);
      S.gen++;
      var u = new URL(location.href);
      if (S.day === S.ov.currentDay) u.searchParams.delete('day'); else u.searchParams.set('day', S.day);
      history.replaceState(null, '', u.toString());
      $('day').textContent = 'Spieltag ' + S.day;
      refresh(true);
    }
  });

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) clearTimeout(S.timer); else refresh(false);
  });

  // ---------------------------------------------------------- Demo (erfundene Daten)

  function makeDemo() {
    var seed = 20261108;
    function rnd() {
      seed = (seed + 0x6D2B79F5) | 0;
      var t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }
    function int(a, b) { return b <= a ? a : a + Math.floor(rnd() * (b - a + 1)); }
    function pick(a) { return a[Math.floor(rnd() * a.length)]; }
    var CLUBS = ['ISA', 'DON', 'INN', 'VIL', 'ROT', 'ILZ', 'REG', 'LAA', 'ALZ', 'NAA', 'LEC', 'ILM', 'ABE', 'PAA', 'ROD', 'WER', 'ALT', 'SEM'];
    var SUR = ['Huber', 'Bauer', 'Maier', 'Hofer', 'Lechner', 'Wimmer', 'Brandl', 'Eder', 'Gruber', 'Moser', 'Reiter', 'Steiner',
      'Weber', 'Wagner', 'Fischer', 'Schmid', 'Lang', 'Fuchs', 'Berger', 'Hartl', 'Pichler', 'Aigner', 'Strobl', 'Kern', 'Brunner',
      'Haas', 'Holzer', 'Winkler', 'Lindner', 'Stadler', 'Graf', 'Krause', 'Neumann', 'Vogel', 'Roth', 'Lorenz', 'Kraus', 'Sommer',
      'Böhm', 'Kaiser', 'Ludwig', 'Beck', 'Seidl', 'Ott', 'Probst', 'Riedl', 'Zach', 'Mayr', 'Feichtl', 'Grill', 'Kastl', 'Sturm',
      'Hager', 'Forster', 'Nagl', 'Kurz', 'Sedlmeier', 'Haslinger', 'Obermeier', 'Rauscher'];
    var MGRS = ['Sepp', 'Vroni', 'Wast', 'Kathi', 'Beni', 'Toni', 'Resi', 'Flo'];
    var SMALL = [['Pass ins letzte Drittel', 1], ['Pass in die Angriffszone', 1], ['Ballverlust', -1], ['Zweikampf gewonnen', 5],
      ['Zweikampf verloren', -2], ['Torschuss', 12], ['Großchance kreiert', 15], ['Großchance vergeben', -15], ['Ball erobert', 5],
      ['Klärende Aktion', 3], ['Foul begangen', -3], ['Abseits', -3], ['Schuss geblockt', 4]];
    var now = Date.now(), MIN = 60000;
    var PLAN = [['done', -190], ['done', -186], ['done', -122], ['live', -93], ['live', -39], ['live', -21], ['upcoming', 95], ['upcoming', 1405], ['upcoming', 1525]];
    var matches = PLAN.map(function (p, i) {
      var st = p[0], el = -p[1], mi = st === 'live' ? (el > 62 ? el - 15 : Math.min(45, el)) : 90;
      return { id: 'd' + i, kickoff: new Date(now + p[1] * MIN).toISOString(), state: st, minute: st === 'upcoming' ? '' : String(mi),
        home: { id: CLUBS[2 * i], sym: CLUBS[2 * i], goals: st === 'upcoming' ? null : 0 },
        away: { id: CLUBS[2 * i + 1], sym: CLUBS[2 * i + 1], goals: st === 'upcoming' ? null : 0 } };
    });
    var byTeam = {};
    matches.forEach(function (m) { byTeam[m.home.id] = m; byTeam[m.away.id] = m; });

    function player(id, pl, m) {
      var base = { id: id, name: pl.name, teamId: pl.teamId, kickoff: m.kickoff, minute: m.state === 'live' ? m.minute : '',
        state: m.state, role: null, points: 0, keys: [], events: [] };
      if (m.state === 'upcoming') return base;
      var maxMin = m.state === 'live' ? Number(m.minute) : 90, roll = rnd();
      var role = roll < 0.05 ? 'bench' : roll < 0.15 ? 'sub' : 'start';
      if (role === 'sub' && maxMin < 60) role = 'bench';
      base.role = role;
      if (role === 'bench') return base;
      var from = role === 'sub' ? int(56, maxMin - 2) : 0, to = maxMin, ev = [], keys = [];
      if (role === 'start') ev.push({ min: 0, name: 'Startelf', p: 5 }); else keys.push({ kind: 'in', min: from, p: 0 });
      if (role === 'start' && maxMin > 64 && rnd() < 0.3) { to = int(60, maxMin - 1); keys.push({ kind: 'out', min: to, p: 0 }); }
      var count = Math.round(int(6, 18) * (to - from) / 90);
      for (var i = 0; i < count; i++) { var s = pick(SMALL); ev.push({ min: int(from + 1, to), name: s[0], p: s[1] }); }
      if (pl.pos === 1) for (var j = int(0, 4); j > 0; j--) ev.push({ min: int(from + 1, to), name: 'Parade', p: 20 });
      if (rnd() < [0, 0, 0.06, 0.16, 0.34][pl.pos]) {
        var gm = int(from + 1, to), gp = [0, 0, 100, 90, 80][pl.pos];
        ev.push({ min: gm, name: ['', '', 'Tor (Abwehr)', 'Tor (Mittelfeld)', 'Tor (Sturm)'][pl.pos], p: gp });
        keys.push({ kind: 'goal', min: gm, p: gp });
        var side = m.home.id === pl.teamId ? m.home : m.away;
        side.goals += 1;
      }
      if (rnd() < 0.14) { var am = int(from + 1, to); ev.push({ min: am, name: 'Vorlage', p: 40 }); keys.push({ kind: 'assist', min: am, p: 40 }); }
      if (rnd() < 0.12) { var ym = int(from + 1, to); ev.push({ min: ym, name: 'Gelbe Karte', p: -20 }); keys.push({ kind: 'yellow', min: ym, p: -20 }); }
      if (m.state === 'done' && to >= 60) ev.push({ min: 90, name: 'Spielminuten-Bonus', p: 8 });
      var byMin = function (a, b) { return a.min - b.min; };
      base.events = ev.sort(byMin);
      base.keys = keys.sort(byMin);
      base.points = ev.reduce(function (s, e) { return s + e.p; }, 0);
      return base;
    }

    var meta = {}, live = {}, n = 1000, LAYOUT = [1, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4];
    var managers = MGRS.map(function (name, mi) {
      var lineup = LAYOUT.map(function (pos, slot) {
        if (mi === 6 && slot === 10) return null;
        var id = String(n++), club = pick(CLUBS);
        meta[id] = { name: pick(SUR), pos: pos, teamId: club, avg: int(40, 190), status: rnd() < 0.05 ? 1 : 0,
          s11: pick(['sicher', 'sicher', 'sicher', 'wackelt', 'alternative', 'raus']) };
        var core = int(30, 120), gp = int(5, 40), rs = int(-6, 8), cl = pos <= 2 ? int(5, 15) : int(0, 5);
        meta[id].fc = { pStart: 0.92, pSub: 0.4, eStart: core + gp + rs + cl, eSub: 25, perf: core + gp, core: core, goals: gp, result: rs, clean: cl,
          win: 45, draw: 25, loss: 30, cs: 28, opp: 'BVB', home: rnd() < 0.5, starts: 10, lf: 1.6, la: 1.3, mins: 78, dvp: 1.12, pen: 0, cards: -4, yPct: 34, yellows: 4 };
        live[id] = player(id, meta[id], byTeam[club]);
        return id;
      });
      var bench = [2, 3, 4, 1].map(function (pos) {
        var id = String(n++), club = pick(CLUBS);
        meta[id] = { name: pick(SUR), pos: pos, teamId: club, avg: int(20, 120), status: 0, s11: pick(['wackelt', 'alternative', 'raus']) };
        live[id] = player(id, meta[id], byTeam[club]);
        return id;
      });
      var doneDay = lineup.reduce(function (s, id) { return s + (id && live[id].state === 'done' ? live[id].points : 0); }, 0);
      return { id: 'u' + mi, name: name, image: null, lineup: lineup, bench: bench,
        official: { day: doneDay, season: int(3900, 6300) + doneDay, seasonRank: null, dayRank: null } };
    });
    matches.forEach(function (m) {
      if (m.state === 'upcoming') return;
      if (rnd() < 0.4) m.home.goals += 1;
      if (rnd() < 0.3) m.away.goals += 1;
    });
    managers.slice().sort(function (a, b) { return b.official.season - a.official.season; })
      .forEach(function (m, i) { m.official.seasonRank = i + 1; });
    function copy(x) { return JSON.parse(JSON.stringify(x)); }
    return {
      api: function (path, params) {
        if (path === '/api/overview') {
          return copy({ league: { id: 'demo', name: 'Demo-Liga' }, day: 11, currentDay: 11, days: 34, matches: matches,
            managers: managers, players: meta, batch: 30, updatedAt: new Date().toISOString() });
        }
        if (path === '/api/players') {
          var out = {};
          String(params.ids || '').split(',').forEach(function (id) { if (live[id]) out[id] = live[id]; });
          return copy({ day: 11, players: out });
        }
        if (path === '/api/trades') {
          var f = new Date(); if (f.getHours() < 22) f.setDate(f.getDate() - 1); f.setHours(22, 0, 0, 0);
          return copy({ from: f.toISOString(), to: new Date(+f + 864e5).toISOString(), marketUpdated: true, managers: managers.map(function (m, k) {
            var list = [], tr = 0, mw = int(-30, 45) * 1e5;
            for (var i = 0; i < (k % 4); i++) {
              var g = int(-900, 2400) * 1e3; tr += g;
              list.push({ date: new Date(Date.now() - (i * 95 + 20) * 60000).toISOString(), player: pick(SUR), kind: i % 2 ? 'sell' : 'buy', price: int(5, 30) * 1e6, other: null, gain: g });
            }
            return { id: m.id, name: m.name, count: list.length, trading: tr, market: mw, eleven: Math.round(mw * 0.8), total: tr + mw, list: list };
          }).sort(function (a, b) { return b.total - a.total; }) });
        }
        if (path === '/api/values') {
          return copy({ managers: managers.map(function (m) {
            var kp = int(-50, 120) * 1e5, tr = int(-40, 60) * 1e5;
            return { id: m.id, name: m.name, teamValue: int(150, 320) * 1e6, kept: kp, trading: tr, total: kp + tr, transfers: int(0, 5) };
          }).sort(function (a, b) { return b.total - a.total; }), from: new Date(Date.now() - 8 * 864e5).toISOString(), to: new Date(Date.now() - 864e5).toISOString(), fromDay: 10, toDay: 11 });
        }
        if (path === '/api/playernews') {
          return copy({ found: true, items: [{ title: 'Trainer lobt Trainingsleistung', url: 'https://www.ligainsider.de/', at: new Date(Date.now() - 3600000).toISOString() },
            { title: 'Zurück im Mannschaftstraining', url: 'https://www.ligainsider.de/', date: '16.12.2026, 11:20 Uhr' }] });
        }
        if (path === '/api/news') {
          var T = ['Trainer deutet Startelf-Comeback an', 'Muskuläre Probleme: Einsatz fraglich', 'Nach Gelbsperre wieder im Kader',
            'Konkurrenzkampf auf der Sechs spitzt sich zu', 'Wechselgerüchte um den Stammspieler', 'Rückkehr ins Mannschaftstraining'];
          var ids = Object.keys(meta);
          return copy({ ready: true, items: T.map(function (t, k) {
            var id = ids[(k * 7) % ids.length], own = managers.filter(function (m) { return m.lineup.indexOf(id) >= 0 || m.bench.indexOf(id) >= 0; });
            return { title: meta[id].name + ': ' + t, url: 'https://www.ligainsider.de/', at: new Date(Date.now() - (k * 47 + 6) * 60000).toISOString(),
              player: meta[id].name, pos: POS[meta[id].pos], managers: own.map(function (m) { return m.name; }) };
          }) });
        }
        if (path === '/api/market') {
          return copy({ players: SUR.slice(0, 9).map(function (n, k) {
            return { id: 'm' + k, name: n, pos: ['TW', 'ABW', 'MF', 'ST'][k % 4], price: int(5, 250) * 100000, offers: [3, 2, 2, 1, 1, 0, 0, 0, 0][k],
              ends: new Date(Date.now() + int(20, 2800) * 60000).toISOString(), seller: k === 2 ? 'Toni' : null,
              change1: int(-300, 400) * 1000, change2: int(-300, 400) * 1000, s11: pick(['sicher', 'wackelt', 'alternative', 'raus', null]) };
          }) });
        }
        if (path === '/api/manager') {
          var mg = managers.filter(function (x) { return x.id === params.id; })[0];
          if (!mg) throw new Error('Diesen Manager gibt es nicht.');
          var tx = [], t = Date.now();
          for (var k = 0; k < 14; k++) {
            t -= int(4, 60) * 3600000;
            var buy = rnd() < 0.55, other = rnd() < 0.3 ? pick(MGRS.filter(function (x) { return x !== mg.name; })) : null;
            tx.push({ date: new Date(t).toISOString(), player: pick(SUR), kind: buy ? 'buy' : 'sell', price: int(5, 300) * 100000, other: other });
          }
          var bought = tx.filter(function (x) { return x.kind === 'buy'; }).reduce(function (a, x) { return a + x.price; }, 0);
          var sold = tx.filter(function (x) { return x.kind === 'sell'; }).reduce(function (a, x) { return a + x.price; }, 0);
          var since = new Date(Date.now() - 60 * 86400000).toISOString(), sp = mg.official.season;
          var achv = [{ name: 'Spieltagssieger', count: 2, amount: 2000000 }, { name: 'Kreisliga', count: 1, amount: 1000000 },
            { name: 'Topscorer', count: 3, amount: 300000 }, { name: 'Bronzenes Händchen', count: 1, amount: 250000 }];
          var M = { start: 50000000, sold: sold, bought: bought, loginDays: 61, loginBonus: 100000, login: 6100000, pointMoney: 1000, points: sp * 1000,
            achievements: 3550000 };
          M.estimate = M.start + sold - bought + M.login + M.points + M.achievements;
          var tvv = int(150, 300) * 1000000;
          M.maxDebt = -Math.round(tvv * 0.33); M.room = M.estimate - M.maxDebt;
          return copy({ id: mg.id, name: mg.name, placement: mg.official.seasonRank, seasonPoints: sp, averagePoints: Math.round(sp / 10),
            matchdayWins: int(0, 3), teamValue: int(150, 300) * 1000000, since: since, money: M,
            counts: { buys: tx.filter(function (x) { return x.kind === 'buy'; }).length, sells: tx.filter(function (x) { return x.kind === 'sell'; }).length },
            calibration: null, achievements: achv, transfers: tx });
        }
        return {};
      }
    };
  }

  $('demo').hidden = !DEMO;
  setTab('table');
  refresh(false);
})();
</script>
</body>
</html>
`;
