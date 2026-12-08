// ═════════════════════════════════════════════════════════════════════════════
// Demo seed — a believable sample budget, built relative to TODAY so the demo
// always looks current: bills due this week, a lock coming up, a promo cliff a
// few months out, paychecks every other Friday.
//
// Nothing here is real. Names, merchants and amounts are invented.
// ═════════════════════════════════════════════════════════════════════════════

import { EMPTY_STATE } from "../useCloudState";

const DAY = 86400000;
const today = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate()); };
const addDays = (d, n) => new Date(d.getTime() + n * DAY);
// Local calendar date as YYYY-MM-DD (what Plaid sends and the app compares).
export const ymd = d =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
// The engine keys a bill period by its due date's toISOString() — match it
// exactly, or split shares land on a period the engine never asks about.
const pkey = d => d.toISOString().split("T")[0];

// The day-of-month `offset` days from today, clamped to 28 so it exists in
// every month (keeps the generated history simple and correct).
const domIn = offset => Math.min(28, addDays(today(), offset).getDate());

// The last N due dates on or before today for a monthly bill on `dueDay`.
function pastDues(dueDay, months) {
  const t = today(), out = [];
  for (let i = 0; out.length < months && i < months + 2; i++) {
    const d = new Date(t.getFullYear(), t.getMonth() - i, dueDay);
    if (d <= t) out.push(d);
  }
  return out;
}

let seq = 0;
const txId = () => `demo-tx-${(++seq).toString(36)}`;
const tx = (date, desc, amount, category, extra = {}) =>
  ({ id: txId(), desc, amount, date: ymd(date), category, logo: null, website: null, pending: false, type: "bank", ...extra });

export function buildSeed() {
  seq = 0;
  const t = today();
  const since = addDays(t, -100);
  const txs = [];

  // ── Envelopes ──────────────────────────────────────────────────────────────
  const rentDay = 1;
  const carDay = domIn(8);      // autopay, locks in a day or two, a bit short
  const phoneDay = domIn(16);
  const netDay = domIn(-12);    // already due this month: Sydney's share is owed
  const musicDay = domIn(-3);
  const cardDay = domIn(12);

  const netDues = pastDues(netDay, 3);           // newest first
  const sharedSince = pkey(netDues[netDues.length - 1]);

  const envelopes = [
    { id: "env-rent", type: "recurring", name: "Rent", icon: "🏠", color: "#64d2ff",
      billAmount: 1450, frequency: "monthly", dueDay: rentDay, autopay: true, autopayLeadDays: 5,
      funded: 1450, matchPatterns: ["parkview apartments"] },
    { id: "env-car", type: "recurring", name: "Car insurance", icon: "🚗", color: "#ff9f0a",
      billAmount: 142, frequency: "monthly", dueDay: carDay, autopay: true, autopayLeadDays: 5,
      funded: 96, matchPatterns: ["geico"] },
    { id: "env-phone", type: "recurring", name: "Phone", icon: "📱", color: "#5e5ce6",
      billAmount: 65.03, autoAmount: true, frequency: "monthly", dueDay: phoneDay, autopay: true, autopayLeadDays: 3,
      funded: 40, matchPatterns: ["mint mobile"] },
    { id: "env-internet", type: "recurring", name: "Internet", icon: "⚡", color: "#0a84ff",
      billAmount: 80, frequency: "monthly", dueDay: netDay, autopay: false,
      funded: 0, matchPatterns: ["comcast"], splitPatterns: ["venmo sydney"],
      shared: { who: "Sydney", mode: "percent", value: 50, since: sharedSince } },
    { id: "env-music", type: "recurring", name: "Spotify", icon: "🎬", color: "#30d158",
      billAmount: 11.99, frequency: "monthly", dueDay: musicDay, autopay: true, autopayLeadDays: 1,
      funded: 0, matchPatterns: ["spotify"] },
    { id: "env-card", type: "debt", name: "Credit card", icon: "💳", color: "#ff375f",
      originalBalance: 5000, currentBalance: 3180, targetDate: ymd(addDays(t, 190)),
      promoEndDate: ymd(addDays(t, 84)), postPromoAPR: 27.99, minimumPayment: 35,
      startDate: ymd(addDays(t, -100)), frequency: "monthly", dueDay: cardDay, autopay: false,
      funded: 200, matchPatterns: ["chase credit crd"],
      note: "0% intro APR. Try to clear it before the promo ends." },
    { id: "env-japan", type: "goal", name: "Japan trip", icon: "✈️", color: "#bf5af2",
      currentBalance: 1350, targetAmount: 4000, targetDate: ymd(addDays(t, 320)),
      startDate: ymd(addDays(t, -95)), funded: 120, matchPatterns: ["transfer to savings"] },
    { id: "env-groceries", type: "spending", name: "Groceries", icon: "🛒", color: "#34c759",
      monthlyBudget: 400, funded: 186, matchPatterns: ["trader joe", "kroger"] },
    { id: "env-dining", type: "spending", name: "Dining out", icon: "🍕", color: "#ff6961",
      monthlyBudget: 150, funded: 62, matchPatterns: ["blue bottle", "chipotle", "sweetgreen"] },
    { id: "env-gas", type: "spending", name: "Gas", icon: "⛽", color: "#ffd60a",
      monthlyBudget: 120, funded: 70, matchPatterns: ["shell oil", "exxon"] },
  ];

  // ── Bill payments, one per past period ─────────────────────────────────────
  const bill = (envId, day, desc, amounts, months = 3) =>
    pastDues(day, months).forEach((d, i) => {
      if (d < since) return;
      txs.push(tx(d, desc, amounts[i % amounts.length], "LOAN_PAYMENTS", { envelopeId: envId }));
    });
  bill("env-rent", rentDay, "PARKVIEW APARTMENTS ACH", [1450]);
  bill("env-car", carDay, "GEICO AUTO PMT", [142]);
  bill("env-phone", phoneDay, "MINT MOBILE", [65.03, 64.12, 65.4]);
  bill("env-music", musicDay, "SPOTIFY USA", [11.99]);
  bill("env-card", cardDay, "CHASE CREDIT CRD AUTOPAY", [530]);
  bill("env-japan", 3, "TRANSFER TO SAVINGS 4417", [450]);
  bill("env-internet", netDay, "COMCAST CABLE COMM", [80]);

  // Sydney paid her half of the internet for the older periods, but not the
  // most recent one: that shows as "owed to you", and her Venmo waiting in the
  // sort queue offers to settle it.
  netDues.slice(1).forEach(d => {
    if (d < since) return;
    txs.push(tx(addDays(d, 2), "VENMO SYDNEY K", -40, "TRANSFER_IN", {
      envelopeId: null,
      allocations: [{ envelopeId: "env-internet", amount: 40, funds: false, periodKey: pkey(d), who: "Sydney" }],
    }));
  });

  // ── Paychecks, every other Friday ──────────────────────────────────────────
  let pay = addDays(t, -((t.getDay() + 2) % 7)); // most recent Friday
  for (let i = 0; i < 7; i++, pay = addDays(pay, -14)) {
    if (pay < since) break;
    txs.push(tx(pay, "NORTHWIND LABS PAYROLL", -2150, "INCOME", { envelopeId: null, kind: "deposit" }));
  }

  // ── Everyday spending ──────────────────────────────────────────────────────
  const shops = [
    ["env-groceries", "TRADER JOE S #552", [48.12, 63.4, 37.85, 71.2]],
    ["env-groceries", "KROGER 0412", [52.3, 29.99, 84.6]],
    ["env-dining", "SQ *BLUE BOTTLE COFFEE", [6.5, 5.75, 11.25]],
    ["env-dining", "CHIPOTLE 2291", [13.85, 27.4]],
    ["env-dining", "SWEETGREEN", [15.9]],
    ["env-gas", "SHELL OIL 5741", [41.2, 38.75]],
    ["env-gas", "EXXON MOBIL 8812", [44.1]],
  ];
  for (let back = 2; back < 98; back += 3) {
    const [envId, desc, amounts] = shops[back % shops.length];
    txs.push(tx(addDays(t, -back), desc, amounts[back % amounts.length], "FOOD_AND_DRINK", { envelopeId: envId }));
  }

  // ── The sort queue: things the app hasn't learned yet ──────────────────────
  const unmapped = [
    tx(addDays(t, -1), "TARGET T-1187", 42.18, "GENERAL_MERCHANDISE"),
    tx(addDays(t, -2), "VENMO SYDNEY K", -40, "TRANSFER_IN", { likelySplit: true }),
  ];

  txs.sort((a, b) => (a.date < b.date ? 1 : -1));

  return {
    state: {
      ...EMPTY_STATE,
      envelopes,
      transactions: txs,
      unmapped,
      accounts: [DEMO_ACCOUNT(4212.4)],
      ignored: [],
      lastSync: new Date().toISOString(),
      importSince: ymd(since),
      autoLockMinutes: 0,   // visitors shouldn't get locked out mid-tour
    },
    // What "the bank" already reported. Sync dedupes against the budget's own
    // transactions, so the sort-queue items stay out of here or they'd come back.
    bank: txs,
  };
}

export const DEMO_ACCOUNT = balance => ({
  id: "demo-checking", name: "Everyday Checking", type: "depository", subtype: "checking",
  balance, available: balance, mask: "4417",
});

// What a tap on Sync "finds" at the bank. Each sync draws the next few from
// this list; known merchants auto-sort, unknown ones land in the queue.
export const SYNC_POOL = [
  ["SQ *BLUE BOTTLE COFFEE", 6.5, "FOOD_AND_DRINK"],
  ["TRADER JOE S #552", 54.37, "FOOD_AND_DRINK"],
  ["NEIGHBORHOOD BOOKS", 24.99, "GENERAL_MERCHANDISE"],
  ["SHELL OIL 5741", 39.6, "TRANSPORTATION"],
  ["CHIPOTLE 2291", 12.95, "FOOD_AND_DRINK"],
  ["CITY PARKING METER", 4.5, "TRANSPORTATION"],
  ["KROGER 0412", 33.08, "FOOD_AND_DRINK"],
  ["AMAZON MKTPL", 18.49, "GENERAL_MERCHANDISE"],
];
