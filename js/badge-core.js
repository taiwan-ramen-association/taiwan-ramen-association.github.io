// ── badge-core.js ────────────────────────────────────────────────────────────
// 獎章系統的計算核心：不碰 DOM、不讀 Firestore，給資料 → 算出每枚獎章的級數與總點數（＝會員 Lv）。
// 前台 js/badges.js 與後台 admin-bundle.js「重算等級」共用這一份，兩邊算出的 Lv 才會一致。
// 規格：ramen-finder-notes/achievement-system.md（§三 清單、§四 點數、§九 資料結構）
// 提供全域變數：
//   BADGE_DEFAULT_CONFIG
// 提供全域函式：
//   badgeMergeConfig, badgeChallengeConfig, badgeCompute, badgePuzzleStats,
//   badgeTierName, badgeTitleText, badgeAutoFeatured, badgeNewSince, badgePointsAt,
//   annualMergeConfig, annualYearOfMs, annualPuzzleYear, annualPuzzleScore, annualQuestRing, annualQuestScore,
//   annualCompute, annualBadgesOf, annualComputeAll（年度積分，2026-12-05；annual-points-system.md §四 T6、T7）

// 預設設定：Firestore meta/achievementConfig 不存在、或缺某個欄位時用這份
var BADGE_DEFAULT_CONFIG = {
  tiers: [
    { key: 'bronze',   name: '銅',   points: 1 },
    { key: 'silver',   name: '銀',   points: 2 },
    { key: 'gold',     name: '金',   points: 4 },
    { key: 'platinum', name: '白金', points: 8 },
    { key: 'diamond',  name: '鑽石', points: 16 },
  ],
  activityMultiplier: 2,   // 活動類（每檔活動＋活動常客）點數加倍
  badges: [
    { id: 'stamps_all',   name: '全台踩點',   icon: '🍜', source: 'stamps',    unit: '間',   thresholds: [10, 50, 100, 300, 500] },
    { id: 'stamps_tpe',   name: '台北踩點',   icon: '🏙️', source: 'stamps',    unit: '間',   thresholds: [10, 30, 50, 100, 200], filter: { '縣市': '臺北市' } },
    { id: 'cities',       name: '足跡縣市',   icon: '🗺️', source: 'cities',    unit: '縣市', thresholds: [3, 5, 10, 15, 22] },
    { id: 'regular',      name: '活動常客',   icon: '🎟️', source: 'events',    unit: '檔',   thresholds: [2, 3, 5, 8, 12], activity: true },
    { id: 'menus',        name: '菜單上傳',   icon: '📋', source: 'menus',     unit: '張',   thresholds: [1, 5, 10, 30, 50] },
    { id: 'first_review', name: '第一篇評論', icon: '✍️', source: 'reviews',   unit: '篇',   thresholds: [1] },
    { id: 'craftsman',    name: '拉麵職人',   icon: '👨‍🍳', source: 'craftsman', unit: '間',   thresholds: [1] },
  ],
  shopLogos: {},           // { shopId: 'assets/badges/…' }：店家有授權才填，確認過的職人獎章改用店徽
};

// 活動任務裡「指到某家店」的條件欄位（同 challenges.js 里程碑 countBy:'shop'）
const BADGE_SHOP_FIELDS = ['shopId', 'scanShop', 'quest'];

// 門檻整理：轉數字、去掉非正數與重複、由小到大；超過級數的截掉
function _badgeThresholds(arr, maxTiers) {
  const nums = (Array.isArray(arr) ? arr : []).map(Number).filter(n => Number.isFinite(n) && n > 0);
  return [...new Set(nums)].sort((a, b) => a - b).slice(0, maxTiers);
}

function _badgeNames(arr) {
  return Array.isArray(arr) ? arr.map(s => (s == null ? '' : String(s))) : [];
}

// Firestore 設定＋預設值合併：缺的欄位用預設；門檻不合格的獎章直接略過
function badgeMergeConfig(remote) {
  const r = (remote && typeof remote === 'object') ? remote : {};
  const D = BADGE_DEFAULT_CONFIG;
  const tiers = (Array.isArray(r.tiers) && r.tiers.length ? r.tiers : D.tiers).map((t, i) => {
    const d = D.tiers[i] || {};
    const pts = Number(t && t.points);
    return {
      key: String((t && t.key) || d.key || 'tier' + (i + 1)),
      name: String((t && t.name) || d.name || ''),
      points: Number.isFinite(pts) ? pts : (d.points || 0),
    };
  });
  const mult = Number(r.activityMultiplier);
  const badges = (Array.isArray(r.badges) ? r.badges : D.badges)
    .filter(b => b && b.id && b.source)
    .map(b => ({ ...b, id: String(b.id), name: String(b.name || b.id),
                 thresholds: _badgeThresholds(b.thresholds, tiers.length), tierNames: _badgeNames(b.tierNames) }))
    .filter(b => b.thresholds.length);
  return {
    tiers,
    activityMultiplier: Number.isFinite(mult) && mult > 0 ? mult : D.activityMultiplier,
    badges,
    shopLogos: (r.shopLogos && typeof r.shopLogos === 'object') ? { ...r.shopLogos } : {},
  };
}

// 活動的獎章設定（challenges/{cid}.badge）；沒有這個欄位＝預設：開啟、門檻 [1]、圖用活動封面。
// countBy 沒填時跟著活動的里程碑（milestone.countBy），獎章數字才會和任務頁的進度一致
function badgeChallengeConfig(ch, cfg) {
  const b = (ch && ch.badge && typeof ch.badge === 'object') ? ch.badge : {};
  if (b.enabled === false) return null;
  const ms = (ch && ch.milestone) || {};
  const thresholds = _badgeThresholds(b.thresholds, cfg.tiers.length);
  return {
    image: String(b.image || (ch && ch.image) || ''),
    countBy: (b.countBy || ms.countBy || (ch && ch.goalCountBy)) === 'shop' ? 'shop' : 'task',
    thresholds: thresholds.length ? thresholds : [1],
    tierNames: _badgeNames(b.tierNames),
  };
}

// 店家篩選（設定裡的 filter，例 { 縣市:'臺北市' }、{ 派系:['豚骨','雞白湯'] }）：
// data.json 的派系／醬底／類型是「豚骨, 雞清湯」這種逗號字串，拆開後任一個符合就算；查不到店＝不符合
function _badgeShopMatch(shop, filter) {
  const keys = filter && typeof filter === 'object' ? Object.keys(filter) : [];
  if (!keys.length) return true;
  if (!shop) return false;
  return keys.every(k => {
    const want = (Array.isArray(filter[k]) ? filter[k] : [filter[k]]).map(String);
    const have = String(shop[k] == null ? '' : shop[k]).split(/\s*[,，、]\s*/).filter(Boolean);
    return want.some(w => have.includes(w));
  });
}

function _badgeTier(value, thresholds) {
  return thresholds.filter(t => value >= t).length;
}

// Razuru 獎章（2026-12-02）：puzzleResults/{uid} 文件 → 最長連勝 maxStreak、玩過的題數 plays（results 的筆數，
// key 是正整數題號才算；猜中、沒猜中都算）。前台 badges.js、後台「重算等級」共用，兩邊數法才會一樣
// voidNumbers（選填，2026-12-04）：meta/puzzleSettings.voidNumbers 作廢的題號（下架的日子也在裡面），玩過也不算
//   ——annual-points-system.md T2「那天所有人不算遊玩次數」，剛好卡在門檻的人會掉一級（August 同意照算）。
//   最長連勝照存的 maxStreak（不回頭重算；作廢只會讓連勝接起來、不會變少），所以連勝獎章不會因作廢掉級
function badgePuzzleStats(doc, voidNumbers) {
  const d = (doc && typeof doc === 'object') ? doc : {};
  const r = (d.results && typeof d.results === 'object') ? d.results : {};
  const ms = Number(d.maxStreak);
  const skip = new Set((Array.isArray(voidNumbers) ? voidNumbers : []).filter(n => Number.isInteger(n) && n > 0).map(String));
  return {
    maxStreak: Number.isInteger(ms) && ms > 0 ? ms : 0,
    plays: Object.keys(r).filter(k => /^[1-9]\d*$/.test(k) && r[k] && typeof r[k] === 'object' && !skip.has(k)).length,
  };
}

// 拿到才出現、沒拿到不列灰色 0/1 的來源：職人（要勾「從業過」）、Razuru 出題（一般會員不能出題）
const BADGE_HIDE_UNTIL_EARNED = ['craftsman', 'puzzle_made'];

// 點數累加：拿到金級＝銅＋銀＋金；活動類再乘倍數
function _badgePoints(tier, cfg, activity) {
  let p = 0;
  for (let i = 0; i < tier && i < cfg.tiers.length; i++) p += cfg.tiers[i].points;
  return activity ? p * cfg.activityMultiplier : p;
}

// 主計算。input：
//   config     badgeMergeConfig() 的結果
//   stamps     userVisits.visits｛shopId: 值｝
//   shopOf     shopId → data.json 那一列（含歇業店）；查不到回 null
//   challenges status 為 active／ended 的活動（含 groups、milestone、badge）
//   progress   ｛cid: { completedTaskIds }｝已聯集 userChallengeProgress／challengeCheckins／questCheckins
//   pending    ｛cid: true｝有投稿在審核中（選填，前台顯示「審核中」用）
//   reviews, menus  評論篇數、菜單張數
//   crafts     ｛shopId: 'confirmed'|'rejected'｝職人確認結果
//   puzzle     { maxStreak, plays, made }：Razuru 最長連勝、玩過的題數（badgePuzzleStats）、出題通過的題數（選填，2026-12-02）
//   annual     年度獎章（選填，2026-12-05）：annualBadgesOf(annualCompute(…)) 的結果，原樣放進清單（×1、不是活動類）
// 回傳 { list, points, level, stats }；list 每一筆是一枚獎章（含還沒拿到的，tier 0）
function badgeCompute(input) {
  const cfg      = input.config || badgeMergeConfig(null);
  const stamps   = input.stamps || {};
  const shopOf   = typeof input.shopOf === 'function' ? input.shopOf : () => null;
  const progress = input.progress || {};
  const pending  = input.pending || {};
  const crafts   = input.crafts || {};
  const puzzle   = input.puzzle || {};
  const annual   = (Array.isArray(input.annual) ? input.annual : []).filter(b => b && b.kind === 'annual' && b.key);

  // 踩點：值 ≥1 才算（1＝吃過、2–10＝吃過 N 次、20＝從業過；0／0.2 是舊資料＝沒踩點），同 conqueredCount
  const stampIds = Object.keys(stamps).filter(id => Number(stamps[id]) >= 1);
  const workIds  = stampIds.filter(id => Number(stamps[id]) === 20);
  const cityOf   = id => { const s = shopOf(id); return s ? String(s['縣市'] || '') : ''; };
  const citiesOf = ids => new Set(ids.map(cityOf).filter(Boolean)).size;

  // 每檔活動一枚（badge.enabled === false 的活動不算，也不計入活動常客）
  const events = [];
  (input.challenges || []).forEach(ch => {
    if (!ch || !ch.id) return;
    const bc = badgeChallengeConfig(ch, cfg);
    if (!bc) return;
    const completed = (progress[ch.id] && progress[ch.id].completedTaskIds) || [];
    const doneSet = new Set(completed);
    const done = (ch.groups || []).flatMap(g => (g && g.tasks) || []).filter(t => t && doneSet.has(t.id));
    const shopOfTask = t => (t.condition && BADGE_SHOP_FIELDS.includes(t.condition.field)) ? t.condition.value : null;
    const value = bc.countBy === 'shop' ? new Set(done.map(shopOfTask).filter(Boolean)).size : done.length;
    const tier = _badgeTier(value, bc.thresholds);
    events.push({
      key: 'ch:' + ch.id, kind: 'event', cid: ch.id,
      name: String(ch.title || ch.id), icon: '🚩', image: bc.image, text: '',
      unit: bc.countBy === 'shop' ? '間' : '項', countBy: bc.countBy,
      value, thresholds: bc.thresholds, tierNames: bc.tierNames, tier,
      activity: true, points: _badgePoints(tier, cfg, true),
      status: ch.status === 'ended' ? 'ended' : 'active',
      period: ch.period || null,
      participated: done.length > 0,
      pending: tier === 0 && !!pending[ch.id],
      hidden: ch.reveal === 'discover' && completed.length === 0,   // 隱藏彩蛋：沒進度的人看不到（同任務頁）
    });
  });
  const eventsJoined = events.filter(e => e.participated).length;

  // 常設獎章（設定檔 badges）
  const fixed = [];
  cfg.badges.forEach(def => {
    const pick = def.filter ? stampIds.filter(id => _badgeShopMatch(shopOf(id), def.filter)) : stampIds;
    let value;
    switch (def.source) {
      case 'stamps':    value = pick.length; break;
      case 'cities':    value = citiesOf(pick); break;
      case 'events':    value = eventsJoined; break;
      case 'menus':     value = Number(input.menus) || 0; break;
      case 'reviews':   value = Number(input.reviews) || 0; break;
      case 'craftsman': value = workIds.length; break;
      case 'puzzle_streak': value = Number(puzzle.maxStreak) || 0; break;   // 最長連勝：斷了不會掉級
      case 'puzzle_plays':  value = Number(puzzle.plays) || 0; break;
      case 'puzzle_made':   value = Number(puzzle.made) || 0; break;        // 審核通過、還在題庫裡的（下架的不算）
      default: return;   // 不認得的來源（打錯字、或新來源還沒寫程式）→ 不顯示
    }
    const tier = _badgeTier(value, def.thresholds);
    const activity = !!def.activity;
    fixed.push({
      key: def.id, kind: 'fixed', source: def.source,
      name: def.name, icon: def.icon || '🏅', image: def.image || '', text: '',
      unit: def.unit || '',
      value, thresholds: def.thresholds, tierNames: def.tierNames, tier,
      activity, points: _badgePoints(tier, cfg, activity),
      shops: def.source === 'craftsman' ? workIds.slice() : null,   // 本人勾的「從業過」店家（只給本人看）
      hideUntilEarned: BADGE_HIDE_UNTIL_EARNED.includes(def.source), // 職人、Razuru 出題拿到才出現，不列灰色 0/1
    });
    // 職人：admin 確認過、而且現在仍勾「從業過」的店，每家一枚「曾於〇〇服務」
    if (def.source === 'craftsman') {
      workIds.filter(id => crafts[id] === 'confirmed').forEach(id => {
        const s = shopOf(id);
        const shopName = String((s && s['店名']) || id);
        fixed.push({
          key: 'craft:' + id, kind: 'craft', source: 'craftsman', shopId: id,
          name: '曾於' + shopName + '服務', icon: '', image: String(cfg.shopLogos[id] || ''), text: shopName,
          unit: '', value: 1, thresholds: [1], tierNames: [], tier: 1,
          activity: false, points: _badgePoints(1, cfg, false),
        });
      });
    }
  });

  const list = events.concat(fixed, annual);
  const points = list.reduce((sum, b) => sum + b.points, 0);
  return {
    list,
    points,
    level: points,   // 會員 Lv＝點數總和，沒有上限
    stats: { events: eventsJoined, stamps: stampIds.length, cities: citiesOf(stampIds) },
  };
}

// 稀有度名稱（銅、銀…）；0 級回傳空字串
function badgeTierName(cfg, tier) {
  return (tier > 0 && cfg.tiers[tier - 1]) ? cfg.tiers[tier - 1].name : '';
}

// 稱號／慶祝視窗用的完整名稱：該級有另外取名就用級名；只有一級的獎章直接用獎章名；其餘「獎章名・稀有度」
function badgeTitleText(b, tier, cfg) {
  if (!b || tier < 1) return '';
  const custom = (b.tierNames || [])[tier - 1];
  if (custom) return custom;
  if (b.thresholds.length === 1) return b.name;
  return b.name + '・' + badgeTierName(cfg, tier);
}

// 精選自動挑選：稀有度高的優先，同級時活動獎章優先，其餘照清單順序
function badgeAutoFeatured(list, n) {
  return list
    .map((b, i) => ({ b, i }))
    .filter(x => x.b.tier > 0 && !x.b.hidden)
    .sort((x, y) => (y.b.tier - x.b.tier) || ((y.b.activity ? 1 : 0) - (x.b.activity ? 1 : 0)) || (x.i - y.i))
    .slice(0, n || 6)
    .map(x => x.b);
}

// 慶祝視窗用：跟「已跳過」紀錄（users.badgeSeen｛key: 級數｝）比，找出級數比紀錄高的獎章（含升級）。
// 隱藏的彩蛋活動、沒拿到的不算；紀錄只增不減，門檻調高掉級、之後升回原級不會再跳。
// 回傳 { items: [{ b, from }]（清單順序；from＝紀錄裡的級數）, seen: 更新後的紀錄 }
function badgeNewSince(list, seen) {
  const prev = (seen && typeof seen === 'object') ? seen : {};
  const next = { ...prev };
  const items = [];
  (list || []).forEach(b => {
    if (!b || b.hidden || !(b.tier > 0)) return;
    const from = Number(prev[b.key]) || 0;
    if (b.tier > from) { items.push({ b, from }); next[b.key] = b.tier; }
  });
  return { items, seen: next };
}

// 某枚獎章在指定級數時的點數（慶祝視窗算 Lv 從多少升上來）
function badgePointsAt(b, tier, cfg) {
  return _badgePoints(Math.max(0, tier | 0), cfg, !!(b && b.activity));
}

// ── 年度積分（2026-12-05；annual-points-system.md §三 2～8、§四 T6、T7）──────────────
// 設定在 meta/annualConfig：{ years: { '2027': { sources: [...], badges: [...] } } }，每年一份；存了＝公布。
//   sources：每列一種算法。type 'puzzle'＝Razuru（base／shopBonus：第 1～N 次猜中的分數、剛好猜中照片那家另加）；
//            type 'quest'＝尋寶（challengeIds：算哪些活動；perStation 每站；fullClear 全破加分）。inTotal:false＝不算進總積分
//   badges： 每枚年度獎章看一個來源（source＝來源 id）或總積分（'total'），5 級門檻、每級名稱；名稱程式自動加年份
// 年份一律台灣時間：猜謎看題目日期（題號→日期），尋寶看每站打卡時間（補登＝補登那天）。
// 年度結算（2026-12-06，T10）：後台按「結算」把每個人那年的分數、級數存進 users/{uid}.annual[年]，最後在
// meta/annualConfig.settled[年] 記結算時間。結算過的年份只看存的那筆（不再跟著設定、紀錄變）；這個人沒有那筆（結算後才註冊）才照舊算。
var ANNUAL_TW_OFFSET_MS = 8 * 3600 * 1000;
var ANNUAL_SOURCE_TYPES = ['puzzle', 'quest'];
var ANNUAL_MAX_TIERS = 5;

function _annualNums(arr) {
  return (Array.isArray(arr) ? arr : []).map(Number).map(n => (Number.isFinite(n) && n > 0 ? n : 0));
}
function _annualNum(v) { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; }

// meta/annualConfig 整份 → { years: { '2027': { sources, badges } }, settled: { '2027': { at } } }；格式不對的列直接略過（後台存檔前會先擋）
// settled＝已經結算的年份（T10；at＝結算時間的毫秒，讀不到是 null）：只收有設定的年份
function annualMergeConfig(remote) {
  const r = (remote && typeof remote === 'object') ? remote : {};
  const ys = (r.years && typeof r.years === 'object') ? r.years : {};
  const years = {};
  Object.keys(ys).filter(y => /^\d{4}$/.test(y)).forEach(y => {
    const c = (ys[y] && typeof ys[y] === 'object') ? ys[y] : {};
    const seen = new Set();
    const sources = (Array.isArray(c.sources) ? c.sources : [])
      .filter(s => s && /^[a-z0-9_]+$/.test(String(s.id || '')) && s.id !== 'total' && ANNUAL_SOURCE_TYPES.includes(s.type))
      .filter(s => !seen.has(s.id) && seen.add(s.id))
      .map(s => {
        const o = { id: String(s.id), name: String(s.name || s.id), type: s.type, inTotal: s.inTotal !== false };
        if (s.type === 'puzzle') { o.base = _annualNums(s.base); o.shopBonus = _annualNums(s.shopBonus); }
        else {
          o.challengeIds = (Array.isArray(s.challengeIds) ? s.challengeIds : []).map(String).filter(Boolean);
          o.perStation = _annualNum(s.perStation); o.fullClear = _annualNum(s.fullClear);
        }
        return o;
      });
    const ids = new Set(sources.map(s => s.id).concat('total'));
    const bseen = new Set();
    const badges = (Array.isArray(c.badges) ? c.badges : [])
      .filter(b => b && /^[a-z0-9_]+$/.test(String(b.id || '')) && ids.has(String(b.source)))
      .filter(b => !bseen.has(b.id) && bseen.add(b.id))
      .map(b => ({ id: String(b.id), name: String(b.name || b.id), icon: String(b.icon || '🏅'), image: String(b.image || ''),
                   source: String(b.source), thresholds: _badgeThresholds(b.thresholds, ANNUAL_MAX_TIERS),
                   tierNames: _badgeNames(b.tierNames) }))
      .filter(b => b.thresholds.length);
    years[y] = { sources, badges };
  });
  const st = (r.settled && typeof r.settled === 'object' && !Array.isArray(r.settled)) ? r.settled : {};
  const settled = {};
  Object.keys(st).filter(y => years[y] && st[y] && typeof st[y] === 'object' && !Array.isArray(st[y])).forEach(y => {
    const at = st[y].at;
    settled[y] = { at: at && typeof at.toMillis === 'function' ? at.toMillis() : (typeof at === 'number' && Number.isFinite(at) ? at : null) };
  });
  return { years, settled };
}

// 毫秒 → 台灣時間的年份（不是數字＝null；null、'' 不當成 1970）
function annualYearOfMs(ms) {
  return (typeof ms === 'number' && Number.isFinite(ms)) ? new Date(ms + ANNUAL_TW_OFFSET_MS).getUTCFullYear() : null;
}

// Razuru 題號 → 題目日期的年份（題號 1＝launchDate，同 puzzle-core.js rzDayOfNumber）；上線日沒設或格式不對回 null
function annualPuzzleYear(launchDate, n) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(launchDate || ''));
  if (!m || !Number.isInteger(n) || n < 1) return null;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]) + (n - 1) * 86400000).getUTCFullYear();
}

// 猜謎一年的分數。results＝puzzleResults/{uid}.results｛題號: {n, solved, m, p}｝。
// 照題號順序：作廢的日子（voidNumbers，下架的也在裡面）當作沒出過；同一題（p）一年只算第一次，第一次沒猜中也算玩過；
// 沒有 p 的舊成績當成各自不同的題。猜中：base[n-1]，m==='shop'（剛好猜中照片那家、有其他營業中的同品牌分店）另加 shopBonus[n-1]
// 回傳 { score, items: [{ num, p, n, solved, shop, score }]（算分的每一題）, repeats（今年重出、不算分的題數）, voids }
function annualPuzzleScore(src, year, data) {
  const d = data || {};
  const r = (d.results && typeof d.results === 'object') ? d.results : {};
  const skip = new Set((Array.isArray(d.voidNumbers) ? d.voidNumbers : []).filter(n => Number.isInteger(n) && n > 0));
  const nums = Object.keys(r).filter(k => /^[1-9]\d*$/.test(k) && r[k] && typeof r[k] === 'object').map(Number).sort((a, b) => a - b);
  const seenP = new Set();
  const items = [];
  let repeats = 0, voids = 0;
  nums.forEach(num => {
    if (annualPuzzleYear(d.launchDate, num) !== Number(year)) return;
    if (skip.has(num)) { voids++; return; }
    const x = r[num];
    const pid = x.p ? 'p:' + x.p : '#' + num;
    if (seenP.has(pid)) { repeats++; return; }
    seenP.add(pid);
    const n = Number(x.n);
    let score = 0;
    const shop = x.m === 'shop';
    if (x.solved === true && Number.isInteger(n) && n >= 1) {
      score = (src.base[n - 1] || 0) + (shop ? (src.shopBonus[n - 1] || 0) : 0);
    }
    items.push({ num, p: x.p || null, n: Number.isInteger(n) ? n : null, solved: x.solved === true, shop, score });
  });
  return { score: items.reduce((s, i) => s + i.score, 0), items, repeats, voids };
}

// 尋寶活動現在的站（taskId），照 order 排（同 functions/quest-core.js ringOf）
function annualQuestRing(ch) {
  const out = [];
  ((ch && ch.groups) || []).forEach(g => ((g && g.tasks) || []).forEach(t => {
    if (t && t.id && t.condition && t.condition.field === 'quest') out.push(t);
  }));
  return out.sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0)).map(t => t.id);
}

// 尋寶一年的分數。checkins＝本人的 questCheckins [{ challengeId, taskId, ms }]（ms＝createdAt 毫秒；補登也照算）；
// challenges＝｛cid: 活動文件｝。照打卡紀錄算、不照活動現在剩幾站（拿掉的站，掃過的照算）；
// 全破＝掃齊「活動現在所有的站」，加分算在完成最後一站那年（各站時間取最早那筆）
// 回傳 { score, stations, clears: [cid], perChallenge: { cid: { stations, clear } } }
function annualQuestScore(src, year, data) {
  const d = data || {};
  const chs = (d.challenges && typeof d.challenges === 'object') ? d.challenges : {};
  const want = new Set(src.challengeIds);
  const first = Object.create(null);   // cid → { taskId: 最早的 ms }（沒有原型：ID 撞到 constructor 之類也不會誤判）
  (Array.isArray(d.checkins) ? d.checkins : []).forEach(c => {
    if (!c || !want.has(String(c.challengeId)) || !c.taskId) return;
    const ms = c.ms;
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return;   // 還沒有伺服器時間的跳過
    const m = first[c.challengeId] = first[c.challengeId] || Object.create(null);
    if (!(c.taskId in m) || ms < m[c.taskId]) m[c.taskId] = ms;
  });
  const Y = Number(year);
  const perChallenge = {};
  let stations = 0;
  const clears = [];
  src.challengeIds.forEach(cid => {
    const m = first[cid] || Object.create(null);
    const n = Object.keys(m).filter(t => annualYearOfMs(m[t]) === Y).length;
    const ring = annualQuestRing(chs[cid]);
    const clear = ring.length > 0 && ring.every(t => t in m) && annualYearOfMs(Math.max(...ring.map(t => m[t]))) === Y;
    stations += n;
    if (clear) clears.push(cid);
    if (n || clear) perChallenge[cid] = { stations: n, clear };
  });
  return { score: stations * src.perStation + clears.length * src.fullClear, stations, clears, perChallenge };
}

// 一個人一年的年度積分。input：
//   config   annualMergeConfig(…).years[year]
//   warned   警示用戶（role＝warned）→ 整個 0 分（8b）
//   puzzle   { results, launchDate, voidNumbers }
//   quest    { checkins, challenges }
// 回傳 { year, warned, sources: [{ id, name, type, inTotal, score, detail }], total }
function annualCompute(input) {
  const inp = input || {};
  const cfg = inp.config || { sources: [], badges: [] };
  const year = Number(inp.year);
  const warned = !!inp.warned;
  const sources = cfg.sources.map(s => {
    const detail = s.type === 'puzzle' ? annualPuzzleScore(s, year, inp.puzzle) : annualQuestScore(s, year, inp.quest);
    return { id: s.id, name: s.name, type: s.type, inTotal: s.inTotal, score: warned ? 0 : detail.score, detail };
  });
  const total = sources.filter(s => s.inTotal).reduce((sum, s) => sum + s.score, 0);
  return { year, warned, sources, total };
}

// ── 年度結算（2026-12-06，T10）──
// users/{uid}.annual[年] 存的那一筆 → { total, scores: {來源 id: 分}, tiers: {獎章 id: 級}, warned }；不是物件（沒有、壞掉）回 null
function _annualSettledRecord(rec) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
  const map = (o, f) => {
    const out = Object.create(null);   // 沒有原型：id 撞到 constructor 之類也不會拿到怪東西
    if (o && typeof o === 'object' && !Array.isArray(o)) Object.keys(o).forEach(k => { out[k] = f(o[k]); });
    return out;
  };
  return {
    total: _annualNum(rec.total),
    scores: map(rec.scores, _annualNum),
    tiers: map(rec.tiers, v => Math.min(ANNUAL_MAX_TIERS, Math.floor(_annualNum(v)))),
    warned: rec.warned === true,
  };
}

// 結算過的年份：用存的那筆，排成跟 annualCompute 一樣的形狀（名稱、算不算總積分照設定；沒有明細 detail）。
// warned＝現在是不是警示用戶：結算之後才被設成警示，警示期間一樣整個不算，解除後恢復存的（August 2026-12-06 定）
function annualSettledResult(record, config, year, warned) {
  const rec = _annualSettledRecord(record) || _annualSettledRecord({});
  const cfg = config || { sources: [], badges: [] };
  const w = !!warned;
  const sources = cfg.sources.map(s => ({ id: s.id, name: s.name, type: s.type, inTotal: s.inTotal, score: w ? 0 : (rec.scores[s.id] || 0), detail: null }));
  return { year: Number(year), warned: w, settled: true, sources, total: w ? 0 : rec.total, tiers: w ? Object.create(null) : rec.tiers };
}

// 後台「結算」要存的那一筆：annualCompute 的結果＋annualBadgesOf 的級數（警示用戶照 T7 是 0 分，記 warned: true）
function annualSettleRecord(result, badges) {
  const res = result || { year: 0, sources: [], total: 0 };
  const pre = 'annual:' + res.year + ':';
  const scores = {}, tiers = {};
  res.sources.forEach(s => { scores[s.id] = s.score; });
  (badges || []).forEach(b => { if (b && String(b.key).startsWith(pre)) tiers[String(b.key).slice(pre.length)] = b.tier; });
  return { total: res.total, scores, tiers, warned: !!res.warned };
}

// 年度獎章：annualCompute 的結果 → badgeCompute 的 input.annual。點數 ×1、不標活動類（6a）；
// key＝annual:年:id（每年各自一枚，稱號、精選、已看過的紀錄分開）；名稱和級名前面自動加年份（6c）
// 結算過的年份（annualSettledResult）：級數用存的，不照門檻重算
function annualBadgesOf(result, yearCfg, badgeCfg) {
  const bc = badgeCfg || badgeMergeConfig(null);
  const res = result || { year: 0, sources: [], total: 0 };
  const y = String(res.year);
  const scoreOf = id => id === 'total' ? res.total : ((res.sources.find(s => s.id === id) || {}).score || 0);
  return ((yearCfg && yearCfg.badges) || []).map(def => {
    const value = scoreOf(def.source);
    const tier = res.settled ? Math.min(def.thresholds.length, (res.tiers && res.tiers[def.id]) || 0) : _badgeTier(value, def.thresholds);
    return {
      key: 'annual:' + y + ':' + def.id, kind: 'annual', year: Number(y), source: def.source,
      name: y + ' ' + def.name, icon: def.icon, image: def.image, text: '',
      unit: '分', value, thresholds: def.thresholds,
      tierNames: def.tierNames.map(s => (s ? y + ' ' + s : '')), tier,
      activity: false, points: _badgePoints(tier, bc, false),
    };
  });
}

// 設定裡每一年都算（前台、後台「重算等級」用）：data＝{ warned, puzzle, quest, settled }（前三個同 annualCompute；
// settled＝這個人的 users/{uid}.annual，年度結算存的）。結算過的年份（annualCfg.settled）用存的那筆；沒有那筆才照舊算
// 回傳 { results: { '2027': annualCompute 或 annualSettledResult 的結果 }, badges: [所有年份的年度獎章] }
function annualComputeAll(annualCfg, data, badgeCfg) {
  const ys = (annualCfg && annualCfg.years) || {};
  const st = (annualCfg && annualCfg.settled) || {};
  const d = data || {};
  const mine = (d.settled && typeof d.settled === 'object' && !Array.isArray(d.settled)) ? d.settled : {};
  const results = {};
  let badges = [];
  Object.keys(ys).sort().forEach(y => {
    const rec = st[y] && Object.prototype.hasOwnProperty.call(mine, y) ? _annualSettledRecord(mine[y]) : null;
    results[y] = rec ? annualSettledResult(rec, ys[y], y, d.warned)
      : annualCompute({ config: ys[y], year: y, warned: d.warned, puzzle: d.puzzle, quest: d.quest });
    badges = badges.concat(annualBadgesOf(results[y], ys[y], badgeCfg));
  });
  return { results, badges };
}
