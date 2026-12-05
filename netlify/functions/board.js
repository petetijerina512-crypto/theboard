'use strict';
// Shared server code for The Board: storage, auth, balances, validation.
// Everything that changes data goes through mutate(), which uses Netlify Blobs
// conditional writes (onlyIfMatch) so the grader and bet placement never
// overwrite each other.
const crypto = require('crypto');
const PRICING = require('./pricing');

const STORE_NAME = 'board-state';
const KEY = 'state';
const AUTH_KEY = 'auth-fails';
const SESSION_DAYS = 30;
const ADMIN_IDS = ['pistol', 'admin', 'knighthawk'];

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ---------- storage ----------
let testStore = null;
function setTestStore(s) { testStore = s; }

async function getStore(event) {
  if (testStore) return testStore;
  const mod = require('@netlify/blobs');
  if (process.env.NETLIFY_SITE_ID && process.env.NETLIFY_AUTH_TOKEN) {
    // API mode: reads and writes go to the origin, so they are strongly consistent.
    return mod.getStore({ name: STORE_NAME, siteID: process.env.NETLIFY_SITE_ID, token: process.env.NETLIFY_AUTH_TOKEN, consistency: 'strong' });   // (1129)
  }
  if (event && event.blobs && mod.connectLambda) { try { mod.connectLambda(event); } catch (e) {} }
  return mod.getStore({ name: STORE_NAME, consistency: 'strong' });
}

async function readKey(store, key) {
  let r;
  try { r = await store.getWithMetadata(key, { type: 'json', consistency: 'strong' }); }
  catch (e) {
    if (String(e && e.message || '').indexOf('consistency') >= 0) r = await store.getWithMetadata(key, { type: 'json' });
    else throw e;
  }
  return r ? { data: r.data, etag: r.etag } : { data: null, etag: null };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Read-modify-write with optimistic concurrency. fn(state) mutates state in place and
// returns a result. Return { noWrite: true, ... } to skip the write.
async function mutate(store, fn, key) {
  key = key || KEY;
  for (let attempt = 0; attempt < 8; attempt++) {
    const { data, etag } = await readKey(store, key);
    const st = key === KEY ? normalize(data) : (data || {});
    const migrated = key === KEY ? migrate(st) : false;
    const result = (await fn(st)) || {};
    if (result.noWrite && !migrated) return result;
    if (key === KEY) st.updatedAt = Date.now();
    const opts = etag ? { onlyIfMatch: etag } : { onlyIfNew: true };
    const w = await store.setJSON(key, st, opts);
    if (w && w.modified === false) { await sleep(40 + Math.random() * 120 * (attempt + 1)); continue; }
    return result;
  }
  throw new HttpError(409, 'The board is busy. Try again.');
}

// Read state (runs migrations and saves them if needed).
async function readState(store) {
  return mutate(store, st => ({ noWrite: true, st }));
}

function normalize(data) {
  const st = data && typeof data === 'object' ? data : {};
  st.users = Array.isArray(st.users) ? st.users : [];
  st.bets = st.bets && typeof st.bets === 'object' ? st.bets : {};
  st.balances = st.balances || {};
  st.balanceBase = st.balanceBase || {};
  st.balanceBaseAt = st.balanceBaseAt || {};
  st.balanceAt = st.balanceAt || {};
  st.balanceLock = st.balanceLock || {};
  st.results = st.results || {};
  st.weeks = Array.isArray(st.weeks) ? st.weeks : [];
  st.idem = st.idem || {};
  st.migrations = st.migrations || {};
  return st;
}

// ---------- passwords ----------
const SCRYPT = { N: 16384, r: 8, p: 1, len: 32 };
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(String(pw), salt, SCRYPT.len, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), h.toString('base64')].join('$');
}
function checkHash(pw, stored) {
  try {
    const [alg, N, r, p, salt, hash] = String(stored || '').split('$');
    if (alg !== 'scrypt') return false;
    const want = Buffer.from(hash, 'base64');
    const got = crypto.scryptSync(String(pw), Buffer.from(salt, 'base64'), want.length, { N: +N, r: +r, p: +p });
    return crypto.timingSafeEqual(want, got);
  } catch (e) { return false; }
}
// Accept the password exactly as typed; if that fails, also accept it with
// surrounding spaces removed (phones sometimes add a trailing space).
function verifyPassword(input, stored) {
  if (input == null) return false;
  const raw = String(input);
  if (checkHash(raw, stored)) return true;
  const trimmed = raw.trim();
  return trimmed !== raw && trimmed.length > 0 && checkHash(trimmed, stored);
}

// ---------- one-time migrations ----------
const TICKET_FIXES = {
  // Folded in from the hard-coded overrides that used to run on every save
  // (state.js lines 116-136 and index.html getBets/forceKnownResults/fixKnownTickets).
  lost: ['b1792190141750', 'b1792201458545', 'b1792112419360', 'b1792112458574', 'b1792112458573', 'b1792124315187',
    'b1792117145095', 'b1792079169448', 'b1792024585555', 'b1792019978341', 'b1791941532155', 'b1791932550748',
    'b1791076271627', 'b1791073809901'],
  won: ['b1791936910153', 'b1792102007561', 'b1792102043026', 'b1792118452746', 'b1791948459515', 'b1791948607841',
    'b1791932501673', 'b1791939856078'],
  cancelled: ['b1792102045340'],
  wonAt: { b1791940362278: '2026-10-14T01:36:00.000Z', b1791763733006: '2026-10-12T04:00:00.000Z' },
  lostAt: { b1791749762257: '2026-10-11T21:30:00.000Z' },
  settledAt: { b1791660721540: '2026-10-10T22:00:00.000Z' }
};

function migrate(st) {
  let changed = false;
  // 1. Hash any plaintext passwords (every load; cheap when none are left).
  st.users.forEach(u => {
    if (!u) return;
    if (u.password != null && u.password !== '') {
      u.passHash = hashPassword(String(u.password));
      changed = true;
    }
    if ('password' in u) { delete u.password; changed = true; }
  });
  // 2. Admin roles that the old page granted by user id.
  if (!st.migrations.roles1) {
    st.users.forEach(u => { if (u && ADMIN_IDS.indexOf(String(u.id).toLowerCase()) >= 0) u.role = 'admin'; });
    st.migrations.roles1 = Date.now(); changed = true;
  }
  // 3. Apply the old hard-coded ticket fixes once, and give every ticket a revision number.
  if (!st.migrations.ticketFixes1) {
    const setSt = (bt, s, at) => {
      bt.status = s;
      if (s !== 'cancelled') (bt.selections || []).forEach(x => { if (x) x.result = s; });
      if (at) bt.settledAt = at;
    };
    Object.keys(st.bets).forEach(id => {
      (st.bets[id] || []).forEach(bt => {
        if (!bt || !bt.id) return;
        if (TICKET_FIXES.lost.indexOf(bt.id) >= 0) setSt(bt, 'lost');
        if (TICKET_FIXES.won.indexOf(bt.id) >= 0) setSt(bt, 'won');
        if (TICKET_FIXES.cancelled.indexOf(bt.id) >= 0) setSt(bt, 'cancelled');
        if (TICKET_FIXES.wonAt[bt.id]) setSt(bt, 'won', TICKET_FIXES.wonAt[bt.id]);
        if (TICKET_FIXES.lostAt[bt.id]) setSt(bt, 'lost', TICKET_FIXES.lostAt[bt.id]);
        if (TICKET_FIXES.settledAt[bt.id]) bt.settledAt = TICKET_FIXES.settledAt[bt.id];
      });
    });
    st.migrations.ticketFixes1 = Date.now(); changed = true;
  }
  Object.keys(st.bets).forEach(id => (st.bets[id] || []).forEach(bt => {
    if (bt && typeof bt === 'object' && !bt.rev) { bt.rev = 1; changed = true; }
  }));
  return changed;
}

// ---------- sessions ----------
function secret() {
  const s = process.env.SESSION_SECRET || '';
  if (s.length < 32) throw new HttpError(500, 'Server not set up: add SESSION_SECRET (at least 32 characters) in Netlify environment variables.');
  return s;
}
const b64u = buf => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const unb64u = s => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
function sign(payload) { return b64u(crypto.createHmac('sha256', secret()).update(payload).digest()); }

function makeToken(user) {
  const now = Date.now();
  const body = b64u(JSON.stringify({ u: user.id, sv: Number(user.sv || 0), iat: now, exp: now + SESSION_DAYS * 864e5 }));
  return { token: body + '.' + sign(body), exp: now + SESSION_DAYS * 864e5 };
}
function readToken(event) {
  const h = (event.headers && (event.headers.authorization || event.headers.Authorization)) || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) return null;
  const [body, mac] = m[1].trim().split('.');
  if (!body || !mac) return null;
  const want = Buffer.from(sign(body));
  const got = Buffer.from(mac);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  let p; try { p = JSON.parse(unb64u(body).toString('utf8')); } catch (e) { return null; }
  if (!p || !p.u || !p.exp || Date.now() > p.exp) return null;
  return p;
}
function findUser(st, id) {
  const want = String(id || '').trim().toLowerCase();
  if (!want) return null;
  return st.users.find(u => u && String(u.id).toLowerCase() === want) || null;
}
// Returns the user for a valid session, or throws 401.
function requireUser(st, event) {
  const p = readToken(event);
  if (!p) throw new HttpError(401, 'Please log in again.');
  const u = findUser(st, p.u);
  if (!u || Number(u.sv || 0) !== Number(p.sv || 0)) throw new HttpError(401, 'Please log in again.');
  return u;
}
const isAdmin = u => !!(u && u.role === 'admin');

// ---------- money ----------
// (1153) Legs that drop out of combined parlay odds, to-win, settlement, and one-leg alerts.
// Same list the client uses (app.js legDropsOut). "cancelled" here is a leg result, not a cancelled ticket.
const ONE_LEG_DROP = { push: 1, void: 1, voided: 1, cancelled: 1, canceled: 1 };
const ONE_LEG_KILL = { lost: 1 };
const ONE_LEG_SETTLED = { won: 1, lost: 1, push: 1, cancelled: 1 };

function legResultOf(s) {
  return s && s.result ? String(s.result).toLowerCase() : '';
}
function legDropsOut(s) { return !!ONE_LEG_DROP[legResultOf(s)]; }
const dec = o => (o > 0 ? o / 100 + 1 : 100 / Math.abs(o) + 1);
function americanToDec(o) {
  o = Number(o || 0);
  return o ? dec(o) : 0;
}
// Decimal product of legs that still count (skips push / void / cancelled).
function parlayDecimal(sels) {
  let d = 1;
  (sels || []).forEach(s => {
    if (legDropsOut(s)) return;
    const o = Number(s && (s.lockedOdds != null ? s.lockedOdds : s.odds) || 0);
    if (o) d *= dec(o);
  });
  return Number.isFinite(d) ? d : 1;
}
function decimalToAmer(d) {
  if (!d || d <= 1) return 0;
  if (d >= 2) return Math.round((d - 1) * 100);
  return Math.round(-100 / (d - 1));
}
function parlayAmerican(sels) { return decimalToAmer(parlayDecimal(sels)); }
// (1155) Parlay to-win cap: after 1153 drop math, a to-win over $5,000 becomes exactly $5,000.
// Combined American odds stay uncapped. Straight bets (one selection) are never capped.
// Settlement caps only tickets that carry payoutCap (placed under 1155), so existing open tickets stay as stored.
const PARLAY_MAX_TOWIN = 5000;
function shouldCapToWin(bet, sels) {
  if (!bet || bet === false) return false;
  if (bet.kind === 'casino') return false;
  const legs = sels || bet.selections || [];
  if ((legs || []).length < 2) return false;
  if (bet === true) return true;
  return bet.payoutCap != null && Number(bet.payoutCap) > 0;
}
function parlayToWinRaw(stake, sels) {
  const d = parlayDecimal(sels);
  const n = Number(stake || 0);
  return Number.isFinite(d) && d > 1 && Number.isFinite(n) ? n * (d - 1) : 0;
}
function parlayToWin(stake, sels, bet) {
  const raw = parlayToWinRaw(stake, sels);
  const rounded = Math.round(raw * 100) / 100;
  if (!shouldCapToWin(bet, sels)) return rounded;
  const cap = Number(bet !== true && bet && bet.payoutCap != null ? bet.payoutCap : PARLAY_MAX_TOWIN);
  return rounded > cap ? cap : rounded;
}
// (1167) Alert / Telegram / email wording. A new parlay over the $5,000 cap quotes the
// capped to-win and the raw figure as "full odds". Under the cap, or a ticket with no
// payoutCap (placed before 1155), just the normal to-win. Combined American odds stay uncapped.
function toWinAlertPhrase(stake, sels, bet) {
  const raw = Math.round(parlayToWinRaw(stake, sels) * 100) / 100;
  if (!(raw > 0)) return '';
  const win = Math.round(parlayToWin(stake, sels, bet) * 100) / 100;
  if (shouldCapToWin(bet, sels) && raw > win + 1e-9) {
    return ' to win $' + win.toFixed(2) + ' (max payout; full odds $' + raw.toFixed(2) + ')';
  }
  return ' to win $' + win.toFixed(2);
}
function ticketNet(bt) {
  if (!bt || (bt.status !== 'won' && bt.status !== 'lost')) return 0;
  const stake = Number(bt.stake || 0);
  if (bt.status === 'lost') return -stake;
  // won: same drop rules as to-win / combined odds; unrounded so existing ledger sums stay as they were
  // (1155) capped tickets use the rounded, capped parlayToWin so a hit pays exactly $5,000 when the cap applies
  if (shouldCapToWin(bt, bt.selections)) return parlayToWin(stake, bt.selections, bt);
  const d = parlayDecimal(bt.selections);
  return Number.isFinite(d) && d > 1 && Number.isFinite(stake) ? stake * (d - 1) : 0;
}
function computeBalances(st) {
  const balances = Object.assign({}, st.balances || {});
  Object.keys(st.bets).forEach(id => {
    const start = Number(st.balanceBaseAt[id] || 0);
    let net = 0;
    (st.bets[id] || []).forEach(bt => {
      if (!bt || (bt.status !== 'won' && bt.status !== 'lost')) return;
      const when = new Date(bt.settledAt || 0).getTime();
      if (start && when && when <= start) return;
      net += ticketNet(bt);
    });
    balances[id] = Math.round((Number(st.balanceBase[id] || 0) + net) * 100) / 100;
  });
  // (1125) a casino hand in progress: its stake is already off the balance (the result is booked when it ends)
  const act = (st.casino && st.casino.active) || {};
  Object.keys(act).forEach(id => {
    const h = act[id];
    const w = h && Array.isArray(h.hands) ? h.hands.reduce((n, x) => n + Number(x.bet || 0), 0) : 0;
    const cur = balances[id] != null ? Number(balances[id]) : Number(st.balanceBase[id] || 0);
    balances[id] = Math.round((cur - w) * 100) / 100;
  });
  return balances;
}
function balanceOf(st, userId) {
  const b = computeBalances(st);
  return Number(b[userId] || 0);
}

// ---------- (1131) per-account limits ----------
// st.limits = { <account id>: { maxStake, maxParlay, maxCasino, negLimit, by, at } }. Admin-only to read and write
// (state.js adminSetLimits). A field that is missing = that account uses the global default. Kept apart from the
// user record, so the player's own view (publicUser) never carries it and no other save can change it.
const LIMIT_FIELDS = ['maxStake', 'maxParlay', 'maxCasino', 'negLimit', 'minStake'];   // (1141) minStake: per-account minimum bet
const DEF_NEG = -500, DEF_MAX = 500, DEF_CAS_MIN = 1, DEF_CAS_MAX = 100;
const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
// (1141) 1140 gave eg009 a $5 minimum in code. It now shows in eg009's Limits > Min bet as $5 until the admin
// changes or clears it there (a cleared box is saved as minStake: null = the global default).
const SEED_MIN = { eg009: 5 };
function seedMin(userId) { const v = SEED_MIN[String(userId || '').trim().toLowerCase()]; return v != null ? v : null; }
function limitOverride(st, userId) {
  const L = st && st.limits && typeof st.limits === 'object' ? st.limits : null;
  const out = {};
  const seed = seedMin(userId);
  if (!L) { if (seed != null) out.minStake = seed; return out; }
  const key = Object.keys(L).find(k => sameKey(k, userId));
  const o = key != null && Object.prototype.hasOwnProperty.call(L, key) ? L[key] : null;
  if (!o || typeof o !== 'object') { if (seed != null) out.minStake = seed; return out; }
  if (seed != null && !Object.prototype.hasOwnProperty.call(o, 'minStake')) out.minStake = seed;
  LIMIT_FIELDS.forEach(f => { const v = num(o[f]); if (Number.isFinite(v)) out[f] = v; });
  return out;
}
function globalLimits(st) {
  const s = st.settings || {};
  const cs = st.casinoSettings || {};
  const mx = num(s.maxStake), ng = num(s.negLimit);
  const cmin = Math.max(DEF_CAS_MIN, Math.round(Number(cs.min) || DEF_CAS_MIN));
  const cmax = Math.max(cmin, Math.round(Number(cs.max) || DEF_CAS_MAX));
  const maxStake = Number.isFinite(mx) ? mx : DEF_MAX;
  const mn = num(s.minStake);
  return { maxStake, maxParlay: maxStake, maxCasino: cmax, negLimit: Number.isFinite(ng) ? ng : DEF_NEG, casinoMin: cmin, minStake: Number.isFinite(mn) && mn >= 20 ? mn : 20 };
}
// what applies to this account: its own override where set, the global default otherwise
function limitsOf(st, userId) {
  const g = globalLimits(st), o = limitOverride(st, userId), eff = {};
  LIMIT_FIELDS.forEach(f => { eff[f] = o[f] != null ? o[f] : g[f]; });
  return { override: o, effective: eff, global: g };
}
// money held by this account's open (not yet graded) sports tickets: counts against the credit limit
function openExposure(st, userId) {
  let n = 0;
  Object.keys(st.bets || {}).filter(k => sameKey(k, userId)).forEach(k => (st.bets[k] || []).forEach(bt => {
    if (bt && bt.status === 'open' && bt.kind !== 'casino') n += Number(bt.stake || 0);
  }));
  return Math.round(n * 100) / 100;
}

// ---------- views ----------
function publicUser(u) {
  const o = Object.assign({}, u);
  delete o.password; delete o.passHash; delete o.sv;
  // Display alias lives on the server so public JS does not hard-code account names.
  if (o && !o.displayName && o.id && String(o.id).toLowerCase() === 'admin') o.displayName = 'Pistol';
  return o;
}
function adminUserList(users) {
  const list = (users || []).map(publicUser);
  const hasPistol = list.some(u => u && String(u.id).toLowerCase() === 'pistol');
  if (!hasPistol) return list;
  return list.filter(u => !u || String(u.id).toLowerCase() !== 'admin');
}
function sameKey(a, b) { return String(a).toLowerCase() === String(b).toLowerCase(); }

function viewFor(st, me) {
  const balances = computeBalances(st);
  const base = {
    me: publicUser(me),
    settings: st.settings || null,
    results: st.results || {},
    updatedAt: st.updatedAt || 0,
    serverTime: Date.now()
  };
  if (isAdmin(me)) {
    // Clone so a normalized mode never mutates the stored blob.
    if (base.settings && typeof base.settings === 'object') {
      const mode = PRICING.normalizeMode(base.settings.pricingMode);
      const settings = Object.assign({}, base.settings, { pricingMode: mode });
      delete settings.px;
      base.settings = settings;
    }
    return Object.assign(base, {
      users: adminUserList(st.users),
      bets: st.bets,
      balances,
      balanceBase: st.balanceBase, balanceBaseAt: st.balanceBaseAt, balanceAt: st.balanceAt, balanceLock: st.balanceLock,
      weeks: st.weeks,
      grader: st.grader || null,
      balanceLog: st.balanceLog || []
    });
  }
  const mine = Object.keys(st.bets).filter(k => sameKey(k, me.id));
  const bets = {}; const bal = {};
  mine.forEach(k => { bets[k] = st.bets[k]; });
  if (!bets[me.id]) bets[me.id] = [];
  bal[me.id] = Number(balances[me.id] || 0);
  const settings = st.settings ? Object.assign({}, st.settings, {
    blockedUsers: (st.settings.blockedUsers || []).filter(x => sameKey(x, me.id))
  }) : null;
  // (1164) players must not see the house pricing mode, a px code, or raw book prices.
  if (settings) {
    delete settings.pricingMode;
    delete settings.px;
  }
  return Object.assign(base, {
    users: [publicUser(me)],
    bets,
    balances: bal,
    balanceAt: st.balanceAt[me.id] ? { [me.id]: st.balanceAt[me.id] } : {},
    settings,
    weeks: st.weeks.filter(w => w && sameKey(w.userId, me.id))
  });
}

// ---------- alerts (Telegram) ----------
async function sendAlert(msg, opts) {
  const token = process.env.TELEGRAM_BOT_TOKEN || process.env.TG_TOKEN;
  const chats = String(process.env.TELEGRAM_CHAT_IDS || process.env.TG_CHATS || '').split(',').map(s => s.trim()).filter(Boolean);
  const results = [];
  const text = String(msg || '');
  const urgent = !!(opts && opts.urgent) || /^\s*URGENT\b/i.test(text);
  if (!token || !chats.length || !text) {
    // still try email below if configured
  } else {
    for (const chat of chats) {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 4000);
        const res = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chat, text: text.slice(0, 3500) }), signal: ctrl.signal
        });
        clearTimeout(t);
        results.push({ ok: res.ok });
      } catch (e) { results.push({ ok: false }); }
    }
  }
  const resendKey = process.env.RESEND_KEY;
  const emailTo = process.env.ALERT_EMAIL || 'pete_tijerina@icloud.com'; // same default as the old sms.js
  if (resendKey && emailTo && text) {
    try {
      await fetch('https://api.resend.com/emails', {
        method: 'POST', headers: { Authorization: 'Bearer ' + resendKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: 'The Board <alerts@theboard.my>', to: [emailTo], subject: urgent ? 'URGENT' : 'Bet', text: text.slice(0, 3500) })
      });
    } catch (e) {}
  }
  return results;
}

// (1151) Urgent admin alert: a parlay has exactly one leg left that still needs to win.
// (1153) ONE_LEG_DROP / KILL / parlayToWin live with ticketNet above so payout and the alert share them.

function startMsOf(s) {
  if (!s) return null;
  const v = s.commence || s.gameDate;
  if (!v || !/T\d\d:/.test(String(v))) return null;
  const t = new Date(v).getTime();
  return isNaN(t) ? null : t;
}

function oneLegParlay(bet) {
  if (!bet || bet.kind === 'casino') return null;
  const status = String(bet.status || '');
  if (status !== 'open' || ONE_LEG_SETTLED[status]) return null;
  const sels = bet.selections || [];
  if (sels.length < 2) return null;
  const pending = [], hit = [];
  for (let i = 0; i < sels.length; i++) {
    const s = sels[i];
    const r = legResultOf(s);
    if (ONE_LEG_KILL[r]) return null;
    if (!r) pending.push({ s, i });
    else hit.push({ s, i, r });
  }
  if (pending.length !== 1) return null;
  return { pending: pending[0], hit };
}

function legIsLiveNow(s, now) {
  now = now || Date.now();
  const t = startMsOf(s);
  if (t != null && now < t) return false;
  if (t != null && now >= t) return true;
  return !!(s && (s.liveAtAdd || s.liveAtBet));
}

function chicagoWhen(ms) {
  if (ms == null || !Number.isFinite(ms)) return 'time TBD';
  const d = new Date(ms);
  if (isNaN(d.getTime())) return 'time TBD';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', weekday: 'short', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', hour12: true
  }).format(d) + ' CT';
}

function oneLegPick(s) {
  if (!s) return 'a pick';
  return String(s.label || s.matchup || 'a pick').replace(/\s+/g, ' ').trim();
}

function formatUrgentOneLeg(userId, bet, now) {
  const info = oneLegParlay(bet);
  if (!info) return null;
  now = now || Date.now();
  const stake = Math.round(Number(bet.stake || 0) * 100) / 100;
  const rem = info.pending.s;
  const start = startMsOf(rem);
  const live = legIsLiveNow(rem, now);
  const hit = info.hit.map(x => oneLegPick(x.s) + ' (' + x.r + ')').join('; ') || 'none';
  const game = rem.matchup || [rem.away, rem.home].filter(Boolean).join(' @ ') || '';
  const sport = String(rem.sport || '').toUpperCase();
  const remLine = oneLegPick(rem) + (game && oneLegPick(rem).indexOf(game) < 0 ? ' · ' + game : '') + (sport ? ' · ' + sport : '');
  const when = start != null ? chicagoWhen(start) : 'time TBD';
  const liveTxt = live ? 'LIVE now' : (start != null && start > now ? 'not started' : 'not started');
  const who = String(userId || 'player');
  const id = String(bet.id || '');
  return (
    'URGENT: ' + who + ' is one leg away on ticket ' + id + '\n' +
    'Stake $' + stake.toFixed(2) + toWinAlertPhrase(stake, bet.selections, bet) + '\n' +
    'Already hit: ' + hit + '\n' +
    'Remaining: ' + remLine + ' · starts ' + when + ' · ' + liveTxt
  );
}

// Persist the send-once flag on the ticket, then return the message to send.
// Safe inside mutate: a retry or later grade pass sees urgentOneLegAlerted and skips.
function queueUrgentOneLeg(userId, bet, now) {
  if (!bet || bet.urgentOneLegAlerted) return null;
  const msg = formatUrgentOneLeg(userId, bet, now);
  if (!msg) return null;
  bet.urgentOneLegAlerted = new Date(now || Date.now()).toISOString();
  return msg;
}

// ---------- http helpers ----------
const HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const reply = (statusCode, body) => ({ statusCode, headers: HEADERS, body: JSON.stringify(body) });
function fail(e) {
  if (e instanceof HttpError) return reply(e.status, { error: e.message });
  console.log('server error', e && e.stack || e);
  return reply(500, { error: 'Server error. Try again.' });
}
function parseBody(event) {
  try { return JSON.parse(event.body || '{}') || {}; } catch (e) { throw new HttpError(400, 'Bad request'); }
}
function clientIp(event) {
  const h = event.headers || {};
  return String(h['x-nf-client-connection-ip'] || h['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
}

module.exports = {
  HttpError, setTestStore, getStore, mutate, readState, readKey, normalize, migrate,
  hashPassword, verifyPassword, makeToken, readToken, requireUser, findUser, isAdmin,
  ticketNet, computeBalances, balanceOf, viewFor, publicUser, sendAlert,
  oneLegParlay, parlayToWin, parlayToWinRaw, parlayDecimal, parlayAmerican, decimalToAmer, americanToDec, legDropsOut, legResultOf,
  PARLAY_MAX_TOWIN, shouldCapToWin, toWinAlertPhrase,
  formatUrgentOneLeg, queueUrgentOneLeg, legIsLiveNow,
  reply, fail, parseBody, clientIp, KEY, AUTH_KEY, sameKey,
  LIMIT_FIELDS, limitOverride, seedMin, globalLimits, limitsOf, openExposure
};
