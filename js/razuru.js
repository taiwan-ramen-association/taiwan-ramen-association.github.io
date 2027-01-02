// ── razuru.js ────────────────────────────────────────────────────────────────
// Razuru 每日拉麵猜謎：finder.html 裡的滿版面板（2026-12-01 第三段，由 puzzle.js 改來；puzzle.html 改成轉址頁）。
// finder 點「今日精選」的卡片或開 finder.html?page=razuru 才載入（finder.html「Razuru」段：面板外殼、載入進度、返回鍵），
// 載入後畫進面板裡的 #pzRoot。Firebase、登入狀態、功能權限、店家資料都用 finder 已經有的（js/auth.js 的 auth／db、
// featureFlags、currentUserRole；finder 的 ALL_DATA＋NON_ACTIVE_DATA），不重新初始化、不重抓 data.json。
// 元素 id 一律 pz 開頭、跟 finder 同名的 class 改成 pz- 開頭（樣式 css/razuru.css，全部限定在面板裡）。
// 計算都在 js/puzzle-core.js（測試：ramen-finder-notes/tests/razuru-puzzle.test.js）。
// 照片是 3×3 拼圖（2026-12-01 起取代馬賽克）：下方「3×3 拼圖板」Board 畫每一階、播動畫、一階一階載照片。
// 規格：ramen-finder-notes/daily-puzzle-system.md §三、§四；欄位與 localStorage：puzzle-schema.md §一、§四
// 讀：meta/puzzleSettings（上線日、分類文字、作廢的題號）、puzzleDays/{今天}、users/{uid}（finder 還不知道身分時才讀）、
//     puzzleResults/{uid}（登入時）；算連勝時可能多讀幾天的 puzzleDays（看那天有沒有題目）
// 寫：puzzleResults/{uid}（登入、正式題；警示用戶不寫，2026-12-04）；localStorage razuru_results_v1、razuru_play_v1、razuru_rules_seen_v1
// 獎章：成績存進帳號後叫 finder 的 badgesOnAction('puzzle')（js/badges.js；Razuru 連勝、遊玩，2026-12-02）
// GA4：puzzle_view、puzzle_play、puzzle_finish、puzzle_share、shop_page_open（source＝puzzle）、puzzle_login
//     （打開面板的 razuru_open 在 finder.html 送）
// 練習模式（finder.html?page=razuru&practice，幹部以上；2026-12-01）：不讀今天的題目、不存成績、不存進度、不送 GA。
//   admin：讀題庫 puzzles（status＝approved）＋Storage 照片網址；也在這裡產生／清空幹部練習題組（寫 puzzlePractice/current）
//   幹部（或 admin 開 &practice=set）：讀幹部練習題組 puzzlePractice/current（照片網址產生時就放好了）

(function () {
  'use strict';

  // auth、db（js/auth.js）是 finder 的全域變數，這裡直接用
  const $ = id => document.getElementById(id);
  const ROOT = $('pzRoot');                              // finder.html 建的面板裡
  const PANEL = (ROOT && ROOT.closest('.rz-panel')) || ROOT;
  const SCROLLER = (ROOT && ROOT.closest('.rz-panel-inner')) || document.scrollingElement;
  // 跟 finder.html 的載入畫面說進度（程式 30% → 題目 70% → 照片 100%）；ready＝第一個畫面好了（題目照片或訊息）
  function hook(name, ...a) {
    const h = window.RazuruHooks;
    try { if (h && typeof h[name] === 'function') h[name](...a); } catch (e) { console.error('[razuru] hook', e); }
  }

  // ── 畫面（原本 puzzle.html 的內容；頁首「‹ Razuru 每日拉麵猜謎 玩法」在 finder.html 的面板外殼）──
  ROOT.innerHTML = `
  <main class="pz-main" id="pzMain">
    <div class="pz-note" id="pzNotice" hidden></div>
    <!-- 練習模式（&practice，幹部以上）：確認是幹部以上才顯示 -->
    <div class="pz-note pz-practice" id="pzPracticeBar" hidden>
      <span>🧪 練習模式：從題庫隨機抽題，不記成績、不送 GA。</span>
      <button type="button" class="pz-sbtn" data-act="practice-next">換一題</button>
    </div>
    <!-- 幹部練習題組（admin 讀題庫時才顯示）：狀態＋更新／清空 -->
    <div class="pz-note pz-practice pz-practice-set" id="pzPracticeSet" hidden>
      <span id="pzPsStatus">幹部練習題組：讀取中…</span>
      <button type="button" class="pz-sbtn" id="pzPsUpdate" data-act="practice-set-update">更新幹部題組</button>
      <button type="button" class="pz-sbtn" id="pzPsClear" data-act="practice-set-clear">清空</button>
    </div>
    <!-- 讀取中、還沒開放、休息日、下架、還沒公布、讀取失敗 -->
    <div class="pz-state" id="pzState"><p class="pz-sub">讀取中…</p></div>
    <div id="pzGame" hidden>
      <div class="pz-head">
        <span class="pz-no" id="pzNo"></span>
        <span class="pz-date" id="pzDate"></span>
        <span class="pz-left" id="pzLeft"></span>
      </div>
      <div class="pz-slots" id="pzSlots"></div>
      <!-- 3×3 拼圖板：9 塊、第 5 階的無縫正方形、完整照片、綠框都由下面的 Board 加進來 -->
      <div class="pz-frame" id="pzFrame" data-stage="0">
        <div class="pz-frame-msg loading">照片載入中…</div>
        <div class="pz-frame-msg broken" id="pzImgRetry">照片載入失敗，點這裡重試</div>
      </div>
      <div class="pz-hints" id="pzHints"></div>
      <ol class="pz-tries" id="pzTries"></ol>
      <section class="pz-card pz-reveal" id="pzReveal" hidden>
        <div class="pz-rv-title" id="pzRvTitle"></div>
        <div class="pz-rv-name" id="pzRvName"></div>
        <div class="pz-rv-town" id="pzRvTown"></div>
        <div class="pz-note" id="pzRvNote" hidden></div>
        <div class="pz-rv-credit" id="pzRvCredit" hidden></div>
        <div class="pz-rv-links" id="pzRvLinks"></div>
        <div class="pz-grid" id="pzRvGrid"></div>
        <button type="button" class="pz-cta" id="pzRvShare">分享成績</button>
        <div id="pzRvStats"></div>
        <div class="pz-stats-note" id="pzRvAnnual" hidden></div>
        <div class="pz-save" id="pzRvSave" hidden></div>
        <div class="pz-next" id="pzRvNext"></div>
      </section>
    </div>
  </main>
  <!-- 下方搜尋列：只能從清單選店 -->
  <div class="pz-bar" id="pzBar" hidden>
    <div class="pz-bar-inner">
      <ul class="pz-suggest" id="pzSuggest" hidden></ul>
      <div class="pz-bar-row">
        <input id="pzInput" class="pz-input" type="search" placeholder="輸入店名的任一段" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go" aria-label="輸入店名">
        <button type="button" class="pz-btn" id="pzGuess" disabled>猜</button>
        <button type="button" class="pz-btn pz-btn-ghost" id="pzSkip">跳過</button>
      </div>
      <div class="pz-bar-note">只能從清單選店，清單只有營業中的店</div>
    </div>
  </div>
  <!-- 玩法說明：第一次來自動打開，之後按頁首「玩法」 -->
  <div class="pz-modal" id="pzRules" hidden role="dialog" aria-modal="true" aria-labelledby="pzRulesTitle">
    <div class="pz-modal-card">
      <div class="pz-modal-head">
        <b id="pzRulesTitle">怎麼玩</b>
        <button type="button" class="pz-modal-x" id="pzRulesClose" aria-label="關閉">✕</button>
      </div>
      <p>每天一張拉麵店的照片，猜猜是哪一家！全台灣同一題，台灣時間 00:00 換題。</p>
      <h4>6 次機會</h4>
      <p>照片正中央切成 9 塊。猜錯或跳過一次，就多給一些：</p>
      <ol>
        <li>1 塊＋照片分類</li>
        <li>4 塊</li>
        <li>9 塊（打亂）</li>
        <li>十字 5 塊回到原位（綠框）</li>
        <li>9 塊全部回到原位＋縣市</li>
        <li>完整照片＋鄉鎮市區、店名字數（完整店名含分店名，不算空白）</li>
      </ol>
      <h4>怎麼猜</h4>
      <p>輸入店名的任一段，從清單選店，再按「猜」。清單只有營業中的店。跳過也算用掉一次。</p>
      <h4>過關</h4>
      <ul>
        <li>✅ 猜中照片這家店</li>
        <li>🟦 猜中同品牌的其他分店，也算過關</li>
      </ul>
      <h4>猜錯時的提示</h4>
      <ul>
        <li>🟩 同一個鄉鎮市區</li>
        <li>🟨 同縣市</li>
        <li>🟧 不同縣市，直線 50 公里內</li>
        <li>⬜ 超過 50 公里</li>
      </ul>
      <h4>成績</h4>
      <p>連勝是連續過關的天數；連續遊玩是每天至少猜一次或跳過一次就算。沒有題目、作廢的日子不影響。不登入也能玩，成績存在這台裝置；登入後存到帳號。</p>
      <button type="button" class="pz-cta pz-modal-ok" id="pzRulesOk">開始猜</button>
    </div>
  </div>`;
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const LS_RESULTS = 'razuru_results_v1';        // 訪客成績（格式同 puzzleResults）；會員寫入失敗時也先暫存（自己的 key，見 keyOf）
  const LS_PLAY    = 'razuru_play_v1';           // 進行中這一題 { day, number, tries, done }；玩完再加 { solved, m, p }、存好加 saved
  // 上面兩個分帳號存（2027-01-02）：登入的人用「key:uid」，沒登入用原本的 key。之前不分：同一個瀏覽器 A 玩完登出、換 B 登入，
  // A 的進度變成 B 的，還寫進 B 的帳號。首頁卡片（finder.html _rzPlayText）照同一個規則讀
  const keyOf = (base, uid) => (uid ? base + ':' + uid : base);
  const LS_RULES   = 'razuru_rules_seen_v1';     // 看過玩法說明（第一次來才自動打開）
  const SS_LOGIN   = 'razuru_login_from_save';   // 從「登入即可保存」登入：記按下去的時間，redirect 回來也要送 puzzle_login

  // 練習模式（2026-12-01）：網址帶 practice（finder.html?page=razuru&practice）、而且是幹部以上才進得去，其他人照常玩今天的題目。
  // admin 讀題庫；幹部讀 admin 產生的幹部練習題組；admin 開 &practice=set 也讀題組（看幹部看到的畫面）。
  // 帶 practice 整頁都不送 GA（finder.html 開頭連 page_view 都不送），測試不算進數據。
  // 網址在載入這支程式時看：只有深連結（finder.html?page=razuru&practice；finder 不改網址）會帶，從首頁卡片打開不會
  const QS = (() => { try { return new URLSearchParams(location.search); } catch (e) { return null; } })();
  const PRACTICE = !!QS && (QS.get('page') || '').trim() === 'razuru' && QS.has('practice');
  const PRACTICE_SET = PRACTICE && QS.get('practice') === 'set';

  // 權限等級：同 puzzle-admin.html（對齊 js/auth.js getRoleLevel）；featureFlags 缺 key 一律當 admin（同 firestore.rules flagLevel）
  const ROLE_LEVEL   = { all: 0, viewer: 1, member: 2, director: 3, admin: 4 };
  const MEMBER_ROLES = ['member_individual', 'member_group', 'member_sponsor', 'member_honorary'];
  function getRoleLevel(role) {
    if (role === 'admin')    return 4;
    if (role === 'director') return 3;
    if (MEMBER_ROLES.includes(role)) return 2;
    if (role === 'viewer' || role === 'store') return 1;
    return 0;
  }

  // localStorage／sessionStorage 每個存取都包 try/catch：不能存照樣能玩，只是不保存
  function lsGet(k) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : null; } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } }
  function lsDel(k) { try { localStorage.removeItem(k); } catch (e) { /* 不能存就算了 */ } }
  function ssGet(k) { try { return sessionStorage.getItem(k); } catch (e) { return null; } }
  function ssSet(k, v) { try { sessionStorage.setItem(k, v); } catch (e) { /* 同上 */ } }
  function ssDel(k) { try { sessionStorage.removeItem(k); } catch (e) { /* 同上 */ } }

  function ga(name, params) {
    if (PRACTICE) return;
    if (typeof gtag === 'function') gtag('event', name, params || {});
  }

  // 提示用 finder 的 #stampToast（面板開著時 finder.html 把它拉到面板上面）
  function toast(msg) {
    if (typeof showStampToast === 'function') showStampToast(msg);
  }

  // 重新整理：整頁重開並直接回到遊戲（finder.html?page=razuru；練習模式加 practice。
  // 網址上其他深連結參數不帶：shop、q 等比 page 優先，帶著會跳去別的地方）
  function reloadGame() {
    const q = new URLSearchParams();
    q.set('page', 'razuru');
    if (PRACTICE) q.set('practice', PRACTICE_SET ? 'set' : '');
    location.replace(location.pathname + '?' + q.toString());
  }

  // ── 狀態 ──
  const S = {
    user: null,
    started: false,      // 過了權限檢查
    owner: null,         // 畫面上這一題是誰玩的：帳號 uid、沒登入＝null。進度、成績都照這個存（2027-01-02）
    settings: {},        // meta/puzzleSettings
    shownDay: null,      // 畫面上是哪一天（倒數用）
    day: null, number: null, category: '', hints: null, img: null,
    shops: null, answerId: '', answer: null, list: [],
    credit: null, revealNote: '',
    tries: [], done: false,
    stats: null,         // 公布答案後顯示的成績
    saveFailed: false,   // 會員寫入失敗，先存在這台裝置
    noStorage: false,    // 這台裝置不能存
    selected: null,      // 搜尋清單點選的店
    practice: false,     // 練習模式（確認是幹部以上才會變 true；2026-12-01）
    newDay: false,       // 過了 00:00 要重讀今天的題目（queue 處理；2026-12-01 搬進 finder）
  };
  // 目前每一次猜測的結果（RZ_CLUES 的 key）。過關＝✅ 或 🟦（2026-12-03 起同品牌也過關）；brandOnly＝只猜中品牌、不是照片這家
  const marksNow = () => rzMarks(S.tries, S.shops.byId, S.answer);
  const brandOnly = marks => rzPassed(marks) && !marks.includes('hit');
  // 練習模式的題目：mode＝'bank'（admin 讀題庫）或 'set'（讀幹部練習題組），list＝能練習的題目，
  // order＝這一輪的順序（list 的索引），pos＝下一題在 order 的位置，round＝第幾輪
  const P = { mode: '', list: [], order: [], pos: 0, round: 1, loading: false, urls: {} };
  // 幹部練習題組（admin 讀題庫時的狀態列）：set＝題組現況 { count, sig, updatedAt }（null＝還沒產生），
  // error＝讀不到的原因，busy＝更新或清空中，skipped＝上次更新時照片網址拿不到、沒放進去的題目 ID
  const PS = { set: null, error: '', busy: false, skipped: [] };

  // 一開始就同時準備（都不用登入）：權限設定（finder 已經在讀 meta/featureFlags，js/auth.js 的 _ffReady）、
  // 猜謎設定、店家資料（finder 的 ALL_DATA＋NON_ACTIVE_DATA；finder 讀不到店家資料時 20 秒後顯示讀取失敗）
  const pFlags = Promise.resolve(typeof _ffReady !== 'undefined' ? _ffReady : null).catch(() => {})
    .then(() => (typeof featureFlags === 'object' && featureFlags) || {});
  const pSettings = db.collection('meta').doc('puzzleSettings').get()
    .then(s => (s.exists ? s.data() : {}))
    .catch(e => { console.error('[razuru] puzzleSettings', e); return {}; });
  const pShops = Promise.race([
    new Promise(res => (typeof _onDataLoaded === 'function' ? _onDataLoaded(res) : res()))
      .then(() => rzShopsFromData([].concat(ALL_DATA || [], NON_ACTIVE_DATA || []), new Date())),
    new Promise(res => setTimeout(() => res(null), 20000)),
  ]).catch(e => { console.error('[razuru] 店家資料', e); return null; });

  // ── 訊息畫面（讀取中、還沒開放、休息日、下架、還沒公布、讀取失敗）──
  // 讀取中以外的訊息＝第一個畫面好了（finder.html 收起載入畫面）
  function showState(html, loading) {
    $('pzState').innerHTML = html;
    $('pzState').hidden = false;
    $('pzGame').hidden = true;
    $('pzBar').hidden = true;
    PANEL.classList.remove('pz-playing');
    if (!loading) hook('ready');
  }
  const RELOAD_BTN = '<button type="button" class="pz-cta" data-act="reload">重新整理</button>';
  function showError(msg) {
    showState(`<div class="pz-state-icon">⚠️</div><p><b>${esc(msg || '讀取失敗')}</b></p>
      <p class="pz-sub">請確認網路連線後重新整理。</p>${RELOAD_BTN}`);
  }
  function showNotice(text) {
    $('pzNotice').textContent = text;
    $('pzNotice').hidden = false;
  }

  // 登入者的身分（users/{uid}.role）：同一個帳號讀過就記住（權限檢查、練習模式、年度那行、存成績前的 settleRole 共用；2026-12-01 從 passGate 抽出來）
  // finder 已經讀好這個帳號的身分（js/auth.js currentUserRole）就直接用，還沒讀好才自己讀
  let roleCache = null;
  async function readRole() {
    if (roleCache && roleCache.uid === S.user.uid) return roleCache.role;
    if (typeof _memberRoleKnown !== 'undefined' && _memberRoleKnown && auth.currentUser && auth.currentUser.uid === S.user.uid
        && typeof currentUserRole === 'string' && currentUserRole) {
      return currentUserRole;
    }
    const u = await db.collection('users').doc(S.user.uid).get();
    const role = (u.exists && u.data().role) || 'viewer';
    roleCache = { uid: S.user.uid, role };
    return role;
  }
  // 登入者的權限等級（沒登入、讀不到都當 0）；練習模式判斷幹部以上用
  async function myLevel() {
    if (!S.user) return 0;
    try {
      return getRoleLevel(await readRole());
    } catch (e) {
      console.error('[razuru] users', e);
      return 0;
    }
  }

  // ── 權限：功能權限表「每日猜謎」（featureFlags.dailyPuzzle.perm）。上線前是 admin ──
  async function passGate() {
    const flags = await pFlags;
    if (flags === null) { showError('讀取設定失敗'); return false; }
    const perm = (flags.dailyPuzzle && flags.dailyPuzzle.perm) || 'admin';
    const need = ROLE_LEVEL[perm] ?? 4;
    if (need === 0) return true;
    if (!S.user) {
      showState(`<div class="pz-state-icon">🍜</div><p><b>Razuru 每日拉麵猜謎還在準備中</b></p>
        <p class="pz-sub">已經有試玩資格的話，請先登入。</p>
        <button type="button" class="pz-cta" data-act="login">以 Google 帳號登入</button>`);
      return false;
    }
    let role = 'viewer';
    try {
      role = await readRole();
    } catch (e) {
      console.error('[razuru] users', e);
      showError('讀取權限失敗');
      return false;
    }
    if (getRoleLevel(role) < need) {
      showState(`<div class="pz-state-icon">🍜</div><p><b>Razuru 每日拉麵猜謎還在準備中</b></p>
        <p class="pz-sub">敬請期待！</p>`);
      return false;
    }
    return true;
  }

  // ── 流程：登入狀態一變就排一次。還沒過權限 → 檢查、載入今天的題目；已經在玩 → 登入的話把裝置成績存進帳號；
  //    過了 00:00 才打開面板（或按「載入新題目」）→ 重讀今天的題目（S.newDay） ──
  const uidNow = () => (S.user ? S.user.uid : null);
  let busy = false, again = false;
  async function queue() {
    if (busy) { again = true; return; }
    busy = true;
    try {
      do {
        again = false;
        if (!S.started) { await run(); continue; }
        if (uidNow() !== S.owner) await onSwitch();
        if (S.newDay) { S.newDay = false; await reloadToday(); }   // 換帳號時也可能剛好過了 00:00：兩個都做
      } while (again);
    } catch (e) {
      console.error('[razuru] 載入失敗', e);   // 意料外的錯誤：不要一直停在「讀取中…」
      if ($('pzGame').hidden) showError('載入失敗');
    } finally {
      busy = false;
    }
  }
  async function run() {
    S.settings = (await pSettings) || {};
    if (PRACTICE) {   // 幹部以上進練習模式（admin 讀題庫、幹部讀題組）；其他人照常玩今天的題目
      const lv = await myLevel();
      if (lv >= ROLE_LEVEL.director) { await startPractice(lv >= ROLE_LEVEL.admin && !PRACTICE_SET ? 'bank' : 'set'); return; }
    }
    if (!(await passGate())) return;
    S.started = true;
    S.owner = uidNow();
    if (S.user) await syncDevice();
    await loadToday();
  }
  // 登入狀態變了：登入、登出、換帳號（在別的分頁換的也會通知到這裡；同一頁按登出會整頁重開）
  async function onSwitch() {
    if (S.practice) { S.owner = uidNow(); return; }   // 練習模式不碰成績
    // 帶 practice、先照常玩了今天的題目（權限開放給所有人時）才登入幹部以上的帳號：重新載入，進練習模式
    if (PRACTICE && (await myLevel()) >= ROLE_LEVEL.director) { reloadGame(); return; }
    if (S.owner !== null) {   // 畫面上的是別人玩的：照新的身分重讀。面板關著就等下次打開（open()），owner 先不動，成績不會存錯人
      if (!PANEL.classList.contains('open')) return;
      S.owner = uidNow();
      await reloadToday();
      return;
    }
    // 沒登入時玩的，登入後就歸這個帳號
    S.owner = uidNow();
    const day = S.day || rzTwDay(new Date());   // 畫面上這一題的日子（可能剛過 00:00、也可能題目沒讀到）
    await settleStale(day);
    const play = takePlay(day);
    const moved = await syncDevice();
    const base = await accountNow();
    const row = base && S.number ? base.results[S.number] : null;
    const mine = (row && row.t) || (play && play.tries);   // 今天已經在別台玩完、或這個帳號自己在這台玩過：看他自己的
    if (mine && mine.join() !== S.tries.join()) { await reloadToday(); return; }
    if (S.done && S.number) S.stats = row ? base : await recordCurrent();
    if (S.done) renderReveal();
    if (moved) toast('✓ 成績已存到帳號');
  }

  // 「出題」按鈕（面板頁首「玩法」左邊，2026-12-02）：連到建題工具。誰看得到照後台功能權限「建題工具」那列的 vis
  // （featureFlags.puzzleCreator，缺 key 當 admin）；真的能不能送出題目由建題工具和 firestore.rules 看 perm。登入狀態一變就重算
  let makeSeq = 0;
  async function updateMakeBtn() {
    const btn = $('pzMakeBtn');
    if (!btn) return;
    const my = ++makeSeq;
    let show = false;
    try {
      const flags = (await pFlags) || {};
      const need = ROLE_LEVEL[(flags.puzzleCreator && flags.puzzleCreator.vis) || 'admin'] ?? 4;
      show = need === 0 || (!!S.user && getRoleLevel(await readRole()) >= need);
    } catch (e) {
      console.error('[razuru] 出題按鈕', e);
    }
    if (my === makeSeq) btn.hidden = !show;
  }

  // 從「登入即可保存」登入才送 puzzle_login：按的時候記時間，10 分鐘內登入才算（隱私說明按「先不要」就清掉）
  const fromSave = () => { const t = Number(ssGet(SS_LOGIN)); return t > 0 && Date.now() - t < 10 * 60 * 1000; };
  auth.onAuthStateChanged(user => {
    S.user = user;
    if (user && fromSave()) { ssDel(SS_LOGIN); ga('puzzle_login'); }
    updateMakeBtn();
    queue();
  });

  // ── 今天的題目 ──
  async function loadToday() {
    showState('<p class="pz-sub">讀取中…</p>', true);
    const day = rzTwDay(new Date());   // 用手機時間；讀得到哪一題由 Firestore 規則決定（publishAt）
    const pBase = accountNow();        // 登入的人：帳號上的成績跟題目一起讀（今天已經在別台玩完就直接看結果；2027-01-02）
    let snap;
    try {
      snap = await db.collection('puzzleDays').doc(day).get();
      hook('progress', 70);
    } catch (e) {
      // 文件存在但還沒到 publishAt＝手機時間比較快（休息日沒有文件，規則放行，不會走到這裡）
      if (e && e.code === 'permission-denied') {
        showState(`<div class="pz-state-icon">⏰</div><p><b>新題目還沒公布</b></p>
          <p class="pz-sub">每天台灣時間 00:00 換題。手機時間可能比較快，請確認時間後再試。</p>${RELOAD_BTN}`);
        return;
      }
      console.error('[razuru] puzzleDays', e);
      showError('題目讀取失敗');
      return;
    }
    const settled = await settleStale(day);
    S.shownDay = day;
    if (!snap.exists) {
      showState('<div class="pz-state-icon">😴</div><p><b>今天休息，明天見！</b></p><p class="pz-sub" id="pzStateNext"></p>');
      startCountdown($('pzStateNext'));
      return;
    }
    const d = snap.data();
    if (d.status !== 'live') {
      const no = Number.isInteger(d.number) && d.number > 0 ? '#' + d.number + ' ' : '';
      // 作廢（2026-12-04）：題目出了問題，理事會決議這天不算；照片、答案還在，但不給玩
      showState(d.status === 'void'
        ? `<div class="pz-state-icon">🙇</div><p><b>${esc(no)}本題作廢</b></p>
          <p class="pz-sub">這題出了問題，今天所有人不算分、不算遊玩，連勝不受影響。明天見！</p><p class="pz-sub" id="pzStateNext"></p>`
        : `<div class="pz-state-icon">🙇</div><p><b>${esc(no)}本題已下架</b></p>
          <p class="pz-sub">今天不補新題，明天見！</p><p class="pz-sub" id="pzStateNext"></p>`);
      startCountdown($('pzStateNext'));
      return;
    }
    // 2026-12-01 改 3×3 拼圖以前產生的題目（s1～s4 馬賽克，沒有拼圖順序）：切換當天今天那題就是，隔天恢復。只影響試玩
    if (!d.tiles || !d.img || typeof d.img.t0 !== 'string') {
      showState(`<div class="pz-state-icon">🧩</div><p><b>今天的題目是舊版的</b></p>
        <p class="pz-sub">遊戲改成 3×3 拼圖了，舊版的題目沒辦法玩，明天見！</p><p class="pz-sub" id="pzStateNext"></p>`);
      startCountdown($('pzStateNext'));
      return;
    }
    const shops = await pShops;
    if (!shops) { showError('店家資料載入失敗'); return; }
    const base = settled ? await accountNow() : await pBase;   // 剛補記過前一題：重讀，連勝才對
    let row = null;
    try {
      const q = decodeDay(day, d), play = takePlay(day);
      row = (base && q.number && base.results[q.number]) || null;
      const t = row && row.t;
      setupGame(day, q, shops, t || (play ? play.tries : []));
      if (t) lsSet(keyOf(LS_PLAY, S.owner), { day, number: q.number, tries: t, done: true, saved: true });   // 首頁卡片下次一打開就是「玩過了」
    } catch (e) {
      console.error('[razuru] 題目資料', e);
      showError('今天的題目資料有問題');
      return;
    }
    showGame();
    if (!lsGet(LS_RULES)) openRules();
    if (S.done && S.number) {   // 今天已經玩完（重新整理、在別台玩完）：讀成績來顯示；沒記到的話補記
      S.stats = row ? base : await recordCurrent();
      renderReveal();
    }
  }

  // 過了 00:00（面板一直開著、或隔天才再打開）：不重開整個 finder，清掉上一題再重讀今天的題目，跟剛打開一樣
  async function reloadToday() {
    Object.assign(S, { day: null, number: null, tries: [], done: false, stats: null, saveFailed: false, selected: null });
    clearBar();
    $('pzNotice').hidden = true;
    $('pzReveal').hidden = true;
    await loadToday();
  }

  // 這台裝置的進度是之前的（自己的；登入的人加上沒登入時玩的）：有猜過、沒結束的正式題記成沒猜中（連勝歸零、連續遊玩照算），
  // 提示一行；玩完了但還沒存好就關掉的，補存（2027-01-02）。回傳有沒有記
  async function settleStale(today) {
    let wrote = false;
    for (const k of S.owner === null ? [LS_PLAY] : [keyOf(LS_PLAY, S.owner), LS_PLAY]) {
      const play = lsGet(k);
      if (!play || String(play.day || '') >= today) continue;
      const done = typeof rzStaleDone === 'function' ? rzStaleDone(play, today) : null;   // 快取裡的舊版 puzzle-core 沒有
      const stale = rzStaleUnfinished(play, today);
      if (done) { await recordResult(done.number, done.n, done.solved, done.extra); wrote = true; }
      if (stale) {
        const st = await recordResult(stale.number, stale.n, false);   // 沒玩完、答案沒公布過：不帶題目代號，之後重出照樣算第一次
        wrote = true;
        const r = st && st.results[stale.number];
        if (r && !r.solved && r.n === stale.n) {   // 帳號上已經有那題的成績（在別台玩完了）就不用提示
          const when = stale.day === rzAddDays(today, -1) ? '昨天'
                     : /^\d{4}-\d{2}-\d{2}$/.test(stale.day) ? rzDayLabel(stale.day) : '之前';
          showNotice(`${when}的 #${stale.number} 沒有猜完，已經結束。`);
        }
      }
      lsDel(k);   // 記好才刪：記到一半就關掉，下次再記（同一題不會重複記）
    }
    return wrote;
  }

  // 這個身分今天的進度（沒有＝null）。登入的人：這台裝置上沒登入時玩的就歸他，搬到自己的 key（之後登出、換別的帳號拿不到）；
  // 自己的已經玩完就不要那份
  function takePlay(day) {
    const at = k => { const p = lsGet(k); return p && p.day === day && Array.isArray(p.tries) ? p : null; };
    const own = at(keyOf(LS_PLAY, S.owner));
    const guest = S.owner === null ? null : at(LS_PLAY);
    if (!guest) return own;
    lsDel(LS_PLAY);
    if (own && own.done) return own;
    lsSet(keyOf(LS_PLAY, S.owner), guest);
    return guest;
  }

  // puzzleDays 文件 → 遊戲用的題目（解混淆）。練習題用 rzPracticeDay 轉成同樣格式（2026-12-01 從 setupGame 拆出來）
  function decodeDay(day, d) {
    const img = d.img || {};
    const hints = d.hints || {};
    return {
      answerId: rzDecode(day, d.a),
      number: Number.isInteger(d.number) && d.number > 0 ? d.number : null,   // 試玩日沒有題號
      category: String(d.category || 'other'),
      img: rzImgOf(Object.fromEntries(RZ_FILES.map(k => [k, rzDecode(day, img[k])]))),   // 10 張全部混淆（2026-12-01 起）
      seed: rzSeed(d.tiles && d.tiles.seed),
      hints: { city: String(hints.city || ''), district: String(hints.district || ''), nameLength: Number(hints.nameLength) || 0 },
      credit: d.credit && d.credit.name ? { name: String(d.credit.name), link: String(d.credit.link || '') } : null,
      revealNote: String(d.revealNote || ''),
    };
  }

  // 題目放進狀態（每日題、練習題共用）；tries＝之前猜過的（每日題從這台裝置的進度接著玩）。資料不對就丟例外
  function setupGame(day, q, shops, tries) {
    if (!shops.byId[q.answerId]) throw new Error('答案不在店家資料裡');
    if (!Object.values(q.img).every(u => /^https:\/\//.test(u))) throw new Error('圖片網址不對');
    if (rzSeed(q.seed) === null) throw new Error('沒有拼圖順序');
    S.day = day;
    S.number = q.number || null;
    S.category = q.category;
    S.hints = q.hints;
    S.img = q.img;
    S.shops = shops;
    S.answerId = q.answerId;
    S.answer = shops.byId[q.answerId];
    S.list = rzPlayableList(shops, q.answerId);
    S.credit = q.credit;
    S.revealNote = q.revealNote;
    S.tries = rzCleanTries(tries);
    S.done = rzEnded(marksNow());
    S.selected = null;
    Board.reset(q.img, q.seed);   // 練習換題：清掉上一題的拼圖，從第 1 階重載
  }

  // ── 練習模式（finder.html?page=razuru&practice，幹部以上；2026-12-01）──
  // admin（mode＝'bank'）：從題庫抽題：已通過、照片齊全、店家營業中（同排程函式）；照片網址用 Storage SDK 取得，只有這時才載入。
  //   題庫只有 admin 讀：題庫文件有出題者帳號、匿名者本名、人物照同意紀錄，規則只給 admin 和出題者讀（daily-puzzle-system.md §四）
  // 幹部（mode＝'set'）：從 admin 產生的幹部練習題組抽題（只有遊戲要用的欄位、照片網址已經放好；題組產生後才歇業的店跳過）
  // 兩種都是順序隨機、不重複，抽完再洗牌（第 2 輪起標輪數）；不存成績、不存進度（razuru_play_v1 不動）、不送 GA
  async function startPractice(mode) {
    S.started = true;
    S.practice = true;
    S.owner = uidNow();   // 練習模式不碰成績，之後登入登出都不用併成績
    P.mode = mode;
    $('pzPracticeBar').hidden = false;
    showState('<p class="pz-sub">讀取練習題目中…</p>', true);
    const shops = await pShops;
    if (!shops) { showError('店家資料載入失敗'); return; }
    S.shops = shops;
    try {
      P.list = mode === 'bank' ? await loadBank(shops) : await loadSet(shops);
      hook('progress', 70);
    } catch (e) {
      console.error('[razuru] 練習題目', e);
      showError(mode === 'bank' ? '題庫讀取失敗' : '幹部練習題組讀取失敗');
      return;
    }
    if (mode === 'bank') await loadSetStatus();   // admin：幹部練習題組的狀態＋更新／清空（題庫沒題目也要能清空）
    if (!P.list.length) {
      showState(mode === 'bank'
        ? '<div class="pz-state-icon">🗂️</div><p><b>題庫沒有可以練習的題目</b></p><p class="pz-sub">要有已通過、店家還在營業的題目。</p>'
        : '<div class="pz-state-icon">🗂️</div><p><b>目前沒有練習題目</b></p><p class="pz-sub">幹部練習題組是空的，請 admin 到練習模式按「更新幹部題組」。</p>');
      return;
    }
    P.order = rzShuffle(P.list.map((_, i) => i), Math.random);
    P.pos = 0;
    await nextPractice();
    if (!lsGet(LS_RULES)) openRules();
  }
  async function loadBank(shops) {
    const snap = await db.collection('puzzles').where('status', '==', 'approved').get();
    return snap.docs.map(d => Object.assign({}, d.data(), { id: d.id })).filter(p => rzPracticeable(p, shops));
  }
  async function loadSet(shops) {
    const snap = await db.collection('puzzlePractice').doc('current').get();
    const items = snap.exists && Array.isArray(snap.data().items) ? snap.data().items : [];
    return items.filter(it => rzPracticeItemOk(it, shops));
  }

  // 下一題（公布答案後的「下一題」、上方的「換一題」都走這裡）
  async function nextPractice() {
    if (!S.practice || P.loading) return;
    P.loading = true;
    try {
      if (P.pos >= P.order.length) { P.order = rzShuffle(P.list.map((_, i) => i), Math.random); P.pos = 0; P.round++; }
      const p = P.list[P.order[P.pos++]];
      try {
        setupGame(null, rzPracticeDay(p, S.shops.byId[p.shopId], await practiceUrls(p)), S.shops, []);
      } catch (e) {
        console.error('[razuru] 練習題讀取失敗', p.id, e);
        showState(`<div class="pz-state-icon">⚠️</div><p><b>這題讀取失敗</b></p><p class="pz-sub">${esc((e && e.message) || e)}</p>
          <button type="button" class="pz-cta" data-act="practice-next">換一題</button>`);
        return;
      }
      clearBar();
      showGame();
      SCROLLER.scrollTo({ top: 0 });
    } finally {
      P.loading = false;
    }
  }

  // 練習題的照片網址：幹部練習題組本來就有；題庫的題目用 Storage SDK 拿（第一次用到才載入），同一題拿過就記住（第 2 輪抽到不用再拿）
  let storageReady = null;
  function loadStorage() {
    if (firebase.storage) return Promise.resolve();
    if (!storageReady) {
      storageReady = new Promise((resolve, reject) => {
        const fail = () => { storageReady = null; reject(new Error('Storage SDK 載入失敗')); };
        const s = document.createElement('script');
        s.src = 'https://www.gstatic.com/firebasejs/10.12.0/firebase-storage-compat.js';
        s.onload = () => (firebase.storage ? resolve() : fail());
        s.onerror = fail;
        document.head.appendChild(s);
      });
    }
    return storageReady;
  }
  async function practiceUrls(p) {
    if (P.mode === 'set') return p.img;
    if (!P.urls[p.id]) {
      await loadStorage();
      const st = firebase.storage();
      const list = await Promise.all(RZ_FILES.map(k => st.ref(p.files[k]).getDownloadURL()));
      P.urls[p.id] = Object.fromEntries(RZ_FILES.map((k, i) => [k, list[i]]));   // { s4, t0～t8 }
    }
    return P.urls[p.id];
  }

  // ── 幹部練習題組（admin 讀題庫時才有這一列；2026-12-01）──
  // 題組是題庫的副本：題庫有變（通過新題、下架、改第 1 塊、用原圖重做、店家歇業）要回這裡按「更新幹部題組」，比對碼不一樣會提示。
  // 「清空」＝寫成 0 題，幹部就不能練（上線後想關掉用這個）。只寫 puzzlePractice/current，規則只准 admin 寫
  const SET_DOC = () => db.collection('puzzlePractice').doc('current');
  async function loadSetStatus() {
    $('pzPracticeSet').hidden = false;
    try {
      const snap = await SET_DOC().get();
      const d = snap.exists ? snap.data() : null;
      PS.set = d ? { count: d.count || 0, sig: d.sig || '', updatedAt: d.updatedAt || null } : null;
      PS.error = '';
    } catch (e) {
      console.error('[razuru] 幹部練習題組', e);
      PS.error = (e && e.message) || String(e);
    }
    renderSetStatus();
  }
  function fmtTime(ts) {
    const d = ts && typeof ts.toDate === 'function' ? ts.toDate() : ts instanceof Date ? ts : null;
    if (!d) return '';
    const p2 = n => String(n).padStart(2, '0');
    return `${d.getMonth() + 1}/${d.getDate()} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  }
  function renderSetStatus(progress) {
    let t;
    if (progress) t = progress;
    else if (PS.error) t = `幹部練習題組：讀取失敗（${PS.error}）`;
    else if (!PS.set) t = '幹部練習題組：還沒產生，幹部目前不能練習。';
    else if (!PS.set.count) t = '幹部練習題組：已清空，幹部目前不能練習。';
    else {
      const when = fmtTime(PS.set.updatedAt);
      t = `幹部練習題組：${PS.set.count} 題${when ? `（${when} 更新）` : ''}` +
        (PS.set.sig === rzPracticeSig(P.list) ? '，跟題庫一致。' : `，題庫有變動（現在能練 ${P.list.length} 題），要更新。`);
    }
    if (!progress && PS.skipped.length) t += `（照片網址拿不到、沒放進去：${PS.skipped.join('、')}）`;
    $('pzPsStatus').textContent = t;
    $('pzPsUpdate').disabled = $('pzPsClear').disabled = PS.busy;
  }
  async function writeSet(doc) {
    await SET_DOC().set(Object.assign({}, doc, { updatedAt: firebase.firestore.FieldValue.serverTimestamp() }));
    PS.set = { count: doc.count, sig: doc.sig, updatedAt: new Date() };
    PS.error = '';
  }
  async function updateSet() {
    if (PS.busy) return;
    PS.busy = true;
    disarmClear();
    const items = [], used = [], skipped = [];
    let done = 0;
    renderSetStatus(`更新中… 0／${P.list.length}`);
    try {
      for (let i = 0; i < P.list.length; i += 4) {   // 一次 4 題（一題 10 張照片）
        await Promise.all(P.list.slice(i, i + 4).map(async p => {
          try {
            items.push(rzPracticeItem(p, await practiceUrls(p)));
            used.push(p);
          } catch (e) {
            console.error('[razuru] 幹部練習題組：照片網址拿不到', p.id, e);
            skipped.push(p.id);
          }
          renderSetStatus(`更新中… ${++done}／${P.list.length}`);
        }));
      }
      items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));   // 順序固定（幹部端會再洗牌）
      const doc = rzPracticeSetDoc(items, rzPracticeSig(used));         // 比對碼只算放進去的：有題目沒放進去就會一直提示要更新
      if (new TextEncoder().encode(JSON.stringify(doc)).length > RZ_PRACTICE_MAX_BYTES) {
        throw new Error('題組太大，超過 Firestore 一份文件的上限');
      }
      await writeSet(doc);
      PS.skipped = skipped;
      toast(skipped.length ? `✓ 已更新 ${items.length} 題（${skipped.length} 題照片網址拿不到）` : `✓ 已更新 ${items.length} 題`);
    } catch (e) {
      console.error('[razuru] 幹部練習題組更新失敗', e);
      toast('更新失敗：' + ((e && e.message) || e));
    } finally {
      PS.busy = false;
      renderSetStatus();
    }
  }
  // 清空：3 秒內按第二下才算（同「跳過」，不用 confirm()）
  let clearTimer = null;
  function disarmClear() {
    clearTimeout(clearTimer);
    clearTimer = null;
    $('pzPsClear').textContent = '清空';
    $('pzPsClear').classList.remove('armed');
  }
  async function clearSet() {
    if (PS.busy) return;
    if (!clearTimer) {
      $('pzPsClear').textContent = '確定清空？';
      $('pzPsClear').classList.add('armed');
      clearTimer = setTimeout(disarmClear, 3000);
      return;
    }
    disarmClear();
    PS.busy = true;
    renderSetStatus('清空中…');
    try {
      await writeSet(rzPracticeSetDoc([], ''));
      PS.skipped = [];
      toast('✓ 已清空幹部練習題組');
    } catch (e) {
      console.error('[razuru] 幹部練習題組清空失敗', e);
      toast('清空失敗：' + ((e && e.message) || e));
    } finally {
      PS.busy = false;
      renderSetStatus();
    }
  }

  // ── 畫面 ──
  function showGame() {
    $('pzState').hidden = true;
    $('pzGame').hidden = false;
    if (S.practice) {
      $('pzNo').textContent = '練習';
      $('pzDate').textContent = (P.round > 1 ? `第 ${P.round} 輪・` : '') + `${P.pos}／${P.list.length}・不記成績`;
    } else {
      $('pzNo').textContent = S.number ? '#' + S.number : '試玩';
      $('pzDate').textContent = rzDayLabel(S.day) + (S.number ? '' : '・不記成績');
    }
    renderBoard();
  }

  function categoryLabel(key) {
    const list = Array.isArray(S.settings.categories) ? S.settings.categories : [];
    const c = list.find(x => x && x.key === key);
    return (c && c.label) || RZ_CATEGORY_LABELS[key] || key;
  }

  const NEXT_HINT = { 1: '再 3 塊（共 4 塊）', 2: '再 5 塊（共 9 塊）', 3: '十字 5 塊歸位', 4: '9 塊全部歸位＋縣市', 5: '完整照片＋鄉鎮市區、店名字數' };

  function renderBoard() {
    const used = S.tries.length;
    const stage = S.done ? RZ_MAX_TRIES : rzStage(used);   // 結束後所有提示都打開
    const marks = marksNow();

    $('pzLeft').textContent = S.done
      ? (rzPassed(marks) ? `第 ${used} 次猜中${brandOnly(marks) ? '品牌' : ''}` : `${RZ_MAX_TRIES} 次都沒猜中`)
      : `第 ${used + 1} 次機會，共 ${RZ_MAX_TRIES} 次`;
    $('pzSlots').innerHTML = Array.from({ length: RZ_MAX_TRIES }, (_, i) =>
      `<span class="pz-slot${!S.done && i === used ? ' now' : ''}">${i < used ? RZ_CLUES[marks[i]].emoji : ''}</span>`).join('');

    Board.show(stage);   // 結束後是完整照片

    const chips = [`<span class="pz-tag">分類：${esc(categoryLabel(S.category))}</span>`];
    if (stage >= 5 && S.hints.city) chips.push(`<span class="pz-tag">縣市：${esc(S.hints.city)}</span>`);
    if (stage >= 6) {
      if (S.hints.district) chips.push(`<span class="pz-tag">鄉鎮市區：${esc(S.hints.district)}</span>`);
      if (S.hints.nameLength) chips.push(`<span class="pz-tag">店名 ${S.hints.nameLength} 個字</span>`);
    }
    if (!S.done && NEXT_HINT[stage]) chips.push(`<span class="pz-tag pz-tag-gray">猜錯會給：${NEXT_HINT[stage]}</span>`);
    $('pzHints').innerHTML = chips.join('');

    $('pzTries').innerHTML = S.tries.map((id, i) => {
      const k = marks[i], c = RZ_CLUES[k];
      if (id === null) return `<li class="pz-try skip"><span class="pz-try-emoji">${c.emoji}</span><span class="pz-try-name">跳過</span></li>`;
      const s = S.shops.byId[id] || { name: id, city: '', town: '' };
      return `<li class="pz-try ${k}"><span class="pz-try-emoji">${c.emoji}</span>`
        + `<span class="pz-try-name">${esc(s.name)}<small>${esc(s.city + s.town)}</small></span>`
        + `<span class="pz-try-clue">${esc(c.text)}</span></li>`;
    }).join('');

    $('pzBar').hidden = S.done;
    PANEL.classList.toggle('pz-playing', !S.done);
    if (S.done) renderReveal();
    else $('pzReveal').hidden = true;
  }

  // ── 3×3 拼圖板（2026-12-01 起取代馬賽克；原型 D:\#Claude\mockups\razuru-tiles\proto，August 定綠框、動畫照原型）──
  // 照片正中央的正方形切 9 塊（t0～t8，位置 0＝左上 … 8＝右下），順序由 tiles.seed 決定（rzDeal），每階的位置見 rzStageLayout。
  // 每塊是一個 F×F 的 div，用 transform 移動、縮放（陰影、模糊、圓角跟著縮，所以數值寫大一點）。
  //   1→2：第 1 塊縮一半滑到左上，另外 3 塊浮現　　2→3：縮到 2/3，另外 5 塊浮現（每塊都不在原位）
  //   3→4：收成一疊、洗牌、發成九宮格，十字 5 塊歸位加綠框　　4→5：四個角飛回原位、縫隙合起來，蓋一張 canvas 畫的無縫正方形
  //   5→6：從正方形拉遠成完整照片 s4　　提早猜中（第 1～4 階）：拼圖淡出、完整照片淡入
  // 一階一階載：只載這一階要的照片，再預載下一階的（rzStageFiles）。中途回來、一下跳好幾階、背景分頁、
  // 系統設定「減少動態效果」：直接畫那一階，不播動畫
  const Board = (() => {
    const frame = $('pzFrame');
    const GAP = 8 / 340, RAD = 18 / 340;   // 塊之間的留白、滿版時的圓角（佔框的比例；原型框 340 px 時是 8、18 px）
    const EASE = 'cubic-bezier(.2,.8,.2,1)';
    const S2 = [[0, 0], [1, 0], [0, 1], [1, 1]];   // 第 2 階 2×2：左上、右上、左下、右下
    const DESC = ['', '1 塊', '4 塊', '9 塊打亂', '十字 5 塊歸位', '9 塊全部歸位', '完整照片'];
    const CAN_ANIM = typeof frame.animate === 'function' && typeof frame.getAnimations === 'function';
    const reduce = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
    const PC = [];   // 9 塊，PC[p]＝原本在第 p 位的那一塊
    const MK = [];   // 第 4 階的綠框（RZ_CROSS 的位置）
    const SQ = document.createElement('canvas');
    let FULL = document.createElement('img');
    let F = 340, G = 8, R = 18, VH = 800, measuredW = 0;
    let deal = null, urls = {}, loads = {}, imgs = {};
    let gen = 0, running = 0, cur = 0, target = 0, relayout = false;

    // 讀螢幕軟體用：這一階是什麼（不設在框上：框設 role=img 的話，裡面的「載入失敗，點這裡重試」會讀不到）
    const A11Y = document.createElement('div');
    A11Y.className = 'pz-a11y';
    A11Y.setAttribute('role', 'img');
    frame.appendChild(A11Y);
    for (let p = 0; p < 9; p++) {
      const el = document.createElement('div');
      el.className = 'pz-pc';
      el.dataset.p = String(p);
      frame.appendChild(el);
      PC.push(el);
    }
    SQ.className = 'pz-sq';
    frame.appendChild(SQ);
    FULL.className = 'pz-full';
    FULL.alt = '';
    frame.appendChild(FULL);
    RZ_CROSS.forEach(() => { const m = document.createElement('div'); m.className = 'pz-mk'; frame.appendChild(m); MK.push(m); });

    // ── 位置：{ x, y, s（邊長）}；一塊的狀態 q＝{ x, y, s, o（透明度）, r（旋轉）, b（模糊）, sh（浮起的陰影）, rad（圓角）} ──
    const rect2 = i => { const s = (F - G) / 2; return { x: S2[i][0] * (s + G), y: S2[i][1] * (s + G), s }; };
    const rect3 = (slot, g) => { const s = (F - 2 * g) / 3; return { x: (slot % 3) * (s + g), y: Math.floor(slot / 3) * (s + g), s }; };
    const slot4 = p => (RZ_CROSS.includes(p) ? p : deal.corner[p]);
    const tf = q => `translate(${q.x + q.s / 2}px, ${q.y + q.s / 2}px) rotate(${q.r || 0}deg) translate(${-q.s / 2}px, ${-q.s / 2}px) scale(${q.s / F})`;
    const css = q => ({
      transform: tf(q),
      opacity: String(q.o),
      filter: `blur(${q.b || 0}px)`,
      boxShadow: q.sh ? '0 40px 80px rgba(0,0,0,.40)' : '0 0 0 rgba(0,0,0,0)',
      borderRadius: `${q.rad ?? R}px`,
    });
    const hidden = () => ({ x: F / 2, y: F / 2, s: 1, o: 0 });
    const emerge = r => { const k = 0.72; return { x: r.x + r.s * (1 - k) / 2, y: r.y + r.s * (1 - k) / 2 + 16, s: r.s * k, o: 0, b: 20 }; };
    const lift = (r, k = 1.12) => ({ x: r.x - r.s * (k - 1) / 2, y: r.y - r.s * (k - 1) / 2, s: r.s * k, o: 1, sh: true });
    const ABORT = new Error('換題了');
    function put(el, q) { el._q = q; Object.assign(el.style, css(q)); }
    function move(el, to, ms, { ease = EASE, delay = 0, via = null } = {}) {
      const frames = [css(el._q)];
      if (via) frames.push(Object.assign(css(via), { offset: 0.5 }));
      frames.push(css(to));
      const a = el.animate(frames, { duration: ms, delay, easing: ease, fill: 'both' });
      return a.finished.then(() => { put(el, to); a.cancel(); });
    }
    const wait = ms => { const g = gen; return new Promise((res, rej) => setTimeout(() => (g === gen ? res() : rej(ABORT)), ms)); };
    function cancelAnims() { if (CAN_ANIM) frame.getAnimations({ subtree: true }).forEach(a => a.cancel()); }

    // ── 框的大小：跟著版面寬度（最大 480，也不超過畫面高的 55%）。寬度沒變就不重算：
    //    手機鍵盤打開只改高度，打字送出時（renderBoard 會叫 show）框不能跟著縮 ──
    function measure() {
      const w = frame.parentElement.clientWidth;
      if (!w || w === measuredW) return false;
      measuredW = w;
      VH = Math.max(window.innerHeight || 0, document.documentElement.clientHeight || 0) || 800;
      const f = Math.floor(Math.min(w, 480, Math.max(260, VH * 0.55)));
      if (f === F && frame.style.width) return false;
      F = f; G = F * GAP; R = F * RAD;
      frame.style.width = `${F}px`;
      PC.forEach(el => { el.style.width = el.style.height = `${F}px`; });
      return true;
    }

    // ── 直接畫第 n 階（不播動畫）──
    function layout(n) {
      const L = Array.from({ length: 9 }, hidden);
      const lay = rzStageLayout(deal, n);
      if (lay.grid === 'full') for (let p = 0; p < 9; p++) L[p] = Object.assign(rect3(p, 0), { o: 0, rad: 0 });
      lay.pieces.forEach(({ p, slot }) => {
        L[p] = lay.grid === 1 ? { x: 0, y: 0, s: F, o: 1 }
             : lay.grid === 2 ? Object.assign(rect2(slot), { o: 1 })
             : lay.grid === 3 ? Object.assign(rect3(slot, G), { o: 1 })
             : Object.assign(rect3(slot, 0), { o: 1, rad: 0 });
      });
      return L;
    }
    function render(n) {
      cancelAnims();
      const L = layout(n);
      PC.forEach((el, p) => { el.style.zIndex = ''; put(el, L[p]); });
      markers(n === 4, false);
      square(n === 5);
      fullPhoto(n === 6);
      reached(n);
    }
    function reached(n) {
      cur = n;
      frame.dataset.stage = String(n);
      A11Y.setAttribute('aria-label', `題目照片：${DESC[n] || ''}`);
    }
    function markers(on, animate = true) {
      const r0 = R * rect3(0, G).s / F;   // 跟第 3、4 階的塊一樣圓
      MK.forEach((m, i) => {
        const r = rect3(RZ_CROSS[i], G);
        Object.assign(m.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.s}px`, height: `${r.s}px`, borderRadius: `${r0}px`,
          transitionDelay: animate && on ? `${i * 70}ms` : '0ms' });
        if (!animate) m.style.transition = 'none';
        m.classList.toggle('on', on);
        if (!animate) { void m.offsetWidth; m.style.transition = ''; }
      });
    }
    // 第 5 階拼好後蓋一張無縫正方形：9 塊各自縮放，交界會有很淡的白線。在 canvas 上照整數像素畫，交界剛好接上
    function square(on) {
      if (on) {
        const dpr = Math.min(window.devicePixelRatio || 1, 3), W = Math.round(F * dpr), cut = i => Math.round(i * W / 3);
        SQ.width = SQ.height = W;   // 設大小同時清空
        const c = SQ.getContext('2d');
        c.imageSmoothingQuality = 'high';
        for (let p = 0; p < 9; p++) {
          const im = imgs[RZ_TILE_KEYS[p]], col = p % 3, row = Math.floor(p / 3);
          if (im) c.drawImage(im, cut(col), cut(row), cut(col + 1) - cut(col), cut(row + 1) - cut(row));
        }
        SQ.style.width = SQ.style.height = `${F}px`;
      }
      Object.assign(SQ.style, { opacity: on ? '1' : '0', visibility: on ? 'visible' : 'hidden' });
    }
    // 完整照片：寬 F（太高就縮到畫面高的 62%、左右置中）；from＝放大到正中央的正方形剛好填滿框（第 5 階的畫面）
    function fullBox() {
      const im = imgs.s4;
      return rzFullBox(F, im.naturalWidth || 1, im.naturalHeight || 1, Math.max(F, Math.round(VH * 0.62)));
    }
    function placeFull(b, transform, opacity) {
      Object.assign(FULL.style, { left: `${b.left}px`, width: `${b.w}px`, height: `${b.h}px`, transform,
        opacity: String(opacity), visibility: 'visible' });
    }
    function fullPhoto(on) {
      if (on && imgs.s4) {
        const b = fullBox();
        placeFull(b, 'none', 1);
        frame.style.height = `${b.h}px`;
      } else {
        Object.assign(FULL.style, { opacity: '0', visibility: 'hidden' });
        frame.style.height = `${F}px`;
      }
      frame.classList.toggle('clip', !!(on && imgs.s4));
    }

    // ── 各階的動畫（數值照原型）──
    async function to2() {   // 第 1 塊縮一半滑到左上，另外 3 塊從背景浮現
      const [a, ...nw] = deal.order.slice(0, 4);
      const jobs = [move(PC[a], Object.assign(rect2(0), { o: 1 }), 560)];
      nw.forEach((p, i) => {
        const r = rect2(i + 1);
        put(PC[p], emerge(r));
        jobs.push(move(PC[p], Object.assign({}, r, { o: 1 }), 560, { delay: 300 + i * 140 }));
      });
      await Promise.all(jobs);
    }
    async function to3() {   // 4 塊縮到 2/3（往左上），另外 5 塊浮現
      await Promise.all(deal.order.map((p, k) => {
        const r = rect3(RZ_S3_SLOTS[k], G);
        if (k < 4) return move(PC[p], Object.assign({}, r, { o: 1 }), 520);
        put(PC[p], emerge(r));
        return move(PC[p], Object.assign({}, r, { o: 1 }), 560, { delay: 320 + (k - 4) * 120 });
      }));
    }
    async function to4() {   // 收成一疊 → 洗牌兩次 → 發成九宮格（十字放對、四個角放錯）→ 綠框
      const s = (F - 2 * G) / 3, c = (F - s) / 2;
      const jit = () => Math.random() * 2 - 1;
      const dealOrder = [0, 1, 2, 3, 4, 5, 6, 7, 8].map(slot => PC.findIndex((_, p) => slot4(p) === slot));   // 第 1～9 格各發哪一塊
      let stack = rzShuffle([0, 1, 2, 3, 4, 5, 6, 7, 8], Math.random);   // 由下往上
      const setZ = () => stack.forEach((p, i) => { PC[p].style.zIndex = String(10 + i); });
      setZ();
      await Promise.all(stack.map((p, i) => move(PC[p], { x: c + jit() * 4, y: c + jit() * 4, s, o: 1, r: jit() * 8, sh: true }, 460,
        { ease: 'cubic-bezier(.4,0,.2,1)', delay: i * 40 })));
      for (let round = 0; round < 2; round++) {
        await Promise.all(stack.map((p, i) => { const d = i % 2 ? 1 : -1; return move(PC[p], Object.assign({}, PC[p]._q, { x: c + d * s * 0.62, r: d * (8 + jit() * 3) }), 210, { ease: 'ease-out' }); }));
        stack = round === 1 ? dealOrder.slice().reverse() : rzShuffle(stack, Math.random);   // 最後一次疊成發牌順序：最上面那張發到第 1 格
        setZ();
        await Promise.all(stack.map(p => move(PC[p], Object.assign({}, PC[p]._q, { x: c + jit() * 4, y: c + jit() * 4, r: jit() * 8 }), 210, { ease: 'ease-in' })));
      }
      await Promise.all(dealOrder.map((p, i) => move(PC[p], Object.assign(rect3(slot4(p), G), { o: 1 }), 380, { delay: i * 95 })));
      PC.forEach(el => { el.style.zIndex = ''; });
      markers(true);
      await wait(250 + RZ_CROSS.length * 70);
    }
    async function to5() {   // 綠框收掉 → 四個角浮起、飛回正確的角、落下 → 縫隙合起來
      markers(false);
      RZ_CORNERS.forEach((p, i) => { PC[p].style.zIndex = String(40 + i); });
      await Promise.all(RZ_CORNERS.map((p, i) => move(PC[p], lift(rect3(deal.corner[p], G)), 260, { ease: 'ease-out', delay: i * 60 })));
      await Promise.all(RZ_CORNERS.map((p, i) => {
        const a = rect3(deal.corner[p], G), b = rect3(p, G);
        const mid = lift({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 - 22, s: a.s }, 1.22);
        return move(PC[p], lift(b), 680, { ease: 'cubic-bezier(.45,0,.25,1)', delay: i * 80, via: mid });
      }));
      await Promise.all(RZ_CORNERS.map((p, i) => move(PC[p], Object.assign(rect3(p, G), { o: 1 }), 300, { ease: 'cubic-bezier(.3,1.45,.55,1)', delay: i * 50 })));
      RZ_CORNERS.forEach(p => { PC[p].style.zIndex = ''; });
      await Promise.all(PC.map((el, p) => move(el, Object.assign(rect3(p, 0), { o: 1, rad: 0 }), 460, { ease: 'cubic-bezier(.4,0,.2,1)', delay: 120 })));
      square(true);
    }
    async function to6() {   // 換成完整照片（先放大到跟第 5 階一樣），再拉遠、框跟著變成照片的比例
      const b = fullBox();
      placeFull(b, b.from, 0);
      frame.classList.add('clip');
      const fade = FULL.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, fill: 'forwards' });
      await fade.finished;
      FULL.style.opacity = '1';
      fade.cancel();
      PC.forEach(el => put(el, Object.assign({}, el._q, { o: 0 })));
      square(false);
      await grow(FULL.animate([{ transform: b.from }, { transform: 'none' }], { duration: 1000, easing: 'cubic-bezier(.45,0,.2,1)', fill: 'forwards' }), b, 1000);
      FULL.style.transform = 'none';
    }
    async function toEnd() {   // 提早猜中（第 1～4 階）：拼圖淡出、完整照片淡入，框變成照片的比例
      const b = fullBox();
      markers(false);
      placeFull(b, 'none', 0);
      frame.classList.add('clip');
      const fade = FULL.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 500, easing: 'ease', fill: 'forwards' });
      await Promise.all(PC.map(el => move(el, Object.assign({}, el._q, { o: 0 }), 300)).concat([grow(fade, b, 500)]));
      FULL.style.opacity = '1';
    }
    // 框的高度從 F 變成照片的高度，跟 a（照片的動畫）一起結束
    async function grow(a, b, ms) {
      const h = frame.animate([{ height: `${F}px` }, { height: `${b.h}px` }], { duration: ms, easing: 'cubic-bezier(.45,0,.2,1)', fill: 'forwards' });
      await Promise.all([a.finished, h.finished]);
      frame.style.height = `${b.h}px`;
      a.cancel();
      h.cancel();
    }
    const STEPS = { 1: to2, 2: to3, 3: to4, 4: to5, 5: to6 };

    // ── 照片：一張只載一次；載好（解碼完）才放上去，動畫中途不會閃 ──
    function load(key) {
      if (!loads[key]) {
        const g = gen, im = new Image();
        im.decoding = 'async';
        im.src = urls[key];
        const settled = () => new Promise(r => {   // 載完（成功或失敗）
          if (im.complete) { r(); return; }
          im.addEventListener('load', r, { once: true });
          im.addEventListener('error', r, { once: true });
        });
        const ok = () => {
          if (!(im.complete && im.naturalWidth > 0)) throw new Error('照片載入失敗');
          if (g === gen) imgs[key] = im;
          return im;
        };
        // decode() 失敗（有的瀏覽器照片還沒載完就先放棄解碼）時改等載完，載得到就照樣用
        loads[key] = (im.decode ? im.decode().catch(settled) : settled())
          .then(ok)
          .catch(e => { if (g === gen) delete loads[key]; throw e; });   // 失敗的下次重試
      }
      return loads[key];
    }
    function preload(n) { if (n <= 6) rzStageFiles(deal, n).forEach(k => load(k).catch(() => { /* 輪到它時再顯示失敗 */ })); }
    async function ensure(n) {
      const keys = rzStageFiles(deal, n), g = gen;
      if (keys.some(k => !imgs[k])) frame.classList.add('loading');
      try { await Promise.all(keys.map(load)); } finally { if (g === gen) frame.classList.remove('loading'); }
      if (g !== gen) return;
      keys.forEach(k => {
        if (k === 's4') {   // 載好的那張直接放進框裡，不用再載一次
          const im = imgs.s4;
          if (FULL !== im) { im.className = 'pz-full'; im.alt = ''; im.style.cssText = FULL.style.cssText; frame.replaceChild(im, FULL); FULL = im; }
        } else {
          PC[RZ_TILE_KEYS.indexOf(k)].style.backgroundImage = `url(${JSON.stringify(urls[k])})`;
        }
      });
    }

    // ── 往 target 走：差一階播動畫，差好幾階直接畫；換題（gen 變了）就停 ──
    async function pump() {
      if (running === gen) return;
      const g = running = gen;
      try {
        while (g === gen && cur !== target) {
          const anim = CAN_ANIM && !reduce.matches && cur >= 1 && document.visibilityState !== 'hidden';
          const step = !anim ? null : target === cur + 1 ? STEPS[cur] : target === 6 && cur < 5 ? toEnd : null;
          const n = step === toEnd ? 6 : step ? cur + 1 : target;
          try {
            await ensure(n);
          } catch (e) {   // 照片載不到：顯示「點這裡重試」
            if (g === gen) frame.classList.add('broken');
            return;
          }
          if (g !== gen) return;
          if (step) {
            frame.dataset.busy = '1';
            try {
              await step();
              if (g !== gen) return;
              reached(n);
            } catch (e) {
              if (g !== gen) return;
              console.error('[razuru] 拼圖動畫', e);
              render(n);   // 動畫出錯就直接畫
            }
          } else {
            render(n);
          }
          if (n < 6) preload(n + 1);
        }
      } finally {
        if (running === g) running = 0;
        if (g === gen) {
          frame.dataset.busy = '0';
          if (relayout) { relayout = false; if (measure() && cur) render(cur); }
          hook('ready');   // 照片放上去了（或顯示載入失敗）：finder 收起載入畫面
        }
      }
    }

    // 換題：清掉上一題的照片和動畫，從頭開始
    function reset(img, seed) {
      gen++;
      cancelAnims();
      deal = rzDeal(seed);
      urls = img;
      loads = {};
      imgs = {};
      cur = target = 0;
      relayout = false;
      measure();
      PC.forEach(el => { el.style.backgroundImage = ''; el.style.zIndex = ''; put(el, hidden()); });
      markers(false, false);
      square(false);
      fullPhoto(false);
      frame.classList.remove('loading', 'broken');
      frame.dataset.stage = '0';
      frame.dataset.busy = '0';
    }
    // 要顯示第 n 階（renderBoard 每次都會叫；同一階不重畫）
    function show(n) {
      if (running !== gen && measure() && cur) render(cur);   // 寬度變了（例如剛從隱藏變成顯示）
      target = n;
      pump();
    }
    function retry() {
      frame.classList.remove('broken');
      pump();
    }
    // 版面寬度變了就重畫：視窗縮放、面板關著時轉了手機（面板關著時寬度是 0，不算；重新打開時叫一次）
    function fit() {
      const w = frame.parentElement.clientWidth;
      if (!deal || !w || w === measuredW) return;   // 寬度沒變（手機鍵盤打開只改高度）不重畫
      if (running === gen) { relayout = true; return; }   // 動畫跑完再重畫
      if (measure() && cur) render(cur);
    }
    let rt = null;
    window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(fit, 150); });
    return { reset, show, retry, fit };
  })();
  $('pzImgRetry').addEventListener('click', () => {
    if (!S.practice) { reloadGame(); return; }   // 每日題：進度存在這台裝置，重新整理不會不見
    Board.retry();                               // 練習：重新整理會重新洗牌，只重載照片
  });

  // ── 下方搜尋列：只能從清單選店 ──
  const input = $('pzInput'), sug = $('pzSuggest'), guessBtn = $('pzGuess'), skipBtn = $('pzSkip');
  let shown = [];

  function renderSuggest() {
    shown = rzSearch(S.list, input.value, 8);
    if (!input.value.trim()) { sug.hidden = true; sug.innerHTML = ''; return; }
    sug.innerHTML = shown.length
      ? shown.map((s, i) => {
          const tried = S.tries.includes(s.id);
          return `<li><button type="button" class="pz-sug" data-i="${i}"${tried ? ' disabled' : ''}>`
            + `<span>${esc(s.name)}</span><span class="pz-sug-town">${tried ? '已猜過' : esc(s.city + s.town)}</span></button></li>`;
        }).join('')
      : '<li class="pz-sug-empty">找不到這家店（清單只有營業中的店）</li>';
    sug.hidden = false;
  }
  function pick(s) {
    S.selected = s;
    input.value = s.name;
    sug.hidden = true;
    guessBtn.disabled = false;
  }
  input.addEventListener('input', () => { S.selected = null; guessBtn.disabled = true; renderSuggest(); });
  input.addEventListener('focus', () => { if (!S.selected && input.value.trim()) renderSuggest(); });
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (S.selected) { submitTry(S.selected.id); return; }
      const first = shown.find(s => !S.tries.includes(s.id));
      if (first) pick(first);
    } else if (e.key === 'Escape' && !sug.hidden) {
      sug.hidden = true;
      e.stopPropagation();   // 只收清單，不要連面板一起關（finder.html 的 Escape 會關面板）
    }
  });
  sug.addEventListener('click', e => {
    const b = e.target.closest('.pz-sug');
    if (!b || b.disabled) return;
    const s = shown[Number(b.dataset.i)];
    if (s) { pick(s); input.blur(); }
  });
  guessBtn.addEventListener('click', () => { if (S.selected) submitTry(S.selected.id); });

  // 跳過也算用掉一次：3 秒內按第二下才算，避免誤觸（不用 confirm()）
  let skipTimer = null;
  function disarmSkip() {
    clearTimeout(skipTimer);
    skipTimer = null;
    skipBtn.textContent = '跳過';
    skipBtn.classList.remove('armed');
  }
  // 換題時把搜尋列清乾淨（練習換題、過了 00:00 重讀）
  function clearBar() {
    disarmSkip();
    input.value = '';
    sug.hidden = true;
    guessBtn.disabled = true;
  }
  skipBtn.addEventListener('click', () => {
    if (!skipTimer) {
      skipBtn.textContent = '確定跳過？';
      skipBtn.classList.add('armed');
      skipTimer = setTimeout(disarmSkip, 3000);
      return;
    }
    disarmSkip();
    submitTry(null);
  });

  const gaNo = () => (S.number ? String(S.number) : 'trial');

  // 猜一次（id＝店家 ID；跳過＝null）
  function submitTry(id) {
    if (S.done || (id !== null && S.tries.includes(id))) return;
    S.tries = S.tries.concat([id]);
    S.done = rzEnded(marksNow());
    if (!S.practice) {   // 練習不存進度
      const play = { day: S.day, number: S.number, tries: S.tries, done: S.done };
      if (S.done) { const x = extraNow(); play.solved = rzPassed(marksNow()); if (x.m) play.m = x.m; if (x.p) play.p = x.p; }   // 還沒存好就關掉：之後補存（settleStale）
      if (!lsSet(keyOf(LS_PLAY, S.owner), play)) S.noStorage = true;
    }
    if (S.tries.length === 1) ga('puzzle_play', { puzzle_number: gaNo() });
    S.selected = null;
    input.value = '';
    sug.hidden = true;
    guessBtn.disabled = true;
    renderBoard();
    if (S.done) { finish(); return; }
    const c = RZ_CLUES[rzMarks([id], S.shops.byId, S.answer)[0]];
    toast(c.emoji + ' ' + c.text);
    SCROLLER.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function finish() {
    const passed = rzPassed(marksNow());
    ga('puzzle_finish', { puzzle_number: gaNo(), result: passed ? String(S.tries.length) : 'X', category: S.category });
    $('pzReveal').scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (S.number) {
      const who = S.owner;
      const st = await recordCurrent();
      if (S.owner !== who) return;   // 還在存就登入、換帳號了：畫面由 onSwitch 處理
      S.stats = st;
      renderReveal();
    }
  }

  // ── 公布答案：店家資訊與店家頁連結一定要有（規格 §一）；署名只在這裡顯示 ──
  function renderReveal() {
    const a = S.answer;
    const marks = marksNow();
    $('pzReveal').hidden = false;
    $('pzRvTitle').textContent = rzPassed(marks)
      ? `🎉 ${brandOnly(marks) ? '猜中品牌，過關！' : '猜中了！'}${S.tries.length}/${RZ_MAX_TRIES}`
      : '這次沒猜中，答案是';
    $('pzRvName').textContent = a.name;
    $('pzRvTown').textContent = a.city + a.town;
    $('pzRvNote').textContent = S.revealNote;
    $('pzRvNote').hidden = !S.revealNote;

    const credit = $('pzRvCredit');
    credit.textContent = '';
    if (S.credit) {
      credit.append('📷 照片：');
      if (/^https:\/\/[^\s"'<>]+$/.test(S.credit.link)) {   // 建題時規則已檢查過，這裡再擋一次
        const link = document.createElement('a');
        link.href = S.credit.link;
        link.target = '_blank';
        link.rel = 'noopener nofollow ugc';
        link.textContent = S.credit.name;
        credit.append(link);
      } else {
        credit.append(S.credit.name);
      }
    }
    credit.hidden = !S.credit;

    const links = [`<a class="pz-lbtn pz-lbtn-shop" href="shop.html?id=${encodeURIComponent(a.id)}" target="_blank" rel="noopener">🍜 店家介紹</a>`];
    if (/^https:\/\/(www\.)?instagram\.com\/[^\s"'<>]+$/.test(a.ig)) {
      links.push(`<a class="pz-lbtn pz-lbtn-ig" href="${esc(a.ig)}" target="_blank" rel="noopener">Instagram</a>`);
    }
    $('pzRvLinks').innerHTML = links.join('');
    $('pzRvGrid').textContent = marks.map(k => RZ_CLUES[k].emoji).join('');
    renderStats();
    renderAnnual();
    renderSave();
    if (S.practice) {   // 練習：沒有倒數，換成「下一題」
      clearInterval(tick);
      $('pzRvNext').innerHTML = '<button type="button" class="pz-cta" data-act="practice-next">下一題</button>';
    } else {
      startCountdown($('pzRvNext'));
    }
  }
  $('pzRvLinks').addEventListener('click', e => {
    if (e.target.closest('.pz-lbtn-shop')) ga('shop_page_open', { shop_id: S.answer.id, shop_name: S.answer.name, source: 'puzzle' });
  });

  function renderStats() {
    const box = $('pzRvStats');
    if (S.practice) { box.innerHTML = '<p class="pz-stats-note">練習模式不記成績、不送 GA。</p>'; return; }
    if (!S.number) { box.innerHTML = '<p class="pz-stats-note">試玩期間不記成績、不算連勝。</p>'; return; }
    const s = S.stats;
    if (!s) { box.innerHTML = '<p class="pz-stats-note">成績讀取中…</p>'; return; }
    const cell = (v, label) => `<div class="pz-stat"><b>${v}</b><span>${label}</span></div>`;
    box.innerHTML = '<div class="pz-stats">' + cell(s.streak, '連勝') + cell(s.maxStreak, '最高連勝')
      + cell(s.playStreak, '連續遊玩') + cell(s.maxPlayStreak, '最高紀錄') + '</div>';
  }

  // 年度積分（2026-12-06，annual-points-system.md 3c、T8）：同一題今年已經算過分（重出），成績下方寫「這題今年算過了」。
  // 只給一般會員看：訪客、警示用戶本來就不算分。身分看 readRole()：finder 讀好了就直接用；還沒讀好（重新整理、一打開就是結束畫面）
  // 就自己讀一次 users（同一個帳號只讀一次；確定要寫才讀），讀不到先不寫。那一年的年度設定有猜謎才寫（還沒公布＝不算分）。
  // 設定跟「我的獎章」共用（js/badges.js badgesAnnualConfig，整個 session 讀一次）；判斷用 js/badge-core.js annualPuzzleScore
  // （同一套：照題號順序、作廢的跳過、同一題一年只算第一次）。快取裡的舊版沒有這些函式＝不寫
  let annualSeq = 0;
  async function renderAnnual() {
    const box = $('pzRvAnnual');
    const my = ++annualSeq;
    box.hidden = true;
    const num = S.number, stats = S.stats, user = S.user;
    if (S.practice || !num || !stats || !user) return;
    if (typeof badgesAnnualConfig !== 'function' || typeof annualPuzzleScore !== 'function' || typeof annualPuzzleYear !== 'function') return;
    const year = annualPuzzleYear(S.settings.launchDate, num);
    if (!year) return;
    let cfg = null;
    try { cfg = await badgesAnnualConfig(); } catch (e) { cfg = null; }
    const stale = () => my !== annualSeq || S.number !== num || S.stats !== stats || S.user !== user;   // 等的時候畫面換了、換了帳號
    if (stale()) return;
    const yc = cfg && cfg.years && cfg.years[year];
    if (!yc || !yc.sources.some(s => s.type === 'puzzle')) return;
    const results = (stats.results && typeof stats.results === 'object') ? stats.results : {};
    const voids = Array.isArray(S.settings.voidNumbers) ? S.settings.voidNumbers : [];
    if (!results[num] || voids.includes(num)) return;   // 作廢的題目大家都不算，不用講
    const r = annualPuzzleScore({ base: [], shopBonus: [] }, year, { results, launchDate: S.settings.launchDate, voidNumbers: voids });
    if (r.items.some(i => i.num === num)) return;   // 今年第一次：有算分
    if (!(await member(user)) || stale()) return;
    box.textContent = '這題今年算過了：年度積分只算第一次，連勝、遊玩照算';
    box.hidden = false;
  }
  // 一般會員：auth 是同一個帳號、身分不是警示用戶（readRole：finder 讀好了就用，不然自己讀）；讀不到當不是
  async function member(user) {
    if (!auth.currentUser || auth.currentUser.uid !== user.uid || S.user !== user) return false;
    try { return (await readRole()) !== 'warned'; } catch (e) { return false; }
  }

  // 沒登入：成績下方灰色小字＋「登入即可保存」按鈕（規格 §三「登入與成績」）
  // 警示用戶：同一句「您的帳號目前受到限制」（js/challenges.js、js/stamps.js），下面說成績只存在這台裝置，不放登入鈕
  function renderSave() {
    const box = $('pzRvSave');
    if (!S.number) { box.hidden = true; return; }
    if (restricted()) {
      box.innerHTML = '您的帳號目前受到限制<br>'
        + (S.noStorage ? '這台裝置的瀏覽器不能存成績。' : '成績只存在這台裝置，清除瀏覽資料後會消失。');
      box.hidden = false;
      return;
    }
    if (S.user) {
      box.textContent = S.saveFailed ? '成績暫時存在這台裝置，下次打開這頁會再存到帳號。' : '';
      box.hidden = !S.saveFailed;
      return;
    }
    box.innerHTML = (S.noStorage ? '這台裝置的瀏覽器不能存成績。' : '成績只存在這台裝置，清除瀏覽資料後會消失。')
      + '<button type="button" class="pz-link-btn" data-act="save-login">登入即可保存</button>';
    box.hidden = false;
  }

  // ── 分享：手機（觸控螢幕）用系統分享選單，電腦複製到剪貼簿（規格 §三「分享」）──
  $('pzRvShare').addEventListener('click', async () => {
    const marks = marksNow();
    const text = rzShareText(S.number, marks, rzPassed(marks), S.practice ? '練習' : '');
    if (navigator.share && window.matchMedia('(pointer: coarse)').matches) {
      try {
        await navigator.share({ text });
        ga('puzzle_share', { method: 'share', puzzle_number: gaNo() });
        return;
      } catch (e) {
        if (e && e.name === 'AbortError') return;   // 自己取消
      }
    }
    if (await copyText(text)) {
      toast('✓ 已複製成績，貼到想分享的地方');
      ga('puzzle_share', { method: 'copy', puzzle_number: gaNo() });
    } else {
      toast('複製失敗');
    }
  });

  // 複製文字：先用 Clipboard API，不行再用舊方法（同 js/card.js _cardCopy）
  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
    } catch (e) { /* 改用舊方法 */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (e) {
      return false;
    }
  }

  // ── 下一題倒數；頁面開著跨過 00:00 就請他載入新題目 ──
  let tick = null;
  function startCountdown(el) {
    clearInterval(tick);
    const update = () => {
      if (!el.isConnected) { clearInterval(tick); return; }
      if (rzTwDay(new Date()) !== S.shownDay) {
        clearInterval(tick);
        el.innerHTML = '新題目已經公布！<button type="button" class="pz-sbtn" data-act="newday">載入新題目</button>';
        return;
      }
      const sec = Math.ceil(rzMsToNextDay(new Date()) / 1000);
      const p = n => String(n).padStart(2, '0');
      el.textContent = `下一題 ${p(Math.floor(sec / 3600))}:${p(Math.floor(sec / 60) % 60)}:${p(sec % 60)} 後公布`;
    };
    update();
    tick = setInterval(update, 1000);
  }

  // ── 玩法說明（頁首的「玩法」按鈕在 finder.html 的面板外殼；Escape 由 finder.html 叫 Razuru.escape()）──
  function openRules() { $('pzRules').hidden = false; lsSet(LS_RULES, 1); }
  function closeRules() { $('pzRules').hidden = true; }
  $('pzRulesBtn').addEventListener('click', openRules);
  $('pzRulesClose').addEventListener('click', closeRules);
  $('pzRulesOk').addEventListener('click', closeRules);
  $('pzRules').addEventListener('click', e => { if (e.target === $('pzRules')) closeRules(); });

  // 面板裡用 data-act 的按鈕（只看面板裡的，finder 其他地方的不管）；點搜尋列以外的地方收起清單
  document.addEventListener('click', e => {
    if (!e.target.closest('#pzBar')) sug.hidden = true;
    const b = e.target.closest('[data-act]');
    if (!b || !ROOT.contains(b)) return;
    if (b.dataset.act === 'reload') reloadGame();
    else if (b.dataset.act === 'newday') { S.newDay = true; queue(); }
    else if (b.dataset.act === 'login') signIn(false);
    else if (b.dataset.act === 'save-login') signIn(true);
    else if (b.dataset.act === 'practice-next') nextPractice();
    else if (b.dataset.act === 'practice-set-update') updateSet();
    else if (b.dataset.act === 'practice-set-clear') clearSet();
  });

  // ── 登入：用 finder 原本的流程（先開隱私說明 #privacyModal，按「以 Google 帳號登入」才登入；js/auth.js）──
  function signIn(fromSave) {
    if (fromSave) ssSet(SS_LOGIN, String(Date.now()));
    if (typeof openPrivacyModal === 'function') openPrivacyModal();
  }
  const skipLogin = $('privacySkipBtn');
  if (skipLogin) skipLogin.addEventListener('click', () => ssDel(SS_LOGIN));

  // ── 成績 ──
  // 作廢的題號（設定裡的清單）。puzzle-core.js 沒有版本參數，上線後約 1 小時新舊檔可能混用：
  // 舊的 puzzle-core 沒有 rzVoidSet、rzComputeStats 也不收第 4 個參數，這時照舊算（只是暫時不跳過作廢日），不要讓存成績出錯
  const voidsNow = () => (typeof rzVoidSet === 'function' ? rzVoidSet(S.settings) : undefined);
  // 那天有沒有題目（休息日、已下架、作廢＝沒有）：算連勝用，讀過就記住。作廢的題號平常看設定的清單（rzVoidSet）就跳過，這裡是保險
  const restCache = {};
  async function isRest(n) {
    if (n in restCache) return restCache[n];
    const launch = S.settings.launchDate;
    let rest = false;
    if (typeof launch === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(launch)) {
      try {
        const snap = await db.collection('puzzleDays').doc(rzDayOfNumber(launch, n)).get();
        rest = !snap.exists || snap.data().status === 'withdrawn' || snap.data().status === 'void';
      } catch (e) {
        rest = false;   // 讀不到就當那天有題目：連勝寧可斷，也不亂加
      }
    }
    restCache[n] = rest;
    return rest;
  }

  const resultsRef = uid => db.collection('puzzleResults').doc(uid);
  async function readAccount(uid) {
    const snap = await resultsRef(uid).get();
    return (snap.exists && rzCleanStats(snap.data())) || rzEmptyStats();
  }
  // 帳號上的成績；沒登入、警示用戶、讀不到＝null
  async function accountNow() {
    const uid = S.owner;
    if (uid === null) return null;
    await settleRole();
    if (uidNow() !== uid || restricted()) return null;
    try { return await readAccount(uid); } catch (e) { console.error('[razuru] 帳號成績讀取失敗', e); return null; }
  }
  // 存好才重算獎章（2026-12-02）：晚 1.5 秒，先讓玩家看到答案；登入時「搬裝置成績＋補記今天」連著寫只算一次。
  // 設定裡沒有 Razuru 獎章時 badgesOnAction 不會多讀（js/badges.js）
  let badgeTimer = 0;
  async function writeAccount(uid, stats) {
    await resultsRef(uid).set(Object.assign(rzStatsDoc(stats), { updatedAt: firebase.firestore.FieldValue.serverTimestamp() }));
    if (typeof badgesOnAction !== 'function') return;
    clearTimeout(badgeTimer);
    badgeTimer = setTimeout(() => {
      try { badgesOnAction('puzzle'); } catch (e) { console.error('[razuru] 獎章', e); }
    }, 1500);
  }

  // 警示用戶（2026-12-04，annual-points-system.md T5）：照樣能玩，成績照訪客的方式只存在這台裝置，不寫進帳號（firestore.rules 也擋）。
  // 身分先看 finder 已經讀好的（js/auth.js：_memberRoleKnown 是 true 時 isWarned 才可信）；finder 還沒讀好就看 readRole() 讀到的（roleCache）
  function restricted() {
    if (!S.user || !auth.currentUser || auth.currentUser.uid !== S.user.uid) return false;
    if (typeof _memberRoleKnown !== 'undefined' && _memberRoleKnown === true) return typeof isWarned !== 'undefined' && isWarned === true;
    return !!roleCache && roleCache.uid === S.user.uid && roleCache.role === 'warned';
  }
  // 存成績、併裝置成績之前先確定身分（2026-12-07）：finder 還沒讀好（重新整理、一打開就是結束畫面、剛登入）就用 readRole() 自己讀一次 users
  // （同一個帳號只讀一次，跟權限檢查、年度那行共用）；讀不到才照一般會員去寫，被規則擋下就跟寫入失敗一樣先存在這台裝置。
  // 之前是直接照一般會員去寫：警示用戶重新整理時被規則擋下，結果下方寫成「暫時存在這台裝置，下次打開這頁會再存到帳號」
  async function settleRole() {
    if (!S.user || !auth.currentUser || auth.currentUser.uid !== S.user.uid) return;
    if (typeof _memberRoleKnown !== 'undefined' && _memberRoleKnown === true) return;
    try { await readRole(); } catch (e) { console.error('[razuru] users', e); }
  }

  // 記一題成績，回傳最新成績（顯示用）。試玩日沒有題號，不記。
  // 會員：先讀帳號上的再寫回（兩台裝置都在玩也不會蓋掉對方），寫不進去就先存這台裝置、下次打開再合併；訪客、警示用戶：只存這台裝置
  // extra＝{ m, p, t }：猜中分店或只有品牌、題目代號（年度積分用，2026-12-03）、猜了哪幾家（2027-01-02）；puzzle-schema.md §一 4.
  // 存給玩這一題的人（S.owner）：中途換了帳號也不會存到新的帳號
  async function recordResult(number, n, solved, extra) {
    if (!number) return null;
    const uid = S.owner;
    if (uid !== null) await settleRole();
    if (uid !== null && uidNow() === uid && !restricted()) {
      try {
        const base = await readAccount(uid);
        if (base.results[number]) { S.saveFailed = false; return base; }   // 已經記過（別台裝置、或重新整理）
        const next = await rzComputeStats(rzWithResult(base.results, number, n, solved, extra), base, isRest, voidsNow());
        await writeAccount(uid, next);
        S.saveFailed = false;
        return next;
      } catch (e) {
        console.error('[razuru] 成績存到帳號失敗，先存在這台裝置', e);
        S.saveFailed = true;
      }
    }
    const k = keyOf(LS_RESULTS, uid);
    const local = rzCleanStats(lsGet(k)) || rzEmptyStats();
    if (local.results[number]) return local;
    const next = await rzComputeStats(rzWithResult(local.results, number, n, solved, extra), local, isRest, voidsNow());
    if (uid === null && S.owner !== null) return next;   // 還在算就登入了：這題已經歸那個帳號（onSwitch 會存），不要留一份給下一個登入的人
    if (!lsSet(k, next)) S.noStorage = true;
    return next;
  }
  // 畫面上這一題（已經結束）的成績。存好了在進度上記一筆 saved，隔天就不用再補存
  const extraNow = () => Object.assign(rzResultExtra(marksNow(), S.answer, S.list, S.img), { t: S.tries });
  async function recordCurrent() {
    const k = keyOf(LS_PLAY, S.owner), day = S.day;
    const st = await recordResult(S.number, S.tries.length, rzPassed(marksNow()), extraNow());
    const play = lsGet(k);
    if (play && play.day === day && play.done && !play.saved) lsSet(k, Object.assign(play, { saved: true }));
    return st;
  }

  // 沒登入時存在這台裝置的成績，登入後就歸這個帳號：先搬到他自己的 key（就算接下來存不進帳號，別的帳號也拿不到）
  async function takeResults() {
    const guest = rzCleanStats(lsGet(LS_RESULTS));
    if (guest && Object.keys(guest.results).length) {
      const k = keyOf(LS_RESULTS, S.owner), own = rzCleanStats(lsGet(k));
      const both = !own ? guest : await rzComputeStats(rzMergeResults(own.results, guest.results),
        { maxStreak: Math.max(own.maxStreak, guest.maxStreak), maxPlayStreak: Math.max(own.maxPlayStreak, guest.maxPlayStreak) }, isRest, voidsNow());
      if (!lsSet(k, both)) return;
    }
    lsDel(LS_RESULTS);
  }

  // 登入時：這台裝置上的成績（訪客時玩的、或寫入失敗暫存的）併進帳號，成功才刪。回傳有沒有搬過去
  // 警示用戶不併（成績留在這台裝置）
  async function syncDevice() {
    const uid = S.owner, k = keyOf(LS_RESULTS, uid);
    await takeResults();
    await settleRole();
    if (uidNow() !== uid || restricted()) return false;
    const local = rzCleanStats(lsGet(k));
    if (!local) return false;
    if (!Object.keys(local.results).length) { lsDel(k); return false; }
    try {
      const base = await readAccount(uid);
      if (Object.keys(local.results).every(no => base.results[no])) { lsDel(k); return false; }   // 帳號上都有了：以帳號的為準
      const prev = {
        maxStreak: Math.max(base.maxStreak, local.maxStreak),
        maxPlayStreak: Math.max(base.maxPlayStreak, local.maxPlayStreak),
      };
      const next = await rzComputeStats(rzMergeResults(base.results, local.results), prev, isRest, voidsNow());
      await writeAccount(uid, next);
      lsDel(k);
      return true;
    } catch (e) {
      console.error('[razuru] 裝置成績併進帳號失敗', e);
      return false;
    }
  }

  // ── 手機鍵盤打開時，把下方搜尋列推到鍵盤上面（鍵盤只縮 visual viewport 時 fixed 不會跟著縮：iPhone，
  //    還有 finder 的 viewport 沒設 interactive-widget 的 Android）──
  if (window.visualViewport) {
    const vv = window.visualViewport;
    const fit = () => {
      const gap = window.innerHeight - vv.height - vv.offsetTop;
      $('pzBar').style.transform = gap > 1 ? `translateY(${-gap}px)` : '';
    };
    vv.addEventListener('resize', fit);
    vv.addEventListener('scroll', fit);
  }

  // ── finder.html 叫的（面板外殼、載入、返回鍵在 finder.html「Razuru」段）──
  window.Razuru = {
    // 每次打開面板：送 puzzle_view（原本是 puzzle.html 每次打開送）；面板關著時轉了手機要重排；
    // 過了 00:00 才再打開就重讀今天的題目（練習模式不用）
    open() {
      ga('puzzle_view');
      Board.fit();
      if (S.started && !S.practice && S.shownDay && rzTwDay(new Date()) !== S.shownDay) { S.newDay = true; queue(); }
      else if (S.started && uidNow() !== S.owner) queue();   // 面板關著的時候換了帳號
    },
    // 關面板：收起玩法說明、搜尋清單、鍵盤
    close() {
      closeRules();
      sug.hidden = true;
      if (document.activeElement === input) input.blur();
      $('pzBar').style.transform = '';
    },
    // Escape：玩法說明開著就只關說明（回傳 true＝處理掉了，finder 不關面板）
    escape() {
      if ($('pzRules').hidden) return false;
      closeRules();
      return true;
    },
  };
})();
