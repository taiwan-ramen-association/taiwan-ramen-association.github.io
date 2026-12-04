// ── scan.js ──────────────────────────────────────────────────────────────────
// 店家掃描 widget（內嵌於 finder.html，免跳轉 scan.html）
// header 掃描圖示 → 直接叫出相機 → 掃顧客會員卡 QR → 顧客面板核銷
//
// 設計：重用 finder 既有 Firebase（auth.js 已 initializeApp），不自帶 init；
//       PWA 已登入時點一下幾乎瞬間開相機（省去跳頁 + 重新 init + 重新 auth）。
// 依賴全域（auth.js）：auth, db, firebase, currentUserRole, currentShopId
// 依賴 DOM（finder.html）：scnScanBtn, scannerOverlay, scannerContainer, scCancelBtn,
//                          cpBackdrop, customerPanel, cpContent, scToast
// html5-qrcode：lazy load（第一次點掃描才注入 CDN，不拖累一般使用者首屏）
//
// ⚠ 所有識別字加 scn / SCN 前綴，避免與 auth.js / 主 script 全域（如 ROLE_LEVEL）衝突。

// 圖示（2026-11-18）：finder.html 有 icHtml（PulsoIcon 圖示表）就畫線條圖示；
// 沒有（快取裡的舊版 finder.html）就照舊用 emoji／字元
function _scnIc(name, ch, cls) { return typeof icHtml === 'function' ? icHtml(name, cls) : ch; }

// ── Constants ─────────────────────────────────────────────────────────────────
const SCN_PANEL_TIMEOUT = 60; // 秒
const SCN_QUEST_KEY = 'questPending';     // 立牌網址帶來的 quest（同 finder.html <head> 的小腳本）
const SCN_QUEST_TTL = 30 * 60 * 1000;     // 掃了還沒登入、或定位沒過：半小時內回到 finder 都會接著做

const SCN_ROLE_BADGE = {
  admin:             { label: 'ADMIN',    cls: 'admin'    },
  director:          { label: '理事',     cls: 'director' },
  member_individual: { label: '個人會員', cls: 'member'   },
  member_group:      { label: '團體會員', cls: 'member'   },
  member_sponsor:    { label: '贊助會員', cls: 'member'   },
  member_honorary:   { label: '榮譽會員', cls: 'member'   },
  store:             { label: '合作店家', cls: 'store'    },
  viewer:            { label: '一般用戶', cls: 'viewer'   },
};
// 角色等級（決定顯示哪些獎勵：forRole 等級 <= 顧客等級才顯示）。含 shopRewards.forRole 的 all/member。
const SCN_ROLE_LEVEL = {
  admin: 4, director: 3,
  member_individual: 2, member_group: 2, member_sponsor: 2, member_honorary: 2,
  store: 1, viewer: 1, all: 0, member: 2,
};

// ── State ─────────────────────────────────────────────────────────────────────
let _scnScannerUid     = null;
let _scnStoreShopId    = null;
let _scnHtml5Qr        = null;
let _scnScanning       = false;
let _scnPanelTimer     = null;
let _scnCurrentUid     = null;
let _scnMatchedRewards = [];
let _scnQrLibLoading   = null;
let _scnShowingMyCode    = false;  // overlay 內是否正顯示「我的碼」
let _scnMyQrUid          = null;   // 已生成 QR 的 uid（換帳號則重生）
let _scnQrCodeLibLoading = null;   // qrcodejs lazy load Promise
let _scnQuestDirty       = false;  // 尋寶打卡成功，等面板關掉要更新任務頁和首頁（_scnRefreshAfterQuest）
let _scnQuestBusy        = false;  // 正在確認一站（定位、呼叫函式），不重複做
let _scnAfterClose       = [];     // 等面板關掉才做的事（scnAfterPanel）

// ── Helpers ─────────────────────────────────────────────────────────────────
function _scnEsc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c])
  );
}
function _scnLocalDateKey() {
  const d = new Date();
  return d.getFullYear() + '-' +
    String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0');
}

// html5-qrcode lazy load（只在第一次掃描時注入，避免一般使用者白白下載）
function _scnLoadQrLib() {
  if (window.Html5Qrcode) return Promise.resolve();
  if (_scnQrLibLoading)   return _scnQrLibLoading;
  _scnQrLibLoading = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js';
    s.onload  = () => resolve();
    s.onerror = () => { _scnQrLibLoading = null; reject(new Error('html5-qrcode load failed')); };
    document.head.appendChild(s);
  });
  return _scnQrLibLoading;
}

// ── 入口：header 掃描圖示點擊 ────────────────────────────────────────────────
async function scnStart() {
  // 權限純走 featureFlag scanLink（perm）；角色 / shopId 不再硬擋。防 race / 防直接呼叫。
  if (!auth.currentUser) { scnShowToast('請先登入', 'error'); return; }
  if (!canUse('scanLink')) { scnShowToast('此功能目前未開放', 'error'); return; }
  _scnScannerUid  = auth.currentUser.uid;
  _scnStoreShopId = currentShopId || null; // 無 shopId（非店家）→ 掃會員卡僅顯示唯讀身份、無券可核銷

  try { await _scnLoadQrLib(); }
  catch (e) { scnShowToast('掃描元件載入失敗，請檢查網路', 'error'); return; }

  scnOpenScanner();
}

// ── Scanner ───────────────────────────────────────────────────────────────────
function scnOpenScanner() {
  document.getElementById('scannerOverlay').classList.add('open');
  scnBackToScan(); // 進入掃描模式（隱藏我的碼 + 啟動相機）
}

// 啟動相機（掃描模式）。抽出供 scnOpenScanner / scnBackToScan 共用。
function _scnStartCamera() {
  document.getElementById('scannerContainer').innerHTML = ''; // 清除前次殘留
  _scnHtml5Qr  = new Html5Qrcode('scannerContainer');
  _scnScanning = true;

  _scnHtml5Qr.start(
    { facingMode: 'environment' },
    { fps: 10, qrbox: { width: 240, height: 240 }, showTorchButtonIfSupported: false },
    async (text) => {
      // 掃描成功：只處理一次
      if (!_scnScanning) return;
      _scnScanning = false;
      await _scnHtml5Qr.stop().catch(() => {});
      _scnHtml5Qr = null;
      document.getElementById('scannerOverlay').classList.remove('open');
      scnHandleScannedText(text.trim());
    },
    () => { /* 掃描持續嘗試中，忽略單幀失敗 */ }
  ).catch(err => {
    _scnScanning = false;
    _scnHtml5Qr  = null;
    document.getElementById('scannerOverlay').classList.remove('open');
    console.error('[scan] camera 錯誤:', err);
    scnShowToast('無法開啟相機，請確認權限', 'error');
  });
}

function _scnStopCamera() {
  if (_scnHtml5Qr && _scnScanning) {
    _scnScanning = false;
    _scnHtml5Qr.stop().catch(() => {});
    _scnHtml5Qr = null;
  }
}

function scnCloseScanner() {
  document.getElementById('scannerOverlay').classList.remove('open');
  _scnStopCamera();
  _scnResetMyCodeView(); // 重置回掃描模式，下次開乾淨
}

// ── 我的會員卡碼（overlay 內切換顯示）────────────────────────────────────────
// qrcodejs lazy load（與 profile 同一個 cdnjs 套件；點切換才注入）
function _scnLoadQrCodeLib() {
  if (window.QRCode) return Promise.resolve();
  if (_scnQrCodeLibLoading) return _scnQrCodeLibLoading;
  _scnQrCodeLibLoading = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js';
    s.onload  = () => resolve();
    s.onerror = () => { _scnQrCodeLibLoading = null; reject(new Error('qrcodejs load failed')); };
    document.head.appendChild(s);
  });
  return _scnQrCodeLibLoading;
}

function _scnResetMyCodeView() {
  _scnShowingMyCode = false;
  const myCode    = document.getElementById('scnMyCode');
  const container = document.getElementById('scannerContainer');
  const toggleBtn = document.getElementById('scnToggleMyCode');
  if (myCode)    myCode.style.display = 'none';
  if (container) container.style.display = '';
  if (toggleBtn) toggleBtn.textContent = '顯示我的碼';
}

function scnBackToScan() {
  _scnResetMyCodeView();
  _scnStartCamera();
}

async function scnToggleMyCode() {
  if (_scnShowingMyCode) { scnBackToScan(); return; }
  // 掃描 → 我的碼：停相機、切換畫面
  _scnStopCamera();
  document.getElementById('scannerContainer').style.display = 'none';
  document.getElementById('scnMyCode').style.display = 'flex';
  _scnShowingMyCode = true;
  const toggleBtn = document.getElementById('scnToggleMyCode');
  if (toggleBtn) toggleBtn.textContent = '掃描';

  // 生成自己的會員卡 QR（uid，同 profile 參數）。換帳號（uid 變）才重生。
  try {
    await _scnLoadQrCodeLib();
    if (auth.currentUser) {
      const qrEl = document.getElementById('scnMyQr');
      if (qrEl && _scnMyQrUid !== auth.currentUser.uid) {
        qrEl.innerHTML = '';
        new QRCode(qrEl, {
          text: auth.currentUser.uid, width: 180, height: 180,
          colorDark: '#000000', colorLight: '#ffffff',
          correctLevel: QRCode.CorrectLevel.M
        });
        _scnMyQrUid = auth.currentUser.uid;
      }
      const nameEl = document.getElementById('scnMyCodeName');
      if (nameEl) nameEl.textContent = (typeof currentDisplayName !== 'undefined' ? currentDisplayName : '') || '';
    }
  } catch (e) {
    console.error('[scan] qrcodejs 載入失敗', e);
    scnShowToast('QR 元件載入失敗，請檢查網路', 'error');
  }
}

// ── 掃到 QR 後處理 ─────────────────────────────────────────────────────────────
async function scnHandleScannedText(uid) {
  if (!uid) { scnShowToast('無效的 QR 內容', 'error'); return; }
  // 情境2：店家立牌尋寶 QR（網址，quest=活動.任務.密碼）→ 客人自助完成
  const quest = _scnQuestParam(uid);
  if (quest) return scnRunQuest(quest);
  if (uid === _scnScannerUid) { scnShowToast('⚠ 無法掃描自己的 QR', 'error'); return; }
  // 會員卡 QR = 顧客 uid（英數）。含 Firestore docId 非法字元或過長 → 明顯非會員卡，
  // 直接擋並給精準訊息（不必白跑 Firestore，也避免落入 catch 顯示模糊的「查詢失敗」）
  if (uid.length > 128 || /[\/.#$\[\]]/.test(uid)) {
    scnShowToast('無法辨識的 QR（非會員卡）', 'error'); return;
  }

  // ── QR 類型 dispatch：quest 立牌已於上方分流；以下為會員卡 uid 流程 ──────────
  //   輪替碼(Phase 6)：const realUid = scnParseToken(uid);
  //   權限放寬後：viewer 掃會員卡應只顯示唯讀身份，核銷仍限 operator。

  try {
    // 平行查詢：userProfiles（顧客）+ redemptions（本店預發券）+ shopRewards（本店即時獎勵）
    const queries = [
      db.collection('userProfiles').doc(uid).get(),
      _scnStoreShopId
        ? db.collection('redemptions')
            .where('uid', '==', uid)
            .where('shopId', '==', _scnStoreShopId)
            .get()
            .catch(e => {
              console.warn('[scan] redemptions 查詢失敗（可能需建立 uid+shopId 複合索引）:', e.message);
              return { docs: [] };
            })
        : Promise.resolve({ docs: [] }),
      _scnStoreShopId
        ? db.collection('shopRewards').doc(_scnStoreShopId).get()
        : Promise.resolve({ exists: false }),
    ];

    const [profileSnap, couponsSnap, srSnap] = await Promise.all(queries);

    if (!profileSnap.exists) { scnShowToast('找不到此用戶', 'error'); return; }
    const profile = profileSnap.data();

    // 只留 issued + 有效期內的預發券
    const now = new Date();
    const coupons = couponsSnap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter(c => {
        if (c.status !== 'issued') return false;
        const from  = c.validFrom?.toDate?.() || new Date(0);
        const until = c.validUntil?.toDate?.();
        return now >= from && (!until || now <= until);
      });

    // 即時兌換：今日已兌「品項」集合（每店每天每品項各 1 次；跨店不互擋）
    const instantPrefix = _scnStoreShopId + '_' + uid + '_' + _scnLocalDateKey();
    const redeemedItemsToday = new Set(
      couponsSnap.docs
        .filter(d => d.id.indexOf(instantPrefix) === 0)
        .map(d => d.data().item || '')
    );

    const shopRewards = srSnap.exists ? srSnap.data() : null;
    scnOpenCustomerPanel(uid, profile, coupons, shopRewards, redeemedItemsToday);
  } catch (e) {
    console.error('[scan] 查詢失敗', e);
    scnShowToast('查詢失敗，請重試', 'error');
  }
}

// ── 顧客面板 ──────────────────────────────────────────────────────────────────
function scnOpenCustomerPanel(uid, profile, coupons, shopRewards, redeemedItemsToday) {
  _scnCurrentUid = uid;

  const role      = profile.role || 'viewer';
  const badge     = SCN_ROLE_BADGE[role] || SCN_ROLE_BADGE.viewer;
  const custLevel = SCN_ROLE_LEVEL[role] || 0;

  // 依顧客等級篩選即時獎勵（forRole 等級 <= 顧客等級才顯示）
  _scnMatchedRewards = (shopRewards?.rewards || [])
    .filter(r => (SCN_ROLE_LEVEL[r.forRole] || 0) <= custLevel);

  let html = `
    <div class="cp-identity">
      <img class="cp-avatar"
           src="${_scnEsc(profile.avatarUrl || profile.photoURL || 'assets/icons/03.png')}"
           onerror="this.src='assets/icons/03.png'">
      <div>
        <div class="cp-name">${_scnEsc(profile.nickname || profile.displayName || '匿名用戶')}</div>
        <span class="cp-role-chip ${badge.cls}">${badge.label}</span>
      </div>
    </div>
    <div class="cp-timer-row">
      <span class="cp-timer-text" id="cpTimerText">${SCN_PANEL_TIMEOUT}s</span>
      <div class="cp-timer-bar"><div class="cp-timer-fill" id="cpTimerFill" style="width:100%"></div></div>
    </div>`;

  // Path A：預發券
  html += `<div class="cp-section-title">預發券</div>`;
  if (coupons.length) {
    html += coupons.map(c => {
      const typeLabel = c.type === 'ticket' ? '🎫 入場券' : '🎟 兌換券';
      const validStr  = c.validUntil ? '　有效至 ' + c.validUntil.toDate().toLocaleDateString('zh-TW') : '';
      return `
        <div class="cp-item">
          <div class="cp-item-info">
            <div class="cp-item-name">${_scnEsc(c.item || '兌換券')}</div>
            <div class="cp-item-sub">${typeLabel}${_scnEsc(validStr)}</div>
          </div>
          <button class="cp-redeem-btn" data-path="A" data-coupon-id="${_scnEsc(c.id)}">核銷</button>
        </div>`;
    }).join('');
  } else {
    html += `<div class="cp-empty">無預發券</div>`;
  }

  // Path B：即時兌換獎勵（逐品項判斷今日是否已兌；同店其他品項不互擋）
  html += `<div class="cp-section-title">即時兌換獎勵</div>`;
  if (_scnMatchedRewards.length) {
    html += _scnMatchedRewards.map((r, i) => {
      const forBadge = SCN_ROLE_BADGE[r.forRole] || { label: r.forRole || '' };
      const done = redeemedItemsToday.has(r.item || '');
      return `
        <div class="cp-item">
          <div class="cp-item-info">
            <div class="cp-item-name">${_scnEsc(r.item || '獎勵')}</div>
            <div class="cp-item-sub">${_scnEsc(r.condition || '')}　<span style="opacity:.6">${_scnEsc(forBadge.label)} 適用</span></div>
          </div>
          ${done
            ? `<button class="cp-redeem-btn" disabled>${_scnIc('circle-check', '✅')} 今日已兌換</button>`
            : `<button class="cp-redeem-btn" data-path="B" data-reward-idx="${i}">核銷</button>`}
        </div>`;
    }).join('');
  } else {
    html += `<div class="cp-empty">此店尚未設定即時獎勵</div>`;
  }

  // 挑戰任務驗證（featureFlag scanChallengeVerify；內容異步載入）
  const _scnChVerify = (typeof canView === 'function' && canView('scanChallengeVerify') && _scnStoreShopId);
  if (_scnChVerify) {
    html += `<div class="cp-section-title">挑戰任務驗證</div><div id="scnChallengeArea"><div class="cp-empty">載入中…</div></div>`;
  }

  document.getElementById('cpContent').innerHTML = html;

  // 綁定核銷按鈕
  document.getElementById('cpContent').querySelectorAll('.cp-redeem-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      _scnResetPanelTimer();
      const allBtns = document.querySelectorAll('.cp-redeem-btn');
      allBtns.forEach(b => { b.disabled = true; });
      try {
        if (btn.dataset.path === 'A') {
          await _scnRedeemPathA(btn.dataset.couponId);
        } else {
          const idx = parseInt(btn.dataset.rewardIdx, 10);
          await _scnRedeemPathB(uid, _scnMatchedRewards[idx]);
        }
        scnShowToast('✅ 核銷成功！', 'success');
        setTimeout(scnCloseCustomerPanel, 1400);
      } catch (e) {
        console.error('[scan] 核銷失敗', e);
        const msg = e.code === 'today-redeemed'    ? '⚠ 此品項今日已兌換過'
                  : e.code === 'permission-denied' ? '權限不足（請確認 operators 設定 / 是否已兌換）'
                  : '請重試';
        scnShowToast('核銷失敗：' + msg, 'error');
        if (e.code === 'today-redeemed') setTimeout(scnCloseCustomerPanel, 1400);
        // 只重新啟用可核銷的按鈕（有 data-path），不碰常駐 disabled 的「✅ 今日已兌換」
        else allBtns.forEach(b => { if (b.dataset.path) b.disabled = false; });
      }
    });
  });

  // 面板內任何點擊重置計時器
  document.getElementById('customerPanel').addEventListener('click', _scnResetPanelTimer, { passive: true });

  document.getElementById('cpBackdrop').classList.add('open');
  document.getElementById('customerPanel').classList.add('open');
  _scnStartPanelTimer();

  if (_scnChVerify) scnLoadChallengeVerify(uid);
}

// ── 挑戰任務驗證（店家掃客人完成到訪型 task → challengeCheckins）──────────────
async function scnLoadChallengeVerify(custUid) {
  const area = document.getElementById('scnChallengeArea');
  if (!area || !_scnStoreShopId) return;
  try {
    const chSnap = await db.collection('challenges').where('status', '==', 'active').get();
    const shopTasks = []; // 本店相關的 scanShop task
    chSnap.docs.forEach(d => {
      const ch = { id: d.id, ...d.data() };
      (ch.groups || []).forEach(g => (g.tasks || []).forEach(t => {
        const cond = t.condition || {};
        if (cond.field === 'scanShop' && cond.value === _scnStoreShopId) {
          shopTasks.push({ challengeId: ch.id, challengeTitle: ch.title || '', taskId: t.id, taskTitle: t.title || '' });
        }
      }));
    });
    if (!shopTasks.length) { area.innerHTML = '<div class="cp-empty">本店無相關挑戰任務</div>'; return; }

    // 查客人在本店、各 task 是否已驗（checkin doc 存在）
    const doneSet = new Set();
    await Promise.all(shopTasks.map(async st => {
      const cid = `${_scnStoreShopId}_${custUid}_${st.challengeId}_${st.taskId}`;
      try { if ((await db.collection('challengeCheckins').doc(cid).get()).exists) doneSet.add(st.taskId); } catch (e) {}
    }));

    area.innerHTML = shopTasks.map(st => {
      const done = doneSet.has(st.taskId);
      return `<div class="cp-item">
        <div class="cp-item-info">
          <div class="cp-item-name">${_scnEsc(st.taskTitle)}</div>
          <div class="cp-item-sub">${_scnEsc(st.challengeTitle)}</div>
        </div>
        ${done
          ? `<button class="cp-redeem-btn" disabled>${_scnIc('circle-check', '✅')} 已驗證</button>`
          : `<button class="cp-redeem-btn" data-ch-cid="${_scnEsc(st.challengeId)}" data-ch-tid="${_scnEsc(st.taskId)}">驗證完成</button>`}
      </div>`;
    }).join('');

    area.querySelectorAll('[data-ch-cid]').forEach(btn => {
      btn.addEventListener('click', async () => {
        _scnResetPanelTimer();
        btn.disabled = true;
        try {
          await scnVerifyChallengeTask(custUid, btn.dataset.chCid, btn.dataset.chTid);
          scnShowToast('✅ 挑戰任務已驗證！', 'success');
          btn.innerHTML = _scnIc('circle-check', '✅') + ' 已驗證';
        } catch (e) {
          console.error('[scan] 挑戰驗證失敗', e);
          scnShowToast('驗證失敗：' + (e.code === 'permission-denied' ? '權限不足（operators / 已驗證）' : '請重試'), 'error');
          btn.disabled = false;
        }
      });
    });
  } catch (e) {
    console.error('[scan] 載入挑戰驗證失敗', e);
    area.innerHTML = '<div class="cp-empty">挑戰任務載入失敗</div>';
  }
}

// 寫入店家掃描驗證記錄（固定 doc id 防重複；rules 限該店 operator）
async function scnVerifyChallengeTask(custUid, challengeId, taskId) {
  const docId = `${_scnStoreShopId}_${custUid}_${challengeId}_${taskId}`;
  const ref   = db.collection('challengeCheckins').doc(docId);
  if ((await ref.get()).exists) return;
  await ref.set({
    uid:        custUid,
    shopId:     _scnStoreShopId,
    challengeId,
    taskId,
    scannedBy:  _scnScannerUid,
    createdAt:  firebase.firestore.FieldValue.serverTimestamp(),
  });
}

// ── 情境2：客人自助尋寶（掃店家立牌 quest QR）─────────────────────────────────
// 立牌 QR 是網址（2026-12-03 起）：https://www.taiwanramen.org/finder.html?openExternalBrowser=1&quest=活動.任務.密碼
//   手機相機、LINE 掃：開 finder → <head> 的小腳本把 quest 收進 sessionStorage、從網址拿掉（不進 GA4）
//                      → js/auth.js 登入流程跑完呼叫 scnQuestResume()
//   finder 右上角的掃描鈕：掃到同一個網址直接做（scnHandleScannedText → _scnQuestParam）
//   兩條路都進 scnRunQuest()：先讀活動，還沒開始／已經結束就直接說，不要求登入、不抓定位（2026-12-04，_scnQuestGate）；
//   其他情況：沒登入開登入視窗（登入完 js/auth.js 會再呼叫 scnQuestResume()），已登入抓定位、呼叫函式
// 檢查全部在雲端函式 questCheckin（functions/quest.js）：密碼、期間、離店距離、順序、兩站間隔；
// 會員端不能自己寫 questCheckins（firestore.rules）。這裡只負責拿定位、呼叫、照 status 顯示
// （前台先看期間只是讓人不用白登入、白等定位；算不算數還是函式說了算）。

// 掃到的文字是不是立牌網址 → 回傳「活動.任務.密碼」，不是就回 ''
function _scnQuestParam(text) {
  try {
    const u = new URL(text);
    return /\/finder(\.html)?$/.test(u.pathname) ? (u.searchParams.get('quest') || '').trim() : '';
  } catch (e) { return ''; }
}

// 還沒做完的立牌（sessionStorage；存不了的瀏覽器用 window._questPending）
function _scnQuestRemember(q) {
  const p = { q, t: Date.now() };
  window._questPending = p;
  try { sessionStorage.setItem(SCN_QUEST_KEY, JSON.stringify(p)); } catch (e) {}
}
function _scnQuestForget() {
  window._questPending = null;
  try { sessionStorage.removeItem(SCN_QUEST_KEY); } catch (e) {}
}
function _scnQuestPending() {
  let p = null;
  try { p = JSON.parse(sessionStorage.getItem(SCN_QUEST_KEY) || 'null'); } catch (e) {}
  p = p || window._questPending;
  if (!p || !p.q) return '';
  if (Date.now() - (p.t || 0) > SCN_QUEST_TTL) { _scnQuestForget(); return ''; }
  return String(p.q);
}

// js/auth.js 登入流程跑完時呼叫（已登入、沒登入、出錯三條路都會）：網址帶來的立牌接著做。
// 在登入流程裡面跑，所以自己接住錯誤，不能讓登入跟著失敗。
// 沒登入也交給 scnRunQuest()：活動還沒開始／已經結束就直接說，其他情況才開登入視窗
function scnQuestResume() {
  try {
    const q = _scnQuestPending();
    if (!q || _scnQuestBusy) return;
    scnRunQuest(q).catch(e => console.error('[scan] 尋寶接續失敗', e));
  } catch (e) { console.error('[scan] 尋寶接續失敗', e); }
}

// 沒登入：開登入視窗，多一行說明。登入完 js/auth.js 會再呼叫 scnQuestResume()
function _scnQuestAskLogin() {
  const head = document.querySelector('#privacyModal .fmod-header');
  if (head && !document.getElementById('scnQuestLoginHint')) {
    const p = document.createElement('p');
    p.id = 'scnQuestLoginHint';
    p.className = 'fmod-subtitle';
    p.style.cssText = 'color:var(--red);font-weight:700;margin-top:6px';
    p.textContent = '登入後會自動完成這一站尋寶，不用重掃';
    head.appendChild(p);
  }
  openPrivacyModal();
}

// ── 還沒開始／已經結束的立牌：掃了直接說（2026-12-04，annual-points-system.md §四 T1）─────────
// 不要求登入、不抓定位。期間照函式 functions/quest-core.js 的 phaseOf()：台灣日期，結束當天還算期間內。
// 只給「沒登入」和「已登入、確定不是 admin」的人：admin 要驗收（活動開始前掃＝函式回 dryrun、不記錄）；
// 身分不確定（登入流程出錯、會員資料沒讀到）交給函式判斷。草稿只有 admin 讀得到 → 讀不到就照原流程。
// 測試：ramen-finder-notes/tests/quest-gate.test.js
const SCN_QUEST_ID_RE   = /^[A-Za-z0-9_-]{1,60}$/;   // 活動 ID 的格式（同 functions/quest-core.js 的 ID_RE）
const SCN_QUEST_READ_MS = 4000;                       // 讀活動最多等這麼久，逾時照原流程

// 純函式（不碰 DOM、不讀 Firestore）：ch＝活動文件（讀不到＝null）、nowMs＝現在（毫秒）、viewer＝_scnQuestViewer()
// → { phase: 'before', start: 'YYYY-MM-DD' }＝還沒開始、{ phase: 'after' }＝已經結束、null＝照原流程
function _scnQuestGate(ch, nowMs, viewer) {
  if (!ch || typeof ch !== 'object' || (viewer !== 'guest' && viewer !== 'member') || typeof nowMs !== 'number') return null;
  const tw = new Date(nowMs + 8 * 3600000);   // 台灣 UTC+8，沒有日光節約
  if (isNaN(tw)) return null;
  const day = tw.toISOString().slice(0, 10);
  const ymd = v => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : '');
  const start = ymd(ch.period && ch.period.start), end = ymd(ch.period && ch.period.end);
  if (ch.status === 'ended' || (ch.status === 'active' && end && day > end)) return { phase: 'after' };
  if (ch.status === 'active' && start && day < start) return { phase: 'before', start };
  return null;   // 進行中；草稿（就算讀得到）也交給函式
}

// 掃的人：guest＝沒登入、member＝已登入而且確定不是 admin、admin、unknown＝已登入但身分還不確定（js/auth.js 的 _memberRoleKnown）
function _scnQuestViewer() {
  if (!auth.currentUser) return 'guest';
  if (typeof _memberRoleKnown === 'undefined' || !_memberRoleKnown) return 'unknown';
  return currentUserRole === 'admin' ? 'admin' : 'member';
}

// 現在時間（毫秒）：finder 有 serverNow()（用 data.json 回應的伺服器時間校正過）就用它，不然用手機時間
function _scnQuestNow() {
  try {
    const t = typeof serverNow === 'function' ? serverNow().getTime() : NaN;
    if (Number.isFinite(t)) return t;
  } catch (e) {}
  return Date.now();
}

// 讀活動文件：上架、已結束的任何人都讀得到（沒登入也行），草稿只有 admin。
// 讀不到（草稿、不存在）、出錯、逾時都回 null＝照原流程，交給函式判斷
async function _scnQuestReadChallenge(cid) {
  if (!SCN_QUEST_ID_RE.test(cid)) return null;
  let timer = null;
  try {
    const late = new Promise(resolve => { timer = setTimeout(() => resolve(null), SCN_QUEST_READ_MS); });
    const read = db.collection('challenges').doc(cid).get().then(s => (s.exists ? s.data() : null));
    return await Promise.race([read, late]);
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// 還沒開始／已經結束：忘掉暫存的立牌（不然登入後 js/auth.js 會再跑一次），直接顯示
function _scnQuestShowGate(gate) {
  _scnQuestForget();
  document.getElementById('scnQuestLoginHint')?.remove();
  if (gate.phase === 'before') {
    scnShowQuestPanel('🧭', '這檔尋寶還沒開始', _scnQuestText(`這檔尋寶 ${_scnEsc(gate.start)} 開始，到時候再掃一次`));
  } else {
    scnShowQuestPanel('🧭', '這檔尋寶已經結束了', _scnQuestText('謝謝參加，請留意下一檔活動'));
  }
}

// 定位：要新的、高精度的。手機第一筆常是基地台定位（誤差幾百公尺到幾公里），
// 所以第一筆來了再等最多 8 秒，夠準（60 公尺內）就停，取最準的一筆；整個最多 30 秒（含按允許的時間）。
// 被拒絕（code 1）馬上結束；其他錯誤在室內常常只是暫時的，再等 5 秒看有沒有新的
function _scnGetGps() {
  return new Promise(resolve => {
    if (!navigator.geolocation) { resolve({ ok: false, code: 2 }); return; }
    let best = null, id = null, over = false, better = null;
    const finish = code => {
      if (over) return;
      over = true;
      clearTimeout(total); clearTimeout(better);
      if (id !== null) navigator.geolocation.clearWatch(id);
      resolve(best ? { ok: true, ...best } : { ok: false, code });
    };
    const total = setTimeout(() => finish(3), 30000);
    id = navigator.geolocation.watchPosition(
      pos => {
        const c = pos.coords;
        if (!best || c.accuracy < best.acc) best = { lat: c.latitude, lng: c.longitude, acc: c.accuracy };
        if (best.acc <= 60) finish();
        else if (!better) better = setTimeout(finish, 8000);
      },
      err => {
        if (err.code === 1) finish(1);
        else if (!better) better = setTimeout(() => finish(err.code), 5000);
      },
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }
    );
  });
}

// 呼叫雲端函式 questCheckin（onCall 的格式，直接用 fetch，不多載 functions SDK）
async function _scnQuestCall(data) {
  const token = await auth.currentUser.getIdToken();
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 25000);
  try {
    const res = await fetch(`https://asia-east1-${firebase.app().options.projectId}.cloudfunctions.net/questCheckin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ data }),
      signal: ctl.signal,
    });
    const j = await res.json();
    if (!j || !j.result) throw new Error((j && j.error && j.error.message) || 'HTTP ' + res.status);
    return j.result;
  } finally { clearTimeout(timer); }
}

// 做一站：q＝「活動.任務.密碼」
async function scnRunQuest(q) {
  if (_scnQuestBusy) return;
  const [cid, taskId, secret, rest] = String(q).split('.');
  if (!cid || !taskId || !secret || rest !== undefined) {
    _scnQuestForget();
    scnShowToast('無效的尋寶 QR', 'error');
    return;
  }
  _scnQuestRemember(q);   // 中途重新整理、定位沒過，回來會接著做；有結果才忘掉
  // 活動還沒開始／已經結束：直接說，不要求登入、不抓定位（admin、身分不確定的人不走這裡，見 _scnQuestGate 上面的說明）
  const viewer = _scnQuestViewer();
  if (viewer === 'guest' || viewer === 'member') {
    _scnQuestBusy = true;
    if (viewer === 'member') scnShowQuestPanel('📍', '正在確認這一站', _scnQuestText('請稍候…'), { close: false });
    let gate = null;
    try {
      gate = _scnQuestGate(await _scnQuestReadChallenge(cid), _scnQuestNow(), viewer);
    } catch (e) {
      console.error('[scan] 尋寶期間判斷失敗', e);
    } finally {
      _scnQuestBusy = false;
    }
    if (gate) { _scnQuestShowGate(gate); return; }
  }
  if (!auth.currentUser) { _scnQuestAskLogin(); return; }
  document.getElementById('scnQuestLoginHint')?.remove();
  _scnQuestBusy = true;
  scnShowQuestPanel('📍', '正在確認這一站',
    _scnQuestText('抓定位中，請稍候幾秒…<br><span style="font-size:12px">只會記錄離店幾公尺，不會保存你的位置</span>'), { close: false });
  let r = null, gps = null;
  try {
    gps = await _scnGetGps();
    if (gps.ok) r = await _scnQuestCall({ cid, taskId, secret, lat: gps.lat, lng: gps.lng, acc: gps.acc });
  } catch (e) {
    console.error('[scan] quest 失敗', e);
  } finally {
    _scnQuestBusy = false;
  }
  if (!gps || !gps.ok) {
    const denied = gps && gps.code === 1;
    scnShowQuestPanel('📍', '需要定位才能完成尋寶',
      _scnQuestText(denied
        ? _scnEsc(typeof gpsDeniedHint === 'function' ? gpsDeniedHint('完成尋寶') : '請到瀏覽器設定開啟定位後再試')
        : '抓不到你的位置。請確認手機的定位有打開，走到靠近門口或窗邊再試一次'), { retry: q });
    return;
  }
  if (!r) {
    scnShowQuestPanel('⚠️', '沒有連上，還沒完成', _scnQuestText('可能是網路不穩，請再試一次。重試不會重複計算'), { retry: q });
    return;
  }
  _scnQuestShow(r, q);
}

const _scnQuestText = html => `<div class="cp-empty" style="text-align:left;line-height:1.7">${html}</div>`;
const _scnMeters = m => (m >= 1000 ? `${(m / 1000).toFixed(1)} 公里` : `${Math.round(m)} 公尺`);

// 照函式回傳的 status 顯示（status 清單在 functions/quest.js 開頭）
function _scnQuestShow(r, q) {
  if (!['inaccurate', 'far', 'too-soon', 'no-user'].includes(r.status)) _scnQuestForget();   // 這幾種可以原地再試
  const h = r.hint || {};
  switch (r.status) {
    case 'done':
      _scnQuestDirty = true;
      if (r.completed) {
        scnShowQuestPanel('🎉', '完成整圈尋寶！', _scnQuestText(`恭喜蒐集完所有 ${_scnEsc(r.total)} 站，挑戰完成！`));
      } else {
        scnShowQuestPanel('✅', `第 ${_scnEsc(r.order || r.done)} 站完成！`,
          (h.text || h.image ? _scnQuestText(`🧭 下一站提示${h.text ? `<br>${_scnEsc(h.text)}` : ''}`) : '') + _scnHintImg(h.image));
      }
      return;
    case 'already':
      _scnQuestDirty = true;   // 可能是上一次其實成功、只是回應沒收到
      scnShowQuestPanel('✅', '這一站你已經完成囉', _scnQuestText('進度和下一站提示在「任務」頁'));
      return;
    case 'wrong':
      // 隱藏彩蛋：只給下一站的提示（文字＋圖）。不說「還沒輪到這一站」（等於承認這家也在路線上），
      // 也不寫任務標題（標題可能寫店名；函式也不會回傳）
      if (r.egg) {
        const tip = h.text || (h.image ? '' : '依現場提示前往');
        scnShowQuestPanel('🧭', '下一站提示',
          _scnQuestText(`<b>${r.order ? `第 ${_scnEsc(r.order)} 站` : '下一站'}</b>${tip ? `<br>${_scnEsc(tip)}` : ''}`) + _scnHintImg(h.image));
      } else {
        scnShowQuestPanel('🧭', '請依提示順序',
          _scnQuestText(`你還沒輪到這一站。<br>目前該前往：<b>${_scnEsc(r.title || '下一站')}</b>${h.text ? `<br><br>🧭 ${_scnEsc(h.text)}` : ''}`));
      }
      return;
    case 'far':
      scnShowQuestPanel('📍', '離店家太遠了', _scnQuestText(`你的定位離店家約 ${_scnMeters(r.dist)}。請到店裡再掃；人已經在店裡的話，稍等幾秒再試一次`), { retry: q });
      return;
    case 'inaccurate':
      scnShowQuestPanel('📍', '定位不夠準',
        _scnQuestText(`目前的定位誤差約 ${_scnMeters(r.acc)}，分不出你在不在店裡。<br>iPhone：設定 → 隱私權與安全性 → 定位服務 → 你用的瀏覽器（Safari 是「Safari 網站」）→ 打開「精確位置」<br>Android：允許定位時選「精確」`), { retry: q });
      return;
    case 'too-soon':
      scnShowQuestPanel('🍜', '離上一站的時間太近了', _scnQuestText(`好好吃完這碗再出發吧！再 ${_scnEsc(r.waitMin)} 分鐘就可以完成這一站，到時候按「再試一次」`), { retry: q });
      return;
    case 'dryrun':
      scnShowQuestPanel('📋', '驗收模式（沒有記錄）',
        _scnQuestText(`這張 QR 正確：<b>第 ${_scnEsc(r.order)} 站 ${_scnEsc(r.title)}</b><br>` +
          `離店 ${_scnMeters(r.dist)}，定位誤差 ±${_scnMeters(r.acc)}<br>` +
          (r.pass ? '會員在這裡掃會通過' : `<b>會員在這裡掃不會通過</b>（${r.why === 'far' ? `離店超過 ${_scnEsc(r.radius)} 公尺` : '定位不夠準'}）`) +
          `<br>活動設定：離店 ${_scnEsc(r.radius)} 公尺內、兩站至少隔 ${_scnEsc(r.gapMin)} 分鐘`));
      return;
    case 'no-user':
      scnShowQuestPanel('⚠️', '會員資料還沒準備好', _scnQuestText('請確認網路正常，再試一次'), { retry: q });
      return;
    default: {
      const msg = ({
        'bad-qr': ['QR 驗證失敗', '請掃描店裡現場的立牌。掃的就是現場立牌的話，請告訴台灣拉麵協會'],
        closed: ['還不能完成這一站', '此尋寶活動尚未開始或已結束'],
        blocked: ['無法完成尋寶', '這個帳號目前不能參加，有疑問請聯繫台灣拉麵協會'],
        'too-many': ['今天試太多次了', '請明天再來，或聯繫台灣拉麵協會'],
        'no-shop-pos': ['這一站的設定有問題', '店家位置還沒設定好，請告訴台灣拉麵協會'],
      })[r.status] || ['沒有完成', '請重新掃描立牌，還是不行請告訴台灣拉麵協會'];
      scnShowQuestPanel('⚠️', msg[0], _scnQuestText(msg[1]));
    }
  }
}

// 下一站提示的圖（打卡成功、彩蛋掃錯站兩種面板共用）
function _scnHintImg(url) {
  return url ? `<img src="${_scnEsc(url)}" style="width:100%;border-radius:8px;margin-top:10px" onerror="this.style.display='none'">` : '';
}

// 尋寶結果面板（重用 customerPanel DOM）
// 尋寶面板標題的圖示（2026-11-18）：這幾個換成 PulsoIcon，其他照原樣
function _scnQuestIc(icon) {
  const n = ({ '🧭': 'compass', '🎉': 'party-popper', '✅': 'circle-check', '📍': 'map-pin', '⚠️': 'triangle-alert', '🍜': 'noodles', '📋': 'clipboard-list' })[icon];
  return n ? _scnIc(n, icon) : icon;
}
// opt.retry＝「活動.任務.密碼」：多一顆「再試一次」；opt.close === false：處理中，先不給關閉鈕
function scnShowQuestPanel(icon, title, bodyHtml, opt = {}) {
  const cp = document.getElementById('cpContent');
  if (!cp) return;
  cp.innerHTML =
    `<div class="cp-section-title" style="font-size:16px">${_scnQuestIc(icon)} ${_scnEsc(title)}</div>` +
    (bodyHtml || '') +
    (opt.retry ? `<button class="cp-redeem-btn" id="scnQuestRetry" style="width:100%;margin-top:14px">再試一次</button>` : '') +
    (opt.close === false ? '' : `<button class="cp-redeem-btn" id="scnQuestClose" style="width:100%;margin-top:${opt.retry ? '8px;background:var(--stone)' : '14px'}">關閉</button>`);
  document.getElementById('scnQuestClose')?.addEventListener('click', scnCloseCustomerPanel);
  document.getElementById('scnQuestRetry')?.addEventListener('click', () => scnRunQuest(opt.retry));
  document.getElementById('cpBackdrop').classList.add('open');
  document.getElementById('customerPanel').classList.add('open');
}

function scnCloseCustomerPanel() {
  clearInterval(_scnPanelTimer);
  _scnCurrentUid = null;
  document.getElementById('cpBackdrop').classList.remove('open');
  document.getElementById('customerPanel').classList.remove('open');
  _scnRefreshAfterQuest();
  _scnAfterClose.splice(0).forEach(fn => fn());
}

// 面板開著就等它關掉才做，沒開著就馬上做。js/auth.js 的新手導覽用：第一次來的人掃立牌登入，
// 先看完這一站的結果和提示，再看導覽（導覽每 10 秒自動換頁，壓在面板底下會自己跑掉）
function scnAfterPanel(fn) {
  if (document.getElementById('customerPanel')?.classList.contains('open')) _scnAfterClose.push(fn);
  else fn();
}

// 尋寶打卡成功後，任務頁和首頁活動卡要跟著更新；不更新的話，第一次掃到的隱藏彩蛋要重新整理才看得到。
// 等面板關掉才更新：任務頁重畫會接著比對新獎章，太早的話慶祝視窗會蓋住下一站提示
function _scnRefreshAfterQuest() {
  if (!_scnQuestDirty) return;
  _scnQuestDirty = false;
  if (typeof loadChallengesPage !== 'function') return;
  Promise.resolve(loadChallengesPage({ keepView: true }))
    .then(() => { if (typeof renderHomeTaskBanner === 'function') renderHomeTaskBanner(); })
    .catch(() => {});
}

// ── 計時器 ────────────────────────────────────────────────────────────────────
function _scnStartPanelTimer() {
  clearInterval(_scnPanelTimer);
  let remaining = SCN_PANEL_TIMEOUT;
  _scnPanelTimer = setInterval(() => {
    remaining--;
    const t = document.getElementById('cpTimerText');
    const f = document.getElementById('cpTimerFill');
    if (t) t.textContent = remaining + 's';
    if (f) f.style.width = `${(remaining / SCN_PANEL_TIMEOUT) * 100}%`;
    if (remaining <= 0) { clearInterval(_scnPanelTimer); scnCloseCustomerPanel(); }
  }, 1000);
}
function _scnResetPanelTimer() { if (_scnCurrentUid) _scnStartPanelTimer(); }

// ── 核銷 ──────────────────────────────────────────────────────────────────────
// Path A：更新預發券 issued → redeemed
async function _scnRedeemPathA(couponId) {
  await db.collection('redemptions').doc(couponId).update({
    status:     'redeemed',
    redeemedAt: firebase.firestore.FieldValue.serverTimestamp(),
    redeemedBy: _scnScannerUid,
  });
}

// Path B：直接建立 redeemed 記錄（即時兌換）
// 固定 doc id = shopId_uid_YYYY-MM-DD_品項 → 同顧客同店同天「每品項」各 1 份
// （跨店、同店不同品項皆不互擋；防重複靠 doc id + rules !exists()）
async function _scnRedeemPathB(customerUid, reward) {
  const itemKey = String(reward.item || '獎勵').replace(/[\/#\.\[\]\$]/g, '_').slice(0, 60);
  const docId = _scnStoreShopId + '_' + customerUid + '_' + _scnLocalDateKey() + '_' + itemKey;
  const ref   = db.collection('redemptions').doc(docId);
  const snap  = await ref.get();
  if (snap.exists) {
    const err = new Error('今日已兌換'); err.code = 'today-redeemed';
    throw err;
  }
  await ref.set({
    uid:        customerUid,
    shopId:     _scnStoreShopId,
    type:       'coupon',
    status:     'redeemed',
    item:       reward.item || '',
    issuedBy:   _scnScannerUid,
    issuedAt:   firebase.firestore.FieldValue.serverTimestamp(),
    validFrom:  firebase.firestore.Timestamp.fromDate(new Date('2020-01-01')),
    validUntil: null,
    redeemedAt: firebase.firestore.FieldValue.serverTimestamp(),
    redeemedBy: _scnScannerUid,
    // TTL：即時核銷紀錄保留 90 天後由 Firestore 自動刪除（防止無限堆積）
    expireAt:   firebase.firestore.Timestamp.fromDate(new Date(Date.now() + 90*24*60*60*1000)),
  });
}

// ── Toast ─────────────────────────────────────────────────────────────────────
let _scnToastTimer;
function scnShowToast(msg, type = '') {
  const el = document.getElementById('scToast');
  if (!el) return;
  if (typeof icToast === 'function') icToast(el, msg); else el.textContent = msg;   // 2026-11-18：開頭 ✅⚠📍 換成圖示
  el.className   = 'sc-toast ' + type;
  void el.offsetWidth; // reflow
  el.classList.add('show');
  clearTimeout(_scnToastTimer);
  _scnToastTimer = setTimeout(() => el.classList.remove('show'), 2800);
}

// ── Bindings ────────────────────────────────────────────────────────────────
document.getElementById('scnScanBtn')     ?.addEventListener('click', scnStart);
document.getElementById('scnToggleMyCode')?.addEventListener('click', scnToggleMyCode);
document.getElementById('scCancelBtn')    ?.addEventListener('click', scnCloseScanner);
document.getElementById('cpBackdrop')     ?.addEventListener('click', scnCloseCustomerPanel);
