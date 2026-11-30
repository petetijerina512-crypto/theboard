'use strict';
// POST { id, password } -> { token, exp, user }
// Checks the password on the server.
// (1164) Lockouts are per (IP + username) so an outsider cannot lock the admin
// out of their own connection. A separate per-IP cap still stops spraying.
// Legacy per-username keys (u:id) are ignored and dropped.
const B = require('./board');

const MAX_FAILS = 8;
const MAX_IP_FAILS = 20;
const LOCK_MS = 15 * 60 * 1000;
function pairKey(id, ip) { return 'uip:' + String(id).toLowerCase() + ':' + String(ip || 'unknown'); }
function ipKey(ip) { return 'ip:' + String(ip || 'unknown'); }
function isLegacyUserLock(k) { return /^u:[^:]+$/.test(k); }

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: {}, body: '' };
  if (event.httpMethod !== 'POST') return B.reply(405, { error: 'POST only' });
  try {
    const body = B.parseBody(event);
    const id = String(body.id == null ? '' : body.id).trim();
    const pw = body.password == null ? '' : String(body.password);
    if (!id || !pw) throw new B.HttpError(400, 'Enter User ID and Password');
    const store = await B.getStore(event);
    const ip = B.clientIp(event);
    const pk = pairKey(id, ip);
    const ik = ipKey(ip);

    const { data: fails } = await B.readKey(store, B.AUTH_KEY);
    const now = Date.now();
    const locked = !!(fails && ((fails[pk] && fails[pk].until > now) || (fails[ik] && fails[ik].until > now)));
    if (locked) throw new B.HttpError(429, 'Too many tries. Wait 15 minutes and try again.');

    const { st } = await B.readState(store);   // runs the password migration if needed
    const user = B.findUser(st, id);
    const ok = !!(user && user.passHash && B.verifyPassword(pw, user.passHash));

    await B.mutate(store, f => {
      let changed = false;
      Object.keys(f).forEach(k => {
        if (isLegacyUserLock(k)) { delete f[k]; changed = true; return; }
        if (f[k] && f[k].until && f[k].until < now && !f[k].n) { delete f[k]; changed = true; }
      });
      if (ok) {
        if (pk in f) { delete f[pk]; changed = true; }
        if (ik in f) { delete f[ik]; changed = true; }
        return changed ? {} : { noWrite: true };
      }
      const bump = (k, max) => {
        const r = f[k] || { n: 0, until: 0 };
        r.n = (r.until && r.until < now) ? 1 : r.n + 1;
        r.until = r.n >= max ? now + LOCK_MS : 0;
        if (r.n >= max) r.n = 0;
        f[k] = r;
      };
      bump(pk, MAX_FAILS);
      bump(ik, MAX_IP_FAILS);
      return {};
    }, B.AUTH_KEY);

    if (!ok) throw new B.HttpError(401, 'Invalid credentials.');
    await recordLogin(store, user, event);
    const t = B.makeToken(user);
    // (1142) faster sign-in: the board data comes back with the token, read with the new token through the
    // exact same path as GET /state (same checks, same view). If it fails the phone just asks /state itself.
    let view = null;
    try {
      const ev2 = Object.assign({}, event, { httpMethod: 'GET', body: null, headers: Object.assign({}, event.headers || {}, { authorization: 'Bearer ' + t.token }) });
      view = await require('./state').stateView(store, ev2);
    } catch (e) { view = null; }
    return B.reply(200, { token: t.token, exp: t.exp, user: B.publicUser(user), view });
  } catch (e) { return B.fail(e); }
};

// (1121) Who logged in and when: user id, time, a short device label ("iPhone Safari").
// No IP, no password. Kept in its own blob key ("logins"), shown on the admin page only.
const LOGINS_KEY = 'logins';
const KEEP = 50;
function uaLabel(event) {
  const h = (event && event.headers) || {};
  const ua = String(h['user-agent'] || h['User-Agent'] || '');
  const dev = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Other';
  const br = /CriOS|Chrome\//.test(ua) && !/Edg/.test(ua) ? 'Chrome' : /FxiOS|Firefox/.test(ua) ? 'Firefox' : /Edg/.test(ua) ? 'Edge' : /Safari/.test(ua) ? 'Safari' : '';
  return (dev + (br ? ' ' + br : '')).slice(0, 30);
}
async function recordLogin(store, user, event) {
  try {
    const at = new Date().toISOString();
    const ua = uaLabel(event);
    await B.mutate(store, L => {
      L.last = L.last || {};
      const cur = L.last[user.id] || {};
      L.last[user.id] = Object.assign({}, cur, { at, ua, n: (cur.n || 0) + 1, seenAt: at, seenUa: ua });
      L.recent = [{ id: user.id, at, ua }].concat(Array.isArray(L.recent) ? L.recent : []).slice(0, KEEP);
      return {};
    }, LOGINS_KEY);
  } catch (e) { /* a login never fails because of this */ }
}
module.exports.uaLabel = uaLabel;
module.exports.pairKey = pairKey;
module.exports.ipKey = ipKey;
module.exports.MAX_FAILS = MAX_FAILS;
module.exports.MAX_IP_FAILS = MAX_IP_FAILS;
module.exports.LOCK_MS = LOCK_MS;
