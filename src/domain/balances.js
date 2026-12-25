// Where each bucket stands today, derived from the ledger. Nothing here is stored.
import { payFor, isAsset } from './allocation.js';
import { paydaysBetween, addDays, yearOf, iso } from './dates.js';
import { taxYear } from './taxdata.js';

/**
 * 401(k) money payroll moved for paydays in (afterDate, upToDate]: employee deferral (`roth` is the Roth
 * part of it) + employer match. Past the annual limit the Roth part is cut first, as on the Plan tab.
 */
export function payrollK401(incomes, afterDate, upToDate, periods = 24) {
  let deferral = 0, roth = 0, match = 0;
  if (!afterDate || upToDate <= afterDate) return { deferral, roth, match };
  const ytdByYear = {};
  for (const p of paydaysBetween(addDays(afterDate, 1), upToDate)) {
    const pay = payFor(p.date, incomes, periods);
    if (!pay) continue;
    const y = yearOf(p.date);
    const limit = taxYear(y).limits.k401;
    const used = ytdByYear[y] || 0;
    const d = Math.max(0, Math.min(pay.deferralCents, limit - used));
    ytdByYear[y] = used + d;
    deferral += d;
    roth += d - Math.min(d, pay.preTaxDeferralCents);
    match += Math.min(d, pay.matchCents);
  }
  return { deferral, roth, match };
}

/**
 * The last day whose paychecks are inside a balance. Contributions take a few days to arrive, so a
 * 401(k) value says which ones it has (`through`); any other balance has everything up to its own date.
 */
const covers = snap => snap.through || snap.date;

function latestSnapshot(snapshots, bucketId, asOf) {
  let hit = null;
  for (const s of snapshots) {
    if (s.bucketId !== bucketId || s.date > asOf) continue;
    if (!hit || s.date > hit.date || (s.date === hit.date && (s.at || 0) > (hit.at || 0))) hit = s;
  }
  return hit;
}

/**
 * Balance of every asset bucket as of `asOf`.
 *  - A bucket linked to an investment account that has positions uses that account's live value,
 *    unless it's a 401(k) whose value you enter yourself (a snapshot with `through`) or whose fund has
 *    no price, which would make it look empty. A 401(k) can have two accounts (`rothAccount` holds the
 *    Roth part); one without positions counts at what your paychecks put in.
 *  - Otherwise: the latest balance you entered + transfers logged since (+ payroll for the 401(k)),
 *    minus spending paid out of that bucket (e.g. a trip paid from the travel fund).
 */
export function bucketBalances({ config, snapshots = [], contributions = [], transactions = [], accountValues = {}, asOf }) {
  const out = {};
  const liveBuckets = [];
  const periods = config.profile?.payPeriodsPerYear || 24;
  for (const b of config.buckets) {
    if (!isAsset(b)) continue;
    const linked = [b.account, b.rothAccount].map(id => id && accountValues[id]).filter(v => v?.hasPositions);
    const live = linked.length ? { cents: linked.reduce((a, v) => a + v.cents, 0), priced: linked.every(v => v.priced !== false) } : null;
    const snap = latestSnapshot(snapshots, b.id, asOf);
    if (live && !(b.kind === 'pretax' && (snap?.through || !live.priced))) {
      if (b.rothAccount) {
        const { parts } = k401Worth({ config, snapshots, asOf });
        for (const [id, part] of [[b.account, parts.pretax], [b.rothAccount, parts.roth]]) if (!accountValues[id]?.hasPositions) live.cents += part.valueCents;
      }
      liveBuckets.push({ b, live });
      continue;
    }
    const since = snap ? snap.date : null;
    let cents = snap ? snap.cents : 0;
    let added = 0;
    for (const c of contributions) {
      if (c.bucketId !== b.id || c.date > asOf || (since && c.date <= since)) continue;
      added += c.cents;
    }
    let spent = 0;
    for (const t of transactions) {
      if (t.fundedBy !== b.id || t.date > asOf || (since && t.date <= since)) continue;
      spent += t.cents;
    }
    let payroll = 0;
    if (b.kind === 'pretax') {
      // No balance entered yet: count every paycheck since the first salary on record.
      const firstIncome = config.incomes.map(i => i.from).sort()[0];
      const k = payrollK401(config.incomes, (snap && covers(snap)) || (firstIncome ? addDays(firstIncome, -1) : asOf), asOf, periods);
      payroll = k.deferral + k.match;
    }
    cents += added + payroll - spent;
    out[b.id] = {
      cents,
      source: snap ? (added || payroll || spent ? 'derived' : 'snapshot') : (added || payroll ? 'derived' : 'none'),
      snapshotDate: since,
      snapshotCents: snap ? snap.cents : null,
      addedCents: added + payroll - spent,
    };
  }
  // A live account can also hold money that belongs to other buckets (e.g. a travel fund kept in
  // the same brokerage account). Those buckets keep their own ledger balance, and the account's
  // bucket gets what's left, so nothing is counted twice.
  // Transfers marked as sent but not yet logged as buys are in the account as uninvested cash.
  for (const { b, live } of liveBuckets) {
    const inAccount = new Set(config.buckets.filter(x => x.account === b.account || x.heldIn === b.account).map(x => x.id));
    let pending = 0;
    for (const c of contributions) if (c.pendingBuy && inAccount.has(c.bucketId) && c.date <= asOf) pending += c.cents;
    const inside = config.buckets.filter(x => x.heldIn === b.account && x.id !== b.id && out[x.id]);
    const carved = inside.reduce((a, x) => a + out[x.id].cents, 0);
    out[b.id] = { cents: live.cents + pending - carved, source: 'live', priced: live.priced, pendingCents: pending, carvedCents: carved, carvedFor: inside.map(x => x.id) };
  }
  return out;
}

/** Payroll 401(k) money by side. The match is before-tax money, so it's on the traditional side. */
const sides = k => ({ pretax: k.deferral - k.roth + k.match, roth: k.roth, match: k.match });
const both = p => p.pretax + p.roth;

/**
 * The 401(k)'s two numbers: what paychecks put in (yours and the match) and what it's worth, which is
 * the last value you entered plus what has gone in since.
 *   putInCents  every contribution since your first salary, plus any balance from before the first one
 *   known       there's a value to compare with, so the difference is a real gain or loss
 *   entries     each value you entered, newest first, against what had gone in by then
 *   parts       the same numbers for each side: `pretax` (traditional: before-tax money and the match)
 *               and `roth`. They add up to the whole. `baseCents` is the side's share of the last value,
 *               `matchCents` the match inside what went in
 *   estimated   the sides' values are a split of the total by what went in, not by your shares
 * A value entered with shares (it has a `price`) knows how much of it is Roth (`snap.roth`). Any other is
 * divided by what each side was worth before plus what has gone in since, so it follows a corrected
 * contribution; that's exact while both sides are in the same fund.
 * Returns null without a 401(k) bucket.
 */
export function k401Worth({ config, snapshots = [], asOf }) {
  const bucket = config.buckets.find(b => b.kind === 'pretax');
  if (!bucket) return null;
  const periods = config.profile?.payPeriodsPerYear || 24;
  const firstIncome = config.incomes.map(i => i.from).sort()[0];
  const between = (after, to) => sides(payrollK401(config.incomes, after, to, periods));
  const paidIn = to => (firstIncome ? between(addDays(firstIncome, -1), to) : { pretax: 0, roth: 0 });
  const mine = snapshots.filter(s => s.bucketId === bucket.id && s.date <= asOf).sort((a, b) => a.date.localeCompare(b.date) || (a.at || 0) - (b.at || 0));
  const opening = mine[0] && both(paidIn(covers(mine[0]))) === 0 ? mine[0] : null; // money from before Ledger's paychecks
  const rothIn = s => Math.max(0, Math.min(s.cents, s.roth || 0));
  const before = opening ? { pretax: opening.cents - rothIn(opening), roth: rothIn(opening) } : { pretax: 0, roth: 0 };
  const putBy = to => { const p = paidIn(to); return { pretax: before.pretax + p.pretax, roth: before.roth + p.roth }; };
  const split = s => {
    let roth = s === opening || s.price > 0 ? rothIn(s) : null;
    if (roth == null) {
      const prev = mine[mine.indexOf(s) - 1], was = prev && split(prev), more = prev && between(covers(prev), covers(s));
      const by = prev ? { pretax: was.pretax + more.pretax, roth: was.roth + more.roth } : putBy(covers(s));
      roth = both(by) > 0 ? Math.round(s.cents * by.roth / both(by)) : 0;
    }
    return { pretax: s.cents - roth, roth };
  };
  const snap = mine[mine.length - 1] || null;
  const put = putBy(asOf), since = snap ? between(covers(snap), asOf) : { pretax: 0, roth: 0 }, base = snap ? split(snap) : put;
  const putInCents = both(put), sinceCents = both(since);
  const valueCents = both(base) + sinceCents;
  const versus = (cents, put) => ({ putInCents: put, gainCents: cents - put, gainPct: put > 0 ? (cents - put) / put : 0 });
  const side = k => ({ valueCents: base[k] + since[k], baseCents: base[k], sinceCents: since[k], ...versus(base[k] + since[k], put[k]) });
  return {
    bucketId: bucket.id, accountId: bucket.account || null, rothAccountId: bucket.rothAccount || null,
    parts: { pretax: { ...side('pretax'), matchCents: paidIn(asOf).match || 0 }, roth: { ...side('roth'), matchCents: 0 } },
    estimated: !!snap && !(snap.price > 0), valueCents, baseCents: both(base), sinceCents, ...versus(valueCents, putInCents),
    known: !!snap && snap !== opening,
    enteredByYou: !!snap?.through, // so it wins over holdings in the account
    snap,
    entries: mine.filter(s => s !== opening).map(s => ({ id: s.id, date: s.date, cents: s.cents, ...versus(s.cents, both(putBy(covers(s)))) })).reverse(),
  };
}

/**
 * How a new total divides between the two sides: by the shares you own of each when you gave them,
 * otherwise in proportion to what each was worth by the last day the total covers (`through`).
 */
export function k401Split({ config, snapshots = [], asOf, cents, through = asOf, shares = null }) {
  const w = k401Worth({ config, snapshots, asOf });
  const late = sides(payrollK401(config.incomes, through, asOf, config.profile?.payPeriodsPerYear || 24)); // not in the total yet
  const by = shares || { pretax: Math.max(0, w.parts.pretax.valueCents - late.pretax), roth: Math.max(0, w.parts.roth.valueCents - late.roth) };
  const roth = both(by) > 0 ? Math.round(cents * by.roth / both(by)) : 0;
  return { pretax: cents - roth, roth };
}

/** A paycheck's 401(k) contribution, or 0. */
const k401Paid = (config, date) => { const p = payFor(date, config.incomes, config.profile?.payPeriodsPerYear || 24); return p ? p.deferralCents + p.matchCents : 0; };

/**
 * The newest contribution that has had `waitDays` to arrive but isn't in a value you entered yet, so
 * it's a good moment to enter one. Older ones don't pile up: one value covers them all.
 */
export function k401ValueDue({ config, snapshots = [], asOf, waitDays = 5 }) {
  const w = k401Worth({ config, snapshots, asOf });
  if (!w) return null;
  const p = paydaysBetween(addDays(asOf, -45), addDays(asOf, -waitDays)).filter(x => k401Paid(config, x.date) > 0).pop();
  return p && !(w.snap && covers(w.snap) >= p.date) ? { date: p.date, cents: k401Paid(config, p.date) } : null;
}

/** A contribution so recent it may not be in today's value yet: the one to ask about. */
export function k401InTransit({ config, asOf, days = 7 }) {
  const p = paydaysBetween(addDays(asOf, 1 - days), asOf).filter(x => k401Paid(config, x.date) > 0).pop();
  return p ? { date: p.date, cents: k401Paid(config, p.date) } : null;
}

/** Contributions to a bucket in calendar `year` up to `asOf` (what counts toward an annual limit). */
export function ytdContributions({ config, contributions = [], bucketId, year, asOf }) {
  const bucket = config.buckets.find(b => b.id === bucketId);
  if (bucket?.kind === 'pretax') {
    return payrollK401(config.incomes, iso(year - 1, 12, 31), asOf, config.profile?.payPeriodsPerYear || 24).deferral;
  }
  let total = 0;
  for (const c of contributions) {
    if (c.bucketId === bucketId && yearOf(c.date) === year && c.date <= asOf) total += c.cents;
  }
  return total;
}

/** Year-to-date contributions for every limited / pre-tax bucket. */
export function ytdAll({ config, contributions, asOf }) {
  const year = yearOf(asOf);
  const out = {};
  for (const b of config.buckets) {
    if (b.kind === 'limited' || b.kind === 'pretax') out[b.id] = ytdContributions({ config, contributions, bucketId: b.id, year, asOf });
  }
  return out;
}

/** What you owe (positive) on each loan: sum of its entries. */
/**
 * What's owed on a loan: its entries, plus purchases logged in Spending for that person — each one
 * takes money off what you owe them, or adds to what they owe you.
 */
export const loanBalance = (loan, transactions = []) => loan.entries.reduce((a, e) => a + e.cents, 0)
  + transactions.filter(t => t.loanId === loan.id).reduce((a, t) => a + (loan.direction === 'owed-to-me' ? t.cents : -t.cents), 0);

/**
 * Net worth and its slices.
 * Loans count only when the loan says so (your spreadsheet's net worth left family loans out).
 */
export function netWorth(balances, buckets, loans = [], transactions = []) {
  let assets = 0, invested = 0, cash = 0, retirement = 0;
  for (const b of buckets) {
    const bal = balances[b.id];
    if (!bal) continue;
    assets += bal.cents;
    if (b.assetClass === 'equity') invested += bal.cents;
    if (b.assetClass === 'cash') cash += bal.cents;
    if (b.lockedUntilAge) retirement += bal.cents;
  }
  let liabilities = 0;
  for (const l of loans) if (l.includeInNetWorth) liabilities += (l.direction === 'owed-to-me' ? -1 : 1) * loanBalance(l, transactions);
  return { total: assets - liabilities, assets, invested, cash, retirement, accessible: assets - retirement, liabilities };
}

/** Months your emergency cash covers at the current monthly burn. */
export function runwayMonths(balances, buckets, monthlyBurnCents) {
  if (!(monthlyBurnCents > 0)) return null;
  let emergency = 0;
  for (const b of buckets) if (b.assetClass === 'cash' && b.kind !== 'revolving' && balances[b.id]) emergency += balances[b.id].cents;
  return emergency / monthlyBurnCents;
}
