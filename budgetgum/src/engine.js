// ═════════════════════════════════════════════════════════════════════════════
// engine.js — all the math. No React, no UI, no side effects.
//
// THE CORE IDEA
// -------------
// Almost nothing here is stored. It's derived, every render, from two inputs:
//   1. Your envelopes (the plan)
//   2. Your transactions from Plaid (what actually happened)
//
// "Is this bill paid?" is not a checkbox you tick — it's a question we ask the
// transaction list. That means you can never forget to reset it, and it can
// never disagree with your bank.
// ═════════════════════════════════════════════════════════════════════════════

// ── Envelope types ───────────────────────────────────────────────────────────
export const TYPES = {
  SPENDING:  "spending",   // groceries, gas — resets monthly, no deadline
  RECURRING: "recurring",  // netflix, insurance — fixed bill, has a due date
  DEBT:      "debt",       // credit card, loan — balance to pay DOWN by a date
  GOAL:      "goal",       // vacation, emergency fund — balance to build UP by a date
};

export const TYPE_META = {
  [TYPES.SPENDING]:  { label: "Spending",  blurb: "A monthly budget that resets. Groceries, gas, dining." },
  [TYPES.RECURRING]: { label: "Recurring", blurb: "A fixed bill on a schedule. Netflix, insurance, rent." },
  [TYPES.DEBT]:      { label: "Debt",      blurb: "Pay a balance down to zero by a date. Credit cards, loans." },
  [TYPES.GOAL]:      { label: "Goal",      blurb: "Save up to a target by a date. Vacation, new laptop." },
};

// Types that behave like bills — they show in the Bills tab, can autopay,
// and get a paid/unpaid state each period.
export const isBill = t => t === TYPES.RECURRING || t === TYPES.DEBT;
// Types that track a running balance toward a deadline.
export const hasTarget = t => t === TYPES.DEBT || t === TYPES.GOAL;

// ── Date helpers ─────────────────────────────────────────────────────────────
const DAY_MS = 86400000;

export const startOfDay = (d = new Date()) =>
  new Date(d.getFullYear(), d.getMonth(), d.getDate());

export const daysBetween = (a, b) =>
  Math.round((startOfDay(b) - startOfDay(a)) / DAY_MS);

export const isWeekend = d => d.getDay() === 0 || d.getDay() === 6;

// Walk backwards N *business* days. This matters more than it sounds: five
// business days before Monday the 19th is Monday the 12th, not Wednesday the
// 14th — the weekend eats two days. Getting this wrong by two days is exactly
// how you overdraft.
//
// (Federal holidays are not accounted for. A bank holiday could shift a lock
// date one day later than we show. Noted, not solved.)
export function subtractBusinessDays(date, n) {
  const d = new Date(date);
  let left = n;
  while (left > 0) {
    d.setDate(d.getDate() - 1);
    if (!isWeekend(d)) left -= 1;
  }
  return startOfDay(d);
}

// Clamp a day-of-month to a real day — dueDay 31 in February becomes the 28th/29th.
function clampDay(year, month, day) {
  const last = new Date(year, month + 1, 0).getDate();
  return new Date(year, month, Math.min(day, last));
}

// ── When is this bill next due? ──────────────────────────────────────────────
export function nextDueDate(env, from = new Date()) {
  if (!isBill(env.type)) return null;
  const today = startOfDay(from);

  if (env.frequency === "weekly") {
    // dueDay is 0–6 (Sun–Sat)
    const d = new Date(today);
    const diff = (env.dueDay - d.getDay() + 7) % 7;
    d.setDate(d.getDate() + diff);
    return d;
  }

  if (env.frequency === "annual") {
    // dueDate stored as "MM-DD"
    const [m, day] = (env.annualDate || "01-01").split("-").map(Number);
    let d = clampDay(today.getFullYear(), m - 1, day);
    if (d < today) d = clampDay(today.getFullYear() + 1, m - 1, day);
    return d;
  }

  // monthly (default)
  let d = clampDay(today.getFullYear(), today.getMonth(), env.dueDay || 1);
  if (d < today) d = clampDay(today.getFullYear(), today.getMonth() + 1, env.dueDay || 1);
  return d;
}

// The current billing period runs from one due date to the next.
export function periodStart(env, from = new Date()) {
  const next = nextDueDate(env, from);
  if (!next) return null;
  const d = new Date(next);
  if (env.frequency === "weekly")      d.setDate(d.getDate() - 7);
  else if (env.frequency === "annual") d.setFullYear(d.getFullYear() - 1);
  else                                 d.setMonth(d.getMonth() - 1);
  return startOfDay(d);
}

// ── What has actually been paid? ─────────────────────────────────────────────
// This reads real cleared transactions. Not your intentions.

export function txForEnvelope(env, transactions) {
  return transactions.filter(t => t.envelopeId === env.id);
}

// ═════════════════════════════════════════════════════════════════════════════
// PAYMENT ATTRIBUTION
//
// Which bill is this payment FOR? A naive "is it between these two dates"
// window gets this wrong in both directions:
//
//   • Pay ON the due date → an exclusive end bracket excludes it entirely.
//     (This is the most common way people pay, and it was showing as unpaid.)
//   • Pay a day or two late → it lands past the due date, so the window has
//     already rolled forward and it counts toward NEXT month instead.
//
// So instead of asking "is this payment inside the window," we ask "which due
// date is this payment for?" — the first due date on or after (payment date
// minus a few days' grace). One payment maps to exactly one period, early and
// slightly-late payments both land on the right bill, and nothing double-counts.
// ═════════════════════════════════════════════════════════════════════════════
export const GRACE_DAYS = 4;

export function addDays(date, n) {
  const d = new Date(date);
  d.setDate(d.getDate() + n);
  return startOfDay(d);
}

// The due date this payment should be credited to.
//
// Rule: whichever due date the payment is NEAREST to.
//
// The obvious-looking alternative — "snap forward from (date − grace)" — is
// broken, and broken in a way that quietly corrupts two months at once. A bill
// due the 5th, paid on the 15th, is 10 days late; snapping forward files it
// under NEXT month. So the month it was actually for reads "missed," and the
// following month reads "already paid" and vanishes from upcoming.
//
// Nearest-due has no such cliff. It scales correctly across weekly, monthly,
// and annual bills, and it reads the way a person would: a payment a few days
// after the 5th is obviously for the 5th; a payment a few days before the next
// one is obviously paying that one early. Ties go to the due date already
// passed, since bills are far more often paid late than early.
export function periodDueFor(env, dateStr) {
  const paid = startOfDay(new Date(dateStr + "T00:00:00"));
  if (isNaN(paid.getTime())) return null;

  const next = nextDueDate(env, addDays(paid, 1));   // first due strictly after
  if (!next) return null;
  const prev = prevDueDate(env, next);               // the one before that
  if (!prev) return next;

  const distPrev = daysBetween(prev, paid);          // >= 0
  const distNext = daysBetween(paid, next);          // > 0

  return distPrev <= distNext ? prev : next;
}

const keyOf = d => (d ? d.toISOString().split("T")[0] : "");

// Same question, but for an actual transaction — which honors a manual override
// if you've told the app where this payment belongs.
//
// Nearest-due is a good guess, but it's still a guess. Paying two months at
// once, or catching up on something six weeks late, are cases no heuristic gets
// right. `periodOverride` (an ISO due-date string) is your final say, and it
// always wins.
export function periodDueForTx(env, tx) {
  if (tx && tx.periodOverride) {
    const d = startOfDay(new Date(tx.periodOverride + "T00:00:00"));
    if (!isNaN(d.getTime())) return d;
  }
  return periodDueFor(env, tx.date);
}

// A window of due dates centered on where this payment would land automatically,
// for choosing a different period. Most recent first.
export function dueDateOptions(env, aroundDate, back = 2, forward = 2) {
  if (!isBill(env.type)) return [];
  const center = periodDueFor(env, aroundDate);
  if (!center) return [];

  // Walk forward from the center to the far end of the window...
  let cursor = center;
  for (let i = 0; i < forward; i++) {
    const nxt = nextDueDate(env, addDays(cursor, 1));
    if (!nxt) break;
    cursor = nxt;
  }

  // ...then back down through it, so the list reads newest → oldest.
  const out = [];
  let d = cursor;
  for (let i = 0; i < back + forward + 1 && d; i++) {
    out.push(d);
    d = prevDueDate(env, d);
  }
  return out;
}

// ═════════════════════════════════════════════════════════════════════════════
// THE ACTIVE PERIOD — which bill are you actually working on right now?
//
// `nextDueDate` is pure schedule math: it always rolls FORWARD the moment a due
// date passes. On its own that means an unpaid October bill silently becomes a
// November bill on October 16th — the envelope you funded for October now reads
// as funding November, and October disappears without ever being settled.
//
// So "the current period" is not "the next due date." It's the OLDEST period
// that hasn't been settled yet. The schedule only advances once October is
// actually done — a payment cleared, or you marked it paid by hand. Until then
// every question the app asks of this envelope ("is it paid?", "what's it
// funded for?", "which period does this note belong to?") is about October.
//
// Two guards keep this from pinning an envelope to the distant past:
//   • `dataSince` — periods older than the imported transaction window can't be
//     judged, so they never count as unsettled (same floor `paymentHistory`
//     uses for `missed`).
//   • `SETTLE_LOOKBACK` — we only ever look a few periods back. A bill ignored
//     for half a year shouldn't drag the whole envelope to last spring; the
//     overdue alert is what speaks up about that.
// ═════════════════════════════════════════════════════════════════════════════
export const SETTLE_LOOKBACK = 3;

export function activeDueDate(env, transactions = [], dataSince = null) {
  const next = nextDueDate(env);
  if (!next || !isBill(env.type)) return next;

  // paymentHistory walks back from nextDueDate and already knows what "missed"
  // means (past, nothing cleared, no manual mark, and inside our data window).
  const unsettled = paymentHistory(env, transactions, SETTLE_LOOKBACK + 1, dataSince)
    .filter(p => p.missed)
    .sort((a, b) => a.dueDate - b.dueDate);   // oldest first

  return unsettled.length ? unsettled[0].dueDate : next;
}

// Total credited to the active billing period.
export function paidThisPeriod(env, transactions, dataSince = null) {
  if (!isBill(env.type)) return 0;
  const current = periodKey(env, transactions, dataSince);
  return transactions
    .filter(t => t.envelopeId === env.id)
    .filter(t => t.amount > 0)   // outflows only; ignore refunds/inflows
    .filter(t => keyOf(periodDueForTx(env, t)) === current)
    .reduce((s, t) => s + t.amount, 0);
}

// Paid = any payment landed this period, OR you manually marked it.
// (Manual override exists for checks, cash, or when Plaid is slow.)
//
// Manual confirmations are stored per-period in `manualPaidPeriods` (an array of
// due-date keys). We also honor the legacy single `manualPaidPeriod` field so
// envelopes created before the archive existed still read correctly.
export function isPaid(env, transactions, dataSince = null) {
  if (!isBill(env.type)) return false;
  const key = periodKey(env, transactions, dataSince);
  if ((env.manualPaidPeriods || []).includes(key)) return true;
  if (env.manualPaidPeriod === key) return true;   // legacy
  return paidThisPeriod(env, transactions, dataSince) > 0;
}

// A stable string identifying the ACTIVE period, so a manual "mark paid" is
// scoped to the bill you're actually looking at — not to whatever month the
// raw schedule has already rolled on to.
export function periodKey(env, transactions = [], dataSince = null) {
  const due = activeDueDate(env, transactions, dataSince);
  return due ? due.toISOString().split("T")[0] : "";
}

// Step a due date back exactly one period. Used to walk history backwards.
export function prevDueDate(env, due) {
  const d = new Date(due);
  if (env.frequency === "weekly")      d.setDate(d.getDate() - 7);
  else if (env.frequency === "annual") d.setFullYear(d.getFullYear() - 1);
  else {
    // monthly — clamp so e.g. the 31st becomes the last valid day of the month
    const targetMonth = d.getMonth() - 1;
    const y = d.getFullYear();
    const last = new Date(y, targetMonth + 1, 0).getDate();
    return startOfDay(new Date(y, targetMonth, Math.min(env.dueDay || d.getDate(), last)));
  }
  return startOfDay(d);
}

// ═════════════════════════════════════════════════════════════════════════════
// THE ARCHIVE — frozen, per-period payment history
//
// The anti-anxiety feature. For each past (and current) billing period we ask
// one question of the real transaction record: was this satisfied, and with
// what? Because it's derived from the actual cleared transaction, the answer is
// permanent — the transaction IS the proof. Once "July: paid $127.40" is true,
// it stays true, because that payment doesn't move.
//
// Returns most-recent-first: [{ key, dueDate, label, paid, amount, paidDate,
// manual, missed }]. `missed` = a past period with no payment and no manual
// confirmation — the one state that deserves attention.
// ═════════════════════════════════════════════════════════════════════════════
// How far back can this envelope fairly be judged? Two floors, whichever is
// later:
//   • `dataSince` — the app simply has no bank data before this.
//   • the envelope's own birthday — a bill you added last Tuesday was not
//     "missed" in August, and must not drag the active period into the past.
// Real payments before the floor still show as paid; the floor only governs
// what counts as MISSED.
export function dataFloor(env, dataSince = null) {
  const stamps = [];
  if (dataSince) {
    const d = startOfDay(new Date(dataSince + "T00:00:00"));
    if (!isNaN(d.getTime())) stamps.push(d.getTime());
  }
  const born = envelopeBorn(env);
  if (born) stamps.push(born.getTime());
  return stamps.length ? new Date(Math.max(...stamps)) : null;
}

// When did this envelope come into existence? Explicit `createdAt` first, then
// a debt's `startDate`, then the creation timestamp baked into the generated id
// (`env_1760000000000`) for envelopes that predate the field.
function envelopeBorn(env) {
  if (!env) return null;
  for (const v of [env.createdAt, env.startDate]) {
    if (!v) continue;
    const d = startOfDay(new Date(String(v).length <= 10 ? v + "T00:00:00" : v));
    if (!isNaN(d.getTime())) return d;
  }
  const m = /^env_(\d{10,})$/.exec(env.id || "");
  if (m) {
    const d = startOfDay(new Date(Number(m[1])));
    if (!isNaN(d.getTime())) return d;
  }
  return null;
}

export function paymentHistory(env, transactions, count = 6, dataSince = null, extraKeys = []) {
  if (!isBill(env.type)) return [];
  const today = startOfDay();
  const manualSet = new Set([
    ...(env.manualPaidPeriods || []),
    ...(env.manualPaidPeriod ? [env.manualPaidPeriod] : []),   // legacy
  ]);

  // Pre-bucket every payment by the due date it's credited to, so early and
  // slightly-late payments land on the right period.
  const byPeriod = new Map();
  transactions
    .filter(t => t.envelopeId === env.id && t.amount > 0)
    .forEach(t => {
      const k = keyOf(periodDueForTx(env, t));
      if (!k) return;
      if (!byPeriod.has(k)) byPeriod.set(k, []);
      byPeriod.get(k).push(t);
    });

  // Periods before this date are ones we can't fairly judge — either the app
  // has no transaction data for them, or the envelope didn't exist yet.
  // Reporting them as "missed" would be a false alarm.
  const floor = dataFloor(env, dataSince);

  const buildEntry = (due, key) => {
    const hits = byPeriod.get(key) || [];
    const amount = hits.reduce((s, t) => s + t.amount, 0);
    const paidDate = hits.length ? hits.map(t => t.date).sort().slice(-1)[0] : null;

    const manual = manualSet.has(key);
    const paid = amount > 0 || manual;
    const isPast = due < today;                    // due date has passed
    const noData = Boolean(floor && due < floor);  // predates our data

    return {
      key,
      dueDate: due,
      label: due.toLocaleDateString("en-US", { month: "long", year: "numeric" }),
      shortLabel: due.toLocaleDateString("en-US", { month: "short" }),
      paid,
      amount,
      paidDate,
      manual,
      noData,
      missed: isPast && !paid && !noData,
      upcoming: !isPast,
    };
  };

  const out = [];
  const seen = new Set();
  let due = nextDueDate(env);
  for (let i = 0; i < count && due; i++) {
    const key = keyOf(due);
    out.push(buildEntry(due, key));
    seen.add(key);
    due = prevDueDate(env, due);
  }

  // A period outside the normal lookback can still matter — e.g. an unresolved
  // per-period note. Don't let it silently vanish just because it's old.
  extraKeys.filter(k => k && !seen.has(k)).forEach(key => {
    const d = startOfDay(new Date(key + "T00:00:00"));
    if (isNaN(d.getTime())) return;
    out.push(buildEntry(d, key));
    seen.add(key);
  });

  return out.sort((a, b) => b.dueDate - a.dueDate);
}

// ── Every due date of a bill inside a date range (calendar + weekly views) ───
//
// A weekly bill shows up four or five times in a month, a monthly bill once, an
// annual bill only in its month. Each occurrence carries its own paid state,
// read the same way paymentHistory reads it: a cleared payment credited to that
// due date (periodDueForTx, so periodOverride is honored) or a manual mark.
//
//   status  "paid"     — payment cleared or marked paid
//           "overdue"  — due date passed, nothing paid, inside our data window
//           "due"      — not paid yet, due today or later
//           "nodata"   — past, unpaid, but before we have bank data to judge
export function billOccurrences(env, transactions, start, end, dataSince = null) {
  if (!isBill(env.type)) return [];
  const from = startOfDay(start), to = startOfDay(end);
  const today = startOfDay();
  const manualSet = new Set([
    ...(env.manualPaidPeriods || []),
    ...(env.manualPaidPeriod ? [env.manualPaidPeriod] : []),
  ]);
  const byPeriod = new Map();
  for (const t of transactions) {
    if (t.envelopeId !== env.id || !(t.amount > 0)) continue;
    const k = keyOf(periodDueForTx(env, t));
    if (!k) continue;
    if (!byPeriod.has(k)) byPeriod.set(k, []);
    byPeriod.get(k).push(t);
  }
  const floor = dataFloor(env, dataSince);

  const step = d => {
    if (env.frequency === "weekly") return addDays(d, 7);
    if (env.frequency === "annual") {
      const [m, day] = (env.annualDate || "01-01").split("-").map(Number);
      return clampDay(d.getFullYear() + 1, m - 1, day);
    }
    return clampDay(d.getFullYear(), d.getMonth() + 1, env.dueDay || 1);
  };

  const out = [];
  let due = nextDueDate(env, from);
  for (let i = 0; due && due <= to && i < 60; i++) {
    const key = keyOf(due);
    const hits = byPeriod.get(key) || [];
    const paidAmount = hits.reduce((s, t) => s + t.amount, 0);
    const paid = paidAmount > 0 || manualSet.has(key);
    const status = paid ? "paid"
      : due >= today ? "due"
      : floor && due < floor ? "nodata"
      : "overdue";
    out.push({
      env, due, key, status,
      amount: paidAmount > 0 ? paidAmount : occurrenceAmount(env, key),
      paidDate: hits.length ? hits.map(t => t.date).sort().slice(-1)[0] : null,
    });
    due = step(due);
  }
  return out;
}

// ── Week-by-week earning plan ────────────────────────────────────────────────
//
// "How much do I need to earn THIS week?" — not the steady average (that's
// monthlyExpenses), but the real number given what's due when and what's
// already set aside.
//
// Each unpaid bill occurrence is spread evenly over the weeks leading up to
// its due date. The first upcoming occurrence of a bill is spread from this
// week; each later one from the previous occurrence's due date (you start
// saving for next month's rent once this month's is due). Money already in
// the envelope (`funded`) covers the earliest occurrences first, so funding a
// bill lowers the weeks before it. Overdue bills land entirely on this week.
//
//   Rent $1,450 due in 2 weeks, $1,000 already funded → $225 + $225
//
// Spending budgets and goal pace are added at their steady weekly rate. The
// result is grossed up by the tax set-aside, like the Monthly goal. Weeks run
// Sunday–Saturday, matching incomeByWeek and the Bills views.
export function weekStartOf(d) {
  const s = startOfDay(d);
  s.setDate(s.getDate() - s.getDay());
  return s;
}

// What one occurrence of a bill should cost. Debts use the payment that beats
// a 0% deadline when there is one (same as the debt card and Monthly page).
function occurrenceAmount(env, key) {
  if (env.type === TYPES.DEBT) {
    const plan = promoPlan(env);
    if (plan) return Math.max(plan.monthly, env.minimumPayment || 0);
  }
  return targetAmount(env, key);
}

export function weeklyPlan(envelopes, transactions, { dataSince = null, from = new Date(), weeks = 8, taxRate = 0 } = {}) {
  const week0 = weekStartOf(from);
  const starts = Array.from({ length: weeks }, (_, i) => addDays(week0, i * 7));
  const lastEnd = addDays(starts[weeks - 1], 6);
  const idxOf = d => Math.floor(daysBetween(week0, weekStartOf(d)) / 7);

  const rows = starts.map(start => ({
    start, end: addDays(start, 6),
    dueThisWeek: [],   // { env, due, amount, remaining }
    billsDue: 0,       // this week's share of bills due this week
    setAside: 0,       // this week's share of bills due in later weeks
    spending: 0, goals: 0,
  }));

  for (const env of envelopes) {
    if (!isBill(env.type)) continue;
    // Occurrences from the oldest unsettled one through the first one past the
    // last shown week (its savings window may start inside the view).
    const back = addDays(week0, -120);
    const all = billOccurrences(env, transactions, back, addDays(lastEnd, 370), dataSince)
      .filter(o => o.status === "overdue" || o.due >= week0);
    const occ = [];
    for (const o of all) { occ.push(o); if (o.due > lastEnd) break; }

    let funded = Math.max(0, env.funded || 0);
    let prevDue = null;
    for (const o of occ) {
      const full = o.status === "paid" ? 0 : occurrenceAmount(env, o.key);
      const cover = Math.min(funded, full);
      funded -= cover;
      const remaining = Math.max(0, full - cover);

      const dueIdx = Math.max(0, idxOf(o.due));
      const fromIdx = Math.max(0, prevDue ? idxOf(prevDue) : 0);
      prevDue = o.due;
      if (o.status === "paid" || o.status === "nodata") continue;

      if (dueIdx < weeks) rows[dueIdx].dueThisWeek.push({ env, due: o.due, amount: full, remaining, status: o.status });
      if (remaining <= 0) continue;
      const span = Math.max(1, dueIdx - Math.min(fromIdx, dueIdx) + 1);
      const slice = remaining / span;
      for (let i = Math.min(fromIdx, dueIdx); i <= dueIdx && i < weeks; i++) {
        if (i === dueIdx) rows[i].billsDue += slice;
        else rows[i].setAside += slice;
      }
    }
  }

  const perWeek = m => (m * 12) / 52;
  const spendingWk = perWeek(envelopes.filter(e => e.type === TYPES.SPENDING).reduce((s, e) => s + (e.monthlyBudget || 0), 0));
  const goalsWk = perWeek(envelopes.filter(e => e.type === TYPES.GOAL)
    .reduce((s, e) => s + (e.frequency === "weekly" ? suggestedPayment(e) * 52 / 12 : e.frequency === "annual" ? suggestedPayment(e) / 12 : suggestedPayment(e)), 0));

  const gross = taxRate > 0 && taxRate < 100 ? 1 / (1 - taxRate / 100) : 1;
  return rows.map(r => {
    const need = r.billsDue + r.setAside + spendingWk + goalsWk;
    return { ...r, spending: spendingWk, goals: goalsWk, need, taxes: need * gross - need, earn: need * gross };
  });
}

// All bills' occurrences in a range, sorted by date.
export function billCalendar(bills, transactions, start, end, dataSince = null) {
  return bills
    .flatMap(env => billOccurrences(env, transactions, start, end, dataSince))
    .sort((a, b) => a.due - b.due || (a.env.name || "").localeCompare(b.env.name || ""));
}

// ── Spending envelopes: how much of this month's budget is gone? ─────────────
// What a spending envelope has actually cost you this month.
//
// This nets refunds. A credit only lands here if you assigned it to this
// envelope — and assigning it is you saying "this money came back from
// something I spent here." An unassigned credit (a paycheck, an Uber payout)
// never reaches this function, so income can't quietly deflate your spending.
//
// Bills deliberately don't net: "did a payment post this period" is a yes/no
// question, and a refund shouldn't un-pay a bill.
export function spentThisMonth(env, transactions) {
  const now = new Date();
  const m = now.getMonth(), y = now.getFullYear();
  return transactions
    .filter(t => t.envelopeId === env.id)
    .filter(t => {
      const d = new Date(t.date + "T00:00:00");
      return d.getMonth() === m && d.getFullYear() === y;
    })
    .reduce((s, t) => s + t.amount, 0);   // outflows +, refunds −
}

// ═════════════════════════════════════════════════════════════════════════════
// THE LOCK
// ═════════════════════════════════════════════════════════════════════════════
//
// An autopay ACH is initiated several business days before the due date. Once
// it's in flight, the money is leaving whether your budget agrees or not. So we
// stop pretending it's yours.
//
// Three zones of money:
//   SAFE      — in checking, unallocated. Spend freely.
//   FUNDED    — reserved in an envelope. You can pull it back out.
//   LOCKED    — autopay in flight. You cannot.
//
// The lock isn't really the feature. The *countdown* is — knowing four days
// out that a wall is coming is what lets you do something about it. By the time
// the lock lands, the money is either there or it isn't.

export function lockDate(env, transactions = [], dataSince = null) {
  if (!env.autopay || !isBill(env.type)) return null;
  const due = activeDueDate(env, transactions, dataSince);
  if (!due) return null;
  return subtractBusinessDays(due, env.autopayLeadDays ?? 5);
}

export function isLocked(env, transactions, dataSince = null) {
  if (!env.autopay) return false;
  if (isPaid(env, transactions, dataSince)) return false;   // cleared, nothing in flight

  // The active period can now sit in the past (an unsettled October stays
  // October). An ACH that should have drafted a week ago and never posted is
  // not "in flight" — it plainly didn't happen. Keeping the money hostage for a
  // draft that isn't coming just blocks you from unfunding or paying by hand,
  // so once the due date is past grace we let go. The overdue alert takes over.
  const due = activeDueDate(env, transactions, dataSince);
  if (due && daysBetween(due, startOfDay()) > GRACE_DAYS) return false;

  const lock = lockDate(env, transactions, dataSince);
  if (!lock) return false;
  return startOfDay() >= lock;
}

export function daysUntilLock(env, transactions = [], dataSince = null) {
  const lock = lockDate(env, transactions, dataSince);
  return lock ? daysBetween(new Date(), lock) : null;
}

// ── What does this envelope want this period? ────────────────────────────────
// ═════════════════════════════════════════════════════════════════════════════
// LEARNING WHAT A BILL ACTUALLY COSTS
//
// Electric, water, rent-with-fees — these move every month, so the amount you
// typed when you created the envelope goes stale immediately. But we have the
// real payment history, so we can just... look.
//
// The suggestion deliberately errs HIGH. Over-reserving costs nothing — the
// money isn't spent, just briefly parked, and it returns to Safe to Spend the
// moment the real charge clears. Under-reserving is what actually hurts: it
// quietly overstates what's safe to spend, and on an autopay bill it means the
// lock sets aside too little.
// ═════════════════════════════════════════════════════════════════════════════
export function billAmountStats(env, transactions, lookback = 6) {
  if (!isBill(env.type)) return null;

  // One total per billing period — a bill split across two payments in the same
  // period should count as its combined amount, not two smaller ones.
  const periods = paymentHistory(env, transactions, lookback)
    .filter(p => p.amount > 0)
    .map(p => p.amount);

  if (periods.length < 2) {
    return { count: periods.length, enough: false };
  }

  const avg = periods.reduce((s, n) => s + n, 0) / periods.length;
  const min = Math.min(...periods);
  const max = Math.max(...periods);
  const latest = periods[0];             // history is most-recent-first
  const spread = avg > 0 ? (max - min) / avg : 0;

  // A bill that changed once and then held steady (a price increase) is NOT
  // variable — it's stable at a new price. Only call it variable if the recent
  // charges actually disagree with each other.
  const settled = periods.length >= 2 && Math.abs(periods[0] - periods[1]) < 0.01;
  const variable = !settled && spread > 0.08;

  // Stable → follow the latest actual charge exactly.
  // Variable → cover the worst recent month with a little headroom.
  let suggested;
  if (variable) {
    const raw = Math.max(max * 1.05, avg * 1.15);
    // Round up to the nearest $5, but only on bills big enough for that to make
    // sense — rounding a $18 bill to $20 is noise, not prudence.
    suggested = raw >= 50 ? Math.ceil(raw / 5) * 5 : Math.ceil(raw);
  } else {
    suggested = Math.ceil(latest * 100) / 100;
  }

  return {
    count: periods.length,
    enough: true,
    avg: Math.round(avg * 100) / 100,
    min, max, latest, variable, suggested,
  };
}

// Is the stored amount meaningfully out of step with reality?
// Returns null when there's nothing worth saying.
export function amountDrift(env, transactions) {
  const stats = billAmountStats(env, transactions);
  if (!stats || !stats.enough) return null;
  const current = env.type === TYPES.RECURRING ? (env.billAmount || 0) : 0;
  if (!current) return null;
  const diff = stats.suggested - current;
  // Ignore trivial differences — no one needs a nag over 40 cents.
  if (Math.abs(diff) < Math.max(1, current * 0.05)) return null;
  return { ...stats, current, diff, under: diff > 0 };
}

// ═════════════════════════════════════════════════════════════════════════════
// SPENDING REPORTS — plan vs actual, per month.
//
// The funded balance (env.funded) is the real, carried-over money — that's the
// headline on the card and it's handled by the funding mechanics, not here.
// THIS is the other half: the backward-looking report. For each calendar month,
// what did you plan to spend, and what did you actually spend (real debits)?
//
// Spending resets each month; the funded balance does not. These two are fully
// decoupled — this function never looks at env.funded, only at transactions.
// ═════════════════════════════════════════════════════════════════════════════

// Net spent in a specific calendar month (outflows minus refunds).
export function spentInMonth(env, transactions, year, monthIndex) {
  return transactions
    .filter(t => t.envelopeId === env.id)
    .filter(t => {
      const d = new Date(t.date + "T00:00:00");
      return d.getFullYear() === year && d.getMonth() === monthIndex;
    })
    .reduce((s, t) => s + t.amount, 0);   // outflow +, refund −
}

// Per-month plan-vs-actual history, most recent first. `plan` is the current
// monthlyBudget applied across months — we don't store historical plan values,
// so this reflects your budget as it stands now. Good enough for spotting
// patterns, which is the point.
export function spendingHistory(env, transactions, count = 6) {
  if (env.type !== TYPES.SPENDING) return [];
  const plan = env.monthlyBudget || 0;
  const now = new Date();
  const out = [];
  for (let i = 0; i < count; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const spent = spentInMonth(env, transactions, d.getFullYear(), d.getMonth());
    out.push({
      key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`,
      label: d.toLocaleDateString("en-US", { month: "long", year: "numeric" }),
      shortLabel: d.toLocaleDateString("en-US", { month: "short" }),
      plan,
      spent,
      remaining: plan - spent,
      over: spent > plan && plan > 0,
      pct: plan > 0 ? Math.min(100, (spent / plan) * 100) : 0,
      isCurrent: i === 0,
    });
  }
  return out;
}

// ── A budget suggested by what you've actually spent ─────────────────────────
//
//   Groceries: Sep $410, Oct $365, Nov $452 → average $409 → suggest $410
//
// Only FULL months count: never the current month (not over yet), and never a
// month that started before there was data for this envelope — before your
// import date, or before the envelope's earliest sign of life (its creation
// date or its first transaction, whichever is earlier, since old purchases can
// be sorted into a new envelope). A month with no purchases inside that window
// is a real $0 month and counts.
//
// It's the average, not the median, on purpose: a spending envelope's funding
// carries over, so a budget equal to the average covers the odd big month
// with the slack from the quiet ones. Rounded up to $5 (or $10 over $100).
// Returns null with fewer than 2 full months — one month is an anecdote.
export function suggestedBudget(env, transactions, dataSince = null, from = new Date(), maxMonths = 6) {
  if (env.type !== TYPES.SPENDING) return null;
  const mine = transactions.filter(t => t.envelopeId === env.id && t.date);
  const firstTx = mine.reduce((m, t) => (!m || t.date < m ? t.date : m), null);
  const born = envelopeBorn(env);
  let start = firstTx ? startOfDay(new Date(firstTx + "T00:00:00")) : born;
  if (born && start && born < start) start = born;
  if (dataSince) {
    const ds = startOfDay(new Date(dataSince + "T00:00:00"));
    if (!isNaN(ds.getTime()) && (!start || ds > start)) start = ds;
  }
  if (!start) return null;

  const months = [];
  for (let i = 1; i <= maxMonths; i++) {
    const d = new Date(from.getFullYear(), from.getMonth() - i, 1);
    if (d < start) break;            // month began before there was data
    months.push({
      key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`,
      shortLabel: d.toLocaleDateString("en-US", { month: "short" }),
      spent: Math.max(0, spentInMonth(env, transactions, d.getFullYear(), d.getMonth())),
    });
  }
  if (months.length < 2) return null;

  const spents = months.map(m => m.spent);
  const average = spents.reduce((s, v) => s + v, 0) / months.length;
  const step = average > 100 ? 10 : 5;
  return {
    amount: Math.ceil(average / step) * step,
    average,
    low: Math.min(...spents),
    high: Math.max(...spents),
    months,                           // most recent first
  };
}

// How much more you'd fund to fully cover this month's plan — the "funding gap."
// This is the forward-looking guide: fund toward it to get (and stay) ahead.
export function fundingGap(env) {
  if (env.type !== TYPES.SPENDING) return 0;
  return Math.max(0, (env.monthlyBudget || 0) - (env.funded || 0));
}

// `periodKey` is optional — most callers don't know or care which period
// they're asking about and just want "the normal amount," which is exactly
// what omitting it gives you (falls straight through to `billAmount`).
//
// Pass it when you DO know the period (you have `env` + a due-date key in
// hand) and the bill is one where the amount legitimately changes month to
// month — rent, electric, anything without autopay set up specifically
// because the number isn't fixed. `env.periodAmounts[key]` is a value typed
// in for that one period only; it never touches the envelope's own
// `billAmount`, so correcting October doesn't quietly become the new
// permanent estimate for every month after.
//
// This is deliberately a different mechanism from `autoAmount`/
// `billAmountStats` — that one re-learns `billAmount` itself from CLEARED
// payments, after the fact. A period override is for BEFORE the money moves:
// you got the bill, you know the number, you want Safe to Spend and the
// funding target to reflect it right now.
export function targetAmount(env, periodKey = null) {
  switch (env.type) {
    case TYPES.SPENDING:  return env.monthlyBudget || 0;
    case TYPES.RECURRING: {
      const override = periodKey && env.periodAmounts ? env.periodAmounts[periodKey] : null;
      return override != null ? override : (env.billAmount || 0);
    }
    case TYPES.DEBT:      return suggestedPayment(env);
    case TYPES.GOAL:      return suggestedPayment(env);
    default: return 0;
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// PAYOFF MATH — debts and goals
// ═════════════════════════════════════════════════════════════════════════════

// How many payment periods remain before the target date?
export function periodsRemaining(env, from = new Date()) {
  if (!env.targetDate) return null;
  const target = startOfDay(new Date(env.targetDate + "T00:00:00"));
  const today = startOfDay(from);
  if (target <= today) return 0;

  const days = daysBetween(today, target);
  if (env.frequency === "weekly") return Math.max(1, Math.ceil(days / 7));
  if (env.frequency === "annual") return Math.max(1, Math.ceil(days / 365));

  // monthly — count actual due dates between now and target
  let count = 0;
  let d = nextDueDate(env, today);
  while (d && d <= target && count < 600) {
    count += 1;
    d = clampDay(d.getFullYear(), d.getMonth() + 1, env.dueDay || 1);
  }
  return Math.max(count, 1);
}

// The number the app suggests but never enforces.
//
//   $6,000 owed, payoff Jan 19, monthly, 6 periods left → $1,000/mo
//
// Crucially this recalculates off the CURRENT balance. Pay $600 instead of
// $1,000 and next month's suggestion rises on its own — the app doesn't nag,
// it just tells you the truth about what it now takes.
export function suggestedPayment(env) {
  if (!hasTarget(env.type)) return 0;
  const remaining = env.type === TYPES.DEBT
    ? (env.currentBalance || 0)
    : Math.max(0, (env.targetAmount || 0) - (env.currentBalance || 0));
  const periods = periodsRemaining(env);
  if (!periods || remaining <= 0) return 0;
  return Math.ceil(remaining / periods);
}

// Progress toward payoff / savings goal, measured against the ORIGINAL balance
// so the bar reflects real ground covered.
export function progress(env) {
  if (!hasTarget(env.type)) return 0;
  if (env.type === TYPES.DEBT) {
    const orig = env.originalBalance || env.targetAmount || 0;
    if (!orig) return 0;
    const paidOff = orig - (env.currentBalance || 0);
    return Math.max(0, Math.min(100, (paidOff / orig) * 100));
  }
  const target = env.targetAmount || 0;
  if (!target) return 0;
  return Math.max(0, Math.min(100, ((env.currentBalance || 0) / target) * 100));
}

// Are you on schedule?
//
// Compares where your balance IS to where a straight-line plan says it SHOULD be.
// Negative = behind. This is the number that a silent recalculation would hide
// from you, and with a 0% promo deadline, hiding it is how you end up paying
// 24% APR on $4,000.
export function scheduleVariance(env) {
  if (env.type !== TYPES.DEBT || !env.targetDate || !env.startDate) return null;

  const start = startOfDay(new Date(env.startDate + "T00:00:00"));
  const target = startOfDay(new Date(env.targetDate + "T00:00:00"));
  const today = startOfDay();

  const totalDays = daysBetween(start, target);
  if (totalDays <= 0) return null;
  const elapsed = Math.max(0, Math.min(totalDays, daysBetween(start, today)));

  const orig = env.originalBalance || 0;
  const shouldOwe = orig * (1 - elapsed / totalDays);
  const actuallyOwe = env.currentBalance || 0;

  // positive = ahead of schedule, negative = behind
  return Math.round(shouldOwe - actuallyOwe);
}

// ── The 0% promo warning — the feature that's actually worth money ───────────
//
// If you're carrying a balance on a 0% intro APR card, the promo end date is a
// cliff. Miss it and the remaining balance starts accruing at the real rate.
// Nobody's budget app tells you you're about to walk off it. This one does.
export function promoRisk(env) {
  if (env.type !== TYPES.DEBT || !env.promoEndDate || !env.currentBalance) return null;

  const promoEnd = startOfDay(new Date(env.promoEndDate + "T00:00:00"));
  const today = startOfDay();
  if (promoEnd <= today) {
    return { status: "expired", message: "0% period has ended" };
  }

  const target = env.targetDate ? startOfDay(new Date(env.targetDate + "T00:00:00")) : null;

  // Is the plan itself already set to finish after the promo dies?
  if (target && target > promoEnd) {
    const over = daysBetween(promoEnd, target);
    return {
      status: "plan_too_slow",
      daysOver: over,
      message: `Your payoff date is ${over} days after 0% ends`,
      exposedAmount: null,
    };
  }

  // The plan is fine. But is your actual pace fine?
  const variance = scheduleVariance(env);
  if (variance !== null && variance < 0) {
    const perPeriod = suggestedPayment(env);
    const periodsToPromo = periodsRemaining({ ...env, targetDate: env.promoEndDate });
    const projected = Math.max(0, (env.currentBalance || 0) - perPeriod * (periodsToPromo || 0));
    if (projected > 0) {
      return {
        status: "pace_too_slow",
        exposedAmount: Math.round(projected),
        message: `At this pace, ~$${Math.round(projected).toLocaleString()} will still be owed when 0% ends`,
      };
    }
  }

  const daysLeft = daysBetween(today, promoEnd);
  return { status: "ok", daysLeft, message: `${daysLeft} days of 0% left` };
}

// ── What it takes to beat the 0% deadline ───────────────────────────────────
//
//   $3,500 owed, 0% ends Jun 15, due on the 1st → 6 payments left
//   (Jan 1 … Jun 1) → $584/mo
//
// Always counted in MONTHLY payments on the card's due day, whatever the
// envelope's frequency, because that's how card statements work. Like
// suggestedPayment this re-derives from the CURRENT balance, so overpaying one
// month lowers every month after it. It answers a different question from
// suggestedPayment, though: that one aims at your own payoff date, this one aims
// at the promo cliff. Returns null when there's no live promo or nothing owed.
export function promoPlan(env, from = new Date()) {
  if (env.type !== TYPES.DEBT || !env.promoEndDate) return null;
  const balance = env.currentBalance || 0;
  if (balance <= 0) return null;
  const promoEnd = startOfDay(new Date(env.promoEndDate + "T00:00:00"));
  const today = startOfDay(from);
  if (promoEnd <= today) return null;

  const months = periodsRemaining({ ...env, frequency: "monthly", targetDate: env.promoEndDate }, from);
  return {
    months,
    monthly: Math.ceil(balance / months),
    promoEnd,
    daysLeft: daysBetween(today, promoEnd),
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// MONTHLY NEED — what the whole plan costs, and what each paycheck must bring in
// ═════════════════════════════════════════════════════════════════════════════
//
// Every envelope turned into "dollars per month", then into "dollars per
// paycheck". It's a plan figure, not history: it reads amounts you've set, not
// what you spent.
//
//   spending   monthlyBudget
//   recurring  billAmount scaled to a month (weekly × 52 ÷ 12, annual ÷ 12),
//              minus the other person's share if the bill is shared
//   debt       what the card shows: the payment that beats the 0% deadline if
//              there is one, else the suggested payment — never below the
//              minimum payment
//   goal       the suggested payment to stay on pace
//
// Pass active envelopes only — archived ones aren't part of the plan.

const WEEKS_PER_MONTH = 52 / 12;
const perMonth = (amount, frequency) =>
  frequency === "weekly" ? amount * WEEKS_PER_MONTH
  : frequency === "annual" ? amount / 12
  : amount;

export function monthlyCost(env, from = new Date()) {
  const freq = env.frequency || "monthly";
  switch (env.type) {
    case TYPES.SPENDING:
      return { monthly: env.monthlyBudget || 0, note: null };
    case TYPES.RECURRING: {
      const bill = env.billAmount || 0;
      const theirs = isShared(env) ? shareOf(env, null) : 0;
      const mine = Math.max(0, bill - theirs);
      const parts = [];
      if (freq === "weekly") parts.push(`${money(mine)}/wk`);
      if (freq === "annual") parts.push(`${money(mine)}/yr`);
      if (theirs > 0) parts.push(`your part of ${money(bill)}`);
      return { monthly: perMonth(mine, freq), note: parts.join(" · ") || null };
    }
    case TYPES.DEBT: {
      if ((env.currentBalance || 0) <= 0) return { monthly: 0, note: "paid off" };
      const plan = promoPlan(env, from);
      const base = plan ? plan.monthly : perMonth(suggestedPayment(env), freq);
      const min = perMonth(env.minimumPayment || 0, freq);
      const monthly = Math.max(base, min);
      const note = plan ? "beats the 0% deadline"
        : monthly === min && min > base ? "minimum payment"
        : env.targetDate ? "to pay off on time" : null;
      return { monthly, note };
    }
    case TYPES.GOAL: {
      const monthly = perMonth(suggestedPayment(env), freq);
      return { monthly, note: monthly > 0 ? "to stay on pace" : "reached or no date" };
    }
    default:
      return { monthly: 0, note: null };
  }
}

export function monthlyExpenses(envelopes, from = new Date()) {
  const items = envelopes.map(env => ({ env, ...monthlyCost(env, from) }));
  const byType = {};
  for (const t of Object.values(TYPES)) byType[t] = 0;
  let total = 0;
  for (const it of items) {
    byType[it.env.type] = (byType[it.env.type] || 0) + it.monthly;
    total += it.monthly;
  }
  return { items, byType, total };
}

// How often you get paid, and how a monthly figure divides across paychecks.
// Only weekly is offered in the UI for now; the rest are ready for a setting.
export const PAY_FREQUENCIES = {
  weekly:      { label: "week",      perYear: 52 },
  biweekly:    { label: "2 weeks",   perYear: 26 },
  semimonthly: { label: "paycheck",  perYear: 24 },
  monthly:     { label: "month",     perYear: 12 },
};
export function perPaycheck(monthly, payFrequency = "weekly") {
  const f = PAY_FREQUENCIES[payFrequency] || PAY_FREQUENCIES.weekly;
  return (monthly * 12) / f.perYear;
}

// ═════════════════════════════════════════════════════════════════════════════
// SAFE TO SPEND
// ═════════════════════════════════════════════════════════════════════════════
//
//   Safe to Spend = real checking balance − everything currently reserved
//
// The bank balance is never fiction. That's the whole reason we anchor to it
// rather than to a monthly income figure, which for rideshare income would be
// out of date within a week.
//
// `funded` is money still sitting in checking but already spoken for. Once a
// payment clears, the money has physically left the account (so the balance
// drops on its own) and we release the funding — which is how paying $600 out
// of a $1,000-funded envelope hands you back $400.

export function totalFunded(envelopes) {
  return envelopes.reduce((s, e) => s + (e.funded || 0), 0);
}

export function safeToSpend(envelopes, checkingBalance) {
  return (checkingBalance || 0) - totalFunded(envelopes);
}

// How short is this envelope of what it needs?
export function shortfall(env, transactions, dataSince = null) {
  if (!isBill(env.type)) return 0;
  if (isPaid(env, transactions, dataSince)) return 0;
  const key = periodKey(env, transactions, dataSince);
  return Math.max(0, targetAmount(env, key) - (env.funded || 0));
}

// ── The forecast: what's about to lock, and can you cover it? ────────────────
//
// This is the screen that does the real work. The lock is just a guardrail —
// this is what gives you time to act.
export function upcomingLocks(envelopes, transactions, withinDays = 7, dataSince = null) {
  return envelopes
    .filter(e => e.autopay && isBill(e.type))
    .filter(e => !isPaid(e, transactions, dataSince))
    .filter(e => !isLocked(e, transactions, dataSince))
    .map(e => ({
      env: e,
      lockIn: daysUntilLock(e, transactions, dataSince),
      needs: targetAmount(e, periodKey(e, transactions, dataSince)),
      has: e.funded || 0,
      short: shortfall(e, transactions, dataSince),
    }))
    .filter(x => x.lockIn !== null && x.lockIn <= withinDays)
    .sort((a, b) => a.lockIn - b.lockIn);
}

// ── Alerts ───────────────────────────────────────────────────────────────────
// ═════════════════════════════════════════════════════════════════════════════
// OVERDUE — a due date came and went with nothing posted.
//
// `activeDueDate` already keeps the envelope parked on the unsettled period
// rather than rolling on to next month, so the bill doesn't vanish. This is the
// other half: saying so out loud. A bill quietly sitting unpaid is the single
// worst failure for a bill tracker — silence where there should be a siren.
//
// Grace matters here. A payment made on the due date often posts a day or two
// later, so we don't cry wolf immediately: within the grace window it's "hasn't
// posted yet," beyond it it's genuinely overdue.
// ═════════════════════════════════════════════════════════════════════════════
export function overdueInfo(env, transactions, dataSince = null) {
  if (!isBill(env.type)) return null;

  // Look back a few periods for any that came due and were never satisfied.
  const missed = paymentHistory(env, transactions, 4, dataSince)
    .filter(p => p.missed)
    .sort((a, b) => b.dueDate - a.dueDate);   // most recent first

  if (!missed.length) return null;

  const latest = missed[0];
  const daysPast = daysBetween(latest.dueDate, new Date());

  return {
    period: latest,
    daysPast,
    count: missed.length,
    // Inside the grace window a payment may simply not have posted yet.
    pending: daysPast <= GRACE_DAYS,
  };
}

export function buildAlerts(envelopes, transactions, checkingBalance, dataSince = null) {
  const alerts = [];
  const sts = safeToSpend(envelopes, checkingBalance);

  for (const env of envelopes) {
    if (!isBill(env.type)) continue;
    const paid = isPaid(env, transactions, dataSince);
    const locked = isLocked(env, transactions, dataSince);
    const short = shortfall(env, transactions, dataSince);
    const due = activeDueDate(env, transactions, dataSince);
    const daysToDue = due ? daysBetween(new Date(), due) : null;
    const activeKey = periodKey(env, transactions, dataSince);

    // 🚨 A due date passed with nothing posted. This outranks everything else —
    // it's the one thing you'd never find out about on your own, because the
    // app would otherwise just quietly start counting toward next month.
    const overdue = overdueInfo(env, transactions, dataSince);
    if (overdue) {
      const p = overdue.period;
      alerts.push({
        level: overdue.pending ? "warn" : "critical",
        env,
        title: overdue.pending
          ? `${env.name} — payment hasn't posted`
          : `${env.name} — ${p.label} payment never posted`,
        body: overdue.pending
          ? `Due ${p.dueDate.toLocaleDateString("en-US",{month:"short",day:"numeric"})}. Give it a day or two, then check with the biller.`
          : `${money(targetAmount(env, p.key))} was due ${p.dueDate.toLocaleDateString("en-US",{month:"short",day:"numeric"})} — ${overdue.daysPast} days ago. Nothing has cleared.${overdue.count > 1 ? ` (${overdue.count} periods missed.)` : ""}`,
      });
      continue;
    }

    // 🚨 The loudest one: it's locked and underfunded. The bank is pulling the
    // full amount regardless. This is an overdraft warning, not a budget note.
    if (locked && short > 0) {
      alerts.push({
        level: "critical",
        env,
        title: `${env.name} autopay is locked and short`,
        body: `Needs ${money(targetAmount(env, activeKey))}, only ${money(env.funded || 0)} set aside. Your bank will still pull the full amount.`,
      });
      continue;
    }

    // ⚠️ Locking soon and short — you still have time to fix it.
    const lockIn = daysUntilLock(env, transactions, dataSince);
    if (env.autopay && !paid && lockIn !== null && lockIn >= 0 && lockIn <= 4 && short > 0) {
      alerts.push({
        level: "warn",
        env,
        title: `${env.name} locks in ${lockIn === 0 ? "today" : `${lockIn} day${lockIn === 1 ? "" : "s"}`}`,
        body: `${money(short)} short. ${sts >= short ? `You have ${money(sts)} safe to spend.` : `You only have ${money(sts)} safe to spend.`}`,
      });
      continue;
    }

    // Due soon, not autopay, not paid — just a reminder.
    if (!env.autopay && !paid && daysToDue !== null && daysToDue <= 5) {
      alerts.push({
        level: daysToDue <= 1 ? "warn" : "info",
        env,
        title: `${env.name} due ${daysToDue === 0 ? "today" : daysToDue === 1 ? "tomorrow" : `in ${daysToDue} days`}`,
        body: env.paymentUrl ? "Tap to pay" : `${money(targetAmount(env, activeKey))} due`,
      });
    }
  }

  // Promo cliffs
  for (const env of envelopes) {
    const risk = promoRisk(env);
    if (risk && (risk.status === "pace_too_slow" || risk.status === "plan_too_slow" || risk.status === "expired")) {
      alerts.push({
        level: risk.status === "expired" ? "critical" : "warn",
        env,
        title: `${env.name} — 0% risk`,
        body: risk.message,
      });
    }
  }

  const order = { critical: 0, warn: 1, info: 2 };
  return alerts.sort((a, b) => order[a.level] - order[b.level]);
}

// ── Transaction matching ─────────────────────────────────────────────────────
//
// The whole "paid" mechanism is worthless if we can't tell that
// "AMEX EPAYMENT ACH PMT" is your Amex bill. So envelopes carry match patterns
// — and they LEARN. When you manually assign a transaction, we offer to
// remember the merchant. You train each bill once, then it's silent forever.

// ═════════════════════════════════════════════════════════════════════════════
// INCOME
//
// Income here is simply: a credit that isn't attached to an envelope. If you
// assigned it, you called it a refund. If you didn't, it's money that came in.
// That one distinction does all the work — no classifier, no guessing.
//
// This matters more for variable income than for salary. "What did I earn in
// July" is a question a salaried person never has to ask and a rideshare driver
// asks constantly, so the numbers here lean toward answering it honestly: what
// actually landed, what it's averaging, and how uneven it's been.
// ═════════════════════════════════════════════════════════════════════════════

// ── Split deposits ────────────────────────────────────────────────────────────
// Money that comes IN but isn't income: a roommate's share of the rent and the
// electric, sent as one Apple Cash transfer. The deposit stays a single
// transaction (envelopeId null — it's not a refund to one envelope) and carries
// `allocations`: [{ envelopeId, amount, funds, periodKey }].
//
//   funds: true  — the bill's period was unpaid when you split it, so that share
//                  was added to the envelope's `funded`. Safe to Spend doesn't
//                  move: the money arrived already spoken for.
//   funds: false — the bill was already paid (you fronted it), so the share is
//                  just recorded against it and lands in Safe to Spend.
//
// `funds` is decided once, when you split, and stored — so undoing a split
// reverses exactly what it did, even if the bill's paid state changed since.
// Anything not allocated is still income.
export const allocationsOf = t => t.allocations || [];
export const allocatedTotal = t => allocationsOf(t).reduce((s, a) => s + (a.amount || 0), 0);

// Every split share that landed on this envelope, as display rows.
export function splitsForEnvelope(env, transactions) {
  const out = [];
  for (const t of transactions) {
    for (const a of allocationsOf(t)) {
      if (a.envelopeId === env.id) out.push({ tx: t, ...a });
    }
  }
  return out.sort((a, b) => (a.tx.date < b.tx.date ? 1 : -1));
}

// ── Owed to you ───────────────────────────────────────────────────────────────
// You covered someone's share of a bill ("Sydney owes $650 for December rent").
// That IOU lives on the bill's per-period note: `owedBy`, `owedAmount`,
// `owedSince`. What's still outstanding is DERIVED: the IOU minus the split
// shares marked as paying it back (`iou: true` on the allocation — the split
// sheet sets that by default while an IOU is open) on the same envelope and
// period. Only marked shares count: a roommate's regular share of the same
// bill, split before you fronted the rest, must not cancel the IOU. So when
// Sydney's payback arrives and you split it onto December rent, the IOU
// shrinks — or vanishes — without anyone having to remember to tick it off. A manual
// "Clear" on the note still works, for an IOU you forgave or settled in cash.
export function repaidForPeriod(env, key, transactions) {
  let sum = 0;
  for (const t of transactions) {
    for (const a of allocationsOf(t)) {
      if (a.iou && a.envelopeId === env.id && a.periodKey === key) sum += a.amount || 0;
    }
  }
  return Math.round(sum * 100) / 100;
}

// One IOU's live status, or null if this note isn't an IOU.
export function owedStatus(env, key, transactions) {
  const n = env.periodNotes?.[key];
  if (!n || !(n.owedAmount > 0)) return null;
  const repaid = repaidForPeriod(env, key, transactions);
  const remaining = Math.max(0, Math.round((n.owedAmount - repaid) * 100) / 100);
  return {
    env, key, who: n.owedBy || "", owed: n.owedAmount, repaid, remaining,
    since: n.owedSince || key,
    settled: remaining <= 0.005,
    cleared: Boolean(n.cleared),
    open: remaining > 0.005 && !n.cleared,
  };
}

// ── Shared bills ──────────────────────────────────────────────────────────────
// A recurring bill split with someone on a standing basis ("rent: Sydney pays
// 50%"). `env.shared = { who, mode: "percent" | "amount", value, since }`.
// Nothing about her share is stored per month — it's all derived:
//
//   her share  = value% of that period's bill (or a fixed amount)
//   she's paid = every split share on this envelope + period (no IOU flag
//                needed: on a shared bill, money she sends IS her share)
//   she owes   = share − paid
//
// `since` is the first period the arrangement applies to, so turning it on
// doesn't invent debts for months that were settled some other way.
// `env.shareWaived` lists periods you've let go (paid in cash, forgiven).
const round2 = n => Math.round(n * 100) / 100;

export const isShared = env =>
  env.type === TYPES.RECURRING && Boolean(env.shared?.who) && env.shared.value > 0;

export function shareOf(env, key) {
  if (!isShared(env)) return 0;
  const bill = targetAmount(env, key);
  if (env.shared.mode === "amount") return round2(bill > 0 ? Math.min(env.shared.value, bill) : env.shared.value);
  return round2(bill * env.shared.value / 100);
}

export function sharePaid(env, key, transactions) {
  let sum = 0;
  for (const t of transactions) {
    for (const a of allocationsOf(t)) {
      if (a.envelopeId === env.id && a.periodKey === key) sum += a.amount || 0;
    }
  }
  return round2(sum);
}

// Does the shared arrangement cover this period? (Manual IOUs on these
// periods are ignored — the share already accounts for that money.)
export const shareCovers = (env, key) =>
  isShared(env) && (!env.shared.since || key >= env.shared.since);

// Every period of a shared bill where the other person still has money left
// to send, oldest first. `pending` = the bill isn't due or paid yet, so it's
// not late, just not in yet. Once the bill is paid or its due date passes,
// whatever's left is money owed to you.
export function shareStatuses(env, transactions, dataSince = null) {
  if (!isShared(env)) return [];
  const active = periodKey(env, transactions, dataSince);
  const today = startOfDay();
  return paymentHistory(env, transactions, 12, dataSince, active ? [active] : [])
    // Periods already due, plus the active one (which may be coming up) —
    // never a future month that hasn't started to matter yet.
    .filter(p => !p.noData && shareCovers(env, p.key) && (p.dueDate <= today || p.key === active))
    .map(p => {
      const owed = shareOf(env, p.key);
      const repaid = sharePaid(env, p.key, transactions);
      const remaining = Math.max(0, round2(owed - repaid));
      const waived = (env.shareWaived || []).includes(p.key);
      return {
        env, key: p.key, who: env.shared.who, owed, repaid, remaining, since: p.key,
        kind: "share", billPaid: p.paid, waived,
        pending: !p.paid && p.dueDate >= today,
        settled: remaining <= 0.005,
        open: remaining > 0.005 && !waived,
      };
    })
    .sort((a, b) => (a.key < b.key ? -1 : 1));
}

// Who has put in what toward one period of a shared bill — the numbers behind
// the split progress bar. Two lanes: yours and theirs.
//
//   theirs: what they've sent (split shares on this period), up to their share.
//   yours:  once the bill is paid, your share is done by definition. Before
//           that, it's what's set aside in the envelope that ISN'T their money
//           (their "Adds to funding" shares already sit in `funded`).
//           Only the active period has a live funded balance to read.
//   fronted: the bill is paid and they haven't covered their part — that gap
//           came out of your pocket, which is exactly what they owe you.
export function shareBreakdown(env, key, transactions, dataSince = null) {
  if (!isShared(env) || !key) return null;
  const bill = round2(targetAmount(env, key));
  const theirs = shareOf(env, key);
  const yours = round2(Math.max(0, bill - theirs));
  const theyIn = Math.min(theirs, sharePaid(env, key, transactions));
  const hist = paymentHistory(env, transactions, 12, dataSince, [key]).find(p => p.key === key);
  const billPaid = Boolean(hist?.paid);
  let youIn;
  if (billPaid) youIn = yours;
  else if (key === periodKey(env, transactions, dataSince)) {
    let theirFunded = 0;
    for (const t of transactions) for (const a of allocationsOf(t))
      if (a.envelopeId === env.id && a.periodKey === key && a.funds) theirFunded += a.amount || 0;
    youIn = Math.min(yours, Math.max(0, round2((env.funded || 0) - theirFunded)));
  } else youIn = 0;
  const fronted = billPaid ? round2(Math.max(0, theirs - theyIn)) : 0;
  return {
    who: env.shared.who, bill, yours, theirs, billPaid,
    youIn: round2(youIn), theyIn: round2(theyIn), fronted,
    youLeft: round2(yours - youIn), theyLeft: round2(theirs - theyIn),
  };
}

// Every open IOU and unpaid share across all envelopes — the home-screen
// list. Money already owed comes first (oldest first), then shares that
// simply aren't due yet.
export function owedToYou(envelopes, transactions, dataSince = null) {
  const out = [];
  for (const env of envelopes) {
    for (const key of Object.keys(env.periodNotes || {})) {
      if (shareCovers(env, key)) continue;
      const s = owedStatus(env, key, transactions);
      if (s && s.open) out.push(s);
    }
    out.push(...shareStatuses(env, transactions, dataSince).filter(s => s.open));
  }
  return out.sort((a, b) =>
    Boolean(a.pending) - Boolean(b.pending) || (a.since < b.since ? -1 : a.since > b.since ? 1 : 0));
}

// What a payback split onto this bill should most likely go toward: the
// oldest unpaid share (shared bill) or oldest open IOU. Null if neither.
export function oldestOpenOwed(env, transactions, dataSince = null) {
  if (isShared(env)) return shareStatuses(env, transactions, dataSince).find(s => s.open) || null;
  const key = Object.keys(env.periodNotes || {})
    .filter(k => owedStatus(env, k, transactions)?.open)
    .sort()[0];
  return key ? owedStatus(env, key, transactions) : null;
}

// A deposit that looks like a roommate's transfer (it matches a shared bill's
// learned split patterns): pre-fill the split, oldest unpaid share first,
// so confirming it is one tap. Anything left over stays income.
export function suggestShareSplit(tx, envelopes, transactions, dataSince = null) {
  if (tx.amount > 0) return null;
  const norm = normalizeMerchant(tx.desc);
  if (!norm) return null;
  const others = transactions.filter(t => t.id !== tx.id);
  const open = envelopes
    .filter(e => isShared(e) && (e.splitPatterns || []).some(p => norm.includes(p)))
    .flatMap(e => shareStatuses(e, others, dataSince).filter(s => s.open))
    .sort((a, b) => Boolean(a.pending) - Boolean(b.pending) || (a.key < b.key ? -1 : 1));
  let left = round2(Math.abs(tx.amount));
  const allocations = [];
  for (const s of open) {
    if (left <= 0.005) break;
    const amount = round2(Math.min(left, s.remaining));
    allocations.push({ envelopeId: s.env.id, amount, funds: !s.billPaid, periodKey: s.key, who: s.who });
    left = round2(left - amount);
  }
  return allocations.length ? { allocations, leftover: left } : null;
}

// Should this note still surface as a reminder? An IOU stays up until it's
// paid back (or you clear it by hand); a plain note until you clear it.
export function noteActive(env, key, transactions) {
  const n = env.periodNotes?.[key];
  if (!n || n.cleared) return false;
  if (shareCovers(env, key)) return Boolean(n.text);
  const s = owedStatus(env, key, transactions);
  return s ? s.open : Boolean(n.text);
}

// The one-line human version of a period note: "Sydney owes $650 · $200 back".
export function noteSummary(env, key, transactions) {
  const n = env.periodNotes?.[key];
  if (!n) return "";
  const s = shareCovers(env, key) ? null : owedStatus(env, key, transactions);
  let iou = "";
  if (s) {
    const who = s.who || "Someone";
    iou = s.settled
      ? `${who} paid back ${money(s.owed)} ✓`
      : `${who} owes ${money(s.remaining)}${s.repaid > 0 ? ` (of ${money(s.owed)})` : ""}`;
  }
  return [iou, n.text].filter(Boolean).join(" · ");
}

// Credits you've asked to split before (e.g. "apple cash") go to the sort queue
// instead of straight to income. Checked against credits only — a payment YOU
// send through Apple Cash must never look like a bill payment.
export function matchSplit(tx, envelopes) {
  const norm = normalizeMerchant(tx.desc);
  if (!norm) return false;
  return envelopes.some(e => (e.splitPatterns || []).some(p => norm.includes(p)));
}

// Plaid signs inflows negative; income is reported positive. A split deposit
// only counts for whatever wasn't allocated to bills.
const inflowAmount = t => Math.max(0, Math.abs(t.amount) - allocatedTotal(t));
export const incomeAmount = inflowAmount;

export function incomeTransactions(transactions) {
  return transactions
    .filter(t => t.amount < 0 && !t.envelopeId && inflowAmount(t) > 0.005)
    .slice()
    .sort((a, b) => (a.date < b.date ? 1 : -1));
}

function monthKeyOf(dateStr) {
  return (dateStr || "").slice(0, 7);   // YYYY-MM
}

// Total income per calendar month, most recent first.
export function incomeByMonth(transactions, count = 6) {
  const income = incomeTransactions(transactions);
  const totals = new Map();
  income.forEach(t => {
    const k = monthKeyOf(t.date);
    if (!k) return;
    totals.set(k, (totals.get(k) || 0) + inflowAmount(t));
  });

  // Walk backwards from the current month so gaps show as $0 rather than
  // silently collapsing — a month you earned nothing is information.
  const out = [];
  const now = new Date();
  for (let i = 0; i < count; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    out.push({
      key: k,
      label: d.toLocaleDateString("en-US", { month: "long", year: "numeric" }),
      shortLabel: d.toLocaleDateString("en-US", { month: "short" }),
      total: totals.get(k) || 0,
      isCurrent: i === 0,
    });
  }
  return out;
}

// Where the money came from, for one month (or all time if monthKey is null).
export function incomeBySource(transactions, monthKey = null) {
  const income = incomeTransactions(transactions)
    .filter(t => !monthKey || monthKeyOf(t.date) === monthKey);

  const groups = new Map();
  income.forEach(t => {
    // Group by normalized merchant so "UBER PAYMENT 4471" and
    // "UBER PAYMENT 9982" land together.
    const key = normalizeMerchant(t.desc) || "other";
    if (!groups.has(key)) {
      // Display the cleaned-up group name rather than whichever raw description
      // happened to arrive first — "Uber", not "UBER   PAYMENT 4471".
      const name = key === "other"
        ? (t.desc || "Other")
        : key.split(" ").map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
      groups.set(key, { key, name, total: 0, count: 0 });
    }
    const g = groups.get(key);
    g.total += inflowAmount(t);
    g.count += 1;
  });

  return [...groups.values()].sort((a, b) => b.total - a.total);
}

// Income grouped into weeks, which is the rhythm most gig platforms pay on.
export function incomeByWeek(transactions, weeks = 8) {
  const income = incomeTransactions(transactions);
  const today = startOfDay();

  // Anchor to the most recent Sunday so weeks line up consistently.
  const thisWeekStart = new Date(today);
  thisWeekStart.setDate(today.getDate() - today.getDay());

  const out = [];
  for (let i = 0; i < weeks; i++) {
    const start = new Date(thisWeekStart);
    start.setDate(thisWeekStart.getDate() - i * 7);
    const end = new Date(start);
    end.setDate(start.getDate() + 7);

    const total = income
      .filter(t => {
        const d = startOfDay(new Date(t.date + "T00:00:00"));
        return d >= startOfDay(start) && d < startOfDay(end);
      })
      .reduce((s, t) => s + inflowAmount(t), 0);

    out.push({
      start: startOfDay(start),
      label: start.toLocaleDateString("en-US", { month: "short", day: "numeric" }),
      total,
      isCurrent: i === 0,
    });
  }
  return out;
}

// Headline numbers. Averages deliberately exclude the current (partial) month
// and week — comparing a half-finished July against complete months would
// understate every time you looked at it.
export function incomeStats(transactions) {
  const months = incomeByMonth(transactions, 7);
  const weeks = incomeByWeek(transactions, 9);

  const thisMonth = months[0]?.total || 0;
  const lastMonth = months[1]?.total || 0;

  const completeMonths = months.slice(1).filter(m => m.total > 0);
  const avgMonth = completeMonths.length
    ? completeMonths.reduce((s, m) => s + m.total, 0) / completeMonths.length
    : 0;

  const completeWeeks = weeks.slice(1).filter(w => w.total > 0);
  const avgWeek = completeWeeks.length
    ? completeWeeks.reduce((s, w) => s + w.total, 0) / completeWeeks.length
    : 0;
  const bestWeek = completeWeeks.length ? Math.max(...completeWeeks.map(w => w.total)) : 0;
  const leanWeek = completeWeeks.length ? Math.min(...completeWeeks.map(w => w.total)) : 0;

  return {
    thisMonth, lastMonth, avgMonth,
    thisWeek: weeks[0]?.total || 0,
    avgWeek, bestWeek, leanWeek,
    monthsTracked: completeMonths.length,
    weeksTracked: completeWeeks.length,
    // How uneven the weeks are — the number that actually matters when income
    // varies and bills don't.
    swing: avgWeek > 0 ? (bestWeek - leanWeek) / avgWeek : 0,
  };
}

export function normalizeMerchant(desc) {
  return (desc || "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\b(ach|pmt|payment|epayment|autopay|online|web|id|ref|des|indn|co)\b/g, " ")
    .replace(/\d{4,}/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function matchEnvelope(tx, envelopes) {
  const norm = normalizeMerchant(tx.desc);
  if (!norm) return null;
  for (const env of envelopes) {
    for (const pattern of env.matchPatterns || []) {
      if (norm.includes(pattern.toLowerCase())) return env.id;
    }
  }
  return null;
}

// ── Formatting ───────────────────────────────────────────────────────────────
export const money = n =>
  new Intl.NumberFormat("en-US", {
    style: "currency", currency: "USD",
    minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(n || 0);

// "October" / "October 2027" — the human name of a billing period. Years are
// only worth showing once the period isn't in the current one.
export const periodLabel = (d, { year = "auto" } = {}) => {
  if (!d) return "";
  const showYear = year === true || (year === "auto" && d.getFullYear() !== new Date().getFullYear());
  return d.toLocaleDateString("en-US", showYear ? { month: "long", year: "numeric" } : { month: "long" });
};

export const shortDate = d =>
  d ? new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "";

export const DOW = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
