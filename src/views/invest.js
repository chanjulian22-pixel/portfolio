import { doc, ui, saveUi, save, newId } from '../store.js';
import { meter, stackBar, chart } from '../charts.js';
import { money, compact, shares, pct, fmtDate, fmtMonth, timeAgo, esc, ICON, openSheet, toast, todayISO, view, $ } from '../ui.js';
import { priceOf, prices, accountValue } from '../prices.js';
import { rebalance, sleeveWeights } from '../domain/rebalance.js';
import { dividendsInYear, dividendCheckMonth, divFreq, fundsDue, DEFAULT_DIV_FREQ } from '../domain/dividends.js';
import { applyBuys, undoBuys, applyDividend, undoDividend, accountReturns } from '../domain/holdings.js';
import { parseCents } from '../domain/money.js';
import { addMonths, addDays, monthsBetween, monthEnd } from '../domain/dates.js';
import { openLines } from '../domain/paychecks.js';
import { payrollK401, k401Worth, k401Split, k401InTransit } from '../domain/balances.js';
import { k401StubConflict, useStubK401 } from '../domain/k401accounts.js';
import { bucketColor, notice } from './common.js';

const normTicker = t => { const s = String(t ?? '').trim().toUpperCase().replace(/\s+/g, ''); return /^[A-Z0-9][A-Z0-9.\-]{0,14}$/.test(s) ? s : ''; };
const parseShares = v => { const s = String(v ?? '').replace(/[,\s]/g, ''); return s === '' ? NaN : Number(s); };
const rerender = () => window.dispatchEvent(new Event('ledger:render'));
const FREQ_LABEL = { monthly: 'pays monthly', quarterly: 'pays Mar · Jun · Sep · Dec', none: 'no dividends' };

/** The investment account a bucket's money lands in, when that account tracks holdings. */
export function liveAccountFor(bucketId) {
  const b = doc.config.buckets.find(x => x.id === bucketId);
  const id = b?.account || b?.heldIn;
  const a = id && doc.accounts.find(x => x.id === id);
  return a && a.holdings.length ? a : null;
}

/**
 * A transfer marked as sent, filed under its paycheck. Sent before payday (e.g. buying early on a dip)?
 * It's dated today — when the money actually moved. Money headed to an investment account waits
 * there as cash until you log the buy.
 */
export function addSent(paycheck, bucketId, cents) {
  const today = todayISO();
  const c = { id: newId('c'), bucketId, date: paycheck > today ? today : paycheck, cents, paycheck, at: Date.now() };
  if (liveAccountFor(bucketId)) c.pendingBuy = true;
  doc.contributions.push(c);
  return c;
}

/** Paycheck transfers into this account that haven't gone out yet, or only partly: recent paychecks
 *  and the next few. A buy logged from the account can be paid with one of these. */
function openTransfersInto(m, a) {
  const ids = new Set(m.buckets.filter(b => b.account === a.id || b.heldIn === a.id).map(b => b.id));
  const out = [];
  for (const pd of [...m.recentPaydays, ...m.upcoming.slice(0, 3)]) {
    const plan = m.planFor(pd);
    if (!plan.lines || (pd.date < m.today && (!plan.phase || plan.extended))) continue;
    for (const l of openLines(plan.lines)) if (ids.has(l.bucketId)) out.push({ key: `${pd.date}|${l.bucketId}`, date: pd.date, bucketId: l.bucketId, leftCents: l.leftCents, partial: l.state === 'partial' });
  }
  return out;
}

/** Transfers marked as sent into an account that haven't been logged as buys yet. */
export const pendingBuys = acctId => doc.contributions
  .filter(c => c.pendingBuy && liveAccountFor(c.bucketId)?.id === acctId)
  .sort((x, y) => x.date.localeCompare(y.date));

/** Which side of the 401(k) an account holds: 'pretax' (traditional), 'roth', 'all' when it's one account, or null. */
function k401Side(a) {
  const b = doc.config.buckets.find(x => x.kind === 'pretax');
  return !b || !a ? null : a.id === b.rothAccount ? 'roth' : a.id !== b.account ? null : b.rothAccount ? 'pretax' : 'all';
}
const k401Accounts = () => doc.accounts.filter(k401Side);
const bucketFor = (m, a) => m.buckets.find(b => b.account === a.id || b.rothAccount === a.id);
const acctColor = (a, bucket) => (k401Side(a) === 'roth' ? 'var(--s5)' : bucketColor(bucket)); // same as Roth on the Plan tab

/**
 * A 401(k) account's put in / worth numbers, when they come from paychecks and the values you enter
 * rather than from holdings with live prices or a cost basis.
 */
export function k401For(a, today) {
  const side = k401Side(a);
  if (!side) return null;
  const all = k401Worth({ config: doc.config, snapshots: doc.snapshots, asOf: today });
  const w = { ...all, ...(all.parts[side] || {}), side };
  const held = x => x.holdings.length > 0 || x.cash > 0;
  if (w.enteredByYou || !held(a) || k401Accounts().some(x => held(x) && !accountValue(x, doc.tickerMeta).priced)) return w;
  if (!a.holdings.length || a.holdings.some(h => (side === 'all' && Number.isInteger(h.costCents)) || !priceOf(h.ticker, doc.tickerMeta).manual)) return null;
  // Shares at a price you typed: what your paychecks put in is the cost
  const valueCents = accountValue(a, doc.tickerMeta).cents, gainCents = valueCents - w.putInCents;
  return { ...w, valueCents, sinceCents: 0, gainCents, gainPct: w.putInCents > 0 ? gainCents / w.putInCents : 0, known: true, byShares: true };
}
const hasReturns = (a, today) => (k401For(a, today) ? k401For(a, today).known : a.holdings.length > 0);

/** Your money vs. returns for an account (needs a price and cost basis for every fund, or a 401(k) value you entered). */
export function returnsFor(a, today) {
  const w = k401For(a, today);
  if (w) return { known: w.known, valueCents: w.valueCents, investedCents: w.putInCents, gainCents: w.gainCents, returnCents: w.gainCents, returnPct: w.gainPct, incomeCents: 0 };
  const positions = a.holdings.filter(h => h.shares > 0).map(h => {
    const p = priceOf(h.ticker, doc.tickerMeta);
    return { ticker: h.ticker, valueCents: p ? Math.round(h.shares * p.cents) : NaN, costCents: h.costCents };
  });
  const pending = pendingBuys(a.id).filter(c => c.date <= today).reduce((s, c) => s + c.cents, 0);
  const income = (a.incomeCents || 0) + (doc.dividends || []).filter(d => d.accountId === a.id).reduce((s, d) => s + d.cents, 0);
  return accountReturns({ positions, otherCents: (a.cash || 0) + pending, incomeCents: income });
}

/** This month's dividend check, while it's open (the 28th through the 10th) and not done yet. */
export function dividendCheck(m) {
  const month = dividendCheckMonth(m.today);
  if (!month || doc.dividendChecks?.[month]) return null;
  const funds = fundsDue({ accounts: doc.accounts, tickerMeta: doc.tickerMeta, month });
  return funds.length ? { month, funds } : null;
}

/** Remove a sent transfer, undoing any buys logged against it. */
export function removeContribution(c) {
  if (c.buyIds?.length) {
    const buys = doc.purchases.filter(p => c.buyIds.includes(p.id));
    const a = doc.accounts.find(x => x.id === buys[0]?.accountId);
    if (a) {
      const r = undoBuys({ holdings: a.holdings, cash: a.cash, buys, cashDeltaCents: c.cashDeltaCents, leftoverCents: c.leftoverCents || 0 });
      a.holdings = r.holdings;
      a.cash = r.cash;
    }
    doc.purchases = doc.purchases.filter(p => !c.buyIds.includes(p.id));
  }
  doc.contributions = doc.contributions.filter(x => x !== c);
}

export function investView(m) {
  const liveAccts = doc.accounts.map(a => ({ a, v: m.accountValues[a.id], bucket: bucketFor(m, a) }));
  const day = liveAccts.reduce((s, x) => s + (x.v.hasPositions ? x.v.dayCents : 0), 0);
  const base = m.nw.invested - day;
  const year = Number(m.today.slice(0, 4));
  const divYear = dividendsInYear(doc.dividends, year);
  // Put in vs returns, across every account where it's known
  const rets = doc.accounts.filter(a => hasReturns(a, m.today)).map(a => returnsFor(a, m.today));
  const knownRets = rets.filter(r => r.known);
  const totIn = knownRets.reduce((s, r) => s + r.investedCents, 0);
  const totRet = knownRets.reduce((s, r) => s + r.returnCents, 0);
  let html = `<section class="hero">
    <div class="eyebrow">Invested</div>
    <div class="hero-value">${money(m.nw.invested)}</div>
    <div class="hero-sub">${day ? `<span class="delta ${day >= 0 ? 'good' : 'bad'}">${day >= 0 ? ICON.up : ICON.down}${money(Math.abs(day))} (${pct(base > 0 ? Math.abs(day) / base : 0, 2)})</span><span>today</span>` : ''}
      ${divYear ? `<span>· ${money(divYear)} dividends in ${year}</span>` : ''}
      <span class="muted small">${prices.refreshing ? 'Updating prices…' : m.quoteTime ? `Prices as of ${new Date(m.quoteTime * 1000).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}${prices.lastRefresh ? ` · ${timeAgo(prices.lastRefresh)}` : ''}` : ''}</span></div>
  </section>`;
  html += goalCard(m);
  html += insightsCard(m);
  html += accountValuesCard(m);
  if (knownRets.length) {
    const byAcct = doc.accounts.filter(a => hasReturns(a, m.today)).map(a => ({ a, r: returnsFor(a, m.today) })).filter(x => x.r.known);
    html += `<div class="card">
      <div class="card-h"><h2>Your money vs. returns</h2><span class="small muted">${knownRets.length < rets.length ? `${knownRets.length} of ${rets.length} accounts` : 'all accounts'}</span></div>
      <div class="tiles" style="margin-bottom:4px">
        <div class="tile" style="box-shadow:none;background:var(--surface-2)"><div class="tile-label"><span class="dot" style="background:var(--s1)"></span>You put in</div><div class="tile-value">${money(totIn, { whole: true })}</div></div>
        <div class="tile" style="box-shadow:none;background:var(--surface-2)"><div class="tile-label"><span class="dot" style="background:var(--s3)"></span>Returns</div><div class="tile-value ${totRet >= 0 ? 'good' : 'bad'}">${money(totRet, { whole: true, sign: true })}</div><div class="tile-note">${pct(totIn > 0 ? totRet / totIn : 0, 1, { sign: true })} overall</div></div>
      </div>
      <div class="between mt16" style="margin-bottom:2px"><span style="font-weight:650">By account</span>
        <span class="chart-legend" style="margin:0"><span><i class="box" style="background:var(--s1)"></i>Put in</span><span><i class="box" style="background:var(--s3)"></i>Returns</span></span></div>
      ${accountBars(byAcct)}
      <div style="font-weight:650;margin:14px 0 8px">Over time</div>
      ${historyChart(m, totIn, totRet, knownRets.length === rets.length)}
      ${knownRets.length < rets.length ? '<p class="note mt12" style="margin-bottom:0">Add cost basis on the other accounts to include them.</p>' : ''}
    </div>`;
  }
  if (!prices.key) html += notice({ icon: ICON.info, text: '<strong>Connect live prices.</strong> Add your free Finnhub API key to value your holdings.', actions: '<button class="btn small primary" data-action="settings-prices">Add key</button>' });
  else if (prices.keyRejected) html += notice({ icon: ICON.alert, text: 'Finnhub rejected your API key.', actions: '<button class="btn small" data-action="settings-prices">Check key</button>' });
  const check = dividendCheck(m);
  if (check) html += notice({ icon: ICON.coins, text: `<strong>Dividend check for ${esc(fmtMonth(check.month, { year: false }))}.</strong> ${esc(check.funds.map(f => f.ticker).join(', '))} paid this month — log the reinvestments from your Schwab receipts.`, actions: `<button class="btn small primary" data-action="dividend-check" data-month="${check.month}">Log dividends</button>` });

  const conflict = k401Notice();
  for (const { a, v, bucket } of liveAccts) html += (a === k401Accounts()[0] ? conflict : '') + accountCard(m, a, v, bucket);
  html += `<button class="btn block" data-action="add-account">${ICON.plus}Add account</button>`;
  return { title: 'Invest', html, refresh: true };
}

function accountCard(m, a, v, bucket) {
  const bal = bucket ? m.balances[bucket.id] : null;
  const k401 = k401For(a, m.today);
  const usesLive = v.hasPositions && !k401;
  const pending = pendingBuys(a.id);
  const pendingTotal = pending.filter(c => c.date <= m.today).reduce((s, c) => s + c.cents, 0); // same rule as net worth
  const value = k401 ? k401.valueCents : usesLive ? v.cents + pendingTotal : bal?.cents ?? 0;
  const rows = a.holdings.map(h => {
    const p = priceOf(h.ticker, doc.tickerMeta);
    return { h, p, value: p ? Math.round(h.shares * p.cents) : null };
  }).sort((x, y) => (y.value ?? -1) - (x.value ?? -1));
  const limitLine = bucket && bucket.kind === 'limited' ? (() => {
    const g = m.goals().find(g => g.bucket.id === bucket.id);
    return g ? `<div class="mt12">${meter(g.current / g.target, { color: bucketColor(bucket), thin: true })}<div class="meter-legend"><span>${g.year} contributions ${money(g.current, { whole: true })} of ${money(g.target, { whole: true })}</span><span>${g.eta === 'done' ? 'Maxed ✓' : `${money(g.target - g.current, { whole: true })} left`}</span></div></div>` : '';
  })() : '';

  let html = `<div class="card flush">
    <div class="card-h" style="align-items:center">
      <div class="row-flex" style="gap:8px">${bucket ? `<span class="dot" style="background:${acctColor(a, bucket)}"></span>` : ''}<h2>${esc(a.name)}</h2></div>
      <button class="link" data-action="edit-account" data-id="${esc(a.id)}">Edit${ICON.chevR}</button>
    </div>
    <div style="padding:0 18px 6px">
      <div class="between" style="align-items:flex-end"><div class="big">${money(value)}</div>
        ${usesLive && v.dayCents ? `<span class="delta ${v.dayCents >= 0 ? 'good' : 'bad'} small">${v.dayCents >= 0 ? ICON.up : ICON.down}${money(Math.abs(v.dayCents))}</span>` : ''}</div>
      <div class="small muted">${k401 ? k401Line(k401) : usesLive ? (bucket ? `Live value · counts as ${esc(bucket.label)}${bal?.carvedCents ? ` (${money(bal.cents)} after ${money(bal.carvedCents)} for ${esc(bal.carvedFor.map(id => m.bucketById[id]?.label).join(', '))})` : ''}` : 'Live value · not linked to a bucket, so not in net worth') : bal ? (bal.source === 'none' ? 'No balance yet — add holdings for a live value' : `From your last balance${bal.snapshotDate ? ` (${esc(fmtDate(bal.snapshotDate))})` : ''} + transfers since — add holdings for a live value`) : 'Add holdings to value this account'}</div>
      ${limitLine}
      ${k401 ? k401Block(k401) : rows.length ? returnsBlock(m, a) : ''}
    </div>`;
  if (rows.length) {
    html += `<div class="rows plain" style="margin:0">${rows.map(({ h, p, value: hv }) => {
      if (k401 && oneFund()) return k401Row(k401, h);
      const label = doc.tickerMeta[h.ticker]?.label;
      return `<button class="row" data-action="edit-holding" data-acct="${esc(a.id)}" data-ticker="${esc(h.ticker)}">
        <span class="row-main"><span class="row-title" style="display:block">${esc(h.ticker)}${label ? ` <span class="muted" style="font-weight:400">${esc(label)}</span>` : ''}</span>
          <span class="row-sub" style="display:block">${shares(h.shares)} sh${p ? ` × ${money(p.cents, { mask: false })}` : ''}</span></span>
        <span class="row-end">${p && Number.isInteger(h.costCents) ? `<span class="v" style="display:block">${money(hv)}</span><span class="s" style="display:block;color:var(--${hv - h.costCents >= 0 ? 'good' : 'bad'})">${money(hv - h.costCents, { sign: true })} (${pct(h.costCents > 0 ? (hv - h.costCents) / h.costCents : 0, 1, { sign: true })})</span>`
          : p ? `<span class="v" style="display:block">${money(hv)}</span><span class="s" style="display:block;${p.live ? `color:var(--${p.changeCents >= 0 ? 'good' : 'bad'})` : ''}">${p.live ? pct(p.changePct, 2, { sign: true }) + ' today' : 'manual price'}</span>`
          : `<span class="v muted" style="display:block">—</span><span class="s" style="display:block">${prices.refreshing ? 'loading' : 'no price'}</span>`}</span>
      </button>`;
    }).join('')}
    ${a.cash ? `<button class="row" data-action="edit-cash" data-acct="${esc(a.id)}"><span class="row-main"><span class="row-title" style="display:block">Cash</span><span class="row-sub" style="display:block">not invested yet</span></span><span class="row-end"><span class="v">${money(a.cash)}</span></span></button>` : ''}
    ${pending.map(c => `<button class="row" data-action="log-buy" data-acct="${esc(a.id)}" data-contrib="${esc(c.id)}">
      <span class="row-main"><span class="row-title" style="display:block">Waiting to be logged</span><span class="row-sub" style="display:block">${esc(fmtDate(c.date))} transfer to ${esc(m.bucketById[c.bucketId]?.label)}</span></span>
      <span class="row-end"><span class="v" style="display:block">${money(c.cents)}</span><span class="s" style="display:block;color:var(--ink)">Log buy ›</span></span>
    </button>`).join('')}
    ${historyRow(m, a)}
    </div>`;
  }
  if (k401) html += `<div style="padding:8px 18px 12px;display:flex;gap:8px"><button class="btn small${k401.known ? '' : ' primary'}" data-action="k401-value">${oneFund() ? (k401.known ? 'Update value or shares' : 'Enter value and shares') : k401.known ? 'Update value' : 'Enter its value'}</button>${oneFund() ? '' : `<button class="btn small" data-action="add-holding" data-acct="${esc(a.id)}">${ICON.plus}Holding</button>`}</div>`;
  else html += rows.length
    ? `<div style="padding:8px 18px 12px;display:flex;gap:8px;flex-wrap:wrap"><button class="btn small" data-action="log-buy" data-acct="${esc(a.id)}">${ICON.plus}Buy</button><button class="btn small" data-action="log-dividend" data-acct="${esc(a.id)}">${ICON.plus}Dividend</button><button class="btn small" data-action="add-holding" data-acct="${esc(a.id)}">${ICON.plus}Fund</button></div>`
    : `<div style="padding:8px 18px 12px;display:flex;gap:8px"><button class="btn small" data-action="add-holding" data-acct="${esc(a.id)}">${ICON.plus}Holding</button>${a.cash ? '' : `<button class="btn small" data-action="edit-cash" data-acct="${esc(a.id)}">${ICON.plus}Cash</button>`}</div>`;

  if (a.targets?.length) {
    const positions = rows.filter(r => r.value != null).map(r => ({ ticker: r.h.ticker, valueCents: r.value }));
    const w = sleeveWeights({ positions, sleeves: a.targets });
    html += `<div style="padding:4px 18px 8px;border-top:1px solid var(--hairline)">
      <div class="between" style="padding:12px 0 6px"><span style="font-weight:650">Target mix</span><span class="small muted">bar = now · tick = target</span></div>
      ${w.map(s => `<div style="padding:6px 0">
        <div class="between small" style="margin-bottom:6px"><span style="font-size:14.5px">${esc(s.label)} <span class="muted">${esc(s.tickers.join(' + '))}</span></span>
        <span class="num ink2">${positions.length ? pct(s.currentPct, 1) : '—'} <span class="muted">/ ${pct(s.targetPct, 0)}</span></span></div>
        ${meter(s.currentPct, { color: 'var(--s1)', pace: s.targetPct, thin: true })}
      </div>`).join('')}
      ${rebalanceBox(m, a, positions, bucket)}
    </div>`;
  }
  return html + '</div>';
}

// ---------------------------------------------------------------- 401(k): put in vs. worth
const gainText = w => `<span class="${w.gainCents >= 0 ? 'good' : 'bad'}">${money(w.gainCents, { sign: true })} (${pct(w.gainPct, 2, { sign: true })})</span>`;

const PUT_IN = { all: 'Your contributions and the match', pretax: 'Your before-tax contributions and the match', roth: 'Your Roth contributions' };

/** Whether the 401(k) is in a single fund (or none yet), so one set of shares per account covers it. */
const oneFund = () => { const all = k401Accounts(); return all.every(a => a.holdings.length <= 1 && !a.cash) && new Set(all.flatMap(a => a.holdings.map(h => h.ticker))).size <= 1; };
/** The last value entered together with shares: it gives the price of one share that day. */
const lastPriced = () => doc.snapshots.filter(s => s.price > 0 && s.bucketId === doc.config.buckets.find(b => b.kind === 'pretax')?.id)
  .sort((x, y) => x.date.localeCompare(y.date) || (x.at || 0) - (y.at || 0)).pop() || null;
const shares6 = n => (view.hidden ? shares(n) : String(Math.round(n * 1e6) / 1e6)); // 401(k) sites count to six decimals
const perShare = p => money(Math.round(p * 100), { mask: false });

function k401Row(w, h) {
  const now = w.snap?.price > 0 ? w.snap : null, last = now || lastPriced(), typed = w.byShares && priceOf(h.ticker, doc.tickerMeta);
  const label = doc.tickerMeta[h.ticker]?.label;
  const [sub, v, s] = now ? [` × ${perShare(now.price)}`, money(w.baseCents), `on ${fmtDate(now.date)}`]
    : typed ? [` × ${perShare(typed.cents / 100)}`, money(w.valueCents), 'manual price']
    : last ? [` on ${fmtDate(last.date)}`, '—', 'update shares'] : ['', '—', 'enter its value'];
  return `<button class="row" data-action="k401-value"><span class="row-main"><span class="row-title" style="display:block">${esc(h.ticker)}${label ? ` <span class="muted" style="font-weight:400">${esc(label)}</span>` : ''}</span>
      <span class="row-sub" style="display:block">${shares6(h.shares)} sh${esc(sub)}</span></span>
    <span class="row-end"><span class="v${v === '—' ? ' muted' : ''}" style="display:block">${v}</span><span class="s" style="display:block">${esc(s)}</span></span></button>`;
}

/** Your real pay stub says something else than the contributions you typed for the same paycheck. */
function k401Notice() {
  const c = k401StubConflict(doc.config.incomes);
  if (!c || doc.dismissed.includes(`k401stub:${c.date}`)) return '';
  const say = x => `${money(x.preTax)} before tax, ${money(x.match)} match and ${money(x.roth)} Roth`;
  return notice({ icon: ICON.alert, text: `<strong>Your 401(k) contributions don’t match your ${esc(fmtDate(c.date))} pay stub.</strong> You typed ${say(c.edit)}. The pay stub says ${say(c.stub)}. This decides what each account below shows as put in.`,
    actions: `<button class="btn small primary" data-action="k401-use-stub" data-date="${c.date}">Use the pay stub</button> <button class="btn small" data-action="dismiss-todo" data-id="k401stub:${c.date}">Keep mine</button>` });
}

function k401Line(w) {
  if (!w.known) return w.putInCents ? `${PUT_IN[w.side]} so far, from your paychecks. Enter what it’s worth to see your gain.` : 'Fills in from your paychecks.';
  if (w.byShares) return 'Your shares at the price you entered';
  return w.sinceCents ? `${money(w.baseCents)} on ${esc(fmtDate(w.snap.date))} + ${money(w.sinceCents)} put in since` : `Worth this on ${esc(fmtDate(w.snap.date))}`;
}

function k401Block(w) {
  if (!w.known) return '';
  return `<div class="mt12">${splitBar(w.putInCents, w.gainCents)}
    <div class="meter-legend"><span class="row-flex" style="gap:6px"><span class="dot" style="background:var(--s1)"></span>Put in ${money(w.putInCents)}</span>
      <span class="row-flex" style="gap:6px;font-weight:600"><span class="dot" style="background:var(--s3)"></span>${gainText(w)}</span></div>
    <div class="small muted mt8">Put in: ${w.side === 'pretax' && w.matchCents ? `${money(w.putInCents - w.matchCents)} before tax + ${money(w.matchCents)} match` : PUT_IN[w.side].replace('Your', 'your')}, from your paychecks.</div>
    ${w.side !== 'all' && w.estimated && !w.byShares ? '<div class="small muted mt8">An estimate: the total is divided by what went into each account. Enter your shares to make it exact.</div>' : ''}
  </div>`;
}

/**
 * Enter what the 401(k) is worth now: one total for both accounts, and the shares each contribution
 * bought, the way a 401(k) site lists them (before tax, match, Roth). They add to the ones you have,
 * divide the total, and give the fund's price, since a 401(k) fund often has no live one. What you put
 * in is never typed here: it comes from your paychecks, and the difference is the gain. A contribution
 * that hasn't arrived yet stays on top.
 */
export function openK401ValueSheet(m) {
  const w = k401Worth({ config: doc.config, snapshots: doc.snapshots, asOf: m.today });
  if (!w) return;
  const recent = k401InTransit({ config: doc.config, asOf: m.today });
  const plain = c => money(c, { mask: false });
  const gain = (g, put, digits = 2) => `${money(g, { sign: true, mask: false })}${put > 0 ? ` (${pct(g / put, digits, { sign: true })})` : ''}`;
  const row = e => `<div class="row"><span class="row-main"><span class="row-title" style="display:block">${esc(fmtDate(e.date, { year: true }))}</span><span class="row-sub" style="display:block">${plain(e.putInCents)} put in</span></span>
    <span class="row-end"><span class="v" style="display:block">${plain(e.cents)}</span><span class="s" style="display:block;color:var(--${e.gainCents >= 0 ? 'good' : 'bad'})">${gain(e.gainCents, e.putInCents, 1)}</span></span>
    <button type="button" class="icon-btn" data-del="${esc(e.id)}" aria-label="Delete the ${esc(fmtDate(e.date))} value" style="width:32px;height:32px;color:var(--muted)">${ICON.x}</button></div>`;

  // The accounts to give shares for, unless they hold several funds (those keep their own rows)
  const accts = oneFund() ? k401Accounts().map(a => ({ a, side: k401Side(a) })) : [];
  const two = accts.length === 2;
  const held = accts.flatMap(x => x.a.holdings)[0];
  const priced = lastPriced();
  const sources = !accts.length ? [] : [['pretax', 'Before tax'], ['match', 'Match'], ...(two ? [['roth', 'Roth']] : [])]
    .map(([key, label]) => ({ key, label, side: key === 'roth' ? 'roth' : accts[0].side }));
  let fresh = false; // "Start over": what you type replaces the shares you have
  const have = x => (fresh ? 0 : x.a.holdings[0]?.shares || 0);
  const keepTotal = w.known && w.enteredByYou && w.sinceCents === 0; // a blank total means the last one still stands
  openSheet({
    title: '401(k) value', submitLabel: 'Save',
    body: `
      <label class="field"><span>${two ? 'What both accounts are worth together today ($)' : 'What the whole account is worth today ($)'}</span><input name="value" inputmode="decimal" autocomplete="off" placeholder="${(w.valueCents / 100).toFixed(2)}">
        ${keepTotal ? `<div class="hint">Leave it blank to keep ${plain(w.valueCents)} from ${esc(fmtDate(w.snap.date))}.</div>` : ''}</label>
      ${recent ? `<div class="group-h" style="margin-top:4px">Is the ${esc(fmtDate(recent.date))} contribution in it yet?</div>
      <div class="seg" id="v-in"><button type="button" data-in="1">Yes</button><button type="button" data-in="0">Not yet</button></div>
      <p class="note" id="v-in-hint" style="margin:8px 4px 14px"></p>` : ''}
      ${sources.length ? `<div class="group-h" style="margin-top:4px">Shares</div>
      <label class="field"><span>Fund</span><input name="fund" autocapitalize="characters" autocorrect="off" autocomplete="off" spellcheck="false" maxlength="15" placeholder="Ticker" value="${esc(held?.ticker || '')}"></label>
      <div style="display:grid;grid-template-columns:repeat(${sources.length},1fr);gap:10px">${sources.map(s => `<label class="field"><span>${s.label}</span><input name="sh_${s.key}" inputmode="decimal" autocomplete="off" placeholder="0.000000"></label>`).join('')}</div>
      <div class="note" id="v-have" style="margin:-4px 4px 14px"></div>` : ''}
      <div class="card" style="padding:14px 16px" id="v-sum"></div>
      <p class="err" id="v-err"></p>
      <p class="note">What you put in comes from your paychecks. If the percentage doesn’t match your 401(k) site, check the amounts under Plan → 401(k) → Edit.</p>
      ${w.entries.length ? `<div class="group-h">Values you entered</div><div class="card flush"><div class="rows plain" style="margin:0">${w.entries.slice(0, 12).map(row).join('')}</div></div>` : ''}`,
    onMount: (root, sheet) => {
      const f = sheet.form.elements;
      let picked = null; // until you say, guess from which total the value is closer to
      const sync = () => {
        const r = sheet.form.read = read(f, picked);
        root.querySelectorAll('[data-in]').forEach(b => b.classList.toggle('on', (b.dataset.in === '1') === r.isIn));
        if (recent) $('#v-in-hint', root).textContent = r.isIn ? 'The value already counts it.' : `Ledger adds its ${plain(recent.cents)} on top until your next value.`;
        const line = (label, cents, put) => `<div class="between mt8"><span class="small muted">${label}</span><span class="num"><strong>${cents == null ? '—' : plain(cents)}</strong>${cents == null ? '' : ` <span class="small ${cents - put >= 0 ? 'good' : 'bad'}">${gain(cents - put, put)}</span>`}</span></div>`;
        $('#v-sum', root).innerHTML = `<div class="between"><span class="small muted">You and the match put in</span><strong class="num">${plain(both(r.put))}</strong></div>
          ${line('Worth', r.ok ? r.cents : null, both(r.put))}${two && r.ok && !r.shareError ? line('Traditional', r.parts.pretax, r.put.pretax) + line('Roth', r.parts.roth, r.put.roth) : ''}
          ${r.ok && r.price ? `<div class="between mt8"><span class="small muted">${esc(r.fund || 'Fund')} price</span><span class="num">${perShare(r.price)} a share</span></div>` : ''}${r.ok && r.price && r.jump ? `<div class="small mt8" style="color:var(--ink-2)">That’s ${pct(r.jump, 0, { sign: true })} from the ${perShare(priced.price)} on ${esc(fmtDate(priced.date))}. Check that every contribution’s shares are in.</div>` : ''}`;
        if (sources.length) {
          const own = accts.map(x => `${shares6(have(x))}${two ? (x.side === 'roth' ? ' Roth' : ' traditional') : ''}`).join(' and ');
          $('#v-have', root).innerHTML = !held || fresh ? `Enter ${fresh ? 'all the shares you own' : 'the shares your contributions bought'}, from your 401(k) site’s transaction history.${two ? ' The match counts as traditional.' : ''}`
            : `You have ${own}. New shares are added to these. <button type="button" class="link" id="v-fresh" style="display:inline;font-size:inherit">Start over</button>`;
        }
        $('#v-err', root).textContent = '';
      };
      root.addEventListener('input', sync);
      root.addEventListener('click', e => {
        if (e.target.closest('#v-fresh')) { fresh = true; sync(); f.sh_pretax.focus(); return; }
        const v = e.target.closest('[data-in]')?.dataset.in;
        if (v != null && e.target.closest('#v-in')) { picked = v === '1'; sync(); }
        const del = e.target.closest('[data-del]')?.dataset.del;
        if (del && confirm('Delete this value?')) {
          doc.snapshots = doc.snapshots.filter(s => s.id !== del);
          save(); sheet.close(); toast('Value deleted'); rerender();
        }
      });
      sync();
    },
    onSubmit: form => {
      const r = form.read;
      const err = msg => { $('#v-err', form).textContent = msg; return false; };
      if (!r.ok) return err(`Enter the ${two ? 'two accounts’' : 'account’s'} total from your 401(k) site.`);
      if (r.shareError) return err(r.shareError);
      if (accts.length && f(form, 'fund').trim() && !r.fund) return err('Check the fund’s ticker: letters and numbers only.');
      if (r.shares && !r.fund) return err('Enter the fund’s ticker for those shares.');
      const entry = { cents: r.cents, ...(r.price ? { price: r.price, ...(two ? { roth: r.parts.roth } : {}) } : {}) }; // without shares the split stays an estimate
      if (r.kept) {
        const { roth, price, ...old } = w.snap;
        doc.snapshots = doc.snapshots.map(s => (s === w.snap ? { ...old, ...entry } : s));
      } else {
        doc.snapshots = doc.snapshots.filter(s => !(s.bucketId === w.bucketId && s.date === m.today && s.through)); // one a day: the last one wins
        doc.snapshots.push({ id: newId('s'), bucketId: w.bucketId, date: m.today, through: r.through, at: Date.now(), ...entry });
      }
      saveShares(r);
      save(); toast('401(k) saved'); rerender();
    },
  });

  function f(form, name) { return form.elements[name]?.value ?? ''; }

  /** What the form says: the total, how it divides, and what had gone in by then. */
  function read(fields, picked) {
    const raw = fields.value.value.trim(), typed = parseCents(raw);
    const kept = !raw && keepTotal;
    const cents = kept ? w.snap.cents : typed;
    const ok = kept || (raw !== '' && Number.isFinite(typed) && typed >= 0);
    const near = c => Math.abs(cents - c);
    const isIn = !recent || (picked ?? (!raw || !ok || near(w.valueCents) <= near(w.valueCents - recent.cents)));
    const through = kept ? w.snap.through : isIn ? m.today : addDays(recent.date, -1);
    const late = payrollK401(doc.config.incomes, through, m.today, m.periods);
    const put = { pretax: w.parts.pretax.putInCents - (late.deferral - late.roth + late.match), roth: w.parts.roth.putInCents - late.roth };
    // New shares: all or none, so a side can't be forgotten
    const given = sources.map(s => ({ ...s, raw: fields['sh_' + s.key].value.trim() })), typedAny = given.some(g => g.raw);
    const bought = given.map(g => (g.raw ? parseShares(g.raw) : 0));
    const shareError = !typedAny ? '' : bought.some(n => !Number.isFinite(n) || n < 0) ? 'Shares should be a number, like 0.512345.'
      : given.some(g => !g.raw) ? `Enter the shares for ${two ? 'all three' : 'both'} (0 if there were none), or leave them blank.` : '';
    // Without new ones, the shares you have still hold unless money has gone in since you gave them
    const missed = priced ? payrollK401(doc.config.incomes, priced.through || priced.date, through, m.periods).deferral > 0 : false;
    let shares = shareError || !accts.length || (!typedAny && (missed || fresh)) ? null
      : Object.fromEntries(accts.map(x => [x.side, Math.round((have(x) + given.reduce((s, g, i) => s + (g.side === x.side ? bought[i] : 0), 0)) * 1e6) / 1e6]));
    if (shares && !Object.values(shares).some(n => n > 0)) shares = null;
    const total = shares ? Object.values(shares).reduce((s, x) => s + x, 0) : 0;
    const parts = ok ? k401Split({ config: doc.config, snapshots: doc.snapshots, asOf: m.today, cents, through, shares: two ? shares : null }) : null;
    const price = ok && total > 0 && cents > 0 ? cents / 100 / total : 0;
    const jump = price && priced && Math.abs(price / priced.price - 1) > 0.15 ? price / priced.price - 1 : 0; // likely missing or mistyped shares
    return { ok, kept, cents, isIn, through, put, shares, shareError, parts, price, jump, fund: accts.length ? normTicker(fields.fund.value) : '' };
  }

  function saveShares(r) {
    for (const { a, side } of accts) {
      if (fresh && !r.shares) a.holdings = [];
      else if (r.shares) a.holdings = r.shares[side] > 0 ? [{ ...a.holdings[0], ticker: r.fund, shares: r.shares[side] }] : [];
      else if (r.fund) a.holdings = a.holdings.map(h => ({ ...h, ticker: r.fund }));
    }
    if (!r.shares && held && r.fund && r.fund !== held.ticker) doc.tickerMeta[r.fund] = { ...doc.tickerMeta[held.ticker], ...doc.tickerMeta[r.fund] };
    // The price goes with the shares; the fund pays no dividends to log, they're in its price
    if (r.price) doc.tickerMeta[r.fund] = { divFreq: 'none', ...doc.tickerMeta[r.fund], manual: Math.round(r.price * 1e4) / 1e4 };
  }
}
const both = p => p.pretax + p.roth;

// ---------------------------------------------------------------- road to the goal
const equityIds = m => m.buckets.filter(b => b.assetClass === 'equity').map(b => b.id);
const sumOf = (ids, obj) => ids.reduce((s, id) => s + (obj?.[id] || 0), 0);
function inWords(months) {
  if (months <= 0) return 'this month';
  const y = Math.floor(months / 12), mo = months % 12;
  return `in ${y ? `${y} yr${mo ? ' ' : ''}` : ''}${mo ? `${mo} mo` : ''}`;
}

/** Progress to an invested-money goal ($100K by default): where you are, the path so far, and the plan's path to it. */
function goalCard(m) {
  const goal = doc.config.investGoalCents || 10000000;
  const ids = equityIds(m);
  const inv = m.nw.invested;
  const proj = m.projection(120);
  const hit = proj?.points.find(p => sumOf(ids, p.byBucket) >= goal);
  const hitNoGrowth = proj?.points.find(p => sumOf(ids, p.principalByBucket) >= goal);
  const reached = inv >= goal;
  const end = hit ? [addMonths(hit.date, 3), addMonths(m.today, 12)].sort().pop() : addMonths(m.today, 60);
  const actual = [...doc.history.filter(h => h.date < m.today && h.byBucket).map(h => ({ x: h.date, y: sumOf(ids, h.byBucket) })), { x: m.today, y: inv }];
  const projected = proj && !reached ? [{ x: m.today, y: inv }, ...proj.points.filter(p => p.date > m.today && p.date <= end).map(p => ({ x: p.date, y: sumOf(ids, p.byBucket) }))] : [];
  const label = compact(goal, { mask: false });
  return `<div class="card">
    <div class="card-h"><h2>Road to ${esc(label)}</h2><button class="link" data-action="edit-invest-goal">Edit goal${ICON.chevR}</button></div>
    <div class="between" style="align-items:flex-end;margin-bottom:10px">
      <div><div class="big">${pct(Math.min(1, inv / goal), 1)}</div><div class="small ink2">of ${esc(label)} invested</div></div>
      ${reached ? `<span class="pill good">${ICON.check}Reached</span>` : hit ? `<span class="pill">${ICON.flag}~${esc(fmtMonth(hit.date.slice(0, 7), { short: true }))}</span>` : ''}
    </div>
    ${meter(inv / goal, { color: 'var(--s1)' })}
    <div class="meter-legend"><span>${money(inv, { whole: true })} invested</span><span>${reached ? 'Goal reached' : `${money(goal - inv, { whole: true })} to go`}</span></div>
    ${actual.length + projected.length > 2 ? `<div class="mt16">${chart({
      type: 'lines', height: 170, yZero: true, label: `Invested money over time and the plan's path to ${label}`,
      todayX: projected.length ? m.today : null,
      refLine: { y: goal, label: `${label} goal` },
      series: [
        { key: 'actual', label: 'Invested', color: 'var(--s1)', area: true, points: actual, endDot: m.today },
        { key: 'plan', label: 'On plan', color: 'var(--s1)', dashed: true, points: projected },
      ],
      marks: hit && hit.date <= end ? [{ x: hit.date }] : [],
      tooltip: ({ x, values }) => `<b>${esc(money(values[0].y, { whole: true }))}</b>${esc(fmtDate(x, { year: true }))}${x > m.today ? ' · on plan' : ''}`,
    })}</div>
    <div class="chart-legend"><span><i style="background:var(--s1)"></i>Invested</span>${projected.length ? '<span><i class="dash" style="color:var(--s1)"></i>On plan</span>' : ''}<span><i style="background:var(--ink-2)"></i>Goal</span></div>` : ''}
    ${!reached && hit ? `<p class="note mt12" style="margin-bottom:0">On your plan you reach ${esc(label)} around <strong class="ink2">${esc(fmtMonth(hit.date.slice(0, 7)))}</strong> (${esc(inWords(monthsBetween(m.today, hit.date)))})${hitNoGrowth ? `. From contributions alone, with no market growth, around ${esc(fmtMonth(hitNoGrowth.date.slice(0, 7)))}` : ''}.</p>` : ''}
    <p class="note" style="margin:6px 0 0">Counts ${esc(m.buckets.filter(b => b.assetClass === 'equity').map(b => b.label).join(', '))}.</p>
  </div>`;
}

// ---------------------------------------------------------------- key insights
function insightsCard(m) {
  const ids = equityIds(m);
  const idSet = new Set(ids);
  const year = m.today.slice(0, 4);
  // What the plan puts into investments over the next 12 months (incl. 401(k) deferral + match)
  const proj = m.projection(24);
  const horizon = addMonths(m.today, 12);
  let next12 = 0;
  for (const p of proj?.paychecks || []) {
    if (p.date > horizon) continue;
    for (const l of p.lines) if (idSet.has(l.bucketId)) next12 += l.cents;
    next12 += (p.deferralCents || 0) + (p.matchCents || 0);
  }
  const pace = Math.round(next12 / 12);
  // What the market adds per month at each bucket's expected return
  const growthMo = m.buckets.filter(b => idSet.has(b.id)).reduce((s, b) => s + Math.round((m.balances[b.id]?.cents || 0) * (Math.pow(1 + (b.expectedAnnualReturn || 0), 1 / 12) - 1)), 0);
  // Put in this year: transfers to investment buckets + 401(k) payroll
  let inYear = 0;
  for (const c of doc.contributions) if (idSet.has(c.bucketId) && c.date.startsWith(year) && c.date <= m.today) inYear += c.cents;
  const payroll = payrollK401(m.config.incomes, `${Number(year) - 1}-12-31`, m.today, m.periods);
  inYear += payroll.deferral + payroll.match;
  // Best fund by return since purchase (needs cost basis)
  const eqAccounts = doc.accounts.filter(a => idSet.has(bucketFor(m, a)?.id));
  let best = null;
  const mix = new Map();
  for (const a of eqAccounts) {
    for (const h of a.holdings) {
      const p = priceOf(h.ticker, doc.tickerMeta);
      if (!p || !(h.shares > 0)) continue;
      const v = Math.round(h.shares * p.cents);
      const group = (a.targets || []).find(s => s.tickers.includes(h.ticker))?.label || h.ticker;
      mix.set(group, (mix.get(group) || 0) + v);
      if (Number.isInteger(h.costCents) && h.costCents > 0) {
        const r = (v - h.costCents) / h.costCents;
        if (!best || r > best.pct) best = { ticker: h.ticker, pct: r, gain: v - h.costCents, account: a.name };
      }
    }
  }
  const divYear = dividendsInYear(doc.dividends, Number(year));
  const mixTotal = [...mix.values()].reduce((s, v) => s + v, 0);
  const groups = [...mix.entries()].sort((x, y) => y[1] - x[1]).map(([label, cents], i) => ({ label, cents, color: `var(--s${(i % 8) + 1})` }));
  const tile = (label, value, note, cls = '') => `<div class="tile" style="box-shadow:none;background:var(--surface-2)"><div class="tile-label">${label}</div><div class="tile-value ${cls}">${value}</div><div class="tile-note">${note}</div></div>`;
  const share = pace > 0 ? growthMo / pace : 0;
  return `<div class="card">
    <div class="card-h"><h2>Key insights</h2></div>
    <div class="tiles" style="margin-bottom:0">
      ${tile('Investing', `${money(pace, { whole: true })}/mo`, 'on your plan, next 12 months')}
      ${tile('Market adds', `≈ ${money(growthMo, { whole: true })}/mo`, 'at your expected returns')}
      ${tile(`Put in ${year}`, money(inYear, { whole: true }), 'transfers + 401(k) payroll')}
      ${best ? tile('Best fund', `${esc(best.ticker)} ${pct(best.pct, 1, { sign: true })}`, `${money(best.gain, { whole: true, sign: true })} in ${esc(best.account)}`, best.pct >= 0 ? 'good' : 'bad')
        : tile(`Dividends ${year}`, money(divYear), 'logged so far')}
    </div>
    ${pace > 0 ? `<p class="note mt12" style="margin-bottom:0">${share < 0.5
      ? `Your contributions are doing most of the work: the market adds about <strong class="ink2">${money(growthMo, { whole: true })}</strong> a month against the <strong class="ink2">${money(pace, { whole: true })}</strong> you put in. That flips as the balance grows.`
      : `The market now adds about ${pct(share, 0)} as much each month as you put in.`}</p>` : ''}
    ${groups.length ? `<div class="between mt16" style="margin-bottom:8px"><span style="font-weight:650">Mix across all accounts</span><span class="small muted">${money(mixTotal, { whole: true })}</span></div>
      ${stackBar(groups.map(g => ({ cents: g.cents, color: g.color, label: g.label })))}
      <div class="legend">${groups.map(g => `<div class="legend-row"><span class="sw" style="background:${g.color}"></span><span class="lbl">${esc(g.label)}</span><span class="val">${pct(g.cents / mixTotal, 1)}<small>${money(g.cents, { whole: true })}</small></span></div>`).join('')}</div>` : ''}
  </div>`;
}

function openGoalSheet() {
  const goal = doc.config.investGoalCents || 10000000;
  openSheet({
    title: 'Investing goal', submitLabel: 'Save',
    body: `<div class="amount-input"><span>$</span><input name="amount" inputmode="decimal" value="${(goal / 100).toFixed(0)}"></div>
      <p class="note" style="text-align:center">How much you want invested across your Roth, taxable and 401(k).</p><p class="err" id="g-err"></p>`,
    onSubmit: form => {
      const c = parseCents(form.elements.amount.value);
      if (!(c > 0)) { $('#g-err', form).textContent = 'Enter a goal amount.'; return false; }
      if (c === 10000000) delete doc.config.investGoalCents; else doc.config.investGoalCents = c;
      save(); rerender();
    },
  });
}

/**
 * One line per investment account over time — from the daily history the app records (plus the
 * balances imported from your spreadsheet) and today's live value. Colors follow each account's bucket.
 */
function accountValuesCard(m) {
  const linked = m.buckets.flatMap(b => [b.account, b.rothAccount].map(id => ({ b, acct: id && doc.accounts.find(a => a.id === id) }))).filter(x => x.acct);
  const series = linked.map(({ b, acct }) => {
    const side = k401Side(acct);
    // The daily history has one 401(k) total; each side's part of it follows what each was worth that day.
    const part = (cents, date) => {
      if (!side || side === 'all') return cents;
      const { pretax, roth } = k401Split({ config: doc.config, snapshots: doc.snapshots, asOf: date, cents });
      return side === 'roth' ? roth : pretax;
    };
    const points = doc.history.filter(h => h.date < m.today && Number.isInteger(h.byBucket?.[b.id])).map(h => ({ x: h.date, y: part(h.byBucket[b.id], h.date) }));
    const total = m.balances[b.id]?.cents;
    const now = side && side !== 'all' ? k401For(acct, m.today)?.valueCents ?? m.accountValues[acct.id].cents : total;
    if (Number.isInteger(now)) points.push({ x: m.today, y: now });
    return { key: acct.id, label: acct.name, color: acctColor(acct, b), points, endDot: m.today, now: now ?? 0 };
  }).filter(s => s.points.some(p => p.y > 0));
  if (!series.length) return '';
  const dates = [...new Set(series.flatMap(s => s.points.map(p => p.x)))].sort();
  const days = dates.length;
  const total = series.reduce((a, s) => a + s.now, 0);
  // Total across the accounts, carrying each account's last known value forward on days it has no point.
  if (series.length > 1) {
    const valueOn = (s, d) => { let v = 0; for (const p of s.points) if (p.x <= d) v = p.y; return v; };
    series.unshift({ key: 'total', label: 'All accounts', color: 'var(--ink)', points: dates.map(d => ({ x: d, y: series.reduce((a, s) => a + valueOn(s, d), 0) })), endDot: m.today, now: total, isTotal: true });
  }
  return `<div class="card">
    <div class="card-h"><h2>Account values</h2><span class="small muted">${money(total, { whole: true })} total</span></div>
    ${days >= 2 ? chart({
      type: 'lines', height: 180, yZero: true, label: 'Value of each investment account over time', series,
      tooltip: ({ x, values }) => `<div>${esc(fmtDate(x, { year: true }))}</div>` + [...values].sort((p, q) => q.y - p.y).map(v =>
        `<div class="k"><i style="background:${v.color}"></i><b style="display:inline">${esc(money(v.y, { whole: true }))}</b>&nbsp;<span style="opacity:.7">${esc(v.label)}</span></div>`).join(''),
    }) : '<p class="note" style="margin:0 0 4px">The chart fills in as the app records one point a day.</p>'}
    <div class="legend">${[...series].sort((p, q) => q.now - p.now).map(s => {
      const first = s.points[0];
      const change = first && first.x < m.today ? s.now - first.y : null;
      return `<div class="legend-row"><span class="sw" style="background:${s.color};height:3px;border-radius:2px;width:14px"></span>
        <span class="lbl"${s.isTotal ? ' style="font-weight:650"' : ''}>${esc(s.label)}${change != null ? `<small>${money(change, { whole: true, sign: true })} since ${esc(fmtDate(first.x, { year: true }))}</small>` : ''}</span>
        <span class="val">${money(s.now)}<small>${s.isTotal ? 'sum of the lines' : `${pct(total ? s.now / total : 0, 0)} of total`}</small></span></div>`;
    }).join('')}</div>
  </div>`;
}

/** Part-to-whole: what you put in, and what it has earned on top (a loss shows as a gap). */
function splitBar(inCents, retCents, { tall = true } = {}) {
  return retCents >= 0
    ? stackBar([{ cents: inCents, color: 'var(--s1)', label: 'You put in' }, { cents: retCents, color: 'var(--s3)', label: 'Returns' }], { tall })
    : stackBar([{ cents: inCents + retCents, color: 'var(--s1)', label: 'Value' }, { cents: -retCents, color: 'var(--surface-3)', label: 'Loss' }], { tall });
}

/** One bar per account on a shared scale, so sizes compare: put in + returns. */
function accountBars(list) {
  if (!list.length) return '';
  const max = Math.max(...list.map(x => Math.max(x.r.valueCents, x.r.investedCents)));
  return list.sort((x, y) => y.r.valueCents - x.r.valueCents).map(({ a, r }) => `<div style="padding:7px 0">
    <div class="between small" style="margin-bottom:6px"><span style="font-size:14.5px">${esc(a.name)}</span>
      <span class="num ink2">${money(r.valueCents, { whole: true })} · <span class="${r.returnCents >= 0 ? 'good' : 'bad'}">${money(r.returnCents, { whole: true, sign: true })} (${pct(r.returnPct, 1, { sign: true })})</span></span></div>
    <div style="width:${(Math.max(r.valueCents, r.investedCents) / max * 100).toFixed(1)}%">${splitBar(r.investedCents, r.returnCents, { tall: false })}</div>
  </div>`).join('');
}

/** Put in vs returns over time, from the one-a-day snapshots the app records. */
function historyChart(m, totIn, totRet, complete) {
  const past = doc.history.filter(h => Number.isInteger(h.invIn) && h.date < m.today).map(h => ({ date: h.date, in: h.invIn, ret: h.invRet }));
  const pts = complete ? [...past, { date: m.today, in: totIn, ret: totRet }] : past;
  if (pts.length < 2) {
    return '<p class="note" style="margin:0">Starts today: the app saves one point a day, so this chart fills in as you use it.</p>';
  }
  return chart({
    type: 'lines', stacked: true, height: 170, label: 'What you put in and your returns over time',
    series: [
      { key: 'in', label: 'Put in', color: 'var(--s1)', area: true, areaOpacity: .14, points: pts.map(p => ({ x: p.date, y: p.in })) },
      { key: 'ret', label: 'Returns', color: 'var(--s3)', area: true, areaOpacity: .24, points: pts.map(p => ({ x: p.date, y: Math.max(0, p.ret) })) },
    ],
    tooltip: ({ x }) => {
      const p = pts.find(q => q.date === x);
      return `<b>${esc(money(p.in + p.ret, { whole: true }))}</b>${esc(fmtDate(x, { year: true }))}<div class="k"><i style="background:var(--s1)"></i>${esc(money(p.in, { whole: true }))} put in</div><div class="k"><i style="background:var(--s3)"></i>${esc(money(p.ret, { whole: true, sign: true }))} returns</div>`;
    },
  });
}

/** Totals for the daily history point (only when every account's cost basis is known, so it's consistent). */
export function investmentTotals(today) {
  const rets = doc.accounts.filter(a => hasReturns(a, today)).map(a => returnsFor(a, today));
  if (!rets.length || rets.some(r => !r.known)) return null;
  return { invIn: rets.reduce((s, r) => s + r.investedCents, 0), invRet: rets.reduce((s, r) => s + r.returnCents, 0) };
}

function returnsBlock(m, a) {
  const r = returnsFor(a, m.today);
  if (!r.known) {
    return `<button class="btn small mt12" data-action="cost-basis" data-acct="${esc(a.id)}">${ICON.plus}Add cost basis to see your returns</button>`;
  }
  return `<div class="mt12">${splitBar(r.investedCents, r.returnCents)}
    <div class="meter-legend"><span class="row-flex" style="gap:6px"><span class="dot" style="background:var(--s1)"></span>Put in ${money(r.investedCents)}</span>
      <span class="row-flex" style="gap:6px;font-weight:600"><span class="dot" style="background:var(--s3)"></span><span class="${r.returnCents >= 0 ? 'good' : 'bad'}">${money(r.returnCents, { sign: true })} (${pct(r.returnPct, 1, { sign: true })})</span></span></div>
    <div class="between small muted mt8"><span>${r.incomeCents ? `${money(r.incomeCents)} dividends ${r.gainCents < 0 ? '−' : '+'} ${money(Math.abs(r.gainCents))} price` : `${money(r.gainCents, { sign: true })} price gain`}</span>
      <button class="link" style="font-size:13px" data-action="cost-basis" data-acct="${esc(a.id)}">Cost basis${ICON.chevR.replace('<svg', '<svg width="12" height="12" style="display:inline;vertical-align:-1px"')}</button></div>
  </div>`;
}

/** Cost basis for every fund in one place, plus income earned before you started logging dividends. */
function openCostSheet(m, acctId) {
  const a = doc.accounts.find(x => x.id === acctId);
  if (!a) return;
  openSheet({
    title: `${a.name} cost basis`, submitLabel: 'Save',
    body: `
      <p class="note" style="margin:4px 4px 12px">What you paid for each fund in total, from your brokerage. If it only shows a gain, cost basis = value − gain. From now on, buys and reinvested dividends you log keep it up to date.</p>
      <div class="card">${a.holdings.map(h => {
        const p = priceOf(h.ticker, doc.tickerMeta);
        const v = p ? Math.round(h.shares * p.cents) : null;
        return `<label class="field"><span>${esc(h.ticker)}${v != null ? ` · worth ${money(v, { mask: false })} now` : ''}</span>
          <input name="cb_${esc(h.ticker)}" inputmode="decimal" autocomplete="off" placeholder="0.00" value="${Number.isInteger(h.costCents) ? (h.costCents / 100).toFixed(2) : ''}"></label>`;
      }).join('')}</div>
      <label class="field"><span>Dividends & interest earned so far ($)</span>
        <input name="income" inputmode="decimal" autocomplete="off" placeholder="0.00" value="${a.incomeCents ? (a.incomeCents / 100).toFixed(2) : ''}">
        <div class="hint">If your brokerage shows income earned (Chase does for USFR), enter it — it counts as returns, not money you put in. Dividends you log in Ledger are added on top.</div></label>
      <p class="err" id="cb-err"></p>`,
    onSubmit: form => {
      const f = form.elements;
      const err = msg => { $('#cb-err', form).textContent = msg; return false; };
      const next = {};
      for (const h of a.holdings) {
        const raw = f['cb_' + h.ticker].value.trim();
        if (!raw) { next[h.ticker] = undefined; continue; }
        const c = parseCents(raw);
        if (!(c >= 0)) return err(`Check the cost basis for ${h.ticker}.`);
        next[h.ticker] = c;
      }
      const rawInc = f.income.value.trim();
      const inc = rawInc ? parseCents(rawInc) : 0;
      if (!(inc >= 0)) return err('Check the income amount.');
      for (const h of a.holdings) { if (next[h.ticker] == null) delete h.costCents; else h.costCents = next[h.ticker]; }
      if (inc > 0) a.incomeCents = inc; else delete a.incomeCents;
      save();
      toast('Cost basis saved');
      rerender();
    },
  });
}

// ---------------------------------------------------------------- history
/**
 * Buys grouped by receipt. Purchases logged before batches existed are grouped by their transfer,
 * or stand alone; their cash change comes from the transfer record when there is one.
 */
function buyBatches(acctId) {
  const groups = new Map();
  for (const p of doc.purchases.filter(x => x.accountId === acctId)) {
    const key = p.batch || (p.contributionId ? `c:${p.contributionId}` : `p:${p.id}`);
    if (!groups.has(key)) groups.set(key, { key, date: p.date, buys: [], contributionId: p.contributionId || null, cashDelta: p.batchCashDeltaCents });
    groups.get(key).buys.push(p);
  }
  for (const g of groups.values()) {
    if (!Number.isInteger(g.cashDelta)) {
      const c = g.contributionId && doc.contributions.find(x => x.id === g.contributionId);
      g.cashDelta = c ? (Number.isInteger(c.cashDeltaCents) ? c.cashDeltaCents : c.leftoverCents || 0) : 0;
    }
  }
  return [...groups.values()];
}

/** Delete one logged receipt: its shares, cost basis and cash effect all come back out. */
function deleteBatch(acctId, key) {
  const a = doc.accounts.find(x => x.id === acctId);
  const g = buyBatches(acctId).find(x => x.key === key);
  if (!a || !g) return;
  const what = g.buys.map(b => `${b.ticker} ${+b.shares.toFixed(4)} sh`).join(', ');
  if (!confirm(`Delete this buy (${what})? Its shares and cost come out of ${a.name}.`)) return;
  const r = undoBuys({ holdings: a.holdings, cash: a.cash, buys: g.buys, cashDeltaCents: g.cashDelta });
  a.holdings = r.holdings;
  a.cash = r.cash;
  const ids = new Set(g.buys.map(b => b.id));
  doc.purchases = doc.purchases.filter(p => !ids.has(p.id));
  const c = g.contributionId && doc.contributions.find(x => x.id === g.contributionId);
  if (c) {
    c.buyIds = (c.buyIds || []).filter(id => !ids.has(id));
    if (!c.buyIds.length) {
      delete c.buyIds; delete c.leftoverCents; delete c.cashDeltaCents;
      if (confirm(`Also un-mark the ${fmtDate(c.paycheck || c.date)} transfer of ${money(c.cents, { mask: false })} as sent?\n\nOK if it was a duplicate. Cancel keeps it as sent, waiting for you to log the buy again.`)) {
        doc.contributions = doc.contributions.filter(x => x !== c);
      } else {
        c.pendingBuy = true;
      }
    }
  }
  save();
  toast('Buy deleted');
  rerender();
}

function deleteDividend(id) {
  const d = doc.dividends.find(x => x.id === id);
  if (!d || !confirm(`Delete the ${money(d.cents, { mask: false })} ${d.ticker || ''} dividend? ${d.shares ? `Its ${+Number(d.shares).toFixed(4)} reinvested shares come out too.` : 'Its cash comes out too.'}`)) return;
  const a = doc.accounts.find(x => x.id === d.accountId);
  if (a && d.ticker) {
    const r = undoDividend({ holdings: a.holdings, cash: a.cash, ticker: d.ticker, cents: d.cents, shares: d.shares || 0 });
    a.holdings = r.holdings;
    a.cash = r.cash;
  }
  doc.dividends = doc.dividends.filter(x => x !== d);
  save();
  toast('Dividend deleted');
  rerender();
}

function historyRow(m, a) {
  const buys = buyBatches(a.id).length;
  const divs = (doc.dividends || []).filter(d => d.accountId === a.id);
  const pending = pendingBuys(a.id).length;
  if (!buys && !divs.length && !pending) return '';
  const last = [...doc.purchases.filter(p => p.accountId === a.id).map(p => p.date), ...divs.map(d => d.date)].sort().pop();
  const year = Number(m.today.slice(0, 4));
  const divYear = dividendsInYear(divs, year);
  const parts = [buys && `${buys} buy${buys > 1 ? 's' : ''}`, divs.length && `${divs.length} dividend${divs.length > 1 ? 's' : ''}`, pending && `${pending} waiting`].filter(Boolean);
  return `<button class="row" data-action="account-history" data-acct="${esc(a.id)}">
    <span class="row-main"><span class="row-title" style="display:block">History</span>
      <span class="row-sub" style="display:block">${esc(parts.join(' · '))}${last ? ` · last ${esc(fmtDate(last))}` : ''}</span></span>
    <span class="row-end">${divYear ? `<span class="v good" style="display:block">${money(divYear)}</span><span class="s" style="display:block">dividends ${year}</span>` : '<span class="chev">' + ICON.chevR + '</span>'}</span>
  </button>`;
}

/** Everything that changed this account's shares or cash, newest first — each one deletable. */
function openHistorySheet(m, acctId) {
  const a = doc.accounts.find(x => x.id === acctId);
  if (!a) return;
  const body = () => {
    const items = [
      ...buyBatches(acctId).map(g => ({ kind: 'buy', date: g.date, g })),
      ...(doc.dividends || []).filter(d => d.accountId === acctId).map(d => ({ kind: 'div', date: d.date, d })),
      ...pendingBuys(acctId).map(c => ({ kind: 'wait', date: c.date, c })),
    ].sort((x, y) => y.date.localeCompare(x.date));
    const del = (attrs) => `<button type="button" class="icon-btn" ${attrs} aria-label="Delete" style="width:32px;height:32px;color:var(--muted)">${ICON.trash}</button>`;
    const row = it => {
      if (it.kind === 'buy') {
        const g = it.g;
        const c = g.contributionId && doc.contributions.find(x => x.id === g.contributionId);
        const cost = g.buys.reduce((s, b) => s + b.costCents, 0);
        return `<div class="row"><span class="avatar">🛒</span>
          <span class="row-main"><span class="row-title" style="display:block">Bought ${esc(g.buys.map(b => `${b.ticker} ${+b.shares.toFixed(4)}`).join(' · '))}</span>
            <span class="row-sub" style="display:block">${esc(fmtDate(g.date, { year: true }))}${c ? ` · ${esc(fmtDate(c.paycheck || c.date))} paycheck transfer` : ' · from cash in the account'}</span></span>
          <span class="row-end"><span class="v">${money(cost, { mask: false })}</span></span>${del(`data-del-batch="${esc(g.key)}"`)}</div>`;
      }
      if (it.kind === 'div') {
        const d = it.d;
        return `<div class="row"><span class="avatar">🌱</span>
          <span class="row-main"><span class="row-title" style="display:block">Dividend${d.ticker ? ` · ${esc(d.ticker)}` : ''}</span>
            <span class="row-sub" style="display:block">${esc(fmtDate(d.date, { year: true }))}${d.shares ? ` · +${+Number(d.shares).toFixed(4)} sh reinvested` : ' · paid as cash'}</span></span>
          <span class="row-end"><span class="v good">${money(d.cents, { mask: false })}</span></span>${del(`data-del-div="${esc(d.id)}"`)}</div>`;
      }
      const c = it.c;
      return `<div class="row"><span class="avatar">⏳</span>
        <span class="row-main"><span class="row-title" style="display:block">Transfer waiting to be logged</span>
          <span class="row-sub" style="display:block">${esc(fmtDate(c.date, { year: true }))} · ${esc(fmtDate(c.paycheck || c.date))} paycheck</span></span>
        <span class="row-end"><span class="v">${money(c.cents, { mask: false })}</span></span>${del(`data-del-wait="${esc(c.id)}"`)}</div>`;
    };
    return `
      <div class="group-h">Shares now — compare with your brokerage</div>
      <div class="card">${a.holdings.map(h => `<div class="between" style="padding:4px 0"><span>${esc(h.ticker)}</span><span class="num">${shares(h.shares)} sh</span></div>`).join('')}
        <div class="between" style="padding:4px 0"><span class="muted">Cash</span><span class="num">${money(a.cash || 0)}</span></div>
        <p class="note" style="margin:8px 0 0">If a number here is higher than your brokerage shows, look below for a buy or dividend logged twice and delete the extra one.</p></div>
      <div class="group-h">History</div>
      <div class="card flush"><div class="rows" style="margin:0">${items.map(row).join('') || '<div class="empty">Nothing logged yet.</div>'}</div></div>
      <p class="note mt12">Deleting a buy or dividend takes its shares, cost basis and cash back out. Deleting a waiting transfer un-marks it as sent.</p>`;
  };
  openSheet({
    title: `${a.name} history`, body: body(), live: body,
    onMount: root => root.addEventListener('click', e => {
      const b = e.target.closest('[data-del-batch]'), d = e.target.closest('[data-del-div]'), w = e.target.closest('[data-del-wait]');
      if (b) deleteBatch(acctId, b.dataset.delBatch);
      else if (d) deleteDividend(d.dataset.delDiv);
      else if (w) {
        const c = doc.contributions.find(x => x.id === w.dataset.delWait);
        if (c && confirm(`Un-mark the ${money(c.cents, { mask: false })} transfer as sent?`)) { removeContribution(c); save(); toast('Transfer removed'); rerender(); }
      }
    }),
  });
}

// ---------------------------------------------------------------- log a buy
/**
 * What you bought, from the Schwab receipt. Opened when you mark a transfer to an investment
 * account as sent (pre-filled from your target mix), or from the account's Buy button
 * (spending cash already in the account).
 */
export function openBuySheet(m, acctId, contribId = null) {
  const a = doc.accounts.find(x => x.id === acctId);
  if (!a) return;
  const c = contribId ? doc.contributions.find(x => x.id === contribId) : null;
  // From the account's Buy button: the money is usually a paycheck's transfer (maybe sent early).
  // Pick it here and that transfer is marked as sent, so the plan doesn't ask for it again.
  const sources = c ? [] : openTransfersInto(m, a);
  const firstSource = sources.find(s => s.date <= addDays(m.today, 16)) || null;
  let sent = c ? c.cents : firstSource ? firstSource.leftCents : 0;
  const positions = a.holdings.map(h => { const p = priceOf(h.ticker, doc.tickerMeta); return p ? { ticker: h.ticker, valueCents: Math.round(h.shares * p.cents) } : null; }).filter(Boolean);
  let rows = [];
  if (sent > 0 && a.targets?.length) {
    rows = rebalance({ positions, sleeves: a.targets, newCashCents: sent }).rows.filter(r => r.investCents > 0).map(r => ({ ticker: r.ticker, cost: r.investCents }));
  } else if (sent > 0) {
    const top = [...positions].sort((x, y) => y.valueCents - x.valueCents)[0]?.ticker || a.holdings[0]?.ticker;
    if (top) rows = [{ ticker: top, cost: sent }];
  }
  rows = rows.map(r => { const p = priceOf(r.ticker, doc.tickerMeta); return { ...r, shares: p ? (r.cost / p.cents).toFixed(4) : '' }; });
  while (rows.length < 3) rows.push({ ticker: '', cost: 0, shares: '' });
  const tickers = [...new Set([...a.holdings.map(h => h.ticker), ...(a.targets || []).flatMap(s => s.tickers)])];
  const bucket = c ? m.bucketById[c.bucketId] : null;
  const sourceLabel = s => `${fmtDate(s.date)} paycheck · ${money(s.leftCents, { mask: false })}${s.partial ? ' left' : ''} to ${m.bucketById[s.bucketId]?.label}`;

  openSheet({
    title: c ? 'What did you buy?' : `Buy in ${a.name}`,
    submitLabel: 'Save',
    body: `
      <p class="note" style="margin:4px 4px 12px">${c
        ? `${money(sent, { mask: false })} sent to ${esc(bucket?.label || a.name)} on ${esc(fmtDate(c.date))}. Enter the shares and cost from Schwab’s receipt — the rows below are a suggestion${a.targets?.length ? ' from your target mix' : ''} at today’s price.`
        : 'Enter the shares and cost from Schwab’s receipt.'}</p>
      ${c ? '' : `<label class="field"><span>Paid with</span><select name="source">
          ${sources.map(s => `<option value="${esc(s.key)}" ${s === firstSource ? 'selected' : ''}>${esc(sourceLabel(s))}</option>`).join('')}
          <option value="" ${firstSource ? '' : 'selected'}>Cash already in the account${a.cash ? ` (${money(a.cash, { mask: false })})` : ''}</option>
        </select><div class="hint" id="buy-src-hint"></div></label>
        <label class="field" id="buy-moved" hidden><span>Moved into the account ($)</span><input name="moved" inputmode="decimal" autocomplete="off" value="${firstSource ? (firstSource.leftCents / 100).toFixed(2) : ''}"></label>`}
      <div class="card" style="padding:14px">
        <div class="amount-grid" style="grid-template-columns:1fr 1fr 1fr"><span class="h">Fund</span><span class="h" style="text-align:right">Shares</span><span class="h" style="text-align:right">Cost ($)</span>
        ${rows.map((r, i) => `<input name="tk_${i}" list="buy-tickers" autocapitalize="characters" autocomplete="off" placeholder="—" value="${esc(r.ticker)}" style="text-align:left">
          <input name="sh_${i}" inputmode="decimal" autocomplete="off" placeholder="0.0000" value="${esc(r.shares)}">
          <input name="co_${i}" inputmode="decimal" autocomplete="off" placeholder="0.00" value="${r.cost ? (r.cost / 100).toFixed(2) : ''}">`).join('')}
        </div>
        <datalist id="buy-tickers">${tickers.map(t => `<option value="${esc(t)}">`).join('')}</datalist>
      </div>
      <div class="small ink2" id="buy-sum" style="margin:0 4px 12px"></div>
      <label class="field"><span>Trade date</span><input name="tradeDate" type="date" max="${m.today}" value="${esc(c && c.date < m.today ? c.date : m.today)}"></label>
      <p class="err" id="buy-err"></p>
      ${c ? '<button type="button" class="btn block" id="buy-later">Log it later</button><p class="note" style="text-align:center">Until you log it, the transfer counts as cash in the account.</p>' : ''}`,
    onMount: (root, sheet) => {
      const f = sheet.form.elements;
      const source = () => (f.source ? sources.find(s => s.key === f.source.value) || null : null);
      const syncSource = fill => {
        if (!f.source) return;
        const s = source();
        $('#buy-moved', root).hidden = !s;
        if (s && fill) f.moved.value = (s.leftCents / 100).toFixed(2);
        $('#buy-src-hint', root).textContent = s
          ? `Marks this transfer as sent in your plan${s.date > m.today ? ' — early, before payday' : ''}.`
          : sources.length ? 'Not from a paycheck: your plan still expects those transfers.' : 'Uses money that’s already sitting in the account.';
      };
      f.source?.addEventListener('change', () => { syncSource(true); sum(); });
      const sum = () => {
        if (f.source) { const s = source(), mv = parseCents(f.moved.value); sent = s && Number.isFinite(mv) && mv > 0 ? mv : 0; }
        const paid = !!(c || source());
        let spent = 0;
        const after = {};
        for (let i = 0; i < rows.length; i++) {
          const v = parseCents(f['co_' + i].value || '0');
          if (Number.isFinite(v)) spent += v;
          const t = normTicker(f['tk_' + i].value), sh = parseShares(f['sh_' + i].value);
          if (t && sh > 0) after[t] = (after[t] ?? (a.holdings.find(h => h.ticker === t)?.shares || 0)) + sh;
        }
        const left = sent - spent;
        $('#buy-sum', root).innerHTML = esc(paid
          ? `Spent ${money(spent, { mask: false })} of ${money(sent, { mask: false })}${left > 0 ? ` · ${money(left, { mask: false })} stays as cash` : left < 0 ? ` · ${money(-left, { mask: false })} comes from cash already in the account` : ''}`
          : `Spent ${money(spent, { mask: false })} from the account’s cash`)
          // Catch double counts before saving: the totals should match your brokerage's quantity after the trade.
          + (Object.keys(after).length ? `<div class="mt8">After saving: <strong>${esc(Object.entries(after).map(([t, n]) => `${t} ${+n.toFixed(4)} sh`).join(' · '))}</strong> — should match your brokerage.</div>` : '');
      };
      root.addEventListener('input', sum);
      syncSource(false);
      sum();
      $('#buy-later', root)?.addEventListener('click', () => { sheet.close(); toast('Saved — log the buy from Invest when it fills'); });
    },
    onSubmit: form => {
      const f = form.elements;
      const err = msg => { $('#buy-err', form).textContent = msg; return false; };
      const buys = [];
      for (let i = 0; i < rows.length; i++) {
        const raw = [f['tk_' + i].value, f['sh_' + i].value, f['co_' + i].value].map(s => s.trim());
        if (!raw.some(Boolean)) continue;
        const t = normTicker(raw[0]), sh = parseShares(raw[1]), co = parseCents(raw[2]);
        if (!t) return err(`Row ${i + 1}: enter the fund’s ticker.`);
        if (!(sh > 0)) return err(`${t}: enter the shares from the receipt.`);
        if (!(co > 0)) return err(`${t}: enter what it cost.`);
        buys.push({ ticker: t, shares: sh, costCents: co });
      }
      if (!buys.length) return err('Enter at least one fund — or tap “Log it later”.');
      const tradeDate = f.tradeDate.value;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate) || tradeDate > m.today) return err('Pick the trade date from the receipt.');
      // Paid with a paycheck's transfer: record that transfer as sent, then file the buy under it.
      const src = f.source ? sources.find(s => s.key === f.source.value) || null : null;
      let paidBy = c;
      if (src) {
        const moved = parseCents(f.moved.value);
        if (!(moved > 0)) return err('Enter how much you moved into the account for this buy.');
        sent = moved;
        paidBy = addSent(src.date, src.bucketId, moved);
      }
      // A few cents over the transfer is fine — it came from spare cash already in the account.
      const r = applyBuys({ holdings: a.holdings, cash: a.cash, buys, sentCents: sent });
      a.holdings = r.holdings;
      a.cash = r.cash;
      // One receipt = one batch, so History can delete it as a unit and restore cash exactly.
      const batch = newId('k');
      const ids = buys.map(b => {
        const id = newId('b');
        doc.purchases.push({ id, batch, batchCashDeltaCents: r.cashDeltaCents, date: tradeDate, accountId: a.id, ticker: b.ticker, shares: b.shares, costCents: b.costCents, ...(paidBy ? { contributionId: paidBy.id } : {}) });
        return id;
      });
      if (paidBy) {
        Object.assign(paidBy, { pendingBuy: false, buyIds: ids, leftoverCents: r.leftoverCents, cashDeltaCents: r.cashDeltaCents });
        if (tradeDate < paidBy.date) paidBy.date = tradeDate; // the money had clearly moved by the trade date
      }
      save();
      toast(`Logged ${buys.map(b => `${b.ticker} +${+b.shares.toFixed(4)}`).join(', ')}${src ? ` · ${fmtDate(src.date)} transfer marked as sent` : ''}`);
      rerender();
    },
  });
}

// ---------------------------------------------------------------- log dividends
/** Dividend reinvestments from Schwab receipts — for the monthly check, or one account any time. */
export function openDividendSheet(m, { month = null, acctId = null } = {}) {
  const rows = acctId
    ? doc.accounts.filter(a => a.id === acctId).flatMap(a => a.holdings.filter(h => h.shares > 0).map(h => ({ accountId: a.id, accountName: a.name, ticker: h.ticker })))
    : fundsDue({ accounts: doc.accounts, tickerMeta: doc.tickerMeta, month });
  openSheet({
    title: month ? `${fmtMonth(month, { year: false })} dividends` : 'Log a dividend',
    submitLabel: 'Save',
    body: `
      <p class="note" style="margin:4px 4px 12px">From your Schwab dividend receipts: the amount, and the shares it bought if it was reinvested. Leave shares empty if it was paid as cash, and leave a fund blank if it didn’t pay.</p>
      ${rows.map((r, i) => `<div class="card" style="padding:14px">
        <div class="between"><strong>${esc(r.ticker)}</strong><span class="small muted">${esc(r.accountName)} · ${esc(FREQ_LABEL[divFreq(r.ticker, doc.tickerMeta)])}</span></div>
        <div class="grid2 mt8">
          <label class="field mb0"><span>Amount ($)</span><input name="amt_${i}" inputmode="decimal" autocomplete="off" placeholder="0.00"></label>
          <label class="field mb0"><span>Shares reinvested</span><input name="sh_${i}" inputmode="decimal" autocomplete="off" placeholder="0.0000"></label>
        </div></div>`).join('') || '<div class="empty">No holdings here yet.</div>'}
      <p class="err" id="div-err"></p>
      ${month ? '<button type="button" class="btn block" id="div-none">Nothing was paid this month</button>' : ''}`,
    onMount: (root, sheet) => {
      $('#div-none', root)?.addEventListener('click', () => {
        doc.dividendChecks[month] = true;
        save(); sheet.close(); toast('Dividend check done'); rerender();
      });
    },
    onSubmit: form => {
      const f = form.elements;
      const err = msg => { $('#div-err', form).textContent = msg; return false; };
      const entries = [];
      for (let i = 0; i < rows.length; i++) {
        const a = f['amt_' + i].value.trim(), s = f['sh_' + i].value.trim();
        if (!a && !s) continue;
        const cents = parseCents(a);
        if (!(cents > 0)) return err(`${rows[i].ticker}: enter the dividend amount.`);
        const sh = s ? parseShares(s) : 0;
        if (!(sh >= 0)) return err(`${rows[i].ticker}: check the shares.`);
        entries.push({ ...rows[i], cents, shares: sh });
      }
      if (!entries.length) return err(month ? 'Enter at least one dividend, or tap “Nothing was paid this month”.' : 'Enter the dividend amount.');
      for (const e of entries) {
        const acct = doc.accounts.find(x => x.id === e.accountId);
        const r = applyDividend({ holdings: acct.holdings, cash: acct.cash, ticker: e.ticker, cents: e.cents, shares: e.shares });
        acct.holdings = r.holdings;
        acct.cash = r.cash;
        const paidOn = month && m.today.slice(0, 7) > month ? monthEnd(month + '-01') : m.today;
        doc.dividends.push({ id: newId('d'), date: paidOn, month: month || m.today.slice(0, 7), accountId: e.accountId, ticker: e.ticker, cents: e.cents, shares: e.shares || undefined });
      }
      if (month) doc.dividendChecks[month] = true;
      save();
      toast(`Logged ${money(entries.reduce((s, e) => s + e.cents, 0), { mask: false })} in dividends`);
      rerender();
    },
  });
}

function rebalanceBox(m, a, positions, bucket) {
  ui.rebal = ui.rebal || {};
  let amount = ui.rebal[a.id];
  let hint = '';
  if (!Number.isInteger(amount) && bucket) {
    // Default: what the plan sends this bucket over the next two paychecks that haven't been sent yet.
    amount = 0;
    let counted = 0;
    for (const pd of m.upcoming) {
      if (counted === 2) break;
      const l = openLines(m.planFor(pd).lines).find(x => x.bucketId === bucket.id);
      if (!l) continue;
      amount += l.leftCents;
      counted++;
    }
    hint = amount ? 'your next two transfers here' : '';
  }
  amount = amount || 0;
  const r = amount > 0 ? rebalance({ positions, sleeves: a.targets, newCashCents: amount }) : null;
  return `<div style="background:var(--surface-2);border-radius:14px;padding:12px 14px;margin:10px 0 6px">
    <div class="between"><span style="font-weight:650">Next contribution</span>
      <button class="text-btn strong" style="height:auto;padding:0" data-action="rebal-amount" data-acct="${esc(a.id)}">${amount ? money(amount, { mask: false }) : 'Set amount'}${ICON.chevR.replace('<svg', '<svg width="14" height="14" style="display:inline;vertical-align:-2px"')}</button></div>
    ${hint ? `<div class="small muted">${esc(hint)}</div>` : ''}
    ${r ? `<div class="legend" style="margin-top:6px">${r.rows.filter(x => x.investCents > 0).map(x => {
      const p = priceOf(x.ticker, doc.tickerMeta);
      return `<div class="legend-row" style="border-color:var(--hairline)"><span class="lbl">Buy ${esc(x.ticker)}<small>${esc(x.sleeve)}${p ? ` · ≈ ${(x.investCents / p.cents).toFixed(3)} sh` : ''}</small></span><span class="val">${money(x.investCents, { mask: false })}<small>→ ${pct(x.afterPct, 1)}</small></span></div>`;
    }).join('')}</div><p class="note" style="margin:6px 0 0">Fills the most underweight funds first. Nothing gets sold${a.targets.some(s => s.prefer) ? `; new ${esc(a.targets.filter(s => s.prefer).map(s => s.tickers.join('/')).join(', '))} money goes to ${esc(a.targets.filter(s => s.prefer).map(s => s.prefer).join(', '))}` : ''}.</p>` : ''}
  </div>`;
}

// ---------------------------------------------------------------- sheets
function openHoldingSheet(m, acctId, ticker) {
  const a = doc.accounts.find(x => x.id === acctId);
  if (!a) return;
  const h = ticker ? a.holdings.find(x => x.ticker === ticker) : null;
  const meta = (h && doc.tickerMeta[h.ticker]) || {};
  const freq = h ? divFreq(h.ticker, doc.tickerMeta) : 'quarterly';
  openSheet({
    title: h ? h.ticker : `Add to ${a.name}`,
    submitLabel: 'Save',
    body: `
      <label class="field"><span>Ticker</span><input name="ticker" autocapitalize="characters" autocorrect="off" spellcheck="false" maxlength="15" placeholder="e.g. VOO" value="${esc(h?.ticker || '')}"></label>
      <label class="field"><span>Shares</span><input name="shares" inputmode="decimal" placeholder="0" value="${h ? h.shares : ''}">
        ${h ? '<div class="hint">For a purchase or a dividend, use Buy or Dividend on the account instead — this is for corrections.</div>' : ''}</label>
      <label class="field"><span>Pays dividends</span><select name="divFreq">
        <option value="monthly" ${freq === 'monthly' ? 'selected' : ''}>Monthly</option>
        <option value="quarterly" ${freq === 'quarterly' ? 'selected' : ''}>Quarterly (Mar, Jun, Sep, Dec)</option>
        <option value="none" ${freq === 'none' ? 'selected' : ''}>Doesn’t pay</option></select>
        <div class="hint">Decides when the monthly dividend check asks about this fund.</div></label>
      <label class="check"><input type="checkbox" name="manual" ${Number.isFinite(meta.manual) ? 'checked' : ''}> No live quote (e.g. a 401(k) trust fund) — I’ll enter the price</label>
      <label class="field" id="h-price" ${Number.isFinite(meta.manual) ? '' : 'hidden'}><span>Price per share</span><input name="price" inputmode="decimal" placeholder="0.00" value="${Number.isFinite(meta.manual) ? meta.manual : ''}"></label>
      <label class="field"><span>Name (optional)</span><input name="label" maxlength="60" placeholder="e.g. Vanguard S&amp;P 500 ETF" value="${esc(meta.label || '')}"></label>
      <p class="note">Price, name and dividend schedule are shared by this ticker in every account.</p>
      <p class="err" id="h-err"></p>
      ${h ? `<button type="button" class="btn danger block mt16" id="h-del">${ICON.trash}Remove ${esc(h.ticker)}</button>` : ''}`,
    onMount: (root, sheet) => {
      const f = sheet.form.elements;
      f.manual.addEventListener('change', () => { $('#h-price', root).hidden = !f.manual.checked; });
      f.ticker.addEventListener('change', () => {
        const t = normTicker(f.ticker.value);
        if (t) f.ticker.value = t;
        const mm = doc.tickerMeta[t];
        if (!h && mm?.label && !f.label.value) f.label.value = mm.label;
        if (!h && t) f.divFreq.value = divFreq(t, doc.tickerMeta);
      });
      $('#h-del', root)?.addEventListener('click', () => {
        if (!confirm(`Remove ${h.ticker} from ${a.name}?`)) return;
        a.holdings = a.holdings.filter(x => x !== h);
        save(); sheet.close(); rerender();
      });
      if (!h) setTimeout(() => f.ticker.focus(), 350);
    },
    onSubmit: form => {
      const f = form.elements;
      const err = msg => { $('#h-err', form).textContent = msg; return false; };
      const t = normTicker(f.ticker.value);
      if (!t) return err('Enter a ticker like VOO.');
      const sh = parseShares(f.shares.value);
      if (!Number.isFinite(sh) || sh < 0) return err('Enter how many shares you own.');
      if (t !== h?.ticker && a.holdings.some(x => x.ticker === t)) return err(`${t} is already in ${a.name}.`);
      let manual;
      if (f.manual.checked) {
        manual = Number(String(f.price.value).replace(/[$,\s]/g, ''));
        if (!Number.isFinite(manual) || manual < 0) return err('Enter the price per share.');
      }
      if (h) { h.ticker = t; h.shares = sh; } else a.holdings.push({ ticker: t, shares: sh });
      const meta2 = { ...(doc.tickerMeta[t] || {}) };
      if (manual != null) meta2.manual = manual; else delete meta2.manual;
      const label = f.label.value.trim();
      if (label) meta2.label = label; else delete meta2.label;
      if (f.divFreq.value === (DEFAULT_DIV_FREQ[t] || 'quarterly')) delete meta2.divFreq; else meta2.divFreq = f.divFreq.value;
      doc.tickerMeta[t] = meta2;
      save();
      window.dispatchEvent(new CustomEvent('ledger:render', { detail: { refreshPrices: manual == null ? [t] : [] } }));
    },
  });
}

function openCashSheet(acctId) {
  const a = doc.accounts.find(x => x.id === acctId);
  openSheet({
    title: `Cash in ${a.name}`, submitLabel: 'Save',
    body: `<div class="amount-input"><span>$</span><input name="amount" inputmode="decimal" placeholder="0.00" value="${a.cash ? (a.cash / 100).toFixed(2) : ''}"></div><p class="note" style="text-align:center">Money in the account that isn’t invested yet.</p><p class="err" id="c-err"></p>`,
    onSubmit: form => {
      const raw = form.elements.amount.value.trim();
      const c = raw === '' ? 0 : parseCents(raw);
      if (!Number.isFinite(c) || c < 0) { $('#c-err', form).textContent = 'Enter an amount.'; return false; }
      a.cash = c; save(); rerender();
    },
  });
}

function openAccountSheet(m, acctId) {
  const a = acctId ? doc.accounts.find(x => x.id === acctId) : null;
  const linked = a ? m.buckets.find(b => b.account === a.id) : null;
  const side = a && ['pretax', 'roth'].includes(k401Side(a)) ? k401Side(a) : null; // half of the 401(k): the plan fills it
  const sleeves = a?.targets?.length ? a.targets : [];
  const sleeveRow = (s, i) => `<div class="grid2" data-sleeve="${i}" style="grid-template-columns:1.2fr 1fr 64px;align-items:end;margin-bottom:8px">
      <label class="field mb0"><span>${i === 0 ? 'Funds' : ''}</span><input name="tk${i}" placeholder="VOO" value="${esc(s.tickers.join(', '))}" autocapitalize="characters"></label>
      <label class="field mb0"><span>${i === 0 ? 'Label' : ''}</span><input name="lb${i}" placeholder="S&amp;P 500" value="${esc(s.label || '')}"></label>
      <label class="field mb0"><span>${i === 0 ? '%' : ''}</span><input name="pc${i}" inputmode="decimal" value="${s.pct ?? ''}"></label>
    </div>`;
  const rowsN = Math.max(4, sleeves.length + 1);
  // Buckets without an account of their own whose money could be sitting in this one.
  const carveable = side ? [] : m.buckets.filter(b => b.kind !== 'expense' && b.kind !== 'pretax' && !b.account);
  openSheet({
    title: a ? a.name : 'New account', submitLabel: 'Save',
    body: `
      <label class="field"><span>Name</span><input name="name" maxlength="40" value="${esc(a?.name || '')}" placeholder="e.g. Fidelity"></label>
      ${side ? `<p class="note">The ${side === 'roth' ? 'Roth' : 'traditional'} side of your 401(k). It fills in from ${side === 'roth' ? 'the Roth contributions' : 'the before-tax contributions and the match'} in your plan.</p>` : `<label class="field"><span>Counts as bucket</span><select name="bucket"><option value="">Not linked (not in net worth)</option>${m.buckets.filter(b => b.kind !== 'expense').map(b => `<option value="${esc(b.id)}" ${linked?.id === b.id ? 'selected' : ''} ${b.account && b.account !== a?.id ? 'disabled' : ''}>${esc(b.label)}${b.account && b.account !== a?.id ? ' (linked elsewhere)' : ''}</option>`).join('')}</select>
        <div class="hint">When linked and the account has holdings, its live value becomes that bucket’s balance.</div></label>`}
      ${carveable.length ? `<div class="field"><span>This account also holds money for</span>
        ${carveable.map(b => `<label class="check" style="margin:2px 0 6px"><input type="checkbox" name="held_${esc(b.id)}" ${b.heldIn && b.heldIn === a?.id ? 'checked' : ''}> ${esc(b.label)}</label>`).join('')}
        <div class="hint">e.g. a travel fund kept in the same account. Its balance is taken out of this account’s bucket so nothing counts twice.</div></div>` : ''}
      <div class="group-h">Target mix (optional)</div>
      ${Array.from({ length: rowsN }, (_, i) => sleeveRow(sleeves[i] || { tickers: [], label: '', pct: '' }, i)).join('')}
      <p class="note">Several funds in one row share a target (e.g. “QQQ, QQQM”); new money goes to the last one listed. Percents should add to 100.</p>
      <p class="err" id="a-err"></p>
      ${a && !side ? `<button type="button" class="btn danger block mt16" id="a-del">${ICON.trash}Delete account</button>` : ''}`,
    onMount: (root, sheet) => {
      $('#a-del', root)?.addEventListener('click', () => {
        if (!confirm(`Delete ${a.name} and its holdings?`)) return;
        doc.accounts = doc.accounts.filter(x => x !== a);
        for (const b of doc.config.buckets) {
          if (b.account === a.id) delete b.account;
          if (b.heldIn === a.id) delete b.heldIn;
        }
        save(); sheet.close(); rerender();
      });
    },
    onSubmit: form => {
      const f = form.elements;
      const err = msg => { $('#a-err', form).textContent = msg; return false; };
      const name = f.name.value.trim();
      if (!name) return err('Give the account a name.');
      const targets = [];
      for (let i = 0; i < rowsN; i++) {
        const tickers = f['tk' + i].value.split(/[,\s]+/).map(normTicker).filter(Boolean);
        if (!tickers.length) continue;
        const p = Number(f['pc' + i].value);
        if (!Number.isFinite(p) || p <= 0) return err(`Enter a percent for ${tickers.join(', ')}.`);
        targets.push({ label: f['lb' + i].value.trim(), tickers, pct: p, ...(tickers.length > 1 ? { prefer: tickers[tickers.length - 1] } : {}) });
      }
      const total = targets.reduce((s, x) => s + x.pct, 0);
      if (targets.length && Math.abs(total - 100) > 0.01) return err(`Target percents add to ${total}%, not 100%.`);
      const acct = a || { id: newId('a'), cash: 0, holdings: [] };
      acct.name = name;
      acct.targets = targets;
      if (!a) doc.accounts.push(acct);
      if (side) { save(); rerender(); return; }
      for (const b of doc.config.buckets) if (b.account === acct.id) delete b.account;
      if (f.bucket.value) doc.config.buckets.find(b => b.id === f.bucket.value).account = acct.id;
      for (const b of doc.config.buckets) {
        const box = f['held_' + b.id];
        if (!box) continue;
        if (box.checked && b.id !== f.bucket.value) b.heldIn = acct.id;
        else if (b.heldIn === acct.id) delete b.heldIn;
      }
      save(); rerender();
    },
  });
}

export const investActions = {
  'k401-value': (el, m) => openK401ValueSheet(m),
  'k401-use-stub': el => {
    doc.config.incomes = useStubK401(doc.config.incomes, el.dataset.date);
    save(); toast('Using the pay stub’s 401(k) amounts'); rerender();
  },
  'cost-basis': (el, m) => openCostSheet(m, el.dataset.acct),
  'edit-invest-goal': () => openGoalSheet(),
  'log-buy': (el, m) => openBuySheet(m, el.dataset.acct, el.dataset.contrib || null),
  'log-dividend': (el, m) => openDividendSheet(m, { acctId: el.dataset.acct }),
  'dividend-check': (el, m) => openDividendSheet(m, { month: el.dataset.month }),
  'account-history': (el, m) => openHistorySheet(m, el.dataset.acct),
  'add-holding': (el, m) => openHoldingSheet(m, el.dataset.acct, null),
  'edit-holding': (el, m) => openHoldingSheet(m, el.dataset.acct, el.dataset.ticker),
  'edit-cash': el => openCashSheet(el.dataset.acct),
  'edit-account': (el, m) => openAccountSheet(m, el.dataset.id),
  'add-account': (el, m) => openAccountSheet(m, null),
  'rebal-amount': el => {
    const id = el.dataset.acct;
    openSheet({
      title: 'Amount to invest', submitLabel: 'Done',
      body: `<div class="amount-input"><span>$</span><input name="amount" inputmode="decimal" placeholder="0.00" value="${ui.rebal?.[id] ? (ui.rebal[id] / 100).toFixed(2) : ''}"></div><p class="note" style="text-align:center">Leave empty to use what your plan sends here.</p>`,
      onMount: (root, sheet) => setTimeout(() => sheet.form.elements.amount.focus(), 350),
      onSubmit: form => {
        const raw = form.elements.amount.value.trim();
        ui.rebal = ui.rebal || {};
        if (!raw) delete ui.rebal[id]; else { const c = parseCents(raw); if (Number.isFinite(c) && c > 0) ui.rebal[id] = c; }
        saveUi(); rerender();
      },
    });
  },
};
