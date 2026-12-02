// ─────────────────────────────────────────────────────────────────────────────
// session.js — "am I logged in, and is a bank linked?"
//
// The frontend calls this on load to decide whether to show the lock screen or
// the app. Note what it does NOT return: the Plaid access token. The browser has
// no business knowing it. It only learns the boolean "a bank is connected."
//
// `passkey` (whether Face ID unlock is set up) is answered even when signed
// out — the lock screen needs it to decide whether to offer the Face ID button.
// It's a yes/no about this one-person app, not anything worth hiding.
//
// POST is the activity heartbeat: while you're using the app it slides the
// session's idle timer forward (see the idle timeout in _auth.js). A GET never
// does — just reopening the app must not count as being there.
// ─────────────────────────────────────────────────────────────────────────────

const { kv } = require('@vercel/kv');
const { isAuthenticated, touchSessionCookie, handlePreflight } = require('./_auth');
const { ACCESS_TOKEN_KEY, PASSKEYS_KEY } = require('./_kv');

async function hasPasskey() {
  try { return ((await kv.get(PASSKEYS_KEY)) || []).length > 0; } catch { return false; }
}

module.exports = async (req, res) => {
  if (handlePreflight(req, res)) return;

  if (req.method === 'POST') {
    const header = await touchSessionCookie(req);
    if (!header) return res.status(401).json({ authenticated: false });
    res.setHeader('Set-Cookie', header);
    return res.status(200).json({ authenticated: true });
  }

  if (!isAuthenticated(req)) {
    return res.status(200).json({ authenticated: false, bankConnected: false, passkey: await hasPasskey() });
  }

  let bankConnected = false;
  try {
    const token = await kv.get(ACCESS_TOKEN_KEY);
    bankConnected = Boolean(token);
  } catch (err) {
    console.error('session kv.get failed:', err.message);
    // Fail closed on the bank flag — if we can't reach KV, don't claim connected.
  }

  res.status(200).json({ authenticated: true, bankConnected, passkey: await hasPasskey() });
};
