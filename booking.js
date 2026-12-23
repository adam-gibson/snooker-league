'use strict';

const API = window.BOOKING_API_URL;
const DAY = 24 * 3600 * 1000;
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(k, session) { try { return (session ? sessionStorage : localStorage).getItem(k) || ''; } catch { return ''; } },
  set(k, v, session) { try { (session ? sessionStorage : localStorage).setItem(k, v); } catch { /* ignore */ } }
};

let state = null;
let me = store.get('bookingMe');
let adminPin = store.get('bookingAdmin', true);
let adminCache = null;
let day = '';

const dateOf = d => new Date(d + 'T12:00:00Z');
const plusDays = (d, n) => new Date(dateOf(d).getTime() + n * DAY).toISOString().slice(0, 10);
const fmtDay = d => dateOf(d).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const fmtLong = d => dateOf(d).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
const fmtTime = t => new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
const mins = t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
const hhmm = m => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
const lengthText = m => (m < 60 ? `${m} minutes` : m === 60 ? '1 hour' : `${m / 60} hours`);
const range = (from, to, step) => Array.from({ length: Math.max(0, Math.ceil((to - from) / step)) }, (_, i) => from + i * step);
const options = (list, sel) => list.map(([v, t]) => `<option value="${esc(v)}" ${String(v) === String(sel) ? 'selected' : ''}>${esc(t)}</option>`).join('');

// The date and time at the club, whatever the phone's time zone.
function clubNow() {
  const s = new Date().toLocaleString('sv-SE', { timeZone: 'Europe/London' });
  return { day: s.slice(0, 10), mins: mins(s.slice(11, 16)) };
}

/* ---------- Server ---------- */

async function load() {
  if (!API) throw new Error('Table booking is not connected yet. Add the web app URL to config.js.');
  const j = await (await fetch(API)).json();
  if (!j.ok) throw new Error(j.error);
  setState(j.state);
}

async function post(body) {
  let j;
  try {
    j = await (await fetch(API, { method: 'POST', body: JSON.stringify(body) })).json();
  } catch {
    throw new Error('Could not reach the booking system. Check your connection, then check whether your change was saved before trying again.');
  }
  if (!j.ok) {
    load().catch(() => {}); // show what has changed, for example a slot someone else has just taken
    throw new Error(j.error);
  }
  setState(j.state);
  return j;
}

const adminCall = body => post(Object.assign({ adminPin }, body));

function setState(s) {
  state = s;
  // Leave the admin page alone while it is open, so half-typed forms are not lost.
  if (location.hash.startsWith('#admin')) { if (!$('#adminView').dataset.ready) renderAdmin(); } else render();
}

/* ---------- Modal ---------- */

function modal({ title, body, ok = 'OK', cancel = 'Cancel', onOk }) {
  const d = $('#modal');
  d.innerHTML = `<form novalidate><h3>${esc(title)}</h3><div>${body}</div><p class="err" role="alert"></p>
    <div class="actions">${cancel ? `<button type="button" class="secondary" data-close>${cancel}</button>` : ''}
    <button class="primary">${ok}</button></div></form>`;
  const form = d.querySelector('form'), err = d.querySelector('.err');
  d.querySelectorAll('[data-close]').forEach(b => { b.onclick = () => d.close(); });
  form.onsubmit = async e => {
    e.preventDefault();
    if (!form.reportValidity()) return;
    if (!onOk) return d.close();
    const btn = form.querySelector('.primary');
    btn.disabled = true;
    err.textContent = '';
    try {
      const next = await onOk(new FormData(form));
      d.close();
      if (typeof next === 'function') next();
    } catch (x) {
      err.textContent = x.message;
    } finally {
      btn.disabled = false;
    }
  };
  d.showModal();
  return form;
}

const notice = (title, body) => modal({ title, body, ok: 'Close', cancel: '' });
const pinField = '<label>Your 4-digit PIN<input name="pin" type="password" inputmode="numeric" pattern="\\d{4}" maxlength="4" required autocomplete="off"></label>';
const nameField = () => `<label>Your name<select name="who" required><option value="">Choose your name…</option>${options(state.people.map(p => [p.key, p.name]), me)}</select></label>`;

/* ---------- Bookings ---------- */

const on = (d, table) => state.bookings.filter(b => b.date === d && b.table === table).sort((a, b) => a.start.localeCompare(b.start));
const isOver = b => { const n = clubNow(); return b.date < n.day || (b.date === n.day && mins(b.end) <= n.mins); };
const tables = () => range(1, state.settings.tables + 1, 1);
const describe = b => `Table ${b.table}, ${fmtDay(b.date)}, ${b.start}–${b.end}`;

// The first bookable minute of a day: opening time, or the half hour in progress today.
function firstSlot(d) {
  const s = state.settings, open = mins(s.open), n = clubNow();
  return d === n.day ? Math.max(open, n.mins - n.mins % s.slot) : open;
}

function freeSlots(d, table) {
  const s = state.settings, taken = on(d, table);
  return range(firstSlot(d), mins(s.close), s.slot).filter(m => !taken.some(b => mins(b.start) <= m && m < mins(b.end)));
}

// Finish times available from a start time: up to the next booking, closing time or the longest booking.
function finishes(d, table, start) {
  const s = state.settings, next = on(d, table).find(b => mins(b.start) >= start);
  const last = Math.min(mins(s.close), next ? mins(next.start) : 1440, start + s.maxMinutes);
  return range(start + s.slot, last + 1, s.slot);
}

/* ---------- Player view ---------- */

function render() {
  $('#adminView').hidden = true;
  delete $('#adminView').dataset.ready;
  $('#playerView').hidden = false;
  const s = state.settings, today = clubNow().day;
  if (!day || day < today || day > plusDays(today, s.daysAhead)) {
    day = firstSlot(today) < mins(s.close) ? today : plusDays(today, 1);
  }

  $('#hours').textContent = `${s.tables} table${s.tables === 1 ? '' : 's'}, ${s.open} to ${s.close} every day`;
  if (me && !state.people.some(p => p.key === me)) me = '';
  $('#me').innerHTML = '<option value="">Choose your name…</option>' + options(state.people.map(p => [p.key, p.name]), me);
  $('#meHint').textContent = me ? 'Your bookings are shown in blue. You need your PIN to book or cancel.'
    : 'Choose your name to see your bookings. Use the same PIN as the ladder and league.';

  renderMine();
  renderDays(today);
  renderGrid();
  $('#rulesList').innerHTML = [
    `Tap a free slot, choose how long you want and enter your PIN. Bookings start on the hour or half hour.`,
    `Each booking can be up to ${lengthText(s.maxMinutes)} long.`,
    `You can book up to ${s.daysAhead} days ahead and hold up to ${s.maxUpcoming} bookings at a time.`,
    `If you cannot make it, please cancel so someone else can use the table.`,
    `Ladder and league players use the PIN they already have. Anyone else can ask Adam for one.`
  ].map(x => `<li>${x}</li>`).join('');
}

function renderMine() {
  const mine = me ? state.bookings.filter(b => b.who === me && !isOver(b)).sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start)) : [];
  $('#mineSection').hidden = !me;
  $('#mine').innerHTML = mine.map(b => `<article class="card mine-booking"><div><b>${fmtLong(b.date)}</b><br>${b.start}–${b.end}, Table ${b.table}</div>
    <button class="danger sm" data-cancel="${esc(b.id)}">Cancel</button></article>`).join('') || '<p class="muted">You have no bookings.</p>';
}

function renderDays(today) {
  const list = range(0, state.settings.daysAhead + 1, 1).map(n => plusDays(today, n));
  $('#days').innerHTML = list.map(d => {
    const free = tables().some(t => freeSlots(d, t).length);
    const [wd, dd, mm] = fmtDay(d).replace(',', '').split(' ');
    return `<button class="${d === day ? 'on' : ''}" data-day="${d}" aria-pressed="${d === day}"><small>${d === today ? 'Today' : wd}</small><b>${dd}</b><small>${free ? mm : 'Full'}</small></button>`;
  }).join('');
}

function renderGrid() {
  const s = state.settings, from = firstSlot(day), close = mins(s.close), ts = tables();
  $('#dayTitle').textContent = fmtLong(day);
  if (from >= close) { $('#grid').innerHTML = '<p class="muted">The club has closed for today. Please choose another day.</p>'; return; }
  const line = m => 2 + (m - from) / s.slot;
  const cells = [`<span class="corner"></span>`, ...ts.map(t => `<b class="th" style="grid-column:${t + 1}">Table ${t}</b>`)];
  range(from, close, s.slot).forEach(m => cells.push(`<span class="time ${m % 60 ? 'half' : ''}" style="grid-row:${line(m)}">${hhmm(m)}</span>`));
  ts.forEach(t => {
    freeSlots(day, t).forEach(m => cells.push(`<button class="slot free" style="grid-column:${t + 1};grid-row:${line(m)}" data-table="${t}" data-start="${m}" aria-label="Book table ${t} at ${hhmm(m)}">Free</button>`));
    on(day, t).filter(b => mins(b.end) > from && mins(b.start) < close).forEach(b => {
      const a = Math.max(from, mins(b.start)), z = Math.min(close, mins(b.end));
      const mine = me && b.who === me;
      cells.push(`<div class="slot ${mine ? 'mine' : b.who ? 'taken' : 'club'}" style="grid-column:${t + 1};grid-row:${line(a)}/${line(z)}"><b>${esc(b.label)}</b><small>${b.start}–${b.end}</small></div>`);
    });
  });
  $('#grid').innerHTML = `<div class="day-grid" style="grid-template-columns:54px repeat(${ts.length}, minmax(0, 1fr))">${cells.join('')}</div>`;
}

function bookForm(table, start) {
  const d = day, ends = finishes(d, table, start);
  if (!ends.length) return;
  modal({
    title: `Book Table ${table}`,
    body: `<p><b>${fmtLong(d)}</b>, starting at <b>${hhmm(start)}</b></p>
      <label>Finish<select name="end">${options(ends.map(m => [hhmm(m), `${hhmm(m)} (${lengthText(m - start)})`]), hhmm(ends[Math.min(1, ends.length - 1)]))}</select></label>
      ${nameField()}${pinField}`,
    ok: 'Book',
    onOk: async fd => {
      const who = fd.get('who'), end = fd.get('end');
      await post({ action: 'book', table, date: d, start: hhmm(start), end, who, pin: fd.get('pin') });
      setMe(who);
      return () => notice('Table booked', `<p><b>Table ${table}</b><br>${fmtLong(d)}<br>${hhmm(start)} to ${end}</p>`);
    }
  });
}

function cancelForm(id) {
  const b = state.bookings.find(x => x.id === id);
  if (!b) return;
  modal({
    title: 'Cancel booking',
    body: `<p>${describe(b)}</p>${pinField}`,
    ok: 'Cancel booking', cancel: 'Keep it',
    onOk: fd => post({ action: 'cancel', id, who: me, pin: fd.get('pin') }).then(() => null)
  });
}

function setMe(key) { me = key; store.set('bookingMe', me); render(); }

$('#ladderLink').href = window.LADDER_URL;
$('#me').onchange = e => setMe(e.target.value);
$('#playerView').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.day) { day = b.dataset.day; renderDays(clubNow().day); renderGrid(); }
  if (b.dataset.start) bookForm(Number(b.dataset.table), Number(b.dataset.start));
  if (b.dataset.cancel) cancelForm(b.dataset.cancel);
});

/* ---------- Admin ---------- */

async function renderAdmin() {
  $('#playerView').hidden = true;
  const v = $('#adminView');
  v.hidden = false;
  v.dataset.ready = '1';
  if (!adminPin) {
    v.innerHTML = `<div class="panel"><h2>Admin</h2><form id="adminLogin"><label>Admin PIN
      <input name="pin" type="password" inputmode="numeric" required autocomplete="off"></label>
      <p class="err" role="alert"></p><button class="primary">Log in</button> <a href="#">Back to booking</a></form></div>`;
    $('#adminLogin').onsubmit = async e => {
      e.preventDefault();
      const err = e.target.querySelector('.err');
      try {
        adminPin = new FormData(e.target).get('pin');
        await adminCall({ action: 'adminLogin' });
        store.set('bookingAdmin', adminPin, true);
        refreshAdmin();
      } catch (x) {
        adminPin = '';
        err.textContent = x.message;
      }
    };
    return;
  }
  if (!adminCache) {
    try { adminCache = await adminCall({ action: 'adminData' }); }
    catch (x) {
      adminPin = '';
      store.set('bookingAdmin', '', true);
      await renderAdmin();
      v.querySelector('.err').textContent = x.message;
      return;
    }
  }
  const a = adminCache, s = a.settings, today = clubNow().day;
  const times = range(mins(s.open), mins(s.close) + 1, state.settings.slot).map(m => [hhmm(m), hhmm(m)]);
  const list = state.bookings.filter(b => !isOver(b)).sort((x, y) => (x.date + x.start + x.table).localeCompare(y.date + y.start + y.table));
  const field = (label, name, attrs = '') => `<label>${label}<input name="${name}" value="${esc(s[name])}" ${attrs}></label>`;
  v.innerHTML = `
    <div class="top-bar"><h2>Booking admin</h2><span><a href="#">Back to booking</a> · <button class="secondary sm" id="logout">Log out</button></span></div>

    <div class="panel"><h3>Reserve tables</h3>
      <p class="muted">For league nights, maintenance, or a booking for someone who asks you. If you type a member's name, it appears in their bookings. The booking limits do not apply here.</p>
      <form id="reserve" class="form-grid">
        <label>Name or reason<input name="label" required maxlength="60" list="names" placeholder="League night"><datalist id="names">${options(state.people.map(p => [p.name, '']))}</datalist></label>
        <label>Date<input name="date" type="date" required min="${today}" value="${today}"></label>
        <label>From<select name="start">${options(times.slice(0, -1), '')}</select></label>
        <label>To<select name="end">${options(times.slice(1), s.close)}</select></label>
        <label>Tables<select name="tables"><option value="all">All tables</option>${options(tables().map(t => [t, 'Table ' + t]))}</select></label>
        <label>Repeat weekly (number of weeks)<input name="weeks" type="number" min="1" max="52" value="1" required></label>
        <button class="primary">Reserve</button></form><p class="err" id="reserveErr" role="alert"></p></div>

    <div class="panel"><h3>Upcoming bookings (${list.length})</h3>
      <div class="table-wrap log"><table><tr><th>Day</th><th>Time</th><th>Table</th><th>Name</th><th></th></tr>
      ${list.map(b => `<tr><td>${fmtDay(b.date)}</td><td>${b.start}–${b.end}</td><td>${b.table}</td><td>${esc(b.label)}</td>
        <td><button class="sm danger" data-a="cancel" data-id="${esc(b.id)}">Cancel</button></td></tr>`).join('') || '<tr><td colspan="5" class="muted">No bookings yet.</td></tr>'}
      </table></div></div>

    <div class="panel"><h3>Other members</h3>
      <p class="muted">Ladder players (${a.sources.ladder} found) and league players (${a.sources.league} found) can already book with their own PIN. Add anyone else here.</p>
      <div class="table-wrap"><table><tr><th>Name</th><th>PIN</th><th>Mobile</th><th>Alert topic</th><th></th></tr>
      ${a.members.map(m => `<tr><td>${esc(m.name)}</td><td><code>${esc(m.pin)}</code></td><td>${esc(m.phone)}</td><td><code>${esc(m.ntfy)}</code></td>
        <td><div class="actions"><button class="sm secondary" data-a="pin" data-id="${m.id}">New PIN</button>
        <button class="sm danger" data-a="remove" data-id="${m.id}">Remove</button></div></td></tr>`).join('') || '<tr><td colspan="5" class="muted">Nobody added yet.</td></tr>'}
      </table></div>
      <p><button class="secondary" id="addMember">Add a member</button></p></div>

    <div class="panel"><h3>Settings</h3><form id="settings" class="form-grid">
      ${field('Number of tables', 'tables', 'type="number" min="1" max="12" required')}
      ${field('Opening time', 'open', 'type="time" step="1800" required')}
      ${field('Closing time', 'close', 'type="time" step="1800" required')}
      ${field('Longest booking (minutes)', 'maxMinutes', 'type="number" min="30" max="720" step="30" required')}
      ${field('Days ahead members can book', 'daysAhead', 'type="number" min="1" max="60" required')}
      ${field('Bookings per member at a time', 'maxUpcoming', 'type="number" min="1" max="50" required')}
      ${field('Ladder Google Sheet ID', 'ladderSheetId')}
      ${field('League Google Sheet ID', 'leagueSheetId')}
      ${field('Booking site address', 'siteUrl', 'placeholder="https://…/booking.html"')}
      <label>New admin PIN (optional)<input name="newAdminPin" type="password" inputmode="numeric" autocomplete="off"></label>
      <button class="primary">Save settings</button></form><p class="err" id="setErr" role="alert"></p></div>

    <div class="panel"><h3>Activity log</h3><div class="log">${a.log.map(l => `<div><b>${fmtTime(l.time)}</b> ${esc(l.event)}</div>`).join('')}</div></div>`;

  $('#logout').onclick = () => { adminPin = ''; adminCache = null; store.set('bookingAdmin', '', true); location.hash = ''; };
  $('#addMember').onclick = () => modal({
    title: 'Add a member',
    body: '<label>Name<input name="name" required maxlength="60"></label><label>Mobile (optional)<input name="phone" inputmode="tel"></label>',
    ok: 'Add',
    onOk: async fd => {
      const j = await adminCall({ action: 'adminAddMember', name: fd.get('name'), phone: fd.get('phone') });
      await refreshAdmin();
      return () => notice('Member added', `<p>Their PIN is:</p><p class="big-pin">${esc(j.pin)}</p>`);
    }
  });
  submitTo('#reserve', '#reserveErr', f => adminCall({
    action: 'adminBook', label: f.label, date: f.date, start: f.start, end: f.end, weeks: f.weeks, tables: f.tables === 'all' ? tables() : [f.tables]
  }));
  submitTo('#settings', '#setErr', f => adminCall(Object.assign({ action: 'adminSettings' }, f)).then(() => {
    if (f.newAdminPin) { adminPin = f.newAdminPin; store.set('bookingAdmin', adminPin, true); }
  }));
}

function refreshAdmin() { adminCache = null; return renderAdmin(); }

function submitTo(form, err, send) {
  $(form).onsubmit = async e => {
    e.preventDefault();
    const btn = e.target.querySelector('.primary');
    btn.disabled = true;
    $(err).textContent = '';
    try {
      await send(Object.fromEntries(new FormData(e.target)));
      await refreshAdmin();
    } catch (x) {
      $(err).textContent = x.message;
      btn.disabled = false;
    }
  };
}

$('#adminView').addEventListener('click', e => {
  const b = e.target.closest('button[data-a]');
  if (!b) return;
  const id = b.dataset.id, member = adminCache.members.find(m => m.id === id);
  const ask = (title, text, body, after) => modal({
    title, body: `<p>${text}</p>`, ok: title, cancel: 'Back',
    onOk: async () => { const j = await adminCall(Object.assign({ id }, body)); await refreshAdmin(); return () => { if (after) after(j); }; }
  });
  if (b.dataset.a === 'cancel') {
    const x = state.bookings.find(k => k.id === id);
    if (x) ask('Cancel booking', `${describe(x)}: ${esc(x.label)}. Members get a phone alert if they have set one up.`, { action: 'adminCancel' });
  }
  if (b.dataset.a === 'pin') {
    ask('Issue new PIN', `${esc(member.name)}'s current PIN will stop working.`, { action: 'adminResetPin' },
      j => notice('New PIN', `<p>${esc(member.name)}'s new PIN is:</p><p class="big-pin">${esc(j.pin)}</p>`));
  }
  if (b.dataset.a === 'remove') ask('Remove member', `${esc(member.name)} will no longer be able to book. Any bookings they have stay in place until you cancel them.`, { action: 'adminRemoveMember' });
});

/* ---------- Start ---------- */

window.addEventListener('hashchange', () => { if (state) setState(state); });
load().catch(x => { $('#grid').innerHTML = `<p class="err">${esc(x.message)}</p>`; });
// Keep the page up to date, but not while someone is filling in a form.
setInterval(() => { if (!document.hidden && !$('#modal').open && !location.hash.startsWith('#admin')) load().catch(() => {}); }, 60 * 1000);
