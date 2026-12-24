// Moving part of a bucket's money from one month to another (Plan → Move money between months).
// Pure functions; money is cents.
//
// Every paycheck has to be fully assigned, so simply lowering an amount hands the difference to the
// bucket that "gets the rest". A move says the difference is spoken for: it stays in checking for the
// other month, and the bucket that gets the rest is the same in both.
//
//   config.moves: [{ id, bucketId, cents, from, to, take, give }]
//     from / to  months ('2027-01'). `to` can be the earlier one: you already used the money, or will
//                before `from` arrives, and `from` pays checking back
//     take       [{ date, cents }] paychecks that send the bucket less and keep the cash in checking
//     give       [{ date, cents }] paychecks that send the bucket more, out of checking
//   Which paychecks are touched is decided once, when the move is made, so it still reads the same
//   after they've passed. A move can touch no paycheck at all: spending money that was already sent
//   just counts toward the other month's budget.
import { paydaysInMonth, parts, monthKey } from './dates.js';
import { phaseOn, plannedFor } from './allocation.js';

const monthOk = s => typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
const total = list => list.reduce((a, x) => a + x.cents, 0);
const paydays = month => { const { y, m } = parts(month + '-01'); return paydaysInMonth(y, m); };

/** Valid moves only: known shape, positive amounts, paychecks inside their own month. */
export function cleanMoves(list) {
  const steps = (rows, month) => (Array.isArray(rows) ? rows : [])
    .filter(r => r && typeof r.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.date) && monthKey(r.date) === month && Number.isInteger(r.cents) && r.cents > 0)
    .map(r => ({ date: r.date, cents: r.cents }));
  return (Array.isArray(list) ? list : [])
    .filter(x => x && x.id && x.bucketId && Number.isInteger(x.cents) && x.cents > 0 && monthOk(x.from) && monthOk(x.to) && x.from !== x.to)
    .map(x => ({ id: String(x.id), bucketId: String(x.bucketId), cents: x.cents, from: x.from, to: x.to, take: steps(x.take, x.from), give: steps(x.give, x.to) }));
}

/**
 * What moves do to the paycheck on `date`.
 * @returns {{shift: Record<string, number>, heldCents: number, parts: object[]} | null}
 *   shift: change to each bucket's planned amount · heldCents: cash that stays in checking (negative:
 *   checking adds to this paycheck) · parts: one entry per move, for showing where it goes
 */
export function movesOn(moves, date) {
  const shift = {}, rows = [];
  let heldCents = 0;
  for (const mv of moves || []) {
    const cents = total(mv.take.filter(x => x.date === date)) - total(mv.give.filter(x => x.date === date));
    if (!cents) continue;
    shift[mv.bucketId] = (shift[mv.bucketId] || 0) - cents;
    heldCents += cents;
    rows.push({ id: mv.id, bucketId: mv.bucketId, cents, from: mv.from, to: mv.to });
  }
  return rows.length ? { shift, heldCents, parts: rows } : null;
}

/** How moves change a bucket's total for a month (what its budget goes up or down by). */
export function movedInMonth(moves, bucketId, month) {
  return (moves || []).filter(mv => mv.bucketId === bucketId)
    .reduce((a, mv) => a + (mv.to === month ? mv.cents : 0) - (mv.from === month ? mv.cents : 0), 0);
}

/** A month's paychecks for one bucket: what the plan sends after earlier moves, and whether it already went. */
function monthPlan(config, bucketId, month, { today, sent }) {
  return paydays(month).map(p => {
    const { phase } = phaseOn(p.date, config.phases || []);
    const cents = Math.max(0, plannedFor(phase, bucketId, p.index) + (movesOn(config.moves, p.date)?.shift[bucketId] || 0));
    return { date: p.date, index: p.index, cents, gone: p.date < today || sent.includes(p.date) };
  });
}

/**
 * The most you can take out of a month for a bucket. Money already sent can only be moved for spending
 * money, where it's still yours to spend later; anywhere else it has already been invested or paid.
 * @param {{today: string, sent?: string[]}} when sent: paydays whose transfer for this bucket went out
 */
export function movable(config, bucketId, month, { today, sent = [] }) {
  const spending = !!config.buckets.find(b => b.id === bucketId)?.isSpending;
  if (spending && Number.isInteger(config.budgetOverrides?.[month])) return config.budgetOverrides[month];
  if (!spending) return total(monthPlan(config, bucketId, month, { today, sent }).filter(p => !p.gone));
  // From the month's total: a move out of it may be budget-only, with no paycheck to show for it.
  const plan = paydays(month).reduce((a, p) => a + plannedFor(phaseOn(p.date, config.phases || []).phase, bucketId, p.index), 0);
  return Math.max(0, plan + movedInMonth(config.moves, bucketId, month));
}

/** Work out a move's paychecks. Assumes `cents` is within `movable`. Returns the move, not yet added. */
export function planMove(config, { id, bucketId, cents, from, to }, { today, sent = [] }) {
  const biggestFirst = (a, b) => b.cents - a.cents || a.index - b.index;
  const take = [];
  let left = cents;
  for (const p of monthPlan(config, bucketId, from, { today, sent }).filter(x => !x.gone).sort(biggestFirst)) {
    const c = Math.min(left, p.cents);
    if (c > 0) { take.push({ date: p.date, cents: c }); left -= c; }
  }
  // What wasn't taken from a paycheck was sent before, and is already where it will be spent.
  const cash = total(take);
  const open = monthPlan(config, bucketId, to, { today, sent }).filter(x => !x.gone).sort(biggestFirst)[0];
  return { id, bucketId, cents, from, to, take, give: open && cash > 0 ? [{ date: open.date, cents: cash }] : [] };
}

/** Add a move, or take one back. A custom budget you set for either month moves along with it. */
export function addMove(config, move) {
  return withBudgets({ ...config, moves: [...(config.moves || []), move] }, move, 1);
}
export function removeMove(config, id) {
  const move = (config.moves || []).find(mv => mv.id === id);
  return move ? withBudgets({ ...config, moves: config.moves.filter(mv => mv.id !== id) }, move, -1) : config;
}
function withBudgets(config, move, sign) {
  if (!config.buckets.find(b => b.id === move.bucketId)?.isSpending) return config;
  const set = { ...(config.budgetOverrides || {}) };
  if (Number.isInteger(set[move.to])) set[move.to] = Math.max(0, set[move.to] + sign * move.cents);
  if (Number.isInteger(set[move.from])) set[move.from] = Math.max(0, set[move.from] - sign * move.cents);
  return { ...config, budgetOverrides: set };
}
