'use strict';
// 評審場次登入 judgeLogin（2026-12-08）：評審點邀請信的專屬連結 → vote.html 呼叫 → 這裡查名冊、發登入憑證。
// 評審不用 Google 帳號、不建會員資料（users），只能投這一場：憑證帶 judgeVote＝voteId，
// firestore.rules 的 isActiveJudge 認這個標記＋名冊沒停用。名冊在 votes/{voteId}/judges/{uid}（只有後台讀寫）。
// 規格：ramen-finder-notes/voting-system.md「評審場次」、award-2026-judge-invite.md。
// 測試：ramen-finder-notes/tests/judge-function.test.js。
//
// 回傳一律 { ok, status, ... }，vote.html 照 status 顯示：
//   ok       → { ok: true, token, name }（token 給 signInWithCustomToken；name 顯示在投票頁頂端。編號只在後台，不回傳）
//   bad-link 連結不對（場次不存在、不是評審場次、代碼不對）／disabled 這位評審已停用
//   not-open 場次還沒開放（draft）／closed 已截止或已公布
// 有效期間＝投票時間：開始前可以登入（投票頁顯示「尚未開始」），截止後不發。
// log 只記場次和結果，不記代碼和名字（代碼＝密碼；評審名單公布前要保密）。

const ID_RE = /^[A-Za-z0-9_-]{1,100}$/;      // 場次 id：後台 Doc ID
const CODE_RE = /^[A-Za-z0-9_-]{20,64}$/;    // 代碼：後台產生的 24 字元亂碼（base64url）

function readInput(data) {
  const d = data && typeof data === 'object' ? data : {};
  const voteId = typeof d.voteId === 'string' ? d.voteId.trim() : '';
  const code = typeof d.code === 'string' ? d.code.trim() : '';
  if (!ID_RE.test(voteId) || !CODE_RE.test(code)) return null;
  return { voteId, code };
}

const toMs = t => (t && typeof t.toMillis === 'function' ? t.toMillis() : null);

async function runJudgeLogin({ db, auth, data, now, log }) {
  const q = readInput(data);
  const no = status => {
    log.info('[judgeLogin] 不發憑證', { voteId: q ? q.voteId : null, status });
    return { ok: false, status };
  };
  if (!q) return no('bad-link');

  const [voteSnap, judgeSnap] = await Promise.all([
    db.collection('votes').doc(q.voteId).get(),
    db.collection(`votes/${q.voteId}/judges`).where('code', '==', q.code).limit(2).get(),
  ]);
  if (!voteSnap.exists) return no('bad-link');
  const v = voteSnap.data() || {};
  if (v.judgesOnly !== true) return no('bad-link');
  if (!judgeSnap.docs.length) return no('bad-link');
  if (judgeSnap.docs.length > 1) {
    // 代碼是 144 bit 亂碼，撞到＝後台出錯；兩位都不放行，免得用錯身分投票
    log.error('[judgeLogin] 同一個代碼對到兩位評審', { voteId: q.voteId });
    return no('bad-link');
  }
  if (v.status === 'draft') return no('not-open');
  const endMs = toMs(v.endAt);
  if (v.status === 'published' || (endMs != null && now.getTime() > endMs)) return no('closed');

  const jd = judgeSnap.docs[0];
  const j = jd.data() || {};
  if (j.disabled === true) return no('disabled');

  const token = await auth.createCustomToken(jd.id, { judgeVote: q.voteId });
  log.info('[judgeLogin] 發憑證', { voteId: q.voteId });
  return { ok: true, token, name: String(j.name || '') };
}

module.exports = { runJudgeLogin, readInput };
