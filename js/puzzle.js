// ── puzzle.js ────────────────────────────────────────────────────────────────
// Razuru 每日拉麵猜謎 遊戲頁（puzzle.html）：權限、讀題目、畫面、成績讀寫、GA4。2026-11-30 第五段新增。
// 計算都在 js/puzzle-core.js（測試：ramen-finder-notes/tests/razuru-puzzle.test.js）。
// 規格：ramen-finder-notes/daily-puzzle-system.md §三、§四；欄位與 localStorage：puzzle-schema.md §一、§四
// 讀：meta/featureFlags（dailyPuzzle.perm）、meta/puzzleSettings（上線日、分類文字）、puzzleDays/{今天}、data/data.json、
//     users/{uid}（perm 不是 all 才讀）、puzzleResults/{uid}（登入時）；算連勝時可能多讀幾天的 puzzleDays（看那天有沒有題目）
// 寫：puzzleResults/{uid}（登入、正式題）；localStorage razuru_results_v1、razuru_play_v1、razuru_rules_seen_v1
// GA4：puzzle_view、puzzle_play、puzzle_finish、puzzle_share、shop_page_open（source＝puzzle）、puzzle_login
// 練習模式（puzzle.html?practice，幹部以上；2026-12-01）：不讀今天的題目、不存成績、不存進度、不送 GA。
//   admin：讀題庫 puzzles（status＝approved）＋Storage 照片網址；也在這裡產生／清空幹部練習題組（寫 puzzlePractice/current）
//   幹部（或 admin 開 ?practice=set）：讀幹部練習題組 puzzlePractice/current（照片網址產生時就放好了）

(function () {
  'use strict';

  // ── Firebase（設定同 puzzle-admin.html）──
  firebase.initializeApp({
    apiKey: "AIzaSyBdN0AYZMM2AU66QcH4BVNJHx1plwQBBYc",
    authDomain: "taiwan-ramen-association.web.app",
    projectId: "taiwan-ramen-association",
    storageBucket: "taiwan-ramen-association.firebasestorage.app",
    messagingSenderId: "66234065738",
    appId: "1:66234065738:web:eb9fc4348a942da66ad7b3"
  });
  const auth = firebase.auth();
  const db = firebase.firestore();
  const provider = new firebase.auth.GoogleAuthProvider();

  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const LS_RESULTS = 'razuru_results_v1';        // 訪客成績（格式同 puzzleResults）；會員寫入失敗時也先暫存這裡
  const LS_PLAY    = 'razuru_play_v1';           // 進行中這一題 { day, number, tries, done }
  const LS_RULES   = 'razuru_rules_seen_v1';     // 看過玩法說明（第一次來才自動打開）
  const SS_LOGIN   = 'razuru_login_from_save';   // 從「登入即可保存」登入：redirect 回來也要送 puzzle_login

  // 練習模式（2026-12-01）：網址帶 ?practice、而且是幹部以上才進得去，其他人照常玩今天的題目。
  // admin 讀題庫；幹部讀 admin 產生的幹部練習題組；admin 開 ?practice=set 也讀題組（看幹部看到的畫面）。
  // 帶 ?practice 整頁都不送 GA（puzzle.html 開頭連 page_view 都不送），測試不算進數據
  const QS = (() => { try { return new URLSearchParams(location.search); } catch (e) { return null; } })();
  const PRACTICE = !!QS && QS.has('practice');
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

  function toast(msg) {
    const t = $('stampToast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(t._t);
    t._t = setTimeout(() => t.classList.remove('show'), 2200);
  }

  try { if (localStorage.getItem('darkMode') === '1') document.body.classList.add('dark'); } catch (e) { /* 照預設 */ }

  // ── 狀態 ──
  const S = {
    user: null,
    started: false,      // 過了權限檢查
    syncedUid: null,     // 哪個帳號已經把裝置成績併進去了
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
  };
  // 練習模式的題目：mode＝'bank'（admin 讀題庫）或 'set'（讀幹部練習題組），list＝能練習的題目，
  // order＝這一輪的順序（list 的索引），pos＝下一題在 order 的位置，round＝第幾輪
  const P = { mode: '', list: [], order: [], pos: 0, round: 1, loading: false, urls: {} };
  // 幹部練習題組（admin 讀題庫時的狀態列）：set＝題組現況 { count, sig, updatedAt }（null＝還沒產生），
  // error＝讀不到的原因，busy＝更新或清空中，skipped＝上次更新時照片網址拿不到、沒放進去的題目 ID
  const PS = { set: null, error: '', busy: false, skipped: [] };

  ga('puzzle_view');

  // 一開始就同時讀（都不用登入）：權限設定、猜謎設定、店家資料
  const pFlags = db.collection('meta').doc('featureFlags').get()
    .then(s => (s.exists ? s.data() : {}))
    .catch(e => { console.error('[razuru] featureFlags', e); return null; });
  const pSettings = db.collection('meta').doc('puzzleSettings').get()
    .then(s => (s.exists ? s.data() : {}))
    .catch(e => { console.error('[razuru] puzzleSettings', e); return {}; });
  const pShops = fetch('data/data.json')
    .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(rows => rzShopsFromData(rows, new Date()))
    .catch(e => { console.error('[razuru] data.json', e); return null; });

  // ── 訊息畫面（讀取中、還沒開放、休息日、下架、還沒公布、讀取失敗）──
  function showState(html) {
    $('state').innerHTML = html;
    $('state').hidden = false;
    $('game').hidden = true;
    $('bar').hidden = true;
    document.body.classList.remove('pz-playing');
  }
  const RELOAD_BTN = '<button type="button" class="login-prompt-btn" data-act="reload">重新整理</button>';
  function showError(msg) {
    showState(`<div class="pz-state-icon">⚠️</div><p><b>${esc(msg || '讀取失敗')}</b></p>
      <p class="pz-sub">請確認網路連線後重新整理。</p>${RELOAD_BTN}`);
  }
  function showNotice(text) {
    $('notice').textContent = text;
    $('notice').hidden = false;
  }

  // 登入者的身分（users/{uid}.role）：同一個帳號讀過就記住（權限檢查和練習模式共用；2026-12-01 從 passGate 抽出來）
  let roleCache = null;
  async function readRole() {
    if (roleCache && roleCache.uid === S.user.uid) return roleCache.role;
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
        <button type="button" class="login-prompt-btn" data-act="login">以 Google 帳號登入</button>`);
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

  // ── 流程：登入狀態一變就排一次。還沒過權限 → 檢查、載入今天的題目；已經在玩 → 登入的話把裝置成績存進帳號 ──
  let busy = false, again = false;
  async function queue() {
    if (busy) { again = true; return; }
    busy = true;
    try {
      do {
        again = false;
        if (!S.started) await run();
        else if (S.user && S.syncedUid !== S.user.uid) await onLogin();
      } while (again);
    } catch (e) {
      console.error('[razuru] 載入失敗', e);   // 意料外的錯誤：不要一直停在「讀取中…」
      if ($('game').hidden) showError('載入失敗');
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
    if (S.user) { S.syncedUid = S.user.uid; await syncDevice(); }
    await loadToday();
  }
  async function onLogin() {
    if (S.practice) { S.syncedUid = S.user.uid; return; }   // 練習模式不碰成績
    // 帶 ?practice、先照常玩了今天的題目（權限開放給所有人時）才登入幹部以上的帳號：重新載入，進練習模式
    if (PRACTICE && (await myLevel()) >= ROLE_LEVEL.director) { location.reload(); return; }
    S.syncedUid = S.user.uid;
    const moved = await syncDevice();
    if (S.done && S.number) S.stats = await recordResult(S.number, S.tries.length, rzSolved(S.tries, S.answerId));
    if (S.done) renderReveal();
    if (moved) toast('✓ 成績已存到帳號');
  }

  auth.onAuthStateChanged(user => {
    S.user = user;
    if (user && ssGet(SS_LOGIN)) { ssDel(SS_LOGIN); ga('puzzle_login'); }
    queue();
  });

  // ── 今天的題目 ──
  async function loadToday() {
    showState('<p class="pz-sub">讀取中…</p>');
    const day = rzTwDay(new Date());   // 用手機時間；讀得到哪一題由 Firestore 規則決定（publishAt）
    let snap;
    try {
      snap = await db.collection('puzzleDays').doc(day).get();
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
    await settleStale(day);
    S.shownDay = day;
    if (!snap.exists) {
      showState('<div class="pz-state-icon">😴</div><p><b>今天休息，明天見！</b></p><p class="pz-sub" id="stateNext"></p>');
      startCountdown($('stateNext'));
      return;
    }
    const d = snap.data();
    if (d.status !== 'live') {
      const no = Number.isInteger(d.number) && d.number > 0 ? '#' + d.number + ' ' : '';
      showState(`<div class="pz-state-icon">🙇</div><p><b>${esc(no)}本題已下架</b></p>
        <p class="pz-sub">今天不補新題，明天見！</p><p class="pz-sub" id="stateNext"></p>`);
      startCountdown($('stateNext'));
      return;
    }
    const shops = await pShops;
    if (!shops) { showError('店家資料載入失敗'); return; }
    try {
      const play = lsGet(LS_PLAY);
      setupGame(day, decodeDay(day, d), shops, play && play.day === day ? play.tries : []);
    } catch (e) {
      console.error('[razuru] 題目資料', e);
      showError('今天的題目資料有問題');
      return;
    }
    showGame();
    if (!lsGet(LS_RULES)) openRules();
    if (S.done && S.number) {   // 今天已經玩完（重新整理）：讀成績來顯示；沒記到的話補記
      S.stats = await recordResult(S.number, S.tries.length, rzSolved(S.tries, S.answerId));
      renderReveal();
    }
  }

  // 進行中的紀錄是之前的：有猜過、沒結束的正式題記成沒猜中（連勝歸零、連續遊玩照算），提示一行
  async function settleStale(today) {
    const play = lsGet(LS_PLAY);
    if (!play || play.day === today) return;
    lsDel(LS_PLAY);
    const stale = rzStaleUnfinished(play, today);
    if (!stale) return;
    await recordResult(stale.number, stale.n, false);
    const when = stale.day === rzAddDays(today, -1) ? '昨天'
               : /^\d{4}-\d{2}-\d{2}$/.test(stale.day) ? rzDayLabel(stale.day) : '之前';
    showNotice(`${when}的 #${stale.number} 沒有猜完，已經結束。`);
  }

  // puzzleDays 文件 → 遊戲用的題目（解混淆）。練習題用 rzPracticeDay 轉成同樣格式（2026-12-01 從 setupGame 拆出來）
  function decodeDay(day, d) {
    const img = d.img || {};
    const hints = d.hints || {};
    return {
      answerId: rzDecode(day, d.a),
      number: Number.isInteger(d.number) && d.number > 0 ? d.number : null,   // 試玩日沒有題號
      category: String(d.category || 'other'),
      img: { s1: String(img.s1 || ''), s2: rzDecode(day, img.s2), s3: rzDecode(day, img.s3), s4: rzDecode(day, img.s4) },
      hints: { city: String(hints.city || ''), district: String(hints.district || ''), nameLength: Number(hints.nameLength) || 0 },
      credit: d.credit && d.credit.name ? { name: String(d.credit.name), link: String(d.credit.link || '') } : null,
      revealNote: String(d.revealNote || ''),
    };
  }

  // 題目放進狀態（每日題、練習題共用）；tries＝之前猜過的（每日題從這台裝置的進度接著玩）。資料不對就丟例外
  function setupGame(day, q, shops, tries) {
    if (!shops.byId[q.answerId]) throw new Error('答案不在店家資料裡');
    if (!Object.values(q.img).every(u => /^https:\/\//.test(u))) throw new Error('圖片網址不對');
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
    S.done = rzOver(S.tries, S.answerId);
    S.selected = null;
    $('pzImg').removeAttribute('data-key');   // 練習換題時第 1 階照片也要重載（setImage 同一階不重載）
  }

  // ── 練習模式（puzzle.html?practice，幹部以上；2026-12-01）──
  // admin（mode＝'bank'）：從題庫抽題：已通過、照片齊全、店家營業中（同排程函式）；照片網址用 Storage SDK 取得，只有這時才載入。
  //   題庫只有 admin 讀：題庫文件有出題者帳號、匿名者本名、人物照同意紀錄，規則只給 admin 和出題者讀（daily-puzzle-system.md §四）
  // 幹部（mode＝'set'）：從 admin 產生的幹部練習題組抽題（只有遊戲要用的欄位、照片網址已經放好；題組產生後才歇業的店跳過）
  // 兩種都是順序隨機、不重複，抽完再洗牌（第 2 輪起標輪數）；不存成績、不存進度（razuru_play_v1 不動）、不送 GA
  async function startPractice(mode) {
    S.started = true;
    S.practice = true;
    S.syncedUid = S.user ? S.user.uid : null;   // 練習模式不碰成績，之後登入登出都不用併成績
    P.mode = mode;
    $('practiceBar').hidden = false;
    showState('<p class="pz-sub">讀取練習題目中…</p>');
    const shops = await pShops;
    if (!shops) { showError('店家資料載入失敗'); return; }
    S.shops = shops;
    try {
      P.list = mode === 'bank' ? await loadBank(shops) : await loadSet(shops);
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
          <button type="button" class="login-prompt-btn" data-act="practice-next">換一題</button>`);
        return;
      }
      disarmSkip();
      input.value = '';
      sug.hidden = true;
      guessBtn.disabled = true;
      showGame();
      window.scrollTo({ top: 0 });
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
      P.urls[p.id] = { s1: list[0], s2: list[1], s3: list[2], s4: list[3] };
    }
    return P.urls[p.id];
  }

  // ── 幹部練習題組（admin 讀題庫時才有這一列；2026-12-01）──
  // 題組是題庫的副本：題庫有變（通過新題、下架、重調馬賽克、店家歇業）要回這裡按「更新幹部題組」，比對碼不一樣會提示。
  // 「清空」＝寫成 0 題，幹部就不能練（上線後想關掉用這個）。只寫 puzzlePractice/current，規則只准 admin 寫
  const SET_DOC = () => db.collection('puzzlePractice').doc('current');
  async function loadSetStatus() {
    $('practiceSet').hidden = false;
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
    $('psStatus').textContent = t;
    $('psUpdate').disabled = $('psClear').disabled = PS.busy;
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
      for (let i = 0; i < P.list.length; i += 4) {   // 一次 4 題（一題 4 張照片）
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
    $('psClear').textContent = '清空';
    $('psClear').classList.remove('armed');
  }
  async function clearSet() {
    if (PS.busy) return;
    if (!clearTimer) {
      $('psClear').textContent = '確定清空？';
      $('psClear').classList.add('armed');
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
    $('state').hidden = true;
    $('game').hidden = false;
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

  const NEXT_HINT = { 1: '格子細一點的馬賽克', 2: '格子更細的馬賽克', 3: '清晰照片', 4: '縣市', 5: '鄉鎮市區、店名字數' };

  function renderBoard() {
    const used = S.tries.length;
    const solved = rzSolved(S.tries, S.answerId);
    const stage = S.done ? RZ_MAX_TRIES : rzStage(used);   // 結束後所有提示都打開
    const marks = rzMarks(S.tries, S.shops.byId, S.answer);

    $('pzLeft').textContent = S.done
      ? (solved ? `第 ${used} 次猜中` : `${RZ_MAX_TRIES} 次都沒猜中`)
      : `第 ${used + 1} 次機會，共 ${RZ_MAX_TRIES} 次`;
    $('pzSlots').innerHTML = Array.from({ length: RZ_MAX_TRIES }, (_, i) =>
      `<span class="pz-slot${!S.done && i === used ? ' now' : ''}">${i < used ? RZ_CLUES[marks[i]].emoji : ''}</span>`).join('');

    setImage(S.done ? 's4' : rzImageKey(stage));

    const chips = [`<span class="tag">分類：${esc(categoryLabel(S.category))}</span>`];
    if (stage >= 5 && S.hints.city) chips.push(`<span class="tag">縣市：${esc(S.hints.city)}</span>`);
    if (stage >= 6) {
      if (S.hints.district) chips.push(`<span class="tag">鄉鎮市區：${esc(S.hints.district)}</span>`);
      if (S.hints.nameLength) chips.push(`<span class="tag">店名 ${S.hints.nameLength} 個字</span>`);
    }
    if (!S.done && NEXT_HINT[stage]) chips.push(`<span class="tag tag-gray">猜錯會給：${NEXT_HINT[stage]}</span>`);
    $('pzHints').innerHTML = chips.join('');

    $('pzTries').innerHTML = S.tries.map((id, i) => {
      const k = marks[i], c = RZ_CLUES[k];
      if (id === null) return `<li class="pz-try skip"><span class="pz-try-emoji">${c.emoji}</span><span class="pz-try-name">跳過</span></li>`;
      const s = S.shops.byId[id] || { name: id, city: '', town: '' };
      return `<li class="pz-try ${k}"><span class="pz-try-emoji">${c.emoji}</span>`
        + `<span class="pz-try-name">${esc(s.name)}<small>${esc(s.city + s.town)}</small></span>`
        + `<span class="pz-try-clue">${esc(c.text)}</span></li>`;
    }).join('');

    $('bar').hidden = S.done;
    document.body.classList.toggle('pz-playing', !S.done);
    if (S.done) renderReveal();
    else $('reveal').hidden = true;
  }

  // 換照片；先載下一張，猜錯時馬上換得過去
  function setImage(key) {
    const img = $('pzImg');
    if (img.dataset.key === key) return;
    img.dataset.key = key;
    $('pzFrame').classList.remove('broken');
    $('pzFrame').classList.add('loading');
    img.alt = key === 's4' ? '今天的題目照片' : '今天的題目照片（馬賽克）';
    img.src = S.img[key];
    const next = { s1: 's2', s2: 's3', s3: 's4' }[key];
    if (next && !S.done) { const pre = new Image(); pre.src = S.img[next]; }
  }
  $('pzImg').addEventListener('load', () => $('pzFrame').classList.remove('loading'));
  $('pzImg').addEventListener('error', () => {
    $('pzFrame').classList.remove('loading');
    $('pzFrame').classList.add('broken');
  });
  $('pzImgRetry').addEventListener('click', () => {
    if (!S.practice) { location.reload(); return; }   // 每日題：進度存在這台裝置，重新整理不會不見
    const img = $('pzImg'), key = img.dataset.key;    // 練習：重新整理會重新洗牌，只重載這張
    img.removeAttribute('data-key');
    setImage(key);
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
    } else if (e.key === 'Escape') {
      sug.hidden = true;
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
    S.done = rzOver(S.tries, S.answerId);
    if (!S.practice && !lsSet(LS_PLAY, { day: S.day, number: S.number, tries: S.tries, done: S.done })) S.noStorage = true;   // 練習不存進度
    if (S.tries.length === 1) ga('puzzle_play', { puzzle_number: gaNo() });
    S.selected = null;
    input.value = '';
    sug.hidden = true;
    guessBtn.disabled = true;
    renderBoard();
    if (S.done) { finish(); return; }
    const c = RZ_CLUES[rzMarks([id], S.shops.byId, S.answer)[0]];
    toast(c.emoji + ' ' + c.text);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function finish() {
    const solved = rzSolved(S.tries, S.answerId);
    ga('puzzle_finish', { puzzle_number: gaNo(), result: solved ? String(S.tries.length) : 'X', category: S.category });
    $('reveal').scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (S.number) {
      S.stats = await recordResult(S.number, S.tries.length, solved);
      renderReveal();
    }
  }

  // ── 公布答案：店家資訊與店家頁連結一定要有（規格 §一）；署名只在這裡顯示 ──
  function renderReveal() {
    const a = S.answer;
    const solved = rzSolved(S.tries, S.answerId);
    $('reveal').hidden = false;
    $('rvTitle').textContent = solved ? `🎉 猜中了！${S.tries.length}/${RZ_MAX_TRIES}` : '這次沒猜中，答案是';
    $('rvName').textContent = a.name;
    $('rvTown').textContent = a.city + a.town;
    $('rvNote').textContent = S.revealNote;
    $('rvNote').hidden = !S.revealNote;

    const credit = $('rvCredit');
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

    const links = [`<a class="link-btn link-shop" href="shop.html?id=${encodeURIComponent(a.id)}" target="_blank" rel="noopener">🍜 店家介紹</a>`];
    if (/^https:\/\/(www\.)?instagram\.com\/[^\s"'<>]+$/.test(a.ig)) {
      links.push(`<a class="link-btn link-ig" href="${esc(a.ig)}" target="_blank" rel="noopener">Instagram</a>`);
    }
    $('rvLinks').innerHTML = links.join('');
    $('rvGrid').textContent = rzMarks(S.tries, S.shops.byId, a).map(k => RZ_CLUES[k].emoji).join('');
    renderStats();
    renderSave();
    if (S.practice) {   // 練習：沒有倒數，換成「下一題」
      clearInterval(tick);
      $('rvNext').innerHTML = '<button type="button" class="login-prompt-btn" data-act="practice-next">下一題</button>';
    } else {
      startCountdown($('rvNext'));
    }
  }
  $('rvLinks').addEventListener('click', e => {
    if (e.target.closest('.link-shop')) ga('shop_page_open', { shop_id: S.answer.id, shop_name: S.answer.name, source: 'puzzle' });
  });

  function renderStats() {
    const box = $('rvStats');
    if (S.practice) { box.innerHTML = '<p class="pz-stats-note">練習模式不記成績、不送 GA。</p>'; return; }
    if (!S.number) { box.innerHTML = '<p class="pz-stats-note">試玩期間不記成績、不算連勝。</p>'; return; }
    const s = S.stats;
    if (!s) { box.innerHTML = '<p class="pz-stats-note">成績讀取中…</p>'; return; }
    const cell = (v, label) => `<div class="pz-stat"><b>${v}</b><span>${label}</span></div>`;
    box.innerHTML = '<div class="pz-stats">' + cell(s.streak, '連勝') + cell(s.maxStreak, '最高連勝')
      + cell(s.playStreak, '連續遊玩') + cell(s.maxPlayStreak, '最高紀錄') + '</div>';
  }

  // 沒登入：成績下方灰色小字＋「登入即可保存」按鈕（規格 §三「登入與成績」）
  function renderSave() {
    const box = $('rvSave');
    if (!S.number) { box.hidden = true; return; }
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
  $('rvShare').addEventListener('click', async () => {
    const text = rzShareText(S.number, rzMarks(S.tries, S.shops.byId, S.answer), rzSolved(S.tries, S.answerId), S.practice ? '練習' : '');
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
        el.innerHTML = '新題目已經公布！<button type="button" class="sp-share-btn" data-act="reload">載入新題目</button>';
        return;
      }
      const sec = Math.ceil(rzMsToNextDay(new Date()) / 1000);
      const p = n => String(n).padStart(2, '0');
      el.textContent = `下一題 ${p(Math.floor(sec / 3600))}:${p(Math.floor(sec / 60) % 60)}:${p(sec % 60)} 後公布`;
    };
    update();
    tick = setInterval(update, 1000);
  }

  // ── 玩法說明 ──
  function openRules() { $('rules').hidden = false; lsSet(LS_RULES, 1); }
  function closeRules() { $('rules').hidden = true; }
  $('rulesBtn').addEventListener('click', openRules);
  $('rulesClose').addEventListener('click', closeRules);
  $('rulesOk').addEventListener('click', closeRules);
  $('rules').addEventListener('click', e => { if (e.target === $('rules')) closeRules(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('rules').hidden) closeRules(); });

  // 頁面上用 data-act 的按鈕；點搜尋列以外的地方收起清單
  document.addEventListener('click', e => {
    if (!e.target.closest('#bar')) sug.hidden = true;
    const b = e.target.closest('[data-act]');
    if (!b) return;
    if (b.dataset.act === 'reload') location.reload();
    else if (b.dataset.act === 'login') signIn(false);
    else if (b.dataset.act === 'save-login') signIn(true);
    else if (b.dataset.act === 'practice-next') nextPractice();
    else if (b.dataset.act === 'practice-set-update') updateSet();
    else if (b.dataset.act === 'practice-set-clear') clearSet();
  });

  // ── 登入（同 shop.html：直接跳 Google；加到主畫面的 App 用 redirect；popup 被擋改 redirect）──
  function signIn(fromSave) {
    if (fromSave) ssSet(SS_LOGIN, '1');
    const standalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
    if (standalone) { auth.signInWithRedirect(provider); return; }
    auth.signInWithPopup(provider).catch(err => {
      if (err.code === 'auth/popup-blocked') { auth.signInWithRedirect(provider); return; }
      ssDel(SS_LOGIN);
      if (err.code !== 'auth/popup-closed-by-user' && err.code !== 'auth/cancelled-popup-request') {
        console.error('[razuru] 登入失敗', err);
        toast('登入失敗，請再試一次');
      }
    });
  }
  auth.getRedirectResult().catch(err => {
    if (err.code && err.code !== 'auth/no-auth-event') console.error('[razuru] redirect 登入失敗', err);
  });

  // ── 成績 ──
  // 那天有沒有題目（休息日、已下架＝沒有）：算連勝用，讀過就記住
  const restCache = {};
  async function isRest(n) {
    if (n in restCache) return restCache[n];
    const launch = S.settings.launchDate;
    let rest = false;
    if (typeof launch === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(launch)) {
      try {
        const snap = await db.collection('puzzleDays').doc(rzDayOfNumber(launch, n)).get();
        rest = !snap.exists || snap.data().status === 'withdrawn';
      } catch (e) {
        rest = false;   // 讀不到就當那天有題目：連勝寧可斷，也不亂加
      }
    }
    restCache[n] = rest;
    return rest;
  }

  const resultsRef = () => db.collection('puzzleResults').doc(S.user.uid);
  async function readAccount() {
    const snap = await resultsRef().get();
    return (snap.exists && rzCleanStats(snap.data())) || rzEmptyStats();
  }
  function writeAccount(stats) {
    return resultsRef().set(Object.assign(rzStatsDoc(stats), { updatedAt: firebase.firestore.FieldValue.serverTimestamp() }));
  }

  // 記一題成績，回傳最新成績（顯示用）。試玩日沒有題號，不記。
  // 會員：先讀帳號上的再寫回（兩台裝置都在玩也不會蓋掉對方），寫不進去就先存這台裝置、下次打開再合併；訪客：只存這台裝置
  async function recordResult(number, n, solved) {
    if (!number) return null;
    if (S.user) {
      try {
        const base = await readAccount();
        if (base.results[number]) { S.saveFailed = false; return base; }   // 已經記過（別台裝置、或重新整理）
        const next = await rzComputeStats(rzWithResult(base.results, number, n, solved), base, isRest);
        await writeAccount(next);
        S.saveFailed = false;
        return next;
      } catch (e) {
        console.error('[razuru] 成績存到帳號失敗，先存在這台裝置', e);
        S.saveFailed = true;
      }
    }
    const local = rzCleanStats(lsGet(LS_RESULTS)) || rzEmptyStats();
    if (local.results[number]) return local;
    const next = await rzComputeStats(rzWithResult(local.results, number, n, solved), local, isRest);
    if (!lsSet(LS_RESULTS, next)) S.noStorage = true;
    return next;
  }

  // 登入時：這台裝置上的成績（訪客時玩的、或寫入失敗暫存的）併進帳號，成功才刪。回傳有沒有搬過去
  async function syncDevice() {
    const local = rzCleanStats(lsGet(LS_RESULTS));
    if (!local) return false;
    if (!Object.keys(local.results).length) { lsDel(LS_RESULTS); return false; }
    try {
      const base = await readAccount();
      const prev = {
        maxStreak: Math.max(base.maxStreak, local.maxStreak),
        maxPlayStreak: Math.max(base.maxPlayStreak, local.maxPlayStreak),
      };
      const next = await rzComputeStats(rzMergeResults(base.results, local.results), prev, isRest);
      await writeAccount(next);
      lsDel(LS_RESULTS);
      return true;
    } catch (e) {
      console.error('[razuru] 裝置成績併進帳號失敗', e);
      return false;
    }
  }

  // ── 手機鍵盤打開時，把下方搜尋列推到鍵盤上面（iPhone 的 fixed 不會跟著縮；Android 靠 viewport 的 interactive-widget）──
  if (window.visualViewport) {
    const vv = window.visualViewport;
    const fit = () => {
      const gap = window.innerHeight - vv.height - vv.offsetTop;
      $('bar').style.transform = gap > 1 ? `translateY(${-gap}px)` : '';
    };
    vv.addEventListener('resize', fit);
    vv.addEventListener('scroll', fit);
  }
})();
