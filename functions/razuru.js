'use strict';
// Razuru 每日猜謎第四段：每小時 50 分跑一次的對帳（index.js 的 razuruHourly 呼叫）。
//  1. 補排程：今天～本週日（週六、週日排到下週日）；排好的題目不能出了（下架、店家不是營業中）就換題，記在 swaps
//  2. 先做好明天的 puzzleDays，之後每小時對一次、23:50 是最後一次；今天的還沒產生時也補
//  3. 下架：已公開的日子清掉答案、圖片、提示、署名、備註（對外承諾 24 小時內，這裡最慢 1 小時）
// launchDate 沒設＝暫停：只試算、寫進 log；不排題、不產生題目，明天還沒公開的題目會刪掉；下架照常處理。
// 純邏輯在 razuru-core.js；Firebase 物件由 index.js 傳進來（本機測試換成假的，見 razuru-core.js 開頭）。

const core = require('./razuru-core');

const DATA_URLS = [
  'https://www.taiwanramen.org/data/data.json',
  'https://taiwan-ramen-association.web.app/data/data.json',
];

async function loadShops(fetchImpl, log) {
  for (const url of DATA_URLS) {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const shops = core.shopsFromData(await res.json());
      const n = core.activeCount(shops);
      if (n < core.MIN_ACTIVE_SHOPS) throw new Error(`營業中只有 ${n} 家，資料可能不完整`);
      return shops;
    } catch (e) {
      log.warn(`[razuru] data.json 讀不到：${url}（${(e && e.message) || e}）`);
    }
  }
  return null;
}

const lines = writes => writes.map(w => `${w.day} ${w.note}`);

async function runRazuru({ db, bucket, getDownloadURL, Timestamp, FieldPath, fetch: fetchImpl,
  now = new Date(), log = console, rng = Math.random }) {
  const today = core.twDay(now);
  const tomorrow = core.addDays(today, 1);
  const sched = db.collection('puzzleSchedule');
  const days = db.collection('puzzleDays');

  const [setSnap, heatSnap, pSnap] = await Promise.all([
    db.collection('meta').doc('puzzleSettings').get(),
    db.collection('meta').doc('puzzleHeat').get(),
    db.collection('puzzles').get(),
  ]);
  const settings = (setSnap.exists && setSnap.data()) || {};
  const launchDate = core.isDay(settings.launchDate) ? settings.launchDate : null;
  if (settings.launchDate && !launchDate) log.warn(`[razuru] launchDate 格式不對（${settings.launchDate}），當作沒設`);
  const paused = !launchDate;
  const hot = new Set(((heatSnap.exists && heatSnap.data()) || {}).hotShopIds || []);
  const puzzles = {};
  pSnap.forEach(d => { puzzles[d.id] = { id: d.id, ...d.data() }; });
  if (!Object.keys(puzzles).length) {
    log.warn('[razuru] puzzles 是 0 筆，這次不動');
    return { today, skipped: 'no-puzzles' };
  }

  const shops = await loadShops(fetchImpl, log);
  if (!shops) {
    log.error('[razuru] data.json 都讀不到，這次不動');
    return { today, skipped: 'no-shops' };
  }

  // 排程前後多讀 7 天：熱冷交錯、同一題／同一家店太近都要看
  const sSnap = await sched
    .where(FieldPath.documentId(), '>=', core.addDays(today, -core.LOOK))
    .where(FieldPath.documentId(), '<=', core.addDays(core.horizonEnd(today), core.LOOK))
    .get();
  const schedule = {};
  sSnap.forEach(d => { schedule[d.id] = d.data(); });

  const [tSnap, mSnap] = await Promise.all([days.doc(today).get(), days.doc(tomorrow).get()]);
  const dayDocs = { [today]: tSnap.exists ? tSnap.data() : null, [tomorrow]: mSnap.exists ? mSnap.data() : null };

  const s = {
    today, launchDate, shops, puzzles, hot, schedule, dayDocs, rng,
    nowTs: Timestamp.fromDate(now),
    ts: ms => Timestamp.fromMillis(ms),
    history: null,
    todayBuilt: !!dayDocs[today],
  };

  // 1. 排程
  const schedWrites = [];
  const fix = core.repairToday(s);
  if (fix) {
    schedWrites.push(fix);
    s.schedule = { ...schedule, [today]: fix.data };
  }
  if (core.daysToFill(s).length) {
    const all = await sched.select('puzzleId').get();
    s.history = {};
    all.forEach(d => { s.history[d.id] = d.get('puzzleId'); });
  }
  const filled = core.fillSchedule(s);
  schedWrites.push(...filled.writes);
  const after = { ...s, schedule: filled.schedule };

  // 2. 今天（還沒產生時）、明天的 puzzleDays；暫停時也查圖片網址，順便確認 Storage 權限
  const urls = {};
  for (const path of core.neededPaths(after)) {
    try { urls[path] = await getDownloadURL(bucket.file(path)); }
    catch (e) { log.warn(`[razuru] 圖片網址取不到：${path}（${(e && e.message) || e}）`); }
  }
  const planned = core.planDays({ ...after, urls });

  // 3. 下架：過去的日子照 Firestore 的排程；今天照修正後的排程（實際公開的那題）
  const withdrawn = new Set(Object.values(puzzles).filter(p => p.status === 'withdrawn').map(p => p.id));
  const scrubDays = new Set();
  const ids = [...withdrawn];
  for (let i = 0; i < ids.length; i += 30) {
    const q = await sched.where('puzzleId', 'in', ids.slice(i, i + 30)).get();
    q.forEach(d => { if (d.id < today) scrubDays.add(d.id); });
  }
  if (dayDocs[today] && withdrawn.has((after.schedule[today] || {}).puzzleId)) scrubDays.add(today);
  const scrubDocs = {};
  await Promise.all([...scrubDays].map(async d => {
    if (d === today) { scrubDocs[d] = dayDocs[today]; return; }
    const snap = await days.doc(d).get();
    scrubDocs[d] = snap.exists ? snap.data() : null;
  }));
  const scrubs = core.planScrub(scrubDocs);

  // 寫入（一個 batch）
  const pauseDrop = paused && dayDocs[tomorrow]
    ? [{ day: tomorrow, data: null, note: '暫停中（launchDate 沒設）：刪掉明天還沒公開的題目' }] : [];
  const toSchedule = paused ? [] : schedWrites;
  const toDays = [...(paused ? pauseDrop : planned.writes), ...scrubs];
  if (toSchedule.length || toDays.length) {
    const batch = db.batch();
    for (const w of toSchedule) w.data ? batch.set(sched.doc(w.day), w.data) : batch.delete(sched.doc(w.day));
    for (const w of toDays) w.data ? batch.set(days.doc(w.day), w.data) : batch.delete(days.doc(w.day));
    await batch.commit();
  }

  const summary = {
    today, launchDate, paused,
    wrote: { schedule: lines(toSchedule), days: lines(toDays) },
    warnings: [...filled.warnings, ...planned.warnings],
  };
  if (paused) summary.wouldWrite = { schedule: lines(schedWrites), days: lines(planned.writes) };
  log.info(paused ? '[razuru] 暫停中（launchDate 沒設），只試算' : '[razuru] 完成', summary);
  return summary;
}

module.exports = { runRazuru, DATA_URLS };
