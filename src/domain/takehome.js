// Take-home you type yourself (Plan → paycheck → Edit). Pure functions; money is cents per paycheck.
//
// It lives on the salary it applies to and wins over everything else: the pay stub, the estimate and
// any 401(k) edit. It stays until you change or undo it.
//   income.takeHome: [{ from, once?, cents }]
//     from   the payday it starts on
//     once   true: only that payday; otherwise every later one too, until the next salary starts
// It isn't carried into later salaries: a different salary has a different take-home.
import { currentIndex } from './k401.js';

const isoOk = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

/** Valid entries, oldest first; at most one per payday of each kind (the last one wins). */
export function cleanTakeHome(list) {
  const out = new Map();
  for (const e of Array.isArray(list) ? list : []) {
    if (!e || !isoOk(e.from) || !Number.isInteger(e.cents) || e.cents <= 0) continue;
    const once = e.once === true;
    out.set(`${e.from}|${once}`, { from: e.from, ...(once ? { once } : {}), cents: e.cents });
  }
  return [...out.values()].sort((a, b) => a.from.localeCompare(b.from));
}

/** The entry in effect for the paycheck on `date`: one for just that day, else the latest ongoing one. */
export function takeHomeOn(income, date) {
  const list = cleanTakeHome(income?.takeHome);
  return list.find(e => e.once && e.from === date) || list.filter(e => !e.once && e.from <= date).pop() || null;
}

const withList = (income, list) => {
  const { takeHome, ...rest } = income;
  return list.length ? { ...rest, takeHome: cleanTakeHome(list) } : rest;
};
const onCurrent = (incomes, date, fn) => {
  const at = currentIndex(incomes, date);
  return at < 0 ? incomes : incomes.map((inc, i) => (i === at ? withList(inc, fn(cleanTakeHome(inc.takeHome))) : inc));
};

/**
 * Set the take-home for the paycheck on `date` — only that one (`once`), or it and this salary's later
 * ones. Amounts typed for a single later paycheck are kept. Returns new incomes.
 */
export function setTakeHome(incomes, { date, once = false, cents }) {
  return onCurrent(incomes, date, list => [
    ...list.filter(e => (once ? !(e.once && e.from === date) : e.from < date || (e.once && e.from > date))),
    { from: date, ...(once ? { once } : {}), cents },
  ]);
}

/** Undo the entry in effect on `date`, back to what's under it. */
export function clearTakeHome(incomes, date) {
  return onCurrent(incomes, date, list => {
    const hit = takeHomeOn({ takeHome: list }, date);
    return list.filter(e => !(hit && e.from === hit.from && !!e.once === !!hit.once));
  });
}
