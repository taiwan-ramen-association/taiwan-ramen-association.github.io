'use strict';
// 尋寶立牌打卡 questCheckin 的讀寫（純邏輯在 quest-core.js）。會員掃立牌 QR → js/scan.js 呼叫 → 這裡檢查、記錄。
// 會員端不能自己寫 questCheckins（firestore.rules），密碼在 challengeSecrets（只有後台和這裡讀得到）。
// 規格：ramen-finder-notes/scan-module.md「尋寶立牌」。測試：ramen-finder-notes/tests/quest-function.test.js。
//
// 回傳一律 { ok, status, ... }，前台照 status 顯示：
//   done 記好了（帶下一站提示）／already 這站做過了／dryrun 驗收模式（admin 在活動開始前掃，不記錄）
//   bad-qr 密碼或站不對／closed 活動還沒開始或結束了／blocked 警告戶／no-user 還沒有會員資料（第一次登入沒寫進去）
//   too-many 今天失敗太多次
//   no-pos 沒帶定位／no-shop-pos 這站沒有店家座標／inaccurate 定位太粗／far 離店太遠／wrong 不是下一站／too-soon 離上一站太近
const core = require('./quest-core');

async function runQuestCheckin({ db, FieldValue, uid, data, now, log }) {
  const no = (status, more) => ({ ok: false, status, ...more });
  const q = core.readInput(data);
  if (!q) return no('bad-qr');

  const day = core.twDay(now);
  const audits = db.collection('questAudits');
  const failRef = audits.doc(`fail_${uid}_${day}`);
  const [userSnap, failSnap, chSnap, secSnap] = await Promise.all([
    db.collection('users').doc(uid).get(),
    failRef.get(),
    db.collection('challenges').doc(q.cid).get(),
    db.collection('challengeSecrets').doc(q.cid).get(),
  ]);
  if (!userSnap.exists) return no('no-user');
  const role = userSnap.data().role || 'viewer';
  if (role === 'warned') return no('blocked');
  if (failSnap.exists && (failSnap.data().n || 0) >= core.FAIL_MAX) return no('too-many');

  // 沒過的也記：每人每天一份，後台看「在幾公里外掃過哪一站」。只記離店幾公尺，不存座標。寫不進去不影響結果
  const fail = async (status, info) => {
    try {
      await failRef.set({
        kind: 'fail', uid, day,
        n: FieldValue.increment(1),
        reasons: { [status]: FieldValue.increment(1) },
        last: FieldValue.arrayUnion({ at: now.toISOString(), cid: q.cid, taskId: q.taskId, reason: status, ...info }),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
    } catch (e) { log.warn('[quest] 失敗紀錄寫不進去', (e && e.message) || e); }
    return no(status, info);
  };

  // 先對密碼，對了才往下看活動：不然拿亂編的 QR 也問得出「這檔活動開始了沒」
  const ch = chSnap.exists ? chSnap.data() : null;
  const ring = core.ringOf(ch);
  const task = ring.find(t => t.id === q.taskId);
  const st = core.stationOf(secSnap.exists ? secSnap.data() : null, q.taskId);
  if (!task || !st || st.secret !== q.secret || st.shopId !== task.condition.value) return fail('bad-qr');

  const phase = core.phaseOf(ch, now);
  const dry = phase === 'before' && role === 'admin';
  if (phase !== 'open' && !dry) return no('closed');

  const { radius, gapMin } = core.rulesOf(ch);
  if (!core.hasPos(st)) { log.error(`[quest] ${q.cid}/${q.taskId} 沒有店家座標，後台重新存一次活動`); return no('no-shop-pos'); }
  if (!q.pos) return no('no-pos');
  const place = core.judgePlace(q.pos, st, radius);
  const order = Number(task.order) || 0;
  if (dry) {
    return { ok: true, status: 'dryrun', order, title: String(task.title || ''), pass: place.ok, why: place.why,
      dist: place.dist, acc: place.acc, radius, gapMin };
  }
  if (!place.ok) return fail(place.why, { dist: place.dist, acc: place.acc });

  // 順序、間隔、寫入放同一個交易：同一個人兩支手機同時掃兩站，只會過一個
  const ref = db.collection('questCheckins').doc(`${q.cid}_${st.shopId}_${uid}_${q.taskId}`);
  const mineQuery = db.collection('questCheckins').where('uid', '==', uid);
  const res = await db.runTransaction(async tx => {
    const mine = (await tx.get(mineQuery)).docs.map(d => d.data());
    const ringIds = new Set(ring.map(t => t.id));
    const done = new Set(mine.filter(c => c.challengeId === q.cid && ringIds.has(c.taskId)).map(c => c.taskId));
    if (done.has(q.taskId)) return { ok: true, status: 'already', order };
    const expected = done.size ? core.nextTask(ring, done) : null;
    if (expected && expected.id !== q.taskId) return no('wrong', core.wrongView(ch, ring, expected));

    const last = core.lastCheckin(mine);
    const wait = core.waitMinutes(last, gapMin, now);
    if (wait > 0) return no('too-soon', { waitMin: wait });

    let prevSec = secSnap.data();
    if (last && last.cid !== q.cid) {
      const s = await tx.get(db.collection('challengeSecrets').doc(last.cid));
      prevSec = s.exists ? s.data() : null;
    }
    const trip = core.tripOf(last, last ? core.stationOf(prevSec, last.taskId) : null, st, now);
    tx.create(ref, {
      uid, challengeId: q.cid, shopId: st.shopId, taskId: q.taskId, order,
      createdAt: FieldValue.serverTimestamp(),
    });
    tx.set(audits.doc(ref.id), {
      kind: 'pass', uid, challengeId: q.cid, shopId: st.shopId, taskId: q.taskId, order,
      dist: place.dist, acc: place.acc, radius, gapMin: trip.gapMin, kmh: trip.kmh,
      at: FieldValue.serverTimestamp(),
    });
    const n = done.size + 1;
    return { ok: true, status: 'done', order, done: n, total: ring.length, completed: n >= ring.length, hint: core.hintOf(task) };
  });
  return res.status === 'too-soon' ? fail('too-soon', { waitMin: res.waitMin }) : res;
}

module.exports = { runQuestCheckin };
