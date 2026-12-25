// The 401(k) as two accounts: traditional (before-tax money and the match) and Roth. It stays one bucket
// in the plan, since the annual limit and the forecast cover both sides together.
import { k401Worth } from './balances.js';
import { paysRoth } from './k401.js';

const ROTH_ID = '401k-roth';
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
