// Paycheck -> bucket allocation. Every dollar of take-home lands in exactly one bucket;
// the residual bucket absorbs whatever the targets leave, including rounding.
import { computePay } from './tax.js';
import { taxYear } from './taxdata.js';
import { addDays, yearOf } from './dates.js';
import { applyRate, sum } from './money.js';
import { incomeExtras, stubTotals, stubWithK401, stubWithNet } from './paystub.js';
import { k401On, k401Amounts, k401Before, netStays } from './k401.js';
import { takeHomeOn } from './takehome.js';

export class AllocationError extends Error {
  constructor(message, detail) { super(message); this.name = 'AllocationError'; this.detail = detail; }
}

/** Buckets that take money out of each paycheck (pre-tax 401(k) is paid by payroll, not by you). */
export const isAllocatable = b => b.kind !== 'pretax';
export const isAsset = b => b.kind !== 'expense';

/** The salary in effect on `date`: the latest income whose `from` is on or before it. */
export function incomeOn(date, incomes) {
  let hit = null;
  for (const inc of incomes) if (inc.from <= date && (!hit || inc.from >= hit.from)) hit = inc;
  return hit;
}

/**
 * Take-home and 401(k) amounts for the paycheck on `date`. `deferralCents` is everything you put into
 * the 401(k) — pre-tax and Roth together — since both land in the same account and count toward the
 * same limit; `preTaxDeferralCents` / `rothDeferralCents` split it by tax treatment.
 *
 * Take-home comes from, in order: the pay stub's line items (`income.stub`), the take-home you typed
 * from a stub (`actualTakeHomeCents`), or the estimate — which counts the income's extra pay and
 * benefit deductions. A stub's 401(k) and match lines also replace the estimated 401(k) amounts.
 *
 * 401(k) amounts you set yourself (`income.k401`, see k401.js) win over both. A correction leaves a
 * real take-home alone (`netKept`); a change moves it by what it costs after tax: the stub's net (or
 * the typed one) plus the estimated difference.
 *
 * A take-home you typed for the paycheck itself (`income.takeHome`, see takehome.js) beats all of it.
 */
export function payFor(date, incomes, payPeriodsPerYear = 24) {
  const income = incomeOn(date, incomes);
  if (!income || !(income.annualGrossCents > 0)) return null;
  const extras = incomeExtras(income, payPeriodsPerYear);
  const taxInputs = {
    annualGrossCents: income.annualGrossCents,
    otherEarningsCents: extras.otherEarningsCents,
    deferralRate: income.deferralRate || 0,
    rothDeferralRate: income.rothDeferralRate || 0,
    otherPreTaxDeductionsCents: extras.preTaxCents,
    afterTaxDeductionsCents: extras.afterTaxCents,
    year: yearOf(date),
    payPeriodsPerYear,
  };
  const own = computePay(taxInputs); // with the salary's own percentages
  const stub = stubTotals(income.stub);
  const typed = Number.isInteger(income.actualTakeHomeCents) && income.actualTakeHomeCents > 0;
  const grossPP = own.perPaycheck.gross;
  const stub401 = stub && (stub.k401.preTax > 0 || stub.k401.roth > 0);
  let preTaxDeferralCents = stub401 ? stub.k401.preTax : own.perPaycheck.deferral;
  let rothDeferralCents = stub401 ? stub.k401.roth : own.perPaycheck.rothDeferral;
  // Employer match is per pay period: min(what you deferred, pre-tax and Roth, matchRate × this period's gross).
  let matchCents = stub && stub.k401.match > 0 ? stub.k401.match : Math.min(preTaxDeferralCents + rothDeferralCents, applyRate(grossPP, income.matchRate || 0));
  const real = stub && stub.net > 0 ? stub.net : typed ? income.actualTakeHomeCents : null;
  let pay = own, takeHomeCents = real ?? own.perPaycheck.takeHome, shownStub = stub;

  const k401Edit = k401On(income, date);
  const netKept = !!k401Edit && real != null && netStays(income, k401Edit);
  if (k401Edit) {
    const amounts = e => k401Amounts(e, stub ? stub.gross : grossPP);
    const k = amounts(k401Edit), before = k401Before(income, k401Edit);
    if (before) ({ preTax: preTaxDeferralCents, roth: rothDeferralCents } = amounts(before));
    const at = (preTaxCents, rothCents) => computePay({ ...taxInputs, k401PerPaycheck: { preTaxCents, rothCents } });
    pay = at(k.preTax, k.roth);
    takeHomeCents = real == null ? pay.perPaycheck.takeHome
      : netKept ? real
      : real + pay.perPaycheck.takeHome - at(preTaxDeferralCents, rothDeferralCents).perPaycheck.takeHome;
    shownStub = stub401 ? stubWithK401(stub, k, takeHomeCents, { netKept }) : netKept ? stub : null;
    preTaxDeferralCents = k.preTax;
    rothDeferralCents = k.roth;
    matchCents = k.match;
  }
  const takeHomeSet = takeHomeOn(income, date);
  if (takeHomeSet) {
    takeHomeCents = takeHomeSet.cents;
    if (shownStub) shownStub = stubWithNet(shownStub, takeHomeCents);
  }
  return {
    income,
    pay,
    extras,
    stub: shownStub,
    takeHomeCents,
    estimatedTakeHomeCents: pay.perPaycheck.takeHome,
    source: takeHomeSet ? 'typed' : real != null ? 'stub' : 'estimate',
    takeHomeSet,
    grossCents: stub ? stub.gross : grossPP,
    k401Edit,
    netKept,
    deferralCents: preTaxDeferralCents + rothDeferralCents,
    preTaxDeferralCents,
    rothDeferralCents,
    matchCents,
  };
}

/** Total 401(k) election on an income, pre-tax + Roth (e.g. 0.15). */
export const totalDeferralRate = income => (income?.deferralRate || 0) + (income?.rothDeferralRate || 0);

/** The phase covering `date`. Past the last phase, the last one keeps applying (flagged as extended). */
export function phaseOn(date, phases) {
  const sorted = [...phases].sort((a, b) => a.startDate.localeCompare(b.startDate));
  const hit = sorted.find(p => p.startDate <= date && date <= p.endDate);
  if (hit) return { phase: hit, extended: false };
  const last = sorted[sorted.length - 1];
  if (last && date > last.endDate) return { phase: last, extended: true };
  return { phase: null, extended: false };
}

/** Phases must tile the timeline: no gaps, no overlaps, start <= end. Returns human-readable problems. */
export function validatePhases(phases) {
  const errs = [];
  const sorted = [...phases].sort((a, b) => a.startDate.localeCompare(b.startDate));
  for (const p of sorted) if (p.startDate > p.endDate) errs.push(`“${p.label}” ends before it starts.`);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1], cur = sorted[i];
    const expected = addDays(prev.endDate, 1);
    if (cur.startDate < expected) errs.push(`“${prev.label}” and “${cur.label}” overlap.`);
    else if (cur.startDate > expected) errs.push(`Gap between “${prev.label}” and “${cur.label}” (${expected} to ${addDays(cur.startDate, -1)}).`);
  }
  return errs;
}

/** What stops a bucket from taking more: a balance target (capped) or an annual limit (limited). */
export function bucketCap(bucket, year, targetOverrides = {}) {
  if (bucket.kind === 'capped') {
    const cents = targetOverrides[bucket.id] ?? bucket.targetCents;
    return Number.isInteger(cents) ? { type: 'target', cents } : null;
  }
  if (bucket.kind === 'limited') {
    const cents = Number.isInteger(bucket.annualLimitCents) ? bucket.annualLimitCents
      : bucket.limitKey ? taxYear(year).limits[bucket.limitKey] : null;
    return Number.isInteger(cents) ? { type: 'limit', cents } : null;
  }
  return null;
}

/** The planned amount for a bucket on paycheck 1 or 2 of the month. */
export function plannedFor(phase, bucketId, index) {
  const a = phase?.amounts?.[bucketId];
  if (!a) return 0;
  return (index === 1 ? a.p1 : a.p2) || 0;
}

/**
 * Allocate one paycheck.
 * @param {object} p
 * @param {number} p.takeHomeCents
 * @param {1|2} p.index paycheck of the month
 * @param {string} p.date ISO date of the paycheck (for annual limits)
 * @param {object[]} p.buckets
 * @param {object|null} p.phase
 * @param {object[]} [p.sweeps] [{ watch, to }]
 * @param {Record<string, number>} [p.balances] current balances, for capped buckets
 * @param {Record<string, number>} [p.ytd] contributions so far this calendar year, for limited buckets
 * @param {Record<string, number>} [p.targetOverrides] e.g. a target raised by a future event
 * @param {{to: string, maxCents: number}} [p.redirect] send up to maxCents of what the residual would
 *   get to another bucket instead (paying for a big expense out of paychecks)
 * @param {{shift: Record<string, number>, heldCents: number}} [p.moved] money moved between months
 *   (see moves.js): changes to the planned amounts, and the cash that stays in checking to match
 */
export function allocatePaycheck({ takeHomeCents, index, date, buckets, phase, sweeps = [], balances = {}, ytd = {}, targetOverrides = {}, extra = {}, redirect = null, moved = null }) {
  const allocatable = buckets.filter(isAllocatable);
  const residuals = allocatable.filter(b => b.isResidual);
  if (residuals.length !== 1) throw new AllocationError('Exactly one bucket must receive the residual.', { residuals: residuals.map(b => b.id) });
  const residual = residuals[0];
  if (residual.kind !== 'investment') throw new AllocationError('The residual bucket must be an investment bucket.', { residual: residual.id });

  const year = yearOf(date);
  const byId = Object.fromEntries(allocatable.map(b => [b.id, b]));
  const amounts = Object.fromEntries(allocatable.map(b => [b.id, 0]));
  const notices = [];

  const room = b => {
    const cap = bucketCap(b, year, targetOverrides);
    if (!cap) return Infinity;
    const used = cap.type === 'target' ? (balances[b.id] || 0) : (ytd[b.id] || 0);
    return Math.max(0, cap.cents - used - amounts[b.id]);
  };

  // Put `cents` into a bucket; anything over its cap follows the bucket's sweep (or falls to the residual).
  const place = (id, cents, seen = new Set()) => {
    if (cents <= 0) return;
    const b = byId[id];
    if (!b || b === residual) return; // the residual takes whatever is left at the end
    const fits = Math.min(cents, room(b));
    amounts[id] += fits;
    const over = cents - fits;
    if (over > 0) {
      const sweep = sweeps.find(s => s.watch === id);
      const dest = sweep && byId[sweep.to] && !seen.has(sweep.to) ? sweep.to : residual.id;
      const cap = bucketCap(b, year, targetOverrides);
      notices.push({ bucketId: id, to: dest, cents: over, reason: cap?.type === 'limit' ? 'limit' : 'target', capCents: cap?.cents });
      seen.add(id);
      place(dest, over, seen);
    }
  };

  const planned = {};
  for (const b of allocatable) {
    if (b === residual) continue;
    planned[b.id] = Math.max(0, plannedFor(phase, b.id, index) + (moved?.shift[b.id] || 0));
    place(b.id, planned[b.id] + (extra[b.id] || 0)); // `extra`: catch-up owed from an earlier paycheck
  }

  const committed = sum(allocatable.filter(b => b !== residual).map(b => amounts[b.id]));
  const heldCents = moved?.heldCents || 0;
  const residualCents = takeHomeCents - heldCents - committed;
  if (residualCents < 0) {
    throw new AllocationError(
      `Targets add up to more than this paycheck by ${((-residualCents) / 100).toFixed(2)}.`,
      { overBy: -residualCents, lines: allocatable.filter(b => amounts[b.id] > 0).map(b => ({ id: b.id, cents: amounts[b.id] })) },
    );
  }
  amounts[residual.id] = residualCents;
  let redirected = 0;
  if (redirect && redirect.maxCents > 0 && byId[redirect.to] && redirect.to !== residual.id) {
    redirected = Math.min(residualCents, redirect.maxCents);
    amounts[residual.id] -= redirected;
    amounts[redirect.to] += redirected;
  }

  const lines = allocatable.map(b => ({
    bucketId: b.id,
    cents: amounts[b.id],
    plannedCents: b === residual ? null : planned[b.id],
    catchUpCents: b === residual ? 0 : extra[b.id] || 0,
    redirectCents: b === residual ? (redirected ? -redirected : 0) : redirect && b.id === redirect.to ? redirected : 0,
    movedCents: moved?.shift[b.id] || 0,
    residual: b === residual,
  }));
  const total = sum(lines.map(l => l.cents));
  if (total + heldCents !== takeHomeCents) throw new AllocationError('Allocation does not balance.', { total, takeHomeCents });
  return { lines, residualBucketId: residual.id, residualCents, heldCents, totalCents: total, notices };
}
