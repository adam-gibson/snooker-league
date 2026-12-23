/**
 * Patteson Social Club table booking – back end (Google Apps Script).
 *
 * This is separate from the league script: it has its own Google Sheet and its own web app.
 * 1. Create a Google Sheet, open Extensions > Apps Script and paste this file in.
 * 2. Run setup() once (it creates the tabs, settings and daily tidy-up).
 * 3. Deploy > New deployment > Web app (Execute as: Me, Who has access: Anyone).
 * See README.md for full instructions.
 */

// Optional: put a PIN here before running setup(). Leave blank for a random 6-digit PIN.
const ADMIN_PIN = '';

// The Google Sheet IDs (the long code in each address) of the ladder and the league.
// Everyone in those sheets can then book with the PIN they already have.
const LADDER_SHEET_ID = '';
const LEAGUE_SHEET_ID = '';

const DEFAULTS = {
  tables: '2',
  open: '09:00',
  close: '22:00',
  maxMinutes: '120',  // longest single booking
  daysAhead: '14',    // how far ahead members can book
  maxUpcoming: '3'    // bookings a member can hold at once
};
const SLOT = 30;       // minutes: bookings start on the hour or half hour
const KEEP_DAYS = 90;  // old bookings are deleted after this

const SHEETS = {
  Bookings: ['id', 'table', 'date', 'start', 'end', 'who', 'label', 'status', 'createdAt', 'cancelledBy', 'cancelledAt'],
  Members: ['id', 'name', 'active', 'pin', 'phone', 'ntfy'],
  Settings: ['key', 'value'],
  Log: ['time', 'event']
};
const DAY = 24 * 3600 * 1000;
const TZ = 'Europe/London';

/* ---------- Setup and entry points ---------- */

function setup() {
  const ss = SpreadsheetApp.getActive();
  Object.keys(SHEETS).forEach(name => {
    const sh = ss.getSheetByName(name) || ss.insertSheet(name);
    sh.getRange('A:Z').setNumberFormat('@');
  });
  if (readTable('Settings').length) throw new Error('Table booking is already set up.');
  writeTable('Bookings', []);
  writeTable('Members', []);
  const settings = Object.assign({}, DEFAULTS, {
    siteUrl: '', ladderSheetId: LADDER_SHEET_ID, leagueSheetId: LEAGUE_SHEET_ID, adminPin: ADMIN_PIN || randomPin(6)
  });
  writeTable('Settings', Object.keys(settings).map(key => ({ key, value: settings[key] })));
  writeTable('Log', [{ time: iso(Date.now()), event: 'Table booking set up' }]);
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('daily').timeBased().everyDays(1).atHour(4).create();
  const sh = ss.getSheetByName('Sheet1');
  if (sh && ss.getSheets().length > 1) ss.deleteSheet(sh);
  const found = people(load()).length;
  Logger.log(`Ready. Admin PIN: ${settings.adminPin}. Players found in the ladder and league sheets: ${found}.`);
}

function daily() {
  withLock(() => {
    const cutoff = plusDays(londonDay(Date.now()), -KEEP_DAYS), all = readTable('Bookings');
    const keep = all.filter(b => b.date >= cutoff);
    if (keep.length < all.length) writeTable('Bookings', keep);
  });
}

function doGet() {
  return respond(() => ({ state: publicState(load()) }));
}

function doPost(e) {
  return respond(() => {
    const req = JSON.parse(e.postData.contents);
    const action = Object.prototype.hasOwnProperty.call(ACTIONS, req.action) && ACTIONS[req.action];
    if (!action) fail('Unknown action.');
    const result = action(load(), req) || {};
    result.state = publicState(load());
    return result;
  });
}

function respond(fn) {
  let out;
  try {
    out = withLock(fn);
    out.ok = true;
  } catch (err) {
    out = { ok: false, error: err.message || String(err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

// Only one request runs at a time, so two people can never be given the same slot.
function withLock(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return fn(); } finally { lock.releaseLock(); }
}

/* ---------- Actions ---------- */

const ACTIONS = {
  book(db, r) {
    const me = auth(db, r.who, r.pin), s = db.settings, now = londonNow();
    const b = slot(db, r);
    if (mins(b.end) - mins(b.start) > Number(s.maxMinutes)) fail(`Bookings can be up to ${lengthText(Number(s.maxMinutes))} long.`);
    if (b.date > plusDays(now.day, Number(s.daysAhead))) fail(`You can book up to ${s.daysAhead} days ahead.`);
    const mine = db.bookings.filter(x => x.status === 'booked' && x.who === me.key && !isOver(x, now));
    if (mine.length >= Number(s.maxUpcoming)) fail(`You already have ${mine.length} bookings, which is the most allowed. Cancel one, or wait until one has been played.`);
    if (mine.some(x => overlaps(x, b))) fail('You already have a table booked at that time.');
    checkFree(db, [b]);
    addBookings([Object.assign(b, { who: me.key, label: me.name })]);
    log(`${me.name} booked ${describe(b)}`);
  },

  cancel(db, r) {
    const me = auth(db, r.who, r.pin), b = findBooking(db, r.id);
    if (b.who !== me.key) fail('Only the person who made this booking can cancel it.');
    cancelBooking(b, me.name);
  },

  adminLogin(db, r) { admin(db, r); },

  adminData(db, r) {
    admin(db, r);
    const s = Object.assign({}, db.settings);
    delete s.adminPin;
    return {
      settings: s,
      members: db.members.filter(m => m.active).sort(byName).map(m => ({ id: m.id, name: m.name, pin: m.pin, phone: m.phone, ntfy: m.ntfy })),
      sources: { ladder: readPlayers(s.ladderSheetId).length, league: readPlayers(s.leagueSheetId).length },
      log: readTable('Log').slice(-150).reverse()
    };
  },

  // Club use (league night, maintenance) or a booking taken for someone. Can cover several tables and repeat weekly.
  adminBook(db, r) {
    admin(db, r);
    const label = cleanName(r.label), person = people(db).find(p => p.key === keyOf(label));
    const weeks = whole(r.weeks || 1, 1, 52, 'Number of weeks');
    const tables = (r.tables || []).map(Number);
    if (!tables.length) fail('Please choose at least one table.');
    const list = [];
    for (let w = 0; w < weeks; w++) {
      tables.forEach(table => list.push(Object.assign(
        slot(db, { table, date: plusDays(cleanDay(r.date), 7 * w), start: r.start, end: r.end }),
        { who: person ? person.key : '', label: person ? person.name : label })));
    }
    checkFree(db, list);
    addBookings(list);
    log(`Admin booked ${label}: ${describe(list[0])}${list.length > 1 ? ` (${list.length} bookings in total)` : ''}`);
  },

  adminCancel(db, r) {
    admin(db, r);
    const b = findBooking(db, r.id);
    cancelBooking(b, 'Admin');
    notify(db, people(db).find(p => p.key === b.who), 'Table booking cancelled', `Your booking for ${describe(b)} has been cancelled by the club. Please contact Adam if you have any questions.`);
  },

  adminAddMember(db, r) {
    admin(db, r);
    const name = cleanName(r.name);
    if (people(db).some(p => p.key === keyOf(name))) fail(name + ' can already book.');
    const m = { id: uid(), name, active: true, pin: randomPin(4), phone: cleanPhone(r.phone), ntfy: newTopic() };
    db.members.push(m);
    saveMembers(db);
    log(`Admin added ${name}`);
    return { pin: m.pin };
  },

  adminResetPin(db, r) {
    admin(db, r);
    const m = findMember(db, r.id);
    m.pin = randomPin(4);
    saveMembers(db);
    log(`Admin issued a new PIN for ${m.name}`);
    return { pin: m.pin };
  },

  adminRemoveMember(db, r) {
    admin(db, r);
    const m = findMember(db, r.id);
    m.active = false;
    saveMembers(db);
    log(`Admin removed ${m.name}`);
  },

  adminSettings(db, r) {
    admin(db, r);
    const s = db.settings;
    s.tables = String(whole(r.tables, 1, 12, 'Number of tables'));
    s.open = cleanTime(r.open);
    s.close = cleanTime(r.close);
    if (s.open >= s.close) fail('Closing time must be after opening time.');
    s.maxMinutes = String(whole(r.maxMinutes, SLOT, 720, 'Longest booking'));
    if (Number(s.maxMinutes) % SLOT) fail(`The longest booking must be a multiple of ${SLOT} minutes.`);
    s.daysAhead = String(whole(r.daysAhead, 1, 60, 'Days ahead'));
    s.maxUpcoming = String(whole(r.maxUpcoming, 1, 50, 'Bookings per member'));
    s.siteUrl = String(r.siteUrl || '').trim();
    [['ladderSheetId', 'ladder'], ['leagueSheetId', 'league']].forEach(([k, what]) => {
      s[k] = String(r[k] || '').trim().replace(/^.*\/d\/([^/]+).*$/, '$1');
      if (s[k] && !readPlayers(s[k]).length) fail(`Could not read the ${what} sheet. Check the ID.`);
    });
    if (r.newAdminPin) {
      if (!/^\d{4,8}$/.test(String(r.newAdminPin))) fail('The admin PIN must be 4–8 digits.');
      s.adminPin = String(r.newAdminPin);
    }
    writeTable('Settings', Object.keys(s).map(key => ({ key, value: s[key] })));
    forgetNames();
    log('Admin updated settings');
  }
};

/* ---------- Booking rules ---------- */

// Checks a requested table, day and time against the opening hours and returns a booking.
function slot(db, r) {
  const s = db.settings, now = londonNow();
  const table = whole(r.table, 1, Number(s.tables), 'Table'), date = cleanDay(r.date);
  const start = cleanTime(r.start), end = cleanTime(r.end);
  if (start >= end) fail('The finish time must be after the start time.');
  if (start < s.open || end > s.close) fail(`Tables can be booked from ${s.open} to ${s.close}.`);
  // The half hour in progress can still be booked, for people already at the club.
  if (date < now.day || (date === now.day && mins(start) + SLOT <= mins(now.time))) fail('That time has already passed.');
  return { id: uid(), table: String(table), date, start, end, status: 'booked', createdAt: iso(Date.now()) };
}

function checkFree(db, wanted) {
  wanted.forEach(b => {
    const clash = db.bookings.find(x => x.status === 'booked' && x.table === b.table && overlaps(x, b));
    if (clash) fail(`Sorry, ${describe(clash)} is already booked (${clash.label}).`);
  });
}

function overlaps(a, b) { return a.date === b.date && a.start < b.end && b.start < a.end; }
function isOver(b, now) { return b.date < now.day || (b.date === now.day && b.end <= now.time); }
function describe(b) { return `Table ${b.table}, ${fmtDay(b.date)}, ${b.start}–${b.end}`; }

function findBooking(db, id) {
  const b = db.bookings.find(x => x.id === id && x.status === 'booked');
  if (!b) fail('That booking has already been cancelled. Please refresh the page.');
  if (isOver(b, londonNow())) fail('That booking has finished.');
  return b;
}

function cancelBooking(b, by) {
  Object.assign(b, { status: 'cancelled', cancelledBy: by, cancelledAt: iso(Date.now()) });
  sheet('Bookings').getRange(b.row, 1, 1, SHEETS.Bookings.length).setValues([toRow('Bookings', b)]);
  log(`${by} cancelled ${describe(b)}${by === b.label ? '' : ` (${b.label})`}`);
}

function addBookings(list) {
  const sh = sheet('Bookings');
  sh.getRange(sh.getLastRow() + 1, 1, list.length, SHEETS.Bookings.length).setNumberFormat('@')
    .setValues(list.map(b => toRow('Bookings', b)));
}

/* ---------- People ---------- */

// Everyone who can book: ladder players, then league players, then members added here.
// People are matched by name, as on the league site, and use the first PIN found.
function people(db) {
  if (db.people) return db.people;
  const seen = {};
  db.people = [].concat(readPlayers(db.settings.ladderSheetId), readPlayers(db.settings.leagueSheetId), db.members.filter(m => m.active))
    .map(p => ({ key: keyOf(p.name), name: p.name, pin: String(p.pin), ntfy: p.ntfy }))
    .filter(p => !seen[p.key] && (seen[p.key] = true))
    .sort(byName);
  return db.people;
}

function readPlayers(sheetId) {
  if (!sheetId) return [];
  try {
    const v = SpreadsheetApp.openById(sheetId).getSheetByName('Players').getDataRange().getValues();
    const head = v[0].map(String), c = k => head.indexOf(k);
    return v.slice(1).filter(r => String(r[c('active')]).toUpperCase() === 'TRUE' && String(r[c('name')]).trim())
      .map(r => ({ name: String(r[c('name')]).trim(), pin: String(r[c('pin')]), ntfy: String(r[c('ntfy')]) }));
  } catch (e) { return []; }
}

// Names only, kept for 10 minutes so the page opens quickly. PINs are always read fresh.
function names(db) {
  const cache = CacheService.getScriptCache(), hit = cache.get('names');
  if (hit) return JSON.parse(hit);
  const list = people(db).map(p => ({ key: p.key, name: p.name }));
  cache.put('names', JSON.stringify(list), 600);
  return list;
}
function forgetNames() { CacheService.getScriptCache().remove('names'); }

function findMember(db, id) {
  const m = db.members.find(x => x.id === id && x.active);
  if (!m) fail('Member not found.');
  return m;
}

// Five wrong PINs locks that person (or the admin) out for 15 minutes.
function checkPin(key, correct) {
  const cache = CacheService.getScriptCache(), k = 'fail_' + key, n = Number(cache.get(k) || 0);
  if (n >= 5) fail('Too many wrong PINs. Please try again in 15 minutes.');
  if (!correct) {
    cache.put(k, String(n + 1), 900);
    fail('Incorrect PIN.');
  }
}

function auth(db, key, pin) {
  const p = people(db).find(x => x.key === key);
  if (!p) fail('Please choose your name.');
  checkPin('p_' + key, p.pin !== '' && String(pin) === p.pin);
  return p;
}

function admin(db, r) { checkPin('admin', String(r.adminPin) === String(db.settings.adminPin)); }

function notify(db, p, title, message) {
  if (!p || !p.ntfy) return;
  try {
    const headers = { Title: title, Tags: '8ball' };
    if (db.settings.siteUrl) headers.Click = db.settings.siteUrl;
    UrlFetchApp.fetch('https://ntfy.sh/' + encodeURIComponent(p.ntfy), { method: 'post', payload: message, headers, muteHttpExceptions: true });
  } catch (e) { /* alerts are best effort */ }
}

function publicState(db) {
  const s = db.settings, today = londonDay(Date.now());
  return {
    settings: {
      tables: Number(s.tables), open: s.open, close: s.close, slot: SLOT, maxMinutes: Number(s.maxMinutes),
      daysAhead: Number(s.daysAhead), maxUpcoming: Number(s.maxUpcoming)
    },
    people: names(db),
    bookings: db.bookings.filter(b => b.status === 'booked' && b.date >= today)
      .map(b => ({ id: b.id, table: Number(b.table), date: b.date, start: b.start, end: b.end, who: b.who, label: b.label }))
  };
}

/* ---------- Helpers ---------- */

function keyOf(name) { return String(name).trim().replace(/\s+/g, ' ').toLowerCase(); }
function byName(a, b) { return a.name.localeCompare(b.name); }
function mins(t) { return Number(t.slice(0, 2)) * 60 + Number(t.slice(3)); }
function lengthText(m) { return m < 60 ? `${m} minutes` : m === 60 ? '1 hour' : `${m / 60} hours`; }
function londonDay(t) { return Utilities.formatDate(new Date(t), TZ, 'yyyy-MM-dd'); }
function londonNow() { const d = new Date(); return { day: londonDay(d), time: Utilities.formatDate(d, TZ, 'HH:mm') }; }
function plusDays(d, n) { return new Date(Date.parse(d + 'T12:00:00Z') + n * DAY).toISOString().slice(0, 10); }
function fmtDay(d) { return Utilities.formatDate(new Date(d + 'T12:00:00Z'), 'UTC', 'EEE d MMM'); }

function cleanDay(d) {
  const t = Date.parse(d + 'T12:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d)) || isNaN(t) || iso(t).slice(0, 10) !== d) fail('Please choose a date.');
  return d;
}

function cleanTime(t) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(t)) || mins(t) % SLOT) fail('Times must be on the hour or half hour.');
  return t;
}

function whole(v, lo, hi, what) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) fail(`${what} must be between ${lo} and ${hi}.`);
  return n;
}

function cleanName(name) {
  const n = String(name || '').trim().replace(/\s+/g, ' ');
  if (!n) fail('Please enter a name.');
  if (n.length > 60) fail('Please use 60 characters or fewer.');
  return n;
}

function cleanPhone(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  return d.startsWith('0') ? '44' + d.slice(1) : d;
}

function fail(msg) { throw new Error(msg); }
function uid() { return Utilities.getUuid().replace(/-/g, '').slice(0, 10); }
function iso(t) { return new Date(t).toISOString(); }
function randomPin(len) { let s = ''; while (s.length < len) s += Math.floor(Math.random() * 10); return s; }
function newTopic() { return 'psc-booking-' + Utilities.getUuid().replace(/-/g, '').slice(0, 12); }

/* ---------- Sheet storage ---------- */

function load() {
  const settings = {};
  readTable('Settings').forEach(r => { settings[r.key] = r.value; });
  return {
    settings,
    bookings: readTable('Bookings'),
    members: readTable('Members').map(m => Object.assign(m, { active: m.active.toUpperCase() === 'TRUE' }))
  };
}

function saveMembers(db) {
  writeTable('Members', db.members.map(m => Object.assign({}, m, { active: m.active ? 'TRUE' : 'FALSE' })));
  forgetNames();
}

function log(event) {
  const sh = sheet('Log');
  sh.getRange(sh.getLastRow() + 1, 1, 1, 2).setNumberFormat('@').setValues([[iso(Date.now()), event]]);
}

function sheet(name) { return SpreadsheetApp.getActive().getSheetByName(name); }

function toRow(name, o) { return SHEETS[name].map(h => (o[h] === undefined || o[h] === null ? '' : String(o[h]))); }

function readTable(name) {
  const values = sheet(name).getDataRange().getValues(), head = values.shift() || [];
  return values.map((r, i) => {
    const o = { row: i + 2 };
    head.forEach((h, c) => { o[h] = String(r[c]); });
    return o;
  }).filter(o => o[head[0]]);
}

function writeTable(name, rows) {
  const sh = sheet(name), head = SHEETS[name], data = [head].concat(rows.map(r => toRow(name, r)));
  sh.clearContents();
  sh.getRange(1, 1, data.length, head.length).setNumberFormat('@').setValues(data);
  sh.setFrozenRows(1);
}
