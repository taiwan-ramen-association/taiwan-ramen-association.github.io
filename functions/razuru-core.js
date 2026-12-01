'use strict';
// Razuru 每日猜謎：排程函式 razuruHourly 的純邏輯（不碰 Firebase、不連網；讀寫在 razuru.js）。
// 規格：ramen-finder-notes/daily-puzzle-system.md §四「自動排題」、puzzle-schema.md §一、§五。
// 測試：ramen-finder-notes/tests/razuru-function.test.js（node --test，不用裝套件）。

const DAY_MS = 86400000;
const TW_OFFSET_MS = 8 * 3600000;   // 台灣 UTC+8，沒有日光節約
const LOOK = 7;                      // 前後幾天內算「太近」（同一題、同一家店）
// 每題的照片（2026-12-01 起 3×3 拼圖取代 s1～s3 馬賽克）：s4＝完整照片（沿用舊名）、t0～t8＝正中央正方形切的 9 塊。
// 拼圖順序由 tiles.seed 決定（遊戲 js/puzzle-core.js rzDeal 算），這裡只照抄 seed
const TILE_KEYS = ['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7', 't8'];
const FILES = ['s4', ...TILE_KEYS];
const SEED_MAX = 2147483647;         // firestore.rules validPuzzleTiles 同一個範圍
const MIN_ACTIVE_SHOPS = 300;        // data.json 營業中少於這個數＝資料異常（空檔、截斷），這次不動
const KEY_PREFIX = 'razuru:';        // 混淆金鑰由 'razuru:'＋日期算出（試玩日沒有題號，所以用日期）

// ── 日期：一律台灣日期字串 YYYY-MM-DD ──
const dayMs = ymd => Date.parse(ymd + 'T00:00:00Z');
const twDay = date => new Date(date.getTime() + TW_OFFSET_MS).toISOString().slice(0, 10);
const addDays = (ymd, n) => new Date(dayMs(ymd) + n * DAY_MS).toISOString().slice(0, 10);
const diffDays = (from, to) => Math.round((dayMs(to) - dayMs(from)) / DAY_MS);
const weekday = ymd => new Date(dayMs(ymd)).getUTCDay() || 7;   // 1＝週一 … 7＝週日
const publishAtMs = ymd => dayMs(ymd) - TW_OFFSET_MS;            // 當天台灣 00:00＝前一天 UTC 16:00

function isDay(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = dayMs(v);
  return !isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
}

function* eachDay(from, to) {
  for (let d = from; d <= to; d = addDays(d, 1)) yield d;
}

// 排到哪天：平日排到本週日；週六、週日排到下週日（＝規格的「週六排好下週一～日」）
function horizonEnd(today) {
  const sunday = addDays(today, 7 - weekday(today));
  return weekday(today) >= 6 ? addDays(sunday, 7) : sunday;
}

// 題號：launchDate＝#1，之後每天 +1；launchDate 之前（試玩）沒有題號
const numberOf = (day, launchDate) => (!launchDate || day < launchDate) ? null : diffDays(launchDate, day) + 1;

// 店名字數：完整店名（含分店名）、不算空白（2026-11-30 定）
const nameLength = name => Array.from(String(name || '').replace(/\s+/g, '')).length;

// ── 混淆（puzzle-schema.md §五）：UTF-8 位元組逐一 XOR 金鑰流，再轉 base64。只防一眼暴雷，不是保密 ──
// 金鑰流：'razuru:'＋日期 → FNV-1a 32 位元種子 → mulberry32 每次出 1 個位元組。
// 不直接拿字串當金鑰循環：店家 ID 只有 6 個字，只會用到不變的 'razuru'，同一家店每天混淆結果都一樣。
function keyStream(day, n) {
  let h = 0x811c9dc5;
  for (const c of KEY_PREFIX + day) { h ^= c.charCodeAt(0); h = Math.imul(h, 0x01000193); }
  let a = h >>> 0;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    out[i] = (t ^ (t >>> 14)) & 0xff;
  }
  return out;
}
function xorWithKey(bytes, day) {
  const key = keyStream(day, bytes.length);
  return bytes.map((b, i) => b ^ key[i]);
}
const obfuscate = (day, text) =>
  Buffer.from(xorWithKey(new TextEncoder().encode(String(text)), day)).toString('base64');
const deobfuscate = (day, b64) =>
  new TextDecoder().decode(xorWithKey(new Uint8Array(Buffer.from(String(b64), 'base64')), day));

// ── 店家（data.json）──
function shopsFromData(rows) {
  const shops = {};
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || !r.ID) continue;
    shops[r.ID] = {
      name: String(r['店名'] || ''),
      city: String(r['縣市'] || ''),
      town: String(r['鄉鎮市區'] || ''),
      active: r['營業狀態'] === '營業中',
    };
  }
  return shops;
}
const activeCount = shops => Object.values(shops).filter(s => s.active).length;

// ── 題目能不能出 ──
// 順序種子：整數 0～SEED_MAX，其他一律當成沒有
const seedOf = p => { const v = p && p.tiles && p.tiles.seed; return Number.isInteger(v) && v >= 0 && v <= SEED_MAX ? v : null; };
// 10 張照片都有、也有順序種子（2026-12-01 以前的題目要先在後台「舊題轉成拼圖」）
const hasFiles = p => !!(p && p.files && FILES.every(k => typeof p.files[k] === 'string' && p.files[k])) && seedOf(p) !== null;
// 能出回傳 null；不能出回傳 swaps 用的原因（'withdrawn'＝下架、不存在、缺圖或沒有順序；'closed'＝店家不是營業中）
function unplayable(p, shops) {
  if (!p || p.status !== 'approved' || !hasFiles(p)) return 'withdrawn';
  const s = shops[p.shopId];
  return s && s.active ? null : 'closed';
}
const heatOf = (p, hot) => (p && hot.has(p.shopId)) ? 'hot' : 'cold';

// ── 排程 ──
// 要補的日子：今天（題目還沒產生時）～ horizonEnd；沒排、或排的題目不能出了
function daysToFill(s) {
  const out = [];
  const start = s.todayBuilt ? addDays(s.today, 1) : s.today;
  for (const d of eachDay(start, horizonEnd(s.today))) {
    const e = s.schedule[d];
    if (!e || unplayable(s.puzzles[e.puzzleId], s.shops)) out.push(d);
  }
  return out;
}

// 期望的熱冷：往前找最近一天有排的，跟它相反；7 天內都沒有就從熱門開始
function wantHeat(schedule, puzzles, hot, day) {
  for (let i = 1; i <= LOOK; i++) {
    const e = schedule[addDays(day, -i)];
    if (e) return (e.heat || heatOf(puzzles[e.puzzleId], hot)) === 'hot' ? 'cold' : 'hot';
  }
  return 'hot';
}

// 挑一題。比較順序（越前面越重要）：
//  1. 同一題前後 7 天內沒出現（試玩日也算）；都出現過就挑離最遠的
//  2. 新題優先：正式日（launchDate 以後）沒出過的；試玩日用過的仍算新題
//  3. 同一家店前後 7 天內沒出現
//  4. 熱冷交錯（某一類沒題目時出另一類）
//  5. 舊題裡，離最近一次正式出題最久的優先
//  6. 隨機
// uses：{ 日期: puzzleId }，全部排程（含這次剛排的）
function pickPuzzle(s, uses, day) {
  const want = wantHeat(s.schedule, s.puzzles, s.hot, day);
  const byPuzzle = {}, byShop = {};
  for (const [d, pid] of Object.entries(uses)) {
    if (d === day || !pid) continue;
    (byPuzzle[pid] = byPuzzle[pid] || []).push(d);
    const p = s.puzzles[pid];
    if (p) (byShop[p.shopId] = byShop[p.shopId] || []).push(d);
  }
  const near = days => Math.min(LOOK + 1, ...(days || []).map(d => Math.abs(diffDays(d, day))));
  const cands = Object.values(s.puzzles).filter(p => !unplayable(p, s.shops)).map(p => {
    const official = (byPuzzle[p.id] || []).filter(d => s.launchDate && d >= s.launchDate);
    return {
      p,
      key: [
        LOOK + 1 - near(byPuzzle[p.id]),
        official.length ? 1 : 0,
        LOOK + 1 - near(byShop[p.shopId]),
        heatOf(p, s.hot) === want ? 0 : 1,
        official.length ? -Math.min(...official.map(d => Math.abs(diffDays(d, day)))) : 0,
        s.rng(),
      ],
    };
  });
  cands.sort((a, b) => {
    for (let i = 0; i < a.key.length; i++) if (a.key[i] !== b.key[i]) return a.key[i] - b.key[i];
    return 0;
  });
  return cands.length ? cands[0].p : null;
}

// 補排程。s：{ today, launchDate, nowTs, shops, puzzles, hot, schedule, history, todayBuilt, rng }
//   schedule：{ 日期: puzzleSchedule 文件 }，至少要有 today-7 ～ horizonEnd+7
//   history：{ 日期: puzzleId } 全部排程（有要補的日子才需要；判斷新題／最久沒出）
//   nowTs：寫進 swaps.at 的時間（陣列裡不能用 serverTimestamp）
// 回傳 { schedule（補完的）, writes: [{ day, data | null, note }], warnings }
function fillSchedule(s) {
  const schedule = { ...s.schedule };
  const uses = { ...(s.history || {}) };
  for (const [d, e] of Object.entries(schedule)) uses[d] = e.puzzleId;
  const writes = [], warnings = [];
  for (const d of daysToFill(s)) {
    const cur = schedule[d];
    const reason = cur ? unplayable(s.puzzles[cur.puzzleId], s.shops) : null;
    const pick = pickPuzzle({ ...s, schedule }, uses, d);
    if (!pick) {
      warnings.push(`${d} 沒有可排的題目`);
      if (cur) {
        delete schedule[d];
        delete uses[d];
        writes.push({ day: d, data: null, note: `拿掉 ${cur.puzzleId}（${reason}），沒有題目可替補` });
      }
      continue;
    }
    const entry = {
      puzzleId: pick.id,
      heat: heatOf(pick, s.hot),
      source: 'auto',
      swaps: cur ? [...(cur.swaps || []), { at: s.nowTs, fromPuzzleId: cur.puzzleId, reason }] : [],
    };
    schedule[d] = entry;
    uses[d] = pick.id;
    writes.push({ day: d, data: entry, note: cur ? `換題 ${cur.puzzleId} → ${pick.id}（${reason}）` : `排入 ${pick.id}` });
  }
  return { schedule, writes, warnings };
}

// 下載網址 → 題目 ID（Storage 路徑 puzzles/{puzzleId}/…）
function puzzleIdFromUrl(url) {
  const m = /\/o\/([^?#]+)/.exec(String(url || ''));
  if (!m) return null;
  let path;
  try { path = decodeURIComponent(m[1]); } catch (e) { return null; }
  const parts = path.split('/');
  return parts[0] === 'puzzles' && parts[1] ? parts[1] : null;
}

// puzzleDays 的 img → 題目 ID：解開 s4 的網址。新舊格式的 s4 都有混淆；
// 2026-12-01 以前的舊格式另有沒混淆的 s1，解不出來時再看它（切換當天，今天的題目還是舊格式）
function dayPuzzleId(day, img) {
  if (!img) return null;
  if (typeof img.s4 === 'string' && img.s4) {
    try { const id = puzzleIdFromUrl(deobfuscate(day, img.s4)); if (id) return id; } catch (e) { /* 解不開＝認不出來 */ }
  }
  return puzzleIdFromUrl(img.s1);
}

// 今天已公開的題目跟排程對不上（23:50 之後才改了明天的排程）→ 排程改回實際公開的那題，之後下架才找得到
function repairToday(s) {
  const doc = s.dayDocs[s.today];
  if (!doc || doc.status !== 'live' || !doc.img) return null;
  const pid = dayPuzzleId(s.today, doc.img);
  const cur = s.schedule[s.today];
  if (!pid || (cur && cur.puzzleId === pid)) return null;
  return {
    day: s.today,
    data: { puzzleId: pid, heat: heatOf(s.puzzles[pid], s.hot), source: (cur && cur.source) || 'auto', swaps: (cur && cur.swaps) || [] },
    note: `今天公開的是 ${pid}，排程寫的是 ${cur ? cur.puzzleId : '空白'}：改成實際公開的`,
  };
}

// ── 玩家讀的 puzzleDays ──
// 圖片網址缺任何一張就回 null（不出壞掉的題目）。ts：毫秒 → Firestore Timestamp
// img：10 張全部混淆（舊格式的 s1 沒混淆，2026-12-01 起第 1 塊也混淆）；tiles.seed：拼圖順序，遊戲用 rzDeal 算
function buildDay(day, launchDate, p, shop, urls, ts) {
  const url = k => urls[p.files[k]];
  if (!FILES.every(k => url(k))) return null;
  const c = p.credit;
  return {
    number: numberOf(day, launchDate),
    publishAt: ts(publishAtMs(day)),
    category: String(p.category || 'other'),
    a: obfuscate(day, p.shopId),
    img: Object.fromEntries(FILES.map(k => [k, obfuscate(day, url(k))])),
    tiles: { seed: seedOf(p) },
    hints: { city: shop.city, district: shop.town, nameLength: nameLength(shop.name) },
    credit: c && !c.anonymous && c.name ? { name: String(c.name), link: String(c.link || '') } : null,
    revealNote: String(p.revealNote || ''),
    status: 'live',
  };
}

// 比對用：Timestamp 換成毫秒、key 排序
function canon(v) {
  if (v && typeof v.toMillis === 'function') return v.toMillis();
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === 'object') return Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {});
  return v;
}
const sameDoc = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

// 要產生的日子：明天；今天的還沒產生時今天也補（晚了也比休息好）。今天的題目公開後就不再改，只處理下架
const buildTargets = s => s.dayDocs[s.today] ? [addDays(s.today, 1)] : [s.today, addDays(s.today, 1)];

function neededPaths(s) {
  const out = new Set();
  for (const d of buildTargets(s)) {
    const e = s.schedule[d];
    const p = e && s.puzzles[e.puzzleId];
    if (p && !unplayable(p, s.shops)) FILES.forEach(k => out.add(p.files[k]));
  }
  return [...out];
}

// s 另外要有 dayDocs（今天、明天現有的 puzzleDays）、urls（Storage 路徑 → 下載網址）、ts
function planDays(s) {
  const writes = [], warnings = [];
  for (const d of buildTargets(s)) {
    const e = s.schedule[d];
    const p = e && s.puzzles[e.puzzleId];
    const have = s.dayDocs[d] || null;
    let want = null;
    if (p && !unplayable(p, s.shops)) {
      want = buildDay(d, s.launchDate, p, s.shops[p.shopId], s.urls, s.ts);
      if (!want) { warnings.push(`${d} 有圖片網址取不到，這次先不改`); continue; }
    }
    if (!want && !have) continue;
    if (want && have && sameDoc(want, have)) continue;
    writes.push({ day: d, data: want, note: !want ? '沒有題目：刪掉還沒公開的題目' : have ? `更新（${e.puzzleId}）` : `產生（${e.puzzleId}）` });
  }
  return { writes, warnings };
}

// ── 下架：已公開的日子留空殼（題號、日期、分類），清掉答案、圖片、拼圖順序、提示、署名、備註 ──
// 舊格式的文件沒有 tiles：缺欄位當 null 比，不會因此多寫一次
const SCRUB = { status: 'withdrawn', a: null, img: null, tiles: null, hints: null, credit: null, revealNote: '' };
const needsScrub = doc => !!doc && Object.keys(SCRUB).some(k => !sameDoc(doc[k] === undefined ? null : doc[k], SCRUB[k]));
// docs：{ 日期: puzzleDays 文件 | null }
function planScrub(docs) {
  return Object.entries(docs)
    .filter(([, doc]) => needsScrub(doc))
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([day, doc]) => ({ day, data: { ...doc, ...SCRUB }, note: '下架：清掉答案、圖片、提示、署名、備註' }));
}

module.exports = {
  LOOK, FILES, TILE_KEYS, SEED_MAX, MIN_ACTIVE_SHOPS, KEY_PREFIX,
  twDay, addDays, diffDays, weekday, publishAtMs, isDay, horizonEnd, numberOf, nameLength,
  obfuscate, deobfuscate, shopsFromData, activeCount, seedOf, unplayable, heatOf,
  daysToFill, wantHeat, pickPuzzle, fillSchedule, puzzleIdFromUrl, dayPuzzleId, repairToday,
  buildDay, sameDoc, buildTargets, neededPaths, planDays, needsScrub, planScrub,
};
