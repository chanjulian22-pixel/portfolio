import { doc, ui, saveUi, save, newId } from '../store.js';
import { stackBar, meter } from '../charts.js';
import { money, pct, fmtDate, fmtMonth, relDays, esc, ICON, openSheet, toast, $ } from '../ui.js';
import { daysBetween, yearOf, addDays, addMonths, monthKey, nextPayday } from '../domain/dates.js';
import { taxYear } from '../domain/taxdata.js';
import { parseCents } from '../domain/money.js';
import { openLines } from '../domain/paychecks.js';
import { payFor, isAllocatable } from '../domain/allocation.js';
import { setK401, clearK401, coversStub, netStays } from '../domain/k401.js';
import { setTakeHome, clearTakeHome } from '../domain/takehome.js';
import { movable, planMove, addMove, removeMove } from '../domain/moves.js';
import { monthlyBudget } from '../domain/spending.js';
import { bucketColor, notice, statusPill } from './common.js';
import { liveAccountFor, openBuySheet, removeContribution, addSent, openK401ValueSheet } from './invest.js';
import { k401Worth } from '../domain/balances.js';
import { model } from '../model.js';

// The paycheck you picked. Kept for this visit only, so each launch opens on the next paycheck.
let picked = null;
export const showPaycheck = date => { picked = date; };

const isDone = l => l.state === 'full' || l.state === 'catchup';

/** Recent paychecks, then upcoming ones — plus an older one if that's what you're looking at. */
function paycheckList(m) {
  const list = [...m.pastPaydays.filter(p => p.date >= addDays(m.today, -62)), ...m.upcoming];
  if (picked && !list.some(p => p.date === picked)) {
    const old = m.pastPaydays.find(p => p.date === picked);
    if (old) list.unshift(old);
  }
  return list;
}

export function planView(m) {
  if (!m.hasIncome) {
    return { title: 'Plan', html: notice({ icon: ICON.info, text: 'Add your salary to see where each paycheck goes — or import your data file.', actions: '<button class="btn small primary" data-action="incomes">Add salary</button><button class="btn small" data-action="import">Import</button>' }) };
  }
  const list = paycheckList(m);
  const sel = list.find(p => p.date === picked) || list.find(p => p.date >= m.today) || list[list.length - 1];
  const plan = m.planFor(sel);
  const pay = plan.pay;
  const days = daysBetween(m.today, sel.date);
  const past = sel.date < m.today;
  let html = `<div class="chips" id="pay-chips">
    ${m.pastPaydays.length ? `<button class="chip" data-action="paycheck-history" aria-label="All past paychecks">${ICON.clock.replace('<svg', '<svg width="15" height="15" style="display:inline-block;vertical-align:-2px"')} Past</button>` : ''}
    ${list.map(p => {
      const open = m.unsent.some(u => u.date === p.date);
      const mark = p.date >= m.today ? '' : open ? ' •' : ' ✓';
      return `<button class="chip${p.date === sel.date ? ' on' : ''}" data-action="pick-paycheck" data-date="${p.date}">${esc(fmtDate(p.date))}${mark}</button>`;
    }).join('')}</div>`;
  const after = () => {
    // keep the selected paycheck in view (past ones sit to its left)
    const on = $('#pay-chips .chip.on'), box = on?.parentElement;
    if (box) box.scrollLeft += on.getBoundingClientRect().left - box.getBoundingClientRect().left - 70;
  };

  if (!pay) return { title: 'Plan', html: html + notice({ text: 'No salary covers this date.' }), after };

  const lines = (plan.lines || []).filter(l => l.cents > 0 || (l.plannedCents || 0) > 0 || l.sentCents > 0 || l.movedCents);
  const moves = plan.moved?.parts || [];
  const bucket = id => m.bucketById[id];
  const toSend = lines.filter(l => l.cents > 0 || l.sentCents > 0);
  const sentCount = toSend.filter(isDone).length;
  const open = openLines(lines);
  const assigned = (plan.lines || []).reduce((a, l) => a + (l.residual ? l.cents : Math.max(l.cents, l.sentCents || 0)), 0);
  const heldCents = plan.moved?.heldCents || 0; // stays in checking for another month (negative: comes back from it)
  const sentTotal = lines.reduce((a, l) => a + (l.sentCents || 0), 0);

  html += `<div class="card">
    <div class="card-h" style="align-items:flex-start;margin-bottom:0"><div class="eyebrow">${esc(fmtDate(sel.date, { weekday: true, year: past ? true : 'auto' }))} · ${esc(relDays(days))} · paycheck ${sel.index} of the month</div><button class="link" style="flex:none" data-action="edit-takehome" data-date="${sel.date}" aria-label="Edit take-home">Edit${ICON.chevR}</button></div>
    <div class="between" style="align-items:flex-end;margin:4px 0 12px">
      <button class="big" style="font-size:36px;text-align:left" data-action="edit-takehome" data-date="${sel.date}">${money(pay.takeHomeCents)}</button>
      ${pay.source === 'typed' ? statusPill('good', 'Set by you') : k401Changed(pay) ? statusPill('warn', '401(k) edited') : pay.source === 'stub' ? statusPill('good', 'Pay stub') : `<button data-action="incomes">${statusPill('warn', 'Estimate')}</button>`}
    </div>
    ${plan.lines ? stackBar(lines.filter(l => l.cents > 0).map(l => ({ cents: l.cents, color: bucketColor(bucket(l.bucketId)), label: bucket(l.bucketId)?.label })), { tall: true }) : ''}
    <div class="small ink2 mt8">${plan.phase ? `${esc(plan.phase.label)}${plan.extended ? ' (continuing past its end date)' : ''}` : 'No plan phase covers this date — everything goes to the residual bucket.'}</div>
    ${past && plan.lines ? `<div class="small muted">You sent ${money(sentTotal)} of this paycheck${open.length ? ` · ${money(open.reduce((a, l) => a + l.leftCents, 0))} still to go` : ''}.</div>` : ''}
  </div>`;

  if (plan.error) html += notice({ icon: ICON.alert, text: esc(plan.error), actions: '<button class="btn small" data-action="edit-phases">Fix plan</button>' });

  if (plan.lines) {
    html += `<div class="card">
      <div class="card-h"><h2>Transfers</h2><span class="small muted">${sentCount}/${toSend.length} sent</span></div>
      <div class="legend" style="margin-top:0">${lines.map(l => {
        const b = bucket(l.bucketId);
        const sent = l.sentCents || 0;
        const notes = (plan.notices || []).filter(n => n.bucketId === l.bucketId);
        const inbound = (plan.notices || []).filter(n => n.to === l.bucketId);
        const sub = l.residual ? 'Gets whatever is left' : b.purpose || '';
        const diff = l.state === 'partial' ? `sent ${money(sent)} · ${money(l.leftCents)} left`
          : sent > 0 && sent !== l.cents ? `sent ${money(sent)}`
          : !l.catchUpCents && l.plannedCents != null && l.plannedCents !== l.cents ? `planned ${money(l.plannedCents)}` : '';
        return `<div class="legend-row">
          <span class="sw" style="background:${bucketColor(b)}"></span>
          <button class="lbl" style="text-align:left" data-action="edit-sent" data-date="${sel.date}" data-bucket="${esc(b.id)}" data-cents="${l.cents}">
            ${esc(b.label)}<small>${esc(sub)}</small>
            ${notes.map(n => `<small style="color:var(--ink-2)">↳ ${n.reason === 'limit' ? 'Maxed for the year' : `At its ${money(n.capCents, { whole: true })} target`} — ${money(n.cents)} to ${esc(bucket(n.to)?.label)}</small>`).join('')}
            ${inbound.map(n => `<small style="color:var(--ink-2)">↳ includes ${money(n.cents)} from ${esc(bucket(n.bucketId)?.label)}</small>`).join('')}
            ${moves.filter(x => x.bucketId === l.bucketId).map(x => `<small style="color:var(--ink-2)">↳ ${x.cents > 0 ? `${money(x.cents)} moved to ${esc(fmtMonth(x.to, { year: false }))}` : `${money(-x.cents)} from ${esc(fmtMonth(x.from, { year: false }))}`}</small>`).join('')}
            ${l.catchUpCents ? `<small style="color:var(--ink-2)">↳ includes ${money(l.catchUpCents)} catch-up — an earlier paycheck this month was raised after it was sent</small>` : ''}
            ${l.state === 'catchup' ? `<small style="color:var(--ink-2)">↳ ${money(l.leftCents)} short of the plan — your next paycheck makes it up</small>` : ''}
            ${l.redirectCents > 0 ? `<small style="color:var(--ink-2)">↳ this paycheck’s share of ${esc(plan.refill?.label || 'a big expense')}, in place of investing</small>` : ''}
            ${l.redirectCents < 0 ? `<small style="color:var(--ink-2)">↳ paused — ${money(-l.redirectCents)} goes to ${esc(m.bucketById[plan.refill?.bucket]?.label || 'a big expense')} this paycheck</small>` : ''}
            ${l.overSentCents ? `<small style="color:var(--ink-2)">↳ ${money(l.overSentCents)} less than usual — that much extra went to another bucket</small>` : ''}
            ${doc.contributions.some(c => c.paycheck === sel.date && c.bucketId === l.bucketId && c.pendingBuy) ? '<small style="color:var(--ink-2)">↳ buy not logged yet — tap Log buy in Invest</small>' : ''}
          </button>
          <span class="val">${money(l.cents)}${diff ? `<small>${esc(diff)}</small>` : ''}</span>
          ${l.cents > 0 || sent > 0 ? `<button class="tick${isDone(l) ? ' on' : l.state === 'partial' ? ' part' : ''}" data-action="toggle-sent" data-date="${sel.date}" data-bucket="${esc(b.id)}" data-state="${l.state}" data-left="${l.leftCents}" aria-label="${isDone(l) ? `${esc(b.label)} sent — tap to undo` : l.state === 'partial' ? `${esc(b.label)} partly sent` : `Mark ${esc(b.label)} as sent`}">${ICON.check}</button>` : '<span style="width:30px"></span>'}
        </div>`;
      }).join('')}${moves.map(heldRow).join('')}</div>
      <div class="between mt12">
        ${assigned + heldCents === pay.takeHomeCents ? statusPill('good', `All ${money(pay.takeHomeCents)} assigned`) : statusPill('bad', `Off by ${money(Math.abs(pay.takeHomeCents - assigned - heldCents))}`)}
        ${open.length ? `<button class="btn small" data-action="send-all" data-date="${sel.date}" data-index="${sel.index}">Mark ${open.length === toSend.length ? 'all' : 'the rest'} sent</button>` : ''}
      </div>
    </div>`;
  }

  html += k401Card(m, sel, plan, pay);

  html += taxCard(pay);
  if (plan.phase) {
    html += `<div class="card">
      <div class="card-h"><h2>${esc(plan.phase.label)}</h2><button class="link" data-action="edit-phases">Edit plan${ICON.chevR}</button></div>
      <div class="small ink2">${esc(fmtDate(plan.phase.startDate, { year: true }))} – ${esc(fmtDate(plan.phase.endDate, { year: true }))}</div>
      ${plan.phase.note ? `<p class="note mt8" style="margin-bottom:0">${esc(plan.phase.note)}</p>` : ''}
      <button class="btn block mt12" data-action="move-money" data-month="${monthKey(sel.date)}">Move money between months</button>
    </div>`;
  } else {
    html += `<button class="btn block" data-action="edit-phases">Edit plan</button>`;
  }
  return { title: 'Plan', html, after };
}

/** The part of a paycheck that stays in checking for another month, or comes back out of it. */
function heldRow(x) {
  const month = k => esc(fmtMonth(k, { year: false }));
  const early = x.to < x.from; // used before the month it comes from
  const [label, sub] = x.cents > 0
    ? (early ? ['Back into checking', `pays back what ${month(x.to)} used`] : ['Stays in checking', `set aside for ${month(x.to)}`])
    : (early ? ['Out of checking', `until ${month(x.from)} pays it back`] : ['Out of checking', `set aside in ${month(x.from)}`]);
  return `<div class="legend-row"><span class="sw" style="background:var(--muted)"></span><span class="lbl">${label}<small>${sub}</small></span><span class="val">${money(x.cents, { sign: x.cents < 0 })}</span><span style="width:30px"></span></div>`;
}

const thisYear = (k, m) => fmtMonth(k, { year: k.slice(0, 4) !== m.today.slice(0, 4) });

/**
 * Move part of a bucket's money from one month to another. It stays in checking in between, so the
 * bucket that gets the rest is the same in both months.
 */
export function openMoveSheet(m, { bucketId, cents, from, to, onSaved } = {}) {
  const now = monthKey(m.today);
  const shift = (k, n) => addMonths(k + '-01', n).slice(0, 7);
  const list = m.buckets.filter(b => isAllocatable(b) && !b.isResidual).sort((a, b) => (b.isSpending ? 1 : 0) - (a.isSpending ? 1 : 0));
  const rest = m.buckets.find(b => b.isResidual);
  if (!list.length) return;
  const start = from && from >= now ? from : now;
  const fromMonths = Array.from({ length: 13 }, (_, k) => shift(now, k));
  if (!fromMonths.includes(start)) fromMonths.push(start);
  const active = (doc.config.moves || []).filter(x => x.from >= now || x.to >= now);
  const opts = (months, on) => months.map(k => `<option value="${k}"${k === on ? ' selected' : ''}>${esc(thisYear(k, m))}</option>`).join('');
  const label = id => m.bucketById[id]?.label || 'A deleted bucket';
  openSheet({
    title: 'Move money', submitLabel: 'Move',
    body: `
      <p class="note" style="margin:4px 4px 14px">Take some of one month’s money and use it in another. It waits in checking, so ${esc(rest?.label || 'investing')} doesn’t change.</p>
      <label class="field"><span>What</span><select name="bucket">${list.map(b => `<option value="${esc(b.id)}"${b.id === bucketId ? ' selected' : ''}>${esc(b.label)}</option>`).join('')}</select></label>
      <label class="field"><span>Amount ($)</span><input name="amount" inputmode="decimal" autocomplete="off" placeholder="0.00" value="${cents ? (cents / 100).toFixed(2) : ''}"></label>
      <div class="grid2">
        <label class="field"><span>Take it from</span><select name="from">${opts(fromMonths, start)}</select></label>
        <label class="field"><span>Use it in</span><select name="to"></select></label>
      </div>
      <div class="card" style="padding:14px 16px" id="mv-card"></div>
      <p class="err" id="mv-err"></p>
      ${active.length ? `<div class="group-h">Already moved</div><div class="card flush"><div class="rows plain" style="margin:0">${active.map(x => `<div class="row"><span class="row-main"><span class="row-title" style="display:block">${money(x.cents, { mask: false })} · ${esc(label(x.bucketId))}</span><span class="row-sub" style="display:block">${esc(thisYear(x.from, m))} → ${esc(thisYear(x.to, m))}</span></span><button type="button" class="btn small" data-undo="${esc(x.id)}">Undo</button></div>`).join('')}</div></div>` : ''}`,
    onMount: (root, sheet) => {
      const f = sheet.form.elements;
      const sync = () => {
        // Spending money can cover a month that's over (you already used it); other buckets can't be sent to anymore.
        const back = m.bucketById[f.bucket.value]?.isSpending ? 3 : 0;
        const months = Array.from({ length: 13 + back }, (_, k) => shift(now, k - back)).filter(k => k !== f.from.value);
        const want = f.to.value || to || shift(f.from.value, 1);
        f.to.innerHTML = opts(months, months.includes(want) ? want : months.find(k => k > f.from.value) || months[months.length - 1]);
        $('#mv-card', root).innerHTML = movePreview(m, readMove(m, f), rest);
      };
      root.addEventListener('input', sync);
      root.addEventListener('change', sync);
      root.addEventListener('click', e => {
        const id = e.target.closest('[data-undo]')?.dataset.undo;
        if (!id) return;
        doc.config = removeMove(doc.config, id);
        save(); sheet.close(); toast('Moved back');
        window.dispatchEvent(new Event('ledger:render'));
      });
      sync();
    },
    onSubmit: form => {
      const r = readMove(m, form.elements);
      if (r.error) { $('#mv-err', form).textContent = r.error; return false; }
      doc.config = addMove(doc.config, r.move);
      save();
      toast(`Moved ${money(r.move.cents)} from ${fmtMonth(r.move.from, { year: false })} to ${fmtMonth(r.move.to, { year: false })}`);
      window.dispatchEvent(new Event('ledger:render'));
      onSaved?.(r.move);
    },
  });
}

/** The form as a move, or what's wrong with it (`blank`: nothing typed yet). */
function readMove(m, f) {
  const b = m.bucketById[f.bucket.value], from = f.from.value, to = f.to.value;
  const cents = parseCents(f.amount.value || '');
  const when = { today: m.today, sent: doc.contributions.filter(c => c.paycheck && c.bucketId === b.id).map(c => c.paycheck) };
  const max = movable(doc.config, b.id, from, when);
  const ctx = { bucket: b, from, to, max };
  if (!f.amount.value.trim()) return { ...ctx, blank: true, error: 'Enter an amount.' };
  if (!Number.isFinite(cents) || cents <= 0) return { ...ctx, error: 'Enter a dollar amount.' };
  if (cents > max) return { ...ctx, error: max > 0 ? `${fmtMonth(from)} only has ${money(max, { mask: false })} of ${b.label} to move.` : `${fmtMonth(from)} has no ${b.label} left to move.` };
  const move = planMove(doc.config, { id: newId('m'), bucketId: b.id, cents, from, to }, when);
  if (!b.isSpending && !move.give.length) return { ...ctx, error: `${fmtMonth(to)}’s ${b.label} has already been sent.` };
  return { ...ctx, move };
}

/** What a move changes: the bucket in both months, and what the rest-of-it bucket gets (nothing, normally). */
function movePreview(m, r, rest) {
  const name = k => esc(fmtMonth(k, { year: false }));
  if (r.blank) return `<div class="small muted">${name(r.from)} has ${money(r.max, { mask: false })} of ${esc(r.bucket.label)} you can move.</div>`;
  if (r.error) return `<div class="small bad">${esc(r.error)}</div>`;
  const { move, bucket } = r;
  const alt = addMove(doc.config, move);
  const months = [move.from, move.to].sort();
  const dollars = c => money(c, { mask: false });
  const amount = (config, k) => bucket.isSpending ? monthlyBudget(config, k).cents
    : m.monthPlanned(config, bucket.id, k);
  const row = (what, a, b) => `<div class="between" style="padding:3px 0"><span class="small muted">${what}</span><strong class="num" style="white-space:nowrap">${a === b ? `${dollars(b)} · same` : `${dollars(a)} → ${dollars(b)}`}</strong></div>`;
  const span = Math.max(24, (Number(months[1].slice(0, 4)) - yearOf(m.today)) * 12 + 13);
  const gets = (proj, k) => (proj?.paychecks || []).filter(p => monthKey(p.date) === k).reduce((a, p) => a + (p.lines.find(l => l.bucketId === rest?.id)?.cents || 0), 0);
  const before = m.projection(span), after = m.tryConfig(alt, span);
  const held = move.take.reduce((a, x) => a + x.cents, 0);
  const note = !held ? `${name(move.from)}’s money was already sent, so there’s nothing to transfer. Only the two budgets change.`
    : move.to > move.from ? `Leave ${dollars(held)} in checking from the ${move.take.map(x => esc(fmtDate(x.date))).join(' and ')} paycheck${move.take.length > 1 ? 's' : ''}.${held < move.cents ? ' The rest was already sent.' : ''}`
    : `${move.to < monthKey(m.today) ? `The ${dollars(held)} ${name(move.to)} used already came out of checking.` : `${dollars(held)} comes out of checking first.`} The ${move.take.map(x => esc(fmtDate(x.date))).join(' and ')} paycheck${move.take.length > 1 ? 's put' : ' puts'} it back.`;
  const group = (title, rows) => `<div class="stub-sec" style="margin-top:0">${esc(title)}</div>${rows.join('')}`;
  return `${group(bucket.label, months.map(k => row(name(k), amount(doc.config, k), amount(alt, k))))}
    ${rest ? `<div style="height:10px"></div>${group(rest.label, months.filter(k => k >= monthKey(m.today)).map(k => row(name(k), gets(before, k), gets(after, k))))}` : ''}
    <div class="small muted mt8">${note}</div>`;
}

/** A take-home from a real stub that no longer matches it, because you changed the 401(k). */
export const k401Changed = pay => !!pay.k401Edit && pay.source === 'stub' && !pay.netKept && (!pay.stub || !!pay.stub.edited);

/** "6%", "6.5%": a share of gross without a needless ".0". */
const share = (cents, gross) => (gross > 0 ? `${+(cents / gross * 100).toFixed(1)}%` : '0%');

// 401(k): pre-tax and Roth deferrals plus the match, all paid by payroll. The percentages come from the
// amounts shown, so the two can't disagree.
function k401Card(m, sel, plan, pay) {
  const k = m.buckets.find(b => b.kind === 'pretax');
  if (!k && !(pay.deferralCents > 0) && !pay.k401Edit) return '';
  const limit = taxYear(yearOf(sel.date)).limits.k401;
  const ytd = m.ytd[k?.id] || 0;
  // The projection stops deferrals at the annual limit; the Roth part is the one cut first.
  const total = plan.deferralCents ?? pay.deferralCents;
  const preTax = Math.min(pay.preTaxDeferralCents, total);
  const roth = total - preTax;
  const row = (color, label, sub, cents) => `<div class="legend-row"><span class="sw" style="background:${color}"></span><span class="lbl">${label}<small>${sub}</small></span><span class="val">${money(cents)}</span></div>`;
  const edit = pay.k401Edit;
  return `<div class="card">
      <div class="card-h"><h2>401(k)</h2><button class="link" data-action="edit-k401" data-date="${sel.date}" aria-label="Edit 401(k) contributions">Edit${ICON.chevR}</button></div>
      <div class="small muted" style="margin:-6px 0 4px">Taken out by payroll, before your take-home${edit ? `. <strong class="ink2">${edit.once ? 'You set this paycheck’s amounts.' : `You set these amounts from ${esc(fmtDate(edit.origin || edit.from))} on.`}</strong>` : ''}</div>
      <div class="legend" style="margin-top:0">
        ${pay.preTaxDeferralCents > 0 ? row(bucketColor(k), 'Before tax', `${share(preTax, pay.grossCents)} of gross · lowers your taxes now`, preTax) : ''}
        ${pay.rothDeferralCents > 0 ? row('var(--s5)', 'Roth', `${share(roth, pay.grossCents)} of gross · after tax, tax-free later`, roth) : ''}
        ${pay.deferralCents > 0 ? row(`${bucketColor(k)};opacity:.5`, 'Employer match', `${share(plan.matchCents ?? pay.matchCents, pay.grossCents)} of gross, per paycheck`, plan.matchCents ?? pay.matchCents) : '<div class="small ink2" style="padding:8px 0">Nothing goes in from this paycheck.</div>'}
      </div>
      <div class="mt12">${meter(ytd / limit, { color: bucketColor(k), thin: true })}</div>
      <div class="meter-legend"><span>${money(ytd, { whole: true })} deferred in ${yearOf(m.today)}</span><span>limit ${money(limit, { whole: true })}</span></div>
      ${worthRow(m, k)}
    </div>`;
}

/** What the account is worth, next to what goes in, so the two aren't mixed up. */
function worthRow(m, k) {
  const w = k && k401Worth({ config: m.config, snapshots: doc.snapshots, asOf: m.today });
  if (!w || (m.balances[k.id]?.source === 'live' && m.balances[k.id].priced)) return '';
  return `<div class="between mt12" style="border-top:1px solid var(--hairline);padding-top:12px"><span style="min-width:0">${w.known
    ? `<strong style="font-weight:620">Worth ${money(w.valueCents)}</strong><span class="small" style="display:block"><span class="${w.gainCents >= 0 ? 'good' : 'bad'}">${money(w.gainCents, { sign: true })} (${pct(w.gainPct, 1, { sign: true })})</span> <span class="muted">on ${money(w.putInCents)} put in</span></span>`
    : '<strong style="font-weight:620">What’s it worth now?</strong><span class="small muted" style="display:block">Entered separately from what goes in</span>'}</span>
    <button class="btn small" style="flex:none" data-action="k401-value">${w.known ? 'Update' : 'Enter value'}</button></div>`;
}

/**
 * Change what goes into the 401(k): dollars or percent, for one paycheck or from it on. Opened from
 * the Plan tab's 401(k) card, and from a salary whose 401(k) comes from its pay stub.
 */
export function openK401Sheet(m, date, { onSaved } = {}) {
  const pay = payFor(date, doc.config.incomes, m.periods);
  if (!pay) return;
  const gross = pay.grossCents, edit = pay.k401Edit;
  const NAMES = ['pretax', 'roth', 'match'];
  const text = { cents: c => (c / 100).toFixed(2), rate: r => String(+(r * 100).toFixed(2)) };
  let unit = edit?.unit || 'cents';
  let once = !!edit?.once;
  // A real take-home either stays (the amounts were wrong) or moves with the 401(k) (you changed it).
  // For the paycheck the stub is for there's nothing to ask: it's what you were paid.
  const real = pay.source === 'stub', fixed = real && coversStub(pay.income, { from: date });
  const keepAtFirst = real && (!edit || netStays(pay.income, edit));
  let keep = keepAtFirst;
  const trial = (values, keepNet) => setK401(doc.config.incomes, { date, once, unit, ...values, ...(real && !fixed ? { keepNet } : {}) });
  const first = (edit ? [edit.preTax, edit.roth, edit.match] : [pay.preTaxDeferralCents, pay.rothDeferralCents, pay.matchCents]).map(text[unit]);
  const day = fmtDate(date, { year: false });
  const label = (name, what) => `<label class="field"><span>${what} <span data-unit></span></span><input name="${name}" inputmode="decimal" autocomplete="off" placeholder="0"></label>`;
  openSheet({
    title: '401(k) contributions', submitLabel: 'Save',
    body: `
      <p class="note" style="margin:4px 4px 12px">What goes in from each paycheck, not what the account is worth now. <button type="button" class="link" id="k-worth" style="display:inline;font-size:inherit;color:var(--ink);text-decoration:underline">Enter its value instead</button></p>
      <div class="seg" id="k-unit" style="margin:4px 0 14px"><button type="button" data-unit-pick="cents">$ per paycheck</button><button type="button" data-unit-pick="rate">% of pay</button></div>
      <div class="grid2">${label('pretax', 'Before tax')}${label('roth', 'Roth')}</div>
      ${label('match', 'Employer match')}
      <div class="group-h" style="margin-top:4px">Applies to</div>
      <div class="seg" id="k-scope"><button type="button" data-once="0">${esc(day)} and after</button><button type="button" data-once="1">Only ${esc(day)}</button></div>
      <p class="note" id="k-hint" style="margin:8px 4px 14px"></p>
      ${real && !fixed ? `<div class="group-h">Your take-home</div>
      <div class="seg" id="k-net"><button type="button" data-keep="1">Stays the same</button><button type="button" data-keep="0">Changes with it</button></div>
      <p class="note" id="k-net-hint" style="margin:8px 4px 14px"></p>` : ''}
      <div class="card" style="padding:14px 16px">
        <div class="between"><span class="small muted">Into your 401(k)</span><strong id="k-total">—</strong></div>
        <div class="between mt8"><span class="small muted">Take-home</span><strong id="k-home">—</strong></div>
        <div class="small muted mt8" id="k-note"></div>
      </div>
      <p class="err" id="k-err"></p>
      ${edit ? `<button type="button" class="btn danger block" id="k-clear">${edit.once ? 'Undo this paycheck’s change' : pay.income.stub ? 'Go back to the pay stub’s amounts' : 'Go back to the salary’s percentages'}</button>` : ''}`,
    onMount: (root, sheet) => {
      const f = sheet.form.elements;
      const show = vals => NAMES.forEach((n, i) => { f[n].value = vals[i]; });
      show(first);
      let seen = null; // the values each unit showed at the last switch, so flipping back and forth never drifts
      const sync = () => {
        root.querySelectorAll('[data-unit-pick]').forEach(b => b.classList.toggle('on', b.dataset.unitPick === unit));
        root.querySelectorAll('[data-once]').forEach(b => b.classList.toggle('on', (b.dataset.once === '1') === once));
        root.querySelectorAll('[data-unit]').forEach(s => { s.textContent = unit === 'cents' ? '($)' : '(%)'; });
        $('#k-hint', root).textContent = once
          ? 'Every other paycheck stays as it is.'
          : `Every paycheck from ${fmtDate(date, { year: true })} on, including later salaries you’ve already entered.${unit === 'cents' ? ' Dollar amounts stay the same if your pay changes; pick % if your plan takes a percentage.' : ''}`;
        root.querySelectorAll('[data-keep]').forEach(b => b.classList.toggle('on', (b.dataset.keep === '1') === keep));
        if ($('#k-net-hint', root)) $('#k-net-hint', root).textContent = keep ? 'The amounts here were wrong, but your pay is right.' : 'You’re changing what you contribute, so your pay changes too.';
        const r = readK401(f, unit);
        const next = r.error ? null : payFor(date, trial(r.values, keep), m.periods);
        $('#k-total', root).textContent = next ? `${money(next.deferralCents, { mask: false })}${next.matchCents ? ` + ${money(next.matchCents, { mask: false })} match` : ''}` : '—';
        $('#k-home', root).textContent = next ? money(next.takeHomeCents, { mask: false }) : '—';
        const diff = next ? next.takeHomeCents - pay.takeHomeCents : 0;
        const limit = taxYear(yearOf(date)).limits.k401;
        $('#k-note', root).textContent = [
          pay.source === 'typed' ? 'Take-home stays what you typed for this paycheck.' : fixed ? 'Take-home stays what this pay stub says you got.' : '',
          diff ? `${money(Math.abs(diff), { mask: false })} ${diff > 0 ? 'more' : 'less'} than now, after the tax change (an estimate).` : '',
          next && !once && next.deferralCents * m.periods > limit ? `A full year at this rate is over the ${money(limit, { whole: true, mask: false })} limit, so contributions stop when you reach it.` : '',
        ].filter(Boolean).join(' ');
      };
      root.addEventListener('input', sync);
      root.addEventListener('click', e => {
        const u = e.target.closest('[data-unit-pick]')?.dataset.unitPick, o = e.target.closest('[data-once]')?.dataset.once, n = e.target.closest('[data-keep]')?.dataset.keep;
        if (n != null) { keep = n === '1'; sync(); }
        if (o != null) { once = o === '1'; sync(); }
        if (u && u !== unit) {
          const was = NAMES.map(n => f[n].value);
          const r = readK401(f, unit);
          const other = seen && seen[unit]?.join() === was.join() ? seen[u] : null;
          const now = other || (r.error ? ['', '', ''] : [r.values.preTax, r.values.roth, r.values.match].map(v => (u === 'rate' ? text.rate(v / gross) : text.cents(Math.round(v * gross)))));
          seen = { [unit]: was, [u]: now };
          unit = u;
          show(now);
          sync();
        }
      });
      $('#k-worth', root).addEventListener('click', () => { sheet.close(); openK401ValueSheet(model()); });
      $('#k-clear', root)?.addEventListener('click', () => {
        doc.config.incomes = clearK401(doc.config.incomes, date);
        save(); sheet.close(); toast('401(k) edit removed');
        window.dispatchEvent(new Event('ledger:render'));
        onSaved?.();
      });
      sync();
    },
    onSubmit: form => {
      const f = form.elements;
      const err = msg => { $('#k-err', form).textContent = msg; return false; };
      if (NAMES.every((n, i) => f[n].value === first[i]) && unit === (edit?.unit || 'cents') && once === !!edit?.once && keep === keepAtFirst) return;
      const r = readK401(f, unit);
      if (r.error) return err(r.error);
      const incomes = trial(r.values, keep);
      const next = payFor(date, incomes, m.periods);
      if (!(next.takeHomeCents > 0)) return err('That’s more than this paycheck can cover.');
      doc.config.incomes = incomes;
      save();
      toast(once ? `401(k) updated for ${fmtDate(date)} only` : `401(k) updated from ${fmtDate(date)} on`);
      window.dispatchEvent(new Event('ledger:render'));
      onSaved?.();
    },
  });
}

/** Type what a paycheck really pays you. It wins over the pay stub, the estimate and any 401(k) edit. */
export function openTakeHomeSheet(m, date) {
  const incomes = doc.config.incomes;
  const pay = payFor(date, incomes, m.periods);
  if (!pay) return;
  const set = pay.takeHomeSet;
  const { takeHome, ...bare } = pay.income;
  const under = payFor(date, [bare], m.periods); // what the plan would use if you hadn't typed anything
  const from = under.source === 'stub' ? (under.stub && !k401Changed(under) ? 'Your pay stub' : 'From your pay stub') : 'Ledger’s estimate';
  const day = fmtDate(date, { year: false });
  const next = incomes.filter(i => i.from > date).sort((a, b) => a.from.localeCompare(b.from))[0];
  const later = nextPayday(addDays(date, 1))?.date;
  const single = !!next && !(later < next.from); // this salary has no paycheck after this one
  const until = next ? ` until your next salary starts on ${fmtDate(next.from, { year: true })}` : '';
  let once = single || !!set?.once;
  const first = (pay.takeHomeCents / 100).toFixed(2), onceAtFirst = once;
  const plan = m.planFor([...m.pastPaydays, ...m.upcoming].find(p => p.date === date) || { date, index: 1 });
  const rest = plan.lines?.find(l => l.residual);
  const restLabel = m.bucketById[rest?.bucketId]?.label;
  openSheet({
    title: 'Take-home pay', submitLabel: 'Save',
    body: `
      <label class="field"><span>What you get on ${esc(day)} ($)</span><input name="amount" inputmode="decimal" autocomplete="off" placeholder="0.00" value="${first}"></label>
      ${single ? '' : `<div class="group-h" style="margin-top:4px">Applies to</div>
      <div class="seg" id="t-scope"><button type="button" data-once="0">${esc(day)} and after</button><button type="button" data-once="1">Only ${esc(day)}</button></div>`}
      <p class="note" id="t-hint" style="margin:8px 4px 14px"></p>
      <div class="card" style="padding:14px 16px">
        <div class="between"><span class="small muted">${from}</span><strong>${money(under.takeHomeCents, { mask: false })}</strong></div>
        <div class="small muted mt8" id="t-note"></div>
      </div>
      <p class="err" id="t-err"></p>
      ${set ? `<button type="button" class="btn danger block" id="t-clear">${set.once && takeHome.some(t => !t.once && t.from <= date) ? 'Undo this paycheck’s amount' : under.source === 'stub' ? 'Go back to the pay stub' : 'Go back to the estimate'}</button>` : ''}`,
    onMount: (root, sheet) => {
      const f = sheet.form.elements;
      const sync = () => {
        root.querySelectorAll('[data-once]').forEach(b => b.classList.toggle('on', (b.dataset.once === '1') === once));
        $('#t-hint', root).textContent = single ? `Just this paycheck. Your next salary starts on ${fmtDate(next.from, { year: true })} and has its own take-home.`
          : once ? 'Every other paycheck stays as it is.' : `Every paycheck from ${day} on${until}.`;
        $('#t-err', root).textContent = '';
        const cents = parseCents(f.amount.value);
        const diff = Number.isFinite(cents) && cents > 0 ? cents - pay.takeHomeCents : 0;
        const short = rest ? -(rest.cents + diff) : 0;
        $('#t-note', root).textContent = [
          'What you type here is used instead, whatever your 401(k) or taxes say.',
          !diff || !restLabel || date < m.today ? '' : short > 0 ? `That’s ${money(short, { mask: false })} less than your plan sends from this paycheck.`
            : `${restLabel} gets ${money(Math.abs(diff), { mask: false })} ${diff > 0 ? 'more' : 'less'} from this paycheck.`,
        ].filter(Boolean).join(' ');
      };
      root.addEventListener('input', sync);
      root.addEventListener('click', e => {
        const o = e.target.closest('[data-once]')?.dataset.once;
        if (o != null) { once = o === '1'; sync(); }
      });
      $('#t-clear', root)?.addEventListener('click', () => {
        doc.config.incomes = clearTakeHome(doc.config.incomes, date);
        save(); sheet.close(); toast('Typed take-home removed');
        window.dispatchEvent(new Event('ledger:render'));
      });
      sync();
    },
    onSubmit: form => {
      const value = form.elements.amount.value;
      if (set && value === first && once === onceAtFirst) return;
      const cents = parseCents(value);
      if (!Number.isFinite(cents) || cents <= 0) { $('#t-err', form).textContent = 'Enter the amount that lands in your account.'; return false; }
      doc.config.incomes = setTakeHome(doc.config.incomes, { date, once, cents });
      save();
      toast(once ? `Take-home set for ${fmtDate(date)}` : `Take-home set from ${fmtDate(date)} on`);
      window.dispatchEvent(new Event('ledger:render'));
    },
  });
}

/** The form's amounts as an entry's values: cents, or shares of gross. Blank counts as 0. */
function readK401(f, unit) {
  const read = v => {
    const s = v.trim().replace('%', '');
    if (!s) return 0;
    const c = parseCents(s);
    return unit === 'cents' ? c : c / 10000;
  };
  const [preTax, roth, match] = [read(f.pretax.value), read(f.roth.value), read(f.match.value)];
  if (![preTax, roth, match].every(v => Number.isFinite(v) && v >= 0)) return { error: unit === 'cents' ? 'Enter dollar amounts, like 250.00.' : 'Enter percentages, like 6 or 7.5.' };
  if (unit === 'rate' && preTax + roth > 1 + 1e-9) return { error: 'Before tax and Roth together can’t be more than 100%.' };
  if (match > preTax + roth + 1e-9) return { error: 'The employer match can’t be more than you put in.' };
  return { values: { preTax, roth, match } };
}

// "Where gross pay goes": the pay stub's own lines when you've entered one, otherwise the estimate.
function taxCard(pay) {
  return pay.stub && pay.stub.net > 0 ? stubCard(pay) : estimateCard(pay);
}

/** Share of gross, with two decimals for the small lines (Medicare reads 1.45%, not 1.5%). */
const pctOf = (cents, gross) => pct(cents / gross, cents > 0 && cents / gross < 0.02 ? 2 : 1);

const legendRow = (p, gross) => `<div class="legend-row${p.total ? ' total' : ''}${p.placeholder ? ' placeholder' : ''}">
  <span class="sw" style="background:${p.color || 'transparent'}"></span>
  <span class="lbl">${esc(p.label)}${p.sub ? `<small>${esc(p.sub)}</small>` : ''}</span>
  <span class="val">${p.placeholder ? '—' : money(p.cents)}<small>${p.placeholder ? 'not entered yet' : p.noPct ? '' : pctOf(p.cents, gross)}</small></span>
</div>`;

function rateTiles(pay, taxCents, grossCents) {
  const mr = pay.pay.marginal;
  return `<div class="tiles mt12" style="margin-bottom:0">
      <div class="tile" style="box-shadow:none;background:var(--surface-2)"><div class="tile-label">Marginal rate</div><div class="tile-value">${pct(mr.total)}</div><div class="tile-note">${pct(mr.federal, 0)} fed · ${pct(mr.state, 1)} NY · ${pct(mr.city, 2)} NYC</div></div>
      <div class="tile" style="box-shadow:none;background:var(--surface-2)"><div class="tile-label">Effective rate</div><div class="tile-value">${pct(taxCents / grossCents)}</div><div class="tile-note">all taxes ÷ gross</div></div>
    </div>`;
}

function k401Note(pay) {
  const c = pay.pay;
  if (!(pay.deferralCents > 0)) return '';
  const keep = Math.round((1 - c.marginal.total) * 100);
  const keepAfter = Math.round((1 - c.headroom.rateAfter) * 100);
  const roth = pay.rothDeferralCents > 0;
  return `<p class="note mt12" style="margin-bottom:0">Each extra $100 into the ${roth ? 'pre-tax ' : ''}401(k) costs about <strong class="ink2">$${keep}</strong> of take-home${c.headroom.usableCents > 0 ? ` for the next ${money(c.headroom.usableCents, { whole: true })} a year; after that, about $${keepAfter}` : ''}.${roth ? ' Into the Roth 401(k), the full $100: no tax break now, tax-free later.' : ''}</p>`;
}

const STUB_SECTIONS = [['earnings', 'Earnings', 'Gross pay'], ['tax', 'Taxes', 'Total taxes'], ['pretax', 'Before-tax deductions', 'Total before tax'], ['aftertax', 'After-tax deductions', 'Total after tax']];
const stubColor = l => (l.k401 === 'pretax' || l.k401 === 'match' ? 'var(--s8)' : l.k401 === 'roth' ? 'var(--s5)' : l.group === 'tax' ? 'var(--t2)' : l.group === 'earnings' ? '' : 'var(--base)');

function stubCard(pay) {
  const s = pay.stub, g = s.gross;
  const k401 = s.k401.preTax + s.k401.roth;
  const bar = [
    { label: 'Take-home', cents: s.net, color: 'var(--s1)' },
    { label: 'Taxes', cents: s.taxes, color: 'var(--t2)' },
    { label: 'Pre-tax 401(k)', cents: s.k401.preTax, color: 'var(--s8)' },
    { label: 'Roth 401(k)', cents: s.k401.roth, color: 'var(--s5)' },
    { label: 'Other deductions', cents: s.deductions - k401, color: 'var(--base)' },
  ].filter(p => p.cents > 0);
  const section = ([group, title, totalLabel]) => {
    const lines = s.lines.filter(l => l.group === group);
    if (!lines.length) return '';
    const total = lines.reduce((a, l) => a + l.cents, 0);
    return `<div class="stub-sec">${esc(title)}</div><div class="legend" style="margin-top:0">
      ${lines.map(l => legendRow({ label: l.label, cents: l.cents, color: stubColor(l) }, g)).join('')}
      ${lines.length > 1 ? legendRow({ label: totalLabel, cents: total, total: true }, g) : ''}
    </div>`;
  };
  const employer = s.lines.filter(l => l.group === 'employer');
  const typed = pay.source === 'typed';
  const diff = typed ? 0 : s.net - pay.estimatedTakeHomeCents;
  return `<div class="card">
    <div class="card-h"><h2>Where gross pay goes</h2><span class="small muted">${money(g)} per paycheck</span></div>
    ${stackBar(bar, { tall: true })}
    <div class="small muted mt8">From your ${esc(fmtDate(s.date, { year: true }))} pay stub${s.edited ? ', with the 401(k) amounts you set' : ''} · percentages are of gross pay</div>
    ${STUB_SECTIONS.map(section).join('')}
    <div class="legend" style="margin-top:10px;border-top:1px solid var(--hairline);padding-top:6px">${legendRow({ label: 'Take-home (net pay)', cents: s.net, color: 'var(--s1)', total: true }, g)}</div>
    ${s.gapCents ? `<p class="note mt8" style="margin-bottom:0"><strong class="ink2">These lines don’t quite add up.</strong> ${typed && !s.edited ? 'They' : 'With the 401(k) amounts you entered they'} leave ${money(s.net + s.gapCents)}, ${money(Math.abs(s.gapCents))} ${s.gapCents > 0 ? 'more' : 'less'} than the take-home ${typed ? 'you typed. The plan uses yours.' : 'on the stub. The plan uses the stub’s take-home.'}</p>` : ''}
    ${employer.length ? `<div class="stub-sec">Paid by your employer · not in your pay</div><div class="legend" style="margin-top:0">${employer.map(l => legendRow({ label: l.label, cents: l.cents, color: stubColor(l), noPct: true }, g)).join('')}</div>` : ''}
    ${rateTiles(pay, s.taxes, g)}
    ${k401Note(pay)}
    ${diff ? `<p class="note mt8" style="margin-bottom:0">Ledger’s estimate for the same pay is ${money(pay.estimatedTakeHomeCents)}, ${money(Math.abs(diff))} ${diff > 0 ? 'less' : 'more'} than your stub. The plan uses your stub for every paycheck until your next salary entry starts.</p>` : ''}
  </div>`;
}

function estimateCard(pay) {
  const c = pay.pay, pp = c.perPaycheck;
  const x = pay.extras || { earnings: [], deductions: [] };
  const listedPreTax = x.deductions.filter(d => d.pretax).reduce((a, d) => a + d.cents, 0);
  const legacyPreTax = Math.max(0, pp.otherPreTax - listedPreTax);
  const ded = d => ({ label: d.label, sub: d.pretax ? 'before tax' : 'after tax', cents: d.cents, color: 'var(--base)', placeholder: d.cents === 0 });
  const parts = [
    { label: 'Take-home', cents: pp.takeHome, color: 'var(--s1)' },
    { label: pp.rothDeferral > 0 ? 'Pre-tax 401(k)' : '401(k)', cents: pp.deferral, color: 'var(--s8)' },
    { label: 'Roth 401(k) · after tax', cents: pp.rothDeferral, color: 'var(--s5)' },
    ...x.deductions.filter(d => d.pretax).map(ded),
    { label: 'Other pre-tax (benefits)', cents: legacyPreTax, color: 'var(--base)' },
    { label: 'Social Security', cents: pp.socialSecurity, color: 'var(--t1)' },
    { label: 'Medicare', cents: pp.medicare, color: 'var(--t1)' },
    { label: 'Federal income tax', cents: pp.federal, color: 'var(--t2)' },
    { label: 'New York State', cents: pp.state, color: 'var(--t3)' },
    { label: 'New York City', cents: pp.city, color: 'var(--t4)' },
    { label: 'NY Paid Family Leave', cents: pp.paidLeave, color: 'var(--t3)' },
    ...x.deductions.filter(d => !d.pretax).map(ded),
  ].filter(p => p.cents > 0 || p.placeholder);
  const taxes = pp.fica + pp.federal + pp.state + pp.city + pp.paidLeave;
  const salary = pp.gross - pp.otherEarnings;
  const typed = pay.source === 'typed';
  const stubDiff = pay.source !== 'estimate' ? pay.takeHomeCents - pay.estimatedTakeHomeCents : 0;
  const placeholders = x.deductions.filter(d => d.cents === 0).map(d => d.label);
  return `<div class="card">
    <div class="card-h"><h2>Where gross pay goes</h2><span class="small muted">${money(pp.gross)} per paycheck</span></div>
    ${x.earnings.length ? `<div class="small muted" style="margin:-4px 0 8px">Salary ${money(salary)}${x.earnings.map(e => ` + ${esc(e.label)} ${money(e.cents)}`).join('')}</div>` : ''}
    ${stackBar(parts.filter(p => p.cents > 0), { tall: true })}
    <div class="legend">${parts.map(p => legendRow(p, pp.gross)).join('')}</div>
    ${rateTiles(pay, taxes, pp.gross)}
    ${k401Note(pay)}
    ${placeholders.length && !typed ? `<p class="note mt8" style="margin-bottom:0"><strong class="ink2">Still to fill in:</strong> ${esc(placeholders.join(', '))}. Take-home will drop once they’re in. Add the amounts under Settings → Income.</p>` : ''}
    ${stubDiff && typed ? `<p class="note mt8" style="margin-bottom:0">The take-home you typed is ${money(Math.abs(stubDiff))} ${stubDiff < 0 ? 'lower' : 'higher'} than this estimate. The plan uses yours.</p>` : ''}
    ${stubDiff && !typed ? `<p class="note mt8" style="margin-bottom:0">Your pay stub is ${money(Math.abs(stubDiff))} ${stubDiff < 0 ? 'lower' : 'higher'} than this estimate — usually benefits deductions. The plan uses your stub.</p>` : ''}
    <p class="note mt8" style="margin-bottom:0">Estimate for a single filer in NYC${c.estimatedTables ? ` using ${c.year} tax tables (newer ones aren’t published yet)` : ''}. Ignores credits and other income — your pay stub is the authority.</p>
  </div>`;
}

/** Existing sent records for a paycheck + bucket; false if one has a logged buy and you'd rather keep it. */
function clearSent(date, bucketId) {
  const existing = doc.contributions.filter(c => c.paycheck === date && c.bucketId === bucketId);
  const withBuys = existing.filter(c => c.buyIds?.length);
  if (withBuys.length) {
    const what = doc.purchases.filter(p => withBuys.some(c => c.buyIds.includes(p.id))).map(p => `${p.ticker} ${+p.shares.toFixed(4)} sh`).join(', ');
    if (!confirm(`This also removes the buy you logged (${what}) from your holdings. Continue?`)) return false;
  }
  for (const c of existing) removeContribution(c);
  return true;
}

/** Mark `cents` as sent and, for an investment account, ask what was bought. */
function sendNow(date, bucketId, cents, delay = 60) {
  const c = addSent(date, bucketId, cents);
  save();
  const acct = liveAccountFor(bucketId);
  if (acct) setTimeout(() => openBuySheet(model(), acct.id, c.id), delay);
}

/** Part of a transfer has gone out: send the rest, call it done, or undo it. */
function openPartialSheet(m, date, bucketId, left) {
  const b = m.bucketById[bucketId];
  const sent = doc.contributions.filter(c => c.paycheck === date && c.bucketId === bucketId).reduce((a, c) => a + c.cents, 0);
  openSheet({
    title: b.label,
    body: `<p class="note" style="text-align:center;margin:8px 4px 16px">You’ve sent ${money(sent, { mask: false })} from the ${esc(fmtDate(date))} paycheck. ${money(left, { mask: false })} of the plan is left.</p>
      <button type="button" class="btn primary block" data-do="rest">${ICON.check}I’ve sent the other ${money(left, { mask: false })}</button>
      <button type="button" class="btn block mt12" data-do="final">That’s all I’m sending this time</button>
      <button type="button" class="btn danger block mt12" data-do="undo">Undo — nothing was sent</button>`,
    onMount: (root, sheet) => root.addEventListener('click', e => {
      const what = e.target.closest('[data-do]')?.dataset.do;
      if (!what) return;
      if (what === 'undo' && !clearSent(date, bucketId)) return;
      if (what === 'final') doc.contributions.filter(c => c.paycheck === date && c.bucketId === bucketId).forEach(c => { c.final = true; });
      sheet.close();
      if (what === 'rest') sendNow(date, bucketId, left, 260);
      save();
      window.dispatchEvent(new Event('ledger:render'));
    }),
  });
}

/** Every past paycheck, newest first, with whether its transfers went out. */
function openPaycheckHistory(m) {
  const rows = [...m.pastPaydays].reverse().map(pd => {
    const plan = m.planFor(pd);
    const lines = (plan.lines || []).filter(l => l.cents > 0 || l.sentCents > 0);
    const sent = lines.reduce((a, l) => a + (l.sentCents || 0), 0);
    const open = openLines(lines);
    const status = !plan.pay ? 'No salary on record' : !lines.length ? '' : !open.length ? `All sent · ${money(sent)}` : sent ? `${money(sent)} sent · ${money(open.reduce((a, l) => a + l.leftCents, 0))} to go` : 'Nothing marked as sent';
    return `<button type="button" class="row" data-pick="${pd.date}">
      <span class="avatar round" style="${open.length ? '' : 'background:var(--ink);color:var(--surface)'}">${open.length ? ICON.clock.replace('<svg', '<svg width="18" height="18"') : ICON.check.replace('<svg', '<svg width="18" height="18"')}</span>
      <span class="row-main"><span class="row-title" style="display:block">${esc(fmtDate(pd.date, { weekday: true, year: true }))}</span><span class="row-sub" style="display:block">${esc(status)}</span></span>
      <span class="row-end"><span class="v">${plan.pay ? money(plan.pay.takeHomeCents) : '—'}</span></span></button>`;
  });
  openSheet({
    title: 'Past paychecks',
    body: `<div class="card flush"><div class="rows" style="margin:0">${rows.join('') || '<div class="empty">No past paychecks yet.</div>'}</div></div>
      <p class="note mt12">Each one shows the plan as it stands now next to what you actually sent. Tap one to open it.</p>`,
    onMount: (root, sheet) => root.addEventListener('click', e => {
      const b = e.target.closest('[data-pick]');
      if (!b) return;
      picked = b.dataset.pick;
      sheet.close();
      window.dispatchEvent(new Event('ledger:render'));
    }),
  });
}

export const planActions = {
  'pick-paycheck': el => { picked = el.dataset.date; return 'render'; },
  'open-paycheck': el => { picked = el.dataset.date; ui.tab = 'plan'; saveUi(); return 'render'; },
  'paycheck-history': (el, m) => openPaycheckHistory(m),
  'edit-takehome': (el, m) => openTakeHomeSheet(m, el.dataset.date),
  'edit-k401': (el, m) => openK401Sheet(m, el.dataset.date),
  'move-money': (el, m) => openMoveSheet(m, { from: el.dataset.month }),
  'toggle-sent': (el, m) => {
    const { date, bucket, state } = el.dataset;
    if (state === 'partial') { openPartialSheet(m, date, bucket, Number(el.dataset.left)); return; }
    if (state === 'full' || state === 'catchup') {
      if (!clearSent(date, bucket)) return;
      save();
      return 'render';
    }
    sendNow(date, bucket, Number(el.dataset.left));
    return 'render';
  },
  'send-all': (el, m) => {
    const sel = { date: el.dataset.date, index: Number(el.dataset.index) };
    const plan = m.planFor(sel);
    let toLog = 0;
    for (const l of openLines(plan.lines)) { if (addSent(sel.date, l.bucketId, l.leftCents).pendingBuy) toLog++; }
    save();
    toast(toLog ? `Marked as sent — log ${toLog} buy${toLog > 1 ? 's' : ''} in Invest when ${toLog > 1 ? 'they fill' : 'it fills'}` : 'All transfers marked as sent');
    return 'render';
  },
  'edit-sent': (el, m) => {
    const { date, bucket } = el.dataset;
    const b = m.bucketById[bucket];
    if (doc.contributions.some(c => c.paycheck === date && c.bucketId === bucket && c.buyIds?.length)) {
      toast('This transfer has a logged buy — untick it first to change the amount.', true);
      return;
    }
    const done = doc.contributions.filter(c => c.paycheck === date && c.bucketId === bucket).reduce((a, c) => a + c.cents, 0);
    openSheet({
      title: b.label,
      submitLabel: 'Save',
      body: `<p class="note" style="text-align:center;margin-top:8px">How much did you actually send from the ${esc(fmtDate(date))} paycheck?</p>
        <div class="amount-input"><span>$</span><input name="amount" inputmode="decimal" value="${((done || Number(el.dataset.cents)) / 100).toFixed(2)}"></div>
        <p class="note" style="text-align:center">Planned: ${money(Number(el.dataset.cents))}. Enter 0 to mark it as not sent.</p><p class="err" id="s-err"></p>`,
      onSubmit: form => {
        const c = parseCents(form.elements.amount.value);
        if (!Number.isFinite(c) || c < 0) { $('#s-err', form).textContent = 'Enter an amount.'; return false; }
        if (!clearSent(date, bucket)) return false;
        const added = c > 0 ? addSent(date, bucket, c) : null;
        save();
        window.dispatchEvent(new Event('ledger:render'));
        const acct = added && liveAccountFor(bucket);
        if (acct) setTimeout(() => openBuySheet(model(), acct.id, added.id), 260);
      },
    });
  },
};
