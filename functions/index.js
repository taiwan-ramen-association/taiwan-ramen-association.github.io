const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { onSchedule }        = require('firebase-functions/v2/scheduler');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const logger                = require('firebase-functions/logger');
const { initializeApp }     = require('firebase-admin/app');
const { getFirestore, FieldValue, FieldPath, Timestamp } = require('firebase-admin/firestore');
const { getMessaging }      = require('firebase-admin/messaging');
const { getStorage, getDownloadURL } = require('firebase-admin/storage');
const { getAuth }           = require('firebase-admin/auth');
const { runRazuru }         = require('./razuru');
const { runQuestCheckin }   = require('./quest');
const { runJudgeLogin }     = require('./judge');

initializeApp();

// Razuru 每日猜謎（第四段）：每小時 50 分對帳一次——補排程、先做好明天的題目、處理下架。
// launchDate 沒設時只試算（寫進 log）。細節見 razuru.js、ramen-finder-notes/daily-puzzle-system.md §四。
exports.razuruHourly = onSchedule(
  { schedule: '50 * * * *', timeZone: 'Asia/Taipei', timeoutSeconds: 120, memory: '256MiB', maxInstances: 1 },
  async () => {
    await runRazuru({
      db: getFirestore(),
      bucket: getStorage().bucket(),
      getDownloadURL,
      Timestamp,
      FieldPath,
      fetch: globalThis.fetch,
      now: new Date(),
      log: logger,
    });
  }
);

// 尋寶立牌打卡（2026-12）：會員掃立牌 QR 後由前台 js/scan.js 呼叫；檢查密碼、期間、定位、順序、間隔，過了才記。
// 放 asia-east1（跟 Firestore 同區），不跟另外兩支放 us-central1：每次要讀好幾份文件，跨太平洋會慢。
// 細節見 quest.js、ramen-finder-notes/scan-module.md「尋寶立牌」。
exports.questCheckin = onCall(
  { region: 'asia-east1', timeoutSeconds: 30, memory: '256MiB', maxInstances: 5 },
  async req => {
    if (!req.auth) throw new HttpsError('unauthenticated', '請先登入');
    return runQuestCheckin({ db: getFirestore(), FieldValue, uid: req.auth.uid, data: req.data, now: new Date(), log: logger });
  }
);

// 評審場次登入（2026-12-08）：評審點邀請信的專屬連結後由 vote.html 呼叫；查名冊、發登入憑證（帶 judgeVote 標記）。
// 評審這時還沒登入，所以不檢查 req.auth（憑證只發給名冊裡、沒停用、還沒截止的代碼）。
// 放 asia-east1（跟 Firestore 同區）。發憑證要「服務帳戶權杖建立者」權限，見 ramen-finder-notes/deployment.md。
// 細節見 judge.js、ramen-finder-notes/voting-system.md「評審場次」。
exports.judgeLogin = onCall(
  { region: 'asia-east1', timeoutSeconds: 15, memory: '256MiB', maxInstances: 5 },
  async req => runJudgeLogin({ db: getFirestore(), auth: getAuth(), data: req.data, now: new Date(), log: logger })
);

exports.notifyOnIssueReport = onDocumentCreated(
  'issueReports/{reportId}',
  async (event) => {
    const data = event.data?.data();
    if (!data) return;

    // 讀取所有 admin 的 FCM token
    const snapshot = await getFirestore()
      .collection('users')
      .where('role', '==', 'admin')
      .get();

    // 建立 token → { uid, isPrimary } 的映射，方便之後清除失效 token
    const tokenMeta = new Map(); // token string → { uid, isPrimary }
    snapshot.docs.forEach(d => {
      const uid  = d.id;
      const doc  = d.data();
      const arr  = doc.fcmTokens;

      if (Array.isArray(arr) && arr.length) {
        arr.forEach(t => {
          if (t) tokenMeta.set(t, { uid, isPrimary: t === doc.fcmToken });
        });
      } else if (doc.fcmToken) {
        tokenMeta.set(doc.fcmToken, { uid, isPrimary: true });
      }
    });

    const tokens = [...new Set(tokenMeta.keys())];

    if (!tokens.length) {
      console.log('找不到 admin FCM token，略過推播');
      return;
    }

    const shopName = data.shopName || data.shopId || '未知店家';
    const category = data.category || '問題回報';
    const note     = data.note     || '';
    const reporter = data.displayName || data.email || '匿名';

    const message = {
      tokens,
      notification: {
        title: `📝 新問題回報：${shopName}`,
        body:  `${category}${note ? '　' + note.slice(0, 50) : ''}　— ${reporter}`,
      },
      webpush: {
        notification: {
          icon:  'https://www.taiwanramen.org/assets/icons/03.png',
          badge: 'https://www.taiwanramen.org/assets/icons/03.png',
          tag:   'issue-report',
          requireInteraction: false,
        },
        fcmOptions: {
          link: 'https://www.taiwanramen.org/admin.html',
        },
      },
    };

    try {
      const response = await getMessaging().sendEachForMulticast(message);
      console.log(`推播結果：成功 ${response.successCount} / 失敗 ${response.failureCount}`);

      // 清除失效的 token：用 token 值（而非 index）找到對應 doc
      const INVALID_CODES = new Set([
        'messaging/registration-token-not-registered',
        'messaging/invalid-registration-token',
      ]);

      const updates = new Map(); // uid → { arrayRemoveTokens[], nullPrimary }
      response.responses.forEach((res, i) => {
        if (!res.success && INVALID_CODES.has(res.error?.code)) {
          const token = tokens[i];
          const meta  = tokenMeta.get(token);
          if (!meta) return;
          const { uid, isPrimary } = meta;
          if (!updates.has(uid)) updates.set(uid, { removeTokens: [], nullPrimary: false });
          updates.get(uid).removeTokens.push(token);
          if (isPrimary) updates.get(uid).nullPrimary = true;
        }
      });

      await Promise.all(
        [...updates.entries()].map(([uid, { removeTokens, nullPrimary }]) => {
          const patch = { fcmTokens: FieldValue.arrayRemove(...removeTokens) };
          if (nullPrimary) patch.fcmToken = null;
          return getFirestore().collection('users').doc(uid).update(patch);
        })
      );

      if (updates.size) {
        console.log(`已清除失效 token：${[...updates.keys()].join(', ')}`);
      }
    } catch (e) {
      console.error('推播失敗：', e);
    }
  }
);
