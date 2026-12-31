/* WorldSim Studio — 資料を入れる → 読み取り → 職場 → 直す。
   studio.js から部品（kit）を受け取り、#viewIntake と引き出しを描く。読むのは /api/intake/<名前> の形だけ（src/studio-intake.ts）。 */
window.studioIntake = (kit) => {
'use strict';
const { $, esc, roleSuffix, si, api, state, small, parseTc, fmtM, minTxt, hlYaml, headsW, gridHtml, rulerHtml, redraw, TOKEN } = kit;
const enc = encodeURIComponent, HOUR = 3600000, MIN = 60000;
const ic = (id) => '<svg class="i" aria-hidden="true"><use href="#' + id + '"/></svg>';
const at = (name, rest) => '/intake/' + enc(name) + (rest || '');

/* ================= 言葉と印 ================= */
/** 事実・推測・不明・人が確かめた */
const MARK = { f: ['m-quote', '事実'], g: ['m-approx', '推測'], u: ['m-q', '不明'], p: ['m-person', '確かめた'] };
const mk = (s) => '<svg class="sm3' + (s === 'f' ? ' q' : '') + '" role="img" aria-label="' + MARK[s][1] + '"><use href="#' + MARK[s][0] + '"/></svg>';
const markOf = (x) => (x.by === 'person' ? 'p' : { fact: 'f', guess: 'g', unknown: 'u' }[x.status]);
/** いくつかの根拠の上に立つ物は、いちばん弱い印にする */
const weakest = (marks) => ['u', 'g', 'p', 'f'].find((m) => marks.includes(m)) || 'g';
const KIND = { person: ['i-person', '人'], role: ['i-person', '役割'], task: ['i-scenario', '仕事'], message: ['i-mail', '連絡'], document: ['i-doc', '文書'], rule: ['i-flag', '決まり'], time: ['i-wait', '時刻・件数'], place: ['i-home', '場所'], trouble: ['i-warn', '困りごと'] };
const TYPE = { file: ['i-doc', 'ファイル'], mail: ['i-mail', 'メール'], chat: ['i-say', 'チャット'], event: ['i-event', '予定'], ticket: ['i-flag', '依頼'], url: ['i-jump', 'URL'] };
const typeOf = (s) => (s.unread && s.unread.code === 'recording' ? ['i-voice', '録音'] : s.type === 'file' && /\.csv$/i.test(s.title) ? ['i-table', '表'] : TYPE[s.type] || TYPE.file);
const FIX_FILE = { recording: '文字起こしを入れる', old: '新しい形を入れる' };
/** 直すボタンがすぐ隣にあるので、理由からは直し方を省く */
const whyUnread = (u) => (FIX_FILE[u.code] ? u.message.split('。')[0] : u.message);
const toName = (to) => (!to || /^Anthropic/.test(to) ? 'Claude' : to);
const NEW_NAME = '新しい職場';
const LACK = ['no_task', 'no_readable'];

/* ================= 状態 ================= */
/** D: いま開いている取り込みの中身。null なら、まだ何も入れていない */
let D = null, sending = null, queue = Promise.resolve(), watch = null;
const fresh = () => ({ tab: 'src', mark: 'all', src: null, bad: false, drTab: 'src', day: 0, refused: [], redo: [], first: true, back: null, before: {}, replace: null, seen: [], pick: [], find: '' });
let V = fresh();
const texts = new Map(); // 取り込み|資料 -> 原文
const on = () => state.mode === 'studio' && (state.main === 'intake' || !state.runId);
const job = () => (state.job && state.job.kind === 'intake' && state.job.intake === state.intake ? state.job : null);
/** 1 日を足している間、足している仕事の id */
const adding = () => { const j = state.job; return D && j && j.status === 'running' && j.kind === 'intake' && j.intake === D.name && j.jobs ? j.jobs : null; };
const running = () => !!D && D.state === 'running';
const idOf = (name, day) => 'intake:' + name + (day ? ':' + day : '');
const rowOf = (name) => ((state.index && state.index.intakes) || []).find((x) => x.name === name);
const titleOf = (x) => x.title || (x.own ? NEW_NAME : x.name);
const title = () => (D ? (D.place ? D.place.world.name : D.own ? NEW_NAME : D.name) : '');
const readable = () => D.sources.filter((s) => !s.unread);
const pending = () => readable().filter((s) => !D.read.includes(s.id));
const draft = () => !D || (D.state === 'ready' && !D.claims.length && !D.place);
const edited = () => !!(D && D.place && D.place.edited);
const canAdd = () => !D || (D.own && !running() && !edited());
const isLack = () => !!D && D.state === 'failed' && !!D.error && LACK.includes(D.error.code);
const fail = (e) => { state.jobMsg = { text: String(e.message || e) }; };

/* ================= 描き直し ================= */
/** 同じ物は残し、増えた物だけを足す（動きが、増えた物だけに付く） */
function patch(box, items) {
  const had = box.childElementCount > 0, old = new Map([...box.children].map((n) => [n.dataset.key, n]));
  let next = box.firstElementChild;
  items.forEach(([key, html], i) => {
    let n = old.get(key);
    if (!n || n._h !== html) {
      const t = document.createElement('template');
      t.innerHTML = html;
      const m = t.content.firstElementChild;
      m.dataset.key = key; m._h = html;
      if (!n) { m.classList.add('new'); m.style.setProperty('--i', had ? 0 : Math.min(i, 12)); } else { if (n === next) next = n.nextElementSibling; n.remove(); }
      n = m;
    }
    old.delete(key);
    if (n === next) next = next.nextElementSibling; else box.insertBefore(n, next);
  });
  old.forEach((n) => n.remove());
}
const focusOn = (k) => { const b = document.querySelector('[data-k="' + CSS.escape(k) + '"]'); if (b) b.focus({ preventScroll: true }); };

/* ================= 入れる所と資料の行 ================= */
const ART = [['i-doc', -78, 6, -12], ['i-mail', -44, 34, 8], ['i-table', -14, 0, 4], ['i-folder', 24, 30, -8], ['i-say', 58, 4, 10], ['i-doc', 88, 36, 6]];
function putHtml(big) {
  const bs = '<div class="bs"><button type="button" class="btn" data-k="pf" data-act="files">' + ic('i-doc') + 'ファイル</button><button type="button" class="btn" data-k="pd" data-act="folder">' + ic('i-folder') + 'フォルダー</button></div>';
  return '<div class="put' + (big ? ' big' : '') + '">' + (big ? '<div class="art" aria-hidden="true">' + ART.map(([i, x, y, r], n) => '<span class="p" style="--i:' + n + ';--x:' + x + 'px;--y:' + y + 'px;--r:' + r + 'deg">' + ic(i) + '</span>').join('') + '<svg class="tray" viewBox="0 0 112 56"><path d="M4 20v24a8 8 0 0 0 8 8h88a8 8 0 0 0 8-8V20"/><path d="M4 28h30l8 10h28l8-10h30"/></svg></div><h1>資料を入れる</h1>' : '') + bs + '</div>';
}
const day = (d) => { const m = /^\d+-(\d+)-(\d+)/.exec(d || ''); return m ? Number(m[1]) + '/' + Number(m[2]) : ''; };
const sizeOf = (n) => n.toLocaleString('en') + ' 字';
const xBtn = (key, attr) => '<button type="button" class="ib x" data-k="x-' + esc(key) + '" ' + attr + ' title="外す">' + ic('i-close') + '</button>';
function badRow(key, t, name, why, fix, drop) {
  return '<div class="s-row bad">' + si(t[0], '', t[1]) + '<span class="nm" title="' + esc(name) + '">' + esc(name) + '</span><span class="why" title="' + esc(why) + '">' + si('i-warn', '') + ' ' + esc(why) + '</span>' +
    (canAdd() ? '<span class="fx"><button type="button" class="btn" data-k="fx-' + esc(key) + '" data-fixsrc="' + esc(name) + '">' + ic('i-export') + fix + '</button></span>' + drop : '') + '</div>';
}
function srcRow(s) {
  const t = typeOf(s);
  if (s.unread) return badRow(s.id, t, s.title, whyUnread(s.unread), FIX_FILE[s.unread.code] || '入れ直す', xBtn(s.id, 'data-del="' + esc(s.title) + '"'));
  const other = s.about === 'other', read = D.read.includes(s.id), lock = running() || edited();
  return '<div class="s-row">' + si(t[0], '', t[1]) + '<button type="button" class="nm" data-k="s-' + s.id + '" data-src="' + s.id + '" title="' + esc(s.title) + '"' + (read ? '' : ' disabled') + '>' + esc(s.title) + '</button><span class="rd">' + (read ? si('i-check', 'c-ok', '読んだ') : '') + '</span><span class="pg">' + sizeOf(s.chars) + '</span><span class="d">' + day(s.date) + '</span>' +
    '<button type="button" class="chip ab" data-k="o-' + s.id + '" data-other="' + s.id + '" title="この職場 / よそ"' + (lock ? ' disabled' : '') + '>' + si(other ? 'i-world' : 'i-home', '', other ? 'よそ' : 'この職場') + '<span aria-hidden="true">' + (other ? 'よそ' : 'この職場') + '</span></button>' + (canAdd() ? xBtn(s.id, 'data-del="' + esc(s.title) + '"') : '') + '</div>';
}
const badCount = () => V.refused.length + (D ? D.sources.filter((s) => s.unread).length : 0);

/* ================= 面 ================= */
function viewOf() {
  if (draft()) return (D && D.sources.length) || V.refused.length ? 'src' : 'empty';
  return V.tab === 'place' && !D.place ? (isLack() ? 'lack' : 'say') : V.tab;
}
const SKEL = {
  empty: () => putHtml(true),
  src: () => '<div id="wPut"></div><div class="srcl" id="wSrc"></div>',
  say: () => '<div class="belt" id="wBelt"></div><div class="says" id="wSays"></div>',
  lack: () => '<div class="lack" id="wLack"></div>' + (canAdd() ? putHtml(false) : ''),
  place: () => '<div class="fixes" id="wFix"></div><div class="place" id="wPlace"></div><div id="wUnk"></div>',
};
function render() {
  const v = viewOf(), body = $('wBody'), key = (state.intake || '') + '|' + v, m = v === 'place' ? placeModel() : null;
  if (body.dataset.view !== key) { body.dataset.view = key; body.innerHTML = SKEL[v](); body.scrollTop = 0; body.scrollLeft = 0; }
  body.classList.toggle('wide', v === 'place');
  body.classList.toggle('bigput', v === 'empty');
  if (v === 'src') {
    if (canAdd() !== !!$('wPut').firstChild) $('wPut').innerHTML = canAdd() ? putHtml(false) : '';
    const refused = V.refused.map((r) => ['r:' + r.title, badRow('r' + r.title, ['i-doc', 'ファイル'], r.title, r.why, '入れ直す', xBtn('r' + r.title, 'data-unrefuse="' + esc(r.title) + '"'))]);
    const [bad, good] = [true, false].map((b) => (D ? D.sources : []).filter((s) => !!s.unread === b).map((s) => [s.id, srcRow(s)]));
    patch($('wSrc'), [...refused, ...bad, ...(V.bad ? [] : good)]);
  }
  if (v === 'say') renderSays();
  if (v === 'lack') renderLack();
  if (v === 'place') renderPlace(m);
  renderFoot();
  renderHead(v, m);
}
/* ================= 道（いまどこにいるか）と、足（1 日の進みと、次にすること） ================= */
/** 同じ形なら、値だけを替える（棒の伸び・矢印の動き・フォーカスを途切れさせない） */
function morph(a, b) {
  const x = [...a.childNodes], y = [...b.childNodes], key = (n) => (n.nodeType === 1 && n.getAttribute('data-k')) || '';
  if (x.length !== y.length || x.some((n, i) => n.nodeName !== y[i].nodeName || key(n) !== key(y[i]))) { a.replaceChildren(...y); return; }
  x.forEach((n, i) => {
    const m = y[i];
    if (n.nodeType !== 1) { if (n.data !== m.data) n.data = m.data; return; }
    for (const at of [...n.attributes]) if (!m.hasAttribute(at.name)) n.removeAttribute(at.name);
    for (const at of [...m.attributes]) if (n.getAttribute(at.name) !== at.value) n.setAttribute(at.name, at.value);
    morph(n, m);
  });
}
const put = (box, html) => { const t = document.createElement('template'); t.innerHTML = html; morph(box, t.content); };

const runsOf = () => ((state.index && state.index.runs) || []).filter((r) => D && r.intake === D.name);
const viewed = () => runsOf().find((r) => r.id === state.runId) || null;
/** この職場の Run。職場の側では一番新しい物、Run・課題の側では見ている物 */
const theRun = () => (on() ? runsOf().sort((a, b) => b.mtime - a.mtime)[0] : viewed()) || null;
const has = (id) => runsOf().some((r) => r.id === id);
/** 道を出すのは、資料から作る面と、そうして作った職場の Run・課題の面 */
const flow = () => on() || (state.mode !== 'compare' && !!viewed());
const busy = () => !!(state.job && state.job.status === 'running') || state.starting;
const jobOf = (kind, run) => { const j = state.job; return j && j.status === 'running' && j.kind === kind && run && j.run_id === run.id ? j : null; };
/** 見ている Run の職場の名前。一覧に無ければ空 */
const placeOfRun = () => { const r = kit.runEntry(state.runId); return r && r.intake && rowOf(r.intake) ? r.intake : ''; };
/** Run から直接開いた時も、その職場の中身を読んでおく。失敗したら、人が選び直すまで取り直さない */
let syncing = '', synced = Promise.resolve();
function sync() {
  if (on() || state.mode === 'compare') return;
  const name = placeOfRun(), key = 'intake|' + name;
  if (!name || (D && D.name === name) || syncing === name || kit.missed.has(key)) return;
  syncing = name; state.intake = name; V = fresh(); D = null;
  synced = load(name).catch((e) => { kit.missed.set(key, String(e.message || e)); fail(e); }).then(() => { syncing = ''; redraw(); });
}
/** 見ている Run の職場の中身が来るまで */
const ready = () => { sync(); return synced; };
let loadingRun = '';
/** 記録の中身。まだ手元に無ければ、読んで描き直す */
function recordOf(run) {
  const rv = run && kit.runCache.get(run.id), key = run && 'run|' + run.id;
  if (run && !rv && !state.wait && loadingRun !== run.id && !kit.missed.has(key)) { loadingRun = run.id; kit.loadRun(run.id).then(() => { loadingRun = ''; redraw(); }, (e) => { loadingRun = ''; kit.missed.set(key, String(e.message || e)); }); }
  return rv || null;
}

/** 1 日の終わり方。最後まで・AI の回数の上限で途中まで・人が止めた・失敗した */
const END = { done: ['i-ok', 'c-ok', '終わった'], cut: ['i-warn', 'c-hot', '止まった'], stopped: ['i-stop', '', '止めた'], failed: ['i-err', 'c-over', '失敗した'] };
const endOf = (why) => (/^(stop_time|quiescent|stop_condition|checkpoint_done)/.test(why) ? 'done' : /^limit/.test(why) ? 'cut' : why === 'aborted' ? 'stopped' : 'failed');
/** 流している、この職場の Run */
const runJob = () => { const j = state.job; return j && j.status === 'running' && j.kind === 'run' && j.intake === D.name ? j : null; };
/** 試行が動かした 1 日の番号。番号の無い前の記録では、Scenario の名前で引く */
function dayNo(run, t) {
  if (t.day) return t.day;
  const days = D.place.days, name = (t.run_meta && t.run_meta.scenario) || run.scenario, i = days.findIndex((d) => d.name === name);
  return i >= 0 ? i + 1 : days.length > 1 ? t.trial : 1;
}
/** 1 日ごとの、最後に直した時刻と、最後に動かした時刻 */
const markOfDay = (n) => ((rowOf(D.name) || { days: [] }).days[n - 1]) || {};
/** その 1 日を、最後に作った・直した時刻。これより前の記録は、今の職場の物ではない */
const since = (n) => Math.max(markOfDay(n).edited_at || 0, (D.place.paper.made || [])[n - 1] || 0);
const lineOfTrial = (rv, n) => ((rv.summary && rv.summary.trials) || []).find((t) => t.trial === n) || {};
const beganAt = (run, rv, t) => lineOfTrial(rv, t.trial).loaded || Date.parse((t.run_meta || {}).wall_start_iso) || run.mtime;
/** 1 回の試行が、どこまで動いたか */
function endAt(run, rv, t, from, to) {
  const meta = t.run_meta || {}, line = lineOfTrial(rv, t.trial), cut = (t.metrics && t.metrics.cut) || null, x = { trial: t.trial, began: beganAt(run, rv, t), state: 'live', at: from, people: [], missed: cut ? cut.missed.filter((m) => m.kind === 'mail').length : 0 };
  if (meta.stop_reason) { x.state = endOf(meta.stop_reason); x.at = x.state === 'done' ? to : Number.isFinite(meta.virtual_end_ms) ? Math.min(to, meta.virtual_end_ms) : null; }
  else if (!run.running || line.status) { x.state = run.stopped ? 'stopped' : 'failed'; x.at = null; }
  if (x.state === 'failed' && line.at) x.at = Math.min(to, parseTc(line.at));
  if (cut && x.state === 'done') { x.state = 'cut'; x.people = cut.people; } // 1 日は終わりまで動いたが、先に止まった人が居る
  x.sort = x.people.length ? parseTc(x.people[0].at) : x.at || from;
  return x;
}
/** 流している 1 日の今。記録より先に、処理の進みから */
function liveDay(j, n, from, to) {
  const at = (t) => (t.now ? Math.max(from, Math.min(to, parseTc(t.now))) : from), list = ((j.progress && j.progress.trials) || []).filter((t) => t.day === n), left = list.filter((t) => !t.done), first = (l) => l.slice().sort((a, b) => at(a) - at(b))[0];
  if (left.length || list.length < (j.n || 1)) { const t = left.find((x) => x.trial === state.trial) || first(left); return { state: 'live', at: t ? at(t) : from, trial: t ? t.trial : 0 }; }
  const ends = list.map((t) => ({ trial: t.trial, state: endOf(t.stop_reason || 'error'), at: at(t) })).sort((a, b) => a.at - b.at), x = ends.find((e) => e.state !== 'done') || ends[0];
  return { ...x, at: x.state === 'done' ? to : x.at };
}
/** 1 日ごとの、どこまで動かしたか。同じ 1 日を何回か動かした Run は、一番手前で止まった回を出す */
function daysOf(run) {
  const j = runJob(), going = j && (on() || (run && run.id === j.run_id)) ? j : null;
  return D.place.days.map((d, i) => {
    const from = parseTc(d.start), to = parseTc(d.stop.at), jobs = (d.goals || []).map((g) => g.name), n = i + 1;
    const x = { n, from, to, date: d.date, name: jobs[0] || d.name, more: jobs.length - 1, mails: d.events.filter((e) => e.action.kind === 'mail').map((e) => parseTc(e.at)), state: 'before', at: from, people: [], missed: 0, run: null, trial: 0 };
    const now = going && (going.days || [1]).includes(n) ? liveDay(going, n, from, to) : null;
    if (now && now.state === 'live') return { ...x, ...now, run: runsOf().find((r) => r.id === going.run_id) || null };
    for (const r of [run, ...runsOf().filter((r) => r !== run && (r.days ? r.days.includes(n) : r.scenario === d.name))]) {
      if (!r) continue;
      const rv = recordOf(r);
      if (!rv && (r.days ? r.days.includes(n) : r.scenario === d.name)) break; // 読んでいる間
      let ends = ((rv && rv.trials) || []).filter((t) => dayNo(r, t) === n).map((t) => endAt(r, rv, t, from, to)).filter((e) => !on() || e.began >= since(n));
      // 失敗した 1 日を動かし直した Run では、後から動かした方だけ
      const last = Math.max(...ends.map((e) => e.began));
      if (ends.some((e) => e.state === 'failed')) ends = ends.filter((e) => e.began > last - MIN || e.state !== 'failed');
      ends.sort((a, b) => a.sort - b.sort);
      if (!ends.length) continue;
      const live = ends.filter((e) => e.state === 'live'), one = (now && ends.find((e) => e.trial === now.trial)) || live.find((e) => e.trial === state.trial) || live[0] || ends.find((e) => e.state !== 'done') || ends[0];
      return { ...x, ...one, ...(now ? { state: one.people.length ? 'cut' : now.state, at: now.at } : {}), run: r, whole: ends.some((e) => e.state === 'done' || e.state === 'cut') };
    }
    return now ? { ...x, ...now } : x;
  });
}
/** 何日の 1 日か */
function dateOf(x) {
  if (!x.date) return '';
  const [y, m, d] = x.date.split('-').map(Number);
  return m + '/' + d + '（' + '日月火水木金土'[new Date(y, m - 1, d).getDay()] + '）';
}
/** いま見ている試行の 1 日 */
const dayNow = (days) => { const r = viewed(), rv = r && kit.runCache.get(r.id), t = rv && rv.trials.find((q) => q.trial === state.trial); return t ? days.find((x) => x.n === dayNo(r, t)) : null; };
/** 見ている 1 日を動かした試行。何回かあれば、その間を切り替える */
function reps() {
  const r = viewed(), rv = r && kit.runCache.get(r.id), t = D && D.place && rv && rv.trials.find((q) => q.trial === state.trial);
  return t ? rv.trials.filter((q) => dayNo(r, q) === dayNo(r, t)).map((q) => q.trial) : null;
}
/** 課題を探し終えた Run。途中で止めた・判定できなかった試行がある・後から 1 日を動かしたなら、まだ */
function found(run) {
  const last = run && run.last;
  if (!run || !run.analyzed || (last && (last.stage === 'analyze' ? ['stopped', 'error'].includes(last.status) : last.status === 'ok'))) return false;
  const rv = recordOf(run), j = rv && rv.judge;
  return !rv || !!(rv.analysis && rv.analysis.issues && !(j && ((j.llm && j.llm.error) || (j.trials || []).some((t) => t.status === 'failed' || (t.llm && t.llm.error)))));
}
const nameOf = (id) => ((D.place.world.actors.find((a) => a.id === id) || {}).name || id);
const stopWord = (x) => (x.people.length === 1 ? esc(nameOf(x.people[0].actor)) + ' <b class="tnum">' + esc(x.people[0].at) + '</b> で止まった' : x.people.length ? x.people.length + ' 人が止まった' : (x.state === 'done' || x.at == null ? '' : '<b class="tnum">' + fmtM(x.at) + '</b> で') + END[x.state][2]);
const share = (x) => (x.at == null ? 0 : Math.max(0, Math.min(1, (x.at - x.from) / (x.to - x.from))));
function stateHtml(x) {
  if (x.state === 'before') return 'まだ動かしていない';
  if (x.state === 'live') return '<b class="tnum">' + fmtM(x.at) + '</b>';
  return si(END[x.state][0], END[x.state][1]) + '<span>' + stopWord(x) + '</span>' + (x.missed ? '<span class="ms">' + si('i-mail', '') + '届いていない ' + x.missed + '</span>' : '');
}
/** 帯が入らない所では、1 つにたたむ。気にする 1 日（まだの日・止まった日）があれば、それを出す */
function foldHtml(days) {
  const w = ['live', 'before', 'failed', 'stopped', 'cut', 'done'].find((s) => days.some((x) => x.state === s)), of = days.filter((x) => x.state === w), x = { ...of[0], missed: 0 };
  return '<button type="button" class="dy fold is-' + w + '" data-day="' + x.n + '" data-k="d-' + x.n + '"><span class="st">' + (of.length === 1 || w === 'before' || w === 'done' ? stateHtml(x) : si(END[w][0], END[w][1]) + '<span>' + END[w][2] + '</span>') + (days.length > 1 && w !== 'done' ? '<span class="tnum">' + of.length + ' / ' + days.length + (small() ? '' : ' 日') + '</span>' : '') + '</span></button>';
}
function bandHtml(x, cur, many) {
  const tag = many ? 'button' : 'div';
  return '<' + tag + (many ? ' type="button" data-day="' + x.n + '" data-k="d-' + x.n + '" aria-pressed="' + cur + '"' : '') + ' class="dy is-' + x.state + '"><span class="dl2">' + (x.date ? '<span class="tnum dt">' + dateOf(x) + '</span>' : '') + '<span class="tnum">' + fmtM(x.from) + '</span><span class="tr"><i style="transform:scaleX(' + share(x).toFixed(3) + ')"></i>' + x.mails.map((m) => '<span class="mt' + (x.state !== 'before' && x.at != null && m <= x.at ? ' in' : x.missed ? ' no' : '') + '" style="left:' + (((m - x.from) / (x.to - x.from)) * 100).toFixed(1) + '%"></span>').join('') + '</span><span class="tnum">' + fmtM(x.to) + '</span></span>' +
    '<span class="dh"><span class="nm" title="' + esc(x.name) + '">' + esc(x.name) + '</span>' + (x.more > 0 ? '<span class="mo">ほか ' + x.more + '</span>' : '') + '<span class="st">' + stateHtml(x) + '</span></span></' + tag + '>';
}
/** 残り。課題の一覧が出るまで（1 日を動かすのと、課題を探すのと） */
const forText = (ms) => '約 ' + (ms < MIN ? '1 分' : minTxt(Math.round(ms / MIN)));
const leftHtml = (j) => (j.left_ms == null ? '' : '<span class="g tnum">' + si('i-wait', '') + 'あと' + forText(j.left_ms) + '</span>');

/* ---- 道 ---- */
const stepNow = () => (on() ? { empty: 'src', lack: 'place' }[viewOf()] || viewOf() : state.mode === 'analyze' ? 'list' : 'run');
function runMark(run) {
  const tight = innerWidth < 1060;
  if ($('wFoot').classList.contains('top')) return ''; // すぐ右に、同じことが出ている
  if (!run || !D.place) return '';
  const days = daysOf(run), ran = days.filter((x) => x.run === run), bad = ran.find((x) => x.state !== 'done');
  if (!ran.length || ran.some((x) => x.state === 'live')) return '';
  if (!bad) return si('i-ok', 'c-ok', '終わった');
  return si(END[bad.state][0], END[bad.state][1], END[bad.state][2]) + '<span class="tnum">' + (ran.length === 1 && bad.people.length ? bad.people.length + ' 人' : ran.length === 1 ? (bad.at == null ? (tight ? '' : END[bad.state][2]) : fmtM(bad.at) + (tight ? '' : ' まで')) : (tight ? '' : END[bad.state][2] + ' ') + ran.filter((x) => x.state === bad.state).length + ' / ' + ran.length) + '</span>';
}
function renderHead(v, m) {
  const h = $('wHead'), wait = state.wait && !!placeOfRun(), show = wait || flow(); // 待つ間も、道の行の場所は空けておく
  h.hidden = !show;
  if (!show) return;
  const chipsOn = on() && (v === 'say' || v === 'place'), marks = !chipsOn ? [] : m ? m.marks : D.claims.map(markOf), count = (k) => marks.filter((x) => x === k).length;
  const chips = chipsOn ? '<div class="chips">' + ['f', 'g', 'u', 'p'].filter((k) => k !== 'p' || count('p')).map((k) => '<button type="button" class="chip" data-k="m-' + k + '" data-mark="' + k + '" aria-pressed="' + (V.mark === k) + '">' + mk(k) + MARK[k][1] + ' ' + count(k) + '</button>').join('') + '</div>' : '';
  const run = D && theRun(), rv = run && recordOf(run), list = rv && rv.analysis && rv.analysis.issues ? rv.analysis.issues.issues.length : wait ? kit.runEntry(state.runId).issues : null, cur = stepNow(), n = D ? D.sources.length : 0;
  const steps = [
    ['src', 'i-folder', '資料', n || '', true],
    ['say', 'i-eye', '言えること', D && D.claims.length ? D.claims.length : '', !!D && !draft() && (D.claims.length > 0 || D.state !== 'ready')],
    ['place', 'i-world', '職場を直す', '', !!D && (!!D.place || isLack())],
    ['run', 'i-runs', '1 日の動き', D ? runMark(run) : '', !!run],
    ['list', 'k-find', 'つまずき', list == null ? '' : list, list != null],
  ];
  put(h, '<div class="seg path" role="tablist">' + steps.map(([t, i, l, more, ok], x) => (x ? '<svg class="si nx" aria-hidden="true"><use href="#i-chev"/></svg>' : '') + '<button type="button" role="tab" data-k="t-' + t + '" data-wtab="' + t + '" aria-selected="' + (cur === t) + '" aria-label="' + l + (typeof more === 'number' ? ' ' + more : '') + '"' + (ok ? '' : ' disabled') + '>' + si(i, '') + '<span class="tx">' + l + '</span>' + (more === '' ? '' : '<span class="mo tnum">' + more + '</span>') + '</button>').join('') + '</div>' + (wait ? '<span class="meta" role="status">読み込み中…</span>' : '') + (chips ? '<span class="sp"></span>' + chips : ''));
}
function goStep(t) {
  const run = theRun();
  if (t === 'run' || t === 'list') {
    const mode = t === 'run' ? 'studio' : 'analyze';
    if (!run) return;
    if (state.runId !== run.id) { state.main = 'run'; state.mode = mode; void kit.openRun(run.id, mode); } else { state.main = 'run'; kit.setMode(mode); }
  } else {
    kit.stopPlaying();
    Object.assign(state, { mode: 'studio', main: 'intake' });
    Object.assign(V, { tab: t, src: null, mark: 'all' }); state.open.studio = false; state.sel.studio = null;
    choose(); redraw();
  }
  focusOn('t-' + t);
}
function goDay(n) {
  const run = theRun(), x = daysOf(run)[n - 1];
  if (on() || !x.trial) { V.day = n - 1; V.first = true; goStep('place'); }
  else if (x.run === run) { if (state.mode !== 'studio') kit.setMode('studio'); kit.pickTrial(x.trial); }
  else { state.want = x.trial; void kit.openRun(x.run.id, 'studio'); }
  focusOn('d-' + n);
}

/* ---- 足 ---- */
const mainBtn = (icon, label, act, can, cls) => '<button type="button" class="' + (cls || 'btn-primary') + '" data-k="main" data-act="' + act + '" aria-disabled="' + !can + '">' + ic(icon) + label + '</button>';
const barHtml = (n, all, build) => '<span class="prog' + (build ? ' build' : '') + '"><i style="transform:scaleX(' + (all ? n / all : 0).toFixed(3) + ')"></i></span>';
/** 送る物から、押すボタンまでを 1 本の矢印でつなぐ */
const wire = (icon, live) => '<span class="send' + (live ? ' run' : '') + '" aria-hidden="true"><i></i>' + (live ? [0, 1, 2].map(() => '<span class="d">' + si(icon, '') + '</span>').join('') : '') + '<svg viewBox="0 0 8 12"><path d="M1.500 1l5 5-5 5"/></svg></span>';
function readFoot(v) {
  if (sending) return '<span class="g tnum">' + si('i-doc', '') + sending.done + ' / ' + sending.total + '</span>' + barHtml(sending.done, sending.total);
  if (running()) {
    const j = job(), build = D.stage === 'build';
    return '<span class="g tnum">' + (build ? si('i-world', '') + '職場を作る' : si('i-eye', '') + '読み取り ' + D.read.length + ' / ' + D.total) + '</span>' + barHtml(D.read.length, D.total, build) + (j || state.starting ? mainBtn('i-stop', '止める', 'stop', !!j && !j.stopping, 'btn') : '');
  }
  if (D && (D.state === 'stopped' || D.state === 'failed') && !isLack()) {
    return (D.error ? '<span class="g err" title="' + esc(D.error.message) + '">' + si('i-err', 'c-over') + '<span>' + esc(D.error.code === 'no_answer' ? toName(D.to) + ' から返事が来ない' : D.error.message) + '</span></span>' : '') + '<span class="g tnum">' + si('i-eye', '') + '読み取り ' + D.read.length + ' / ' + D.total + '</span>' + barHtml(D.read.length, D.total) + mainBtn('i-eye', '続きから読み取る', 'start', !busy());
  }
  if ((v === 'src' || (D && D.state === 'ready' && v === 'say')) && (!D || D.state !== 'done' || pending().length) && !edited()) {
    const g = D ? (pending().length ? pending() : readable()) : [], b = badCount();
    return (b && v === 'src' ? '<button type="button" class="chip" data-k="bad" data-act="bad" aria-pressed="' + V.bad + '">' + si('i-warn', 'c-over') + '読めない ' + b + '</button>' : '') + '<span class="g tnum">' + si('i-doc', '') + g.length + ' 件 · ' + sizeOf(g.reduce((x, s) => x + s.chars, 0)) + '</span>' + wire('i-doc', g.length > 0) + mainBtn('i-eye', esc(toName(D && D.to)) + ' に送って読み取る', 'start', g.length > 0 && !busy());
  }
  return null;
}
const jobList = () => (D && D.place && D.place.paper.jobs) || [];
function placeFoot() {
  if (!V.llm) { V.llm = true; state.llm = 'claude'; } // 資料から作った職場には、台本が無い
  const run = theRun(), days = daysOf(run), step = stepNow(), now = on() ? { n: V.day + 1 } : step === 'list' ? null : dayNow(days), making = adding(), many = days.length + (making ? 1 : 0);
  const next = nextHtml(run, days, step), room = innerWidth - 110 - (next ? 470 : 190), top = !next && !making && innerWidth >= 1240, fold = step === 'list' && (small() || (top && days.length > 1) || many * 190 > room);
  const list = jobList(), left = making ? 0 : list.filter((j) => !j.day).length;
  const bands = '<div class="days' + (fold ? ' one' : '') + '" style="--n:' + many + '">' + (fold ? foldHtml(days) : days.map((x) => bandHtml(x, !!now && x.n === now.n, many > 1)).join('')) +
    (making ? '<div class="dy is-making"><span class="dh"><span class="nm">' + esc((list.find((j) => j.id === making[0]) || {}).name || '') + '</span>' + (making.length > 1 ? '<span class="mo">ほか ' + (making.length - 1) + '</span>' : '') + '<span class="st">' + si('i-plus', '') + '1 日を足している</span></span>' + barHtml(1, 1, true) + '</div>' : '') + '</div>';
  // 足した 1 日は、この場所に帯で現れる
  const jobs = left && !runJob() && !jobOf('analyze', run) ? '<button type="button" class="btn jb tnum" data-k="jobs" data-act="jobs" aria-pressed="' + jobsOpen() + '">' + si('i-plus', '') + '入れていない<span class="vb">仕事</span> ' + left + '</button>' : '';
  return bands + jobs + '<div class="acts">' + next + '</div>';
}
const TODO = ['before', 'stopped', 'failed'];
/** 次の Run。まだの日だけを前の Run に足す。職場を直した後や、止めた Run には足せないので、全部の日を新しい Run にする */
function plan(days) {
  const todo = days.filter((x) => TODO.includes(x.state)), all = days.map((x) => x.n), done = days.filter((x) => !TODO.includes(x.state)), to = done.length ? done[0].run : null, rv = to && kit.runCache.get(to.id);
  const fits = to && !to.stopped && done.every((x) => x.run === to) && rv && rv.trials.every((t) => t.day && beganAt(to, rv, t) >= since(t.day));
  return todo.length && fits ? { days: todo.map((x) => x.n), add_to: to.id, all } : { days: all };
}
/** 次にすること。青いボタンは、いつも 1 つ */
function nextHtml(run, days, step) {
  const live = runJob();
  if (live) return leftHtml(live) + mainBtn('i-stop', '止める', 'stop', !live.stopping, 'btn');
  const find = jobOf('analyze', run), p = find && find.progress;
  if (find) return '<span class="g">' + si('k-find', '') + 'つまずきを探している</span>' + barHtml(p ? p.done : 1, p ? p.total : 1, !p) + leftHtml(find) + mainBtn('i-stop', '止める', 'stop', !find.stopping, 'btn');
  const todo = days.some((x) => TODO.includes(x.state));
  let also = '';
  if (step !== 'place' || !todo) {
    // まだ動かしていない 1 日があるうちは、Run の場所を替えない
    if (run && !found(run) && !run.stopped && days.some((x) => x.run === run && x.whole)) { if (!days.some((x) => x.state === 'before')) return mainBtn('k-find', 'つまずきを探す', 'find', !busy()); also = '<button type="button" class="btn" data-k="find" data-act="find" aria-disabled="' + busy() + '">' + ic('k-find') + 'つまずきを探す</button>'; }
    if (!todo && found(run) && step !== 'place') return step === 'list' ? '' : mainBtn('k-find', 'つまずきを見る', 'list', true);
  }
  const rv = run && kit.runCache.get(run.id), after = rv && rv.analysis && rv.analysis.wall_ms, ms = busy() || !after ? null : kit.usualWall(plan(days).days);
  return also + (ms ? '<span class="g tnum">' + si('i-wait', '', '目安の時間') + forText(ms + after) + '</span>' : '') +
    '<span class="set"><button type="button" class="pill mono" data-k="llm" data-act="llm" title="Actor の LLM">' + state.llm + '</button><button type="button" class="pill tnum" data-k="n" data-act="n" title="試行回数（1 / 2 / 3 / 5）">N=' + state.n + '</button></span>' + mainBtn('i-play', 'Run', 'run', !busy());
}
function renderFoot() {
  const f = $('wFoot'), v = on() ? viewOf() : null, held = f.contains(document.activeElement);
  let h = '';
  if (!state.wait && flow() && v !== 'empty' && v !== 'lack') { h = on() ? readFoot(v) : null; if (h === null) h = D && D.place ? placeFoot() : ''; }
  if (sending) h = readFoot(v);
  f.hidden = !h;
  // 課題の一覧では、一覧の高さを使わない所へ。広ければ道の行の右、次にすることがある時と狭い時は一番下の行
  const list = !!h && !on() && stepNow() === 'list', act = /data-k="main"|is-making/.test(h);
  let top = list && !act;
  f.classList.toggle('top', top);
  f.classList.toggle('bar', false);
  const main = () => f.querySelector('[data-k="main"]'), was = main() && main().dataset.act;
  put(f, h);
  if (top) {
    const path = $('wHead').querySelector('.path'), need = f.getBoundingClientRect().width, right = parseFloat(getComputedStyle(f).right) || 0;
    top = !path || need <= innerWidth - path.getBoundingClientRect().right - right - 8;
    f.classList.toggle('top', top);
  }
  f.classList.toggle('bar', list && !top && !(small() && /data-k="main"/.test(h)));
  // 帯が入り切らない幅でも、見ている 1 日と、足している 1 日は見えるようにする
  const band = f.querySelector('.is-making') || f.querySelector('.dy[aria-pressed="true"]'), at = band ? (band.dataset.day || '+') + '/' + f.querySelectorAll('.dy').length : '';
  if (band && f._band !== at) { const box = band.parentElement; box.scrollTop = band.offsetTop - box.offsetTop; }
  f._band = at;
  // 入れ替わった直後の押しは、前のボタンへの続き（二度押し）なので効かせない
  if (!main()) f._at = 0; else if (was && was !== main().dataset.act && ![was, main().dataset.act].includes('addday')) f._at = performance.now();
  if (held && !f.contains(document.activeElement)) { if (main()) main().focus({ preventScroll: true }); else focusOn('t-' + stepNow()); }
  const live = running() ? '読み取り ' + D.read.length + ' / ' + D.total : D && D.place && flow() ? [...f.querySelectorAll('.dy .st')].map((n) => n.textContent).join('、') : '';
  if ($('live').textContent !== live) $('live').textContent = live;
}
const again = () => performance.now() - ($('wFoot')._at || -Infinity) < 600;
const FLOW_ACTS = {
  run: () => {
    const p = plan(daysOf(theRun()));
    choose();
    state.shown = null;
    kit.doRun(p);
    redraw();
  },
  find: () => { void kit.startJob('/analyze', { run: theRun().id, specs: 'none' }); },
  list: () => goStep('list'),
  llm: () => { state.llm = state.llm === 'scripted' ? 'claude' : 'scripted'; redraw(); },
  n: () => { const s = [1, 2, 3, 5]; state.n = s[(s.indexOf(state.n) + 1) % s.length]; redraw(); },
  jobs: () => (jobsOpen() ? closeJobs() : openJobs()),
  addday: async () => { const jobs = V.pick; closeJobs(); focusOn('main'); await kit.startJob(at(state.intake, '/add'), { jobs }); },
};

/* ---- 仕事の全部。1 日に入れた物と、まだの物 ---- */
const MAX_JOBS = 6;
const jobsOpen = () => { const s = state.sel[state.mode]; return !!(s && s.kind === 'jobs' && state.open[state.mode] && D && D.place); };
function openJobs() {
  Object.assign(V, { pick: [], find: '' });
  state.sel[state.mode] = { kind: 'jobs' }; state.open[state.mode] = true;
  $('drawer').classList.add('in');
  redraw();
}
function closeJobs() { V.pick = []; state.open[state.mode] = false; state.sel[state.mode] = null; redraw(); focusOn('jobs'); }
function pickJob(id) { V.pick = V.pick.includes(id) ? V.pick.filter((x) => x !== id) : V.pick.length < MAX_JOBS ? [...V.pick, id] : V.pick; redraw(); }
function drawJobs() {
  const list = jobList(), left = list.filter((j) => !j.day), body = $('drBody'), days = daysOf(theRun()), can = !busy() && !adding(), q = (V.find || '').trim();
  const who = (j) => '<span class="wh">' + (j.who && j.who.length ? si('i-person', '') + esc(j.who.slice(0, 2).join('・')) : '') + '</span>';
  const shown = left.filter((j) => !q || (j.name + (j.who || []).join('')).includes(q));
  const row = (j) => { const on1 = V.pick.includes(j.id), full = !on1 && V.pick.length >= MAX_JOBS; return j.cannot ? '<div class="j-row no" title="' + esc(j.cannot) + '">' + si('i-minus', '', '再現できない') + '<span class="nm">' + esc(j.name) + '</span><span class="wh">' + esc(j.cannot) + '</span></div>' : '<button type="button" class="j-row" data-k="j-' + esc(j.id) + '" data-job="' + esc(j.id) + '" aria-pressed="' + on1 + '" aria-disabled="' + (full || !can || (adding() || []).includes(j.id)) + '">' + si(on1 ? 'i-check' : 'i-plus', on1 ? 'c-ok' : '') + '<span class="nm">' + esc(j.name) + '</span>' + who(j) + '</button>'; };
  $('drawer').classList.remove('is');
  $('drTabs').dataset.sig = ''; $('drTabs').innerHTML = ''; $('btnJump').hidden = true;
  $('drTitle').innerHTML = si('i-scenario', '') + '<span class="tt">仕事</span>'; $('drTitle').title = '';
  delete body.dataset.show;
  if (!body._own || body._own.key !== 'jobs') { body.replaceChildren(); body.scrollTop = 0; }
  put(body, (!left.length ? '' : '<div class="pane jobs"><div class="lab pk"><span class="tnum">入れていない ' + left.length + '</span><span class="sp"></span>' + (V.pick.length ? '<span class="tnum">' + si('i-check', 'c-ok') + '選んだ ' + V.pick.length + (V.pick.length === MAX_JOBS ? ' / ' + MAX_JOBS : '') + '</span>' : '') + '<button type="button" class="btn" data-k="add" data-act="addday" aria-disabled="' + !(V.pick.length && can) + '">' + ic('i-plus') + esc(toName(D.to)) + ' に送って 1 日を足す</button></div>' + (left.length > 12 ? '<label class="fd">' + si('k-find', '') + '<input data-k="find" data-find type="search" aria-label="仕事を探す"></label>' : '') + '<div class="jl">' + shown.map(row).join('') + '</div></div>') +
    '<div class="pane jobs"><div class="lab">1 日に入れた ' + (list.length - left.length) + '</div>' + days.map((x) => '<div class="jd is-' + x.state + '"><span class="st"><span class="tnum">' + (x.date ? dateOf(x) + ' ' : '') + fmtM(x.from) + '–' + fmtM(x.to) + '</span>' + stateHtml(x) + '</span>' + list.filter((j) => j.day === x.n).map((j) => '<div class="j-row in"><span class="nm">' + esc(j.name) + '</span>' + who(j) + '</div>').join('') + '</div>').join('') + '</div>');
  body._own = { html: null, key: 'jobs' };
}
/** まだ起きていない出来事。動いている間は これから、止まった 1 日では届かなかった物（cut から） */
function unsent(tm) {
  if (!tm.meta.stop_reason) return tm.scenario.events.filter((e) => parseTc(e.at) > tm.last).map((e) => ({ t: parseTc(e.at), label: eventName(e), w: 'これから', i: e.action.kind === 'mail' ? 'i-mail' : 'i-wait', c: '' }));
  const rv = kit.runCache.get(state.runId), t = rv && rv.trials.find((x) => x.trial === state.trial), cut = t && t.metrics && t.metrics.cut;
  return cut ? cut.missed.map((m) => ({ t: parseTc(m.at), label: m.subject || '', w: m.kind === 'mail' ? '届いていない' : '起きていない', i: m.kind === 'mail' ? 'i-mail' : 'i-wait', c: 'c-hot' })) : [];
}
/** 今より先に置く物。止まった理由と、まだの連絡 */
function afterEnd(tm, pxOf, W, top) {
  const why = tm.stopped && endOf(tm.meta.stop_reason || ''), n = tm.meta.llm_calls, rows = [];
  const items = [...(why ? [{ x: pxOf(tm.last) + 14, i: END[why][0], c: END[why][1], h: why === 'cut' && /llm_calls/.test(tm.meta.stop_reason) ? '上限 AI ' + n + ' 回' : END[why][2], w: 120 }] : []), ...unsent(tm).sort((a, b) => a.t - b.t).map((e) => ({ x: pxOf(e.t), i: e.i, c: e.c, h: '<b class="tnum">' + fmtM(e.t) + '</b> ' + e.w + '<span class="nm">' + esc(e.label) + '</span>', w: 92 + Math.min(textW(e.label), 170), tip: e.label, m: true }))];
  const shade = why ? '<div class="gone" style="left:' + pxOf(tm.last).toFixed(1) + 'px" aria-hidden="true"></div>' : '';
  const labels = items.map((q) => {
    const l = q.m && W - q.x < q.w, a = l ? q.x - q.w : q.x, b = a + q.w;
    let k = rows.findIndex((r) => r.every(([s, e]) => b <= s || a >= e));
    if (k < 0) k = rows.push([]) - 1;
    rows[k].push([a, b]);
    return { ...q, l, k };
  });
  // Environment の 48px に 2 段まで入る。止まった後は行を広げない。
  const pitch = 22, extra = why ? 0 : Math.max(0, rows.length - 2) * pitch;
  const html = shade + labels.map((q) => {
    const y = top + q.k * pitch - (!why && rows.length > 1 ? pitch / 2 : 0);
    return '<div class="unsent' + (q.l ? ' l' : '') + '" style="left:' + q.x.toFixed(1) + 'px;top:' + y + 'px"' + (q.tip ? ' title="' + esc(q.tip) + '"' : '') + '>' + si(q.i, q.c) + '<span>' + q.h + '</span></div>';
  }).join('');
  return { html, extra };
}
function chrome() { const v = on() ? viewOf() : null; renderFoot(); renderHead(v, v === 'place' ? placeModel() : null); }

/* ================= 言えること ================= */
const srcById = (id) => D.sources.find((s) => s.id === id);
const isSel = (id) => String(state.open.studio && !!state.sel.studio && state.sel.studio.id === id);
function sayRow(c) {
  const f = c.from[0], s = f && srcById(f.source), t = s && typeOf(s), k = KIND[c.kind];
  return '<button type="button" class="y-row" data-k="y-' + c.id + '" data-say="claim:' + c.id + '" aria-current="' + isSel('claim:' + c.id) + '">' + mk(markOf(c)) + si(k[0], '', k[1]) + '<span class="tx">' + esc(c.text) + '</span><span class="fr">' + (s ? si(t[0], '', t[1]) + '<span>' + esc(s.title) + '</span><span class="at">' + esc(f.at) + '</span>' : '') + '</span></button>';
}
function renderSays() {
  patch($('wBelt'), readable().map((s) => {
    const read = D.read.includes(s.id), t = typeOf(s);
    return [s.id, '<button type="button" class="tile' + (read ? ' done' : D.reading.includes(s.id) ? ' now' : '') + '" data-k="i-' + s.id + '" data-tile="' + s.id + '" aria-pressed="' + (V.src === s.id) + '" title="' + esc(s.title) + '" aria-label="' + esc(s.title) + '">' + ic(t[0]) + (read ? '<span class="bdg">' + si('i-check', 'c-ok', '読んだ') + '</span>' : '') + '</button>'];
  }));
  const list = D.claims.filter((c) => (!V.src || c.from.some((f) => f.source === V.src) || c.id.split('.')[0] === V.src) && (V.mark === 'all' || markOf(c) === V.mark));
  // 読んでいる間は、いま読み終えた資料の分を上に出す
  V.seen.push(...D.read.filter((id) => !V.seen.includes(id)));
  const order = (c) => V.seen.indexOf(c.id.split('.')[0]);
  patch($('wSays'), (running() ? list.map((c, i) => [c, i]).sort(([a, i], [b, j]) => order(b) - order(a) || i - j).map(([c]) => c) : list).map((c) => [c.id, sayRow(c)]));
}
function renderLack() {
  const n = (...ks) => D.claims.filter((c) => c.status !== 'unknown' && ks.includes(c.kind)).length;
  const h = '<div class="three">' + [['i-person', '人', n('person', 'role')], ['i-scenario', '仕事', n('task')], ['i-wait', '時刻', n('time')]].map(([i, l, k], x) => '<div class="c' + (k ? '' : ' no') + '" style="--i:' + x + '">' + ic(i) + '<b>' + k + si(k ? 'i-ok' : 'i-err', k ? 'c-ok' : 'c-over') + '</b>' + l + '</div>').join('') + '</div><h1>仕事が 1 つも読み取れない</h1>';
  if ($('wLack')._h !== h) { $('wLack').innerHTML = h; $('wLack')._h = h; }
}

/* ================= 職場の 1 日 ================= */
/** 資料に書いてあった名前。架空の名前の横に並べる。役割だけから作った人には無い */
const wasOf = (a) => D.place.names[a.id];
const wasHtml = (a) => (wasOf(a) ? '<span class="was">' + si('i-jump', '', '元の名前') + esc(wasOf(a)) + '</span>' : '');
const nameTip = (a) => a.name + (wasOf(a) ? ' ← ' + wasOf(a) : '');
const prefix = () => (V.day ? 'day' + (V.day + 1) + '.' : '');
/** 2 つ目からの 1 日の項目は、頭に day2. が付く */
const ofDay = (p) => (V.day ? p.startsWith(prefix()) : !/^day\d+\./.test(p));
const eventName = (e) => { const a = e.action; return a.kind === 'mail' ? a.subject : a.kind === 'absence' ? '留守' : a.kind === 'return' ? '戻る' : a.kind; };
/** 図に置く物。印の数は、ここに並んだ物から数える */
function placeModel() {
  const { world, days, basis, paper, fixes } = D.place, d = days[V.day] || days[0], pre = prefix();
  const markAt = (...paths) => weakest(paths.map((p) => basis[p]).filter(Boolean).map(markOf));
  const byMail = (a) => world.actors.find((x) => a === world.infrastructure.workstations[x.workstation].mail);
  const events = d.events.map((e, i) => {
    const a = e.action, p = pre + 'events[' + i + ']', mail = a.kind === 'mail';
    return { id: 'item:' + p, paths: [p, p + '.at'], t: parseTc(e.at), mark: markAt(p, p + '.at'), from: mail ? byMail(a.from) : null, to: mail ? a.to.map(byMail).filter(Boolean) : world.actors.filter((x) => x.id === a.actor), who: mail ? a.from_name || a.from : '', body: mail ? a.body : '', icon: mail ? 'i-mail' : a.kind === 'absence' ? 'k-walk' : a.kind === 'return' ? 'i-home' : 'i-event', label: eventName(e) };
  });
  const goals = (d.goals || []).map((g, i) => { const p = pre + 'goals[' + i + ']', w = (g.when && g.when.message_exists) || {}; return { id: 'item:' + p, paths: [p], mark: markAt(p), label: g.name, who: byMail(w.from) }; });
  const lanes = world.actors.map((a, i) => ({
    a, id: 'item:actors[' + i + ']', mark: markAt('actors[' + i + ']'),
    jobs: [{ id: 'item:actors[' + i + '].goal', paths: ['actors[' + i + '].goal'], mark: markAt('actors[' + i + '].goal'), label: a.goal }, ...goals.filter((g) => g.who === a)],
    clips: events.filter((e) => e.to.includes(a)),
  }));
  const files = Object.entries(world.infrastructure.services).flatMap(([id, s]) => (s.files || []).map((f, i) => { const p = 'services.' + id + '.files[' + i + ']'; return { id: 'item:' + p, mark: markAt(p), icon: /\.csv$/i.test(f.path) ? 'i-table' : 'i-doc', label: f.path }; }));
  const clash = new Set((paper.troubles || []).filter((t) => t.conflict).flatMap((t) => t.claims || []));
  const rules = D.claims.filter((c) => c.kind === 'rule' && c.status !== 'unknown').map((c) => ({ id: 'claim:' + c.id, mark: markOf(c), icon: 'i-flag', label: c.text, clash: clash.has(c.id) }));
  const cannot = (paper.cannot || []).map((c, i) => ({ id: 'cannot:' + i, icon: 'i-minus', label: c.what }));
  const free = [['i-scenario', '仕事', goals.filter((g) => !g.who).map((g) => ({ ...g, icon: 'i-scenario' }))], ['i-folder', '共有フォルダー', files], ['i-flag', '決まり', rules], ['i-minus', '再現できない', cannot]].filter((r) => r[2].length);
  const unknown = D.claims.filter((c) => c.status === 'unknown');
  const shown = [...lanes, ...lanes.flatMap((l) => l.jobs), ...events, ...free.flatMap((r) => r[2])].map((x) => x.mark).filter(Boolean);
  return { d, events, lanes, free, unknown, marks: [...shown, ...unknown.map(() => 'u')], fixes: fixes.filter((f) => ofDay(f.path)).slice(0, 3), from: parseTc(d.start), to: parseTc(d.stop.at) };
}
const textW = (s) => [...s].reduce((n, c) => n + (c.charCodeAt(0) < 256 ? 7.5 : 13), 0);
const off = (m) => (V.mark !== 'all' && m && m !== V.mark ? ' off' : '');
const hitsRedo = (x) => (x.paths || []).some((p) => V.redo.includes(p));
/** 15 分刻みの選択。今の値から前後 3 時間 */
function clockSelect(f, k) {
  const now = parseTc(f.value), list = new Set([now]), m = placeModel();
  for (let t = Math.ceil((now - 3 * HOUR) / (15 * MIN)) * 15 * MIN; t <= now + 3 * HOUR; t += 15 * MIN) if (t >= 0 && t < 24 * HOUR && fits(f.path, t, m)) list.add(t);
  return '<span class="sel-wrap clk">' + ic('k-effort') + '<select data-k="' + k + '" data-fix="' + esc(f.path) + '" aria-label="' + esc(f.label) + '"' + (running() ? ' disabled' : '') + '>' + [...list].sort((a, b) => a - b).map((t) => '<option value="' + fmtM(t) + '"' + (t === now ? ' selected' : '') + '>' + fmtM(t) + '</option>').join('') + '</select>' + ic('i-chev') + '</span>';
}
/** 1 日の外に出る時刻は、選べる中に入れない */
function fits(p, t, m) {
  const ev = m.events.map((e) => e.t), k = p.slice(prefix().length);
  if (k === 'start') return t < m.to && ev.every((x) => x >= t);
  if (k === 'stop') return t > m.from && ev.every((x) => x < t);
  return t >= m.from && t < m.to;
}
function clipHtml(x, i, style, extra) {
  return '<button type="button"' + (running() ? ' disabled' : '') + ' class="clip ' + (x.mark || 'n') + off(x.mark) + (hitsRedo(x) ? ' redo' : '') + '" data-k="c-' + esc(x.key || x.id) + '" data-say="' + esc(x.id) + '" data-paths="' + esc((x.paths || []).join(' ')) + '" aria-current="' + isSel(x.id) + '" style="--i:' + i + ';' + style + '" title="' + esc((x.when ? x.when + ' ' : '') + x.label) + '">' + (x.mark ? mk(x.mark) : '') + (x.icon ? si(x.icon, 'k') : '') + '<span class="lbl">' + (x.when ? '<span class="tnum">' + x.when + '</span> ' : '') + esc(x.label) + '</span>' + (extra || '') + '</button>';
}
const CLIP = 40, TAIL = 150; // 1 段の高さと、終わりの時刻の後ろに残す幅（最後の連絡の名前が入る）
function renderPlace(m) {
  const body = $('wBody'), heads = headsW(), narrow = small(), jobsW = narrow ? 0 : 266, axis = Math.max(body.clientWidth - heads - jobsW - TAIL - 18, ((m.to - m.from) / HOUR) * 120);
  const x = (t) => ((t - m.from) / (m.to - m.from)) * axis;
  const fixes = m.fixes.map((f) => {
    const ok = f.by === 'person', mark = markOf(D.place.basis[f.path]);
    return '<div class="fix" data-hit="' + esc(f.touches.join(' ')) + '">' + mk(mark) + '<button type="button" class="nm" data-k="fn-' + esc(f.path) + '" data-say="item:' + esc(f.path) + '" title="' + esc(f.label) + '"' + (running() ? ' disabled' : '') + '>' + esc(f.label) + '</button>' + clockSelect(f, 'fs-' + f.path) +
      '<button type="button" class="ib" data-k="ok-' + esc(f.path) + '" data-ok="' + esc(f.path) + '" title="合っている" aria-pressed="' + ok + '"' + (ok ? ' aria-disabled="true"' : '') + (running() ? ' disabled' : '') + '>' + ic('i-check') + '</button></div>';
  }).join('');
  let n = 0, y = 28 + 6;
  const mid = new Map();
  const rows = m.lanes.map((l) => {
    // 重なる物は、下の段に置く
    const ends = [], clips = l.clips.map((e) => {
      const left = x(e.t), w = Math.min(textW(e.label), 150) + 92;
      let k = ends.findIndex((v) => v <= left);
      if (k < 0) k = ends.length;
      ends[k] = left + w + 4;
      return { ...e, key: e.id + l.a.id, when: fmtM(e.t), left, k };
    });
    // 狭い画面では、時刻の無い仕事を軸の横ではなく上に置く
    const jobsH = 8 + CLIP * l.jobs.length, laneH = 8 + CLIP * Math.max(ends.length, 1), h = narrow ? jobsH + laneH : Math.max(jobsH, laneH), top = narrow ? jobsH : 0;
    mid.set(l.a.id, { y: y + top, h: h - top, clips }); y += h + 6;
    return '<div class="p-row" style="height:' + h + 'px"><div class="p-h"><button type="button"' + (running() ? ' disabled' : '') + ' class="th" data-k="h-' + l.a.id + '" data-say="' + esc(l.id) + '" aria-current="' + isSel(l.id) + '" title="' + esc(nameTip(l.a) + roleSuffix(l.a.role)) + '"><svg class="i ti" aria-hidden="true"><use href="#i-person"/></svg><div><div class="nm">' + esc(l.a.name) + wasHtml(l.a) + '</div><div class="sub">' + (l.mark !== 'f' ? mk(l.mark) : '') + esc(l.a.role) + '</div></div></button></div>' +
      '<div class="p-body"><div class="p-jobs">' + l.jobs.map((j) => clipHtml(j, n++, '')).join('') + '</div>' +
      '<div class="lane" style="width:' + (axis + TAIL) + 'px"><div class="ax" style="width:' + axis + 'px">' + gridHtml(m.from, m.to, axis) + '</div>' + clips.map((c) => clipHtml(c, n++, 'left:' + c.left.toFixed(1) + 'px;top:' + (7 + c.k * CLIP) + 'px')).join('') + '</div></div></div>';
  }).join('');
  const free = m.free.map(([icon, name, items]) => '<div class="p-row"><div class="p-h"><div class="th"><svg class="i ti" aria-hidden="true"><use href="#' + icon + '"/></svg><div><div class="nm">' + name + '</div></div></div></div><div class="p-free">' + items.map((c) => clipHtml(c, n++, '', c.clash ? si('k-doubt', 'k-doubt', '食い違い') : '')).join('') + '</div></div>').join('');
  // 送った人の行から、受け取った物へ。どちらも同じ時刻なので、まっすぐ下ろす
  const flow = m.events.filter((e) => e.from).flatMap((e) => e.to.filter((a) => a !== e.from).map((a) => {
    const s = mid.get(e.from.id), r = mid.get(a.id), c = r.clips.find((q) => q.id === e.id), down = r.y > s.y, y0 = down ? s.y + s.h - 14 : s.y + 14, y1 = r.y + 7 + c.k * CLIP + (down ? 0 : 34), px = c.left + 1;
    return '<path d="M' + (px - 5) + ' ' + y0 + 'h10M' + px + ' ' + y0 + 'V' + y1 + '"/>';
  })).join('');
  const html = '<div class="p-row p-top"><div class="p-h"></div><div style="margin-left:' + jobsW + 'px;width:' + axis + 'px">' + rulerHtml(m.from, m.to, axis) + '</div></div>' + rows + free + '<svg class="flow" style="left:' + (heads + jobsW + 6) + 'px" width="' + axis + '" height="10" aria-hidden="true">' + flow + '</svg>';
  for (const [id, h] of [['wFix', fixes], ['wPlace', html], ['wUnk', m.unknown.length ? '<div class="unk"><div class="lab">' + mk('u') + '不明</div><div class="says">' + m.unknown.map(sayRow).join('') + '</div></div>' : '']]) if ($(id)._h !== h) { $(id).innerHTML = h; $(id)._h = h; }
  $('wPlace').classList.toggle('first', V.first);
  V.first = false; V.redo = [];
}
const hit = (paths) => document.querySelectorAll('#wPlace .clip[data-paths]').forEach((c) => c.classList.toggle('hit', paths.length > 0 && c.dataset.paths.split(' ').some((p) => paths.includes(p))));

/* ================= 引き出し ================= */
/** 引用の前後 1 行ずつと並べる */
function quote(name, f) {
  const key = name + '|' + f.source, t = typeOf(f), text = texts.get(key);
  if (text === undefined && name) { texts.set(key, null); api(at(name, '/text/' + f.source)).then((r) => { texts.set(key, r.text); redraw(); }, () => {}); }
  const i = text ? text.indexOf(f.quote) : -1, near = (part, last) => { const l = part.split('\n').map((x) => x.trim()).filter(Boolean); return l.length ? '<div class="ln">' + esc(last ? l[l.length - 1] : l[0]) + '</div>' : ''; };
  // 引用が行の途中から始まる・途中で終わるときは、その行の残りも一緒に見せる
  const a = i < 0 ? 0 : text.lastIndexOf('\n', i - 1) + 1, e = i < 0 ? 0 : (text.indexOf('\n', i + f.quote.length) + text.length + 1) % (text.length + 1), end = i + f.quote.length;
  return '<div class="qt"><div class="hd">' + si(t[0], '', t[1]) + '<b>' + esc(f.title) + '</b><span>' + esc(f.at) + '</span>' + (f.about === 'other' ? si('i-world', '', 'よそ') : '') + '</div>' + (i < 0 ? '<div class="ln on"><mark>' + esc(f.quote) + '</mark></div>' : near(text.slice(0, a), true) + '<div class="ln on">' + esc(text.slice(a, i)) + '<mark>' + esc(f.quote) + '</mark>' + esc(text.slice(end, Math.max(e, end))) + '</div>' + near(text.slice(Math.max(e, end)), false)) + '</div>';
}
const pane = (mark, inner) => '<div class="pane"><div class="lab">' + mk(mark) + MARK[mark][1] + '</div>' + inner + '</div>';
const quotesPane = (list) => (list.length ? '<div class="pane src"><div class="lab">元の文</div>' + list.map((f) => quote(state.intake, { ...srcById(f.source), ...f })).join('') + '</div>' : '');
const whyLine = (t) => (t ? '<div class="whyl">' + si('k-think', '') + '<span>' + esc(t) + '</span></div>' : '');
const textForm = (attr, label, value) => '<form class="txt" ' + attr + '><input data-k="dv" type="text" aria-label="' + esc(label) + '" value="' + esc(value) + '"' + (running() ? ' disabled' : '') + '><button type="submit" class="btn" data-k="dsv"' + (running() ? ' disabled' : '') + '>' + ic('i-check') + '決める</button></form>';
const undoBtn = (attr) => '<button type="button" class="btn" data-k="dun" ' + attr + '>' + ic('i-runs') + '元に戻す</button>';
const lineOf = (e) => fmtM(e.t) + ' ' + e.label;
/** 開いている物の、印・題・中身 */
function detail(id) {
  const [type, key] = [id.slice(0, id.indexOf(':')), id.slice(id.indexOf(':') + 1)];
  if (type === 'claim') {
    const c = D.claims.find((x) => x.id === key);
    if (!c) return null;
    const m = markOf(c), lock = running() || edited();
    const edit = m === 'f' ? '' : pane(m, '<div class="edit">' + whyLine(c.by === 'person' ? '' : c.why) + (lock ? '' : textForm('data-claim="' + c.id + '"', c.text, c.status === 'unknown' ? '' : c.text) + (c.was && c.was !== c.text ? undoBtn('data-unclaim="' + c.id + '"') : '')) + '</div>');
    return { mark: m, title: c.text, html: quotesPane(c.from) + edit };
  }
  if (!D.place) return null;
  if (type === 'cannot') { const c = D.place.paper.cannot[Number(key)]; return c && { title: c.what, html: '<div class="pane">' + whyLine(c.why) + '</div>' }; }
  const { basis } = D.place, b = basis[key];
  if (!b) return null;
  const model = placeModel(), ev = model.events.find((e) => e.paths.includes(key)), goal = /^actors\[(\d+)\]\.goal$/.exec(key), who = /^actors\[(\d+)\]$/.exec(key), all = [...model.lanes.flatMap((l) => l.jobs), ...model.free.flatMap((r) => r[2])].find((q) => q.id === 'item:' + key);
  const paths = ev ? ev.paths : [key], fixOf = (p) => D.place.fixes.find((f) => f.path === p);
  const from = [...new Set(paths.flatMap((p) => basis[p].from))], quotes = [];
  for (const c of D.claims) if (from.includes(c.id)) quotes.push(...c.from);
  // 同じ文を 2 度見せない。長い引用に入っている短い引用も省く
  const said = quotes.filter((q, i) => !quotes.some((o, k) => k !== i && o.source === q.source && o.quote.includes(q.quote) && (o.quote !== q.quote || k < i)));
  const actor = goal && D.place.world.actors[Number(goal[1])], one = who && D.place.world.actors[Number(who[1])];
  const edits = paths.filter((p) => basis[p].status !== 'fact' || basis[p].by === 'person').map((p) => {
    const m = markOf(basis[p]), f = fixOf(p), was = V.before[p], ok = m === 'g' ? '<button type="button" class="btn" data-k="dok-' + esc(p) + '" data-ok="' + esc(p) + '"' + (running() ? ' disabled' : '') + '>' + ic('i-check') + '合っている</button>' : '';
    return '<div class="edit"><div class="lab">' + mk(m) + MARK[m][1] + (f ? '（時刻）' : '') + '</div>' + (m === 'g' ? whyLine(basis[p].why) : '') + (f ? '<span class="rowf">' + clockSelect(f, 'ds-' + p) + ok + '</span>' : actor ? textForm('data-value="' + esc(p) + '"', actor.name + 'の仕事', actor.goal) + ok : ok) + (was !== undefined ? undoBtn('data-unvalue="' + esc(p) + '"' + (running() ? ' disabled' : '')) : '') + '</div>';
  }).join('');
  const text = ev ? lineOf(ev) : one ? nameTip(one) + roleSuffix(one.role) : all ? all.label : fixOf(key) ? fixOf(key).label + ' ' + fixOf(key).value : b.text;
  const file = /^services\.(.+)\.files\[(\d+)\]$/.exec(key), content = ev ? ev.body : file ? D.place.world.infrastructure.services[file[1]].files[Number(file[2])].content : '';
  const inside = content ? '<div class="pane"><div class="lab">' + (ev && ev.who ? esc(ev.who) : '中身') + '</div><div class="doc">' + esc(content) + '</div></div>' : '';
  return { mark: weakest(paths.map((p) => markOf(basis[p]))), title: text, head: one && esc(one.name) + wasHtml(one) + esc(roleSuffix(one.role)), html: quotesPane(said) + inside + (edits ? '<div class="pane">' + edits + '</div>' : ''), yaml: true };
}
let yaml = null; // { key, text }
function yamlPane() {
  const key = state.intake + '|' + V.day;
  if (!yaml || yaml.key !== key) { yaml = { key, text: null }; api(at(state.intake, '/yaml?day=' + (V.day + 1))).then((r) => { yaml = { key, text: r }; redraw(); }, () => {}); }
  return yaml.text ? '<div class="pane"><div class="pre">' + hlYaml(yaml.text.scenario) + '</div></div><div class="pane"><div class="pre">' + hlYaml(yaml.text.world) + '</div></div>' : '<div class="pane"><div class="tl-note">読み込み中…</div></div>';
}
/** 引き出しが自分の物を描いたら true */
function renderDrawer() {
  if (jobsOpen()) { drawJobs(); return true; }
  const sel = state.sel.studio, body = $('drBody');
  if (!on() || !D || !state.open.studio || !sel || sel.kind !== 'intake') { body._own = null; return false; }
  const d = sel.id === 'yaml' ? { title: title(), html: '' } : detail(sel.id);
  if (!d) { state.open.studio = false; $('app').classList.remove('drawer-open'); $('btnInspector').setAttribute('aria-pressed', 'false'); body._own = null; return true; }
  const tabs = [...(sel.id === 'yaml' ? [] : [['src', '元の文']]), ...(D.place ? [['yaml', 'YAML']] : [])], cur = tabs.some((t) => t[0] === V.drTab) ? V.drTab : tabs[0][0];
  $('drawer').classList.add('is');
  $('drTabs').dataset.sig = '';
  $('drTabs').innerHTML = tabs.map(([t, n]) => '<button type="button" role="tab" data-k="dt-' + t + '" data-tab="' + t + '" aria-selected="' + (t === cur) + '">' + n + '</button>').join('');
  $('btnJump').hidden = true;
  $('drTitle').innerHTML = (d.mark ? mk(d.mark) : '') + '<span class="tt">' + (d.head || esc(d.title)) + '</span>';
  $('drTitle').title = d.title;
  delete body.dataset.show;
  const html = cur === 'yaml' ? yamlPane() : d.html, key = sel.id + '|' + cur;
  // 書きかけの文を消さない
  if (!body._own || body._own.html !== html || body._own.key !== key) { const same = body._own && body._own.key === key; body.innerHTML = html; if (!same) body.scrollTop = 0; body._own = { html, key }; }
  return true;
}
function pick(id) {
  const same = state.open.studio && state.sel.studio && state.sel.studio.id === id;
  if (same) { state.open.studio = false; redraw(); return; }
  V.back = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.k : null;
  if (!state.open.studio) $('drawer').classList.add('in');
  state.sel.studio = { kind: 'intake', id }; state.open.studio = true; V.drTab = 'src';
  redraw();
  const n = $('wBody').querySelector('[aria-current="true"][data-say]');
  if (n) n.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
function toggle() {
  if (jobsOpen()) { closeJobs(); return; }
  if (state.open.studio) { close(); return; }
  if (!D || !(D.claims.length || D.place)) return;
  pick(viewOf() === 'place' ? 'yaml' : state.sel.studio && state.sel.studio.kind === 'intake' && state.sel.studio.id !== 'yaml' ? state.sel.studio.id : D.claims.length ? 'claim:' + D.claims[0].id : 'yaml');
}
/** 閉じて、開いた所へフォーカスを戻す */
function close() {
  if (jobsOpen()) { closeJobs(); return; }
  state.open.studio = false; redraw();
  if (V.back) focusOn(V.back);
}

/* ================= 送る・読む・直す ================= */
async function load(name) {
  const d = await api(at(name));
  if (state.intake === name) { D = d; if (adding()) D.state = 'done'; } // 足している間も、前からある職場はそのまま使える
  return d;
}
/** ほかの所で動いている読み取り（コマンドで始めた・サーバーを起こし直した）は、置き場を見に行く */
function watchOther() {
  clearTimeout(watch);
  if (running() && !job()) watch = setTimeout(async () => { const n = state.intake; try { await load(n); await kit.loadIndex(); } catch (_) { /* 次の回で */ } if (state.intake === n) { arrive('running'); redraw(); watchOther(); } }, 1500);
}
async function open(name, o) {
  kit.stopPlaying(); clearTimeout(watch);
  Object.assign(state, { main: 'intake', mode: 'studio', intake: name, jobMsg: null });
  state.open.studio = false; state.sel.studio = null;
  V = fresh(); D = null; V.day = o && o.path ? Math.max(0, Number((/^day(\d+)\./.exec(o.path) || [0, 1])[1]) - 1) : (o && o.day) || 0;
  choose();
  try { await load(name); } catch (e) { fail(e); state.intake = null; }
  if (D) V.tab = D.place || isLack() ? 'place' : D.claims.length || D.state !== 'ready' ? 'say' : 'src';
  redraw(); watchOther();
  if (o && o.path && D && D.place && D.place.basis[o.path]) pick('item:' + o.path);
}
/** 何も入っていない所から */
function blank() {
  kit.stopPlaying(); clearTimeout(watch);
  Object.assign(state, { main: 'intake', mode: 'studio', intake: null, world: null, scenario: null });
  state.open.studio = false; state.sel.studio = null;
  V = fresh(); D = null;
  redraw(); focusOn('pf');
}
/** 次の Run に、いま開いている職場とその 1 日を選ぶ */
function choose() {
  const r = rowOf(state.intake);
  if (r && r.days.length && state.llm === 'scripted') state.llm = 'claude'; // 資料から作った職場には、台本が無い
  state.world = r && r.days.length ? idOf(r.name) : null;
  state.scenario = r && r.days.length ? idOf(r.name, V.day + 1) : null;
}
/** 読み取りが終わったら、少し見せてから職場へ移る。引き出しを開いていれば、移らない */
function arrive(was) {
  if (was !== 'running' || !D || D.state === 'running') return;
  if (isLack()) { V.tab = 'place'; return; }
  if (D.state !== 'done' || !D.place) return;
  yaml = null;
  choose();
  const n = state.intake;
  setTimeout(() => {
    if (state.intake !== n || !on() || state.open.studio || V.tab === 'place') return;
    const lost = document.activeElement === document.body;
    V.tab = 'place'; V.mark = 'all'; V.first = true;
    redraw(); if (lost) focusOn('t-place');
  }, 600);
}
/** studio.js の見張りから: 流している読み取りの今の形 */
async function follow(j) {
  if (state.intake !== j.intake) return;
  const was = D && D.state;
  await load(j.intake);
  // 子の処理が書き始めるまでと、書き終えてから終わるまでの間も、読んでいる形のままにする
  if (j.jobs) { if (j.status === 'ok') { V.day = D.place.days.length - 1; choose(); if (on() && V.tab === 'place') V.first = true; } return; }
  if (j.status === 'running' && D.state !== 'running') D = { ...D, state: 'running', stage: D.stage || 'read', reading: [], error: null };
  // 動き出す前に断られたときは、置き場には残らない
  if (j.status === 'error' && D.state === 'failed') state.jobMsg = null;
  arrive(was);
}
async function start() {
  if (!D || running() || state.starting) return;
  state.starting = true;
  Object.assign(V, { tab: 'say', bad: false, mark: 'all', src: null, refused: [] });
  state.open.studio = false;
  D = { ...D, state: 'running', stage: 'read', reading: [], error: null }; // 子の処理が書き始めるまでの間
  redraw();
  await kit.startJob(at(state.intake, '/start'), {});
  if (!state.job) await load(state.intake).catch(fail);
  redraw(); focusOn('main');
}
/** 入れる。1 つずつ送り、断られた物は理由と一緒に残す */
function add(files, replace) {
  // 点で始まる名前は、道具が置いた物なので、取り込みの側と同じく資料に数えない
  const list = files.filter((f) => !f.path.split('/').some((p) => p.startsWith('.')));
  if (!list.length) return;
  queue = queue.then(() => send(list, replace)).catch((e) => { fail(e); sending = null; redraw(); });
}
async function send(list, replace) {
  if (!canAdd()) return;
  const limit = state.index.intake_limits, name = state.intake || (await api('/intake', {})).name;
  state.intake = name; state.main = 'intake';
  sending = { done: 0, total: list.length };
  V.bad = false; if (!draft()) V.tab = 'src';
  redraw();
  const left = [...list], refuse = (path, why) => { V.refused = [{ title: path, why }, ...V.refused.filter((r) => r.title !== path)]; };
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let f; (f = left.shift()); ) {
      if (f.file.size > limit.file) refuse(f.path, '1 つ ' + Math.round(limit.file / 1048576) + ' MB まで');
      else {
        // 本文は生のまま。JSON の口（64KB まで）は通さない
        const r = await fetch('/api' + at(name, '/file?path=' + enc(f.path)), { method: 'POST', headers: { 'x-studio-token': TOKEN, 'content-type': 'application/octet-stream' }, body: f.file }).catch(() => null), told = r && (await r.json().catch(() => null));
        if (r && r.ok) V.refused = V.refused.filter((x) => x.title !== f.path); else refuse(f.path, r ? (told || {}).error || 'HTTP ' + r.status : '読めなかった');
      }
      sending.done++;
      renderFoot();
    }
  }));
  // 直した物を入れたら、読めなかった方は外す
  if (replace && !list.some((f) => f.path === replace)) { V.refused = V.refused.filter((r) => r.title !== replace); if (D && D.sources.some((s) => s.title === replace)) await api(at(name, '/remove'), { title: replace }); }
  sending = null;
  const d = await api(at(name, '/prepare'), {});
  if (state.intake === name) D = d;
  await kit.loadIndex();
  redraw(); $('wBody').scrollTop = 0;
}
/** 直しを 1 つ送り、返ってきた形で描き直す */
async function edit(what, body) {
  try {
    const d = await api(at(state.intake, '/' + what), body);
    D = d; yaml = null; state.jobMsg = null;
    if (d.claim && state.sel.studio) state.sel.studio = { kind: 'intake', id: 'claim:' + d.claim };
    await kit.loadIndex();
  } catch (e) {
    fail(e);
    if (e && e.status === 409) {
      await load(state.intake).catch(() => {});
      for (const id of ['wFix', 'wPlace', 'wUnk']) if ($(id)) $(id)._h = null;
      if ($('drBody')) $('drBody')._own = null;
    }
  }
  redraw();
  watchOther();
}
const valueAt = (p) => { const f = D.place.fixes.find((x) => x.path === p), g = /^actors\[(\d+)\]\.goal$/.exec(p); return f ? fmtM(parseTc(f.value)) : g ? D.place.world.actors[Number(g[1])].goal : undefined; };
function setValue(p, value, undo) {
  const old = valueAt(p), f = D.place.fixes.find((x) => x.path === p);
  if (undo) delete V.before[p]; else if (V.before[p] === undefined && old !== value) V.before[p] = old;
  V.redo = f ? f.touches : [p];
  return edit('value', { path: p, value });
}

/* ================= 操作 ================= */
const input = (dir) => { const el = document.createElement('input'); el.type = 'file'; el.multiple = true; if (dir) el.webkitdirectory = true; el.hidden = true; el.tabIndex = -1; el.setAttribute('aria-hidden', 'true'); el.dataset.pick = dir ? 'folder' : 'files'; $('viewIntake').append(el); el.addEventListener('change', () => { add([...el.files].map((file) => ({ file, path: (dir && file.webkitRelativePath) || beside(V.replace) + file.name })), V.replace); el.value = ''; V.replace = null; }); return el; };
/** 直した物は、直す前の物と同じ所に入れる */
const beside = (p) => (p && p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '');
const pickFiles = input(false), pickFolder = input(true);
const ACTS = {
  ...FLOW_ACTS,
  files: () => { V.replace = null; pickFiles.click(); },
  folder: () => { V.replace = null; pickFolder.click(); },
  start,
  stop: () => { if (state.job) kit.stopJob(state.job); },
  bad: () => { V.bad = !V.bad; redraw(); },
};
function onClick(e) {
  const b = e.target.closest('button');
  if (!b || b.disabled || b.getAttribute('aria-disabled') === 'true') return;
  const d = b.dataset;
  if (d.k === 'main' && again()) return;
  if (d.act && ACTS[d.act]) ACTS[d.act]();
  else if (d.del) edit('remove', { title: d.del }).then(() => { if (!badCount()) V.bad = false; redraw(); focusOn('pf'); });
  else if (d.unrefuse) { V.refused = V.refused.filter((r) => r.title !== d.unrefuse); if (!badCount()) V.bad = false; redraw(); focusOn('pf'); }
  else if (d.fixsrc) { V.replace = d.fixsrc; pickFiles.click(); }
  else if (d.other) edit('source', { id: d.other, about: srcById(d.other).about === 'other' ? 'own' : 'other' });
  else if (d.src) { V.src = d.src; V.tab = 'say'; V.mark = 'all'; redraw(); focusOn('i-' + d.src); }
  else if (d.tile) { V.src = V.src === d.tile ? null : d.tile; redraw(); }
  else if (d.ok) { if (!running()) edit('confirm', { path: d.ok }); }
  else if (d.unclaim) edit('claim', { id: d.unclaim, text: D.claims.find((c) => c.id === d.unclaim).was });
  else if (d.unvalue) setValue(d.unvalue, V.before[d.unvalue], true);
  else if (d.say) pick(d.say);
  else if (d.mark) { V.mark = V.mark === d.mark ? 'all' : d.mark; redraw(); }
  else if (d.wtab) goStep(d.wtab);
  else if (d.day) goDay(Number(d.day));
  else if (d.job) pickJob(d.job);
}
for (const id of ['viewIntake', 'wHead', 'wFoot']) $(id).addEventListener('click', onClick);
$('wFoot').addEventListener('keydown', (e) => { if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault(); }); // 押したままで、入れ替わった次の物まで押さない
$('drBody').addEventListener('click', (e) => { if ($('drBody')._own) onClick(e); });
$('drBody').addEventListener('input', (e) => { if (e.target.dataset.find !== undefined) { V.find = e.target.value; drawJobs(); } });
$('drBody').addEventListener('submit', (e) => {
  const f = e.target, v = f.querySelector('input').value.trim();
  e.preventDefault();
  if (!v || running()) return;
  if (f.dataset.claim) edit('claim', { id: f.dataset.claim, text: v }).then(() => focusOn('dsv')); else if (f.dataset.value) setValue(f.dataset.value, v);
});
const onFix = (e) => { if (e.target.dataset.fix && !running()) setValue(e.target.dataset.fix, e.target.value); };
$('viewIntake').addEventListener('change', onFix); $('drBody').addEventListener('change', onFix);
const hitFrom = (e) => { const f = e.target.closest('.fix'); hit(f ? f.dataset.hit.split(' ') : []); };
$('wBody').addEventListener('focusin', hitFrom); $('wBody').addEventListener('mouseover', hitFrom);
$('wBody').addEventListener('mouseleave', () => hit([])); $('wBody').addEventListener('focusout', () => hit([]));
$('btnNew').addEventListener('click', () => { if (small()) state.browserOpen = false; blank(); });

/* 落とす。画面のどこに落としても、ブラウザーがそのファイルを開いてしまわないようにする */
const over = (v) => document.querySelectorAll('#wBody .put').forEach((p) => p.classList.toggle('over', v));
const hasFiles = (e) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
document.addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); const ok = on() && canAdd(); e.dataTransfer.dropEffect = ok ? 'copy' : 'none'; over(ok); });
document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) over(false); });
document.addEventListener('drop', async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault(); over(false);
  if (!on() || !canAdd()) return;
  const entries = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()), plain = [...e.dataTransfer.files];
  add(entries.length && entries.every(Boolean) ? (await Promise.all(entries.map((x) => filesOf(x, '')))).flat() : plain.map((file) => ({ file, path: file.name })));
});
/** 落とされたフォルダーの中を、下の階層まで集める */
async function filesOf(x, dir) {
  if (x.isFile) return [{ file: await new Promise((ok, no) => x.file(ok, no)), path: dir + x.name }];
  const r = x.createReader(), out = [];
  for (let part; (part = await new Promise((ok, no) => r.readEntries(ok, no))).length; ) out.push(...part); // 1 度に返るのは一部だけ
  return (await Promise.all(out.map((y) => filesOf(y, dir + x.name + '/')))).flat();
}

return {
  on, flow, has, sync, ready, placeOfRun, chrome, afterEnd, reps, open, blank, follow, render, renderDrawer, toggle, close, title, titleOf, idOf, mk, quote,
  /** 引き出しのタブ。自分の物なら true */
  tab(t) { if (!$('drBody')._own) return false; V.drTab = t; redraw(); return true; },
  canInspect: () => !!D && (D.claims.length > 0 || !!D.place),
  /** 何も入れていない所を開いている間は、＋ を出さない */
  isNew: () => on() && draft(),
};
};
