// Pay stub line items, and the per-paycheck extras that feed the take-home estimate.
// Pure functions; every amount is cents per paycheck.
//
// An income can carry three optional lists:
//   earnings:   [{ label, cents }]                 taxable pay on top of salary (an allowance, a stipend)
//   deductions: [{ label, cents, pretax }]         benefits taken from each paycheck; pretax = Section 125/132
//                                                  (medical, dental, vision, FSA/HSA, transit), which lowers
//                                                  Social Security, Medicare and income tax; otherwise after tax
//   stub:       { date, lines: [{ label, cents, group, k401? }] }   a real pay stub, copied line by line
// A $0 deduction is a placeholder you haven't filled in yet: it's kept and shown, and costs nothing.

/** Sections of a pay stub, in the order they're shown. */
export const STUB_GROUPS = ['earnings', 'tax', 'pretax', 'aftertax', 'employer'];
const K401 = ['pretax', 'roth', 'match'];

const isInt = v => Number.isInteger(v);
const label = v => (typeof v === 'string' ? v.trim().slice(0, 60) : '');

/** Valid `earnings` rows: a label and a whole number of cents, zero or more. */
export function cleanEarnings(list) {
  return (Array.isArray(list) ? list : [])
    .filter(x => x && label(x.label) && isInt(x.cents) && x.cents >= 0)
    .map(x => ({ label: label(x.label), cents: x.cents }));
}

/** Valid `deductions` rows. `pretax` defaults to false (after tax). */
export function cleanDeductions(list) {
  return (Array.isArray(list) ? list : [])
    .filter(x => x && label(x.label) && isInt(x.cents) && x.cents >= 0)
    .map(x => ({ label: label(x.label), cents: x.cents, pretax: x.pretax === true }));
}

/** Valid stub lines. A 401(k) tag only sticks to the section it belongs in. */
export function cleanStubLines(list) {
  return (Array.isArray(list) ? list : [])
    .filter(x => x && label(x.label) && isInt(x.cents) && x.cents >= 0 && STUB_GROUPS.includes(x.group))
    .map(x => {
      const k401 = K401.includes(x.k401) && (
        (x.k401 === 'pretax' && x.group === 'pretax') || (x.k401 === 'roth' && x.group === 'aftertax') || (x.k401 === 'match' && x.group === 'employer')
      ) ? x.k401 : undefined;
      return { label: label(x.label), cents: x.cents, group: x.group, ...(k401 ? { k401 } : {}) };
    });
}

/** A stub, cleaned; null unless it has a date and at least one earnings line. */
export function cleanStub(stub) {
  if (!stub || typeof stub !== 'object' || !/^\d{4}-\d{2}-\d{2}$/.test(stub.date || '')) return null;
  const lines = cleanStubLines(stub.lines);
  if (!lines.some(l => l.group === 'earnings' && l.cents > 0)) return null;
  return { date: stub.date, lines };
}

/**
 * What a stub adds up to. Net pay = earnings − taxes − before-tax − after-tax deductions;
 * employer-paid lines (the 401(k) match, life insurance) are shown but never come out of your pay.
 */
export function stubTotals(stub) {
  const s = cleanStub(stub);
  if (!s) return null;
  const by = g => s.lines.filter(l => l.group === g).reduce((a, l) => a + l.cents, 0);
  const tag = t => s.lines.filter(l => l.k401 === t).reduce((a, l) => a + l.cents, 0);
  const gross = by('earnings'), taxes = by('tax'), preTax = by('pretax'), afterTax = by('aftertax');
  return {
    date: s.date,
    lines: s.lines,
    gross, taxes, preTax, afterTax,
    deductions: preTax + afterTax,
    net: gross - taxes - preTax - afterTax,
    employer: by('employer'),
    k401: { preTax: tag('pretax'), roth: tag('roth'), match: tag('match') },
  };
}

/**
 * An income's per-paycheck extras as annual amounts for the tax engine. The older single field
 * `otherPreTaxDeductionsCents` (already annual) is added to the before-tax total.
 */
export function incomeExtras(income, payPeriodsPerYear = 24) {
  const earnings = cleanEarnings(income?.earnings);
  const deductions = cleanDeductions(income?.deductions);
  const sumOf = list => list.reduce((a, x) => a + x.cents, 0);
  const legacy = isInt(income?.otherPreTaxDeductionsCents) && income.otherPreTaxDeductionsCents > 0 ? income.otherPreTaxDeductionsCents : 0;
  return {
    earnings, deductions,
    otherEarningsCents: sumOf(earnings) * payPeriodsPerYear,
    preTaxCents: sumOf(deductions.filter(d => d.pretax)) * payPeriodsPerYear + legacy,
    afterTaxCents: sumOf(deductions.filter(d => !d.pretax)) * payPeriodsPerYear,
    placeholders: deductions.filter(d => d.cents === 0).map(d => d.label),
  };
}
