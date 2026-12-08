// ═════════════════════════════════════════════════════════════════════════════
// Demo mode — the whole backend, faked inside the browser.
//
// The demo build (REACT_APP_DEMO=1) installs this before the app renders. It
// answers every /api/* request the app makes from localStorage, so the real UI
// and the real money engine run unchanged, but nothing ever leaves the page:
// no login server, no Redis, no Plaid, no bank. Each visitor gets a private
// copy that lives only in their own browser.
// ═════════════════════════════════════════════════════════════════════════════

import { buildSeed, DEMO_ACCOUNT, SYNC_POOL, ymd } from "./seed";

const K = {
  state: "seal_demo_state_v1",
  bank: "seal_demo_bank_v1",
  meta: "seal_demo_meta_v1",
};

const read = (k, fallback) => {
  try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
};
const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

function ensureSeeded() {
  if (read(K.state, null)) return;
  const { state, bank } = buildSeed();
  write(K.state, state);
  write(K.bank, bank);
  write(K.meta, { signedIn: true, bankConnected: true, balance: 4212.4, poolIndex: 0 });
}

export function resetDemo() {
  [K.state, K.bank, K.meta, "bg_cache_v2"].forEach(k => { try { localStorage.removeItem(k); } catch {} });
}

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const off = what => json(400, { error: `${what} is turned off in the demo` });

function bankSync() {
  const meta = read(K.meta, {});
  if (!meta.bankConnected) return json(400, { error: "No bank connected", code: "NO_BANK" });
  const bank = read(K.bank, []);
  const t = new Date();

  // Two or three new purchases since the last sync, drawn in order from the pool.
  const n = 2 + (meta.poolIndex % 2);
  const fresh = [];
  for (let i = 0; i < n; i++) {
    const [desc, amount, category] = SYNC_POOL[(meta.poolIndex + i) % SYNC_POOL.length];
    fresh.push({
      id: `demo-sync-${Date.now().toString(36)}-${i}`, desc, amount, date: ymd(t), category,
      logo: null, website: null, pending: false, type: "bank",
    });
  }
  meta.poolIndex += n;
  meta.balance = Math.round((meta.balance - fresh.reduce((s, x) => s + x.amount, 0)) * 100) / 100;
  write(K.bank, [...fresh, ...bank]);
  write(K.meta, meta);

  return json(200, {
    transactions: [...fresh, ...bank],
    accounts: [DEMO_ACCOUNT(meta.balance)],
    since: ymd(t),
    refresh: null,
    balanceLive: true,
  });
}

async function handle(path, init) {
  const method = (init?.method || "GET").toUpperCase();
  let body = {};
  try { body = init?.body ? JSON.parse(init.body) : {}; } catch {}
  const meta = read(K.meta, {});

  switch (path) {
    case "/api/session":
      // POST is the idle heartbeat; GET asks "am I signed in?"
      if (method === "POST") return json(meta.signedIn ? 200 : 401, { ok: meta.signedIn });
      return json(200, { authenticated: !!meta.signedIn, bankConnected: !!meta.bankConnected, passkey: false });

    case "/api/login":
      write(K.meta, { ...meta, signedIn: true });   // any password works in the demo
      return json(200, { ok: true });

    case "/api/logout":
      write(K.meta, { ...meta, signedIn: false });
      return json(200, { ok: true });

    case "/api/state":
      if (method === "GET") return json(200, read(K.state, {}));
      write(K.state, body);
      return json(200, { ok: true, updatedAt: new Date().toISOString() });

    case "/api/get_transactions":
      return bankSync();

    case "/api/disconnect_bank":
      write(K.meta, { ...meta, bankConnected: false });
      return json(200, { ok: true });

    case "/api/create_link_token":
    case "/api/exchange_public_token":
      return off("Linking a real bank");

    case "/api/push":
      if (method === "GET") return json(200, { configured: false, publicKey: null, devices: 0 });
      return off("Push notifications");

    case "/api/passkey":
      return off("Face ID sign-in");

    default:
      return json(404, { error: "Not in the demo" });
  }
}

export function installDemo() {
  ensureSeeded();
  const realFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input?.url || "";
    const path = url.startsWith("/") ? url.split("?")[0] : (() => {
      try { const u = new URL(url); return u.origin === window.location.origin ? u.pathname : ""; } catch { return ""; }
    })();
    if (path.startsWith("/api/")) {
      // A short delay so loading states and the sync spinner behave like the real app.
      return new Promise(r => setTimeout(r, 250)).then(() => handle(path, init));
    }
    return realFetch(input, init);
  };
}
