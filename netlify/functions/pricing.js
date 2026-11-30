'use strict';
// The Board 1163 · house pricing (pure; no I/O).
// Modes:
//   goldbook  (default)  Option 2: floor every two-way spread/total pair so
//                        combined vig is at least -110/-110. Minus/minus
//                        pairs must sum to at least -220 (PPH cents rule).
//                        Shortfall is added to the more-negative side.
//                        Moneylines are unchanged.
//   middle               Same floor, plus 5¢ worse on moneylines only.
//   dk                   Off: DraftKings (or the next book) as posted.
// Already-locked tickets are never passed through here.

const MODES = ['std', 'middle', 'dk'];
const DEFAULT_MODE = 'std';
const TARGET_HOLD = implied(-110) + implied(-110) - 1;

function normalizeMode(v) {
  const s = String(v == null ? '' : v).toLowerCase().trim();
  if (s === 'dk' || s === 'asis' || s === 'as-is' || s === 'off' || s === 'raw') return 'dk';
  if (s === 'm' || s === 'middle' || s === 'hybrid' || s === 'middle-ground' || s === 'middleground') return 'middle';
  // 'goldbook' is a legacy stored value from 1163 (the standard -110 floor). Accept it on
  // the server only; responses and public files use 'std' (short public code: g).
  if (s === 'g' || s === 'std' || s === 'standard' || s === 'goldbook' || s === 'floor110' || s === '110' || s === 'option2' || s === 'match-goldbook' || s === 'match_goldbook') return 'std';
  return DEFAULT_MODE;
}
// (1164) public / player odds payloads are already priced and never include
// the house mode name, a px code, or a raw/unpriced copy of the book.
// Admin APIs may still return 'std' / pricingMode. publicCode stays for admin/internal use.
function publicCode(mode) {
  const m = normalizeMode(mode);
  return m === 'middle' ? 'm' : m === 'dk' ? 'dk' : 'g';
}
const RAW_KEYS = { raw: 1, rawMl: 1, _raw: 1 };
function stripRaw(node) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    node.forEach(stripRaw);
    return node;
  }
  Object.keys(node).forEach(k => {
    if (RAW_KEYS[k]) delete node[k];
    else if (node[k] && typeof node[k] === 'object') stripRaw(node[k]);
  });
  return node;
}
function publicPricedCopy(json, mode) {
  const out = pricedCopy(json, mode);
  stripRaw(out);
  if (out && typeof out === 'object') {
    delete out.pricingMode;
    delete out.px;
  }
  return out;
}

function implied(o) {
  o = Number(o);
  if (o > 0) return 100 / (o + 100);
  return Math.abs(o) / (Math.abs(o) + 100);
}
function hold(a, b) { return implied(a) + implied(b) - 1; }

function buyEvenOdds(o) { return o === -100 ? 100 : o; }

function shiftJuice(odds, cents) {
  let o = Number(odds);
  if (!Number.isFinite(o) || !cents) return buyEvenOdds(o);
  const dir = cents > 0 ? 1 : -1;
  let left = Math.abs(Math.round(cents));
  while (left--) {
    if (dir > 0) o = (o === 100) ? -101 : o - 1;
    else o = (o === -101) ? 100 : o + 1;
  }
  return buyEvenOdds(o);
}

function juiceSum(a, b) {
  a = intOdds(a); b = intOdds(b);
  if (a == null || b == null) return null;
  if (a < 0 && b < 0) return Math.abs(a) + Math.abs(b);
  return null;
}

function intOdds(o) {
  if (o == null || o === '' || !Number.isFinite(Number(o))) return null;
  return Math.round(Number(o));
}

function pairIsLegal(a, b) {
  a = intOdds(a); b = intOdds(b);
  if (a == null || b == null) return true;
  const js = juiceSum(a, b);
  if (js != null) return js >= 220;
  return hold(a, b) >= TARGET_HOLD - 1e-12;
}

// Heavy floor: keep the bargain side, put any shortfall on the more-negative
// (more juiced) side. When the two prices are tied, split the cents.
function floorPair(a, b) {
  a = intOdds(a); b = intOdds(b);
  if (a == null || b == null) return { a, b, changed: false };
  if (pairIsLegal(a, b)) return { a, b, changed: false };
  let aa = a, bb = b, guard = 0;
  // If the posted pair is tied, split the shortfall. Otherwise keep the bargain
  // and add every needed cent to the more-negative side.
  const startTied = a === b;
  while (!pairIsLegal(aa, bb) && guard < 80) {
    guard++;
    const ia = implied(aa), ib = implied(bb);
    if (startTied) {
      if (guard % 2 === 1) aa = shiftJuice(aa, 1);
      else bb = shiftJuice(bb, 1);
    } else if (ia >= ib) {
      aa = shiftJuice(aa, 1);
    } else {
      bb = shiftJuice(bb, 1);
    }
  }
  return { a: aa, b: bb, changed: aa !== a || bb !== b };
}

function applyMl(price, mode) {
  const o = intOdds(price);
  if (o == null) return price == null ? price : o;
  if (normalizeMode(mode) !== 'middle') return o;
  return shiftJuice(o, 5);
}

function applyTwoWay(a, b, mode) {
  if (normalizeMode(mode) === 'dk') return { a: intOdds(a), b: intOdds(b), changed: false };
  return floorPair(a, b);
}

function copyRaw(src, keys) {
  const raw = {};
  (keys || []).forEach(k => { if (src[k] != null) raw[k] = src[k]; });
  return raw;
}

function applyGame(g, mode) {
  if (!g || typeof g !== 'object') return g;
  mode = normalizeMode(mode);
  // (1164) mlD is the soccer 3-way draw. Never run the -110 two-way floor on a 3-way moneyline.
  // std/DK leave all three ML prices as posted. Middle-ground applies the same 5¢ ML juice
  // to home, away, and draw so the three-way book stays consistent.
  const keys = ['mlH', 'mlA', 'mlD', 'spH', 'spA', 'totO', 'totU'];
  if (!g.raw || typeof g.raw !== 'object') g.raw = copyRaw(g, keys);
  const src = k => (g.raw[k] != null ? g.raw[k] : g[k]);
  const sp = applyTwoWay(src('spH'), src('spA'), mode);
  const tot = applyTwoWay(src('totO'), src('totU'), mode);
  if (src('spH') != null || src('spA') != null) { g.spH = sp.a; g.spA = sp.b; }
  if (src('totO') != null || src('totU') != null) { g.totO = tot.a; g.totU = tot.b; }
  if (src('mlH') != null) g.mlH = applyMl(src('mlH'), mode);
  if (src('mlA') != null) g.mlA = applyMl(src('mlA'), mode);
  if (src('mlD') != null) g.mlD = applyMl(src('mlD'), mode);
  return g;
}

// Two-way over/under packs (extras, alt totals, props). Yes-only props are left alone.
function applyOuPack(p, mode) {
  if (!p || typeof p !== 'object') return p;
  if (p.over == null || p.under == null) return p;
  if (!p.raw || p.raw.over == null) p.raw = { over: p.over, under: p.under };
  const r = applyTwoWay(p.raw.over, p.raw.under, mode);
  p.over = r.a; p.under = r.b;
  return p;
}

function applyProp(p, mode) {
  if (!p || typeof p !== 'object') return p;
  // Conservative: only a two-way over/under with both prices. Anytime-TD "yes" stays as posted.
  if (p.over == null || p.under == null) return p;
  return applyOuPack(p, mode);
}

function applyAltRows(rows, aKey, bKey, mode) {
  (rows || []).forEach(s => {
    if (!s || s[aKey] == null || s[bKey] == null) return; // one-sided: leave alone
    if (!s.raw) s.raw = { [aKey]: s[aKey], [bKey]: s[bKey] };
    const r = applyTwoWay(s.raw[aKey], s.raw[bKey], mode);
    s[aKey] = r.a; s[bKey] = r.b;
  });
}

function applyLiveAlts(alts, mode) {
  if (!alts || typeof alts !== 'object') return alts;
  applyAltRows(alts.spreads, 'home', 'away', mode);
  applyAltRows(alts.totals, 'over', 'under', mode);
  if (!alts.rawMl && (alts.mlH != null || alts.mlA != null || alts.mlD != null)) alts.rawMl = { mlH: alts.mlH, mlA: alts.mlA, mlD: alts.mlD };
  const src = alts.rawMl || alts;
  if (src.mlH != null) alts.mlH = applyMl(src.mlH, mode);
  if (src.mlA != null) alts.mlA = applyMl(src.mlA, mode);
  if (src.mlD != null) alts.mlD = applyMl(src.mlD, mode);
  return alts;
}

function applyExtras(extras, mode) {
  if (!extras || typeof extras !== 'object') return extras;
  ['h1', 'ttH', 'ttA', 'h1H', 'h1A'].forEach(k => applyOuPack(extras[k], mode));
  return extras;
}

function applyAltTT(altTT, mode) {
  if (!altTT || typeof altTT !== 'object') return altTT;
  ['h', 'a'].forEach(side => applyAltRows(altTT[side], 'over', 'under', mode));
  return altTT;
}

// buyAlts: { sp: { h: [[line, price],...], a: [...] }, tot: { o: [...], u: [...] } }
// Pair home line L with away line -L (and over/under at the same total) and floor.
function applyBuyAlts(ba, mode) {
  if (!ba || typeof ba !== 'object') return ba;
  if (normalizeMode(mode) === 'dk') return ba;
  if (ba._raw) {
    ba.sp = JSON.parse(JSON.stringify(ba._raw.sp));
    ba.tot = JSON.parse(JSON.stringify(ba._raw.tot));
  } else {
    ba._raw = { sp: JSON.parse(JSON.stringify(ba.sp || { h: [], a: [] })), tot: JSON.parse(JSON.stringify(ba.tot || { o: [], u: [] })) };
  }
  const floorSidePairs = (pos, neg, sign) => {
    const mapN = {};
    (neg || []).forEach(r => { if (r && r[0] != null) mapN[String(r[0])] = r; });
    (pos || []).forEach(r => {
      if (!r || r[0] == null) return;
      const other = mapN[String(-Number(r[0]))] || mapN[String(r[0])];
      if (!other) return;
      const f = floorPair(r[1], other[1]);
      r[1] = f.a; other[1] = f.b;
    });
  };
  if (ba.sp) floorSidePairs(ba.sp.h, ba.sp.a, 1);
  const floorOU = (overs, unders) => {
    const mapU = {};
    (unders || []).forEach(r => { if (r && r[0] != null) mapU[String(r[0])] = r; });
    (overs || []).forEach(r => {
      if (!r || r[0] == null) return;
      const other = mapU[String(r[0])];
      if (!other) return;
      const f = floorPair(r[1], other[1]);
      r[1] = f.a; other[1] = f.b;
    });
  };
  if (ba.tot) floorOU(ba.tot.o, ba.tot.u);
  return ba;
}

function applyPayload(json, mode) {
  if (!json || typeof json !== 'object') return json;
  mode = normalizeMode(mode);
  json.pricingMode = mode;
  (json.games || []).forEach(g => applyGame(g, mode));
  (json.props || []).forEach(p => applyProp(p, mode));
  if (json.extras) applyExtras(json.extras, mode);
  if (json.liveAlts) applyLiveAlts(json.liveAlts, mode);
  if (json.period) applyGame(json.period, mode);
  if (json.buyAlts) applyBuyAlts(json.buyAlts, mode);
  if (json.altTT) applyAltTT(json.altTT, mode);
  // soccerX (BTTS / DNB / DC) and yes-only props: left as posted (not two-way spread/total).
  return json;
}

function pricedCopy(json, mode) {
  return applyPayload(JSON.parse(JSON.stringify(json || {})), mode);
}

module.exports = {
  MODES, DEFAULT_MODE, TARGET_HOLD, normalizeMode, publicCode, publicPricedCopy, stripRaw, implied, hold, juiceSum,
  pairIsLegal, floorPair, shiftJuice, applyMl, applyTwoWay, applyGame, applyProp,
  applyOuPack, applyLiveAlts, applyExtras, applyBuyAlts, applyAltTT, applyPayload, pricedCopy
};
