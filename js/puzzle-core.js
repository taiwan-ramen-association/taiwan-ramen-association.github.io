// ── puzzle-core.js ───────────────────────────────────────────────────────────
// Razuru 每日拉麵猜謎的計算核心：不碰畫面、不讀 Firestore，給資料 → 算結果。2026-11-30 第五段新增。
// 畫面、登入、讀寫在 js/razuru.js（2026-12-01 起遊戲在 finder.html 的面板裡，點了才載這兩支；原本的 puzzle.html 改成轉址頁）。
// 規格：ramen-finder-notes/daily-puzzle-system.md §三（玩法）、puzzle-schema.md §一、§四、§五（混淆）
// 測試：ramen-finder-notes/tests/razuru-puzzle.test.js（node --test，不用裝套件）
// 提供全域常數：RZ_MAX_TRIES, RZ_CLUES, RZ_CATEGORY_LABELS
// 提供全域函式：
//   日期  rzTwDay, rzAddDays, rzDiffDays, rzDayOfNumber, rzMsToNextDay, rzDayLabel
//   混淆  rzDecode
//   店家  rzShopsFromData, rzPlayableList, rzSearch
//   遊戲  rzClue, rzMarks, rzStage, rzPassed, rzEnded, rzCleanTries, rzShareText
//   拼圖  rzSeed, rzNewSeed, rzSeededRand, rzDeal, rzStageLayout, rzStageFiles, rzFullBox, rzTileGeom, rzImgOf
//         （3×3 拼圖，2026-12-01 起取代馬賽克）
//   練習  rzNameLength, rzPracticeable, rzSeedOf, rzPracticeDay, rzShuffle（練習模式 finder.html?page=razuru&practice，2026-12-01）
//   題組  rzPublicCredit, rzPracticeItem, rzPracticeItemOk, rzPracticeSig, rzPracticeSetDoc（幹部練習題組 puzzlePractice/current）
//   成績  rzEmptyStats, rzCleanStats, rzResultExtra, rzWithResult, rzMergeResults, rzComputeStats, rzStatsDoc, rzStaleUnfinished, rzStaleDone

var RZ_MAX_TRIES = 6;
var RZ_NEAR_KM = 50;          // 🟧：不同縣市、直線 50 公里內
var RZ_REST_LOOKBACK = 7;     // 算連勝時最多讀幾天的題目，確認那天是不是沒題目
var RZ_MAX_RESULTS = 5000;    // firestore.rules：results 最多 5000 筆
// 分享連結維持 puzzle.html（短、連結預覽用它的 og 標籤）：那頁會轉到 finder.html?page=razuru，utm 參數帶過去（2026-12-01）
var RZ_SHARE_URL = 'https://www.taiwanramen.org/puzzle.html?utm_source=share';

// 每一次猜測的結果；分享格子用同一套。⏭️ 加了 FE0F，各平台才會畫成 emoji
var RZ_CLUES = {
  hit:   { emoji: '✅', text: '猜中了' },
  brand: { emoji: '🟦', text: '同品牌的其他分店，過關' },   // 2026-12-03 起算過關（之前只是提示、要繼續猜）
  town:  { emoji: '🟩', text: '同一個鄉鎮市區' },
  city:  { emoji: '🟨', text: '同縣市' },
  near:  { emoji: '🟧', text: '不同縣市，直線 50 公里內' },
  far:   { emoji: '⬜', text: '超過 50 公里' },
  skip:  { emoji: '⏭️', text: '跳過' },
};

// meta/puzzleSettings 讀不到分類文字時用（代號固定，見 puzzle-schema.md §一）
var RZ_CATEGORY_LABELS = {
  ramen: '拉麵', food: '其他餐點', interior: '店內', exterior: '門面',
  kitchen: '廚房', people: '人物', other: '其他',
};

// ── 日期：一律台灣日期字串 YYYY-MM-DD（台灣固定 UTC+8；算法同 functions/razuru-core.js）──
var RZ_DAY_MS = 86400000;
var RZ_TW_OFFSET_MS = 8 * 3600000;
function rzDayMs(ymd) { return Date.parse(ymd + 'T00:00:00Z'); }
function rzTwDay(date) { return new Date(date.getTime() + RZ_TW_OFFSET_MS).toISOString().slice(0, 10); }
function rzAddDays(ymd, n) { return new Date(rzDayMs(ymd) + n * RZ_DAY_MS).toISOString().slice(0, 10); }
function rzDiffDays(from, to) { return Math.round((rzDayMs(to) - rzDayMs(from)) / RZ_DAY_MS); }
// 題號 → 日期（上線日 launchDate＝#1）
function rzDayOfNumber(launchDate, n) { return rzAddDays(launchDate, n - 1); }
// 離下一個台灣 00:00 還有幾毫秒
function rzMsToNextDay(date) {
  var tw = date.getTime() + RZ_TW_OFFSET_MS;
  return (Math.floor(tw / RZ_DAY_MS) + 1) * RZ_DAY_MS - tw;
}
// '2026-12-14' → '12/14（一）'
function rzDayLabel(ymd) {
  var d = new Date(rzDayMs(ymd));
  return (d.getUTCMonth() + 1) + '/' + d.getUTCDate() + '（' + '日一二三四五六'[d.getUTCDay()] + '）';
}

// ── 混淆（puzzle-schema.md §五）：UTF-8 位元組逐一 XOR 金鑰流，再轉 base64。只防一眼暴雷，不是保密 ──
// 金鑰流：'razuru:'＋日期 → FNV-1a 32 位元種子 → mulberry32 每次出 1 個位元組（同 functions/razuru-core.js keyStream）
function rzKey(day, n) {
  var h = 0x811c9dc5;
  var seed = 'razuru:' + day;
  for (var i = 0; i < seed.length; i++) { h ^= seed.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  var a = h >>> 0;
  var out = new Uint8Array(n);
  for (var j = 0; j < n; j++) {
    a = (a + 0x6D2B79F5) | 0;
    var t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    out[j] = (t ^ (t >>> 14)) & 0xff;
  }
  return out;
}
// day＝puzzleDays 的文件 ID（YYYY-MM-DD）
function rzDecode(day, b64) {
  var bin = atob(String(b64 || ''));
  var bytes = new Uint8Array(bin.length);
  var key = rzKey(day, bin.length);
  for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i) ^ key[i];
  return new TextDecoder().decode(bytes);
}

// ── 店家（data.json）──
// 營業中但開幕日還沒到的店不算營業中（同 finder、puzzle-admin 的 isUpcoming；開幕日 0 點起才算）
function rzIsUpcoming(r, now) {
  if (r['營業狀態'] !== '營業中') return false;
  var m = String(r['開幕日'] || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return !!m && new Date(+m[1], +m[2] - 1, +m[3]) > now;
}
// 搜尋用：全形轉半形、英文小寫、臺→台、拿掉空白（「大和家中山」也找得到「橫濱家系拉麵大和家 中山店」）
function rzNorm(s) {
  return String(s || '').normalize('NFKC').toLowerCase().replace(/臺/g, '台').replace(/\s+/g, '');
}
// rows＝data.json → { byId：全部的店（對照猜過的店、答案用）, list：營業中的店（玩家清單）}
function rzShopsFromData(rows, now) {
  var byId = {}, list = [];
  (Array.isArray(rows) ? rows : []).forEach(function (r) {
    var id = String((r && r.ID) || '').trim();
    if (!id) return;
    var s = {
      id: id,
      name: String(r['店名'] || ''),
      city: String(r['縣市'] || ''),
      town: String(r['鄉鎮市區'] || ''),
      brand: String(r['品牌'] || '').trim(),   // 空白＝不算任何品牌
      ig: String(r.Instagram || '').trim(),
      lat: parseFloat(r.lat),
      lng: parseFloat(r.lng),
      active: r['營業狀態'] === '營業中' && !rzIsUpcoming(r, now),
    };
    s.key = rzNorm(s.name);
    byId[id] = s;
    if (s.active) list.push(s);
  });
  return { byId: byId, list: list };
}
// 玩家能選的店＝營業中的店；答案一定放進去（萬一當天才改成歇業，題目照樣猜得到）
function rzPlayableList(shops, answerId) {
  var a = shops.byId[answerId];
  return a && !a.active ? shops.list.concat([a]) : shops.list;
}
// 輸入任一段店名；開頭就對上的排前面，最多 limit 筆（規格 8 筆）
function rzSearch(list, query, limit) {
  var q = rzNorm(query);
  if (!q) return [];
  var head = [], rest = [];
  list.forEach(function (s) {
    var i = s.key.indexOf(q);
    if (i === 0) head.push(s);
    else if (i > 0) rest.push(s);
  });
  return head.concat(rest).slice(0, limit || 8);
}

// ── 遊戲 ──
function rzKm(a, b) {
  if (![a.lat, a.lng, b.lat, b.lng].every(Number.isFinite)) return null;
  var rad = Math.PI / 180;
  var dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  var h = Math.pow(Math.sin(dLat / 2), 2)
        + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.pow(Math.sin(dLng / 2), 2);
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}
// 猜一家店 → RZ_CLUES 的 key。同品牌優先、不另給距離；
// 同鄉鎮市區要縣市也一樣（中山區、東區、北區好幾個縣市都有）
function rzClue(guess, answer) {
  if (guess.id === answer.id) return 'hit';
  if (guess.brand && guess.brand === answer.brand) return 'brand';
  if (guess.city && guess.city === answer.city) {
    return guess.town && guess.town === answer.town ? 'town' : 'city';
  }
  var km = rzKm(guess, answer);
  return km !== null && km <= RZ_NEAR_KM ? 'near' : 'far';
}
// tries（店家 ID；跳過＝null）→ 每一次的 key
function rzMarks(tries, byId, answer) {
  return tries.map(function (id) {
    return id === null ? 'skip' : rzClue(byId[id] || { id: id }, answer);
  });
}
// 第幾階（1～6）：還沒猜是第 1 階，每猜錯或跳過一次多一階
function rzStage(used) { return Math.max(1, Math.min(used + 1, RZ_MAX_TRIES)); }
// 過關、結束：看 rzMarks() 的結果。猜中照片這家（hit）或同品牌的其他分店（brand）都過關、當場結束（August 2026-12-03 定）。
// 取代只比店家 ID 的 rzSolved／rzOver；換新名字是因為這兩支檔沒有版本參數，新舊混用時寧可出錯，不要悄悄判成沒猜中
function rzPassed(marks) { return marks.indexOf('hit') >= 0 || marks.indexOf('brand') >= 0; }
function rzEnded(marks) { return rzPassed(marks) || marks.length >= RZ_MAX_TRIES; }
// razuru_play_v1 讀進來整理：只留店家 ID（字串）或 null（跳過），最多 6 次
function rzCleanTries(tries) {
  return (Array.isArray(tries) ? tries : [])
    .filter(function (t) { return t === null || (typeof t === 'string' && t !== ''); })
    .slice(0, RZ_MAX_TRIES);
}
// ── 3×3 拼圖（2026-12-01 起取代馬賽克；daily-puzzle-system.md §三、puzzle-schema.md §一）──
// 照片正中央的正方形切成 3×3 共 9 塊，位置 0～8：0＝左上、1＝上中、2＝右上 … 8＝右下（檔案 t0～t8）。
// 每題的順序由亂數種子 tiles.seed 決定：同一個 seed 永遠同一個結果，所有人看到的一樣；建題、審題「指定第 1 塊」＝換 seed。
//   第 1 階：order[0] 一塊滿版
//   第 2 階：order[0..3] 排成 2×2
//   第 3 階：9 塊打亂，order[k] 放在 RZ_S3_SLOTS[k]（第 2 階那 4 塊縮到左上 2×2，新的 5 塊補右邊一排和最下面一排），每塊都不在原位
//   第 4 階：十字 5 塊（第 2／4／5／6／8 格）歸位、加綠框；四個角放在 corner[p]，四個角互相錯開
//   第 5 階：9 塊全部歸位，拼成沒有間隔的正方形
//   第 6 階：完整照片 s4
// 後台 admin-bundle.js §19 另有一份同樣的算法（後台和網站分開部署），測試比對 1 萬個 seed 結果一樣
var RZ_TILE_KEYS = ['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7', 't8'];
var RZ_CROSS = [1, 3, 4, 5, 7];
var RZ_CORNERS = [0, 2, 6, 8];
var RZ_S3_SLOTS = [0, 1, 3, 4, 2, 5, 6, 7, 8];
var RZ_SEED_MAX = 2147483647;   // firestore.rules validPuzzleTiles 同一個範圍
var RZ_TILE_PX = 600;           // 每塊最大幾 px（從原圖切；August 2026-12-01 定，手機看第 1 階覺得糊再加大）
var RZ_TILE_MIN_PX = 300;       // 小於這個，建題工具提醒「第 1 階會糊」

// 亂數種子：整數 0～RZ_SEED_MAX；其他一律當成沒有（null）
function rzSeed(v) { return Number.isInteger(v) && v >= 0 && v <= RZ_SEED_MAX ? v : null; }
// 新的種子（建題；指定第 1 塊時一直抽到第 1 塊對了為止）
function rzNewSeed() { return Math.floor(Math.random() * (RZ_SEED_MAX + 1)); }
// 種子 → 0～1 的亂數（mulberry32，同混淆金鑰流）
function rzSeededRand(seed) {
  var a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) | 0;
    var t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
// 種子 → { order: 9 塊出現的順序, corner: { 角的位置: 第 4 階放在哪一格 } }。
// 洗到符合條件為止（平均洗 3 次左右）；萬一 100 次都不行（實際上不會）改用固定的錯開法，保證一定有結果
function rzDeal(seed) {
  var rand = rzSeededRand(rzSeed(seed) || 0);
  var order = null, cor = null, i, x;
  for (i = 0; i < 100 && !order; i++) {
    x = rzShuffle([0, 1, 2, 3, 4, 5, 6, 7, 8], rand);
    if (x.every(function (p, k) { return p !== RZ_S3_SLOTS[k]; })) order = x;
  }
  if (!order) order = RZ_S3_SLOTS.map(function (_, k) { return RZ_S3_SLOTS[(k + 1) % 9]; });
  for (i = 0; i < 100 && !cor; i++) {
    x = rzShuffle(RZ_CORNERS.slice(), rand);
    if (x.every(function (p, k) { return p !== RZ_CORNERS[k]; })) cor = x;
  }
  if (!cor) cor = RZ_CORNERS.map(function (_, k) { return RZ_CORNERS[(k + 1) % 4]; });
  var corner = {};
  RZ_CORNERS.forEach(function (p, k) { corner[p] = cor[k]; });
  return { order: order, corner: corner };
}
// 第 n 階（1～6）畫面上有哪幾塊、各放第幾格（不含動畫；中途回來、後台預覽、建題預覽都用這個）
//   grid：1＝一塊滿版、2＝2×2、3＝3×3（塊間留白）、'square'＝拼好的正方形（沒有間隔）、'full'＝完整照片
//   pieces：[{ p: 哪一塊（0～8）, slot: 第幾格（從 0 起，左到右、上到下）, ok: 第 4 階歸位、要加綠框 }]
function rzStageLayout(deal, n) {
  var o = deal.order, all = [0, 1, 2, 3, 4, 5, 6, 7, 8];
  var at = function (p, slot, ok) { return { p: p, slot: slot, ok: !!ok }; };
  if (n <= 1) return { grid: 1, pieces: [at(o[0], 0)] };
  if (n === 2) return { grid: 2, pieces: o.slice(0, 4).map(function (p, i) { return at(p, i); }) };
  if (n === 3) return { grid: 3, pieces: o.map(function (p, k) { return at(p, RZ_S3_SLOTS[k]); }) };
  if (n === 4) {
    return { grid: 3, pieces: all.map(function (p) {
      var ok = RZ_CROSS.indexOf(p) >= 0;
      return at(p, ok ? p : deal.corner[p], ok);
    }) };
  }
  if (n === 5) return { grid: 'square', pieces: all.map(function (p) { return at(p, p); }) };
  return { grid: 'full', pieces: [] };
}
// 第 n 階畫面要用到哪幾張照片（檔案 key）：第 1 階 1 塊、第 2 階 4 塊、第 3～5 階 9 塊、第 6 階只要完整照片 s4。
// 遊戲一階一階載：只載這一階要的，再預載下一階的（猜錯時馬上換得過去），所以第 1 階最多拿得到 4 塊、完整照片到第 5 階才載
function rzStageFiles(deal, n) {
  if (n >= 6) return ['s4'];
  var o = deal.order;
  return (n <= 1 ? o.slice(0, 1) : n === 2 ? o.slice(0, 4) : o.slice()).map(function (p) { return RZ_TILE_KEYS[p]; });
}
// 第 6 階完整照片在框裡的位置：寬 F（太高就縮到 maxH，左右置中），回傳 { left, w, h } 和 from（transform）：
// 放大到「正中央的正方形剛好填滿 F×F 框」的樣子（＝第 5 階的畫面），從這裡拉遠到 none。照片 iw×ih 是原始大小（比例就好）
function rzFullBox(F, iw, ih, maxH) {
  var w = F, h = F * ih / iw;
  if (maxH && h > maxH) { h = maxH; w = h * iw / ih; }
  var left = (F - w) / 2, s = Math.min(w, h), k = F / s;
  return { left: left, w: w, h: h,
           from: 'translate(' + (-left - k * (w - s) / 2) + 'px, ' + (-k * (h - s) / 2) + 'px) scale(' + k + ')' };
}
// 切塊範圍：照片 w×h 正中央的正方形（邊長＝短邊），切 3×3；每塊輸出 px（最多 maxPx，原圖不夠大就用能切的大小）。
// 完整照片 s4 是同一張照片等比縮小，所以第 6 階拉遠時正方形的位置對得上（後台 §19 pzTileGeom 同一套）
function rzTileGeom(w, h, maxPx) {
  var side = Math.min(w, h);
  return { sx: (w - side) / 2, sy: (h - side) / 2, side: side,
           px: Math.max(1, Math.min(maxPx || RZ_TILE_PX, Math.floor(side / 3))) };
}
// 照片網址 { s4, t0～t8 }：缺的補空字串（遊戲、練習、題組都用這個格式）
function rzImgOf(urls) {
  var out = {};
  RZ_FILES.forEach(function (k) { out[k] = String((urls && urls[k]) || ''); });
  return out;
}

// 分享文字（daily-puzzle-system.md §三「分享」）：不放照片、店名、分類。試玩日沒有題號
// label：開頭換成別的字（練習模式傳「練習」；2026-12-01）
function rzShareText(number, marks, solved, label) {
  var head = (label ? 'Razuru ' + label : number ? 'Razuru #' + number : 'Razuru 試玩') + '　'
           + (solved ? marks.length : 'X') + '/' + RZ_MAX_TRIES;
  return head + '\n' + marks.map(function (k) { return RZ_CLUES[k].emoji; }).join('') + '\n' + RZ_SHARE_URL;
}

// ── 成績（puzzle-schema.md §一 4.、§四）──
// results：{ "12": { n: 3, solved: true, m: 'brand', p: '題目代號' } }，key＝題號、n＝用掉幾次（含跳過）。試玩日沒有題號，不記
// m、p 給年度積分用（2026-12-03 加；當天沒記，之後補不回來）：
//   m  過關、而且這題有其他營業中的同品牌分店才記：'shop'＝猜中照片這家、'brand'＝猜中同品牌的其他分店
//   p  題目代號（同一題重出，一年只算第一次）。沒猜中也記，因為答案已經公布；跨日沒玩完的不記，答案沒公布
// t（2027-01-02 加）：依順序猜了哪幾家（店家 ID；跳過＝null，同 razuru_play_v1 的 tries）。在別台裝置打開時，用它畫出一樣的結束畫面；
//   帳號上只留最後一題的（rzStatsDoc）；跨日沒玩完的不記，2027-01-02 以前的成績也沒有
var RZ_PUZZLE_ID = /^[A-Za-z0-9_-]{1,40}$/;
function rzEmptyStats() {
  return { results: {}, streak: 0, maxStreak: 0, playStreak: 0, maxPlayStreak: 0, lastSolved: null, lastPlayed: null };
}
function rzCount(v) { return Number.isInteger(v) && v > 0 ? v : 0; }
function rzNo(v) { return Number.isInteger(v) && v > 0 ? v : null; }
// 這題有沒有「分店」：清單裡有另一家店跟答案同品牌（清單只有營業中的店；品牌空白＝沒有）
function rzHasBranch(answer, list) {
  return !!answer.brand && list.some(function (s) { return s.id !== answer.id && s.brand === answer.brand; });
}
// 照片網址 → 題目代號：路徑是 puzzles/{puzzleId}/檔名（puzzle-schema.md §二），網址裡的斜線是 %2F；認不出來回空字串
function rzPuzzleIdOf(url) {
  var m = /\/o\/puzzles%2F([^%/?]+)%2F/.exec(String(url || ''));
  return m && RZ_PUZZLE_ID.test(m[1]) ? m[1] : '';
}
// 這一題玩完要多記的 m、p（沒有就不放那一欄）
function rzResultExtra(marks, answer, list, img) {
  var out = {}, p = rzPuzzleIdOf(img && img.s4);
  if (rzPassed(marks) && rzHasBranch(answer, list)) out.m = marks.indexOf('hit') >= 0 ? 'shop' : 'brand';
  if (p) out.p = p;
  return out;
}
// 一題的成績；m、p、t 格式不對就不留（m 只有過關才有意義；t 要跟次數對得上）
function rzResult(n, solved, extra) {
  var out = { n: n, solved: solved };
  if (solved && extra && (extra.m === 'shop' || extra.m === 'brand')) out.m = extra.m;
  if (extra && typeof extra.p === 'string' && RZ_PUZZLE_ID.test(extra.p)) out.p = extra.p;
  var t = rzCleanTries(extra && extra.t);
  if (t.length && t.length === n) out.t = t;
  return out;
}
// localStorage 可能被改壞；一律整理過再用
function rzCleanResults(obj) {
  var out = {};
  if (!obj || typeof obj !== 'object') return out;
  Object.keys(obj).forEach(function (k) {
    var no = Number(k), r = obj[k];
    if (!Number.isInteger(no) || no < 1 || !r || typeof r !== 'object') return;
    var n = Number(r.n);
    out[no] = rzResult(Number.isInteger(n) && n >= 1 && n <= RZ_MAX_TRIES ? n : RZ_MAX_TRIES, r.solved === true, r);
  });
  return out;
}
function rzCapResults(results) {
  var keys = Object.keys(results).map(Number).sort(function (a, b) { return b - a; });
  if (keys.length <= RZ_MAX_RESULTS) return results;
  var out = {};
  keys.slice(0, RZ_MAX_RESULTS).forEach(function (k) { out[k] = results[k]; });   // 留最新的
  return out;
}
function rzCleanStats(obj) {
  if (!obj || typeof obj !== 'object') return null;
  var s = rzEmptyStats();
  s.results = rzCapResults(rzCleanResults(obj.results));
  ['streak', 'maxStreak', 'playStreak', 'maxPlayStreak'].forEach(function (k) { s[k] = rzCount(obj[k]); });
  s.lastSolved = rzNo(obj.lastSolved);
  s.lastPlayed = rzNo(obj.lastPlayed);
  return s;
}
// 記一題；同一題已經有了（別台裝置先玩過）就不蓋。extra＝rzResultExtra 的 m、p（選填）
function rzWithResult(results, number, n, solved, extra) {
  if (!number || results[number]) return results;
  var out = Object.assign({}, results);
  out[number] = rzResult(n, !!solved, extra);
  return out;
}
// 登入時合併這台裝置的成績：同一題兩邊都有，以帳號上的為準
function rzMergeResults(account, device) {
  return rzCapResults(Object.assign({}, rzCleanResults(device), rzCleanResults(account)));
}
// 作廢的題號（meta/puzzleSettings.voidNumbers；2026-12-04，annual-points-system.md T2）：題目出問題（答案標錯、系統故障、
// 出題那天店家已經歇業）由理事會決議作廢，下架的日子也自動算作廢——那天所有人不算分、不算遊玩，連勝、連續遊玩跳過不中斷。
// 回傳題號的 Set（只收正整數）；設定讀不到時是空的
function rzVoidSet(settings) {
  var out = new Set();
  var arr = settings && Array.isArray(settings.voidNumbers) ? settings.voidNumbers : [];
  arr.forEach(function (n) { if (Number.isInteger(n) && n > 0) out.add(n); });
  return out;
}
// 連勝、連續遊玩：從最後一題往回數。沒題目的日子（休息日、已下架）跳過、不中斷。
// 那天有沒有題目要讀 puzzleDays 才知道，交給 isRest(題號)（async，true＝沒題目）；
// 最多問 RZ_REST_LOOKBACK 次，問完還沒斷就停在那裡。prev：沿用舊的最高紀錄（不回頭重算，作廢只會讓連勝接起來、不會變少）
// voids：作廢的題號（rzVoidSet）——就算有成績也跳過：不算一場、不中斷，也不佔往回問的次數
async function rzComputeStats(results, prev, isRest, voids) {
  var res = rzCapResults(rzCleanResults(results));
  var skip = voids && typeof voids.has === 'function' ? voids : new Set();
  var out = rzEmptyStats();
  out.results = res;
  out.maxStreak = rzCount(prev && prev.maxStreak);
  out.maxPlayStreak = rzCount(prev && prev.maxPlayStreak);
  var nums = Object.keys(res).map(Number);
  if (!nums.length) return out;
  var last = Math.max.apply(null, nums);
  var play = 0, win = 0, winOpen = true, asked = 0;
  for (var n = last; n >= 1; n--) {
    if (skip.has(n)) continue;
    var r = res[n];
    if (r) {
      play++;
      if (winOpen) { if (r.solved) win++; else winOpen = false; }
      continue;
    }
    if (asked >= RZ_REST_LOOKBACK) break;
    asked++;
    if (!(await isRest(n))) break;
  }
  var solvedNums = nums.filter(function (k) { return res[k].solved; });
  out.streak = win;
  out.playStreak = play;
  out.maxStreak = Math.max(out.maxStreak, win);
  out.maxPlayStreak = Math.max(out.maxPlayStreak, play);
  out.lastPlayed = last;
  out.lastSolved = solvedNums.length ? Math.max.apply(null, solvedNums) : null;
  return out;
}
// 寫進 puzzleResults/{uid} 的欄位（＝firestore.rules validPuzzleResults 的白名單；updatedAt 由 js/razuru.js 加伺服器時間）
// t 只留最後一題的：在別台打開今天這題才用得到，每題都留的話文件和索引會一直變大
function rzStatsDoc(s) {
  var results = Object.assign({}, s.results);
  Object.keys(results).forEach(function (k) {
    var r = results[k];
    if (r.t && Number(k) !== s.lastPlayed) results[k] = rzResult(r.n, r.solved, { m: r.m, p: r.p });
  });
  return {
    results: results, streak: s.streak, maxStreak: s.maxStreak,
    playStreak: s.playStreak, maxPlayStreak: s.maxPlayStreak,
    lastSolved: s.lastSolved, lastPlayed: s.lastPlayed,
  };
}
// razuru_play_v1（進行中這一題）過了一天：有猜過、沒結束的正式題 → 回 { day, number, n }，
// 由 js/razuru.js 記成沒猜中（連勝歸零、連續遊玩照算）；不用補記回 null
function rzStaleUnfinished(play, today) {
  if (!play || typeof play !== 'object' || play.day === today || play.done) return null;
  var tries = rzCleanTries(play.tries);
  if (!rzNo(play.number) || !tries.length) return null;
  return { day: String(play.day || ''), number: play.number, n: tries.length };
}
// 同上，但那題玩完了、成績還沒存好就關掉（在 App 裡的瀏覽器玩完直接關、網路慢；2027-01-02）→ 回 { number, n, solved, extra } 補存；
// 已經存好（saved）、試玩日、舊格式（沒有 solved）回 null
function rzStaleDone(play, today) {
  if (!play || typeof play !== 'object' || play.day === today || !play.done || play.saved || typeof play.solved !== 'boolean') return null;
  var tries = rzCleanTries(play.tries);
  if (!rzNo(play.number) || !tries.length) return null;
  return { number: play.number, n: tries.length, solved: play.solved, extra: { m: play.m, p: play.p, t: tries } };
}

// ── 練習模式（finder.html?page=razuru&practice，只有 admin；2026-12-01）──
// 直接拿題庫（puzzles 文件）的題目來玩，不經排程、不混淆，所以要照排程函式 functions/razuru-core.js 同一套規則轉：
// 測試逐項比對 buildDay 解出來的內容、unplayable、nameLength
// 每題的照片（同 razuru-core.js FILES）：s4＝完整照片（沿用舊名）、t0～t8＝9 塊。2026-12-01 以前的 s1～s3 馬賽克不用了
var RZ_FILES = ['s4'].concat(RZ_TILE_KEYS);

// 店名字數：完整店名（含分店名）、不算空白（同 razuru-core.js nameLength）
function rzNameLength(name) {
  return Array.from(String(name || '').replace(/\s+/g, '')).length;
}

// 能不能拿來練習：已通過、10 張照片都有、有順序種子、店家營業中（同 razuru-core.js unplayable 回傳 null 的條件）。
// 只差一點：還沒開幕的店（營業中＋開幕日在未來）排程函式算能出，這裡不拿來練（建題工具本來就選不到還沒開幕的店）
function rzPracticeable(p, shops) {
  if (!p || p.status !== 'approved' || !p.files) return false;
  if (!RZ_FILES.every(function (k) { return typeof p.files[k] === 'string' && p.files[k]; })) return false;
  if (rzSeed(p.tiles && p.tiles.seed) === null) return false;
  var s = shops.byId[p.shopId];
  return !!(s && s.active);
}

// 題目的順序種子：題庫的題目在 tiles.seed，幹部題組的一題在 seed
function rzSeedOf(p) { return rzSeed(p && p.tiles ? p.tiles.seed : p && p.seed); }

// 題庫的題目 → 遊戲用的題目（格式同 js/razuru.js 的 decodeDay；練習沒有題號）。urls：{ s4、t0～t8: 下載網址 }
// 幹部練習題組的一題（rzPracticeItem 產生的）也能直接丟進來：credit 已經是公開署名或 null
function rzPracticeDay(p, shop, urls) {
  return {
    answerId: String(p.shopId),
    number: null,
    category: String(p.category || 'other'),
    img: rzImgOf(urls),
    seed: rzSeedOf(p),
    hints: { city: String(shop.city || ''), district: String(shop.town || ''), nameLength: rzNameLength(shop.name) },
    credit: rzPublicCredit(p.credit),
    revealNote: String(p.revealNote || '')
  };
}

// 公開署名：匿名或沒有名字就是 null（同 razuru-core.js buildDay）
function rzPublicCredit(c) {
  return c && !c.anonymous && c.name ? { name: String(c.name), link: String(c.link || '') } : null;
}

// 洗牌（Fisher–Yates，原地打亂、回傳同一個陣列）；rand 平常傳 Math.random，測試傳固定的
function rzShuffle(arr, rand) {
  for (var i = arr.length - 1; i > 0; i--) {
    var j = Math.floor(rand() * (i + 1));
    var t = arr[i]; arr[i] = arr[j]; arr[j] = t;
  }
  return arr;
}

// ── 幹部練習題組（puzzlePractice/current；2026-12-01）──
// admin 在練習模式從題庫產生、幹部以上讀來練習（題庫本身只有 admin 和出題者讀得到）。
// 一題只留遊戲要用的欄位：不放出題者帳號（createdBy）、匿名者本名、人物照同意紀錄（consent）、審核紀錄
var RZ_PRACTICE_MAX_BYTES = 900000;   // Firestore 一份文件上限 1 MiB，留點空間

// 題庫的題目 → 題組的一題。urls：{ s4、t0～t8: 下載網址 }（admin 用 Storage SDK 拿的；網址帶 token，幹部不用 Storage 權限）
function rzPracticeItem(p, urls) {
  return {
    id: String(p.id),
    shopId: String(p.shopId),
    category: String(p.category || 'other'),
    img: rzImgOf(urls),
    seed: rzSeedOf(p),
    credit: rzPublicCredit(p.credit),
    revealNote: String(p.revealNote || '')
  };
}

// 題組的一題現在能不能練：店家現在還營業中（題組產生後才歇業的跳過）、10 張照片網址都是 https、有順序種子。
// 2026-12-01 以前產生的題組（s1～s4、沒有 seed）一律不能練，要回 admin 練習模式按「更新幹部題組」
function rzPracticeItemOk(it, shops) {
  if (!it || typeof it.id !== 'string' || !it.img) return false;
  if (!RZ_FILES.every(function (k) { return /^https:\/\//.test(String(it.img[k] || '')); })) return false;
  if (rzSeed(it.seed) === null) return false;
  var s = shops.byId[it.shopId];
  return !!(s && s.active);
}

// 題庫比對碼：能練的題目（ID、店家、分類、照片檔名、順序種子、公開署名、公布備註）排序後算 FNV-1a，格式「題數-8 位 16 進位」。
// admin 畫面比對「題組產生時」和「現在」的比對碼，不一樣就提示要更新（通過新題、下架、重抽、用原圖重做、店家歇業、改署名都會變）
function rzPracticeSig(list) {
  var rows = list.map(function (p) {
    return JSON.stringify([String(p.id), String(p.shopId), String(p.category || 'other'),
      RZ_FILES.map(function (k) { return String((p.files || {})[k] || ''); }), rzSeedOf(p),
      rzPublicCredit(p.credit), String(p.revealNote || '')]);
  }).sort();
  var s = rows.join('\n'), h = 0x811c9dc5;
  for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return list.length + '-' + ('0000000' + h.toString(16)).slice(-8);
}

// 寫進 puzzlePractice/current 的內容（updatedAt 由 js/razuru.js 加伺服器時間）；欄位要跟 firestore.rules 的白名單一致（測試比對）
function rzPracticeSetDoc(items, sig) {
  return { items: items, count: items.length, sig: String(sig || '') };
}
