// ── puzzle-core.js ───────────────────────────────────────────────────────────
// Razuru 每日拉麵猜謎（遊戲頁 puzzle.html）的計算核心：不碰畫面、不讀 Firestore，給資料 → 算結果。
// 畫面、登入、讀寫在 js/puzzle.js。2026-11-30 第五段新增。
// 規格：ramen-finder-notes/daily-puzzle-system.md §三（玩法）、puzzle-schema.md §一、§四、§五（混淆）
// 測試：ramen-finder-notes/tests/razuru-puzzle.test.js（node --test，不用裝套件）
// 提供全域常數：RZ_MAX_TRIES, RZ_CLUES, RZ_CATEGORY_LABELS
// 提供全域函式：
//   日期  rzTwDay, rzAddDays, rzDiffDays, rzDayOfNumber, rzMsToNextDay, rzDayLabel
//   混淆  rzDecode
//   店家  rzShopsFromData, rzPlayableList, rzSearch
//   遊戲  rzClue, rzMarks, rzStage, rzImageKey, rzSolved, rzOver, rzCleanTries, rzShareText
//   練習  rzNameLength, rzPracticeable, rzPracticeDay, rzShuffle（練習模式 puzzle.html?practice，2026-12-01）
//   題組  rzPublicCredit, rzPracticeItem, rzPracticeItemOk, rzPracticeSig, rzPracticeSetDoc（幹部練習題組 puzzlePractice/current）
//   成績  rzEmptyStats, rzCleanStats, rzWithResult, rzMergeResults, rzComputeStats, rzStatsDoc, rzStaleUnfinished

var RZ_MAX_TRIES = 6;
var RZ_NEAR_KM = 50;          // 🟧：不同縣市、直線 50 公里內
var RZ_REST_LOOKBACK = 7;     // 算連勝時最多讀幾天的題目，確認那天是不是沒題目
var RZ_MAX_RESULTS = 5000;    // firestore.rules：results 最多 5000 筆
var RZ_SHARE_URL = 'https://www.taiwanramen.org/puzzle.html?utm_source=share';

// 每一次猜測的結果；分享格子用同一套。⏭️ 加了 FE0F，各平台才會畫成 emoji
var RZ_CLUES = {
  hit:   { emoji: '✅', text: '猜中了' },
  brand: { emoji: '🟦', text: '同品牌，但不是這家分店' },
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
// 第 1～3 階是馬賽克 s1～s3，第 4 階起是清晰照片 s4
function rzImageKey(stage) { return stage >= 4 ? 's4' : 's' + stage; }
function rzSolved(tries, answerId) { return tries.indexOf(answerId) >= 0; }
function rzOver(tries, answerId) { return rzSolved(tries, answerId) || tries.length >= RZ_MAX_TRIES; }
// razuru_play_v1 讀進來整理：只留店家 ID（字串）或 null（跳過），最多 6 次
function rzCleanTries(tries) {
  return (Array.isArray(tries) ? tries : [])
    .filter(function (t) { return t === null || (typeof t === 'string' && t !== ''); })
    .slice(0, RZ_MAX_TRIES);
}
// 分享文字（daily-puzzle-system.md §三「分享」）：不放照片、店名、分類。試玩日沒有題號
// label：開頭換成別的字（練習模式傳「練習」；2026-12-01）
function rzShareText(number, marks, solved, label) {
  var head = (label ? 'Razuru ' + label : number ? 'Razuru #' + number : 'Razuru 試玩') + '　'
           + (solved ? marks.length : 'X') + '/' + RZ_MAX_TRIES;
  return head + '\n' + marks.map(function (k) { return RZ_CLUES[k].emoji; }).join('') + '\n' + RZ_SHARE_URL;
}

// ── 成績（puzzle-schema.md §一 4.、§四）──
// results：{ "12": { n: 3, solved: true } }，key＝題號、n＝用掉幾次（含跳過）。試玩日沒有題號，不記
function rzEmptyStats() {
  return { results: {}, streak: 0, maxStreak: 0, playStreak: 0, maxPlayStreak: 0, lastSolved: null, lastPlayed: null };
}
function rzCount(v) { return Number.isInteger(v) && v > 0 ? v : 0; }
function rzNo(v) { return Number.isInteger(v) && v > 0 ? v : null; }
// localStorage 可能被改壞；一律整理過再用
function rzCleanResults(obj) {
  var out = {};
  if (!obj || typeof obj !== 'object') return out;
  Object.keys(obj).forEach(function (k) {
    var no = Number(k), r = obj[k];
    if (!Number.isInteger(no) || no < 1 || !r || typeof r !== 'object') return;
    var n = Number(r.n);
    out[no] = { n: Number.isInteger(n) && n >= 1 && n <= RZ_MAX_TRIES ? n : RZ_MAX_TRIES, solved: r.solved === true };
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
// 記一題；同一題已經有了（別台裝置先玩過）就不蓋
function rzWithResult(results, number, n, solved) {
  if (!number || results[number]) return results;
  var out = Object.assign({}, results);
  out[number] = { n: n, solved: !!solved };
  return out;
}
// 登入時合併這台裝置的成績：同一題兩邊都有，以帳號上的為準
function rzMergeResults(account, device) {
  return rzCapResults(Object.assign({}, rzCleanResults(device), rzCleanResults(account)));
}
// 連勝、連續遊玩：從最後一題往回數。沒題目的日子（休息日、已下架）跳過、不中斷。
// 那天有沒有題目要讀 puzzleDays 才知道，交給 isRest(題號)（async，true＝沒題目）；
// 最多問 RZ_REST_LOOKBACK 次，問完還沒斷就停在那裡。prev：沿用舊的最高紀錄
async function rzComputeStats(results, prev, isRest) {
  var res = rzCapResults(rzCleanResults(results));
  var out = rzEmptyStats();
  out.results = res;
  out.maxStreak = rzCount(prev && prev.maxStreak);
  out.maxPlayStreak = rzCount(prev && prev.maxPlayStreak);
  var nums = Object.keys(res).map(Number);
  if (!nums.length) return out;
  var last = Math.max.apply(null, nums);
  var play = 0, win = 0, winOpen = true, asked = 0;
  for (var n = last; n >= 1; n--) {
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
// 寫進 puzzleResults/{uid} 的欄位（＝firestore.rules validPuzzleResults 的白名單；updatedAt 由 puzzle.js 加伺服器時間）
function rzStatsDoc(s) {
  return {
    results: s.results, streak: s.streak, maxStreak: s.maxStreak,
    playStreak: s.playStreak, maxPlayStreak: s.maxPlayStreak,
    lastSolved: s.lastSolved, lastPlayed: s.lastPlayed,
  };
}
// razuru_play_v1（進行中這一題）過了一天：有猜過、沒結束的正式題 → 回 { day, number, n }，
// 由 puzzle.js 記成沒猜中（連勝歸零、連續遊玩照算）；不用補記回 null
function rzStaleUnfinished(play, today) {
  if (!play || typeof play !== 'object' || play.day === today || play.done) return null;
  var tries = rzCleanTries(play.tries);
  if (!rzNo(play.number) || !tries.length) return null;
  return { day: String(play.day || ''), number: play.number, n: tries.length };
}

// ── 練習模式（puzzle.html?practice，只有 admin；2026-12-01）──
// 直接拿題庫（puzzles 文件）的題目來玩，不經排程、不混淆，所以要照排程函式 functions/razuru-core.js 同一套規則轉：
// 測試逐項比對 buildDay 解出來的內容、unplayable、nameLength
var RZ_FILES = ['s1', 's2', 's3', 's4'];

// 店名字數：完整店名（含分店名）、不算空白（同 razuru-core.js nameLength）
function rzNameLength(name) {
  return Array.from(String(name || '').replace(/\s+/g, '')).length;
}

// 能不能拿來練習：已通過、4 張照片都有、店家營業中（同 razuru-core.js unplayable 回傳 null 的條件）。
// 只差一點：還沒開幕的店（營業中＋開幕日在未來）排程函式算能出，這裡不拿來練（建題工具本來就選不到還沒開幕的店）
function rzPracticeable(p, shops) {
  if (!p || p.status !== 'approved' || !p.files) return false;
  if (!RZ_FILES.every(function (k) { return typeof p.files[k] === 'string' && p.files[k]; })) return false;
  var s = shops.byId[p.shopId];
  return !!(s && s.active);
}

// 題庫的題目 → 遊戲用的題目（格式同 puzzle.js decodeDay；練習沒有題號）。urls：{ s1～s4: 下載網址 }
// 幹部練習題組的一題（rzPracticeItem 產生的）也能直接丟進來：credit 已經是公開署名或 null
function rzPracticeDay(p, shop, urls) {
  return {
    answerId: String(p.shopId),
    number: null,
    category: String(p.category || 'other'),
    img: { s1: String(urls.s1 || ''), s2: String(urls.s2 || ''), s3: String(urls.s3 || ''), s4: String(urls.s4 || '') },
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

// 題庫的題目 → 題組的一題。urls：{ s1～s4: 下載網址 }（admin 用 Storage SDK 拿的；網址帶 token，幹部不用 Storage 權限）
function rzPracticeItem(p, urls) {
  return {
    id: String(p.id),
    shopId: String(p.shopId),
    category: String(p.category || 'other'),
    img: { s1: String(urls.s1 || ''), s2: String(urls.s2 || ''), s3: String(urls.s3 || ''), s4: String(urls.s4 || '') },
    credit: rzPublicCredit(p.credit),
    revealNote: String(p.revealNote || '')
  };
}

// 題組的一題現在能不能練：店家現在還營業中（題組產生後才歇業的跳過）、4 張照片網址都是 https
function rzPracticeItemOk(it, shops) {
  if (!it || typeof it.id !== 'string' || !it.img) return false;
  if (!RZ_FILES.every(function (k) { return /^https:\/\//.test(String(it.img[k] || '')); })) return false;
  var s = shops.byId[it.shopId];
  return !!(s && s.active);
}

// 題庫比對碼：能練的題目（ID、店家、分類、照片檔名、公開署名、公布備註）排序後算 FNV-1a，格式「題數-8 位 16 進位」。
// admin 畫面比對「題組產生時」和「現在」的比對碼，不一樣就提示要更新（通過新題、下架、重調馬賽克、店家歇業、改署名都會變）
function rzPracticeSig(list) {
  var rows = list.map(function (p) {
    return JSON.stringify([String(p.id), String(p.shopId), String(p.category || 'other'),
      RZ_FILES.map(function (k) { return String((p.files || {})[k] || ''); }),
      rzPublicCredit(p.credit), String(p.revealNote || '')]);
  }).sort();
  var s = rows.join('\n'), h = 0x811c9dc5;
  for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return list.length + '-' + ('0000000' + h.toString(16)).slice(-8);
}

// 寫進 puzzlePractice/current 的內容（updatedAt 由 puzzle.js 加伺服器時間）；欄位要跟 firestore.rules 的白名單一致（測試比對）
function rzPracticeSetDoc(items, sig) {
  return { items: items, count: items.length, sig: String(sig || '') };
}
