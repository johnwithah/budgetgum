// ─────────────────────────────────────────────────────────────────────────────
// _auth.js — shared auth helpers.
//
// The underscore prefix tells Vercel "this is NOT an endpoint" — it won't be
// exposed at /api/_auth. It's just a library the other routes import.
//
// HOW THE SESSION WORKS
// ---------------------
// When you log in, the server creates a payload like {exp: 1234567890},
// base64-encodes it, and appends an HMAC signature computed with SESSION_SECRET.
// The result looks like:   eyJleHAiOjE3...==.9f2a4b8c1d...
//                          └── payload ──┘ └─ signature ─┘
//
// Anyone can READ the payload (it's just base64, not encryption). But nobody can
// FORGE one, because producing a valid signature requires SESSION_SECRET, which
// only lives on the server. If someone tampers with the payload — say, pushing
// the expiry out a year — the signature stops matching and we reject it.
//
// The cookie is set httpOnly, so browser JavaScript cannot read it at all.
// That's what makes it much safer than a token in localStorage.
//
// IDLE TIMEOUT (server-enforced)
// ------------------------------
// The payload also carries `seen` (last activity, ms) and `idle` (the auto-lock
// setting in minutes). A token unused for longer than `idle` minutes is dead,
// no matter what the browser thinks. The app slides it forward by POSTing to
// /api/session while you're actively using it.
//
// This used to be enforced only by a timer in the page. That timer can't run
// when iOS has killed the PWA, the tab was closed, or the browser restarted —
// and a fresh page load had no memory of the idle time — so a 30-day cookie
// let you straight back in. The page timer is still the fast, precise lock;
// this is the backstop that can't be skipped.
// ─────────────────────────────────────────────────────────────────────────────

const crypto = require('crypto');
const cookie = require('cookie');
const { kv } = require('@vercel/kv');
const { LOCK_MINUTES_KEY } = require('./_kv');

const COOKIE_NAME = 'bg_session';
const MAX_AGE_SECONDS = 60 * 60 * 24 * 30; // 30 days — absolute cap, and the life of a "Never lock" session
const DEFAULT_LOCK_MINUTES = 2;
// The page only refreshes `seen` every ~20s while you're active, so the
// server allows a little slack past the setting. The page's own timer still
// locks on the minute; this just keeps the backstop from firing early.
const GRACE_SECONDS = 30;

// The auto-lock setting, as last saved by the app (state.js mirrors it here).
// 0 means never. Anything unreadable falls back to the strict default.
async function getLockMinutes() {
  try {
    const m = await kv.get(LOCK_MINUTES_KEY);
    if (typeof m === 'number' && m >= 0 && m <= 1440) return m;
  } catch (err) {
    console.error('lock minutes read failed:', err.message);
  }
  return DEFAULT_LOCK_MINUTES;
}

function getSecret() {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error('SESSION_SECRET is not set');
  return secret;
}

// HMAC-SHA256 the payload with our secret. Same input + same secret = same output,
// always. Different secret = completely different output. That's what makes it
// unforgeable without the secret.
function sign(payloadB64) {
  return crypto
    .createHmac('sha256', getSecret())
    .update(payloadB64)
    .digest('hex');
}

// Build a signed session token. `exp` is kept from the original login when
// sliding an existing session forward, so activity can't extend it forever.
function createSessionToken(idleMinutes = DEFAULT_LOCK_MINUTES, exp = null) {
  const now = Date.now();
  const payload = { exp: exp || now + MAX_AGE_SECONDS * 1000, seen: now, idle: idleMinutes };
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${payloadB64}.${sign(payloadB64)}`;
}

// Verify a token: signature must match, it must not be expired, and it must
// not have sat idle past its lock window. Returns the payload, or null.
function readSessionToken(token) {
  if (!token || typeof token !== 'string') return null;

  const parts = token.split('.');
  if (parts.length !== 2) return false;

  const [payloadB64, providedSig] = parts;
  const expectedSig = sign(payloadB64);

  // timingSafeEqual instead of === to avoid a timing attack: a naive string
  // compare bails on the first mismatched character, so an attacker could learn
  // the signature byte-by-byte from response times. This always takes the same
  // amount of time regardless of where the mismatch is.
  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length) return null;
  if (!crypto.timingSafeEqual(a, b)) return null;

  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    const now = Date.now();
    if (typeof payload.exp !== 'number' || now > payload.exp) return null;   // expired
    // Tokens from before the idle timeout existed have no `seen` — they were
    // 30-day passes, so they're rejected and you sign in once more.
    if (typeof payload.seen !== 'number' || typeof payload.idle !== 'number') return null;
    if (payload.idle > 0 && now - payload.seen > payload.idle * 60000 + GRACE_SECONDS * 1000) return null;   // idle too long
    return payload;
  } catch {
    return null;
  }
}

function verifySessionToken(token) {
  return Boolean(readSessionToken(token));
}

// Serialize the Set-Cookie header for a session. With a lock window, the
// browser itself also drops the cookie once it lapses.
function sessionCookieHeader(token, idleMinutes = DEFAULT_LOCK_MINUTES) {
  return cookie.serialize(COOKIE_NAME, token, {
    httpOnly: true,   // JS cannot read this cookie. This is the important one.
    secure: true,     // HTTPS only.
    sameSite: 'lax',  // Not sent on cross-site requests — blunts CSRF.
    path: '/',
    maxAge: idleMinutes > 0 ? idleMinutes * 60 + GRACE_SECONDS : MAX_AGE_SECONDS,
  });
}

// A brand-new session (password or Face ID login), using the saved setting.
async function newSessionCookie() {
  const idle = await getLockMinutes();
  return sessionCookieHeader(createSessionToken(idle), idle);
}

// Slide a live session forward: you're still here. Returns the Set-Cookie
// header, or null if the session is already dead (then it stays dead).
async function touchSessionCookie(req) {
  let current;
  try { current = readSessionToken(cookie.parse(req.headers.cookie || '')[COOKIE_NAME]); }
  catch { current = null; }
  if (!current) return null;
  const idle = await getLockMinutes();
  return sessionCookieHeader(createSessionToken(idle, current.exp), idle);
}

// Serialize a Set-Cookie header that immediately expires the cookie (logout).
function clearCookieHeader() {
  return cookie.serialize(COOKIE_NAME, '', {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
  });
}

// Read the session cookie off an incoming request and check it.
function isAuthenticated(req) {
  try {
    const cookies = cookie.parse(req.headers.cookie || '');
    return verifySessionToken(cookies[COOKIE_NAME]);
  } catch {
    return false;
  }
}

// The guard every protected route calls first.
//
//   if (!requireAuth(req, res)) return;
//
// If it returns false it has ALREADY sent a 401, so the caller just returns.
function requireAuth(req, res) {
  if (isAuthenticated(req)) return true;
  res.status(401).json({ error: 'Not authenticated' });
  return false;
}

// Standard CORS/preflight boilerplate, shared so we don't repeat it 6 times.
// Note: no wildcard origin here. Credentials (cookies) can't be sent to a
// wildcard origin anyway, and we're same-origin, so we simply don't need CORS.
function handlePreflight(req, res) {
  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return true;
  }
  return false;
}

module.exports = {
  COOKIE_NAME,
  getLockMinutes,
  newSessionCookie,
  touchSessionCookie,
  createSessionToken,
  verifySessionToken,
  sessionCookieHeader,
  clearCookieHeader,
  isAuthenticated,
  requireAuth,
  handlePreflight,
};
