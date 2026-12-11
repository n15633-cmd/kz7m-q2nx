'use strict';

const $ = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

// ---------- safeStorage: localStorage wrapped for the sandboxed iframe ----------
const memoryStorage = {};
const safeStorage = {
  get(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (e) {
      return memoryStorage[key] !== undefined ? memoryStorage[key] : null;
    }
  },
  set(key, val) {
    try {
      window.localStorage.setItem(key, val);
    } catch (e) {
      memoryStorage[key] = val;
    }
  },
  remove(key) {
    try {
      window.localStorage.removeItem(key);
    } catch (e) {
      delete memoryStorage[key];
    }
  },
};

const STATE_CACHE_KEY = 'cache:v3';
const LEGACY_CACHE_KEYS = ['cache', 'cache:v2'];

function writeStateCache(snapshot) {
  safeStorage.set(STATE_CACHE_KEY, JSON.stringify(snapshot));
  LEGACY_CACHE_KEYS.forEach((k) => safeStorage.remove(k));
}
function readStateCache() {
  const raw = safeStorage.get(STATE_CACHE_KEY);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}


// ---------- API bridge (static host -> Apps Script /exec) ----------
const API_URL = 'https://script.google.com/macros/s/AKfycbyVmJw3Oncoy1VxoQJ5nEXpKjTqCMwNcoUudS_MlQhMKsRy2AhxnW0g0HxP4yciyKyc0Q/exec';

function rawCall(action, params) {
  const payload = Object.assign({}, params || {}, { action: action });
  if (Object.prototype.hasOwnProperty.call(payload, 'admin_key')) delete payload.admin_key;
  if (Object.prototype.hasOwnProperty.call(payload, 'pin')) delete payload.pin;
  return fetch(API_URL, {
    method: 'POST',
    mode: 'cors',
    redirect: 'follow',
    credentials: 'omit',
    cache: 'no-store',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(payload),
  }).then((res) => {
    if (!res.ok) throw new Error('網路錯誤（' + res.status + '）');
    return res.json();
  }).then((body) => {
    if (!body || body.ok !== true) {
      throw new Error((body && body.error) || '伺服器錯誤');
    }
    return body.data;
  });
}

const QUEUEABLE_ACTIONS = new Set(['allocation.give', 'allocation.undo', 'allocation.setGiven', 'expense.create']);

function callServer(action, params) {
  return rawCall(action, params).catch((err) => {
    // Queue on failure, not just navigator.onLine === false: a weak or
    // captive cellular connection commonly reports onLine as true while
    // the actual /exec call still fails.
    if (QUEUEABLE_ACTIONS.has(action)) {
      queueWrite(action, params);
      updatePendingBadge();
      return { queued: true };
    }
    throw err;
  });
}

// ---------- Offline write queue ----------
function readQueue() {
  try {
    return JSON.parse(safeStorage.get('queue') || '[]');
  } catch (e) {
    return [];
  }
}
function writeQueue(queue) {
  safeStorage.set('queue', JSON.stringify(queue));
}
function queueWrite(action, params) {
  const queue = readQueue();
  queue.push({ action, params, ts: Date.now() });
  writeQueue(queue);
}
function updatePendingBadge() {
  const badge = $('#pending-badge');
  if (!badge) return;
  const count = readQueue().length;
  badge.textContent = count > 0 ? String(count) : '';
  badge.classList.toggle('hidden', count === 0);
}
// Guards against two overlapping flushes (e.g. the 'online' event firing
// while a just-finished loadAll() is already flushing) both reading the same
// queue and both resending its first entry, which would create a duplicate
// expense or a duplicate give/undo.
let flushInFlight = null;
function flushQueue() {
  if (flushInFlight) return flushInFlight;
  flushInFlight = (async () => {
    let queue = readQueue();
    while (queue.length) {
      const entry = queue[0];
      try {
        await rawCall(entry.action, entry.params);
      } catch (err) {
        break; // stop here, keep the remainder queued
      }
      queue = queue.slice(1);
      writeQueue(queue);
    }
    updatePendingBadge();
  })();
  return flushInFlight.finally(() => {
    flushInFlight = null;
  });
}
window.addEventListener('online', () => {
  flushQueue().then(refreshAndRender).catch(() => {});
});

// ---------- Offline banner ----------
function showOfflineBanner() {
  const el = $('#offline-banner');
  if (el) el.classList.remove('hidden');
}
function hideOfflineBanner() {
  const el = $('#offline-banner');
  if (el) el.classList.add('hidden');
}

// ---------- State ----------
function defaultSummary() {
  return {
    gifts: [],
    by_category: [],
    by_value_band: [],
    budget: { categories: [], exchange_rate: null, rate_is_set: false },
  };
}

const state = {
  gifts: [],
  settings: { exchange_rate: null, app_notes: '' },
  budgets: [],
  expenses: [],
  summary: defaultSummary(),
  storage: { used_bytes: 0, limit_bytes: 0 },
  recipients: [],
  meetings: [],
  packing: { suitcases: [], counts: [], notes: {} },
};

const ui = {
  tab: 'gifts',
  categoryFilter: '',
  expenseCurrency: 'USD',
  expenseCategory: '',
  expenseTag: '',
  openDays: {},
  openGiftId: null,
};

const EXPENSE_TAGS = ['早餐', '午餐', '晚餐', '飲料', '點心', '禮品', '紀念品', '交通', '住宿', '雜支'];

function compressImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const maxSide = 2000;
        let width = img.width;
        let height = img.height;
        if (width > maxSide || height > maxSide) {
          if (width >= height) {
            height = Math.round(height * (maxSide / width));
            width = maxSide;
          } else {
            width = Math.round(width * (maxSide / height));
            height = maxSide;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d').drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
        const comma = dataUrl.indexOf(',');
        resolve({ base64: dataUrl.slice(comma + 1), mime: 'image/jpeg' });
      };
      img.onerror = reject;
      img.src = reader.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function loadAll() {
  let persist = false;
  try {
    const [s, summary] = await Promise.all([callServer('state', {}), callServer('summary', {})]);
    state.gifts = s.gifts;
    state.settings = s.settings;
    state.budgets = s.budgets;
    state.expenses = s.expenses;
    state.storage = s.storage || state.storage;
    state.recipients = s.recipients || [];
    state.meetings = s.meetings || [];
    state.packing = s.packing || state.packing;
    state.summary = summary;
    hideOfflineBanner();
    flushQueue();
    persist = true;
  } catch (err) {
    const parsed = readStateCache();
    if (parsed) {
      Object.assign(state, parsed);
      persist = true;
    }
    showOfflineBanner();
  }
  syncAckedFromServer();
  applyDesiredTicksToState();
  applyDesiredQtyToState();
  applyPendingOpsToState();
  if (persist) writeStateCache(state);
  updatePendingBadge();
}

async function refreshAndRender() {
  await loadAll();
  render();
}

const TICK_QUEUE_KEY = 'tick-desired:v1';
const desiredGiven = new Map();
const ackedGiven = new Map();
let tickFlushTimer = null;
let tickFlushing = false;
let toastTimer = null;

function showToast(msg) {
  let el = document.getElementById('app-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'app-toast';
    el.setAttribute('role', 'status');
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

function updateTickIdleFlag() {
  let pending = 0;
  desiredGiven.forEach((given, id) => {
    if ((ackedGiven.has(id) ? ackedGiven.get(id) : null) !== given) pending += 1;
  });
  window.__tickPending = pending;
  window.__tickFlushing = tickFlushing;
  window.__tickFlushIdle = !tickFlushing && pending === 0;
}

function persistDesiredTicks() {
  const obj = {};
  desiredGiven.forEach((given, id) => { obj[id] = given; });
  safeStorage.set(TICK_QUEUE_KEY, JSON.stringify(obj));
  updateTickIdleFlag();
}

function loadDesiredTicks() {
  desiredGiven.clear();
  try {
    const raw = safeStorage.get(TICK_QUEUE_KEY);
    if (!raw) return;
    const obj = JSON.parse(raw);
    Object.keys(obj).forEach((id) => desiredGiven.set(id, !!obj[id]));
  } catch (e) { /* ignore broken queue */ }
}

function syncAckedFromServer() {
  const seen = new Set();
  (state.recipients || []).forEach((r) => {
    (r.allocations || []).forEach((a) => {
      if (!a || !a.id || seen.has(a.id)) return;
      seen.add(a.id);
      const serverGiven = !!a.given;
      if (desiredGiven.has(a.id)) {
        if (desiredGiven.get(a.id) === serverGiven) {
          desiredGiven.delete(a.id);
          ackedGiven.set(a.id, serverGiven);
        }
      } else {
        ackedGiven.set(a.id, serverGiven);
      }
    });
  });
  persistDesiredTicks();
}

function applyDesiredTicksToState() {
  desiredGiven.forEach((given, id) => { setAllocGiven(id, given); });
}

function eachAllocation(id, fn) {
  (state.recipients || []).forEach((r) => {
    (r.allocations || []).forEach((a) => { if (a.id === id) fn(a); });
  });
  (state.gifts || []).forEach((g) => {
    (g.allocations || []).forEach((a) => { if (a.id === id) fn(a); });
  });
}

function setAllocGiven(id, given) {
  const found = [];
  eachAllocation(id, (a) => found.push(a));
  if (!found.length) return 0;
  const prev = !!found[0].given;
  if (prev === !!given) return 0;
  const qty = Number(found[0].quantity) || 0;
  found.forEach((a) => { a.given = !!given; });
  const giftId = found[0].gift_id;
  const g = ((state.summary && state.summary.gifts) || []).find((x) => x.id === giftId);
  if (g) {
    const delta = given ? qty : -qty;
    g.given_count = (g.given_count || 0) + delta;
    g.pending_count = (g.pending_count || 0) - delta;
  }
  return given ? qty : -qty;
}

// Matches any tick button whose ids are fully covered by `ids` — a single
// gift-line's own ids when called from onTickTap, or a person's whole
// allocation-id set when called from onPersonTickTap (which must also
// update every individual gift-line tick for that person).
function applyTickButtons(ids, given) {
  const idSet = new Set(ids);
  document.querySelectorAll('[data-tick]').forEach((btn) => {
    const bIds = String(btn.dataset.tick || '').split(',').filter(Boolean);
    if (!bIds.length || !bIds.every((id) => idSet.has(id))) return;
    btn.dataset.given = given ? '1' : '0';
    btn.classList.toggle('on', given);
    btn.textContent = given ? '✓' : '';
    const line = btn.closest('.gift-line');
    if (line) line.classList.toggle('is-given', given);
  });
}

// A person can appear in more than one meeting card; every allocation
// carries its own recipient name, so this derives which person(s) a set of
// allocation ids belongs to without needing the caller to already know.
function personNamesForAllocationIds(ids) {
  const names = new Set();
  ids.forEach((id) => {
    eachAllocation(id, (a) => { if (a.recipient) names.add(a.recipient); });
  });
  return Array.from(names);
}

function syncPersonTickButtons(name) {
  const r = recipientByName(name);
  const allocs = (r && r.allocations) || [];
  const allGiven = allocs.length > 0 && allocs.every((a) => !!a.given);
  document.querySelectorAll('[data-person-tick]').forEach((btn) => {
    if (btn.dataset.personTick !== name) return;
    btn.dataset.given = allGiven ? '1' : '0';
    btn.classList.toggle('on', allGiven);
    btn.textContent = allGiven ? '✓' : '';
  });
}

function summaryRowsFromState() {
  const rows = (state.summary.gifts || []).map((g) => {
    const inHand = Math.max(0, g.quantity - g.given_count);
    return { id: g.id, total: g.quantity, given: g.given_count, pending: g.pending_count, inHand, spare: g.remaining };
  });
  const tot = rows.reduce((s, r) => ({
    total: s.total + r.total, given: s.given + r.given, pending: s.pending + r.pending,
    inHand: s.inHand + r.inHand, spare: s.spare + r.spare,
  }), { total: 0, given: 0, pending: 0, inHand: 0, spare: 0 });
  return { rows, tot };
}

function patchSummaryTableDom() {
  const table = document.querySelector('#view-gifts .gift-table');
  if (!table) return;
  const { rows, tot } = summaryRowsFromState();
  rows.forEach((r) => {
    const tr = table.querySelector('tr[data-gift-row="' + r.id + '"]');
    if (!tr) return;
    const tds = tr.children;
    const pendingEl = tds[0] && tds[0].querySelector('.muted.small');
    if (pendingEl) pendingEl.textContent = '待送 ' + r.pending;
    if (tds[2]) tds[2].textContent = r.given;
    if (tds[3]) tds[3].innerHTML = '<strong>' + r.inHand + '</strong>';
    if (tds[4]) {
      tds[4].textContent = r.spare;
      tds[4].className = r.spare <= 0 ? 'spare-zero' : 'spare-ok';
    }
  });
  const foot = table.querySelector('tfoot tr');
  if (foot && foot.children.length >= 5) {
    foot.children[1].textContent = tot.total;
    foot.children[2].textContent = tot.given;
    foot.children[3].textContent = tot.inHand;
    foot.children[4].textContent = tot.spare;
  }
}

function patchDayCountLabels() {
  const meetings = state.meetings || [];
  const dated = meetings.filter((m) => m.date);
  const dates = Array.from(new Set(dated.map((m) => m.date)));
  dates.forEach((date) => {
    const dayMeetings = dated.filter((m) => m.date === date);
    const people = new Set();
    dayMeetings.forEach((m) => (m.attendees || []).forEach((n) => people.add(n)));
    const c = pieceCounts(Array.from(people));
    const el = document.querySelector('.day[data-day="' + date + '"] [data-day-counts]');
    if (el) el.textContent = dayMeetings.length + ' 項行程 ・ 待送 ' + c.pending + ' ／ 已送 ' + c.given;
  });
  const scheduled = new Set();
  meetings.forEach((m) => (m.attendees || []).forEach((n) => scheduled.add(n)));
  const unschedNames = (state.recipients || []).map((r) => r.name).filter((n) => !scheduled.has(n));
  const uc = pieceCounts(unschedNames);
  const uel = document.querySelector('.day[data-day="__unscheduled"] [data-day-counts]');
  if (uel) uel.textContent = '待送 ' + uc.pending + ' ／ 已送 ' + uc.given;
}

function onTickTap(btn) {
  const ids = String(btn.dataset.tick || '').split(',').filter(Boolean);
  if (!ids.length) return;
  if (ids.some((id) => String(id).indexOf('tmp-') === 0)) { showToast('正在同步新增的禮品，請稍後再勾選'); return; }
  const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  const next = btn.dataset.given !== '1';
  ids.forEach((id) => {
    desiredGiven.set(id, next);
    setAllocGiven(id, next);
  });
  persistDesiredTicks();
  applyTickButtons(ids, next);
  personNamesForAllocationIds(ids).forEach((name) => syncPersonTickButtons(name));
  patchSummaryTableDom();
  patchDayCountLabels();
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        window.__lastTickVisualMs = ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0;
      });
    });
  }
  scheduleTickFlush();
}

// Ticks every allocation belonging to one person at once: same optimistic
// queue as onTickTap, but the flush below sends one allocation.setGiven
// call per direction instead of N individual give/undo calls.
function onPersonTickTap(btn) {
  const name = btn.dataset.personTick;
  if (!name) return;
  const r = recipientByName(name);
  const ids = ((r && r.allocations) || []).map((a) => a.id).filter(Boolean);
  if (!ids.length) return;
  if (ids.some((id) => String(id).indexOf('tmp-') === 0)) { showToast('正在同步新增的禮品，請稍後再勾選'); return; }
  const next = btn.dataset.given !== '1';
  ids.forEach((id) => {
    desiredGiven.set(id, next);
    setAllocGiven(id, next);
  });
  persistDesiredTicks();
  applyTickButtons(ids, next);
  syncPersonTickButtons(name);
  patchSummaryTableDom();
  patchDayCountLabels();
  scheduleTickFlush();
}

function scheduleTickFlush(delay) {
  const ms = delay == null ? 80 : delay;
  clearTimeout(tickFlushTimer);
  tickFlushTimer = setTimeout(() => { flushTicks().catch((err) => console.error(err)); }, ms);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function rawCallRetry(action, params, attempts) {
  let last = null;
  const n = attempts || 3;
  for (let i = 0; i < n; i++) {
    try {
      return await rawCall(action, params);
    } catch (err) {
      last = err;
      await sleep(400 * Math.pow(2, i));
    }
  }
  throw last;
}

async function flushTicks() {
  if (tickFlushing) return;
  tickFlushing = true;
  try {
    while (true) {
      const trueIds = [];
      const falseIds = [];
      desiredGiven.forEach((given, id) => {
        const acked = ackedGiven.has(id) ? ackedGiven.get(id) : null;
        if (acked === given) return;
        (given ? trueIds : falseIds).push(id);
      });
      if (!trueIds.length && !falseIds.length) break;
      // One allocation.setGiven call per direction covers every pending id —
      // a whole person's gifts in one request, plus any other pending
      // same-direction ids riding along — instead of N give/undo calls.
      if (trueIds.length) {
        await rawCallRetry('allocation.setGiven', { ids: trueIds, given: true }, 3);
        trueIds.forEach((id) => {
          ackedGiven.set(id, true);
          if (desiredGiven.get(id) === true) desiredGiven.delete(id);
        });
        persistDesiredTicks();
      }
      if (falseIds.length) {
        await rawCallRetry('allocation.setGiven', { ids: falseIds, given: false }, 3);
        falseIds.forEach((id) => {
          ackedGiven.set(id, false);
          if (desiredGiven.get(id) === false) desiredGiven.delete(id);
        });
        persistDesiredTicks();
      }
    }
  } catch (err) {
    const revertIds = [];
    desiredGiven.forEach((given, id) => {
      const acked = ackedGiven.has(id) ? !!ackedGiven.get(id) : !given;
      if (acked !== given) {
        setAllocGiven(id, acked);
        revertIds.push(id);
        desiredGiven.delete(id);
        if (ackedGiven.has(id)) ackedGiven.set(id, acked);
      }
    });
    persistDesiredTicks();
    if (revertIds.length) {
      const groups = [];
      document.querySelectorAll('[data-tick]').forEach((btn) => {
        const ids = String(btn.dataset.tick || '').split(',').filter(Boolean);
        if (ids.some((id) => revertIds.indexOf(id) !== -1)) {
          const given = ids.every((id) => {
            if (ackedGiven.has(id)) return ackedGiven.get(id);
            const found = [];
            eachAllocation(id, (a) => found.push(a));
            return found.length ? !!found[0].given : false;
          });
          applyTickButtons(ids, given);
        }
      });
      personNamesForAllocationIds(revertIds).forEach((name) => syncPersonTickButtons(name));
      patchSummaryTableDom();
      patchDayCountLabels();
      showToast('儲存失敗，已還原勾選');
    }
  } finally {
    tickFlushing = false;
    updateTickIdleFlag();
    let leftover = false;
    desiredGiven.forEach((given, id) => {
      if ((ackedGiven.has(id) ? ackedGiven.get(id) : null) !== given) leftover = true;
    });
    if (leftover) scheduleTickFlush(200);
  }
}

function fmtMoney(n) {
  return Math.round(n).toLocaleString('zh-TW');
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// ---------- Modal ----------
function openModal(html) {
  const root = $('#modal-root');
  root.innerHTML = `<div class="modal-overlay" id="modal-overlay"><div class="modal-sheet">${html}</div></div>`;
  $('#modal-overlay').addEventListener('click', (e) => {
    if (e.target.id === 'modal-overlay') closeModal();
  });
}
function closeModal() {
  ui.openGiftId = null;
  $('#modal-root').innerHTML = '';
}

// ---------- Gifts tab: summary table on top, itinerary by day below ----------
const KNOWN_UNITS = ['太平洋司令部', '太平洋陸軍', '反情報單位'];
const LEGACY_OTHER_UNIT = '其他／待確認';
const PACK_HAT = '陸軍紀念帽';
const PACK_CAKE = '鳳梨酥';
const UNSET_UNIT = '未分類';
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

function loadOpenDays() {
  try { return JSON.parse(safeStorage.get('openDays') || '{}') || {}; } catch (e) { return {}; }
}
function saveOpenDays() {
  safeStorage.set('openDays', JSON.stringify(ui.openDays));
}

function distinctCategories() {
  const set = new Set();
  state.gifts.forEach((g) => { if (g.category) set.add(g.category); });
  return Array.from(set);
}

function giftSummaryById(id) {
  return state.summary.gifts.find((g) => g.id === id) || {};
}

function recipientByName(name) {
  return (state.recipients || []).find((r) => r.name === name) || null;
}

function unitOf(r) {
  const unit = (r && r.unit) || '';
  if (!unit || unit === LEGACY_OTHER_UNIT || unit === '其他' || unit === UNSET_UNIT) return '';
  return unit;
}

function isNamedUnit(unit) {
  return KNOWN_UNITS.indexOf(unit) !== -1;
}

function packLabel(hatQty, cakeQty) {
  if (hatQty === 1 && cakeQty === 1) return '標準禮品包（陸軍帽＋鳳梨酥）';
  if (hatQty === cakeQty) return '標準禮品包（陸軍帽＋鳳梨酥） ×' + hatQty;
  return '標準禮品包（陸軍帽×' + hatQty + '＋鳳梨酥×' + cakeQty + '）';
}

function giftLinesForRecipient(r) {
  const allocs = (r && r.allocations) || [];
  const hat = allocs.find((a) => a.gift_name === PACK_HAT);
  const cake = allocs.find((a) => a.gift_name === PACK_CAKE);
  const lines = [];
  if (hat && cake) {
    const given = !!(hat.given && cake.given);
    const notes = [hat.note, cake.note].filter(Boolean);
    lines.push({
      ids: [hat.id, cake.id],
      giftIds: [hat.gift_id, cake.gift_id],
      given: given,
      label: packLabel(hat.quantity, cake.quantity),
      note: notes.join('、'),
    });
  }
  allocs.forEach((a) => {
    if (hat && cake && (a === hat || a === cake)) return;
    lines.push({
      ids: [a.id],
      giftIds: [a.gift_id],
      given: !!a.given,
      label: a.gift_name + ' ×' + a.quantity,
      note: a.note || '',
    });
  });
  return lines;
}

function unitSortKey(unit) {
  const i = KNOWN_UNITS.indexOf(unit);
  if (i >= 0) return i;
  if (!unit) return 999;
  return 100;
}

function dayLabel(dateStr, index) {
  const parts = String(dateStr).split('-');
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  const wd = WEEKDAYS[new Date(y, m - 1, d).getDay()];
  return `第${index}天 ・ ${m}/${d}（週${wd}）`;
}

function pieceCounts(names) {
  let given = 0;
  let pending = 0;
  names.forEach((n) => {
    const r = recipientByName(n);
    if (!r) return;
    r.allocations.forEach((a) => {
      if (a.given) given += a.quantity; else pending += a.quantity;
    });
  });
  return { given, pending };
}

function renderSummaryTable() {
  const rows = state.summary.gifts.map((g) => {
    const inHand = Math.max(0, g.quantity - g.given_count);
    return { id: g.id, name: g.name, total: g.quantity, given: g.given_count, pending: g.pending_count, inHand, spare: g.remaining };
  });
  const tot = rows.reduce((s, r) => ({
    total: s.total + r.total, given: s.given + r.given, pending: s.pending + r.pending,
    inHand: s.inHand + r.inHand, spare: s.spare + r.spare,
  }), { total: 0, given: 0, pending: 0, inHand: 0, spare: 0 });
  const body = rows.map((r) => `
    <tr data-gift-row="${r.id}">
      <td class="t-name">${escapeHtml(r.name)}<div class="muted small">待送 ${r.pending}</div></td>
      <td>${r.total}</td>
      <td>${r.given}</td>
      <td><strong>${r.inHand}</strong></td>
      <td class="${r.spare <= 0 ? 'spare-zero' : 'spare-ok'}">${r.spare}</td>
    </tr>`).join('');
  return `
    <div class="card">
      <div class="row between"><strong>禮品總表</strong><span class="muted small">點一列看明細／編輯</span></div>
      <table class="gift-table">
        <thead><tr><th>禮品</th><th>總數</th><th>已送</th><th>剩餘</th><th>其中備用</th></tr></thead>
        <tbody>${body || '<tr><td colspan="5" class="muted">目前沒有禮品</td></tr>'}</tbody>
        <tfoot><tr><td>合計</td><td>${tot.total}</td><td>${tot.given}</td><td>${tot.inHand}</td><td>${tot.spare}</td></tr></tfoot>
      </table>
      <div class="muted small" style="margin-top:6px;">剩餘 = 總數 − 已送；備用 = 沒分給任何人的，可送給額外的人。</div>
    </div>`;
}


// ---------- Per-person gift editing (add from the existing gifts, ＋／－ qty) ----------
// Quantities are sent as ABSOLUTE values (allocation.set), so a retried or
// repeated request can never double-count. Stock is never touched: it equals
// the packed totals, and anything not allocated is the spare.
const QTY_QUEUE_KEY = 'qty-desired:v1';
const desiredQty = new Map(); // "giftId\u0001name" -> { giftId, name, qty }
let qtyFlushTimer = null;
let qtyFlushing = false;
let tmpIdSeq = 0;

function qtyKey(giftId, name) { return giftId + '\u0001' + name; }

function persistDesiredQty() {
  const arr = [];
  desiredQty.forEach((v) => arr.push(v));
  safeStorage.set(QTY_QUEUE_KEY, JSON.stringify(arr));
  window.__qtyPending = desiredQty.size;
  window.__qtyFlushIdle = !qtyFlushing && desiredQty.size === 0;
}

function loadDesiredQty() {
  desiredQty.clear();
  try {
    const arr = JSON.parse(safeStorage.get(QTY_QUEUE_KEY) || '[]');
    (arr || []).forEach((v) => {
      if (v && v.giftId && v.name && Number.isFinite(v.qty)) desiredQty.set(qtyKey(v.giftId, v.name), v);
    });
  } catch (e) { /* ignore broken queue */ }
  window.__qtyPending = desiredQty.size;
  window.__qtyFlushIdle = desiredQty.size === 0;
}

function allocFor(name, giftId) {
  const r = recipientByName(name);
  return ((r && r.allocations) || []).find((a) => a.gift_id === giftId) || null;
}

function recomputeGiftSummary(giftId) {
  const g = (state.gifts || []).find((x) => x.id === giftId);
  const s = ((state.summary && state.summary.gifts) || []).find((x) => x.id === giftId);
  if (!g || !s) return;
  let given = 0; let pending = 0;
  (g.allocations || []).forEach((a) => {
    const q = Number(a.quantity) || 0;
    if (a.given) given += q; else pending += q;
  });
  s.given_count = given;
  s.pending_count = pending;
  s.remaining = Math.max(0, (Number(g.quantity) || 0) - given - pending);
}

// Applies one person/gift quantity to the local state (recipients, gifts and
// summary) and returns the previous quantity.
function applyLocalQty(name, giftId, qty) {
  const r = recipientByName(name);
  const g = (state.gifts || []).find((x) => x.id === giftId);
  if (!r || !g) return 0;
  r.allocations = r.allocations || [];
  g.allocations = g.allocations || [];
  const cur = r.allocations.find((a) => a.gift_id === giftId);
  const prev = cur ? (Number(cur.quantity) || 0) : 0;
  if (qty <= 0) {
    if (cur) {
      r.allocations = r.allocations.filter((a) => a.id !== cur.id);
      g.allocations = g.allocations.filter((a) => a.id !== cur.id);
    }
  } else if (cur) {
    eachAllocation(cur.id, (a) => { a.quantity = qty; });
  } else {
    const id = 'tmp-' + (++tmpIdSeq);
    r.allocations.push({ id, gift_id: giftId, gift_name: g.name, recipient: name, quantity: qty, given: false, given_at: null, is_adhoc: false, note: '' });
    g.allocations.push({ id, gift_id: giftId, recipient: name, quantity: qty, given: false, given_at: null, is_adhoc: false, note: '' });
  }
  recomputeGiftSummary(giftId);
  return prev;
}

function applyDesiredQtyToState() {
  desiredQty.forEach((v) => { applyLocalQty(v.name, v.giftId, v.qty); });
}

function rerenderPerson(name) {
  document.querySelectorAll('.person[data-person]').forEach((el) => {
    if (el.dataset.person !== name) return;
    el.outerHTML = renderAttendeeCard(name, recipientByName(name), el.dataset.meeting || '');
  });
  patchSummaryTableDom();
  patchDayCountLabels();
}

function changeQty(name, giftId, qty) {
  const prev = applyLocalQty(name, giftId, qty);
  const s = giftSummaryById(giftId);
  const g = (state.gifts || []).find((x) => x.id === giftId);
  desiredQty.set(qtyKey(giftId, name), { giftId, name, qty });
  persistDesiredQty();
  rerenderPerson(name);
  if (qty > prev && g) {
    const allocated = (g.allocations || []).reduce((t, a) => t + (Number(a.quantity) || 0), 0);
    if (allocated > (Number(g.quantity) || 0)) {
      showToast('⚠️ ' + g.name + ' 已超過庫存 ' + g.quantity + '（備用 ' + (s.remaining || 0) + '），仍已加入');
    }
  }
  scheduleQtyFlush();
}

function onQtyStep(btn) {
  const line = btn.closest('.gift-line');
  const card = btn.closest('.person');
  if (!line || !card) return;
  const name = card.dataset.person;
  const giftIds = String(line.dataset.gifts || '').split(',').filter(Boolean);
  const delta = Number(btn.dataset.qtyStep) || 0;
  if (!name || !giftIds.length || !delta) return;
  if (line.classList.contains('is-given')) {
    showToast('已送出的禮品請先取消勾選，再調整數量');
    return;
  }
  const targets = giftIds.map((id) => {
    const a = allocFor(name, id);
    return { id, cur: a ? (Number(a.quantity) || 0) : 0 };
  });
  const next = targets.map((t) => Math.max(0, t.cur + delta));
  if (next.some((q) => q === 0)) {
    const label = (line.querySelector('.gname') || {}).textContent || '這項禮品';
    if (!window.confirm('移除 ' + name + ' 的「' + label.replace(/\s*×\d+\s*$/, '') + '」？')) return;
  }
  targets.forEach((t, i) => changeQty(name, t.id, next[i]));
}

function scheduleQtyFlush(delay) {
  clearTimeout(qtyFlushTimer);
  qtyFlushTimer = setTimeout(() => { flushQty().catch((err) => console.error(err)); }, delay == null ? 350 : delay);
}

function isNetworkError(err) {
  const m = String((err && err.message) || err || '');
  return m.indexOf('網路錯誤') === 0 || m.indexOf('Failed to fetch') !== -1 || m.indexOf('Load failed') !== -1 || m.indexOf('NetworkError') !== -1 || m.indexOf('JSON') !== -1 || m.indexOf('Unexpected end') !== -1;
}

async function flushQty() {
  if (qtyFlushing) return;
  qtyFlushing = true;
  persistDesiredQty();
  let retryLater = false;
  try {
    while (desiredQty.size) {
      const key = desiredQty.keys().next().value;
      const item = desiredQty.get(key);
      await waitOpsIdle();
      let res;
      try {
        res = await rawCallRetry('allocation.set', { gift_id: item.giftId, recipient: item.name, quantity: item.qty }, 3);
      } catch (err) {
        if (isNetworkError(err)) { retryLater = true; showToast('網路不穩，數量變更稍後自動重送'); break; }
        desiredQty.delete(key);
        persistDesiredQty();
        showToast((err && err.message) || '儲存失敗');
        await refreshAndRender();
        continue;
      }
      const latest = desiredQty.get(key);
      if (res && res.id && !res.deleted) {
        // swap the temporary id for the real one
        const a = allocFor(item.name, item.giftId);
        if (a && String(a.id).indexOf('tmp-') === 0) {
          const tmp = a.id;
          eachAllocation(tmp, (x) => { x.id = res.id; });
          document.querySelectorAll('[data-tick]').forEach((b) => {
            if (b.dataset.tick.indexOf(tmp) !== -1) b.dataset.tick = b.dataset.tick.split(',').map((i) => (i === tmp ? res.id : i)).join(',');
          });
        }
      }
      if (latest === item) desiredQty.delete(key);
      persistDesiredQty();
    }
  } finally {
    qtyFlushing = false;
    persistDesiredQty();
    if (retryLater || desiredQty.size) scheduleQtyFlush(retryLater ? 5000 : 200);
  }
}

// ---------- Itinerary & people edits (instant, then written in order) ----------
// Every op below is idempotent on the server (client-supplied meeting id,
// add-if-missing, set semantics), so a retried request can never duplicate.
const OPS_KEY = 'ops:v1';
let pendingOps = [];
let opsFlushing = false;
let opsTimer = null;

function persistOps() {
  safeStorage.set(OPS_KEY, JSON.stringify(pendingOps));
  window.__opsPending = pendingOps.length;
  window.__opsIdle = !opsFlushing && pendingOps.length === 0;
}
function loadOps() {
  try { pendingOps = JSON.parse(safeStorage.get(OPS_KEY) || '[]') || []; } catch (e) { pendingOps = []; }
  persistOps();
}

function sortMeetingsLocal() {
  (state.meetings || []).sort((a, b) => {
    if ((a.date || '') !== (b.date || '')) return (a.date || '') < (b.date || '') ? -1 : 1;
    if ((a.time || '') !== (b.time || '')) return (a.time || '') < (b.time || '') ? -1 : 1;
    return (Number(a.sort) || 0) - (Number(b.sort) || 0);
  });
}
function meetingById(id) { return (state.meetings || []).find((x) => x.id === id) || null; }

// Applies one op to the local state; safe to replay (used again after a reload).
function applyOpLocal(action, p) {
  if (action === 'recipient.add') {
    if (!recipientByName(p.name)) {
      state.recipients.push({ id: 'tmp-r-' + p.name, name: p.name, unit: p.unit || '', note: p.note || '', allocations: [] });
    }
  } else if (action === 'recipient.update') {
    const r = recipientByName(p.name);
    if (r) { if (p.unit !== undefined) r.unit = p.unit; if (p.note !== undefined) r.note = p.note; }
  } else if (action === 'meeting.add') {
    if (!meetingById(p.id)) {
      state.meetings.push({ id: p.id, date: p.date || '', time: p.time || '', title: p.title || '', place: p.place || '', note: '', sort: 0, attendees: (p.attendees || []).slice(), user_created: true });
    }
  } else if (action === 'meeting.update') {
    const m = meetingById(p.id);
    if (m) {
      ['date', 'time', 'title', 'place'].forEach((k) => { if (p[k] !== undefined) m[k] = p[k]; });
      if (p.attendees) m.attendees = p.attendees.slice();
    }
  } else if (action === 'meeting.remove') {
    state.meetings = (state.meetings || []).filter((x) => x.id !== p.id);
  } else if (action === 'meeting.move') {
    const from = p.from_id ? meetingById(p.from_id) : null;
    const to = meetingById(p.to_id);
    if (from && to && from.id !== to.id) from.attendees = (from.attendees || []).filter((n) => n !== p.name);
    if (to && (to.attendees || (to.attendees = [])).indexOf(p.name) === -1) to.attendees.push(p.name);
  } else if (action === 'meeting.attendees.add') {
    const m = meetingById(p.id);
    if (m && (m.attendees || (m.attendees = [])).indexOf(p.name) === -1) m.attendees.push(p.name);
  } else if (action === 'meeting.attendees.remove') {
    const m = meetingById(p.id);
    if (m) m.attendees = (m.attendees || []).filter((n) => n !== p.name);
  }
  sortMeetingsLocal();
}
function applyPendingOpsToState() {
  pendingOps.forEach((op) => applyOpLocal(op.action, op.params));
}

function rerenderGifts() {
  const y = window.scrollY;
  renderGiftsView();
  window.scrollTo(0, y);
}

function enqueueOp(action, params) {
  applyOpLocal(action, params);
  pendingOps.push({ action, params });
  persistOps();
  rerenderGifts();
  scheduleOpsFlush(0);
}

function scheduleOpsFlush(delay) {
  clearTimeout(opsTimer);
  opsTimer = setTimeout(() => { flushOps().catch((err) => console.error(err)); }, delay == null ? 0 : delay);
}

async function waitOpsIdle() {
  for (let i = 0; i < 300 && (pendingOps.length || opsFlushing); i++) await sleep(200);
}

async function flushOps() {
  if (opsFlushing) return;
  opsFlushing = true;
  persistOps();
  let retry = false;
  try {
    while (pendingOps.length) {
      const op = pendingOps[0];
      try {
        await rawCallRetry(op.action, op.params, 3);
      } catch (err) {
        if (isNetworkError(err)) { retry = true; showToast('網路不穩，變更稍後自動重送'); break; }
        pendingOps.shift();
        persistOps();
        showToast((err && err.message) || '儲存失敗');
        await refreshAndRender();
        continue;
      }
      pendingOps.shift();
      persistOps();
    }
  } finally {
    opsFlushing = false;
    persistOps();
    if (retry || pendingOps.length) scheduleOpsFlush(retry ? 5000 : 200);
  }
}

function meetingRowLabel(x) {
  return (x.time ? x.time + ' ・ ' : '') + x.title;
}

function openMovePicker(name, fromId) {
  const meetings = (state.meetings || []).filter((x) => x.id !== fromId);
  const days = new Map();
  meetings.forEach((x) => {
    const k = x.date || '';
    if (!days.has(k)) days.set(k, []);
    days.get(k).push(x);
  });
  const keys = Array.from(days.keys()).sort();
  const body = keys.map((k) => `
    <div class="unit-head">${k ? dateOptionLabel(k) : '未排日期'}</div>
    ${days.get(k).map((x) => `<button class="pick-row" data-move-to="${escapeHtml(x.id)}"><span class="pick-name">${escapeHtml(meetingRowLabel(x))}</span><span class="muted small">${(x.attendees || []).indexOf(name) !== -1 ? '已在此行程' : ''}</span></button>`).join('')}`).join('') || '<div class="muted">沒有其他行程，請先新增行程</div>';
  openModal(`
    <h3>${fromId ? '移動' : '加入行程'}：${escapeHtml(name)}</h3>
    <div class="muted small" style="margin-bottom:8px;">${fromId ? '選一個行程，會從目前行程移到那裡。' : '選一個行程加入。'}</div>
    <div class="pick-list">${body}</div>
    <div class="row" style="margin-top:12px;">
      ${fromId ? '<button type="button" class="danger" id="move-remove">從此行程移除</button>' : ''}
      <button type="button" class="secondary grow" id="move-cancel">取消</button>
    </div>
  `);
  $('#move-cancel').addEventListener('click', closeModal);
  const rm = $('#move-remove');
  if (rm) rm.addEventListener('click', () => {
    if (!confirm('從此行程移除 ' + name + '？（不會刪除這個人）')) return;
    closeModal();
    enqueueOp('meeting.attendees.remove', { id: fromId, name });
  });
  document.querySelectorAll('[data-move-to]').forEach((b) => {
    b.addEventListener('click', () => {
      const toId = b.dataset.moveTo;
      const target = meetingById(toId);
      closeModal();
      if (target && target.date) { ui.openDays[target.date] = true; saveOpenDays(); }
      enqueueOp('meeting.move', { name, from_id: fromId || '', to_id: toId });
    });
  });
}

function openAttendeePicker(meetingId) {
  const m = meetingById(meetingId);
  if (!m) return;
  const groups = recipientsGroupedByUnit().map((g) => `
    <div class="unit-head">${escapeHtml(g.unit || '未分類')}</div>
    ${g.names.map((n) => `<button class="pick-row att-row${(m.attendees || []).indexOf(n) !== -1 ? ' on' : ''}" data-att="${escapeHtml(n)}"><span class="pick-name">${escapeHtml(n)}</span><span class="att-mark">${(m.attendees || []).indexOf(n) !== -1 ? '✓' : ''}</span></button>`).join('')}`).join('');
  openModal(`
    <h3>加人到：${escapeHtml(meetingRowLabel(m))}</h3>
    <div class="muted small" style="margin-bottom:8px;">點一下加入，再點一下移出。</div>
    <div class="row" style="margin-bottom:8px;"><button type="button" class="secondary grow" id="att-new-person">＋ 新增人員</button></div>
    <div class="pick-list">${groups}</div>
    <div class="row" style="margin-top:12px;"><button type="button" class="grow" id="att-done">完成</button></div>
  `);
  $('#att-done').addEventListener('click', closeModal);
  $('#att-new-person').addEventListener('click', () => { closeModal(); openAddPersonModal(meetingId); });
  document.querySelectorAll('[data-att]').forEach((b) => {
    b.addEventListener('click', () => {
      const name = b.dataset.att;
      const on = !b.classList.contains('on');
      b.classList.toggle('on', on);
      b.querySelector('.att-mark').textContent = on ? '✓' : '';
      applyOpLocal(on ? 'meeting.attendees.add' : 'meeting.attendees.remove', { id: meetingId, name });
      pendingOps.push({ action: on ? 'meeting.attendees.add' : 'meeting.attendees.remove', params: { id: meetingId, name } });
      persistOps();
      rerenderGifts();
      scheduleOpsFlush(0);
    });
  });
}

function openAddPersonModal(meetingId) {
  openModal(`
    <h3>新增人員</h3>
    <form id="person-form">
      <label>姓名</label>
      <input name="name" required maxlength="60" placeholder="例如：35 太平洋陸軍 王大明">
      <label>單位</label>
      <select name="unit_select">
        ${KNOWN_UNITS.map((u) => `<option value="${escapeHtml(u)}">${escapeHtml(u)}</option>`).join('')}
        <option value="" selected>未分類</option>
        <option value="__custom">其他（自行輸入）</option>
      </select>
      <input name="unit_custom" placeholder="自行輸入單位" style="margin-top:8px;">
      <label>備註（選填）</label>
      <textarea name="note" maxlength="500"></textarea>
      <div class="row" style="margin-top:16px;">
        <button type="submit" class="grow">新增</button>
        <button type="button" class="secondary" id="person-cancel">取消</button>
      </div>
    </form>
  `);
  $('#person-cancel').addEventListener('click', closeModal);
  $('#person-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const name = String(fd.get('name') || '').trim();
    const sel = fd.get('unit_select');
    const unit = sel === '__custom' ? String(fd.get('unit_custom') || '').trim() : String(sel || '');
    if (!name) { showToast('請輸入姓名'); return; }
    if (recipientByName(name)) { showToast('已經有同名的人了'); return; }
    closeModal();
    enqueueOp('recipient.add', { name, unit, note: String(fd.get('note') || '').trim() });
    if (meetingId) enqueueOp('meeting.attendees.add', { id: meetingId, name });
  });
}

window.addEventListener('unhandledrejection', (ev) => {
  const msg = ev && ev.reason && ev.reason.message;
  if (msg) showToast(msg);
});

function openGiftPicker(name) {
  const r = recipientByName(name);
  if (!r) return;
  const rows = (state.gifts || []).map((g) => {
    const s = giftSummaryById(g.id);
    const spare = s.remaining != null ? s.remaining : 0;
    const have = allocFor(name, g.id);
    return `<button class="pick-row${spare <= 0 ? ' over' : ''}" data-pick-gift="${g.id}">
      <span class="pick-name">${escapeHtml(g.name)}（備用 ${spare}）</span>
      <span class="muted small">${have ? '已有 ×' + have.quantity + ' → ＋1' : (spare <= 0 ? '會超過庫存' : '')}</span>
    </button>`;
  }).join('') || '<div class="muted">目前沒有禮品</div>';
  openModal(`
    <h3>為 ${escapeHtml(name)} 新增禮品</h3>
    <div class="muted small" style="margin-bottom:8px;">點一項禮品就加 1 個（已有的會 ＋1），數量之後可用 ＋／－ 調整。</div>
    <div class="pick-list">${rows}</div>
    <div class="row" style="margin-top:12px;"><button type="button" class="secondary grow" id="pick-cancel">取消</button></div>
  `);
  $('#pick-cancel').addEventListener('click', closeModal);
  document.querySelectorAll('[data-pick-gift]').forEach((b) => {
    b.addEventListener('click', () => {
      const giftId = b.dataset.pickGift;
      const a = allocFor(name, giftId);
      if (a && a.given) {
        showToast('這項禮品已送出，請先取消勾選再調整數量');
        closeModal();
        return;
      }
      const cur = a ? (Number(a.quantity) || 0) : 0;
      closeModal();
      changeQty(name, giftId, cur + 1);
    });
  });
}

function renderAttendeeCard(name, r, meetingId) {
  const lines = r ? giftLinesForRecipient(r) : [];
  const gifts = lines.map((line) => `
    <div class="gift-line ${line.given ? 'is-given' : ''}" data-gifts="${line.giftIds.join(',')}">
      <button class="tick ${line.given ? 'on' : ''}" data-tick="${line.ids.join(',')}" data-given="${line.given ? '1' : '0'}">${line.given ? '✓' : ''}</button>
      <div class="grow">
        <span class="gname">${escapeHtml(line.label)}</span>
        ${line.note ? `<span class="muted small"> ・${escapeHtml(line.note)}</span>` : ''}
      </div>
      ${r ? `<div class="qty-ctl${line.given ? ' locked' : ''}">
        <button class="qty-btn" data-qty-step="-1" aria-label="減少數量">－</button>
        <button class="qty-btn" data-qty-step="1" aria-label="增加數量">＋</button>
      </div>` : ''}
    </div>`).join('') || '<div class="muted small">沒有分配禮品</div>';
  const hasAllocations = !!(r && r.allocations && r.allocations.length);
  const allGiven = hasAllocations && r.allocations.every((a) => !!a.given);
  const personTick = hasAllocations
    ? `<button class="tick person-tick ${allGiven ? 'on' : ''}" data-person-tick="${escapeHtml(name)}" data-given="${allGiven ? '1' : '0'}" aria-label="標記全部已送">${allGiven ? '✓' : ''}</button>`
    : '';
  return `
    <div class="person" data-person="${escapeHtml(name)}" data-meeting="${escapeHtml(meetingId || '')}">
      <div class="row between">
        <div class="row person-head-left">
          ${personTick}
          <div class="pname">${escapeHtml(name)}${r ? '' : ' <span class="muted small">（不在禮品名冊）</span>'}</div>
        </div>
        ${r ? `<div class="row person-actions"><button class="ghost small-btn" data-move-person="${escapeHtml(name)}">${meetingId ? '移動' : '加入行程'}</button><button class="ghost small-btn" data-edit-recipient="${escapeHtml(name)}">編輯</button></div>` : ''}
      </div>
      ${r && r.note ? `<div class="muted small">${escapeHtml(r.note)}</div>` : ''}
      ${gifts}
      ${r ? `<button class="add-gift-btn" data-add-gift="${escapeHtml(name)}">＋ 新增禮品</button>` : ''}
    </div>`;
}

function renderUnitGroups(names, meetingId) {
  const groups = new Map();
  names.forEach((n) => {
    const r = recipientByName(n);
    const u = unitOf(r);
    if (!groups.has(u)) groups.set(u, []);
    groups.get(u).push(n);
  });
  const keys = Array.from(groups.keys()).sort((a, b) => unitSortKey(a) - unitSortKey(b) || (a < b ? -1 : 1));
  return keys.map((u) => {
    const cards = groups.get(u).map((n) => renderAttendeeCard(n, recipientByName(n), meetingId)).join('');
    if (isNamedUnit(u)) {
      return `<div class="unit-head">${escapeHtml(u)}</div>${cards}`;
    }
    return cards;
  }).join('');
}

function renderMeeting(m) {
  const names = m.attendees || [];
  return `
    <div class="meeting" data-meeting-id="${escapeHtml(m.id)}">
      <div class="row between">
        <div class="grow">
          <div class="mtitle">${m.time ? `<span class="mtime">${escapeHtml(m.time)}</span> ` : ''}${escapeHtml(m.title)}</div>
          ${m.place ? `<div class="muted small">📍 ${escapeHtml(m.place)}</div>` : ''}
          ${m.note ? `<div class="muted small">${escapeHtml(m.note)}</div>` : ''}
        </div>
        <button class="ghost small-btn" data-edit-meeting="${m.id}">✎</button>
      </div>
      ${names.length ? renderUnitGroups(names, m.id) : ''}
      <button class="add-person-btn" data-add-attendee="${escapeHtml(m.id)}">＋ 加人／新增人員</button>
    </div>`;
}

function sectionHtml(key, title, countsText, inner, defaultOpen) {
  const stored = ui.openDays[key];
  const open = stored === undefined ? !!defaultOpen : stored;
  if (stored === undefined && defaultOpen) ui.openDays[key] = true;
  return `
    <div class="card day" data-day="${escapeHtml(key)}">
      <div class="row between day-head" data-toggle-day="${escapeHtml(key)}">
        <div><strong>${escapeHtml(title)}</strong><div class="muted small" data-day-counts="${escapeHtml(key)}">${countsText}</div></div>
        <span class="muted">${open ? '▲' : '▾'}</span>
      </div>
      <div class="${open ? '' : 'hidden'}" style="margin-top:8px;">${inner}</div>
    </div>`;
}

function renderScheduleByDay() {
  const meetings = state.meetings || [];
  const dated = meetings.filter((m) => m.date);
  const undated = meetings.filter((m) => !m.date);
  const dates = Array.from(new Set(dated.map((m) => m.date))).sort();
  const scheduled = new Set();
  meetings.forEach((m) => (m.attendees || []).forEach((n) => scheduled.add(n)));

  let firstPendingKey = null;
  const sections = dates.map((date, i) => {
    const dayMeetings = dated.filter((m) => m.date === date);
    const people = new Set();
    dayMeetings.forEach((m) => (m.attendees || []).forEach((n) => people.add(n)));
    const c = pieceCounts(Array.from(people));
    if (firstPendingKey === null && c.pending > 0) firstPendingKey = date;
    const inner = dayMeetings.map((m) => renderMeeting(m)).join('')
      + `<button class="add-event-btn" data-new-meeting="${escapeHtml(date)}">＋ 新增行程（這一天）</button>`;
    return { date, i, c, count: dayMeetings.length, inner };
  }).map((s) => sectionHtml(
    s.date, dayLabel(s.date, s.i + 1),
    `${s.count} 項行程 ・ 待送 ${s.c.pending} ／ 已送 ${s.c.given}`,
    s.inner, s.date === firstPendingKey,
  )).join('');

  const unschedNames = (state.recipients || []).map((r) => r.name).filter((n) => !scheduled.has(n));
  const uc = pieceCounts(unschedNames);
  const unschedInner = undated.map((m) => renderMeeting(m)).join('')
    + renderUnitGroups(unschedNames);
  const unsched = (unschedNames.length || undated.length)
    ? sectionHtml('__unscheduled', '未排日期', `待送 ${uc.pending} ／ 已送 ${uc.given}`, unschedInner, false)
    : '';
  return sections + unsched;
}

function wireGiftsViewDelegation() {
  const view = $('#view-gifts');
  if (!view || view.dataset.wired === '1') return;
  view.dataset.wired = '1';
  view.addEventListener('click', (e) => {
    const moveBtn = e.target.closest('[data-move-person]');
    if (moveBtn && view.contains(moveBtn)) {
      e.preventDefault();
      e.stopPropagation();
      const card = moveBtn.closest('.person');
      openMovePicker(moveBtn.dataset.movePerson, card ? card.dataset.meeting : '');
      return;
    }
    const addAtt = e.target.closest('[data-add-attendee]');
    if (addAtt && view.contains(addAtt)) {
      e.preventDefault();
      e.stopPropagation();
      openAttendeePicker(addAtt.dataset.addAttendee);
      return;
    }
    const newEvt = e.target.closest('[data-new-meeting]');
    if (newEvt && view.contains(newEvt)) {
      e.preventDefault();
      e.stopPropagation();
      openMeetingModal(null, newEvt.dataset.newMeeting || '');
      return;
    }
    const qtyBtn = e.target.closest('[data-qty-step]');
    if (qtyBtn && view.contains(qtyBtn)) {
      e.preventDefault();
      e.stopPropagation();
      onQtyStep(qtyBtn);
      return;
    }
    const addGiftBtn = e.target.closest('[data-add-gift]');
    if (addGiftBtn && view.contains(addGiftBtn)) {
      e.preventDefault();
      e.stopPropagation();
      openGiftPicker(addGiftBtn.dataset.addGift);
      return;
    }
    const tick = e.target.closest('[data-tick]');
    if (tick && view.contains(tick)) {
      e.preventDefault();
      e.stopPropagation();
      onTickTap(tick);
      return;
    }
    const personTick = e.target.closest('[data-person-tick]');
    if (personTick && view.contains(personTick)) {
      e.preventDefault();
      e.stopPropagation();
      onPersonTickTap(personTick);
      return;
    }
    const editR = e.target.closest('[data-edit-recipient]');
    if (editR && view.contains(editR)) {
      openRecipientModal(editR.dataset.editRecipient);
      return;
    }
    const editM = e.target.closest('[data-edit-meeting]');
    if (editM && view.contains(editM)) {
      const m = (state.meetings || []).find((x) => x.id === editM.dataset.editMeeting);
      if (m) openMeetingModal(m, '');
      return;
    }
    const fab = e.target.closest('#add-gift-fab');
    if (fab && view.contains(fab)) {
      openGiftFormModal();
      return;
    }
    const giftRow = e.target.closest('[data-gift-row]');
    if (giftRow && view.contains(giftRow)) {
      openGiftDetail(giftRow.dataset.giftRow);
      return;
    }
    const dayHead = e.target.closest('[data-toggle-day]');
    if (dayHead && view.contains(dayHead)) {
      const key = dayHead.dataset.toggleDay;
      const section = dayHead.closest('.day');
      if (!section) return;
      const body = section.lastElementChild;
      const nowOpen = body.classList.contains('hidden');
      body.classList.toggle('hidden', !nowOpen);
      dayHead.lastElementChild.textContent = nowOpen ? '▲' : '▾';
      ui.openDays[key] = nowOpen;
      saveOpenDays();
    }
  });
}

function renderGiftsView() {
  const view = $('#view-gifts');
  const schedule = renderScheduleByDay();
  saveOpenDays();

  view.innerHTML = `
    <h2>🎁 禮品庫存</h2>
    ${renderSummaryTable()}

    <button class="add-event-btn top" data-new-meeting="">＋ 新增行程</button>
    ${schedule || '<div class="card muted">還沒有行程或名單。</div>'}

    <button class="fab" id="add-gift-fab">＋</button>
  `;
  wireGiftsViewDelegation();
}

function openGiftDetail(giftId) {
  const g = state.gifts.find((x) => x.id === giftId);
  if (!g) return;
  ui.openGiftId = giftId;
  openModal(`${renderGiftCard(g)}<button class="secondary" id="close-gift-detail" style="width:100%;margin-top:10px;">關閉</button>`);
  $('#close-gift-detail').addEventListener('click', closeModal);
  wireGiftCard(g);
}

function openRecipientModal(name) {
  const r = recipientByName(name);
  if (!r) return;
  const current = r.unit || '';
  const isKnown = KNOWN_UNITS.indexOf(current) !== -1;
  openModal(`
    <h3>${escapeHtml(name)}</h3>
    <form id="recipient-form">
      <label>單位</label>
      <select name="unit_select">
        ${KNOWN_UNITS.map((u) => `<option value="${escapeHtml(u)}" ${u === current ? 'selected' : ''}>${escapeHtml(u)}</option>`).join('')}
        <option value="" ${current === '' ? 'selected' : ''}>未分類</option>
        <option value="__custom" ${current && !isKnown ? 'selected' : ''}>其他（自行輸入）</option>
      </select>
      <input name="unit_custom" placeholder="自行輸入單位" value="${current && !isKnown ? escapeHtml(current) : ''}" style="margin-top:8px;">
      <label>備註（選填）</label>
      <textarea name="note">${escapeHtml(r.note || '')}</textarea>
      <div class="row" style="margin-top:16px;">
        <button type="submit" class="grow">儲存</button>
        <button type="button" class="secondary" id="cancel-recipient">取消</button>
      </div>
    </form>
  `);
  $('#cancel-recipient').addEventListener('click', closeModal);
  $('#recipient-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const sel = fd.get('unit_select');
    const unit = sel === '__custom' ? String(fd.get('unit_custom') || '').trim() : sel;
    closeModal();
    enqueueOp('recipient.update', { name, unit, note: String(fd.get('note') || '').trim() });
  });
}

function recipientsGroupedByUnit() {
  const groups = new Map();
  (state.recipients || []).forEach((r) => {
    const u = unitOf(r);
    if (!groups.has(u)) groups.set(u, []);
    groups.get(u).push(r.name);
  });
  return Array.from(groups.keys())
    .sort((a, b) => unitSortKey(a) - unitSortKey(b) || (a < b ? -1 : 1))
    .map((u) => ({ unit: u, names: groups.get(u).sort() }));
}

const EVENT_DATES = ['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18'];
function dateOptionLabel(dateStr) {
  const parts = String(dateStr).split('-');
  const m = Number(parts[1]); const d = Number(parts[2]);
  const wd = WEEKDAYS[new Date(Number(parts[0]), m - 1, d).getDay()];
  return `${m}/${d}（週${wd}）`;
}
function newMeetingId() {
  return 'evt-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function openMeetingModal(m, presetDate) {
  const isEdit = !!m;
  const chosen = new Set(isEdit ? m.attendees || [] : []);
  const curDate = isEdit ? (m.date || '') : (presetDate || '');
  const dates = EVENT_DATES.slice();
  (state.meetings || []).forEach((x) => { if (x.date && dates.indexOf(x.date) === -1) dates.push(x.date); });
  if (curDate && dates.indexOf(curDate) === -1) dates.push(curDate);
  dates.sort();
  const groups = recipientsGroupedByUnit().map((g) => `
    <div class="unit-head">${escapeHtml(g.unit || '未分類')}</div>
    ${g.names.map((n) => `<label class="check"><input type="checkbox" value="${escapeHtml(n)}" ${chosen.has(n) ? 'checked' : ''}> ${escapeHtml(n)}</label>`).join('')}`).join('');
  openModal(`
    <h3>${isEdit ? '編輯行程' : '新增行程'}</h3>
    <form id="meeting-form">
      <label>日期</label>
      <select name="date" required>
        ${curDate ? '' : '<option value="">選擇日期</option>'}
        ${dates.map((d) => `<option value="${d}" ${d === curDate ? 'selected' : ''}>${dateOptionLabel(d)}</option>`).join('')}
      </select>
      <label>時間（選填）</label>
      <input name="time" type="time" value="${isEdit ? escapeHtml(m.time) : ''}">
      <label>標題</label>
      <input name="title" required maxlength="100" value="${isEdit ? escapeHtml(m.title) : ''}">
      <label>地點（選填）</label>
      <input name="place" maxlength="100" value="${isEdit ? escapeHtml(m.place) : ''}">
      <label>出席／受贈對象（可之後再加）</label>
      <div id="attendee-list" class="attendee-list">${groups || '<div class="muted small">目前沒有收禮人</div>'}</div>
      <div class="row" style="margin-top:16px;">
        <button type="submit" class="grow">儲存</button>
        ${isEdit && m.user_created ? '<button type="button" class="danger" id="delete-meeting">刪除</button>' : ''}
        <button type="button" class="secondary" id="cancel-meeting">取消</button>
      </div>
    </form>
  `);
  $('#cancel-meeting').addEventListener('click', closeModal);
  const del = $('#delete-meeting');
  if (del) del.addEventListener('click', () => {
    if (!confirm('確定刪除這個行程？（行程內的人不會被刪除）')) return;
    closeModal();
    enqueueOp('meeting.remove', { id: m.id });
  });
  $('#meeting-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const attendees = $$('#attendee-list input:checked').map((el) => el.value);
    const payload = {
      date: String(fd.get('date') || ''),
      time: String(fd.get('time') || ''),
      title: String(fd.get('title') || '').trim(),
      place: String(fd.get('place') || '').trim(),
      attendees,
    };
    if (!payload.title || !payload.date) { showToast('請填寫日期與標題'); return; }
    closeModal();
    if (isEdit) enqueueOp('meeting.update', Object.assign({ id: m.id }, payload));
    else enqueueOp('meeting.add', Object.assign({ id: newMeetingId() }, payload));
    ui.openDays[payload.date] = true;
    saveOpenDays();
  });
}

function renderGiftCard(g) {
  const m = giftSummaryById(g.id);
  const allocRows = g.allocations.map((a) => `
    <div class="list-item row between ${a.given ? 'given' : ''}">
      <div>
        <div>${escapeHtml(a.recipient)} × ${a.quantity}${a.is_adhoc ? ' <span class="pill">備用</span>' : ''}</div>
        ${a.note ? `<div class="muted" style="margin-top:2px;">${escapeHtml(a.note)}</div>` : ''}
      </div>
      <div class="row">
        ${a.given
          ? `<button class="secondary" data-undo="${a.id}">還原</button>`
          : `<button data-give="${a.id}">已送出</button>`}
        <button class="ghost" data-edit-alloc-note="${a.id}">備註</button>
        <button class="ghost" data-del-alloc="${a.id}">✕</button>
      </div>
    </div>`).join('') || '<div class="muted">尚無分配</div>';

  return `
    <div class="card" data-gift-card="${g.id}">
      <div class="row between">
        <div>
          <div style="font-size:18px;font-weight:600;">${escapeHtml(g.name)}</div>
          <div class="muted">${escapeHtml(g.category || '未分類')}</div>
          ${g.note ? `<div class="muted" style="margin-top:4px;">${escapeHtml(g.note)}</div>` : ''}
        </div>
        <div class="row">
          <button class="secondary" data-edit-gift="${g.id}">編輯</button>
          <button class="danger" data-del-gift="${g.id}">刪除</button>
        </div>
      </div>
      <div class="row wrap" style="margin-top:10px;">
        <span class="pill">總數 ${g.quantity}</span>
        <span class="pill">已送 ${m.given_count}</span>
        <span class="pill">剩餘 ${g.quantity - (m.given_count || 0)}</span>
        <span class="pill">待送 ${m.pending_count}</span>
        <span class="pill">其中備用 ${m.remaining}</span>
      </div>
      <div style="margin-top:10px;">${allocRows}</div>
      <div class="row wrap" style="margin-top:10px;">
        <button class="secondary" data-add-alloc="${g.id}">新增分配</button>
        <button class="secondary" data-give-spare="${g.id}">送出備用禮</button>
      </div>
    </div>
  `;
}

function wireGiftCard(g) {
  const card = $(`[data-gift-card="${g.id}"]`);
  if (!card) return;
  $$('[data-give]', card).forEach((btn) => btn.addEventListener('click', async () => {
    await callServer('allocation.give', { id: btn.dataset.give });
    await refreshAndRender();
  }));
  $$('[data-undo]', card).forEach((btn) => btn.addEventListener('click', async () => {
    await callServer('allocation.undo', { id: btn.dataset.undo });
    await refreshAndRender();
  }));
  $$('[data-del-alloc]', card).forEach((btn) => btn.addEventListener('click', async () => {
    if (!confirm('確定刪除此分配？')) return;
    await callServer('allocation.delete', { id: btn.dataset.delAlloc });
    await refreshAndRender();
  }));
  $$('[data-edit-alloc-note]', card).forEach((btn) => btn.addEventListener('click', () => {
    const alloc = g.allocations.find((a) => a.id === btn.dataset.editAllocNote);
    if (alloc) openAllocationNoteModal(alloc);
  }));
  const editBtn = $('[data-edit-gift]', card);
  if (editBtn) editBtn.addEventListener('click', () => openGiftFormModal(g));
  const delBtn = $('[data-del-gift]', card);
  if (delBtn) delBtn.addEventListener('click', async () => {
    if (!confirm(`確定刪除「${g.name}」？`)) return;
    await callServer('gift.delete', { id: g.id });
    await refreshAndRender();
  });
  const addAllocBtn = $('[data-add-alloc]', card);
  if (addAllocBtn) addAllocBtn.addEventListener('click', () => openAddAllocationModal(g.id));
  const giveSpareBtn = $('[data-give-spare]', card);
  if (giveSpareBtn) giveSpareBtn.addEventListener('click', () => openGiveSpareModal(g.id));
}

function openGiftFormModal(gift) {
  const isEdit = !!gift;
  const allocationsHtml = isEdit ? '' : `
    <div id="new-allocations"></div>
    <button type="button" class="secondary" id="add-alloc-row" style="margin-top:8px;">＋ 新增分配對象</button>
  `;
  openModal(`
    <h3>${isEdit ? '編輯禮品' : '新增禮品'}</h3>
    <form id="gift-form">
      <label>名稱</label>
      <input name="name" required value="${isEdit ? escapeHtml(gift.name) : ''}">
      <label>分類</label>
      <input name="category" list="category-suggestions" value="${isEdit ? escapeHtml(gift.category || '') : ''}">
      <datalist id="category-suggestions">
        ${distinctCategories().map((c) => `<option value="${escapeHtml(c)}">`).join('')}
      </datalist>
      <label>總數量</label>
      <input name="quantity" type="number" inputmode="numeric" min="0" value="${isEdit ? gift.quantity : ''}">
      <label>備用數量</label>
      <input name="spare" type="number" inputmode="numeric" min="0" value="${isEdit ? gift.spare : 0}">
      <label>備註（選填）</label>
      <textarea name="note" placeholder="備註">${isEdit ? escapeHtml(gift.note || '') : ''}</textarea>
      ${allocationsHtml}
      <div class="row" style="margin-top:16px;">
        <button type="submit" class="grow">${isEdit ? '儲存' : '新增'}</button>
        <button type="button" class="secondary" id="cancel-gift-form">取消</button>
      </div>
    </form>
  `);

  function addAllocRow() {
    const container = $('#new-allocations');
    const row = document.createElement('div');
    row.className = 'row';
    row.style.marginTop = '8px';
    row.innerHTML = `
      <input placeholder="收禮人姓名" class="grow alloc-recipient">
      <input placeholder="數量" type="number" value="1" min="1" style="width:90px;" class="alloc-qty">
    `;
    container.appendChild(row);
  }
  const addAllocBtn = $('#add-alloc-row');
  if (addAllocBtn) addAllocBtn.addEventListener('click', addAllocRow);

  $('#cancel-gift-form').addEventListener('click', closeModal);
  $('#gift-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = {
      name: fd.get('name'),
      category: fd.get('category'),
      quantity: Number(fd.get('quantity')) || 0,
      spare: Number(fd.get('spare')) || 0,
      note: fd.get('note') || '',
    };
    if (!isEdit) {
      const recipients = $$('.alloc-recipient');
      const qtys = $$('.alloc-qty');
      payload.allocations = recipients
        .map((el, i) => ({ recipient: el.value.trim(), quantity: Number(qtys[i].value) || 1 }))
        .filter((a) => a.recipient);
    }
    if (isEdit) {
      await callServer('gift.update', Object.assign({ id: gift.id }, payload));
    } else {
      await callServer('gift.create', payload);
    }
    closeModal();
    await refreshAndRender();
  });
}

function openAddAllocationModal(giftId) {
  openModal(`
    <h3>新增分配</h3>
    <form id="alloc-form">
      <label>收禮人姓名</label>
      <input name="recipient" required list="recipient-suggestions">
      <datalist id="recipient-suggestions">${(state.recipients || []).map((r) => `<option value="${escapeHtml(r.name)}">`).join('')}</datalist>
      <label>數量</label>
      <input name="quantity" type="number" value="1" min="1">
      <label>備註（選填）</label>
      <input name="note">
      <div class="row" style="margin-top:16px;">
        <button type="submit" class="grow">新增</button>
        <button type="button" class="secondary" id="cancel-alloc-form">取消</button>
      </div>
    </form>
  `);
  $('#cancel-alloc-form').addEventListener('click', closeModal);
  $('#alloc-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    await callServer('allocation.create', {
      gift_id: giftId,
      recipient: fd.get('recipient'),
      quantity: Number(fd.get('quantity')) || 1,
      note: fd.get('note') || '',
    });
    closeModal();
    await refreshAndRender();
  });
}

function openGiveSpareModal(giftId) {
  openModal(`
    <h3>送出備用禮</h3>
    <form id="spare-form">
      <label>收禮人姓名</label>
      <input name="recipient" required>
      <label>數量</label>
      <input name="quantity" type="number" value="1" min="1">
      <label>備註（選填）</label>
      <input name="note">
      <div class="row" style="margin-top:16px;">
        <button type="submit" class="grow">送出</button>
        <button type="button" class="secondary" id="cancel-spare-form">取消</button>
      </div>
    </form>
  `);
  $('#cancel-spare-form').addEventListener('click', closeModal);
  $('#spare-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    await callServer('gift.giveSpare', {
      gift_id: giftId,
      recipient: fd.get('recipient'),
      quantity: Number(fd.get('quantity')) || 1,
      note: fd.get('note') || '',
    });
    closeModal();
    await refreshAndRender();
  });
}

function openAllocationNoteModal(alloc) {
  openModal(`
    <h3>${escapeHtml(alloc.recipient)} 的備註</h3>
    <form id="alloc-note-form">
      <textarea name="note" placeholder="備註（選填）">${escapeHtml(alloc.note || '')}</textarea>
      <div class="row" style="margin-top:16px;">
        <button type="submit" class="grow">儲存</button>
        <button type="button" class="secondary" id="cancel-alloc-note-form">取消</button>
      </div>
    </form>
  `);
  $('#cancel-alloc-note-form').addEventListener('click', closeModal);
  $('#alloc-note-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    await callServer('allocation.update', { id: alloc.id, note: fd.get('note') || '' });
    closeModal();
    await refreshAndRender();
  });
}

// ---------- Budget tab ----------
function fmtDashMoney(prefix, value, fractionDigits) {
  if (value == null || value === '' || Number.isNaN(Number(value))) return prefix + '—';
  if (fractionDigits != null) {
    return prefix + Number(value).toLocaleString('zh-TW', {
      minimumFractionDigits: fractionDigits,
      maximumFractionDigits: fractionDigits,
    });
  }
  return prefix + fmtMoney(value);
}

function fmtTwdMoney(value) {
  if (value == null || value === '' || Number.isNaN(Number(value))) return 'NT$—';
  const n = Number(value);
  const whole = Math.abs(n - Math.round(n)) < 1e-9;
  return 'NT$' + n.toLocaleString('zh-TW', {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  });
}

function currentExchangeRate() {
  const budget = (state.summary && state.summary.budget) || {};
  const settings = state.settings || {};
  const rate = budget.exchange_rate != null ? budget.exchange_rate : settings.exchange_rate;
  const n = Number(rate);
  return n > 0 ? n : null;
}

function amountsInBoth(currency, amount) {
  if (amount == null || amount === '' || Number(amount) === 0 || Number.isNaN(Number(amount))) {
    return { usd: null, twd: null };
  }
  const n = Number(amount);
  const rate = currentExchangeRate();
  if (currency === 'USD') return { usd: n, twd: rate != null ? n * rate : null };
  return { usd: rate != null ? n / rate : null, twd: n };
}

function moneyPairHtml(usd, twd, kind) {
  const cls = kind === 'remain' ? 'remain-pair' : 'money-pair';
  return `<div class="${cls}"><span class="money-usd">${fmtDashMoney('US$', usd, 2)}</span><span class="money-twd">${fmtTwdMoney(twd)}</span></div>`;
}

function receiptSrc(expense) {
  return expense._imageDataUrl || expense._imageUrl || '';
}

function applyReceiptImage(expense, image) {
  if (!image || image.image_pending) {
    expense._imagePending = !!(image && image.image_pending);
    return;
  }
  expense._imagePending = false;
  if (image.image_base64) {
    expense._imageDataUrl = 'data:' + (image.image_mime || 'image/jpeg') + ';base64,' + image.image_base64;
  } else if (image.image_url) {
    expense._imageUrl = image.image_url;
  }
}

async function loadExpenseImage(expense) {
  if (!expense || !expense.has_receipt_image) return;
  if (receiptSrc(expense) || expense._imageTried) return;
  expense._imageTried = true;
  try {
    const image = await callServer('expense.getImage', { id: expense.id });
    applyReceiptImage(expense, image);
  } catch (err) {
    expense._imagePending = false;
  }
}

function openLightbox(src) {
  const root = document.getElementById('lightbox');
  const img = document.getElementById('lightbox-img');
  if (!root || !img || !src) return;
  img.src = src;
  root.classList.remove('hidden');
}

function closeLightbox() {
  const root = document.getElementById('lightbox');
  const img = document.getElementById('lightbox-img');
  if (img) img.removeAttribute('src');
  if (root) root.classList.add('hidden');
}

function expenseLabel(expense) {
  const tag = String((expense && (expense.tag || expense.note)) || '').trim();
  if (tag) return tag;
  if (expense && expense.merchant) return expense.merchant;
  if (expense && expense.amount) return (expense.currency === 'USD' ? 'US$' : 'NT$') + fmtMoney(expense.amount);
  return '收據';
}

function tagChipsHtml(selected) {
  return `<div class="tag-chip-row" role="group" aria-label="標籤">${EXPENSE_TAGS.map((tag) => {
    const on = selected === tag;
    return `<button type="button" class="tag-chip${on ? ' selected' : ''}" data-expense-tag="${escapeHtml(tag)}" aria-pressed="${on ? 'true' : 'false'}">${escapeHtml(tag)}</button>`;
  }).join('')}</div>`;
}

function wireTagChips(root, getSelected, setSelected) {
  if (!root) return;
  $$('[data-expense-tag]', root).forEach((btn) => {
    btn.addEventListener('click', () => {
      const tag = btn.getAttribute('data-expense-tag');
      const next = getSelected() === tag ? '' : tag;
      setSelected(next);
      $$('[data-expense-tag]', root).forEach((b) => {
        const on = b.getAttribute('data-expense-tag') === next;
        b.classList.toggle('selected', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    });
  });
}

function renderBudgetView() {
  const view = $('#view-budget');
  const budget = state.summary.budget || {};
  const remainingTwd = budget.remaining_twd;
  const remainingUsd = budget.remaining_usd;

  const expenseRows = state.expenses.map((e) => {
    const title = expenseLabel(e);
    const thumb = receiptSrc(e)
      ? `<img class="receipt-thumb" alt="收據" src="${escapeHtml(receiptSrc(e))}" data-open-receipt="${e.id}">`
      : (e.has_receipt_image ? `<div class="receipt-thumb receipt-thumb-placeholder" data-open-receipt="${e.id}">📷</div>` : '');
    const both = amountsInBoth(e.currency, e.amount);
    const amountText = moneyPairHtml(both.usd, both.twd);
    const tag = String(e.tag || e.note || '').trim();
    const showNote = tag && tag !== title;
    return `
    <div class="list-item expense-row" data-expense-row="${e.id}">
      ${thumb}
      <div class="grow expense-row-main" style="cursor:pointer;">
        <div>${escapeHtml(title)}</div>
        <div class="muted">${escapeHtml(e.date || '')}${e.time ? ' ' + escapeHtml(e.time) : ''}${showNote ? ' ・ ' + escapeHtml(tag) : ''}</div>
      </div>
      <div class="row">
        <div>${amountText}</div>
        <button class="ghost" data-del-expense="${e.id}">✕</button>
      </div>
    </div>`;
  }).join('') || '<div class="muted">尚無支出紀錄</div>';

  view.innerHTML = `
    <h2>💰 管錢</h2>
    <div class="card">
      <div class="muted">剩餘預算</div>
      ${moneyPairHtml(remainingUsd, remainingTwd, 'remain')}
    </div>

    <div class="card">
      <strong>快速記帳</strong>
      <form id="expense-form">
        ${tagChipsHtml(ui.expenseTag)}
        <div class="row" style="margin-top:12px;">
          <button type="button" class="grow" id="receipt-photo-btn">📸 拍照收據</button>
        </div>
        <label>金額</label>
        <div class="row">
          <input name="amount" type="number" inputmode="decimal" min="0" step="0.01" class="grow">
          <button type="button" class="chip ${ui.expenseCurrency === 'USD' ? 'selected' : ''}" data-cur="USD">USD</button>
          <button type="button" class="chip ${ui.expenseCurrency === 'TWD' ? 'selected' : ''}" data-cur="TWD">TWD</button>
        </div>
        <button type="submit" style="width:100%;margin-top:14px;">送出</button>
      </form>
    </div>

    <div class="card">
      <strong>支出紀錄</strong>
      ${expenseRows}
    </div>
  `;

  $$('[data-del-expense]', view).forEach((btn) => btn.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    if (!confirm('刪除此筆支出？')) return;
    await callServer('expense.delete', { id: btn.dataset.delExpense });
    await refreshAndRender();
  }));

  $$('[data-expense-row]', view).forEach((row) => {
    const main = row.querySelector('.expense-row-main');
    if (main) main.addEventListener('click', () => {
      const expense = state.expenses.find((e) => String(e.id) === row.dataset.expenseRow);
      if (expense) openExpenseDetailModal(expense);
    });
  });
  $$('[data-open-receipt]', view).forEach((el) => el.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    const expense = state.expenses.find((e) => String(e.id) === el.dataset.openReceipt);
    if (!expense) return;
    await loadExpenseImage(expense);
    const src = receiptSrc(expense);
    if (src) openLightbox(src);
    else openExpenseDetailModal(expense);
  }));

  $$('[data-cur]', view).forEach((btn) => btn.addEventListener('click', () => {
    ui.expenseCurrency = btn.dataset.cur;
    $$('[data-cur]', view).forEach((b) => b.classList.toggle('selected', b === btn));
  }));

  wireTagChips(view, () => ui.expenseTag, (tag) => { ui.expenseTag = tag; });

  async function submitExpense(extra) {
    const form = $('#expense-form');
    const fd = new FormData(form);
    const payload = {
      currency: ui.expenseCurrency,
    };
    if (ui.expenseTag) payload.note = ui.expenseTag;
    const amount = Number(fd.get('amount'));
    if (amount > 0) payload.amount = amount;
    if (extra) Object.assign(payload, extra);
    if (!payload.amount && !(payload.items && payload.items.length) && !payload.receipt_image_base64) {
      showToast('請輸入金額或先拍一張收據');
      return null;
    }
    const created = await callServer('expense.create', payload);
    return created;
  }

  $('#receipt-photo-btn').addEventListener('click', () => {
    const input = document.getElementById('receipt-capture');
    if (!input) return;
    input.value = '';
    input.click();
  });

  $('#expense-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const created = await submitExpense();
    if (!created) return;
    ui.expenseCurrency = 'USD';
    ui.expenseTag = '';
    await refreshAndRender();
    if (created.amount === 0) {
      const row = state.expenses.find((x) => x.id === created.id);
      if (row) openExpenseDetailModal(row, true);
    }
  });

  state.expenses.filter((e) => e.has_receipt_image && !receiptSrc(e)).forEach((e) => {
    loadExpenseImage(e).then(() => {
      const img = document.querySelector('[data-open-receipt="' + e.id + '"]');
      const src = receiptSrc(e);
      if (!img || !src) return;
      if (img.tagName === 'IMG') img.src = src;
      else {
        const next = document.createElement('img');
        next.className = 'receipt-thumb';
        next.alt = '收據';
        next.src = src;
        next.dataset.openReceipt = e.id;
        img.replaceWith(next);
        next.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          openLightbox(src);
        });
      }
    });
  });
}

// ---------- Expense line items (shared by quick-entry and detail/edit modal) ----------
function itemRowHtml(item) {
  const it = item || { name: '', quantity: 1, unit_price: 0 };
  return `
    <div class="row item-row" style="margin-top:8px;">
      <input placeholder="品項名稱" class="grow item-name" value="${escapeHtml(it.name || '')}">
      <input placeholder="數量" type="number" step="any" value="${it.quantity}" style="width:72px;" class="item-qty">
      <input placeholder="單價" type="number" step="any" value="${it.unit_price}" style="width:90px;" class="item-price">
      <button type="button" class="ghost item-remove">✕</button>
    </div>
  `;
}

function wireItemRows(container, addBtnId, initialItems) {
  if (!container) return;
  if (initialItems && initialItems.length) {
    container.innerHTML = initialItems.map((it) => itemRowHtml(it)).join('');
  }
  container.querySelectorAll('.item-remove').forEach((btn) => btn.addEventListener('click', () => {
    btn.closest('.item-row').remove();
  }));
  const addBtn = document.getElementById(addBtnId);
  if (addBtn && !addBtn.dataset.wired) {
    addBtn.dataset.wired = '1';
    addBtn.addEventListener('click', () => {
      container.insertAdjacentHTML('beforeend', itemRowHtml());
      container.querySelectorAll('.item-remove').forEach((btn) => {
        btn.onclick = () => btn.closest('.item-row').remove();
      });
    });
  }
}

function readItemRows(container) {
  if (!container) return [];
  return $$('.item-row', container).map((row) => {
    const name = $('.item-name', row).value.trim();
    const quantity = Number($('.item-qty', row).value) || 1;
    const unit_price = Number($('.item-price', row).value) || 0;
    return { name, quantity, unit_price, amount: quantity * unit_price };
  }).filter((it) => it.name);
}

// ---------- Expense detail / edit modal ----------
async function openExpenseDetailModal(expense, startInEdit) {
  const editMode = !!startInEdit;

  if (expense.has_receipt_image && !receiptSrc(expense) && !expense._imageTried) {
    openModal('<div class="muted">載入收據照片中…</div>');
    await loadExpenseImage(expense);
  }

  const itemsTotal = expense.items.reduce((s, it) => s + it.amount, 0);

  if (!editMode) {
    const itemRowsHtml = expense.items.length
      ? expense.items.map((it) => `
          <div class="list-item row between">
            <div>${escapeHtml(it.name)} <span class="muted">× ${it.quantity}</span></div>
            <div>${fmtMoney(it.amount)}</div>
          </div>
        `).join('')
      : '<div class="muted">沒有品項明細</div>';

    const viewed = amountsInBoth(expense.currency, expense.amount);
    openModal(`
      <h3>${escapeHtml(expenseLabel(expense))}</h3>
      <div class="muted">${escapeHtml(expense.date || '')}${expense.time ? ' ' + escapeHtml(expense.time) : ''}</div>
      ${expense.location ? `<div class="muted">📍 ${escapeHtml(expense.location)}</div>` : ''}
      <div style="margin-top:10px;">${moneyPairHtml(viewed.usd, viewed.twd, 'remain')}</div>
      ${expense.items.length ? `<div style="margin-top:10px;">${itemRowsHtml}${itemsTotal !== expense.amount ? `<div class="muted" style="margin-top:4px;">${moneyPairHtml(amountsInBoth(expense.currency, itemsTotal).usd, amountsInBoth(expense.currency, itemsTotal).twd)}</div>` : ''}</div>` : ''}
      ${expense.note && expense.note !== expenseLabel(expense) ? `<div class="muted" style="margin-top:10px;">${escapeHtml(expense.note)}</div>` : ''}
      ${receiptSrc(expense) ? `<img src="${escapeHtml(receiptSrc(expense))}" id="receipt-thumb" class="receipt-full" alt="收據">` : ''}
      ${expense._imagePending ? '<div class="muted" style="margin-top:10px;">照片處理中，稍後重新整理</div>' : ''}
      <div class="row" style="margin-top:16px;">
        <button class="grow" id="edit-expense-btn">編輯</button>
        <button class="danger" id="delete-expense-btn">刪除</button>
        <button class="secondary" id="close-expense-modal">關閉</button>
      </div>
    `);
    $('#close-expense-modal').addEventListener('click', closeModal);
    $('#edit-expense-btn').addEventListener('click', () => openExpenseDetailModal(expense, true));
    $('#delete-expense-btn').addEventListener('click', async () => {
      if (!confirm('確定刪除此筆支出？')) return;
      await callServer('expense.delete', { id: expense.id });
      closeModal();
      await refreshAndRender();
    });
    const thumb = $('#receipt-thumb');
    if (thumb) thumb.addEventListener('click', () => openLightbox(receiptSrc(expense)));
    return;
  }

  openModal(`
    <h3>編輯支出</h3>
    <form id="expense-edit-form">
      ${tagChipsHtml(EXPENSE_TAGS.includes(expense.note) ? expense.note : (EXPENSE_TAGS.includes(expense.tag) ? expense.tag : ''))}
      <label>金額</label>
      <input name="total" type="number" inputmode="decimal" step="0.01" value="${expense.amount}">
      <div class="row">
        <button type="button" class="chip edit-cur ${(expense.currency || 'USD') === 'USD' ? 'selected' : ''}" data-cur="USD">USD</button>
        <button type="button" class="chip edit-cur ${expense.currency === 'TWD' ? 'selected' : ''}" data-cur="TWD">TWD</button>
      </div>
      <label>日期</label>
      <input name="date" type="date" value="${escapeHtml(expense.date)}">
      <label>時間</label>
      <input name="time" type="time" value="${expense.time ? escapeHtml(expense.time) : ''}">
      <label>商家 / 店名</label>
      <input name="merchant" value="${escapeHtml(expense.merchant || '')}">
      <label>地點</label>
      <input name="location" value="${escapeHtml(expense.location || '')}">
      <input type="hidden" name="note" id="edit-expense-note" value="${escapeHtml(expense.note || '')}">
      <label>品項明細</label>
      <div id="edit-items"></div>
      <button type="button" class="secondary" id="edit-add-item" style="margin-top:8px;">＋ 新增品項</button>
      <label>收據照片</label>
      ${receiptSrc(expense) ? `<img src="${escapeHtml(receiptSrc(expense))}" class="receipt-full" alt="收據" id="edit-receipt-preview">` : ''}
      ${expense._imagePending ? '<div class="muted" style="margin-bottom:8px;">照片處理中，稍後重新整理</div>' : ''}
      <input type="file" accept="image/jpeg,image/png,image/heic,image/heif,image/webp" capture="environment" id="edit-photo">
      <div class="row" style="margin-top:16px;">
        <button type="submit" class="grow">儲存</button>
        <button type="button" class="secondary" id="cancel-expense-edit">取消</button>
      </div>
    </form>
  `);

  let editCurrency = expense.currency || 'USD';
  let editTag = EXPENSE_TAGS.includes(expense.note) ? expense.note : (EXPENSE_TAGS.includes(expense.tag) ? expense.tag : (expense.note || ''));
  wireTagChips(document.getElementById('expense-edit-form'), () => editTag, (tag) => {
    editTag = tag;
    const noteInput = document.getElementById('edit-expense-note');
    if (noteInput) noteInput.value = tag;
  });
  wireItemRows($('#edit-items'), 'edit-add-item', expense.items);
  $$('.edit-cur').forEach((btn) => btn.addEventListener('click', () => {
    editCurrency = btn.dataset.cur;
    $$('.edit-cur').forEach((b) => b.classList.toggle('selected', b === btn));
  }));
  $('#cancel-expense-edit').addEventListener('click', () => openExpenseDetailModal(expense));
  $('#expense-edit-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const items = readItemRows($('#edit-items'));
    const payload = {
      id: expense.id,
      currency: editCurrency,
      date: fd.get('date'),
      time: fd.get('time') || null,
      merchant: fd.get('merchant'),
      location: fd.get('location'),
      note: fd.get('note'),
      items,
    };
    const totalVal = fd.get('total');
    if (totalVal) payload.total = Number(totalVal);
    await callServer('expense.update', payload);
    const photoInput = $('#edit-photo');
    if (photoInput && photoInput.files[0]) {
      const { base64, mime } = await compressImage(photoInput.files[0]);
      await callServer('expense.attachImage', { id: expense.id, base64, mime });
    }
    closeModal();
    await refreshAndRender();
  });
}

// ---------- Tabs ----------
function render() {
  $('#view-gifts').classList.toggle('hidden', ui.tab !== 'gifts');
  $('#view-budget').classList.toggle('hidden', ui.tab !== 'budget');
  $('#tab-gifts').classList.toggle('active', ui.tab === 'gifts');
  $('#tab-budget').classList.toggle('active', ui.tab === 'budget');
  if (ui.tab === 'gifts') renderGiftsView();
  else renderBudgetView();
  if (ui.tab === 'gifts' && ui.openGiftId) openGiftDetail(ui.openGiftId);
}

$('#tab-gifts').addEventListener('click', () => { ui.tab = 'gifts'; render(); });
$('#tab-budget').addEventListener('click', () => { ui.tab = 'budget'; render(); });

(function init() {
  ui.openDays = loadOpenDays();
  loadDesiredTicks();
  wireGiftsViewDelegation();
  const lightbox = document.getElementById('lightbox');
  if (lightbox && lightbox.dataset.wired !== '1') {
    lightbox.dataset.wired = '1';
    lightbox.addEventListener('click', (e) => {
      if (e.target.id === 'lightbox' || e.target.id === 'lightbox-close') closeLightbox();
    });
  }
  const capture = document.getElementById('receipt-capture');
  if (capture && capture.dataset.wired !== '1') {
    capture.dataset.wired = '1';
    capture.addEventListener('change', async () => {
      if (!capture.files || !capture.files[0]) return;
      try {
        showToast('正在上傳收據…');
        const { base64, mime } = await compressImage(capture.files[0]);
        const form = document.getElementById('expense-form');
        const fd = form ? new FormData(form) : new FormData();
        const payload = {
          currency: ui.expenseCurrency,
          receipt_image_base64: base64,
          receipt_image_mime: mime,
        };
        if (ui.expenseTag) payload.note = ui.expenseTag;
        const amount = Number(fd.get('amount'));
        if (amount > 0) payload.amount = amount;
        const created = await callServer('expense.create', payload);
        ui.expenseTag = '';
        await refreshAndRender();
        const row = state.expenses.find((x) => x.id === created.id);
        if (row) {
          row._imageDataUrl = 'data:' + mime + ';base64,' + base64;
          const needsAmount = !created.amount;
          openExpenseDetailModal(row, needsAmount);
        }
      } catch (err) {
        showToast(err && err.message ? err.message : '上傳失敗，請再試一次');
      } finally {
        capture.value = '';
      }
    });
  }
  loadDesiredQty();
  loadOps();
  refreshAndRender()
    .then(() => { scheduleTickFlush(0); if (desiredQty.size) scheduleQtyFlush(0); if (pendingOps.length) scheduleOpsFlush(0); })
    .catch((err) => console.error(err));
})();
