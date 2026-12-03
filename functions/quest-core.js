'use strict';
// 尋寶立牌打卡 questCheckin 的純邏輯（不碰 Firebase、不連網；讀寫在 quest.js）。
// 規格：ramen-finder-notes/scan-module.md「尋寶立牌」、challenge-schema.md §六。
// 測試：ramen-finder-notes/tests/quest-function.test.js（node --test，不用裝套件）。

const TW_OFFSET_MS = 8 * 3600000;   // 台灣 UTC+8，沒有日光節約
const MIN_MS = 60000;

const DEF_RADIUS = 300;             // 離店幾公尺內才算；每檔活動可以另外設（challenges/{cid}.questRules.radius）
const MAX_RADIUS = 1000;            // 設再大也只認到這裡：後台設錯時不會變成沒在擋（2026-12-03 排隊回報的半徑曾經是 499880）
const DEF_GAP_MIN = 20;             // 兩站至少隔幾分鐘（questRules.gapMin）；0＝不限
const MAX_GAP_MIN = 1440;
const ACC_SLACK = 500;              // 定位誤差大的時候，距離最多放寬這麼多（後台會標可疑）
const ACC_MAX = 1000;               // 誤差比這個大＝多半沒開「精確位置」，請對方打開再掃
const FAIL_MAX = 30;                // 同一人一天失敗這麼多次，擋到隔天

// 活動、任務 ID 會放進網址（quest=活動.任務.密碼），所以只收這些字元；後台存檔時同一條規則
const ID_RE = /^[A-Za-z0-9_-]{1,60}$/;
const SECRET_RE = /^[A-Za-z0-9]{4,40}$/;

const twDay = date => new Date(date.getTime() + TW_OFFSET_MS).toISOString().slice(0, 10);

// 前台送來的資料 → { cid, taskId, secret, pos }；格式不對回 null，沒有定位 pos＝null
function readInput(d) {
  const s = v => (typeof v === 'string' ? v.trim() : '');
  const n = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  if (!d || typeof d !== 'object') return null;
  const cid = s(d.cid), taskId = s(d.taskId), secret = s(d.secret);
  if (!ID_RE.test(cid) || !ID_RE.test(taskId) || !SECRET_RE.test(secret)) return null;
  const lat = n(d.lat), lng = n(d.lng), acc = n(d.acc);
  const good = lat !== null && lng !== null && acc !== null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && acc >= 0;
  return { cid, taskId, secret, pos: good ? { lat, lng, acc } : null };
}

// 尋寶任務照 order 排成一圈（同 js/challenges.js、後台 chQuestTasks 的排法）
function ringOf(ch) {
  const out = [];
  ((ch && ch.groups) || []).forEach(g => ((g && g.tasks) || []).forEach(t => {
    if (t && t.condition && t.condition.field === 'quest') out.push(t);
  }));
  return out.sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
}

// 下一個該掃的站：已完成、但它後面那站還沒完成的，取後面那站。第一站（還沒有任何完成）不限
function nextTask(ring, doneIds) {
  for (let i = 0; i < ring.length; i++) {
    const next = ring[(i + 1) % ring.length];
    if (doneIds.has(ring[i].id) && !doneIds.has(next.id)) return next;
  }
  return null;
}

function haversine(lat1, lng1, lat2, lng2) {
  const r = d => d * Math.PI / 180;
  const a = Math.sin(r(lat2 - lat1) / 2) ** 2
    + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lng2 - lng1) / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// 每檔活動的距離、間隔；沒設或設壞了用預設，超過上限壓回上限
function rulesOf(ch) {
  const q = (ch && ch.questRules) || {};
  const pick = (v, def, min, max) => {
    const x = v === '' || v == null ? NaN : Number(v);
    return Number.isFinite(x) ? Math.min(max, Math.max(min, Math.round(x))) : def;
  };
  return { radius: pick(q.radius, DEF_RADIUS, 50, MAX_RADIUS), gapMin: pick(q.gapMin, DEF_GAP_MIN, 0, MAX_GAP_MIN) };
}

// before＝還沒開始（草稿、或期間還沒到）、open＝進行中、after＝結束了。一律台灣日期
function phaseOf(ch, now) {
  const day = twDay(now);
  const ymd = v => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : '');
  const start = ymd(ch.period && ch.period.start), end = ymd(ch.period && ch.period.end);
  if (ch.status === 'ended' || (end && day > end)) return 'after';
  if (ch.status !== 'active' || (start && day < start)) return 'before';
  return 'open';
}

// challengeSecrets/{cid}.stations[任務ID] → { secret, shopId, lat, lng }
function stationOf(sec, taskId) {
  const all = (sec && sec.stations) || {};
  return Object.prototype.hasOwnProperty.call(all, taskId) ? all[taskId] : null;
}
const hasPos = st => !!st && typeof st.lat === 'number' && typeof st.lng === 'number'
  && Number.isFinite(st.lat) && Number.isFinite(st.lng);

// 人在不在店裡。誤差在 1 公里內：距離扣掉誤差（最多扣 500）要在半徑內。
// 誤差更大：扣掉誤差還是太遠＝真的很遠；不然就是定位太粗，分不出來
function judgePlace(pos, st, radius) {
  const dist = Math.round(haversine(pos.lat, pos.lng, st.lat, st.lng));
  const acc = Math.round(pos.acc);
  if (acc > ACC_MAX) return { ok: false, why: dist - acc > radius ? 'far' : 'inaccurate', dist, acc };
  if (dist - Math.min(acc, ACC_SLACK) > radius) return { ok: false, why: 'far', dist, acc };
  return { ok: true, why: '', dist, acc };
}

// 這個人最近一次自己掃的打卡（後台補登的不算：補登不代表人剛到那裡）。list＝questCheckins 的資料，ms＝毫秒
function lastCheckin(list) {
  let best = null;
  list.forEach(c => {
    if (c.manual) return;
    const ms = c.createdAt && typeof c.createdAt.toMillis === 'function' ? c.createdAt.toMillis() : NaN;
    if (Number.isFinite(ms) && (!best || ms > best.ms)) best = { ms, cid: c.challengeId, taskId: c.taskId };
  });
  return best;
}

// 離上一站幾分鐘、平均時速（後台標可疑用）；不知道上一站座標 → kmh 是 null
function tripOf(last, prevSt, st, now) {
  if (!last) return { gapMin: null, kmh: null };
  const ms = Math.max(0, now.getTime() - last.ms);
  const kmh = hasPos(prevSt) && ms > 0
    ? Math.round(haversine(prevSt.lat, prevSt.lng, st.lat, st.lng) / 1000 / (ms / 3600000)) : null;
  return { gapMin: Math.round(ms / MIN_MS), kmh };
}
// 還要等幾分鐘才能掃下一站（0＝可以了）
const waitMinutes = (last, gapMin, now) =>
  (last && gapMin > 0 ? Math.max(0, Math.ceil(gapMin - (now.getTime() - last.ms) / MIN_MS)) : 0);

const hintOf = t => ({ text: String((t && t.hint && t.hint.text) || ''), image: String((t && t.hint && t.hint.image) || '') });

// 掃錯站要給前台看的東西：提示寫在「上一個完成的站」上。隱藏彩蛋不給任務標題（標題可能寫店名）
function wrongView(ch, ring, expected) {
  const i = ring.findIndex(t => t.id === expected.id);
  const frontier = ring[(i - 1 + ring.length) % ring.length];
  const egg = ch.reveal === 'discover';
  return { egg, order: Number(expected.order) || 0, title: egg ? '' : String(expected.title || ''), hint: hintOf(frontier) };
}

module.exports = {
  DEF_RADIUS, MAX_RADIUS, DEF_GAP_MIN, MAX_GAP_MIN, ACC_SLACK, ACC_MAX, FAIL_MAX, ID_RE,
  twDay, readInput, ringOf, nextTask, haversine, rulesOf, phaseOf, stationOf, hasPos, judgePlace,
  lastCheckin, tripOf, waitMinutes, hintOf, wrongView,
};
