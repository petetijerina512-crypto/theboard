const PRICING = require('./pricing');
const https = require('https');

const mem = global.__boardOddsApiMem || (global.__boardOddsApiMem = {});

const SPORT_MAP = {
  mlb: 'baseball_mlb',
  nfl: 'americanfootball_nfl',
  ncaaf: 'americanfootball_ncaaf',
  ncaab: 'basketball_ncaab',
  nba: 'basketball_nba',
  nhl: 'icehockey_nhl',
  wnba: 'basketball_wnba',
  cfl: 'americanfootball_cfl',
  mls: 'soccer_usa_mls',
  epl: 'soccer_epl',
  laliga: 'soccer_spain_la_liga',
  bundesliga: 'soccer_germany_bundesliga',
  seriea: 'soccer_italy_serie_a',
  ligue1: 'soccer_france_ligue_one',
  ucl: 'soccer_uefa_champs_league',
  uel: 'soccer_uefa_europa_league',
  ligamx: 'soccer_mexico_ligamx',
  facup: 'soccer_fa_cup',
  efl: 'soccer_efl_champ',
  ere: 'soccer_netherlands_eredivisie',
  liga_pt: 'soccer_portugal_primeira_liga',
  brazil: 'soccer_brazil_campeonato',
  ligaarg: 'soccer_argentina_primera_division',
  superlig: 'soccer_turkey_super_league',
  mma: 'mma_mixed_martial_arts',
  pfl: 'mma_mixed_martial_arts',
  boxing: 'boxing_boxing',
  tennis: 'tennis'
};


function tennisLabel(key) {
  return String(key || '')
    .replace(/^tennis_/, '')
    .replace(/_/g, ' ')
    .replace(/\batp\b/ig, 'ATP')
    .replace(/\bwta\b/ig, 'WTA')
    .replace(/\b\w/g, function (c) { return c.toUpperCase(); })
    .replace(/\bAtp\b/g, 'ATP')
    .replace(/\bWta\b/g, 'WTA');
}

// (1165) Tournaments the Odds API lists as open right now (the /sports list is free).
// Returns an array (possibly EMPTY: no tennis in season is a real answer, not an error) or
// null when the list itself could not be read. The old code swapped an empty list for six
// hard-coded tournament keys that had long ended, and treated "nothing open" as a failure.
async function activeTennisKeys(key) {
  const hit = mem['oddsapi:sports'];
  if (hit && hit.keys && Date.now() - hit.at < 30 * 60 * 1000) return hit.keys;
  try {
    const { json } = await getJson('https://api.the-odds-api.com/v4/sports?apiKey=' + encodeURIComponent(key));
    if (!Array.isArray(json)) return (hit && hit.keys) || null;
    const keys = json
      .map(s => s && s.key)
      .filter(k => /^tennis_(atp|wta)_/i.test(String(k || '')));
    mem['oddsapi:sports'] = { at: Date.now(), keys };
    return keys;
  } catch (e) {
    return (hit && hit.keys) || null;
  }
}

function getJson(url) {
  // (1169) once the daily credit cap has tripped, no call goes to the Odds API until midnight (Central).
  if (capTrippedNow()) { const err = new Error('odds credit cap reached'); err.code = 'CREDIT_CAP'; return Promise.reject(err); }
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'TheBoard/1.0' } }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try { recordUsage(res.headers); resolve({ status: res.statusCode, json: JSON.parse(body), headers: res.headers }); }
        catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.setTimeout(8000, () => { req.destroy(); reject(new Error('timeout')); });
  });
}


function pickBook(event) {
  const books = event.bookmakers || [];
  const prefer = ['draftkings', 'fanduel', 'betmgm', 'caesars', 'bovada'];
  for (let i = 0; i < prefer.length; i++) {
    const hit = books.find(b => b.key === prefer[i]);
    if (hit) return hit;
  }
  return books[0] || null;
}

// (1128) when the book last updated one market (ms), falling back to the book's own last_update
function marketUpd(book, key) {
  if (!book) return null;
  const m = (book.markets || []).find(x => x.key === key);
  const t = Date.parse((m && m.last_update) || book.last_update || '');
  return isNaN(t) ? null : t;
}
function marketMap(book) {
  const out = {};
  (book.markets || []).forEach(m => {
    out[m.key] = m.outcomes || [];
  });
  return out;
}

function priceFor(outcomes, name) {
  const n = String(name || '').toLowerCase();
  const hit = (outcomes || []).find(o => String(o.name || '').toLowerCase() === n);
  return hit && hit.price != null ? Number(hit.price) : null;
}


function lineFor(outcomes, name) {
  const n = String(name || '').toLowerCase();
  const hit = (outcomes || []).find(o => String(o.name || '').toLowerCase() === n);
  return hit && hit.point != null ? Number(hit.point) : null;
}

// (1164) soccer h2h is the 1X2 market (home / draw / away). Keep Draw as mlD for soccer only.
const SOCCER_SPORT_KEYS = { mls:1, epl:1, laliga:1, bundesliga:1, seriea:1, ligue1:1, ucl:1, uel:1, ligamx:1, facup:1, efl:1, ere:1, liga_pt:1, brazil:1, ligaarg:1, superlig:1, libertadores:1 };
function isSoccerSport(sport) {
  const k = String(sport || '');
  if (SOCCER_SPORT_KEYS[k]) return true;
  const mapped = SPORT_MAP[k];
  return !!(mapped && /^soccer_/.test(mapped)) || /^soccer/.test(k);
}
function drawPrice(outcomes) {
  const hit = (outcomes || []).find(o => o && /^(draw|tie|x)$/i.test(String(o.name || '').trim()));
  return hit && hit.price != null && Number.isFinite(Number(hit.price)) ? Number(hit.price) : null;
}
function soccerMlD(sport, outcomes) {
  return isSoccerSport(sport) ? drawPrice(outcomes) : null;
}

function minTotal(sport) {
  if (sport === 'ncaaf' || sport === 'nfl' || sport === 'cfl') return 28;
  if (sport === 'nba' || sport === 'ncaab' || sport === 'wnba') return 90;
  if (sport === 'mlb') return 6.5;
  if (sport === 'nhl') return 4.5;
  if (sport === 'mls' || sport === 'epl' || sport === 'laliga' || sport === 'bundesliga' || sport === 'seriea' || sport === 'ligue1' || sport === 'ucl' || sport === 'uel' || sport === 'ligamx') return 1.75;
  return 0;
}
// (1128) The full-game total comes from ONE book, in the same order as spreads and moneylines
// (DraftKings, FanDuel, BetMGM, Caesars, Bovada, then any other): the first book with a real
// full-game total (at or above the sport's floor, so a mislabeled team / half total is skipped).
// It used to take the highest total from any book, so the number and its price could come from
// different books than the rest of the game.
const BOOK_ORDER = ['draftkings', 'fanduel', 'betmgm', 'caesars', 'bovada'];
function booksInOrder(event) {
  const books = (event.bookmakers || []).slice();
  const rank = b => { const i = BOOK_ORDER.indexOf(b.key); return i < 0 ? BOOK_ORDER.length : i; };
  return books.map((b, i) => [b, i]).sort((x, y) => rank(x[0]) - rank(y[0]) || x[1] - y[1]).map(x => x[0]);
}
function fullGameTotals(event, sport) {
  const floor = minTotal(sport);
  for (const book of booksInOrder(event)) {
    const m = (book.markets || []).find(x => x.key === 'totals');
    if (!m) continue;
    const over = (m.outcomes || []).find(o => /^over$/i.test(o.name) && o.point != null);
    if (!over) continue;
    const pt = Number(over.point);
    if (isNaN(pt) || pt < floor) continue;
    const under = (m.outcomes || []).find(o => /^under$/i.test(o.name) && Number(o.point) === pt);
    return { point: pt, totO: over.price, totU: under && under.price != null ? under.price : null, book: book.key };
  }
  return null;
}


function ouLine(outcomes) {
  const over = (outcomes || []).find(o => /^over$/i.test(o.name));
  const under = (outcomes || []).find(o => /^under$/i.test(o.name));
  if (!over || over.point == null) return null;
  return { line: Number(over.point), over: over.price != null ? Number(over.price) : null, under: under && under.price != null ? Number(under.price) : null };
}
function teamLine(outcomes, team) {
  const want = String(team || '').toLowerCase();
  const mine = (outcomes || []).filter(o => String(o.description || '').toLowerCase() === want);
  return ouLine(mine);
}
function stamp(pack, upd) { if (pack) pack.upd = upd; return pack; }
function normalizeExtras(event) {
  const book = pickBook(event);
  if (!book) return null;
  const mk = marketMap(book);
  const home = event.home_team;
  const away = event.away_team;
  const extras = {
    h1: stamp(ouLine(mk.totals_h1), marketUpd(book, 'totals_h1')),
    ttH: stamp(teamLine(mk.team_totals, home), marketUpd(book, 'team_totals')),
    ttA: stamp(teamLine(mk.team_totals, away), marketUpd(book, 'team_totals')),
    h1H: stamp(teamLine(mk.team_totals_h1, home), marketUpd(book, 'team_totals_h1')),
    h1A: stamp(teamLine(mk.team_totals_h1, away), marketUpd(book, 'team_totals_h1'))
  };
  // (1130) pregame: a team total / 1st-half line the book has not touched for 15+ minutes while it kept updating
  // the rest of the game (e.g. college team totals left hanging at an old price) is suspended, so it never reaches
  // the board, and the bet-time check (same function, fresh copy) refuses it the same way. Live lines keep the
  // 2-minute live rule (the board and the check both apply it).
  const pre = !(Date.parse(event.commence_time) <= Date.now());
  const bookUpd = Date.parse(book.last_update || '');
  ['h1', 'ttH', 'ttA', 'h1H', 'h1A'].forEach(k => { const p = extras[k]; if (pre && p && p.upd != null && !isNaN(bookUpd) && bookUpd - p.upd > PRE_STALE_MS) extras[k] = null; });
  extras.book = book.key;
  if (!extras.h1 && !extras.ttH && !extras.ttA && !extras.h1H && !extras.h1A) return null;
  return extras;
}

function normalizeProps(event) {
  // (1137) each prop market from the first book (DraftKings, FanDuel, BetMGM, Caesars, Bovada, then any) that has it.
  // It used to take every prop from DraftKings only, so a market DraftKings had not posted yet was missing even when
  // FanDuel had it. The bet-time check reads this same list, so the price checked is the price shown.
  const books = booksInOrder(event);
  if (!books.length) return [];
  const labels = {
    player_pass_yds: 'Pass Yds', player_rush_yds: 'Rush Yds', player_receptions: 'Receptions',
    player_anytime_td: 'Anytime TD', player_pass_tds: 'Pass TDs',
    player_points: 'Points', player_rebounds: 'Rebounds', player_assists: 'Assists',
    player_goals: 'Goals', player_shots_on_goal: 'Shots',
    batter_hits: 'Hits', batter_home_runs: 'Home Runs', pitcher_strikeouts: 'Strikeouts',
    // (1130)
    player_pass_completions: 'Completions', player_pass_interceptions: 'Interceptions',
    player_reception_yds: 'Rec Yds', player_rush_attempts: 'Rush Att', player_pass_attempts: 'Pass Att',
    player_rush_reception_yds: 'Rush+Rec Yds', player_pass_rush_yds: 'Pass+Rush Yds',
    player_threes: 'Threes', player_points_rebounds_assists: 'Pts+Reb+Ast', player_points_rebounds: 'Pts+Reb',
    player_points_assists: 'Pts+Ast', player_rebounds_assists: 'Reb+Ast', player_steals: 'Steals',
    player_blocks: 'Blocks', player_turnovers: 'Turnovers',
    player_total_saves: 'Saves', player_blocked_shots: 'Blocked Shots',
    batter_rbis: 'RBIs', batter_runs_scored: 'Runs', batter_walks: 'Walks',
    pitcher_outs: 'Pitcher Outs', pitcher_earned_runs: 'Earned Runs', pitcher_hits_allowed: 'Hits Allowed'
  };
  const out = [];
  const taken = {};
  const mkts = [];
  books.forEach(b => (b.markets || []).forEach(m => {
    if (!m || !m.key || taken[m.key]) return;
    taken[m.key] = 1; mkts.push(m);
  }));
  Object.assign(labels, { player_reception_tds: 'Rec TDs', player_rush_reception_tds: 'Rush+Rec TDs', player_rush_longest: 'Longest Rush', player_reception_longest: 'Longest Rec',
    player_sacks: 'Sacks', player_solo_tackles: 'Solo Tackles', player_tackles_assists: 'Tackles+Ast', player_field_goals: 'Field Goals', player_kicking_points: 'Kicking Pts',
    player_blocks_steals: 'Blk+Stl', batter_hits_runs_rbis: 'H+R+RBI', batter_strikeouts: 'Batter Ks', pitcher_walks: 'Walks Allowed', player_goal_scorer_anytime: 'Anytime Goal' });   // (1142)
  mkts.forEach(m => {
    if (!m || !m.key) return;
    // (1142) alternate (milestone) props: one entry per player AND line, so each line is its own bet
    const alt = /_alternate$/.test(m.key);
    if (alt) {
      const base = m.key.replace(/_alternate$/, '');
      if (!labels[base]) return;
      const recs = {};
      (m.outcomes || []).forEach(o => {
        const player = String(o.description || '').trim();
        if (!player || o.point == null || o.price == null) return;
        const kk = player + '|' + o.point;
        const rec = recs[kk] || (recs[kk] = { player, market: m.key, label: labels[base] + ' (alt)', line: Number(o.point), over: null, under: null, yes: null, alt: true });
        if (/^over$/i.test(o.name)) rec.over = Number(o.price); else if (/^under$/i.test(o.name)) rec.under = Number(o.price);
      });
      Object.keys(recs).forEach(kk => out.push(recs[kk]));
      return;
    }
    if (m.key.indexOf('alternate') >= 0) return;
    if (!labels[m.key]) return;
    const byPlayer = {};
    (m.outcomes || []).forEach(o => {
      const player = String(o.description || '').trim();
      if (!player) return;
      if (!byPlayer[player]) byPlayer[player] = { player: player, market: m.key, label: labels[m.key], line: o.point != null ? Number(o.point) : null, over: null, under: null, yes: null };
      const rec = byPlayer[player];
      if (o.point != null) rec.line = Number(o.point);
      if (/^over$/i.test(o.name)) rec.over = o.price != null ? Number(o.price) : null;
      else if (/^under$/i.test(o.name)) rec.under = o.price != null ? Number(o.price) : null;
      else rec.yes = o.price != null ? Number(o.price) : null;
    });
    Object.keys(byPlayer).forEach(k => out.push(byPlayer[k]));
  });
  return out;
}


function normalizePeriod(sport, events, period) {
  const keys = {
    h1: ['spreads_h1', 'totals_h1', 'h2h_h1'],
    q1: ['spreads_q1', 'totals_q1', 'h2h_q1'],
    p1: ['spreads_p1', 'totals_p1', 'h2h_p1'],
    f5: ['spreads_1st_5_innings', 'totals_1st_5_innings', 'h2h_1st_5_innings'],
    s1: ['spreads_s1', 'totals_s1', 'h2h_s1'],   // (1142) tennis 1st set
    s2: ['spreads_s2', 'totals_s2', 'h2h_s2']    // (1142) tennis 2nd set (the feed lists the winner only)
  }[period] || ['spreads_h1', 'totals_h1', 'h2h_h1'];
  // (1142) any other period: its keys from PERIOD_MKTS (2nd half, quarters 2-4, periods 2-3, innings)
  const pk = String(PERIOD_MKTS[period] || '').split(',');
  const sprKey = ({ h1: 1, q1: 1, p1: 1, f5: 1, s1: 1, s2: 1 }[period] ? keys[0] : (pk.find(x => /^spreads_/.test(x)) || keys[0]));
  const totKey = ({ h1: 1, q1: 1, p1: 1, f5: 1, s1: 1, s2: 1 }[period] ? keys[1] : (pk.find(x => /^totals_/.test(x)) || keys[1]));
  const mlKey = ({ h1: 1, q1: 1, p1: 1, f5: 1, s1: 1, s2: 1 }[period] ? keys[2] : (pk.find(x => /^h2h_/.test(x)) || keys[2]));   // (1130) period moneyline (a tied period grades as a loss: house rule)
  return (events || []).map(ev => {
    // (1137) each period market (spread, total, moneyline) from the first book in order that posts it,
    // instead of everything from DraftKings only (a 1st-half spread FanDuel had was lost when DraftKings had none).
    const order = booksInOrder(ev);
    const bookFor = key => order.find(b => (b.markets || []).some(x => x.key === key && (x.outcomes || []).length)) || null;
    const bSp = bookFor(sprKey), bTot = bookFor(totKey), bMl = bookFor(mlKey);
    const book = bSp || bTot || bMl || pickBook(ev);
    const mk = {};
    if (bSp) mk[sprKey] = marketMap(bSp)[sprKey];
    if (bTot) mk[totKey] = marketMap(bTot)[totKey];
    if (bMl) mk[mlKey] = marketMap(bMl)[mlKey];
    const spr = mk[sprKey] || [];
    const tot = mk[totKey] || [];
    const over = tot.find(o => /^over$/i.test(o.name));
    const under = tot.find(o => /^under$/i.test(o.name));
    const ml = mk[mlKey] || [];
    return {
      sport,
      id: ev.id,
      home: ev.home_team,
      away: ev.away_team,
      commence: ev.commence_time,
      period,
      spread: lineFor(spr, ev.home_team),
      spH: priceFor(spr, ev.home_team),
      spA: priceFor(spr, ev.away_team),
      total: over && over.point != null ? Number(over.point) : null,
      totO: over && over.price != null ? Number(over.price) : null,
      totU: under && under.price != null ? Number(under.price) : null,
      mlH: priceFor(ml, ev.home_team),
      mlA: priceFor(ml, ev.away_team),
      mlD: soccerMlD(sport, ml),
      spUpd: marketUpd(bSp, sprKey),
      totUpd: marketUpd(bTot, totKey),
      mlUpd: mk[mlKey] ? marketUpd(bMl, mlKey) : null,
      book: book ? book.key : null
    };
  }).filter(g => g.spread != null || g.total != null || g.mlH != null || g.mlA != null || g.mlD != null);
}


// (1142) tennis set betting: the feed lists every set handicap / total sets line (alternate_set_*).
// The board offers one line of each: the handicap pair (same point, opposite signs) and the total
// whose two prices are closest to even, from the first book in board order that posts it.
function normalizeSets(sport, events) {
  const evenness = (a, b) => { const p = x => x < 0 ? -x / (-x + 100) : 100 / (x + 100); return Math.abs(p(a) - 0.5) + Math.abs(p(b) - 0.5); };
  return (events || []).map(ev => {
    const order = booksInOrder(ev);
    const bookFor = k => order.find(b => (b.markets || []).some(x => x.key === k && (x.outcomes || []).length)) || null;
    const bSp = bookFor('alternate_set_spreads'), bTot = bookFor('alternate_set_totals');
    const home = ev.home_team, away = ev.away_team;
    let sp = null, tot = null;
    if (bSp) {
      const outs = marketMap(bSp).alternate_set_spreads || [];
      outs.filter(o => o.name === home && o.point != null && o.price != null).forEach(h => {
        const a = outs.find(o => o.name === away && o.point != null && Number(o.point) === -Number(h.point) && o.price != null);
        if (!a) return;
        const sc = evenness(Number(h.price), Number(a.price));
        if (!sp || sc < sp.sc) sp = { sc, spread: Number(h.point), spH: Number(h.price), spA: Number(a.price) };
      });
    }
    if (bTot) {
      const outs = marketMap(bTot).alternate_set_totals || [];
      outs.filter(o => /^over$/i.test(o.name) && o.point != null && o.price != null).forEach(ov => {
        const un = outs.find(o => /^under$/i.test(o.name) && Number(o.point) === Number(ov.point) && o.price != null);
        if (!un) return;
        const sc = evenness(Number(ov.price), Number(un.price));
        if (!tot || sc < tot.sc) tot = { sc, total: Number(ov.point), totO: Number(ov.price), totU: Number(un.price) };
      });
    }
    return {
      sport, id: ev.id, home, away, commence: ev.commence_time, period: 'sets',
      spread: sp ? sp.spread : null, spH: sp ? sp.spH : null, spA: sp ? sp.spA : null,
      total: tot ? tot.total : null, totO: tot ? tot.totO : null, totU: tot ? tot.totU : null,
      mlH: null, mlA: null,
      spUpd: marketUpd(bSp, 'alternate_set_spreads'), totUpd: marketUpd(bTot, 'alternate_set_totals'), mlUpd: null,
      book: (bSp || bTot || pickBook(ev) || {}).key || null
    };
  }).filter(g => g.spread != null || g.total != null);
}

// (1142) soccer extras: both teams to score (y / n), double chance (hd = home or draw, ad = away or draw,
// ha = home or away), draw no bet (h / a). Each market from the first book in board order that posts it.
function normalizeSoccerX(ev) {
  const order = booksInOrder(ev);
  const bookFor = k => order.find(b => (b.markets || []).some(x => x.key === k && (x.outcomes || []).length)) || null;
  const home = String(ev.home_team || ''), away = String(ev.away_team || '');
  const has = (name, t) => String(name || '').toLowerCase().indexOf(t.toLowerCase()) >= 0;
  const out = {};
  const b1 = bookFor('btts');
  if (b1) { const o = marketMap(b1).btts || []; const y = o.find(x => /^yes$/i.test(x.name)), n = o.find(x => /^no$/i.test(x.name)); out.btts = { y: y ? Number(y.price) : null, n: n ? Number(n.price) : null, upd: marketUpd(b1, 'btts'), book: b1.key }; }
  const b2 = bookFor('double_chance');
  if (b2) {
    const o = marketMap(b2).double_chance || []; const dc = { hd: null, ad: null, ha: null, upd: marketUpd(b2, 'double_chance'), book: b2.key };
    const lc = v => String(v || '').trim().toLowerCase();
    o.forEach(x => {
      // "Arsenal or Draw" / "Draw or Chelsea" / "Arsenal or Chelsea": exact names first (one team name can sit inside another)
      const parts = String(x.name || '').split(/\s+or\s+|\s*\/\s*/i).map(lc);
      const exact = parts.length === 2 && parts.every(q => q === lc(home) || q === lc(away) || /^(draw|tie|x)$/.test(q));
      const d = exact ? parts.some(q => /^(draw|tie|x)$/.test(q)) : /draw|tie/i.test(x.name);
      const h = exact ? parts.indexOf(lc(home)) >= 0 : has(x.name, home), a = exact ? parts.indexOf(lc(away)) >= 0 : has(x.name, away);
      if (h && d && !a) dc.hd = Number(x.price); else if (a && d && !h) dc.ad = Number(x.price); else if (h && a && !d) dc.ha = Number(x.price);
    });
    out.dc = dc;
  }
  const b3 = bookFor('draw_no_bet');
  if (b3) { const o = marketMap(b3).draw_no_bet || []; out.dnb = { h: priceFor(o, home), a: priceFor(o, away), upd: marketUpd(b3, 'draw_no_bet'), book: b3.key }; }
  return (out.btts || out.dc || out.dnb) ? out : null;
}
// (1142) alternate team totals: every line each team has, from the board's book (pickBook)
function normalizeAltTT(ev) {
  const book = pickBook(ev);
  const o = book ? (marketMap(book).alternate_team_totals || []) : [];
  const lad = { h: {}, a: {} };
  o.forEach(x => {
    const t = String(x.description || '') === ev.home_team ? 'h' : String(x.description || '') === ev.away_team ? 'a' : null;
    if (!t || x.point == null || x.price == null) return;
    const r = lad[t][x.point] || (lad[t][x.point] = { point: Number(x.point), over: null, under: null });
    if (/^over$/i.test(x.name)) r.over = Number(x.price); else if (/^under$/i.test(x.name)) r.under = Number(x.price);
  });
  const list = t => Object.keys(lad[t]).map(k => lad[t][k]).sort((x, y) => x.point - y.point);
  const res = { h: list('h'), a: list('a'), upd: marketUpd(book, 'alternate_team_totals'), book: book ? book.key : null };
  return res.h.length || res.a.length ? res : null;
}

function normalizeLiveAlts(ev, sport) {
  const book = pickBook(ev);
  const mk = book ? marketMap(book) : {};
  const home = ev.home_team;
  const away = ev.away_team;
  const spr = (mk.alternate_spreads || []).concat(mk.spreads || []);
  const tot = (mk.alternate_totals || []).concat(mk.totals || []);
  const spreads = [];
  const seen = {};
  spr.forEach(o => {
    if (!o || o.point == null || o.price == null) return;
    const key = String(o.point);
    if (!seen[key]) seen[key] = { point: Number(o.point), home: null, away: null };
    if (String(o.name) === home) seen[key].home = Number(o.price);
    if (String(o.name) === away) seen[key].away = Number(o.price);
  });
  Object.keys(seen).forEach(k => spreads.push(seen[k]));
  spreads.sort((a, b) => a.point - b.point);
  const totals = [];
  const tseen = {};
  tot.forEach(o => {
    if (!o || o.point == null || o.price == null) return;
    const key = String(o.point);
    if (!tseen[key]) tseen[key] = { point: Number(o.point), over: null, under: null };
    if (/^over$/i.test(o.name)) tseen[key].over = Number(o.price);
    if (/^under$/i.test(o.name)) tseen[key].under = Number(o.price);
  });
  Object.keys(tseen).forEach(k => totals.push(tseen[k]));
  totals.sort((a, b) => a.point - b.point);
  const h2h = mk.h2h || [];
  return { spreads, totals, mlH: priceFor(h2h, home), mlA: priceFor(h2h, away), mlD: soccerMlD(sport, h2h) };
}

// (1128) Buy points: the book's real alternate lines. Each side keeps its own line, e.g. away +4.5,
// so a bought line is looked up exactly as the bettor holds it. Only the book the main board uses.
const BUY_MKTS = 'alternate_spreads,alternate_totals';
const BUY_SPORTS = { nfl: 1, ncaaf: 1, cfl: 1, nba: 1, ncaab: 1, wnba: 1 };
const BUY_MAX = 2;                       // points, either way (four half-point steps)
const BUY_MIN_PRICE = -200, BUY_MAX_PRICE = 150;   // same limit the board uses for spreads / totals
const BUY_CENTS = 10;                    // (1150) standard book juice per ordinary half-point
// House buy-points formula (1150): 10¢ per ½ pt, same math on the phone and at placement.
// NFL spreads pay 25¢ onto/off 3 and 15¢ onto/off 7; NCAAF pays 15¢ onto/off 3 (7 stays 10¢).
// NBA / WNBA / CFL / NCAAB spreads and every total stay a flat 10¢. Some books refuse to sell
// 3 and 7; we sell them at the premium instead. Alternate-line bets (leg.alt) are unchanged.
function buyEvenOdds(o) { return o === -100 ? 100 : o; }
function shiftJuice(odds, cents) {
  let o = Number(odds);
  if (!Number.isFinite(o) || !cents) return buyEvenOdds(o);
  const dir = cents > 0 ? 1 : -1;
  let left = Math.abs(Math.round(cents));
  while (left--) {
    if (dir > 0) {
      if (o >= 100) o = o === 100 ? -101 : o - 1;
      else o -= 1;
    } else {
      if (o <= -101) o = o === -101 ? 100 : o + 1;
      else o += 1;
    }
  }
  return buyEvenOdds(o);
}
function buyStepCents(sport, mkt, from, to) {
  if (mkt !== 'sp') return BUY_CENTS;
  const s = String(sport || '').toLowerCase();
  if (s !== 'nfl' && s !== 'ncaaf') return BUY_CENTS;
  const A = Math.abs(Number(from)), B = Math.abs(Number(to));
  const near = (x, y) => Math.abs(x - y) < 1e-9;
  const crossesKey = key => (near(A, key) && (near(B, key + 0.5) || near(B, key - 0.5))) || (near(B, key) && (near(A, key + 0.5) || near(A, key - 0.5)));
  if (crossesKey(3)) return s === 'nfl' ? 25 : 15;
  if (crossesKey(7)) return s === 'nfl' ? 15 : BUY_CENTS;
  return BUY_CENTS;
}
function buyJuiceDir(mkt, side, lineDir) {
  // Over: a lower total is a buy (pay juice). Spreads and Under: a higher number is a buy.
  return (mkt === 'tot' && String(side || '') === 'o') ? -lineDir : lineDir;
}
function boughtOdds(baseOdds, sport, mkt, baseLine, adj, side) {
  const steps = Math.round(Number(adj) * 2);
  if (!steps) return buyEvenOdds(Number(baseOdds));
  if (!Number.isFinite(Number(baseOdds)) || !Number.isFinite(Number(baseLine))) return null;
  const lineDir = steps > 0 ? 1 : -1;
  const juiceDir = buyJuiceDir(mkt, side, lineDir);
  let line = Number(baseLine);
  let odds = Number(baseOdds);
  for (let i = 0; i < Math.abs(steps); i++) {
    const next = Math.round((line + lineDir * 0.5) * 10) / 10;
    odds = shiftJuice(odds, juiceDir * buyStepCents(sport, mkt, line, next));
    line = next;
  }
  if (odds < BUY_MIN_PRICE || odds > BUY_MAX_PRICE) return null;
  return odds;
}
function normalizeBuyAlts(ev) {
  const book = pickBook(ev);
  if (!book) return null;
  const mk = marketMap(book);
  const out = { book: book.key, sp: { h: [], a: [] }, tot: { o: [], u: [] }, spUpd: marketUpd(book, 'alternate_spreads'), totUpd: marketUpd(book, 'alternate_totals') };
  (mk.alternate_spreads || []).forEach(o => {
    if (!o || o.point == null || o.price == null) return;
    const side = String(o.name) === ev.home_team ? 'h' : String(o.name) === ev.away_team ? 'a' : null;
    if (side) out.sp[side].push([Number(o.point), Number(o.price)]);
  });
  (mk.alternate_totals || []).forEach(o => {
    if (!o || o.point == null || o.price == null) return;
    const side = /^over$/i.test(o.name) ? 'o' : /^under$/i.test(o.name) ? 'u' : null;
    if (side) out.tot[side].push([Number(o.point), Number(o.price)]);
  });
  ['h', 'a'].forEach(k => out.sp[k].sort((x, y) => x[0] - y[0]));
  ['o', 'u'].forEach(k => out.tot[k].sort((x, y) => x[0] - y[0]));
  return out;
}
function altPrice(ba, mkt, side, line) {
  const list = ba && (mkt === 'sp' ? ba.sp : ba.tot);
  const rows = list && list[side];
  const hit = (rows || []).find(r => Math.abs(r[0] - line) < 0.001);
  return hit ? hit[1] : null;
}

function normalize(sport, events) {
  return (events || []).map(ev => {
    const book = pickBook(ev);
    const mk = book ? marketMap(book) : {};
    const h2h = mk.h2h || [];
    // (1142) tennis: the game handicap from the first book (in board order) that posts one; DraftKings
    // often has only the moneyline for a tennis match while Bovada / BetRivers post games spreads
    let sprBook = book;
    if (sport === 'tennis' && !((mk.spreads || []).length)) sprBook = booksInOrder(ev).find(b => (b.markets || []).some(x => x.key === 'spreads' && (x.outcomes || []).length)) || book;
    const spr = sprBook ? (marketMap(sprBook).spreads || []) : [];
    const totPick = fullGameTotals(ev, sport);
    const home = ev.home_team;
    const away = ev.away_team;
    const over = totPick;
    const under = totPick;
    return {
      sport,
      id: ev.id,
      home,
      away,
      tournament: ev.tournament || '',
      skey: sport === 'tennis' ? String(ev.sport_key || '') : undefined,   // (1142) the tournament's feed key (tennis event calls need it)
      commence: ev.commence_time,
      mlH: priceFor(h2h, home),
      mlA: priceFor(h2h, away),
      mlD: soccerMlD(sport, h2h),
      spread: lineFor(spr, home),
      spH: priceFor(spr, home),
      spA: priceFor(spr, away),
      total: totPick ? totPick.point : null,
      totO: totPick && totPick.totO != null ? Number(totPick.totO) : null,
      totU: totPick && totPick.totU != null ? Number(totPick.totU) : null,
      totBook: totPick ? totPick.book : null,
      spBook: sport === 'tennis' && sprBook ? sprBook.key : undefined,
      rotH: ev.home_rotation != null ? Number(ev.home_rotation) : null,   // (1130) rotation numbers (free with the same call)
      rotA: ev.away_rotation != null ? Number(ev.away_rotation) : null,
      book: book ? book.key : null
    };
  });
}


// ---------------------------------------------------------------------------
// (1115) Shared odds cache.
// Every phone used to call the paid Odds API on its own. Now one cached copy is
// kept in Netlify Blobs (store "odds-cache") and shared by everyone, so credits
// depend on how long games run, not on how many phones are open.
// - Each kind of data has its own freshness (see TTL below).
// - When an entry goes stale, only one request refreshes it (a short lock in the
//   store); everyone else keeps getting the last copy for those few seconds.
// - "fresh=1" (bet-time price check) means "no older than 10 seconds".
// - If the store is down or slow, the function fetches directly like before,
//   so odds never go blank because of the cache.
// ---------------------------------------------------------------------------
const CACHE_STORE = 'odds-cache';
const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN;
const STALE_ERROR_MAX_MS = 60 * MIN;   // (1165) longest an old copy may be served while the feed is failing
const TTL = {
  live: 20 * SEC,        // main lines for a sport with a game in progress
  today: 4 * MIN,        // main lines, next game within 16 hours
  later: 30 * MIN,       // main lines, nothing for 16+ hours
  empty: 60 * SEC,       // no games listed right now
  altLive: 25 * SEC,     // live card alternate lines
  altBuy: 60 * SEC,      // (1128) buy-points ladder (pregame alternate lines), fetched only when someone taps +/-
  props: 10 * MIN,
  teamTotals: 30 * MIN,
  teamTotalsSoon: 10 * MIN,   // (1130) game starts within 6 hours: a pulled team total leaves the board within 10 minutes
  scores: 4 * MIN,            // (1130) /scores cross-check before auto-grading
  period: 10 * MIN,
  futures: 6 * HOUR,
  priceCheck: 10 * SEC,  // fresh=1 / bet-time check: never older than this
  eventMain: 10 * SEC
};
const PERIOD_PAGE = 16, PERIOD_MAX_PAGES = 10;
const LIVE_STALE_MS = 2 * MIN;   // (1128) a live period / team-total price the book hasn't updated for this long is refused
const LOCK_MS = 15 * SEC;      // a refresh in progress blocks other refreshers for at most this long
const BLOB_TIMEOUT = 1000;     // slow store = treat as down and go direct
const BLOB_DOWN_MS = 60 * SEC;  // after a store failure, skip the store for a minute in this instance

let testStore;                 // tests only: a mock store, or null for "store down"
function _setTestStore(s) { testStore = s; }

function withTimeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('blob timeout')), ms); })])
    .finally(() => clearTimeout(t));
}
// Same initialization as board.js getStore(), with its own store name.
async function cacheStore(event) {
  if (testStore !== undefined) return testStore;
  const mod = require('@netlify/blobs');
  if (process.env.NETLIFY_SITE_ID && process.env.NETLIFY_AUTH_TOKEN) {
    return mod.getStore({ name: CACHE_STORE, siteID: process.env.NETLIFY_SITE_ID, token: process.env.NETLIFY_AUTH_TOKEN });
  }
  if (event && event.blobs && mod.connectLambda) { try { mod.connectLambda(event); } catch (e) {} }
  return mod.getStore({ name: CACHE_STORE, consistency: 'strong' });
}
function makeCtx(event) {
  let p = null;
  return { store() {
    if (mem.__blobDownUntil && Date.now() < mem.__blobDownUntil) return Promise.resolve(null);
    if (!p) p = cacheStore(event).catch(() => null);
    return p;
  } };
}
async function blobGet(store, key) {
  try {
    let r;
    try { r = await withTimeout(store.getWithMetadata(key, { type: 'json', consistency: 'strong' }), BLOB_TIMEOUT); }
    catch (e) {
      if (String(e && e.message || '').indexOf('consistency') >= 0) r = await withTimeout(store.getWithMetadata(key, { type: 'json' }), BLOB_TIMEOUT);
      else throw e;
    }
    return r ? { data: r.data, etag: r.etag } : null;
  } catch (e) { mem.__blobDownUntil = Date.now() + BLOB_DOWN_MS; return { failed: true }; }
}
async function blobSet(store, key, val, opts) {
  try { const w = await withTimeout(store.setJSON(key, val, opts || {}), BLOB_TIMEOUT); return !(w && w.modified === false); }
  catch (e) { mem.__blobDownUntil = Date.now() + BLOB_DOWN_MS; return false; }
}
// One refresher at a time across all function instances.
async function takeLock(store, key) {
  const lk = 'lock:' + key;
  const cur = await blobGet(store, lk);
  if (!cur || cur.failed) {
    if (cur && cur.failed) return true;          // store trouble: just refresh
    return blobSet(store, lk, { at: Date.now() }, { onlyIfNew: true });
  }
  if (cur.data && Date.now() - Number(cur.data.at || 0) < LOCK_MS) return false;
  return blobSet(store, lk, { at: Date.now() }, cur.etag ? { onlyIfMatch: cur.etag } : {});
}
function pruneMem() {
  const keys = Object.keys(mem).filter(k => k.indexOf('c:') === 0);
  if (keys.length <= 400) return;
  keys.sort((a, b) => (mem[a].at || 0) - (mem[b].at || 0)).slice(0, keys.length - 300).forEach(k => { delete mem[k]; });
}
const inflight = {};
// Returns { json, status, src }. produce() returns { json, status, cacheable, failed }.
async function cached(ctx, key, ttlOf, maxAge, produce) {
  const mk = 'c:' + key;
  const age = e => Date.now() - Number(e.at || 0);
  // (1169) Odds API entries (not ESPN) are never treated as fresher than their per-kind floor, whoever asks.
  const guarded = ODDS_KEY_RE.test(key);
  const floor = guarded ? floorFor(key) : 0;
  const limit = e => Math.max(floor, Math.min(ttlOf(e.json), maxAge || Infinity));
  let e = mem[mk];
  if (e && age(e) < limit(e)) return { json: e.json, status: 200, src: 'mem' };
  // (1169) daily credit cap: the flag is read from the shared counter (cached 15s per instance; mem only if the store is down)
  let capped = false;
  if (guarded) { try { capped = (await loadCredits(ctx)).capped === true; } catch (err) { capped = capTrippedNow(); } }
  const store = await ctx.store();
  if (store) {
    const b = await blobGet(store, mk);
    if (b && b.data && b.data.at && (!e || b.data.at > e.at)) { e = b.data; mem[mk] = e; }
    if (e && age(e) < limit(e)) return { json: e.json, status: 200, src: 'blob' };
    if (capped && e && e.json) return { json: e.json, status: 200, src: 'capped' };
    // Stale copy and someone else is already refreshing it: hand out the stale copy.
    // Never for price checks (maxAge set): those always get a copy <= 20s old.
    if (e && !maxAge && age(e) < limit(e) * 4 + 2 * MIN) {
      const mine = await takeLock(store, mk);
      if (!mine) return { json: e.json, status: 200, src: 'stale' };
    }
  }
  if (capped && e && e.json) return { json: e.json, status: 200, src: 'capped' };
  // (1169) a failed / uncacheable attempt is not repeated for a few seconds (every request used to call the API again)
  if (guarded) {
    const a = mem['a:' + mk];
    if (a && Date.now() - a.at < (maxAge ? FAIL_GAP_PRICE_MS : FAIL_GAP_MS)) {
      if (e && e.json) return { json: e.json, status: 200, src: 'window' };
      if (a.json) return { json: a.json, status: a.status || 200, src: 'window' };
    }
  }
  if (!inflight[mk]) inflight[mk] = Promise.resolve().then(produce).finally(() => { delete inflight[mk]; });
  let r;
  try { r = await inflight[mk]; }
  catch (err) { r = { failed: true, thrown: true, json: { games: [], error: String(err && err.message || err) }, status: 200 }; }
  if (guarded) { if (r.cacheable) delete mem['a:' + mk]; else mem['a:' + mk] = { at: Date.now(), json: r.json, status: r.status }; }
  if (r.cacheable) {
    const entry = { at: Date.now(), json: r.json };
    mem[mk] = entry; pruneMem();
    if (store && !(mem.__blobDownUntil && Date.now() < mem.__blobDownUntil)) await blobSet(store, mk, entry);
    return { json: r.json, status: r.status || 200, src: 'miss' };
  }
  // Odds API unreachable (network error): keep showing the last good odds instead of going blank,
  // like the old in-memory fallback did. Never for price checks (fresh=1): those must see the real answer.
  // 1161: also reuse the last blob when the Odds API answered with an error (not only thrown timeouts). Never for price checks (maxAge / fresh=1).
  // (1165) ...but only for an hour. An old copy used to be served for ever (tennis kept a Nov 22 match for 10 days).
  // Past the cap the real (empty / error) answer goes out instead.
  // (1169) cap tripped while this request was in flight: any old copy is better than none until midnight
  if (guarded && capTrippedNow() && e && e.json) return { json: e.json, status: 200, src: 'capped' };
  if ((r.thrown || r.failed) && !maxAge && e && e.json && age(e) < STALE_ERROR_MAX_MS) return { json: e.json, status: 200, src: 'stale-error' };
  return { json: r.json, status: r.status || 200, src: 'miss' };
}

// ---- credit usage (from the Odds API response headers) ----
// (1169) Credit safeguards. Everything here reads the x-requests-used / x-requests-last headers of the
// Odds API's own answers, so it also counts calls made by other function instances.
//  - daily cap (America/Chicago day): once today's credits reach the cap, no call goes out until midnight;
//    the last cached odds keep being served, and one Telegram alert is sent.
//  - hourly spike alert: one alert when a single hour uses far more than normal (max one per hour, 3 a day).
//  - low-credit alert: below 20K left, once per level (20K, 10K, 5K, 1K), not every day.
// Counters live in the odds-cache blob store (key "credits"). If that store errors, the counters keep
// working in this instance's memory and cached odds keep being served; nothing here ever throws.
const SPIKE_MAX_PER_DAY = 3;
const LOW_LEVELS = [20000, 10000, 5000, 1000];   // alert when remaining first drops below each level
const LOW_CREDITS = LOW_LEVELS[0];
const CREDITS_KEY = 'credits';
const CREDITS_LOAD_MS = 15 * SEC;     // how often one instance re-reads the shared counter
const CREDITS_SAVE_MS = 30 * SEC;     // how often one instance writes it (a cap trip or alert is written at once)
const ODDS_KEY_RE = /^(main|per|fut|ev|scores):/;   // cache keys that cost Odds API credits (ESPN keys do not)
const FLOOR_MS = { main: 10 * SEC, ev: 10 * SEC, per: 60 * SEC, fut: 10 * MIN, scores: 60 * SEC };   // never fetched more often, whoever asks
const FAIL_GAP_MS = 30 * SEC;          // a failed / uncacheable attempt is not repeated sooner (price checks: 5s)
const FAIL_GAP_PRICE_MS = 5 * SEC;
function envNum(name, dflt) { const v = Number(process.env[name]); return isFinite(v) && v > 0 ? v : dflt; }
function dailyCap() { return envNum('ODDS_DAILY_CAP', 2000); }
function spikeHourly() { return envNum('ODDS_HOURLY_SPIKE', 300); }
function floorFor(key) { return FLOOR_MS[String(key).split(':')[0]] || 0; }
function chiParts(ms) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
  const p = {};
  f.formatToParts(new Date(ms)).forEach(x => { p[x.type] = x.value; });
  return { day: p.year + '-' + p.month + '-' + p.day, hour: p.hour };
}
function freshCredits(day) {
  return { day, gen: 0, base: null, maxUsed: null, local: 0, hours: {}, hourLocal: {}, capped: false, cappedAt: null,
    alerts: { cap: false, spikeHours: [] }, loadedAt: 0, savedAt: 0, dirty: false, storeFailed: false };
}
function crToday() {
  const t = chiParts(Date.now());
  let c = mem.__cr;
  if (!c || c.day !== t.day) c = mem.__cr = freshCredits(t.day);
  return { c, hour: t.hour };
}
function creditsToday(c) {
  const byHeader = c.base != null && c.maxUsed != null ? Math.max(0, c.maxUsed - c.base) : 0;
  return Math.max(byHeader, c.local || 0);
}
function creditsHour(c, hour) {
  const hb = c.hours[hour];
  const byHeader = hb != null && c.maxUsed != null ? Math.max(0, c.maxUsed - hb) : 0;
  return Math.max(byHeader, c.hourLocal[hour] || 0);
}
function capTrippedNow() {
  try { const c = mem.__cr; return !!(c && c.capped && c.day === chiParts(Date.now()).day); } catch (e) { return false; }
}
function recordCredits(h) {
  const { c, hour } = crToday();
  const lastRaw = Number(h['x-requests-last']);
  const last = isFinite(lastRaw) && lastRaw > 0 ? lastRaw : 0;
  if (last) { c.local += last; c.hourLocal[hour] = (c.hourLocal[hour] || 0) + last; }
  if (h['x-requests-used'] != null && isFinite(Number(h['x-requests-used']))) {
    const used = Number(h['x-requests-used']);
    if (c.maxUsed != null && c.base != null && used + 1000 < c.base) {
      // the monthly counter was reset (it went down by a lot): start today's count over
      c.gen++; c.base = used - last; c.maxUsed = used; c.hours = {}; c.hours[hour] = used - last; c.local = last; c.hourLocal = {}; c.hourLocal[hour] = last;
    } else {
      if (c.base == null || used - last < c.base) c.base = used - last;
      if (c.hours[hour] == null || used - last < c.hours[hour]) c.hours[hour] = used - last;
      if (c.maxUsed == null || used > c.maxUsed) c.maxUsed = used;
    }
  }
  c.dirty = true;
  if (!c.capped && creditsToday(c) >= dailyCap()) { c.capped = true; c.cappedAt = Date.now(); }
}
function mergeCredits(c, d) {
  if (!d || d.day !== c.day) return;
  const dg = Number(d.gen || 0);
  if (dg > c.gen) {   // the other copy saw a monthly reset that this one has not: its numbers win
    c.gen = dg; c.base = d.base; c.maxUsed = d.maxUsed; c.hours = Object.assign({}, d.hours || {}); c.local = d.local || 0; c.hourLocal = Object.assign({}, d.hourLocal || {});
  } else if (dg === c.gen) {
    if (d.base != null && (c.base == null || d.base < c.base)) c.base = d.base;
    if (d.maxUsed != null && (c.maxUsed == null || d.maxUsed > c.maxUsed)) c.maxUsed = d.maxUsed;
    Object.keys(d.hours || {}).forEach(k => { if (c.hours[k] == null || d.hours[k] < c.hours[k]) c.hours[k] = d.hours[k]; });
    if ((d.local || 0) > c.local) c.local = d.local;
    Object.keys(d.hourLocal || {}).forEach(k => { if ((d.hourLocal[k] || 0) > (c.hourLocal[k] || 0)) c.hourLocal[k] = d.hourLocal[k]; });
  } else return;
  if (d.capped) { c.capped = true; c.cappedAt = c.cappedAt || d.cappedAt || Date.now(); }
  const da = d.alerts || {};
  if (da.cap) c.alerts.cap = true;
  (da.spikeHours || []).forEach(h => { if (c.alerts.spikeHours.indexOf(h) < 0) c.alerts.spikeHours.push(h); });
  if (!c.capped && creditsToday(c) >= dailyCap()) { c.capped = true; c.cappedAt = Date.now(); }
}
function snapshotCredits(c) {
  return { day: c.day, gen: c.gen, base: c.base, maxUsed: c.maxUsed, local: c.local, hours: c.hours, hourLocal: c.hourLocal,
    capped: c.capped, cappedAt: c.cappedAt, alerts: { cap: c.alerts.cap, spikeHours: c.alerts.spikeHours.slice() }, at: Date.now() };
}
// Reads the shared counter (at most every 15s per instance). Never throws; falls back to this instance's memory.
async function loadCredits(ctx) {
  const { c } = crToday();
  if (Date.now() - c.loadedAt < CREDITS_LOAD_MS) return c;
  c.loadedAt = Date.now();
  try {
    const store = await ctx.store();
    if (!store) { c.storeFailed = true; return c; }
    const r = await blobGet(store, CREDITS_KEY);
    if (r && r.failed) { c.storeFailed = true; return c; }
    c.storeFailed = false;
    if (r && r.data) mergeCredits(c, r.data);
  } catch (e) { c.storeFailed = true; }
  return c;
}
// Alerts that are due right now (a pure function of the counter; it does not change it).
function dueAlerts(c, hour, remaining) {
  const out = [];
  const used = creditsToday(c), cap = dailyCap();
  if (c.capped && !c.alerts.cap) {
    out.push({ kind: 'cap', apply: a => { a.cap = true; },
      msg: 'The Board: Odds API daily credit cap reached (' + used + ' credits used today, cap ' + cap + ', Central time). Odds are served from the last cached copy until midnight CT.' + (remaining != null ? ' ' + remaining + ' credits left this month.' : '') });
  }
  const hu = creditsHour(c, hour);
  if (hu > spikeHourly() && c.alerts.spikeHours.indexOf(hour) < 0 && c.alerts.spikeHours.length < SPIKE_MAX_PER_DAY) {
    out.push({ kind: 'spike', apply: a => { a.spikeHours.push(hour); },
      msg: 'The Board: Odds API credit spike. ' + hu + ' credits used in the hour starting ' + hour + ':00 CT (normal is far less). ' + used + ' of ' + cap + ' used today.' });
  }
  return out;
}
// Saves the counter and returns the alerts this instance should send (claimed with a conditional write
// so two instances do not both send). If the store is down the claim is local to this instance.
async function flushCredits(ctx, force) {
  const { c, hour } = crToday();
  const now = Date.now();
  const rem = mem.__usage && mem.__usage.remaining != null ? mem.__usage.remaining : null;
  const urgent = dueAlerts(c, hour, rem).length > 0;
  if (!force && !urgent && (!c.dirty || now - c.savedAt < CREDITS_SAVE_MS)) return [];
  c.savedAt = now; c.dirty = false;
  let store = null;
  try { store = await ctx.store(); } catch (e) { store = null; }
  if (!store) { c.storeFailed = true; return claimLocal(c, hour, rem); }
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await blobGet(store, CREDITS_KEY);
    if (r && r.failed) { c.storeFailed = true; return claimLocal(c, hour, rem); }
    if (r && r.data) mergeCredits(c, r.data);
    const due = dueAlerts(c, hour, rem);
    const snap = snapshotCredits(c);
    due.forEach(d => d.apply(snap.alerts));
    const ok = await blobSet(store, CREDITS_KEY, snap, r && r.etag ? { onlyIfMatch: r.etag } : { onlyIfNew: true });
    if (ok) { c.storeFailed = false; due.forEach(d => d.apply(c.alerts)); return due; }
    if (mem.__blobDownUntil && Date.now() < mem.__blobDownUntil) { c.storeFailed = true; return claimLocal(c, hour, rem); }
  }
  return [];   // lost the race three times: another instance is writing it, and will send
}
function claimLocal(c, hour, rem) {
  const due = dueAlerts(c, hour, rem);
  due.forEach(d => d.apply(c.alerts));
  return due;
}
function recordUsage(h) {
  if (!h) return;
  try { recordCredits(h); } catch (e) {}
  const rem = h['x-requests-remaining'], used = h['x-requests-used'], last = h['x-requests-last'];
  if (rem == null && used == null) return;
  const u = mem.__usage || (mem.__usage = {});
  if (rem != null) u.remaining = Number(rem);
  if (used != null) u.used = Number(used);
  if (last != null) u.last = Number(last);
  u.at = Date.now();
  u.dirty = true;
}
function lowLevelFor(remaining) {
  // the smallest level the balance is under (e.g. 8,000 left -> 10,000); null when it is not under 20K
  let lvl = null;
  LOW_LEVELS.forEach(l => { if (remaining < l) lvl = l; });
  return lvl;
}
async function lowAlert(store, u) {
  if (u.remaining == null) return;
  const lvl = lowLevelFor(u.remaining);
  if (lvl == null) {
    // back above 20K (new month or a new plan): forget the old alert so the next dip alerts again
    if (mem.__lowLevel === null) return;
    mem.__lowLevel = null;
    if (store) {
      const cur = await blobGet(store, 'alert-low2');
      if (cur && !cur.failed && cur.data && cur.data.lvl != null) await blobSet(store, 'alert-low2', { lvl: null, at: Date.now() });
    }
    return;
  }
  let last = mem.__lowLevel;   // undefined = not read yet, null = nothing alerted, number = last level alerted
  if (last === undefined || last === null) {
    last = null;
    if (store) { const cur = await blobGet(store, 'alert-low2'); if (cur && !cur.failed && cur.data && cur.data.lvl != null) last = cur.data.lvl; }
  }
  if (last != null && lvl >= last) { mem.__lowLevel = last; return; }   // already told at this level (or a lower one)
  mem.__lowLevel = lvl;
  if (store) await blobSet(store, 'alert-low2', { lvl, at: Date.now(), remaining: u.remaining });
  try { await require('./board').sendAlert('The Board: Odds API credits are low (' + u.remaining + ' left this month).'); } catch (e) {}
}
async function flushUsage(ctx) {
  try {
    const due = await flushCredits(ctx, false);
    for (const d of due) { try { await require('./board').sendAlert(d.msg); } catch (e) {} }
  } catch (e) {}
  const u = mem.__usage;
  if (!u || !u.dirty || (u.savedAt && Date.now() - u.savedAt < 30 * SEC)) return;
  const store = await ctx.store();
  if (!store) { u.dirty = false; u.savedAt = Date.now(); try { await lowAlert(null, u); } catch (e) {} return; }
  u.dirty = false; u.savedAt = Date.now();
  await blobSet(store, 'usage', { remaining: u.remaining, used: u.used, last: u.last, at: u.at });
  try { await lowAlert(store, u); } catch (e) {}
}
async function usageReply(event, headers) {
  try {
    const B = require('./board');
    const st0 = await B.getStore(event);
    const { st } = await B.readState(st0);
    const me = B.requireUser(st, event);
    if (!B.isAdmin(me)) return { statusCode: 403, headers, body: JSON.stringify({ error: 'Admin only.' }) };
    const store = await makeCtx(event).store();
    let u = null;
    if (store) { const r = await blobGet(store, 'usage'); if (r && r.data) u = r.data; }
    const m = mem.__usage;
    if (m && m.at && (!u || m.at > u.at)) u = { remaining: m.remaining, used: m.used, last: m.last, at: m.at };
    // (1169) today's credits (Central day) and the cap state, from the same counter the cap uses
    const cx = makeCtx(event);
    const cr0 = crToday().c; cr0.loadedAt = 0;
    const c = await loadCredits(cx);
    const hr = crToday().hour;
    const used = creditsToday(c), cap = dailyCap();
    const today = { day: c.day, credits: used, cap, capped: c.capped === true, creditsLeftToday: Math.max(0, cap - used),
      hour: hr, hourCredits: creditsHour(c, hr), spikeThreshold: spikeHourly(), counterStore: c.storeFailed ? 'down (using this instance only)' : 'ok',
      status: c.capped ? 'CAPPED: serving cached odds until midnight CT' : 'ok' };
    return { statusCode: 200, headers, body: JSON.stringify({ usage: u, today }) };
  } catch (e) {
    const code = e && e.status ? e.status : 500;
    return { statusCode: code, headers, body: JSON.stringify({ error: code === 500 ? 'Server error' : e.message }) };
  }
}

function mainTtl(json) {
  const g = (json && json.games) || [];
  if (!g.length) return TTL.empty;
  const t = Date.now();
  let live = false, soon = false;
  g.forEach(x => {
    const c = Date.parse(x && x.commence);
    if (isNaN(c)) return;
    if (c <= t) live = true; else if (c - t < 16 * HOUR) soon = true;
  });
  return live ? TTL.live : soon ? TTL.today : TTL.later;
}
function periodOfMkts(mkts) {
  const s = String(mkts || '');
  const exact = Object.keys(PERIOD_MKTS).find(k => PERIOD_MKTS[k] === s);   // (1142) every period by its exact market list
  if (exact) return exact;
  const m = /(?:^|,)spreads_(h1|q1|p1|1st_5_innings)(?:,|$)/.exec(s);
  return m ? (m[1] === '1st_5_innings' ? 'f5' : m[1]) : null;
}
function eventTtl(mkts, json) {
  if (mkts === BUY_MKTS) return TTL.altBuy;
  if (mkts.indexOf('team_totals') >= 0) {
    const c = Date.parse(json && json.games && json.games[0] && json.games[0].commence);
    return !isNaN(c) && c - Date.now() < 6 * HOUR ? TTL.teamTotalsSoon : TTL.teamTotals;
  }
  if (periodOfMkts(mkts)) return TTL.period;
  if (mkts.indexOf('alternate_') >= 0) return TTL.altLive;
  if (/player_|batter_|pitcher_/.test(mkts)) return TTL.props;
  return TTL.eventMain;
}

// (1116) One place that answers every odds question, used by the page (handler) and by state.js placeBet.
// (1165) How long after its start time a game may still be listed / priced, by sport. Generous on purpose so a
// real in-play game (rain delay, overtime, long tennis day) is never cut; the odds feed itself drops finished games
// within minutes, so this only ever removes stale copies (old cache served while the feed was failing).
const MAX_STARTED_MS = { nfl: 7 * HOUR, ncaaf: 7 * HOUR, cfl: 7 * HOUR, nba: 6 * HOUR, nhl: 6 * HOUR, ncaab: 6 * HOUR, wnba: 6 * HOUR,
  mlb: 9 * HOUR, soccer: 5 * HOUR, mma: 12 * HOUR, ufc: 12 * HOUR, boxing: 12 * HOUR, tennis: 14 * HOUR };
const MAX_STARTED_DEFAULT_MS = 8 * HOUR;
function maxStartedMs(sport) {
  const k = String(sport || '').toLowerCase();
  if (MAX_STARTED_MS[k]) return MAX_STARTED_MS[k];
  if (/^soccer_/.test(String(SPORT_MAP[k] || ''))) return MAX_STARTED_MS.soccer;
  if (/^mma_/.test(String(SPORT_MAP[k] || ''))) return MAX_STARTED_MS.mma;
  return MAX_STARTED_DEFAULT_MS;
}
// true when a start time is known and the game began longer ago than the sport's window
function startedTooLong(sport, commence, now) {
  const c = typeof commence === 'number' ? commence : Date.parse(commence);
  if (isNaN(c)) return false;
  return (now || Date.now()) - c > maxStartedMs(sport);
}
// Copy of a query result without games that started too long ago (never edits the cached object).
// An event / period lookup whose only game was dropped answers "Event not found" so price checks refuse it as gone.
function dropStarted(res, params) {
  const json = res && res.json;
  if (!json || !Array.isArray(json.games) || !json.games.length) return res;
  const sport = String((params && params.sport) || json.sport || '').toLowerCase();
  const now = Date.now();
  const keep = json.games.filter(g => !(g && g.commence && startedTooLong(sport, g.commence, now)));
  if (keep.length === json.games.length) return res;
  const out = Object.assign({}, json, { games: keep });
  if (params && (params.event || params.eventId) && !keep.length) {
    out.error = 'Event not found (started too long ago)';
    ['props', 'extras', 'liveAlts', 'buyAlts', 'soccerX', 'altTT', 'period'].forEach(k => { if (k in out) out[k] = null; });
    if ('props' in out) out.props = [];
  }
  return Object.assign({}, res, { json: out });
}
async function runQuery(ctx, key, params, maxAge) {
  return dropStarted(await runQueryRaw(ctx, key, params, maxAge), params);
}
async function runQueryRaw(ctx, key, params, maxAge) {
  const sport = String(params.sport || 'mlb').toLowerCase();
  if (String(params.futures || '') === '1') {
    // (1130) more futures: NBA, NHL, college basketball, World Series and golf majors (6-hour cache)
    const fdef = FUTURES_KEYS[sport];
    if (!fdef) return { json: { futures: [], sport, error: 'no futures for this sport' }, status: 200, src: 'none' };
    return (await cached(ctx, 'fut:' + sport, () => TTL.futures, maxAge, async () => {
      let keys = fdef.keys;
      if (fdef.listed) {
        // golf: only the majors the free /sports list shows as open (an empty call is free anyway)
        try {
          const { json } = await getJson('https://api.the-odds-api.com/v4/sports?apiKey=' + encodeURIComponent(key));
          const open = (Array.isArray(json) ? json : []).map(x => x && x.key);
          keys = keys.filter(k => open.indexOf(k) >= 0);
        } catch (e) {}
      }
      const futures = [];
      for (const k of keys) {
        try {
          const res = await getJson('https://api.the-odds-api.com/v4/sports/' + k + '/odds?regions=us&markets=outrights&oddsFormat=american&apiKey=' + encodeURIComponent(key));
          const events = Array.isArray(res.json) ? res.json : [];
          events.forEach(ev => {
            const book = pickBook(ev);   // (1130) DraftKings first, like every other market (was the first book listed)
            const m = book && (book.markets || []).find(x => x.key === 'outrights');
            (m && m.outcomes || []).forEach(o => {
              if (o && o.name && o.price != null) futures.push({ name: o.name, price: Number(o.price), title: FUT_TITLES[k] || ev.sport_title || k, key: k, id: k + ':' + o.name, book: book.key });
            });
          });
        } catch (e) {}
      }
      futures.sort((a, b) => Number(a.price) - Number(b.price));
      return { json: { futures, sport, at: Date.now() }, cacheable: futures.length > 0 };
    }));
  }
  const apiSport = SPORT_MAP[sport];
  if (!apiSport) return { json: { games: [], error: 'unknown sport' }, status: 200, src: 'none' };

  const eventId = String(params.event || params.eventId || '').trim();
  if (eventId) {
    const extraMkts = cleanMkts(params.markets);   // (1137) was cut at 240 characters: that broke the NFL props list (243)
    const evKey = 'ev:' + sport + ':' + eventId + ':' + extraMkts;
    return (await cached(ctx, evKey, j => eventTtl(extraMkts, j), maxAge, async () => {
      const mktQs = extraMkts ? extraMkts : 'h2h,spreads,totals';
      const evUrl = k => 'https://api.the-odds-api.com/v4/sports/' + k + '/events/' + encodeURIComponent(eventId) + '/odds?regions=us&markets=' + mktQs + '&oddsFormat=american&apiKey=' + encodeURIComponent(key);
      try {
        // (1142) tennis has no single feed key: "tennis" was sent and the feed always answered "Event not found",
        // so live tennis prices could not be checked (every live tennis bet was refused) and the game page had no extras.
        // Now the match's own tournament key is used (from the tennis board, then each open tournament; a miss is free).
        let status, json;
        if (sport === 'tennis') {
          const cands = await tennisKeysFor(ctx, key, eventId);
          for (const k of cands) {
            const r = await getJson(evUrl(k));
            status = r.status; json = r.json;
            if (!(status === 404 || (json && /not.?found/i.test(String(json.message || json.error_code || ''))))) break;
          }
          if (!cands.length) { status = 404; json = { message: 'Event not found (no open tennis tournament)' }; }
        } else {
          const r = await getJson(evUrl(apiSport));
          status = r.status; json = r.json;
        }
        const ev = json && json.id ? json : (Array.isArray(json) ? json[0] : null);
        const games = ev ? normalize(sport, [ev]) : [];
        const props = ev && extraMkts ? normalizeProps(ev) : [];
        const extras = ev && extraMkts.indexOf('team_totals') >= 0 && extraMkts !== ALT_TT_MKTS ? normalizeExtras(ev) : null;
        const soccerX = ev && extraMkts === SOCCER_X_MKTS ? normalizeSoccerX(ev) : null;   // (1142)
        const altTT = ev && extraMkts === ALT_TT_MKTS ? normalizeAltTT(ev) : null;          // (1142)
        const liveAlts = ev && extraMkts.indexOf('alternate_spreads') >= 0 && extraMkts !== BUY_MKTS ? normalizeLiveAlts(ev, sport) : null;
        const buyAlts = ev && extraMkts === BUY_MKTS ? normalizeBuyAlts(ev) : null;
        const perKey = ev ? periodOfMkts(extraMkts) : null;
        const periodRow = perKey ? ((perKey === 'sets' ? normalizeSets(sport, [ev]) : normalizePeriod(sport, [ev], perKey))[0] || null) : null;
        const err = (!ev && json && (json.message || json.error_code || json.error)) ? (json.message || json.error_code || json.error) : (status && status >= 400 ? ('http '+status) : null);
        const payload = { games, props, extras, liveAlts, sport, eventId, at: Date.now(), error: err, source: extraMkts ? 'event-props' : 'event-odds' };
        if (perKey) payload.period = periodRow;
        if (buyAlts) payload.buyAlts = buyAlts;
        if (soccerX) payload.soccerX = soccerX;
        if (altTT) payload.altTT = altTT;
        return { json: payload, cacheable: !!(games.length || extras || soccerX || altTT), failed: !!err };
      } catch (e) {
        return { json: { games: [], error: String(e.message || e), source: 'event-odds' }, failed: true, thrown: true };
      }
    }));
  }

  const period = String(params.period || '').toLowerCase();
  if ((period === 'h1' || period === 'q1' || period === 'p1' || period === 'f5') && sport !== 'tennis') {
    const mks = PERIOD_MKTS[period];   // (1130) moneyline + spread + total (3 credits a game)
    // (1128) Period lines only come per game (2 credits a game). The board used to stop at the first 16
    // games; now it shows them 16 at a time, soonest first, and "More games" loads the next 16
    // (each page is cached and shared for 10 minutes, so a page costs credits only when someone opens it).
    const page = Math.max(0, Math.min(PERIOD_MAX_PAGES - 1, parseInt(params.page, 10) || 0));
    return (await cached(ctx, 'per:' + sport + ':' + period + (page ? ':p' + page : ''), () => TTL.period, maxAge, async () => {
      try {
        // (1128) period markets only exist per game: the free /events list, then one call per game
        // (the bulk /odds call for period markets was always refused by the API and is gone)
        let games = [], err = 'no period lines', more = 0, total = 0;
        {
          const evRes = await getJson('https://api.the-odds-api.com/v4/sports/' + apiSport + '/events?apiKey=' + encodeURIComponent(key));
          const t = Date.now();
          const all = (Array.isArray(evRes.json) ? evRes.json : [])
            .filter(ev => ev && ev.id && !(Date.parse(ev.commence_time) < t - 5 * HOUR))
            .sort((a, b) => (Date.parse(a.commence_time) || 0) - (Date.parse(b.commence_time) || 0));
          total = all.length;
          const events = all.slice(page * PERIOD_PAGE, (page + 1) * PERIOD_PAGE);
          more = Math.max(0, total - (page + 1) * PERIOD_PAGE);
          const rows = await Promise.all(events.map(async ev => {
            try {
              const one = await getJson('https://api.the-odds-api.com/v4/sports/' + apiSport + '/events/' + encodeURIComponent(ev.id) + '/odds?regions=us&markets=' + mks + '&oddsFormat=american&apiKey=' + encodeURIComponent(key));
              const row = normalizePeriod(sport, one.json && one.json.id ? [one.json] : [], period)[0];
              return row ? Object.assign({ commence: ev.commence_time, home: ev.home_team, away: ev.away_team }, row) : null;
            } catch (e) { return null; }
          }));
          const pulled = rows.filter(Boolean);
          games = pulled; err = pulled.length ? null : (page ? 'No more lines posted.' : 'No 1st half or quarter lines up yet.');
        }
        const payload = { games, sport, period, page, more, total, at: Date.now(), error: games.length ? null : err };
        return { json: payload, cacheable: games.length > 0 || page > 0 };
      } catch (e) {
        return { json: { games: [], error: String(e.message || e), period }, failed: true, thrown: true };
      }
    }));
  }

  return (await cached(ctx, 'main:' + sport, mainTtl, maxAge, async () => {
    const markets = 'h2h,spreads,totals';   // (1141) tennis: total games; (1142) + games handicap
    const keys = sport === 'tennis' ? await activeTennisKeys(key) : [apiSport];
    const url = 'https://api.the-odds-api.com/v4/sports/' + apiSport + '/odds?regions=us&markets=' + markets + '&oddsFormat=american' + (ROT_SPORTS[sport] ? '&includeRotationNumbers=true' : '') + '&apiKey=' + encodeURIComponent(key);
    try {
      let status = 200;
      let json = [];
      let err = null;
      if (sport === 'tennis') {
        // (1165) "no tournaments open" is a real, cacheable answer (it costs nothing). Only an unreadable
        // tournament list, or every open tournament failing, counts as a feed failure.
        if (keys == null) { err = 'tennis feed unavailable'; }
        else {
          const use = keys.slice(0, 8);
          let failedCalls = 0;
          const chunks = await Promise.all(use.map(async (k) => {
            try {
              const res = await getJson('https://api.the-odds-api.com/v4/sports/' + k + '/odds?regions=us&markets=' + TENNIS_MAIN_MKTS + '&oddsFormat=american&apiKey=' + encodeURIComponent(key));
              if (!Array.isArray(res.json)) { if (res.status !== 404) failedCalls++; return []; }
              const rows = res.json;
              rows.forEach(ev => { ev.tournament = tennisLabel(k); ev.sport_key = ev.sport_key || k; rememberTennisKey(ev.id, k); });
              return rows;
            } catch (e) { failedCalls++; return []; }
          }));
          json = chunks.reduce((a, b) => a.concat(b), []);
          if (!json.length && use.length && failedCalls === use.length) err = 'tennis feed unavailable';
        }
      } else {
        const res = await getJson(url);
        status = res.status;
        json = res.json;
        err = (!Array.isArray(json) && json && (json.message || json.error_code || json.error)) ? (json.message || json.error_code || json.error) : null;
      }
      const games = normalize(sport, Array.isArray(json) ? json : []);
      const payload = { games, sport, at: Date.now(), remaining: null, error: err || (status && status >= 400 ? ('http '+status) : null) };
      const bad = !!payload.error;
      // Cache real boards, and also "no games right now" (for a minute) so idle sports cost nothing.
      return { json: payload, status: status || 200, cacheable: games.length > 0 || !bad, failed: bad && !games.length };
    } catch (e) {
      return { json: { games: [], error: String(e.message || e) }, failed: true, thrown: true };
    }
  }));
}

exports._setTestStore = _setTestStore;
exports.startedTooLong = startedTooLong;
exports.maxStartedMs = maxStartedMs;
exports.dropStarted = dropStarted;
exports.STALE_ERROR_MAX_MS = STALE_ERROR_MAX_MS;
exports._mem = mem;

// 1158: Durable Cache for shared odds. Browser must not keep a copy (max-age=0).
// Price check (fresh=1) bypasses the CDN so the before-bet quote is no older than 10s.
// Other responses are cached at the edge, but never longer than the live TTL (20s),
// so a pregame slate that goes live is not stuck behind a 4- or 30-minute CDN entry.
function oddsBlobTtlMs(params, json) {
  params = params || {};
  if (String(params.futures || '') === '1') return TTL.futures;
  if (String(params.event || params.eventId || '').trim()) {
    try { return eventTtl(cleanMkts(params.markets) || '', json); } catch (e) { return TTL.eventMain; }
  }
  if (String(params.period || '')) return TTL.period;
  return mainTtl(json);
}
function applyOddsCdnHeaders(headers, params, json, fresh) {
  // (1164) Public bodies are already priced for the current mode. Do not let a
  // shared CDN object (URL has no mode) serve the wrong prices after an admin
  // flip, and never cache a body that used to include raw book prices.
  // The blob / memory feed cache is unpriced and stays server-side.
  headers['Cache-Control'] = 'private, no-store';
  headers['Netlify-CDN-Cache-Control'] = 'private, no-store';
}


// (1164) pricing mode lives on board-state settings, not the odds feed cache.
// 10s memory cache so a slate of sports does not each open the state blob, and
// an admin flip is visible on the next request after that window. The function
// prices on the way out and strips raw; public responses have no mode, px, or raw.
const PRICE_MODE_TTL = 10 * 1000;
function _setPricingModeCache(mode, at) {
  mem.pricingMode = { mode: PRICING.normalizeMode(mode), at: at != null ? at : Date.now() };
}
async function getPricingMode(event) {
  const now = Date.now();
  if (mem.pricingMode && now - mem.pricingMode.at < PRICE_MODE_TTL && mem.pricingMode.mode) return mem.pricingMode.mode;
  try {
    const B = require('./board');
    const store = await B.getStore(event);
    const got = await B.readKey(store, 'state');
    const mode = PRICING.normalizeMode(got && got.data && got.data.settings && got.data.settings.pricingMode);
    _setPricingModeCache(mode, now);
    return mode;
  } catch (e) {
    const fallback = (mem.pricingMode && mem.pricingMode.mode) || PRICING.DEFAULT_MODE;
    _setPricingModeCache(fallback, now);
    return fallback;
  }
}
async function priceReply(json, event) {
  const mode = await getPricingMode(event);
  return PRICING.publicPricedCopy(json, mode);
}

exports.handler = async (event) => {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json'
  };
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers, body: '' };

  const params = event.queryStringParameters || {};
  if (String(params.usage || '') === '1') return usageReply(event, headers);

  const key = process.env.ODDS_API_KEY;
  const ctx = makeCtx(event);
  const fresh = String(params.fresh || '') === '1';
  const wantBook = String(params.raw || params.book || '') === '1';
  if (wantBook) return bookReply(event, headers, ctx, key, params, fresh);
  if (!key) {
    return { statusCode: 200, headers, body: JSON.stringify({ games: [], error: 'ODDS_API_KEY missing' }) };
  }

  const res = await runQuery(ctx, key, params, fresh ? TTL.priceCheck : 0);
  if (res.src !== 'none') headers['X-Board-Cache'] = res.src;
  const bodyJson = await priceReply(res.json, event);
  applyOddsCdnHeaders(headers, params, bodyJson, fresh);
  try { await flushUsage(ctx); } catch (e) {}
  return { statusCode: res.status || 200, headers, body: JSON.stringify(bodyJson) };
};

// Admin-only: priced board numbers plus the unpriced book copy (raw) used to re-price.
async function bookReply(event, headers, ctx, key, params, fresh) {
  headers['Cache-Control'] = 'private, no-store';
  headers['Netlify-CDN-Cache-Control'] = 'private, no-store';
  try {
    const B = require('./board');
    const st0 = await B.getStore(event);
    const { st } = await B.readState(st0);
    const me = B.requireUser(st, event);
    if (!B.isAdmin(me)) return { statusCode: 403, headers, body: JSON.stringify({ error: 'Admin only.' }) };
    if (!key) return { statusCode: 200, headers, body: JSON.stringify({ games: [], error: 'ODDS_API_KEY missing' }) };
    const res = await runQuery(ctx, key, params, fresh ? TTL.priceCheck : 0);
    if (res.src !== 'none') headers['X-Board-Cache'] = res.src;
    const mode = await getPricingMode(event);
    const bodyJson = PRICING.pricedCopy(res.json, mode);
    try { await flushUsage(ctx); } catch (e) {}
    return { statusCode: res.status || 200, headers, body: JSON.stringify(bodyJson) };
  } catch (e) {
    const status = (e && e.status) || 401;
    return { statusCode: status, headers, body: JSON.stringify({ error: (e && e.message) || 'Admin only.' }) };
  }
}

// ---------------------------------------------------------------------------
// (1116) Server-side price check for placeBet (state.js). Authoritative: the
// phone's price is only accepted if it matches the shared odds cache exactly.
// Live legs and props: data no older than 10s. Pregame: no older than 60s.
// All legs are looked up in parallel; legs sharing a feed share one lookup.
// ---------------------------------------------------------------------------
const VERIFY_LIVE_MS = 10 * SEC;
const VERIFY_PRE_MS = 60 * SEC;
// Same market lists the page asks for, so checks reuse the page's cache entries.
// (1130) more props (index.html has the same lists, so the page and this check share one cache entry)
const PROP_MARKETS = {
  // (1142) more props (every one is graded from the ESPN box score). Same strings as the page's PROP_MARKETS.
  nfl: 'player_pass_yds,player_pass_tds,player_pass_completions,player_pass_interceptions,player_rush_yds,player_receptions,player_anytime_td,player_reception_yds,player_rush_attempts,player_pass_attempts,player_rush_reception_yds,player_pass_rush_yds,player_reception_tds,player_rush_reception_tds,player_rush_longest,player_reception_longest,player_sacks,player_solo_tackles,player_tackles_assists,player_field_goals,player_kicking_points',
  ncaaf: 'player_pass_yds,player_pass_tds,player_pass_completions,player_pass_interceptions,player_rush_yds,player_receptions,player_anytime_td,player_reception_yds,player_rush_attempts,player_pass_attempts,player_rush_reception_yds,player_pass_rush_yds,player_reception_tds',
  nba: 'player_points,player_rebounds,player_assists,player_threes,player_points_rebounds_assists,player_points_rebounds,player_points_assists,player_rebounds_assists,player_steals,player_blocks,player_turnovers,player_blocks_steals',
  mlb: 'batter_hits,pitcher_strikeouts,batter_home_runs,batter_rbis,batter_runs_scored,batter_walks,pitcher_outs,pitcher_earned_runs,pitcher_hits_allowed,batter_hits_runs_rbis,batter_strikeouts,pitcher_walks',
  nhl: 'player_points,player_goals,player_shots_on_goal,player_assists,player_total_saves,player_blocked_shots,player_goal_scorer_anytime'
};
// (1142) alternate (milestone) props: loaded only when "Alt props" is opened on a match page
const PROP_ALT_MARKETS = {
  nfl: 'player_pass_yds_alternate,player_pass_tds_alternate,player_rush_yds_alternate,player_reception_yds_alternate,player_receptions_alternate,player_rush_reception_yds_alternate',
  ncaaf: 'player_pass_yds_alternate,player_rush_yds_alternate,player_reception_yds_alternate,player_receptions_alternate',
  nba: 'player_points_alternate,player_rebounds_alternate,player_assists_alternate,player_threes_alternate,player_points_rebounds_assists_alternate,player_points_rebounds_alternate,player_points_assists_alternate,player_rebounds_assists_alternate',
  mlb: 'batter_hits_alternate,batter_home_runs_alternate,batter_rbis_alternate,batter_runs_scored_alternate,pitcher_strikeouts_alternate,pitcher_hits_allowed_alternate,pitcher_earned_runs_alternate',
  nhl: 'player_points_alternate,player_goals_alternate,player_shots_on_goal_alternate,player_assists_alternate,player_total_saves_alternate,player_blocked_shots_alternate'
};
// (1142) soccer: both teams to score, double chance, draw no bet (one call when the "More" section is opened)
const SOCCER_X_MKTS = 'btts,double_chance,draw_no_bet';
// (1142) alternate team totals (only when "Alt team totals" is opened)
const ALT_TT_MKTS = 'alternate_team_totals';
const LIVE_CARD_MKTS = 'h2h,spreads,totals,alternate_spreads,alternate_totals';
// (1130) team totals (+ alternate team totals) per sport, loaded when a game is opened (football: with the 1st-half totals)
// (alternate team totals are left out: they would add a credit to every game the board loads)
const EXTRA_MKTS = 'team_totals,totals_h1,team_totals_h1';
const TT_MKTS = 'team_totals';
const TT_SPORTS = { nba: 1, ncaab: 1, nhl: 1, mlb: 1, wnba: 1 };
function extraMktsFor(sport) { return TT_SPORTS[sport] ? TT_MKTS : EXTRA_MKTS; }
const PERIOD_MKTS = { h1: 'h2h_h1,spreads_h1,totals_h1', q1: 'h2h_q1,spreads_q1,totals_q1', p1: 'h2h_p1,spreads_p1,totals_p1', f5: 'h2h_1st_5_innings,spreads_1st_5_innings,totals_1st_5_innings',
  // (1142) 2nd half, quarters 2-4, hockey periods 2-3, baseball 1st inning / first 3 / first 7
  h2: 'h2h_h2,spreads_h2,totals_h2', q2: 'h2h_q2,spreads_q2,totals_q2', q3: 'h2h_q3,spreads_q3,totals_q3', q4: 'h2h_q4,spreads_q4,totals_q4',
  p2: 'h2h_p2,spreads_p2,totals_p2', p3: 'h2h_p3,spreads_p3,totals_p3',
  i1: 'h2h_1st_1_innings,spreads_1st_1_innings,totals_1st_1_innings', f3: 'h2h_1st_3_innings,spreads_1st_3_innings,totals_1st_3_innings', f7: 'h2h_1st_7_innings,spreads_1st_7_innings,totals_1st_7_innings',
  // (1142) tennis: 1st set (winner, games handicap, games O/U), 2nd set winner, set betting (sets handicap, total sets)
  s1: 'h2h_s1,spreads_s1,totals_s1', s2: 'h2h_s2', sets: 'alternate_set_spreads,alternate_set_totals' };
const TENNIS_PERIODS = { s1: 1, s2: 1, sets: 1 };
const TENNIS_MAIN_MKTS = 'h2h,spreads,totals';
// (1142) which tournament each tennis match belongs to (filled from the tennis board)
function rememberTennisKey(id, k) {
  const m = mem['tennis:evkey'] || (mem['tennis:evkey'] = {});
  if (id && k) m[String(id)] = k;
  const ks = Object.keys(m); if (ks.length > 600) ks.slice(0, 200).forEach(x => delete m[x]);
}
async function tennisKeysFor(ctx, key, eventId) {
  const out = [];
  const add = k => { if (k && /^tennis_(atp|wta)_[a-z0-9_]+$/.test(k) && out.indexOf(k) < 0) out.push(k); };
  add((mem['tennis:evkey'] || {})[String(eventId)]);
  if (!out.length) {
    try {
      const b = await runQuery(ctx, key, { sport: 'tennis' });
      const g = ((b && b.json && b.json.games) || []).find(x => String(x.id) === String(eventId));
      if (g) add(g.skey);
    } catch (e) {}
  }
  if (!out.length) { try { ((await activeTennisKeys(key)) || []).slice(0, 8).forEach(add); } catch (e) {} }
  return out;
}
// (1137) Market keys a game page or price check may ask for. A request is cleaned to these keys (same order,
// no repeats, at most 16), so nobody can make the server buy markets theboard does not offer. It used to be
// cut at 240 characters instead, which chopped the 12-market NFL props list (243 characters) in the middle
// of its last key ("player_pass_rush_"), so the Odds API refused the whole call and NFL showed no props.
const ALLOWED_MKTS = (() => {
  const all = [LIVE_CARD_MKTS, EXTRA_MKTS, TT_MKTS, BUY_MKTS, 'h2h,spreads,totals', SOCCER_X_MKTS, ALT_TT_MKTS]
    .concat(Object.keys(PROP_MARKETS).map(k => PROP_MARKETS[k]), Object.keys(PROP_ALT_MARKETS).map(k => PROP_ALT_MARKETS[k]), Object.keys(PERIOD_MKTS).map(k => PERIOD_MKTS[k]));
  const set = {};
  all.join(',').split(',').forEach(k => { if (k) set[k] = 1; });
  return set;
})();
function cleanMkts(raw) {
  const seen = {}, out = [];
  String(raw || '').toLowerCase().replace(/[^a-z0-9_,]/g, '').split(',').forEach(k => {
    if (k && ALLOWED_MKTS[k] && !seen[k] && out.length < 40) { seen[k] = 1; out.push(k); }   // (1142) was 16: the NFL props list is now 21 keys
  });
  return out.join(',');
}
const ROT_SPORTS = { nfl: 1, ncaaf: 1, mlb: 1, nba: 1, ncaab: 1, wnba: 1, nhl: 1 };
const PRE_STALE_MS = 15 * MIN;   // (1130) a pregame team total the book hasn't touched for 15 minutes is suspended: not offered
const ALT_MIN_PRICE = -200, ALT_MAX_PRICE = 150;   // (1130) alternate lines offered as their own bets: the board's -200 / +150 spread-total limit
const ML_HEAVY = -301;           // same rule as the board: a -301 or heavier moneyline is never offered
const FUTURES_KEYS = {
  nfl: { keys: ['americanfootball_nfl_super_bowl_winner'] },
  ncaaf: { keys: ['americanfootball_ncaaf_championship_winner'] },
  nba: { keys: ['basketball_nba_championship_winner'] },
  nhl: { keys: ['icehockey_nhl_championship_winner'] },
  ncaab: { keys: ['basketball_ncaab_championship_winner'] },
  mlb: { keys: ['baseball_mlb_world_series_winner'] },
  golf: { keys: ['golf_masters_tournament_winner', 'golf_pga_championship_winner', 'golf_us_open_winner', 'golf_the_open_championship_winner'], listed: true }
};
const FUT_TITLES = {
  americanfootball_nfl_super_bowl_winner: 'Super Bowl Winner', americanfootball_ncaaf_championship_winner: 'College Football National Champion',
  basketball_nba_championship_winner: 'NBA Champion', icehockey_nhl_championship_winner: 'Stanley Cup Winner',
  basketball_ncaab_championship_winner: 'NCAA Basketball Champion', baseball_mlb_world_series_winner: 'World Series Winner',
  golf_masters_tournament_winner: 'Masters Winner', golf_pga_championship_winner: 'PGA Championship Winner',
  golf_us_open_winner: 'U.S. Open Winner', golf_the_open_championship_winner: 'The Open Winner'
};
const STOP = { the: 1, fc: 1, cf: 1, sc: 1, afc: 1, club: 1, de: 1, state: 1, university: 1 };

function toks(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(w => w.length > 1 && !STOP[w]);
}
function overlap(a, b) {
  const tb = toks(b);
  return toks(a).filter(w => tb.indexOf(w) >= 0).length;
}
function legTeams(leg) {
  let home = String(leg.home || ''), away = String(leg.away || '');
  if ((!home || !away) && leg.matchup) {
    const m = String(leg.matchup).replace(/^[A-Z0-9]+\s+·\s+/, '').split(/\s+@\s+/);
    if (m.length === 2) { away = away || m[0]; home = home || m[1]; }
  }
  return { home, away };
}
// How the leg's home/away line up with the feed's home/away (the page flips the same way).
function orient(leg, rec) {
  const t = legTeams(leg);
  if (!t.home || !t.away || !rec) return { known: false, flipped: false, score: 0 };
  const straight = overlap(t.home, rec.home) + overlap(t.away, rec.away);
  const crossed = overlap(t.home, rec.away) + overlap(t.away, rec.home);
  const both = (overlap(t.home, rec.home) > 0 && overlap(t.away, rec.away) > 0) || (overlap(t.home, rec.away) > 0 && overlap(t.away, rec.home) > 0);
  return { known: true, flipped: crossed > straight, score: Math.max(straight, crossed), both };
}
function same(a, b) { return a != null && b != null && Math.abs(Number(a) - Number(b)) < 0.001; }
function num(v) { return v == null || v === '' || isNaN(Number(v)) ? null : Number(v); }
function feedErr(json) {
  if (!json) return 'unavailable';
  const e = String(json.error || '');
  if (!e) return null;
  if (/not.?found|EVENT_NOT_FOUND|http 404/i.test(e)) return 'gone';
  return 'unavailable';
}
function legKind(leg) {
  const mkt = String(leg.mkt || '');
  if (String(leg.period || '') === 'futures' || /^futures-/.test(String(leg.gid || ''))) return 'futures';
  if (mkt === 'prop') return 'prop';
  if (mkt === 'btts' || mkt === 'dc' || mkt === 'dnb') return 'soccerx';   // (1142)
  if (['ml', 'sp', 'tot', 'tt', 'h1tot', 'h1tt'].indexOf(mkt) < 0) return 'unknown';   // (1142) a market the board does not offer is never taken unchecked
  if (mkt === 'tt' || mkt === 'h1tot' || mkt === 'h1tt') return 'extra';
  if ((mkt === 'sp' || mkt === 'tot' || mkt === 'ml') && PERIOD_MKTS[String(leg.period || '')]) return 'period';   // (1130) + period moneyline
  if (mkt === 'ml' || mkt === 'sp' || mkt === 'tot') return PERIOD_MKTS[String(leg.period || '')] ? 'uncovered' : 'main';
  return 'uncovered';
}

// legs: selections as the phone sent them. Returns { ok, at, ms, legs: [...] } where each leg is
// { i, status: 'ok' | 'changed' | 'blocked' | 'uncovered', odds, line, baseOdds, baseLine, msg, src, live }.
async function verifyLegs(event, legs, opts) {
  const t0 = Date.now();
  const key = process.env.ODDS_API_KEY;
  const ctx = makeCtx(event);
  const memo = {};
  const mode = opts && opts.pricingMode ? PRICING.normalizeMode(opts.pricingMode) : await getPricingMode(event);
  if (opts) opts.pricingMode = mode; else opts = { pricingMode: mode };
  const ask = (params, maxAge) => {
    const k = JSON.stringify([params, maxAge, mode]);
    if (!memo[k]) {
      memo[k] = (key ? runQuery(ctx, key, params, maxAge).then(r => r.json).catch(e => ({ games: [], error: String(e && e.message || e) }))
        : Promise.resolve({ games: [], error: 'ODDS_API_KEY missing' })).then(j => PRICING.pricedCopy(j, mode));
    }
    return memo[k];
  };
  const out = await Promise.all((legs || []).map((leg, i) => checkLeg(leg || {}, i, ask, opts).catch(e => ({ i, status: 'blocked', unavailable: true, msg: 'Could not verify the price. Bet not placed.' }))));
  // (1130) one game id on the slip must be one feed game: two legs with the same game id but
  // different feed games (one of them carrying the other game's id) are both refused
  const byGid = {};
  out.forEach((r, i) => { const g = String((legs[i] || {}).gid || ''); if (g && r && r.feed && r.feed.id) (byGid[g] = byGid[g] || []).push(r); });
  Object.keys(byGid).forEach(g => {
    const ids = new Set(byGid[g].map(r => r.feed.id));
    if (ids.size > 1) byGid[g].forEach(r => Object.assign(r, { status: 'blocked', mismatch: true, gidMismatch: true, msg: 'Two picks carry the same game id but are different games. Refresh the board and add them again.' }));
  });
  try { await flushUsage(ctx); } catch (e) {}
  return { ok: out.every(x => x.status === 'ok' || x.status === 'uncovered'), at: new Date().toISOString(), ms: Date.now() - t0, legs: out };
}

function buyAdj(leg) {
  const v = Number(leg.mkt === 'sp' ? leg.spreadAdj : leg.mkt === 'tot' ? leg.totalAdj : (Number(leg.spreadAdj) || Number(leg.totalAdj))) || 0;
  return Math.abs(v) < 1e-9 ? 0 : v;
}
async function checkLeg(leg, i, ask, opts) {
  opts = opts || {};
  const kind = legKind(leg);
  const sport = String(leg.sport || '').toLowerCase();
  const res = { i, kind, status: 'ok' };
  const blocked = (msg, extra) => Object.assign(res, { status: 'blocked', msg }, extra || {});
  const odds = num(leg.lockedOdds != null ? leg.lockedOdds : leg.odds);
  const label = String(leg.label || leg.matchup || 'a selection').slice(0, 120);

  // (1128) Buy points: football and basketball full-game spreads and totals only (never a moneyline,
  // a 1st half / quarter / period / first-5 line, team total, prop, NHL, MLB or soccer).
  const adj = buyAdj(leg);
  if (adj && !(kind === 'main' && (leg.mkt === 'sp' || leg.mkt === 'tot') && BUY_SPORTS[sport])) {
    return blocked('Buying points is only offered on football and basketball full-game spreads and totals: ' + label, { buy: true });
  }
  // (1165) a game that began long ago is closed, whatever the feed or a stale cache still says (never loosened by the phone's data)
  if (kind !== 'futures' && kind !== 'uncovered' && kind !== 'unknown' && SPORT_MAP[sport]) {
    const phoneStart = String(leg.commence || '');
    if (/T\d\d:/.test(phoneStart) && startedTooLong(sport, phoneStart)) {
      return blocked('That game started too long ago and is closed: ' + label, { started: true, gone: true, expired: true });
    }
  }
  if (kind === 'uncovered') return Object.assign(res, { status: 'uncovered' });
  if (kind === 'unknown') return blocked('That bet type is not offered: ' + label);
  if (kind === 'soccerx' && !/^soccer_/.test(String(SPORT_MAP[sport] || ''))) return blocked('That bet type is only offered on soccer: ' + label);
  if (kind === 'prop' && /_alternate$/.test(String(leg.propMarket || '')) && !PROP_ALT_MARKETS[sport]) return blocked('Alternate props are not offered for this sport: ' + label);
  if (kind === 'futures') {
    const fsport = sport || String(leg.gid || '').replace(/^futures-/, '');
    if (!FUTURES_KEYS[fsport]) return Object.assign(res, { status: 'uncovered' });
    const json = await ask({ sport: fsport, futures: '1' }, VERIFY_PRE_MS);
    const list = (json && json.futures) || [];
    if (!list.length) return blocked('Could not verify the futures price right now. Bet not placed.', { unavailable: true });
    const name = String(leg.matchup || leg.label || '').split(/\s+to win\s+/i)[0].trim().toLowerCase();
    // (1130) golf: the pick must name which major (futKey); a name alone could be any of them
    const fk = String(leg.futKey || '');
    if (FUTURES_KEYS[fsport].keys.length > 1 && FUTURES_KEYS[fsport].keys.indexOf(fk) < 0) return blocked('That futures bet has no event. Refresh the futures board: ' + label);
    const hit = list.find(f => String(f.name || '').toLowerCase() === name && (!fk || f.key === fk));
    if (hit && fk) res.futKey = hit.key;
    if (!hit) return blocked('That futures price is no longer offered: ' + label);
    res.src = 'futures';
    return price(res, odds, num(hit.price));
  }
  if (!SPORT_MAP[sport]) return Object.assign(res, { status: 'uncovered' });

  // Which feed event is this? The page sends oddsApiId; period boards use the feed id as gid.
  // When the id is known, the leg's own feed lookup starts at the same time as the board lookup
  // (one round trip instead of two); the phone's live/pregame flag is only a hint for that.
  const hintId = String(leg.oddsApiId || (kind === 'period' ? leg.gid : '') || '');
  if (hintId) {
    const hintLive = legLiveGuess(leg);
    const pre = kind === 'prop' ? (PROP_MARKETS[sport] ? ask({ sport, event: hintId, markets: PROP_MARKETS[sport] }, VERIFY_LIVE_MS) : null)
      : kind === 'extra' ? ask({ sport, event: hintId, markets: extraMktsFor(sport) }, hintLive ? VERIFY_LIVE_MS : VERIFY_PRE_MS)
      : (kind === 'main' && leg.alt === true && !hintLive) ? ask({ sport, event: hintId, markets: BUY_MKTS }, VERIFY_PRE_MS)
      : kind === 'period' ? ask({ sport, event: hintId, markets: PERIOD_MKTS[String(leg.period)] }, hintLive ? VERIFY_LIVE_MS : VERIFY_PRE_MS)
      : (kind === 'main' && hintLive) ? ask({ sport, event: hintId, markets: LIVE_CARD_MKTS }, VERIFY_LIVE_MS) : null;
    if (pre) pre.catch(() => {});
  }
  const main = await ask({ sport }, VERIFY_PRE_MS);
  const mainErr = feedErr(main);
  const games = (main && main.games) || [];
  let evId = String(leg.oddsApiId || (kind === 'period' ? leg.gid : '') || '');
  let rec = evId ? games.find(g => String(g.id) === evId) : null;
  if (!evId) {
    const cands = games.filter(g => { const o = orient(leg, g); return o.known && o.both; });
    if (cands.length === 1) { rec = cands[0]; evId = String(rec.id); }
  }
  if (!evId) {
    if (mainErr === 'unavailable' && !games.length) {
      return blocked(legLiveGuess(leg) ? 'Could not verify the live price. Bet not placed.' : 'Could not verify the price right now. Bet not placed.', { unavailable: true });
    }
    return Object.assign(res, { status: 'uncovered' });
  }
  if (rec) {
    const o = orient(leg, rec);
    // (1129) BOTH teams must match the feed game (one shared word was enough before)
    if (o.known && !o.both) return blocked('That bet does not match the odds feed. Refresh the board: ' + label, { mismatch: true });
  }
  // Start time decides live vs pregame (not the phone).
  let commence = rec ? Date.parse(rec.commence) : NaN;
  let live = !isNaN(commence) && commence <= Date.now();
  if (!rec) {
    // Not on the sport's board (pulled, or the board is down). Ask the event directly.
    const ev = await ask({ sport, event: evId }, VERIFY_LIVE_MS);
    const err = feedErr(ev);
    if (err === 'gone') return blocked('This game is no longer on the board: ' + label, { gone: true });
    if (err || !(ev.games && ev.games[0])) return blocked(legLiveGuess(leg) ? 'Could not verify the live price. Bet not placed.' : 'Could not verify the price right now. Bet not placed.', { unavailable: true });
    rec = ev.games[0];
    commence = Date.parse(rec.commence);
    live = !isNaN(commence) && commence <= Date.now();
    const o = orient(leg, rec);
    if (o.known && !o.both) return blocked('That bet does not match the odds feed. Refresh the board: ' + label, { mismatch: true });
  }
  if (!isNaN(commence) && startedTooLong(sport, commence)) return blocked('That game started too long ago and is closed: ' + label, { started: true, gone: true, expired: true });
  res.live = live;
  // (1129) the feed's own game: state.js stamps these teams, start time and feed id on the ticket (never the phone's)
  { const fo = orient(leg, rec);
    res.feed = { id: String(rec.id || evId), home: fo.flipped ? rec.away : rec.home, away: fo.flipped ? rec.home : rec.away, commence: rec.commence || null, flipped: !!fo.flipped, teamsKnown: !!fo.known }; }
  const unavailable = () => blocked(live ? 'Could not verify the live price. Bet not placed.' : 'Could not verify the price right now. Bet not placed.', { unavailable: true });
  // (1130) the leg's game id must be THIS feed game. A feed-style id ("oa-<feed id>" or a period board's
  // feed id) has to be the same feed id; an ESPN id has to be an ESPN game with these two teams
  // (e.g. "Pacers -4.5" carrying the Heat game's ESPN id was accepted and only caught by the grader).
  { const gid = String(leg.gid || '');
    const feedId = String(rec.id || evId);
    const oa = /^oa-/.test(gid) ? gid.slice(3) : (/^[0-9a-f]{32}$/i.test(gid) ? gid : null);
    if (oa != null && oa !== feedId) return blocked('That bet does not match the odds feed game. Refresh the board: ' + label, { mismatch: true, gidMismatch: true });
    if (/^\d+$/.test(gid)) {
      let gc;
      try { gc = await (opts.gidCheck || require('./grade').gidCheck)(sport, gid, res.feed); } catch (e) { gc = { unknown: 'error' }; }
      if (gc && gc.mismatch) return blocked('That bet does not match the odds feed game (the game id is ' + String(gc.espn || 'another game') + '). Refresh the board: ' + label, { mismatch: true, gidMismatch: true });
      if (!gc || !gc.ok) res.gidUnchecked = (gc && gc.unknown) || 'unknown';   // ESPN down / id not listed: the grader still checks it
    }
  }
  if (live && leg.liveAtAdd === false) return blocked('This game has started, so the pregame price is closed. Add it again from the live board: ' + label, { started: true });
  if (live && adj) return blocked('This game has started. Bought points are pregame only: ' + label, { started: true, buy: true });
  // (1128) Past-posting guard: a game in progress, a 1st half / quarter / period / first-5 line or a team
  // total. ESPN must show that part of the game still to be decided, or the bet is refused.
  const gatePer = kind === 'period' ? String(leg.period) : kind === 'extra' ? (leg.mkt === 'tt' ? 'game' : 'h1') : null;
  if (live && gatePer) {
    let gate;
    try { gate = await (opts.gate || require('./grade').periodGate)(sport, gatePer, leg, rec); } catch (e) { gate = { unknown: 'error' }; }
    const name = { h1: '1st half', q1: '1st quarter', p1: '1st period', f5: 'first 5 innings', game: 'game', s1: '1st set', s2: '2nd set', sets: 'match', h2: '2nd half', q2: '2nd quarter', q3: '3rd quarter', q4: '4th quarter', p2: '2nd period', p3: '3rd period', i1: '1st inning', f3: 'first 3 innings', f7: 'first 7 innings' }[gatePer] || 'period';
    if (gate && gate.over) return blocked('The ' + name + ' is over, so this line is closed: ' + label, { started: true, periodOver: true });
    if (!gate || gate.over !== false) return blocked('Could not confirm the game clock for this ' + name + ' line. Bet not placed.', { unavailable: true });
  }
  const staleLive = upd => live && (upd == null || Date.now() - upd > LIVE_STALE_MS);
  const fl = orient(leg, rec).flipped;
  const sideFor = s => (fl ? (s === 'h' ? 'a' : s === 'a' ? 'h' : s) : s);

  if (kind === 'prop') {
    if (live) return blocked('Props are pregame only. Bet not placed.', { started: true });
    const altProp = /_alternate$/.test(String(leg.propMarket || ''));   // (1142)
    const mk = altProp ? PROP_ALT_MARKETS[sport] : PROP_MARKETS[sport];
    if (!mk) return Object.assign(res, { status: 'uncovered' });
    const ev = await ask({ sport, event: evId, markets: mk }, VERIFY_LIVE_MS);
    const err = feedErr(ev);
    if (err === 'gone') return blocked('This game is no longer on the board: ' + label, { gone: true });
    if (err) return unavailable();
    const player = String(leg.propPlayer || '').toLowerCase();
    const hit = (ev.props || []).find(p => String(p.player || '').toLowerCase() === player && (!leg.propMarket || p.market === leg.propMarket) && (!altProp || same(p.line, num(leg.currentTotal))));
    if (altProp && !hit) return blocked('That alternate prop line is not offered: ' + label, { gone: true });
    if (!hit) return blocked('That prop is off the board right now: ' + label, { gone: true });
    const p = leg.side === 'o' ? hit.over : leg.side === 'u' ? hit.under : hit.yes;
    if (p == null) return blocked('That prop side is off the board right now: ' + label, { gone: true });
    res.src = 'prop';
    return lineAndPrice(res, odds, num(p), num(leg.currentTotal), num(hit.line));
  }
  if (kind === 'soccerx') {
    const ev = await ask({ sport, event: evId, markets: SOCCER_X_MKTS }, live ? VERIFY_LIVE_MS : VERIFY_PRE_MS);
    const err = feedErr(ev);
    if (err === 'gone') return blocked('This game is no longer on the board: ' + label, { gone: true });
    if (err) return unavailable();
    const x = ev.soccerX || {};
    const sd = String(leg.side || '');
    let p = null, upd = null;
    if (leg.mkt === 'btts' && x.btts) { p = sd === 'y' ? x.btts.y : sd === 'n' ? x.btts.n : null; upd = x.btts.upd; }
    if (leg.mkt === 'dnb' && x.dnb) { const s2 = sideFor(sd); p = s2 === 'h' ? x.dnb.h : s2 === 'a' ? x.dnb.a : null; upd = x.dnb.upd; }
    if (leg.mkt === 'dc' && x.dc) { const s2 = fl ? ({ hd: 'ad', ad: 'hd', ha: 'ha' })[sd] : sd; p = (s2 === 'hd' || s2 === 'ad' || s2 === 'ha') ? x.dc[s2] : null; upd = x.dc.upd; }
    if (p == null) return blocked('That line is off the board right now: ' + label, { gone: true });
    if (Number(p) <= ML_HEAVY || Number(p) > 370) return blocked('That line is off the board (price out of range): ' + label, { gone: true });
    if (staleLive(upd)) return blocked('That live line has not updated in over 2 minutes (the feed is behind). Bet not placed: ' + label, { unavailable: true, stale: true });
    res.src = 'soccerX';
    return price(res, odds, num(p));
  }
  if (kind === 'extra') {
    if ((leg.mkt === 'h1tot' || leg.mkt === 'h1tt') && TT_SPORTS[sport]) return Object.assign(res, { status: 'uncovered' });
    const ev = await ask({ sport, event: evId, markets: extraMktsFor(sport) }, live ? VERIFY_LIVE_MS : VERIFY_PRE_MS);
    const err = feedErr(ev);
    if (err === 'gone') return blocked('This game is no longer on the board: ' + label, { gone: true });
    if (err) return unavailable();
    const x = ev.extras || {};
    const team = sideFor(String(leg.team || ''));
    const pack = leg.mkt === 'h1tot' ? x.h1 : leg.mkt === 'tt' ? (team === 'h' ? x.ttH : team === 'a' ? x.ttA : null) : (team === 'h' ? x.h1H : team === 'a' ? x.h1A : null);
    const p = pack && (leg.side === 'o' ? pack.over : leg.side === 'u' ? pack.under : null);
    const sentLine = num(leg.currentTotal);
    if (leg.alt === true) {
      // (1142) alternate team totals: that exact team, line and price from the book's ladder, -200 / +150 like alt lines
      if (leg.mkt !== 'tt') return blocked('Alternate lines are only offered on full-game team totals: ' + label, { gone: true });
      const av = await ask({ sport, event: evId, markets: ALT_TT_MKTS }, live ? VERIFY_LIVE_MS : VERIFY_PRE_MS);
      const aerr = feedErr(av);
      if (aerr === 'gone') return blocked('This game is no longer on the board: ' + label, { gone: true });
      if (aerr) return unavailable();
      const lad = (av.altTT && (team === 'h' ? av.altTT.h : team === 'a' ? av.altTT.a : null)) || [];
      const r = lad.find(x => same(x.point, sentLine));
      const ap = r && (leg.side === 'o' ? r.over : leg.side === 'u' ? r.under : null);
      if (ap == null || Number(ap) < ALT_MIN_PRICE || Number(ap) > ALT_MAX_PRICE) return blocked('That alternate team total is not offered: ' + label, { gone: true });
      if (staleLive(av.altTT.upd)) return blocked('That live line has not updated in over 2 minutes (the feed is behind). Bet not placed: ' + label, { unavailable: true, stale: true });
      res.src = 'altTT';
      return lineAndPrice(res, odds, num(ap), sentLine, num(r.point));
    }
    if (!pack || p == null) return blocked('That line is off the board right now: ' + label, { gone: true });
    if (staleLive(pack.upd)) return blocked('That live line has not updated in over 2 minutes (the feed is behind). Bet not placed: ' + label, { unavailable: true, stale: true });
    res.src = 'extras';
    return lineAndPrice(res, odds, num(p), sentLine, num(pack.line));
  }
  if (kind === 'period') {
    const per = String(leg.period);
    // (1142) a period only on the sports that play it (hockey periods, baseball innings, tennis sets, quarters)
    const fam = String(SPORT_MAP[sport] || '');
    const famOk = /^p[123]$/.test(per) ? /^icehockey_/.test(fam) : /^(f3|f5|f7|i1)$/.test(per) ? /^baseball_/.test(fam) : /^(s1|s2|sets)$/.test(per) ? /^tennis/.test(fam) || sport === 'tennis'
      : /^q[1234]$/.test(per) ? /^(americanfootball_|basketball_(nba|wnba|wncaab))/.test(fam) : true;
    if (!famOk) return blocked('That period is not offered for this sport: ' + label, { gone: true });
    const ev = await ask({ sport, event: evId, markets: PERIOD_MKTS[per] }, live ? VERIFY_LIVE_MS : VERIFY_PRE_MS);
    const err = feedErr(ev);
    if (err === 'gone') return blocked('This game is no longer on the board: ' + label, { gone: true });
    if (err) return unavailable();
    const row = ev.period;
    if (!row) return blocked('That line is off the board right now: ' + label, { gone: true });
    if (leg.mkt === 'ml') {
      // (1130) period moneyline: never bought, never -301 or heavier (same rule as the full-game board)
      const sdMl = sideFor(String(leg.side || ''));
      const mp = sdMl === 'h' ? row.mlH : sdMl === 'a' ? row.mlA : sdMl === 'd' ? row.mlD : null;
      // (1164) a draw is priced on its own; a heavy team ML does not take Draw off the board
      if (sdMl === 'd') {
        if (mp == null) return blocked('The draw is off the board right now: ' + label, { gone: true });
        if (Number(mp) <= ML_HEAVY || Number(mp) > 370) return blocked('That moneyline is off the board (too heavy): ' + label, { gone: true });
      } else if (mp != null && (Number(mp) <= ML_HEAVY || (row.mlH != null && Number(row.mlH) <= ML_HEAVY) || (row.mlA != null && Number(row.mlA) <= ML_HEAVY))) return blocked('That moneyline is off the board (too heavy): ' + label, { gone: true });
      if (staleLive(row.mlUpd)) return blocked('That live line has not updated in over 2 minutes (the feed is behind). Bet not placed: ' + label, { unavailable: true, stale: true });
    } else if (staleLive(leg.mkt === 'sp' ? row.spUpd : row.totUpd)) return blocked('That live line has not updated in over 2 minutes (the feed is behind). Bet not placed: ' + label, { unavailable: true, stale: true });
    res.src = 'period:' + per;
    return mainMarket(res, leg, odds, row, [], sideFor, false);
  }
  // Full game moneyline / spread / total.
  if (adj) return boughtLine(res, leg, odds, rec, sideFor, adj, ask, sport, evId);
  if (leg.alt === true && (leg.mkt === 'sp' || leg.mkt === 'tot')) {
    if (live) return blocked('This game has started. Alternate lines from the pregame board are closed: ' + label, { started: true });
    return altLine(res, leg, odds, rec, sideFor, ask, sport, evId);
  }
  let row = rec, alts = [];
  if (live) {
    const ev = await ask({ sport, event: evId, markets: LIVE_CARD_MKTS }, VERIFY_LIVE_MS);
    const err = feedErr(ev);
    if (err === 'gone') return blocked('This game is no longer on the board: ' + label, { gone: true });
    if (err || !(ev.games && ev.games[0])) return unavailable();
    row = ev.games[0];
    alts = ev.liveAlts || null;
    res.src = 'event:' + (row.book || '');
  } else {
    res.src = 'board:' + (row.book || '');
  }
  return mainMarket(res, leg, odds, row, alts, sideFor, !live);
}
function legLiveGuess(leg) { return leg.liveAtAdd === true || leg.live === true; }

function price(res, sent, cur) {
  res.odds = cur;
  if (cur == null) return Object.assign(res, { status: 'blocked', msg: 'That price is off the board right now.', gone: true });
  if (!same(sent, cur)) res.status = 'changed';
  return res;
}
function lineAndPrice(res, sent, cur, sentLine, curLine) {
  res.odds = cur; res.line = curLine;
  if (cur == null) return Object.assign(res, { status: 'blocked', msg: 'That price is off the board right now.', gone: true });
  if (!same(sent, cur)) res.status = 'changed';
  if ((sentLine != null || curLine != null) && !same(sentLine, curLine)) res.status = 'changed';
  return res;
}
// ml / sp / tot against one feed row (+ live alternate lines). Bought points are checked in boughtLine().
function mainMarket(res, leg, sent, row, alts, sideFor, allowBuy) {
  const side = sideFor(String(leg.side || ''));
  const label = String(leg.label || leg.matchup || 'a selection').slice(0, 120);
  const off = what => Object.assign(res, { status: 'blocked', msg: what + ' is off the board right now: ' + label, gone: true });
  if (leg.mkt === 'ml') {
    const p = side === 'h' ? row.mlH : side === 'a' ? row.mlA : side === 'd' ? row.mlD : null;
    if (p == null) return off(side === 'd' ? 'The draw' : 'The moneyline');
    return price(res, sent, num(p));
  }
  // Lines as the bettor holds them, e.g. away +3.5. Main line first, then live alternates.
  const opts = [];
  if (leg.mkt === 'sp') {
    if (row.spread != null) {
      const ln = side === 'h' ? Number(row.spread) : -Number(row.spread);
      const p = side === 'h' ? row.spH : row.spA;
      if (p != null) opts.push({ line: ln, price: Number(p) });
    }
    ((alts && alts.spreads) || []).forEach(s => {
      const p = side === 'h' ? s.home : s.away;
      if (p != null) opts.push({ line: Number(s.point), price: Number(p) });
    });
  } else if (leg.mkt === 'tot') {
    if (row.total != null) {
      const p = leg.side === 'o' ? row.totO : leg.side === 'u' ? row.totU : null;
      if (p != null) opts.push({ line: Number(row.total), price: Number(p) });
    }
    ((alts && alts.totals) || []).forEach(s => {
      const p = leg.side === 'o' ? s.over : leg.side === 'u' ? s.under : null;
      if (p != null) opts.push({ line: Number(s.point), price: Number(p) });
    });
  } else return Object.assign(res, { status: 'uncovered' });
  if (!opts.length) return off(leg.mkt === 'sp' ? 'The spread' : 'The total');
  const mainOpt = opts[0];
  // The line as the phone sent it (the bettor's own line, e.g. +3.5).
  const fromLeg = v => (v == null ? null : Number(v));
  const sentLine = leg.mkt === 'sp' ? fromLeg(leg.currentSpread != null ? leg.currentSpread : leg.baseSpread) : fromLeg(leg.currentTotal != null ? leg.currentTotal : leg.baseTotal);
  const hit = sentLine == null ? null : opts.find(o => same(o.line, sentLine));
  if (hit) { res.line = hit.line; res.odds = hit.price; res.main = hit === mainOpt; if (!same(sent, hit.price)) res.status = 'changed'; return res; }
  // That line is no longer offered: move to the current main line.
  Object.assign(res, { status: 'changed', line: mainOpt.line, odds: mainOpt.price, main: true });
  return res;
}

// (1150) A bought line (pregame, football / basketball, full game): priced from the house juice
// formula (10¢ per ½ pt, NFL/NCAAF key-number premiums on 3 and 7). The main board line and
// price are still checked; if they moved, the slip is sent back with the new formula price.
// Past the board's -200 / +150 limit -> the slip goes back to the main line.
async function boughtLine(res, leg, sent, rec, sideFor, adj, ask, sport, evId) {
  const label = String(leg.label || leg.matchup || 'a selection').slice(0, 120);
  if (Math.abs(adj) > BUY_MAX + 1e-9 || Math.abs(adj * 2 - Math.round(adj * 2)) > 0.001) return Object.assign(res, { status: 'blocked', msg: 'Bad bought line on ' + label + ' (max ' + BUY_MAX + ' points).', buy: true });
  const side = leg.mkt === 'sp' ? sideFor(String(leg.side || '')) : String(leg.side || '');
  let main = null;
  if (leg.mkt === 'sp' && rec.spread != null) {
    const p = side === 'h' ? rec.spH : side === 'a' ? rec.spA : null;
    if (p != null) main = { line: side === 'h' ? Number(rec.spread) : -Number(rec.spread), price: Number(p) };
  } else if (leg.mkt === 'tot' && rec.total != null) {
    const p = side === 'o' ? rec.totO : side === 'u' ? rec.totU : null;
    if (p != null) main = { line: Number(rec.total), price: Number(p) };
  }
  if (!main) return Object.assign(res, { status: 'blocked', msg: (leg.mkt === 'sp' ? 'The spread' : 'The total') + ' is off the board right now: ' + label, gone: true });
  const wantLine = Math.round((main.line + adj) * 10) / 10;
  if (leg.mkt === 'tot' && wantLine <= 0) return Object.assign(res, { status: 'blocked', msg: 'Bad bought line on ' + label + ' (max ' + BUY_MAX + ' points).', buy: true });
  const p = boughtOdds(main.price, sport, leg.mkt, main.line, adj, leg.side);
  res.src = 'buy:' + (rec.book || '');
  if (p == null) {
    // past the board's price cap: back to the main line at its price
    return Object.assign(res, { status: 'changed', line: main.line, odds: main.price, main: true, buyGone: true });
  }
  Object.assign(res, { odds: p, line: wantLine, baseOdds: main.price, baseLine: main.line, bought: adj, main: true });
  const sentLine = num(leg.mkt === 'sp' ? leg.currentSpread : leg.currentTotal);
  const baseSent = num(leg.mkt === 'sp' ? leg.baseSpread : leg.baseTotal);
  if (!same(sent, p) || !same(sentLine, wantLine) || !same(baseSent, main.line) || !same(leg.baseOdds, main.price)) res.status = 'changed';
  return res;
}

// (1130) An alternate spread / total taken as its own pregame bet (not bought points): the exact line and
// price from the same alternate feed the buy-points ladder uses, same book as the main board.
async function altLine(res, leg, sent, rec, sideFor, ask, sport, evId) {
  const label = String(leg.label || leg.matchup || 'a selection').slice(0, 120);
  const side = leg.mkt === 'sp' ? sideFor(String(leg.side || '')) : String(leg.side || '');
  const ev = await ask({ sport, event: evId, markets: BUY_MKTS }, VERIFY_PRE_MS);
  const err = feedErr(ev);
  if (err === 'gone') return Object.assign(res, { status: 'blocked', msg: 'This game is no longer on the board: ' + label, gone: true });
  if (err) return Object.assign(res, { status: 'blocked', msg: 'Could not verify the alternate line right now. Bet not placed.', unavailable: true });
  const ba = ev && ev.buyAlts;
  const want = num(leg.mkt === 'sp' ? (leg.currentSpread != null ? leg.currentSpread : leg.baseSpread) : (leg.currentTotal != null ? leg.currentTotal : leg.baseTotal));
  res.src = 'alt:' + ((ba && ba.book) || '');
  if (want == null) return Object.assign(res, { status: 'blocked', msg: 'Alternate line missing: ' + label });
  // whole or half points only (a quarter line, e.g. soccer -0.25, splits the stake and is not graded here)
  if (Math.abs(want * 2 - Math.round(want * 2)) > 0.001 || (leg.mkt === 'tot' && want <= 0)) return Object.assign(res, { status: 'blocked', msg: 'That alternate line is not offered: ' + label, gone: true });
  const p = ba && ba.book === rec.book ? altPrice(ba, leg.mkt, side, want) : null;
  if (p == null || p < ALT_MIN_PRICE || p > ALT_MAX_PRICE) {
    return Object.assign(res, { status: 'blocked', msg: 'That alternate line is off the board right now: ' + label, gone: true });
  }
  Object.assign(res, { odds: p, line: want, alt: true });
  if (!same(sent, p)) res.status = 'changed';
  return res;
}

// (1130) Odds API /scores for one sport (cross-check before the grader settles a full-game bet).
// 2 credits a call (daysFrom=3 is needed to see finished games); shared cache, 4 minutes.
async function fetchScores(sport, event) {
  const apiSport = SPORT_MAP[String(sport || '').toLowerCase()];
  const key = process.env.ODDS_API_KEY;
  if (!apiSport || /^tennis/.test(apiSport)) return { error: 'no scores feed for ' + sport };
  if (!key) return { error: 'ODDS_API_KEY missing' };
  const ctx = makeCtx(event);
  const r = await cached(ctx, 'scores:' + sport, () => TTL.scores, 0, async () => {
    try {
      const res = await getJson('https://api.the-odds-api.com/v4/sports/' + apiSport + '/scores?daysFrom=3&dateFormat=iso&apiKey=' + encodeURIComponent(key));
      if (!Array.isArray(res.json)) return { json: { error: (res.json && (res.json.message || res.json.error_code)) || ('http ' + res.status), games: [] }, failed: true };
      const games = res.json.map(e => ({ id: e.id, completed: e.completed === true, home: e.home_team, away: e.away_team, commence: e.commence_time,
        scores: (e.scores || []).map(x => ({ name: x.name, score: x.score })) }));
      return { json: { games, at: Date.now() }, cacheable: true };
    } catch (e) { return { json: { error: String(e && e.message || e), games: [] }, failed: true, thrown: true }; }
  });
  try { await flushUsage(ctx); } catch (e) {}
  return r.json;
}
exports.fetchScores = fetchScores;

exports.normalize = normalize;
exports.isSoccerSport = isSoccerSport;
exports.drawPrice = drawPrice;
exports.soccerMlD = soccerMlD;
exports.mainMarket = mainMarket;
exports.verifyLegs = verifyLegs;
exports.getPricingMode = getPricingMode;
exports._setPricingModeCache = _setPricingModeCache;
exports.PRICING = PRICING;
exports._verify = { orient, legKind, PROP_MARKETS, normalizeBuyAlts, altPrice, BUY_MKTS, BUY_SPORTS, BUY_MAX, BUY_CENTS, shiftJuice, buyStepCents, boughtOdds, normalizePeriod, normalizeExtras, LIVE_STALE_MS,
  EXTRA_MKTS, TT_MKTS, extraMktsFor, PERIOD_MKTS, FUTURES_KEYS, PRE_STALE_MS, normalizeProps, normalize, isSoccerSport, drawPrice, soccerMlD, mainMarket, normalizeLiveAlts };

// 1158: espn-snapshot.js reuses the same Blob store and cached() helper.
exports.makeCtx = makeCtx;
// (1169) tests only
exports._credits = { chiParts, crToday, creditsToday, creditsHour, loadCredits, flushCredits, flushUsage, dailyCap, spikeHourly, capTrippedNow, lowLevelFor, LOW_LEVELS, FLOOR_MS, FAIL_GAP_MS, mergeCredits };
exports.cached = cached;
exports.TTL = TTL;
exports.applyOddsCdnHeaders = applyOddsCdnHeaders;
exports.oddsBlobTtlMs = oddsBlobTtlMs;
