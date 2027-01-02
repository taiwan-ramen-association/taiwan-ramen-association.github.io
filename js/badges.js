// ── badges.js ────────────────────────────────────────────────────────────────
// 獎章：任務頁標題下方的入口橫幅（#badgeStrip）、全螢幕獎章面板、點獎章看詳細＋設稱號／精選、
//       新獎章慶祝視窗＋底部「任務」紅點＋面板 NEW、分享圖卡預覽（#badgeShare）
// 計算在 js/badge-core.js（與後台「重算等級」共用）、圖卡在 js/badge-card.js；規格見 ramen-finder-notes/achievement-system.md §六、§七
// 依賴全域變數：
//   db, auth, stampMap, ALL_DATA, NON_ACTIVE_DATA, currentDisplayName, BADGE_CARD_THEMES,
//   _chChallenges, _chUserProgress, _chPendingTaskIds, _chProgressUid, _chQuestCheckins, _chQuestUid, _dataLoaded
// 依賴全域函式：
//   badgeMergeConfig, badgeCompute, badgePuzzleStats, badgeTierName, badgeTitleText, badgeAutoFeatured, badgeNewSince, badgePointsAt, badgeCardRender,
//   annualMergeConfig, annualComputeAll, annualYearOfMs（年度積分，2026-12-06；快取裡的舊版 badge-core.js 沒有＝這次不顯示年度積分）,
//   canView, canUse, escapeHtml, showStampToast, showAccessToast, openPrivacyModal, _onDataLoaded, _onBdAnimDone
// 提供全域函式：
//   badgesSetUser, badgesRefresh, badgesOpenPanel, badgesClosePanel, badgesOnAction, badgesAnnualConfig（js/razuru.js 也用）

// 圖示（2026-11-18）：finder.html 有 icHtml（PulsoIcon 圖示表）就畫線條圖示；
// 沒有（快取裡的舊版 finder.html）就照舊用 emoji／字元
function _bdgIc(name, ch, cls) { return typeof icHtml === 'function' ? icHtml(name, cls) : ch; }

// ── 狀態 ────────────────────────────────────────────────────────────────────
let _bdgConfig     = null;    // 合併後的設定（meta/achievementConfig＋預設值）
let _bdgConfigLoad = null;    // 設定讀取中的 Promise（整個 session 只讀一次）
let _bdgUid        = null;
let _bdgUserData   = {};      // users/{uid}：badgeTitle、badgeFeatured、avatarUrl
let _bdgCounts     = null;    // { reviews, menus, crafts, puzzle }：這個帳號的評論數、菜單數、職人確認結果、Razuru 成績
let _bdgCountsSeq  = 0;       // 計數載入序號：只讓最後一次請求寫入
let _bdgResult     = null;    // 最近一次 badgeCompute 的結果
let _bdgShopIdx    = null;    // shopId → data.json 那一列（ALL_DATA＋NON_ACTIVE_DATA，含歇業店）
let _bdgShopIdxN   = -1;
let _bdgMissedOpen = false;   // 面板「錯過的活動」展開中
let _bdgSheetKey   = null;    // 詳細資訊正在看的獎章
let _bdgNew        = new Set(); // 跳過慶祝視窗、還沒打開面板看的獎章 key（存這台裝置；任務鈕紅點＋面板 NEW）
let _bdgNewShown   = null;    // 這次打開面板要標 NEW 的 key（面板關掉前保留，重畫也不會消失）
let _bdgSeenReady  = false;   // 開站後的第一次比對已經等過壽星煙火、新手導覽
let _bdgSeenWait   = false;   // 正在等上面那個時機
let _bdgCompared   = false;   // 這次開網頁比對過了（之後跳的視窗都算自己操作觸發）
let _bdgPopup      = null;    // 慶祝視窗開著時的內容 { kind:'new'|'summary', items:[{ b, from }] }
let _bdgShare      = null;    // 分享圖卡預覽開著時：{ source, fresh, theme, seq, url, file, mode }
let _bdgAnnualCfg  = null;    // 年度積分設定（meta/annualConfig 合併後；讀成功才有，整個 session 讀一次）
let _bdgAnnualLoad = null;    // 年度積分設定讀取中的 Promise（讀完就清掉：失敗的下次再讀）
let _bdgAnnual     = null;    // 最近一次算的年度積分：annualComputeAll 的結果＋ready（資料到齊）；null＝沒有（沒登入、設定讀不到）

const BDG_FEATURED_MAX = 6;
const BDG_CARD_FILE    = 'taiwan-ramen-badges.png';
const BDG_THEME_KEY    = 'bdgCardTheme';   // 圖卡配色存這台裝置（上次選的）

// ── 資料 ────────────────────────────────────────────────────────────────────
// 登入後由 auth.js 呼叫（踩點載入之後）；登出傳 null
function badgesSetUser(uid, data) {
  if ((uid || null) !== _bdgUid) { _bdgCounts = null; _bdgCountsSeq++; _bdgCloseShare(); }
  _bdgUid = uid || null;
  _bdgUserData = data || {};
  _bdgNew = new Set(_bdgLoadNew());
  _bdgRenderNavDot();
}

function _bdgLoadConfig() {
  if (_bdgConfig) return Promise.resolve(_bdgConfig);
  if (!_bdgConfigLoad) {
    _bdgConfigLoad = db.collection('meta').doc('achievementConfig').get()
      .then(s => (s.exists ? s.data() : null))
      .catch(e => { console.warn('[badges] 設定讀取失敗，改用預設值', e); return null; })
      .then(remote => (_bdgConfig = badgeMergeConfig(remote)));
  }
  return _bdgConfigLoad;
}

// 年度積分設定（2026-12-06，annual-points-system.md §四 T8）：存了＝公布。登入的人才讀（年度積分只有本人看得到）；
// 讀成功一次就記住（同 achievementConfig），讀不到回 null、下次再讀。Razuru「這題今年算過了」也用這份（js/razuru.js）。
// 快取裡的舊版 badge-core.js 沒有年度積分的函式 → 回 null（這次不顯示）
function badgesAnnualConfig() {
  if (_bdgAnnualCfg) return Promise.resolve(_bdgAnnualCfg);
  if (typeof annualMergeConfig !== 'function' || typeof annualComputeAll !== 'function') return Promise.resolve(null);
  if (!_bdgAnnualLoad) {
    _bdgAnnualLoad = db.collection('meta').doc('annualConfig').get()
      .then(s => (_bdgAnnualCfg = annualMergeConfig(s.exists ? s.data() : null)))
      .catch(e => { console.warn('[badges] 年度積分設定讀取失敗', e); return null; })
      .then(cfg => { _bdgAnnualLoad = null; return cfg; });
  }
  return _bdgAnnualLoad;
}

// 評論數、菜單數只查到最高門檻為止（limit），超過也不會再升級；職人確認只有勾過「從業過」才查
function _bdgLoadCounts() {
  const uid = _bdgUid, seq = ++_bdgCountsSeq, cfg = _bdgConfig;
  let ok = true;   // 有一份讀取失敗就不比對新獎章（少算的會被記成沒拿到，之後又被當成新的跳出來）
  const maxOf = src => {
    const th = cfg.badges.filter(b => b.source === src).map(b => b.thresholds[b.thresholds.length - 1]);
    return th.length ? Math.max(...th) : 0;
  };
  const countOf = (col, n) => n
    ? db.collection(col).where('uid', '==', uid).limit(n).get().then(s => s.size)
        .catch(e => { ok = false; console.warn('[badges] ' + col + ' 計數失敗', e); return 0; })
    : Promise.resolve(0);
  const hasWork = Object.values(stampMap || {}).some(v => Number(v) === 20);
  const crafts = hasWork
    ? db.collection('craftsmanConfirmations').where('uid', '==', uid).get()
        .then(s => { const m = {}; s.forEach(d => { const x = d.data(); if (x.shopId) m[x.shopId] = x.status; }); return m; })
        .catch(e => { ok = false; console.warn('[badges] 職人確認讀取失敗', e); return {}; })
    : Promise.resolve({});
  // Razuru（2026-12-02）：設定裡有這些來源才讀，沒有就一次都不多讀。連勝、遊玩讀本人的 puzzleResults 1 筆；
  // 出題數用 count 查詢（規則准出題者查自己的題目；SDK 沒有 count 就照評論的做法查到最高門檻為止）
  // 遊玩次數要扣掉作廢的題號（2026-12-04）：有「遊玩」獎章才多讀 meta/puzzleSettings 1 筆；讀不到就照算、不比對新獎章
  // 年度積分（2026-12-06，T8）：先拿設定（badgesAnnualConfig，整個 session 讀一次）；有猜謎的年份也要上面那 2 筆
  // （成績、題號→日期的 launchDate、作廢清單），跟獎章共用、不重複讀。尋寶打卡用 js/challenges.js 讀好的（_bdgAnnualCompute）。
  // 設定讀不到（或快取裡的舊版 badge-core.js）＝這次沒有年度獎章：不比對新獎章
  const has = src => cfg.badges.some(b => b.source === src);
  const puzzle = badgesAnnualConfig().then(annual => {
    const anHas = type => !!annual && Object.values(annual.years).some(y => y.sources.some(s => s.type === type));
    const anPuzzle = anHas('puzzle');
    const settings = (has('puzzle_plays') || anPuzzle)
      ? db.collection('meta').doc('puzzleSettings').get()
          .then(s => (s.exists ? s.data() : {}))
          .catch(e => { ok = false; console.warn('[badges] Razuru 設定讀取失敗', e); return null; })
      : Promise.resolve({});
    const read = (has('puzzle_streak') || has('puzzle_plays') || anPuzzle)
      ? Promise.all([db.collection('puzzleResults').doc(uid).get(), settings])
          .then(([s, st]) => {
            const doc = s.exists ? s.data() : null;
            return { doc, st, stats: badgePuzzleStats(doc, st ? st.voidNumbers : null), ok: !!st };
          })
          .catch(e => { ok = false; console.warn('[badges] Razuru 成績讀取失敗', e); return { doc: null, st: null, stats: badgePuzzleStats(null), ok: false }; })
      : Promise.resolve({ doc: null, st: {}, stats: badgePuzzleStats(null), ok: true });
    return read.then(r => {
      if (!annual) return { stats: r.stats, annual: null };
      const st = r.st || {};
      return { stats: r.stats, annual: {
        cfg: annual, hasPuzzle: anPuzzle, hasQuest: anHas('quest'),
        ok: !anPuzzle || r.ok,   // 有猜謎的話成績、設定都要讀到
        puzzle: { results: (r.doc && r.doc.results) || {}, launchDate: st.launchDate || '', voidNumbers: st.voidNumbers || [] },
      } };
    });
  });
  const madeQ = has('puzzle_made') ? db.collection('puzzles').where('createdBy', '==', uid).where('status', '==', 'approved') : null;
  const made = madeQ
    ? (typeof madeQ.count === 'function'
        ? madeQ.count().get().then(s => Number(s.data().count) || 0)
        : madeQ.limit(maxOf('puzzle_made')).get().then(s => s.size))
        .catch(e => { ok = false; console.warn('[badges] Razuru 出題數讀取失敗', e); return 0; })
    : Promise.resolve(0);
  return Promise.all([countOf('reviews', maxOf('reviews')), countOf('menus', maxOf('menus')), crafts, puzzle, made])
    .then(([reviews, menus, cr, pz, pm]) => {
      if (seq !== _bdgCountsSeq || uid !== _bdgUid) return;   // 換帳號、或有更新的請求
      if (!pz.annual) ok = false;
      const pr = pz.stats;
      _bdgCounts = { reviews, menus, crafts: cr, puzzle: { maxStreak: pr.maxStreak, plays: pr.plays, made: pm }, ok, annual: pz.annual };
      if (typeof renderHomeFeature === 'function') renderHomeFeature();   // 首頁卡片、任務頁橫條的「今天玩過沒」（badgesPuzzleDone）
    });
}

// 今天的 Razuru，帳號上有成績了沒（2027-01-02）：在別台裝置玩完，這台的首頁卡片、任務頁橫條也看得出來（finder.html _rzPlayText）。
// 用上面讀好的成績和上線日，不多讀；沒登入、還沒讀到回 false
function badgesPuzzleDone(day) {
  const p = _bdgUid && _bdgCounts && _bdgCounts.annual && _bdgCounts.annual.puzzle;
  if (!p || !/^\d{4}-\d{2}-\d{2}$/.test(p.launchDate)) return false;
  const no = Math.round((Date.parse(day) - Date.parse(p.launchDate)) / 86400000) + 1;
  return !!(p.results && p.results[no]);
}

function _bdgShopOf(id) {
  const a = (typeof ALL_DATA !== 'undefined' && ALL_DATA) || [];
  const b = (typeof NON_ACTIVE_DATA !== 'undefined' && NON_ACTIVE_DATA) || [];
  if (!_bdgShopIdx || _bdgShopIdxN !== a.length + b.length) {
    _bdgShopIdx = new Map();
    a.concat(b).forEach(s => { if (s && s['ID']) _bdgShopIdx.set(s['ID'], s); });
    _bdgShopIdxN = a.length + b.length;
  }
  return _bdgShopIdx.get(id) || null;
}

function _bdgCompute() {
  const loggedIn = !!_bdgUid;
  const pending = {};
  if (loggedIn && typeof _chPendingTaskIds !== 'undefined' && _chPendingTaskIds) {
    _chPendingTaskIds.forEach(k => { pending[String(k).split('\u0000')[0]] = true; });   // key＝chKey(cid, tid)
  }
  _bdgAnnual = _bdgAnnualCompute();
  _bdgResult = badgeCompute({
    config:     _bdgConfig,
    stamps:     loggedIn ? (stampMap || {}) : {},
    shopOf:     _bdgShopOf,
    challenges: (typeof _chChallenges !== 'undefined' && _chChallenges) || [],
    progress:   loggedIn ? ((typeof _chUserProgress !== 'undefined' && _chUserProgress) || {}) : {},
    pending,
    reviews:    _bdgCounts ? _bdgCounts.reviews : 0,
    menus:      _bdgCounts ? _bdgCounts.menus : 0,
    crafts:     _bdgCounts ? _bdgCounts.crafts : {},
    puzzle:     (_bdgCounts && _bdgCounts.puzzle) || {},
    annual:     _bdgAnnual ? _bdgAnnual.badges : [],
  });
  return _bdgResult;
}

// 本人的尋寶打卡讀到了沒（js/challenges.js；快取裡的舊版 challenges.js 沒有這兩個變數＝沒讀到）
function _bdgQuestReady() {
  return typeof _chQuestUid !== 'undefined' && !!_bdgUid && _chQuestUid === _bdgUid
    && typeof _chQuestCheckins !== 'undefined' && Array.isArray(_chQuestCheckins);
}

// 年度積分（2026-12-06，annual-points-system.md §四 T8）：本人每一年的積分＋年度獎章，跟後台「重算等級」同一套
// （annualComputeAll；警示用戶整個 0 分）。全破看任務頁讀到的活動（active／ended，同後台）。
// 結算過的年份（2026-12-06，T10）用 users/{uid}.annual 存的那筆（登入時 auth.js 讀的 users 文件，不多讀）
// ready＝資料到齊：猜謎讀成功、有尋寶的話打卡也讀到了；沒到齊時面板不顯示分數、不比對新獎章（_bdgCanCompare）
function _bdgAnnualCompute() {
  const a = _bdgUid && _bdgCounts && _bdgCounts.annual;
  if (!a || typeof annualComputeAll !== 'function') return null;
  const questOk = _bdgQuestReady();
  const chs = {};
  ((typeof _chChallenges !== 'undefined' && _chChallenges) || []).forEach(c => { if (c && c.id) chs[c.id] = c; });
  const out = annualComputeAll(a.cfg, {
    warned: _bdgUserData.role === 'warned',
    puzzle: a.puzzle,
    quest:  { checkins: questOk ? _chQuestCheckins : [], challenges: chs },
    settled: _bdgUserData.annual,
  }, _bdgConfig);
  out.ready = a.ok && (!a.hasQuest || questOk);
  return out;
}

// 任務頁每次渲染（renderChallenges）與切到任務頁時呼叫。
// 設定或計數還沒到齊前不畫（避免先顯示 0 枚再跳成 N 枚）；opts.reload＝重查評論／菜單數（開面板時）
function badgesRefresh(opts) {
  const strip = document.getElementById('badgeStrip');
  if (!strip) return;
  if (!canView('badges')) { strip.style.display = 'none'; badgesClosePanel(); _bdgCloseShare(); _bdgRenderNavDot(); return; }
  const reload = !!(opts && opts.reload);
  const ready = () => !!_bdgConfig && (!_bdgUid || !!_bdgCounts);
  if (ready()) _bdgRenderAll();
  if (!ready() || reload) {
    _bdgLoadConfig()
      .then(() => (_bdgUid ? _bdgLoadCounts() : null))
      .then(() => { if (ready()) _bdgRenderAll(); })
      .catch(e => console.warn('[badges] 載入失敗', e));
  }
}

function _bdgRenderAll() {
  _bdgCompute();
  _bdgRenderStrip();
  if (_bdgPanelOpen()) {
    _bdgRenderPanel();
    if (_bdgSheetKey) _bdgOpenDetail(_bdgSheetKey);
  }
  _bdgRenderNavDot();   // featureFlags 晚到時，登入當下藏起來的紅點要補回來
  _bdgCheckNew();
}

// ── 稱號、精選 ───────────────────────────────────────────────────────────────
// badgeTitle＝'<badgeKey>:<級數>'（key 本身可能含冒號，例 ch:2026summer，所以從最後一個冒號切）。
// 級數＝會員掛的那一級，可以比目前低（拿過的每一級都能掛，見 _bdgSetTitleTier）；升級不會自動換
function _bdgTitleOf() {
  const raw = String(_bdgUserData.badgeTitle || '');
  const i = raw.lastIndexOf(':');
  if (i < 0 || !_bdgResult) return null;
  const key = raw.slice(0, i), saved = parseInt(raw.slice(i + 1), 10) || 1;
  const b = _bdgResult.list.find(x => x.key === key && !x.hidden);
  if (!b || b.tier < 1) return null;
  const tier = Math.min(saved, b.tier);   // 門檻調高而掉級時，顯示目前的級
  return { b, tier, text: badgeTitleText(b, tier, _bdgConfig) };
}

// badgeFeatured 空＝自動挑（稀有度高、活動優先）；有存＝照會員選的順序，已經不符合的略過
function _bdgFeatured() {
  const earned = _bdgResult ? _bdgResult.list.filter(b => b.tier > 0 && !b.hidden) : [];
  const saved = Array.isArray(_bdgUserData.badgeFeatured) ? _bdgUserData.badgeFeatured : [];
  if (!saved.length) return { custom: false, items: badgeAutoFeatured(earned, BDG_FEATURED_MAX) };
  const byKey = new Map(earned.map(b => [b.key, b]));
  return { custom: true, items: saved.map(k => byKey.get(k)).filter(Boolean).slice(0, BDG_FEATURED_MAX) };
}

async function _bdgSaveUser(fields, okMsg) {
  if (!_bdgUid) return;
  try {
    await db.collection('users').doc(_bdgUid).update(fields);
    Object.assign(_bdgUserData, fields);
    showStampToast(okMsg);
  } catch (e) {
    console.error('[badges] 儲存失敗', e);
    showStampToast('儲存失敗，請稍後再試');
  }
  _bdgRenderStrip();
  if (_bdgPanelOpen()) _bdgRenderPanel();
  if (_bdgSheetKey) _bdgOpenDetail(_bdgSheetKey);
}

function _bdgSheetBadge() {
  return (_bdgResult && _bdgResult.list.find(x => x.key === _bdgSheetKey)) || null;
}

// 詳細資訊下方的按鈕：這枚沒掛＝掛目前最高級；已經掛著（不論哪一級）＝取消
function _bdgToggleTitle() {
  const b = _bdgSheetBadge();
  if (!b || b.tier < 1) return;
  const cur = _bdgTitleOf();
  if (cur && cur.b.key === b.key) _bdgSaveUser({ badgeTitle: '' }, '已取消稱號');
  else _bdgSaveUser({ badgeTitle: b.key + ':' + b.tier }, '稱號：' + badgeTitleText(b, b.tier, _bdgConfig));
}

// 級別表點已拿到的那一級：改掛那一級；點正在用的那一級＝取消
function _bdgSetTitleTier(t) {
  const b = _bdgSheetBadge();
  if (!b || !(t >= 1 && t <= b.tier)) return;
  const cur = _bdgTitleOf();
  if (cur && cur.b.key === b.key && cur.tier === t) _bdgSaveUser({ badgeTitle: '' }, '已取消稱號');
  else _bdgSaveUser({ badgeTitle: b.key + ':' + t }, '稱號：' + badgeTitleText(b, t, _bdgConfig));
}

function _bdgToggleFeatured() {
  const b = _bdgSheetBadge();
  if (!b || b.tier < 1) return;
  const keys = _bdgFeatured().items.map(x => x.key);
  if (keys.includes(b.key)) {
    // 存空陣列＝回到自動挑選，會把這枚又挑回來，所以最後一枚不給移
    if (keys.length === 1) { showStampToast('精選至少要留一枚'); return; }
    _bdgSaveUser({ badgeFeatured: keys.filter(k => k !== b.key) }, '已移出精選');
  } else if (keys.length >= BDG_FEATURED_MAX) {
    showStampToast(`精選最多 ${BDG_FEATURED_MAX} 枚，請先移出一枚`);
  } else {
    _bdgSaveUser({ badgeFeatured: keys.concat(b.key) }, '已加入精選');
  }
}

// ── 新獎章：慶祝視窗、任務鈕紅點、面板 NEW（規格 §六「新獎章通知」）──────────
// 每次重算完跟 users.badgeSeen（已跳過視窗的級數）比；跳視窗時把目前級數寫回去，換裝置也不會重跳。
// NEW／紅點只是提示，存這台裝置（localStorage），打開面板就清掉

function _bdgNewStoreKey() { return 'bdgNew_' + _bdgUid; }

function _bdgLoadNew() {
  if (!_bdgUid) return [];
  try {
    const a = JSON.parse(localStorage.getItem(_bdgNewStoreKey()) || '[]');
    return Array.isArray(a) ? a.map(String) : [];
  } catch (e) { return []; }
}

function _bdgSaveNew() {
  if (!_bdgUid) return;
  try {
    if (_bdgNew.size) localStorage.setItem(_bdgNewStoreKey(), JSON.stringify([..._bdgNew]));
    else localStorage.removeItem(_bdgNewStoreKey());
  } catch (e) {}
}

function _bdgRenderNavDot() {
  const btn = document.getElementById('bnavChallenges');
  if (btn) btn.classList.toggle('has-badge', !!_bdgUid && _bdgNew.size > 0 && canView('badges') && canUse('badges'));
}

function _bdgEarnedList() {
  return _bdgResult ? _bdgResult.list.filter(b => b.tier > 0 && !b.hidden) : [];
}

// 資料到齊才比：設定、評論／菜單數、這個帳號的活動進度都讀成功，店家資料也載完（足跡縣市、台北踩點要查店）。
// 年度積分也要到齊（2026-12-06：設定、猜謎、尋寶打卡）。少算的獎章會被記成沒拿到，之後又被當成新的跳出來
function _bdgCanCompare() {
  return !!_bdgUid && !!_bdgResult && !!(_bdgCounts && _bdgCounts.ok)
    && typeof _chProgressUid !== 'undefined' && _chProgressUid === _bdgUid
    && typeof _dataLoaded !== 'undefined' && _dataLoaded
    && canView('badges') && canUse('badges')
    && !!(_bdgAnnual && _bdgAnnual.ready);
}

// 開站的第一次比對排在壽星煙火和新手導覽之後（新手導覽開著就等它關掉）
function _bdgWaitIdle() {
  if (_bdgSeenWait) return;
  _bdgSeenWait = true;
  const done = () => { _bdgSeenWait = false; _bdgSeenReady = true; _bdgCheckNew(); };
  const waitClose = () => {
    const ob = document.getElementById('onboardingModal');
    if (!ob || !ob.classList.contains('open')) { done(); return; }
    const mo = new MutationObserver(() => {
      if (ob.classList.contains('open')) return;
      mo.disconnect();
      done();
    });
    mo.observe(ob, { attributes: true, attributeFilter: ['class'] });
  };
  // 新手導覽要先讀 meta/onboarding 才知道開不開（js/onboarding.js）：等它的結果，最多 5 秒。
  // 快取裡的舊版 finder.html 沒有 onboardingDecided → 照舊等 300ms（導覽是同一輪 callback 才開的，先讓它開）
  const afterOnboarding = () => {
    if (typeof onboardingDecided !== 'function') { setTimeout(waitClose, 300); return; }
    let fired = false;
    const go = () => { if (fired) return; fired = true; waitClose(); };
    onboardingDecided().then(go, go);
    setTimeout(go, 5000);
  };
  if (typeof _onDataLoaded === 'function' && typeof _onBdAnimDone === 'function') _onDataLoaded(() => _onBdAnimDone(afterOnboarding));
  else afterOnboarding();
}

function _bdgCheckNew() {
  if (!_bdgCanCompare()) return;
  if (!_bdgSeenReady) { _bdgWaitIdle(); return; }
  const trigger = _bdgCompared ? 'action' : 'load';
  _bdgCompared = true;
  const raw = _bdgUserData.badgeSeen;
  const first = !(raw && typeof raw === 'object' && !Array.isArray(raw));   // 沒有紀錄＝第一次用（上線當天）
  const { items, seen } = badgeNewSince(_bdgResult.list, first ? {} : raw);

  // NEW 只留目前還拿著的（門檻調高掉到 0 級的拿掉）
  const held = new Set(_bdgEarnedList().map(b => b.key));
  const before = _bdgNew.size;
  _bdgNew.forEach(k => { if (!held.has(k)) _bdgNew.delete(k); });
  if (_bdgNew.size !== before) { _bdgSaveNew(); _bdgRenderNavDot(); }

  if (!first && !items.length) return;
  _bdgWriteSeen(seen);   // 第一次而且 0 枚也記一筆空的，之後拿到第一枚才會跳「獲得新獎章」
  if (first) {
    if (items.length) _bdgShowPopup('summary', [], trigger);   // 只跳一次總結，不一枚一枚跳、也不標 NEW
    return;
  }
  if (_bdgPanelOpen()) {   // 面板開著：直接在面板上標 NEW
    _bdgNewShown = _bdgNewShown || new Set();
    items.forEach(x => _bdgNewShown.add(x.b.key));
    _bdgRenderPanel();
  } else {
    items.forEach(x => _bdgNew.add(x.b.key));
    _bdgSaveNew();
    _bdgRenderNavDot();
  }
  _bdgShowPopup('new', items, trigger);
}

function _bdgWriteSeen(seen) {
  _bdgUserData.badgeSeen = seen;   // 先改本地：寫入失敗也不會在這次又跳
  db.collection('users').doc(_bdgUid).update({ badgeSeen: seen })
    .catch(e => console.warn('[badges] badgeSeen 寫入失敗', e));
}

// 自己操作達標當場跳（規格 §六）：踩點（stamps.js）、評論（reviews.js）、上傳菜單（menus.js）、
// Razuru 成績存進帳號（razuru.js，kind 'puzzle'，2026-12-02）成功後呼叫。
// 評論、菜單、Razuru 要重查；踩點已經在 stampMap 裡，直接重算
function badgesOnAction(kind) {
  if (!_bdgUid || !canView('badges')) return;
  // Razuru：設定裡沒有 Razuru 獎章、年度積分也沒有猜謎就不重查（不然每玩完一題都多查一次評論、菜單數）
  if (kind === 'puzzle' && _bdgConfig && !_bdgConfig.badges.some(b => String(b.source).startsWith('puzzle_'))
      && !(_bdgCounts && _bdgCounts.annual && _bdgCounts.annual.hasPuzzle)) return;
  badgesRefresh({ reload: kind === 'review' || kind === 'menu' || kind === 'puzzle' });
}

function _bdgPopupOpen() {
  const p = document.getElementById('badgePopup');
  return !!(p && p.classList.contains('open'));
}

function _bdgEnsurePopup() {
  if (document.getElementById('badgePopup')) return;
  const el = document.createElement('div');
  el.id = 'badgePopup';
  el.className = 'bdg-pop';
  el.innerHTML = '<div class="bdg-pop-card" role="dialog" aria-modal="true" aria-labelledby="badgePopupTitle"></div>';
  document.body.appendChild(el);
  el.addEventListener('click', e => {
    if (e.target === el) { _bdgClosePopup(); return; }   // 點視窗外面的暗區
    const act = e.target.closest('[data-act]');
    if (!act) return;
    if (act.dataset.act === 'pop-share') {
      // 剛拿到的排在圖卡最前面（_bdgClosePopup 會清掉 _bdgPopup，先取出來）
      const fresh = _bdgPopup && _bdgPopup.kind === 'new' ? _bdgSortNew(_bdgPopup.items).map(x => x.b.key) : [];
      _bdgClosePopup();
      _bdgOpenShare('popup', fresh);
    }
    else if (act.dataset.act === 'pop-open') { _bdgClosePopup(); badgesOpenPanel('popup'); }
    else if (act.dataset.act === 'pop-close') _bdgClosePopup();
  });
}

// kind：'new'（items＝新拿到或升級的）／'summary'（第一次用：你已經有 N 枚）。
// 視窗還開著又拿到新的就併進同一個視窗（同一枚取新的級數，from 取較低的）
function _bdgShowPopup(kind, items, trigger) {
  _bdgEnsurePopup();
  const wasOpen = _bdgPopupOpen() && !!_bdgPopup;
  if (kind === 'summary' || (wasOpen && _bdgPopup.kind === 'summary')) {
    _bdgPopup = { kind: 'summary', items: [] };
  } else {
    const byKey = new Map(wasOpen ? _bdgPopup.items.map(x => [x.b.key, x]) : []);
    items.forEach(x => {
      const o = byKey.get(x.b.key);
      byKey.set(x.b.key, o ? { b: x.b, from: Math.min(o.from, x.from) } : x);
    });
    _bdgPopup = { kind: 'new', items: [...byKey.values()] };
  }
  const pop = document.getElementById('badgePopup');
  pop.querySelector('.bdg-pop-card').innerHTML = _bdgPopupHtml(_bdgPopup);
  if (wasOpen) return;
  pop.classList.add('open');
  if (typeof gtag !== 'undefined') {
    gtag('event', 'badge_popup_show', {
      kind: _bdgPopup.kind,
      count: _bdgPopup.kind === 'summary' ? _bdgEarnedList().length : _bdgPopup.items.length,
      trigger,
    });
  }
}

function _bdgClosePopup() {
  const p = document.getElementById('badgePopup');
  if (p) p.classList.remove('open');
  _bdgPopup = null;
}

// 視窗上那一行：這一級是怎麼拿到的
const BDG_EARN_TEXT = {
  stamps:    (n, b) => `踩點 ${n} ${b.unit || '間'}`,   // 單位同詳細資訊，用設定的 unit（例：時代的見證「家歇業店」）
  cities:    n => `足跡 ${n} 個縣市`,
  events:    n => `參加 ${n} 檔活動`,
  menus:     n => `上傳 ${n} 張菜單`,
  reviews:   n => `寫了 ${n} 篇評論`,
  craftsman: () => '標記「從業過」的店家',
  puzzle_streak: n => `Razuru 連勝 ${n} 天`,
  puzzle_plays:  n => `Razuru 玩了 ${n} 題`,
  puzzle_made:   n => `Razuru 出題通過 ${n} 題`,
};

function _bdgEarnLine(b) {
  const th = b.thresholds[b.tier - 1];
  if (b.kind === 'annual') return `${b.year} ${_bdgAnnualSrcLabel(b)}達到 ${th} 分`;   // 來源 id 是後台取的，不查上面的表
  if (b.kind === 'craft') return '經協會確認';
  if (b.kind === 'event') return b.thresholds.length > 1 ? `完成 ${th} ${b.unit}` : '活動參加獎章';
  const f = BDG_EARN_TEXT[b.source];
  return f ? f(th, b) : `達成 ${th} ${b.unit || ''}`;
}

// 稀有度高的排前面，同級時活動優先（同精選）
function _bdgSortNew(items) {
  return items.slice().sort((x, y) => (y.b.tier - x.b.tier) || ((y.b.activity ? 1 : 0) - (x.b.activity ? 1 : 0)));
}

function _bdgPopupHtml(p) {
  const cfg = _bdgConfig, lv = _bdgResult.level;
  const coinsRow = arr => `<div class="bdg-pop-coins${arr.length > 4 ? ' g3' : ''}">${arr.join('')}</div>`;
  const btns = `<div class="bdg-pop-actions">` +
    `<button type="button" class="bdg-btn on" data-act="pop-share">分享圖卡</button>` +
    `<button type="button" class="bdg-btn" data-act="pop-open">查看獎章</button>` +
    `<button type="button" class="bdg-btn" data-act="pop-close">關閉</button></div>`;
  if (p.kind === 'summary') {
    const earned = _bdgEarnedList();
    const coins = badgeAutoFeatured(earned, BDG_FEATURED_MAX).map(b => _bdgCoin(b, 52));
    return `<div class="bdg-pop-title" id="badgePopupTitle">🎖️ 你已經有 ${earned.length} 枚獎章</div>` +
      coinsRow(coins) +
      `<div class="bdg-pop-lv">會員等級<span class="bdg-lv">Lv.${lv}</span></div>` +
      `<div class="bdg-pop-sub">之後拿到新獎章或升級，會在這裡通知你</div>` + btns;
  }
  const items = _bdgSortNew(p.items);
  const gain = items.reduce((s, x) => s + x.b.points - badgePointsAt(x.b, x.from, cfg), 0);
  const lvLine = `<div class="bdg-pop-lv">` + (gain > 0
    ? `<span class="bdg-lv">Lv.${lv - gain}</span> → <span class="bdg-lv">Lv.${lv}</span>`
    : `<span class="bdg-lv">Lv.${lv}</span>`) + `</div>`;
  if (items.length === 1) {
    const { b, from } = items[0];
    return `<div class="bdg-pop-title" id="badgePopupTitle">${from > 0 ? '⬆️ 獎章升級' : '🎉 獲得新獎章'}</div>` +
      `<div class="bdg-pop-hero">${_bdgCoin(b, 96)}</div>` +
      `<div class="bdg-pop-name">${escapeHtml(badgeTitleText(b, b.tier, cfg))}</div>` +
      `<div class="bdg-pop-sub">${escapeHtml(_bdgEarnLine(b))}</div>` + lvLine + btns;
  }
  const shown = items.slice(0, BDG_FEATURED_MAX);
  const more = items.length - shown.length;
  return `<div class="bdg-pop-title" id="badgePopupTitle">🎉 獲得 ${items.length} 枚獎章</div>` +
    coinsRow(shown.map(x => _bdgCoin(x.b, 56))) +
    `<div class="bdg-pop-sub">${escapeHtml(shown.map(x => badgeTitleText(x.b, x.b.tier, cfg)).join('、'))}${more > 0 ? `，還有 ${more} 枚` : ''}</div>` +
    lvLine + btns;
}

// ── 畫面零件 ────────────────────────────────────────────────────────────────
const _bdgT = t => Math.max(0, Math.min(5, t | 0));   // 外框樣式只有 t0～t5

// 獎章圓章：外框依級數（t0＝灰階無框、t1 銅…t5 鑽石），中間放圖（活動封面／店徽）、店名文字或 emoji。
// 圖讀不到就藏起來，露出底下的 emoji
function _bdgCoin(b, size) {
  const cls = size >= 80 ? 'lg' : size >= 50 ? 'md' : 'sm';
  const inner = b.text
    ? `<span class="bdg-coin-text">${escapeHtml(b.text)}</span>`
    : `<span class="bdg-coin-emoji">${escapeHtml(b.icon || '🏅')}</span>`;
  const img = b.image ? `<img src="${escapeHtml(b.image)}" alt="" loading="lazy" onerror="this.style.display='none'">` : '';
  return `<span class="bdg-coin ${cls} t${_bdgT(b.tier)}" style="width:${size}px;height:${size}px">` +
    `<span class="bdg-coin-core">${inner}${img}</span></span>`;
}

function _bdgTierTag(tier) {
  return `<b class="bdg-tn t${_bdgT(tier)}">${escapeHtml(badgeTierName(_bdgConfig, tier))}</b>`;
}

function _bdgTile(b) {
  let prog;
  if (b.kind === 'annual' && b.year < _bdgThisYear()) {   // 那一年過完了：寫那年幾分，不寫下一級的門檻（跟詳細資訊一樣）
    prog = `${b.tier > 0 ? _bdgTierTag(b.tier) + ' ' : ''}${b.value}${b.unit ? ' ' + b.unit : ''}`;
  } else if (b.kind === 'event' && b.tier === 0) {
    prog = b.pending ? '<span class="bdg-pend">審核中</span>'
         : b.status === 'ended' ? '已結束'
         : b.thresholds[0] === 1 ? '參加就拿到'
         : `${b.value}/${b.thresholds[0]}`;
  } else if (b.tier === 0) {
    prog = `${b.value}/${b.thresholds[0]}`;
  } else if (b.thresholds.length === 1) {
    prog = '已取得';
  } else if (b.tier >= b.thresholds.length) {
    prog = `${_bdgTierTag(b.tier)} 最高級`;
  } else {
    prog = `${_bdgTierTag(b.tier)} ${b.value}/${b.thresholds[b.tier]}`;
  }
  const isNew = !!(_bdgNewShown && _bdgNewShown.has(b.key));
  return `<div class="bdg-tile" data-key="${escapeHtml(b.key)}">${isNew ? '<span class="bdg-new">NEW</span>' : ''}${_bdgCoin(b, 64)}` +
    `<div class="bdg-tile-name">${escapeHtml(b.name)}</div><div class="bdg-tile-prog">${prog}</div></div>`;
}

// ── 入口橫幅（任務頁標題下方）──────────────────────────────────────────────
// 三種狀態：沒登入（範例獎章＋登入提示）／0 枚（推進行中的活動或第一篇評論）／已有獎章（精選＋下一檔活動灰階預告）
function _bdgRenderStrip() {
  const strip = document.getElementById('badgeStrip');
  if (!strip || !_bdgResult) return;
  const visible = _bdgResult.list.filter(b => !b.hidden);
  const earned = visible.filter(b => b.tier > 0);
  const nextEvent = visible.find(b => b.kind === 'event' && b.status === 'active' && b.tier === 0);
  let coins, title = '🎖️ 我的獎章', sub;
  if (!_bdgUid) {
    const samples = _bdgConfig.badges.filter(d => d.source !== 'craftsman' && d.source !== 'puzzle_made').slice(0, 4);   // 拿到才出現的不當範例
    coins = samples.map((d, i) => _bdgCoin({ icon: d.icon, image: d.image, tier: 4 - i }, 30)).join('');
    title = '🎖️ 拉麵獎章';
    sub = '登入就能開始收集拉麵獎章';
  } else if (!earned.length) {
    const hint = nextEvent || visible.find(b => b.source === 'reviews');
    coins = hint ? _bdgCoin(hint, 30) : '';
    sub = nextEvent ? `參加「${nextEvent.name}」拿第一枚獎章` : '寫第一篇評論，拿第一枚獎章';
  } else {
    const shown = _bdgFeatured().items.slice(0, nextEvent ? 3 : 4);
    coins = shown.map(b => _bdgCoin(b, 30)).join('') + (nextEvent ? _bdgCoin(nextEvent, 30) : '');
    title += `<span class="bdg-lv">Lv.${_bdgResult.level}</span>`;
    sub = `已收集 ${earned.length} 枚` + (nextEvent ? `｜${nextEvent.name} 開放中` : '');
  }
  strip.innerHTML = `<span class="bdg-strip-coins">${coins}</span>` +
    `<span class="bdg-strip-text"><span class="bdg-strip-title">${title}</span>` +
    `<span class="bdg-strip-sub">${escapeHtml(sub)}</span></span><span class="bdg-strip-arrow">${_bdgIc('chevron-right', '›')}</span>`;
  strip.classList.toggle('ff-locked', !!_bdgUid && !canUse('badges'));
  strip.style.display = '';
}

document.getElementById('badgeStrip')?.addEventListener('click', () => {
  if (!auth.currentUser) { openPrivacyModal(); return; }
  if (!canUse('badges')) { showAccessToast(); return; }
  badgesOpenPanel();
});

// ── 全螢幕獎章面板 ───────────────────────────────────────────────────────────
function _bdgPanelOpen() {
  const p = document.getElementById('badgePanel');
  return !!(p && p.classList.contains('open'));
}

function _bdgEnsurePanel() {
  if (document.getElementById('badgePanel')) return;
  const el = document.createElement('div');
  el.id = 'badgePanel';
  el.className = 'bdg-panel';
  el.innerHTML = `
    <div class="bdg-panel-inner">
      <div class="bdg-head">
        <button type="button" class="bdg-back" data-act="close" aria-label="返回">${_bdgIc('chevron-left', '‹')}</button>
        <span class="bdg-head-title">🎖️ 我的獎章</span>
      </div>
      <div id="badgePanelBody"></div>
    </div>
    <div class="bdg-sheet-backdrop" id="badgeSheet"><div class="bdg-sheet" id="badgeSheetBody"></div></div>`;
  document.body.appendChild(el);
  el.addEventListener('click', _bdgOnPanelClick);
}

// source：從哪裡打開（strip 橫幅／popup 慶祝視窗），GA4 停損看「每週打開面板人數」
function badgesOpenPanel(source) {
  if (!_bdgResult) return;
  _bdgEnsurePanel();
  const wasOpen = _bdgPanelOpen();
  // NEW 在這次打開時標出來（關掉前都保留）；紅點和這台裝置的紀錄現在就清掉
  _bdgNewShown = new Set([...((wasOpen && _bdgNewShown) || []), ..._bdgNew]);
  if (_bdgNew.size) { _bdgNew.clear(); _bdgSaveNew(); _bdgRenderNavDot(); }
  document.getElementById('badgePanel').classList.add('open');
  document.body.classList.add('bdg-open');   // 讓 #stampToast 浮在面板上面
  _bdgRenderPanel();
  badgesRefresh({ reload: true });            // 重查評論／菜單數：剛寫完評論回來就看得到
  if (!wasOpen && typeof gtag !== 'undefined') gtag('event', 'badge_panel_open', { source: source || 'strip' });
}

function badgesClosePanel() {
  const p = document.getElementById('badgePanel');
  if (!p) return;
  _bdgCloseDetail();
  p.classList.remove('open');
  document.body.classList.remove('bdg-open');
  _bdgNewShown = null;
}

function _bdgRenderPanel() {
  const body = document.getElementById('badgePanelBody');
  if (!body || !_bdgResult) return;
  const cfg = _bdgConfig;
  const all = _bdgResult.list.filter(b => !b.hidden && !(b.hideUntilEarned && b.tier === 0));
  const ev = all.filter(b => b.kind === 'event');
  const activeEv = ev.filter(b => b.status === 'active');
  const endedEv  = ev.filter(b => b.status === 'ended' && (b.tier > 0 || b.pending));
  const missed   = ev.filter(b => b.status === 'ended' && b.tier === 0 && !b.pending);
  const actFixed = all.filter(b => b.kind === 'fixed' && b.activity);
  const passive  = all.filter(b => b.kind === 'fixed' && !b.activity && b.source !== 'craftsman');
  const craft    = all.filter(b => b.kind !== 'annual' && b.source === 'craftsman');   // 年度獎章的來源 id 是後台取的，可能撞名
  const pastAnnual = all.filter(b => b.kind === 'annual' && b.year < _bdgThisYear() && b.tier > 0);   // 今年的在最上面那塊；明年的（12 月先存）還不顯示
  const earnedN  = all.filter(b => b.tier > 0).length;
  const title = _bdgTitleOf();
  const feat = _bdgFeatured();
  const grid = arr => `<div class="bdg-grid">${arr.map(_bdgTile).join('')}</div>`;
  const sec = (label, arr) => (arr.length ? `<div class="bdg-sec">${label}</div>${grid(arr)}` : '');
  const avatar = _bdgUserData.avatarUrl || 'assets/icons/03.png';   // 同分享圖卡：不用 Google 大頭照
  const featHtml = feat.items.length
    ? feat.items.map(b => `<span class="bdg-feat-item" data-key="${escapeHtml(b.key)}">${_bdgCoin(b, 40)}</span>`).join('')
    : '<span class="bdg-feat-empty">拿到獎章後會出現在這裡</span>';
  body.innerHTML = `
    ${_bdgAnnualHtml()}
    <div class="bdg-profile">
      <div class="bdg-profile-top">
        <img class="bdg-avatar" src="${escapeHtml(avatar)}" alt="" onerror="this.onerror=null;this.src='assets/icons/03.png'">
        <div class="bdg-profile-main">
          <div class="bdg-profile-name">${escapeHtml(currentDisplayName || '')}<span class="bdg-lv">Lv.${_bdgResult.level}</span></div>
          <div class="bdg-profile-sub">稱號：${title ? `<b>${escapeHtml(title.text)}</b>` : '未設定（點獎章設定）'}｜已收集 ${earnedN} 枚</div>
        </div>
      </div>
      <div class="bdg-feat">
        <div class="bdg-feat-head"><span>精選 ${BDG_FEATURED_MAX} 枚（分享圖卡用）</span>${feat.custom ? '<a data-act="feat-reset">恢復自動挑選</a>' : '<span>自動挑選</span>'}</div>
        <div class="bdg-feat-row">${featHtml}</div>
        ${feat.items.length ? '<button type="button" class="bdg-btn on bdg-feat-share" data-act="share">分享圖卡</button>' : ''}
      </div>
    </div>
    ${sec('🚩 進行中的活動', activeEv)}
    ${sec('🏅 活動獎章', endedEv.concat(actFixed))}
    ${sec('🍜 累積獎章', passive)}
    ${sec('👨‍🍳 職人', craft)}
    ${sec('📅 往年的年度獎章', pastAnnual)}
    ${missed.length ? `<button type="button" class="bdg-missed" data-act="missed">${_bdgMissedOpen ? _bdgIc('chevron-down', '▾') : _bdgIc('chevron-right', '▸')} 錯過的活動（${missed.length}）</button>${_bdgMissedOpen ? grid(missed) : ''}` : ''}
    <div class="bdg-foot">Lv＝所有獎章點數加總（${cfg.tiers.map(t => escapeHtml(t.name) + ' ' + t.points).join('・')}；活動獎章 ×${cfg.activityMultiplier}）<br><a href="terms.html#badge-art" target="_blank" rel="noopener" style="color:inherit">獎章圖示說明</a></div>`;
  // 「獎章圖示說明」＝使用條款 2.4（台北 101 的出處聲明；2026-11-16 加）
}

// ── 年度積分（2026-12-06，annual-points-system.md §四 T8）──────────────────────
// 面板最上面一塊（August 定）：只顯示今年（台灣時間）；今年的設定還沒存＝還沒公布，整塊不顯示。
// 總分＋每個來源幾分，點了看明細（共用詳細資訊的底板；GA4 annual_points_open）；下面是今年的年度獎章（點了看那枚）。
// 警示用戶只寫「您的帳號目前受到限制」（年度積分整個不算，8b）。往年拿到的年度獎章在面板下面「往年的年度獎章」
const BDG_ANNUAL_SHEET = '@annual:';   // 詳細資訊在看年度積分明細時的 _bdgSheetKey（獎章 key 不會用 @ 開頭）

function _bdgThisYear() {
  return typeof annualYearOfMs === 'function' ? annualYearOfMs(Date.now()) : 0;
}

// 那一年結算了沒（T10）：用的是存的那筆（annualSettledResult）才算；結算後才註冊、照舊算的不算
function _bdgAnnualSettled(year) {
  const r = _bdgAnnual && _bdgAnnual.results[year];
  return !!(r && r.settled);
}

// 年度獎章看的分數叫什麼：「年度總積分」或來源名稱＋「積分」（例：猜謎積分）
function _bdgAnnualSrcLabel(b) {
  if (b.source === 'total') return '年度總積分';
  const r = _bdgAnnual && _bdgAnnual.results[b.year];
  const s = r && r.sources.find(x => x.id === b.source);
  const name = s ? s.name : String(b.source);
  return name.endsWith('積分') ? name : name + '積分';
}

function _bdgAnnualHtml() {
  const year = _bdgThisYear();
  const r = _bdgAnnual && _bdgAnnual.results[year];
  if (!r) return '';
  const title = `<span class="bdg-annual-title">📅 ${year} 年度積分</span>`;
  if (r.warned || !_bdgAnnual.ready) {
    return `<div class="bdg-annual"><div class="bdg-annual-head">${title}</div>` +
      `<div class="bdg-annual-msg">${r.warned ? '您的帳號目前受到限制' : '年度積分還沒讀到，請稍後再打開'}</div></div>`;
  }
  const srcs = r.sources.map(s => `${escapeHtml(s.name)} ${s.score} 分` + (s.inTotal ? '' : '（不算進總分）')).join('・');
  const tiles = _bdgResult.list.filter(b => b.kind === 'annual' && b.year === year && !b.hidden);
  return `<div class="bdg-annual">` +
    `<button type="button" class="bdg-annual-main" data-act="annual" data-year="${year}">` +
      `<span class="bdg-annual-head">${title}<span class="bdg-annual-more">明細${_bdgIc('chevron-right', '›')}</span></span>` +
      `<span class="bdg-annual-total"><b>${r.total}</b> 分</span>` +
      (srcs ? `<span class="bdg-annual-srcs">${srcs}</span>` : '') +
    `</button>` +
    (tiles.length ? `<div class="bdg-grid">${tiles.map(_bdgTile).join('')}</div>` : '') +
  `</div>`;
}

// 明細：每個來源怎麼算出來的（猜謎幾題、尋寶每檔幾站）＋這一年的算法
function _bdgAnnualDetailHtml(year) {
  const r = _bdgAnnual && _bdgAnnual.results[year];
  const yc = _bdgCounts && _bdgCounts.annual && _bdgCounts.annual.cfg.years[year];
  if (!r || !yc || r.warned || !_bdgAnnual.ready) return '';
  const chs = (typeof _chChallenges !== 'undefined' && _chChallenges) || [];
  const chName = id => { const c = chs.find(x => x && x.id === id); return (c && c.title) || id; };
  const srcs = r.sources.map(s => {
    const def = yc.sources.find(x => x.id === s.id);
    const d = s.detail, lines = [];
    if (r.settled || !d) {   // 結算過的年份（T10）只存了分數，沒有每題、每站的明細（一般不會走到：結算的是過完的年份，這塊只畫今年）
      lines.push(`${year} 年已結算：分數照結算時存的`);
    } else if (s.type === 'puzzle') {
      const solved = d.items.filter(i => i.solved);
      const shop = solved.filter(i => i.shop).length;
      lines.push(`算分的題目 ${d.items.length} 題，猜中 ${solved.length} 題` + (shop ? `（剛好猜中照片那家 ${shop} 題）` : ''));
      if (d.repeats) lines.push(`今年重出的題目 ${d.repeats} 題：同一題一年只算第一次`);
      if (d.voids) lines.push(`作廢 ${d.voids} 題：那天大家都不算`);
      if (def) {
        lines.push(`第 1～${def.base.length} 次猜中：${def.base.join('／')} 分`);
        if (def.shopBonus.some(n => n > 0)) lines.push(`剛好猜中照片那家另加：${def.shopBonus.join('／')} 分`);
      }
    } else {
      const ids = Object.keys(d.perChallenge);
      ids.forEach(cid => { const p = d.perChallenge[cid]; lines.push(`${chName(cid)}：${p.stations} 站` + (p.clear ? '，全破' : '')); });
      if (!ids.length) lines.push('今年還沒有打卡紀錄');
      if (def) lines.push(`每站 ${def.perStation} 分` + (def.fullClear ? `，全破另加 ${def.fullClear} 分` : ''));
    }
    return `<div class="bdg-an-src"><div class="bdg-an-src-head"><span>${escapeHtml(s.name)}${s.inTotal ? '' : '（不算進總分）'}</span><b>${s.score} 分</b></div>` +
      lines.map(t => `<div class="bdg-sheet-note">${escapeHtml(t)}</div>`).join('') + `</div>`;
  }).join('');
  return `<button type="button" class="bdg-sheet-close" data-act="sheet-close" aria-label="關閉">${_bdgIc('x', '✕')}</button>` +
    `<div class="bdg-sheet-name">📅 ${year} 年度積分</div>` +
    `<div class="bdg-an-total"><b>${r.total}</b> 分</div>` + srcs +
    `<div class="bdg-sheet-note bdg-an-foot">年份照台灣時間：猜謎看題目日期，尋寶看每站打卡時間</div>`;
}

// 點年度積分那塊：打開明細＋GA4（打開年度積分的人數，給 annual-points-system.md §六 停損參考）
function _bdgOpenAnnual(year) {
  const key = BDG_ANNUAL_SHEET + year;
  _bdgOpenDetail(key);
  if (_bdgSheetKey === key && typeof gtag !== 'undefined') gtag('event', 'annual_points_open', { year: String(year) });
}

// ── 詳細資訊（點獎章）────────────────────────────────────────────────────────
// Razuru 獎章怎麼算（2026-12-02；規格 daily-puzzle-system.md §三）
const BDG_PUZZLE_NOTE = {
  puzzle_streak: '算最長的連勝紀錄，斷了也不會掉級；休息日、下架的日子不算中斷',
  puzzle_plays:  '每天的題目玩完一題算一題，猜中、沒猜中都算',
  puzzle_made:   '審核通過、還在題庫裡的題目才算',
};

function _bdgDetailHtml(b) {
  const cfg = _bdgConfig;
  const u = b.unit ? ' ' + b.unit : '';
  const maxTier = b.thresholds.length;
  const custom = b.tier > 0 ? (b.tierNames || [])[b.tier - 1] : '';
  const head = b.tier === 0 ? '未取得'
    : maxTier === 1 ? '已取得'
    : _bdgTierTag(b.tier) + (custom ? `「${escapeHtml(custom)}」` : '');
  const nextName = badgeTierName(cfg, b.tier + 1);

  let prog = '';
  if (b.kind === 'annual' && b.year < _bdgThisYear()) {   // 那一年過完了：不再寫「再 N 分升級」
    prog = `${b.year} 年共 ${b.value}${u}`;
  } else if (b.kind === 'event' && b.tier === 0) {
    prog = b.pending ? '有投稿在審核中，通過後就會拿到'
         : b.status === 'ended' ? '活動已結束'
         : b.thresholds[0] === 1 ? (b.countBy === 'shop' ? '完成任一間店就拿到' : '完成任一項任務就拿到')
         : `完成 ${b.thresholds[0]}${u}就拿到（目前 ${b.value}${u}）`;
  } else if (b.kind !== 'craft' && b.tier < maxTier) {
    prog = `目前 ${b.value}${u}，再 ${b.thresholds[b.tier] - b.value}${u}${b.tier === 0 ? '就拿到' : '升' + escapeHtml(nextName)}`;
  } else if (maxTier > 1) {
    prog = `已達最高級（${b.value}${u}）`;
  }

  const notes = [];
  if (b.kind === 'event') {
    const p = b.period || {};
    if (p.start && p.end) notes.push(`活動期間 ${escapeHtml(p.start)} ～ ${escapeHtml(p.end)}`);
    if (b.countBy === 'shop' && maxTier > 1) notes.push('以不重複店家計算');
  }
  if (b.kind === 'fixed' && b.source === 'craftsman' && (b.shops || []).length) {
    const names = b.shops.map(id => { const s = _bdgShopOf(id); return (s && s['店名']) || id; });
    notes.push(`你標記「從業過」的店家（只有你看得到）：${escapeHtml(names.join('、'))}`);
    notes.push('經協會確認後，會另外出現「曾於〇〇服務」獎章');
  }
  if (b.kind === 'craft') notes.push('經協會確認');
  if (b.kind === 'fixed' && BDG_PUZZLE_NOTE[b.source]) notes.push(BDG_PUZZLE_NOTE[b.source]);
  if (b.kind === 'annual') notes.push(`年度獎章：看 ${b.year} 年（台灣時間）的${escapeHtml(_bdgAnnualSrcLabel(b))}，每年重新算`);
  if (b.kind === 'annual' && _bdgAnnualSettled(b.year)) notes.push(`${b.year} 年已結算：分數和級數固定，不再變動`);
  if (b.tier > 0) notes.push(`點數 +${b.points}` + (b.activity ? `（活動獎章 ×${cfg.activityMultiplier}）` : ''));

  // 級別表：已拿到的級是按鈕，點了改掛那一級的稱號（_bdgSetTitleTier）；正在用的那一級標「使用中」
  const cur = b.tier > 0 ? _bdgTitleOf() : null;
  const titleTier = cur && cur.b.key === b.key ? cur.tier : 0;   // 這枚掛著第幾級；0＝沒掛這枚
  const ladder = maxTier > 1 ? `<div class="bdg-ladder">${b.thresholds.map((th, i) => {
    const t = i + 1, name = (b.tierNames || [])[i], got = b.tier >= t, on = t === titleTier;
    const cells = `<span>${_bdgTierTag(t)}</span>` +
      `<span>${th}${escapeHtml(u)}${name ? `｜「${escapeHtml(name)}」` : ''}</span><span>${on ? '使用中' : got ? _bdgIc('check', '✓') : ''}</span>`;
    return got
      ? `<button type="button" class="bdg-ladder-row got${on ? ' on' : ''}" data-act="title-tier" data-tier="${t}">${cells}</button>`
      : `<div class="bdg-ladder-row">${cells}</div>`;
  }).join('')}</div>` +
    (b.tier >= 2 ? '<div class="bdg-ladder-hint">點已拿到的級別，可以改掛那一級的稱號</div>' : '') : '';

  let actions = '';
  if (b.tier > 0) {
    const isTitle = titleTier > 0;
    const inFeat = _bdgFeatured().items.some(x => x.key === b.key);
    actions = `<div class="bdg-sheet-actions">` +
      `<button type="button" class="bdg-btn${isTitle ? ' on' : ''}" data-act="title">${isTitle ? '取消稱號' : '設為稱號'}</button>` +
      `<button type="button" class="bdg-btn${inFeat ? ' on' : ''}" data-act="feat">${inFeat ? '移出精選' : '加入精選'}</button></div>`;
  }

  return `<button type="button" class="bdg-sheet-close" data-act="sheet-close" aria-label="關閉">${_bdgIc('x', '✕')}</button>` +
    _bdgCoin(b, 96) +
    `<div class="bdg-sheet-name">${escapeHtml(b.name)}</div>` +
    `<div class="bdg-sheet-tier">${head}</div>` +
    (prog ? `<div class="bdg-sheet-line">${prog}</div>` : '') +
    notes.map(n => `<div class="bdg-sheet-note">${n}</div>`).join('') +
    ladder + actions;
}

// key：獎章 key，或年度積分明細（BDG_ANNUAL_SHEET＋年份）。重算後也照這個 key 重畫；沒得看了就關掉
function _bdgOpenDetail(key) {
  let html = '';
  if (String(key).startsWith(BDG_ANNUAL_SHEET)) {
    html = _bdgAnnualDetailHtml(Number(String(key).slice(BDG_ANNUAL_SHEET.length)));
  } else {
    const b = _bdgResult && _bdgResult.list.find(x => x.key === key && !x.hidden);
    if (b) html = _bdgDetailHtml(b);
  }
  if (!html) { _bdgCloseDetail(); return; }
  _bdgSheetKey = key;
  document.getElementById('badgeSheetBody').innerHTML = html;
  document.getElementById('badgeSheet').classList.add('open');
}

function _bdgCloseDetail() {
  _bdgSheetKey = null;
  const s = document.getElementById('badgeSheet');
  if (s) s.classList.remove('open');
}

function _bdgOnPanelClick(e) {
  const t = e.target;
  if (t.id === 'badgePanel') { badgesClosePanel(); return; }   // 桌機：點面板兩側的暗區
  if (t.id === 'badgeSheet') { _bdgCloseDetail(); return; }    // 點詳細資訊外面的暗區
  const act = t.closest('[data-act]');
  if (act) {
    switch (act.dataset.act) {
      case 'close':       badgesClosePanel(); break;
      case 'sheet-close': _bdgCloseDetail(); break;
      case 'missed':      _bdgMissedOpen = !_bdgMissedOpen; _bdgRenderPanel(); break;
      case 'feat-reset':  _bdgSaveUser({ badgeFeatured: [] }, '已恢復自動挑選'); break;
      case 'title':       _bdgToggleTitle(); break;
      case 'title-tier':  _bdgSetTitleTier(parseInt(act.dataset.tier, 10)); break;
      case 'feat':        _bdgToggleFeatured(); break;
      case 'share':       _bdgOpenShare('panel'); break;
      case 'annual':      _bdgOpenAnnual(parseInt(act.dataset.year, 10)); break;
    }
    return;
  }
  const tile = t.closest('[data-key]');
  if (tile) _bdgOpenDetail(tile.dataset.key);
}

// ── 分享圖卡（規格 §七）──────────────────────────────────────────────────────
// 先產生、顯示預覽，再按分享：iOS 的 navigator.share 要在點擊當下呼叫，不能等圖畫完才叫。
// 手機能帶圖分享 → 叫出分享選單（IG 在裡面）；不能（部分 App 內建瀏覽器）→ 長按圖片儲存；電腦 → 下載
function _bdgShareOpen() {
  const el = document.getElementById('badgeShare');
  return !!(el && el.classList.contains('open'));
}

function _bdgEnsureShare() {
  if (document.getElementById('badgeShare')) return;
  const sws = BADGE_CARD_THEMES.map(t =>
    `<button type="button" class="bdg-share-sw" data-act="share-theme" data-theme="${escapeHtml(t.id)}" aria-pressed="false"` +
    ` aria-label="${escapeHtml(t.name)}" title="${escapeHtml(t.name)}" style="background:linear-gradient(135deg,${t.bg[0]},${t.bg[1]})"></button>`).join('');
  const el = document.createElement('div');
  el.id = 'badgeShare';
  el.className = 'bdg-share';
  el.innerHTML = `
    <div class="bdg-share-card" role="dialog" aria-modal="true" aria-labelledby="badgeShareTitle">
      <button type="button" class="bdg-sheet-close" data-act="share-close" aria-label="關閉">${_bdgIc('x', '✕')}</button>
      <div class="bdg-share-title" id="badgeShareTitle">分享圖卡</div>
      <div class="bdg-share-pv" id="badgeSharePv"><img id="badgeShareImg" alt="獎章圖卡預覽" hidden><span class="bdg-share-msg" id="badgeShareMsg"></span></div>
      <div class="bdg-share-sws" role="group" aria-label="圖卡配色">${sws}</div>
      <div class="bdg-share-theme" id="badgeShareTheme"></div>
      <div class="bdg-share-note" id="badgeShareNote"></div>
      <div class="bdg-share-act" id="badgeShareAct"></div>
    </div>`;
  document.body.appendChild(el);
  el.addEventListener('click', e => {
    if (e.target === el) { _bdgCloseShare(); return; }   // 點視窗外面的暗區
    const act = e.target.closest('[data-act]');
    if (!act) return;
    switch (act.dataset.act) {
      case 'share-close':    _bdgCloseShare(); break;
      case 'share-theme':    _bdgShareTheme(act.dataset.theme); break;
      case 'share-retry':    _bdgRenderShare(); break;
      case 'share-go':       _bdgDoShare(); break;
      case 'share-download': _bdgDoDownload(); break;
    }
  });
}

// 圖卡內容：從慶祝視窗分享時，剛拿到的排最前面，其餘照精選，最多 6 枚。名字只用暱稱（沒設就不印）
function _bdgCardData(fresh) {
  const cfg = _bdgConfig;
  const byKey = new Map(_bdgEarnedList().map(b => [b.key, b]));
  const keys = new Set([...(fresh || []), ..._bdgFeatured().items.map(b => b.key)]);
  const badges = [...keys].map(k => byKey.get(k)).filter(Boolean).slice(0, BDG_FEATURED_MAX);
  const title = _bdgTitleOf();
  return {
    name:   String(_bdgUserData.nickname || '').trim(),
    avatar: _bdgUserData.avatarUrl || '',
    level:  _bdgResult.level,
    title:  title ? title.text : '',
    stats:  _bdgResult.stats,
    badges: badges.map(b => ({
      name: b.name, tier: b.tier, image: b.image, icon: b.icon, text: b.text,
      // 只有一級的不印級名；該級另外取名就用級名，否則銅、銀…
      tierLabel: b.thresholds.length > 1 ? ((b.tierNames || [])[b.tier - 1] || badgeTierName(cfg, b.tier)) : '',
    })),
  };
}

function _bdgLoadTheme() {
  let id = '';
  try { id = localStorage.getItem(BDG_THEME_KEY) || ''; } catch (e) {}
  return BADGE_CARD_THEMES.some(t => t.id === id) ? id : BADGE_CARD_THEMES[0].id;
}

function _bdgShareMode(file) {
  if (!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches)) return 'download';
  try {
    if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) return 'share';
  } catch (e) {}
  return 'longpress';
}

// source：從哪裡打開（panel 面板／popup 慶祝視窗）；fresh：排在最前面的獎章 key（剛拿到的）
function _bdgOpenShare(source, fresh) {
  if (!_bdgResult || !_bdgEarnedList().length) return;
  if (typeof badgeCardRender !== 'function' || typeof BADGE_CARD_THEMES === 'undefined') {
    showStampToast('圖卡功能沒有載入，請重新整理後再試');
    return;
  }
  _bdgCloseShare();
  _bdgEnsureShare();
  // 分享方式先用空檔案判斷（canShare 看的是檔案類型），圖畫好後再用實際檔案確認一次
  const probe = new File([], BDG_CARD_FILE, { type: 'image/png' });
  _bdgShare = { source, fresh: fresh || [], theme: _bdgLoadTheme(), seq: 0, url: '', file: null, mode: _bdgShareMode(probe) };
  document.getElementById('badgeShareNote').innerHTML = String(_bdgUserData.nickname || '').trim() ? ''
    : '還沒設定暱稱，圖卡上不會顯示名字。想放名字，請到<a href="profile.html">「我的個人頁」</a>設定暱稱。';
  document.getElementById('badgeShare').classList.add('open');
  _bdgRenderShare();
}

async function _bdgRenderShare() {
  const s = _bdgShare;
  if (!s) return;
  const my = ++s.seq;
  const stale = () => _bdgShare !== s || s.seq !== my;   // 已經關掉、或又換了配色
  _bdgShareUi('busy');
  try {
    const blob = await badgeCardRender(_bdgCardData(s.fresh), s.theme);
    if (stale()) return;
    const file = new File([blob], BDG_CARD_FILE, { type: 'image/png' });
    if (s.mode === 'share' && _bdgShareMode(file) !== 'share') s.mode = 'longpress';
    // 長按儲存用 data URL：有些 App 內建瀏覽器存不了 blob 網址的圖
    const url = s.mode === 'longpress' ? await _bdgDataUrl(blob) : URL.createObjectURL(blob);
    if (stale()) { _bdgRevoke(url); return; }
    _bdgRevoke(s.url);
    Object.assign(s, { url, file });
    _bdgShareUi('ready');
  } catch (e) {
    if (stale()) return;
    console.error('[badges] 圖卡產生失敗', e);
    _bdgRevoke(s.url);
    Object.assign(s, { url: '', file: null });
    _bdgShareUi('error');
  }
}

// state：busy（產生中，舊圖淡出、按鈕先停用）／ready／error
function _bdgShareUi(state) {
  const s = _bdgShare;
  if (!s) return;
  const theme = BADGE_CARD_THEMES.find(t => t.id === s.theme);
  document.querySelectorAll('#badgeShare .bdg-share-sw').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.theme === s.theme)));
  document.getElementById('badgeShareTheme').textContent = theme ? theme.name : '';
  document.getElementById('badgeSharePv').classList.toggle('busy', state === 'busy');
  const img = document.getElementById('badgeShareImg');
  if (s.url) { if (img.getAttribute('src') !== s.url) img.src = s.url; img.hidden = false; }
  else { img.removeAttribute('src'); img.hidden = true; }
  document.getElementById('badgeShareMsg').textContent =
    state === 'busy' ? '圖卡產生中…' : state === 'error' ? '圖卡沒有產生成功' : '';
  const act = document.getElementById('badgeShareAct');
  if (state === 'error') {
    act.innerHTML = '<button type="button" class="bdg-btn on" data-act="share-retry">重新產生</button>';
  } else if (s.mode === 'longpress') {
    act.innerHTML = '<div class="bdg-share-tip">長按圖片儲存，再到 IG 限時動態選這張圖</div>';
  } else {
    const share = s.mode === 'share';
    act.innerHTML = `<button type="button" class="bdg-btn on" data-act="${share ? 'share-go' : 'share-download'}"${state === 'busy' ? ' disabled' : ''}>` +
      `${share ? '分享' : '下載圖片'}</button>`;
  }
}

function _bdgShareTheme(id) {
  const s = _bdgShare;
  if (!s || s.theme === id || !BADGE_CARD_THEMES.some(t => t.id === id)) return;
  s.theme = id;
  try { localStorage.setItem(BDG_THEME_KEY, id); } catch (e) {}
  _bdgRenderShare();
}

async function _bdgDoShare() {
  const s = _bdgShare;
  if (!s || !s.file || s.sharing) return;
  s.sharing = true;
  try {
    await navigator.share({ files: [s.file] });
    _bdgShareTrack('share', s);
  } catch (e) {
    if (!e || e.name !== 'AbortError') {   // AbortError＝自己取消，不用處理
      console.warn('[badges] 分享失敗，改成長按儲存', e);
      if (_bdgShare === s) { s.mode = 'longpress'; _bdgRenderShare(); }
    }
  }
  s.sharing = false;
}

function _bdgDoDownload() {
  const s = _bdgShare;
  if (!s || !s.file) return;
  const url = URL.createObjectURL(s.file);
  const a = document.createElement('a');
  a.href = url;
  a.download = BDG_CARD_FILE;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  _bdgShareTrack('download', s);
}

function _bdgCloseShare() {
  const s = _bdgShare;
  if (!s) return;
  _bdgShare = null;
  if (s.mode === 'longpress' && s.file) _bdgShareTrack('longpress', s);   // 看不到有沒有真的存，有給可以長按的圖卡就算
  _bdgRevoke(s.url);
  document.getElementById('badgeShare').classList.remove('open');
  const img = document.getElementById('badgeShareImg');
  img.removeAttribute('src');
  img.hidden = true;
}

function _bdgShareTrack(method, s) {
  if (typeof gtag !== 'undefined') gtag('event', 'badge_share', { method, source: s.source, theme: s.theme });
}

function _bdgRevoke(url) {
  if (url && url.startsWith('blob:')) URL.revokeObjectURL(url);
}

function _bdgDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (_bdgShareOpen()) { _bdgCloseShare(); return; }
  if (_bdgPopupOpen()) { _bdgClosePopup(); return; }
  if (!_bdgPanelOpen()) return;
  if (_bdgSheetKey) _bdgCloseDetail();
  else badgesClosePanel();
});
