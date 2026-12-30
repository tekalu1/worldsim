/* WorldSim Studio — 資料を入れる → 読み取り → 職場 → 直す。
   studio.js から部品（kit）を受け取り、#viewIntake と引き出しを描く。読むのは /api/intake/<名前> の形だけ（src/studio-intake.ts）。 */
window.studioIntake = (kit) => {
'use strict';
const { $, esc, si, api, state, small, parseTc, fmtM, hlYaml, headsW, gridHtml, rulerHtml, redraw, TOKEN } = kit;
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
const fresh = () => ({ tab: 'src', mark: 'all', src: null, bad: false, drTab: 'src', day: 0, refused: [], redo: [], first: true, back: null, before: {}, replace: null, seen: [] });
let V = fresh();
const texts = new Map(); // 取り込み|資料 -> 原文
const on = () => state.mode === 'studio' && (state.main === 'intake' || !state.runId);
const job = () => (state.job && state.job.kind === 'intake' && state.job.intake === state.intake ? state.job : null);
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
  $('wHead').hidden = draft();
  if (!draft()) renderHead(v, m);
  if (body.dataset.view !== key) { body.dataset.view = key; body.innerHTML = SKEL[v](); body.scrollTop = 0; body.scrollLeft = 0; }
  body.classList.toggle('wide', v === 'place');
  if (v === 'src') {
    if (canAdd() !== !!$('wPut').firstChild) $('wPut').innerHTML = canAdd() ? putHtml(false) : '';
    const refused = V.refused.map((r) => ['r:' + r.title, badRow('r' + r.title, ['i-doc', 'ファイル'], r.title, r.why, '入れ直す', xBtn('r' + r.title, 'data-unrefuse="' + esc(r.title) + '"'))]);
    const [bad, good] = [true, false].map((b) => (D ? D.sources : []).filter((s) => !!s.unread === b).map((s) => [s.id, srcRow(s)]));
    patch($('wSrc'), [...refused, ...bad, ...(V.bad ? [] : good)]);
  }
  if (v === 'say') renderSays();
  if (v === 'lack') renderLack();
  if (v === 'place') renderPlace(m);
  renderFoot(v);
}
function renderHead(v, m) {
  const marks = m ? m.marks : D.claims.map(markOf), count = (k) => marks.filter((x) => x === k).length;
  const chips = v === 'say' || v === 'place' ? '<div class="chips">' + ['f', 'g', 'u', 'p'].filter((k) => k !== 'p' || count('p')).map((k) => '<button type="button" class="chip" data-k="m-' + k + '" data-mark="' + k + '" aria-pressed="' + (V.mark === k) + '">' + mk(k) + MARK[k][1] + ' ' + count(k) + '</button>').join('') + '</div>' : '';
  const tabs = [['src', 'i-folder', '資料 ' + D.sources.length, true], ['say', 'i-eye', '言えること ' + D.claims.length, D.claims.length || D.state !== 'ready'], ['place', 'i-world', '職場', D.place || isLack()]];
  const cur = v === 'lack' ? 'place' : v;
  $('wHead').innerHTML = '<span class="fr-title" title="' + esc(title()) + '">' + esc(title()) + '</span><span class="sp"></span>' + chips + '<div class="seg" role="tablist">' + tabs.map(([t, i, l, ok]) => '<button type="button" role="tab" data-k="t-' + t + '" data-wtab="' + t + '" aria-selected="' + (cur === t) + '"' + (ok ? '' : ' disabled') + '>' + si(i, '') + l + '</button>').join('') + '</div>';
}

/** 足: 送る前の件数・大きさ・送り先 → 読んでいる間の進み → 止めた後の続きから */
function renderFoot(v) {
  const f = $('wFoot'), go = (label, can) => '<button type="button" class="btn-primary" data-k="go" data-act="start"' + (can ? '' : ' disabled') + '>' + ic('i-play') + label + '</button>';
  const busy = state.job && state.job.status === 'running'; // ほかの Run・分析が走っている間は、始められない
  const prog = (n, all, cls) => '<span class="g" data-n>' + n + ' / ' + all + '</span><span class="prog' + cls + '"><i style="transform:scaleX(' + (all ? n / all : 0).toFixed(3) + ')"></i></span>';
  let key = '', h = '', n = 0, all = 0;
  if (sending) {
    [n, all] = [sending.done, sending.total]; key = 'send|' + all;
    h = prog(n, all, '');
  } else if (running()) {
    const j = job(), build = D.stage === 'build';
    [n, all] = [D.read.length, D.total]; key = ['run', all, build, !!j, !!(j && j.stopping)].join('|');
    h = prog(n, all, build ? ' build' : '') + (build ? '<span class="g">' + si('i-world', '') + '職場</span>' : '') + (j ? '<button type="button" class="btn" data-k="stop" data-act="stop" aria-disabled="' + !!j.stopping + '">' + ic('i-stop') + '止める</button>' : '');
  } else if (D && (D.state === 'stopped' || D.state === 'failed') && !isLack()) {
    [n, all] = [D.read.length, D.total];
    h = (D.error ? '<span class="g err" title="' + esc(D.error.message) + '">' + si('i-err', 'c-over') + '<span>' + esc(D.error.code === 'no_answer' ? toName(D.to) + ' から返事が来ない' : D.error.message) + '</span></span>' : '') + prog(n, all, '') + go('続きから', !busy);
  } else if (v === 'src' || (D && D.state === 'ready' && v === 'say')) {
    if (!D || D.state !== 'done' || pending().length) {
      const g = D ? (pending().length ? pending() : readable()) : [], b = badCount(), doc = '<span class="d">' + si('i-doc', '') + '</span>';
      h = '<span class="g">' + si('i-doc', '') + g.length + ' 件 · ' + sizeOf(g.reduce((x, s) => x + s.chars, 0)) + '</span><span class="pipe' + (g.length ? ' run' : '') + '" aria-hidden="true"><svg class="ln" viewBox="0 0 88 20" aria-hidden="true"><path d="M2 10h82M78 4.5l6 5.500-6 5.500"/></svg>' + (g.length ? doc + doc + doc : '') + '</span>' +
        (D && D.to ? '<span class="g" title="' + esc(D.to) + '">' + si('i-server', '') + esc(toName(D.to)) + '</span>' : '') +
        (b && v === 'src' ? '<button type="button" class="chip" data-k="bad" data-act="bad" aria-pressed="' + V.bad + '">' + si('i-warn', 'c-over') + '読めない ' + b + '</button>' : '') + '<span class="sp"></span>' + (edited() ? '' : go('始める', g.length && !busy));
      if (edited()) h = '';
    }
  }
  key = key || h;
  f.hidden = !h;
  // 中身が同じ形なら、数だけを替える（矢印の動きと棒の伸びを途切れさせない）
  if (key !== f._k) {
    // 「止める」と「続きから」が入れ替わっても、キーボードの居場所は足に残す
    const held = f.contains(document.activeElement);
    f.innerHTML = h; f._k = key;
    const b = held && f.querySelector('[data-k="stop"], [data-k="go"]');
    if (b) b.focus({ preventScroll: true });
  } else if (f.querySelector('[data-n]')) {
    f.querySelector('[data-n]').textContent = n + ' / ' + all;
    f.querySelector('.prog i').style.transform = 'scaleX(' + (all ? n / all : 0).toFixed(3) + ')';
  }
  const live = running() ? D.read.length + ' / ' + D.total : '';
  if ($('live').textContent !== live) $('live').textContent = live;
}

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
/** 図に置く物。印の数は、ここに並んだ物から数える */
function placeModel() {
  const { world, days, basis, paper, fixes } = D.place, d = days[V.day] || days[0], pre = prefix();
  const markAt = (...paths) => weakest(paths.map((p) => basis[p]).filter(Boolean).map(markOf));
  const byMail = (a) => world.actors.find((x) => a === world.infrastructure.workstations[x.workstation].mail);
  const events = d.events.map((e, i) => {
    const a = e.action, p = pre + 'events[' + i + ']', mail = a.kind === 'mail';
    return { id: 'item:' + p, paths: [p, p + '.at'], t: parseTc(e.at), mark: markAt(p, p + '.at'), from: mail ? byMail(a.from) : null, to: mail ? a.to.map(byMail).filter(Boolean) : world.actors.filter((x) => x.id === a.actor), who: mail ? a.from_name || a.from : '', body: mail ? a.body : '', icon: mail ? 'i-mail' : a.kind === 'absence' ? 'k-walk' : a.kind === 'return' ? 'i-home' : 'i-event', label: mail ? a.subject : a.kind === 'absence' ? '留守' : a.kind === 'return' ? '戻る' : a.kind };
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
  return '<span class="sel-wrap"><select data-k="' + k + '" data-fix="' + esc(f.path) + '" aria-label="' + esc(f.label) + '">' + [...list].sort((a, b) => a - b).map((t) => '<option value="' + fmtM(t) + '"' + (t === now ? ' selected' : '') + '>' + fmtM(t) + '</option>').join('') + '</select>' + ic('i-chev') + '</span>';
}
/** 1 日の外に出る時刻は、選べる中に入れない */
function fits(p, t, m) {
  const ev = m.events.map((e) => e.t), k = p.slice(prefix().length);
  if (k === 'start') return t < m.to && ev.every((x) => x >= t);
  if (k === 'stop') return t > m.from && ev.every((x) => x < t);
  return t >= m.from && t < m.to;
}
function clipHtml(x, i, style, extra) {
  return '<button type="button" class="clip ' + (x.mark || 'n') + off(x.mark) + (hitsRedo(x) ? ' redo' : '') + '" data-k="c-' + esc(x.key || x.id) + '" data-say="' + esc(x.id) + '" data-paths="' + esc((x.paths || []).join(' ')) + '" aria-current="' + isSel(x.id) + '" style="--i:' + i + ';' + style + '" title="' + esc((x.when ? x.when + ' ' : '') + x.label) + '">' + (x.mark ? mk(x.mark) : '') + (x.icon ? si(x.icon, 'k') : '') + '<span class="lbl">' + (x.when ? '<span class="tnum">' + x.when + '</span> ' : '') + esc(x.label) + '</span>' + (extra || '') + '</button>';
}
const CLIP = 40, TAIL = 150; // 1 段の高さと、終わりの時刻の後ろに残す幅（最後の連絡の名前が入る）
function renderPlace(m) {
  const body = $('wBody'), heads = headsW(), narrow = small(), jobsW = narrow ? 0 : 266, axis = Math.max(body.clientWidth - heads - jobsW - TAIL - 18, ((m.to - m.from) / HOUR) * 120);
  const x = (t) => ((t - m.from) / (m.to - m.from)) * axis;
  const fixes = m.fixes.map((f) => {
    const ok = f.by === 'person', mark = markOf(D.place.basis[f.path]);
    return '<div class="fix" data-hit="' + esc(f.touches.join(' ')) + '">' + mk(mark) + '<button type="button" class="nm" data-k="fn-' + esc(f.path) + '" data-say="item:' + esc(f.path) + '" title="' + esc(f.label) + '">' + esc(f.label) + '</button>' + clockSelect(f, 'fs-' + f.path) +
      '<button type="button" class="ib" data-k="ok-' + esc(f.path) + '" data-ok="' + esc(f.path) + '" title="合っている" aria-pressed="' + ok + '"' + (ok ? ' aria-disabled="true"' : '') + '>' + ic('i-check') + '</button></div>';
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
    return '<div class="p-row" style="height:' + h + 'px"><div class="p-h"><button type="button" class="th" data-k="h-' + l.a.id + '" data-say="' + esc(l.id) + '" aria-current="' + isSel(l.id) + '" title="' + esc(nameTip(l.a) + ' ' + l.a.role) + '"><svg class="i ti" aria-hidden="true"><use href="#i-person"/></svg><div><div class="nm">' + esc(l.a.name) + wasHtml(l.a) + '</div><div class="sub">' + (l.mark !== 'f' ? mk(l.mark) : '') + esc(l.a.role) + '</div></div></button></div>' +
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
const textForm = (attr, label, value) => '<form class="txt" ' + attr + '><input data-k="dv" type="text" aria-label="' + esc(label) + '" value="' + esc(value) + '"><button type="submit" class="btn" data-k="dsv">' + ic('i-check') + '決める</button></form>';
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
    const m = markOf(basis[p]), f = fixOf(p), was = V.before[p], ok = m === 'g' ? '<button type="button" class="btn" data-k="dok-' + esc(p) + '" data-ok="' + esc(p) + '">' + ic('i-check') + '合っている</button>' : '';
    return '<div class="edit"><div class="lab">' + mk(m) + MARK[m][1] + (f ? '（時刻）' : '') + '</div>' + (m === 'g' ? whyLine(basis[p].why) : '') + (f ? '<span class="rowf">' + clockSelect(f, 'ds-' + p) + ok + '</span>' : actor ? textForm('data-value="' + esc(p) + '"', actor.name + 'の仕事', actor.goal) + ok : ok) + (was !== undefined ? undoBtn('data-unvalue="' + esc(p) + '"') : '') + '</div>';
  }).join('');
  const text = ev ? lineOf(ev) : one ? nameTip(one) + '（' + one.role + '）' : all ? all.label : fixOf(key) ? fixOf(key).label + ' ' + fixOf(key).value : b.text;
  const file = /^services\.(.+)\.files\[(\d+)\]$/.exec(key), content = ev ? ev.body : file ? D.place.world.infrastructure.services[file[1]].files[Number(file[2])].content : '';
  const inside = content ? '<div class="pane"><div class="lab">' + (ev && ev.who ? esc(ev.who) : '中身') + '</div><div class="doc">' + esc(content) + '</div></div>' : '';
  return { mark: weakest(paths.map((p) => markOf(basis[p]))), title: text, head: one && esc(one.name) + wasHtml(one) + '（' + esc(one.role) + '）', html: quotesPane(said) + inside + (edits ? '<div class="pane">' + edits + '</div>' : ''), yaml: true };
}
let yaml = null; // { key, text }
function yamlPane() {
  const key = state.intake + '|' + V.day;
  if (!yaml || yaml.key !== key) { yaml = { key, text: null }; api(at(state.intake, '/yaml?day=' + (V.day + 1))).then((r) => { yaml = { key, text: r }; redraw(); }, () => {}); }
  return yaml.text ? '<div class="pane"><div class="pre">' + hlYaml(yaml.text.scenario) + '</div></div><div class="pane"><div class="pre">' + hlYaml(yaml.text.world) + '</div></div>' : '<div class="pane"><div class="tl-note">読み込み中…</div></div>';
}
/** 引き出しが自分の物を描いたら true */
function renderDrawer() {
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
  if (state.open.studio) { close(); return; }
  if (!D || !(D.claims.length || D.place)) return;
  pick(viewOf() === 'place' ? 'yaml' : state.sel.studio && state.sel.studio.kind === 'intake' && state.sel.studio.id !== 'yaml' ? state.sel.studio.id : D.claims.length ? 'claim:' + D.claims[0].id : 'yaml');
}
/** 閉じて、開いた所へフォーカスを戻す */
function close() {
  state.open.studio = false; redraw();
  if (V.back) focusOn(V.back);
}

/* ================= 送る・読む・直す ================= */
async function load(name) {
  const d = await api(at(name));
  if (state.intake === name) D = d;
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
  redraw(); focusOn('stop');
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
      renderFoot('src');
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
  } catch (e) { fail(e); }
  redraw();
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
  files: () => { V.replace = null; pickFiles.click(); },
  folder: () => { V.replace = null; pickFolder.click(); },
  start,
  stop: () => { const j = job(); if (j) kit.stopJob(j); },
  bad: () => { V.bad = !V.bad; redraw(); },
};
function onClick(e) {
  const b = e.target.closest('button');
  if (!b || b.disabled || b.getAttribute('aria-disabled') === 'true') return;
  const d = b.dataset;
  if (d.act && ACTS[d.act]) ACTS[d.act]();
  else if (d.del) edit('remove', { title: d.del }).then(() => { if (!badCount()) V.bad = false; redraw(); focusOn('pf'); });
  else if (d.unrefuse) { V.refused = V.refused.filter((r) => r.title !== d.unrefuse); if (!badCount()) V.bad = false; redraw(); focusOn('pf'); }
  else if (d.fixsrc) { V.replace = d.fixsrc; pickFiles.click(); }
  else if (d.other) edit('source', { id: d.other, about: srcById(d.other).about === 'other' ? 'own' : 'other' });
  else if (d.src) { V.src = d.src; V.tab = 'say'; V.mark = 'all'; redraw(); focusOn('i-' + d.src); }
  else if (d.tile) { V.src = V.src === d.tile ? null : d.tile; redraw(); }
  else if (d.ok) edit('confirm', { path: d.ok });
  else if (d.unclaim) edit('claim', { id: d.unclaim, text: D.claims.find((c) => c.id === d.unclaim).was });
  else if (d.unvalue) setValue(d.unvalue, V.before[d.unvalue], true);
  else if (d.say) pick(d.say);
  else if (d.mark) { V.mark = V.mark === d.mark ? 'all' : d.mark; redraw(); }
  else if (d.wtab) { V.tab = d.wtab; V.src = null; V.mark = 'all'; state.open.studio = false; redraw(); }
}
$('viewIntake').addEventListener('click', onClick);
$('drBody').addEventListener('click', (e) => { if ($('drBody')._own) onClick(e); });
$('drBody').addEventListener('submit', (e) => {
  const f = e.target, v = f.querySelector('input').value.trim();
  e.preventDefault();
  if (!v) return;
  if (f.dataset.claim) edit('claim', { id: f.dataset.claim, text: v }).then(() => focusOn('dsv')); else if (f.dataset.value) setValue(f.dataset.value, v);
});
const onFix = (e) => { if (e.target.dataset.fix) setValue(e.target.dataset.fix, e.target.value); };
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
  on, open, blank, follow, render, renderDrawer, toggle, close, title, titleOf, idOf, mk, quote,
  /** 引き出しのタブ。自分の物なら true */
  tab(t) { if (!$('drBody')._own) return false; V.drTab = t; redraw(); return true; },
  canInspect: () => !!D && (D.claims.length > 0 || !!D.place),
  /** 何も入れていない所を開いている間は、＋ を出さない */
  isNew: () => on() && draft(),
};
};
