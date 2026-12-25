// The 401(k) as two accounts: traditional (before-tax money and the match) and Roth. It stays one bucket
// in the plan, since the annual limit and the forecast cover both sides together.
import { k401Worth } from './balances.js';
import { paysRoth, cleanK401, k401On, k401Amounts, clearK401 } from './k401.js';
import { stubTotals } from './paystub.js';

const ROTH_ID = '401k-roth';
const same = (a, b) => a.preTax === b.preTax && a.roth === b.roth && a.match === b.match;

/**
 * A 401(k) edit that covers a real pay stub's own paycheck but says something else, or null. The stub is
 * what was really taken out, so the edit is usually a mix-up (e.g. today's value typed as a contribution).
 */
export function k401StubConflict(incomes) {
  for (const income of incomes) {
    const stub = stubTotals(income.stub), edit = stub && k401On(income, income.stub.date);
    if (!edit || !(stub.k401.preTax > 0 || stub.k401.roth > 0)) continue;
    const { preTax, roth, match } = stub.k401, mine = k401Amounts(edit, stub.gross);
    if (!same(mine, { preTax, roth, match })) return { date: income.stub.date, stub: { preTax, roth, match }, edit: mine };
  }
  return null;
}

/** Drop that edit, and any other with the same amounts (the same mix-up on a later paycheck). Returns new incomes. */
export function useStubK401(incomes, date) {
  const income = incomes.find(i => i.stub?.date === date), wrong = income && k401On(income, date);
  if (!wrong) return incomes;
  return clearK401(incomes, date).map(i => {
    const list = cleanK401(i.k401), keep = list.filter(e => !(e.unit === wrong.unit && same(e, wrong)));
    if (keep.length === list.length) return i;
    const { k401, ...rest } = i;
    return keep.length ? { ...rest, k401: keep } : rest;
  });
}

const share = (n, f) => Math.round(n * f * 1e6) / 1e6;

/**
 * Give Roth contributions an account of their own, once your plan has any (or relink the one you have,
 * e.g. after importing a file from before it). Changes `doc` in place and
 * returns whether it did. Shares already entered in the single account are split by what went into each
 * side, so the total stays the same; you can correct them with the shares your 401(k) site shows.
 */
export function splitK401(doc, asOf) {
  const bucket = doc.config.buckets.find(b => b.kind === 'pretax');
  let roth = doc.accounts.find(a => a.id === ROTH_ID);
  if (!bucket?.account || (!roth && !paysRoth(doc.config.incomes))) return false;
  const main = doc.accounts.find(a => a.id === bucket.account);
  if (!main || doc.accounts.some(a => a.id === bucket.rothAccount)) return false;
  if (!roth) {
    const { parts, putInCents } = k401Worth({ config: doc.config, snapshots: doc.snapshots, asOf });
    const f = putInCents > 0 ? parts.roth.putInCents / putInCents : 0;
    const cut = (h, x) => ({ ...h, shares: share(h.shares, x), ...(Number.isInteger(h.costCents) ? { costCents: Math.round(h.costCents * x) } : {}) });
    roth = { id: ROTH_ID, name: 'Roth 401(k)', cash: 0, holdings: f > 0 ? main.holdings.map(h => cut(h, f)) : [], targets: [] };
    if (f > 0) main.holdings = main.holdings.map((h, i) => {
      const r = roth.holdings[i];
      return { ...h, shares: Math.round((h.shares - r.shares) * 1e6) / 1e6, ...(Number.isInteger(h.costCents) ? { costCents: h.costCents - r.costCents } : {}) };
    });
  }
  if (/^401\(?k\)?$/i.test(main.name)) main.name = 'Traditional 401(k)';
  doc.accounts = doc.accounts.filter(a => a !== roth);
  doc.accounts.splice(doc.accounts.indexOf(main) + 1, 0, roth);
  bucket.rothAccount = roth.id;
  return true;
}
