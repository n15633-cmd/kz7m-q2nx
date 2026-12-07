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

const QUEUEABLE_ACTIONS = new Set(['allocation.give', 'allocation.undo', 'expense.create']);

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
  packingView: 'summary',
  packingOpenSuitcases: {},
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
  rebuildPackingCountMapFromState();
  syncAckedFromServerPacking();
  applyDesiredPackingToState();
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

function sameTickIds(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((id) => b.indexOf(id) !== -1);
}

function applyTickButtons(ids, given) {
  document.querySelectorAll('[data-tick]').forEach((btn) => {
    const bIds = String(btn.dataset.tick || '').split(',').filter(Boolean);
    if (!sameTickIds(bIds, ids)) return;
    btn.dataset.given = given ? '1' : '0';
    btn.classList.toggle('on', given);
    btn.textContent = given ? '✓' : '';
    const line = btn.closest('.gift-line');
    if (line) line.classList.toggle('is-given', given);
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
  const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  const next = btn.dataset.given !== '1';
  ids.forEach((id) => {
    desiredGiven.set(id, next);
    setAllocGiven(id, next);
  });
  persistDesiredTicks();
  applyTickButtons(ids, next);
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
      const batch = [];
      desiredGiven.forEach((given, id) => {
        const acked = ackedGiven.has(id) ? ackedGiven.get(id) : null;
        if (acked !== given) batch.push({ id, given });
      });
      if (!batch.length) break;
      for (let i = 0; i < batch.length; i++) {
        const item = batch[i];
        if (desiredGiven.get(item.id) !== item.given) continue;
        const action = item.given ? 'allocation.give' : 'allocation.undo';
        await rawCallRetry(action, { id: item.id }, 3);
        ackedGiven.set(item.id, item.given);
        if (desiredGiven.get(item.id) === item.given) desiredGiven.delete(item.id);
      }
      persistDesiredTicks();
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
      given: given,
      label: packLabel(hat.quantity, cake.quantity),
      note: notes.join('、'),
    });
  }
  allocs.forEach((a) => {
    if (hat && cake && (a === hat || a === cake)) return;
    lines.push({
      ids: [a.id],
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

function renderAttendeeCard(name, r) {
  const lines = r ? giftLinesForRecipient(r) : [];
  const gifts = lines.map((line) => `
    <div class="gift-line ${line.given ? 'is-given' : ''}">
      <button class="tick ${line.given ? 'on' : ''}" data-tick="${line.ids.join(',')}" data-given="${line.given ? '1' : '0'}">${line.given ? '✓' : ''}</button>
      <div class="grow">
        <span class="gname">${escapeHtml(line.label)}</span>
        ${line.note ? `<span class="muted small"> ・${escapeHtml(line.note)}</span>` : ''}
      </div>
    </div>`).join('') || '<div class="muted small">沒有分配禮品</div>';
  return `
    <div class="person">
      <div class="row between">
        <div class="pname">${escapeHtml(name)}${r ? '' : ' <span class="muted small">（不在禮品名冊）</span>'}</div>
        ${r ? `<button class="ghost small-btn" data-edit-recipient="${escapeHtml(name)}">編輯</button>` : ''}
      </div>
      ${r && r.note ? `<div class="muted small">${escapeHtml(r.note)}</div>` : ''}
      ${gifts}
    </div>`;
}

function renderUnitGroups(names) {
  const groups = new Map();
  names.forEach((n) => {
    const r = recipientByName(n);
    const u = unitOf(r);
    if (!groups.has(u)) groups.set(u, []);
    groups.get(u).push(n);
  });
  const keys = Array.from(groups.keys()).sort((a, b) => unitSortKey(a) - unitSortKey(b) || (a < b ? -1 : 1));
  return keys.map((u) => {
    const cards = groups.get(u).map((n) => renderAttendeeCard(n, recipientByName(n))).join('');
    if (isNamedUnit(u)) {
      return `<div class="unit-head">${escapeHtml(u)}</div>${cards}`;
    }
    return cards;
  }).join('');
}

function renderMeeting(m) {
  const names = m.attendees || [];
  return `
    <div class="meeting">
      <div class="row between">
        <div class="grow">
          <div class="mtitle">${m.time ? `<span class="mtime">${escapeHtml(m.time)}</span> ` : ''}${escapeHtml(m.title)}</div>
          ${m.place ? `<div class="muted small">📍 ${escapeHtml(m.place)}</div>` : ''}
          ${m.note ? `<div class="muted small">${escapeHtml(m.note)}</div>` : ''}
        </div>
        <button class="ghost small-btn" data-edit-meeting="${m.id}">✎</button>
      </div>
      ${names.length ? renderUnitGroups(names) : ''}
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
    const inner = dayMeetings.map((m) => renderMeeting(m)).join('');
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
    const tick = e.target.closest('[data-tick]');
    if (tick && view.contains(tick)) {
      e.preventDefault();
      e.stopPropagation();
      onTickTap(tick);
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
      if (m) openMeetingModal(m);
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
    await callServer('recipient.set', { name, unit, note: fd.get('note') || '' });
    closeModal();
    await refreshAndRender();
  });
}

function openMeetingModal(m) {
  const isEdit = !!m;
  const chosen = new Set(isEdit ? m.attendees || [] : []);
  const all = (state.recipients || []).map((r) => r.name);
  openModal(`
    <h3>${isEdit ? '編輯行程' : '新增行程'}</h3>
    <form id="meeting-form">
      <label>日期</label>
      <input name="date" type="date" value="${isEdit ? escapeHtml(m.date) : ''}">
      <label>時間（選填）</label>
      <input name="time" type="time" value="${isEdit ? escapeHtml(m.time) : ''}">
      <label>標題</label>
      <input name="title" required value="${isEdit ? escapeHtml(m.title) : ''}">
      <label>地點（選填）</label>
      <input name="place" value="${isEdit ? escapeHtml(m.place) : ''}">
      <label>備註（選填）</label>
      <textarea name="note">${isEdit ? escapeHtml(m.note) : ''}</textarea>
      <label>出席／受贈對象</label>
      <input id="attendee-filter" placeholder="搜尋姓名">
      <div id="attendee-list" class="attendee-list">
        ${all.map((n) => `<label class="check"><input type="checkbox" value="${escapeHtml(n)}" ${chosen.has(n) ? 'checked' : ''}> ${escapeHtml(n)}</label>`).join('')}
      </div>
      <div class="row" style="margin-top:16px;">
        <button type="submit" class="grow">儲存</button>
        ${isEdit ? '<button type="button" class="danger" id="delete-meeting">刪除</button>' : ''}
        <button type="button" class="secondary" id="cancel-meeting">取消</button>
      </div>
    </form>
  `);
  $('#cancel-meeting').addEventListener('click', closeModal);
  $('#attendee-filter').addEventListener('input', (e) => {
    const f = e.target.value.trim().toLowerCase();
    $$('#attendee-list label').forEach((lab) => {
      lab.classList.toggle('hidden', !!f && lab.textContent.toLowerCase().indexOf(f) === -1);
    });
  });
  const del = $('#delete-meeting');
  if (del) del.addEventListener('click', async () => {
    if (!confirm('確定刪除這個行程？')) return;
    await callServer('meeting.delete', { id: m.id });
    closeModal();
    await refreshAndRender();
  });
  $('#meeting-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const attendees = $$('#attendee-list input:checked').map((el) => el.value);
    const payload = {
      date: fd.get('date') || '',
      time: fd.get('time') || '',
      title: fd.get('title'),
      place: fd.get('place') || '',
      note: fd.get('note') || '',
      attendees,
    };
    if (isEdit) payload.id = m.id;
    await callServer('meeting.set', payload);
    closeModal();
    await refreshAndRender();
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

// ---------- Packing tab (裝箱) ----------
// Mirrors the allocation-tick optimistic queue (desiredGiven/ackedGiven/
// scheduleTickFlush/flushTicks) key-for-key, but keyed by "giftId::suitcase"
// and storing an absolute desired count instead of a boolean.
const PACKING_QUEUE_KEY = 'packing-desired:v1';
const PACKING_OPEN_KEY = 'packingOpenSuitcases';
const PACKING_VIEW_KEY = 'packingView';
const desiredPacking = new Map();
const ackedPacking = new Map();
const packingCountMap = new Map();
let packingFlushTimer = null;
let packingFlushing = false;

function packKey(giftId, suitcase) {
  return giftId + '::' + suitcase;
}

function rebuildPackingCountMapFromState() {
  packingCountMap.clear();
  (state.packing.counts || []).forEach((c) => packingCountMap.set(packKey(c.gift_id, c.suitcase), c.count));
}

function persistDesiredPacking() {
  const obj = {};
  desiredPacking.forEach((count, key) => { obj[key] = count; });
  safeStorage.set(PACKING_QUEUE_KEY, JSON.stringify(obj));
}

function loadDesiredPacking() {
  desiredPacking.clear();
  try {
    const raw = safeStorage.get(PACKING_QUEUE_KEY);
    if (!raw) return;
    const obj = JSON.parse(raw);
    Object.keys(obj).forEach((key) => desiredPacking.set(key, Number(obj[key]) || 0));
  } catch (e) { /* ignore broken queue */ }
}

// A zero-count cell has no row in state.packing.counts, so walk every
// (gift, suitcase) pair explicitly rather than only the ones with a row —
// otherwise a desired-0 edit could never be acked by the server's silence.
function syncAckedFromServerPacking() {
  (state.gifts || []).forEach((g) => {
    (state.packing.suitcases || []).forEach((sc) => {
      const key = packKey(g.id, sc);
      const serverCount = packingCountMap.get(key) || 0;
      if (desiredPacking.has(key)) {
        if (desiredPacking.get(key) === serverCount) {
          desiredPacking.delete(key);
          ackedPacking.set(key, serverCount);
        }
      } else {
        ackedPacking.set(key, serverCount);
      }
    });
  });
  persistDesiredPacking();
}

function applyDesiredPackingToState() {
  desiredPacking.forEach((count, key) => { packingCountMap.set(key, count); });
}

function loadPackingOpenSuitcases() {
  try { return JSON.parse(safeStorage.get(PACKING_OPEN_KEY) || '{}') || {}; } catch (e) { return {}; }
}
function savePackingOpenSuitcases() {
  safeStorage.set(PACKING_OPEN_KEY, JSON.stringify(ui.packingOpenSuitcases));
}

function packedTotalForGift(giftId) {
  return (state.packing.suitcases || []).reduce((s, sc) => s + (packingCountMap.get(packKey(giftId, sc)) || 0), 0);
}

function packedTotalForSuitcase(suitcase) {
  return (state.gifts || []).reduce((s, g) => s + (packingCountMap.get(packKey(g.id, suitcase)) || 0), 0);
}

function patchPackingFooter() {
  const table = document.querySelector('#view-packing .pack-table');
  if (!table) return;
  const suitcases = state.packing.suitcases || [];
  const totals = { total: 0, remaining: 0, cells: suitcases.map(() => 0) };
  state.gifts.forEach((g) => {
    const packed = packedTotalForGift(g.id);
    totals.total += g.quantity;
    totals.remaining += Math.max(0, g.quantity - packed);
    suitcases.forEach((sc, i) => { totals.cells[i] += packingCountMap.get(packKey(g.id, sc)) || 0; });
  });
  const foot = table.querySelector('tfoot tr');
  if (!foot) return;
  const cells = foot.children;
  if (cells[1]) cells[1].textContent = totals.total;
  totals.cells.forEach((c, i) => { if (cells[2 + i]) cells[2 + i].textContent = c; });
  const lastCell = cells[cells.length - 1];
  if (lastCell) lastCell.textContent = totals.remaining;
}

function patchPackingSummaryRow(giftId) {
  const suitcases = state.packing.suitcases || [];
  const row = document.querySelector('[data-pack-row="' + giftId + '"]');
  const g = state.gifts.find((x) => x.id === giftId);
  if (!row || !g) return;
  const cells = row.querySelectorAll('.pack-cell');
  suitcases.forEach((sc, i) => {
    const c = packingCountMap.get(packKey(giftId, sc)) || 0;
    if (cells[i]) cells[i].innerHTML = c > 0 ? String(c) : '<span class="pack-zero">·</span>';
  });
  const packed = packedTotalForGift(giftId);
  const remaining = g.quantity - packed;
  row.classList.toggle('pack-row-over', remaining < 0);
  row.classList.toggle('pack-row-done', remaining === 0 && g.quantity > 0);
  const remainingEl = row.querySelector('[data-pack-remaining="' + giftId + '"]');
  if (remainingEl) {
    remainingEl.innerHTML = remaining < 0
      ? '<span class="pack-over">+' + (-remaining) + '</span><span class="pack-over-dot"></span>'
      : '<span class="' + (remaining === 0 && g.quantity > 0 ? 'pack-remaining-ok' : '') + '">' + remaining + '</span>';
  }
  patchPackingFooter();
}

function patchPackingDom(giftId, suitcase, count) {
  const stepperEl = document.querySelector('[data-pack-stepper="' + packKey(giftId, suitcase) + '"]');
  if (stepperEl) {
    stepperEl.textContent = count;
    const row = stepperEl.closest('.pack-stepper-row');
    if (row) {
      row.classList.toggle('has-count', count > 0);
      const decBtn = row.querySelector('[data-pack-dec]');
      if (decBtn) decBtn.disabled = count <= 0;
      const tag = row.querySelector('.pack-remaining-tag');
      if (tag) {
        const g = state.gifts.find((x) => x.id === giftId);
        if (g) tag.textContent = '未裝箱 ' + (g.quantity - packedTotalForGift(giftId));
      }
    }
  }
  const sectionTotalEl = document.querySelector('[data-pack-section-total="' + suitcase + '"]');
  if (sectionTotalEl) sectionTotalEl.textContent = packedTotalForSuitcase(suitcase) + ' 件';
  patchPackingSummaryRow(giftId);
}

function onPackingStep(giftId, suitcase, delta) {
  const key = packKey(giftId, suitcase);
  const current = packingCountMap.get(key) || 0;
  const next = Math.max(0, current + delta);
  if (next === current) return;
  packingCountMap.set(key, next);
  desiredPacking.set(key, next);
  persistDesiredPacking();
  patchPackingDom(giftId, suitcase, next);
  schedulePackingFlush();
}

function schedulePackingFlush(delay) {
  const ms = delay == null ? 80 : delay;
  clearTimeout(packingFlushTimer);
  packingFlushTimer = setTimeout(() => { flushPacking().catch((err) => console.error(err)); }, ms);
}

function splitPackKey(key) {
  const sep = key.indexOf('::');
  return { giftId: key.slice(0, sep), suitcase: key.slice(sep + 2) };
}

async function flushPacking() {
  if (packingFlushing) return;
  packingFlushing = true;
  try {
    while (true) {
      const batch = [];
      desiredPacking.forEach((count, key) => {
        const acked = ackedPacking.has(key) ? ackedPacking.get(key) : null;
        if (acked !== count) batch.push({ key, count });
      });
      if (!batch.length) break;
      for (let i = 0; i < batch.length; i++) {
        const item = batch[i];
        if (desiredPacking.get(item.key) !== item.count) continue;
        const { giftId, suitcase } = splitPackKey(item.key);
        await rawCallRetry('packing.set', { gift_id: giftId, suitcase, count: item.count }, 3);
        ackedPacking.set(item.key, item.count);
        if (desiredPacking.get(item.key) === item.count) desiredPacking.delete(item.key);
      }
      persistDesiredPacking();
    }
  } catch (err) {
    const revertKeys = [];
    desiredPacking.forEach((count, key) => {
      const acked = ackedPacking.has(key) ? ackedPacking.get(key) : 0;
      if (acked !== count) {
        packingCountMap.set(key, acked);
        revertKeys.push(key);
        desiredPacking.delete(key);
        ackedPacking.set(key, acked);
      }
    });
    persistDesiredPacking();
    if (revertKeys.length) {
      revertKeys.forEach((key) => {
        const { giftId, suitcase } = splitPackKey(key);
        patchPackingDom(giftId, suitcase, packingCountMap.get(key) || 0);
      });
      showToast('儲存失敗，已還原');
    }
  } finally {
    packingFlushing = false;
    let leftover = false;
    desiredPacking.forEach((count, key) => {
      if ((ackedPacking.has(key) ? ackedPacking.get(key) : null) !== count) leftover = true;
    });
    if (leftover) schedulePackingFlush(200);
  }
}

function renderPackingSummaryTable() {
  const suitcases = state.packing.suitcases || [];
  const rows = state.gifts.map((g) => {
    const packed = packedTotalForGift(g.id);
    const remaining = g.quantity - packed;
    const cells = suitcases.map((sc) => packingCountMap.get(packKey(g.id, sc)) || 0);
    return { id: g.id, name: g.name, total: g.quantity, remaining, cells };
  });
  const totals = { total: 0, remaining: 0, cells: suitcases.map(() => 0) };
  rows.forEach((r) => {
    totals.total += r.total;
    totals.remaining += Math.max(0, r.remaining);
    r.cells.forEach((c, i) => { totals.cells[i] += c; });
  });
  const body = rows.map((r) => {
    const rowCls = r.remaining < 0 ? 'pack-row-over' : (r.remaining === 0 && r.total > 0 ? 'pack-row-done' : '');
    const remainingHtml = r.remaining < 0
      ? `<span class="pack-over">+${-r.remaining}</span><span class="pack-over-dot"></span>`
      : `<span class="${r.remaining === 0 && r.total > 0 ? 'pack-remaining-ok' : ''}">${r.remaining}</span>`;
    const cellsHtml = r.cells.map((c) => `<td class="pack-cell">${c > 0 ? c : '<span class="pack-zero">·</span>'}</td>`).join('');
    return `
      <tr data-pack-row="${r.id}" class="${rowCls}">
        <td class="pack-name">${escapeHtml(r.name)}</td>
        <td>${r.total}</td>
        ${cellsHtml}
        <td data-pack-remaining="${r.id}">${remainingHtml}</td>
      </tr>`;
  }).join('');
  const footCells = totals.cells.map((c) => `<td>${c}</td>`).join('');
  const noteLines = [];
  suitcases.forEach((sc) => {
    const note = state.packing.notes[sc];
    if (note) noteLines.push(`<div class="muted small">${escapeHtml(sc)}：${escapeHtml(note)}</div>`);
  });
  return `
    <div class="card pack-card">
      <div class="pack-table-wrap">
        <table class="pack-table">
          <thead><tr>
            <th class="pack-name">品項</th><th>總數</th>
            ${suitcases.map((sc) => `<th>${escapeHtml(sc)}</th>`).join('')}
            <th>未裝箱</th>
          </tr></thead>
          <tbody>${body || `<tr><td class="pack-name" colspan="${suitcases.length + 3}">目前沒有禮品</td></tr>`}</tbody>
          <tfoot><tr>
            <td class="pack-name">合計</td><td>${totals.total}</td>
            ${footCells}
            <td>${totals.remaining}</td>
          </tr></tfoot>
        </table>
      </div>
      ${noteLines.length ? `<div class="pack-notes">${noteLines.join('')}</div>` : ''}
    </div>`;
}

function renderPackingBySuitcase() {
  const suitcases = state.packing.suitcases || [];
  return suitcases.map((sc) => {
    const total = packedTotalForSuitcase(sc);
    const note = state.packing.notes[sc];
    const open = !!ui.packingOpenSuitcases[sc];
    const rows = state.gifts.map((g) => {
      const count = packingCountMap.get(packKey(g.id, sc)) || 0;
      const remaining = g.quantity - packedTotalForGift(g.id);
      return `
        <div class="pack-stepper-row ${count > 0 ? 'has-count' : ''}" data-pack-gift-row="${g.id}">
          <div class="grow">${escapeHtml(g.name)}<div class="pack-remaining-tag">未裝箱 ${remaining}</div></div>
          <button type="button" class="pack-stepper" data-pack-dec data-gift-id="${g.id}" data-suitcase="${escapeHtml(sc)}" ${count <= 0 ? 'disabled' : ''}>−</button>
          <span class="pack-count" data-pack-stepper="${packKey(g.id, sc)}">${count}</span>
          <button type="button" class="pack-stepper" data-pack-inc data-gift-id="${g.id}" data-suitcase="${escapeHtml(sc)}">＋</button>
        </div>`;
    }).join('');
    return `
      <div class="card pack-section" data-pack-section="${escapeHtml(sc)}">
        <div class="row between pack-section-head" data-pack-toggle="${escapeHtml(sc)}">
          <div>
            <strong>${escapeHtml(sc)}</strong>
            <div class="muted small" data-pack-section-total="${escapeHtml(sc)}">${total} 件</div>
            ${note ? `<div class="pack-section-note">${escapeHtml(note)}</div>` : ''}
          </div>
          <span class="muted">${open ? '▲' : '▾'}</span>
        </div>
        <div class="${open ? '' : 'hidden'}" style="margin-top:8px;">${rows}</div>
      </div>`;
  }).join('');
}

function wirePackingViewDelegation() {
  const view = $('#view-packing');
  if (!view || view.dataset.wired === '1') return;
  view.dataset.wired = '1';
  view.addEventListener('click', (e) => {
    const seg = e.target.closest('[data-packing-view]');
    if (seg && view.contains(seg)) {
      ui.packingView = seg.dataset.packingView;
      safeStorage.set(PACKING_VIEW_KEY, ui.packingView);
      renderPackingView();
      return;
    }
    const toggle = e.target.closest('[data-pack-toggle]');
    if (toggle && view.contains(toggle)) {
      const sc = toggle.dataset.packToggle;
      const section = toggle.closest('.pack-section');
      if (!section) return;
      const body = section.lastElementChild;
      const nowOpen = body.classList.contains('hidden');
      body.classList.toggle('hidden', !nowOpen);
      toggle.lastElementChild.textContent = nowOpen ? '▲' : '▾';
      ui.packingOpenSuitcases[sc] = nowOpen;
      savePackingOpenSuitcases();
      return;
    }
    const inc = e.target.closest('[data-pack-inc]');
    if (inc && view.contains(inc)) {
      onPackingStep(inc.dataset.giftId, inc.dataset.suitcase, 1);
      return;
    }
    const dec = e.target.closest('[data-pack-dec]');
    if (dec && view.contains(dec)) {
      if (dec.disabled) return;
      onPackingStep(dec.dataset.giftId, dec.dataset.suitcase, -1);
    }
  });
}

function renderPackingView() {
  const view = $('#view-packing');
  view.innerHTML = `
    <h2>🧳 裝箱</h2>
    <div class="segmented" role="group" aria-label="裝箱檢視">
      <button type="button" data-packing-view="summary" class="${ui.packingView === 'summary' ? 'active' : ''}">總表</button>
      <button type="button" data-packing-view="bySuitcase" class="${ui.packingView === 'bySuitcase' ? 'active' : ''}">依行李箱</button>
    </div>
    ${ui.packingView === 'bySuitcase' ? renderPackingBySuitcase() : renderPackingSummaryTable()}
  `;
  wirePackingViewDelegation();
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
  $('#view-packing').classList.toggle('hidden', ui.tab !== 'packing');
  $('#tab-gifts').classList.toggle('active', ui.tab === 'gifts');
  $('#tab-budget').classList.toggle('active', ui.tab === 'budget');
  $('#tab-packing').classList.toggle('active', ui.tab === 'packing');
  if (ui.tab === 'gifts') renderGiftsView();
  else if (ui.tab === 'packing') renderPackingView();
  else renderBudgetView();
  if (ui.tab === 'gifts' && ui.openGiftId) openGiftDetail(ui.openGiftId);
}

$('#tab-gifts').addEventListener('click', () => { ui.tab = 'gifts'; render(); });
$('#tab-budget').addEventListener('click', () => { ui.tab = 'budget'; render(); });
$('#tab-packing').addEventListener('click', () => { ui.tab = 'packing'; render(); });

(function init() {
  ui.openDays = loadOpenDays();
  ui.packingView = safeStorage.get(PACKING_VIEW_KEY) || 'summary';
  ui.packingOpenSuitcases = loadPackingOpenSuitcases();
  loadDesiredTicks();
  loadDesiredPacking();
  wireGiftsViewDelegation();
  wirePackingViewDelegation();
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
  refreshAndRender()
    .then(() => scheduleTickFlush(0))
    .catch((err) => console.error(err));
})();
