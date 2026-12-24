// 401(k) amounts you set yourself (Plan → 401(k) → Edit). Pure functions; money is cents per paycheck.
//
// They live on the salary they apply to, and win over that salary's percentages and its pay stub:
//   income.k401: [{ from, once?, origin?, keepNet?, unit, preTax, roth, match }]
//     from    the payday it starts on
//     once    true: only that payday; otherwise every paycheck from then on
//     origin  on a copy carried into a later salary: the payday the edit was made from
//     keepNet true: take-home stays what you really got (the old amounts were wrong); false: it moves
//             with the 401(k) (you changed it). Left out, netStays below decides
//     unit    'cents' → preTax / roth / match are cents per paycheck
//             'rate'  → they're shares of gross pay (0.06 = 6%)
import { applyRate } from './money.js';
import { nextPayday } from './dates.js';

const isoOk = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const byFrom = (a, b) => a.from.localeCompare(b.from);
const originOf = e => e.origin || e.from;

/** Valid entries, oldest first; at most one per payday of each kind (the last one wins). */
export function cleanK401(list) {
  const out = new Map();
  for (const e of Array.isArray(list) ? list : []) {
    if (!e || !isoOk(e.from) || !['cents', 'rate'].includes(e.unit)) continue;
    const ok = v => (e.unit === 'cents' ? Number.isInteger(v) && v >= 0 : Number.isFinite(v) && v >= 0 && v <= 1);
    const [preTax, roth, match] = [e.preTax ?? 0, e.roth ?? 0, e.match ?? 0];
    if (![preTax, roth, match].every(ok)) continue;
    const once = e.once === true;
    out.set(`${e.from}|${once}`, { from: e.from, ...(once ? { once } : {}), ...(!once && isoOk(e.origin) ? { origin: e.origin } : {}), ...(typeof e.keepNet === 'boolean' ? { keepNet: e.keepNet } : {}), unit: e.unit, preTax, roth, match });
  }
  return [...out.values()].sort(byFrom);
}

/** The entry in effect for the paycheck on `date`: a one-off for that day, else the latest ongoing one. */
export function k401On(income, date) {
  const list = cleanK401(income?.k401);
  return list.find(e => e.once && e.from === date) || list.filter(e => !e.once && e.from <= date).pop() || null;
}

/** An entry as cents for a paycheck with this gross. The match never passes what you put in. */
export function k401Amounts(entry, grossCents) {
  const cents = v => (entry.unit === 'rate' ? applyRate(grossCents, v) : v);
  const preTax = cents(entry.preTax), roth = cents(entry.roth);
  return { preTax, roth, match: Math.min(preTax + roth, cents(entry.match)) };
}

/** The edit covers the paycheck the salary's pay stub is for, so that stub's take-home already reflects it. */
export const coversStub = (income, entry) => !!income.stub?.date && entry.from <= income.stub.date;

/**
 * Whether a salary's real take-home (from a stub, or typed) holds under an entry. It does when the
 * entry corrects the paycheck the take-home came from: what you were paid is a fact, whatever the
 * 401(k) turns out to be. An entry covering the salary's first payday is the same case when there's no
 * stub date to go by, since there's no earlier paycheck the take-home could describe instead.
 */
export function netStays(income, entry) {
  if (coversStub(income, entry)) return true;
  if (typeof entry.keepNet === 'boolean') return entry.keepNet;
  return !income.stub && entry.from <= (nextPayday(income.from)?.date || income.from);
}

/** The correction a later change is measured from: the last entry at or before it that kept take-home. */
export function k401Before(income, entry) {
  return cleanK401(income.k401)
    .filter(e => e.from <= entry.from && !(e.from === entry.from && !!e.once === !!entry.once) && (!e.once || e.from === income.stub?.date) && netStays(income, e))
    .pop() || null;
}

const withList = (income, list) => {
  const { k401, ...rest } = income;
  return list.length ? { ...rest, k401: cleanK401(list) } : rest;
};
const currentIndex = (incomes, date) => incomes.reduce((hit, inc, i) => (inc.from <= date && (hit < 0 || inc.from >= incomes[hit].from) ? i : hit), -1);

/**
 * Set the 401(k) for the paycheck on `date` — only that one (`once`), or it and every one after.
 * "Every one after" includes salaries already entered with a later start date, and replaces edits
 * made for later paydays. Returns new incomes; nothing is changed in place.
 * `keepNet` is about this salary's take-home only, so it isn't copied to the later ones.
 */
export function setK401(incomes, { date, once = false, keepNet, unit, preTax, roth, match }) {
  const at = currentIndex(incomes, date);
  if (at < 0) return incomes;
  const values = { unit, preTax, roth, match };
  const mine = typeof keepNet === 'boolean' ? { ...values, keepNet } : values;
  return incomes.map((inc, i) => {
    const list = cleanK401(inc.k401);
    if (once) return i === at ? withList(inc, [...list.filter(e => !(e.once && e.from === date)), { from: date, once: true, ...mine }]) : inc;
    if (i === at) return withList(inc, [...list.filter(e => e.from < date), { from: date, ...mine }]);
    return inc.from > date ? withList(inc, [{ from: inc.from, origin: date, ...values }]) : inc;
  });
}

/** Undo the edit in effect on `date` (and the copies it left on later salaries), back to what's under it. */
export function clearK401(incomes, date) {
  const at = currentIndex(incomes, date);
  const hit = at < 0 ? null : k401On(incomes[at], date);
  if (!hit) return incomes;
  return incomes.map((inc, i) => {
    const list = cleanK401(inc.k401);
    if (!list.length) return inc;
    if (hit.once) return i === at ? withList(inc, list.filter(e => !(e.once && e.from === date))) : inc;
    return withList(inc, list.filter(e => e.once || originOf(e) !== originOf(hit)));
  });
}
