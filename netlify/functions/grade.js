'use strict';
// Scheduled every 5 minutes (netlify.toml). Grades open tickets from ESPN final scores.
// v1113 changes (see report):
//  - looks up each open ticket's own game dates (not only today/yesterday Chicago time)
//  - only fetches leagues/dates that open tickets need, in parallel, with timeouts
//  - more leagues: WNBA, CFL, NCAA basketball (M/W), soccer leagues, UFC/PFL fights
//  - spread fix: the home side was graded with the line's sign flipped
//  - the line comes from the ticket label (what the player saw), like the phone grader
//  - 1st half / 1st quarter / 1st period / first-5 bets are graded from period scores
//    (and are never graded as full-game bets)
//  - name matching ignores accents and knows common aliases (UMass, Montréal, ...)
//  - cancelled / postponed / suspended games are never auto-graded
//  - every open ticket that is past its game and still open gets a plain reason in
//    st.grader.waiting, shown to admins, so nothing is silently stuck
// v1119 (all bets grade automatically where ESPN has the data; see report for the rules):
//  - tennis (ATP + WTA singles) match winner; retired / walkover: player who advanced wins, retired / withdrawn player loses (1139)
// v1139: OWNER RULE (Oct 31 2026): any moneyline tie = LOSS, never push (all sports, parlay legs too)
//  - UFC / PFL draws and no-contests = void, read from ESPN's fight status (never guessed)
//  - soccer that went to extra time / penalties: graded on the 90 minutes (+ stoppage) score
//  - soccer 1st half, team totals, 1st-half totals / team totals
//  - player props from the ESPN box score (did-not-play = void when ESPN says so)
//  - Super Bowl and college football national title futures once ESPN shows the champion
//  - boxing stays manual: ESPN has no boxing results feed
// v1120 (no guessing on names):
//  - a ticket team matches an ESPN team only when the whole name is the same (after accents,
//    punctuation and the alias list): never a shared word or a part of the name. "Western Michigan"
//    is not "Michigan", "Kansas State" is not "Kansas", nicknames alone ("Tigers") never match.
//  - the ESPN game must be on the leg's game day (Central time); more than one qualifying game = wait
//  - props: the player's full name must be identical (no last name + initial), one athlete only;
//    "not in the box score" is a void only when nobody with that last name is listed either
//  - futures: Won only on an exact champion match; Lost only when the names share nothing
const B = require('./board');

const LEAGUES = {
  nfl: 'football/nfl', ncaaf: 'football/college-football', cfl: 'football/cfl',
  nba: 'basketball/nba', wnba: 'basketball/wnba', ncaab: 'basketball/mens-college-basketball',
  ncaaw: 'basketball/womens-college-basketball', nhl: 'hockey/nhl', mlb: 'baseball/mlb',
  mma: 'mma/ufc', pfl: 'mma/pfl',
  epl: 'soccer/eng.1', laliga: 'soccer/esp.1', bundesliga: 'soccer/ger.1', seriea: 'soccer/ita.1',
  ligue1: 'soccer/fra.1', mls: 'soccer/usa.1', ucl: 'soccer/uefa.champions', ligamx: 'soccer/mex.1',
  uel: 'soccer/uefa.europa', facup: 'soccer/eng.fa', efl: 'soccer/eng.2', ere: 'soccer/ned.1',
  liga_pt: 'soccer/por.1', brazil: 'soccer/bra.1', libertadores: 'soccer/conmebol.libertadores',
  ligaarg: 'soccer/arg.1', superlig: 'soccer/tur.1',
  tennis_atp: 'tennis/atp', tennis_wta: 'tennis/wta'
};
// one ticket "sport" that is looked up in more than one ESPN feed
const GROUPS = { tennis: ['tennis_atp', 'tennis_wta'] };
const inGroup = (lg, g) => (GROUPS[lg] ? GROUPS[lg].indexOf(g) >= 0 : g === lg);
const EXTRA = { ncaaf: '&groups=80&limit=400', ncaab: '&groups=50&limit=400', ncaaw: '&limit=400' };
const NOT_AUTO = { boxing: 'Boxing (ESPN has no boxing results feed)' };
// Leagues where a tied game makes a full-game moneyline bet a LOSS (owner decision, Oct 21 2026).
const TIE_LOSES_ML = { nfl: 1, nhl: 1 };
const isSoccer = k => /^soccer\//.test(LEAGUES[k] || '');
const isFight = k => k === 'mma' || k === 'pfl';
const isTennis = k => k === 'tennis' || k === 'tennis_atp' || k === 'tennis_wta';
const SUMMARY_PATH = k => LEAGUES[k];
// label prefixes the phone writes, e.g. "NFL · Bears @ Lions · ..."
const PREFIX = {
  nfl: 'nfl', ncaaf: 'ncaaf', 'ncaa football': 'ncaaf', cfb: 'ncaaf', cfl: 'cfl', nba: 'nba', wnba: 'wnba',
  ncaab: 'ncaab', 'ncaa basketball': 'ncaab', ncaaw: 'ncaaw', 'ncaa wbb': 'ncaaw', nhl: 'nhl', mlb: 'mlb',
  ufc: 'mma', mma: 'mma', 'ufc / mma': 'mma', pfl: 'pfl', ucl: 'ucl', 'champions league': 'ucl', uel: 'uel',
  'europa league': 'uel', epl: 'epl', 'premier league': 'epl', mls: 'mls', 'la liga': 'laliga', laliga: 'laliga',
  'serie a': 'seriea', bundesliga: 'bundesliga', 'ligue 1': 'ligue1', 'liga mx': 'ligamx', tennis: 'tennis', boxing: 'boxing'
};
// Whole-game length guesses, used only to decide when an open ticket counts as "late".
const GAME_HOURS = { nfl: 4, ncaaf: 4.5, cfl: 4, mlb: 4, nhl: 3.5, mma: 7, pfl: 7, boxing: 7, tennis: 5, tennis_atp: 5, tennis_wta: 5 };
const FETCH_TIMEOUT_MS = 7000;
const BUDGET_MS = 20000;   // scheduled run: stays inside Netlify's 30 s limit for scheduled functions
const NOW_BUDGET_MS = 6000; // 'Grade now' runs inside state.js, which has Netlify's 10 s limit

// ---------- dates ----------
const tz = zone => d => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const chicagoYmd = tz('America/Chicago');
const easternYmd = tz('America/New_York');
// Phones sometimes saved "2026-10-18T17:00:00" with no zone; those values are UTC.
function parseWhen(v) {
  if (v == null || v === '') return null;
  let s = String(v).trim();
  if (/^\d{4}-\d\d-\d\d$/.test(s)) return { dateOnly: s, t: null };
  if (/T\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(s)) s += 'Z';
  const t = Date.parse(s);
  return isNaN(t) ? null : { dateOnly: null, t };
}

// ---------- names ----------
const ALIAS = [
  [/\bumass\b/g, 'massachusetts'], [/\buconn\b/g, 'connecticut'], [/\bfiu\b/g, 'florida international'],
  [/\bflorida intl\b/g, 'florida international'], [/\bapp state\b/g, 'appalachian state'],
  [/\bul monroe\b/g, 'louisiana monroe'], [/\bulm\b/g, 'louisiana monroe'], [/\bla tech\b/g, 'louisiana tech'],
  [/\bsouthern miss\b/g, 'southern mississippi'], [/\bmiami fl\b/g, 'miami'], [/\bsaint\b/g, 'st'], [/\bmt\b/g, 'mount'],  // (1152) Mt. St. Mary's = Mount St. Mary's
  [/\bst\.\s/g, 'st '], [/\bpenn st\b/g, 'penn state'], [/\bsam houston state\b/g, 'sam houston'], [/\bole miss\b/g, 'ole miss'], [/\butsa\b/g, 'utsa'],
  [/\bla clippers\b/g, 'los angeles clippers'], [/\bla lakers\b/g, 'los angeles lakers'],
  [/\boakland athletics\b/g, 'athletics'], [/\bsacramento athletics\b/g, 'athletics'],
  [/\bmanchester utd\b/g, 'manchester united'], [/\bman utd\b/g, 'manchester united'], [/\bman city\b/g, 'manchester city'],
  [/\bpsg\b/g, 'paris saint germain'], [/\bparis sg\b/g, 'paris saint germain'], [/\binter milan\b/g, 'internazionale'],
  [/\brc lens\b/g, 'lens'], [/\bafc ajax\b/g, 'ajax'],
  // (1152) Odds API vs ESPN college names: rebrands, schools ESPN lists without State, short forms
  [/\biupui\b/g, 'iu indianapolis'], [/\biu indy\b/g, 'iu indianapolis'],
  [/\bloyola md\b/g, 'loyola maryland'],
  [/\bnicholls state\b/g, 'nicholls'], [/\bnicholls st\b/g, 'nicholls'],
  [/\bcentral connecticut state\b/g, 'central connecticut'], [/\bcentral connecticut st\b/g, 'central connecticut'],
  [/\b(?:arkansas\s+)?little rock\b/g, 'little rock'],
  [/\bualbany\b/g, 'albany'],
  [/\bcsu bakersfield\b/g, 'cal state bakersfield'],
  [/\bcsu fullerton\b/g, 'cal state fullerton'],
  [/\bcsu northridge\b/g, 'cal state northridge'],
  [/\b(?:purdue\s+)?fort wayne\b/g, 'purdue fort wayne'],
  [/\bseattle u\b/g, 'seattle'],
  [/\bumkc\b/g, 'kansas city'], [/\bmissouri kansas city\b/g, 'kansas city'],
  // (1166) Odds API names that ESPN spells differently. Found by comparing every name on the board and on past tickets
  // with ESPN's team lists; each one used to end in "no ESPN game found" once the game was over.
  [/\barmy knights\b/g, 'army black knights'],
  [/\bliu sharks\b/g, 'long island university sharks'],
  [/\b(?:tenn|tennessee) martin\b/g, 'ut martin'],
  [/\bflorida international golden panthers\b/g, 'florida international panthers'],
  [/\bn colorado\b/g, 'northern colorado'],
  [/\blong beach st(?:ate)? 49ers\b/g, 'long beach state beach'],
  [/\bcal baptist\b/g, 'california baptist'],
  [/\bst thomas (?:mn|minnesota)\b/g, 'st thomas'],
  [/\bloyola chi\b/g, 'loyola chicago'],
  [/\bsam houston st\b/g, 'sam houston'],
  [/\bmcneese st(?:ate)?\b/g, 'mcneese'],
  [/\b(?:se|southeast) missouri st\b/g, 'southeast missouri state'],
  [/\bn dakota st\b/g, 'north dakota state'], [/\bs dakota st\b/g, 'south dakota state'],
  [/\bprairie view(?! a and m)\b/g, 'prairie view a and m'],
  [/\bnebraska omaha\b/g, 'omaha'],
  [/\bpenn quakers\b/g, 'pennsylvania quakers'], [/\bpitt\b/g, 'pittsburgh'],
  [/\bfau\b/g, 'florida atlantic'], [/\bfla gulf coast\b/g, 'florida gulf coast'],
  [/\be kentucky\b/g, 'eastern kentucky'], [/\bw kentucky\b/g, 'western kentucky'], [/\bn kentucky\b/g, 'northern kentucky'],
  [/\bga southern\b/g, 'georgia southern'], [/\bmtsu\b/g, 'middle tennessee'],
  [/\bgrambling st(?:ate)?\b/g, 'grambling'], [/\bsc state\b/g, 'south carolina state'], [/\bnc central\b/g, 'north carolina central'],
  [/\bnc a and t\b/g, 'north carolina a and t'], [/\bn alabama\b/g, 'north alabama'], [/\be washington\b/g, 'eastern washington'],
  [/\bfdu\b/g, 'fairleigh dickinson'], [/\bcollege of charleston\b/g, 'charleston'], [/\bqueens nc\b/g, 'queens university'],
  [/\btexas a and m (?:cc|corpus christi)\b/g, 'texas a and m corpus christi'], [/\btexas a and m commerce\b/g, 'east texas a and m'],
  [/\bdelaware fightin blue hens\b/g, 'delaware blue hens'], [/\bnorth carolina st(?:ate)?\b/g, 'nc state'], [/\butah hockey club\b/g, 'utah mammoth'],
  [/\blos angeles fc\b/g, 'lafc'], [/\bnew york red bulls\b/g, 'red bull new york'], [/\bdc united\b/g, 'd.c. united'],
  // soccer: Odds API club names vs ESPN
  [/\bat?l[eé]tico mineiro\b/g, 'atletico mg'], [/\bat[hl]+etico paranaense\b/g, 'athletico pr'], [/\bbragantino sp\b/g, 'red bull bragantino'],
  [/\b(?:1\.? )?fc koln\b/g, 'fc cologne'], [/\bfsv mainz 05\b/g, 'mainz'], [/\bhamburger sv\b/g, 'hamburg sv'],
  [/\bfc twente enschede\b/g, 'fc twente'], [/\bfc zwolle\b/g, 'pec zwolle'],
  [/\breal racing club de santander\b/g, 'racing santander'], [/\bdeportivo la coruna\b/g, 'deportivo'], [/\bca osasuna\b/g, 'osasuna'],
  [/\bathletic bilbao\b/g, 'athletic club'],
  [/\bsporting lisbon\b/g, 'sporting cp'], [/\bcs maritimo\b/g, 'maritimo'],
  [/\batalanta bc\b/g, 'atalanta'],
  [/\btorku konyaspor\b/g, 'konyaspor'], [/\bgazisehir gaziantep\b/g, 'gaziantep fk'], [/\bamed sk\b/g, 'amed sfk'],
  [/\b(?<!istanbul )basaksehir\b/g, 'istanbul basaksehir'], [/\bbesiktas jk\b/g, 'besiktas'],
  [/\bgenclerbirligi sk\b/g, 'genclerbirligi'], [/\bkasimpasa sk\b/g, 'kasimpasa'],
  [/\bslavia praha\b/g, 'slavia prague'], [/\bsk slovan bratislava\b/g, 'slovan bratislava'], [/\blask(?! linz)\b/g, 'lask linz'],
  [/\bomonoia fc\b/g, 'omonia nicosia'], [/\bhapoel beer sheva\b/g, 'hapoel beer'], [/\bolympiakos piraeus\b/g, 'olympiacos'],
  [/\bferencvaros tc\b/g, 'ferencvaros'], [/\bpfc levski sofia\b/g, 'levski sofia'], [/\b(?<!rb )salzburg\b/g, 'rb salzburg']
];
const STOP = { the: 1, of: 1, university: 1, univ: 1, fc: 1, cf: 1, sc: 1, ac: 1, afc: 1, club: 1 };  // (1152) univ = university ("Boston Univ." = "Boston University")
// (1166) results are remembered: the alias list is long and findGame compares many names
const memoFn = fn => { const m = new Map(); return v => { const k = String(v == null ? '' : v); let r = m.get(k); if (r === undefined) { r = fn(k); if (m.size > 20000) m.clear(); m.set(k, r); } return r; }; };
const norm = memoFn(function normRaw(s) {
  let x = String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  x = x.replace(/[øð]/g, 'o').replace(/ł/g, 'l').replace(/đ/g, 'd').replace(/ß/g, 'ss').replace(/æ/g, 'ae').replace(/œ/g, 'oe').replace(/ı/g, 'i').replace(/þ/g, 'th');   // (1166) letters that do not split into base + accent
  x = x.replace(/[’'`]/g, '').replace(/&/g, ' and ').replace(/\(([a-z]{2})\)/g, ' $1 ');
  x = ' ' + x.replace(/[^a-z0-9.\s]/g, ' ').replace(/\s+/g, ' ').trim() + ' ';
  for (let pass = 0; pass < 2; pass++) ALIAS.forEach(([re, to]) => { x = x.replace(re, to); });   // 2nd pass: PSG -> paris saint germain -> paris st germain
  return x.replace(/\./g, ' ').replace(/\s+/g, ' ').trim();
});
const toks = s => norm(s).split(' ').filter(w => w && !STOP[w]);
// (1120) Does the ticket's team name refer to this ESPN team? Only when the WHOLE name is one of
// ESPN's exact names for it (full name, short name, location + nickname, location, abbreviation).
// Never a subset / shared word: "Western Michigan Broncos" is not "Michigan", "LSU Tigers" is not "Auburn Tigers".
const key = s => toks(s).join(' ');
// (1147) ESPN often keeps a school nickname adjective the Odds API drops ("Runnin' Bulldogs" vs "Bulldogs",
// "Fighting Irish" vs "Irish"). Normalize those phrases so the same school still matches. Never strips the
// school itself: "Georgia Bulldogs" still does not equal "Georgia Southern", "Michigan" still does not equal
// "Western Michigan". findGame keeps sport / day / unique-candidate guards on top of this.
const NICK_ALIAS = [
  [/\brunnin(?:g)? bulldogs\b/g, 'bulldogs'],
  [/\brunnin(?:g)? rebels\b/g, 'rebels'],
  [/\bfighting irish\b/g, 'irish'],
  [/\bfighting illini\b/g, 'illini'],
  [/\bfighting hawks\b/g, 'hawks'],
  [/\bfighting gamecocks\b/g, 'gamecocks'],
  [/\bfighting sioux\b/g, 'sioux'],
  [/\bdiamond jaxx\b/g, 'jaxx'],
  [/\bgolden tornadoes\b/g, 'tornadoes'],
  [/\bantelopes\b/g, 'lopes'],   // (1152) Grand Canyon: Odds API Antelopes, ESPN Lopes
  [/\bkangaroos\b/g, 'roos']     // (1152) Kansas City: Odds API Kangaroos, ESPN Roos
];
const nickKey = memoFn(function nickKeyRaw(s) {
  let x = ' ' + key(s) + ' ';
  NICK_ALIAS.forEach(([re, to]) => { x = x.replace(re, ' ' + to + ' '); });
  // (1152) "St" / "St." / "State" are the same when St is not the first word.
  // "Fresno St Bulldogs" = "Fresno State Bulldogs". Leave "St Mary's" / "St. John's" alone
  // (St is the first word). Also leave "Mt. St. Mary's" (St after Mt/Mount) as Saint, not State.
  x = x.replace(/(\S+)\s+st\b/g, (m, prev) => (prev === 'mt' || prev === 'mount') ? prev + ' st' : prev + ' state');
  for (let pass = 0; pass < 2; pass++) ALIAS.forEach(([re, to]) => { x = x.replace(re, to); });   // (1166) "Sam Houston St" -> "Sam Houston State" -> "Sam Houston"
  return x.replace(/\./g, ' ').replace(/\s+/g, ' ').trim();
});
function teamMatch(name, team) {
  const T = key(name);
  if (!T || !team) return false;
  const keys = team.keys || team.names.map(key);
  if (keys.indexOf(T) >= 0) return true;
  const Tn = nickKey(name);
  return keys.some(k => k === Tn || nickKey(k) === Tn);
}
// ---------- (1166) careful fallback when no exact / alias name match exists ----------
// A ticket name is "School Mascot" (Odds API). ESPN gives location ("Army"), mascot ("Black Knights"), short name and
// abbreviation separately. A side matches only when the ticket name STARTS with ESPN's whole location (or short name)
// and every word left over is one of that team's own mascot / name words: "Army Knights" = Army + Black Knights.
// "Miami Hurricanes" never matches Miami (OH) (location "Miami (OH)"), "Texas Longhorns" never matches Texas A&M or
// Texas State (their locations are longer), "Michigan State Spartans" never matches Michigan (leftover "state spartans").
// Soccer: club tags such as FC / SK / JK / BC / TC are ignored on both sides.
const CLUB_TAGS = { fc: 1, cf: 1, sc: 1, ac: 1, afc: 1, bc: 1, sk: 1, jk: 1, fk: 1, sv: 1, tc: 1, fsv: 1, cd: 1, ud: 1, rc: 1, ca: 1, cs: 1, pfc: 1, ssc: 1, ogc: 1, vfl: 1, vfb: 1, tsg: 1, sfk: 1 };
function fzTokens(name, soccer) {
  let t = nickKey(name).split(' ').filter(Boolean);
  if (soccer) { const u = t.filter(w => !CLUB_TAGS[w]); if (u.length) t = u; }
  return t;
}
// -> 'name' | 'name+mascot' | 'abbreviation+mascot' | null
function fuzzySide(name, team, soccer) {
  const pp = team && team.parts; if (!pp) return null;
  const T = fzTokens(name, soccer); if (!T.length) return null;
  const mascot = new Set(fzTokens(pp.name, soccer).concat(fzTokens(pp.nick, soccer)));
  const allowed = new Set(Array.from(mascot).concat(fzTokens(pp.loc, soccer), fzTokens(pp.short, soccer), fzTokens(pp.disp, soccer)));
  const starts = (P) => P.length && P.length <= T.length && P.every((w, i) => T[i] === w);
  for (const src of [pp.loc, pp.short]) {
    const P = fzTokens(src, soccer);
    if (starts(P)) { const R = T.slice(P.length); if (R.every(w => allowed.has(w))) return R.length ? 'name+mascot' : 'name'; }
  }
  const A = nickKey(pp.abbr);
  if (A.length >= 3 && A.indexOf(' ') < 0 && T.length >= 2 && T[0] === A) { const R = T.slice(1); if (R.every(w => mascot.has(w))) return 'abbreviation+mascot'; }
  return null;
}
// any shared significant word (used only to refuse a "Lost" on a futures ticket whose name is close)
const GENERIC = { state: 1, st: 1, college: 1, tech: 1, and: 1, north: 1, south: 1, east: 1, west: 1, central: 1, northern: 1, southern: 1, eastern: 1, western: 1 };
function sharesWord(name, team) {
  const T = toks(name).filter(w => w.length >= 3 && !GENERIC[w]);
  return !!team && team.names.some(v => toks(v).some(w => T.indexOf(w) >= 0));
}

function lastMatch(name, team) {
  const T = toks(name); if (!T.length || !team) return false;
  const last = T[T.length - 1];
  return last.length >= 3 && team.names.some(v => { const V = toks(v); return V.length && V[V.length - 1] === last; });
}

// ---------- the ticket side ----------
function leagueOf(s) {
  const sp = String(s.sport || '').toLowerCase().trim();
  if (sp) return (LEAGUES[sp] || NOT_AUTO[sp] || GROUPS[sp]) ? sp : (PREFIX[sp] || sp);
  const lab = String(s.label || '');
  const m = /^\s*([A-Za-z0-9 /]+?)\s*·/.exec(lab);
  if (m && PREFIX[m[1].toLowerCase()]) return PREFIX[m[1].toLowerCase()];
  return '';
}
// "Away @ Home" from the fields the phone saved.
function teamsOf(s) {
  if (s.home && s.away) return { away: String(s.away), home: String(s.home) };
  const src = [s.matchup, s.verifiedTeams].concat(String(s.label || '').split('·')).filter(Boolean);
  for (const part of src) {
    const m = /^\s*(.+?)\s+(?:@|at|vs\.?)\s+(.+?)\s*$/i.exec(String(part));
    if (m) return { away: m[1].replace(/\s+(ML|1H|1Q|1P|F5)$/i, '').trim(), home: m[2].replace(/\s+(ML|1H|1Q|1P|F5)\b.*$/i, '').trim() };
  }
  return null;
}
function periodOf(s) {
  const p = String(s.period || '').toLowerCase();
  if (p === 'futures' || p === 'sb') return 'futures';
  if (p) return p;
  const lab = String(s.label || '');
  if (/\b1H\b|1st half/i.test(lab)) return 'h1';
  if (/\b1Q\b|1st quarter/i.test(lab)) return 'q1';
  if (/\b1P\b|1st period/i.test(lab)) return 'p1';
  if (/\bF5\b|first 5|1st 5 innings/i.test(lab)) return 'f5';
  return '';
}
function num(str) {
  if (str == null) return null;
  const s = String(str).replace('½', '.5').replace(/^([+-]?)\./, '$10.');
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : null;
}
// (1128) The line the server checked at bet time (verifiedLine, written only by state.js, never by the
// phone) wins. Older tickets without it: the line printed on the ticket, then the saved number.
function serverLine(s) {
  if (s.verifiedBy !== 'server' || s.verifiedLine == null || s.verifiedLine === '') return null;
  const n = Number(s.verifiedLine);
  return Number.isFinite(n) ? { line: n, from: 'server' } : null;
}
function spreadLine(s) {
  const v = serverLine(s);
  if (v) return v;
  const lab = String(s.label || '');
  let m = /line\s*([+-]?\d+(?:\.\d+)?½?)/i.exec(lab);
  if (m) return { line: num(m[1]), from: 'label' };
  const all = (lab.match(/(?:^|\s)([+-]\d+(?:\.\d+)?½?|[+-]½)(?=$|[\s·])/g) || []).map(x => num(x.trim())).filter(n => n != null && Math.abs(n) < 60);
  if (all.length) return { line: all[all.length - 1], from: 'label' };
  if (/\b(pk|pick'?em|pick)\b/i.test(lab)) return { line: 0, from: 'label' };
  if (s.currentSpread != null && s.currentSpread !== '') return { line: Number(s.currentSpread), from: 'saved' };
  return null;
}
function totalLine(s) {
  const v = serverLine(s);
  if (v) return v;
  if (s.currentTotal != null && s.currentTotal !== '' && Number.isFinite(Number(s.currentTotal))) return { line: Number(s.currentTotal), from: 'saved' };
  const lab = String(s.label || '');
  let m = /line\s*(\d+(?:\.\d+)?½?)/i.exec(lab);
  if (m) return { line: num(m[1]), from: 'label' };
  const all = lab.match(/(?:\b|^)(?:o|u|over|under)\s?(\d+(?:\.\d+)?½?)/gi);
  if (all && all.length) return { line: num(all[all.length - 1].replace(/^(?:o|u|over|under)\s?/i, '')), from: 'label' };
  return null;
}
function overUnder(s) {
  const side = String(s.side || '').toLowerCase();
  if (side === 'o' || side === 'over') return 'o';
  if (side === 'u' || side === 'under') return 'u';
  const lab = String(s.label || '');
  if (/\bover\b|\so\d/i.test(lab)) return 'o';
  if (/\bunder\b|\su\d/i.test(lab)) return 'u';
  return null;
}

// ---------- ESPN ----------
async function fetchJson(url, fetchImpl, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms || FETCH_TIMEOUT_MS);
  try {
    const res = await (fetchImpl || fetch)(url, { signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally { clearTimeout(t); }
}
function teamInfo(c) {
  const t = c.team || {};
  const a = c.athlete || {};
  const names = [t.displayName, t.shortDisplayName, (t.location && t.name) ? t.location + ' ' + t.name : '', t.location, t.abbreviation && String(t.abbreviation).length >= 2 ? t.abbreviation : '', a.displayName, a.fullName]
    .filter(Boolean);
  const keys = Array.from(new Set(names.map(key).filter(Boolean)));
  return {
    names, keys, label: t.displayName || a.displayName || '',
    parts: { loc: t.location || '', name: t.name || '', nick: t.nickname || '', short: t.shortDisplayName || '', abbr: t.abbreviation || '', disp: t.displayName || '' },   // (1166)
    score: c.score != null && c.score !== '' ? Number(c.score) : null,
    lines: (c.linescores || []).map(x => Number(x.value != null ? x.value : x.displayValue)),
    setWon: (c.linescores || []).map(x => x.winner === true ? true : x.winner === false ? false : null),   // (1142) tennis: ESPN's per-set winner flag
    winner: c.winner === true
  };
}
function parseBoard(data, league) {
  const out = [];
  (data.events || []).forEach(ev => {
    const evStatus = ev.status || {};
    // tennis: one event per tournament, matches sit in groupings (singles only; doubles are never offered)
    const comps = isTennis(league) ? [].concat.apply([], (ev.groupings || []).filter(gr => /singles/i.test(String((gr.grouping || {}).slug || ''))).map(gr => gr.competitions || []))
      : isFight(league) ? (ev.competitions || []) : (ev.competitions || []).slice(0, 1);
    comps.forEach(c => {
      const st = (c.status && c.status.type) || (ev.status && ev.status.type) || {};
      const stObj = c.status || evStatus;
      const cs = c.competitors || [];
      let home = cs.find(x => x.homeAway === 'home'), away = cs.find(x => x.homeAway === 'away');
      if (!home || !away) { home = cs[0]; away = cs[1]; }
      if (!home || !away) return;
      out.push({
        league, id: String(isFight(league) || isTennis(league) ? (c.id || ev.id) : ev.id), eventId: String(ev.id || ''), date: c.date || ev.date || '',
        state: st.state || '', completed: st.completed === true, statusName: String(st.name || ''),
        period: Number(stObj.period) || 0, detail: String(st.shortDetail || st.detail || ''),
        home: teamInfo(home), away: teamInfo(away)
      });
    });
  });
  return out;
}
async function loadBoards(needs, fetchImpl, deadline) {
  const jobs = [];
  Object.keys(needs).forEach(lg => needs[lg].forEach(d => jobs.push([lg, d])));
  const games = []; const errors = []; const failed = new Set();
  games.failedLeagues = failed;
  let i = 0;
  async function worker() {
    while (i < jobs.length) {
      const [lg, d] = jobs[i++];
      if (Date.now() > deadline) { errors.push(lg + ' ' + d + ': out of time'); continue; }
      const url = 'https://site.api.espn.com/apis/site/v2/sports/' + LEAGUES[lg] + '/scoreboard?dates=' + d + (EXTRA[lg] || '');
      try { parseBoard(await fetchJson(url, fetchImpl, Math.max(1000, Math.min(FETCH_TIMEOUT_MS, deadline - Date.now()))), lg).forEach(g => games.push(g)); }
      catch (e) { errors.push(lg + ' ' + d + ': ' + String(e && e.message || e).slice(0, 80)); failed.add(lg); }
    }
  }
  await Promise.all([1, 2, 3, 4, 5, 6].map(worker));
  return { games, errors, calls: jobs.length };
}

// ---------- grading one leg ----------
// Returns { r: 'won'|'lost'|'push'|null, why: '...' }
function anchorOf(bet, s) {
  const w = parseWhen(s.commence) || parseWhen(s.gameDate);
  return { when: w, placed: Date.parse(bet.time || '') || null };
}
function findGame(bet, s, lg, teams, games) {
  const { when, placed } = anchorOf(bet, s);
  const pool = games.filter(g => (!lg || inGroup(lg, g.league)));
  const cands = [];
  let mismatch = null;   // (1129) the ticket's game id points at a game with other teams
  pool.forEach(g => {
    const byId = !!s.gid && String(s.gid) === g.id;
    let flip = null;
    if (teams) {
      if (teamMatch(teams.away, g.away) && teamMatch(teams.home, g.home)) flip = false;
      else if (teamMatch(teams.away, g.home) && teamMatch(teams.home, g.away)) flip = true;
    }
    if (teams && flip === null && (isFight(g.league) || isTennis(g.league))) {
      // fighters / tennis players: last names are enough when BOTH match ("Timothy" vs "Timmy" Cuamba)
      if (lastMatch(teams.away, g.away) && lastMatch(teams.home, g.home)) flip = false;
      else if (lastMatch(teams.away, g.home) && lastMatch(teams.home, g.away)) flip = true;
    }
    if (!byId && flip === null) return;
    if (byId && teams && flip === null && teams.home && teams.away) {
      // (1129) never trust a game id whose teams don't match the leg (a leg priced on one game carrying
      // another game's id). Spelling differences still pass: both teams must share a word either way round.
      const loose = (sharesWord(teams.away, g.away) && sharesWord(teams.home, g.home)) || (sharesWord(teams.away, g.home) && sharesWord(teams.home, g.away));
      if (!loose) { mismatch = g; return; }
    }
    const start = Date.parse(g.date) || null;
    if (start && placed && placed > start + 5 * 3600e3) return;          // placed long after this game began
    // date-only values were saved in Chicago, Eastern or UTC terms depending on the phone/version
    if (when && when.dateOnly && start && [chicagoYmd(new Date(start)), easternYmd(new Date(start)), new Date(start).toISOString().slice(0, 10)].indexOf(when.dateOnly) < 0) return;
    if (when && when.t && start && Math.abs(start - when.t) > 36 * 3600e3) return; // a different game of a series
    // (1120) team sports: the ESPN game must be on the leg's game day, Central time (tennis / fights keep the
    // wider window: their start times are estimates, and both player names must match anyway)
    if (!byId && when && when.t && start && !isTennis(g.league) && !isFight(g.league) && chicagoYmd(new Date(start)) !== chicagoYmd(new Date(when.t))) return;
    const ref = (when && when.t) || placed || start;
    cands.push({ g, flip: !!flip, dist: start && ref ? Math.abs(start - ref) : 0, byId });
  });
  cands.sort((a, b) => (b.byId - a.byId) || (a.dist - b.dist));
  if (mismatch) return { mismatch: true, g: mismatch };   // the admin decides
  if (!cands.length) return fuzzyFind(bet, s, lg, teams, pool, games, when, placed);   // (1166)
  if (cands[0].byId) return cands[0];
  // (1120) more than one ESPN game fits: take the nearest only when it is clearly the one (a doubleheader's
  // other game starts hours away); otherwise wait for the admin instead of guessing
  const others = cands.filter(c => c.g.id !== cands[0].g.id);
  if (others.length) {
    const gap = others[0].dist - cands[0].dist;
    const clear = (when && when.t) ? (cands[0].dist <= 2 * 3600e3 && gap >= 3 * 3600e3)   // leg start time known
      : gap >= 12 * 3600e3;   // no start time on the leg: the next game after the bet, when the other one is a day away
    if (!clear) return null;
  }
  return cands[0];
}
// (1166) Only when the exact / alias match found nothing. Accepts a game only when exactly ONE game in the league fits:
// start time within 3 hours of the ticket's start time (or the same calendar day when the ticket has only a date),
// and BOTH teams match by fuzzySide with home / away lined up (or swapped, which is detected and handled).
// More than one fitting game, or a team that fits two ways, returns nothing: the ticket stays on "Needs you".
function fuzzyFind(bet, s, lg, teams, pool, games, when, placed) {
  if (!teams || !teams.home || !teams.away || !lg || isTennis(lg) || isFight(lg) || !LEAGUES[lg]) return null;
  if (!when || (!when.t && !when.dateOnly)) return null;
  const soccer = isSoccer(lg);
  const fits = [];
  pool.forEach(g => {
    const start = Date.parse(g.date) || null; if (!start) return;
    if (placed && placed > start + 5 * 3600e3) return;
    if (when.t) { if (Math.abs(start - when.t) > 3 * 3600e3) return; }
    else if ([chicagoYmd(new Date(start)), easternYmd(new Date(start)), new Date(start).toISOString().slice(0, 10)].indexOf(when.dateOnly) < 0) return;
    const sA = fuzzySide(teams.away, g.away, soccer), sH = fuzzySide(teams.home, g.home, soccer);
    const xA = fuzzySide(teams.away, g.home, soccer), xH = fuzzySide(teams.home, g.away, soccer);
    const straight = !!(sA && sH), swapped = !!(xA && xH);
    if (straight === swapped) return;   // neither, or both ways: never guess
    fits.push({ g, flip: swapped, dist: when.t ? Math.abs(start - when.t) : 0, byId: false,
      how: 'fuzzy ' + (straight ? sA + '/' + sH : xA + '/' + xH),
      names: { ticket: teams.away + ' @ ' + teams.home, espn: (g.away.parts && g.away.parts.disp || g.away.label) + ' @ ' + (g.home.parts && g.home.parts.disp || g.home.label) } });
  });
  if (new Set(fits.map(f => f.g.league + ':' + f.g.id)).size !== 1) return null;   // the same game listed on two date boards still counts once
  if (games && (!games.fuzzy || games.fuzzy.length < 200)) (games.fuzzy = games.fuzzy || []).push({ ticket: fits[0].names.ticket, espn: fits[0].names.espn, how: fits[0].how, flip: fits[0].flip, league: lg });
  return fits[0];
}
function badStatus(g) { return /CANCEL|POSTPON|SUSPEND|DELAY|ABANDON|FORFEIT/i.test(g.statusName); }

// ---------- (1128) bet-time check: is this period already over? ----------
// 1st half / quarter / period / first-5 lines (and live team totals) can stay on the odds feed for
// several minutes after that part of the game ends. state.js (through odds-api.js verifyLegs) asks
// here before taking such a bet on a game in progress, and refuses it once ESPN shows the period over.
const QUARTER_SPORTS = { nfl: 1, ncaaf: 1, cfl: 1, nba: 1, wnba: 1, ncaaw: 1 };
function periodUnits(lg, per) {
  if (per === 'game' || per === 'h2') return Infinity;   // (1142) 2nd half: open until the game is over
  if (/^q[234]$/.test(per) || per === 'p2' || per === 'p3') return Number(per[1]);
  if (per === 'i1') return 1;
  if (per === 'f3' || per === 'f7') return Number(per[1]);
  if (per === 'q1' || per === 'p1') return 1;
  if (per === 'f5') return 5;
  if (per === 'h1') return QUARTER_SPORTS[lg] ? 2 : 1;   // college basketball and soccer: halves
  return null;
}
// true = that part of the game is over, false = still to play / in play, null = can't tell
function periodOver(lg, per, g) {
  if (!g) return null;
  if (g.completed || g.state === 'post') return true;
  if (g.state === 'pre') return false;
  if (g.state !== 'in') return null;
  const n = periodUnits(lg, per);
  if (n == null) return null;
  if (n === Infinity) return false;
  const name = String(g.statusName || ''), det = String(g.detail || '');
  if ((per === 'h1' || per === 'q1' || per === 'q2' || per === 'p1') && (/HALFTIME/.test(name) || /^half(time)?\b/i.test(det))) return true;
  const p = Number(g.period) || 0;
  if (!p) return null;
  if (p > n) return true;
  if (p === n && (/END_PERIOD|END_OF_PERIOD/.test(name) || /^end\b|\bend of\b/i.test(det))) return true;
  return false;
}
const gateMem = {};
let gateFetch;   // tests only: a mock fetch
function _setGateFetch(f) { gateFetch = f; Object.keys(gateMem).forEach(k => delete gateMem[k]); if (typeof gidMem !== 'undefined') Object.keys(gidMem).forEach(k => delete gidMem[k]); }
// leg: the selection as the phone sent it; feed: the odds feed's row ({ home, away, commence }).
async function periodGate(lg, per, leg, feed, now) {
  now = now || Date.now();
  if (isTennis(lg) && (TENNIS_SET_N[per] || per === 'sets')) return tennisGate(per, leg, feed, now);
  if (!LEAGUES[lg] || isTennis(lg) || isFight(lg)) return { unknown: 'league' };
  const start = Date.parse((feed && feed.commence) || leg.commence || '') || now;
  const d = easternYmd(new Date(start)).replace(/-/g, '');
  const k = lg + ':' + d;
  let hit = gateMem[k];
  if (!hit || now - hit.at > 15000) {
    const r = await loadBoards({ [lg]: [d] }, gateFetch, Date.now() + 3500);
    if (r.games.failedLeagues.size || r.errors.length) return { unknown: 'espn' };
    hit = gateMem[k] = { at: now, games: r.games };
  }
  const bet = { time: new Date(now).toISOString() };
  const tries = [[leg.home, leg.away], [feed && feed.home, feed && feed.away]];
  for (const [home, away] of tries) {
    if (!home || !away) continue;
    const s = { gid: leg.gid, sport: lg, commence: new Date(start).toISOString() };
    const h = findGame(bet, s, lg, { home: String(home), away: String(away) }, hit.games);
    if (h && !h.mismatch) {
      const over = periodOver(lg, per, h.g);
      return over == null ? { unknown: 'status', g: h.g } : { over, g: h.g };
    }
  }
  return { unknown: 'game' };
}

// ---------- (1142) tennis sets ----------
// A set is over when ESPN flags its winner, a later set has started, or the score is a finished set
// (6+ games and 2 clear, or 7). setScores -> [[home, away], ...] for the sets ESPN lists.
const TENNIS_SET_N = { s1: 1, s2: 2 };
function setDone(h, a, flagH, flagA, later) {
  if (later) return true;
  if (flagH === true || flagA === true) return true;
  if (!Number.isFinite(h) || !Number.isFinite(a)) return false;
  const hi = Math.max(h, a), lo = Math.min(h, a);
  return hi === 7 || (hi >= 6 && hi - lo >= 2);
}
function tennisSets(tHome, tAway) {
  const lh = tHome.lines || [], la = tAway.lines || [];
  const n = Math.min(lh.length, la.length);
  const out = [];
  for (let i = 0; i < n; i++) {
    const fh = (tHome.setWon || [])[i], fa = (tAway.setWon || [])[i];
    const done = setDone(lh[i], la[i], fh, fa, i < n - 1);
    const homeWon = fh === true || fa === false ? true : fa === true || fh === false ? false : (lh[i] > la[i]);
    out.push({ h: lh[i], a: la[i], done, homeWon: done ? homeWon : null });
  }
  return out;
}
async function tennisGate(per, leg, feed, now) {
  const start = Date.parse((feed && feed.commence) || leg.commence || '') || now;
  const d = easternYmd(new Date(start)).replace(/-/g, '');
  const k = 'tennis:' + d;
  let hit = gateMem[k];
  if (!hit || now - hit.at > 15000) {
    const r = await loadBoards({ tennis_atp: [d], tennis_wta: [d] }, gateFetch, Date.now() + 3500);
    if (r.games.failedLeagues.size || r.errors.length) return { unknown: 'espn' };
    hit = gateMem[k] = { at: now, games: r.games };
  }
  const bet = { time: new Date(now).toISOString() };
  const tries = [[leg.home, leg.away], [feed && feed.home, feed && feed.away]];
  for (const [home, away] of tries) {
    if (!home || !away) continue;
    const s = { gid: leg.gid, sport: 'tennis', commence: new Date(start).toISOString() };
    const h = findGame(bet, s, 'tennis', { home: String(home), away: String(away) }, hit.games);
    if (h && !h.mismatch) {
      const g = h.g;
      if (g.completed || g.state === 'post') return { over: true, g };
      if (g.state === 'pre') return { over: false, g };
      if (g.state !== 'in') return { unknown: 'status', g };
      const sets = tennisSets(g.home, g.away);
      const n = TENNIS_SET_N[per];
      if (!n) return { over: false, g };   // set betting: open until the match is over
      if (sets.length > n) return { over: true, g };
      if (sets.length < n) return { over: false, g };
      return { over: !!sets[n - 1].done, g };
    }
  }
  return { unknown: 'game' };
}
// Grades one tennis leg that is not a full-match moneyline. -> { r, why } (r null = admin grades it)
// OWNER RULE (1142): on a retirement / walkover, games spread, total games, set handicap and total sets
// bets are NOT auto-graded: they go to the admin "Needs you" list. 1st / 2nd set bets are graded normally
// when that set was finished before the retirement, otherwise they go to the admin too.
function gradeTennisMarket(s, g, tHome, tAway, mkt, per, side) {
  const how = /RETIRED|WALKOVER|DEFAULT/i.test(g.statusName) ? g.statusName.replace('STATUS_', '').toLowerCase() : null;
  if (!how && !/STATUS_FINAL$/.test(g.statusName)) return { r: null, why: 'tennis ' + (per || mkt) + ': match ' + g.statusName.replace('STATUS_', '').toLowerCase() + ': grade from the admin screen' };
  const lh = tHome.lines || [], la = tAway.lines || [];
  if (lh.concat(la).some(n => !Number.isFinite(n)) || lh.length !== la.length) return { r: null, why: 'tennis: ESPN set scores missing' };
  if (!how && !lh.length) return { r: null, why: 'tennis: ESPN set scores missing' };
  const sets = tennisSets(tHome, tAway);
  const n = TENNIS_SET_N[per];
  if (how) {
    if (!n) return { r: null, why: 'tennis ' + how + ': ' + (per === 'sets' ? 'set betting' : mkt === 'sp' ? 'games spread' : 'total games') + ' on a match not completed: grade from the admin screen (owner rule 1142)' };
    if (!(sets[n - 1] && sets[n - 1].done)) return { r: null, why: 'tennis ' + how + ' before set ' + n + ' finished: grade from the admin screen (owner rule 1142)' };
  }
  const ou = overUnder(s);
  const pickH = side === 'h', pickA = side === 'a';
  const res = (diff, why) => ({ r: Math.abs(diff) < 1e-9 ? 'push' : diff > 0 ? 'won' : 'lost', why });
  if (n) {
    const st = sets[n - 1];
    if (!st || !st.done) return { r: null, why: 'tennis set ' + n + ' not finished on ESPN' };
    if (mkt === 'ml') {
      if (!pickH && !pickA) return { r: null, why: 'tennis set pick has no side' };
      return { r: (pickH ? st.homeWon : !st.homeWon) ? 'won' : 'lost', why: 'set ' + n + ' ' + st.a + '-' + st.h };
    }
    if (mkt === 'tot') {
      const tl = totalLine(s);
      if (!tl || tl.line == null || !ou) return { r: null, why: 'tennis set total: no line / side' };
      const games = st.h + st.a;
      return res(ou === 'o' ? games - tl.line : tl.line - games, 'set ' + n + ' games ' + games + ' vs ' + tl.line);
    }
    if (mkt === 'sp') {
      const L = spreadLine(s);
      if (!L || !Number.isFinite(L.line) || (!pickH && !pickA)) return { r: null, why: 'tennis set spread: no line / side' };
      return res((pickH ? st.h - st.a : st.a - st.h) + L.line, 'set ' + n + ' ' + st.a + '-' + st.h + ' line ' + L.line);
    }
    return { r: null, why: 'tennis set market "' + mkt + '" is not auto-graded' };
  }
  if (per === 'sets') {
    if (!sets.every(x => x.done)) return { r: null, why: 'tennis: a set is not finished on ESPN' };
    const sh = sets.filter(x => x.homeWon).length, sa = sets.length - sh;
    if (mkt === 'tot') {
      const tl = totalLine(s);
      if (!tl || tl.line == null || !ou) return { r: null, why: 'tennis total sets: no line / side' };
      return res(ou === 'o' ? sets.length - tl.line : tl.line - sets.length, 'sets played ' + sets.length + ' vs ' + tl.line);
    }
    if (mkt === 'sp') {
      const L = spreadLine(s);
      if (!L || !Number.isFinite(L.line) || (!pickH && !pickA)) return { r: null, why: 'tennis set handicap: no line / side' };
      return res((pickH ? sh - sa : sa - sh) + L.line, 'sets ' + sa + '-' + sh + ' line ' + L.line);
    }
    return { r: null, why: 'tennis set market "' + mkt + '" is not auto-graded' };
  }
  const gh = lh.reduce((x, y) => x + y, 0), ga = la.reduce((x, y) => x + y, 0);
  if (mkt === 'tot') {
    const tl = totalLine(s);
    if (!tl || tl.line == null || !ou) return { r: null, why: 'tennis total: no line / side' };
    const games = gh + ga;
    if (games === tl.line) return { r: 'push', why: 'tennis total games ' + games + ' = line' };
    return { r: (ou === 'o') === (games > tl.line) ? 'won' : 'lost', why: 'tennis total games ' + games + ' vs ' + tl.line };
  }
  if (mkt === 'sp') {
    const L = spreadLine(s);
    if (!L || !Number.isFinite(L.line) || (!pickH && !pickA)) return { r: null, why: 'tennis games spread: no line / side' };
    return res((pickH ? gh - ga : ga - gh) + L.line, 'tennis games ' + ga + '-' + gh + ' line ' + L.line);
  }
  return { r: null, why: 'tennis market "' + mkt + '" is not auto-graded' };
}

// ---------- (1130) bet-time check: does the leg's ESPN game id belong to the feed game? ----------
// -> { ok } | { mismatch, espn: 'Away @ Home' } | { unknown }. Same rule the grader uses to refuse an id
// (both teams must share a word with ESPN's teams, either way round), so a bet the grader would send to
// "Needs you" for a wrong id is refused when it is placed instead. ESPN down / id not listed -> unknown
// (the bet is taken and the grader still checks the id).
const gidMem = {};
async function gidCheck(lg, gid, feed, now) {
  now = now || Date.now();
  if (!LEAGUES[lg] || isTennis(lg) || isFight(lg) || !feed || !feed.home || !feed.away) return { unknown: 'league' };
  const start = Date.parse(feed.commence || '') || now;
  const days = [0, -1, 1].map(k => easternYmd(new Date(start + k * 864e5)).replace(/-/g, ''));
  const ks = Object.keys(gidMem);
  if (ks.length > 60) ks.sort((a, b) => gidMem[a].at - gidMem[b].at).slice(0, ks.length - 40).forEach(k => delete gidMem[k]);
  for (const d of days) {
    const k = lg + ':' + d;
    let hit = gidMem[k];
    if (!hit || now - hit.at > 120000) {
      const r = await loadBoards({ [lg]: [d] }, gateFetch, Date.now() + 3500);
      if (r.games.failedLeagues.size || r.errors.length) return { unknown: 'espn' };
      hit = gidMem[k] = { at: now, games: r.games };
    }
    const g = hit.games.find(x => x.id === String(gid));
    if (!g) continue;
    const loose = (sharesWord(feed.away, g.away) && sharesWord(feed.home, g.home)) || (sharesWord(feed.away, g.home) && sharesWord(feed.home, g.away));
    if (!loose) return { mismatch: true, espn: (g.away.label || '?') + ' @ ' + (g.home.label || '?') };
    return { ok: true };
  }
  return { unknown: 'not listed' };
}

// ---------- player props (ESPN box score) ----------
// market -> [box-score group, stat key(s)]; several keys are added together.
const PROP_STATS = {
  player_pass_yds: [['passing'], ['passingYards']],
  player_pass_tds: [['passing'], ['passingTouchdowns']],
  player_pass_completions: [['passing'], ['completions']],
  player_pass_interceptions: [['passing'], ['interceptions']],
  player_rush_yds: [['rushing'], ['rushingYards']],
  player_receptions: [['receiving'], ['receptions']],
  player_anytime_td: [['rushing', 'receiving', 'kickReturns', 'puntReturns', 'defensive'], ['rushingTouchdowns', 'receivingTouchdowns', 'kickReturnTouchdowns', 'puntReturnTouchdowns', 'defensiveTouchdowns']],
  player_points: [[''], ['points']],
  player_rebounds: [[''], ['rebounds']],
  player_assists: [['', 'forwards', 'defenses', 'skaters'], ['assists']],
  player_goals: [['forwards', 'defenses', 'skaters'], ['goals']],
  player_shots_on_goal: [['forwards', 'defenses', 'skaters'], ['shotsTotal']],
  batter_hits: [['batting'], ['hits']],
  batter_home_runs: [['batting'], ['homeRuns']],
  pitcher_strikeouts: [['pitching'], ['strikeouts']],
  // (1130) more props. Combos add the stats together; ESPN keys as in its box score.
  player_reception_yds: [['receiving'], ['receivingYards']],
  player_rush_attempts: [['rushing'], ['rushingAttempts']],
  player_pass_attempts: [['passing'], ['passingAttempts']],                 // "completions/passingAttempts" cell
  player_rush_reception_yds: [['rushing', 'receiving'], ['rushingYards', 'receivingYards']],
  player_pass_rush_yds: [['passing', 'rushing'], ['passingYards', 'rushingYards']],
  player_threes: [[''], ['threePointFieldGoalsMade']],                      // "made-attempted" cell
  player_points_rebounds_assists: [[''], ['points', 'rebounds', 'assists']],
  player_points_rebounds: [[''], ['points', 'rebounds']],
  player_points_assists: [[''], ['points', 'assists']],
  player_rebounds_assists: [[''], ['rebounds', 'assists']],
  player_steals: [[''], ['steals']],
  player_blocks: [[''], ['blocks']],
  player_turnovers: [[''], ['turnovers']],
  player_total_saves: [['goalies'], ['saves']],
  player_blocked_shots: [['forwards', 'defenses', 'skaters'], ['blockedShots']],
  batter_rbis: [['batting'], ['RBIs']],
  batter_runs_scored: [['batting'], ['runs']],
  batter_walks: [['batting'], ['walks']],
  pitcher_outs: [['pitching'], ['@outs']],                                  // from innings pitched, "6.2" = 20 outs
  pitcher_earned_runs: [['pitching'], ['earnedRuns']],
  pitcher_hits_allowed: [['pitching'], ['hits']],
  // (1142) more props (ESPN box-score keys)
  player_reception_tds: [['receiving'], ['receivingTouchdowns']],
  player_rush_reception_tds: [['rushing', 'receiving'], ['rushingTouchdowns', 'receivingTouchdowns']],
  player_rush_longest: [['rushing'], ['longRushing']],
  player_reception_longest: [['receiving'], ['longReception']],
  player_sacks: [['defensive'], ['sacks']],
  player_solo_tackles: [['defensive'], ['soloTackles']],
  player_tackles_assists: [['defensive'], ['totalTackles']],
  player_field_goals: [['kicking'], ['fieldGoalsMade']],
  player_kicking_points: [['kicking'], ['totalKickingPoints']],
  player_blocks_steals: [[''], ['blocks', 'steals']],
  batter_hits_runs_rbis: [['batting'], ['hits', 'runs', 'RBIs']],
  batter_strikeouts: [['batting'], ['strikeouts']],
  pitcher_walks: [['pitching'], ['walks']],
  player_goal_scorer_anytime: [['forwards', 'defenses', 'skaters'], ['goals']]
};
// (1130) a pitcher / goalie prop where the player never pitched / played goal is void (the book rule),
// whatever else ESPN lists him for
const ROLE_GROUP = { pitcher_walks: 'pitching', pitcher_strikeouts: 'pitching', pitcher_outs: 'pitching', pitcher_earned_runs: 'pitching', pitcher_hits_allowed: 'pitching', player_total_saves: 'goalies' };
// innings pitched -> outs ("6.2" = 6 innings + 2 outs = 20). Anything else is not read.
function outsValue(keys, stats) {
  const i = keys.indexOf('fullInnings.partInnings');
  if (i < 0) return undefined;
  const m = /^(\d+)(?:\.([012]))?$/.exec(String(stats[i] == null ? '' : stats[i]).trim());
  return m ? Number(m[1]) * 3 + Number(m[2] || 0) : null;
}
// Sports where a player missing from ESPN's box score means he did not play (only players who
// appeared are listed). NFL/college football list a player only when he has a stat, so missing
// there is NOT proof he sat: that goes to the admin.
const ABSENT_MEANS_DNP = { nhl: 1, mlb: 1 };
// (1120) the same person only when the full name is identical after dropping accents, dots and
// Jr / Sr / II / III ("D.J. Moore" = "DJ Moore"). Never last name + first initial.
function personToks(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[.’'`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').split(' ').filter(w => w && !/^(jr|sr|ii|iii|iv|v)$/.test(w));
}
function samePerson(a, b) {
  const A = personToks(a), Bt = personToks(b);
  return A.length >= 2 && Bt.length >= 2 && A.join(' ') === Bt.join(' ');
}
function sameLastName(a, b) {
  const A = personToks(a), Bt = personToks(b);
  return A.length >= 1 && Bt.length >= 1 && A[A.length - 1] === Bt[Bt.length - 1];
}
function cellValue(keys, stats, key) {
  for (let i = 0; i < keys.length; i++) {
    const parts = String(keys[i]).split(/[\/-]/);
    const k = parts.indexOf(key);
    if (k < 0) continue;
    const cell = String(stats[i] == null ? '' : stats[i]).split(/[\/-]/);
    const v = parts.length > 1 ? cell[k] : stats[i];
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return undefined;   // key not in this group
}
// -> { stat } | { dnp: true } | { missing: 'why' }
// (1130) hockey box scores have no "points" column: NHL points = goals + assists (it used to read as 0)
const PROP_LEAGUE = { nhl: { player_points: [['forwards', 'defenses', 'skaters'], ['goals', 'assists']] } };
function propStat(summary, player, market, league) {
  const spec = (PROP_LEAGUE[league] && PROP_LEAGUE[league][market]) || PROP_STATS[market];
  if (!spec) return { missing: 'prop market "' + market + '" is not auto-graded' };
  const box = (summary && summary.boxscore && summary.boxscore.players) || [];
  if (!box.length) return { missing: 'ESPN has no box score for this game yet' };
  const rows = []; const lookalikes = new Set();
  box.forEach(team => (team.statistics || []).forEach(grp => (grp.athletes || []).forEach(a => {
    const who = a.athlete && (a.athlete.displayName || a.athlete.fullName);
    const pid = String((a.athlete && a.athlete.id) || who) + '|' + String((team.team && team.team.id) || '');
    if (samePerson(who, player)) rows.push({ who, pid, grp: String(grp.name || grp.type || ''), keys: grp.keys || [], a });
    else if (sameLastName(who, player)) lookalikes.add(who);
  })));
  // (1120) two different athletes with this name (e.g. one on each team) -> the admin decides
  const people = Array.from(new Set(rows.map(r => r.pid)));
  if (people.length > 1) return { missing: 'more than one player matches "' + player + '" (' + Array.from(new Set(rows.map(r => r.who))).join(', ') + ')' };
  if (!rows.length) {
    // "not listed = did not play" only when nobody with that last name is listed (a spelling difference is not a DNP)
    if (lookalikes.size) return { missing: player + ' is not in the ESPN box score by exact name (listed: ' + Array.from(lookalikes).join(', ') + ')' };
    if (ABSENT_MEANS_DNP[league]) return { dnp: true };
    return { missing: player + ' is not in the ESPN box score (did he play?)' };
  }
  if (rows.every(r => r.a.didNotPlay === true)) return { dnp: true };
  if (ROLE_GROUP[market] && !rows.some(r => r.grp === ROLE_GROUP[market])) return { dnp: true };   // (1130) never pitched / never in goal
  let total = null, bad = false;
  spec[1].forEach(key => rows.forEach(r => {
    if (spec[0].indexOf(r.grp) < 0 && !(spec[0][0] === '' && r.grp === '')) return;
    const v = key === '@outs' ? outsValue(r.keys, r.a.stats || []) : cellValue(r.keys, r.a.stats || [], key);
    if (v === undefined) return;
    if (v === null) { bad = true; return; }
    total = (total || 0) + v;
  }));
  // (1130) a cell ESPN filled with something that is not a number (e.g. "--") is not read as 0
  if (bad) return { missing: 'ESPN box score has an unreadable ' + market.replace(/^player_|^batter_|^pitcher_/, '').replace(/_/g, ' ') + ' value for ' + player };
  if (total === null) {
    // listed but no number in the needed group: hockey/baseball/basketball -> he played and did not record it
    if (market === 'pitcher_strikeouts' && !rows.some(r => r.grp === 'pitching')) return { dnp: true };   // never pitched
    if (/^(nba|wnba|ncaab|ncaaw|nhl|mlb)$/.test(league)) return { stat: 0 };
    if (market === 'player_anytime_td') return { stat: 0 };   // in the box score, no touchdown
    return { missing: 'no ' + market.replace(/^player_|^batter_|^pitcher_/, '').replace(/_/g, ' ') + ' stat for ' + player + ' in the box score' };
  }
  return { stat: total };
}
function gradeProp(s, g, lg) {
  if (!g.summary) return { r: null, why: 'loading ESPN box score', need: 'summary' };
  if (g.summary.failed) return { r: null, why: 'ESPN box score could not be loaded (will retry)' };
  const market = String(s.propMarket || '').replace(/_alternate$/, '');   // (1142) alternate props grade on the same stat
  const ps = propStat(g.summary, s.propPlayer || '', market, g.league);
  if (ps.missing) return { r: null, why: 'prop: ' + ps.missing };
  if (ps.dnp) return { r: 'push', why: 'prop void: ' + s.propPlayer + ' did not play' };
  const side = String(s.side || '').toLowerCase();
  const line = s.currentTotal != null && s.currentTotal !== '' ? Number(s.currentTotal) : (s.baseTotal != null ? Number(s.baseTotal) : null);
  if (side === 'yes' || (market === 'player_anytime_td' && !Number.isFinite(line))) return { r: ps.stat >= 1 ? 'won' : 'lost', why: 'prop ' + s.propPlayer + ' ' + ps.stat };
  if (!Number.isFinite(line)) return { r: null, why: 'prop line missing on ticket' };
  if (side !== 'o' && side !== 'u') return { r: null, why: 'prop pick has no over/under' };
  if (Math.abs(ps.stat - line) < 1e-9) return { r: 'push', why: 'prop ' + s.propPlayer + ' ' + ps.stat + ' on the line' };
  return { r: (side === 'o' ? ps.stat > line : ps.stat < line) ? 'won' : 'lost', why: 'prop ' + s.propPlayer + ' ' + ps.stat + ' line ' + line };
}

// ---------- futures (champion) ----------
// nfl / ncaaf: keyed by season (as before). (1130) the others are keyed by the year the title is decided.
const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/';
const FUTURES = {
  nfl: { name: 'Super Bowl', url: y => ESPN + 'football/nfl/scoreboard?seasontype=3&week=5&dates=' + y, month: 2, day: 20 },
  ncaaf: { name: 'national title game', url: y => ESPN + 'football/college-football/scoreboard?seasontype=3&week=1&groups=80&limit=400&dates=' + y, month: 1, day: 31 },
  // series: champion = the team ESPN shows with 4 wins in a COMPLETED series whose games are titled like this
  nba: { name: 'NBA Finals', kind: 'series', title: /^NBA Finals\b/i, urls: y => [ESPN + 'basketball/nba/scoreboard?dates=' + y + '06'], from: [6, 1], due: [6, 30] },
  nhl: { name: 'Stanley Cup Final', kind: 'series', title: /^Stanley Cup Final\b/i, urls: y => [ESPN + 'hockey/nhl/scoreboard?dates=' + y + '05', ESPN + 'hockey/nhl/scoreboard?dates=' + y + '06'], from: [6, 1], due: [6, 30] },
  mlb: { name: 'World Series', kind: 'series', title: /^World Series\b/i, urls: y => [ESPN + 'baseball/mlb/scoreboard?dates=' + y + '10', ESPN + 'baseball/mlb/scoreboard?dates=' + y + '11'], from: [10, 20], due: [11, 10] },
  // one title game
  ncaab: { name: "men's college basketball title game", kind: 'game', title: /Men's Basketball Championship\s*-\s*National Championship/i, urls: y => [ESPN + 'basketball/mens-college-basketball/scoreboard?dates=' + y + '04&groups=100&limit=300'], from: [4, 1], due: [4, 15] },
  // golf majors: the tournament by its ESPN name, final; the player ESPN lists as the winner
  golf_masters_tournament_winner: { name: 'Masters', kind: 'golf', title: /^Masters Tournament$/i, urls: y => [ESPN + 'golf/pga/scoreboard?dates=' + y + '04'], from: [4, 6], due: [4, 20] },
  golf_pga_championship_winner: { name: 'PGA Championship', kind: 'golf', title: /^PGA Championship$/i, urls: y => [ESPN + 'golf/pga/scoreboard?dates=' + y + '05'], from: [5, 14], due: [5, 31] },
  golf_us_open_winner: { name: 'U.S. Open', kind: 'golf', title: /^U\.?\s?S\.? Open$/i, urls: y => [ESPN + 'golf/pga/scoreboard?dates=' + y + '06'], from: [6, 14], due: [6, 30] },
  golf_the_open_championship_winner: { name: 'The Open', kind: 'golf', title: /^The Open( Championship)?$/i, urls: y => [ESPN + 'golf/pga/scoreboard?dates=' + y + '07'], from: [7, 14], due: [7, 31] }
};
// season a futures ticket belongs to: placed March-December -> that year; January-February -> the year before
function futSeason(bet) { const t = Date.parse(bet.time || '') || 0; const d = new Date(t); return d.getUTCMonth() >= 2 ? d.getUTCFullYear() : d.getUTCFullYear() - 1; }
// (1130) year the title is decided: the ticket's own year, or the next one if it was placed after that year's deadline
function futYear(bet, sp) {
  const f = FUTURES[sp]; const t = Date.parse(bet.time || '') || 0; const y = new Date(t).getUTCFullYear();
  return t > Date.UTC(y, f.due[0] - 1, f.due[1], 23, 59) ? y + 1 : y;
}
function futSport(s) {
  const sp = String(s.sport || '').toLowerCase() || String(s.gid || '').replace(/^futures-/, '');
  if (sp === 'golf') { const k = String(s.futKey || ''); return FUTURES[k] && FUTURES[k].kind === 'golf' ? k : ''; }
  return FUTURES[sp] && FUTURES[sp].kind !== 'golf' ? sp : '';
}
function futKey(bet, s) { const sp = futSport(s); if (!sp) return ''; return sp + ':' + (FUTURES[sp].kind ? futYear(bet, sp) : futSeason(bet)); }
function futPick(s) { return String(s.matchup || s.label || '').split(/\s+to win\s+/i)[0].trim(); }
// when the title should be decided: after this, an ungraded futures ticket is "late"
function futDue(bet, s) {
  const sp = futSport(s); if (!sp) return null; const f = FUTURES[sp];
  if (f.kind) return Date.UTC(futYear(bet, sp), f.due[0] - 1, f.due[1], 23, 59);
  const y = futSeason(bet) + 1; return Date.UTC(y, f.month - 1, f.day);
}
function evStatus(e) { const c = (e.competitions || [])[0] || {}; return (c.status && c.status.type) || (e.status && e.status.type) || {}; }
function notesOf(e) { const c = (e.competitions || [])[0] || {}; return ((c.notes || []).map(n => n && n.headline).filter(Boolean).join(' | ')); }
function golfScore(v) { const t = String(v == null ? '' : v).trim(); if (/^e(ven)?$/i.test(t)) return 0; const n = Number(t); return Number.isFinite(n) ? n : null; }
// -> { date, team } (team: teamInfo-like; golf: { person: true, names: [winner], field: [all players] }) or null when not strictly confirmed
function parseChampion(data, sp) {
  const f = FUTURES[sp] || {};
  let evs = (data && data.events) || [];
  if (f.kind === 'series') {
    const champs = {};
    evs.filter(e => f.title.test(notesOf(e))).forEach(e => {
      const c = (e.competitions || [])[0] || {};
      const se = c.series || {};
      if (se.completed !== true || evStatus(e).completed !== true) return;
      const w = (se.competitors || []).filter(x => Number(x.wins) >= 4);
      if (w.length !== 1) return;
      const comp = (c.competitors || []).find(x => String((x.team && x.team.id) || x.id) === String(w[0].id));
      if (!comp) return;
      const t = teamInfo(comp);
      champs[t.label] = { date: c.date || e.date, team: t };
    });
    const ks = Object.keys(champs);
    return ks.length === 1 ? champs[ks[0]] : null;
  }
  if (f.kind === 'game') evs = evs.filter(e => f.title.test(notesOf(e)));
  if (f.kind === 'golf') {
    evs = evs.filter(e => f.title.test(String(e.name || '').trim()));
    if (evs.length !== 1) return null;
    const c = (evs[0].competitions || [])[0] || {};
    const st = evStatus(evs[0]);
    if (st.completed !== true || !/FINAL/.test(String(st.name || ''))) return null;
    const cs = (c.competitors || []).filter(x => x.athlete);
    const nm = x => x.athlete.fullName || x.athlete.displayName || '';
    let win = cs.filter(x => x.winner === true);
    if (!win.length) {
      // no winner flag: the player in 1st place alone, with a better score than 2nd
      const first = cs.filter(x => Number(x.order) === 1);
      const second = cs.filter(x => Number(x.order) === 2);
      const a = first.length === 1 ? golfScore(first[0].score) : null, b = second.length ? golfScore(second[0].score) : null;
      if (first.length === 1 && a != null && b != null && a < b) win = first;
    }
    if (win.length !== 1) return null;
    const who = nm(win[0]);
    return { date: c.date || evs[0].date, team: { person: true, names: [who], label: who }, field: cs.map(nm).filter(Boolean) };
  }
  if (sp === 'ncaaf') evs = evs.filter(e => /national championship/i.test(JSON.stringify(((e.competitions || [])[0] || {}).notes || [])));
  if (evs.length !== 1) return null;
  const c = (evs[0].competitions || [])[0] || {};
  const st = (c.status && c.status.type) || {};
  if (st.completed !== true || badStatus({ statusName: String(st.name || '') })) return null;
  const w = (c.competitors || []).find(x => x.winner === true);
  if (!w) return null;
  return { date: c.date || evs[0].date, team: teamInfo(w) };
}
function gradeFutures(bet, s, champs, now) {
  const sp = futSport(s);
  if (!sp) return { r: null, why: 'futures market not auto-graded (' + (String(s.sport || '') === 'golf' ? 'golf pick has no tournament' : 'unknown futures market') + ')' };
  const k = futKey(bet, s);
  const ch = champs && champs[k];
  const yr = k.split(':')[1];
  if (!ch) return { r: null, why: FUTURES[sp].name + ' ' + (FUTURES[sp].kind ? yr : Number(yr) + 1) + ' not decided yet (or ESPN does not show the champion clearly)' };
  if (ch.failed) return { r: null, why: 'ESPN champion could not be loaded (will retry)' };
  const pick = futPick(s);
  if (!pick) return { r: null, why: 'futures ticket has no team name' };
  if (ch.team.person) {
    // golf: the full name must be identical; a player not in the field (withdrew / did not start) goes to the admin
    if (samePerson(pick, ch.team.label)) return { r: 'won', why: 'winner ' + ch.team.label };
    if (sameLastName(pick, ch.team.label)) return { r: null, why: 'golf pick "' + pick + '" vs winner ' + ch.team.label + ': names too close to call' };
    if (!(ch.field || []).some(n => samePerson(n, pick))) return { r: null, why: 'golf pick "' + pick + '" is not in the ESPN field by exact name (withdrew? spelling?): grade from the admin screen' };
    return { r: 'lost', why: 'winner ' + ch.team.label };
  }
  if (teamMatch(pick, ch.team)) return { r: 'won', why: 'champion ' + ch.team.label };
  // (1120) a Lost needs names that share nothing; anything close ("Texas" vs "Texas Tech") goes to the admin
  if (lastMatch(pick, ch.team) || sharesWord(pick, ch.team)) return { r: null, why: 'futures pick "' + pick + '" vs champion ' + ch.team.label + ': names too close to call' };
  return { r: 'lost', why: 'champion ' + ch.team.label };
}

// regulation (two halves) or first-half score for soccer, from the ESPN game summary
// (1142) which ESPN line scores make up each newer period. toEnd: through overtime (2nd half).
const PERIOD_SLICE = { h2: 1, q2: 1, q3: 1, q4: 1, p2: 1, p3: 1, i1: 1, f3: 1, f7: 1 };
function periodSliceFor(per, lg) {
  const path = LEAGUES[lg] || '';
  const quarters = /football|nba|wnba|womens-college-basketball/.test(path);
  if (per === 'h2') {
    if (/basketball|football/.test(path)) return { from: quarters ? 2 : 1, toEnd: true };
    return { why: '"2nd half" bet in this sport: grade from the admin screen' };
  }
  if (/^q[234]$/.test(per)) {
    if (!quarters || /college-basketball/.test(path) && !/womens/.test(path)) return { why: 'quarter bet outside a quarters sport: grade from the admin screen' };
    const n = Number(per[1]); return per === 'q4' ? { from: 3, toEnd: true } : { from: n - 1, to: n };   // 4th quarter includes overtime (US book rule)
  }
  if (per === 'p2' || per === 'p3') {
    if (!/hockey/.test(path)) return { why: 'period bet outside hockey: grade from the admin screen' };
    const n = Number(per[1]); return { from: n - 1, to: n };
  }
  if (per === 'i1' || per === 'f3' || per === 'f7') {
    if (!/baseball/.test(path)) return { why: 'innings bet outside baseball: grade from the admin screen' };
    return { from: 0, to: per === 'i1' ? 1 : Number(per[1]) };
  }
  return { why: 'period "' + per + '": grade from the admin screen' };
}
function soccerScore(g, tHome, halves) {
  const comp = g.summary && g.summary.header && (g.summary.header.competitions || [])[0];
  const cs = (comp && comp.competitors) || [];
  const pick = t => cs.find(c => c.team && teamMatch(t.label, { names: [c.team.displayName, c.team.shortDisplayName, c.team.name, c.team.location].filter(Boolean) }));
  const H = pick(tHome);
  const A = cs.find(c => c !== H);
  if (!H || !A) return null;
  const sum = c => { const l = (c.linescores || []).map(x => Number(x.displayValue != null ? x.displayValue : x.value)); return l.length >= halves && l.slice(0, halves).every(Number.isFinite) ? l.slice(0, halves).reduce((a, b) => a + b, 0) : null; };
  const hs = sum(H), as = sum(A);
  return hs == null || as == null ? null : { hs, as };
}

// (1166) says in the reason when the ESPN game was found by the careful name fallback (so the admin can see it)
function gradeLeg(bet, s, games, now) {
  const before = games && games.fuzzy ? games.fuzzy.length : 0;
  const x = gradeLegCore(bet, s, games, now);
  if (games && games.fuzzy && games.fuzzy.length > before) {
    const m = games.fuzzy[before];
    games.fuzzy.length = before;
    return Object.assign({}, x, { why: x.why + ' [name match: ' + m.how + ': "' + m.ticket + '" = ESPN "' + m.espn + '"]', fuzzy: m });
  }
  return x;
}
function gradeLegCore(bet, s, games, now) {
  const mkt = String(s.mkt || 'ml').toLowerCase();
  const lg = leagueOf(s);
  if (s.result) return { r: s.result, why: 'already graded' };
  const per0 = periodOf(s);
  if (per0 === 'futures' || /^futures-/.test(String(s.gid || ''))) return gradeFutures(bet, s, games.champions, now);
  const isProp = mkt === 'prop' || !!s.propPlayer;
  if (NOT_AUTO[lg]) return { r: null, why: NOT_AUTO[lg] + ': grade from the admin screen' };
  if (lg && !LEAGUES[lg] && !GROUPS[lg]) return { r: null, why: 'league "' + lg + '" is not auto-graded: grade from the admin screen' };
  if (!isProp && ['ml', 'sp', 'tot', 'tt', 'h1tot', 'h1tt', 'btts', 'dc', 'dnb'].indexOf(mkt) < 0) return { r: null, why: 'market "' + mkt + '" is not auto-graded' };
  // 1st-half game total / team total markets are 1st-half bets whatever the label says
  const per = (mkt === 'h1tot' || mkt === 'h1tt') ? 'h1' : per0;
  const teams = teamsOf(s);
  if (!teams && !(s.gid && /^\d+$/.test(String(s.gid)))) return { r: null, why: 'ticket has no team names' };
  const hit = findGame(bet, s, lg, teams, games);
  if (hit && hit.mismatch) return { r: null, why: 'game id ' + s.gid + ' is ' + hit.g.away.names[0] + ' @ ' + hit.g.home.names[0] + ' on ESPN, not this ticket\'s teams: grade from the admin screen' };
  if (!hit) {
    const a = anchorOf(bet, s);
    const start = (a.when && a.when.t) || null;
    if (start && now < start) return { r: null, why: 'game has not started' };
    const failed = games.failedLeagues && (lg ? (GROUPS[lg] || [lg]).some(x => games.failedLeagues.has(x)) : games.failedLeagues.size);
    if (failed) return { r: null, why: 'ESPN scores could not be loaded this run (will retry)' };
    return { r: null, why: 'no ESPN game found for "' + (teams ? teams.away + ' @ ' + teams.home : s.gid) + '"' + (lg ? ' (' + lg + ')' : '') };
  }
  const g = hit.g;
  if (badStatus(g)) return { r: null, why: 'game ' + g.statusName.replace('STATUS_', '').toLowerCase() + ': grade or cancel from the admin screen' };
  if (!g.completed) return { r: null, why: g.state === 'in' ? 'game in progress' : 'game not final yet' };
  // the ticket's home/away, mapped onto ESPN's (neutral sites can be listed the other way round)
  const tHome = hit.flip ? g.away : g.home, tAway = hit.flip ? g.home : g.away;
  const side = String(s.side || '').toLowerCase();
  if (isProp) return gradeProp(s, g, lg);
  if (isTennis(g.league)) {
    // Book rule: a match that is not completed (retirement, walkover) voids the match-winner bet.
    // (1141) total games, (1142) games spread, 1st / 2nd set and set betting
    if (mkt !== 'ml' || per) {
      if (per && !TENNIS_SET_N[per] && per !== 'sets') return { r: null, why: 'tennis "' + per + '" bet: grade from the admin screen' };
      return gradeTennisMarket(s, g, tHome, tAway, mkt, per, side);
    }
    if (mkt !== 'ml') return { r: null, why: 'tennis market "' + mkt + '" is not auto-graded' };
    const pick = side === 'h' ? tHome : side === 'a' ? tAway : null;
    if (!pick) return { r: null, why: 'tennis pick has no side' };
    if (/RETIRED|WALKOVER|DEFAULT/i.test(g.statusName)) {
      // OWNER RULE (1139): retirement / walkover: the player who advanced WINS, the one who retired / withdrew LOSES.
      // Who advanced comes from ESPN's winner flag; with no winner flag the ticket waits for the admin (never guessed).
      const how = g.statusName.replace('STATUS_', '').toLowerCase();
      if (!tHome.winner && !tAway.winner) return { r: null, why: 'tennis ' + how + ' but ESPN shows no winner: grade from the admin screen' };
      return { r: pick.winner ? 'won' : 'lost', why: 'tennis ' + how + ': ' + (pick.winner ? 'pick advanced' : 'pick retired / withdrew') + ' (house rule 1139)' };
    }
    if (!/STATUS_FINAL$/.test(g.statusName)) return { r: null, why: 'tennis status ' + g.statusName + ': grade from the admin screen' };
    if (!tHome.winner && !tAway.winner) return { r: null, why: 'tennis match final but ESPN shows no winner' };
    return { r: pick.winner ? 'won' : 'lost', why: 'match result' };
  }
  if (isFight(g.league)) {
    if (mkt !== 'ml') return { r: null, why: 'fight market "' + mkt + '" is not auto-graded' };
    const pick = side === 'h' ? tHome : side === 'a' ? tAway : null;
    if (!pick) return { r: null, why: 'fight pick has no side' };
    if (tHome.winner || tAway.winner) return { r: pick.winner ? 'won' : 'lost', why: 'fight result' };
    // no winner: only a draw or no contest that ESPN states in the fight's own status is voided
    if (!g.fightStatus) return { r: null, why: 'checking ESPN fight result (draw / no contest?)', need: 'fight' };
    const res = String(g.fightStatus.name || g.fightStatus.displayName || '');
    if (/draw/i.test(res)) return { r: 'lost', why: 'fight draw: house rule (1139), a moneyline loses on a tie' };
    if (/no.?contest|^nc$/i.test(res)) return { r: 'push', why: 'fight void: ' + res };
    return { r: null, why: 'fight has no winner' + (res ? ' (ESPN result "' + res + '")' : '') + ': grade from the admin screen' };
  }
  let hs = tHome.score, as = tAway.score;
  const soccer = isSoccer(g.league);
  const extra = soccer && /AET|PEN|EXTRA|SHOOTOUT/i.test(g.statusName);
  if (soccer && (extra || per)) {
    // Book rule: soccer bets are settled on 90 minutes plus stoppage time (no extra time, no penalties).
    if (per && per !== 'h1' && per !== 'h2') return { r: null, why: 'soccer ' + per + ' bet: grade from the admin screen' };
    if (!g.summary) return { r: null, why: 'loading ESPN regulation score', need: 'summary' };
    const sc = soccerScore(g, tHome, per === 'h1' ? 1 : 2);
    if (!sc) return { r: null, why: 'ESPN has no ' + (per === 'h1' ? '1st-half' : 'regulation') + ' score for this soccer game' };
    hs = sc.hs; as = sc.as;
    if (per === 'h2') {   // (1142) 2nd half = 90 minutes minus the 1st half
      const h1 = soccerScore(g, tHome, 1);
      if (!h1) return { r: null, why: 'ESPN has no 1st-half score for this soccer game' };
      hs -= h1.hs; as -= h1.as;
    }
  } else if (per && PERIOD_SLICE[per]) {
    // (1142) 2nd half, quarters 2-4, hockey periods 2-3, baseball 1st inning / first 3 / first 7
    const sl = periodSliceFor(per, g.league);
    if (sl.why) return { r: null, why: sl.why };
    const lh = tHome.lines || [], la = tAway.lines || [];
    if (sl.toEnd ? (lh.length <= sl.from || la.length <= sl.from) : (lh.length < sl.to || la.length < sl.to)) return { r: null, why: 'no period scores yet for ' + per };
    const pick = l => (sl.toEnd ? l.slice(sl.from) : l.slice(sl.from, sl.to));
    if (pick(lh).concat(pick(la)).some(n => !Number.isFinite(n))) return { r: null, why: 'ESPN period scores missing for ' + per };
    hs = pick(lh).reduce((x, y) => x + y, 0);
    as = pick(la).reduce((x, y) => x + y, 0);
  } else if (per) {
    // (1128) women's college basketball plays quarters; men's college plays halves (no 1st quarter)
    if (per === 'h1' && g.league === 'ncaaw') return { r: null, why: "women's college basketball 1st half: grade from the admin screen" };
    if (per === 'q1' && /college-basketball/.test(LEAGUES[g.league])) return { r: null, why: 'college basketball "1st quarter" bet: grade from the admin screen' };
    const n = per === 'f5' ? 5 : per === 'h1' ? (/college-basketball/.test(LEAGUES[g.league]) ? 1 : 2) : 1;
    if (per === 'h1' && /hockey|baseball/.test(LEAGUES[g.league])) return { r: null, why: '"1st half" bet in hockey/baseball is ambiguous: grade from the admin screen' };
    if (per === 'f5' && !/baseball/.test(LEAGUES[g.league])) return { r: null, why: 'first-5 bet outside baseball: grade from the admin screen' };
    if (per === 'p1' && !/hockey/.test(LEAGUES[g.league])) return { r: null, why: '1st-period bet outside hockey: grade from the admin screen' };
    if (tHome.lines.length < n || tAway.lines.length < n) return { r: null, why: 'no period scores yet for ' + per };
    hs = tHome.lines.slice(0, n).reduce((x, y) => x + y, 0);
    as = tAway.lines.slice(0, n).reduce((x, y) => x + y, 0);
  }
  if (!Number.isFinite(hs) || !Number.isFinite(as)) return { r: null, why: 'ESPN has no score' };
  // (1142) soccer both teams to score / double chance / draw no bet (90 minutes, full match only)
  if (mkt === 'btts' || mkt === 'dc' || mkt === 'dnb') {
    if (!soccer || per) return { r: null, why: mkt + ' outside full-match soccer: grade from the admin screen' };
    if (mkt === 'btts') {
      if (side !== 'y' && side !== 'n') return { r: null, why: 'BTTS pick has no yes / no' };
      const both = hs > 0 && as > 0;
      return { r: (side === 'y') === both ? 'won' : 'lost', why: 'both teams to score: ' + as + '-' + hs };
    }
    if (mkt === 'dc') {
      const res = hs > as ? 'h' : as > hs ? 'a' : 'd';
      if (['hd', 'ad', 'ha'].indexOf(side) < 0) return { r: null, why: 'double chance pick has no side' };
      return { r: side.indexOf(res) >= 0 ? 'won' : 'lost', why: 'double chance ' + as + '-' + hs };
    }
    if (side !== 'h' && side !== 'a') return { r: null, why: 'draw no bet pick has no side' };
    if (hs === as) return { r: 'push', why: 'draw no bet: draw ' + as + '-' + hs + ', stake back' };
    return { r: (side === 'h' ? hs > as : as > hs) ? 'won' : 'lost', why: 'draw no bet ' + as + '-' + hs };
  }
  if (mkt === 'ml') {
    if (side === 'd' || /\bdraw\b/i.test(String(s.label || '').split('·').pop())) return { r: hs === as ? 'won' : 'lost', why: 'draw pick' };
    if (side !== 'h' && side !== 'a') return { r: null, why: 'moneyline pick has no side' };
    if (hs === as) {
      if (soccer) return { r: 'lost', why: 'soccer draw' + (extra ? ' after 90 minutes' : '') + ' (house rule: team moneyline loses on a draw)' };
      // OWNER RULE (Oct 21): an NFL or NHL game that ends tied makes a moneyline on EITHER team a loss.
      // Full-game moneylines only (also when the leg is part of a parlay). Spreads/totals on the number stay a push.
      if (!per && TIE_LOSES_ML[g.league]) return { r: 'lost', why: 'tie: house rule, ' + g.league.toUpperCase() + ' moneyline loses on a tie' };
      // OWNER RULE (1130): a 1st half / 1st quarter / 1st period / first-5 moneyline on a tied period is a LOSS (any sport)
      if (per) return { r: 'lost', why: 'tied ' + per + ': house rule, a period moneyline loses on a tie' };
      return { r: 'lost', why: 'tie: house rule (1139), a moneyline loses on a tie (any sport)' };
    }
    return { r: (side === 'h' ? hs > as : as > hs) ? 'won' : 'lost', why: 'final ' + as + '-' + hs + (extra ? ' after 90 minutes' : '') };
  }
  if (mkt === 'sp') {
    if (side !== 'h' && side !== 'a') return { r: null, why: 'spread pick has no side' };
    const L = spreadLine(s);
    if (!L || !Number.isFinite(L.line)) return { r: null, why: 'spread line missing on ticket' };
    const adj = (side === 'h' ? hs - as : as - hs) + L.line;   // pick's own line, e.g. -3.5 for a favourite
    return { r: Math.abs(adj) < 1e-9 ? 'push' : adj > 0 ? 'won' : 'lost', why: 'final ' + as + '-' + hs + ' line ' + L.line + ' (' + L.from + ')' };
  }
  const L = totalLine(s);
  const ou = overUnder(s);
  if (!L || !Number.isFinite(L.line)) return { r: null, why: 'total line missing on ticket' };
  if (!ou) return { r: null, why: 'total pick has no over/under' };
  let tot = hs + as;
  if (mkt === 'tt' || mkt === 'h1tt') {
    const t = String(s.team || '').toLowerCase();
    if (t !== 'h' && t !== 'a') return { r: null, why: 'team total has no team' };
    tot = t === 'h' ? hs : as;
  }
  return { r: Math.abs(tot - L.line) < 1e-9 ? 'push' : ((ou === 'o' ? tot > L.line : tot < L.line) ? 'won' : 'lost'), why: (mkt === 'tt' || mkt === 'h1tt' ? 'team ' : '') + 'total ' + tot + ' line ' + L.line };
}
// ---------- (1130) Odds API /scores cross-check ----------
// A full-game moneyline / spread / total / team total is settled only when the Odds API's final for the
// ticket's feed game (oddsApiId) is the same score as ESPN's. Different -> "Needs you". No feed id,
// scores feed down, or the game not in it (older than 3 days) -> ESPN only, and the run log says so.
const XCHECK_MKTS = { ml: 1, sp: 1, tot: 1, tt: 1 };
function xcheckable(s) {
  const mkt = String(s.mkt || 'ml').toLowerCase();
  if (!XCHECK_MKTS[mkt] || mkt === 'prop' || s.propPlayer) return false;
  if (periodOf(s) || /^futures-/.test(String(s.gid || ''))) return false;
  const lg = leagueOf(s);
  return !!LEAGUES[lg] && !isTennis(lg) && !isFight(lg);
}
function crossCheck(bet, s, games, x) {
  const sc = games.scores;
  if (!sc || !x || !x.r || !xcheckable(s)) return x;
  const lg = leagueOf(s);
  const note = why => { (sc.log = sc.log || []).push(why); return Object.assign({}, x, { why: x.why + ' (' + why + ')' }); };
  const hit = findGame(bet, s, lg, teamsOf(s), games);
  if (!hit || hit.mismatch) return x;
  const g = hit.g;
  if (isSoccer(g.league) && /AET|PEN|EXTRA|SHOOTOUT/i.test(g.statusName)) return note('ESPN only: soccer after extra time');
  const id = String(s.oddsApiId || '');
  if (!id) return note('ESPN only: no feed id on ticket');
  const feed = sc[lg];
  if (!feed || feed.error) return note('ESPN only: Odds API scores unavailable');
  const e = (feed.games || []).find(z => String(z.id) === id);
  if (!e) return note('ESPN only: game not in Odds API scores');
  const tHome = hit.flip ? g.away : g.home, tAway = hit.flip ? g.home : g.away;
  if (!e.completed) { sc.waiting = (sc.waiting || 0) + 1; return { r: null, why: 'ESPN final ' + tAway.score + '-' + tHome.score + ', waiting for the Odds API final to confirm' }; }
  const t = teamsOf(s) || {};
  // the ticket's team by the feed's exact name (the ticket carries the feed's names since 1129), else the same
  // name after normalising case / punctuation; anything looser is not trusted (goes to the admin)
  const val = name => {
    const list = e.scores || [];
    let z = list.filter(q => String(q.name) === String(name));
    if (z.length !== 1) z = list.filter(q => norm(q.name).trim() && norm(q.name).trim() === norm(name).trim());
    const n = z.length === 1 ? Number(z[0].score) : NaN; return Number.isFinite(n) ? n : null;
  };
  const oh = val(t.home), oa = val(t.away);
  if (oh == null || oa == null) { sc.disagree = (sc.disagree || 0) + 1; return { r: null, why: 'Odds API scores do not list this ticket\'s teams by name (' + e.away + ' @ ' + e.home + '): grade from the admin screen' }; }
  if (oh !== tHome.score || oa !== tAway.score) {
    sc.disagree = (sc.disagree || 0) + 1;
    return { r: null, why: 'scores disagree: ESPN final ' + tAway.score + '-' + tHome.score + ', Odds API ' + oa + '-' + oh + ': grade from the admin screen' };
  }
  sc.agree = (sc.agree || 0) + 1;
  return Object.assign({}, x, { why: x.why + ' (Odds API score matches)' });
}
// sports whose open full-game legs ESPN would settle this run (only those cost a /scores call)
function scoresNeeded(st, games, now) {
  const out = new Set();
  Object.keys(st.bets || {}).forEach(id => (st.bets[id] || []).forEach(bet => {
    if (!bet || bet.status !== 'open' || !Array.isArray(bet.selections)) return;
    bet.selections.forEach(s => {
      if (s.result || !xcheckable(s) || !s.oddsApiId) return;
      const x = gradeLeg(bet, s, games, now);
      if (x && x.r) out.add(leagueOf(s));
    });
  }));
  return Array.from(out);
}
async function loadScores(sports, scoresImpl) {
  const sc = { calls: 0, log: [] };
  const fn = scoresImpl || (sp => require('./odds-api').fetchScores(sp));
  for (const sp of sports) {
    try { sc[sp] = await fn(sp); sc.calls++; } catch (e) { sc[sp] = { error: String(e && e.message || e) }; }
    if (!sc[sp] || sc[sp].error) sc.log.push('scores ' + sp + ' unavailable (' + String((sc[sp] && sc[sp].error) || 'no reply').slice(0, 60) + '): ESPN only');
  }
  return sc;
}

function decide(bet, games, now) {
  // ONLY open tickets are ever looked at. Won / lost / push / cancelled tickets, including ones an
  // admin forced or overrode, are returned untouched (null) and never re-graded.
  if (!bet || bet.status !== 'open' || !Array.isArray(bet.selections) || !bet.selections.length) return null;
  const legs = bet.selections.map(s => crossCheck(bet, s, games, gradeLeg(bet, s, games, now || Date.now())));
  const results = legs.map(x => x.r);
  let status = null;
  if (results.indexOf('lost') >= 0) status = 'lost';
  else if (results.every(Boolean)) status = results.indexOf('won') >= 0 ? 'won' : 'push';
  const legChanges = results.some((r, i) => r && r !== bet.selections[i].result);
  return { status, results, legs, changed: !!status || legChanges };
}

// Which (league, ESPN date) pairs the open tickets need.
function needsFor(st, now) {
  const needs = {};
  const add = (lg, t) => { const d = easternYmd(new Date(t)).replace(/-/g, ''); (needs[lg] = needs[lg] || new Set()).add(d); };
  Object.keys(st.bets || {}).forEach(id => (st.bets[id] || []).forEach(bet => {
    if (!bet || bet.status !== 'open') return;
    (bet.selections || []).forEach(s => {
      if (s.result) return;
      if (periodOf(s) === 'futures' || /^futures-/.test(String(s.gid || ''))) return;   // champions are loaded separately
      const a = anchorOf(bet, s);
      let t = a.when && a.when.t;
      if (!t && a.when && a.when.dateOnly) t = Date.parse(a.when.dateOnly + 'T18:00:00Z');
      if (!t) t = a.placed;
      if (!t || t > now + 2 * 3600e3 || t < now - 21 * 864e5) return;   // not started yet, or very old
      let lg = leagueOf(s);
      const lgs = GROUPS[lg] ? GROUPS[lg] : LEAGUES[lg] ? [lg] : (lg ? [] : ['nfl', 'ncaaf', 'nba', 'nhl', 'mlb']);
      lgs.forEach(l => [-1, 0, 1].forEach(k => { const x = t + k * 864e5; if (x <= now + 864e5) add(l, x); }));
    });
  }));
  Object.keys(needs).forEach(k => { needs[k] = Array.from(needs[k]).sort(); });
  return needs;
}

// Futures champions the open futures tickets need (only once the title game is due).
function futuresNeeds(st, now) {
  const out = new Set();
  Object.keys(st.bets || {}).forEach(id => (st.bets[id] || []).forEach(bet => {
    if (!bet || bet.status !== 'open') return;
    (bet.selections || []).forEach(s => {
      if (s.result || !(periodOf(s) === 'futures' || /^futures-/.test(String(s.gid || '')))) return;
      const sp = futSport(s); if (!sp) return;
      const f = FUTURES[sp];
      if (f.kind) {
        // (1130) from the start of the title round until it is graded
        const y = futYear(bet, sp);
        if (now >= Date.UTC(y, f.from[0] - 1, f.from[1])) out.add(sp + ':' + y);
        return;
      }
      const season = futSeason(bet);
      // from January of the next year (title games are in Jan/Feb) until it is graded
      if (now >= Date.UTC(season + 1, 0, 5)) out.add(sp + ':' + season);
    });
  }));
  return Array.from(out);
}
async function loadChampions(keys, fetchImpl, deadline) {
  const champs = {}; const errors = []; let calls = 0;
  for (const k of keys) {
    const [sp, y] = k.split(':');
    if (Date.now() > deadline) { errors.push('futures ' + k + ': out of time'); continue; }
    try {
      const urls = FUTURES[sp].urls ? FUTURES[sp].urls(y) : [FUTURES[sp].url(y)];
      const events = [];
      for (const u of urls) { const d = await fetchJson(u, fetchImpl, Math.max(1000, Math.min(FETCH_TIMEOUT_MS, deadline - Date.now()))); ((d && d.events) || []).forEach(e => events.push(e)); calls++; }
      const c = parseChampion({ events }, sp); if (c) champs[k] = c;
    }
    catch (e) { champs[k] = { failed: true }; errors.push('futures ' + k + ': ' + String(e && e.message || e).slice(0, 80)); }
  }
  return { champs, errors, calls };
}
// Box scores / soccer summaries / fight results that some legs need (second, smaller round of ESPN calls).
async function loadDetails(st, games, now, fetchImpl, deadline) {
  const want = new Map();
  Object.keys(st.bets || {}).forEach(id => (st.bets[id] || []).forEach(bet => {
    if (!bet || bet.status !== 'open' || !Array.isArray(bet.selections)) return;
    bet.selections.forEach(s => {
      const x = gradeLeg(bet, s, games, now);
      if (!x.need) return;
      const hit = findGame(bet, s, leagueOf(s), teamsOf(s), games);
      if (hit && !hit.mismatch) want.set(x.need + ':' + hit.g.league + ':' + hit.g.id, { kind: x.need, g: hit.g });
    });
  }));
  const jobs = Array.from(want.values()).slice(0, 30);
  const errors = [];
  let i = 0;
  async function worker() {
    while (i < jobs.length) {
      const { kind, g } = jobs[i++];
      if (Date.now() > deadline) { errors.push(kind + ' ' + g.id + ': out of time'); continue; }
      const ms = Math.max(1000, Math.min(FETCH_TIMEOUT_MS, deadline - Date.now()));
      try {
        if (kind === 'summary') g.summary = await fetchJson('https://site.api.espn.com/apis/site/v2/sports/' + SUMMARY_PATH(g.league) + '/summary?event=' + g.eventId, fetchImpl, ms);
        else if (kind === 'fight') {
          const lgPath = LEAGUES[g.league].split('/')[1];
          const d = await fetchJson('https://sports.core.api.espn.com/v2/sports/mma/leagues/' + lgPath + '/events/' + g.eventId + '/competitions/' + g.id + '/status', fetchImpl, ms);
          g.fightStatus = (d && d.result) || { name: '' };
        }
      } catch (e) {
        if (kind === 'summary') g.summary = { failed: true };
        errors.push(kind + ' ' + g.id + ': ' + String(e && e.message || e).slice(0, 80));
      }
    }
  }
  await Promise.all([1, 2, 3, 4].map(worker));
  return { errors, calls: jobs.length };
}

// The whole run. dryRun = report only, write nothing.
async function runGrade(store, opts) {
  opts = opts || {};
  const t0 = Date.now();
  const now = opts.now || Date.now();
  const first = (await B.readState(store)).st;
  const needs = needsFor(first, now);
  const deadline = t0 + (opts.budgetMs || BUDGET_MS);
  const { games, errors, calls } = await loadBoards(needs, opts.fetchImpl, deadline);
  const fut = await loadChampions(futuresNeeds(first, now), opts.fetchImpl, deadline);
  games.champions = fut.champs;
  const det = await loadDetails(first, games, now, opts.fetchImpl, deadline);
  // (1130) Odds API /scores, only for sports with a full-game leg ESPN would settle now
  const sc = opts.noScores ? null : await loadScores(scoresNeeded(first, games, now), opts.scoresImpl);
  if (sc) games.scores = sc;
  const allErrors = errors.concat(fut.errors, det.errors);   // (1130) the /scores notes go in report.scores, not in errors
  const report = { at: new Date(now).toISOString(), calls: calls + fut.calls + det.calls, games: games.length, finals: games.filter(g => g.completed).length, errors: allErrors.slice(0, 20), graded: 0, changes: [], waiting: [], names: [], urgentAlerts: [] };
  const apply = st => {
    report.graded = 0; report.changes = []; report.waiting = []; report.names = []; report.urgentAlerts = [];
    Object.keys(st.bets || {}).forEach(id => (st.bets[id] || []).forEach(bet => {
      const d = decide(bet, games, now);
      if (!d) return;
      // (1166) which legs were matched to their ESPN game by the careful name fallback (shown to admins in st.grader.names)
      d.legs.forEach((x, i) => { if (x && x.fuzzy && report.names.length < 40) report.names.push({ user: id, bet: bet.id, leg: i, how: x.fuzzy.how, ticket: x.fuzzy.ticket, espn: x.fuzzy.espn, league: x.fuzzy.league }); });
      if (d.changed) {
        report.changes.push({ user: id, bet: bet.id, status: d.status || 'open', legs: d.legs.map(x => x.r || '-').join(','), why: d.legs.map(x => x.why).join(' | ') });
        if (!opts.dryRun) {
          d.results.forEach((r, i) => { if (r) bet.selections[i].result = r; });
          if (d.status) {
            bet.status = d.status;
            bet.settledAt = new Date(now).toISOString();
            st.balanceLog = (st.balanceLog || []).concat([{ at: bet.settledAt, user: id, bet: bet.id, status: bet.status, amount: Math.round(B.ticketNet(bet) * 100) / 100, by: opts.by || 'grader' }]).slice(-200);
          }
          bet.rev = Number(bet.rev || 1) + 1; bet.updatedBy = opts.by || 'grader';
        }
        if (d.status) report.graded++;
      }
      if (!d.status) {
        // still open: explain why, once the game should be over
        const late = bet.selections.some((s, i) => {
          if ((d.legs[i] && d.legs[i].r) || s.result) return false;   // (1124) a graded leg is not what the ticket is waiting on
          const a = anchorOf(bet, s); const lg = leagueOf(s);
          if (periodOf(s) === 'futures' || /^futures-/.test(String(s.gid || ''))) { const due = futDue(bet, s); return due ? now > due : false; }
          const t = (a.when && a.when.t) || (a.when && a.when.dateOnly ? Date.parse(a.when.dateOnly + 'T23:59:59-06:00') : null)   /* (1126) end of that CT day, not 6:59 PM CT */ || (a.placed ? a.placed + 3 * 3600e3 : null);
          return t ? now > t + (GAME_HOURS[lg] || 3) * 3600e3 : false;
        });
        if (opts.dryRun) report.open = (report.open || []).concat([{ user: id, bet: bet.id, legs: d.legs.map(x => x.why) }]);
        if (late) report.waiting.push({ user: id, bet: bet.id, reasons: d.legs.map((x, i) => (x.r ? null : (teamsOf(bet.selections[i]) ? teamsOf(bet.selections[i]).away + ' @ ' + teamsOf(bet.selections[i]).home : 'leg ' + (i + 1)) + ': ' + x.why)).filter(Boolean) });
      }
      // (1151) if this pass (or earlier forced results) leaves exactly one leg to win, alert once
      const view = opts.dryRun ? {
        id: bet.id, stake: bet.stake, status: d.status || bet.status,
        selections: bet.selections.map((s, i) => Object.assign({}, s, { result: d.results[i] || s.result })),
        urgentOneLegAlerted: bet.urgentOneLegAlerted
      } : bet;
      if (opts.dryRun) {
        const msg = B.formatUrgentOneLeg(id, view, now);
        if (msg) report.urgentAlerts.push({ user: id, bet: bet.id, msg, dryRun: true });
      } else {
        const msg = B.queueUrgentOneLeg(id, view, now);
        if (msg) report.urgentAlerts.push({ user: id, bet: bet.id, msg });
      }
    }));
    report.waiting = report.waiting.slice(0, 60);
    report.ms = Date.now() - t0;
    if (sc) report.scores = { calls: sc.calls, agree: sc.agree || 0, disagree: sc.disagree || 0, waiting: sc.waiting || 0, espnOnly: Array.from(new Set((sc.log || []).filter(x => /ESPN only|unavailable/.test(x)))).slice(0, 20) };
    if (opts.dryRun) return { noWrite: true };
    st.grader = { at: report.at, graded: report.graded, finals: report.finals, calls: report.calls, errors: report.errors.length, waiting: report.waiting, names: report.names, ms: report.ms, by: opts.by || 'grader', scores: report.scores || null };
    return {};
  };
  if (opts.dryRun) apply(first);
  else await B.mutate(store, apply);   // decided again on the freshest copy of every ticket
  // (1151) send only after the write lands so concurrent/retrying runs cannot double-send
  if (!opts.dryRun && report.urgentAlerts && report.urgentAlerts.length) {
    for (const a of report.urgentAlerts) {
      try { await B.sendAlert(a.msg, { urgent: true }); } catch (e) {}
    }
  }
  return report;
}

exports.handler = async (event) => {
  try {
    const store = await B.getStore(event);
    const r = await runGrade(store, { scoresImpl: sp => require('./odds-api').fetchScores(sp, event) });   // (1130) same blob cache as the board
    console.log('grade', JSON.stringify({ graded: r.graded, finals: r.finals, calls: r.calls, ms: r.ms, waiting: r.waiting.length, nameMatches: (r.names || []).length, errors: r.errors, scores: r.scores || null }));
    return B.reply(200, { ok: true, graded: r.graded, finals: r.finals, calls: r.calls, ms: r.ms });
  } catch (e) {
    console.log('grade error', String(e && e.stack || e));
    return B.reply(500, { error: 'grade failed' });
  }
};
exports.runGrade = runGrade;
exports.NOW_BUDGET_MS = NOW_BUDGET_MS;
exports.periodGate = periodGate;
exports.gidCheck = gidCheck;
exports._test = { periodOver, periodUnits, _setGateFetch, decide, gradeLeg, findGame, fuzzySide, fuzzyFind, teamMatch, nickKey, norm, spreadLine, totalLine, teamsOf, leagueOf, periodOf, parseWhen, needsFor, loadBoards, parseBoard, LEAGUES, propStat, parseChampion, gradeFutures, futuresNeeds, loadDetails, loadChampions, samePerson,
  gidCheck, crossCheck, scoresNeeded, loadScores, FUTURES, futKey, futYear, PROP_STATS };
