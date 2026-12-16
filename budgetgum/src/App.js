import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { usePlaidLink } from "react-plaid-link";
import { startRegistration, startAuthentication, browserSupportsWebAuthn } from "@simplewebauthn/browser";
import { useCloudState, EMPTY_STATE, clearCache } from "./useCloudState";
import {
  TYPES, TYPE_META, isBill, hasTarget,
  activeDueDate, periodLabel,
  lockDate, isLocked, isPaid, paidThisPeriod, periodKey, paymentHistory,
  spentThisMonth, targetAmount, suggestedPayment, progress, scheduleVariance, promoRisk, promoPlan,
  spentInMonth,
  billAmountStats, amountDrift, periodDueFor, periodDueForTx, dueDateOptions,
  safeToSpend, shortfall, upcomingLocks, buildAlerts, overdueInfo,
  matchEnvelope, normalizeMerchant,
  allocationsOf, splitsForEnvelope, matchSplit, incomeAmount,
  owedToYou, owedStatus, oldestOpenOwed, noteActive, noteSummary,
  isShared, shareCovers, shareStatuses, suggestShareSplit, shareBreakdown,
  incomeByMonth, incomeBySource, incomeByWeek, incomeStats, incomeTransactions,
  monthlyExpenses, perPaycheck, PAY_FREQUENCIES, suggestedBudget, billCalendar, weeklyPlan, weekStartOf,
  money, daysBetween, startOfDay, DOW,
} from "./engine";

const api = (path, body) =>
  fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: body ? JSON.stringify(body) : undefined,
  });

const COLORS = ["#30d158","#0a84ff","#ffd60a","#bf5af2","#ff375f","#ff9f0a","#64d2ff","#5e5ce6","#ff6961","#34c759"];

// ═════════════════════════════════════════════════════════════════════════════
function LockScreen({ onUnlock, passkey }) {
  const [pw, setPw] = useState(""); const [err, setErr] = useState(null); const [busy, setBusy] = useState(false);
  const faceId = passkey && browserSupportsWebAuthn();

  // Face ID / Touch ID: the server sends a one-time challenge, the device signs
  // it after the biometric check, the server verifies and sets the session.
  async function unlockWithPasskey() {
    if (busy) return;
    setBusy(true); setErr(null);
    try {
      const o = await api("/api/passkey", { action: "login-options" });
      if (!o.ok) throw new Error((await o.json().catch(()=>({}))).error || "Face ID unavailable");
      const response = await startAuthentication({ optionsJSON: await o.json() });
      const r = await api("/api/passkey", { action: "login-verify", response });
      if (r.ok) { onUnlock(); return; }
      setErr((await r.json().catch(()=>({}))).error || "Face ID check failed");
    } catch (e) {
      // Cancelling the Face ID sheet isn't an error worth shouting about.
      if (e?.name !== "NotAllowedError" && e?.name !== "AbortError") setErr(e.message || "Face ID failed");
    }
    setBusy(false);
  }

  async function submit() {
    if (!pw || busy) return;
    setBusy(true); setErr(null);
    try {
      const r = await api("/api/login", { password: pw });
      if (r.ok) { setPw(""); onUnlock(); }
      else { const d = await r.json().catch(()=>({})); setErr(d.error || "Incorrect password"); }
    } catch { setErr("Connection failed"); }
    setBusy(false);
  }
  return (
    <div style={{fontFamily:"-apple-system,'SF Pro Display',sans-serif",background:"#000",minHeight:"100vh",color:"#fff",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",padding:"0 32px",maxWidth:430,margin:"0 auto"}}>
      <style>{`*{box-sizing:border-box;margin:0;padding:0}input::placeholder{color:#48484a}
        @keyframes shake{0%,100%{transform:translateX(0)}25%{transform:translateX(-6px)}75%{transform:translateX(6px)}}.shake{animation:shake .3s}`}</style>
      <div style={{fontSize:64,marginBottom:20}}>🍬</div>
      <div style={{fontSize:32,fontWeight:700,letterSpacing:"-1.2px",marginBottom:6}}>Budgetgum</div>
      <div style={{fontSize:15,color:"#636366",marginBottom:36}}>{process.env.REACT_APP_DEMO === "1" ? "Demo: type any password to unlock" : faceId ? "Unlock with Face ID or your password" : "Enter your password to unlock"}</div>
      {faceId && (
        <button onClick={unlockWithPasskey} disabled={busy}
          style={{background:"#c5f135",color:"#000",border:"none",borderRadius:14,padding:16,width:"100%",fontFamily:"inherit",fontSize:17,fontWeight:600,cursor:"pointer",marginBottom:22,opacity:busy?.4:1}}>
          {busy ? "Unlocking…" : "Unlock with Face ID"}
        </button>
      )}
      <input type="password" value={pw} autoFocus={!faceId} onChange={e=>{setPw(e.target.value);setErr(null);}}
        onKeyDown={e=>e.key==="Enter"&&submit()} placeholder="Password" className={err?"shake":""}
        style={{background:"#1c1c1e",border:err?"1px solid #ff375f":"1px solid #2c2c2e",color:"#fff",borderRadius:14,padding:"16px 18px",width:"100%",fontFamily:"inherit",fontSize:17,outline:"none",marginBottom:12}}/>
      {err && <div style={{color:"#ff375f",fontSize:14,marginBottom:12}}>{err}</div>}
      <button onClick={submit} disabled={busy||!pw}
        style={{background:faceId?"#2c2c2e":"#c5f135",color:faceId?"#fff":"#000",border:"none",borderRadius:14,padding:16,width:"100%",fontFamily:"inherit",fontSize:17,fontWeight:600,cursor:"pointer",opacity:(busy||!pw)?.4:1}}>
        {busy?"Unlocking…":"Unlock"}
      </button>
    </div>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
function PlaidButton({ onLinked, onError, label = "🏦  Connect Your Bank" }) {
  const [linkToken, setLinkToken] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api("/api/create_link_token").then(async r => {
      const d = await r.json();
      if (!r.ok) throw new Error(d.plaid?.error_code || d.error || "Failed");
      setLinkToken(d.link_token);
    }).catch(e => onError?.(e.message));
  }, [onError]);
  const { open, ready } = usePlaidLink({
    token: linkToken,
    onSuccess: async (public_token) => {
      setBusy(true);
      try {
        const r = await api("/api/exchange_public_token", { public_token });
        if (!r.ok) { const d = await r.json().catch(()=>({})); throw new Error(d.plaid?.error_code || d.error); }
        onLinked();
      } catch (e) { onError?.(e.message); }
      setBusy(false);
    },
  });
  return (
    <button className="btn-green" onClick={()=>open()} disabled={!ready||busy} style={{opacity:(!ready||busy)?.5:1}}>
      {busy?"Linking…":!ready?"Loading…":label}
    </button>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
export default function App() {
  const [authState, setAuthState] = useState("checking");
  const [bankConnected, setBankConnected] = useState(false);
  const [hasPasskey, setHasPasskey] = useState(false);   // Face ID unlock set up

  // ── THE BIG CHANGE ────────────────────────────────────────────────────────
  // One state object, living on the server. Every device reads the same row.
  // localStorage is now just a cache so the app renders instantly offline.
  const [state, setState, syncStatus, saveNow, stateReady] = useCloudState(authState === "unlocked");
  const { transactions, accounts, unmapped } = state;
  // Archived envelopes stay in state (so their notes and transactions are kept)
  // but drop out of everything live: lists, auto-matching, funding, alerts.
  // `envelopes` is the ACTIVE set — almost every call site wants that. Use
  // `allEnvelopes` only where an archived envelope must still resolve by id
  // (naming a transaction that was paid to it, opening its archived detail).
  const allEnvelopes = state.envelopes;
  const envelopes = useMemo(() => allEnvelopes.filter(e => !e.archivedAt), [allEnvelopes]);
  const archivedEnvelopes = useMemo(
    () => allEnvelopes.filter(e => e.archivedAt).sort((a, b) => (a.archivedAt < b.archivedAt ? 1 : -1)),
    [allEnvelopes]
  );

  // Thin wrappers so every existing call site still reads naturally.
  const setEnvelopes    = useCallback(u => setState(s => ({...s, envelopes:    typeof u==="function" ? u(s.envelopes)    : u})), [setState]);
  const setAccounts     = useCallback(u => setState(s => ({...s, accounts:     typeof u==="function" ? u(s.accounts)     : u})), [setState]);

  const [tab, setTab] = useState("home");
  const [syncing, setSyncing] = useState(false);
  const [toast, setToast] = useState(null);
  const [editEnv, setEditEnv] = useState(null);
  const [detailEnv, setDetailEnv] = useState(null);
  const [fundEnv, setFundEnv] = useState(null);
  const [mapTx, setMapTx] = useState(null);
  const [splitTx, setSplitTx] = useState(null);     // a deposit being split across bills
  const [txDetail, setTxDetail] = useState(null);   // a sorted transaction being viewed/edited
  const [activityView, setActivityView] = useState("all");   // all | income
  const [insightsView, setInsightsView] = useState("monthly");   // monthly | spending | debt | goals | income
  const [settings, setSettings] = useState(false);
  const [showArchive, setShowArchive] = useState(false);

  const checkingBalance = useMemo(
    () => (accounts||[]).filter(a => a.type === "depository" && a.subtype !== "savings")
                        .reduce((s,a) => s + (a.available ?? a.balance ?? 0), 0),
    [accounts]
  );

  // The floor on imported bank data. Periods older than this can't be judged
  // paid or missed, so every "is this settled?" question gets it passed in.
  const dataSince = state.importSince || "2026-07-14";

  const sts    = safeToSpend(envelopes, checkingBalance);
  const alerts = useMemo(() => buildAlerts(envelopes, transactions, checkingBalance, dataSince), [envelopes, transactions, checkingBalance, dataSince]);
  const locks  = useMemo(() => upcomingLocks(envelopes, transactions, 7, dataSince), [envelopes, transactions, dataSince]);
  const owed   = useMemo(() => owedToYou(envelopes, transactions, dataSince), [envelopes, transactions, dataSince]);
  const bills  = envelopes.filter(e => isBill(e.type));
  const debts  = envelopes.filter(e => e.type === TYPES.DEBT);
  const goals  = envelopes.filter(e => e.type === TYPES.GOAL);

  // ── Home is a "where should my money go?" screen ──────────────────────────
  // Spending envelopes (the discretionary ones) go up top; then the bills that
  // are actually asking for money right now: due within 14 days AND not yet
  // fully funded. Fully-funded or far-off bills drop off Home (handled) but
  // still live in the Bills tab.
  const spendingEnvelopes = useMemo(
    () => envelopes.filter(e => e.type === TYPES.SPENDING),
    [envelopes]
  );
  const upcomingUnfundedBills = useMemo(() => {
    return envelopes
      .filter(e => isBill(e.type))
      .filter(e => !isPaid(e, transactions, dataSince))
      .filter(e => shortfall(e, transactions, dataSince) > 0)   // not fully funded
      .map(e => {
        // The ACTIVE period's due date, so an unsettled October bill keeps
        // asking for money here instead of quietly becoming a November bill.
        const due = activeDueDate(e, transactions, dataSince);
        return { env: e, due, days: due ? daysBetween(new Date(), due) : 999 };
      })
      .filter(x => x.days <= 14)
      .sort((a, b) => a.days - b.days);
  }, [envelopes, transactions, dataSince]);

  function showToast(m) { setToast(m); setTimeout(()=>setToast(null), 3200); }

  const checkSession = useCallback(async () => {
    try {
      const r = await fetch("/api/session", { credentials: "same-origin" });
      const d = await r.json();
      setAuthState(d.authenticated ? "unlocked" : "locked");
      setBankConnected(Boolean(d.bankConnected));
      setHasPasskey(Boolean(d.passkey));
    } catch { setAuthState("locked"); }
  }, []);
  useEffect(() => { checkSession(); }, [checkSession]);

  // ── Auto-fund on lock day ─────────────────────────────────────────────────
  // A lock date arriving is a TIME event, not a state change — nothing in React
  // re-renders just because the clock rolled past it. The old version only
  // watched envelope/transaction COUNTS, so it fired on app open and basically
  // never again: toggling autopay, editing an amount, or a balance arriving
  // from the bank all left it asleep.
  //
  // Now it watches what the decision actually depends on, and ticks once a
  // minute so a lock that lands while the app is open is caught immediately.
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick(n => n + 1), 60000);
    return () => clearInterval(t);
  }, []);

  // A fingerprint of every input to the auto-fund decision. When any of it
  // moves, the effect re-evaluates.
  const autofundKey = useMemo(() =>
    envelopes
      .filter(e => e.autopay && isBill(e.type))
      .map(e => [
        e.id,
        e.funded || 0,
        targetAmount(e, periodKey(e, transactions, dataSince)),
        isLocked(e, transactions, dataSince) ? 1 : 0,
        isPaid(e, transactions, dataSince) ? 1 : 0,
      ].join(":"))
      .join("|"),
    [envelopes, transactions, dataSince]
  );

  useEffect(() => {
    if (authState !== "unlocked" || !envelopes.length) return;

    let available = sts;
    let changed = false;
    let fundedTotal = 0;

    const next = envelopes.map(env => {
      if (!env.autopay || !isBill(env.type)) return env;
      if (isPaid(env, transactions, dataSince)) return env;
      if (!isLocked(env, transactions, dataSince)) return env;
      const need = targetAmount(env, periodKey(env, transactions, dataSince)) - (env.funded || 0);
      if (need <= 0.005) return env;                    // already covered
      const grab = Math.min(need, Math.max(0, available));
      if (grab <= 0.005) return env;                    // nothing spare to give
      available -= grab;
      fundedTotal += grab;
      changed = true;
      return { ...env, funded: (env.funded || 0) + grab };
    });

    if (changed) {
      setEnvelopes(next);
      showToast(`Auto-funded ${money(fundedTotal)} for locked bills`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authState, autofundKey, sts, tick]);

  // ── Sync with bank ────────────────────────────────────────────────────────
  // A normal Sync also asks Plaid to re-check the bank (throttled server-side),
  // since Plaid otherwise only looks a few times a day. That refresh lands a
  // minute or two later, so we follow up with quiet syncs that only speak up if
  // they find something. `opts` may be a click event — only `followUp: true`
  // counts.
  const followUps = useRef([]);
  const syncBank = useCallback(async (opts) => {
    const followUp = opts?.followUp === true;
    if (!followUp) setSyncing(true);
    try {
      // Only import transactions on/after this date, so old history doesn't
      // backfill into envelopes you just created. Defaults to July 14, 2026.
      const since = state.importSince || "2026-07-14";
      const r = await api("/api/get_transactions", { since, refresh: !followUp });
      if (r.status === 401) { setAuthState("locked"); setSyncing(false); return; }
      const d = await r.json();
      if (followUp && !r.ok) return;
      if (!r.ok) {
        if (d.code === "RELINK") { setBankConnected(false); showToast("Bank needs re-linking"); }
        else if (d.code === "NO_BANK") { setBankConnected(false); showToast("No bank connected"); }
        else showToast(d.plaid?.error_code || "Sync failed");
        setSyncing(false); return;
      }

      const seen = new Set(transactions.map(t => t.id));
      const ignored = new Set(state.ignored || []);
      const fresh = (d.transactions || [])
        .filter(t => !seen.has(t.id) && !t.pending)
        .filter(t => !ignored.has(t.id))   // deleted transactions never come back
        .filter(t => t.date >= since);     // backstop: never import before the cutoff

      const matched = [], needsAssign = [], deposits = [];
      fresh.forEach(t => {
        if (t.amount <= 0) {
          // A credit. Is it a refund from somewhere you spend, or income?
          // We can't know from the transaction itself — but if its merchant
          // matches an envelope you've already taught, a refund is the far more
          // likely story, so we ask instead of assuming.
          const envId = matchEnvelope(t, envelopes);
          const looksLikeRefund = Boolean(envId) &&
            envelopes.find(e => e.id === envId)?.type === TYPES.SPENDING;
          if (looksLikeRefund) needsAssign.push({ ...t, likelyRefund: true, suggestedEnvelopeId: envId });
          // A sender you've split before (a roommate's Apple Cash) — ask how to
          // split it rather than calling it income.
          else if (matchSplit(t, envelopes)) needsAssign.push({ ...t, likelySplit: true });
          else deposits.push({ ...t, envelopeId: null, kind: "deposit" });
          return;
        }
        const envId = matchEnvelope(t, envelopes);
        if (envId) matched.push({ ...t, envelopeId: envId });
        else needsAssign.push(t);
      });

      // Recorded immediately: matched outflows + deposits. Only unmatched
      // outflows go to the sort queue.
      const recorded = [...matched, ...deposits];

      // One atomic state update — keeps the server write consistent.
      setState(s => {
        const allTx = recorded.length ? [...recorded, ...s.transactions] : s.transactions;
        let nextEnvelopes = matched.length
          ? s.envelopes.map(env => applyPayments(env, matched.filter(t => t.envelopeId === env.id)))
          : s.envelopes;

        // Variable bills with auto-update on re-learn their reserve amount from
        // the payment that just cleared. Computed against the full transaction
        // list so the new payment is included.
        nextEnvelopes = nextEnvelopes.map(env => {
          if (!env.autoAmount || env.type !== TYPES.RECURRING) return env;
          const stats = billAmountStats(env, allTx);
          if (!stats || !stats.enough) return env;
          if (Math.abs(stats.suggested - (env.billAmount || 0)) < 0.01) return env;
          return { ...env, billAmount: stats.suggested };
        });

        // Adopt merchant branding from Plaid the first time we see it. Only
        // fills empty fields — anything you set by hand is never overwritten,
        // and `logoChosen` (set whenever you pick an icon yourself, emoji
        // included) keeps a cleared logo from coming back on the next sync.
        // Spending envelopes are skipped: they span many stores, so one
        // merchant's logo would be wrong for the whole category.
        nextEnvelopes = nextEnvelopes.map(env => {
          if (env.logoUrl || env.website || env.logoChosen || env.type === TYPES.SPENDING) return env;
          const hit = matched.find(t => t.envelopeId === env.id && (t.logo || t.website));
          if (!hit) return env;
          return { ...env, logoUrl: hit.logo || env.logoUrl, website: hit.website || env.website };
        });

        return {
          ...s,
          accounts: d.accounts || [],
          transactions: allTx,
          envelopes: nextEnvelopes,
          unmapped: needsAssign.length ? [...needsAssign, ...s.unmapped] : s.unmapped,
          lastSync: new Date().toISOString(),
        };
      });

      const inflowNote = deposits.length ? `, ${deposits.length} deposit${deposits.length>1?"s":""}` : "";
      const refreshing = d.refresh?.status === "requested";
      if (!followUp || fresh.length)
        showToast(`Synced — ${fresh.length} new${inflowNote}${refreshing ? ". Checking your bank for newer…" : ""}`);
      if (refreshing) {
        followUps.current.forEach(clearTimeout);
        followUps.current = [60000, 180000].map(ms =>
          setTimeout(() => syncRef.current?.({ followUp: true }), ms));
      }
    } catch { if (!followUp) showToast("Sync failed"); }
    setSyncing(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transactions, envelopes, setState, state.importSince, state.ignored]);

  // Follow-up syncs run from a timer, so they must call the LATEST syncBank —
  // a stale one would compare against an old transaction list and re-import
  // what the first sync already added.
  const syncRef = useRef(syncBank);
  syncRef.current = syncBank;
  useEffect(() => () => followUps.current.forEach(clearTimeout), []);

  // ── The release mechanic ──────────────────────────────────────────────────
  // Applying a payment to an envelope: a debt balance drops, a goal grows, and
  // for a bill the funded amount settles to 0 (unused reservation released).
  //
  // BILLS/DEBTS/GOALS only act on outflows — a refund shouldn't un-pay a bill.
  // SPENDING envelopes net both directions: a refund puts money back where you
  // spent it, which is the whole point of assigning it there.
  function applyPayments(env, payments) {
    if (!payments.length) return env;

    if (env.type === TYPES.SPENDING) {
      const net = payments.reduce((s,t) => s + t.amount, 0);   // outflow +, refund −
      return { ...env, funded: Math.max(0, (env.funded || 0) - net) };
    }

    const outflows = payments.filter(t => t.amount > 0);
    if (!outflows.length) return env;
    const total = outflows.reduce((s,t) => s + t.amount, 0);
    let next = { ...env };
    if (env.type === TYPES.DEBT)      next.currentBalance = Math.max(0, (env.currentBalance || 0) - total);
    else if (env.type === TYPES.GOAL) next.currentBalance = (env.currentBalance || 0) + total;
    // Release only what this payment consumed — any surplus you funded ahead
    // of the bill (a deliberate buffer toward next period) survives.
    if (isBill(env.type)) next.funded = Math.max(0, (env.funded || 0) - total);
    return next;
  }

  // ── The MIRROR of applyPayments ────────────────────────────────────────────
  // Undoing a payment has to reverse exactly what applying it did, or balances
  // drift silently. A debt balance goes back UP, a goal comes back DOWN, and a
  // bill's funded amount goes back UP by the same `total` that applyPayments
  // subtracted — an exact reversal, since the subtraction was non-lossy.
  function unapplyPayments(env, payments) {
    if (!payments.length) return env;

    if (env.type === TYPES.SPENDING) {
      const net = payments.reduce((s,t) => s + t.amount, 0);
      return { ...env, funded: Math.max(0, (env.funded || 0) + net) };
    }

    const outflows = payments.filter(t => t.amount > 0);
    if (!outflows.length) return env;
    const total = outflows.reduce((s,t) => s + t.amount, 0);
    let next = { ...env };
    if (env.type === TYPES.DEBT)      next.currentBalance = (env.currentBalance || 0) + total;
    else if (env.type === TYPES.GOAL) next.currentBalance = Math.max(0, (env.currentBalance || 0) - total);
    // Clear any manual "paid" override for this period — removing the payment
    // means it may no longer be paid, and isPaid() will recompute from what's left.
    if (isBill(env.type)) {
      next.manualPaidPeriod = null;
      next.funded = (env.funded || 0) + total;
    }
    return next;
  }

  // Move a sorted transaction to a different envelope: reverse it off the old
  // one, apply it to the new one, relabel it.
  function moveTransaction(tx, newEnvId) {
    if (tx.envelopeId === newEnvId) { setTxDetail(null); return; }
    setState(s => ({
      ...s,
      transactions: s.transactions.map(t => t.id === tx.id ? { ...t, envelopeId: newEnvId } : t),
      envelopes: s.envelopes.map(e => {
        if (e.id === tx.envelopeId) return unapplyPayments(e, [tx]);
        if (e.id === newEnvId)      return applyPayments(e, [{ ...tx, envelopeId: newEnvId }]);
        return e;
      }),
    }));
    setTxDetail(null);
    showToast("Moved");
  }

  // Re-queue: reverse effects, pull it out of sorted, drop it back in the queue
  // to be sorted again.
  function requeueTransaction(tx) {
    setState(s => ({
      ...s,
      transactions: s.transactions.filter(t => t.id !== tx.id),
      unmapped: [{ ...tx, envelopeId: null }, ...s.unmapped],
      envelopes: s.envelopes.map(e => e.id === tx.envelopeId ? unapplyPayments(e, [tx]) : e),
    }));
    setTxDetail(null);
    showToast("Sent back to sort queue");
  }

  // Delete: reverse effects, remove it, and remember its id so the next bank
  // sync won't re-import it. (It's still in your real bank feed, so without the
  // ignore-list it would silently come back.)
  function deleteTransaction(tx) {
    setState(s => ({
      ...s,
      transactions: s.transactions.filter(t => t.id !== tx.id),
      unmapped: s.unmapped.filter(t => t.id !== tx.id),
      ignored: [...(s.ignored || []), tx.id],
      envelopes: applySplit(
        s.envelopes.map(e => e.id === tx.envelopeId ? unapplyPayments(e, [tx]) : e),
        allocationsOf(s.transactions.find(t => t.id === tx.id) || tx), -1),
    }));
    setTxDetail(null);
    showToast("Deleted — won't return on sync");
  }

  // ── Split deposits ────────────────────────────────────────────────────────
  // One incoming transfer divided across bills — a roommate's share of rent and
  // electric. Shares marked `funds` go into that envelope's funded amount;
  // the rest are just recorded (see allocationsOf in engine.js). Applying with
  // sign −1 is the exact reversal, so re-splitting, removing a split, or
  // deleting the deposit never leaves funded amounts drifted.
  function applySplit(envs, allocations, sign) {
    return envs.map(e => {
      const delta = allocations
        .filter(a => a.envelopeId === e.id && a.funds)
        .reduce((sum, a) => sum + a.amount, 0);
      return delta ? { ...e, funded: Math.max(0, (e.funded || 0) + sign * delta) } : e;
    });
  }

  function splitCredit(tx, allocations, remember) {
    const clean = allocations.filter(a => a.amount > 0.005);
    const pattern = remember ? normalizeMerchant(tx.desc) : null;
    setState(s => {
      const existing = s.transactions.find(t => t.id === tx.id);
      let envs = existing ? applySplit(s.envelopes, allocationsOf(existing), -1) : s.envelopes;
      envs = applySplit(envs, clean, +1);
      if (pattern) {
        envs = envs.map(e => clean.some(a => a.envelopeId === e.id) && !(e.splitPatterns || []).includes(pattern)
          ? { ...e, splitPatterns: [...(e.splitPatterns || []), pattern] } : e);
      }
      const next = {
        ...(existing || tx), envelopeId: null, kind: "deposit",
        likelyRefund: undefined, likelySplit: undefined, suggestedEnvelopeId: undefined,
        allocations: clean.length ? clean : undefined,
      };
      return {
        ...s,
        envelopes: envs,
        unmapped: s.unmapped.filter(t => t.id !== tx.id),
        transactions: existing ? s.transactions.map(t => t.id === tx.id ? next : t) : [next, ...s.transactions],
      };
    });
    setSplitTx(null); setMapTx(null); setTxDetail(null);
    const funded = clean.filter(a => a.funds).reduce((sum, a) => sum + a.amount, 0);
    showToast(!clean.length ? "Counted as income"
      : `Split across ${clean.length} bill${clean.length === 1 ? "" : "s"}${funded ? ` — ${money(funded)} funded` : ""}`);
  }

  function fund(envId, amount) {
    if (amount <= 0) return;
    if (amount > sts) { showToast("Not enough safe to spend"); return; }
    setEnvelopes(p => p.map(e => e.id === envId ? { ...e, funded: (e.funded||0) + amount } : e));
    showToast(`Funded ${money(amount)}`);
  }
  function unfund(envId, amount) {
    const env = envelopes.find(e => e.id === envId);
    if (!env) return;
    if (isLocked(env, transactions, dataSince)) { showToast("🔒 Locked — autopay is in flight"); return; }
    const take = Math.min(amount, env.funded || 0);
    setEnvelopes(p => p.map(e => e.id === envId ? { ...e, funded: (e.funded||0) - take } : e));
    showToast(`Released ${money(take)}`);
  }

  // A shared bill starts counting from the period that's active when you turn
  // it on — earlier months were settled however they were settled.
  function stampShareSince(next) {
    if (!next.shared || next.shared.since) return next;
    return { ...next, shared: { ...next.shared, since: periodKey(next, transactions, dataSince) || null } };
  }

  function saveEnvelope(data) {
    if (data.id) {
      setEnvelopes(p => p.map(e => {
        if (e.id !== data.id) return e;
        const next = { ...e, ...data };
        // Switched into a debt: start payoff tracking from today's balance.
        if (data.type === TYPES.DEBT && e.type !== TYPES.DEBT) {
          next.originalBalance = data.currentBalance;
          next.startDate = new Date().toISOString().split("T")[0];
        }
        return stampShareSince(next);
      }));
      showToast("Envelope updated");
    } else {
      // createdAt is the floor for "was this period missed?" — a bill added
      // today was not missed last month. See `dataFloor` in engine.js.
      const created = { ...data, id: `env_${Date.now()}`, createdAt: new Date().toISOString().split("T")[0],
                        funded: 0, matchPatterns: data.matchPatterns || [] };
      if (data.type === TYPES.DEBT) {
        created.originalBalance = data.currentBalance;
        created.startDate = new Date().toISOString().split("T")[0];
      }
      setEnvelopes(p => [...p, stampShareSince(created)]);
      showToast("Envelope created");
    }
    setEditEnv(null);
  }

  // Set spending budgets from the suggestions in Insights → Spending.
  // `budgets` maps envelope id → new monthlyBudget.
  function setBudgets(budgets) {
    const ids = Object.keys(budgets);
    if (!ids.length) return;
    setEnvelopes(p => p.map(e => budgets[e.id] != null ? { ...e, monthlyBudget: budgets[e.id] } : e));
    showToast(ids.length === 1 ? "Budget updated" : `${ids.length} budgets updated`);
  }

  function deleteEnvelope(id) {
    const env = allEnvelopes.find(e => e.id === id);
    if (env && isLocked(env, transactions, dataSince)) { showToast("🔒 Can't delete — autopay locked"); return; }
    setState(s => ({
      ...s,
      envelopes: s.envelopes.filter(e => e.id !== id),
      transactions: s.transactions.map(t => t.envelopeId === id ? { ...t, envelopeId: null } : t),
    }));
    setDetailEnv(null);
    showToast("Envelope deleted");
  }

  // ── Archive ───────────────────────────────────────────────────────────────
  // A finished envelope (a paid-off debt, a one-time bill) goes to the archive
  // with its notes and transactions intact. Whatever was still set aside goes
  // back to Safe to Spend — an archived envelope reserves nothing, and it no
  // longer auto-matches new bank transactions. Restore puts it back exactly
  // as it was, minus that released funding.
  function archiveEnvelope(id) {
    const env = envelopes.find(e => e.id === id);
    if (!env) return;
    if (isLocked(env, transactions, dataSince)) { showToast("🔒 Can't archive — autopay locked"); return; }
    const released = env.funded || 0;
    setEnvelopes(p => p.map(e => e.id === id
      ? { ...e, archivedAt: new Date().toISOString().split("T")[0], funded: 0 } : e));
    setDetailEnv(null);
    showToast(released > 0.005 ? `Archived — ${money(released)} back to safe to spend` : "Archived");
  }

  function restoreEnvelope(id) {
    setEnvelopes(p => p.map(e => e.id === id ? { ...e, archivedAt: undefined } : e));
    setDetailEnv(null);
    showToast("Restored");
  }

  function assignTx(tx, envId, remember) {
    const assigned = { ...tx, envelopeId: envId };
    setState(s => {
      const allTx = [assigned, ...s.transactions];
      return {
        ...s,
        transactions: allTx,
        unmapped: s.unmapped.filter(t => t.id !== tx.id),
        envelopes: s.envelopes.map(e => {
          if (e.id !== envId) return e;
          let next = applyPayments(e, [assigned]);
          if (remember) {
            const pattern = normalizeMerchant(tx.desc);
            if (pattern && !(next.matchPatterns||[]).includes(pattern)) {
              next.matchPatterns = [...(next.matchPatterns||[]), pattern];
            }
          }
          // Re-learn the reserve amount if this bill tracks itself.
          if (next.autoAmount && next.type === TYPES.RECURRING) {
            const stats = billAmountStats(next, allTx);
            if (stats && stats.enough) next = { ...next, billAmount: stats.suggested };
          }
          return next;
        }),
      };
    });
    setMapTx(null);
    showToast(remember ? "Assigned — will auto-match next time" : "Assigned");
  }

  // Adopt the learned amount for a variable bill.
  function updateBillAmount(env, amount) {
    setEnvelopes(p => p.map(e => e.id === env.id ? { ...e, billAmount: amount } : e));
    showToast(`Updated to ${money(amount)}`);
  }

  // When on, the reserve amount re-learns itself each time a payment clears.
  function toggleAutoAmount(env) {
    const on = !env.autoAmount;
    setEnvelopes(p => p.map(e => e.id === env.id ? { ...e, autoAmount: on } : e));
    showToast(on ? "Will keep itself updated" : "Auto-update off");
  }

  // Pin a payment to a specific billing period (or clear the pin and go back to
  // automatic nearest-due matching). Purely a labeling change — it doesn't move
  // money, so no balance reversal is needed.
  function setTransactionPeriod(tx, key) {
    setState(s => ({
      ...s,
      transactions: s.transactions.map(t =>
        t.id === tx.id ? { ...t, periodOverride: key || undefined } : t),
    }));
    setTxDetail(prev => prev && prev.id === tx.id ? { ...prev, periodOverride: key || undefined } : prev);
    showToast(key ? "Applied to that period" : "Back to automatic");
  }

  // Flip a transaction that was imported with the wrong sign.
  //
  // Before the sign fix, the API ran Math.abs() on every amount, so deposits
  // came in looking like charges. Those are still sitting in your history as
  // positive numbers. This reverses whatever effect the transaction had on its
  // envelope, flips it to an inflow, and detaches it — turning it back into the
  // deposit it always was.
  function convertToDeposit(tx) {
    setState(s => ({
      ...s,
      transactions: s.transactions.map(t => t.id === tx.id
        ? { ...t, amount: -Math.abs(t.amount), envelopeId: null, kind: "deposit", periodOverride: undefined }
        : t),
      envelopes: s.envelopes.map(e =>
        e.id === tx.envelopeId ? unapplyPayments(e, [tx]) : e),
    }));
    setTxDetail(null);
    showToast("Moved to income");
  }

  // The same repair, in bulk. Finds charges whose merchant matches something
  // already known to be an income source.
  const miscategorizedDeposits = useMemo(() => {
    const incomeNames = new Set(
      incomeTransactions(transactions).map(t => normalizeMerchant(t.desc)).filter(Boolean)
    );
    if (!incomeNames.size) return [];
    return transactions.filter(t =>
      t.amount > 0 && incomeNames.has(normalizeMerchant(t.desc))
    );
  }, [transactions]);

  function fixAllDeposits() {
    const ids = new Set(miscategorizedDeposits.map(t => t.id));
    if (!ids.size) return;
    setState(s => ({
      ...s,
      transactions: s.transactions.map(t => ids.has(t.id)
        ? { ...t, amount: -Math.abs(t.amount), envelopeId: null, kind: "deposit", periodOverride: undefined }
        : t),
      envelopes: s.envelopes.map(e => {
        const hits = miscategorizedDeposits.filter(t => t.envelopeId === e.id);
        return hits.length ? unapplyPayments(e, hits) : e;
      }),
    }));
    showToast(`Moved ${ids.size} to income`);
  }

  function markPaid(env) {
    // The active period, not the next scheduled one — marking an overdue
    // October bill paid has to settle OCTOBER, or it never clears.
    const key = periodKey(env, transactions, dataSince);
    setEnvelopes(p => p.map(e => {
      if (e.id !== env.id) return e;
      const list = new Set([...(e.manualPaidPeriods || []), ...(e.manualPaidPeriod ? [e.manualPaidPeriod] : [])]);
      list.add(key);
      return { ...e, manualPaidPeriods: [...list], manualPaidPeriod: undefined, funded: 0 };
    }));
    showToast("Marked as paid");
  }

  // Escape hatch: undo a manual "paid" mark for a given period. Only affects the
  // manual flag — a real cleared transaction still counts as paid on its own.
  function unmarkPaid(env, key) {
    setEnvelopes(p => p.map(e => {
      if (e.id !== env.id) return e;
      const list = (e.manualPaidPeriods || []).filter(k => k !== key);
      const legacy = e.manualPaidPeriod === key ? undefined : e.manualPaidPeriod;
      return { ...e, manualPaidPeriods: list, manualPaidPeriod: legacy };
    }));
    showToast("Unmarked");
  }

  // Mark a specific historical period paid (from the archive view).
  function markPeriodPaid(env, key) {
    setEnvelopes(p => p.map(e => {
      if (e.id !== env.id) return e;
      const list = new Set([...(e.manualPaidPeriods || []), ...(e.manualPaidPeriod ? [e.manualPaidPeriod] : [])]);
      list.add(key);
      return { ...e, manualPaidPeriods: [...list], manualPaidPeriod: undefined };
    }));
    showToast("Marked paid");
  }

  // Per-period reminders (e.g. "Sydney owes $71") — keyed the same way as
  // manualPaidPeriods. A note can carry free text, an IOU (`owedBy` +
  // `owedAmount`, see owedStatus in engine.js), or both. Saving with neither
  // removes the entry; a save preserves whatever `cleared` state was there,
  // and `owedSince` stays put as long as the IOU does, so "days open" means
  // days since you fronted the money, not since your last edit.
  function setPeriodNote(env, key, draft) {
    const d = typeof draft === "string" ? { text: draft } : draft;
    setEnvelopes(p => p.map(e => {
      if (e.id !== env.id) return e;
      const notes = { ...(e.periodNotes || {}) };
      const cur = notes[key] || {};
      const text = (d.text || "").trim();
      const owedAmount = Math.round((parseFloat(d.owedAmount) || 0) * 100) / 100;
      const owedBy = (d.owedBy || "").trim();
      if (!text && owedAmount <= 0) { delete notes[key]; return { ...e, periodNotes: notes }; }
      const next = { text, cleared: cur.cleared || false };
      if (owedAmount > 0) {
        next.owedAmount = owedAmount;
        next.owedBy = owedBy;
        next.owedSince = cur.owedAmount > 0 && cur.owedSince ? cur.owedSince : new Date().toISOString().split("T")[0];
      }
      notes[key] = next;
      return { ...e, periodNotes: notes };
    }));
  }

  // Let one period of a shared bill go (paid in cash, forgiven) — it stops
  // counting as owed. Toggling again brings it back.
  function toggleShareWaived(env, key) {
    setEnvelopes(p => p.map(e => {
      if (e.id !== env.id) return e;
      const cur = e.shareWaived || [];
      return { ...e, shareWaived: cur.includes(key) ? cur.filter(k => k !== key) : [...cur, key] };
    }));
  }

  // Resolving a note is distinct from deleting it — "cleared" just stops it
  // from surfacing as an active reminder; the text is still there to reopen.
  function togglePeriodNoteCleared(env, key) {
    setEnvelopes(p => p.map(e => {
      if (e.id !== env.id) return e;
      const cur = e.periodNotes?.[key];
      if (!cur) return e;
      return { ...e, periodNotes: { ...e.periodNotes, [key]: { ...cur, cleared: !cur.cleared } } };
    }));
  }

  // A one-period amount override — for bills like rent or electric where the
  // number itself changes month to month, and you know THIS period's number
  // (the bill arrived) without wanting to touch the envelope's own baseline
  // `billAmount`, which every future period would otherwise inherit. Clearing
  // the amount (empty/null) just removes the override and falls back to the
  // usual billAmount — same shape as `setPeriodNote`.
  function setPeriodAmount(env, key, amount) {
    setEnvelopes(p => p.map(e => {
      if (e.id !== env.id) return e;
      const amounts = { ...(e.periodAmounts || {}) };
      if (amount == null || isNaN(amount) || amount <= 0) delete amounts[key];
      else amounts[key] = amount;
      return { ...e, periodAmounts: amounts };
    }));
    showToast(amount ? `This period set to ${money(amount)}` : "Back to the usual amount");
  }

  async function handleLinked() { setBankConnected(true); showToast("Bank connected"); await syncBank(); }
  // Lock first, network second: the screen covers your balances the instant
  // the decision is made, not after a round-trip to the server.
  async function logout() {
    clearCache();              // don't leave balances in browser storage while locked
    setAuthState("locked");
    await api("/api/logout").catch(()=>{});
  }

  // ── AUTO-LOCK ─────────────────────────────────────────────────────────────
  // Stop using the app and it locks itself — this page's timer for precision,
  // and the server for certainty. The session cookie itself goes dead after the
  // same idle window (see _auth.js), so a killed PWA, a closed tab, or a
  // browser restart can't reopen straight into your balances. While you're
  // active, a throttled heartbeat (POST /api/session) keeps it alive.
  //
  // Activity is a deliberate act: tap, click, key, scroll. Not mousemove (a
  // nudged desk or a cat), and not window focus — coming BACK to the app is
  // exactly the moment to check the clock, so it must never reset it.
  const lastActivity = useRef(Date.now());
  const lockMinutes = state.autoLockMinutes ?? 2;

  useEffect(() => {
    if (authState !== "unlocked" || lockMinutes === 0) return;

    // The clock starts at unlock — not at whenever this component first mounted.
    lastActivity.current = Date.now();
    let lastBeat = 0;
    const limit = lockMinutes * 60 * 1000;

    const heartbeat = async () => {
      lastBeat = Date.now();
      try {
        const r = await fetch("/api/session", { method: "POST", credentials: "same-origin" });
        if (r.status === 401) logout();   // the server already timed us out
      } catch {}                          // offline — the page timer still guards
    };
    heartbeat();   // adopt the current lock setting right away

    const check = () => {
      if (Date.now() - lastActivity.current >= limit) { logout(); return true; }
      return false;
    };

    const bump = () => {
      // An old page waking up gets judged before the tap that woke it counts.
      if (check()) return;
      lastActivity.current = Date.now();
      if (Date.now() - lastBeat > 20000) heartbeat();
    };
    const events = ["mousedown", "keydown", "touchstart", "wheel", "scroll"];
    // Capture phase: scrolling inside a sheet doesn't bubble up to window.
    events.forEach(e => window.addEventListener(e, bump, { passive: true, capture: true }));

    // Poll rather than one long timeout, so a laptop that was asleep for an
    // hour locks the moment it wakes instead of when a stale timer fires.
    const timer = setInterval(check, 5000);

    // Coming back — tab shown, window focused, or iOS restoring a cached page —
    // is the highest-risk moment. Check immediately.
    const onVisible = () => { if (document.visibilityState === "visible") check(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", check);
    window.addEventListener("pageshow", check);

    return () => {
      events.forEach(e => window.removeEventListener(e, bump, { capture: true }));
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", check);
      window.removeEventListener("pageshow", check);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authState, lockMinutes]);

  // ── NOTIFICATION DEEP LINKS ───────────────────────────────────────────────
  // Tapping a notification opens /?open=<envelopeId> (a bill or promo alert)
  // or /?sync=1 (new transactions to sort). If the app is already running, the
  // service worker posts the URL here instead of reloading. Either way the link
  // waits until you're unlocked AND the server copy of the budget has loaded —
  // so it opens the real envelope, and a sync never lands on a stale cache.
  const [pendingLink, setPendingLink] = useState(() => window.location.search);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMessage = e => {
      if (e.data?.type === "open-url") setPendingLink(new URL(e.data.url, window.location.origin).search);
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, []);

  useEffect(() => {
    if (authState !== "unlocked" || !stateReady || !pendingLink) return;
    const p = new URLSearchParams(pendingLink);
    setPendingLink("");
    window.history.replaceState(null, "", window.location.pathname);
    const env = p.get("open") && envelopes.find(e => e.id === p.get("open"));
    if (env) { setTab(isBill(env.type) ? "bills" : "envelopes"); setDetailEnv(env); }
    if (p.get("sync") === "1" && bankConnected) { setTab("home"); syncBank(); }
  }, [authState, stateReady, pendingLink, envelopes, bankConnected, syncBank]);

  if (authState === "checking")
    return <div style={{background:"#000",minHeight:"100vh",display:"flex",alignItems:"center",justifyContent:"center"}}><div style={{fontSize:44,opacity:.35}}>🍬</div></div>;
  if (authState === "locked") return <LockScreen onUnlock={checkSession} passkey={hasPasskey} />;

  return (
    <div style={S.app}>
      <style>{CSS}</style>
      {toast && <div className="toast">{toast}</div>}

      {/* ═══ HEADER ═══ */}
      <div style={{padding:"max(24px, calc(env(safe-area-inset-top) + 12px)) 22px 0"}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start"}}>
          <div>
            <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:6}}>
              <span className="eyebrow">🍬 Budgetgum</span>
              <SyncDot status={syncStatus} />
              <button onClick={()=>setSettings(true)} className="tiny-link">Settings</button>
              <button onClick={logout} className="lock-btn" title={`Lock now (auto-locks after ${lockMinutes} min)`}>
                🔒 Lock
              </button>
            </div>
            <div style={{fontSize:44,fontWeight:700,letterSpacing:"-2.2px",lineHeight:1,color:sts>=0?"#c5f135":"#ff375f"}}>
              {money(sts)}
            </div>
            <div style={{fontSize:15,color:"#636366",marginTop:5}}>safe to spend</div>
          </div>
          <div style={{textAlign:"right",paddingTop:4}}>
            {bankConnected ? (
              <>
                <div className="eyebrow" style={{marginBottom:5}}>In Checking</div>
                <div style={{fontSize:22,fontWeight:700,letterSpacing:"-1px"}}>{money(checkingBalance)}</div>
                <div style={{fontSize:12,color:"#636366",marginTop:2}}>
                  − {money(envelopes.reduce((s,e)=>s+(e.funded||0),0))} set aside
                </div>
                <button onClick={syncBank} disabled={syncing} className="tiny-link" style={{color:syncing?"#48484a":"#0a84ff",marginTop:4}}>
                  {syncing ? "Syncing…" : "Sync"}
                </button>
              </>
            ) : (
              <div style={{fontSize:12,color:"#48484a",maxWidth:110,textAlign:"right"}}>Connect a bank to see real balances</div>
            )}
          </div>
        </div>

        {!bankConnected && (
          <div className="card" style={{padding:16,marginTop:16,border:"1px solid #30d15840"}}>
            <div style={{fontSize:15,fontWeight:600,marginBottom:4}}>Connect Your Bank</div>
            <div style={{fontSize:13,color:"#636366",marginBottom:12,lineHeight:1.5}}>
              Safe to Spend is your real checking balance minus what you've reserved. Without a bank, it's guesswork.
            </div>
            <PlaidButton onLinked={handleLinked} onError={showToast} />
          </div>
        )}

        <div className="tabs">
          {[["home","⊞","Home"],["envelopes","▣","Envelopes"],["bills","◎","Bills"],["activity","≡","Activity"],["insights","◔","Insights"]].map(([t,ic,l])=>(
            <button key={t} onClick={()=>setTab(t)} className={`tab ${tab===t?"on":""}`}>
              <span style={{fontSize:18}}>{ic}</span>{l}
            </button>
          ))}
        </div>
      </div>

      {/* ═══ HOME ═══ */}
      {tab === "home" && (
        <div style={S.page}>
          {alerts.length > 0 && (
            <div style={{marginBottom:24}}>
              {alerts.slice(0,4).map((a,i) => (
                <button key={i} className={`alert ${a.level}`} onClick={()=>setDetailEnv(a.env)}>
                  <span style={{fontSize:18,flexShrink:0}}>{a.level==="critical"?"🚨":a.level==="warn"?"⚠️":"🔔"}</span>
                  <div style={{flex:1,textAlign:"left"}}>
                    <div style={{fontSize:14,fontWeight:600,letterSpacing:"-.2px"}}>{a.title}</div>
                    <div style={{fontSize:12,color:"#aeaeb2",marginTop:2,lineHeight:1.4}}>{a.body}</div>
                  </div>
                </button>
              ))}
            </div>
          )}

          {locks.length > 0 && (
            <div style={{marginBottom:24}}>
              <div className="sec">Locking Soon</div>
              <div className="card" style={{padding:16}}>
                <div style={{fontSize:13,color:"#8e8e93",marginBottom:12,lineHeight:1.5}}>
                  Autopay pulls funds days before the due date. Once locked, that money can't be moved.
                </div>
                {locks.map(({env,lockIn,needs,has,short}) => (
                  <div key={env.id} style={{display:"flex",alignItems:"center",gap:10,padding:"9px 0",borderBottom:"0.5px solid rgba(255,255,255,.07)"}}>
                    <EnvIcon env={env} size={26} radius={7} bg="transparent" />
                    <div style={{flex:1,minWidth:0}}>
                      <div style={{fontSize:14,fontWeight:500}}>{env.name}</div>
                      <div style={{fontSize:12,color:short>0?"#ffd60a":"#30d158",marginTop:1}}>
                        {money(has)} of {money(needs)}{short>0?` · ${money(short)} short`:" · ready"}
                      </div>
                    </div>
                    <div style={{textAlign:"right"}}>
                      <div style={{fontSize:13,fontWeight:700,color:lockIn<=1?"#ff375f":lockIn<=3?"#ffd60a":"#8e8e93"}}>
                        {lockIn===0?"TODAY":`${lockIn}d`}
                      </div>
                      <div style={{fontSize:10,color:"#48484a",letterSpacing:".4px"}}>TO LOCK</div>
                    </div>
                  </div>
                ))}
                <div style={{display:"flex",justifyContent:"space-between",paddingTop:12,fontSize:13}}>
                  <span style={{color:"#8e8e93"}}>Safe to Spend after locks</span>
                  <span style={{fontWeight:700,color:(sts - locks.reduce((s,l)=>s+l.short,0))>=0?"#c5f135":"#ff375f"}}>
                    {money(sts - locks.reduce((s,l)=>s+l.short,0))}
                  </span>
                </div>
              </div>
            </div>
          )}

          {unmapped.length > 0 && (
            <button className="card" style={{padding:"13px 16px",marginBottom:20,width:"100%",display:"flex",alignItems:"center",gap:12,border:"1px solid #ffd60a40",cursor:"pointer"}}
              onClick={()=>setMapTx(unmapped[0])}>
              <span style={{fontSize:22}}>📥</span>
              <div style={{flex:1,textAlign:"left"}}>
                <div style={{fontSize:15,fontWeight:600}}>Transactions to sort</div>
                <div style={{fontSize:12,color:"#636366",marginTop:1}}>Teach Budgetgum where these go</div>
              </div>
              <span className="badge">{unmapped.length}</span>
            </button>
          )}

          {/* Owed to you — shares you fronted on bills. Each line goes away by
              itself once the payback is split onto that bill (owedToYou). */}
          {owed.length > 0 && (
            <div style={{marginBottom:20}}>
              <div className="sec">Owed to You</div>
              <div className="card" style={{padding:"6px 16px",border:"1px solid #64d2ff33"}}>
                {owed.map((o, i) => {
                  // Days since you fronted it (IOU) or since the bill came due
                  // (share). A share that isn't due yet is just "pending".
                  const diff = daysBetween(new Date(o.since+"T00:00:00"), new Date());
                  const age = Math.max(0, diff);
                  const ageColor = o.pending ? "#636366" : age >= 30 ? "#ff375f" : age >= 14 ? "#ffd60a" : "#8e8e93";
                  const ageText = o.pending ? (diff >= 0 ? "due today" : `due in ${-diff}d`)
                    : age === 0 ? "today" : `${age}d open`;
                  return (
                    <button key={o.env.id+o.key} onClick={()=>setDetailEnv(o.env)}
                      style={{display:"flex",alignItems:"center",gap:10,width:"100%",padding:"10px 0",background:"none",border:"none",
                              borderBottom:owed.length > 1 ? "0.5px solid rgba(255,255,255,.07)" : "none",color:"#fff",fontFamily:"inherit",cursor:"pointer",textAlign:"left"}}>
                      <EnvIcon env={o.env} size={26} radius={7} bg="transparent" />
                      <div style={{flex:1,minWidth:0}}>
                        <div style={{fontSize:14,fontWeight:500,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>
                          {o.who || "Someone"} · {o.env.name}
                        </div>
                        <div style={{fontSize:12,color:"#8e8e93",marginTop:1}}>
                          {periodLabel(new Date(o.key+"T00:00:00"))}
                          {o.kind === "share"
                            ? ` · ${money(o.repaid)} of ${money(o.owed)} ${o.pending ? "in" : "paid"}`
                            : o.repaid > 0 && ` · ${money(o.repaid)} of ${money(o.owed)} back`}
                        </div>
                        {o.kind === "share" && (
                          <SharedBar b={shareBreakdown(o.env, o.key, transactions, dataSince)} compact style={{marginTop:6,marginRight:6}} />
                        )}
                      </div>
                      <div style={{textAlign:"right"}}>
                        <div style={{fontSize:14,fontWeight:700,color:o.pending?"#8e8e93":"#64d2ff"}}>{money(o.remaining)}</div>
                        <div style={{fontSize:10.5,fontWeight:600,color:ageColor}}>{ageText}</div>
                      </div>
                    </button>
                  );
                })}
                {owed.length > 1 && (
                  <div style={{display:"flex",justifyContent:"space-between",padding:"10px 0",fontSize:13}}>
                    <span style={{color:"#8e8e93"}}>Total still to come in</span>
                    <span style={{fontWeight:700,color:"#64d2ff"}}>{money(owed.reduce((sum, o) => sum + o.remaining, 0))}</span>
                  </div>
                )}
              </div>
            </div>
          )}

          {envelopes.length === 0 ? (
            <EmptyState onAdd={()=>setEditEnv({})} />
          ) : (
            <>
              {/* Spending — the discretionary envelopes competing for Safe to Spend */}
              {spendingEnvelopes.length > 0 && (
                <>
                  <div className="sec">Spending</div>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:11,marginBottom:22}}>
                    {spendingEnvelopes.map(env => (
                      <EnvCard key={env.id} env={env} transactions={transactions} dataSince={dataSince} onClick={()=>setDetailEnv(env)} />
                    ))}
                  </div>
                </>
              )}

              {/* Coming due — bills within 14 days that still need funding.
                  This is the actual decision: fund these, or keep it spendable? */}
              {upcomingUnfundedBills.length > 0 && (
                <>
                  <div className="sec">Needs Funding · Next 14 Days</div>
                  <div style={{display:"flex",flexDirection:"column",gap:9,marginBottom:22}}>
                    {upcomingUnfundedBills.map(({env,due,days}) => {
                      const need = shortfall(env, transactions, dataSince);
                      const urg = days<=2?"#ff375f":days<=5?"#ffd60a":"#30d158";   // negative days (overdue) land in the first branch
                      const canCover = sts >= need;
                      return (
                        <div key={env.id} className="card" style={{padding:14}}>
                          <div style={{display:"flex",alignItems:"center",gap:11}}>
                            <EnvIcon env={env} size={36} radius={10} bg={urg+"22"} />
                            <div style={{flex:1,minWidth:0,cursor:"pointer"}} onClick={()=>setDetailEnv(env)}>
                              <div style={{display:"flex",alignItems:"center",gap:6}}>
                                <span style={{fontSize:15,fontWeight:600,letterSpacing:"-.3px"}}>{env.name}</span>
                                {env.autopay && <span style={{fontSize:11}}>🔒</span>}
                              </div>
                              <div style={{fontSize:12,color:urg,fontWeight:500,marginTop:2}}>
                                {days<0?`${Math.abs(days)} days overdue`:days===0?"Due today":days===1?"Due tomorrow":`Due in ${days} days`}
                                {due?` · ${due.toLocaleDateString("en-US",{month:"short",day:"numeric"})}`:""}
                              </div>
                            </div>
                            <div style={{textAlign:"right"}}>
                              <div style={{fontSize:15,fontWeight:700,letterSpacing:"-.4px"}}>{money(need)}</div>
                              <div style={{fontSize:10.5,color:"#8e8e93"}}>to fund</div>
                            </div>
                          </div>
                          <div style={{display:"flex",gap:7,marginTop:11}}>
                            <button className="btn-mini" style={{background:canCover?"#c5f135":"#2c2c2e",color:canCover?"#000":"#8e8e93"}}
                              onClick={()=>setFundEnv(env)}>
                              {canCover ? `Fund ${money(need)}` : "Fund partially"}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}

              {spendingEnvelopes.length === 0 && upcomingUnfundedBills.length === 0 && (
                <div className="card" style={{padding:"22px 20px",textAlign:"center",marginBottom:16}}>
                  <div style={{fontSize:30,marginBottom:8}}>✓</div>
                  <div style={{fontSize:15,fontWeight:600,marginBottom:4}}>All caught up</div>
                  <div style={{fontSize:13,color:"#636366",lineHeight:1.5}}>
                    No spending envelopes, and nothing due in the next 14 days needs funding.
                    Check the Bills or Debt tabs for the full picture.
                  </div>
                </div>
              )}

              <button className="btn-dim" onClick={()=>setEditEnv({})}>+ New Envelope</button>
            </>
          )}
        </div>
      )}

      {/* ═══ ENVELOPES ═══ */}
      {tab === "envelopes" && (
        <div style={S.page}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:16}}>
            <div className="sec" style={{margin:0}}>Envelopes</div>
            <button className="link" onClick={()=>setEditEnv({})}>+ New</button>
          </div>
          {envelopes.length === 0 ? <EmptyState onAdd={()=>setEditEnv({})} /> : (
            <EnvelopesView envelopes={envelopes} transactions={transactions} dataSince={dataSince}
              onOpen={env=>setDetailEnv(env)} onFund={env=>setFundEnv(env)} />
          )}
          <ArchiveLink count={archivedEnvelopes.length} onClick={()=>setShowArchive(true)} />
        </div>
      )}

      {/* ═══ BILLS ═══ */}
      {tab === "bills" && (
        <div style={S.page}>
          {bills.length === 0 ? (
            <>
              <div className="sec">Bills</div>
              <div className="card" style={{padding:28,textAlign:"center"}}>
                <div style={{fontSize:36,marginBottom:10}}>◎</div>
                <div style={{fontSize:15,fontWeight:600,marginBottom:4}}>No bills yet</div>
                <div style={{fontSize:13,color:"#636366",lineHeight:1.5,marginBottom:16}}>
                  Recurring and Debt envelopes show up here automatically.
                </div>
                <button className="btn-green" onClick={()=>setEditEnv({type:TYPES.RECURRING})}>Add a Bill</button>
              </div>
            </>
          ) : (
            <BillsView bills={bills} envelopes={envelopes} transactions={transactions} dataSince={dataSince}
              taxRate={state.taxSetAside ?? 25}
              onOpen={env=>setDetailEnv(env)} onMarkPaid={env=>markPaid(env)} />
          )}
          <ArchiveLink count={archivedEnvelopes.length} onClick={()=>setShowArchive(true)} />
        </div>
      )}

      {/* ═══ INSIGHTS — reports live here: Spending · Debt · Goals · Income ═══ */}
      {tab === "insights" && (
        <div style={S.page}>
          <div className="sec">Insights</div>
          <div style={{display:"flex",gap:6,background:"#1c1c1e",borderRadius:11,padding:4,marginBottom:16}}>
            {[["monthly","Monthly"],["spending","Spending"],["debt","Debt"],["goals","Goals"],["income","Income"]].map(([v,label])=>(
              <button key={v} onClick={()=>setInsightsView(v)}
                style={{flex:1,background:insightsView===v?"#2c2c2e":"transparent",color:insightsView===v?"#fff":"#8e8e93",
                        border:"none",borderRadius:8,padding:"8px 0",fontSize:13.5,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                {label}
              </button>
            ))}
          </div>

          {insightsView === "monthly" && (
            <MonthlyView envelopes={envelopes} transactions={transactions}
              taxRate={state.taxSetAside ?? 25} onSetTax={r=>saveNow({...state, taxSetAside:r})}
              onOpen={env=>setDetailEnv(env)} onAdd={()=>setEditEnv({})} />
          )}

          {insightsView === "spending" && (
            spendingEnvelopes.length === 0 ? (
              <div className="card" style={{padding:28,textAlign:"center"}}>
                <div style={{fontSize:36,marginBottom:10}}>▤</div>
                <div style={{fontSize:15,fontWeight:600,marginBottom:4}}>No spending envelopes</div>
                <div style={{fontSize:13,color:"#636366",lineHeight:1.5,marginBottom:16}}>
                  Add a Spending envelope for a category like groceries or gas. You'll see each
                  month's plan against what you actually spent.
                </div>
                <button className="btn-green" onClick={()=>setEditEnv({type:TYPES.SPENDING})}>Add Spending</button>
              </div>
            ) : (
              <SpendingView envelopes={spendingEnvelopes} transactions={transactions}
                dataSince={dataSince} taxRate={state.taxSetAside ?? 25} onSetBudgets={setBudgets}
                onOpen={env=>setDetailEnv(env)} />
            )
          )}

          {insightsView === "debt" && (
            debts.length === 0 ? (
              <div className="card" style={{padding:28,textAlign:"center"}}>
                <div style={{fontSize:36,marginBottom:10}}>◐</div>
                <div style={{fontSize:15,fontWeight:600,marginBottom:4}}>No debts tracked</div>
                <div style={{fontSize:13,color:"#636366",lineHeight:1.5,marginBottom:16}}>
                  Add a Debt envelope to watch a credit card or loan drop toward zero — with a
                  suggested payment and a warning if a 0% period is running out.
                </div>
                <button className="btn-green" onClick={()=>setEditEnv({type:TYPES.DEBT})}>Track a Debt</button>
              </div>
            ) : (
              <>
                <div className="card" style={{padding:"16px 18px",marginBottom:16,display:"flex"}}>
                  {[
                    ["Total owed", money(debts.reduce((s,e)=>s+(e.currentBalance||0),0)), "#fff"],
                    ["Paid off", money(debts.reduce((s,e)=>s+Math.max(0,(e.originalBalance||0)-(e.currentBalance||0)),0)), "#30d158"],
                    ["Suggested/mo", money(debts.reduce((s,e)=>s+suggestedPayment(e),0)), "#c5f135"],
                  ].map(([label,val,color],i)=>(
                    <div key={i} style={{flex:1,textAlign:i===0?"left":i===1?"center":"right"}}>
                      <div style={{fontSize:11.5,color:"#8e8e93",fontWeight:500,marginBottom:4}}>{label}</div>
                      <div style={{fontSize:18,fontWeight:700,letterSpacing:"-.8px",color}}>{val}</div>
                    </div>
                  ))}
                </div>
                <div style={{display:"flex",flexDirection:"column",gap:10}}>
                  {debts.map(env => <DebtCard key={env.id} env={env} onClick={()=>setDetailEnv(env)} />)}
                </div>
              </>
            )
          )}

          {insightsView === "goals" && (
            goals.length === 0 ? (
              <div className="card" style={{padding:28,textAlign:"center"}}>
                <div style={{fontSize:36,marginBottom:10}}>🎯</div>
                <div style={{fontSize:15,fontWeight:600,marginBottom:4}}>No goals yet</div>
                <div style={{fontSize:13,color:"#636366",lineHeight:1.5,marginBottom:16}}>
                  Add a Goal envelope to save up for something by a date — a cruise, a laptop,
                  an emergency fund — with a suggested amount to stay on pace.
                </div>
                <button className="btn-green" onClick={()=>setEditEnv({type:TYPES.GOAL})}>Add a Goal</button>
              </div>
            ) : (
              <>
                <div className="card" style={{padding:"16px 18px",marginBottom:16,display:"flex"}}>
                  {[
                    ["Total saved", money(goals.reduce((s,e)=>s+(e.currentBalance||0),0)), "#fff"],
                    ["Total target", money(goals.reduce((s,e)=>s+(e.targetAmount||0),0)), "#8e8e93"],
                    ["Suggested/mo", money(goals.reduce((s,e)=>s+suggestedPayment(e),0)), "#c5f135"],
                  ].map(([label,val,color],i)=>(
                    <div key={i} style={{flex:1,textAlign:i===0?"left":i===1?"center":"right"}}>
                      <div style={{fontSize:11.5,color:"#8e8e93",fontWeight:500,marginBottom:4}}>{label}</div>
                      <div style={{fontSize:18,fontWeight:700,letterSpacing:"-.8px",color}}>{val}</div>
                    </div>
                  ))}
                </div>
                <div style={{display:"flex",flexDirection:"column",gap:10}}>
                  {goals.map(env => <GoalCard key={env.id} env={env} onClick={()=>setDetailEnv(env)} />)}
                </div>
              </>
            )
          )}

          {insightsView === "income" && (
            <IncomeView transactions={transactions} onOpenTx={tx=>setTxDetail(tx)} />
          )}
        </div>
      )}

      {/* ═══ ACTIVITY ═══ */}
      {tab === "activity" && (
        <div style={S.page}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:14}}>
            <div className="sec" style={{margin:0}}>{activityView==="income"?"Income":"Transactions"}</div>
            {bankConnected && <button className="link" onClick={syncBank} disabled={syncing} style={{color:syncing?"#48484a":"#0a84ff",fontSize:15}}>{syncing?"Syncing…":"↻ Sync"}</button>}
          </div>

          <div style={{display:"flex",gap:6,background:"#1c1c1e",borderRadius:11,padding:4,marginBottom:16}}>
            {[["all","All"],["income","Income"]].map(([v,label])=>(
              <button key={v} onClick={()=>setActivityView(v)}
                style={{flex:1,background:activityView===v?"#2c2c2e":"transparent",color:activityView===v?"#fff":"#8e8e93",
                        border:"none",borderRadius:8,padding:"8px 0",fontSize:13.5,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                {label}
              </button>
            ))}
          </div>

          {activityView === "income" ? (
            <IncomeView transactions={transactions} onOpenTx={tx=>setTxDetail(tx)} />
          ) : transactions.length === 0 ? (
            <div className="card" style={{padding:28,textAlign:"center",color:"#636366",fontSize:14}}>
              No transactions yet. Connect your bank and sync.
            </div>
          ) : (
            <div className="grp">
              {transactions
                .slice()
                // Sort by date, not insertion order. Transactions arrive in
                // whatever order the bank hands them over, and changing the
                // import cutoff backfills older ones after newer ones are
                // already in the list — so the raw array is not chronological.
                .sort((a, b) => (a.date === b.date
                  ? String(a.id).localeCompare(String(b.id))
                  : (a.date < b.date ? 1 : -1)))
                .slice(0, 80)
                .map(tx => {
                const env = allEnvelopes.find(e => e.id === tx.envelopeId);
                const isDeposit = tx.amount <= 0 || tx.kind === "deposit";
                return (
                  <button key={tx.id} className="row row-tap" style={{width:"100%",textAlign:"left",background:"none",border:"none",fontFamily:"inherit",color:"#fff"}}
                    onClick={()=>setTxDetail(tx)}>
                    {isDeposit
                      ? <div className="ibox" style={{background:"#30d15822"}}>⬇</div>
                      : <EnvIcon env={env} size={36} radius={10} />}
                    <div style={{flex:1,minWidth:0}}>
                      <div style={{fontSize:15,fontWeight:500,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{tx.desc}</div>
                      <div style={{fontSize:12,color:"#636366",marginTop:1,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>
                        {tx.allocations
                          ? `Split · ${tx.allocations.map(a => allEnvelopes.find(e => e.id === a.envelopeId)?.name || "?").join(", ")}`
                          : isDeposit ? "Deposit" : env?.name || "Unassigned"} · {tx.date}
                      </div>
                    </div>
                    <div style={{fontSize:15,fontWeight:600,color:isDeposit?"#30d158":"#aeaeb2"}}>
                      {isDeposit?`+${money(Math.abs(tx.amount))}`:`−${money(tx.amount)}`}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      <div className="tabbar">
        {[["home","⊞","Home"],["envelopes","▣","Envelopes"],["bills","◎","Bills"],["activity","≡","Activity"],["insights","◔","Insights"]].map(([t,ic,l])=>(
          <button key={t} onClick={()=>setTab(t)} className={`tb ${tab===t?"on":""}`}>
            <span style={{fontSize:21}}>{ic}</span>{l}
          </button>
        ))}
      </div>

      {/* ═══ SHEETS ═══ */}
      {settings  && <SettingsSheet state={state} saveNow={saveNow} syncStatus={syncStatus}
                      bankConnected={bankConnected}
                      hasPasskey={hasPasskey} onPasskeyChange={setHasPasskey}
                      miscategorized={miscategorizedDeposits}
                      onFixDeposits={()=>{ fixAllDeposits(); setSettings(false); }}
                      onDisconnectBank={async()=>{ await api("/api/disconnect_bank"); setBankConnected(false); setAccounts([]); showToast("Bank disconnected"); }}
                      onLogout={logout} onClose={()=>setSettings(false)} onToast={showToast} />}
      {editEnv   && <EnvelopeForm initial={editEnv} transactions={transactions} dataSince={dataSince} onSave={saveEnvelope} onCancel={()=>setEditEnv(null)} />}
      {showArchive && <ArchiveSheet envelopes={archivedEnvelopes} transactions={transactions}
                      onOpen={env=>{ setDetailEnv(env); setShowArchive(false); }}
                      onClose={()=>setShowArchive(false)} />}
      {detailEnv && (allEnvelopes.find(e=>e.id===detailEnv.id) || detailEnv).archivedAt &&
                    <ArchivedEnvelopeDetail env={allEnvelopes.find(e=>e.id===detailEnv.id) || detailEnv}
                      transactions={transactions}
                      onClose={()=>{ setDetailEnv(null); setShowArchive(true); }}
                      onRestore={()=>restoreEnvelope(detailEnv.id)}
                      onDelete={()=>{ deleteEnvelope(detailEnv.id); setShowArchive(archivedEnvelopes.length > 1); }} />}
      {detailEnv && !(allEnvelopes.find(e=>e.id===detailEnv.id) || detailEnv).archivedAt &&
                    <EnvelopeDetail env={envelopes.find(e=>e.id===detailEnv.id) || detailEnv}
                      transactions={transactions}
                      dataSince={dataSince}
                      onClose={()=>setDetailEnv(null)}
                      onEdit={()=>{ setEditEnv(detailEnv); setDetailEnv(null); }}
                      onDelete={()=>deleteEnvelope(detailEnv.id)}
                      onArchive={()=>archiveEnvelope(detailEnv.id)}
                      onFund={()=>{ setFundEnv(detailEnv); setDetailEnv(null); }}
                      onMarkPaid={()=>markPaid(detailEnv)}
                      onMarkPeriodPaid={markPeriodPaid}
                      onUnmarkPeriod={unmarkPaid}
                      onSetPeriodNote={setPeriodNote}
                      onTogglePeriodNoteCleared={togglePeriodNoteCleared}
                      onToggleShareWaived={toggleShareWaived}
                      onSetPeriodAmount={setPeriodAmount}
                      onUpdateAmount={updateBillAmount}
                      onToggleAutoAmount={toggleAutoAmount} />}
      {fundEnv   && <FundSheet env={envelopes.find(e=>e.id===fundEnv.id)} sts={sts} transactions={transactions} dataSince={dataSince}
                      onFund={a=>{fund(fundEnv.id,a); setFundEnv(null);}}
                      onUnfund={a=>{unfund(fundEnv.id,a); setFundEnv(null);}}
                      onClose={()=>setFundEnv(null)} />}
      {mapTx     && <AssignSheet tx={mapTx} envelopes={envelopes} transactions={transactions} dataSince={dataSince}
                      onAssign={assignTx}
                      onConfirmSplit={allocs => splitCredit(mapTx, allocs.map(({ who, ...a }) => a), true)}
                      onSplit={()=>{ setSplitTx(mapTx); setMapTx(null); }}
                      onSkip={()=>{
                        // A skipped credit is income — keep it in the record so
                        // earnings history stays complete. A skipped debit was
                        // never a budget item, so it just leaves the queue.
                        setState(s => ({
                          ...s,
                          unmapped: s.unmapped.filter(t => t.id !== mapTx.id),
                          transactions: mapTx.amount <= 0
                            ? [{ ...mapTx, envelopeId: null, kind: "deposit", likelyRefund: undefined }, ...s.transactions]
                            : s.transactions,
                        }));
                        setMapTx(null);
                      }}
                      onClose={()=>setMapTx(null)} />}
      {splitTx   && <SplitSheet tx={transactions.find(t => t.id === splitTx.id) || splitTx}
                      envelopes={envelopes} transactions={transactions} dataSince={dataSince}
                      onSave={splitCredit} onClose={()=>setSplitTx(null)} />}
      {txDetail  && <TransactionDetail tx={transactions.find(t => t.id === txDetail.id) || txDetail} envelopes={allEnvelopes}
                      onSplit={t=>{ setSplitTx(t); setTxDetail(null); }}
                      onRemoveSplit={t=>splitCredit(t, [])}
                      onMove={moveTransaction}
                      onRequeue={requeueTransaction}
                      onDelete={deleteTransaction}
                      onSetPeriod={setTransactionPeriod}
                      onConvertToDeposit={convertToDeposit}
                      onClose={()=>setTxDetail(null)} />}
    </div>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// ENVELOPE ICON — real logo when we have one, emoji when we don't.
//
// Three sources, in order:
//   1. env.logoUrl   — a logo Plaid gave us, or one you pasted in
//   2. env.website   — we derive a favicon from the domain
//   3. env.icon      — your emoji, which always works
//
// The emoji is the floor, not a placeholder. Logos fail: domains change, CDNs
// 404, favicons come back as a blank square. Every failure falls through to the
// emoji rather than leaving a broken-image icon sitting in your budget.
// ═════════════════════════════════════════════════════════════════════════════
function domainOf(raw) {
  if (!raw) return null;
  let s = String(raw).trim().toLowerCase();
  s = s.replace(/^https?:\/\//, "").replace(/^www\./, "");
  s = s.split("/")[0].split("?")[0];
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(s) ? s : null;
}

function logoSrcFor(env) {
  if (env?.logoUrl) return env.logoUrl;
  const d = domainOf(env?.website);
  // Google's favicon service — no API key, no signup, works for essentially
  // every company that has a website.
  return d ? `https://www.google.com/s2/favicons?domain=${d}&sz=128` : null;
}

function EnvIcon({ env, size = 36, radius = 10, bg, style }) {
  // Remember WHICH image failed, so picking a different logo tries again.
  const [failedSrc, setFailedSrc] = useState(null);
  const wanted = logoSrcFor(env);
  const src = wanted && wanted !== failedSrc ? wanted : null;
  const fontSize = Math.round(size * 0.48);

  return (
    <div style={{
      width:size, height:size, borderRadius:radius, flexShrink:0,
      display:"flex", alignItems:"center", justifyContent:"center",
      fontSize, overflow:"hidden",
      background: bg !== undefined ? bg : (env?.color ? env.color + "22" : "#2c2c2e"),
      ...style,
    }}>
      {src ? (
        <img src={src} alt="" onError={()=>setFailedSrc(src)}
          style={{width:"72%",height:"72%",objectFit:"contain",borderRadius:4}}/>
      ) : (env?.icon || "💸")}
    </div>
  );
}
// ═════════════════════════════════════════════════════════════════════════════
// ENVELOPE TRANSACTIONS — the list that has to add up.
//
// The old version showed "the 10 most recent, any month" next to a total that
// meant "everything this month." Two different questions, one screen, numbers
// that couldn't reconcile. If a total is on screen, you should be able to count
// the rows and arrive at it.
//
// So: this month's transactions in full, with the sum stated at the bottom, and
// anything older tucked behind a toggle. Refunds are shown but marked, since
// they deliberately don't reduce spending.
// ═════════════════════════════════════════════════════════════════════════════
function EnvelopeTransactions({ env, transactions }) {
  const [showEarlier, setShowEarlier] = useState(false);

  const mine = transactions
    .filter(t => t.envelopeId === env.id)
    .slice()
    .sort((a, b) => (a.date < b.date ? 1 : -1));

  if (!mine.length) return null;

  const now = new Date();
  const m = now.getMonth(), y = now.getFullYear();
  const inThisMonth = t => {
    const d = new Date(t.date + "T00:00:00");
    return d.getMonth() === m && d.getFullYear() === y;
  };

  const thisMonth = mine.filter(inThisMonth);
  const earlier   = mine.filter(t => !inThisMonth(t));

  const outflows = thisMonth.filter(t => t.amount > 0);
  const refunds  = thisMonth.filter(t => t.amount <= 0);
  const gross    = outflows.reduce((s, t) => s + t.amount, 0);
  const returned = refunds.reduce((s, t) => s + Math.abs(t.amount), 0);
  const total    = gross - returned;

  const monthLabel = now.toLocaleDateString("en-US", { month: "long" });

  const Row = ({ t, dim }) => {
    const isIn = t.amount <= 0;
    return (
      <div className="row" style={{padding:"11px 14px",opacity:dim?.6:1}}>
        <div style={{flex:1,minWidth:0}}>
          <div style={{fontSize:14,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{t.desc}</div>
          <div style={{fontSize:11.5,color:"#636366",marginTop:1}}>
            {new Date(t.date+"T00:00:00").toLocaleDateString("en-US",{month:"short",day:"numeric"})}
            {isIn && " · refund"}
          </div>
        </div>
        <div style={{fontSize:14,fontWeight:600,color:isIn?"#30d158":"#aeaeb2"}}>
          {isIn ? `+${money(Math.abs(t.amount))}` : `−${money(t.amount)}`}
        </div>
      </div>
    );
  };

  return (
    <>
      <Label style={{marginTop:14}}>
        {monthLabel} · {thisMonth.length} transaction{thisMonth.length===1?"":"s"}
      </Label>

      {thisMonth.length === 0 ? (
        <div className="card" style={{padding:16,marginBottom:12,fontSize:13,color:"#636366",textAlign:"center"}}>
          Nothing yet this month.
        </div>
      ) : (
        <div className="grp" style={{marginBottom:12}}>
          {outflows.map(t => <Row key={t.id} t={t} />)}
          {refunds.map(t => <Row key={t.id} t={t} />)}
          {returned > 0 && (
            <div className="row" style={{padding:"10px 14px"}}>
              <div style={{flex:1,fontSize:12.5,color:"#636366"}}>Spent {money(gross)}, refunded {money(returned)}</div>
            </div>
          )}
          <div className="row" style={{padding:"12px 14px",background:"rgba(255,255,255,.03)"}}>
            <div style={{flex:1,fontSize:13.5,fontWeight:600,color:"#8e8e93"}}>
              Net spent in {monthLabel}
            </div>
            <div style={{fontSize:15,fontWeight:700,letterSpacing:"-.3px"}}>{money(total)}</div>
          </div>
        </div>
      )}

      {earlier.length > 0 && (
        !showEarlier ? (
          <button className="btn-dim" style={{marginBottom:12,fontSize:13.5}}
            onClick={()=>setShowEarlier(true)}>
            Show {earlier.length} earlier transaction{earlier.length===1?"":"s"}
          </button>
        ) : (
          <>
            <Label>Earlier</Label>
            <div className="grp" style={{marginBottom:12}}>
              {earlier.slice(0,50).map(t => <Row key={t.id} t={t} dim />)}
            </div>
            {earlier.length > 50 && (
              <div style={{fontSize:11.5,color:"#48484a",textAlign:"center",marginBottom:12}}>
                Showing the 50 most recent of {earlier.length}
              </div>
            )}
            <button className="btn-dim" style={{marginBottom:12,fontSize:13.5}}
              onClick={()=>setShowEarlier(false)}>Hide earlier</button>
          </>
        )
      )}
    </>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// INCOME VIEW — what actually landed.
//
// Built for variable income specifically. A salaried person needs one number;
// someone driving needs to know the shape: what's typical, how wide the swing
// is, and whether this month is tracking ahead or behind. The averages exclude
// the current partial month and week, because comparing a half-finished July
// against complete months would understate every single time you looked.
// ═════════════════════════════════════════════════════════════════════════════
// ═════════════════════════════════════════════════════════════════════════════
// MONTHLY — what the whole plan costs a month, and what each paycheck must cover
// ═════════════════════════════════════════════════════════════════════════════
// Pay frequency is fixed to weekly for now; perPaycheck() already handles the
// others, so a Settings choice only has to replace this constant.
const PAY_FREQUENCY = "weekly";
const MONTHLY_GROUPS = [
  [TYPES.RECURRING, "Bills"],
  [TYPES.SPENDING,  "Spending"],
  [TYPES.DEBT,      "Debt payments"],
  [TYPES.GOAL,      "Goals"],
];

function MonthlyView({ envelopes, transactions, taxRate, onSetTax, onOpen, onAdd }) {
  const { items, byType, total } = useMemo(() => monthlyExpenses(envelopes), [envelopes]);
  const stats = useMemo(() => incomeStats(transactions), [transactions]);
  const unit = PAY_FREQUENCIES[PAY_FREQUENCY].label;
  const need = perPaycheck(total, PAY_FREQUENCY);        // after taxes
  // Gig payouts (Lyft, Uber, Amazon…) arrive with no tax withheld, so the
  // target is grossed up: set aside taxRate% of what you earn, and the rest
  // still has to cover the plan.
  const earn = taxRate < 100 ? need / (1 - taxRate / 100) : need;
  const missing = items.filter(it => it.monthly <= 0 && it.note !== "paid off" && it.env.type !== TYPES.GOAL);

  if (!envelopes.length) {
    return (
      <div className="card" style={{padding:28,textAlign:"center"}}>
        <div style={{fontSize:36,marginBottom:10}}>▦</div>
        <div style={{fontSize:15,fontWeight:600,marginBottom:4}}>Nothing to add up yet</div>
        <div style={{fontSize:13,color:"#636366",lineHeight:1.5,marginBottom:16}}>
          Add your bills, spending budgets and debts. This page totals what they cost a
          month and what you need to earn each week to cover it.
        </div>
        <button className="btn-green" onClick={onAdd}>Add an Envelope</button>
      </div>
    );
  }

  // Compare the target against a typical week of real income, once there's
  // enough history (2+ complete weeks) for an average to mean anything.
  const hasIncome = stats.weeksTracked >= 2;
  const avg = stats.avgWeek;
  const gap = avg - earn;
  const scale = Math.max(earn, avg, 1);
  const stepTax = d => onSetTax(Math.max(0, Math.min(50, taxRate + d)));
  const stepBtn = {width:28,height:28,borderRadius:8,border:"none",background:"#3a3a3c",color:"#fff",fontSize:16,fontWeight:600,cursor:"pointer",fontFamily:"inherit",lineHeight:1}

  return (
    <>
      {/* Headline: the weekly number */}
      <div className="card" style={{padding:"18px 18px 16px",marginBottom:14}}>
        <div style={{fontSize:11.5,color:"#8e8e93",fontWeight:600,textTransform:"uppercase",letterSpacing:".5px"}}>
          Weekly gig goal
        </div>
        <div style={{fontSize:38,fontWeight:700,letterSpacing:"-1.8px",color:"#c5f135",lineHeight:1.1,marginTop:3}}>
          {money(Math.ceil(earn))}<span style={{fontSize:18,fontWeight:600,color:"#8e8e93",letterSpacing:"-.3px"}}> / {unit}</span>
        </div>
        <div style={{fontSize:12.5,color:"#8e8e93",marginTop:5,lineHeight:1.5}}>
          {taxRate > 0
            ? <>Set aside {money(Math.round(earn - need))} for taxes, {money(Math.ceil(need))} left covers {money(Math.round(total))} a month in expenses</>
            : <>Covers {money(Math.round(total))} a month in expenses</>}
        </div>
        <div style={{display:"flex",alignItems:"center",gap:10,marginTop:12,background:"#2c2c2e",borderRadius:10,padding:"8px 10px"}}>
          <div style={{flex:1,fontSize:12.5,color:"#8e8e93"}}>Tax set-aside</div>
          <button style={stepBtn} onClick={()=>stepTax(-5)} aria-label="Less tax set-aside">−</button>
          <div style={{width:40,textAlign:"center",fontSize:14,fontWeight:700}}>{taxRate}%</div>
          <button style={stepBtn} onClick={()=>stepTax(5)} aria-label="More tax set-aside">+</button>
        </div>

        {hasIncome && (
          <div style={{marginTop:14,paddingTop:14,borderTop:".5px solid rgba(255,255,255,.07)"}}>
            {[["Goal", earn, "#c5f135"], ["Typical week", avg, gap >= 0 ? "#30d158" : "#ff9f0a"]].map(([label, val, color]) => (
              <div key={label} style={{display:"flex",alignItems:"center",gap:10,marginBottom:7}}>
                <div style={{width:84,fontSize:11.5,color:"#8e8e93"}}>{label}</div>
                <div className="bar" style={{flex:1,height:7}}>
                  <div className="fill" style={{width:`${(val/scale)*100}%`,background:color}}/>
                </div>
                <div style={{width:64,textAlign:"right",fontSize:13,fontWeight:600}}>{money(Math.round(val))}</div>
              </div>
            ))}
            <div style={{fontSize:12.5,fontWeight:600,marginTop:4,color:gap >= 0 ? "#30d158" : "#ff9f0a"}}>
              {gap >= 0
                ? `Your typical week of gig income beats it by ${money(Math.round(gap))}`
                : `Your typical week of gig income is ${money(Math.round(-gap))} short`}
            </div>
          </div>
        )}
      </div>

      {/* Breakdown by kind */}
      <div className="card" style={{padding:"14px 16px",marginBottom:14}}>
        {MONTHLY_GROUPS.filter(([t]) => byType[t] > 0).map(([t, label], i) => (
          <div key={t} style={{display:"flex",alignItems:"center",padding:"7px 0",borderTop:i?".5px solid rgba(255,255,255,.07)":"none"}}>
            <div style={{flex:1,fontSize:14,fontWeight:500}}>{label}</div>
            <div style={{textAlign:"right"}}>
              <div style={{fontSize:14.5,fontWeight:700,letterSpacing:"-.3px"}}>{money(Math.round(byType[t]))}<span style={{fontSize:11,color:"#636366",fontWeight:500}}>/mo</span></div>
              <div style={{fontSize:11,color:"#636366"}}>{money(Math.round(perPaycheck(byType[t], PAY_FREQUENCY)))} / {unit}</div>
            </div>
          </div>
        ))}
      </div>

      {/* Every envelope that goes into the total */}
      {MONTHLY_GROUPS.map(([t, label]) => {
        const rows = items.filter(it => it.env.type === t && it.monthly > 0)
                          .sort((a, b) => b.monthly - a.monthly);
        if (!rows.length) return null;
        return (
          <div key={t}>
            <div className="sec">{label}</div>
            <div className="grp" style={{marginBottom:14}}>
              {rows.map(({ env, monthly, note }) => (
                <button key={env.id} className="row row-tap" onClick={()=>onOpen(env)}
                  style={{width:"100%",textAlign:"left",background:"none",border:"none",fontFamily:"inherit",color:"#fff"}}>
                  <EnvIcon env={env} size={32} radius={9} bg={(env.color||"#0a84ff")+"22"} />
                  <div style={{flex:1,minWidth:0}}>
                    <div style={{fontSize:14.5,fontWeight:500,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{env.name}</div>
                    {note && <div style={{fontSize:11.5,color:"#636366",marginTop:1}}>{note}</div>}
                  </div>
                  <div style={{textAlign:"right"}}>
                    <div style={{fontSize:15,fontWeight:700,letterSpacing:"-.3px"}}>{money(Math.round(monthly))}</div>
                    <div style={{fontSize:11,color:"#636366"}}>{money(Math.round(perPaycheck(monthly, PAY_FREQUENCY)))} / {unit}</div>
                  </div>
                </button>
              ))}
            </div>
          </div>
        );
      })}

      {missing.length > 0 && (
        <div className="card" style={{padding:"12px 14px",marginBottom:14,fontSize:12.5,color:"#ff9f0a",lineHeight:1.5}}>
          Not counted — no amount set: {missing.map(it => it.env.name).join(", ")}
        </div>
      )}

      <div style={{fontSize:11.5,color:"#48484a",lineHeight:1.55,textAlign:"center",padding:"0 12px 8px"}}>
        Weekly = monthly × 12 ÷ 52. The amounts per envelope are after taxes; the goal
        at the top adds the tax set-aside. Typical week = your average week of
        deposits over the last 8 full weeks, skipping weeks with none.
      </div>
    </>
  );
}

function IncomeView({ transactions, onOpenTx }) {
  const [monthKey, setMonthKey] = useState(null);   // null = current month

  const months = useMemo(() => incomeByMonth(transactions, 6), [transactions]);
  const weeks  = useMemo(() => incomeByWeek(transactions, 8), [transactions]);
  const stats  = useMemo(() => incomeStats(transactions), [transactions]);
  const income = useMemo(() => incomeTransactions(transactions), [transactions]);

  const activeKey = monthKey || months[0]?.key;
  const activeMonth = months.find(m => m.key === activeKey) || months[0];
  const sources = useMemo(() => incomeBySource(transactions, activeKey), [transactions, activeKey]);
  const monthTx = income.filter(t => (t.date || "").slice(0,7) === activeKey);

  if (!income.length) {
    return (
      <div className="card" style={{padding:28,textAlign:"center"}}>
        <div style={{fontSize:34,marginBottom:10}}>⬇</div>
        <div style={{fontSize:15,fontWeight:600,marginBottom:4}}>No income recorded yet</div>
        <div style={{fontSize:13,color:"#636366",lineHeight:1.55}}>
          Deposits you don't assign to an envelope land here. Sync your bank and any
          payouts will start showing up.
        </div>
      </div>
    );
  }

  const maxMonth = Math.max(...months.map(m => m.total), 1);
  const maxWeek  = Math.max(...weeks.map(w => w.total), 1);

  return (
    <>
      {/* Headline */}
      <div className="card" style={{padding:"18px 18px 16px",marginBottom:14}}>
        <div style={{fontSize:11.5,color:"#8e8e93",fontWeight:600,textTransform:"uppercase",letterSpacing:".5px"}}>
          Earned in {activeMonth?.label.split(" ")[0]}
        </div>
        <div style={{fontSize:38,fontWeight:700,letterSpacing:"-1.8px",color:"#30d158",lineHeight:1.1,marginTop:3}}>
          {money(activeMonth?.total || 0)}
        </div>
        {stats.monthsTracked > 0 && activeMonth?.isCurrent && (
          <div style={{fontSize:12.5,color:"#8e8e93",marginTop:5,lineHeight:1.5}}>
            {stats.thisMonth >= stats.avgMonth
              ? `${money(stats.thisMonth - stats.avgMonth)} above your ${money(stats.avgMonth)} average`
              : `${money(stats.avgMonth - stats.thisMonth)} below your ${money(stats.avgMonth)} average — month may not be done`}
          </div>
        )}
      </div>

      {/* Month bars — tap to switch */}
      <div className="card" style={{padding:16,marginBottom:14}}>
        <div style={{fontSize:12.5,fontWeight:600,color:"#8e8e93",marginBottom:14}}>By month</div>
        <div style={{display:"flex",alignItems:"flex-end",gap:8,height:96}}>
          {months.slice().reverse().map(m => {
            const on = m.key === activeKey;
            const h = Math.max(3, (m.total / maxMonth) * 76);
            return (
              <button key={m.key} onClick={()=>setMonthKey(m.key)}
                style={{flex:1,background:"none",border:"none",padding:0,cursor:"pointer",display:"flex",flexDirection:"column",alignItems:"center",gap:6,height:"100%",justifyContent:"flex-end"}}>
                <div style={{fontSize:9.5,color:on?"#30d158":"#48484a",fontWeight:600}}>
                  {m.total>0 ? Math.round(m.total) : ""}
                </div>
                <div style={{width:"100%",height:h,borderRadius:5,
                  background:on?"linear-gradient(180deg,#30d158,#1f8f3c)":"#2c2c2e"}}/>
                <div style={{fontSize:10,color:on?"#fff":"#636366",fontWeight:on?600:400}}>{m.shortLabel}</div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Where it came from */}
      {sources.length > 0 && (
        <>
          <div className="sec">Sources · {activeMonth?.label}</div>
          <div className="grp" style={{marginBottom:14}}>
            {sources.map(s => {
              const pct = activeMonth?.total > 0 ? (s.total / activeMonth.total) * 100 : 0;
              return (
                <div key={s.key} className="row" style={{padding:"12px 14px",flexDirection:"column",alignItems:"stretch",gap:7}}>
                  <div style={{display:"flex",alignItems:"center",gap:10}}>
                    <div style={{flex:1,minWidth:0}}>
                      <div style={{fontSize:14.5,fontWeight:600,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{s.name}</div>
                      <div style={{fontSize:11.5,color:"#636366",marginTop:1}}>{s.count} deposit{s.count===1?"":"s"} · {Math.round(pct)}%</div>
                    </div>
                    <div style={{fontSize:15,fontWeight:700,color:"#30d158",letterSpacing:"-.3px"}}>{money(s.total)}</div>
                  </div>
                  <div className="bar"><div className="fill" style={{width:`${pct}%`,background:"#30d158"}}/></div>
                </div>
              );
            })}
          </div>
        </>
      )}

      {/* Weekly rhythm — the number that matters when income varies */}
      {stats.weeksTracked >= 2 && (
        <>
          <div className="sec">Weekly rhythm</div>
          <div className="card" style={{padding:16,marginBottom:14}}>
            <div style={{display:"flex",gap:14,marginBottom:14}}>
              <div style={{flex:1}}>
                <div style={{fontSize:11,color:"#8e8e93",marginBottom:2}}>Typical week</div>
                <div style={{fontSize:17,fontWeight:700,letterSpacing:"-.4px"}}>{money(stats.avgWeek)}</div>
              </div>
              <div style={{flex:1}}>
                <div style={{fontSize:11,color:"#8e8e93",marginBottom:2}}>Best</div>
                <div style={{fontSize:17,fontWeight:700,color:"#30d158",letterSpacing:"-.4px"}}>{money(stats.bestWeek)}</div>
              </div>
              <div style={{flex:1}}>
                <div style={{fontSize:11,color:"#8e8e93",marginBottom:2}}>Leanest</div>
                <div style={{fontSize:17,fontWeight:700,color:"#ff9f0a",letterSpacing:"-.4px"}}>{money(stats.leanWeek)}</div>
              </div>
            </div>
            <div style={{display:"flex",alignItems:"flex-end",gap:5,height:52,marginBottom:10}}>
              {weeks.slice().reverse().map((w,i) => (
                <div key={i} style={{flex:1,height:Math.max(3,(w.total/maxWeek)*48),borderRadius:4,
                  background:w.isCurrent?"#30d158":"#2c2c2e"}} title={`${w.label}: ${money(w.total)}`}/>
              ))}
            </div>
            {stats.swing > 0.6 && (
              <div style={{fontSize:12,color:"#8e8e93",lineHeight:1.55,paddingTop:10,borderTop:".5px solid rgba(255,255,255,.07)"}}>
                Your weeks swing a lot — best to leanest is a {money(stats.bestWeek - stats.leanWeek)} spread.
                Funding bills off a lean week rather than a good one is the safer habit.
              </div>
            )}
          </div>
        </>
      )}

      {/* The deposits themselves */}
      <div className="sec">Deposits · {activeMonth?.label}</div>
      {monthTx.length === 0 ? (
        <div className="card" style={{padding:20,textAlign:"center",fontSize:13,color:"#636366"}}>
          Nothing recorded this month.
        </div>
      ) : (
        <div className="grp">
          {monthTx.map(t => (
            <button key={t.id} className="row row-tap" onClick={()=>onOpenTx(t)}
              style={{width:"100%",textAlign:"left",background:"none",border:"none",fontFamily:"inherit",color:"#fff"}}>
              <div className="ibox" style={{background:"#30d15822",color:"#30d158"}}>⬇</div>
              <div style={{flex:1,minWidth:0}}>
                <div style={{fontSize:14.5,fontWeight:500,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{t.desc}</div>
                <div style={{fontSize:11.5,color:"#636366",marginTop:1}}>
                  {new Date(t.date+"T00:00:00").toLocaleDateString("en-US",{weekday:"short",month:"short",day:"numeric"})}
                </div>
              </div>
              <div style={{textAlign:"right"}}>
                <div style={{fontSize:15,fontWeight:700,color:"#30d158"}}>+{money(incomeAmount(t))}</div>
                {t.allocations && <div style={{fontSize:11,color:"#636366",marginTop:1}}>of {money(Math.abs(t.amount))}</div>}
              </div>
            </button>
          ))}
        </div>
      )}
    </>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// TRANSACTION DETAIL — move, re-queue, or delete a sorted transaction
// ═════════════════════════════════════════════════════════════════════════════
function TransactionDetail({ tx, envelopes: allEnvelopes, onMove, onRequeue, onDelete, onSetPeriod, onConvertToDeposit, onSplit, onRemoveSplit, onClose }) {
  const [moving, setMoving] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  // Names resolve against every envelope (a payment to an archived bill still
  // says where it went); move targets are active envelopes only.
  const env = allEnvelopes.find(e => e.id === tx.envelopeId);
  const envelopes = allEnvelopes.filter(e => !e.archivedAt);
  const isDeposit = tx.amount <= 0 || tx.kind === "deposit";

  return (
    <Sheet onClose={onClose} title={null}>
      <div style={{textAlign:"center",marginBottom:20}}>
        <div style={{display:"flex",justifyContent:"center",marginBottom:10}}>
          {isDeposit
            ? <div style={{fontSize:44}}>⬇</div>
            : <EnvIcon env={env} size={52} radius={14} />}
        </div>
        <div style={{fontSize:20,fontWeight:700,letterSpacing:"-.5px"}}>{tx.desc}</div>
        <div style={{fontSize:26,fontWeight:700,letterSpacing:"-1px",marginTop:6,color:isDeposit?"#30d158":"#fff"}}>
          {isDeposit?`+${money(Math.abs(tx.amount))}`:`−${money(tx.amount)}`}
        </div>
        <div style={{fontSize:13,color:"#8e8e93",marginTop:6}}>
          {tx.date}{tx.type==="bank"?" · from bank":""}
        </div>
        {!isDeposit && (
          <div style={{display:"inline-block",marginTop:10,background:env?env.color+"22":"#2c2c2e",color:env?env.color:"#8e8e93",borderRadius:20,padding:"5px 14px",fontSize:13,fontWeight:600}}>
            {env ? env.name : "Unassigned"}
          </div>
        )}
      </div>

      {isDeposit && !env ? (
        !moving ? (
          <>
            {tx.allocations ? (
              <div className="grp" style={{marginBottom:8}}>
                {tx.allocations.map(a => {
                  const e = allEnvelopes.find(x => x.id === a.envelopeId);
                  return (
                    <div key={a.envelopeId} className="row">
                      {e ? <EnvIcon env={e} size={30} radius={8} /> : <div className="ibox">?</div>}
                      <div style={{flex:1,minWidth:0}}>
                        <div style={{fontSize:14.5,fontWeight:500}}>{e?.name || "Deleted envelope"}</div>
                        <div style={{fontSize:11.5,color:"#8e8e93",marginTop:1}}>{a.funds ? "Added to funding" : "Recorded — bill was already paid"}</div>
                      </div>
                      <div style={{fontSize:14.5,fontWeight:600,color:"#30d158"}}>{money(a.amount)}</div>
                    </div>
                  );
                })}
                {incomeAmount(tx) > 0.005 && (
                  <div className="row">
                    <div style={{flex:1,fontSize:13,color:"#8e8e93"}}>Rest counts as income</div>
                    <div style={{fontSize:14.5,fontWeight:600}}>{money(incomeAmount(tx))}</div>
                  </div>
                )}
              </div>
            ) : (
              <div className="card" style={{padding:16,marginBottom:8,fontSize:13,color:"#8e8e93",lineHeight:1.55,textAlign:"center"}}>
                Treated as income. It's already in your checking balance, so it isn't
                subtracted from any envelope.
              </div>
            )}
            <button className="btn-dim" style={{marginBottom:8}} onClick={()=>onSplit(tx)}>
              {tx.allocations ? "Edit split" : "Someone paid me back for bills — split it"}
            </button>
            {tx.allocations ? (
              <button className="btn-dim" style={{marginBottom:8}} onClick={()=>onRemoveSplit(tx)}>
                Remove split — count it all as income
              </button>
            ) : (
              <button className="btn-dim" style={{marginBottom:8}} onClick={()=>setMoving(true)}>
                This was a refund — assign it
              </button>
            )}
          </>
        ) : (
          <div className="card" style={{padding:14,marginBottom:8}}>
            <div style={{fontSize:13,color:"#8e8e93",marginBottom:4}}>Refund from…</div>
            <div style={{fontSize:11.5,color:"#636366",marginBottom:10,lineHeight:1.5}}>
              This will subtract from what you've spent in that envelope.
            </div>
            <div style={{display:"flex",flexDirection:"column",gap:7}}>
              {envelopes.map(e => (
                <button key={e.id} onClick={()=>onMove(tx, e.id)}
                  style={{background:"#2c2c2e",border:"none",borderRadius:12,padding:"11px 14px",display:"flex",alignItems:"center",gap:11,cursor:"pointer",fontFamily:"inherit",color:"#fff"}}>
                  <EnvIcon env={e} size={30} radius={8} bg="transparent" />
                  <div style={{flex:1,textAlign:"left"}}>
                    <div style={{fontSize:15,fontWeight:500}}>{e.name}</div>
                    <div style={{fontSize:12,color:"#8e8e93"}}>{TYPE_META[e.type].label}</div>
                  </div>
                  <span style={{color:"#48484a",fontSize:17}}>›</span>
                </button>
              ))}
            </div>
            <button className="btn-dim" style={{marginTop:10}} onClick={()=>setMoving(false)}>Cancel</button>
          </div>
        )
      ) : !moving ? (
        <>
          {/* Which billing period is this payment for? */}
          {env && isBill(env.type) && (() => {
            const options = dueDateOptions(env, tx.date);
            if (!options.length) return null;
            const currentKey = periodDueForTx(env, tx).toISOString().split("T")[0];
            const auto = !tx.periodOverride;
            return (
              <div className="card" style={{padding:14,marginBottom:8}}>
                <div style={{fontSize:13,fontWeight:600,marginBottom:3}}>Which bill is this for?</div>
                <div style={{fontSize:11.5,color:"#8e8e93",lineHeight:1.5,marginBottom:10}}>
                  {auto
                    ? "Matched automatically to the nearest due date. Change it if that's not right."
                    : "You set this manually."}
                </div>
                <div style={{display:"flex",flexDirection:"column",gap:6}}>
                  {options.map(d => {
                    const k = d.toISOString().split("T")[0];
                    const on = k === currentKey;
                    return (
                      <button key={k} onClick={()=>onSetPeriod(tx, on && !auto ? null : k)}
                        style={{background:on?"#c5f13518":"#2c2c2e",border:on?"1px solid #c5f135":"1px solid transparent",
                                borderRadius:11,padding:"10px 13px",display:"flex",alignItems:"center",gap:10,
                                cursor:"pointer",fontFamily:"inherit",color:"#fff",textAlign:"left"}}>
                        <div style={{width:18,height:18,borderRadius:9,flexShrink:0,border:on?"5px solid #c5f135":"1.5px solid #48484a"}}/>
                        <div style={{flex:1}}>
                          <div style={{fontSize:14,fontWeight:500,color:on?"#c5f135":"#fff"}}>
                            {d.toLocaleDateString("en-US",{month:"long",year:"numeric"})}
                          </div>
                          <div style={{fontSize:11,color:"#8e8e93",marginTop:1}}>
                            due {d.toLocaleDateString("en-US",{month:"short",day:"numeric"})}
                            {on && auto ? " · auto-matched" : ""}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
                {!auto && (
                  <button className="btn-mini" style={{marginTop:9,width:"100%",color:"#8e8e93"}}
                    onClick={()=>onSetPeriod(tx, null)}>
                    Back to automatic
                  </button>
                )}
              </div>
            );
          })()}
          <button className="btn-dim" style={{marginBottom:8}} onClick={()=>setMoving(true)}>Move to another envelope</button>
        </>
      ) : (
        <div className="card" style={{padding:14,marginBottom:8}}>
          <div style={{fontSize:13,color:"#8e8e93",marginBottom:10}}>Move to…</div>
          <div style={{display:"flex",flexDirection:"column",gap:7}}>
            {envelopes.filter(e => e.id !== tx.envelopeId).map(e => (
              <button key={e.id} onClick={()=>onMove(tx, e.id)}
                style={{background:"#2c2c2e",border:"none",borderRadius:12,padding:"11px 14px",display:"flex",alignItems:"center",gap:11,cursor:"pointer",fontFamily:"inherit",color:"#fff"}}>
                <EnvIcon env={e} size={30} radius={8} bg="transparent" />
                <div style={{flex:1,textAlign:"left"}}>
                  <div style={{fontSize:15,fontWeight:500}}>{e.name}</div>
                  <div style={{fontSize:12,color:"#8e8e93"}}>{TYPE_META[e.type].label}</div>
                </div>
                <span style={{color:"#48484a",fontSize:17}}>›</span>
              </button>
            ))}
          </div>
          <button className="btn-dim" style={{marginTop:10}} onClick={()=>setMoving(false)}>Cancel</button>
        </div>
      )}

      {!isDeposit && (
        <button className="btn-dim" style={{marginBottom:8}} onClick={()=>onRequeue(tx)}>
          Send back to sort queue
        </button>
      )}

      {!isDeposit && (
        <button className="btn-dim" style={{marginBottom:8}} onClick={()=>onConvertToDeposit(tx)}>
          This is income, not a charge
        </button>
      )}

      {!confirmDel ? (
        <button className="btn-dim" style={{color:"#ff375f"}} onClick={()=>setConfirmDel(true)}>Delete transaction</button>
      ) : (
        <div>
          <div style={{fontSize:12,color:"#8e8e93",lineHeight:1.5,margin:"4px 2px 8px",textAlign:"center"}}>
            Reverses its effect on any envelope and stops it returning on the next sync.
          </div>
          <button className="btn-dim" style={{background:"#ff375f",color:"#fff"}} onClick={()=>onDelete(tx)}>
            Really delete?
          </button>
        </div>
      )}
    </Sheet>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// SYNC INDICATOR — a quiet dot. You should be able to trust it without watching it.
// ═════════════════════════════════════════════════════════════════════════════
function SyncDot({ status }) {
  const map = {
    idle:    { c: "#30d158", t: "Synced" },
    loading: { c: "#8e8e93", t: "Loading…" },
    saving:  { c: "#ffd60a", t: "Saving…" },
    saved:   { c: "#30d158", t: "Saved" },
    error:   { c: "#ff375f", t: "Offline — saved on this device only" },
  };
  const s = map[status] || map.idle;
  return (
    <span title={s.t} style={{display:"inline-flex",alignItems:"center",gap:4}}>
      <span style={{width:6,height:6,borderRadius:3,background:s.c,display:"inline-block",
                    animation: status==="saving"||status==="loading" ? "pulse 1s infinite" : "none"}}/>
      {status === "error" && <span style={{fontSize:10,color:"#ff375f"}}>offline</span>}
    </span>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// SETTINGS — backup, restore, bank, lock
// ═════════════════════════════════════════════════════════════════════════════
function SettingsSheet({ state, saveNow, syncStatus, bankConnected, hasPasskey, onPasskeyChange, miscategorized, onFixDeposits, onDisconnectBank, onLogout, onClose, onToast }) {
  const [restoring, setRestoring] = useState(false);
  const [json, setJson] = useState("");
  const [confirmWipe, setConfirmWipe] = useState(false);

  function exportBackup() {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `budgetgum-backup-${new Date().toISOString().split("T")[0]}.json`;
    a.click();
    URL.revokeObjectURL(url);
    onToast("Backup downloaded");
  }

  async function doRestore() {
    let parsed;
    try {
      parsed = JSON.parse(json);
    } catch {
      onToast("That's not valid JSON");
      return;
    }
    if (!Array.isArray(parsed.envelopes)) {
      onToast("No envelopes found in that backup");
      return;
    }
    await saveNow({ ...EMPTY_STATE, ...parsed });
    onToast(`Restored ${parsed.envelopes.length} envelopes`);
    setRestoring(false);
    setJson("");
    onClose();
  }

  async function wipe() {
    await saveNow(EMPTY_STATE);
    onToast("Everything cleared");
    onClose();
  }

  const importSince = state.importSince || "2026-07-14";
  function setImportSince(v) {
    saveNow({ ...state, importSince: v });
    onToast("Import date updated");
  }

  // Empty the whole sort queue — the unassigned transactions waiting to be
  // filed. This doesn't touch already-sorted transactions or envelope balances;
  // it just discards the backlog of things you never assigned.
  function clearQueue() {
    saveNow({ ...state, unmapped: [] });
    onToast("Sort queue cleared");
  }

  // Drop only the queue items dated before the import cutoff — keeps anything
  // legitimately recent, clears the old backfill.
  function clearOldQueue() {
    const kept = (state.unmapped || []).filter(t => t.date >= importSince);
    const removed = (state.unmapped || []).length - kept.length;
    saveNow({ ...state, unmapped: kept });
    onToast(`Cleared ${removed} old — ${kept.length} kept`);
  }

  return (
    <Sheet onClose={onClose} title="Settings">
      <div className="grp" style={{marginBottom:14}}>
        <div className="row" style={{justifyContent:"space-between"}}>
          <span style={{fontSize:14.5,color:"#8e8e93"}}>Sync</span>
          <span style={{fontSize:14.5,fontWeight:600,color:syncStatus==="error"?"#ff375f":"#30d158"}}>
            {syncStatus==="error" ? "Offline" : "On"}
          </span>
        </div>
        <div className="row" style={{justifyContent:"space-between"}}>
          <span style={{fontSize:14.5,color:"#8e8e93"}}>Envelopes</span>
          <span style={{fontSize:14.5,fontWeight:600}}>{state.envelopes.length}</span>
        </div>
        <div className="row" style={{justifyContent:"space-between"}}>
          <span style={{fontSize:14.5,color:"#8e8e93"}}>Transactions</span>
          <span style={{fontSize:14.5,fontWeight:600}}>{state.transactions.length}</span>
        </div>
      </div>

      {/* Repair for transactions imported before the sign fix */}
      {miscategorized.length > 0 && (
        <div className="grp" style={{marginBottom:8,padding:"13px 15px",border:"1px solid #ffd60a33"}}>
          <div style={{fontSize:14.5,fontWeight:600,marginBottom:3}}>
            {miscategorized.length} deposit{miscategorized.length===1?"":"s"} recorded as charges
          </div>
          <div style={{fontSize:12,color:"#8e8e93",lineHeight:1.5,marginBottom:10}}>
            These match merchants you already receive income from, but were imported before
            deposits were handled correctly. Moving them fixes your income totals and undoes
            any effect they had on envelopes.
          </div>
          <div style={{marginBottom:10}}>
            {miscategorized.slice(0,5).map(t=>(
              <div key={t.id} style={{display:"flex",justifyContent:"space-between",fontSize:12,color:"#aeaeb2",padding:"3px 0"}}>
                <span style={{overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",marginRight:8}}>{t.desc}</span>
                <span style={{flexShrink:0}}>{t.date}</span>
              </div>
            ))}
            {miscategorized.length>5 && (
              <div style={{fontSize:11.5,color:"#636366",marginTop:3}}>+{miscategorized.length-5} more</div>
            )}
          </div>
          <button className="btn-mini" style={{background:"#c5f135",color:"#000",width:"100%"}}
            onClick={onFixDeposits}>
            Move {miscategorized.length} to income
          </button>
        </div>
      )}

      {/* Auto-lock */}
      <div className="grp" style={{marginBottom:8,padding:"13px 15px"}}>
        <div style={{fontSize:14.5,fontWeight:600,marginBottom:3}}>Lock automatically after</div>
        <div style={{fontSize:12,color:"#8e8e93",lineHeight:1.5,marginBottom:10}}>
          Signs you out when you stop using it, so your balances aren't sitting on screen.
        </div>
        <div style={{display:"flex",gap:6}}>
          {[[2,"2m"],[5,"5m"],[10,"10m"],[30,"30m"],[0,"Never"]].map(([m,label])=>{
            const on = (state.autoLockMinutes ?? 2) === m;
            return (
              <button key={m} onClick={()=>{ saveNow({...state, autoLockMinutes:m}); onToast(m===0?"Auto-lock off":`Locks after ${label}`); }}
                style={{flex:1,background:on?"#c5f135":"#2c2c2e",color:on?"#000":"#fff",border:"none",
                        borderRadius:9,padding:"9px 0",fontSize:12.5,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                {label}
              </button>
            );
          })}
        </div>
      </div>

      <FaceIdSettings hasPasskey={hasPasskey} onChange={onPasskeyChange} onToast={onToast} />
      <NotificationSettings state={state} saveNow={saveNow} onToast={onToast} />

      {/* Import cutoff — only pull transactions on/after this date */}
      <div className="grp" style={{marginBottom:8,padding:"13px 15px"}}>
        <div style={{fontSize:14.5,fontWeight:600,marginBottom:3}}>Import transactions from</div>
        <div style={{fontSize:12,color:"#8e8e93",lineHeight:1.5,marginBottom:10}}>
          Bank syncs skip anything before this date, so old history won't land in envelopes you just made.
        </div>
        <input className="in" type="date" value={importSince}
          onChange={e=>setImportSince(e.target.value)} />
      </div>

      {/* Sort queue cleanup */}
      {(state.unmapped || []).length > 0 && (
        <div className="grp" style={{marginBottom:8,padding:"13px 15px"}}>
          <div style={{fontSize:14.5,fontWeight:600,marginBottom:3}}>
            Sort queue · {(state.unmapped || []).length}
          </div>
          <div style={{fontSize:12,color:"#8e8e93",lineHeight:1.5,marginBottom:10}}>
            Unassigned transactions waiting to be filed. Clearing them doesn't affect
            envelope balances or anything you've already sorted.
          </div>
          <button className="btn-dim" style={{marginBottom:8}} onClick={clearOldQueue}>
            Clear ones before {importSince}
          </button>
          <button className="btn-dim" style={{color:"#ff375f"}} onClick={clearQueue}>
            Clear all {(state.unmapped || []).length}
          </button>
        </div>
      )}

      <div style={{fontSize:12,color:"#636366",lineHeight:1.55,marginBottom:14,padding:"0 2px"}}>
        Your budget is stored on the server and syncs across every device you sign into.
        Download a backup anyway — it costs nothing and it's yours.
      </div>

      <button className="btn-dim" style={{marginBottom:8}} onClick={exportBackup}>Download backup</button>

      {!restoring ? (
        <button className="btn-dim" style={{marginBottom:8}} onClick={()=>setRestoring(true)}>Restore from backup</button>
      ) : (
        <div className="card" style={{padding:14,marginBottom:8}}>
          <div style={{fontSize:13,color:"#8e8e93",marginBottom:8,lineHeight:1.5}}>
            Paste a backup JSON. This <strong style={{color:"#ff9f0a"}}>replaces everything</strong> currently in the app.
          </div>
          <textarea value={json} onChange={e=>setJson(e.target.value)} placeholder='{"envelopes":[...]}'
            style={{background:"#2c2c2e",border:"none",color:"#fff",borderRadius:10,padding:12,width:"100%",height:120,
                    fontFamily:"ui-monospace,monospace",fontSize:11.5,resize:"vertical",outline:"none",marginBottom:8}}/>
          <div style={{display:"flex",gap:8}}>
            <button className="btn-dim" style={{flex:1}} onClick={()=>{setRestoring(false);setJson("");}}>Cancel</button>
            <button className="btn-green" style={{flex:1,fontSize:14,padding:13}} onClick={doRestore} disabled={!json.trim()}>Restore</button>
          </div>
        </div>
      )}

      {bankConnected && (
        <button className="btn-dim" style={{marginBottom:8}} onClick={onDisconnectBank}>Disconnect bank</button>
      )}

      <button className="btn-dim" style={{marginBottom:8}} onClick={onLogout}>Lock app</button>

      {!confirmWipe ? (
        <button className="btn-dim" style={{color:"#ff375f"}} onClick={()=>setConfirmWipe(true)}>Erase all data</button>
      ) : (
        <button className="btn-dim" style={{background:"#ff375f",color:"#fff"}} onClick={wipe}>
          Really erase everything?
        </button>
      )}
    </Sheet>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// A short name for this device, so Settings can say what's subscribed.
function deviceLabel() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) return "iPad";
  if (/Android/.test(ua)) return "Android";
  if (/Macintosh/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows";
  return "Browser";
}

function Toggle({ on, onClick }) {
  return (
    <button onClick={onClick} aria-pressed={on}
      style={{width:46,height:28,borderRadius:14,border:"none",cursor:"pointer",flexShrink:0,position:"relative",
              background:on?"#30d158":"#3a3a3c",transition:"background .15s"}}>
      <span style={{position:"absolute",top:3,left:on?21:3,width:22,height:22,borderRadius:11,background:"#fff",transition:"left .15s"}}/>
    </button>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// Face ID / Touch ID unlock via passkeys. Adding one requires being signed in,
// so the password stays the root of trust (and the fallback).
function FaceIdSettings({ hasPasskey, onChange, onToast }) {
  const [busy, setBusy] = useState(false);
  const [confirmOff, setConfirmOff] = useState(false);
  if (!browserSupportsWebAuthn()) return null;

  async function add() {
    setBusy(true);
    try {
      const o = await api("/api/passkey", { action: "register-options" });
      if (!o.ok) throw new Error("Couldn't start setup");
      const response = await startRegistration({ optionsJSON: await o.json() });
      const r = await api("/api/passkey", { action: "register-verify", response, label: deviceLabel() });
      if (!r.ok) throw new Error((await r.json().catch(()=>({}))).error || "Setup failed");
      onChange(true);
      onToast("Face ID unlock is on");
    } catch (e) {
      if (e?.name === "InvalidStateError") onToast("This device is already set up");
      else if (e?.name !== "NotAllowedError" && e?.name !== "AbortError") onToast(e.message || "Setup failed");
    }
    setBusy(false);
  }

  async function removeAll() {
    setBusy(true);
    const r = await api("/api/passkey", { action: "remove-all" }).catch(() => null);
    if (r?.ok) { onChange(false); onToast("Face ID unlock turned off"); }
    else onToast("Couldn't turn it off");
    setConfirmOff(false);
    setBusy(false);
  }

  return (
    <div className="grp" style={{marginBottom:8,padding:"13px 15px"}}>
      <div style={{fontSize:14.5,fontWeight:600,marginBottom:3}}>Face ID unlock</div>
      <div style={{fontSize:12,color:"#8e8e93",lineHeight:1.5,marginBottom:10}}>
        {hasPasskey
          ? "On. Unlock with Face ID or Touch ID; your password still works as a backup. Set up each device you use."
          : "Unlock with Face ID or Touch ID instead of typing your password. Your password still works as a backup."}
      </div>
      <div style={{display:"flex",gap:8}}>
        <button className="btn-dim" style={{flex:1}} disabled={busy} onClick={add}>
          {hasPasskey ? "Add this device" : "Set up Face ID"}
        </button>
        {hasPasskey && (
          <button className="btn-dim" disabled={busy}
            style={{flex:1,...(confirmOff ? {background:"#ff375f",color:"#fff"} : {color:"#ff375f"})}}
            onClick={confirmOff ? removeAll : ()=>setConfirmOff(true)}>
            {confirmOff ? "Turn off everywhere?" : "Turn off"}
          </button>
        )}
      </div>
    </div>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// Push notifications. Which DEVICES get them is stored server-side (/api/push);
// WHAT you're told about lives in state.notifications so every device agrees.
// The server checks every couple of hours, 8am–9pm your time (api/notify.js).
function urlBase64ToBytes(b64) {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}

function NotificationSettings({ state, saveNow, onToast }) {
  const prefs = { ...EMPTY_STATE.notifications, ...(state.notifications || {}) };
  const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const installed = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

  const [server, setServer] = useState(null);   // { configured, publicKey, devices }
  const [sub, setSub] = useState(null);         // this device's PushSubscription
  const [busy, setBusy] = useState(false);
  const [threshold, setThreshold] = useState(String(prefs.lowThreshold));

  useEffect(() => {
    fetch("/api/push", { credentials: "same-origin" })
      .then(r => (r.ok ? r.json() : null)).then(setServer).catch(() => setServer(null));
    if (supported) {
      navigator.serviceWorker.getRegistration()
        .then(reg => reg?.pushManager.getSubscription())
        .then(s => setSub(s || null)).catch(() => {});
    }
  }, [supported]);

  function setPref(key, value) {
    saveNow({ ...state, notifications: { ...prefs, [key]: value } });
  }

  async function enable() {
    setBusy(true);
    try {
      // Must be the first thing after the tap — iOS only shows the permission
      // prompt in direct response to a user gesture.
      const perm = await Notification.requestPermission();
      if (perm !== "granted") throw new Error("Notifications are blocked. Allow them in your device's Settings.");
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg) throw new Error("App isn't fully installed yet. Reload and try again.");
      const s = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToBytes(server.publicKey),
      });
      const r = await api("/api/push", {
        action: "subscribe",
        subscription: s.toJSON(),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        label: deviceLabel(),
      });
      if (!r.ok) throw new Error("Server didn't accept the subscription");
      const d = await r.json();
      setSub(s);
      setServer(v => ({ ...v, devices: d.devices }));
      onToast("Notifications on for this device");
    } catch (e) { onToast(e.message || "Couldn't turn on notifications"); }
    setBusy(false);
  }

  async function disable() {
    setBusy(true);
    try {
      const endpoint = sub.endpoint;
      await sub.unsubscribe();
      const r = await api("/api/push", { action: "unsubscribe", endpoint });
      const d = await r.json().catch(() => ({}));
      setSub(null);
      setServer(v => ({ ...v, devices: d.devices ?? Math.max(0, (v?.devices || 1) - 1) }));
      onToast("Notifications off for this device");
    } catch { onToast("Couldn't turn off notifications"); }
    setBusy(false);
  }

  async function test() {
    setBusy(true);
    const r = await api("/api/push", { action: "test" }).catch(() => null);
    const d = r ? await r.json().catch(() => ({})) : {};
    onToast(r?.ok ? `Test sent to ${d.sent} device${d.sent === 1 ? "" : "s"}` : "Test failed");
    setBusy(false);
  }

  const note = (text) => <div style={{fontSize:12,color:"#ff9f0a",lineHeight:1.5,marginBottom:10}}>{text}</div>;
  const prefRow = (label, sub, key) => (
    <div style={{display:"flex",alignItems:"center",gap:12,padding:"10px 0",borderTop:".5px solid rgba(255,255,255,.08)"}}>
      <div style={{flex:1}}>
        <div style={{fontSize:14}}>{label}</div>
        {sub && <div style={{fontSize:11.5,color:"#8e8e93",marginTop:2,lineHeight:1.4}}>{sub}</div>}
      </div>
      <Toggle on={!!prefs[key]} onClick={()=>setPref(key, !prefs[key])} />
    </div>
  );

  return (
    <div className="grp" style={{marginBottom:8,padding:"13px 15px"}}>
      <div style={{fontSize:14.5,fontWeight:600,marginBottom:3}}>Notifications</div>
      <div style={{fontSize:12,color:"#8e8e93",lineHeight:1.5,marginBottom:10}}>
        Checked every couple of hours between 8am and 9pm, even when the app is closed.
      </div>

      {process.env.REACT_APP_DEMO === "1" ? note("Notifications are turned off in the demo. In the real app they arrive on your phone, even when the app is closed.")
        : server && !server.configured ? note("Not set up on the server yet. Add the VAPID keys to Vercel (see SETUP_GUIDE.txt).")
        : isIOS && !installed ? note("On iPhone, notifications only work from the Home Screen app. Tap Share → Add to Home Screen, then open Budgetgum from there.")
        : !supported ? note("This browser doesn't support push notifications.")
        : server && (
          <div style={{display:"flex",gap:8,marginBottom:12}}>
            {sub ? (
              <>
                <button className="btn-dim" style={{flex:1}} disabled={busy} onClick={test}>Send test</button>
                <button className="btn-dim" style={{flex:1,color:"#ff375f"}} disabled={busy} onClick={disable}>Turn off here</button>
              </>
            ) : (
              <button className="btn-green" style={{flex:1,fontSize:14,padding:13}} disabled={busy} onClick={enable}>
                Turn on for this device
              </button>
            )}
          </div>
        )}

      {prefRow("Bills coming due", "Due-date reminders, autopay locks, and anything overdue", "bills")}
      {prefs.bills && (
        <div style={{display:"flex",alignItems:"center",gap:6,padding:"0 0 10px"}}>
          <span style={{fontSize:12,color:"#8e8e93",flex:1}}>First reminder</span>
          {[1,3,5,7].map(d=>{
            const on = prefs.billLeadDays === d;
            return (
              <button key={d} onClick={()=>setPref("billLeadDays", d)}
                style={{background:on?"#c5f135":"#2c2c2e",color:on?"#000":"#fff",border:"none",borderRadius:9,
                        padding:"7px 10px",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                {d}d
              </button>
            );
          })}
        </div>
      )}
      {prefRow("New transactions to sort", null, "sort")}
      {prefRow("Low Safe to Spend", null, "lowBalance")}
      {prefs.lowBalance && (
        <div style={{display:"flex",alignItems:"center",gap:8,padding:"0 0 10px"}}>
          <span style={{fontSize:12,color:"#8e8e93",flex:1}}>Alert below</span>
          <input className="in" type="number" inputMode="decimal" min="0" value={threshold}
            onChange={e=>setThreshold(e.target.value)}
            onBlur={()=>{ const v = Math.max(0, Number(threshold) || 0); setThreshold(String(v)); if (v !== prefs.lowThreshold) setPref("lowThreshold", v); }}
            style={{width:110,padding:"8px 12px",fontSize:14}} />
        </div>
      )}
      {prefRow("0% promo ending", "Debt envelopes with a promo end date", "promo")}
      {prefRow("Money owed to you", "A weekly nudge while a shared bill or IOU is still unpaid", "owed")}

      {server?.configured && (
        <div style={{fontSize:11.5,color:"#636366",marginTop:6}}>
          {server.devices} device{server.devices === 1 ? "" : "s"} receiving notifications
        </div>
      )}
    </div>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// (Components below are unchanged from v2)
// ═════════════════════════════════════════════════════════════════════════════

function EmptyState({ onAdd }) {
  return (
    <div className="card" style={{padding:"36px 24px",textAlign:"center"}}>
      <div style={{fontSize:44,marginBottom:14}}>✉️</div>
      <div style={{fontSize:18,fontWeight:700,letterSpacing:"-.4px",marginBottom:6}}>No envelopes yet</div>
      <div style={{fontSize:14,color:"#636366",lineHeight:1.55,marginBottom:20}}>
        Start with one. A credit card you're paying down, a bill that repeats, or just a grocery budget.
      </div>
      <button className="btn-green" onClick={onAdd}>Create Your First Envelope</button>
    </div>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// SPENDING VIEW — the plan-vs-actual report.
//
// The forward-looking allocation stuff (what's funded, how much to go) lives on
// the envelope cards. THIS tab is the backward-looking mirror: for the selected
// month, what did you plan and what did you actually spend, per category — so
// you can learn your habits and plan next month wiser.
//
// Funded balances never appear here. This is purely about the monthly plan and
// the real debits against it.
// ═════════════════════════════════════════════════════════════════════════════
// Budgets suggested from your own history (suggestedBudget in engine.js).
// Lists only the categories whose plan is meaningfully off — at least $10
// and 10% from the suggestion, either way — so a budget that's close enough
// doesn't nag. Applying one only changes monthlyBudget; nothing is moved.
function BudgetSuggestions({ envelopes, transactions, dataSince, taxRate, onSetBudgets }) {
  const [open, setOpen] = useState(false);
  const rows = useMemo(() => envelopes.map(env => {
    const sug = suggestedBudget(env, transactions, dataSince);
    if (!sug) return null;
    const plan = env.monthlyBudget || 0;
    const diff = sug.amount - plan;                     // − = lower the budget
    if (Math.abs(diff) < Math.max(10, plan * 0.1)) return null;
    return { env, sug, plan, diff };
  }).filter(Boolean).sort((a, b) => a.diff - b.diff), [envelopes, transactions, dataSince]);

  if (!rows.length) return null;
  const net = rows.reduce((s, r) => s + r.diff, 0);    // per month
  const weeklyGig = perPaycheck(Math.abs(net), PAY_FREQUENCY) / (1 - taxRate / 100);
  const applyAll = () => onSetBudgets(Object.fromEntries(rows.map(r => [r.env.id, r.sug.amount])));

  return (
    <div className="card" style={{padding:"14px 16px",marginBottom:16,border:"1px solid #c5f13533"}}>
      <button onClick={()=>setOpen(o=>!o)}
        style={{display:"flex",alignItems:"center",gap:10,width:"100%",background:"none",border:"none",padding:0,color:"#fff",fontFamily:"inherit",textAlign:"left",cursor:"pointer"}}>
        <div style={{flex:1}}>
          <div style={{fontSize:14.5,fontWeight:600}}>Suggested budgets</div>
          <div style={{fontSize:12,color:"#8e8e93",marginTop:2,lineHeight:1.45}}>
            {rows.length} {rows.length===1?"category":"categories"} off from what you really spend
            {net < 0 && <> · using them lowers your weekly gig goal by <span style={{color:"#c5f135",fontWeight:600}}>{money(Math.round(weeklyGig))}</span></>}
            {net > 0 && <> · using them raises your weekly gig goal by <span style={{color:"#ff9f0a",fontWeight:600}}>{money(Math.round(weeklyGig))}</span></>}
          </div>
        </div>
        <span style={{color:"#8e8e93",fontSize:15}}>{open ? "▾" : "▸"}</span>
      </button>

      {open && (
        <>
          {rows.map(({ env, sug, plan, diff }) => (
            <div key={env.id} style={{display:"flex",alignItems:"center",gap:10,padding:"11px 0",borderTop:".5px solid rgba(255,255,255,.07)",marginTop:11}}>
              <EnvIcon env={env} size={30} radius={8} bg="transparent" />
              <div style={{flex:1,minWidth:0}}>
                <div style={{fontSize:14,fontWeight:600}}>{env.name}</div>
                <div style={{fontSize:11.5,color:"#8e8e93",marginTop:1}}>
                  {money(plan)} → <span style={{color:diff<0?"#c5f135":"#ff9f0a",fontWeight:600}}>{money(sug.amount)}</span>
                  {" "}· avg of {sug.months.length} months
                </div>
                <div style={{fontSize:10.5,color:"#48484a",marginTop:1}}>
                  {sug.months.slice().reverse().map(m => `${m.shortLabel} ${money(Math.round(m.spent))}`).join(" · ")}
                </div>
              </div>
              <button className="link" style={{fontSize:13.5,fontWeight:600,color:"#0a84ff"}}
                onClick={()=>onSetBudgets({ [env.id]: sug.amount })}>Use</button>
            </div>
          ))}
          {rows.length > 1 && (
            <button className="btn-green" style={{width:"100%",marginTop:12}} onClick={applyAll}>
              Use all {rows.length} suggestions
            </button>
          )}
          <div style={{fontSize:11,color:"#48484a",marginTop:10,lineHeight:1.5}}>
            Based on your full months of spending in each category (up to 6). The money
            already set aside in each envelope stays where it is.
          </div>
        </>
      )}
    </div>
  );
}

function SpendingView({ envelopes, transactions, dataSince, taxRate = 25, onSetBudgets, onOpen }) {
  const now = new Date();
  const [offset, setOffset] = useState(0);   // 0 = this month, 1 = last month, …

  const viewDate = new Date(now.getFullYear(), now.getMonth() - offset, 1);
  const y = viewDate.getFullYear(), m = viewDate.getMonth();
  const monthLabel = viewDate.toLocaleDateString("en-US", { month: "long", year: "numeric" });
  const isCurrent = offset === 0;

  const rows = envelopes.map(env => {
    const spent = spentInMonth(env, transactions, y, m);
    const plan = env.monthlyBudget || 0;
    return { env, spent, plan, remaining: plan - spent, over: spent > plan && plan > 0,
             pct: plan > 0 ? Math.min(100, (spent / plan) * 100) : 0 };
  }).sort((a, b) => b.spent - a.spent);

  const totalPlan  = rows.reduce((s, r) => s + r.plan, 0);
  const totalSpent = rows.reduce((s, r) => s + r.spent, 0);
  const totalPct   = totalPlan > 0 ? Math.min(100, (totalSpent / totalPlan) * 100) : 0;
  const totalOver  = totalSpent > totalPlan && totalPlan > 0;

  return (
    <>
      <BudgetSuggestions envelopes={envelopes} transactions={transactions} dataSince={dataSince}
        taxRate={taxRate} onSetBudgets={onSetBudgets} />

      {/* Month pager */}
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:16}}>
        <button className="link" style={{fontSize:22,color:"#8e8e93",padding:"0 6px"}}
          onClick={()=>setOffset(o=>o+1)}>‹</button>
        <div style={{textAlign:"center"}}>
          <div style={{fontSize:17,fontWeight:700,letterSpacing:"-.4px"}}>{monthLabel}</div>
          {isCurrent && <div style={{fontSize:11,color:"#8e8e93",marginTop:1}}>this month so far</div>}
        </div>
        <button className="link" style={{fontSize:22,color:offset===0?"#2c2c2e":"#8e8e93",padding:"0 6px"}}
          onClick={()=>setOffset(o=>Math.max(0,o-1))} disabled={offset===0}>›</button>
      </div>

      {/* Month total */}
      <div className="card" style={{padding:"16px 18px",marginBottom:16}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"baseline",marginBottom:10}}>
          <div>
            <div style={{fontSize:11.5,color:"#8e8e93",fontWeight:500,textTransform:"uppercase",letterSpacing:".5px"}}>Spent</div>
            <div style={{fontSize:26,fontWeight:700,letterSpacing:"-1.2px",color:totalOver?"#ff375f":"#fff"}}>{money(totalSpent)}</div>
          </div>
          <div style={{textAlign:"right"}}>
            <div style={{fontSize:11.5,color:"#8e8e93"}}>of {money(totalPlan)} planned</div>
            {totalPlan > 0 && (
              <div style={{fontSize:13,fontWeight:600,color:totalOver?"#ff375f":"#30d158",marginTop:2}}>
                {totalOver ? `${money(totalSpent-totalPlan)} over` : `${money(totalPlan-totalSpent)} left`}
              </div>
            )}
          </div>
        </div>
        <div className="bar" style={{height:6}}>
          <div className="fill" style={{width:`${totalPct}%`,background:totalOver?"#ff375f":"#30d158"}}/>
        </div>
      </div>

      {/* Per-category */}
      <div style={{display:"flex",flexDirection:"column",gap:9}}>
        {rows.map(({env,spent,plan,remaining,over,pct}) => (
          <button key={env.id} className="card row-tap" onClick={()=>onOpen(env)}
            style={{padding:14,width:"100%",textAlign:"left",background:"#1c1c1e",border:"none",fontFamily:"inherit",color:"#fff",cursor:"pointer"}}>
            <div style={{display:"flex",alignItems:"center",gap:11,marginBottom:10}}>
              <EnvIcon env={env} size={34} radius={9} bg="transparent" />
              <div style={{flex:1,minWidth:0}}>
                <div style={{fontSize:15,fontWeight:600}}>{env.name}</div>
                <div style={{fontSize:12,color:over?"#ff375f":"#8e8e93",marginTop:1}}>
                  {plan > 0
                    ? (over ? `${money(spent-plan)} over plan` : `${money(remaining)} left of ${money(plan)}`)
                    : "No plan set"}
                </div>
              </div>
              <div style={{textAlign:"right"}}>
                <div style={{fontSize:16,fontWeight:700,letterSpacing:"-.4px",color:over?"#ff375f":"#fff"}}>{money(spent)}</div>
                {plan > 0 && <div style={{fontSize:10.5,color:"#8e8e93"}}>of {money(plan)}</div>}
              </div>
            </div>
            <div className="bar"><div className="fill" style={{width:`${pct}%`,background:over?"#ff375f":pct>85?"#ffd60a":env.color}}/></div>
          </button>
        ))}
      </div>

      <div style={{fontSize:11.5,color:"#48484a",textAlign:"center",marginTop:16,lineHeight:1.5,padding:"0 20px"}}>
        This is your spending report. Money set aside in each envelope lives on the
        Home and Envelopes screens.
      </div>
    </>
  );
}

// A small manual reminder tag — "Sydney owes $100" — shown on cards and detail.
// Purely something you typed; no math behind it.
// The split progress bar for a shared bill: two lanes, sized to each
// person's share. Yours fills lime as you set money aside (full once the bill
// is paid); theirs fills blue as their transfers come in. If the bill got paid
// before they covered their part, the gap is hatched — the money you fronted,
// i.e. what they owe you. `b` comes from shareBreakdown() in engine.js.
const LIME = "#c5f135", BLUE = "#64d2ff";
const HATCH = `repeating-linear-gradient(135deg, ${BLUE}66 0 3px, transparent 3px 7px)`;
function SharedBar({ b, compact = false, style }) {
  if (!b || b.bill <= 0) return null;
  const h = compact ? 5 : 10;
  const pct = (n, of) => `${of > 0 ? Math.min(100, Math.max(0, n / of * 100)) : 0}%`;
  const lane = (share, fills) => share > 0 && (
    <div style={{flex:share,height:h,background:"#2c2c2e",borderRadius:h/2,overflow:"hidden",display:"flex"}}>
      {fills.map(([n, bg], i) => n > 0.005 && <div key={i} style={{width:pct(n, share),background:bg,height:"100%"}} />)}
    </div>
  );
  const bar = (
    <div style={{display:"flex",gap:3}}>
      {lane(b.yours, [[b.youIn, LIME]])}
      {lane(b.theirs, [[b.theyIn, BLUE], [b.fronted, HATCH]])}
    </div>
  );
  if (compact) return <div style={style}>{bar}</div>;
  const dot = c => <span style={{display:"inline-block",width:8,height:8,borderRadius:4,background:c,marginRight:6,flexShrink:0}} />;
  return (
    <div style={style}>
      <div style={{display:"flex",gap:3,fontSize:11,color:"#8e8e93",marginBottom:5}}>
        {b.yours > 0 && <span style={{flex:b.yours}}>You · {money(b.yours)}</span>}
        {b.theirs > 0 && <span style={{flex:b.theirs,textAlign:b.yours > 0 ? "right" : "left"}}>{b.who} · {money(b.theirs)}</span>}
      </div>
      {bar}
      <div style={{display:"flex",flexDirection:"column",gap:4,marginTop:9,fontSize:12}}>
        {b.yours > 0 && (
          <div style={{display:"flex",alignItems:"center",color:"#c7c7cc"}}>
            {dot(LIME)}<span style={{flex:1}}>You</span>
            <span style={{color:b.youLeft <= 0.005 ? "#30d158" : "#8e8e93"}}>
              {b.billPaid ? "paid ✓" : b.youLeft <= 0.005 ? `${money(b.youIn)} set aside ✓` : `${money(b.youIn)} set aside · ${money(b.youLeft)} to go`}
            </span>
          </div>
        )}
        <div style={{display:"flex",alignItems:"center",color:"#c7c7cc"}}>
          {dot(BLUE)}<span style={{flex:1}}>{b.who}</span>
          <span style={{color:b.theyLeft <= 0.005 ? "#30d158" : "#8e8e93"}}>
            {b.theyLeft <= 0.005 ? `${money(b.theyIn)} sent ✓` : `${money(b.theyIn)} sent · ${money(b.theyLeft)} left`}
          </span>
        </div>
        {b.fronted > 0.005 && (
          <div style={{display:"flex",alignItems:"center",color:BLUE}}>
            <span style={{display:"inline-block",width:8,height:8,borderRadius:2,background:HATCH,border:`1px solid ${BLUE}88`,marginRight:6,flexShrink:0}} />
            <span style={{flex:1}}>You covered {b.who}'s part</span>
            <span style={{fontWeight:700}}>{money(b.fronted)} owed</span>
          </div>
        )}
      </div>
    </div>
  );
}

function FlagTag({ env, style }) {
  if (env.flagAmount == null && !env.flagLabel) return null;
  return (
    <div style={{marginTop:8,background:"#2c2c2e",borderRadius:8,padding:"5px 9px",
                 display:"inline-flex",alignItems:"center",gap:6,maxWidth:"100%",...style}}>
      <span style={{fontSize:10}}>🔖</span>
      {env.flagLabel && <span style={{fontSize:11,color:"#8e8e93",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{env.flagLabel}</span>}
      {env.flagAmount != null && <span style={{fontSize:11.5,fontWeight:700,color:"#64d2ff"}}>{money(env.flagAmount)}</span>}
    </div>
  );
}

function EnvCard({ env, transactions, dataSince, onClick }) {
  const locked = isLocked(env, transactions, dataSince);
  const paid = isPaid(env, transactions, dataSince);

  // ── Spending envelopes get their own layout ──────────────────────────────
  // The headline is the FUNDED BALANCE — real money set aside, carried over
  // month to month. The bar tracks funding progress toward this month's plan
  // (the "am I getting ahead" number), NOT spending. Spending lives in its own
  // tab now. This is the allocation view: how much have I set aside, how much
  // more to fully fund.
  if (env.type === TYPES.SPENDING) {
    const funded = env.funded || 0;
    const plan = env.monthlyBudget || 0;
    const gap = Math.max(0, plan - funded);
    const fullyFunded = plan > 0 && gap <= 0.005;
    const pct = plan > 0 ? Math.min(100, (funded / plan) * 100) : 0;
    const monthLabel = new Date().toLocaleDateString("en-US", { month: "long" });

    return (
      <button className="card env-card" onClick={onClick}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:8}}>
          <EnvIcon env={env} size={34} radius={9} bg="transparent" />
          {fullyFunded && <span style={{fontSize:13,color:"#30d158"}}>✓</span>}
        </div>
        <div style={{fontSize:12,color:"#636366",fontWeight:500,marginBottom:2}}>{env.name}</div>
        <div style={{fontSize:22,fontWeight:700,letterSpacing:"-1px",lineHeight:1.1,color:funded>0?"#c5f135":"#fff"}}>
          {money(funded)}
        </div>
        <div style={{fontSize:11,color:"#48484a",marginBottom:9}}>set aside</div>
        <div className="bar">
          <div className="fill" style={{width:`${pct}%`,background:fullyFunded?"#30d158":"#c5f135"}}/>
        </div>
        <div style={{fontSize:10.5,color:fullyFunded?"#30d158":"#8e8e93",marginTop:7,lineHeight:1.4}}>
          {plan <= 0
            ? "No monthly plan set"
            : fullyFunded
              ? `Fully funded for ${monthLabel} ✓`
              : `of ${money(plan)} · ${money(gap)} to go`}
        </div>
        <FlagTag env={env} />
      </button>
    );
  }

  let big, small, pct, barColor;
  if (env.type === TYPES.DEBT) {
    big = money(env.currentBalance||0); small = "still owed";
    pct = progress(env); barColor = "#30d158";
  } else if (env.type === TYPES.GOAL) {
    big = money(env.currentBalance||0); small = `of ${money(env.targetAmount)}`;
    pct = progress(env); barColor = env.color;
  } else {
    big = money(env.billAmount||0); small = paid ? "paid" : "due";
    pct = paid?100:Math.min(100,((env.funded||0)/(env.billAmount||1))*100);
    barColor = paid?"#30d158":env.color;
  }

  const funded = env.funded || 0;

  return (
    <button className="card env-card" onClick={onClick}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:8}}>
        <EnvIcon env={env} size={34} radius={9} bg="transparent" />
        <div style={{display:"flex",gap:3}}>
          {locked && <span style={{fontSize:13}}>🔒</span>}
          {paid && <span style={{fontSize:13,color:"#30d158"}}>✓</span>}
        </div>
      </div>
      <div style={{fontSize:12,color:"#636366",fontWeight:500,marginBottom:2}}>{env.name}</div>
      <div style={{fontSize:20,fontWeight:700,letterSpacing:"-.9px",lineHeight:1.1,color:"#fff"}}>{big}</div>
      <div style={{fontSize:11,color:"#48484a",marginBottom:9}}>{small}</div>
      <div className="bar"><div className="fill" style={{width:`${pct}%`,background:barColor}}/></div>

      {funded > 0 && (
        <div style={{marginTop:8,background:locked?"#2a2408":"#2c2c2e",borderRadius:8,padding:"5px 8px",
                     display:"flex",alignItems:"center",gap:5}}>
          <span style={{fontSize:10}}>{locked ? "🔒" : "◈"}</span>
          <span style={{fontSize:11,fontWeight:600,color:locked?"#ffd60a":"#c5f135"}}>{money(funded)}</span>
          <span style={{fontSize:9.5,color:"#8e8e93"}}>set aside</span>
        </div>
      )}
      <FlagTag env={env} />
    </button>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// ENVELOPES VIEW — find things fast.
//
// A flat list is fine with six envelopes and useless with twenty. Two controls:
// a filter (All / Spending / Bills) and a sort. In "All", bills come first and
// spending after, because "what's coming up" is the more urgent question — you
// glance here to see what's due, then scroll to the discretionary stuff.
//
// Bills sort by due date by default (soonest first) — the natural "what's next"
// order. Everything can also go alphabetical for when you're hunting a specific
// envelope by name.
// ═════════════════════════════════════════════════════════════════════════════
function EnvelopesView({ envelopes, transactions, dataSince, onOpen, onFund }) {
  const [filter, setFilter] = useState("all");    // all | spending | bills
  const [sort, setSort] = useState("due");        // due | name

  const isBillType = e => isBill(e.type);
  const isSpendType = e => e.type === TYPES.SPENDING;

  const byName = (a, b) => a.name.localeCompare(b.name);
  const byDue = (a, b) => {
    // Active period, so an unsettled bill sorts by the month it's still stuck
    // on — overdue first, where it belongs.
    const ad = activeDueDate(a, transactions, dataSince),
          bd = activeDueDate(b, transactions, dataSince);
    if (ad && bd) return ad - bd;
    if (ad) return -1;
    if (bd) return 1;
    return byName(a, b);
  };

  // Build the sections to show based on the filter.
  const sections = [];
  if (filter === "all" || filter === "bills") {
    const bills = envelopes.filter(isBillType).sort(sort === "name" ? byName : byDue);
    if (bills.length) sections.push({ key: "bills", label: "Bills & Debts", items: bills });
  }
  if (filter === "all" || filter === "spending") {
    const spend = envelopes.filter(isSpendType).sort(byName);   // spending has no due date
    if (spend.length) sections.push({ key: "spending", label: "Spending", items: spend });
  }
  // Goals (and anything else) only surface in "All", after the rest.
  if (filter === "all") {
    const other = envelopes.filter(e => !isBillType(e) && !isSpendType(e)).sort(byName);
    if (other.length) sections.push({ key: "other", label: "Goals", items: other });
  }

  const showSort = filter !== "spending";   // spending is always alphabetical

  return (
    <>
      {/* Filter */}
      <div style={{display:"flex",gap:6,background:"#1c1c1e",borderRadius:11,padding:4,marginBottom:12}}>
        {[["all","All"],["spending","Spending"],["bills","Bills"]].map(([v,label])=>(
          <button key={v} onClick={()=>setFilter(v)}
            style={{flex:1,background:filter===v?"#2c2c2e":"transparent",color:filter===v?"#fff":"#8e8e93",
                    border:"none",borderRadius:8,padding:"8px 0",fontSize:13.5,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
            {label}
          </button>
        ))}
      </div>

      {/* Sort toggle — only where it's meaningful */}
      {showSort && (
        <div style={{display:"flex",justifyContent:"flex-end",marginBottom:14}}>
          <button onClick={()=>setSort(s => s === "due" ? "name" : "due")}
            style={{background:"none",border:"none",color:"#0a84ff",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit",display:"flex",alignItems:"center",gap:5}}>
            <span style={{fontSize:12,color:"#8e8e93"}}>Sort:</span>
            {sort === "due" ? "Due date" : "Name"}
            <span style={{fontSize:10,color:"#8e8e93"}}>⇄</span>
          </button>
        </div>
      )}

      {sections.map((section, i) => (
        <div key={section.key} style={{marginBottom:i < sections.length-1 ? 22 : 0}}>
          {filter === "all" && (
            <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:10}}>
              <div style={{fontSize:12,fontWeight:700,color:"#636366",textTransform:"uppercase",letterSpacing:".6px"}}>{section.label}</div>
              <div style={{flex:1,height:".5px",background:"rgba(255,255,255,.08)"}}/>
              <div style={{fontSize:11,color:"#48484a"}}>{section.items.length}</div>
            </div>
          )}
          <div style={{display:"flex",flexDirection:"column",gap:10}}>
            {section.items.map(env => (
              <EnvRow key={env.id} env={env} transactions={transactions} dataSince={dataSince}
                onOpen={()=>onOpen(env)} onFund={()=>onFund(env)} />
            ))}
          </div>
        </div>
      ))}

      {sections.length === 0 && (
        <div className="card" style={{padding:24,textAlign:"center",fontSize:13,color:"#636366"}}>
          {filter === "spending" ? "No spending envelopes yet." : "No bills yet."}
        </div>
      )}
    </>
  );
}

function EnvRow({ env, transactions, dataSince, onOpen, onFund }) {
  const locked = isLocked(env, transactions, dataSince);
  const paid = isPaid(env, transactions, dataSince);
  const short = shortfall(env, transactions, dataSince);
  const due = activeDueDate(env, transactions, dataSince);
  const key = periodKey(env, transactions, dataSince);
  const overdue = isBill(env.type) && due && daysBetween(new Date(), due) < 0;
  return (
    <div className="card" style={{padding:16}}>
      <div style={{display:"flex",alignItems:"center",gap:12,cursor:"pointer"}} onClick={onOpen}>
        <EnvIcon env={env} size={42} radius={12} bg={env.color+"22"} style={{border:`1px solid ${env.color}33`}} />
        <div style={{flex:1,minWidth:0}}>
          <div style={{display:"flex",alignItems:"center",gap:6}}>
            <span style={{fontSize:16,fontWeight:600,letterSpacing:"-.3px"}}>{env.name}</span>
            {locked && <span style={{fontSize:12}}>🔒</span>}
            {paid && <span style={{fontSize:12,color:"#30d158"}}>✓</span>}
          </div>
          <div style={{fontSize:12,color:"#636366",marginTop:2}}>
            {TYPE_META[env.type].label}
            {isBill(env.type) && due && ` · due ${due.toLocaleDateString("en-US",{month:"short",day:"numeric"})}`}
            {overdue && !paid && " · overdue"}
            {env.autopay && " · autopay"}
          </div>
        </div>
        <span style={{color:"#48484a",fontSize:18}}>›</span>
      </div>
      {isBill(env.type) && !paid && (
        <div style={{marginTop:12,paddingTop:12,borderTop:".5px solid rgba(255,255,255,.07)"}}>
          <div style={{display:"flex",justifyContent:"space-between",fontSize:12,marginBottom:6}}>
            <span style={{color:"#8e8e93"}}>
              Funded {money(env.funded||0)} / {money(targetAmount(env, key))}
              {due && ` for ${periodLabel(due)}`}
            </span>
            {short>0 && <span style={{color:"#ffd60a",fontWeight:600}}>{money(short)} short</span>}
          </div>
          <div className="bar" style={{marginBottom:10}}>
            <div className="fill" style={{width:`${Math.min(100,((env.funded||0)/(targetAmount(env, key)||1))*100)}%`,background:short>0?"#ffd60a":"#30d158"}}/>
          </div>
          <button className="btn-dim" style={{padding:10,fontSize:14}} onClick={onFund} disabled={locked}>
            {locked ? "🔒 Locked" : "Fund"}
          </button>
        </div>
      )}
    </div>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// BILLS VIEW — today up top, unpaid grouped by month, then a paid archive.
// The whole point: no bill is ever in an ambiguous state.
// ═════════════════════════════════════════════════════════════════════════════
// The Bills tab: a switch between the original List (grouped by month), a
// week-by-week breakdown of one month, and a month calendar. The choice is
// remembered on this device.
const BILLS_VIEW_KEY = "bg_bills_view";
function BillsView(props) {
  const [view, setViewState] = useState(() => {
    try { return localStorage.getItem(BILLS_VIEW_KEY) || "list"; } catch { return "list"; }
  });
  const setView = v => { setViewState(v); try { localStorage.setItem(BILLS_VIEW_KEY, v); } catch {} };
  return (
    <>
      <div style={{display:"flex",gap:6,background:"#1c1c1e",borderRadius:11,padding:4,marginBottom:16}}>
        {[["list","List"],["weeks","Weeks"],["calendar","Calendar"]].map(([v,label])=>(
          <button key={v} onClick={()=>setView(v)}
            style={{flex:1,background:view===v?"#2c2c2e":"transparent",color:view===v?"#fff":"#8e8e93",
                    border:"none",borderRadius:8,padding:"8px 0",fontSize:13.5,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
            {label}
          </button>
        ))}
      </div>
      {view === "list" && <BillsList {...props} />}
      {view === "weeks" && <BillsByWeek {...props} />}
      {view === "calendar" && <BillsCalendar {...props} />}
    </>
  );
}

// ── Shared pieces for the Weeks and Calendar views ──────────────────────────
const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const OCC_STYLE = {
  paid:    { label: "Paid",    color: "#30d158" },
  overdue: { label: "Overdue", color: "#ff375f" },
  due:     { label: null,      color: "#fff" },
  nodata:  { label: "—",       color: "#636366" },
};

function MonthPager({ offset, setOffset, label, sub }) {
  return (
    <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:14}}>
      <button className="link" style={{fontSize:22,color:"#8e8e93",padding:"0 6px"}} onClick={()=>setOffset(o=>o-1)}>‹</button>
      <div style={{textAlign:"center"}}>
        <div style={{fontSize:17,fontWeight:700,letterSpacing:"-.4px"}}>{label}</div>
        {sub && <div style={{fontSize:11.5,color:"#8e8e93",marginTop:1}}>{sub}</div>}
      </div>
      <button className="link" style={{fontSize:22,color:"#8e8e93",padding:"0 6px"}} onClick={()=>setOffset(o=>o+1)}>›</button>
    </div>
  );
}

function useMonthBills(bills, transactions, dataSince, offset) {
  const now = new Date();
  const first = new Date(now.getFullYear(), now.getMonth() + offset, 1);
  const last = new Date(first.getFullYear(), first.getMonth() + 1, 0);
  const occ = useMemo(() => billCalendar(bills, transactions, first, last, dataSince),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [bills, transactions, dataSince, offset]);
  const total = occ.reduce((s, o) => s + o.amount, 0);
  const paid = occ.filter(o => o.status === "paid").reduce((s, o) => s + o.amount, 0);
  return { first, last, occ, total, paid,
    label: first.toLocaleDateString("en-US", { month: "long", year: "numeric" }),
    sub: occ.length ? `${money(Math.round(total))} in bills · ${money(Math.round(paid))} paid` : "No bills due" };
}

// The week-by-week earning plan (weeklyPlan in engine.js), long enough to
// reach the end of the month being viewed. Returns a lookup by week start.
function useWeekPlan(envelopes, transactions, dataSince, taxRate, monthLast) {
  return useMemo(() => {
    const week0 = weekStartOf(new Date());
    const weeks = Math.floor(daysBetween(week0, weekStartOf(monthLast)) / 7) + 1;
    if (weeks < 1) return new Map();
    const rows = weeklyPlan(envelopes, transactions, { dataSince, weeks: Math.min(weeks, 60), taxRate });
    return new Map(rows.map(r => [r.start.getTime(), r]));
  }, [envelopes, transactions, dataSince, taxRate, monthLast]);
}

// "Earn $X this week", with what it's made of. Collapsed shows one line.
function WeekPlanCard({ row, taxRate, open: startOpen = false, isNow }) {
  const [open, setOpen] = useState(startOpen);
  if (!row) return null;
  const due = row.dueThisWeek;
  const covered = due.reduce((s, d) => s + (d.amount - d.remaining), 0);
  const line = (label, val, sub, color = "#fff") => val > 0.5 && (
    <div style={{display:"flex",alignItems:"baseline",gap:8,padding:"6px 0",borderTop:".5px solid rgba(255,255,255,.07)"}}>
      <div style={{flex:1}}>
        <div style={{fontSize:13}}>{label}</div>
        {sub && <div style={{fontSize:11,color:"#636366",marginTop:1,lineHeight:1.4}}>{sub}</div>}
      </div>
      <div style={{fontSize:13.5,fontWeight:600,color}}>{money(Math.round(val))}</div>
    </div>
  );
  return (
    <div className="card" style={{padding:"11px 13px",marginBottom:10,border:isNow?"1px solid #c5f13544":"none"}}>
      <button type="button" onClick={()=>setOpen(o=>!o)}
        style={{display:"flex",alignItems:"center",width:"100%",background:"none",border:"none",padding:0,color:"#fff",fontFamily:"inherit",cursor:"pointer",textAlign:"left"}}>
        <div style={{flex:1,fontSize:12.5,color:"#8e8e93"}}>{isNow ? "Earn this week" : "Earn that week"}</div>
        <div style={{fontSize:17,fontWeight:700,letterSpacing:"-.5px",color:"#c5f135"}}>{money(Math.ceil(row.earn))}</div>
        <span style={{color:"#636366",fontSize:13,marginLeft:8}}>{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div style={{marginTop:8}}>
          {line("Bills due this week", row.billsDue,
            due.length ? due.map(d => d.env.name).join(", ") + (covered > 0.5 ? ` · ${money(Math.round(covered))} already set aside` : "") : null)}
          {due.length > 0 && row.billsDue <= 0.5 && (
            <div style={{fontSize:11.5,color:"#30d158",padding:"6px 0",borderTop:".5px solid rgba(255,255,255,.07)"}}>
              ✓ Bills due this week are already covered
            </div>
          )}
          {line("Set aside for later bills", row.setAside, "A share of bills due in the coming weeks")}
          {line("Spending budgets", row.spending, "Your monthly budgets, per week")}
          {line("Goals", row.goals)}
          {line(`Taxes (${taxRate}%)`, row.taxes, null, "#8e8e93")}
        </div>
      )}
    </div>
  );
}

function BillOccRow({ o, showDay = true, onOpen }) {
  const st = OCC_STYLE[o.status];
  const auto = o.env.autopay && o.status === "due";
  return (
    <button className="row row-tap" onClick={()=>onOpen(o.env)}
      style={{width:"100%",textAlign:"left",background:"none",border:"none",fontFamily:"inherit",color:"#fff",gap:11}}>
      <EnvIcon env={o.env} size={32} radius={9} />
      <div style={{flex:1,minWidth:0}}>
        <div style={{fontSize:14.5,fontWeight:500,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",
          color:o.status==="paid"?"#8e8e93":"#fff"}}>{o.env.name}</div>
        <div style={{fontSize:11.5,color:"#636366",marginTop:1}}>
          {showDay && o.due.toLocaleDateString("en-US",{weekday:"short",month:"short",day:"numeric"})}
          {showDay && (st.label || auto) && " · "}
          {st.label && <span style={{color:st.color,fontWeight:600}}>{st.label}</span>}
          {!st.label && auto && "Autopay"}
        </div>
      </div>
      <div style={{fontSize:15,fontWeight:700,letterSpacing:"-.3px",color:st.color,
        textDecoration:o.status==="paid"?"line-through":"none",textDecorationColor:"#30d15888"}}>
        {money(o.amount)}
      </div>
    </button>
  );
}

// ── Weeks: one month, cut into Sunday–Saturday weeks ────────────────────────
function BillsByWeek({ bills, envelopes = [], transactions, dataSince, taxRate = 25, onOpen }) {
  const [offset, setOffset] = useState(0);
  const m = useMonthBills(bills, transactions, dataSince, offset);
  const today = startOfDay(new Date());
  const plan = useWeekPlan(envelopes, transactions, dataSince, taxRate, m.last);

  const weeks = [];
  let ws = new Date(m.first); ws.setDate(ws.getDate() - ws.getDay());
  while (ws <= m.last) {
    const we = new Date(ws); we.setDate(we.getDate() + 6);
    const s0 = ws, e0 = we;
    const items = m.occ.filter(o => o.due >= s0 && o.due <= e0);
    weeks.push({ start: new Date(ws), end: we, items });
    ws = new Date(ws); ws.setDate(ws.getDate() + 7);
  }
  const fmt = d => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });

  return (
    <>
      <MonthPager offset={offset} setOffset={setOffset} label={m.label} sub={m.sub} />
      {weeks.map(w => {
        const due = w.items.filter(o => o.status !== "paid" && o.status !== "nodata").reduce((s, o) => s + o.amount, 0);
        const all = w.items.reduce((s, o) => s + o.amount, 0);
        const isNow = today >= w.start && today <= w.end;
        // Clip the week's label to the month so "Nov 30 – Dec 6" reads as "Dec 1 – 6".
        const a = w.start < m.first ? m.first : w.start, b = w.end > m.last ? m.last : w.end;
        return (
          <div key={w.start.toISOString()} style={{marginBottom:18}}>
            <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:9}}>
              <div style={{fontSize:12.5,fontWeight:700,textTransform:"uppercase",letterSpacing:".7px",color:isNow?"#c5f135":"#8e8e93"}}>
                {fmt(a)} – {a.getMonth()===b.getMonth() ? b.getDate() : fmt(b)}
              </div>
              {isNow && <div style={{fontSize:10.5,fontWeight:700,color:"#000",background:"#c5f135",borderRadius:6,padding:"1px 6px"}}>THIS WEEK</div>}
              <div style={{flex:1,height:".5px",background:"rgba(255,255,255,.1)"}}/>
              <div style={{fontSize:12,fontWeight:600,color:due>0?"#ffd60a":"#48484a"}}>
                {w.items.length ? (due > 0 ? `${money(Math.round(due))} due` : `${money(Math.round(all))} · all paid`) : "—"}
              </div>
            </div>
            <WeekPlanCard row={plan.get(w.start.getTime())} taxRate={taxRate} isNow={isNow} open={isNow} />
            {w.items.length === 0 ? (
              <div style={{fontSize:12.5,color:"#48484a",padding:"2px 2px 0"}}>No bills this week</div>
            ) : (
              <div className="grp">
                {w.items.map(o => <BillOccRow key={o.env.id + o.key} o={o} onOpen={onOpen} />)}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

// ── Calendar: a month grid, tap a day to see what's due ─────────────────────
function BillsCalendar({ bills, envelopes = [], transactions, dataSince, taxRate = 25, onOpen }) {
  const [offset, setOffset] = useState(0);
  const [picked, setPicked] = useState(null);
  const m = useMonthBills(bills, transactions, dataSince, offset);
  const today = startOfDay(new Date());
  const plan = useWeekPlan(envelopes, transactions, dataSince, taxRate, m.last);

  // Default selection: today if it's in view, else the month's first bill day.
  const selected = picked && picked.getMonth() === m.first.getMonth() && picked.getFullYear() === m.first.getFullYear()
    ? picked
    : (today.getMonth() === m.first.getMonth() && today.getFullYear() === m.first.getFullYear()) ? today
    : (m.occ[0]?.due || m.first);
  const changeMonth = f => { setPicked(null); setOffset(f); };

  const cells = [];
  for (let i = 0; i < m.first.getDay(); i++) cells.push(null);
  for (let d = 1; d <= m.last.getDate(); d++) cells.push(new Date(m.first.getFullYear(), m.first.getMonth(), d));
  const dayItems = d => m.occ.filter(o => sameDay(o.due, d));
  const selItems = dayItems(selected);

  return (
    <>
      <MonthPager offset={offset} setOffset={changeMonth} label={m.label} sub={m.sub} />
      <div className="card" style={{padding:"10px 8px 8px",marginBottom:14}}>
        <div style={{display:"grid",gridTemplateColumns:"repeat(7,1fr)",marginBottom:4}}>
          {DOW.map(d => <div key={d} style={{textAlign:"center",fontSize:10.5,fontWeight:600,color:"#636366"}}>{d[0]}</div>)}
        </div>
        <div style={{display:"grid",gridTemplateColumns:"repeat(7,1fr)",gap:3}}>
          {cells.map((d, i) => {
            if (!d) return <div key={"e"+i}/>;
            const items = dayItems(d);
            const isSel = sameDay(d, selected), isToday = sameDay(d, today);
            const hasOverdue = items.some(o => o.status === "overdue");
            const allPaid = items.length > 0 && items.every(o => o.status === "paid");
            return (
              <button key={i} onClick={()=>setPicked(d)}
                style={{minHeight:54,borderRadius:9,border:isToday?"1.5px solid #c5f135":"1.5px solid transparent",
                  background:isSel?"#2c2c2e":"transparent",color:"#fff",fontFamily:"inherit",cursor:"pointer",
                  display:"flex",flexDirection:"column",alignItems:"center",padding:"5px 1px 4px",gap:3}}>
                <div style={{fontSize:12.5,fontWeight:isToday?700:500,color:d<today&&!isToday?"#636366":"#fff"}}>{d.getDate()}</div>
                {items.length > 0 && (
                  <div style={{display:"flex",flexWrap:"wrap",justifyContent:"center",gap:2,opacity:allPaid?.45:1}}>
                    {items.slice(0, 2).map(o => <EnvIcon key={o.env.id+o.key} env={o.env} size={15} radius={4} />)}
                    {items.length > 2 && <div style={{fontSize:9,color:"#8e8e93",lineHeight:"15px"}}>+{items.length-2}</div>}
                  </div>
                )}
                {items.length > 0 && (
                  <div style={{width:4,height:4,borderRadius:2,background:hasOverdue?"#ff375f":allPaid?"#30d158":"#ffd60a"}}/>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {(() => {
        const ws = weekStartOf(selected);
        const row = plan.get(ws.getTime());
        if (!row) return null;
        const we = new Date(ws); we.setDate(we.getDate() + 6);
        const fmt = d => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
        return (
          <>
            <div className="sec">Week of {fmt(ws)} – {fmt(we)}</div>
            <WeekPlanCard key={ws.getTime()} row={row} taxRate={taxRate} isNow={sameDay(ws, weekStartOf(today))} open />
          </>
        );
      })()}

      <div className="sec">{selected.toLocaleDateString("en-US",{weekday:"long",month:"long",day:"numeric"})}</div>
      {selItems.length === 0 ? (
        <div className="card" style={{padding:18,textAlign:"center",fontSize:13,color:"#636366"}}>Nothing due this day.</div>
      ) : (
        <div className="grp">{selItems.map(o => <BillOccRow key={o.env.id+o.key} o={o} showDay={false} onOpen={onOpen} />)}</div>
      )}
      <div style={{display:"flex",justifyContent:"center",gap:14,marginTop:14,fontSize:11,color:"#636366"}}>
        {[["#ffd60a","Due"],["#30d158","Paid"],["#ff375f","Overdue"]].map(([c,l]) => (
          <span key={l} style={{display:"flex",alignItems:"center",gap:5}}><span style={{width:6,height:6,borderRadius:3,background:c}}/>{l}</span>
        ))}
      </div>
    </>
  );
}

// ── List: the original view — overdue, then unpaid by month, then paid ──────
function BillsList({ bills, transactions, dataSince, onOpen, onMarkPaid }) {
  const today = new Date();
  const todayStr = today.toLocaleDateString("en-US", { weekday:"long", month:"long", day:"numeric" });

  const allUnpaid = bills.filter(b => !isPaid(b, transactions, dataSince))
    .map(b => ({ env: b, due: activeDueDate(b, transactions, dataSince), overdue: overdueInfo(b, transactions, dataSince) }))
    .sort((a,b) => (a.due||0) - (b.due||0));

  // A bill that came due unpaid stays parked on that period (see
  // `activeDueDate`), so it groups under the month it's actually for. It still
  // gets pulled into its own section at the top, where it reads as what it is:
  // late, not upcoming.
  const overdue = allUnpaid.filter(x => x.overdue);
  const unpaid  = allUnpaid.filter(x => !x.overdue);

  const paid = bills.filter(b => isPaid(b, transactions, dataSince))
    .map(b => ({ env: b, due: activeDueDate(b, transactions, dataSince) }))
    .sort((a,b) => (a.due||0) - (b.due||0));

  // Group the rest by "Month Year" of the due date, preserving sort order.
  const groups = [];
  const seen = new Map();
  for (const item of unpaid) {
    const label = item.due
      ? item.due.toLocaleDateString("en-US", { month:"long", year:"numeric" })
      : "No date";
    if (!seen.has(label)) { seen.set(label, groups.length); groups.push({ label, items: [] }); }
    groups[seen.get(label)].items.push(item);
  }

  const totalDue = allUnpaid.reduce((s,x) => s + Math.max(0, targetAmount(x.env, periodKey(x.env, transactions, dataSince)) - (x.env.funded||0)), 0);

  return (
    <>
      {/* Today + at-a-glance */}
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-end",marginBottom:16}}>
        <div>
          <div style={{fontSize:12,color:"#8e8e93",fontWeight:600,textTransform:"uppercase",letterSpacing:".5px",marginBottom:2}}>Today</div>
          <div style={{fontSize:19,fontWeight:700,letterSpacing:"-.5px"}}>{todayStr}</div>
        </div>
        <div style={{textAlign:"right"}}>
          <div style={{fontSize:12,color:"#8e8e93"}}>{allUnpaid.length} unpaid</div>
          {totalDue>0 && <div style={{fontSize:15,fontWeight:700,color:"#ffd60a",letterSpacing:"-.4px"}}>{money(totalDue)} to fund</div>}
        </div>
      </div>

      {allUnpaid.length === 0 && (
        <div className="card" style={{padding:"22px 20px",textAlign:"center",marginBottom:22,border:"1px solid #30d15833"}}>
          <div style={{fontSize:30,marginBottom:8}}>✓</div>
          <div style={{fontSize:15,fontWeight:600,color:"#30d158"}}>Every bill is handled</div>
          <div style={{fontSize:13,color:"#636366",marginTop:3}}>Nothing outstanding. Nice.</div>
        </div>
      )}

      {/* Overdue — pulled to the top, out of the month it would otherwise hide in */}
      {overdue.length > 0 && (
        <div style={{marginBottom:22}}>
          <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:10}}>
            <div style={{fontSize:12.5,fontWeight:700,color:"#ff375f",textTransform:"uppercase",letterSpacing:".7px"}}>
              Overdue
            </div>
            <div style={{flex:1,height:".5px",background:"rgba(255,55,95,.25)"}}/>
            <div style={{fontSize:11,color:"#ff375f"}}>{overdue.length}</div>
          </div>
          <div style={{display:"flex",flexDirection:"column",gap:9}}>
            {overdue.map(({env}) => (
              <BillRow key={env.id} env={env} transactions={transactions} dataSince={dataSince}
                onOpen={()=>onOpen(env)} onMarkPaid={()=>onMarkPaid(env)} />
            ))}
          </div>
        </div>
      )}

      {/* Unpaid, grouped by month */}
      {groups.map(group => (
        <div key={group.label} style={{marginBottom:20}}>
          <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:10}}>
            <div style={{fontSize:12.5,fontWeight:700,color:"#c5f135",textTransform:"uppercase",letterSpacing:".7px"}}>{group.label}</div>
            <div style={{flex:1,height:".5px",background:"rgba(255,255,255,.1)"}}/>
            <div style={{fontSize:11,color:"#48484a"}}>{group.items.length}</div>
          </div>
          <div style={{display:"flex",flexDirection:"column",gap:9}}>
            {group.items.map(({env}) => (
              <BillRow key={env.id} env={env} transactions={transactions} dataSince={dataSince}
                onOpen={()=>onOpen(env)} onMarkPaid={()=>onMarkPaid(env)} />
            ))}
          </div>
        </div>
      ))}

      {/* Paid archive — the reassurance zone */}
      {paid.length > 0 && (
        <div style={{marginTop:6}}>
          <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:10}}>
            <div style={{fontSize:12.5,fontWeight:700,color:"#30d158",textTransform:"uppercase",letterSpacing:".7px"}}>Paid This Period</div>
            <div style={{flex:1,height:".5px",background:"rgba(255,255,255,.1)"}}/>
            <div style={{fontSize:11,color:"#48484a"}}>{paid.length}</div>
          </div>
          <div style={{display:"flex",flexDirection:"column",gap:9}}>
            {paid.map(({env}) => (
              <PaidBillRow key={env.id} env={env} transactions={transactions} dataSince={dataSince} onOpen={()=>onOpen(env)} />
            ))}
          </div>
        </div>
      )}
    </>
  );
}

// A paid bill, styled like a receipt — unmistakable, settled, with the real
// cleared amount and date. This is the confirmation an anxious brain needs.
function PaidBillRow({ env, transactions, dataSince, onOpen }) {
  const key = periodKey(env, transactions, dataSince);
  const actual = paidThisPeriod(env, transactions, dataSince);
  const manual = actual <= 0;   // paid via manual mark, no cleared transaction
  const hist = paymentHistory(env, transactions, 2, dataSince);
  const paidDate = hist.find(h => h.key === key)?.paidDate ?? hist[0]?.paidDate;

  return (
    <button className="card row-tap" onClick={onOpen}
      style={{padding:"13px 15px",width:"100%",textAlign:"left",border:"1px solid #30d15825",background:"#16211a",fontFamily:"inherit",color:"#fff",cursor:"pointer"}}>
      <div style={{display:"flex",alignItems:"center",gap:11}}>
        <div className="ibox" style={{background:"#30d15826",color:"#30d158",fontSize:18}}>✓</div>
        <div style={{flex:1,minWidth:0}}>
          <div style={{fontSize:15,fontWeight:600}}>{env.name}</div>
          <div style={{fontSize:12,color:"#30d158",marginTop:2,fontWeight:500}}>
            {manual ? "Marked paid" : `Paid${paidDate?` ${new Date(paidDate+"T00:00:00").toLocaleDateString("en-US",{month:"short",day:"numeric"})}`:""}`}
          </div>
        </div>
        <div style={{textAlign:"right"}}>
          <div style={{fontSize:15,fontWeight:700,color:"#30d158"}}>{money(manual ? targetAmount(env, key) : actual)}</div>
          <div style={{fontSize:10.5,color:"#8e8e93"}}>{manual ? "confirmed" : "cleared"}</div>
        </div>
      </div>

      {isShared(env) && (() => {
        const b = shareBreakdown(env, key, transactions, dataSince);
        if (!b) return null;
        return (
          <div style={{marginTop:10}}>
            <SharedBar b={b} compact />
            <div style={{display:"flex",justifyContent:"space-between",fontSize:11,color:"#8e8e93",marginTop:5}}>
              <span>You {b.billPaid || b.youLeft <= 0.005 ? "✓" : `${money(b.youIn)} of ${money(b.yours)}`}</span>
              <span style={{color:b.fronted > 0.005 ? "#64d2ff" : b.theyLeft <= 0.005 ? "#30d158" : "#8e8e93"}}>
                {b.who} {b.theyLeft <= 0.005 ? "✓" : b.fronted > 0.005 ? `owes ${money(b.fronted)}` : `${money(b.theyIn)} of ${money(b.theirs)}`}
              </span>
            </div>
          </div>
        );
      })()}

      {/* The envelope-wide flag — kept visible after payment, since a
          shared-bill reminder matters most once you've fronted the money. */}
      {(env.flagAmount != null || env.flagLabel) && (
        <div style={{marginTop:9,display:"flex",alignItems:"center",gap:6,
                     background:"#2c2c2e",borderRadius:8,padding:"6px 10px"}}>
          <span style={{fontSize:11}}>🔖</span>
          {env.flagLabel && <span style={{fontSize:11.5,color:"#8e8e93",flex:1}}>{env.flagLabel}</span>}
          {env.flagAmount != null && <span style={{fontSize:12,fontWeight:700,color:"#64d2ff"}}>{money(env.flagAmount)}</span>}
        </div>
      )}

      {/* Per-period reminder — stays visible after the bill is paid, since
          that's the whole point (e.g. "Sydney owes $71"). */}
      {noteActive(env, key, transactions) && (
        <div style={{marginTop:9,display:"flex",alignItems:"center",gap:6,
                     background:"#2c2c2e",borderRadius:8,padding:"6px 10px"}}>
          <span style={{fontSize:11}}>{!shareCovers(env, key) && owedStatus(env, key, transactions) ? "🤝" : "🔖"}</span>
          <span style={{fontSize:11.5,color:"#8e8e93",flex:1}}>{noteSummary(env, key, transactions)}</span>
        </div>
      )}
    </button>
  );
}

function BillRow({ env, transactions, dataSince, onOpen, onMarkPaid }) {
  const paid = isPaid(env, transactions, dataSince);
  const locked = isLocked(env, transactions, dataSince);
  const due = activeDueDate(env, transactions, dataSince);
  const days = due ? daysBetween(new Date(), due) : null;
  const key = periodKey(env, transactions, dataSince);
  const amt = targetAmount(env, key);
  const actual = paidThisPeriod(env, transactions, dataSince);
  const overdue = paid ? null : overdueInfo(env, transactions, dataSince);
  const urg = overdue ? "#ff375f" : days===null?"#8e8e93":days<=1?"#ff375f":days<=5?"#ffd60a":"#30d158";
  return (
    <div className="card" style={{padding:"13px 15px",opacity:paid?.55:1,
      border: overdue && !overdue.pending ? "1px solid #ff375f66" : "1px solid transparent",
      background: overdue && !overdue.pending ? "#241014" : undefined}}>
      {overdue && (
        <div style={{display:"flex",alignItems:"center",gap:7,marginBottom:10,paddingBottom:10,
          borderBottom:".5px solid rgba(255,255,255,.08)"}}>
          <span style={{fontSize:14}}>{overdue.pending ? "⏳" : "🚨"}</span>
          <div style={{fontSize:12,fontWeight:600,color:overdue.pending?"#ffd60a":"#ff375f",lineHeight:1.4}}>
            {overdue.pending
              ? `Due ${overdue.period.dueDate.toLocaleDateString("en-US",{month:"short",day:"numeric"})} — payment hasn't posted yet`
              : `${overdue.period.label} payment never posted · ${overdue.daysPast} days late`}
          </div>
        </div>
      )}
      <div style={{display:"flex",alignItems:"center",gap:11}}>
        {paid
          ? <div className="ibox" style={{background:"#30d15822"}}>✓</div>
          : <EnvIcon env={env} size={36} radius={10} bg={urg+"22"} />}
        <div style={{flex:1,minWidth:0,cursor:"pointer"}} onClick={onOpen}>
          <div style={{display:"flex",alignItems:"center",gap:5}}>
            <span style={{fontSize:15,fontWeight:600,textDecoration:paid?"line-through":"none",color:paid?"#636366":"#fff"}}>{env.name}</span>
            {locked && <span style={{fontSize:11}}>🔒</span>}
          </div>
          <div style={{fontSize:12,color:paid?"#48484a":urg,marginTop:2,fontWeight:500}}>
            {paid
              ? `Paid ${money(actual)}`
              : (() => {
                  const dateStr = due ? due.toLocaleDateString("en-US",{month:"short",day:"numeric"}) : "";
                  const countdown = days===0 ? "Due today" : days===1 ? "Due tomorrow" : days<0 ? `${Math.abs(days)} days overdue` : `Due in ${days} days`;
                  return due ? `${dateStr} · ${countdown}` : countdown;
                })()}
            {!paid && env.autopay && ` · autopay`}
          </div>
        </div>
        <div style={{textAlign:"right"}}>
          <div style={{fontSize:15,fontWeight:600}}>{money(amt)}</div>
        </div>
      </div>

      {/* Funding progress — how full is this envelope vs. what's due.
          Makes the "is this covered yet" state visible at a glance. */}
      {!paid && amt > 0 && (() => {
        const funded = env.funded || 0;
        const pct = Math.min(100, (funded / amt) * 100);
        const short = Math.max(0, amt - funded);
        const ready = short <= 0.005;
        return (
          <div style={{marginTop:10}}>
            <div className="bar" style={{height:5}}>
              <div className="fill" style={{width:`${pct}%`,
                background: ready ? "#30d158" : locked ? "#ffd60a" : "#c5f135"}}/>
            </div>
            <div style={{display:"flex",justifyContent:"space-between",marginTop:5}}>
              <span style={{fontSize:11,color:ready?"#30d158":"#8e8e93",fontWeight:500}}>
                {ready
                  ? `Fully funded${due ? ` for ${periodLabel(due)}` : ""} ✓`
                  : `${money(funded)} of ${money(amt)} set aside${due ? ` for ${periodLabel(due)}` : ""}`}
              </span>
              {!ready && <span style={{fontSize:11,color:"#8e8e93"}}>{money(short)} to go</span>}
            </div>
          </div>
        );
      })()}

      {/* Manual split reminder, if you've flagged one on this envelope */}
      {(env.flagAmount != null || env.flagLabel) && (
        <div style={{marginTop:9,display:"flex",alignItems:"center",gap:6,
                     background:"#2c2c2e",borderRadius:8,padding:"6px 10px"}}>
          <span style={{fontSize:11}}>🔖</span>
          {env.flagLabel && <span style={{fontSize:11.5,color:"#8e8e93",flex:1}}>{env.flagLabel}</span>}
          {env.flagAmount != null && <span style={{fontSize:12,fontWeight:700,color:"#64d2ff"}}>{money(env.flagAmount)}</span>}
        </div>
      )}

      {isShared(env) && (() => {
        const b = shareBreakdown(env, key, transactions, dataSince);
        if (!b) return null;
        return (
          <div style={{marginTop:10}}>
            <SharedBar b={b} compact />
            <div style={{display:"flex",justifyContent:"space-between",fontSize:11,color:"#8e8e93",marginTop:5}}>
              <span>You {b.billPaid || b.youLeft <= 0.005 ? "✓" : `${money(b.youIn)} of ${money(b.yours)}`}</span>
              <span style={{color:b.fronted > 0.005 ? "#64d2ff" : b.theyLeft <= 0.005 ? "#30d158" : "#8e8e93"}}>
                {b.who} {b.theyLeft <= 0.005 ? "✓" : b.fronted > 0.005 ? `owes ${money(b.fronted)}` : `${money(b.theyIn)} of ${money(b.theirs)}`}
              </span>
            </div>
          </div>
        );
      })()}

      {/* Per-period reminder for this bill's current period — stays visible
          after payment, since that's the whole point (e.g. "Sydney owes $71"). */}
      {noteActive(env, key, transactions) && (
        <div style={{marginTop:9,display:"flex",alignItems:"center",gap:6,
                     background:"#2c2c2e",borderRadius:8,padding:"6px 10px"}}>
          <span style={{fontSize:11}}>{!shareCovers(env, key) && owedStatus(env, key, transactions) ? "🤝" : "🔖"}</span>
          <span style={{fontSize:11.5,color:"#8e8e93",flex:1}}>{noteSummary(env, key, transactions)}</span>
        </div>
      )}
      {!paid && (
        <div style={{display:"flex",gap:8,marginTop:11}}>
          {env.paymentUrl && (
            <a href={env.paymentUrl} target="_blank" rel="noopener noreferrer" className="btn-mini" style={{background:"#c5f135",color:"#000",textDecoration:"none"}}>Pay now ↗</a>
          )}
          <button className="btn-mini" onClick={onMarkPaid}>Mark paid</button>
        </div>
      )}
    </div>
  );
}

function DebtCard({ env, onClick }) {
  const pct = progress(env);
  const variance = scheduleVariance(env);
  const risk = promoRisk(env);
  const sugg = suggestedPayment(env);
  const plan = promoPlan(env);
  const orig = env.originalBalance || 0;
  const fmtDate = d => d.toLocaleDateString("en-US",{month:"short",day:"numeric",year:"numeric"});
  // The unpaid part of the bar is cut into one segment per monthly payment left
  // before 0% ends, so you can see the months remaining at a glance. The first
  // segment (this month's payment) is lit a little brighter. Past 36 the slices
  // would be too thin to read, so the bar stays plain.
  const segs = plan && plan.months > 1 && plan.months <= 36 ? plan.months : 0;
  const segW = (100 - pct) / (plan ? plan.months : 1);
  return (
    <button className="card" onClick={onClick} style={{padding:17,textAlign:"left",width:"100%",border:risk&&risk.status!=="ok"?"1px solid #ffd60a44":"none"}}>
      <div style={{display:"flex",alignItems:"center",gap:11,marginBottom:13}}>
        <EnvIcon env={env} size={42} radius={12} bg={env.color+"22"} />
        <div style={{flex:1}}>
          <div style={{fontSize:16,fontWeight:600}}>{env.name}</div>
          <div style={{fontSize:12,color:"#636366",marginTop:1}}>
            Payoff by {new Date(env.targetDate+"T00:00:00").toLocaleDateString("en-US",{month:"short",day:"numeric",year:"numeric"})}
          </div>
        </div>
        <div style={{textAlign:"right"}}>
          <div style={{fontSize:20,fontWeight:700,letterSpacing:"-.8px"}}>{money(env.currentBalance||0)}</div>
          <div style={{fontSize:11,color:"#48484a"}}>of {money(orig)}</div>
        </div>
      </div>
      <div className="bar" style={{height:7,marginBottom:8,position:"relative"}}>
        {plan && <div style={{position:"absolute",top:0,bottom:0,left:`${pct}%`,width:`${segW}%`,background:"#48484a"}}/>}
        <div className="fill" style={{position:"relative",width:`${pct}%`,background:"linear-gradient(90deg,#30d158,#c5f135)"}}/>
        {Array.from({length:Math.max(0,segs-1)},(_,i)=>(
          <div key={i} style={{position:"absolute",top:0,bottom:0,width:2,marginLeft:-1,left:`${pct+segW*(i+1)}%`,background:"#1c1c1e"}}/>
        ))}
      </div>
      <div style={{display:"flex",justifyContent:"space-between",fontSize:12,marginBottom:12}}>
        <span style={{color:"#30d158",fontWeight:600}}>{Math.round(pct)}% paid off</span>
        {plan ? (
          <span style={{color:"#8e8e93",fontWeight:600}}>{plan.months} {plan.months===1?"month":"months"} left at 0%</span>
        ) : variance !== null && (
          <span style={{color:variance>=0?"#30d158":"#ff9f0a",fontWeight:600}}>
            {variance>=0 ? `${money(variance)} ahead` : `${money(Math.abs(variance))} behind`}
          </span>
        )}
      </div>
      {plan ? (
        <div style={{background:"#2c2c2e",borderRadius:10,padding:"10px 12px",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
          <div>
            <div style={{fontSize:11,color:"#8e8e93"}}>Pay monthly</div>
            <div style={{fontSize:17,fontWeight:700,letterSpacing:"-.5px",color:"#c5f135"}}>
              {money(plan.monthly)}<span style={{fontSize:13,fontWeight:600,color:"#8e8e93"}}> × {plan.months}</span>
            </div>
          </div>
          <div style={{textAlign:"right"}}>
            <div style={{fontSize:11,color:"#8e8e93"}}>0% ends</div>
            <div style={{fontSize:13,fontWeight:600}}>{fmtDate(plan.promoEnd)}</div>
            <div style={{fontSize:11,color:"#48484a"}}>{plan.daysLeft} days</div>
          </div>
        </div>
      ) : (
        <div style={{background:"#2c2c2e",borderRadius:10,padding:"10px 12px",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
          <div>
            <div style={{fontSize:11,color:"#8e8e93"}}>Suggested {env.frequency||"monthly"}</div>
            <div style={{fontSize:17,fontWeight:700,letterSpacing:"-.5px",color:"#c5f135"}}>{money(sugg)}</div>
          </div>
          <div style={{fontSize:11,color:"#48484a",textAlign:"right",maxWidth:130,lineHeight:1.4}}>to finish on time</div>
        </div>
      )}
      {plan && env.targetDate && sugg > plan.monthly && (
        <div style={{marginTop:8,fontSize:11,color:"#8e8e93",textAlign:"center"}}>
          {money(sugg)}/{env.frequency==="weekly"?"wk":env.frequency==="annual"?"yr":"mo"} to hit your payoff date of {fmtDate(new Date(env.targetDate+"T00:00:00"))}
        </div>
      )}
      {risk && risk.status !== "ok" && (
        <div style={{marginTop:10,background:"#2a1f08",border:"1px solid #ffd60a33",borderRadius:10,padding:"9px 11px",display:"flex",gap:8,alignItems:"flex-start"}}>
          <span style={{fontSize:14}}>⚠️</span>
          <div style={{fontSize:12,color:"#ffd60a",lineHeight:1.45}}>{risk.message}</div>
        </div>
      )}
    </button>
  );
}

// Same shape as DebtCard, opposite direction: building UP to a target instead
// of paying DOWN to zero. "Days left" replaces schedule variance — goals don't
// have a starting balance to pace against, just a deadline.
function GoalCard({ env, onClick }) {
  const pct = progress(env);
  const sugg = suggestedPayment(env);
  const target = env.targetAmount || 0;
  const saved = env.currentBalance || 0;
  const remaining = Math.max(0, target - saved);
  const reached = target > 0 && remaining <= 0;
  const due = env.targetDate ? new Date(env.targetDate + "T00:00:00") : null;
  const daysLeft = due ? daysBetween(new Date(), due) : null;

  return (
    <button className="card" onClick={onClick} style={{padding:17,textAlign:"left",width:"100%",border:reached?"1px solid #30d15844":"none"}}>
      <div style={{display:"flex",alignItems:"center",gap:11,marginBottom:13}}>
        <EnvIcon env={env} size={42} radius={12} bg={env.color+"22"} />
        <div style={{flex:1}}>
          <div style={{fontSize:16,fontWeight:600}}>{env.name}</div>
          <div style={{fontSize:12,color:"#636366",marginTop:1}}>
            {due ? `Target ${due.toLocaleDateString("en-US",{month:"short",day:"numeric",year:"numeric"})}` : "No target date"}
          </div>
        </div>
        <div style={{textAlign:"right"}}>
          <div style={{fontSize:20,fontWeight:700,letterSpacing:"-.8px"}}>{money(saved)}</div>
          <div style={{fontSize:11,color:"#48484a"}}>of {money(target)}</div>
        </div>
      </div>
      <div className="bar" style={{height:7,marginBottom:8}}>
        <div className="fill" style={{width:`${pct}%`,background:`linear-gradient(90deg,${env.color},#c5f135)`}}/>
      </div>
      <div style={{display:"flex",justifyContent:"space-between",fontSize:12,marginBottom:12}}>
        <span style={{color:env.color,fontWeight:600}}>{Math.round(pct)}% saved</span>
        {daysLeft !== null && (
          <span style={{color:reached?"#30d158":daysLeft<0?"#ff453a":"#8e8e93",fontWeight:600}}>
            {reached ? "Goal reached 🎉" : daysLeft<0 ? `${Math.abs(daysLeft)} days past target` : `${daysLeft} days left`}
          </span>
        )}
      </div>
      {reached ? (
        <div style={{background:"#0f2a17",borderRadius:10,padding:"10px 12px",textAlign:"center",fontSize:13,fontWeight:600,color:"#30d158"}}>
          Fully funded — you're there
        </div>
      ) : (
        <div style={{background:"#2c2c2e",borderRadius:10,padding:"10px 12px",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
          <div>
            <div style={{fontSize:11,color:"#8e8e93"}}>Suggested {env.frequency||"monthly"}</div>
            <div style={{fontSize:17,fontWeight:700,letterSpacing:"-.5px",color:"#c5f135"}}>{money(sugg)}</div>
          </div>
          <div style={{fontSize:11,color:"#48484a",textAlign:"right",maxWidth:130,lineHeight:1.4}}>{money(remaining)} to go</div>
        </div>
      )}
    </button>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// ICON PICKER — logos from your own merchants, a list of common companies, any
// website, or an emoji. Picking anything here sets `logoChosen`, so a bank
// sync never swaps your choice back (see the branding step in syncBank).
// ═════════════════════════════════════════════════════════════════════════════
const BRANDS = [
  ["Amazon","amazon.com"],["Walmart","walmart.com"],["Target","target.com"],["Costco","costco.com"],
  ["Sam's Club","samsclub.com"],["Kroger","kroger.com"],["Publix","publix.com"],["Aldi","aldi.us"],
  ["Whole Foods","wholefoodsmarket.com"],["Trader Joe's","traderjoes.com"],["Harris Teeter","harristeeter.com"],
  ["Food Lion","foodlion.com"],["Lidl","lidl.com"],["Instacart","instacart.com"],["Dollar General","dollargeneral.com"],
  ["Starbucks","starbucks.com"],["McDonald's","mcdonalds.com"],["Chick-fil-A","chick-fil-a.com"],
  ["Taco Bell","tacobell.com"],["Wendy's","wendys.com"],["Chipotle","chipotle.com"],["Dunkin'","dunkindonuts.com"],
  ["DoorDash","doordash.com"],["Uber Eats","ubereats.com"],["Grubhub","grubhub.com"],
  ["Uber","uber.com"],["Lyft","lyft.com"],["Shell","shell.com"],["Exxon","exxon.com"],["BP","bp.com"],
  ["Chevron","chevron.com"],["Circle K","circlek.com"],["Wawa","wawa.com"],["QuikTrip","quiktrip.com"],
  ["Home Depot","homedepot.com"],["Lowe's","lowes.com"],["Best Buy","bestbuy.com"],["Apple","apple.com"],
  ["CVS","cvs.com"],["Walgreens","walgreens.com"],["PetSmart","petsmart.com"],["Chewy","chewy.com"],
  ["Netflix","netflix.com"],["Spotify","spotify.com"],["Hulu","hulu.com"],["Disney+","disneyplus.com"],
  ["Max","max.com"],["YouTube","youtube.com"],["Prime Video","primevideo.com"],["Audible","audible.com"],
  ["Verizon","verizon.com"],["AT&T","att.com"],["T-Mobile","t-mobile.com"],["Xfinity","xfinity.com"],
  ["Spectrum","spectrum.com"],["Duke Energy","duke-energy.com"],["Dominion Energy","dominionenergy.com"],
  ["Progressive","progressive.com"],["GEICO","geico.com"],["State Farm","statefarm.com"],["Allstate","allstate.com"],
  ["Chase","chase.com"],["Capital One","capitalone.com"],["Discover","discover.com"],["Amex","americanexpress.com"],
  ["Citi","citi.com"],["Wells Fargo","wellsfargo.com"],["Bank of America","bankofamerica.com"],["Synchrony","synchrony.com"],
  ["Affirm","affirm.com"],["Klarna","klarna.com"],["PayPal","paypal.com"],["Venmo","venmo.com"],["Cash App","cash.app"],
  ["Planet Fitness","planetfitness.com"],["ChatGPT","openai.com"],["Claude","claude.ai"],["Google","google.com"],
  ["Microsoft","microsoft.com"],["Adobe","adobe.com"],["Nintendo","nintendo.com"],["PlayStation","playstation.com"],
  ["Xbox","xbox.com"],["Steam","steampowered.com"],["Airbnb","airbnb.com"],["Delta","delta.com"],
  ["Southwest","southwest.com"],["American Airlines","aa.com"],["Marriott","marriott.com"],
];

const EMOJI_GROUPS = [
  ["Money",    "💳 🏦 💰 💵 💸 🪙 📈 📉 🧾 🐷 💎 🏧"],
  ["Home",     "🏠 🏡 🏢 🔑 🛋️ 🛏️ 🧹 🧺 🔧 🪴 💡 🔥"],
  ["Utilities","⚡ 💧 📶 📱 ☎️ 📺 🌐 🗑️ ♨️ 🔌"],
  ["Food",     "🛒 🍎 🥦 🥩 🍞 🥛 🍕 🍔 🌮 🍣 🍜 ☕ 🧋 🍺 🍷 🍩"],
  ["Getting around","🚗 ⛽ 🅿️ 🚕 🚌 🚆 ✈️ 🛞 🔧 🛵 🚲 🧳"],
  ["Health",   "💊 🩺 🦷 👓 🧴 💪 🏋️ 🧘 🏥 💆"],
  ["Shopping", "🛍️ 👕 👟 👜 💄 💇 🎁 📦 🧸 💍"],
  ["Fun",      "🎬 🎮 🎵 🎧 📚 🎨 🎟️ ⚽ 🏈 🎣 🏖️ 🎉"],
  ["Family & pets","👶 🧒 🎓 🏫 🐾 🐶 🐱 🐠 ❤️ 💐"],
  ["Work & tech","💼 💻 🖥️ ⌨️ 🖨️ ☁️ 🛠️ 📝 🚘 🧑‍💻"],
  ["Goals",    "🎯 🏆 🌴 🗺️ 🏔️ 🛟 🌱 ⭐ 🚀 🧱"],
].map(([label, list]) => [label, list.split(" ")]);

// Companies you actually pay, from your transactions: Plaid's logo or website
// when it sent one, otherwise a match against BRANDS by name. This envelope's
// own merchants come first, then the rest by how often you buy there.
function merchantLogos(transactions, envId) {
  const brandByKey = BRANDS.map(([name, domain]) => [name.toLowerCase().replace(/[^a-z0-9]/g, ""), name, domain])
    .filter(([k]) => k.length >= 3);
  const found = new Map();
  for (const t of transactions) {
    if (!(t.amount > 0) || !t.desc) continue;
    let name = t.desc, logoUrl = t.logo || "", website = domainOf(t.website) || "";
    if (!logoUrl && !website) {
      const flat = t.desc.toLowerCase().replace(/[^a-z0-9]/g, "");
      const hit = brandByKey.find(([k]) => flat.includes(k));
      if (!hit) continue;
      name = hit[1]; website = hit[2];
    }
    const key = website || logoUrl;
    const cur = found.get(key) || { name, logoUrl, website, count: 0, mine: 0 };
    cur.count += 1;
    if (envId && t.envelopeId === envId) cur.mine += 1;
    found.set(key, cur);
  }
  return [...found.values()].sort((a, b) => b.mine - a.mine || b.count - a.count).slice(0, 24);
}

function LogoTile({ name, logoUrl, website, on, onClick }) {
  return (
    <button type="button" onClick={onClick} title={name}
      style={{width:62,display:"flex",flexDirection:"column",alignItems:"center",gap:4,background:"none",border:"none",padding:0,cursor:"pointer",fontFamily:"inherit"}}>
      <div style={{width:46,height:46,borderRadius:12,background:"#2c2c2e",display:"flex",alignItems:"center",justifyContent:"center",
        boxShadow:on?"0 0 0 2.5px #c5f135":"none"}}>
        <EnvIcon env={{ icon: "🏷️", logoUrl, website }} size={40} radius={10} bg="#fff" />
      </div>
      <div style={{fontSize:10,color:on?"#c5f135":"#8e8e93",width:"100%",textAlign:"center",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{name}</div>
    </button>
  );
}

function IconPicker({ f, setF, envId, transactions = [] }) {
  const [tab, setTab] = useState(f.logoUrl || f.website ? "logo" : "emoji");
  const [q, setQ] = useState("");
  const [custom, setCustom] = useState("");
  const mine = useMemo(() => merchantLogos(transactions, envId), [transactions, envId]);

  const pickLogo = (logoUrl, website) => setF(p => ({ ...p, logoUrl: logoUrl || "", website: website || "", logoChosen: true }));
  const pickEmoji = ic => setF(p => ({ ...p, icon: ic, logoUrl: "", website: "", logoChosen: true }));
  const isOn = (logoUrl, website) => (logoUrl && f.logoUrl === logoUrl) || (!f.logoUrl && website && domainOf(f.website) === website);

  const needle = q.trim().toLowerCase();
  const typedDomain = domainOf(q);
  const match = name => !needle || name.toLowerCase().includes(needle);
  const mineShown = mine.filter(m => match(m.name));
  const mineDomains = new Set(mine.map(m => m.website).filter(Boolean));
  const brandsShown = BRANDS.filter(([name, domain]) => !mineDomains.has(domain) && (match(name) || (needle && domain.includes(needle))));
  const usingLogo = Boolean(f.logoUrl || f.website);

  return (
    <div className="card" style={{padding:13,marginBottom:6}}>
      <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:12}}>
        <EnvIcon env={{icon:f.icon, color:f.color, website:f.website, logoUrl:f.logoUrl}} size={44} radius={12} bg={f.color+"22"} />
        <div style={{flex:1,fontSize:12,color:"#8e8e93",lineHeight:1.45}}>
          {usingLogo ? "Using a logo. If it ever fails to load, your emoji shows instead." : "Using an emoji."}
        </div>
        {usingLogo && (
          <button type="button" className="link" style={{fontSize:12.5,fontWeight:600,color:"#0a84ff"}}
            onClick={()=>pickEmoji(f.icon)}>Use emoji</button>
        )}
      </div>

      <div style={{display:"flex",gap:6,background:"#2c2c2e",borderRadius:9,padding:3,marginBottom:12}}>
        {[["logo","Company logo"],["emoji","Emoji"]].map(([v,l]) => (
          <button key={v} type="button" onClick={()=>setTab(v)}
            style={{flex:1,background:tab===v?"#48484a":"transparent",color:tab===v?"#fff":"#8e8e93",border:"none",borderRadius:7,
              padding:"6px 0",fontSize:12.5,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>{l}</button>
        ))}
      </div>

      {tab === "logo" && (
        <>
          <input className="in" value={q} onChange={e=>setQ(e.target.value)} placeholder="Search, or type a website (e.g. publix.com)"
            autoCapitalize="none" autoCorrect="off" style={{marginBottom:12}} />
          {typedDomain && !BRANDS.some(([,d]) => d === typedDomain) && (
            <div style={{marginBottom:12}}>
              <LogoTile name={typedDomain} website={typedDomain} on={isOn("", typedDomain)}
                onClick={()=>pickLogo("", typedDomain)} />
            </div>
          )}
          {mineShown.length > 0 && (
            <>
              <div style={{fontSize:11,fontWeight:600,color:"#8e8e93",textTransform:"uppercase",letterSpacing:".5px",marginBottom:8}}>Where you shop</div>
              <div style={{display:"flex",flexWrap:"wrap",gap:"10px 4px",marginBottom:14}}>
                {mineShown.map(m => <LogoTile key={m.website || m.logoUrl} {...m} on={isOn(m.logoUrl, m.website)}
                  onClick={()=>pickLogo(m.logoUrl, m.website)} />)}
              </div>
            </>
          )}
          {brandsShown.length > 0 && (
            <>
              <div style={{fontSize:11,fontWeight:600,color:"#8e8e93",textTransform:"uppercase",letterSpacing:".5px",marginBottom:8}}>Companies</div>
              <div style={{display:"flex",flexWrap:"wrap",gap:"10px 4px",maxHeight:needle?"none":250,overflowY:"auto"}}>
                {brandsShown.map(([name, domain]) => <LogoTile key={domain} name={name} website={domain} on={isOn("", domain)}
                  onClick={()=>pickLogo("", domain)} />)}
              </div>
            </>
          )}
          {needle && !typedDomain && mineShown.length === 0 && brandsShown.length === 0 && (
            <div style={{fontSize:12.5,color:"#8e8e93",lineHeight:1.5}}>
              No match. Type the company's website instead, like <b>example.com</b>.
            </div>
          )}
        </>
      )}

      {tab === "emoji" && (
        <>
          {EMOJI_GROUPS.map(([label, list]) => (
            <div key={label} style={{marginBottom:10}}>
              <div style={{fontSize:11,fontWeight:600,color:"#8e8e93",textTransform:"uppercase",letterSpacing:".5px",marginBottom:6}}>{label}</div>
              <div style={{display:"flex",flexWrap:"wrap",gap:6}}>
                {list.map(ic => (
                  <button key={label+ic} type="button" onClick={()=>pickEmoji(ic)}
                    style={{width:40,height:40,borderRadius:10,background:!usingLogo&&f.icon===ic?"#c5f135":"#2c2c2e",fontSize:20,border:"none",cursor:"pointer"}}>{ic}</button>
                ))}
              </div>
            </div>
          ))}
          <div style={{display:"flex",gap:8,alignItems:"center",marginTop:4}}>
            <input className="in" value={custom} onChange={e=>setCustom(e.target.value)} placeholder="Or type any emoji"
              style={{flex:1}} maxLength={8} />
            <button type="button" className="link" style={{fontSize:13.5,fontWeight:600,color:custom.trim()?"#0a84ff":"#48484a"}}
              disabled={!custom.trim()} onClick={()=>{ pickEmoji(custom.trim()); setCustom(""); }}>Use</button>
          </div>
        </>
      )}
    </div>
  );
}

function EnvelopeForm({ initial, transactions = [], dataSince, onSave, onCancel }) {
  const [f, setF] = useState({
    type: initial.type || TYPES.SPENDING,
    name: initial.name || "", icon: initial.icon || "💳", color: initial.color || "#0a84ff",
    monthlyBudget: initial.monthlyBudget || "", billAmount: initial.billAmount || "",
    currentBalance: initial.currentBalance || "", targetAmount: initial.targetAmount || "",
    targetDate: initial.targetDate || "", frequency: initial.frequency || "monthly",
    dueDay: initial.dueDay ?? 1, annualDate: initial.annualDate || "01-01",
    minimumPayment: initial.minimumPayment || "", promoEndDate: initial.promoEndDate || "",
    postPromoAPR: initial.postPromoAPR || "", paymentUrl: initial.paymentUrl || "",
    autopay: initial.autopay || false, autopayLeadDays: initial.autopayLeadDays ?? 5,
    id: initial.id, matchPatterns: initial.matchPatterns || [],
    website: initial.website || "", logoUrl: initial.logoUrl || "", logoChosen: initial.logoChosen || false,
    note: initial.note || "", flagLabel: initial.flagLabel || "", flagAmount: initial.flagAmount ?? "",
    sharedOn: Boolean(initial.shared), sharedWho: initial.shared?.who || "",
    sharedMode: initial.shared?.mode || "percent", sharedValue: initial.shared?.value ?? "",
  });
  const set = (k,v) => setF(p => ({...p,[k]:v}));
  // The type picker. "Shared bill" isn't its own engine type — it's a
  // recurring bill with `shared` set — but it reads as one, so it gets a row.
  const [changingType, setChangingType] = useState(false);
  const typeChoices = Object.values(TYPES).flatMap(t => {
    const c = { key: t, type: t, label: TYPE_META[t].label, blurb: TYPE_META[t].blurb };
    return t !== TYPES.RECURRING ? [c] : [c, { key: "shared", type: t, shared: true, label: "Shared bill",
      blurb: "A recurring bill someone pays part of. Rent or utilities with a roommate." }];
  });
  const choiceOf = s => s.type === TYPES.RECURRING && s.sharedOn ? "shared" : s.type;
  function pickType(c) {
    setF(p => ({ ...p, type: c.type,
      sharedOn: c.type === TYPES.RECURRING ? Boolean(c.shared) : p.sharedOn }));
  }
  const bill = isBill(f.type);
  const target = hasTarget(f.type);

  const preview = useMemo(() => {
    if (!target || !f.targetDate) return null;
    const s = suggestedPayment({...f, currentBalance: parseFloat(f.currentBalance)||0,
      targetAmount: parseFloat(f.targetAmount)||0, dueDay: parseInt(f.dueDay)||1});
    return s > 0 ? s : null;
  }, [f, target]);

  function save() {
    if (!f.name.trim()) return;
    const shareValue = parseFloat(f.sharedValue) || 0;
    const shared = f.type === TYPES.RECURRING && f.sharedOn && f.sharedWho.trim() && shareValue > 0
      ? { who: f.sharedWho.trim(), mode: f.sharedMode, value: shareValue,
          // keep the start period unless the arrangement itself changed
          since: initial.shared && initial.shared.who === f.sharedWho.trim() ? initial.shared.since : undefined }
      : null;
    const { sharedOn, sharedWho, sharedMode, sharedValue, ...rest } = f;
    onSave({ ...rest, shared, name: f.name.trim(), website: f.website.trim(),
      note: f.note.trim(), flagLabel: f.flagLabel.trim(),
      flagAmount: f.flagAmount === "" ? null : (parseFloat(f.flagAmount) || 0),
      monthlyBudget: parseFloat(f.monthlyBudget)||0, billAmount: parseFloat(f.billAmount)||0,
      currentBalance: parseFloat(f.currentBalance)||0, targetAmount: parseFloat(f.targetAmount)||0,
      minimumPayment: parseFloat(f.minimumPayment)||0, postPromoAPR: parseFloat(f.postPromoAPR)||0,
      dueDay: parseInt(f.dueDay)||1, autopayLeadDays: parseInt(f.autopayLeadDays)||5 });
  }

  return (
    <Sheet onClose={onCancel} title={initial.id ? "Edit Envelope" : "New Envelope"}>
      {(!initial.id || changingType) ? (
        <>
          <Label>Type</Label>
          <div style={{display:"flex",flexDirection:"column",gap:7,marginBottom:6}}>
            {typeChoices.map(c => {
              const on = choiceOf(f) === c.key;
              return (
                <button key={c.key} onClick={()=>pickType(c)}
                  style={{background:on?"#c5f13518":"#2c2c2e",border:on?"1px solid #c5f135":"1px solid transparent",
                          borderRadius:12,padding:"11px 13px",textAlign:"left",cursor:"pointer",fontFamily:"inherit"}}>
                  <div style={{fontSize:14,fontWeight:600,color:on?"#c5f135":"#fff"}}>{c.label}</div>
                  <div style={{fontSize:11.5,color:"#8e8e93",marginTop:2,lineHeight:1.4}}>{c.blurb}</div>
                </button>
              );
            })}
          </div>
          {initial.id && f.type !== initial.type && (
            <div style={{fontSize:11.5,color:"#ff9f0a",lineHeight:1.5,marginBottom:6}}>
              Funded money and assigned transactions stay with this envelope. Past payments
              will now be read as a {TYPE_META[f.type].label.toLowerCase()} envelope's would.
            </div>
          )}
        </>
      ) : (
        <>
          <Label>Type</Label>
          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",
                       background:"#2c2c2e",borderRadius:12,padding:"11px 13px",marginBottom:6}}>
            <div style={{fontSize:14,fontWeight:600}}>{typeChoices.find(c => c.key === choiceOf(f)).label}</div>
            <button onClick={()=>setChangingType(true)}
              style={{background:"none",border:"none",color:"#c5f135",fontSize:14,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
              Change
            </button>
          </div>
        </>
      )}

      <Label>Name</Label>
      <input className="in" value={f.name} onChange={e=>set("name",e.target.value)} placeholder={f.type===TYPES.DEBT?"Amex Blue Cash":"Groceries"} />

      {f.type === TYPES.SPENDING && (<><Label>Monthly budget</Label>
        <input className="in" type="number" value={f.monthlyBudget} onChange={e=>set("monthlyBudget",e.target.value)} placeholder="600" />
        {(() => {
          const sug = initial.id ? suggestedBudget({ ...initial, type: TYPES.SPENDING }, transactions, dataSince) : null;
          if (!sug || Number(f.monthlyBudget) === sug.amount) return null;
          return (
            <div style={{display:"flex",alignItems:"center",gap:8,marginTop:7,fontSize:12,color:"#8e8e93",lineHeight:1.45}}>
              <div style={{flex:1}}>You've averaged {money(Math.round(sug.average))}/mo over the last {sug.months.length} months</div>
              <button type="button" className="link" style={{fontSize:12.5,fontWeight:600,color:"#0a84ff"}}
                onClick={()=>set("monthlyBudget", String(sug.amount))}>Use {money(sug.amount)}</button>
            </div>
          );
        })()}</>)}

      {f.type === TYPES.RECURRING && (<><Label>Amount</Label>
        <input className="in" type="number" value={f.billAmount} onChange={e=>set("billAmount",e.target.value)} placeholder="15.99" /></>)}

      {f.type === TYPES.DEBT && (
        <>
          <Label>Current balance owed</Label>
          <input className="in" type="number" value={f.currentBalance} onChange={e=>set("currentBalance",e.target.value)} placeholder="6000" />
          <Label>Pay off by</Label>
          <input className="in" type="date" value={f.targetDate} onChange={e=>set("targetDate",e.target.value)} />
          <Label>Minimum payment <Dim>(optional)</Dim></Label>
          <input className="in" type="number" value={f.minimumPayment} onChange={e=>set("minimumPayment",e.target.value)} placeholder="35" />
          <Label>0% APR ends <Dim>(optional — but this is the one that matters)</Dim></Label>
          <input className="in" type="date" value={f.promoEndDate} onChange={e=>set("promoEndDate",e.target.value)} />
          {f.promoEndDate && (<><Label>Rate after 0% <Dim>(optional)</Dim></Label>
            <input className="in" type="number" value={f.postPromoAPR} onChange={e=>set("postPromoAPR",e.target.value)} placeholder="24.99" /></>)}
        </>
      )}

      {f.type === TYPES.GOAL && (
        <>
          <Label>Target amount</Label>
          <input className="in" type="number" value={f.targetAmount} onChange={e=>set("targetAmount",e.target.value)} placeholder="2000" />
          <Label>Already saved</Label>
          <input className="in" type="number" value={f.currentBalance} onChange={e=>set("currentBalance",e.target.value)} placeholder="0" />
          <Label>By when</Label>
          <input className="in" type="date" value={f.targetDate} onChange={e=>set("targetDate",e.target.value)} />
        </>
      )}

      {(bill || target) && (
        <>
          <Label>How often</Label>
          <div style={{display:"flex",gap:7,marginBottom:6}}>
            {["monthly","weekly","annual"].map(fr => (
              <button key={fr} onClick={()=>set("frequency",fr)}
                style={{flex:1,background:f.frequency===fr?"#c5f135":"#2c2c2e",color:f.frequency===fr?"#000":"#fff",
                        border:"none",borderRadius:10,padding:"10px 0",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit",textTransform:"capitalize"}}>{fr}</button>
            ))}
          </div>
          {f.frequency === "monthly" && (<><Label>Day of month</Label>
            <input className="in" type="number" min="1" max="31" value={f.dueDay} onChange={e=>set("dueDay",e.target.value)} /></>)}
          {f.frequency === "weekly" && (<><Label>Day of week</Label>
            <div style={{display:"flex",gap:5,marginBottom:6}}>
              {DOW.map((d,i)=>(
                <button key={d} onClick={()=>set("dueDay",i)}
                  style={{flex:1,background:Number(f.dueDay)===i?"#c5f135":"#2c2c2e",color:Number(f.dueDay)===i?"#000":"#8e8e93",
                          border:"none",borderRadius:8,padding:"9px 0",fontSize:11,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>{d[0]}</button>
              ))}
            </div></>)}
          {f.frequency === "annual" && (<><Label>Date (MM-DD)</Label>
            <input className="in" value={f.annualDate} onChange={e=>set("annualDate",e.target.value)} placeholder="04-15" /></>)}
        </>
      )}

      {preview && (
        <div style={{background:"#1a2408",border:"1px solid #c5f13544",borderRadius:12,padding:"13px 15px",margin:"14px 0 6px"}}>
          <div style={{fontSize:11,color:"#8e9e6a",letterSpacing:".4px",textTransform:"uppercase",marginBottom:3}}>Suggested {f.frequency} payment</div>
          <div style={{fontSize:26,fontWeight:700,color:"#c5f135",letterSpacing:"-1px"}}>{money(preview)}</div>
          <div style={{fontSize:11.5,color:"#8e8e93",marginTop:4,lineHeight:1.45}}>
            A hint, not a rule. Pay what you can — Budgetgum recalculates from what actually clears.
          </div>
        </div>
      )}

      {bill && (
        <>
          <Label>Payment link <Dim>(optional)</Dim></Label>
          <input className="in" value={f.paymentUrl} onChange={e=>set("paymentUrl",e.target.value)} placeholder="https://..." />
          <div style={{background:"#2c2c2e",borderRadius:12,padding:"13px 15px",marginTop:12}}>
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between"}}>
              <div style={{flex:1,paddingRight:12}}>
                <div style={{fontSize:14,fontWeight:600}}>Autopay</div>
                <div style={{fontSize:11.5,color:"#8e8e93",marginTop:2,lineHeight:1.45}}>
                  Funds lock a few business days early — once the ACH is moving, you can't take it back.
                </div>
              </div>
              <button onClick={()=>set("autopay",!f.autopay)}
                style={{width:50,height:30,borderRadius:15,background:f.autopay?"#30d158":"#48484a",border:"none",position:"relative",cursor:"pointer",flexShrink:0}}>
                <div style={{position:"absolute",top:3,left:f.autopay?23:3,width:24,height:24,borderRadius:12,background:"#fff",transition:"left .18s"}}/>
              </button>
            </div>
            {f.autopay && (
              <div style={{marginTop:12,paddingTop:12,borderTop:".5px solid rgba(255,255,255,.09)"}}>
                <div style={{fontSize:12,color:"#8e8e93",marginBottom:7}}>Locks this many business days before due:</div>
                <div style={{display:"flex",gap:6}}>
                  {[2,3,4,5,7].map(n=>(
                    <button key={n} onClick={()=>set("autopayLeadDays",n)}
                      style={{flex:1,background:Number(f.autopayLeadDays)===n?"#c5f135":"#3a3a3c",color:Number(f.autopayLeadDays)===n?"#000":"#fff",
                              border:"none",borderRadius:8,padding:"9px 0",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>{n}</button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </>
      )}

      {/* Shared bill — someone pays part of this every period (a roommate's half
          of the rent). Her share and what she still owes are derived each
          month from the transfers you split onto it; see shareStatuses. */}
      {f.type === TYPES.RECURRING && (
        <div style={{background:"#2c2c2e",borderRadius:12,padding:"13px 15px",marginTop:12}}>
          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between"}}>
            <div style={{flex:1,paddingRight:12}}>
              <div style={{fontSize:14,fontWeight:600}}>Shared bill</div>
              <div style={{fontSize:11.5,color:"#8e8e93",marginTop:2,lineHeight:1.45}}>
                Someone pays part of this every time. What they still owe shows on Home.
              </div>
            </div>
            <button onClick={()=>set("sharedOn",!f.sharedOn)}
              style={{width:50,height:30,borderRadius:15,background:f.sharedOn?"#30d158":"#48484a",border:"none",position:"relative",cursor:"pointer",flexShrink:0}}>
              <div style={{position:"absolute",top:3,left:f.sharedOn?23:3,width:24,height:24,borderRadius:12,background:"#fff",transition:"left .18s"}}/>
            </button>
          </div>
          {f.sharedOn && (
            <div style={{marginTop:12,paddingTop:12,borderTop:".5px solid rgba(255,255,255,.09)"}}>
              <input className="in" value={f.sharedWho} onChange={e=>set("sharedWho",e.target.value)}
                placeholder="Who shares it (e.g. Sydney)" autoCapitalize="words" style={{marginBottom:8}} />
              <div style={{display:"flex",gap:8,alignItems:"center"}}>
                <div style={{display:"flex",gap:4,flex:"none"}}>
                  {[["percent","%"],["amount","$"]].map(([m,l])=>(
                    <button key={m} onClick={()=>set("sharedMode",m)}
                      style={{width:40,background:f.sharedMode===m?"#c5f135":"#3a3a3c",color:f.sharedMode===m?"#000":"#fff",
                              border:"none",borderRadius:8,padding:"9px 0",fontSize:14,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>{l}</button>
                  ))}
                </div>
                <input className="in" type="number" inputMode="decimal" min="0" step="0.01" value={f.sharedValue}
                  onChange={e=>set("sharedValue",e.target.value)}
                  placeholder={f.sharedMode==="percent" ? "50" : "1000"} style={{flex:1}} />
              </div>
              {(() => {
                const v = parseFloat(f.sharedValue) || 0, amt = parseFloat(f.billAmount) || 0;
                if (!v || !amt) return null;
                const theirs = f.sharedMode === "percent" ? amt * v / 100 : Math.min(v, amt);
                return (
                  <div style={{fontSize:11.5,color:"#8e8e93",marginTop:8}}>
                    {f.sharedWho.trim() || "They"} pay {money(Math.round(theirs*100)/100)} · you pay {money(Math.round((amt-theirs)*100)/100)} of {money(amt)}
                  </div>
                );
              })()}
            </div>
          )}
        </div>
      )}

      {/* Notes + an optional amount to surface on the card. Built for the
          irregular stuff structured fields can't hold — "Sydney owes ~$100 of
          the cruise," "she usually covers ~$40 of utilities." All manual. */}
      <Label style={{marginTop:16}}>Note <Dim>(optional)</Dim></Label>
      <textarea className="in" value={f.note} onChange={e=>set("note",e.target.value)}
        placeholder="e.g. Of $650: $500 from Sydney, $150 mine"
        style={{height:64,resize:"vertical",lineHeight:1.4,paddingTop:11}} />

      <Label style={{marginTop:14}}>Flag an amount to remember <Dim>(optional)</Dim></Label>
      <div style={{fontSize:11.5,color:"#8e8e93",lineHeight:1.5,marginBottom:8}}>
        Shows as a tag on the envelope card — handy for "who owes me what."
      </div>
      <div style={{display:"flex",gap:8}}>
        <input className="in" value={f.flagLabel} onChange={e=>set("flagLabel",e.target.value)}
          placeholder="Sydney owes" style={{flex:1.4}} autoCapitalize="words" />
        <input className="in" type="number" value={f.flagAmount} onChange={e=>set("flagAmount",e.target.value)}
          placeholder="100" style={{flex:1}} />
      </div>

      <Label style={{marginTop:16}}>Icon</Label>
      <IconPicker f={f} setF={setF} envId={initial.id} transactions={transactions} />

      <Label>Color</Label>
      <div style={{display:"flex",gap:9,flexWrap:"wrap",marginBottom:6}}>
        {COLORS.map(c=>(
          <button key={c} onClick={()=>set("color",c)}
            style={{width:29,height:29,borderRadius:"50%",background:c,border:f.color===c?"3px solid #fff":"3px solid transparent",cursor:"pointer"}}/>
        ))}
      </div>

      <button className="btn-green" style={{marginTop:14}} onClick={save} disabled={!f.name.trim()}>
        {initial.id ? "Save Changes" : "Create Envelope"}
      </button>
    </Sheet>
  );
}

function EnvelopeDetail({ env, transactions, dataSince, onClose, onEdit, onDelete, onArchive, onFund, onMarkPaid, onMarkPeriodPaid, onUnmarkPeriod, onSetPeriodNote, onTogglePeriodNoteCleared, onToggleShareWaived, onSetPeriodAmount, onUpdateAmount, onToggleAutoAmount }) {
  const [confirmDel, setConfirmDel] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [editingNoteKey, setEditingNoteKey] = useState(null);
  const [noteDraft, setNoteDraft] = useState({ text: "", owedBy: "", owedAmount: "" });
  const [editingAmount, setEditingAmount] = useState(false);
  const [amountDraft, setAmountDraft] = useState("");
  const locked = isLocked(env, transactions, dataSince);
  const paid = isPaid(env, transactions, dataSince);
  const risk = promoRisk(env);
  const variance = scheduleVariance(env);
  // The period this envelope is actually working on — an unsettled October
  // stays October until it clears or you mark it paid.
  const due = activeDueDate(env, transactions, dataSince);
  const periodKeyStr = periodKey(env, transactions, dataSince);
  const amountOverride = env.periodAmounts?.[periodKeyStr];
  const overdue = isBill(env.type) && due && !paid && daysBetween(new Date(), due) < 0;
  const lock = lockDate(env, transactions, dataSince);
  // Unresolved notes must stay visible even if their period has aged past the
  // normal lookback window — paymentHistory() folds these in as extra rows.
  const openNoteKeys = Object.entries(env.periodNotes || {})
    .filter(([k]) => noteActive(env, k, transactions))
    .map(([k]) => k);
  // Whoever you last fronted money for on this bill — pre-filled, since it's
  // almost always the same roommate.
  const lastOwedBy = Object.entries(env.periodNotes || {})
    .filter(([, v]) => v?.owedBy).sort(([a], [b]) => (a < b ? 1 : -1))[0]?.[1]?.owedBy || "";

  return (
    <Sheet onClose={onClose} title={null}>
      <div style={{textAlign:"center",marginBottom:20}}>
        <div style={{display:"flex",justifyContent:"center",marginBottom:10}}>
          <EnvIcon env={env} size={64} radius={16} bg={env.color+"1f"} />
        </div>
        <div style={{fontSize:12,color:"#8e8e93",letterSpacing:".4px",textTransform:"uppercase"}}>{TYPE_META[env.type].label}</div>
        <div style={{fontSize:24,fontWeight:700,letterSpacing:"-.7px",marginTop:2}}>{env.name}</div>
        {paid && <div style={{display:"inline-block",marginTop:8,background:"#30d15822",color:"#30d158",borderRadius:20,padding:"4px 12px",fontSize:12,fontWeight:700}}>✓ PAID{due ? ` — ${periodLabel(due).toUpperCase()}` : " THIS PERIOD"}</div>}
        {overdue && <div style={{display:"inline-block",marginTop:8,background:"#ff375f22",color:"#ff375f",borderRadius:20,padding:"4px 12px",fontSize:12,fontWeight:700}}>⚠ {periodLabel(due).toUpperCase()} STILL UNPAID</div>}
        {locked && <div style={{display:"inline-block",marginTop:8,marginLeft:6,background:"#ffd60a22",color:"#ffd60a",borderRadius:20,padding:"4px 12px",fontSize:12,fontWeight:700}}>🔒 LOCKED</div>}
      </div>

      {/* Shared bill — this period's split, derived from what's been sent */}
      {isShared(env) && (() => {
        const sts = shareStatuses(env, transactions, dataSince);
        // Show the oldest period that's actually owed; otherwise the latest.
        const cur = sts.find(x => x.open && !x.pending) || sts[sts.length - 1];
        const owedNow = sts.filter(x => x.open && !x.pending).reduce((sum, x) => sum + x.remaining, 0);
        return (
          <div className="card" style={{padding:14,marginBottom:12,border:"1px solid #64d2ff22"}}>
            <div style={{display:"flex",alignItems:"center",gap:7,marginBottom:cur?10:0}}>
              <span style={{fontSize:14}}>🤝</span>
              <span style={{fontSize:13.5,color:"#aeaeb2",flex:1}}>
                Shared with {env.shared.who} · {env.shared.mode === "percent" ? `${env.shared.value}%` : money(env.shared.value)}
              </span>
              {owedNow > 0.005 && <span style={{fontSize:15,fontWeight:700,color:"#64d2ff"}}>{money(owedNow)} owed</span>}
            </div>
            {cur && (
              <>
                <div style={{fontSize:11.5,color:"#8e8e93",marginBottom:8}}>{periodLabel(new Date(cur.key+"T00:00:00"))} · {money(targetAmount(env, cur.key))}</div>
                <SharedBar b={shareBreakdown(env, cur.key, transactions, dataSince)} />
              </>
            )}
          </div>
        );
      })()}

      {/* Manual note + flag — the shared-expense reminders you typed in */}
      {(env.note || env.flagAmount != null || env.flagLabel) && (
        <div className="card" style={{padding:14,marginBottom:12,border:"1px solid #64d2ff22"}}>
          {(env.flagAmount != null || env.flagLabel) && (
            <div style={{display:"flex",alignItems:"center",gap:7,marginBottom:env.note?10:0,
                         paddingBottom:env.note?10:0,borderBottom:env.note?".5px solid rgba(255,255,255,.07)":"none"}}>
              <span style={{fontSize:14}}>🔖</span>
              {env.flagLabel && <span style={{fontSize:13.5,color:"#aeaeb2",flex:1}}>{env.flagLabel}</span>}
              {env.flagAmount != null && <span style={{fontSize:16,fontWeight:700,color:"#64d2ff",letterSpacing:"-.3px"}}>{money(env.flagAmount)}</span>}
            </div>
          )}
          {env.note && (
            <div style={{fontSize:13.5,color:"#c7c7cc",lineHeight:1.5,whiteSpace:"pre-wrap"}}>{env.note}</div>
          )}
        </div>
      )}

      {env.type === TYPES.DEBT && (
        <>
          <div className="card" style={{padding:16,marginBottom:10}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"baseline",marginBottom:10}}>
              <div>
                <div style={{fontSize:11,color:"#8e8e93",textTransform:"uppercase",letterSpacing:".4px"}}>Still owed</div>
                <div style={{fontSize:28,fontWeight:700,letterSpacing:"-1.2px"}}>{money(env.currentBalance)}</div>
              </div>
              <div style={{textAlign:"right"}}>
                <div style={{fontSize:11,color:"#8e8e93"}}>Started at</div>
                <div style={{fontSize:15,color:"#8e8e93"}}>{money(env.originalBalance)}</div>
              </div>
            </div>
            <div className="bar" style={{height:8,marginBottom:8}}>
              <div className="fill" style={{width:`${progress(env)}%`,background:"linear-gradient(90deg,#30d158,#c5f135)"}}/>
            </div>
            <div style={{display:"flex",justifyContent:"space-between",fontSize:12.5}}>
              <span style={{color:"#30d158",fontWeight:600}}>{Math.round(progress(env))}% paid off</span>
              {variance !== null && (
                <span style={{color:variance>=0?"#30d158":"#ff9f0a",fontWeight:600}}>
                  {variance>=0?`${money(variance)} ahead of plan`:`${money(Math.abs(variance))} behind plan`}
                </span>
              )}
            </div>
          </div>

          {risk && risk.status !== "ok" && (
            <div style={{background:"#2a1f08",border:"1px solid #ffd60a44",borderRadius:14,padding:14,marginBottom:10,display:"flex",gap:10}}>
              <span style={{fontSize:18}}>⚠️</span>
              <div>
                <div style={{fontSize:13.5,fontWeight:600,color:"#ffd60a",marginBottom:3}}>0% APR risk</div>
                <div style={{fontSize:12.5,color:"#d4b95e",lineHeight:1.5}}>{risk.message}</div>
                {env.postPromoAPR>0 && risk.exposedAmount>0 && (
                  <div style={{fontSize:12,color:"#ff9f0a",marginTop:6,fontWeight:600}}>
                    ≈ {money(risk.exposedAmount * (env.postPromoAPR/100))}/yr in interest if that happens
                  </div>
                )}
              </div>
            </div>
          )}
        </>
      )}

      {env.type === TYPES.GOAL && (() => {
        const pct = progress(env);
        const target = env.targetAmount || 0;
        const saved = env.currentBalance || 0;
        const remaining = Math.max(0, target - saved);
        const reached = target > 0 && remaining <= 0;
        const due = env.targetDate ? new Date(env.targetDate + "T00:00:00") : null;
        const daysLeft = due ? daysBetween(new Date(), due) : null;
        return (
          <div className="card" style={{padding:16,marginBottom:10}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"baseline",marginBottom:10}}>
              <div>
                <div style={{fontSize:11,color:"#8e8e93",textTransform:"uppercase",letterSpacing:".4px"}}>Saved</div>
                <div style={{fontSize:28,fontWeight:700,letterSpacing:"-1.2px"}}>{money(saved)}</div>
              </div>
              <div style={{textAlign:"right"}}>
                <div style={{fontSize:11,color:"#8e8e93"}}>Target</div>
                <div style={{fontSize:15,color:"#8e8e93"}}>{money(target)}</div>
              </div>
            </div>
            <div className="bar" style={{height:8,marginBottom:8}}>
              <div className="fill" style={{width:`${pct}%`,background:`linear-gradient(90deg,${env.color},#c5f135)`}}/>
            </div>
            <div style={{display:"flex",justifyContent:"space-between",fontSize:12.5}}>
              <span style={{color:env.color,fontWeight:600}}>{Math.round(pct)}% saved</span>
              {daysLeft !== null && (
                <span style={{color:reached?"#30d158":daysLeft<0?"#ff453a":"#8e8e93",fontWeight:600}}>
                  {reached ? "Goal reached 🎉" : daysLeft<0 ? `${Math.abs(daysLeft)} days past target` : `${daysLeft} days left`}
                </span>
              )}
            </div>
          </div>
        );
      })()}

      <div className="grp" style={{marginBottom:12}}>
        {isBill(env.type) && (
          <>
            <DRow k="Working on" v={due ? periodLabel(due, { year: true }) : "—"} />
            <DRow k={overdue ? "Was due" : "Next due"}
                  v={due ? due.toLocaleDateString("en-US",{weekday:"short",month:"short",day:"numeric"}) : "—"}
                  danger={overdue} />
            <DRow k={hasTarget(env.type)?"Suggested payment":amountOverride!=null?`Amount — ${periodLabel(due)}`:"Amount"}
                  v={money(targetAmount(env, periodKeyStr))} accent />
            {env.minimumPayment>0 && <DRow k="Minimum payment" v={money(env.minimumPayment)} />}
            <DRow k={due ? `Set aside for ${periodLabel(due)}` : "Set aside"} v={money(env.funded||0)} />
            {env.autopay && lock && <DRow k="Locks on" v={lock.toLocaleDateString("en-US",{weekday:"short",month:"short",day:"numeric"})} />}
            {paid && <DRow k="Paid this period" v={money(paidThisPeriod(env, transactions, dataSince))} accent />}
          </>
        )}

        {/* A one-off amount for THIS period only — rent, electric, anything
            where the number itself moves and you know it before any payment
            clears. Doesn't touch the envelope's own billAmount, so correcting
            October never becomes the new guess for every month after. */}
        {env.type === TYPES.RECURRING && !paid && due && (
          <div style={{padding:"12px 15px",borderTop:".5px solid rgba(255,255,255,.07)"}}>
            {editingAmount ? (
              <div style={{display:"flex",gap:6}}>
                <input className="in" type="number" autoFocus value={amountDraft}
                  onChange={e=>setAmountDraft(e.target.value)}
                  placeholder={String(env.billAmount || 0)}
                  style={{flex:1,fontSize:14,padding:"8px 10px"}} />
                <button className="btn-mini" style={{flex:"none",padding:"8px 13px",fontSize:12.5}}
                  onClick={()=>{ onSetPeriodAmount(env, periodKeyStr, parseFloat(amountDraft) || 0); setEditingAmount(false); }}>
                  Save
                </button>
                <button className="btn-mini" style={{flex:"none",padding:"8px 13px",fontSize:12.5,color:"#8e8e93"}}
                  onClick={()=>setEditingAmount(false)}>
                  Cancel
                </button>
              </div>
            ) : (
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                <span style={{fontSize:12.5,color:"#8e8e93"}}>
                  {amountOverride != null
                    ? `Custom for ${periodLabel(due)} · usually ${money(env.billAmount || 0)}`
                    : `Different amount this time?`}
                </span>
                <div style={{display:"flex",gap:12}}>
                  {amountOverride != null && (
                    <button className="link" style={{fontSize:12.5,color:"#8e8e93"}}
                      onClick={()=>onSetPeriodAmount(env, periodKeyStr, null)}>
                      Reset
                    </button>
                  )}
                  <button className="link" style={{fontSize:12.5}}
                    onClick={()=>{ setAmountDraft(String(amountOverride ?? env.billAmount ?? "")); setEditingAmount(true); }}>
                    {amountOverride != null ? "Edit" : `Set ${periodLabel(due)}'s amount`}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
        {env.type === TYPES.SPENDING && (() => {
          const spent = spentThisMonth(env, transactions);
          const budget = env.monthlyBudget || 0;
          const left = budget - spent;
          const over = left < 0;
          return (
            <>
              <DRow k="Planned for the month" v={money(budget)} />
              <DRow k="Spent so far" v={money(spent)} />
              <DRow k={over ? "Over budget by" : "Still available"}
                    v={money(Math.abs(left))}
                    accent={!over}
                    danger={over} />
              <DRow k="Set aside from Safe to Spend" v={money(env.funded || 0)} />
            </>
          );
        })()}
        {env.type === TYPES.GOAL && (
          <>
            <DRow k="Suggested" v={money(suggestedPayment(env))} accent />
            <DRow k="Set aside" v={money(env.funded||0)} />
          </>
        )}
      </div>

      {env.paymentUrl && !paid && (
        <a href={env.paymentUrl} target="_blank" rel="noopener noreferrer" className="btn-green" style={{display:"block",textAlign:"center",textDecoration:"none",marginBottom:8}}>Go pay it ↗</a>
      )}
      {isBill(env.type) && !paid && (
        <button className="btn-dim" style={{marginBottom:8}} onClick={onMarkPaid}>Mark as paid</button>
      )}
      <button className="btn-dim" style={{marginBottom:8}} onClick={onFund} disabled={locked}>
        {locked ? "🔒 Funds locked" : "Fund / release money"}
      </button>

      {isBill(env.type) && (
        <>
      {/* What this bill actually costs — learned from real payments */}
      {env.type === TYPES.RECURRING && (() => {
        const stats = billAmountStats(env, transactions);
        if (!stats || !stats.enough) return null;
        const drift = amountDrift(env, transactions);
        return (
          <>
            <Label style={{marginTop:14}}>What it actually costs</Label>
            <div className="card" style={{padding:14,marginBottom:12,border:drift?"1px solid #ffd60a33":"1px solid transparent"}}>
              <div style={{display:"flex",gap:14}}>
                <div style={{flex:1}}>
                  <div style={{fontSize:11,color:"#8e8e93",marginBottom:2}}>Average</div>
                  <div style={{fontSize:16,fontWeight:700,letterSpacing:"-.4px"}}>{money(stats.avg)}</div>
                </div>
                <div style={{flex:1}}>
                  <div style={{fontSize:11,color:"#8e8e93",marginBottom:2}}>{stats.variable?"Range":"Latest"}</div>
                  <div style={{fontSize:16,fontWeight:700,letterSpacing:"-.4px"}}>
                    {stats.variable ? `${money(stats.min)}–${money(stats.max)}` : money(stats.latest)}
                  </div>
                </div>
                <div style={{flex:1}}>
                  <div style={{fontSize:11,color:"#8e8e93",marginBottom:2}}>Payments</div>
                  <div style={{fontSize:16,fontWeight:700,letterSpacing:"-.4px"}}>{stats.count}</div>
                </div>
              </div>

              {drift && (
                <div style={{marginTop:12,paddingTop:12,borderTop:".5px solid rgba(255,255,255,.08)"}}>
                  <div style={{fontSize:12.5,color:"#ffd60a",lineHeight:1.5,marginBottom:10}}>
                    {drift.under
                      ? `You're reserving ${money(drift.current)}, but recent charges run higher. ${money(drift.suggested)} would cover ${stats.variable?"the swings":"it"}.`
                      : `You're reserving ${money(drift.current)} — more than this bill has cost lately. ${money(drift.suggested)} would be enough.`}
                  </div>
                  <button className="btn-mini" style={{background:"#c5f135",color:"#000",width:"100%"}}
                    onClick={()=>onUpdateAmount(env, drift.suggested)}>
                    Update to {money(drift.suggested)}
                  </button>
                </div>
              )}

              {stats.variable && (
                <button onClick={()=>onToggleAutoAmount(env)}
                  style={{background:"#2c2c2e",border:"none",borderRadius:11,padding:"11px 13px",width:"100%",display:"flex",alignItems:"center",gap:11,cursor:"pointer",fontFamily:"inherit",marginTop:10}}>
                  <div style={{width:20,height:20,borderRadius:6,flexShrink:0,display:"flex",alignItems:"center",justifyContent:"center",fontSize:12,color:"#000",
                    background:env.autoAmount?"#c5f135":"#48484a"}}>{env.autoAmount?"✓":""}</div>
                  <div style={{flex:1,textAlign:"left"}}>
                    <div style={{fontSize:13,fontWeight:500,color:"#fff"}}>Keep this amount up to date</div>
                    <div style={{fontSize:11,color:"#8e8e93",marginTop:1}}>Adjusts on its own as new payments clear</div>
                  </div>
                </button>
              )}
            </div>
          </>
        );
      })()}

          <Label style={{marginTop:14}}>Payment history</Label>
          <div className="grp" style={{marginBottom:12}}>
            {paymentHistory(env, transactions, 6, dataSince, openNoteKeys).map(p => {
              const note = env.periodNotes?.[p.key];
              const editingNote = editingNoteKey === p.key;
              return (
              <div key={p.key} className="row" style={{display:"block",padding:"11px 14px"}}>
                <div style={{display:"flex",alignItems:"center",gap:11}}>
                <div style={{width:26,height:26,borderRadius:8,flexShrink:0,display:"flex",alignItems:"center",justifyContent:"center",fontSize:13,
                  background:p.paid?"#30d15826":p.noData?"#2c2c2e":p.missed?"#ff375f26":"#2c2c2e",
                  color:p.paid?"#30d158":p.noData?"#48484a":p.missed?"#ff375f":"#8e8e93"}}>
                  {p.paid?"✓":p.noData?"–":p.missed?"!":"•"}
                </div>
                <div style={{flex:1,minWidth:0}}>
                  <div style={{fontSize:14,fontWeight:500,color:p.noData?"#8e8e93":"#fff"}}>{p.label}</div>
                  <div style={{fontSize:11.5,color:p.missed?"#ff375f":"#636366",marginTop:1}}>
                    {p.paid
                      ? (p.manual && p.amount<=0 ? "Marked paid" : `Paid${p.paidDate?` ${new Date(p.paidDate+"T00:00:00").toLocaleDateString("en-US",{month:"short",day:"numeric"})}`:""}`)
                      : p.noData ? "Before your import date"
                      : p.upcoming ? "Upcoming"
                      : "Missed — no payment found"}
                  </div>
                </div>
                <div style={{textAlign:"right"}}>
                  {p.amount>0
                    ? <div style={{fontSize:14,fontWeight:600,color:"#30d158"}}>{money(p.amount)}</div>
                    : p.missed
                      ? <button className="btn-mini" style={{padding:"5px 10px",fontSize:12}} onClick={()=>onMarkPeriodPaid(env, p.key)}>Mark paid</button>
                      : p.manual
                        ? <button className="btn-mini" style={{padding:"5px 10px",fontSize:12,color:"#8e8e93"}} onClick={()=>onUnmarkPeriod(env, p.key)}>Undo</button>
                        : <span style={{fontSize:12,color:"#48484a"}}>—</span>}
                </div>
                </div>

                {/* Shared bill: the other person's share of this period */}
                {shareCovers(env, p.key) && !p.noData && (() => {
                  const sh = shareStatuses(env, transactions, dataSince).find(x => x.key === p.key);
                  if (!sh) return null;
                  return (
                    <div style={{display:"flex",alignItems:"center",gap:6,marginTop:9,background:"#64d2ff12",borderRadius:8,padding:"6px 10px"}}>
                      <span style={{fontSize:11}}>🤝</span>
                      <span style={{fontSize:12,flex:1,minWidth:0,color:sh.settled||sh.waived?"#636366":"#c7c7cc",textDecoration:sh.waived?"line-through":"none"}}>
                        {sh.settled
                          ? `${sh.who} covered ${money(sh.owed)} ✓`
                          : `${sh.who}: ${money(sh.repaid)} of ${money(sh.owed)} · ${money(sh.remaining)} ${sh.pending ? "to come" : "owed"}`}
                      </span>
                      {!sh.settled && (
                        <button className="link" style={{fontSize:11}} onClick={()=>onToggleShareWaived(env, p.key)}>
                          {sh.waived ? "Undo" : "Waive"}
                        </button>
                      )}
                    </div>
                  );
                })()}

                {/* Per-period reminder — "Sydney owes $71" — persists across paid state */}
                {editingNote ? (
                  <div style={{marginTop:9,background:"#2c2c2e",borderRadius:10,padding:9}}>
                    {!shareCovers(env, p.key) && (<>
                    <div style={{fontSize:11,color:"#8e8e93",marginBottom:6}}>Covered someone's share? They'll show on Home until it's paid back.</div>
                    <div style={{display:"flex",gap:6,marginBottom:6}}>
                      <input className="in" value={noteDraft.owedBy} onChange={e=>setNoteDraft({...noteDraft, owedBy:e.target.value})}
                        placeholder="Who owes you" style={{flex:1,minWidth:0,fontSize:12.5,padding:"7px 10px"}} />
                      <input className="in" type="number" inputMode="decimal" min="0" step="0.01" value={noteDraft.owedAmount}
                        onChange={e=>setNoteDraft({...noteDraft, owedAmount:e.target.value})}
                        placeholder="$ owed" style={{width:92,flex:"none",fontSize:12.5,padding:"7px 10px"}} />
                    </div>
                    </>)}
                    <input className="in" value={noteDraft.text} onChange={e=>setNoteDraft({...noteDraft, text:e.target.value})}
                      placeholder="Note (optional)" style={{width:"100%",boxSizing:"border-box",fontSize:12.5,padding:"7px 10px",marginBottom:6}} />
                    <div style={{display:"flex",gap:6}}>
                      <button className="btn-mini" style={{flex:"none",padding:"7px 12px",fontSize:12}}
                        onClick={()=>{ onSetPeriodNote(env, p.key, noteDraft); setEditingNoteKey(null); }}>Save</button>
                      <button className="btn-mini" style={{flex:"none",padding:"7px 12px",fontSize:12,color:"#8e8e93"}}
                        onClick={()=>setEditingNoteKey(null)}>Cancel</button>
                    </div>
                  </div>
                ) : note && (note.text || note.owedAmount > 0) ? (() => {
                  const iou = shareCovers(env, p.key) ? null : owedStatus(env, p.key, transactions);
                  const done = note.cleared || iou?.settled;
                  return (
                  <div style={{display:"flex",alignItems:"center",gap:6,marginTop:9,background:"#2c2c2e",borderRadius:8,padding:"6px 10px"}}>
                    <span style={{fontSize:11}}>{iou ? "🤝" : "🔖"}</span>
                    <span style={{fontSize:12,flex:1,minWidth:0,color:done?"#636366":"#c7c7cc",
                      textDecoration:note.cleared?"line-through":"none"}}>{noteSummary(env, p.key, transactions)}</span>
                    <button className="link" style={{fontSize:11}}
                      onClick={()=>{ setEditingNoteKey(p.key); setNoteDraft({ text: note.text || "", owedBy: note.owedBy || "", owedAmount: note.owedAmount > 0 ? String(note.owedAmount) : "" }); }}>Edit</button>
                    {!(iou?.settled && !note.cleared) && (
                      <button className="link" style={{fontSize:11}}
                        onClick={()=>onTogglePeriodNoteCleared(env, p.key)}>{note.cleared?"Reopen":"Clear"}</button>
                    )}
                  </div>
                  );
                })() : (
                  <button className="link" style={{fontSize:11,marginTop:7}}
                    onClick={()=>{ setEditingNoteKey(p.key); setNoteDraft({ text: "", owedBy: lastOwedBy, owedAmount: "" }); }}>{shareCovers(env, p.key) ? "+ Note" : "+ Note or IOU"}</button>
                )}
              </div>
              );
            })}
          </div>
        </>
      )}

      <EnvelopeTransactions env={env} transactions={transactions} />
      {isBill(env.type) && <SplitShares env={env} transactions={transactions} />}

      <div style={{display:"flex",gap:8,marginTop:6}}>
        <button className="btn-dim" style={{flex:1}} onClick={onEdit}>Edit</button>
        {!confirmArchive ? (
          <button className="btn-dim" style={{flex:1}} onClick={()=>{ setConfirmArchive(true); setConfirmDel(false); }} disabled={locked}>Archive</button>
        ) : (
          <button className="btn-dim" style={{flex:1,background:"#0a84ff",color:"#fff"}} onClick={onArchive}>Archive it?</button>
        )}
      </div>
      {confirmArchive && (env.funded || 0) > 0.005 && (
        <div style={{fontSize:12,color:"#8e8e93",textAlign:"center",marginTop:8,lineHeight:1.5}}>
          The {money(env.funded)} set aside here goes back to safe to spend.
        </div>
      )}
      {!confirmDel ? (
        <button className="tiny-link" style={{display:"block",margin:"14px auto 0",color:"#ff375f"}}
          onClick={()=>{ setConfirmDel(true); setConfirmArchive(false); }} disabled={locked}>Delete instead</button>
      ) : (
        <button className="btn-dim" style={{marginTop:8,background:"#ff375f",color:"#fff"}} onClick={onDelete}>
          Really delete? Notes are lost and its transactions become unassigned
        </button>
      )}
    </Sheet>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// ARCHIVE — finished envelopes (a paid-off debt, a one-time bill) kept for the
// record. Read-only: notes and transactions as they were, plus Restore and a
// permanent Delete.
// ═════════════════════════════════════════════════════════════════════════════
function ArchiveLink({ count, onClick }) {
  if (!count) return null;
  return (
    <button className="btn-dim" style={{marginTop:22,color:"#8e8e93"}} onClick={onClick}>
      🗄 Archived ({count})
    </button>
  );
}

function ArchiveSheet({ envelopes, transactions, onOpen, onClose }) {
  return (
    <Sheet onClose={onClose} title="Archived">
      {envelopes.length === 0 ? (
        <div className="card" style={{padding:24,textAlign:"center",color:"#636366",fontSize:14}}>
          Nothing archived.
        </div>
      ) : (
        <div className="grp">
          {envelopes.map(env => {
            const mine = transactions.filter(t => t.envelopeId === env.id && t.amount > 0);
            const total = mine.reduce((s, t) => s + t.amount, 0);
            return (
              <button key={env.id} className="row row-tap" onClick={()=>onOpen(env)}
                style={{width:"100%",textAlign:"left",background:"none",border:"none",fontFamily:"inherit",color:"#fff"}}>
                <EnvIcon env={env} size={36} radius={10} />
                <div style={{flex:1,minWidth:0}}>
                  <div style={{fontSize:15,fontWeight:500,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{env.name}</div>
                  <div style={{fontSize:12,color:"#636366",marginTop:1}}>
                    {TYPE_META[env.type]?.label} · archived {fmtDay(env.archivedAt)}
                  </div>
                </div>
                <div style={{textAlign:"right"}}>
                  <div style={{fontSize:14,fontWeight:600,color:"#aeaeb2"}}>{money(total)}</div>
                  <div style={{fontSize:10.5,color:"#636366"}}>{mine.length} payment{mine.length === 1 ? "" : "s"}</div>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </Sheet>
  );
}

function fmtDay(iso) {
  if (!iso) return "";
  return new Date(iso + "T00:00:00").toLocaleDateString("en-US", { month:"short", day:"numeric", year:"numeric" });
}

function ArchivedEnvelopeDetail({ env, transactions, onClose, onRestore, onDelete }) {
  const [confirmDel, setConfirmDel] = useState(false);
  const notes = Object.entries(env.periodNotes || {})
    .filter(([, v]) => v && (v.text || v.owedAmount > 0))
    .sort(([a], [b]) => (a < b ? 1 : -1));
  const mine = transactions.filter(t => t.envelopeId === env.id);
  const paidTotal = mine.filter(t => t.amount > 0).reduce((s, t) => s + t.amount, 0);

  return (
    <Sheet onClose={onClose} title={null}>
      <div style={{textAlign:"center",marginBottom:20}}>
        <div style={{display:"flex",justifyContent:"center",marginBottom:10}}>
          <EnvIcon env={env} size={64} radius={16} bg={env.color+"1f"} />
        </div>
        <div style={{fontSize:12,color:"#8e8e93",letterSpacing:".4px",textTransform:"uppercase"}}>{TYPE_META[env.type]?.label}</div>
        <div style={{fontSize:24,fontWeight:700,letterSpacing:"-.7px",marginTop:2}}>{env.name}</div>
        <div style={{display:"inline-block",marginTop:8,background:"#2c2c2e",color:"#aeaeb2",borderRadius:20,padding:"4px 12px",fontSize:12,fontWeight:700}}>
          🗄 ARCHIVED {fmtDay(env.archivedAt).toUpperCase()}
        </div>
      </div>

      <div className="card" style={{padding:"14px 16px",marginBottom:12,display:"flex"}}>
        <div style={{flex:1}}>
          <div style={{fontSize:11.5,color:"#8e8e93",fontWeight:500,marginBottom:4}}>Paid in total</div>
          <div style={{fontSize:18,fontWeight:700,letterSpacing:"-.8px"}}>{money(paidTotal)}</div>
        </div>
        {env.type === TYPES.DEBT && (
          <div style={{flex:1,textAlign:"right"}}>
            <div style={{fontSize:11.5,color:"#8e8e93",fontWeight:500,marginBottom:4}}>Balance left</div>
            <div style={{fontSize:18,fontWeight:700,letterSpacing:"-.8px",color:(env.currentBalance||0) > 0.005 ? "#ffd60a" : "#30d158"}}>
              {money(env.currentBalance || 0)}
            </div>
          </div>
        )}
        {env.type === TYPES.GOAL && (
          <div style={{flex:1,textAlign:"right"}}>
            <div style={{fontSize:11.5,color:"#8e8e93",fontWeight:500,marginBottom:4}}>Saved</div>
            <div style={{fontSize:18,fontWeight:700,letterSpacing:"-.8px"}}>{money(env.currentBalance || 0)}</div>
          </div>
        )}
      </div>

      {(env.note || env.flagAmount != null || env.flagLabel) && (
        <div className="card" style={{padding:14,marginBottom:12,border:"1px solid #64d2ff22"}}>
          {(env.flagAmount != null || env.flagLabel) && (
            <div style={{display:"flex",alignItems:"center",gap:7,marginBottom:env.note?10:0,
                         paddingBottom:env.note?10:0,borderBottom:env.note?".5px solid rgba(255,255,255,.07)":"none"}}>
              <span style={{fontSize:14}}>🔖</span>
              {env.flagLabel && <span style={{fontSize:13.5,color:"#aeaeb2",flex:1}}>{env.flagLabel}</span>}
              {env.flagAmount != null && <span style={{fontSize:16,fontWeight:700,color:"#64d2ff",letterSpacing:"-.3px"}}>{money(env.flagAmount)}</span>}
            </div>
          )}
          {env.note && (
            <div style={{fontSize:13.5,color:"#c7c7cc",lineHeight:1.5,whiteSpace:"pre-wrap"}}>{env.note}</div>
          )}
        </div>
      )}

      {notes.length > 0 && (
        <>
          <div className="sec">Period Notes</div>
          <div className="grp" style={{marginBottom:12}}>
            {notes.map(([key, n]) => (
              <div key={key} className="row">
                <span style={{fontSize:11}}>🔖</span>
                <div style={{flex:1,minWidth:0,fontSize:13,color:n.cleared?"#636366":"#c7c7cc",
                  textDecoration:n.cleared?"line-through":"none"}}>{noteSummary(env, key, transactions)}</div>
                <div style={{fontSize:11.5,color:"#636366"}}>{fmtDay(key)}</div>
              </div>
            ))}
          </div>
        </>
      )}

      {mine.length === 0 && (
        <div className="card" style={{padding:18,textAlign:"center",color:"#636366",fontSize:13,marginBottom:12}}>
          No transactions were assigned to this envelope.
        </div>
      )}
      <EnvelopeTransactions env={env} transactions={transactions} />
      {isBill(env.type) && <SplitShares env={env} transactions={transactions} />}

      <div style={{display:"flex",gap:8,marginTop:6}}>
        <button className="btn-dim" style={{flex:1}} onClick={onRestore}>Restore</button>
        {!confirmDel ? (
          <button className="btn-dim" style={{flex:1,color:"#ff375f"}} onClick={()=>setConfirmDel(true)}>Delete</button>
        ) : (
          <button className="btn-dim" style={{flex:1,background:"#ff375f",color:"#fff"}} onClick={onDelete}>Delete forever?</button>
        )}
      </div>
      {confirmDel && (
        <div style={{fontSize:12,color:"#8e8e93",textAlign:"center",marginTop:8,lineHeight:1.5}}>
          Its notes are gone for good. Its transactions stay in Activity, unassigned.
        </div>
      )}
    </Sheet>
  );
}

function FundSheet({ env, sts, transactions, dataSince, onFund, onUnfund, onClose }) {
  const [amt, setAmt] = useState("");
  if (!env) return null;
  const need = shortfall(env, transactions, dataSince);
  const period = activeDueDate(env, transactions, dataSince);
  const periodKeyStr = periodKey(env, transactions, dataSince);
  const n = parseFloat(amt) || 0;
  // Shared bill: you only need to set aside YOUR part — the other person's
  // share arrives as their own transfer. `youLeft` already subtracts what
  // you've put in this period (not counting their "Adds to funding" shares).
  const sb = isShared(env) ? shareBreakdown(env, periodKeyStr, transactions, dataSince) : null;
  const myLeft = sb && !sb.billPaid ? sb.youLeft : 0;
  return (
    <Sheet onClose={onClose} title={`Fund ${env.name}`}>
      <div style={{display:"flex",gap:10,marginBottom:16}}>
        <div style={{flex:1,background:"#2c2c2e",borderRadius:12,padding:"12px 14px"}}>
          <div style={{fontSize:11,color:"#8e8e93"}}>Safe to spend</div>
          <div style={{fontSize:19,fontWeight:700,color:"#c5f135",letterSpacing:"-.6px"}}>{money(sts)}</div>
        </div>
        <div style={{flex:1,background:"#2c2c2e",borderRadius:12,padding:"12px 14px"}}>
          <div style={{fontSize:11,color:"#8e8e93"}}>Set aside{period ? ` · ${periodLabel(period)}` : " here"}</div>
          <div style={{fontSize:19,fontWeight:700,letterSpacing:"-.6px"}}>{money(env.funded||0)}</div>
        </div>
      </div>
      {need > 0 && (
        <div style={{background:"#2a2408",border:"1px solid #ffd60a33",borderRadius:11,padding:"10px 13px",marginBottom:14,fontSize:12.5,color:"#ffd60a",lineHeight:1.45}}>
          Needs {money(need)} more to cover {money(targetAmount(env, periodKeyStr))}{period ? ` for ${periodLabel(period)}` : ""}.
        </div>
      )}
      {sb && !sb.billPaid && sb.yours > 0 && (
        <div style={{background:"#2c2c2e",borderRadius:11,padding:"10px 13px",marginBottom:14,fontSize:12.5,color:"#c7c7cc",lineHeight:1.45}}>
          Your share is {money(sb.yours)} of {money(sb.bill)} ({sb.who} covers {money(sb.theirs)}).{" "}
          {myLeft > 0.005 ? `${money(myLeft)} left for you to set aside.` : "Your part is fully set aside ✓"}
        </div>
      )}
      <Label>Amount</Label>
      <input className="in" type="number" value={amt} autoFocus onChange={e=>setAmt(e.target.value)} placeholder="0" />
      <div style={{display:"flex",flexWrap:"wrap",gap:7,marginTop:9,marginBottom:16}}>
        {myLeft>0.005 && <button className="chip" onClick={()=>setAmt(String(Math.round(Math.min(myLeft,sts)*100)/100))}>My share</button>}
        {need>0 && <button className="chip" onClick={()=>setAmt(String(Math.min(need,sts)))}>{sb ? "Whole bill" : "Fill the gap"}</button>}
        <button className="chip" onClick={()=>setAmt(String(Math.max(0,Math.floor(sts/2))))}>Half of safe</button>
        {(env.funded||0)>0 && <button className="chip" onClick={()=>setAmt(String(env.funded))}>All of it</button>}
      </div>
      <button className="btn-green" onClick={()=>onFund(n)} disabled={n<=0||n>sts} style={{marginBottom:8,opacity:(n<=0||n>sts)?.4:1}}>
        Move {money(n)} in
      </button>
      {(env.funded||0)>0 && (
        <button className="btn-dim" onClick={()=>onUnfund(n)} disabled={n<=0||n>(env.funded||0)} style={{opacity:(n<=0||n>(env.funded||0))?.4:1}}>
          Take {money(n)} back out
        </button>
      )}
    </Sheet>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// SPLIT SHEET — divide an incoming transfer across bills (a roommate's share).
// Each share defaults to funding the envelope if that bill's current period is
// unpaid, or to just being recorded if it's already paid; you can flip either.
// Whatever isn't allocated stays income.
// ═════════════════════════════════════════════════════════════════════════════
function SplitSheet({ tx, envelopes, transactions, dataSince, onSave, onClose }) {
  const total = Math.abs(tx.amount);
  const bills = envelopes.filter(e => isBill(e.type));
  const [rows, setRows] = useState(() => allocationsOf(tx).map(a => ({ ...a, amount: String(a.amount) })));
  const [remember, setRemember] = useState(true);

  const num = v => Math.round((parseFloat(v) || 0) * 100) / 100;
  const allocated = rows.reduce((sum, r) => sum + num(r.amount), 0);
  const remaining = Math.round((total - allocated) * 100) / 100;
  const over = remaining < -0.005;

  // IOUs are judged without this deposit's own shares, so re-splitting it
  // doesn't see the debt it already paid down as settled.
  const otherTx = useMemo(() => transactions.filter(t => t.id !== tx.id), [transactions, tx.id]);
  // The oldest unpaid share (shared bill) or open IOU this payback most
  // likely belongs to.
  const iouFor = env => oldestOpenOwed(env, otherTx, dataSince);

  function toggleBill(env) {
    if (rows.some(r => r.envelopeId === env.id)) {
      setRows(rows.filter(r => r.envelopeId !== env.id));
      return;
    }
    // Someone owes you on this bill? Then this is almost certainly them paying
    // it back: aim the share at that IOU's (or unpaid share's) period, so it
    // settles on Home instead of pre-funding next month's bill.
    const iou = iouFor(env);
    const p = iou ? periodInfo(env, iou.key) : periodFor(env);
    const left = Math.max(0, remaining);
    const amt = iou ? Math.min(left, iou.remaining) : left;
    setRows([...rows, {
      envelopeId: env.id,
      amount: amt > 0 ? String(Math.round(amt * 100) / 100) : "",
      funds: !p.paid,
      periodKey: p.key,
      // Shared bills count every split toward the share — the flag is only
      // for one-off IOUs.
      iou: Boolean(iou) && !isShared(env),
    }]);
  }

  // Flip a share between "pays back the IOU" and "a regular share of the
  // current bill". Only IOU shares count against what's owed.
  function retarget(env, toKey, iou) {
    const p = periodInfo(env, toKey);
    update(env.id, { periodKey: p.key, funds: !p.paid, iou });
  }
  const update = (id, patch) => setRows(rows.map(r => r.envelopeId === id ? { ...r, ...patch } : r));

  // Which bill is this payback for? The period nearest the deposit date — the
  // same nearest-due rule payments use — so splitting an October payback today
  // judges October's bill, not November's.
  function periodFor(env) {
    const due = periodDueFor(env, tx.date);
    const key = due ? due.toISOString().split("T")[0] : periodKey(env, transactions, dataSince);
    return { ...periodInfo(env, key), due: due || activeDueDate(env, transactions, dataSince) };
  }
  function periodInfo(env, key) {
    const hist = paymentHistory(env, transactions, 24, dataSince, [key]).find(p => p.key === key);
    const paid = Boolean(hist?.paid) || (env.manualPaidPeriods || []).includes(key) || env.manualPaidPeriod === key;
    return { key, due: new Date(key + "T00:00:00"), paid };
  }

  return (
    <Sheet onClose={onClose} title="Split across bills">
      <div className="card" style={{padding:14,marginBottom:14}}>
        <div style={{fontSize:15,fontWeight:600,marginBottom:3}}>{tx.desc}</div>
        <div style={{fontSize:13,color:"#30d158"}}>+{money(total)} · {tx.date}</div>
      </div>

      <div style={{display:"flex",flexDirection:"column",gap:7,marginBottom:12}}>
        {bills.map(env => {
          const row = rows.find(r => r.envelopeId === env.id);
          const current = periodFor(env);
          const iou = iouFor(env);
          const { key, due, paid } = row ? { ...periodInfo(env, row.periodKey), due: row.periodKey === current.key ? current.due : new Date(row.periodKey + "T00:00:00") } : current;
          const amt = targetAmount(env, key);
          const shared = isShared(env);
          const onIou = shared ? Boolean(row && iou && row.periodKey === iou.key) : Boolean(row?.iou);
          return (
            <div key={env.id} style={{background:row?"#c5f13512":"#2c2c2e",border:row?"1px solid #c5f13566":"1px solid transparent",borderRadius:13,padding:"11px 13px"}}>
              <button onClick={()=>toggleBill(env)}
                style={{display:"flex",alignItems:"center",gap:11,width:"100%",background:"none",border:"none",padding:0,cursor:"pointer",fontFamily:"inherit",color:"#fff",textAlign:"left"}}>
                <EnvIcon env={env} size={30} radius={8} bg="transparent" />
                <div style={{flex:1,minWidth:0}}>
                  <div style={{fontSize:15,fontWeight:500}}>{env.name}</div>
                  <div style={{fontSize:11.5,color:"#8e8e93",marginTop:1}}>
                    {periodLabel(due)} · {money(amt)} · {paid ? "paid" : "not paid yet"}
                  </div>
                </div>
                <div style={{width:21,height:21,borderRadius:6,background:row?"#c5f135":"#48484a",display:"flex",alignItems:"center",justifyContent:"center",fontSize:13,color:"#000",flexShrink:0}}>
                  {row ? "✓" : ""}
                </div>
              </button>
              {row && (
                <div style={{display:"flex",alignItems:"center",gap:8,marginTop:10}}>
                  <input className="in" type="number" inputMode="decimal" min="0" step="0.01" value={row.amount}
                    onChange={e=>update(env.id, { amount: e.target.value })}
                    style={{width:110,padding:"8px 12px",fontSize:14}} />
                  <button onClick={()=>update(env.id, { funds: !row.funds })}
                    style={{flex:1,background:row.funds?"#30d15822":"#3a3a3c",color:row.funds?"#30d158":"#aeaeb2",border:"none",borderRadius:9,
                            padding:"9px 10px",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                    {row.funds ? "Adds to funding" : "Record only"}
                  </button>
                </div>
              )}
              {row && shared && iou && iou.key !== current.key && (
                <button onClick={()=>retarget(env, onIou ? current.key : iou.key, false)}
                  style={{marginTop:7,width:"100%",background:onIou?"#64d2ff1f":"#3a3a3c",color:onIou?"#64d2ff":"#aeaeb2",border:"none",borderRadius:9,
                          padding:"8px 10px",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit",textAlign:"left"}}>
                  {onIou
                    ? `🤝 ${iou.who}'s ${periodLabel(new Date(iou.key+"T00:00:00"))} share (${money(iou.remaining)} left) — tap for ${periodLabel(current.due)}`
                    : `${periodLabel(current.due)} share — tap for ${iou.who}'s unpaid ${periodLabel(new Date(iou.key+"T00:00:00"))} (${money(iou.remaining)})`}
                </button>
              )}
              {row && !shared && (iou || onIou) && (
                <button onClick={()=>onIou ? retarget(env, current.key, false) : retarget(env, iou.key, true)}
                  style={{marginTop:7,width:"100%",background:onIou?"#64d2ff1f":"#3a3a3c",color:onIou?"#64d2ff":"#aeaeb2",border:"none",borderRadius:9,
                          padding:"8px 10px",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit",textAlign:"left"}}>
                  {onIou
                    ? `🤝 Pays back ${iou?.who || "the IOU"}${iou ? ` · ${periodLabel(new Date(iou.key+"T00:00:00"))} (${money(iou.remaining)} owed)` : ""} — tap if it's a regular share`
                    : `Regular share of ${periodLabel(current.due)} — tap if it pays back ${iou.who || "the IOU"}'s ${money(iou.remaining)}`}
                </button>
              )}
            </div>
          );
        })}
      </div>

      <div className="card" style={{padding:"11px 14px",marginBottom:10,fontSize:13,display:"flex",justifyContent:"space-between",
                                    color:over?"#ff375f":"#8e8e93",border:over?"1px solid #ff375f66":"none"}}>
        <span>{over ? "More than the deposit" : remaining > 0.005 ? "Stays as income" : "Fully split"}</span>
        <span style={{fontWeight:600,color:over?"#ff375f":"#fff"}}>{money(Math.abs(remaining))}</span>
      </div>
      <div style={{fontSize:11.5,color:"#636366",lineHeight:1.5,margin:"0 2px 12px"}}>
        "Adds to funding" sets the share aside in that envelope, so it covers part of the bill.
        "Record only" is for bills you already paid: the share is logged on the bill and goes to Safe to Spend.
      </div>

      <button onClick={()=>setRemember(!remember)}
        style={{background:"#2c2c2e",border:"none",borderRadius:12,padding:"12px 14px",width:"100%",display:"flex",alignItems:"center",gap:11,cursor:"pointer",fontFamily:"inherit",marginBottom:10}}>
        <div style={{width:21,height:21,borderRadius:6,background:remember?"#c5f135":"#48484a",display:"flex",alignItems:"center",justifyContent:"center",fontSize:13,color:"#000",flexShrink:0}}>
          {remember?"✓":""}
        </div>
        <div style={{flex:1,textAlign:"left"}}>
          <div style={{fontSize:13.5,fontWeight:500,color:"#fff"}}>Ask me next time</div>
          <div style={{fontSize:11.5,color:"#8e8e93",marginTop:1}}>Deposits like this go to the sort queue instead of income</div>
        </div>
      </button>
      <button className="btn-green" style={{fontSize:15,padding:14}} disabled={over || !rows.some(r => num(r.amount) > 0)}
        onClick={()=>onSave(tx, rows.map(r => ({ ...r, amount: num(r.amount) })), remember)}>
        Save split
      </button>
    </Sheet>
  );
}

// Shares of split deposits that landed on a bill — "Roommate sent $55 toward
// this." Shown on the bill's detail screen.
function SplitShares({ env, transactions }) {
  const shares = splitsForEnvelope(env, transactions);
  if (!shares.length) return null;
  return (
    <>
      <Label style={{marginTop:14}}>Paid back by others</Label>
      <div className="grp" style={{marginBottom:12}}>
        {shares.slice(0, 12).map(sh => (
          <div key={sh.tx.id} className="row" style={{padding:"11px 14px"}}>
            <div style={{flex:1,minWidth:0}}>
              <div style={{fontSize:14,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{sh.tx.desc}</div>
              <div style={{fontSize:11.5,color:"#636366",marginTop:1}}>
                {new Date(sh.tx.date+"T00:00:00").toLocaleDateString("en-US",{month:"short",day:"numeric"})}
                {sh.periodKey && ` · ${periodLabel(new Date(sh.periodKey+"T00:00:00"))} bill`}
                {sh.iou && " · IOU payback"}
                {sh.funds ? " · funded" : " · recorded"}
              </div>
            </div>
            <div style={{fontSize:14,fontWeight:600,color:"#30d158"}}>+{money(sh.amount)}</div>
          </div>
        ))}
      </div>
    </>
  );
}

function AssignSheet({ tx, envelopes, transactions = [], dataSince, onAssign, onSplit, onConfirmSplit, onSkip, onClose }) {
  const [remember, setRemember] = useState(true);
  const isCredit = tx.amount <= 0;
  // Looks like a roommate's transfer toward a shared bill? Pre-fill it, so
  // the usual case is one tap. Never applied without that tap — a transfer
  // description doesn't always say who sent it.
  const suggestion = useMemo(
    () => (isCredit && onConfirmSplit ? suggestShareSplit(tx, envelopes, transactions, dataSince) : null),
    [isCredit, onConfirmSplit, tx, envelopes, transactions, dataSince]);
  return (
    <Sheet onClose={onClose} title={tx.likelySplit ? "Split this across bills?" : isCredit ? "Money came back — where from?" : "Where does this go?"}>
      <div className="card" style={{padding:14,marginBottom:14}}>
        <div style={{fontSize:15,fontWeight:600,marginBottom:3}}>{tx.desc}</div>
        <div style={{fontSize:13,color:isCredit?"#30d158":"#8e8e93"}}>
          {isCredit ? `+${money(Math.abs(tx.amount))}` : money(tx.amount)} · {tx.date}
        </div>
      </div>

      {suggestion && (
        <div className="card" style={{padding:14,marginBottom:12,border:"1px solid #64d2ff55"}}>
          <div style={{fontSize:13,fontWeight:600,marginBottom:8}}>🤝 Looks like {suggestion.allocations[0].who}'s share</div>
          {suggestion.allocations.map(a => {
            const env = envelopes.find(e => e.id === a.envelopeId);
            return (
              <div key={a.envelopeId + a.periodKey} style={{display:"flex",justifyContent:"space-between",fontSize:13,color:"#c7c7cc",padding:"3px 0"}}>
                <span>{env?.name} · {periodLabel(new Date(a.periodKey+"T00:00:00"))}</span>
                <span style={{fontWeight:600}}>{money(a.amount)}</span>
              </div>
            );
          })}
          {suggestion.leftover > 0.005 && (
            <div style={{display:"flex",justifyContent:"space-between",fontSize:12,color:"#8e8e93",padding:"3px 0"}}>
              <span>Rest stays as income</span><span>{money(suggestion.leftover)}</span>
            </div>
          )}
          <button className="btn-green" style={{marginTop:10,fontSize:14.5,padding:12}}
            onClick={()=>onConfirmSplit(suggestion.allocations)}>Confirm</button>
        </div>
      )}
      {isCredit && (
        <button className={tx.likelySplit && !suggestion ? "btn-green" : "btn-dim"} style={{marginBottom:12,fontSize:14.5,padding:13}} onClick={onSplit}>
          {suggestion ? "Split it differently" : "Someone paid me back for bills — split it"}
        </button>
      )}
      {isCredit && (
        <div className="card" style={{padding:13,marginBottom:14,border:"1px solid #30d15833"}}>
          <div style={{fontSize:12.5,color:"#8e8e93",lineHeight:1.55}}>
            Assign this to an envelope and it counts as a <strong style={{color:"#30d158"}}>refund</strong> —
            it'll subtract from what you've spent there. Skip it and it's treated as
            <strong style={{color:"#fff"}}> income</strong>, which only affects your checking balance.
          </div>
        </div>
      )}
      <div style={{display:"flex",flexDirection:"column",gap:7,marginBottom:14}}>
        {envelopes.map(env=>(
          <button key={env.id} onClick={()=>onAssign(tx, env.id, remember)}
            style={{background:"#2c2c2e",border:"none",borderRadius:13,padding:"12px 14px",display:"flex",alignItems:"center",gap:11,cursor:"pointer",fontFamily:"inherit",color:"#fff"}}>
            <EnvIcon env={env} size={32} radius={9} bg="transparent" />
            <div style={{flex:1,textAlign:"left"}}>
              <div style={{fontSize:15,fontWeight:500}}>{env.name}</div>
              <div style={{fontSize:12,color:"#8e8e93"}}>{TYPE_META[env.type].label}</div>
            </div>
            <span style={{color:"#48484a",fontSize:17}}>›</span>
          </button>
        ))}
      </div>
      <button onClick={()=>setRemember(!remember)}
        style={{background:"#2c2c2e",border:"none",borderRadius:12,padding:"12px 14px",width:"100%",display:"flex",alignItems:"center",gap:11,cursor:"pointer",fontFamily:"inherit",marginBottom:10}}>
        <div style={{width:21,height:21,borderRadius:6,background:remember?"#c5f135":"#48484a",display:"flex",alignItems:"center",justifyContent:"center",fontSize:13,color:"#000",flexShrink:0}}>
          {remember?"✓":""}
        </div>
        <div style={{flex:1,textAlign:"left"}}>
          <div style={{fontSize:13.5,fontWeight:500,color:"#fff"}}>Always match transactions like this</div>
          <div style={{fontSize:11.5,color:"#8e8e93",marginTop:1}}>Teach it once, never sort this bill again</div>
        </div>
      </button>
      <button className="btn-dim" onClick={onSkip} style={{color:"#8e8e93"}}>
        {isCredit ? "It's income — not a refund" : "Skip — not a budget item"}
      </button>
    </Sheet>
  );
}

function Sheet({ children, onClose, title }) {
  return (
    <div className="overlay" onClick={onClose}>
      <div className="sheet" onClick={e=>e.stopPropagation()}>
        <div className="handle"/>
        {title && (
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"16px 20px 6px"}}>
            <span style={{fontSize:20,fontWeight:700,letterSpacing:"-.5px"}}>{title}</span>
            <button className="link" onClick={onClose}>Done</button>
          </div>
        )}
        <div style={{padding: title ? "8px 20px 40px" : "20px 20px 40px"}}>{children}</div>
      </div>
    </div>
  );
}
const Label = ({children,style}) => <div style={{fontSize:12.5,color:"#8e8e93",fontWeight:500,margin:"13px 0 6px",...style}}>{children}</div>;
const Dim = ({children}) => <span style={{color:"#48484a",fontWeight:400}}>{children}</span>;
const DRow = ({k,v,accent,danger}) => (
  <div className="row" style={{justifyContent:"space-between",padding:"12px 15px"}}>
    <span style={{fontSize:14.5,color:"#8e8e93"}}>{k}</span>
    <span style={{fontSize:14.5,fontWeight:600,color:danger?"#ff375f":accent?"#c5f135":"#fff"}}>{v}</span>
  </div>
);

const S = {
  app: {fontFamily:"-apple-system,'SF Pro Display','SF Pro Text','Helvetica Neue',sans-serif",background:"#000",minHeight:"100vh",color:"#fff",maxWidth:430,margin:"0 auto",position:"relative",WebkitFontSmoothing:"antialiased"},
  page: {padding:"20px 22px 110px"},
};

const CSS = `
*{box-sizing:border-box;margin:0;padding:0}
::-webkit-scrollbar{display:none}
input::placeholder,textarea::placeholder{color:#48484a}
input[type=date]::-webkit-calendar-picker-indicator{filter:invert(.4)}
button{-webkit-tap-highlight-color:transparent}
@keyframes fadeIn{from{opacity:0}to{opacity:1}}
@keyframes sheetUp{from{transform:translateY(100%)}to{transform:translateY(0)}}
@keyframes toastIn{from{opacity:0;transform:translateX(-50%) translateY(8px)}to{opacity:1;transform:translateX(-50%) translateY(0)}}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.3}}

.card{background:#1c1c1e;border-radius:18px;border:none;color:#fff;font-family:inherit}
.env-card{padding:15px;text-align:left;cursor:pointer;width:100%;transition:opacity .12s}
.env-card:active{opacity:.6}
.row-tap{transition:background .12s}
.row-tap:active{background:rgba(255,255,255,.04)}
.grp{background:#1c1c1e;border-radius:15px;overflow:hidden}
.row{padding:13px 15px;display:flex;align-items:center;gap:11px}
.row+.row{border-top:.5px solid rgba(255,255,255,.08)}
.ibox{width:36px;height:36px;border-radius:10px;display:flex;align-items:center;justify-content:center;font-size:17px;flex-shrink:0}
.ibox-lg{width:42px;height:42px;border-radius:12px;display:flex;align-items:center;justify-content:center;font-size:21px;flex-shrink:0}
.bar{background:#2c2c2e;border-radius:3px;height:4px;overflow:hidden}
.fill{height:100%;border-radius:3px;transition:width .7s cubic-bezier(.25,.46,.45,.94)}

.sec{font-size:12.5px;font-weight:600;color:#636366;text-transform:uppercase;letter-spacing:.6px;margin-bottom:10px}
.eyebrow{font-size:12px;font-weight:600;color:#636366;letter-spacing:.4px;text-transform:uppercase}
.tiny-link{background:none;border:none;color:#48484a;font-size:11px;cursor:pointer;font-family:inherit;padding:0;text-decoration:underline}
.lock-btn{background:#2c2c2e;border:none;color:#aeaeb2;font-size:10.5px;font-weight:600;cursor:pointer;font-family:inherit;padding:4px 9px;border-radius:8px;letter-spacing:.2px;transition:background .12s}
.lock-btn:active{background:#3a3a3c}

.tabs{display:flex;border-bottom:.5px solid rgba(255,255,255,.1);margin-top:18px}
.tab{flex:1;background:none;border:none;border-bottom:2px solid transparent;padding-bottom:10px;cursor:pointer;display:flex;flex-direction:column;align-items:center;gap:3px;color:#636366;font-size:9.5px;font-weight:500;letter-spacing:.3px;text-transform:uppercase;font-family:inherit;transition:color .15s}
.tab.on{color:#c5f135;border-bottom-color:#c5f135}

.tabbar{position:fixed;bottom:0;left:50%;transform:translateX(-50%);width:100%;max-width:430px;background:rgba(0,0,0,.85);backdrop-filter:blur(24px);-webkit-backdrop-filter:blur(24px);border-top:.5px solid rgba(255,255,255,.1);display:flex;padding:10px 0 28px;z-index:40}
.tb{flex:1;background:none;border:none;cursor:pointer;display:flex;flex-direction:column;align-items:center;gap:3px;color:#636366;font-size:9px;font-weight:500;letter-spacing:.2px;text-transform:uppercase;font-family:inherit;transition:color .15s}
.tb.on{color:#c5f135}

.btn-green{background:#c5f135;color:#000;border:none;border-radius:13px;font-family:inherit;font-size:16px;font-weight:600;letter-spacing:-.3px;padding:15px;cursor:pointer;width:100%;transition:opacity .12s}
.btn-green:active{opacity:.72}
.btn-green:disabled{opacity:.4;cursor:default}
.btn-dim{background:#2c2c2e;color:#fff;border:none;border-radius:13px;font-family:inherit;font-size:14.5px;font-weight:500;padding:13px;cursor:pointer;width:100%;transition:opacity .12s}
.btn-dim:active{opacity:.6}
.btn-dim:disabled{opacity:.45;cursor:default}
.btn-mini{background:#2c2c2e;color:#fff;border:none;border-radius:9px;font-family:inherit;font-size:12.5px;font-weight:600;padding:7px 13px;cursor:pointer;flex:1;text-align:center;display:flex;align-items:center;justify-content:center}
.chip{background:#2c2c2e;color:#c5f135;border:none;border-radius:9px;font-family:inherit;font-size:12px;font-weight:600;padding:8px 12px;cursor:pointer;flex:1}
.link{background:none;border:none;color:#c5f135;font-family:inherit;font-size:16px;font-weight:600;cursor:pointer}
.link:active{opacity:.5}

.in{background:#2c2c2e;border:none;color:#fff;border-radius:11px;padding:13px 15px;width:100%;font-family:inherit;font-size:16px;letter-spacing:-.2px;transition:background .15s;outline:none}
.in:focus{background:#3a3a3c}

.alert{display:flex;gap:11px;align-items:flex-start;border-radius:14px;padding:13px 15px;margin-bottom:8px;width:100%;cursor:pointer;font-family:inherit;border:1px solid;background:#1c1c1e;color:#fff;transition:opacity .12s}
.alert:active{opacity:.7}
.alert.critical{background:#2a0d12;border-color:#ff375f66}
.alert.warn{background:#2a2108;border-color:#ffd60a44}
.alert.info{background:#1c1c1e;border-color:#2c2c2e}

.badge{background:#ff375f;border-radius:9px;padding:2px 7px;font-size:11.5px;font-weight:700;color:#fff}
.overlay{position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:50;display:flex;flex-direction:column;justify-content:flex-end;animation:fadeIn .2s;backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px)}
.sheet{background:#1c1c1e;border-radius:20px 20px 0 0;width:100%;max-width:430px;margin:0 auto;animation:sheetUp .3s cubic-bezier(.32,1,.23,1);max-height:90vh;overflow-y:auto}
.handle{width:34px;height:4px;background:#48484a;border-radius:2px;margin:11px auto 0}
.toast{position:fixed;bottom:98px;left:50%;transform:translateX(-50%);background:rgba(44,44,46,.97);backdrop-filter:blur(24px);border-radius:20px;padding:11px 19px;font-size:14.5px;font-weight:500;white-space:nowrap;z-index:200;animation:toastIn .26s cubic-bezier(.32,1,.23,1);max-width:90vw;overflow:hidden;text-overflow:ellipsis}
`;
