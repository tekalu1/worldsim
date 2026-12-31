/* WorldSim Studio — Run Artifact を読んで描く。データは docs/artifact-schema.md の形だけに頼る。 */
(function () {
'use strict';

/* ================= helpers ================= */
const $ = (id) => document.getElementById(id);
const esc0 = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const esc = (s) => esc0(s).replace(/"/g, '&quot;');
const enc = encodeURIComponent;
const Q = new URLSearchParams(location.search);
const TOKEN = Q.get('token') || '';
const p2 = (n) => String(n).padStart(2, '0');
const fmtS = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return p2(Math.floor(s / 3600) % 24) + ':' + p2(Math.floor(s / 60) % 60) + ':' + p2(s % 60); };
const fmtM = (ms) => fmtS(ms).slice(0, 5);
const parseTc = (tc) => { const m = /^(\d+):(\d+)(?::(\d+))?/.exec(tc || ''); return m ? (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] || 0)) * 1000 : null; };
const pct = (v) => (v == null ? '—' : String(Math.round(v * 100)));
const trunc = (s, n) => { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const si = (ic, c, title) => '<svg class="si ' + c + '"' + (title ? ' aria-label="' + esc(title) + '" role="img"' : ' aria-hidden="true"') + '><use href="#' + ic + '"/></svg>';
const sevIcon = (sev) => (sev === 'error' ? si('i-err', 'c-over', 'エラー') : sev === 'warn' ? si('i-warn', 'c-hot', '警告') : '');
const kvHtml = (items) => '<div class="kv">' + items.filter((x) => x && x[1] !== undefined && x[1] !== null && x[1] !== '').map(([a, b]) => '<span class="k">' + esc(a) + '</span><span class="v">' + esc(b) + '</span>').join('') + '</div>';

async function api(p, body) {
  const opt = { headers: { 'x-studio-token': TOKEN } };
  if (body !== undefined) { opt.method = 'POST'; opt.headers['content-type'] = 'application/json'; opt.body = JSON.stringify(body); }
  const r = await fetch('/api' + p, opt);
  let j = null;
  try { j = await r.json(); } catch (_) { /* 本文なし */ }
  if (!r.ok) throw Object.assign(new Error((j && j.error) || 'HTTP ' + r.status), { status: r.status });
  return j;
}
const shotUrl = (run, trial, name) => '/api/run/' + enc(run) + '/trial/' + trial + '/shot/' + enc(name) + '?token=' + enc(TOKEN);

/* ================= state ================= */
const state = {
  mode: 'studio', askTo: 'all', wait: false, main: 'run', intake: null, index: null, world: null, // main: Studio の主な面。run か intake（資料から作る職場） scenario: null, runId: null, trial: 1,
  t: 0, playing: false, speed: 1, ppm: null, filter: null, browserOpen: window.innerWidth > 719,
  sel: { studio: null, analyze: null, compare: null }, open: { studio: false, analyze: false, compare: false },
  tab: 'screen', shotIdx: 0, n: 1, llm: 'scripted',
  cmpA: null, cmpB: null, chip: 'all', exTab: 'digest',
  kind: 'all', seen: 'all', more: false, pane: 'list', clause: null, issueTab: 'ev', cmpWho: null, fresh: true,
  job: null, jobMsg: null,
  starting: false, busy: false, swapAt: -Infinity, shown: null, head: false, // head: 時刻の線を、流している記録の先頭に付いていかせる
};
const runCache = new Map();    // runId -> /api/run/<id>
const trialCache = new Map();  // runId#n -> モデル
const evCache = new Map();     // run|cluster・run|課題|回 -> 根拠
const cmpCache = new Map();    // a|b -> /api/compare
const pending = new Set();
let timer = null, pollTimer = null, lastShot = null;
const small = () => window.innerWidth <= 719;
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

const STATUS = {
  new: { label: '新しく起きた', ic: 'i-err', c: 'c-over' },
  increased: { label: '増えた', ic: 'i-up', c: 'c-over' },
  scene_new: { label: '新しく起きた（前は場面に来ていない）', ic: 'i-up', c: 'c-keep' },
  scene_gone: { label: '起きなくなった（場面に来ていない）', ic: 'i-minus', c: 'c-keep' },
  resolved: { label: "直った", ic: "i-ok", c: "c-ok" },
  fixed: { label: '直った', ic: 'i-ok', c: 'c-ok' },
  reduced: { label: '減った', ic: 'i-down', c: 'c-ok' },
  unclear: { label: '差があるとは言えない', ic: 'i-minus', c: 'c-keep' },
  unchecked: { label: '見直していない', ic: 'i-minus', c: 'c-keep' },
  nocompare: { label: '比べられない', ic: 'i-dash', c: 'c-keep' },
};
/** どちらかの記録で一度も場面まで進んでいない困りごとは、差があるともないとも言えない */
const stOf = (f) => (f.status === 'unclear' && f.counts && !(f.counts.a.reached && f.counts.b.reached) ? 'nocompare' : f.status);
const stIcon = (s) => si(STATUS[s].ic, STATUS[s].c, STATUS[s].label);
const CAUSE_LABEL = { app_ux: '画面', system_error: '不具合', work_process: '仕事の進め方', simulation_artifact: '模擬の都合' };
const causeText = (c) => CAUSE_LABEL[c] || c || '';

/* ================= 読み込み ================= */
async function loadIndex() { state.index = await api('/index'); return state.index; }
async function loadRun(id) {
  if (runCache.has(id)) return runCache.get(id);
  const v = await api('/run/' + enc(id));
  runCache.set(id, v);
  return v;
}
const tkey = (run, n) => run + '#' + n;

function parseJsonl(text) {
  const out = [];
  for (const raw of String(text || '').split('\n')) {
    if (!raw.trim()) continue;
    try { out.push({ o: JSON.parse(raw), raw }); } catch (_) { /* 壊れた行は読み飛ばす */ }
  }
  return out;
}

const ERR_TYPES = new Set(['http_error', 'request_failed', 'nav_failed', 'js_console_error', 'js_page_error', 'run_error']);
const WARN_TYPES = new Set(['outside_target', 'js_dialog', 'repeated_action', 'no_visible_change', 'same_screen_dwell', 'actor_blocked', 'llm_retry', 'actor_gave_up', 'actor_step_cap', 'limit_exceeded', 'checkpoint_missed']);
// Environment の行に出す事実。分岐の印（branch_restored）は buildTrial が run_meta.branch と合わせて 1 つ作る
const ENV_TYPES = new Set(['event_fired', 'stop_condition_met', 'limit_exceeded', 'run_error', 'checkpoint_taken', 'checkpoint_missed']);
const rank = { error: 2, warn: 1 };
const worse = (a, b) => ((rank[a] || 0) >= (rank[b] || 0) ? a : b) || null;

function factSev(f) {
  if (ERR_TYPES.has(f.type)) return 'error';
  if (WARN_TYPES.has(f.type)) return 'warn';
  if (f.type === 'action_result' && f.ok === false) return 'error';
  if (f.type === 'branch_restored' && f.ok === false) return 'error';
  return null;
}
function findingSev(f) { return f.severity === 'high' && f.cause !== 'simulation_artifact' ? 'error' : 'warn'; }

const KIND_ICON = {
  inbox: 'i-mail', read_mail: 'i-mail', send_mail: 'i-mail', reply: 'i-mail',
  ls: 'i-file', read_file: 'i-file', write_file: 'i-file',
  goto: 'i-click', click: 'i-click', press: 'i-click', select: 'i-click', pick_files: 'i-file', cancel_pick: 'i-click', scroll: 'i-click', hover: 'i-click',
  fill: 'i-type', type: 'i-type', look: 'i-eye', snapshot: 'i-eye', wait: 'i-wait', say: 'i-say', note: 'i-doc',
  // デスクトップの手（LibreOffice など）。ブラウザーの手と同じ行・同じ見せ方で、アイコンだけで種類が分かる
  gui_open: 'i-window', gui_windows: 'i-window', gui_look: 'i-eye', gui_click: 'i-click', gui_type: 'i-type', gui_key: 'i-key', gui_save: 'i-save', gui_shot: 'i-camera',
};
// 待つ・見回りの手（続けて打たれたら 1 つにまとめ、時間軸では控えめに描く）
const IDLE_TYPES = new Set(['wait', 'look', 'inbox', 'snapshot', 'gui_look', 'gui_windows']);
const REASON_LABEL = { already_fired_in_parent: '親で起きた後', before_branch_time: '分岐より前の時刻' };
const fmtBytes = (n) => (n == null ? '' : n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? Math.round(n / 1024) + ' KB' : n + ' B');
const isGuiStep = (c) => c.kind === 'step' && c.line && c.line.o.action && String(c.line.o.action.type).startsWith('gui_');
function triggerText(t) {
  if (!t) return '';
  if (t.kind === 'at') return 'at ' + (t.at || '');
  if (t.kind === 'event') return 'event ' + (t.event_id || '') + (t.when ? ' ' + t.when : '');
  return JSON.stringify(t);
}
function actSummary(a) {
  if (!a) return '（手なし）';
  let arg = '';
  for (const k of Object.keys(a)) { if (k === 'type') continue; const v = a[k]; if (typeof v === 'string' || typeof v === 'number') { arg = String(v); break; } }
  return a.type + (arg ? ' ' + trunc(arg, 36) : '');
}
/** 手を言葉にする。もとは道具の返事（result）。言葉にできない手は今までの書き方のまま。元の記号は JSONL に残る */
const baseName = (p) => String(p || '').split('/').filter(Boolean).pop() || String(p || '');
function actText(o) {
  const a = o.action;
  if (!a) return actSummary(a);
  const r = String(o.result || ''), first = r.split('\n')[0].trim();
  const ng = /^失敗|^うまくいきませんでした|今の画面にありません/.test(first);
  const el = (/^「([\s\S]*)」を押しました/.exec(first) || [])[1];
  const q = (s, n) => '「' + trunc(s, n || 28) + '」';
  if (a.type === 'click' || a.type === 'gui_click') return ng ? 'ボタンを押せなかった' : el ? q(el) + 'を押した' : actSummary(a);
  if (a.type === 'fill' || a.type === 'select') {
    // 名前の無い欄は、道具が「薄い字で「…」と表示されている欄」と呼ぶ
    if (ng) return a.type === 'fill' ? '欄に入れられなかった' : '一覧から選べなかった';
    const f = /^(薄い字で)?「([\s\S]*)」(の欄|と表示されている欄)に入れました/.exec(first);
    if (f) return (f[1] || '') + q(f[2]) + f[3] + 'に' + q(a.text) + 'と入れた';
    const s = /^(?:(薄い字で)?「([\s\S]*?)」(の一覧|と表示されている一覧)で)?「([\s\S]*?)」を選びました/.exec(first);
    return s ? (s[2] == null ? '' : (s[1] || '') + q(s[2]) + s[3] + 'で') + q(s[4]) + 'を選んだ' : actSummary(a);
  }
  const at = /^((?:薄い字で)?「[\s\S]*?」(?:の(?:ボタン|欄|リンク|窓)|と表示されている欄))で/.exec(first);
  if (a.type === 'gui_type') return ng || !/文字を打ちました/.test(first) ? actSummary(a) : (at ? at[1] + 'で' : '') + q(a.text) + 'と打った';
  if (a.type === 'press' || a.type === 'gui_key') { const m = /(\S+) を押しました/.exec(first); return m ? (at ? at[1] + 'で ' : '') + m[1] + ' を押した' : actSummary(a); }
  if (a.type === 'goto') return trunc(a.url, 48) + (ng ? ' を開けなかった' : ' を開いた');
  if (a.type === 'pick_files') { const p = [a.paths].flat().map(baseName); return ng ? 'ファイルを選べなかった' : q(p[0]) + (p.length > 1 ? 'など ' + p.length + ' 件' : '') + 'を選んだ'; }
  if (a.type === 'cancel_pick') return ng ? actSummary(a) : 'ファイルを選ぶのをやめた';
  if (a.type === 'look' || a.type === 'snapshot') return '画面を見た';
  if (a.type === 'wait') return /待つことにしました/.test(first) ? first.replace(/しました。?$/, 'した') : actSummary(a);
  if (a.type === 'inbox') return '受信メールを見た';
  if (a.type === 'read_mail') { const s = /^件名: (.*)$/m.exec(r); return 'メールを読んだ' + (s ? q(s[1]) : ''); }
  if (a.type === 'send_mail' || a.type === 'reply') return (/^送りました/.test(first) ? 'メールを送った' : 'メールを送れなかった') + (a.subject ? q(a.subject) : '');
  if (a.type === 'ls') return q(baseName(a.path)) + (ng ? 'を開けなかった' : 'の中を見た');
  if (a.type === 'read_file') return q(baseName(a.path)) + (ng ? 'を開けなかった' : 'を読んだ');
  if (a.type === 'write_file') return q(baseName(a.path)) + (ng ? 'に書けなかった' : 'に書いた');
  if (a.type === 'copy_file') return q(baseName(a.src)) + (ng ? 'を写せなかった' : 'を写した');
  if (a.type === 'move_file') return q(baseName(a.src)) + (ng ? 'を移せなかった' : 'を移した');
  if (a.type === 'note') return 'メモに書いた';
  if (a.type === 'say') return (a.to ? trunc(a.to, 20) : 'みんな') + 'に声をかけた';
  if (a.type === 'finish') return '作業を終えた';
  return actSummary(a);
}
function factSummary(f, act, rv) {
  const skip = new Set(['id', 't', 'tc', 'w', 'type', 'actor', 'step']);
  const parts = [];
  for (const k of Object.keys(f)) {
    if (skip.has(k)) continue;
    const v = k === 'desc' && act ? act : named(rv, f[k]);
    if (v === null || v === undefined) continue;
    parts.push(k + '=' + trunc(typeof v === 'object' ? JSON.stringify(v) : v, 48));
    if (parts.length >= 4) break;
  }
  return parts.join(' · ');
}

function buildTrial(v, run) {
  const facts = parseJsonl(v.facts);
  const stepsL = parseJsonl(v.actors);
  const meta = v.run_meta || {};
  const ts = facts.map((f) => f.o.t).concat(stepsL.map((s) => s.o.t)).filter(Number.isFinite);
  let start = Number.isFinite(meta.virtual_start_ms) ? meta.virtual_start_ms : (ts.length ? Math.min(...ts) : parseTc(v.scenario && v.scenario.start) || 0);
  const maxT = ts.length ? Math.max(...ts) : start;
  let end = Number.isFinite(meta.virtual_end_ms) ? Math.max(meta.virtual_end_ms, maxT) : maxT;
  // 流している途中・途中で止めた試行は、予定の終わりまで枠を描く。記録があるのは last まで
  const made = !!(runEntry(v.run) || {}).intake, stopped = made && /^(aborted|error|limit)/.test(meta.stop_reason || ''), cut = !meta.stop_reason || meta.stop_reason === 'aborted' || stopped, last = end;
  end = Math.max(end + 60000, start + 5 * 60000, cut ? parseTc(v.scenario && v.scenario.stop && v.scenario.stop.at) || 0 : 0);

  // 行: Environment と Actor（World の定義順 → 記録に出た順）
  const wActors = (v.world && v.world.actors) || [];
  const actorIds = wActors.map((a) => a.id);
  for (const s of stepsL) if (!actorIds.includes(s.o.actor)) actorIds.push(s.o.actor);
  for (const f of facts) if (f.o.actor && !actorIds.includes(f.o.actor)) actorIds.push(f.o.actor);
  const nameOf = (id) => { const a = wActors.find((x) => x.id === id); return a ? a.name : id; };

  // 判定（Judge）: この試行の findings
  const tj = (v.judge && v.judge.findings) ? v.judge : (run && run.judge && run.judge.trials ? run.judge.trials.find((t) => t.trial === v.trial) : null);
  const findings = (tj && tj.findings) || [];
  const clusters = (run && ((run.judge && run.judge.clusters) || (run.analysis && run.analysis.clusters))) || [];
  const clusterOf = (i) => clusters.find((c) => (c.members || []).some((m) => m.trial === v.trial && m.index === i)) || null;

  const stepMap = new Map();
  const byActor = {};
  const clips = [];
  stepsL.forEach((s, i) => {
    const o = s.o;
    const c = {
      key: 's' + o.step, kind: 'step', row: o.actor, t: o.began ?? o.t, to: o.t, step: o.step, line: s, facts: [], findings: [], order: i,
      label: actText(o), icon: o.action ? (KIND_ICON[o.action.type] || 'i-click') : 'i-minus', sev: o.blocked ? 'warn' : null,
    };
    stepMap.set(o.step, c);
    (byActor[o.actor] = byActor[o.actor] || []).push(c);
    clips.push(c);
  });
  for (const a of Object.keys(byActor)) byActor[a].sort((x, y) => x.t - y.t || x.step - y.step);

  facts.forEach((f, i) => {
    const o = f.o;
    if (o.actor) {
      let c = Number.isFinite(o.step) ? stepMap.get(o.step) : null;
      if (c && c.row !== o.actor) c = null;
      if (c && o.type === 'action_result') f.act = c.label;
      if (!c && byActor[o.actor]) { for (const x of byActor[o.actor]) { if (x.t <= o.t) c = x; else break; } }
      if (c) { c.facts.push(f); c.sev = worse(c.sev, factSev(o)); }
    } else if (ENV_TYPES.has(o.type)) {
      const cp = o.type === 'checkpoint_taken' || o.type === 'checkpoint_missed';
      clips.push({
        key: 'e' + o.id, kind: 'env', variant: cp ? 'checkpoint' : null, row: 'env', t: o.t, line: null, facts: [f], findings: [], order: 100000 + i,
        label: made && o.type === 'limit_exceeded' && o.limit === 'max_llm_calls' ? 'AI ' + o.llm_calls + ' 回' : o.type === 'event_fired' ? (o.event_id || 'event') : o.type === 'stop_condition_met' ? 'stop' : cp ? (o.id || 'checkpoint') + (o.type === 'checkpoint_missed' ? '（取れず）' : '') : o.type,
        icon: o.type === 'event_fired' ? 'i-event' : cp ? 'i-flag' : 'i-minus', sev: factSev(o), eventId: o.event_id || null, cpId: cp ? o.id : null,
      });
    }
  });
  // 分岐の印: この試行が Checkpoint から分かれた時刻（run_meta.branch と branch_restored の事実を 1 つに）
  const brFact = facts.find((f) => f.o.type === 'branch_restored') || null;
  const startedFact = facts.find((f) => f.o.type === 'run_started');
  const branch = meta.branch || (startedFact && startedFact.o.branch) || null;
  if (branch || brFact) {
    const bt = brFact ? brFact.o.t : (branch && Number.isFinite(branch.virtual_t_ms) ? branch.virtual_t_ms : start);
    const pr = branch ? branch.parent_run_id + (branch.parent_trial != null ? ' #' + branch.parent_trial : '') : '';
    clips.push({
      key: 'branch', kind: 'env', variant: 'branch', row: 'env', t: bt, line: null, facts: brFact ? [brFact] : [], findings: [], order: 99999,
      label: '分岐 ← ' + pr, icon: 'i-branch', sev: worse(brFact ? factSev(brFact.o) : null, branch && branch.restore && branch.restore.ok === false ? 'error' : null), eventId: null, branch,
    });
  }
  // 起こした Event に付いた記録（送ったメールなど）を Environment のクリップへ
  for (const c of clips) {
    if (c.kind !== 'env' || !c.eventId) continue;
    for (const f of facts) if (f.o.by === 'event:' + c.eventId && !c.facts.includes(f)) c.facts.push(f);
    // 届いたメールは、記号でなく件名で分かる
    const mail = c.facts.find((f) => f.o.type === 'mail_sent' && f.o.subject);
    if (mail) { c.label = mail.o.subject; c.icon = 'i-mail'; }
  }
  findings.forEach((fd, i) => {
    const cl = clusterOf(i);
    let hit = false;
    for (const sn of fd.steps || []) { const c = stepMap.get(sn); if (c) { c.findings.push({ f: fd, i, cluster: cl }); c.sev = worse(c.sev, findingSev(fd)); hit = true; } }
    if (!hit) for (const id of (fd.evidence && fd.evidence.facts) || []) {
      const f = facts.find((x) => x.o.id === id);
      const c = f && f.o.step != null ? stepMap.get(f.o.step) : null;
      if (c) { c.findings.push({ f: fd, i, cluster: cl }); c.sev = worse(c.sev, findingSev(fd)); break; }
    }
  });

  clips.sort((a, b) => a.t - b.t || a.order - b.order);

  // 同じ人物が続けて打った小さな手（待つ・見回り）を、表示の上で 1 つのまとまりにする。元の手（clips）はそのまま残す
  const groups = [];
  const groupOf = new Map();
  for (const a of Object.keys(byActor)) {
    let run = [];
    const flush = () => {
      if (run.length >= 2) {
        const g = {
          key: 'g' + run[0].step, kind: 'group', row: a, t: run[0].t, members: run, order: run[0].order, idle: true,
          facts: run.flatMap((m) => m.facts), findings: run.flatMap((m) => m.findings),
          label: '待つ・見回り ×' + run.length, icon: 'i-wait', sev: run.reduce((s, m) => worse(s, m.sev), null),
        };
        groups.push(g);
        run.forEach((m) => groupOf.set(m.key, g));
      }
      run = [];
    };
    for (const c of byActor[a]) {
      c.idle = !!(c.line.o.action && IDLE_TYPES.has(c.line.o.action.type));
      if (c.idle) run.push(c); else flush();
    }
    flush();
  }

  const rows = [{ id: 'env', name: 'Environment', sub: 'Scenario', icon: 'i-server', clips: [] }]
    .concat(actorIds.map((id) => ({ id, name: nameOf(id), role: (wActors.find((x) => x.id === id) || {}).role, icon: 'i-person', clips: [] })));
  for (const c of clips) { const r = rows.find((x) => x.id === c.row); if (r) r.clips.push(c); }
  const dops = v.metrics && v.metrics.desktop_ops && v.metrics.desktop_ops.total ? v.metrics.desktop_ops : null;
  rows.forEach((r) => {
    if (r.id === 'env') { r.sub = 'Scenario · ' + r.clips.length + ' 件'; return; }
    const gui = r.clips.filter(isGuiStep).length; // デスクトップの手の数
    r.sub = r.role || r.id;
    r.tip = r.id + ' · ' + r.clips.length + ' 手' + (gui ? ' · GUI ' + gui : '');
    r.dFail = gui && dops ? dops.total - dops.ok : 0; // 失敗したデスクトップの手は、細い手の中では見えないので、行の見出しに警告の印を出す
    if (gui && dops) {
      const bad = Object.keys(dops.failed_by_code || {}).map((k) => k + ' ' + dops.failed_by_code[k]).join(' · ');
      r.tip += ' · デスクトップの操作（この試行）: ' + dops.ok + '/' + dops.total + ' 成功' + (dops.avg_rtt_ms != null ? ' · 平均 ' + dops.avg_rtt_ms + 'ms' : '') + (bad ? ' · 失敗 ' + bad : '');
    }
  });

  // 画面の写真
  const shotFacts = new Map();
  for (const f of facts) {
    if (f.o.type === 'screenshot' && f.o.path) shotFacts.set(f.o.path.split('/').pop(), f.o);
    if (f.o.type === 'screen_changed_while_waiting' && f.o.screenshot) shotFacts.set(String(f.o.screenshot).split('/').pop(), f.o);
  }
  const shots = (v.screenshots || []).map((name) => {
    const m = /^(\d+)-(.+?)(-w)?\.(jpe?g|png)$/.exec(name);
    return m ? { name, no: Number(m[1]), actor: m[2], w: !!m[3], info: shotFacts.get(name) || null } : null;
  }).filter(Boolean);

  return {
    run: v.run, trial: v.trial, start, end, last: cut ? last : end, cut, stopped, rows, clips, groups, groupOf, facts, stepMap, factById: new Map(facts.map((f) => [f.o.id, f])),
    paced: stepsL.some((s) => s.o.began < s.o.t), findings, clusterOf, shots, meta, scenario: v.scenario, steps: stepsL, tdir: v.trial,
    messages: v.messages || [], branch, restoreCheck: v.restore_check || null, checkpoints: meta.checkpoints || [], desktopOps: dops,
  };
}

async function loadTrial(runId, n) {
  const key = tkey(runId, n);
  if (trialCache.has(key)) return trialCache.get(key);
  const [run, v] = await Promise.all([loadRun(runId), api('/run/' + enc(runId) + '/trial/' + n)]);
  const m = buildTrial(v, run);
  trialCache.set(key, m);
  return m;
}

/* ================= 現在の対象 ================= */
/** 資料を入れる → 読み取り → 職場 → 直す（studio/intake.js） */
let intake = null;
const curRunView = () => (state.runId ? runCache.get(state.runId) || null : null);
const curTrial = () => (state.runId ? trialCache.get(tkey(state.runId, state.trial)) || null : null);
const trialNumbers = () => { const r = curRunView(); return r && r.trials.length ? r.trials.map((t) => t.trial) : [1]; };
const runEntry = (id) => (state.index ? state.index.runs.find((r) => r.id === id) : null);
const analyzedRuns = () => (state.index ? state.index.runs.filter((r) => r.analyzed && r.kind === 'run') : []);

/** 返事が失敗した物（key → 理由）。人が選び直すか「もう一度」を押すまで、取り直さない */
const missed = new Map();
const needKey = (...n) => n.join('|');
const whyMissed = () => missed.get(needKey('run', state.runId)) || (state.mode === 'studio' && missed.get(needKey('trial', state.runId, state.trial))) || '';
/** 読めなかった時の面 */
const missHtml = (why) => '<div class="empty"><div class="t">読めなかった</div><div>' + esc(why) + '</div><div class="row"><button type="button" class="btn" data-act="reload"><svg class="i"><use href="#i-runs"/></svg>もう一度</button></div></div>';
function reload() {
  missed.clear(); state.want = state.trial; state.wait = state.mode === 'analyze' && !!(runEntry(state.runId) || {}).analyzed;
  void openRun(state.runId, state.mode);
}
function ensureLoaded() {
  if (state.wait) return;
  if (!state.runId) return;
  const need = [];
  if (!runCache.has(state.runId)) need.push(['run', state.runId]);
  if (state.mode === 'studio' && !trialCache.has(tkey(state.runId, state.trial))) need.push(['trial', state.runId, state.trial]);
  if (state.mode === 'analyze' && !runCache.has(state.runId)) { /* 上で足し済み */ }
  for (const n of need) {
    const key = needKey(...n);
    if (pending.has(key) || missed.has(key) || missed.has(needKey('run', state.runId))) continue;
    pending.add(key);
    const p = n[0] === 'run' ? loadRun(n[1]) : loadTrial(n[1], n[2]);
    p.then(() => { pending.delete(key); renderAll(); }, (e) => { pending.delete(key); missed.set(key, String(e.message || e)); renderAll(); });
  }
}

/* ================= render: chrome ================= */
function renderMode() {
  document.querySelectorAll('#modeSeg button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.mode === state.mode)));
  const making = intake.on();
  $('viewStudio').classList.toggle('on', state.mode === 'studio' && !making);
  $('viewIntake').classList.toggle('on', making);
  $('viewAnalyze').classList.toggle('on', state.mode === 'analyze');
  $('viewCompare').classList.toggle('on', state.mode === 'compare');
  const st = state.mode === 'studio' && !making;
  $('btGroupL').style.visibility = st ? '' : 'hidden';
  $('btGroupC').style.visibility = st ? '' : 'hidden';
  $('btnInspector').disabled = making && !intake.canInspect();
}

const jobRunning = () => !!(state.job && state.job.status === 'running');
const runBusy = () => state.starting || (jobRunning() && state.job.kind === 'run');
/** 流せる World と Scenario。worlds/・scenarios/ にある物と、資料から作った職場（id は intake:<名前>、1 日は intake:<名前>:<番号>） */
function runDefs() {
  const ix = state.index || { worlds: [], scenarios: [], intakes: [] }, made = ix.intakes.filter((x) => x.days.length);
  return {
    worlds: [...made.map((x) => ({ id: intake.idOf(x.name), label: intake.titleOf(x), name: x.title, intake: x.name })), ...ix.worlds],
    scenarios: [...made.flatMap((x) => x.days.map((d, i) => ({ id: intake.idOf(x.name, i + 1), label: d.name, name: d.name, intake: x.name, day: i + 1 }))), ...ix.scenarios],
  };
}
/** その World と組にできる Scenario。資料から作った 1 日は、その職場の人が居る前提なので、ほかの World とは組まない */
const scenariosFor = (world) => { const { worlds, scenarios } = runDefs(), of = (worlds.find((w) => w.id === world) || {}).intake; return scenarios.filter((s) => s.intake === of); };
/** World を選ぶ。前の Scenario と組にできなければ、資料から作った職場では 1 日目を、ほかでは無しにする */
function pickWorld(id) {
  state.world = id || null;
  const fit = scenariosFor(state.world);
  if (!fit.some((s) => s.id === state.scenario)) state.scenario = fit.length && fit[0].intake ? fit[0].id : null;
}
/** 選んだ条件で前にかかった実時間（ミリ秒）の真ん中の値。最後まで流れた、同じ World・LLM・試行回数の Run から出す。同じ Scenario の Run があれば、それだけを見る。無ければ null */
function usualWall(days) {
  const ix = state.index, defs = runDefs(), w = defs.worlds.find((d) => d.id === state.world) || {};
  const world = w.name, scenario = (defs.scenarios.find((d) => d.id === state.scenario) || {}).name;
  const like = ix.runs.filter((r) => r.wall_ms && !r.branch && (r.intake || null) === (w.intake || null) && r.world === world && r.llm === state.llm && r.n === state.n), same = like.filter((r) => (days ? String(r.days || [1]) === String(days) : r.scenario === scenario));
  const ms = (same.length ? same : like).map((r) => r.wall_ms).sort((a, b) => a - b), mid = ms.length >> 1;
  return ms.length ? (ms.length % 2 ? ms[mid] : (ms[mid - 1] + ms[mid]) / 2) : null;
}
/** 次の Run のまとまり。流している間、Run は同じ場所で「止める」になる */
function renderNext() {
  intake.chrome();
  const elsewhere = jobRunning() && state.job.kind === 'run' && !!runEntry(state.job.run_id) && !intake.has(state.job.run_id);
  document.querySelector('.next-run').hidden = intake.flow() && !elsewhere;
  const st = state.mode === 'studio', busy = runBusy(), defs = runDefs();
  const can = !busy && !jobRunning() && (st ? state.world && state.scenario : defs.worlds.length && defs.scenarios.length);
  if (busy !== state.busy) { state.busy = busy; state.swapAt = performance.now(); }
  // 結果を見るタブでは、次の Run の設定を出さない（見ている結果の条件と読まれる）。設定は Run を押して開く窓に出す
  document.querySelectorAll('.next-run>:not(#btnRun)').forEach((e) => { e.hidden = !st; });
  const est = $('runEst'), ms = st && can ? usualWall() : null;
  est.hidden = ms == null;
  if (ms != null) est.innerHTML = si('i-wait', '', '目安の時間') + '約 ' + (ms < MIN ? Math.max(1, Math.round(ms / 1000)) + ' 秒' : small() ? Math.round(ms / MIN) + ' 分' : minTxt(ms / MIN));
  const b = $('btnRun');
  b.className = busy ? 'btn' : 'btn-primary';
  b.disabled = !busy && !can;
  // 止まるのを待つ間もフォーカスを失わないように、disabled にはしない
  b.setAttribute('aria-disabled', String(b.disabled || state.starting || !!(busy && state.job.stopping)));
  b.title = busy ? '' : st ? '選択中の World × Scenario を N 回実行' : '次の Run の設定を開く';
  if (st || busy) b.removeAttribute('aria-haspopup'); else b.setAttribute('aria-haspopup', 'dialog');
  b.querySelector('use').setAttribute('href', busy ? '#i-stop' : '#i-play');
  $('runLabel').textContent = busy ? '止める' : 'Run';
}

function jobProgressText(j) {
  if (!j) return '';
  const tr = (j.progress && j.progress.trials) || [];
  if (j.kind === 'run') return (j.run_id || '') + ' · ' + (tr.length ? tr.map((t) => '#' + t.trial + ' ' + t.steps + '手' + (t.done && t.stop_reason !== 'aborted' ? ' 完了' : '')).join(' · ') : '立ち上げ中');
  if (j.kind === 'intake') { const x = state.index && state.index.intakes.find((y) => y.name === j.intake); return x ? intake.titleOf(x) + (x.read < x.total ? ' · ' + x.read + ' / ' + x.total : '') : ''; }
  return j.label || '';
}

function renderCtx() {
  const el = $('ctxName');
  const j = state.job;
  if (j && j.status === 'running' && !(j.kind === 'intake' && intake.on() && j.intake === state.intake) && !(intake.flow() && (j.kind === 'analyze' ? j.run_id === state.runId : j.kind === 'intake' && j.intake === state.intake))) { el.innerHTML = si('i-runs', 'c-keep') + '<span class="ctx-t">' + esc(jobProgressText(j)) + '</span>'; el.title = (j.log_tail || []).join('\n'); return; }
  if (state.jobMsg) { el.innerHTML = si('i-err', 'c-over') + '<span class="ctx-t">' + esc(state.jobMsg.text) + '</span>'; el.title = state.jobMsg.title || ''; return; }
  el.title = '';
  if (intake.on()) { el.innerHTML = intake.title() ? '<span class="ctx-t">' + esc(intake.title()) + '</span>' : ''; return; }
  // 見ている記録を何回流したものかは、記録の名前のすぐ後に出す
  const nOf = (id) => {
    const r = runEntry(id), rv = runCache.get(id), days = (r && r.days && r.days.length) || 0;
    if (!r || !r.n) return '';
    if (days > 1) return '（' + days + ' 日' + (r.n === days ? '' : '・' + r.n + ' 回') + '）';
    return '（' + (issueView(rv).issues.every((is) => ofAllRuns(rv, is)) ? ranOf(rv) + ' ' : '') + r.n + ' 回）';
  };
  if (state.mode === 'compare') el.innerHTML = [state.cmpA, state.cmpB].map((id) => '<span class="ctx-t">' + esc(id || '—') + '</span><span class="ctx-n">' + nOf(id) + '</span>').join('<span class="ctx-n">/</span>');
  else if (state.runId) {
    const r = runEntry(state.runId); const b = r && r.branch;
    el.innerHTML = '<span class="ctx-t">' + esc((r && r.world ? r.world + ' / ' : '') + state.runId) + '</span><span class="ctx-n">' + nOf(state.runId) + '</span>' + (b ? '<span class="ctx-t">' + esc('← ' + b.parent_run_id + (b.virtual_t ? ' @' + b.virtual_t.slice(0, 5) : '')) + '</span>' : '');
  }
  else el.textContent = '';
}

function runMeta(r) {
  if (r.running) return '<span class="meta">' + si('i-runs', 'c-keep', '実行中') + '</span>';
  if (r.stopped) return '<span class="meta">N=' + r.n + si('i-stop', '', '途中で止めた') + '</span>';
  if (r.issues != null) return '<span class="meta">' + si('k-find', '', 'つまずき') + r.issues + '</span>';
  if (r.clusters == null) return '<span class="meta"></span>';
  const ic = r.clusters_high > 0 ? si('i-err', 'c-over', '再現率 2/3 以上の摩擦あり') : r.clusters > 0 ? si('i-warn', 'c-hot', '摩擦あり') : '';
  return '<span class="meta">' + ic + '</span>';
}

/** 職場の 1 日の名前。長い時は職場の名だけを縮め、何日目かはいつも出す */
const dayName = (label) => { const m = /^(.+)(（\d+ つ目の 1 日）)$/.exec(label) || [0, label]; return '<span class="nm">' + esc(m[1]) + '</span>' + (m[2] ? '<span class="dn">' + m[2] + '</span>' : ''); };

function renderBrowser() {
  const ix = state.index || { worlds: [], scenarios: [], runs: [], intakes: [] }, making = intake.on();
  [['worlds', 'grpWorlds'], ['scenarios', 'grpScenarios'], ['runs', 'grpRuns']].forEach(([f, id]) => { $(id).hidden = state.filter !== null && state.filter !== f; });
  document.querySelectorAll('#railFilters [data-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.filter === state.filter)));
  $('app').classList.toggle('no-browser', !state.browserOpen);
  $('btnBrowser').setAttribute('aria-pressed', String(state.browserOpen));
  const days = state.world || !state.intake ? scenariosFor(state.world).filter((s) => s.intake) : [];
  $('btnNew').hidden = intake.isNew();
  $('cntWorlds').textContent = ix.intakes.length + ix.worlds.length;
  $('cntScenarios').textContent = days.length + ix.scenarios.length;
  $('cntRuns').textContent = ix.runs.length;
  const defSel = state.sel[state.mode] && state.sel[state.mode].kind === 'def' ? state.sel[state.mode] : null;
  $('listWorlds').innerHTML = ix.intakes.map((x) => {
    const id = intake.idOf(x.name), part = ['running', 'stopped', 'failed'].includes(x.state) && x.read < x.total;
    return '<button type="button" class="item" data-world="' + esc(id) + '" aria-current="' + (making ? x.name === state.intake : id === state.world) + '" title="' + esc(intake.titleOf(x)) + '"><span class="nm">' + esc(intake.titleOf(x)) + '</span>' + (part ? '<span class="meta"><span class="bar" role="img" aria-label="' + x.read + ' / ' + x.total + '"><i style="transform:scaleX(' + (x.read / x.total).toFixed(3) + ')"></i></span></span>' : '') + '</button>';
  }).join('') + ix.worlds.map((w) =>
    '<button type="button" class="item" data-world="' + esc(w.id) + '" aria-current="' + (w.id === state.world) + '" title="' + esc(w.name + (w.description ? ' — ' + w.description : '')) + '"><span class="nm">' + esc(w.id) + '</span></button>').join('') || '<div class="grp-empty">worlds/ に無い</div>';
  $('listScenarios').innerHTML = days.map((s) =>
    '<button type="button" class="item" data-scenario="' + esc(s.id) + '" aria-current="' + (s.id === state.scenario) + '" title="' + esc(s.label) + '">' + dayName(s.label) + '</button>').join('') + ix.scenarios.map((s) =>
    '<button type="button" class="item" data-scenario="' + esc(s.id) + '" aria-current="' + (s.id === state.scenario) + '" title="' + esc(s.name + (s.description ? ' — ' + s.description : '')) + '"><span class="nm">' + esc(s.id) + '</span></button>').join('') || '<div class="grp-empty">scenarios/ に無い</div>';
  $('listRuns').innerHTML = runOrder(ix.runs).map(({ r, depth }) => {
    const b = r.branch;
    const bTip = b ? '分岐: 親 ' + b.parent_run_id + (b.parent_trial != null ? ' #' + b.parent_trial : '') + ' · Checkpoint ' + (b.checkpoint_id || '?') + ' · ' + (b.virtual_t || '') : null;
    const tip = [bTip, r.world, r.scenario, r.kind === 'trial' ? '1 試行' : 'N=' + r.n, r.analyzed ? '分析済み' : '未分析', r.checkpoints ? 'Checkpoint ' + r.checkpoints + ' 個' : null,
      r.desktop_ops ? 'デスクトップ操作 ' + r.desktop_ops + ' 件' : null, r.cost_usd != null ? '$' + r.cost_usd : null].filter(Boolean).join(' · ');
    return '<button type="button" class="item' + (depth ? ' child d' + depth : '') + '" data-run="' + esc(r.id) + '" aria-current="' + (r.id === state.runId && !making) + '" title="' + esc(tip) + '">' +
      (depth ? si('i-branch', 'c-keep br', '分岐') : '') + '<span class="nm">' + esc(r.id) + '</span>' +
      (b && b.virtual_t ? '<span class="at">@' + esc(b.virtual_t.slice(0, 5)) + '</span>' : '') + runMeta(r) + '</button>';
  }).join('') || '<div class="grp-empty">runs/ に無い</div>';
  void defSel;
}

/* 分岐の Run は、親の Run（一覧にあれば）の直後に 1 段下げて並べる。親が一覧に無ければ普通の Run として出す */
function runOrder(runs) {
  const byId = new Map(runs.map((r) => [r.id, r]));
  const kids = new Map();
  const roots = [];
  for (const r of runs) {
    const p = r.branch ? byId.get(r.branch.parent_run_id) : null;
    if (p && p.id !== r.id) { if (!kids.has(p.id)) kids.set(p.id, []); kids.get(p.id).push(r); } else roots.push(r);
  }
  const out = [];
  const seen = new Set();
  const walk = (r, depth) => {
    if (seen.has(r.id)) return;
    seen.add(r.id);
    out.push({ r, depth });
    (kids.get(r.id) || []).forEach((k) => walk(k, Math.min(depth + 1, 3)));
  };
  roots.forEach((r) => walk(r, 0));
  runs.forEach((r) => walk(r, 0)); // 親子が輪になっていて、根から届かないもの
  return out;
}

/* ================= 課題と 1 日の線（Analyze・Compare・Studio で同じもの） ================= */
const MIN = 60000, HOUR = 60 * MIN;
const NO_ISSUES = { issues: [], rules: [], days: [] };
const issueView = (rv) => (rv && rv.analysis && rv.analysis.issues) || NO_ISSUES;
const issueById = (rv, id) => issueView(rv).issues.find((x) => x.id === id) || null;
const dayOf = (rv, trial, actor) => issueView(rv).days.find((d) => d.trial === trial && d.actor === actor) || null;
const ISSUE_KIND = { effort: ['手間', 'k-effort'], strain: ['疲れ', 'k-strain'], doubt: ['迷い', 'k-doubt'], gap: ['行き違い', 'k-gap'], app: ['アプリ', 'i-window'] };
/** どこで見つけた課題か。資料から作った職場の Run だけにある */
const SEEN = { run: [['i-play'], '動かして'], both: [['i-play', 'i-doc'], '両方'], paper: [['i-doc'], '資料に'], elsewhere: [['i-world'], 'よそで'] };
const seenIcons = (s) => SEEN[s][0].map((i) => si(i, '')).join('');
const seenMark = (s) => '<span class="or" role="img" aria-label="' + SEEN[s][1] + '">' + (s === 'paper' ? '<span></span>' : '') + seenIcons(s) + '</span>';
/** 課題が上に立っている推測。前の版では文字だけの並び */
const guessesOf = (is) => (is.guess || []).map((g) => (typeof g === 'string' ? { text: g } : g));
const guessMark = (is) => (is.guess && is.guess.length ? intake.mk('g') : '');
/** 資料に書いてあるだけで、動かした記録には無い課題 */
const onPaper = (is) => !!(is.paper && is.paper.length) && !is.refs.length;
const kindIcon = (k) => si(ISSUE_KIND[k][1], 'k-' + k, ISSUE_KIND[k][0]);
/** 種類。印と言葉を、いつも同じ幅の欄に並べる */
const kindTag = (k) => '<span class="kd">' + si(ISSUE_KIND[k][1], 'k-' + k) + '<span>' + ISSUE_KIND[k][0] + '</span></span>';
const ACT = { read: ['読む', 'i-eye'], type: ['書く', 'i-type'], copy: ['書き写す', 'i-copy'], find: ['探す', 'k-find'], think: ['考える', 'k-think'], operate: ['操作する', 'i-click'], speak: ['話す', 'i-say'], wait: ['待つ', 'i-wait'], away: ['席を離れる', 'k-walk'], rest: ['休み', 'k-cup'] };
const PLACE_ICON = { file: 'i-doc', mail: 'i-mail', app: 'i-window', voice: 'i-say' };
const minTxt = (v) => { const m = Math.round(v), h = Math.floor(m / 60); return h ? h + ' 時間' + (m % 60 ? ' ' + (m % 60) + ' 分' : '') : m + ' 分'; };
/** 根拠の絵に出す時間。1 分に満たない・測れていないときは出さない */
const spentTxt = (v) => (v >= 1 ? minTxt(v) : '');
/** 困る大きさ: 何の大きさかはアイコン、値は文字 */
const SIZE_ICON = { copy: 'i-copy', type: 'i-type', find: 'k-find', read: 'i-eye', wait: 'i-wait', away: 'k-walk', interrupt: 'i-event', due: 'i-flag', late: 'k-late', stretch: 'i-wait', ways: 'k-doubt', unseen: 'k-eyeoff', told: 'i-doc', asked: 'i-say', blocked: 'i-err' };
/** 相手が最後まで開かなかった連絡（seen が null）の言い方。欄が無い連絡（開かずに返事をした・見たかどうかが記録に無い）は、どちらとも言わない */
const unseenTxt = (m) => (m && m.place === 'voice' ? '届いていない' : '開いていない');
const sizeTxt = ({ size: { of, value, unit }, n, evidence: e }, u = ' 回') => (of === 'unseen' ? unseenTxt(e && e.type === 'messages' && e.list.find((m) => m.seen === null)) : unit === 'trials' ? n + u + '中 ' + value + u : unit === 'min' ? minTxt(value) : unit === 'min_per_day' ? minTxt(value) + '/日' : unit === 'ways' ? value + ' 通り' : value + (of === 'due' ? ' つ' : ' 回'));
/** 何の大きさか。数字は、いつも「印・この言葉・数」の順に並べる。言葉だけで分かるもの（開いていない）には付けない */
const SIZE_WORD = { copy: '写す', type: '書く', find: '探す', read: '読む', wait: '待つ', away: '席を立つ', interrupt: '割り込み', due: '締め切り', late: '18 時過ぎ', stretch: '休みなし', ways: '読み方', told: 'かかる', asked: '聞かれる' };
const withWord = (word, text, trials = false) => {
  const verb = trials && word === '同じ 1 日を' ? '<span class="sr">動かした</span>' : '';
  return '<span class="sz">' + (word ? '<span class="wd">' + word + '</span>' + verb + ' ' : '') + '<span class="nu">' + esc(text) + '</span>' + (trials ? '<span class="sr">で発生。</span>' : '') + '</span>';
};
/** 違う 1 日が、いくつあるか。1 日の番号の無い Run では 0 */
const daysIn = (rv) => new Set(((rv && rv.trials) || []).map((t) => t.day).filter(Boolean)).size;
/** n が、違う 1 日をまたいだ数か */
const acrossDays = (rv, n) => daysIn(rv) > 1 && n === rv.trials.length;
/** 数え方。違う 1 日を 1 回ずつなら「日」、ほかは「回」 */
const unitOf = (rv, n) => (acrossDays(rv, n) && daysIn(rv) === n ? ' 日' : ' 回');
/** 何の 3 回か。人の 1 日を記録した Run は、同じ 1 日を動かした回数 */
const ranOf = (rv, n) => (issueView(rv).days.length && !acrossDays(rv, n) ? '同じ 1 日を' : '動かした');
/** 課題の回数が、Run の全部の回を数えたものか。1 日が複数ある Run では、その 1 日を動かした回だけを数える */
const ofAllRuns = (rv, is) => is.n === rv.analysis.aggregate.n;
/** 動かした回を、1 回 1 つの面で左から順に並べ、起きた回の面を濃くする。何回目かが言えないときは、左から数だけ濃くする */
const runsHtml = (rv, is) => '<span class="runs' + (is.n > 5 ? ' many' : '') + '" aria-hidden="true">' + Array.from({ length: is.n }, (_, i) => '<i' + ((ofAllRuns(rv, is) ? is.trials.includes(i + 1) : i < is.trials.length) ? ' class="on"' : '') + '></i>').join('') + '</span>';
const sizeHtml = (rv, is, text) => (is.size.unit === 'trials' ? runsHtml(rv, is) + withWord(ranOf(rv, is.n), text || sizeTxt(is, unitOf(rv, is.n)), true) : si(SIZE_ICON[is.size.of], '') + withWord(SIZE_WORD[is.size.of], text || sizeTxt(is)));
/** 記録の id から人を引く。職場の外の人や部署は、書いてある名前のまま */
const personOf = (rv, id) => ((rv && rv.people) || []).find((p) => p.id === id) || { id, name: id, role: '' };
/** 記録の値の中の人の id を名前にする。並びの中の id も替え、ほかの値はそのまま */
const named = (rv, v) => (typeof v === 'string' ? personOf(rv, v).name : Array.isArray(v) ? v.map((x) => named(rv, x)) : v);
const whoHtml = (rv, id) => si('i-person', '') + '<span>' + esc(personOf(rv, id).name) + '</span>';
/** 人の役目。困っている人と聞く相手を、名前の前の印と言葉で分ける。一覧の行は印だけ */
const ROLE = { hurt: ['k-hurt', '困っている人'], ask: ['k-askto', '聞く相手'] };
const roleSuffix = (role) => role ? '（' + role + '）' : '';
const roleHead = (role, nameHtml) => '<svg class="i" aria-hidden="true"><use href="#' + ROLE[role][0] + '"/></svg><span class="rl-w">' + ROLE[role][1] + '</span><span class="nw">' + nameHtml + '</span>';
const hurtHtml = (rv, id) => si(ROLE.hurt[0], '', ROLE.hurt[1]) + '<span>' + esc(personOf(rv, id).name) + '</span>';
const whoHead = (rv, id, list = false) => {
  const p = personOf(rv, id), name = esc(p.name), role = roleSuffix(p.role);
  const who = (list ? '<b>' + name + '</b>' : name) + (role ? '<small>' + esc(role) + '</small>' : '');
  return list ? '<span class="to">' + si(ROLE.ask[0], '') + '<span>' + ROLE.ask[1] + ' ' + who + '</span></span>'
    : '<div class="who-h">' + roleHead('ask', who) + '</div>';
};
/** 同じ人への同じ問いは 1 つだけ */
const once = (asks) => asks.filter((a, i) => asks.findIndex((b) => b.to === a.to && b.text === a.text) === i);
const askGroups = (asks) => [...asks.reduce((g, a) => g.set(a.to, [...(g.get(a.to) || []), a]), new Map())];

const inSpan = (t, from, to) => ((t - from) / (to - from)) * 100;
/** 疲れの線。1 が疲れの無い状態。高さはどの Run でも同じ目盛りにする */
const STRAIN_TOP = 1.4, STRAIN_HIGH = 1.2;
function strainSvg(day, from, to) {
  const pts = day.strain.filter((p) => p.t >= from && p.t <= to);
  if (pts.length < 2) return '';
  const line = (ps) => 'M' + ps.map((p) => inSpan(p.t, from, to).toFixed(2) + ' ' + (17 - clamp((p.v - 1) / (STRAIN_TOP - 1), 0, 1) * 15).toFixed(2)).join('L');
  // 高い所だけ色を替える。境目は、線の途中でもちょうどの高さで切る
  const high = [];
  pts.forEach((p, i) => {
    const q = pts[i - 1], up = p.v > STRAIN_HIGH, was = !!q && q.v > STRAIN_HIGH;
    const cut = q && up !== was ? { t: q.t + (p.t - q.t) * ((STRAIN_HIGH - q.v) / (p.v - q.v)), v: STRAIN_HIGH } : null;
    if (up && !was) high.push(cut ? [cut, p] : [p]);
    else if (up) high[high.length - 1].push(p);
    else if (cut) high[high.length - 1].push(cut);
  });
  return '<svg class="strain" viewBox="0 0 100 18" preserveAspectRatio="none" aria-hidden="true"><path d="' + line(pts) + '"/>' + high.map((h) => '<path class="hi" d="' + line(h) + '"/>').join('') + '</svg>';
}
/** 割り込みと締め切りの印 */
function upsHtml(day, from, to, withTime) {
  return day.interrupts.map((t) => ['i-event', 'c-hot', '割り込み', t]).concat(day.dues.map((t) => ['i-flag', 'c-over', '締め切り', t])).filter((u) => u[3] >= from && u[3] <= to).sort((a, b) => a[3] - b[3])
    .map(([ic, c, name, t], i) => '<span class="up" style="left:' + inSpan(t, from, to).toFixed(2) + '%;--i:' + i + '" title="' + name + ' ' + fmtM(t) + '">' + si(ic, c, name + ' ' + fmtM(t)) + (withTime && ic === 'i-flag' ? fmtM(t) : '') + '</span>').join('');
}
const restHtml = (day, from, to) => day.acts.filter((a) => a.act === 'rest' && a.to > from && a.from < to).map((a) => {
  const l = inSpan(Math.max(from, a.from), from, to), r = inSpan(Math.min(to, a.to), from, to);
  return '<span class="rest" style="left:' + l.toFixed(2) + '%;width:' + (r - l).toFixed(2) + '%" title="' + fmtM(a.from) + '–' + fmtM(a.to) + ' 休み">' + si(ACT.rest[1], '', '休み') + '</span>';
}).join('');
/** 手の無い、席を離れていた間（Studio の行）。手の間が空いて見える所の理由になる */
const awayHtml = (day, pxOf) => day.acts.filter((a) => a.act === 'away' && !a.steps.length).map((a) => {
  const w = Math.max(2, pxOf(a.to) - pxOf(a.from) - 2), name = a.title || ACT.away[0];
  return '<span class="clip idle' + sizeClass(w) + '" style="left:' + pxOf(a.from).toFixed(1) + 'px;width:' + w.toFixed(1) + 'px" title="' + esc(fmtM(a.from) + '–' + fmtM(a.to) + ' ' + ACT.away[0] + (a.title ? ' · ' + a.title : '')) + '">' + (w < 20 ? '' : si(ACT.away[1], 'k')) + '<span class="lbl">' + esc(name) + '</span></span>';
}).join('');
const sizeClass = (w) => (w < 20 ? ' tiny' : w < 34 ? ' xs' : w < 66 ? ' sm' : '');
/** 目盛りの間隔。1 時間より細かくするのは、短い 1 日で、間が十分に空くときだけ */
const tickOf = (from, to, w) => { const px = (s) => (w * s) / (to - from); return [10 * MIN, 30 * MIN].find((s) => px(s) >= 72) || [HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR].find((s) => px(s) >= 44) || 12 * HOUR; };
function gridHtml(from, to, w) {
  const unit = Math.min(tickOf(from, to, w), HOUR / 2);
  let h = '';
  for (let t = Math.ceil(from / unit) * unit; t <= to; t += unit) h += '<span class="gl ' + (t % HOUR ? 'g-sub' : 'g-beat') + '" style="left:' + inSpan(t, from, to).toFixed(2) + '%"></span>';
  return h;
}
function rulerHtml(from, to, w) {
  const step = tickOf(from, to, w);
  let h = '';
  for (let t = Math.ceil(from / step) * step; t <= to; t += step) h += '<span class="rl' + (t === from ? ' first' : t === to ? ' last' : '') + '" style="left:' + inSpan(t, from, to).toFixed(2) + '%">' + fmtM(t) + '</span>';
  return '<div class="ruler">' + h + '</div>';
}
/** 名前が全部入るか、切れても 8 文字は読める幅か。31 は、印と左右の余白 */
const nameFits = (name, px) => px - 31 >= Math.min(8, [...name].reduce((n, x) => n + (x.charCodeAt(0) < 256 ? 0.6 : 1), 0)) * 12;
/** 1 人の 1 日を 1 本で描く（根拠と比較。Studio の行は renderStudio が手ごとに描く） */
function dayLane(day, from, to, w, ups) {
  const clips = day.acts.filter((a) => a.act !== 'rest' && a.to > from && a.from < to).map((a) => {
    const l = inSpan(Math.max(from, a.from), from, to), r = inSpan(Math.min(to, a.to), from, to), px = ((r - l) / 100) * w, name = a.title || ACT[a.act][0];
    return '<span class="clip' + (a.act === 'wait' ? ' idle' : '') + (sizeClass(px) || (nameFits(name, px) ? '' : ' sm')) + '" style="left:' + l.toFixed(2) + '%;width:max(2px,calc(' + (r - l).toFixed(2) + '% - 2px))" title="' + esc(fmtM(a.from) + '–' + fmtM(a.to) + ' ' + ACT[a.act][0] + (a.title ? ' · ' + a.title : '')) + '">' + (px < 20 ? '' : si(ACT[a.act][1], 'k k-' + a.act)) + '<span class="lbl">' + esc(name) + '</span></span>';
  }).join('');
  return '<div class="lane dl">' + gridHtml(from, to, w) + clips + restHtml(day, from, to) + strainSvg(day, from, to) + (ups ? upsHtml(day, from, to) : '') + '</div>';
}

/** 締め切りのある仕事の名前。1 つずつ線を引いて、締め切りの線に集める。広く空いている側に並べる */
function jobsHtml(cases, dues, from, to) {
  // 名前の前に、送った人の行が付いていることがある。名前は最後の行
  const names = (cases || []).map((c) => String(c).trim().split('\n').pop().trim()).filter(Boolean);
  if (!names.length) return '';
  const a = inSpan(Math.min(...dues), from, to), b = inSpan(Math.max(...dues), from, to), left = b >= 100 - a;
  // 締め切りが何本もあれば、線は全部にかける。そうすると名前の入る幅が残らないときは、近い 1 本までにする
  const near = left ? (a >= 40 ? a : b) : 100 - b >= 40 ? b : a, far = left ? b : a;
  const nm = left ? 'margin-right:calc(' + (100 - near).toFixed(2) + '% + 28px)' : 'margin-left:calc(' + near.toFixed(2) + '% + 28px)';
  const ln = left ? 'left:calc(' + near.toFixed(2) + '% - 22px);right:' + (100 - far).toFixed(2) + '%' : 'left:' + far.toFixed(2) + '%;right:calc(' + (100 - near).toFixed(2) + '% - 22px)';
  return '<div class="jobs' + (left ? '' : ' to-r') + '" role="list" aria-label="締め切りのある仕事">' + names.map((n) => '<div class="job" role="listitem"><span class="nm" style="' + nm + '" title="' + esc(n) + '">' + esc(n) + '</span><i style="' + ln + '"></i></div>').join('') + '</div>';
}

/* --- 根拠の絵。Evidence の種類ごとに 1 つ --- */
const figTop = (rv, id, size) => '<div class="fig-top">' + roleHead('hurt', esc(personOf(rv, id).name)) + '<span class="big">' + size + '</span></div>';
/** 絵の右上の大きさ。1 分に満たない時間は出さない */
const figSize = (rv, is, text) => (text || !/^min/.test(is.size.unit) || spentTxt(is.size.value) ? sizeHtml(rv, is, text) : '');
/** 書類の絵から開く書類。絵の中の順 */
const docsOf = (e) => (e && e.type === 'docs' ? e.sources.concat(e.outputs.map((o) => o.doc)) : []);
/** 決め手の言葉（words の範囲）に印を付けた文。from は、出し始める位置 */
const marked = (text, words, from) => { let at = from || 0, h = ''; for (const [a, b] of (words || []).slice().sort((x, y) => x[0] - y[0])) if (b > at) { h += esc(text.slice(at, a)) + '<mark>' + esc(text.slice(Math.max(at, a), b)) + '</mark>'; at = b; } return h + esc(text.slice(at)); };
/** 根拠の文が、迷いを調べた決まりの文書の中の文なら、その文書 */
const ruleOf = (rv, e) => (e && e.type === 'source' && issueView(rv).rules.find((r) => r.doc === e.doc && r.clauses.some((c) => c.id === e.at))) || null;
/** どの絵で描くか。席を立つ課題は、数えた回が分かれば、引用よりも 1 日の帯で見せる */
const figOf = (rv, is) => {
  const e = is.evidence;
  return !e || !FIG[e.type] ? '' : is.size.of === 'away' && is.counted && is.counted.length && dayOf(rv, e.trial, is.actor) ? 'trips' : e.type;
};
/* 記録に無いと確かめたこと（lacks）。書類や連絡の文ではないので、枠の外に出す。欄の無い、前の版の分析では、文の中にある */
const lineHtml = (icon, main, more) => '<div class="lk">' + icon + '<b>' + esc(main) + '</b>' + (more ? '<span>' + esc(more) + '</span>' : '') + '</div>';
/** 「無い」ことの言い方。[無いこと, いつの話か]。src/core/human.ts の lackParts と同じ */
const lackParts = (l, name) => {
  if (l.of === 'word') return ['「' + l.word + '」が無い', ''];
  const till = l.before ? '「' + l.before + '」を書く' : '';
  if (l.of === 'send') return [(l.word ? '「' + l.word + '」の' : '') + '連絡なし', till && till + '前'];
  return [name(l.who) + 'は' + (l.after ? '、' + (l.after === 'write' ? '書いた' : '書き直した') + '後' + (till && '、' + till + 'まで') + 'に' : till && '、' + till + '前に') + '開いていない', ''];
};
/** 人から人への連絡が無かったこと。2 人の間の、届いていない線で見せる */
const noContact = (rv, l) => {
  const one = (id) => '<span class="pn">' + si('i-person', '') + '<span>' + esc(personOf(rv, id).name) + '</span></span>';
  return lineHtml(one(l.from) + '<svg class="ln" viewBox="0 0 72 12" aria-hidden="true"><path d="M1 6h24M47 6h23' + (l.both ? '' : 'M65.5 2L70 6l-4.5 4') + '"/><path class="x" d="M31.5 1.5l9 9M40.5 1.5l-9 9"/></svg>' + one(l.to), ...lackParts(l));
};
/** その物についての「無い」こと */
const notThere = (rv, l, more) => lineHtml(si(l.of === 'word' ? 'i-close' : 'k-eyeoff', 'c-over'), lackParts(l, (id) => personOf(rv, id).name)[0], more);
const lacksOf = (x, send) => (x.lacks || []).filter((l) => (l.of === 'send') === send);
/** 絵の下に出す、無かった連絡。2 つの物に付いていても 1 回だけ */
const noContacts = (rv, xs) => [...new Set(xs.flatMap((x) => lacksOf(x, true).map((l) => noContact(rv, l))))].join('');
const FIG = {
  docs(rv, is, e) {
    // 引用は 1 つの物に 3 つまで。それより多いのは中身の並びなので、物が 3 つ以上並ぶときは初めの 2 つだけ出す（残りは押すと見える）
    const n = e.sources.length, some = (d) => d.fields.slice(0, d.fields.length > 3 && Math.max(n, e.outputs.length) > 2 ? 2 : 4), sum = spentTxt(e.outputs.reduce((s, o) => s + o.min, 0));
    // 矢印の分は、どれも右上の大きさに入っている量のときだけ、右上と同じ言葉で出す。何の量かを持たない、前の版の分析では出さない
    const same = e.outputs.every((o) => o.of === is.size.of);
    // 書いた人が困っている人と別なら、書いた物の上に名前を出す
    const by = is.actor && e.actor !== is.actor && e.outputs.length;
    const card = (d, at, i) => {
      const h = '<button type="button" class="card" data-doc="' + at + '" title="' + esc(d.title) + '"><span class="cd-h">' + si(PLACE_ICON[d.place], '') + '<span>' + esc(d.title) + '</span></span>' +
      some(d).map((f, j) => '<span class="fld' + (i < 0 ? '' : ' mv') + '" style="--i:' + i + ';--j:' + j + '">' + marked(f.text, f.words) + '</span>').join('') + '</button>', low = lacksOf(d, false).map((l) => notThere(rv, l)).join('');
      return low ? '<div class="cl">' + h + low + '</div>' : h;
    };
    const line = '<svg class="ln" viewBox="0 0 48 10" aria-hidden="true"><path d="M1 5h45M41.5 1L46 5l-4.5 4"/></svg>';
    return figTop(rv, is.actor || e.actor, figSize(rv, is, /^min/.test(is.size.unit) && n && e.times > 1 ? (sum ? sum + ' × ' : '') + e.times + ' 件' : '')) + '<div class="cards">' + (n ? '<div class="srcs">' + e.sources.map((d, i) => card(d, i, -1)).join('') + '</div>' : '') +
      '<div class="outs">' + (by ? '<div class="out by"><span class="hop"></span>' + whoHtml(rv, e.actor) + '</div>' : '') + e.outputs.map((o, i) => '<div class="out"><span class="hop mv" style="--i:' + i + '">' + si(ACT[o.act][1], 'k-' + is.kind, ACT[o.act][0]) + line + (same && o.min >= 1 ? withWord(SIZE_WORD[is.size.of], Math.round(o.min) + ' 分') : '') + '</span>' + card(o.doc, n + i, i) + '</div>').join('') + '</div></div>' + noContacts(rv, docsOf(e));
  },
  messages(rv, is, e, w) {
    // 両端の人の外側に、時刻の入る幅（72px）を残す
    const cols = e.people, W = Math.min(w, 640), font = w < 520 ? 11 : 12.4, side = Math.min(50, Math.max(50 / cols.length, (72 / W) * 100));
    const X = (id) => (cols.length > 1 ? side + (cols.indexOf(id) / (cols.length - 1)) * (100 - 2 * side) : 50), gap = cols.length > 1 ? Math.min(2 * side, (100 - 2 * side) / (cols.length - 1)) : 100;
    // 言葉は矢印の真ん中に置き、枠からはみ出す分だけ内へ寄せる。枠より長い文は折り返す
    const mid = (text, a, b, max, pad) => { const half = Math.min(max / 2, (Math.max(...text.split('\n').map((l) => l.length)) * font + pad) / 2); return clamp(((a + b) / 200) * W, half, W - half).toFixed(0); };
    const rows = e.list.map((m, i) => {
      if (m.own) return '<div class="mr own" style="--i:' + i + '"><span class="clip" style="left:' + mid(m.text, X(m.own), X(m.own), Math.min(W, 320), 80) + 'px">' + si((ACT[m.act] || ACT.operate)[1], 'k') + '<span class="tnum">' + fmtM(m.at) + '</span><span class="lbl">' + marked(m.text, m.words) + '</span></span></div>';
      const a = X(m.from), b = X(m.to), miss = m.seen === null, known = m.seen !== undefined, right = b > a, end = miss ? a + (b - a) * 0.55 : b;
      // 送った時刻と見た時刻は、1 本の線の両端に置く（同じ連絡の 2 つの時刻だと分かるように）。線は時刻の所まで届かせる
      const far = miss || !known ? 0 : 8, from = personOf(rv, m.from).name, to = personOf(rv, m.to).name;
      return '<div class="mr' + (miss ? ' miss' : '') + '" role="group" aria-label="' + esc(from + 'が ' + fmtM(m.at) + ' に' + (known ? '送り、' + to + (miss ? (m.place === 'voice' ? 'に' : 'は') + unseenTxt(m) : 'が ' + fmtM(m.seen) + ' に見た') : to + 'へ送った')) + '" style="--i:' + i + '"><div class="tx" style="left:' + mid(m.text, a, b, W, 16) + 'px"><span>' + marked(m.text, m.words) + '</span></div><div class="wire">' +
        '<div class="end sent' + (right ? ' to-l' : '') + '" style="left:' + a + '%" title="送った">' + fmtM(m.at) + '</div>' +
        '<div class="bar" style="left:calc(' + Math.min(a, end) + '% - ' + (right ? 8 : far) + 'px);width:calc(' + Math.abs(end - a) + '% + ' + (8 + far) + 'px);--o:' + (right ? '0%' : '100%') + '"></div><div class="env" style="--x0:' + a + '%;left:calc(' + end + '% ' + (right ? '- 14px' : '+ 14px') + ')">' + si(PLACE_ICON[m.place], '') + '</div>' +
        (known ? '<div class="end' + (right ? '' : ' to-l') + '" style="left:' + b + '%">' + (miss ? si('k-eyeoff', 'c-over', unseenTxt(m)) : si('i-eye', 'c-keep', '見た') + '<span>' + fmtM(m.seen) + '</span>') + '</div>' : '') + '</div></div>';
    }).join('');
    return (is.actor ? figTop(rv, is.actor, spentTxt(e.wait_min) ? si('i-wait', '') + withWord(SIZE_WORD.wait, spentTxt(e.wait_min)) : figSize(rv, is)) : '') + '<div class="mq">' + cols.map((c) => '<span class="life" style="left:' + X(c) + '%"></span><span class="pp" style="left:' + X(c) + '%;max-width:' + gap + '%" title="' + esc(personOf(rv, c).name) + '"><svg class="i" aria-hidden="true"><use href="#' + (c === is.actor ? ROLE.hurt[0] : 'i-person') + '"/></svg><span>' + esc(personOf(rv, c).name) + '</span></span>').join('') + rows + '</div>' +
      // 開いていない連絡は、線の先にもう出ている
      e.list.map((m) => lacksOf(m, false).filter((l) => !(l.of === 'open' && m.seen === null && !l.before)).map((l) => notThere(rv, l, '「' + trunc(m.text.split('\n')[0], 24) + '」')).join('')).join('') + noContacts(rv, e.list);
  },
  day(rv, is, e, w) {
    const line = dayOf(rv, e.trial, e.actor);
    if (!line) return '';
    // 割り込みの印は、課題の数に数えた所だけ。数えた所を持たない、前の版の分析では出さない
    const day = { ...line, interrupts: is.size.of === 'interrupt' ? (is.counted || []).map((x) => x.from) : [] };
    const long = is.size.of === 'stretch', due = is.size.of === 'due';
    // 締め切りは、仕事が終わった後に来ることがある。締め切りの線と時刻が枠に入る所まで描く
    const from = Math.min(e.from, e.span.from), dues = due ? (e.span.dues && e.span.dues.length ? e.span.dues : [e.span.to]) : [], last = Math.max(e.to, e.span.to, ...dues);
    const room = due && w ? (last - from) * (32 / w) : 0, to = Math.max(last, ...dues.map((t) => t + room)), l = inSpan(e.span.from, from, to);
    const ups = upsHtml(day, from, to, true);
    return figTop(rv, is.actor || e.actor, figSize(rv, is, long ? minTxt((e.span.to - e.span.from) / MIN) : '')) + '<div class="day' + (due ? ' due' : '') + '">' + (ups ? '<div class="ups">' + ups + '</div>' : '') +
      '<div class="span"><div style="left:' + l.toFixed(2) + '%;width:' + (inSpan(e.span.to, from, to) - l).toFixed(2) + '%"></div></div>' + (due ? jobsHtml(e.span.cases, dues, from, to) : '') + dayLane(day, from, to, w, false) + rulerHtml(from, to, w) +
      dues.map((t) => '<span class="due-l" style="left:' + inSpan(t, from, to).toFixed(2) + '%"></span>').join('') + '</div>';
  },
  /** 何度も席を立つ課題。1 日の帯に、数えた回を全部、その時刻に出す */
  trips(rv, is, e, w) {
    const day = dayOf(rv, e.trial, is.actor), all = is.counted, from = day.acts[0].from, to = Math.max(...day.acts.map((a) => a.to)), pos = (t) => inSpan(t, from, to), mid = (a) => pos((a.from + a.to) / 2);
    // 時刻は、隣と重ならないときだけ印に添える（下の目盛りでも読める）
    const tight = all.some((a, i) => i && ((mid(a) - mid(all[i - 1])) / 100) * w < 54);
    return figTop(rv, is.actor, figSize(rv, is, all.length + ' 回で ' + sizeTxt(is))) + '<div class="day trips"><div class="ups">' +
      all.map((a, i) => '<span class="up" style="left:' + mid(a).toFixed(2) + '%;--i:' + i + '">' + si(ACT.away[1], '', ACT.away[0] + ' ' + fmtM(a.from)) + (tight ? '' : fmtM(a.from)) + '</span>').join('') +
      '</div><div class="span">' + all.map((a) => '<div style="left:' + pos(a.from).toFixed(2) + '%;width:' + (pos(a.to) - pos(a.from)).toFixed(2) + '%"></div>').join('') + '</div>' + dayLane(day, from, to, w, false) + rulerHtml(from, to, w) + '</div>';
  },
  source(rv, is, e) {
    const doc = ruleOf(rv, e);
    if (!doc) return '<div class="rule"><div><div class="fig-top">' + si('i-doc', '') + '<span>' + esc(e.doc) + '</span></div><div class="rl-doc"><div class="rl-l"><span class="tnum">' + esc((/\d+/.exec(e.at) || [''])[0]) + '</span><span><mark>' + esc(e.quote) + '</mark></span></div></div></div></div>';
    const cur = doc.clauses.find((c) => c.id === (state.clause || e.at)) || doc.clauses[0], ways = cur.ways || [];
    // 文の頭に番号が書いてあれば、それを番号の欄に出す。無ければ並びの番号
    const numOf = (c) => /^\s*(\d+)\s*[.．)）、]\s*/.exec(c.text);
    const level = (n) => '<span class="sure" role="img" aria-label="質問の来やすさ ' + n + ' / 3">' + [1, 2, 3].map((i) => '<i' + (i <= n ? ' class="on"' : '') + '></i>').join('') + '</span>';
    const lines = doc.clauses.map((c, i) => {
      const n = numOf(c), inner = '<span class="tnum">' + (n ? n[1] : i + 1) + '</span><span>' + marked(c.text, c.words, n ? n[0].length : 0) + '</span>' + (c.level ? level(c.level) : '<span></span>');
      return c.ways && c.ways.length ? '<button type="button" class="rl-l" data-clause="' + esc(c.id) + '" aria-pressed="' + (c === cur) + '">' + inner + '</button>' : '<div class="rl-l">' + inner + '</div>';
    }).join('');
    const fork = ways.map((_, i) => { const x = ((i + 0.5) / ways.length) * 100; return '<path d="M50 6C50 28 ' + x + ' 18 ' + x + ' 40"/>'; }).join('');
    return '<div class="rule"><div><div class="fig-top">' + si('i-doc', '') + '<span>' + esc(doc.doc) + '</span></div><div class="rl-doc">' + lines + '</div></div>' +
      '<div class="fork"><div class="sc">' + esc(cur.scene || '') + '</div><svg class="sp" viewBox="0 0 100 44" preserveAspectRatio="none" aria-hidden="true">' + fork + '</svg>' +
      '<div class="ways">' + ways.map((x) => '<div class="way">' + esc(x.text) + (x.who ? '<span>' + whoHtml(rv, x.who) + '</span>' : '') + '</div>').join('') + '</div></div></div>';
  },
  screen(rv, is, e) {
    const name = e.shots.length ? e.shots[0].split('/').pop() : '';
    if (!name) return '';
    lastShot = { url: shotUrl(rv.id, e.trial, name), title: rv.id + ' #' + e.trial + ' · ' + is.title };
    return '<div class="cap" data-act="zoom" title="拡大"><img src="' + esc(lastShot.url) + '" alt="' + esc(is.title) + '"><button type="button" class="ib cap-zoom" data-act="zoom" title="拡大"><svg class="i"><use href="#i-expand"/></svg></button></div>';
  },
};

/* ================= render: studio ================= */
const headsW = () => (small() ? 112 : 198); // studio.css の .tl-heads の幅

function fitPpm(tm) {
  const w = $('tlScroll').clientWidth - headsW() - 36;
  const min = Math.max(1, (tm.end - tm.start) / 60000);
  return w / min;
}
const PPM_MIN = 0.4, PPM_MAX = 600;
// 開いた直後は試行の全体が 1 画面に入る倍率にする（何が・いつ起きたかを先に見渡す）
// 狭い画面では、手が見分けられる幅（1 時間に HOUR_W、多くても DAY_W）を下回らせず、横に送って見る
const DAY_W = 760, HOUR_W = 190;
function curPpm(tm) {
  if (state.ppm != null) return state.ppm;
  const day = small() ? Math.min(HOUR_W / 60, DAY_W / ((tm.end - tm.start) / MIN)) : 0;
  return clamp(Math.max(fitPpm(tm), day), PPM_MIN, PPM_MAX);
}

/** key から手・まとまりを引く */
function clipByKey(tm, key) {
  return tm.clips.find((c) => c.key === key) || (tm.groups || []).find((g) => g.key === key) || null;
}

/** まとまりを開いて中の手を並べるか。中の手を選んでいるとき、または中の手の間が十分に広がる倍率のとき */
const GROUP_OPEN_PX = 96;
function groupOpen(g, ppm, selKey) {
  if (selKey && selKey !== g.key && g.members.some((m) => m.key === selKey)) return true;
  if (selKey === g.key) return false;
  // かかった時間が記録にあり、1 手だけで見分けられる長さなら、まとめない
  if (g.members.some((m) => ((m.to - m.t) / MIN) * ppm >= 20)) return true;
  let gap = Infinity;
  for (let i = 1; i < g.members.length; i++) gap = Math.min(gap, g.members[i].t - g.members[i - 1].t);
  return (gap / 60000) * ppm >= GROUP_OPEN_PX;
}

/** レーンに描く手の並び。閉じたまとまりは、中の手の代わりに 1 つで描く */
function visibleClips(tm, list, ppm, selKey) {
  const out = [];
  const seen = new Set();
  for (const c of list) {
    const g = tm.groupOf && tm.groupOf.get(c.key);
    if (g && !groupOpen(g, ppm, selKey)) {
      if (!seen.has(g.key)) { seen.add(g.key); out.push(g); }
      continue;
    }
    out.push(c);
  }
  return out;
}

/** クリップに重ねる説明: 時刻・手・詰まりの理由 */
function clipTip(c) {
  const end = c.kind === 'group' ? c.members[c.members.length - 1].to : c.to;
  const t = fmtS(c.t) + (end > c.t ? '–' + fmtS(end) : '');
  const why = [];
  for (const f of c.facts || []) if (factSev(f.o)) why.push(f.o.type);
  for (const x of c.findings || []) if (x.f && x.f.title) why.push(x.f.title);
  const uniq = [...new Set(why)].slice(0, 3);
  return t + ' · ' + c.label + (uniq.length ? ' — ' + uniq.join(' / ') : '');
}

/* 目盛りは秒で数える。ラベルの間隔は 72px 以上、補助線の間隔は 14px 以上 */
const TICK_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600];
function tickPlan(ppm) {
  const pps = ppm / 60;
  const major = TICK_STEPS.find((s) => s * pps >= 72) || 21600;
  const subs = TICK_STEPS.filter((s) => s < major && major % s === 0 && s * pps >= 14);
  return { major, minor: subs.length ? subs[0] : 0 };
}

function renderStudio() {
  if (intake.on()) { intake.render(); return; }
  const tl = $('tlBody'), heads = $('tlHeads');
  renderTrace();
  const tm = curTrial();
  if (!tm) {
    heads.innerHTML = '';
    tl.style.width = '';
    tl.innerHTML = whyMissed() ? missHtml(whyMissed()) : '<div class="tl-note">読み込み中…</div>';
    return;
  }
  const ppm = curPpm(tm);
  const pxOf = (t) => ((t - tm.start) / 60000) * ppm;
  const W = Math.ceil(pxOf(tm.end));
  const sel = state.sel.studio && state.sel.studio.kind === 'clip' && state.sel.studio.run === state.runId && state.sel.studio.trial === state.trial ? state.sel.studio : null;
  const selClip = sel ? clipByKey(tm, sel.key) : null;

  const tr = curTrace(), rv = curRunView();
  const days = new Map(tm.rows.map((r) => [r.id, dayOf(rv, tm.trial, r.id)]));
  const entry = runEntry(tm.run) || {}, going = !!entry.intake && entry.running && !tm.meta.stop_reason;
  // 動いている間は「関わる手」の高さ 18px と間隔 6px を足す。停止後の位置は従来どおり。
  const traceOffset = going ? 24 : 34;
  const { html: gone, extra } = tm.stopped || going
    ? intake.afterEnd(tm, pxOf, W, 34 + (tr ? traceOffset : 0) + 14)
    : { html: '', extra: 0 };
  const envHeight = (id) => id === 'env' && extra ? ' style="height:' + (48 + extra) + 'px"' : '';
  heads.innerHTML = '<div class="tl-corner"></div>' + (tr ? '<div class="mk-h">関わる手</div>' : '') + tm.rows.map((r) =>
    '<div' + envHeight(r.id) + ' class="th' + (days.get(r.id) ? ' dl' : '') + '" aria-current="' + !!(selClip && selClip.row === r.id) + '"' + (r.tip ? ' title="' + esc(r.tip) + '"' : '') + '><svg class="i ti" aria-hidden="true"><use href="#' + r.icon + '"/></svg><div><div class="nm">' + esc(r.name) + (r.dFail > 0 ? si('i-warn', 'c-hot', 'デスクトップの操作の失敗 ' + r.dFail + ' 件') : '') + '</div><div class="sub">' + esc(r.sub) + '</div></div></div>').join('');
  tl.style.width = W + 'px';

  const plan = tickPlan(ppm);
  let ruler = '<div class="ruler" title="クリック / ドラッグで時刻を移動">';
  let grid = '';
  const unit = plan.minor || plan.major;
  const firstS = Math.ceil(tm.start / 1000 / unit) * unit;
  for (let s = firstS; s * 1000 <= tm.end; s += unit) {
    const x = pxOf(s * 1000);
    const isMajor = s % plan.major === 0;
    const isHour = s % 3600 === 0;
    const h = isMajor ? (isHour ? 10 : 8) : 3;
    ruler += '<span class="tk" style="left:' + x.toFixed(1) + 'px;height:' + h + 'px"></span>';
    if (isMajor) ruler += '<span class="rl' + (x < 28 ? ' first' : '') + '" style="left:' + x.toFixed(1) + 'px">' + (plan.major < 60 ? fmtS(s * 1000) : fmtM(s * 1000)) + '</span>';
    const c = isMajor ? (isHour ? 'g-bar' : 'g-beat') : (s % (unit * 2) === 0 ? 'g-sub' : 'g-fine');
    grid += '<span class="gl ' + c + '" style="left:' + x.toFixed(1) + 'px"></span>';
  }
  ruler += '</div>';

  // 動いている間は、まだ届いていない連絡も、その時刻に置く
  const coming = going ? Math.min(...tm.scenario.events.map((e) => parseTc(e.at)).filter((t) => t > tm.last)) : 0;
  const lanes = tm.rows.map((r) => {
    let prevEnd = -Infinity;
    const shown = visibleClips(tm, r.clips, ppm, sel && sel.key);
    const env = r.id === 'env', day = days.get(r.id);
    // 手の記号: その手の時間のうち、いちばん長くしていたこと
    const actOf = new Map();
    for (const a of day ? day.acts : []) for (const n of a.steps) if (!actOf.has(n) || actOf.get(n).to - actOf.get(n).from < a.to - a.from) actOf.set(n, a);
    const items = shown.map((c, j) => {
      const left0 = pxOf(c.t);
      const last = c.kind === 'group' ? c.members[c.members.length - 1] : c, lastT = last.t;
      const nextLeft = shown[j + 1] ? pxOf(shown[j + 1].t) : Math.min(pxOf(lastT) + (env ? 90 : 60), env && going ? pxOf(coming) : Infinity);
      const minW = c.sev ? 18 : (env ? 40 : 2);
      // Actor の手は本当の時刻の位置に置く（前の手に押されて右へずれると「いつ」が読めなくなる）。
      // 印の付いた手は幅を取り、後ろの細い手に重ねて描く。Environment は数が少ないので重ならないよう右へ送る
      const left = env ? Math.max(left0, prevEnd + 2) : left0;
      const gap = nextLeft - left;
      // かかった時間が記録にある手は、その長さで描く
      const w = Math.max(minW, last.to > c.t || (tm.paced && !env) ? pxOf(last.to) - left - 2 : gap >= 8 ? gap - 2 : gap - 1);
      prevEnd = left + w;
      return { c, left, w };
    });
    const html = items.map(({ c, left, w }) => {
      const grp = c.kind === 'group', act = grp ? null : actOf.get(c.step);
      const cls = 'clip' + (r.id === 'env' ? ' env' : '') + ((act ? act.act === 'wait' : c.idle) ? ' idle' : '') + (grp ? ' grp' : '') + (c.sev ? ' has-sev' : '') + (tr && (grp ? c.members.some((m) => tr.keys.includes(m.key)) : tr.keys.includes(c.key)) ? ' mk' : '') + (c.variant ? ' ' + c.variant : '') + sizeClass(w);
      const sev = sevIcon(c.sev);
      return '<button type="button" class="' + cls + '" data-clip="' + esc(c.key) + '"' + (grp ? ' data-n="' + c.members.length + '"' : '') + ' aria-current="' + !!(sel && sel.key === c.key) + '" style="left:' + left.toFixed(1) + 'px;width:' + w.toFixed(1) + 'px" title="' + esc(clipTip(c)) + '">' +
        sev + si(act ? ACT[act.act][1] : c.icon, 'k' + (act ? ' k-' + act.act : '')) +
        (grp ? '<span class="lbl">待つ・見回り</span><span class="n">×' + c.members.length + '</span>' : '<span class="lbl">' + esc((act && act.title) || c.label) + '</span>') + '</button>';
    }).join('');
    if (!day) return '<div' + envHeight(r.id) + ' class="lane">' + grid + html + '</div>';
    return '<div class="lane dl">' + grid + awayHtml(day, pxOf) + html + '<div class="over">' + restHtml(day, tm.start, tm.end) + strainSvg(day, tm.start, tm.end) + upsHtml(day, tm.start, tm.end) + '</div></div>';
  }).join('');

  tl.innerHTML = ruler + (tr ? marksHtml(tm, tr, pxOf) : '') + lanes + gone + flowsHtml(tm, tr, days, pxOf, W, extra) + '<div class="playhead"></div>';
  tl.classList.toggle('go', state.fresh);
  if (state.fresh) flyMail(tl);
  state.fresh = false;
  updatePlayhead(false);
}

/** 人から人への連絡。相手が最後まで開かなかった連絡は、手前で止まる。見た時刻が記録に無い連絡は、送った時刻のまま相手まで届く */
function flowsHtml(tm, tr, days, pxOf, W, extra) {
  const at = new Map();
  let y = 34 + (tr ? 24 : 0);
  for (const r of tm.rows) {
    const tall = !!days.get(r.id);
    at.set(r.id, y + (tall ? 34 : 24));
    y += (tall ? 74 : 48) + 6 + (r.id === 'env' ? extra : 0);
  }
  let paths = '', ends = '';
  for (const m of tm.messages) {
    if (!at.has(m.from) || !at.has(m.to)) continue;
    const x0 = pxOf(m.at), y0 = at.get(m.from), y1 = at.get(m.to), dir = y1 > y0 ? 1 : -1, miss = m.seen === null;
    const x1 = miss ? Math.min(x0 + 26, W - 10) : pxOf(m.seen === undefined ? m.at : m.seen), a = y0 + 17 * dir, b = miss ? y0 + (y1 - y0) * 0.5 : y1 - 17 * dir;
    const on = tr && m.facts.some((f) => tr.facts.has(f));
    paths += '<path class="' + (miss ? 'miss' : '') + (on ? ' on' : '') + '" d="M' + [x0, a].join(' ') + 'C' + [x0, a + (b - a) * 0.6, x1, a + (b - a) * 0.4, x1, b].map((v) => v.toFixed(1)).join(' ') + '"/>';
    if (miss) ends += '<span class="fl-i miss" style="left:' + x1.toFixed(1) + 'px;top:' + b.toFixed(1) + 'px" title="' + esc(personOf(curRunView(), m.to).name + ' · ' + unseenTxt(m) + ' · ' + trunc(m.text, 60)) + '">' + si('k-eyeoff', 'c-over', unseenTxt(m)) + '</span>';
  }
  return paths ? '<svg class="flow" width="' + W + '" height="10" aria-hidden="true">' + paths + '</svg>' + ends : '';
}
/** 開いた時に 1 回だけ、連絡が相手へ届くところを見せる。課題から開いた時は、その課題の連絡だけ */
function flyMail(tl) {
  if (calm()) return;
  const on = [...tl.querySelectorAll('.flow path.on')];
  (on.length ? on : [...tl.querySelectorAll('.flow path')]).slice(0, 12).forEach((el, i) => {
    const len = el.getTotalLength(), e = document.createElement('span');
    const frames = Array.from({ length: 13 }, (_, k) => { const q = el.getPointAtLength((len * k) / 12); return { transform: 'translate(' + q.x + 'px,' + q.y + 'px)', opacity: k === 12 ? 0 : 1 }; });
    e.className = 'fl-i'; e.style.cssText = 'left:0;top:0'; e.innerHTML = si('i-mail', '');
    tl.appendChild(e);
    e.animate(frames, { duration: 900, delay: 300 + i * 220, easing: 'cubic-bezier(.65,0,.25,1)', fill: 'both' }).onfinish = () => e.remove();
  });
}

/* 困りごとから開いたとき: 題を時間軸の上に出し、関わる手に番号と色を付ける */
const curTrace = () => (state.trace && state.trace.run === state.runId && state.trace.trial === state.trial ? state.trace : null);
function tracePos(tr) {
  const s = state.sel.studio;
  return s && s.run === tr.run && s.trial === tr.trial ? tr.keys.indexOf(s.key) : -1;
}
function renderTrace() {
  const el = $('trace'), tr = curTrace();
  el.hidden = !tr;
  $('viewStudio').classList.toggle('tracing', !!tr);
  if (!tr) { el.innerHTML = ''; return; }
  const p = tracePos(tr), n = tr.keys.length;
  el.innerHTML = tr.icon + '<span class="tr-t" title="' + esc(tr.title) + '">' + esc(tr.title) + '</span><span class="dr-sp"></span>' +
    '<button type="button" class="tbtn" data-trace="-1"' + (traceTarget(tr, -1) == null ? ' disabled' : '') + '>前の手</button><span class="tr-n tnum">' + (p < 0 ? '—' : p + 1) + ' / ' + n + '</span>' +
    '<button type="button" class="tbtn" data-trace="1"' + (traceTarget(tr, 1) == null ? ' disabled' : '') + '>次の手</button><button type="button" class="ib" data-trace="0" title="閉じる"><svg class="i"><use href="#i-close"/></svg></button>';
}
/** 今いる手（関わる手でなければ、今の時刻）から見た、前・次の関わる手 */
function traceTarget(tr, dir) {
  const p = tracePos(tr), tm = curTrial();
  if (p >= 0) return tr.keys[p + dir] ?? null;
  const at = tr.keys.map((k) => clipByKey(tm, k)).filter(Boolean);
  const hit = dir > 0 ? at.find((c) => c.t > state.t) : at.filter((c) => c.t < state.t).pop();
  return hit ? hit.key : null;
}
/** 関わる手の番号。近すぎて重なる番号は「2–15」のようにまとめる */
function marksHtml(tm, tr, pxOf) {
  const p = tracePos(tr), out = [];
  tr.keys.forEach((k, i) => {
    const c = clipByKey(tm, k), x = pxOf(c.t), last = out[out.length - 1];
    const w = (a, b) => (a === b ? String(a) : a + '–' + b).length * 7 + 8;
    if (last && x < last.x + w(last.a, last.b) + 2) last.b = i + 1; else out.push({ x, a: i + 1, b: i + 1, k });
  });
  return '<div class="marks">' + out.map((m) => {
    const no = m.a === m.b ? String(m.a) : m.a + '–' + m.b;
    return '<button type="button" class="mk-n tnum" data-clip="' + esc(m.k) + '" aria-label="関わる手 ' + no + '" aria-current="' + (p + 1 >= m.a && p + 1 <= m.b) + '" style="left:' + m.x.toFixed(1) + 'px" title="' + esc(clipTip(clipByKey(tm, m.k))) + '">' + no + '</button>';
  }).join('') + '</div>';
}

function updatePlayhead(follow) {
  const tm = curTrial();
  if (!tm) return;
  state.t = clamp(state.t, tm.start, tm.last);
  const ph = $('tlBody').querySelector('.playhead');
  const x = ((state.t - tm.start) / 60000) * curPpm(tm);
  if (ph) ph.style.left = x + 'px';
  $('clock').textContent = fmtS(state.t);
  if (follow) ensureVisible(x);
}
function ensureVisible(x) {
  const sc = $('tlScroll');
  const abs = $('tlBody').offsetLeft + x;
  if (abs > sc.scrollLeft + sc.clientWidth - 60 || abs < sc.scrollLeft + headsW() + 12) sc.scrollLeft = Math.max(0, abs - headsW() - Math.min(120, (sc.clientWidth - headsW()) / 3));
}

function renderTransport() {
  // 資料から作った職場の Run は、試行ではなく 1 日を帯で切り替える。番号は、同じ 1 日を何回か動かしたときだけ
  const nums = (intake.flow() && intake.reps()) || trialNumbers();
  if (!nums.includes(state.trial)) state.trial = nums[0];
  const r = curRunView();
  $('trialSeg').innerHTML = nums.map((n) => {
    const t = r && r.trials.find((x) => x.trial === n);
    const stop = t && t.run_meta ? t.run_meta.stop_reason : '';
    // 困りごとから開いた時は、その困りごとが起きた回かどうかを番号に添える
    const oc = state.trace && state.trace.run === state.runId ? outcomeOf(state.trace.cluster, n) : '';
    return '<button type="button" class="tnum" role="tab" data-trial="' + n + '" aria-selected="' + (n === state.trial) + '" title="' + esc(stop ? '終わり方: ' + stop : '') + '">#' + n + (oc ? ' <span class="oc">' + OUTCOME[oc] + '</span>' : '') + '</button>';
  }).join('');
  $('trialSeg').hidden = intake.flow() && nums.length < 2;
  $('btnSpeed').textContent = state.speed + 'x';
  $('playUse').setAttribute('href', state.playing ? '#i-pause' : '#i-play');
  document.querySelectorAll('[data-set="n"]').forEach((b) => { b.textContent = 'N=' + state.n; });
  document.querySelectorAll('[data-set="llm"]').forEach((b) => { b.textContent = state.llm; });
  renderNext();
}

/* ================= render: analyze ================= */
function causeChip(c) { return '<span class="cause-chip">' + esc(CAUSE_LABEL[c] || c || '') + '</span>'; }
function clusterSev(c) { return c.severity === 'high' && c.cause !== 'simulation_artifact' ? 'error' : (c.severity === 'low' ? null : 'warn'); }
/** 回数の書き方は 1 つ:「4 回中 1 回（3 回は場面まで進まず）」。分母はいつも流した回数 */
const rateParts = (c, u = ' 回') => {
  const rest = [c.not_reached ? c.not_reached + u + 'は場面まで進まず' : '', c.unknown ? c.unknown + u + 'は不明' : ''].filter(Boolean).join('、');
  return [ratedOf(c) + u + '中 ' + c.k + u, rest ? '（' + rest + '）' : ''];
};
const ratedOf = (c) => c.n + (c.not_reached || 0) + (c.unknown || 0);
const rateTxt = (c, u) => rateParts(c, u).join('');
/** その回で起きたか: 起きた・起きず・進まず（場面まで進まず）・不明。記録に無ければ空 */
const OUTCOME = { occurred: '起きた', not_occurred: '起きず', not_reached: '進まず', unknown: '不明' };
const outcomeOf = (c, n) => ((c.trials || []).includes(n) ? 'occurred' : ((c.rechecks || []).find((x) => x.trial === n) || {}).result || '');
const rateHtml = (c) => '<span class="rt">' + rateParts(c).map((x, i) => (i ? (x ? '<small>' + x + '</small>' : '') : x)).join('') + '</span>';


function analyzeKpis(a, ends) {
  const items = [
    !ends && !a.completed ? null : ['完了', a.completed + '/' + a.n, '', '完了率 ' + pct(a.completion_rate) + '%'],
    a.completion_min_median == null ? null : ['完了時間（中央値）', String(Math.round(a.completion_min_median * 10) / 10), '分', '仮想の分'],
    a.app_error_rate == null ? null : ['エラー率', pct(a.app_error_rate), '%', 'HTTP/JS エラー ' + a.app_errors + ' ÷ ブラウザー操作 ' + a.browser_ops],
    a.outside_target_rate == null ? null : ['対象外の逸脱率', pct(a.outside_target_rate), '%', '対象外 URL への移動 ÷ ブラウザー操作'],
  ].filter(Boolean);
  return !items.length ? '' : '<div class="kpis">' + items.map(([k, v, u, d]) => '<div class="kpi"><div class="k">' + esc(k) + '</div><div class="v">' + esc(v) + '<small>' + esc(u) + '</small></div><div class="d"><span>' + esc(d) + '</span></div></div>').join('') + '</div>';
}

const selIssue = () => { const s = state.sel.analyze; return s && s.kind === 'issue' ? issueById(curRunView(), s.id) : null; };
function pickIssue(id) {
  state.sel.analyze = { kind: 'issue', id };
  state.open.analyze = true; state.clause = null; state.issueTab = 'ev';
  renderAnalyze(); renderDrawer();
}
/** 広い画面では、一覧を開いた時に一番上の課題の根拠まで見せる */
function openFirstIssue() {
  if (small() || state.sel.analyze) return;
  const first = issueView(curRunView()).issues[0];
  if (first) { state.sel.analyze = { kind: 'issue', id: first.id }; state.open.analyze = true; state.clause = null; }
}
const noHtml = (no) => '<span class="no tnum">' + no + '</span>';
/** 並べるのに使った値の棒。1 番がいっぱいの長さ。値の無い、前の版の分析では出さない */
const weightText = (w) => (w === 1 ? '失う分が一番大きい。' : w >= 0.95 ? '失う分は 1 番とほぼ同じ。' : '失う分は 1 番より小さい。');
/** 回数は「で発生。」で終わる。ほかの大きさにも、棒の前に読み上げ用の区切りを入れる */
const weightBar = ({ kind, weight: w, size }) => (w == null ? '' : (size.unit === 'trials' ? '' : '<span class="sr">。</span>') + '<span class="wt k-' + kind + '" role="img" aria-label="' + weightText(w) + '" style="width:' + (w * 100).toFixed(1) + '%"></span>');
function issueRow(rv, is, no) {
  const cur = state.open.analyze && state.sel.analyze && state.sel.analyze.id === is.id, sized = !(onPaper(is) && is.size.unit === 'trials');
  return '<div class="fr-row is' + (is.seen ? ' o' : '') + '" role="button" tabindex="0" data-is="' + esc(is.id) + '" aria-current="' + !!cur + '">' + noHtml(no) + kindTag(is.kind) + '<span class="nm">' + esc(is.title) + guessMark(is) + '</span>' + (is.seen ? seenMark(is.seen) : '') +
    '<span class="ps">' + (is.actor ? hurtHtml(rv, is.actor) : '') + '</span><span class="cause" title="' + esc(is.work || '') + '">' + (is.said ? '<span class="said">' + si('i-say', '') + esc(personOf(rv, is.said.from).name) + si('i-jump', '', 'から') + esc(is.said.to.map((id) => personOf(rv, id).name).join('・')) + '</span>' : esc(is.work || '')) + '</span><span class="vl">' + (sized ? sizeHtml(rv, is) + weightBar(is) : '') + '</span>' +
    (is.refs.length ? '<button type="button" class="ib" data-jump-is="' + esc(is.id) + '" title="Studio でこの時刻を開く"><svg class="i"><use href="#i-jump"/></svg></button>' : '<span></span>') + '</div>';
}
/** 課題の一覧の番号 */
const issueNo = (rv, is) => issueView(rv).issues.indexOf(is) + 1;
/** 聞くことの全部。no は、課題の一覧の番号 */
const allAsks = (rv) => issueView(rv).issues.flatMap((is, i) => once(is.asks).map((a) => ({ ...a, is, no: i + 1 })));
/** 課題ごとの質問。課題の順のまま */
const askIssues = (asks) => [...asks.reduce((g, a) => g.set(a.is, [...(g.get(a.is) || []), a]), new Map())];
/** 課題 1 つと、その質問。相手は左、質問は右 */
const askBlock = (rv, is, list) => '<div class="ask-g" role="button" tabindex="0" data-is="' + esc(is.id) + '" aria-current="' + !!(state.open.analyze && state.sel.analyze && state.sel.analyze.id === is.id) + '">' + noHtml(list[0].no) + kindTag(is.kind) + '<span class="nm">' + esc(is.title) + guessMark(is) + '</span>' +
  askGroups(list).map(([to, l]) => whoHead(rv, to, true) + '<span class="qs">' + l.map((a) => '<span>' + esc(a.text) + '</span>').join('') + '</span>').join('') + '</div>';
/** 人ごとの質問を、そのまま貼れる文字にする。質問は、課題の題の下に並べる。同じ人への同じ問いは、初めの課題にだけ付ける */
const asksText = (rv, asks) => askGroups(once(asks)).map(([to, list]) => { const p = personOf(rv, to); return p.name + roleSuffix(p.role) + '\n' + askIssues(list).map(([is, l]) => l[0].no + '. ' + is.title + '\n' + l.map((a) => '- ' + a.text).join('\n')).join('\n'); }).join('\n\n');
/** 今見えている質問。相手を選んでいれば、その人の分だけ */
const shownAsks = (rv) => allAsks(rv).filter((a) => state.askTo === 'all' || a.to === state.askTo);

/* 読み込みの間の、仮の形。出来上がりと同じ部品に、文の代わりの面だけを置く */
const sk = (w, h) => '<span class="sk" style="width:' + w + (h ? ';height:' + h + 'px' : '') + '"></span>';
const WAIT_ROWS = 6, WAIT_W = [62, 88, 54, 71, 46, 80, 58];
function analyzeTabs(issues, questions, ask) {
  // 読み込み中も同じボタンで幅を取る。まだ分からない件数には 2 桁分を確保する。
  const waiting = questions == null;
  return '<div class="seg"' + (waiting ? ' inert' : ' role="tablist"') + '>' +
    '<button type="button" role="tab" data-pane="list" aria-selected="' + !ask + '">つまずき ' + (issues ?? '00') + '</button>' +
    '<button type="button" role="tab" data-pane="ask" aria-selected="' + ask + '">' + si('i-say', '') + '聞くこと ' + (questions ?? '00') + '</button>' +
    (waiting ? '<span class="sk"></span>' : '') + '</div>';
}
function waitAnalyze(entry) {
  const o = !!(entry && entry.intake), path = !!intake && !!intake.placeOfRun(), n = entry && entry.issues != null ? Math.min(entry.issues, Math.ceil(($('anBody').parentElement.clientHeight || 720) / 36)) : WAIT_ROWS;
  const chips = (l) => l.map((w) => sk(w + 'px', 24)).join('');
  const row = (i) => '<div class="fr-row is' + (o ? ' o' : '') + '">' + '<span class="no">' + sk('10px') + '</span><span class="kd">' + sk('60px') + '</span><span class="nm">' + sk(WAIT_W[i % WAIT_W.length] + '%') + '</span>' + (o ? '<span class="or">' + sk('16px') + '</span>' : '') + '<span class="ps">' + sk('72px') + '</span><span class="cause">' + sk('70%') + '</span><span class="vl"><span>' + sk('112px') + '</span></span><span></span></div>';
  // 道の行がある Run では、見出しの代わりに、見つけた所の絞り込みが同じ行に入る。「読み込み中…」は道の行の右
  const from = o ? '<div class="oline">' + chips([70, 84, 62, 78]) + '</div>' : '', busy = '<span class="meta" role="status">読み込み中…</span>';
  return (path ? '<div class="cmp-head an fl"><span class="sp"></span>' + busy + from : '<div class="cmp-head an"><span class="fr-title">Analyze</span>' + busy + '<span class="sp"></span>') + '<div class="chips">' + chips([62, 72, 72, 96]) + '</div>' + analyzeTabs(entry?.issues, null, false) + '</div>' +
    (path ? '' : from) + '<div class="fr-list">' + Array.from({ length: n }, (_, i) => row(i)).join('') + '</div>';
}
/** 広い画面では、一番上の課題の根拠まで開いて始まる。その枠も同じ所に出しておく */
function waitDrawer() {
  $('drTabs').dataset.sig = ''; $('drTabs').innerHTML = sk('164px', 24); $('btnJump').hidden = true; $('drTitle').title = '';
  $('drTitle').innerHTML = sk('300px'); $('drBody').dataset.show = 'ev';
  const card = (a, b) => '<div class="card"><span class="cd-h">' + sk(a) + '</span><span class="fld">' + sk(b) + '</span></div>';
  $('drBody').innerHTML = '<div class="pane ev"><div class="lab">根拠</div><div class="fig"><div class="fig-top">' + sk('128px') + '<span class="big">' + sk('150px') + '</span></div><div class="cards"><div class="srcs">' + card('45%', '80%') + card('45%', '60%') + '</div><div class="outs"><div class="out"><span class="hop"></span>' + card('45%', '75%') + '</div></div></div></div></div>' +
    '<div class="pane next"><div class="lab">次に聞くこと</div><div class="blk"><div class="who-h">' + sk('180px') + '</div><div class="ask-row"><span class="no">' + sk('10px') + '</span><span class="wq">' + sk('94%') + sk('58%') + '</span></div></div></div>';
}
/** 一覧の返事が来る前の、左の並び */
function waitBrowser() {
  [['listWorlds', 5], ['listScenarios', 6], ['listRuns', 3]].forEach(([id, n], k) => { $(id).innerHTML = Array.from({ length: n }, (_, i) => '<div class="item"><span class="nm">' + sk(WAIT_W[(i + k * 2) % WAIT_W.length] + '%') + '</span></div>').join(''); });
}
/** 返事を待つ間の画面。index が来る前は、いつも開く面（課題の一覧）の形で待つ */
function renderWait() {
  if (state.index) { renderAll(); return; }
  $('app').classList.toggle('no-browser', !state.browserOpen); renderMode(); waitBrowser(); document.querySelectorAll('.next-run>:not(#btnRun)').forEach((e) => { e.hidden = true; }); $('btnRun').disabled = true; renderAnalyze(); renderDrawer();
}
function renderAnalyze() {
  const el = $('anBody');
  el.setAttribute('aria-busy', String(!!state.wait));
  if (state.wait) { el.innerHTML = waitAnalyze(runEntry(state.runId)); return; }
  if (!state.runId) { el.innerHTML = '<div class="empty"><div class="t">Run がまだ無い</div><div>左の Runs から選ぶ。</div></div>'; return; }
  const rv = curRunView();
  const entry = runEntry(state.runId);
  if (!rv) { el.innerHTML = whyMissed() ? missHtml(whyMissed()) : entry && entry.analyzed ? waitAnalyze(entry) : '<div class="tl-note">読み込み中…</div>'; return; }
  if (entry && entry.stopped) { el.innerHTML = '<div class="empty"><div class="t">途中で止めた Run</div></div>'; return; }
  const an = rv.analysis;
  const failed = (rv.judge?.trials || []).filter(t => t.status === 'failed' || t.llm?.error);
  const groupingFailed = rv.judge?.llm?.error;
  const inFlow = intake.flow(), head = (tools) => inFlow ? '<div class="cmp-head an fl"><span class="sp"></span>' + tools + '</div>' : '<div class="cmp-head an"><span class="fr-title">Analyze</span><span class="meta">' + esc(state.runId) + (entry && entry.world ? ' · ' + esc(entry.world + ' / ' + entry.scenario) : '') + '</span><span class="sp"></span>' + tools + '</div>';
  if (groupingFailed || failed.length || !an || !an.issues) {
    const isTrial = entry && entry.kind === 'trial';
    const busy = jobRunning();
    el.innerHTML = head('') + '<div class="empty"><div class="t">' + (failed.length ? '判定できなかった試行 ' + esc(failed.map(t => t.trial).join(', ')) : groupingFailed ? '判定できなかった（試行のまとめ・割合の見直し）' : isTrial ? '1 試行の Run は Judge と k/N の対象外' : an ? 'この分析にはつまずきが入っていない' : 'この Run はまだ分析していない') + '</div>' +
      (intake.flow() && !isTrial ? '' : '<div>' + (isTrial ? '複数の試行（--runs N）の Run を分析すると、摩擦のまとまりと再現率 k/N が出る。' : 'Judge（LLM）が摩擦を拾い、再現率 k/N でまとめる。LLM の費用がかかる。') + '</div>') +
      (isTrial || intake.flow() ? '' : '<div class="row"><button type="button" class="btn" data-act="analyze"' + (busy ? ' disabled' : '') + '><svg class="i"><use href="#i-play"/></svg>Analyze を実行（Judge のみ）</button></div>') + '</div>';
    return;
  }
  const all = issueView(rv).issues, count = (k) => all.filter((x) => x.kind === k).length, seen = (s) => all.filter((x) => x.seen === s).length;
  if (state.kind !== 'all' && !count(state.kind)) state.kind = 'all';
  if (state.seen !== 'all' && !seen(state.seen)) state.seen = 'all';
  const asks = allAsks(rv), ask = state.pane === 'ask' && asks.length > 0, tos = askGroups(asks);
  if (!tos.some(([to]) => to === state.askTo)) state.askTo = 'all';
  const toChip = (to, name, n) => '<button type="button" class="chip" data-to="' + esc(to) + '" aria-pressed="' + (state.askTo === to) + '"' + (to === 'all' ? '' : ' title="' + esc(name) + '"') + '>' + (to === 'all' ? '' : si(ROLE.ask[0], '')) + '<span class="nw">' + esc(name) + '</span>' + n + '</button>';
  const chip = (k, icon, name, n) => '<button type="button" class="chip" data-kind="' + k + '" aria-pressed="' + (state.kind === k) + '">' + icon + name + ' ' + n + '</button>';
  const tools = (ask ? (tos.length > 1 ? '<div class="chips by">' + toChip('all', 'すべて', asks.length) + tos.map(([to, l]) => toChip(to, personOf(rv, to).name, l.length)).join('') + '</div>' : '') + '<button type="button" class="btn" data-act="copy-asks"><svg class="i"><use href="#i-copy"/></svg><span>Copy</span></button>'
    : all.length ? '<div class="chips">' + chip('all', '', 'すべて', all.length) + Object.keys(ISSUE_KIND).filter(count).map((k) => chip(k, kindIcon(k), ISSUE_KIND[k][0], count(k))).join('') + '</div>' : '') +
    (asks.length ? analyzeTabs(all.length, asks.length, ask) : '');
  // 絞っている間は、畳んでおく物も並べる
  const wide = state.kind === 'all' && state.seen === 'all', fold = wide ? all.filter((is) => is.folded).length : 0, foldAt = all.findIndex((is) => is.folded);
  const more = fold ? '<button type="button" class="mrow" data-act="more" aria-expanded="' + state.more + '" aria-label="ほか ' + fold + ' 件"><svg class="i" aria-hidden="true"><use href="#i-chev"/></svg>' + (state.more ? '' : '+' + fold) + '</button>' : '';
  const rows = all.map((is, i) => (fold && i === foldAt ? more : '') + ((state.kind === 'all' || is.kind === state.kind) && (state.seen === 'all' || is.seen === state.seen) && (!fold || !is.folded || state.more) ? issueRow(rv, is, i + 1) : '')).join('');
  const from = (s, icon, name, n) => '<button type="button" class="chip" data-seen="' + s + '" aria-pressed="' + (state.seen === s) + '">' + icon + name + ' ' + n + '</button>';
  const origins = all.some((is) => is.seen) ? '<div class="oline">' + from('all', '', 'すべて', all.length) + Object.keys(SEEN).filter(seen).map((s) => from(s, seenIcons(s), SEEN[s][1], seen(s))).join('') + '</div>' : '';
  const body = ask
    ? '<div class="asks">' + askIssues(shownAsks(rv)).map(([is, list]) => askBlock(rv, is, list)).join('') + '</div>'
    : (inFlow ? '' : origins) + '<div class="fr-list' + (state.fresh ? ' go' : '') + '">' + (rows || '<div class="note-line">' + si('i-ok', 'c-ok') + 'つまずきは見つからなかった</div>') + '</div>' + analyzeKpis(an.aggregate, rv.ends);
  el.innerHTML = head((inFlow && !ask ? origins : '') + tools) + body;
  if (!ask) state.fresh = false;
}

/* ================= render: compare ================= */
function cmpKey() { return state.cmpA + '|' + state.cmpB; }
const curCmp = () => cmpCache.get(cmpKey()) || null;

function ensureCompare() {
  if (!state.cmpA || !state.cmpB || state.cmpA === state.cmpB) return;
  const key = cmpKey();
  if (cmpCache.has(key) || pending.has('cmp|' + key)) return;
  const a = state.cmpA, b = state.cmpB; // await の間に選び直されても、この組のまま最後まで進める
  pending.add('cmp|' + key);
  (async () => {
    try {
      let r = await api('/compare/' + enc(a) + '/' + enc(b));
      if (!r.found) {
        cmpCache.set(key, { creating: true });
        renderAll();
        const j = await api('/compare', { a, b, match: 'cause' });
        await waitJob(j.id);
        r = await api('/compare/' + enc(a) + '/' + enc(b));
        if (!r.found) throw new Error('比較の結果ができなかった');
      }
      cmpCache.set(key, r);
      await Promise.all([loadRun(a), loadRun(b)]);
    } catch (e) {
      cmpCache.set(key, { error: String(e.message || e) });
    }
    pending.delete('cmp|' + key);
    renderAll();
  })();
}

async function waitJob(id) {
  for (;;) {
    const j = await api('/job/' + enc(id));
    if (j.status !== 'running') { if (j.status !== 'ok') throw new Error((j.log_tail || []).slice(-2).join(' ') || '失敗した'); return j; }
    await new Promise((r) => setTimeout(r, 700));
  }
}

const METRIC = {
  retries_total: { label: 'やり直し（合計）', unit: '回', fmt: String, d: (d) => d },
  completion_rate: { label: '完了率', unit: '%', fmt: (v) => pct(v), d: (d) => Math.round(d * 100) },
  completion_min_median: { label: '完了時間（中央値）', unit: '分', fmt: (v) => (v == null ? '—' : String(Math.round(v * 10) / 10)), d: (d) => Math.round(d * 10) / 10 },
  app_error_rate: { label: 'エラー率', unit: '%', fmt: (v) => pct(v), d: (d) => Math.round(d * 100) },
  outside_target_rate: { label: '対象外の逸脱率', unit: '%', fmt: (v) => pct(v), d: (d) => Math.round(d * 100) },
};
const sgn = (d) => (d === 0 ? '±0' : (d < 0 ? '−' : '+') + Math.abs(d));

function cmpRows() {
  const c = curCmp();
  if (!c || !c.compare) return [];
  // 並べる順はサーバーが決める（結論の「まだ残っている所」と同じ順にするため）
  return c.order.map((i) => ({ i, f: c.compare.frictions[i], st: stOf(c.compare.frictions[i]) }));
}
/** 見直しで数えた回数。見直していなければ、評価役の一覧の回数 */
const sideCount = (f, side) => (f.counts ? { ...f.counts[side], n: f.counts[side].reached } : f[side] || null);
const sideTxt = (f, side) => { const c = sideCount(f, side); return c ? rateTxt(c) : '—'; };
const reachedAll = (c) => !!c && c.trials > 0 && c.reached === c.trials && !c.not_reached && !c.unknown;
const canCompareRates = (f) => !!(f.counts && reachedAll(f.counts.a) && reachedAll(f.counts.b));
/** 引き出しの「起きた割合の変化」。場面に来なくなった・初めて来た課題は、割合の代わりに説明の文を出す */
const changeText = (f) => { const scene = f.scene_gone || f.scene_new; return scene ? scene.note : !canCompareRates(f) || f.rate_change == null ? '—' : sgn(Math.round(f.rate_change * 100)) + 'pt'; };
const sideHtml = (f, side) => { const c = sideCount(f, side); return c ? rateHtml(c) : '<span class="rt">—</span>'; };
/** 比較の結論: 判定の文の下に、行ごとに見出しと中身。回数の付く行（まだ残っている所）は 1 件ずつ改行する */
function decisionHtml(d) {
  const yes = d.result === 'yes', no = d.result === 'no';
  const body = ({ items, more }) => {
    const rest = more ? ' ほか ' + more + ' 件' : '';
    if (!items.length) return 'なし';
    if (!items[0].count) return esc(items.map((x) => x.text).join('、')) + rest;
    return items.map((x, i) => '<div>' + sevIcon(clusterSev(x)) + esc(x.text) + '<span class="ct">（' + esc(x.count) + '）</span>' + (i === items.length - 1 ? rest : '') + '</div>').join('');
  };
  return '<div class="sec"><div class="note-line">' + si(yes ? 'i-ok' : no ? 'i-err' : 'i-warn', yes ? 'c-ok' : no ? 'c-over' : 'c-keep') + esc(d.text) + '</div>' +
    '<div class="kv">' + d.rows.map((r) => '<span class="k">' + esc(r.label) + '</span><span class="v">' + body(r) + '</span>').join('') + '</div></div>';
}
const rowTitle = (f) => (f.b ? f.b.title : f.a.title);
const rowCause = (f) => (f.b || f.a).cause;

/* --- 天秤: 手間と疲れの重い方へ傾く。横に、効いた順の理由（押すと中身）と、数えた両側の値 --- */
const WEIGH = {
  read: ['読む時間', 'i-eye'], type: ['書く時間', 'i-type'], copy: ['書き写す時間', 'i-copy'], operate: ['操作する時間', 'i-click'], speak: ['話す時間', 'i-say'], away: ['席を離れる時間', 'k-walk'],
  stretch: ['続けて働いた時間', 'i-wait'], late: ['18 時を過ぎた仕事', 'k-late'], long_day: ['1 日の長さ', 'k-strain'], interrupt: ['仕事の途中で届いた連絡', 'i-mail'], due: ['締め切り', 'i-flag'],
};
function weighHtml(b) {
  const heavy = b.verdict === 'a' ? 'A' : b.verdict === 'b' ? 'B' : null, deg = heavy ? (heavy === 'A' ? -9 : 9) : 0;
  const text = heavy ? heavy + ' のほうが重い' : b.verdict === 'same' ? '重さに差は無い' : b.verdict === 'unchecked' ? '重さは見比べていない' : '差があるとは言えない';
  const pan = (x, n) => '<g class="pan" style="transform-origin:' + x + 'px 52px"><path' + (heavy === n ? ' class="heavy"' : '') + ' d="M' + x + ' 52l-34 62h68zM' + (x - 40) + ' 114h80a40 22 0 0 1-80 0"/><text x="' + x + '" y="106">' + n + '</text></g>';
  const top = Math.max(0, ...b.rows.map((r) => r.share || 0));
  const val = (v, r) => (r.unit === 'min' ? (r.share && v < 10 && Math.round(r.a) === Math.round(r.b) ? Math.round(v * 10) / 10 + ' 分' : minTxt(v)) : Math.round(v * 10) / 10 + (r.of === 'due' ? ' つ' : ' 回'));
  const rows = b.rows.map((r, i) => '<div class="wr' + (top && !r.share ? ' off' : '') + '">' + si(WEIGH[r.of][1], '') + '<span class="nm">' + WEIGH[r.of][0] + '</span><span class="a">' + val(r.a, r) + '</span><span class="ar">' + si('i-jump', '') + '</span><span class="bv">' + val(r.b, r) + '</span><span class="bw">' +
    (r.share >= 0.01 ? '<div class="b" role="img" aria-label="影響 ' + Math.round(r.share * 100) + '%" style="width:' + ((r.share / top) * 100).toFixed(1) + '%;--i:' + i + '"></div>' : '') + '</span></div>').join('');
  return '<div class="weigh"><div class="scale" style="--deg:' + deg + 'deg"><svg viewBox="0 0 320 200" role="img" aria-label="' + text + '"><path d="M160 40v140M120 182h80"/><g class="beam"><path d="M66 52L160 44l94 8"/>' + pan(66, 'A') + pan(254, 'B') + '</g><circle cx="160" cy="44" r="5"/></svg><div class="vd">' + text + '</div></div><div>' +
    (heavy ? b.reasons : []).map((r) => '<details class="wy"><summary>' + si('i-warn', 'c-keep') + esc(r.title) + '</summary>' + esc(r.text) + '</details>').join('') +
    (rows ? '<div class="wr h"><span></span><span></span><span>A</span><span></span><span>B</span><span>' + (top ? '影響' : '') + '</span></div>' + rows : '') + '</div></div>';
}
/** 同じ人の 1 日を、A と B で上下に並べる。どちらも、記録のある最初の回。疲れの高い人から並べる */
function twoDays(cm) {
  const A = runCache.get(cm.a), B = runCache.get(cm.b), first = (rv, id) => issueView(rv).days.find((d) => d.actor === id);
  const peak = (d) => Math.max(1, ...d.strain.map((p) => p.v));
  const list = [...new Set(issueView(A).days.map((d) => d.actor))].map((id) => ({ id, a: first(A, id), b: first(B, id) })).filter((x) => x.b && (x.a.acts.length || x.b.acts.length)).sort((x, y) => Math.max(peak(y.a), peak(y.b)) - Math.max(peak(x.a), peak(x.b)));
  if (!list.length) return '';
  const cur = list.find((x) => x.id === state.cmpWho) || list[0], acts = cur.a.acts.concat(cur.b.acts);
  const first0 = Math.min(...acts.map((x) => x.from)), last = Math.max(...acts.map((x) => x.to)), unit = last - first0 < 4 * HOUR ? HOUR / 2 : HOUR;
  const from = Math.floor(first0 / unit) * unit, to = Math.max(from + HOUR, Math.ceil(last / unit) * unit);
  const w = Math.max(200, Math.min(1056, $('viewCompare').clientWidth - 64) - 28);
  return '<div class="two"><div class="fr-head"><span class="fr-title">1 日</span><div class="chips">' + list.map((x) => '<button type="button" class="chip" data-who="' + esc(x.id) + '" aria-pressed="' + (x === cur) + '">' + whoHtml(A, x.id) + '</button>').join('') + '</div></div>' +
    [['A', cur.a], ['B', cur.b]].map(([n, d]) => '<div class="tw"><span>' + n + '</span>' + dayLane(d, from, to, w, true) + '</div>').join('') + '<div class="tw"><span></span>' + rulerHtml(from, to, w) + '</div></div>';
}

function renderCompare() {
  const runs = analyzedRuns();
  const optOf = (r) => '<option value="' + esc(r.id) + '">' + esc(r.id + (r.scenario ? ' · ' + r.scenario : '') + ' · N=' + r.n) + '</option>';
  const opts = runs.map(optOf).join('');
  if ($('selA').dataset.sig !== opts) { $('selA').innerHTML = opts; $('selB').innerHTML = opts; $('selA').dataset.sig = opts; }
  if (state.cmpA) $('selA').value = state.cmpA;
  if (state.cmpB) $('selB').value = state.cmpB;
  const body = $('cmpBody');
  if (runs.length < 2) {
    body.innerHTML = '<div class="empty"><div class="t">比べる Run が足りない</div><div>分析済みの Run（Analyze を通したもの）が 2 つ要る。いまは ' + runs.length + ' つ。</div></div>';
    return;
  }
  if (state.cmpA === state.cmpB) { body.innerHTML = '<div class="empty"><div class="t">同じ Run どうしは比べない</div><div>Run A と Run B を別のものにする。</div></div>'; return; }
  const c = curCmp();
  if (!c) { body.innerHTML = '<div class="tl-note">読み込み中…</div>'; return; }
  if (c.creating) { body.innerHTML = '<div class="empty"><div class="t">この組の比較はまだ無い</div><div>' + si('i-runs', 'c-keep') + ' compare を作っている（原因の種類・画面・要素で突き合わせる）…</div></div>'; return; }
  if (c.error) { body.innerHTML = '<div class="empty"><div class="t">比較を出せなかった</div><div>' + esc(c.error) + '</div></div>'; return; }
  const cm = c.compare;
  const decision = cm.decision ? decisionHtml(cm.decision) : '';
  const more = (n) => n === undefined ? '' : n === null ? '（各100回でも判断は難しい）' : '（目安はあと各' + n + '回）';
  const goalCount = (g) => g.n ? g.k + '/' + g.n + '（' + pct(g.k / g.n) + '%）' : '記録なし';
  const goals = (cm.goals || []).map((g) => {
    const verdict = g.verdict === 'better' ? '改善' : g.verdict === 'worse' ? '悪化' : '差があるとは言えない';
    return '<div class="note-line">' + esc(g.name + '　' + goalCount(g.a) + ' → ' + goalCount(g.b) + '　' + verdict + more(g.more_runs)) + '</div>';
  }).join('');
  const kp = Object.keys(METRIC).map((name) => {
    const m = (cm.metrics || []).find((x) => x.name === name);
    if (!m || (m.a == null && m.b == null)) return '';
    if (name === 'completion_rate' && !m.a && !m.b && ![cm.a, cm.b].some((id) => runCache.get(id)?.ends)) return '';
    const def = METRIC[name];
    const d = m.delta == null ? null : def.d(m.delta);
    // 色と矢印は、ばらつきを踏まえても差があると言える数にだけ付ける
    const better = m.verdict === 'better' ? 'c-ok' : m.verdict === 'worse' ? 'c-over' : '';
    const ic = !d || !better ? '' : si(d < 0 ? 'i-down' : 'i-up', better, m.verdict === 'better' ? '改善' : '悪化');
    return '<div class="kpi" title="' + esc(m.note || '') + '"><div class="k">' + esc(def.label) + '</div><div class="v">' + esc(def.fmt(m.b)) + '<small>' + def.unit + '</small></div>' +
      '<div class="d">' + ic + '<span>' + (d == null ? '—' : sgn(d) + (def.unit === '%' ? 'pt' : def.unit)) + '</span><span>A ' + esc(def.fmt(m.a)) + def.unit + '</span></div></div>';
  }).join('');
  const rows = cmpRows();
  const busy = jobRunning();
  // 直った・新しく起きたの判定は、全部の試行の見直し（LLM）をしてから出す
  const recheck = (cm.recheck && !cm.recheck.unknown) || !rows.length ? '' : '<div class="sec"><div class="row"><button type="button" class="btn" data-act="recheck"' + (busy ? ' disabled' : '') + '><svg class="i"><use href="#i-play"/></svg>つまずきを見直して判定する（AI の費用がかかる）</button></div></div>';
  const counts = { all: rows.length };
  rows.forEach((r) => { counts[r.st] = (counts[r.st] || 0) + 1; });
  if (state.chip !== 'all' && !counts[state.chip]) state.chip = 'all';
  const chips = '<button type="button" class="chip" data-chip="all" aria-pressed="' + (state.chip === 'all') + '">すべて ' + counts.all + '</button>' +
    Object.keys(STATUS).filter((s) => counts[s]).map((s) => '<button type="button" class="chip" data-chip="' + s + '" aria-pressed="' + (state.chip === s) + '">' + stIcon(s) + STATUS[s].label + ' ' + counts[s] + '</button>').join('');
  const sel = state.sel.compare && state.sel.compare.kind === 'friction' ? state.sel.compare.i : null;
  const list = rows.filter((r) => state.chip === 'all' || r.st === state.chip).map((r) => {
    const f = r.f;
    const ch = !canCompareRates(f) || f.rate_change == null ? '—' : sgn(Math.round(f.rate_change * 100)) + 'pt';
    const rr = sideHtml(f, 'a') + '<span class="ar">→</span>' + sideHtml(f, 'b') + '<span class="rc">' + ch + (more(f.more_runs) ? '<small>' + more(f.more_runs) + '</small>' : '') + '</span>';
    const sev = r.st === 'resolved' || r.st === 'fixed' ? '' : sevIcon(clusterSev(f.b || f.a));
    const from = f.b || f.a, is = issueView(runCache.get(f.b ? cm.b : cm.a)).issues.find((x) => x.cluster === from.id);
    const tip = STATUS[r.st].label + (f.a ? ' · A: ' + f.a.title : '') + (f.b ? ' · B: ' + f.b.title : '');
    return '<div class="fr-row cp" role="button" tabindex="0" data-fr="' + r.i + '" aria-current="' + (sel === r.i) + '" title="' + esc(tip) + '">' + stIcon(r.st) + '<span class="sv">' + (is ? kindIcon(is.kind) : sev) + '</span><span class="nm">' + esc(rowTitle(f)) + '</span><span class="cause">' + esc((is && is.work) || causeText(rowCause(f))) + '</span>' +
      '<span class="rr">' + rr + '</span><button type="button" class="ib" data-jump-fr="' + r.i + '" title="Studio でこの時刻を開く"><svg class="i"><use href="#i-jump"/></svg></button></div>';
  }).join('');
  body.classList.toggle('go', state.fresh);
  state.fresh = false;
  body.innerHTML = (cm.burden && cm.burden.rows ? weighHtml(cm.burden) : '') + twoDays(cm) + decision + recheck + goals + '<div class="kpis">' + kp + '</div><div class="fr-head"><span class="fr-title">つまずき</span><div class="chips">' + chips + '</div></div><div class="fr-list">' + (list || '<div class="note-line">つまずきは見つからなかった</div>') + '</div>';
}

/* ================= 根拠（Analyze / Compare の引き出し） ================= */
async function evidenceOf(runId, cid) {
  const key = runId + '|' + cid;
  if (evCache.has(key)) return evCache.get(key);
  const rv = await loadRun(runId);
  const j = rv.judge;
  const c = ((j && j.clusters) || (rv.analysis && rv.analysis.clusters) || []).find((x) => x.id === cid);
  let out = { runId, cid, cluster: c || null, missing: true };
  if (c && j) {
    let best = null;
    for (const m of c.members || []) {
      const tj = j.trials.find((t) => t.trial === m.trial);
      const f = tj && tj.findings ? tj.findings[m.index] : null;
      if (!f) continue;
      if (!best) best = { m, f };
      if (f.evidence && f.evidence.screenshots && f.evidence.screenshots.length) { best = { m, f }; break; }
    }
    if (best) {
      const tm = await loadTrial(runId, best.m.trial);
      const facts = ((best.f.evidence && best.f.evidence.facts) || []).map((id) => tm.factById.get(id)).filter(Boolean);
      const first = facts.length ? facts[0].o.t : parseTc(best.f.evidence && best.f.evidence.time);
      const stepNo = (best.f.steps || [])[0];
      out = { runId, cid, cluster: c, finding: best.f, trial: best.m.trial, index: best.m.index, facts, tm, t: first, step: stepNo, shots: (best.f.evidence && best.f.evidence.screenshots) || [], time: best.f.evidence && best.f.evidence.time, missing: false };
    }
  }
  evCache.set(key, out);
  return out;
}

function selEvidenceKey() {
  const s = state.sel[state.mode];
  if (!s) return null;
  if (state.mode === 'compare' && s.kind === 'friction') {
    const c = curCmp();
    const f = c && c.compare && c.compare.frictions[s.i];
    if (!f) return null;
    return f.b ? [c.compare.b, f.b.id] : [c.compare.a, f.a.id];
  }
  return null;
}

/** 課題の、記録の中の場所。評価役の根拠（evidenceOf）と同じ形にして、Detail・JSONL・Studio への移動で同じ道を使う */
async function issueEvidence(runId, id, trial) {
  const key = runId + '|' + id + '|' + (trial || '');
  if (evCache.has(key)) return evCache.get(key);
  // 回を選んでいなければ、説明（note）の回。無ければ、初めの回
  const rv = await loadRun(runId), is = issueById(rv, id), at = (n) => is.refs.find((r) => r.trial === n), ref = is && (trial ? at(trial) : (is.note && at(is.note.trial)) || is.refs[0]);
  let out = { missing: true };
  if (ref) {
    const tm = await loadTrial(runId, ref.trial);
    const found = new Set(ref.facts.map((x) => tm.factById.get(x)).filter(Boolean));
    for (const s of ref.steps) { const c = tm.stepMap.get(s); if (c && !c.facts.some((f) => found.has(f))) c.facts.filter((f) => f.o.type === 'action_result').forEach((f) => found.add(f)); }
    const facts = [...found].sort((a, b) => a.o.t - b.o.t), step = ref.steps[0];
    out = { runId, issue: is, cluster: clusterOfIssue(rv, is), finding: { steps: ref.steps }, trial: ref.trial, facts, tm, t: step == null && facts.length ? facts[0].o.t : null, step, missing: false };
  }
  evCache.set(key, out);
  return out;
}
/** 評価役のまとまりから来た課題なら、そのまとまり（見直しで分かった、起きなかった回も引ける）。ほかは課題そのものが回を持つ */
const clusterOfIssue = (rv, is) => (is.cluster && ((rv.analysis && rv.analysis.clusters) || []).find((c) => c.id === is.cluster)) || is;

/** 引き出しに出す課題。Compare では、選んだ行のまとまりから来た課題 */
function drawerIssue() {
  if (state.mode === 'analyze') { const is = selIssue(); return is ? { rv: curRunView(), is } : null; }
  const k = state.mode === 'compare' ? selEvidenceKey() : null, rv = k && runCache.get(k[0]);
  const is = rv && issueView(rv).issues.find((x) => x.cluster === k[1]);
  return is ? { rv, is } : null;
}
let drawnIssue = '';
function loadIssueEvidence(rv, is, cluster) {
  const pk = 'is|' + rv.id + '|' + is.id + '|' + (cluster || '');
  if (pending.has(pk)) return;
  pending.add(pk);
  (cluster ? evidenceOf(rv.id, cluster) : issueEvidence(rv.id, is.id)).then(() => { pending.delete(pk); renderDrawer(); }, () => { pending.delete(pk); });
}
/** 絵の形が決まらない課題（evidence が無い）。関わった手を、時刻の順に並べる */
function handsHtml(rv, is, ev) {
  const hands = [...new Set(ev.finding.steps)].map((s) => ev.tm.stepMap.get(s)).filter(Boolean).sort((a, b) => a.t - b.t);
  return (is.actor ? figTop(rv, is.actor, '') : '') + '<div class="hands">' + hands.map((c) => '<div class="hand"><span class="tnum">' + fmtM(c.t) + '</span>' + si(c.icon, 'k-' + is.kind) + '<span>' + esc(c.label) + '</span></div>').join('') + '</div>';
}
/** 課題の引き出しのタブ。資料に書いてあるだけの課題には、記録から出す物（根拠の絵・Detail・JSONL）が無い */
function issueTabs({ rv, is }) {
  const shots = is.cluster && is.evidence && is.evidence.type !== 'screen' && (evCache.get(rv.id + '|' + is.cluster) || {}).shots, bare = onPaper(is) && !ruleOf(rv, is.evidence), paper = !!(is.paper && is.paper.length);
  return [...(bare ? [] : [['ev', '根拠']]), ...(paper ? [['src', '元の文', !bare]] : []), ...(is.asks.length || (is.guess && is.guess.length) ? [['next', '聞くこと', true]] : []), ...(bare ? [] : TABS.slice(shots && shots.length ? 0 : 1))];
}
const issueTab = (own) => { const tabs = issueTabs(own); return (tabs.find((t) => t[0] === state.issueTab) || tabs[0])[0]; };
/** 元の文。課題の文は架空の名前なので、実名の残る資料の前後の行は並べず、引用だけを出す */
const paperHtml = (is) => '<div class="pane src"><div class="lab">' + si('i-doc', '') + '元の文</div>' + is.paper.map((q) => intake.quote(null, { ...q, title: q.doc, about: is.seen === 'elsewhere' ? 'other' : 'own' })).join('') + '</div>';
/** その Run の職場。もう無ければ null */
const intakeOf = (id) => { const e = runEntry(id); return e && e.intake && state.index.intakes.some((x) => x.name === e.intake) ? e.intake : null; };
/** 上に立っている推測。押すと、その推測を置いた所が職場で開く */
const guessRows = (rv, is) => guessesOf(is).map((g) => (g.path && intakeOf(rv.id) ? '<button type="button" class="ask-row" data-guess="' + esc(g.path) + '">' : '<div class="ask-row">') + intake.mk('g') + '<span>' + esc(g.text) + '</span>' + (g.path && intakeOf(rv.id) ? '</button>' : '</div>')).join('');
function renderIssue({ rv, is }, again) {
  const tab = issueTab({ rv, is }), key = [rv.id, is.id, state.clause, tab, state.mode, $('drBody').clientWidth].join('|'), body = $('drBody');
  if (key === drawnIssue && !again) return;
  body.dataset.show = tab;
  if (tab === 'ev' || tab === 'src' || tab === 'next') {
    drawnIssue = key;
    // 描き方を知らない形（ほかの版の分析）は、絵の無い課題と同じに、関わった手を並べる
    const draw = figOf(rv, is), e = draw ? is.evidence : null, rule = ruleOf(rv, e);
    const seen = e ? null : evCache.get(rv.id + '|' + is.id + '|');
    const bare = !issueTabs({ rv, is }).some((t) => t[0] === 'ev'), paper = is.paper && is.paper.length ? paperHtml(is) : '', guess = guessRows(rv, is);
    if (!e && !seen && !bare) { drawnIssue = ''; loadIssueEvidence(rv, is); }
    const clause = state.clause && rule ? rule.clauses.find((c) => c.id === state.clause) : null, asks = once((clause && clause.asks) || is.asks);
    body.innerHTML = (bare ? '' : '<div class="pane ev"><div class="lab">' + (is.seen ? si('i-play', '') : '') + '根拠<button type="button" class="ib" data-act="again" title="もう一度"><svg class="i"><use href="#i-runs"/></svg></button></div><div class="fig go" id="fig"></div></div>') + paper +
      (asks.length ? '<div class="pane next"><div class="lab">次に聞くこと</div>' + askGroups(asks).map(([to, list], i) => '<div class="blk">' + whoHead(rv, to) + (i ? '' : guess) + list.map((a) => '<div class="ask-row">' + noHtml(issueNo(rv, is)) + kindIcon(is.kind) + '<span>' + esc(a.text) + '</span></div>').join('') + '</div>').join('') + '</div>' : guess ? '<div class="pane next"><div class="lab">' + intake.mk('g') + '推測</div>' + guess + '</div>' : '');
    const fig = $('fig');
    if (fig) fig.innerHTML = e ? FIG[draw](rv, is, e, fig.clientWidth) : seen && !seen.missing ? handsHtml(rv, is, seen) : '';
    return;
  }
  const ev = is.cluster ? evCache.get(rv.id + '|' + is.cluster) : evCache.get(rv.id + '|' + is.id + '|');
  if (!ev) {
    body.innerHTML = '<div class="pane"><div class="tl-note">読み込み中…</div></div>';
    loadIssueEvidence(rv, is, is.cluster);
    return;
  }
  drawnIssue = key;
  const note = is.note ? '<div class="blk"><div class="jtxt"><b>#' + is.note.trial + '</b>' + esc(is.note.text) + '</div></div>' : '';
  if (is.cluster) { body.innerHTML = evidenceDrawer(ev, is.title, tab, note).html; return; }
  if (ev.missing) { body.innerHTML = '<div class="pane"><div class="tl-note">このつまずきの記録が見つからない。</div></div>'; return; }
  body.innerHTML = tab === 'detail'
    ? '<div class="pane">' + note + '<div class="blk"><div class="lab">Fact</div>' + kvHtml([[ranOf(rv, is.n), is.n + unitOf(rv, is.n) + '中 ' + is.trials.length + unitOf(rv, is.n) + (is.trials.length < is.n ? '（' + is.trials.map((n) => '#' + n).join(' ') + '）' : '')]]) + whichHtml(rv, ev.trial) + factLines(ev.facts, rv) + '</div></div>'
    : '<div class="pane"><div class="file-lab">' + esc(rv.id + '/' + (rv.trials.length > 1 ? 'trial-' + p2(ev.trial) + '/' : '')) + 'facts.jsonl</div>' + ev.facts.map((x) => '<div class="pre wrap sm" style="margin-bottom:6px">' + esc0(x.raw) + '</div>').join('') + '</div>';
}
/** 書類の絵から、書類の中身を開く */
function openDoc(d) {
  $('lbTitle').textContent = d.title;
  $('lbBody').innerHTML = kvHtml(d.fields.map((f) => [f.name || '', f.text]));
  $('lbVeil').classList.add('on', 'doc');
}

/* ================= render: drawer ================= */
function hlYaml(src) {
  return esc0(src).split('\n').map((l) => {
    if (/^\s*#/.test(l)) return '<span class="yc">' + l + '</span>';
    const m = /^(\s*(?:-\s+)?)([^\s:#][^:#]*?)(:)(\s.*|)$/.exec(l);
    if (m) return m[1] + '<span class="yk">' + m[2] + '</span>' + m[3] + m[4].replace(/(&quot;[^&]*&quot;|"[^"]*")/g, '<span class="ys">$1</span>');
    return l;
  }).join('\n');
}

/** 写真の名前: 撮る前の手の時刻と操作。ファイルの名前は横の file に出る */
function shotLabel(tm, s) {
  const c = tm.stepMap.get(s.no);
  return c && c.row === s.actor ? fmtS(c.to) + ' ' + c.label + '後' : s.name.replace(/\.(jpe?g|png)$/, '');
}
function shotsForClip(tm, c) {
  if (c.kind !== 'step') return [];
  return tm.shots.filter((s) => s.actor === c.row && s.no <= c.step)
    .sort((a, b) => b.no - a.no || (a.w ? 1 : 0) - (b.w ? 1 : 0)).slice(0, 8)
    .map((s) => ({ name: s.name, url: shotUrl(tm.run, tm.trial, s.name), label: shotLabel(tm, s) + (s.w ? ' · 待機後' : s.no === c.step ? ' · この手' : ''), info: s.info, no: s.no, actor: s.actor, desktop: !!(s.info && s.info.kind === 'desktop') }));
}

function screenHtml(shots, emptyText, extraKv, side) {
  if (!shots.length) {
    return '<div class="pane flush"><div class="cap-wrap"><div class="cap" style="cursor:default"><div class="cap-none">' + esc(emptyText) + '</div></div></div>' +
      ((extraKv && extraKv.length) || side ? '<div class="cap-meta">' + (side || '') + kvHtml(extraKv || []) + '</div>' : '') + '</div>';
  }
  state.shotIdx = clamp(state.shotIdx, 0, shots.length - 1);
  const s = shots[state.shotIdx];
  lastShot = { url: s.url, title: s.title || s.label };
  // デスクトップの画面はブラウザーの画面と同じ並びに出し、窓のアイコンと窓の題で見分ける
  const isDesk = (x) => !!(x.desktop || (x.info && x.info.kind === 'desktop'));
  const apps = shots.map((x, j) => '<button type="button" class="item" data-shot="' + j + '" aria-current="' + (j === state.shotIdx) + '">' + (isDesk(x) ? si('i-window', 'c-keep', 'デスクトップ') : '') + '<span class="nm">' + esc(x.label) + '</span></button>').join('');
  const wins = s.info && Array.isArray(s.info.windows) ? s.info.windows.join(' / ') : '';
  const kv = [['file', s.name]].concat(s.info ? [['shot at', s.info.tc], isDesk(s) ? ['screen', 'desktop'] : ['url', s.info.url], ['windows', wins]] : []).concat(extraKv || []);
  return '<div class="pane flush"><div class="apps">' + apps + '</div>' +
    '<div class="cap-wrap"><div class="cap" data-act="zoom" title="拡大"><img src="' + esc(s.url) + '" alt="' + esc(s.label) + '">' +
    '<button type="button" class="ib cap-zoom" data-act="zoom" title="拡大"><svg class="i"><use href="#i-expand"/></svg></button></div></div>' +
    '<div class="cap-meta">' + (side || '') + kvHtml(kv) + '</div></div>';
}

/* --- まとめた手（待つ・見回り ×n）。中の手を並べ、押すとその手を開く --- */
function memberList(g) {
  return '<div class="lab">中の手 ' + g.members.length + '</div><div class="link-list mem">' + g.members.map((m) =>
    '<button type="button" class="item" data-pick="' + esc(m.key) + '" title="' + esc(clipTip(m)) + '"><span class="at">' + fmtS(m.t) + '</span>' +
    (m.sev ? sevIcon(m.sev) : '') + '<svg class="si" aria-hidden="true"><use href="#' + m.icon + '"/></svg><span class="nm">' + esc(m.label) + '</span></button>').join('') + '</div>';
}

function groupDrawer(tm, g) {
  const rowName = (tm.rows.find((r) => r.id === g.row) || {}).name || g.row;
  const last = g.members[g.members.length - 1];
  const span = fmtS(g.t) + '–' + fmtS(last.t);
  const title = span + ' · ' + rowName + ' · ' + g.label;
  const dirName = tm.trial != null && curRunView() && curRunView().trials.length > 1 ? 'trial-' + p2(tm.trial) + '/' : '';
  const kinds = {};
  g.members.forEach((m) => { const k = m.line.o.action ? m.line.o.action.type : '—'; kinds[k] = (kinds[k] || 0) + 1; });
  const kindTxt = Object.keys(kinds).map((k) => k + ' ' + kinds[k]).join(' · ');
  const findings = [...new Map(g.findings.map((x) => [x.f, x])).values()];
  if (state.tab === 'screen') {
    const shots = shotsForClip(tm, last).map((x) => Object.assign(x, { title: rowName + ' · ' + x.label + ' · ' + fmtS(last.t) }));
    return { title, html: screenHtml(shots, 'この Actor の画面の写真が、この間より前に無い。', [['actor', rowName], ['steps', g.members[0].step + '–' + last.step]], memberList(g) + '<div style="height:12px"></div>') };
  }
  if (state.tab === 'detail') {
    const warnFacts = g.facts.filter((f) => factSev(f.o));
    const left = '<div class="lab">Fact</div>' + kvHtml([['time', span], ['actor', rowName], ['手', g.members.length + ' 手（' + kindTxt + '）']]) + factLines(warnFacts, runCache.get(tm.run)) + '<div style="height:12px"></div>' + memberList(g);
    const right = findings.length ? judgeBlocks(findings, runCache.get(tm.run)) : '';
    return { title, html: '<div class="pane">' + left + '</div>' + (right ? '<div class="pane">' + right + '</div>' : '') };
  }
  const html = '<div class="pane"><div class="file-lab">' + esc(dirName) + 'actors.jsonl</div>' + g.members.map((m) => '<div class="pre wrap sm" style="margin-bottom:6px">' + esc0(m.line.raw) + '</div>').join('') + '</div>' +
    '<div class="pane"><div class="file-lab">' + esc(dirName) + 'facts.jsonl</div>' + (g.facts.length ? g.facts.map((f) => '<div class="pre wrap sm" style="margin-bottom:6px">' + esc0(f.raw) + '</div>').join('') : '<div class="sub-note">この間の手に付いた事実は無い</div>') + '</div>';
  return { title, html };
}

/** 下に並べる事実が、どの回（どの 1 日）の物か。1 回だけの Run では出さない */
function whichHtml(rv, trial) {
  const t = rv.trials.length > 1 && rv.trials.find((x) => x.trial === trial);
  return t ? '<div class="lab which">#' + trial + (daysIn(rv) > 1 && t.day ? ' · ' + t.day + ' つ目の 1 日' : '') + '</div>' : '';
}
function factLines(facts, rv) {
  if (!facts.length) return '';
  return '<div class="fact-list">' + facts.map((f) => { const s = esc(factSummary(f.o, f.act, rv)); return '<div class="fl"><span>' + esc(f.o.tc || '') + '</span><span class="ty">' + esc(f.o.type) + '</span><span class="sm" title="' + s + '">' + s + '</span></div>'; }).join('') + '</div>';
}

function judgeBlocks(items, rv, mark = true) {
  return items.map(({ f, cluster }) =>
    '<div class="blk"><div class="lab">Judge</div><div class="jrow">' + (mark ? sevIcon(findingSev(f)) : '') + causeChip(f.cause) + '<span class="nm">' + esc(f.title) + '</span>' + (cluster ? '<span class="rr">' + ranOf(rv, ratedOf(cluster)) + ' ' + rateTxt(cluster, unitOf(rv, ratedOf(cluster))) + '</span>' : '') + '</div>' +
    '<div class="jtxt"><b>事実</b>' + esc(f.observed) + '</div>' +
    (f.evidence?.quotes?.length ? '<div class="jtxt"><b>画面の引用</b>' + f.evidence.quotes.map(q => '「' + esc(q) + '」').join('、') + '</div>' : '') +
    (f.effect === 'screen_only' ? '<div class="jtxt"><b>画面の食い違い</b>この回では誰も止まらなかった</div>' :
      '<div class="jtxt"><b>Actor の見立て</b>' + esc(f.actor_view) + '</div><div class="jtxt"><b>影響</b>' + esc(f.impact) + '</div>') +
    (f.root_cause ? '<div class="jtxt"><b>原因</b>' + esc(f.root_cause) + '</div>' : '') + (f.fix ? '<div class="jtxt"><b>直す案</b>' + esc(f.fix) + '</div>' : '') + '</div>').join('');
}

/* --- 分岐と Checkpoint（docs/artifact-schema.md §8）。Checkpoint の中身（state・secret・volumes）は読まず、目録（run_meta・restore_check）だけを出す --- */
const openBtn = (runId, trial, key, label) => '<button type="button" class="btn" data-open-run="' + esc(runId) + '" data-open-trial="' + (trial == null ? '' : trial) + '" data-open-key="' + esc(key || '') + '"><svg class="i"><use href="#i-jump"/></svg>' + esc(label) + '</button>';
const parentLabel = (b) => b.parent_run_id + (b.parent_trial != null ? ' #' + b.parent_trial : '');

function branchPanes(tm, c) {
  const b = c.branch || {};
  const rs = b.restore || {};
  const okTxt = (o) => (o === true ? 'ok' : o === false ? 'NG' : '');
  const scen = (b.scenario || '') + (b.same_scenario === true ? '（親と同じ）' : b.same_scenario === false && b.parent_scenario ? '（親は ' + b.parent_scenario + '）' : '');
  const kv = [['time', fmtS(c.t)], ['parent', parentLabel(b)], ['checkpoint', b.checkpoint_id], ['virtual_t', b.virtual_t], ['scenario', scen],
    ['events', (b.events_added || []).length + ' 件足した · ' + (b.events_skipped || []).length + ' 件は使わず']];
  const parentKey = b.checkpoint_id ? 'e' + b.checkpoint_id : '';
  let left = '<div class="lab">Branch</div>' + kvHtml(kv);
  if (b.parent_run_id) {
    const known = !!runEntry(b.parent_run_id);
    left += known ? '<div class="dr-actions">' + openBtn(b.parent_run_id, b.parent_trial == null ? 1 : b.parent_trial, parentKey, '親の Run（' + parentLabel(b) + '）を開く') + '</div>'
      : '<div class="sub-note">親の Run（' + esc(b.parent_run_id) + '）は runs/ に無い。</div>';
  }
  const added = b.events_added || [];
  const skipped = b.events_skipped || [];
  if (added.length || skipped.length) {
    left += '<div class="lab" style="margin-top:12px">Scenario の Event</div><div class="fact-list">' +
      added.map((id) => '<div class="fl"><span></span><span class="ty">' + esc(typeof id === 'object' ? id.id : id) + '</span><span class="sm">足した</span></div>').join('') +
      skipped.map((s) => '<div class="fl"><span></span><span class="ty">' + esc(s.id) + '</span><span class="sm">' + esc(REASON_LABEL[s.reason] || s.reason || '使わず') + '</span></div>').join('') + '</div>';
  }
  let right = '<div class="lab">Restore</div>' + kvHtml([['ok', okTxt(rs.ok)], ['checked', rs.checked], ['failed', Array.isArray(rs.failed) ? rs.failed.length : rs.failed],
    ['volumes', rs.volumes_ms != null ? rs.volumes_ms + ' ms' : ''], ['observe', rs.observe_ms != null ? rs.observe_ms + ' ms' : ''], ['prepare', rs.prepare_ms != null ? rs.prepare_ms + ' ms' : ''], ['bytes', fmtBytes(rs.bytes)]]);
  const rc = tm.restoreCheck;
  if (rc && Array.isArray(rc.checks) && rc.checks.length) {
    right += '<div class="lab" style="margin-top:12px">Restore check</div><div class="fact-list chk">' + rc.checks.map((k) =>
      '<div class="fl">' + (k.ok ? si('i-ok', 'c-ok', 'ok') : si('i-err', 'c-over', 'NG')) + '<span class="ty" title="' + esc(k.name) + '">' + esc(k.name) + '</span><span class="sm" title="' + esc(k.detail || '') + '">' + esc(k.detail || '') + '</span></div>').join('') + '</div>';
  }
  return { left, right };
}

// fired_events は実データでは件数（数）、pending_events は id の配列。どちらの形でも「n 件」にする。
function evCount(v) {
  if (Array.isArray(v)) return v.length + ' 件' + (v.length && v.length <= 3 && v.every((x) => typeof x === 'string') ? '（' + v.join('・') + '）' : '');
  return typeof v === 'number' ? v + ' 件' : '';
}

function checkpointPanes(tm, c) {
  const o = c.facts[0] ? c.facts[0].o : {};
  const cp = (tm.checkpoints || []).find((x) => x.id === c.cpId) || null;
  if (o.type === 'checkpoint_missed') {
    return { left: '<div class="lab">Checkpoint</div>' + kvHtml([['time', fmtS(c.t)], ['id', c.cpId], ['結果', '取れなかった'], ['理由', o.reason]]) + '<div class="sub-note">取れなかった Checkpoint からは分岐できない。</div>', right: '' };
  }
  const sz = (cp && cp.sizes) || {};
  const kv = [['time', fmtS(c.t)], ['id', c.cpId], ['trigger', cp ? triggerText(cp.trigger) : ''], ['virtual_t', cp ? cp.virtual_t : ''],
    ['size', fmtBytes(sz.total_bytes)], ['volumes', fmtBytes(sz.volumes_bytes)], ['state', fmtBytes(sz.state_bytes)],
    ['mail', cp && cp.mail_count != null ? cp.mail_count + ' 通' : ''], ['起きた Event', cp ? evCount(cp.fired_events) : ''], ['これから起きる Event', cp ? evCount(cp.pending_events) : '']];
  let left = '<div class="lab">Checkpoint</div>' + kvHtml(kv) + '<div class="sub-note">中身（状態・トークン・ボリューム）は UI からは配らない。分岐は worldsim run --from で作る。</div>';
  if (cp && cp.timings) left += '<div class="lab" style="margin-top:12px">Timings</div>' + kvHtml(Object.keys(cp.timings).map((k) => [k, typeof cp.timings[k] === 'number' ? cp.timings[k] + ' ms' : cp.timings[k]]));
  // この Checkpoint から分かれた Run（一覧にあるもの）
  const kids = (state.index ? state.index.runs : []).filter((r) => r.branch && r.branch.parent_run_id === tm.run && r.branch.checkpoint_id === c.cpId);
  let right = '<div class="lab">この Checkpoint から分かれた Run</div>';
  right += kids.length ? '<div class="link-list">' + kids.map((r) => '<button type="button" class="item" data-open-run="' + esc(r.id) + '" data-open-trial="1" data-open-key="branch" title="' + esc(r.id) + '">' +
    si('i-branch', 'c-keep', '分岐') + '<span class="nm">' + esc(r.id) + '</span><span class="at">' + (r.scenario ? esc(r.scenario) : '') + '</span></button>').join('') + '</div>'
    : '<div class="sub-note">この Checkpoint から分かれた Run は、いまの runs/ に無い。</div>';
  return { left, right };
}

function clipDrawer(tm, c) {
  const rowName = (tm.rows.find((r) => r.id === c.row) || {}).name || c.row;
  const title = fmtS(c.t) + ' · ' + rowName + ' · ' + c.label;
  const dirName = tm.trial != null && curRunView() && curRunView().trials.length > 1 ? 'trial-' + p2(tm.trial) + '/' : '';
  if (state.tab === 'screen') {
    if (c.variant === 'branch') return { title, html: screenHtml([], 'この時刻に Checkpoint から分かれた。画面は無い（Detail に親・Checkpoint・復元の結果）。', [['time', fmtS(c.t)]]) };
    if (c.variant === 'checkpoint') return { title, html: screenHtml([], 'Checkpoint は世界の状態の保存で、画面は無い（Detail に目録）。', [['time', fmtS(c.t)]]) };
    if (c.kind === 'env') return { title, html: screenHtml([], 'Environment（Scenario の Event）に画面は無い。', [['time', fmtS(c.t)]]) };
    const o = c.line.o;
    return { title, html: screenHtml(shotsForClip(tm, c).map((x) => Object.assign(x, { title: rowName + ' · ' + x.label + ' · ' + x.name })), 'この Actor の画面の写真が、この手より前に無い（画面が変わったときだけ撮る）。', [['actor', rowName], ['step', o.step], ['action', actText(o)]]) };
  }
  if (state.tab === 'detail') {
    if (c.variant === 'branch' || c.variant === 'checkpoint') {
      const pn = c.variant === 'branch' ? branchPanes(tm, c) : checkpointPanes(tm, c);
      return { title, html: '<div class="pane">' + pn.left + '</div>' + (pn.right ? '<div class="pane">' + pn.right + '</div>' : '') };
    }
    const af = c.facts.filter((f) => f.o.type === 'action_result').map((f) => f.o);
    const others = c.facts.filter((f) => f.o.type !== 'action_result');
    const kv = [['time', fmtS(c.t)], ['actor', c.kind === 'env' ? 'scenario' : rowName]], rv = runCache.get(tm.run);
    if (c.kind === 'step') { kv.push(['step', c.line.o.step]); kv.push(['action', actText(c.line.o)]); }
    af.forEach((o) => { kv.push(['ok', String(o.ok)]); if (o.kind === 'desktop') kv.push(['via', 'desktop']); if (o.ms != null) kv.push(['ms', o.ms]); if (o.rtt != null) kv.push(['rtt', o.rtt + ' ms']); if (o.error_code) kv.push(['error_code', o.error_code]); if (o.error_detail) kv.push(['error_detail', trunc(o.error_detail, 160)]); });
    if (c.kind === 'env') { const o = c.facts[0].o; Object.keys(o).forEach((k) => { if (!['id', 't', 'tc', 'w', 'type'].includes(k)) { const v = named(rv, o[k]); kv.push([k, typeof v === 'object' ? JSON.stringify(v) : v]); } }); }
    const ev = c.kind === 'env' && tm.scenario && c.eventId ? (tm.scenario.events || []).find((e) => e.id === c.eventId) : null;
    let left = '<div class="lab">Fact</div>' + kvHtml(kv) + factLines(c.kind === 'env' ? c.facts.slice(1) : others, rv);
    if (ev) left += '<div class="lab" style="margin-top:12px">Scenario</div>' + kvHtml([['event', ev.id], ['type', ev.type], ['at', ev.at]].concat(ev.action ? [['kind', ev.action.kind], ['subject', ev.action.subject]] : []));
    let right = '';
    if (c.kind === 'step') {
      const o = c.line.o;
      right += '<div class="blk"><div class="lab ai">Actor</div>' + (o.observation_excerpt ? '<div class="kv" style="margin-bottom:6px"><span class="k">obs</span><span class="v">' + esc(trunc(o.observation_excerpt, 220)) + '</span></div>' : '') +
        '<div class="say">' + esc(o.thought || '') + '</div><div class="act">' + esc(o.action ? JSON.stringify(o.action) : '（手なし）') + '</div>' +
        (o.result ? '<div class="kv" style="margin-top:6px"><span class="k">result</span><span class="v">' + esc(trunc(o.result, 240)) + '</span></div>' : '') + '</div>';
    }
    if (c.findings.length) right += judgeBlocks(c.findings, rv);
    return { title, html: '<div class="pane">' + left + '</div>' + (right ? '<div class="pane">' + right + '</div>' : '') };
  }
  let html = '';
  // 分岐・Checkpoint は、目録（run_meta.json）の該当部分も JSON のまま見せる
  if (c.variant === 'branch' && c.branch) html += '<div class="pane"><div class="file-lab">' + esc(dirName) + 'run_meta.json（branch）</div><div class="pre wrap sm">' + esc0(JSON.stringify(c.branch, null, 2)) + '</div></div>';
  if (c.variant === 'checkpoint') { const cp = (tm.checkpoints || []).find((x) => x.id === c.cpId); if (cp) html += '<div class="pane"><div class="file-lab">' + esc(dirName) + 'run_meta.json（checkpoints[]）</div><div class="pre wrap sm">' + esc0(JSON.stringify(cp, null, 2)) + '</div></div>'; }
  if (c.kind === 'step') html += '<div class="pane"><div class="file-lab">' + esc(dirName) + 'actors.jsonl</div><div class="pre wrap sm">' + esc0(c.line.raw) + '</div></div>';
  html += '<div class="pane"><div class="file-lab">' + esc(dirName) + 'facts.jsonl</div>' + (c.facts.length ? c.facts.map((f) => '<div class="pre wrap sm" style="margin-bottom:6px">' + esc0(f.raw) + '</div>').join('') : '<div class="sub-note">この手に付いた事実は無い</div>') + '</div>';
  return { title, html };
}

function evidenceDrawer(ev, titleText, tab, extraDetail) {
  if (!ev) return { title: titleText, html: '<div class="pane"><div class="tl-note">読み込み中…</div></div>' };
  if (ev.missing) return { title: titleText, html: '<div class="pane"><div class="tl-note">この摩擦の根拠（Judge の記録）が見つからない。</div></div>' };
  const f = ev.finding, rv = runCache.get(ev.runId), actor = f.actor && personOf(rv, f.actor).name;
  const title = titleText + ' · ' + ev.runId + ' #' + ev.trial;
  if (tab === 'screen') {
    const shots = ev.shots.map((p) => { const name = p.split('/').pop(); const sh = ev.tm.shots.find((x) => x.name === name); const label = sh ? shotLabel(ev.tm, sh) : name.replace(/\.(jpe?g|png)$/, ''); return { name, url: shotUrl(ev.runId, ev.trial, name), label, info: sh ? sh.info : null, title: ev.runId + ' #' + ev.trial + ' · ' + label + ' · ' + name }; });
    return { title, html: screenHtml(shots, 'この摩擦に画面の写真は付いていない。', [['evidence', ev.time], ['actor', actor]]) };
  }
  if (tab === 'detail') {
    // Analyze の課題は、並びが重さを言う。評価役の付けた別の重さは、ここでは出さない（JSONL の札で読める）
    const c = ev.cluster, sev = state.mode !== 'analyze';
    const left = '<div class="lab">Fact</div>' + kvHtml([['cluster', c.id], ['title', c.title], ['cause', causeText(c.cause)], sev && ['severity', c.severity], ['k/N', rateTxt(c, unitOf(rv, ratedOf(c)))], ['trials', (c.trials || []).map((n) => '#' + n).join(' ')], ['time', ev.time], ['actor', actor], ['steps', (f.steps || []).join(', ')]]) + whichHtml(rv, ev.trial) + factLines(ev.facts, rv) + (extraDetail || '');
    const right = judgeBlocks([{ f, cluster: c }], rv, sev);
    return { title, html: '<div class="pane">' + left + '</div><div class="pane">' + right + '</div>' };
  }
  const dir = (curRunView() && ev.runId === state.runId && curRunView().trials.length <= 1) ? '' : 'trial-' + p2(ev.trial) + '/';
  const html = '<div class="pane"><div class="file-lab">' + esc(ev.runId + '/' + dir) + 'facts.jsonl</div>' + (ev.facts.length ? ev.facts.map((x) => '<div class="pre wrap sm" style="margin-bottom:6px">' + esc0(x.raw) + '</div>').join('') : '<div class="sub-note">根拠の事実が記録に無い</div>') + '</div>' +
    '<div class="pane"><div class="file-lab">' + esc(ev.runId) + '/judge.json（findings[' + ev.index + ']）</div><div class="pre wrap sm">' + esc0(JSON.stringify(f, null, 2)) + '</div></div>';
  return { title, html };
}

function currentDrawer() {
  const m = state.mode;
  const sel = state.sel[m];
  if (!sel) return null;
  if (sel.kind === 'def') return { title: sel.path, html: '<div class="pane"><div class="pre">' + hlYaml(sel.yaml) + '</div></div>', def: true };
  if (m === 'studio') {
    const tm = curTrial();
    if (!tm || sel.run !== state.runId || sel.trial !== state.trial) return null;
    const c = clipByKey(tm, sel.key);
    return c ? (c.kind === 'group' ? groupDrawer(tm, c) : clipDrawer(tm, c)) : null;
  }
  const k = selEvidenceKey();
  if (!k) return null;
  const ev = evCache.get(k[0] + '|' + k[1]);
  if (!ev) {
    const pk = 'ev|' + k.join('|');
    if (!pending.has(pk)) { pending.add(pk); evidenceOf(k[0], k[1]).then(() => { pending.delete(pk); renderDrawer(); }, () => { pending.delete(pk); evCache.set(k[0] + '|' + k[1], { missing: true }); renderDrawer(); }); }
  }
  const cmp = curCmp(), fr = cmp.compare.frictions[sel.i];
  const extra = '<div class="lab" style="margin-top:12px">Compare</div>' + kvHtml([['状態', STATUS[stOf(fr)].label], ['A', (fr.a ? fr.a.id + ' · ' + fr.a.title + ' · ' : '一覧に無い · ') + sideTxt(fr, 'a')], ['B', (fr.b ? fr.b.id + ' · ' + fr.b.title + ' · ' : '一覧に無い · ') + sideTxt(fr, 'b')], ['起きた割合の変化', changeText(fr)]]);
  return evidenceDrawer(ev || null, STATUS[stOf(fr)].label + ' · ' + rowTitle(fr), state.tab, extra);
}

const TABS = [['screen', 'Screen'], ['detail', 'Detail'], ['log', 'JSONL']];
function renderDrawer() {
  const m = state.mode;
  const wait = state.wait && m === 'analyze' && !small(), open = (wait && (runEntry(state.runId) || {}).issues !== 0) || !!(state.open[m] && state.sel[m]);
  const app = $('app'), was = app.classList.contains('drawer-open');
  app.classList.toggle('drawer-open', open);
  $('btnInspector').setAttribute('aria-pressed', String(open));
  if (intake.renderDrawer()) { drawnIssue = ''; return; }
  if (!open) { drawnIssue = ''; return; }
  if (wait && !state.sel[m]) { $('drawer').classList.add('is'); waitDrawer(); return; }
  const own = state.sel[m].kind === 'def' ? null : drawerIssue();
  $('drawer').classList.toggle('is', !!own);
  if (!was && own) $('drawer').classList.add('in');
  const d = own ? null : currentDrawer(), isDef = !!(d && d.def);
  const tabs = isDef ? [['log', 'YAML']] : own ? issueTabs(own) : TABS;
  const cur = isDef ? 'log' : own ? issueTab(own) : state.tab, sig = tabs.flat().join('|');
  if ($('drTabs').dataset.sig !== sig) {
    $('drTabs').dataset.sig = sig;
    $('drTabs').innerHTML = tabs.map(([t, name, small]) => '<button type="button" role="tab" data-tab="' + t + '"' + (small ? ' class="only-s"' : '') + '>' + name + '</button>').join('');
  }
  document.querySelectorAll('#drTabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === cur)));
  $('btnJump').hidden = isDef || !(own ? own.is.refs.length : m === 'compare');
  const title = own ? own.is.title : d ? d.title : '';
  $('drTitle').innerHTML = (own ? noHtml(issueNo(own.rv, own.is)) + kindIcon(own.is.kind) : '') + '<span class="tt">' + esc(title) + '</span>' + (own ? guessMark(own.is) : '');
  $('drTitle').title = title;
  if (own) { renderIssue(own); return; }
  drawnIssue = '';
  delete $('drBody').dataset.show;
  $('drBody').innerHTML = d ? d.html : '<div class="pane"><div class="tl-note">読み込み中…</div></div>';
}

/* ================= 描き直し ================= */
function renderAll() {
  renderMode(); renderCtx(); renderBrowser(); renderTransport();
  if (state.mode === 'studio') renderStudio();
  else if (state.mode === 'analyze') renderAnalyze();
  else { renderCompare(); }
  renderDrawer();
  ensureLoaded();
  intake.sync();
  if (state.mode === 'compare') ensureCompare();
}

/* ================= 操作 ================= */
function setMode(m) {
  if (m !== 'studio') setPlaying(false);
  state.mode = m; state.fresh = true;
  if (m === 'compare') pickCompareDefaults();
  if (m === 'analyze') openFirstIssue();
  renderAll();
}

function pickCompareDefaults() {
  const runs = analyzedRuns();
  if (runs.length < 2) return;
  const ok = (id) => runs.some((r) => r.id === id);
  if (!ok(state.cmpA) || !ok(state.cmpB) || state.cmpA === state.cmpB) {
    const old = runs.slice().sort((a, b) => a.mtime - b.mtime);
    const cur = ok(state.runId) ? state.runId : old[old.length - 1].id;
    const other = old.filter((r) => r.id !== cur);
    const prev = other.length ? other[other.length - 1] : null;
    state.cmpB = cur;
    state.cmpA = prev ? prev.id : cur;
  }
}

function setPlaying(p) {
  state.playing = p;
  clearInterval(timer); timer = null;
  const tm = curTrial();
  if (p && tm) {
    state.head = false;
    if (state.t >= tm.last) state.t = tm.start;
    timer = setInterval(() => {
      state.t = Math.min(tm.last, state.t + state.speed * 6000);
      updatePlayhead(true);
      if (state.t >= tm.last) { setPlaying(false); state.head = true; }
    }, 100);
  }
  $('playUse').setAttribute('href', state.playing ? '#i-pause' : '#i-play');
}

/* 分岐・Checkpoint のクリップに画面は無い。Screen タブにいたら Detail に寄せ、ほかのクリップに移ったら戻す */
function autoTab(c) {
  if (c.variant && state.tab === 'screen') { state.tab = 'detail'; state.autoTab = true; }
  else if (!c.variant && state.autoTab && state.tab === 'detail') { state.tab = 'screen'; state.autoTab = false; }
  else if (state.tab !== 'detail') state.autoTab = false;
}

/* 親の Run の Checkpoint ⇄ 分岐の Run の分岐の印、のあいだを行き来する */
async function openClip(runId, trial, key) {
  if (!runEntry(runId)) return;
  setPlaying(false);
  try {
    const rv = await loadRun(runId);
    const nums = rv.trials.length ? rv.trials.map((t) => t.trial) : [1];
    const n = nums.includes(trial) ? trial : nums[0];
    const tm = await loadTrial(runId, n);
    pickDefsOf(runId);
    state.runId = runId; state.trial = n; state.mode = 'studio'; state.sel.analyze = null;
    const c = clipByKey(tm, key) || nearestClip(tm);
    state.sel.studio = c ? { kind: 'clip', run: runId, trial: n, key: c.key } : null;
    state.open.studio = !!c;
    state.t = c ? c.t : tm.start; state.head = false; state.shotIdx = 0;
    if (c) autoTab(c);
    renderAll();
    if (c) { const el = $('tlBody').querySelector('[data-clip="' + CSS.escape(c.key) + '"]'); if (el) ensureVisible(el.offsetLeft); }
  } catch (_) { renderAll(); }
}

function selectClip(key, openDrawer, follow) {
  const tm = curTrial();
  if (!tm) return;
  const c = clipByKey(tm, key);
  if (!c) return;
  state.sel.studio = { kind: 'clip', run: state.runId, trial: state.trial, key };
  state.t = c.t; state.head = false;
  state.shotIdx = 0;
  autoTab(c);
  if (openDrawer) state.open.studio = true;
  renderStudio(); renderDrawer();
  updatePlayhead(!!follow);
  if (follow) { const el = $('tlBody').querySelector('[data-clip="' + CSS.escape(key) + '"]'); if (el) ensureVisible(el.offsetLeft); }
}

function nearestClip(tm) {
  let pick = null;
  for (const c of tm.clips) { if (c.t <= state.t + 1) pick = c; else break; }
  return pick || tm.clips[0] || null;
}

function stepClip(dir) {
  const tm = curTrial();
  if (!tm || !tm.clips.length) return;
  const sel = state.sel.studio && state.sel.studio.kind === 'clip' && state.sel.studio.run === state.runId && state.sel.studio.trial === state.trial ? state.sel.studio : null;
  // 時間軸に見えている並び（閉じたまとまりは 1 つ）で前後へ動く
  const seq = visibleClips(tm, tm.clips, curPpm(tm), sel && sel.key);
  // 時刻の線が選んだ手の所にあれば、その手の前後へ（同じ時刻の手も 1 つずつ）。
  // 目盛りや再生で線がほかへ動いていれば、線の位置の前後へ
  const i = sel ? seq.findIndex((c) => c.key === sel.key) : -1;
  let pos;
  if (i >= 0 && Math.abs(state.t - clamp(seq[i].t, tm.start, tm.end)) <= 1) pos = i + dir;
  else if (dir > 0) pos = seq.findIndex((c) => c.t > state.t + 1);
  else { pos = -1; seq.forEach((c, j) => { if (c.t < state.t - 1) pos = j; }); }
  if (pos < 0 || pos >= seq.length) return;
  setPlaying(false);
  selectClip(seq[pos].key, false, true);
}

function toggleInspector() {
  const m = state.mode;
  if (intake.on() && (!state.sel.studio || state.sel.studio.kind !== 'def')) { intake.toggle(); return; }
  if (state.open[m]) state.open[m] = false;
  else {
    if (!state.sel[m]) {
      if (m === 'studio') { const tm = curTrial(); const c = tm && nearestClip(tm); if (c) state.sel.studio = { kind: 'clip', run: state.runId, trial: state.trial, key: c.key }; }
      else if (m === 'analyze') { const is = issueView(curRunView()).issues[0]; if (is) state.sel.analyze = { kind: 'issue', id: is.id }; }
      else { const r = cmpRows().filter((x) => state.chip === 'all' || x.st === state.chip)[0]; if (r) state.sel.compare = { kind: 'friction', i: r.i }; }
    }
    if (state.sel[m]) state.open[m] = true;
  }
  if (state.mode === 'studio') renderStudio(); else if (state.mode === 'analyze') renderAnalyze(); else renderCompare();
  renderDrawer();
}

async function openDef(type, id) {
  const own = runDefs()[type + 's'].find((d) => d.id === id) || {};
  if (own.intake || id.startsWith('intake:')) { await intake.open(own.intake || id.slice(7), { day: (own.day || 1) - 1 }); return; }
  state.main = 'run'; state.intake = null;
  if (type === 'world') pickWorld(id); else { state.scenario = id; if (!scenariosFor(state.world).some((s) => s.id === id)) state.world = null; }
  try {
    const d = await api('/def/' + type + '/' + enc(id));
    state.sel[state.mode] = { kind: 'def', type, id, path: d.path, yaml: d.yaml };
    state.open[state.mode] = true;
  } catch (e) { state.jobMsg = { text: String(e.message || e) }; }
  renderAll();
}

/** 開いた Run の World と Scenario を選ぶ。一覧に無ければ、どれも選ばない（関係の無いものを、見ている結果の条件に見せない） */
function pickDefsOf(id) {
  const e = runEntry(id) || {}, ix = state.index || { worlds: [], scenarios: [] };
  if (e.running && !e.world) return; // 流し始めたばかりで、まだ記録に無い。選んで流したままにする
  const made = ix.intakes && ix.intakes.find((x) => x.name === e.intake && x.days.length);
  if (made) { state.world = intake.idOf(made.name); state.scenario = intake.idOf(made.name, Math.max(0, made.days.findIndex((d) => d.name === e.scenario)) + 1); return; }
  const inList = (list, x) => (list.some((d) => d.id === x) ? x : null);
  state.world = inList(ix.worlds, e.world);
  state.scenario = inList(ix.scenarios, e.scenario);
}

async function openRun(id, mode) {
  setPlaying(false);
  state.runId = id; state.trial = state.want || 1; state.want = null; state.main = 'run';
  const e = runEntry(id);
  pickDefsOf(id);
  state.sel.studio = null; state.sel.analyze = null; state.open.studio = false; state.open.analyze = false; state.trace = null;
  state.mode = mode || (state.mode === 'compare' ? (e && e.analyzed ? 'analyze' : 'studio') : state.mode);
  state.clause = null; state.issueTab = 'ev'; state.fresh = true; state.seen = 'all'; state.askTo = 'all'; state.more = false;
  for (const k of missed.keys()) if ([id, e && e.intake].includes(k.split('|')[1])) missed.delete(k);
  if (state.wait) renderWait();
  try {
    // 道の行がある Run では、その職場の中身も待つ（後から来ると、道の行の分だけ一覧が動く）
    const [rv] = await Promise.all([loadRun(id), state.wait ? intake.ready() : null]);
    if (state.mode === 'analyze') openFirstIssue();
    if (!rv.trials.some((t) => t.trial === state.trial)) state.trial = rv.trials.length ? rv.trials[0].trial : 1;
    const tm = await loadTrial(id, state.trial);
    state.head = tm.cut;
    state.t = tm.cut ? tm.last : tm.start;
    $('tlScroll').scrollLeft = 0;
  } catch (er) { missed.set(runCache.has(id) ? needKey('trial', id, state.trial) : needKey('run', id), String(er.message || er)); }
  state.wait = false;
  renderAll();
  if (state.mode === 'studio') updatePlayhead(true);
}

/** 描き直しでフォーカスのある物が作り直されたら、同じ物へ戻す */
function keepFocus(draw) {
  const a = document.activeElement, k = ['k', 'run', 'world', 'scenario', 'clip', 'trial'].find((x) => a && a.dataset && a.dataset[x]);
  draw();
  if (k && !a.isConnected) { const el = document.querySelector('[data-' + k + '="' + CSS.escape(a.dataset[k]) + '"]'); if (el) el.focus({ preventScroll: true }); }
}

/** 流している Run を見ている間、増えた記録を描き足す。時刻の線が先頭にあれば、先頭に付いていく */
async function followRun(id) {
  const n = state.trial, old = curTrial();
  const [rv, v] = await Promise.all([api('/run/' + enc(id)), api('/run/' + enc(id) + '/trial/' + n)]);
  const tm = buildTrial(v, rv);
  runCache.set(id, rv); trialCache.set(tkey(id, n), tm);
  if (state.runId !== id || state.trial !== n) return;
  if (state.head) state.t = tm.last;
  if (state.mode !== 'studio') return;
  renderTransport();
  if (old && old.facts.length === tm.facts.length && old.cut === tm.cut) return;
  renderStudio();
  if (state.head) updatePlayhead(true);
}

async function jumpTo(ev) {
  if (!ev || ev.missing) return;
  setPlaying(false);
  state.runId = ev.runId; state.trial = ev.trial; state.main = 'run';
  pickDefsOf(ev.runId);
  state.mode = 'studio';
  const tm = await loadTrial(ev.runId, ev.trial);
  state.t = ev.t != null ? ev.t : tm.start; state.head = false;
  let clip = ev.step != null ? tm.clips.find((c) => c.key === 's' + ev.step) : null;
  if (!clip) clip = nearestClip(tm);
  state.sel.studio = clip ? { kind: 'clip', run: ev.runId, trial: ev.trial, key: clip.key } : null;
  // 課題から開いた時は、1 日の全体を先に見せる。手の中身は、手を押すと出る
  state.open.studio = !!clip && !ev.issue;
  state.tab = 'screen'; state.shotIdx = 0; state.fresh = true;
  // 関わる手: 評価役が挙げた手と、根拠に挙げた事実の手。開いた時に選ぶ手は今と同じ
  const nos = new Set([...(ev.finding.steps || []), ...(ev.facts || []).map((f) => f.o.step)]);
  const keys = tm.clips.filter((c) => c.kind === 'step' && nos.has(c.step)).map((c) => c.key);
  const at = tm.clips.filter((c) => keys.includes(c.key)).map((c) => c.t);
  const span = at.length > 1 ? (at[at.length - 1] - at[0]) / 60000 : 0;
  const oldPpm = curTrace() ? state.trace.ppm : state.ppm;
  const of = ev.issue || ev.cluster;
  state.trace = { run: ev.runId, trial: ev.trial, cluster: ev.cluster, issue: ev.issue, title: of.title, icon: ev.issue ? kindIcon(of.kind) : sevIcon(clusterSev(of)), facts: new Set((ev.facts || []).map((f) => f.o.id)), keys: keys.length ? keys : clip ? [clip.key] : [], ppm: oldPpm };
  // 関わる手が見分けられる大きさまで広げる（× で元の大きさに戻す）
  if (clip) state.t = clip.t;
  if (span && !ev.issue) state.ppm = Math.max(curPpm(tm), clamp((Math.max(document.querySelector('.main').clientWidth - headsW() - 36, 440) * 0.7) / span, PPM_MIN, PPM_MAX));
  renderAll();
  if (clip) { const el = $('tlBody').querySelector('.clip[data-clip="' + CSS.escape(clip.key) + '"]'); if (el) { ensureVisible(el.offsetLeft); const sc = $('tlScroll'), d = el.getBoundingClientRect().bottom - sc.getBoundingClientRect().bottom + 6; if (d > 0) sc.scrollTop += d; } }
}

/* --- Run / Analyze の実行 --- */
/** instead: 前の Run に足せないと断られたときに、代わりに流す物 */
async function startJob(path, body, instead) {
  state.jobMsg = null;
  try {
    const j = await api(path, body).catch((e) => { if (e.status !== 409 || !instead) throw e; return api(path, instead); });
    state.job = j;
    pollJob(j.id);
  } catch (e) { state.jobMsg = { text: String(e.message || e) }; }
  state.starting = false;
  renderAll();
}

function pollJob(id) {
  clearTimeout(pollTimer);
  const tick = async () => {
    try {
      const j = await api('/job/' + enc(id));
      await loadIndex();
      const ran = state.job && state.job.id === j.id && state.job.kind === 'run' && j.kind === 'analyze';
      state.job = j;
      // 何日かをまとめて流す Run は、始まった試行から開く
      const born = j.days && j.progress && j.progress.trials ? j.progress.trials.find((t) => t.day) : null, run = j.kind === 'run' && runEntry(j.run_id) && (!j.days || born) ? j.run_id : null, reading = j.kind === 'intake';
      if (run && born && state.shown !== run) state.want = born.trial;
      if (ran) {
        runCache.delete(j.run_id); evCache.clear();
        // 見に行く前に 1 日が終わっていれば、ここで開く
        if (state.shown !== j.run_id) { const t = (await loadRun(j.run_id)).trials.filter((x) => j.days && x.day === j.days[0]).at(-(j.n || 1)); state.want = t ? t.trial : null; state.shown = j.run_id; await openRun(j.run_id, 'studio'); } else if (j.run_id === state.runId) await followRun(j.run_id);
        if (j.status === 'running') keepFocus(renderAll);
      }
      if (j.status === 'running') {
        // 記録ができ始めたら 1 回だけ開き、見ている間は描き足す
        if (run && state.shown !== run) { state.shown = run; await openRun(run, 'studio'); } else {
          if (run && run === state.runId) await followRun(run);
          if (reading) await intake.follow(j);
          keepFocus(() => { renderNext(); renderCtx(); renderBrowser(); if (reading && intake.on()) intake.render(); });
        }
        pollTimer = setTimeout(tick, reading ? 1000 : 1500);
        return;
      }
      state.job = null;
      if (j.run_id) { const at = j.run_id + '#'; runCache.delete(j.run_id); trialCache.forEach((_, k) => { if (k.startsWith(at) && k !== tkey(state.runId, state.trial)) trialCache.delete(k); }); evCache.clear(); }
      if (j.status === 'error') state.jobMsg = { text: (j.label || j.kind) + ' が失敗した（exit ' + j.exit_code + '）: ' + (j.log_tail || []).slice(-1)[0], title: (j.log_tail || []).join('\n') };
      else if (run && state.shown !== run) { state.shown = run; await openRun(run, 'studio'); return; }
      else if (j.kind === 'compare') { cmpCache.clear(); state.sel.compare = null; }
      if (reading) await intake.follow(j);
      if (j.run_id && j.run_id === state.runId) await followRun(j.run_id);
      if (j.kind === 'analyze' && j.status === 'ok' && intake.has(state.runId) && j.run_id === state.runId && state.mode === 'studio' && state.main === 'run' && !state.open.studio) { const lost = document.activeElement === document.body || document.activeElement.dataset.k === 't-run'; setMode('analyze'); if (lost) document.querySelector('[data-k=t-list]').focus({ preventScroll: true }); return; }
      keepFocus(renderAll);
    } catch (e) {
      state.jobMsg = { text: String(e.message || e) };
      state.job = null;
      renderAll();
    }
  };
  tick();
}

/** 流し始めたら true。plan は、資料から作った職場で動かす 1 日（まとめて動かし、続けて課題を探す） */
function doRun(plan) {
  if (state.starting || jobRunning() || !state.world || !state.scenario) return false;
  state.starting = true;
  renderNext();
  const day = runDefs().scenarios.find((s) => s.id === state.scenario), set = { n: state.n, llm: state.llm };
  if (plan) { const own = { intake: day.intake, analyze: true, ...set }; startJob('/run', { ...own, days: plan.days, ...(plan.add_to ? { add_to: plan.add_to } : {}) }, plan.add_to ? { ...own, days: plan.all } : null); }
  else startJob('/run', { ...(day.intake ? { intake: day.intake, day: day.day } : { world: state.world, scenario: state.scenario }), ...set });
  return true;
}

/** 流している処理を止める。片付けが済むと、見張り（pollJob）が Run に戻す */
async function stopRun() {
  const j = state.job;
  if (state.starting || j.stopping) return;
  j.stopping = true;
  keepFocus(() => { renderNext(); if (intake.on()) intake.render(); });
  try { await api('/job/' + enc(j.id) + '/stop', {}); } catch (e) {
    j.stopping = false;
    state.jobMsg = { text: String(e.message || e) };
    renderAll();
  }
}

/* --- 次の Run の窓。結果を見るタブから流すとき、何を流すかを見せてから流す --- */
const runOpen = () => $('runVeil').classList.contains('on');
function renderRunWin() {
  for (const [id, list, cur] of [['rwWorld', runDefs().worlds, state.world], ['rwScenario', scenariosFor(state.world), state.scenario]]) {
    $(id).innerHTML = (cur ? '' : '<option value="">選ぶ</option>') + list.map((x) => '<option value="' + esc(x.id) + '">' + esc(x.label || x.id) + '</option>').join('');
    $(id).value = cur || '';
  }
  $('btnRunGo').disabled = jobRunning() || !state.world || !state.scenario;
}
function openRunWin() {
  renderRunWin(); $('runVeil').classList.add('on'); $('app').inert = true;
  (state.world ? state.scenario ? $('btnRunGo') : $('rwScenario') : $('rwWorld')).focus();
}
function closeRunWin() { $('runVeil').classList.remove('on'); $('app').inert = false; $('btnRun').focus(); }

/* --- ズームとシーク --- */
function setPpm(v, anchorPx) {
  const tm = curTrial();
  if (!tm) return;
  const sc = $('tlScroll');
  const old = curPpm(tm);
  const next = clamp(v, PPM_MIN, PPM_MAX);
  const rel = anchorPx == null ? (sc.clientWidth - headsW()) / 2 : anchorPx;
  const tAtAnchor = (sc.scrollLeft + rel - $('tlBody').offsetLeft) / old; // 分（先頭から）
  state.ppm = next;
  renderStudio();
  sc.scrollLeft = Math.max(0, tAtAnchor * next - rel + $('tlBody').offsetLeft * 0);
}

function seekFromPointer(e, ruler) {
  const tm = curTrial();
  if (!tm) return;
  const r = ruler.getBoundingClientRect();
  state.t = tm.start + ((e.clientX - r.left) / curPpm(tm)) * 60000;
  state.head = state.t >= tm.last;
  updatePlayhead(false);
}

function applyTheme(th) {
  if (th === 'light') document.documentElement.setAttribute('data-theme', 'light');
  else document.documentElement.removeAttribute('data-theme');
  $('themeUse').setAttribute('href', th === 'light' ? '#i-moon' : '#i-sun');
  try { localStorage.setItem('worldsim-theme', th); } catch (_) { /* 保存できなくてよい */ }
}

/* ================= Export ================= */
function exportText() {
  const rv = curRunView();
  if (state.exTab === 'digest') return rv && rv.digest ? rv.digest : '（この Run には digest.md が無い。Analyze を実行すると作られる）';
  if (state.exTab === 'playwright') {
    const files = rv ? Object.keys(rv.specs.files || {}) : [];
    if (!files.length) return '（この Run には spec が無い。analyze --specs write|run で作られる）';
    return files.map((f) => '// ===== ' + state.runId + '/specs/' + f + ' =====\n' + rv.specs.files[f]).join('\n\n');
  }
  const c = curCmp();
  if (c && c.md) return c.md;
  return '（Compare の結果がまだ無い。Compare を開いて Run A と B を選ぶ）';
}
function renderExport() {
  document.querySelectorAll('#exTabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.ex === state.exTab)));
  $('exTitle').textContent = state.exTab === 'diff' ? 'Export · ' + (state.cmpA || '') + ' → ' + (state.cmpB || '') : 'Export · ' + (state.runId || '');
  $('exBody').textContent = exportText();
}
function openExport() {
  setPlaying(false);
  state.exTab = state.mode === 'compare' ? 'diff' : state.mode === 'studio' ? state.exTab === 'diff' ? 'digest' : state.exTab : state.exTab;
  renderExport(); $('veil').classList.add('on'); $('btnCopy').focus();
}
function closeExport() { $('veil').classList.remove('on'); $('btnExport').focus(); }
async function copyText(text, icon, label) {
  try { await navigator.clipboard.writeText(text); } catch (_) {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch (__) { /* だめなら何もしない */ }
    ta.remove();
  }
  icon.setAttribute('href', '#i-check'); label.textContent = 'Copied';
  setTimeout(() => { icon.setAttribute('href', '#i-copy'); label.textContent = 'Copy'; }, 1200);
}

/* ================= 拡大表示 ================= */
function openLightbox() {
  if (!lastShot) return;
  setPlaying(false);
  $('lbTitle').textContent = lastShot.title;
  $('lbBody').innerHTML = '<img src="' + esc(lastShot.url) + '" alt="' + esc(lastShot.title) + '">';
  $('lbVeil').classList.add('on');
}
function closeLightbox() { $('lbVeil').classList.remove('on', 'doc'); $('lbBody').innerHTML = ''; }

/* ================= events ================= */
$('modeSeg').addEventListener('click', (e) => { const b = e.target.closest('[data-mode]'); if (b) setMode(b.dataset.mode); });
document.querySelectorAll('[data-set="n"]').forEach((b) => b.addEventListener('click', () => { const seq = [1, 2, 3, 5]; state.n = seq[(seq.indexOf(state.n) + 1) % seq.length]; renderTransport(); }));
document.querySelectorAll('[data-set="llm"]').forEach((b) => b.addEventListener('click', () => { state.llm = state.llm === 'scripted' ? 'claude' : 'scripted'; renderTransport(); }));
// Run と「止める」が入れ替わった直後の押しは、入れ替わる前の物への続き（二度押し）なので効かせない
const SWAP_MS = 600;
$('btnRun').addEventListener('click', () => { if (performance.now() - state.swapAt < SWAP_MS) return; if (runBusy()) stopRun(); else if (state.mode === 'studio') doRun(); else openRunWin(); });
$('btnRun').addEventListener('keydown', (e) => { if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault(); }); // 押したままで、続けて効かせない
$('btnRunGo').addEventListener('click', () => { if (doRun()) closeRunWin(); });
$('btnRunClose').addEventListener('click', closeRunWin);
$('runVeil').addEventListener('click', (e) => { if (e.target === $('runVeil')) closeRunWin(); });
$('rwWorld').addEventListener('change', (e) => { pickWorld(e.target.value); renderBrowser(); renderRunWin(); });
$('rwScenario').addEventListener('change', (e) => { state.scenario = e.target.value; renderBrowser(); renderRunWin(); });
$('btnExport').addEventListener('click', openExport);
$('btnTheme').addEventListener('click', () => applyTheme(document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light'));
$('btnBrowser').addEventListener('click', () => { state.browserOpen = !state.browserOpen; renderBrowser(); if (state.mode === 'studio') renderStudio(); });
$('railFilters').addEventListener('click', (e) => {
  const b = e.target.closest('[data-filter]'); if (!b) return;
  state.filter = state.filter === b.dataset.filter ? null : b.dataset.filter;
  state.browserOpen = true;
  renderBrowser();
});
$('browser').addEventListener('click', (e) => {
  const b = e.target.closest('.item'); if (!b) return;
  if (small()) state.browserOpen = false;
  if (b.dataset.world) openDef('world', b.dataset.world);
  else if (b.dataset.scenario) openDef('scenario', b.dataset.scenario);
  else if (b.dataset.run) openRun(b.dataset.run);
});

$('trace').addEventListener('click', (e) => {
  const b = e.target.closest('[data-trace]'); if (!b) return;
  setPlaying(false);
  const dir = Number(b.dataset.trace), tr = curTrace();
  if (!dir) { state.ppm = tr ? tr.ppm : state.ppm; state.trace = null; renderTransport(); renderStudio(); ensureVisible(((state.t - curTrial().start) / 60000) * curPpm(curTrial())); return; }
  const key = tr && traceTarget(tr, dir);
  if (key) { selectClip(key, state.open.studio, true); const nb = $('trace').querySelector('[data-trace="' + dir + '"]'); if (nb) nb.focus(); }
});
$('tlBody').addEventListener('click', (e) => {
  const c = e.target.closest('.clip,.mk-n'); if (!c) return;
  setPlaying(false);
  selectClip(c.dataset.clip, true, false);
});
let dragging = null;
$('tlBody').addEventListener('pointerdown', (e) => { const r = e.target.closest('.ruler'); if (!r) return; dragging = r; r.setPointerCapture(e.pointerId); seekFromPointer(e, r); });
$('tlBody').addEventListener('pointermove', (e) => { if (dragging) seekFromPointer(e, dragging); });
$('tlBody').addEventListener('pointerup', () => { dragging = null; });
$('tlBody').addEventListener('pointercancel', () => { dragging = null; });
$('tlScroll').addEventListener('wheel', (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  const tm = curTrial(); if (!tm) return;
  const sc = $('tlScroll');
  setPpm(curPpm(tm) * (e.deltaY < 0 ? 1.25 : 0.8), e.clientX - sc.getBoundingClientRect().left);
}, { passive: false });
$('btnZoomIn').addEventListener('click', () => { const tm = curTrial(); if (tm) setPpm(curPpm(tm) * 1.4); });
$('btnZoomOut').addEventListener('click', () => { const tm = curTrial(); if (tm) setPpm(curPpm(tm) / 1.4); });
$('btnZoomFit').addEventListener('click', () => { const tm = curTrial(); if (!tm) return; state.ppm = clamp(fitPpm(tm), PPM_MIN, PPM_MAX); renderStudio(); $('tlScroll').scrollLeft = 0; });
window.addEventListener('resize', () => { renderNext(); if (state.mode === 'studio' && (intake.on() || (state.ppm == null && curTrial()))) renderStudio(); });

$('selA').addEventListener('change', (e) => { state.cmpA = e.target.value; state.fresh = true; state.sel.compare = null; state.open.compare = false; renderAll(); });
$('selB').addEventListener('change', (e) => { state.cmpB = e.target.value; state.fresh = true; state.sel.compare = null; state.open.compare = false; renderAll(); });
$('cmpBody').addEventListener('click', (e) => {
  if (e.target.closest('[data-act="recheck"]')) { startJob('/compare', { a: state.cmpA, b: state.cmpB, match: 'llm' }); return; }
  const wh = e.target.closest('[data-who]');
  if (wh) { state.cmpWho = wh.dataset.who; renderCompare(); $('cmpBody').querySelector('[data-who="' + CSS.escape(state.cmpWho) + '"]').focus(); return; }
  const ch = e.target.closest('[data-chip]');
  if (ch) { state.chip = ch.dataset.chip; renderCompare(); return; }
  const jb = e.target.closest('[data-jump-fr]');
  if (jb) { e.stopPropagation(); jumpFromFriction(Number(jb.dataset.jumpFr)); return; }
  const r = e.target.closest('[data-fr]');
  if (r) { state.sel.compare = { kind: 'friction', i: Number(r.dataset.fr) }; state.open.compare = true; state.shotIdx = 0; state.tab = 'screen'; renderCompare(); renderDrawer(); }
});
$('anBody').addEventListener('click', (e) => {
  if (e.target.closest('[data-act="analyze"]')) { startJob('/analyze', { run: state.runId, specs: 'none' }); return; }
  const cp = e.target.closest('[data-act="copy-asks"]');
  if (cp) { copyText(asksText(curRunView(), shownAsks(curRunView())), cp.querySelector('use'), cp.querySelector('span')); return; }
  const kd = e.target.closest('[data-kind]');
  if (kd) { state.kind = kd.dataset.kind; renderAnalyze(); $('anBody').querySelector('[data-kind="' + state.kind + '"]').focus(); return; }
  const sn = e.target.closest('[data-seen]');
  if (sn) { state.seen = sn.dataset.seen; renderAnalyze(); $('anBody').querySelector('[data-seen="' + state.seen + '"]').focus(); return; }
  if (e.target.closest('[data-act="more"]')) { state.more = !state.more; renderAnalyze(); $('anBody').querySelector('[data-act="more"]').focus(); return; }
  const to = e.target.closest('[data-to]');
  if (to) { state.askTo = to.dataset.to; renderAnalyze(); $('anBody').querySelector('[data-to="' + CSS.escape(state.askTo) + '"]').focus(); return; }
  const pn = e.target.closest('[data-pane]');
  if (pn) { state.pane = pn.dataset.pane; renderAnalyze(); $('anBody').querySelector('[data-pane="' + state.pane + '"]').focus(); return; }
  const jb = e.target.closest('[data-jump-is]');
  if (jb) { issueEvidence(state.runId, jb.dataset.jumpIs).then(jumpTo); return; }
  const r = e.target.closest('[data-is]');
  if (!r) return;
  pickIssue(r.dataset.is);
  // 引き出しが開いて一覧が低くなっても、選んだ行を見える所に残す
  $('anBody').querySelector('[data-is][aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
});
/** 行の上で: Enter・Space で開き、上下の矢印で隣の行を開く */
function onRowKey(e) {
  const r = e.target.closest('[data-is],[data-fr]');
  if (!r || e.target !== r) return;
  const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
  if (step) {
    e.preventDefault();
    const rows = [...e.currentTarget.querySelectorAll('[data-is],[data-fr]')], next = rows[rows.indexOf(r) + step];
    if (!next) return;
    const body = e.currentTarget, i = rows.indexOf(next);
    next.click();
    const el = body.querySelectorAll('[data-is],[data-fr]')[i];
    if (el) { el.focus(); el.scrollIntoView({ block: 'nearest' }); }
  } else if (r.tagName !== 'BUTTON' && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); r.click(); }
}
$('anBody').addEventListener('keydown', onRowKey);
$('cmpBody').addEventListener('keydown', onRowKey);

/** たどっている困りごとが、回 n で起きた所。評価役の記録か、見直しが挙げた事実から */
async function evidenceIn(runId, c, n) {
  const j = (await loadRun(runId)).judge, tm = await loadTrial(runId, n);
  const m = (c.members || []).find((x) => x.trial === n), tj = m && j && j.trials.find((t) => t.trial === n), f = tj && tj.findings ? tj.findings[m.index] : null;
  const ids = f ? (f.evidence && f.evidence.facts) || [] : ((c.rechecks || []).find((x) => x.trial === n) || {}).facts || [];
  const facts = ids.map((id) => tm.factById.get(id)).filter(Boolean), at = facts.find((x) => x.o.step != null);
  if (!f && !at) return null;
  return { runId, trial: n, cluster: c, finding: f || { steps: [] }, facts, t: facts.length ? facts[0].o.t : parseTc(f.evidence && f.evidence.time), step: f ? (f.steps || [])[0] : at.o.step };
}
async function jumpFromFriction(i) {
  const c = curCmp(); const f = c && c.compare.frictions[i]; if (!f) return;
  const ev = await evidenceOf(f.b ? c.compare.b : c.compare.a, (f.b || f.a).id);
  jumpTo(ev);
}

$('drTabs').addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (!b || intake.tab(b.dataset.tab)) return; if (drawerIssue() && state.sel[state.mode].kind !== 'def') state.issueTab = b.dataset.tab; else state.tab = b.dataset.tab; renderDrawer(); });
$('drBody').addEventListener('click', (e) => {
  const own = drawerIssue();
  if (own && e.target.closest('[data-act="again"]')) { renderIssue(own, true); return; }
  const cl = e.target.closest('[data-clause]');
  if (cl) { state.clause = cl.dataset.clause; renderDrawer(); const b = $('drBody').querySelector('[data-clause="' + CSS.escape(state.clause) + '"]'); if (b) b.focus(); return; }
  const dc = e.target.closest('[data-doc]');
  if (dc && own) { openDoc(docsOf(own.is.evidence)[Number(dc.dataset.doc)]); return; }
  const gs = e.target.closest('[data-guess]');
  if (gs && own) { void intake.open(intakeOf(own.rv.id), { path: gs.dataset.guess }); return; }
  if (e.target.closest('[data-act="zoom"]')) { openLightbox(); return; }
  const o = e.target.closest('[data-open-run]');
  if (o) { openClip(o.dataset.openRun, o.dataset.openTrial ? Number(o.dataset.openTrial) : 1, o.dataset.openKey); return; }
  const p = e.target.closest('[data-pick]');
  if (p) { setPlaying(false); selectClip(p.dataset.pick, true, true); return; }
  const s = e.target.closest('[data-shot]');
  if (s) { state.shotIdx = Number(s.dataset.shot); renderDrawer(); }
});
$('btnJump').addEventListener('click', () => {
  const own = drawerIssue();
  if (own) { issueEvidence(own.rv.id, own.is.id).then(jumpTo); return; }
  const k = selEvidenceKey(); if (!k) return;
  const ev = evCache.get(k[0] + '|' + k[1]);
  if (ev) jumpTo(ev); else evidenceOf(k[0], k[1]).then(jumpTo);
});

$('btnPrev').addEventListener('click', () => stepClip(-1));
$('btnNext').addEventListener('click', () => stepClip(1));
$('btnPlay').addEventListener('click', () => setPlaying(!state.playing));
$('btnSpeed').addEventListener('click', () => { state.speed = state.speed === 1 ? 2 : state.speed === 2 ? 4 : 1; $('btnSpeed').textContent = state.speed + 'x'; });
$('trialSeg').addEventListener('click', (e) => {
  const b = e.target.closest('[data-trial]'); if (!b) return;
  pickTrial(Number(b.dataset.trial));
});
function pickTrial(n) {
  setPlaying(false);
  const tr = state.trace && state.trace.run === state.runId ? state.trace : null;
  const open = () => {
    state.trial = n;
    state.sel.studio = null;
    renderAll();
    const tm = curTrial();
    if (tm) { state.head = tm.cut; if (tm.cut) state.t = tm.last; updatePlayhead(false); }
  };
  // 困りごとをたどっている間は、起きた回を押すとその回で起きた所を開く。所が分からなければ、回を切り替えるだけ
  if (tr && n !== state.trial && outcomeOf(tr.cluster, n) === 'occurred') (tr.issue ? issueEvidence(state.runId, tr.issue.id, n) : evidenceIn(state.runId, tr.cluster, n)).then((ev) => (ev && !ev.missing ? jumpTo(ev) : open()), open);
  else open();
}
$('btnInspector').addEventListener('click', toggleInspector);

$('exTabs').addEventListener('click', (e) => { const b = e.target.closest('[data-ex]'); if (!b) return; state.exTab = b.dataset.ex; renderExport(); });
$('btnCopy').addEventListener('click', () => copyText($('exBody').textContent, $('copyUse'), $('copyLabel')));
$('btnExClose').addEventListener('click', closeExport);
$('btnLbClose').addEventListener('click', closeLightbox);
$('veil').addEventListener('click', (e) => { if (e.target === $('veil')) closeExport(); });
$('lbVeil').addEventListener('click', (e) => { if (e.target === $('lbVeil')) closeLightbox(); });

document.addEventListener('click', (e) => { if (e.target.closest('[data-act="reload"]')) reload(); });
document.addEventListener('keydown', (e) => {
  const tag = e.target && e.target.tagName, modal = $('lbVeil').classList.contains('on') || $('veil').classList.contains('on') || runOpen();
  if (e.key === 'Escape' && !modal && intake.on() && state.open.studio) { if (state.sel.studio.kind === 'intake') intake.close(); else toggleInspector(); return; }
  if (runOpen()) { if (e.key === 'Escape') closeRunWin(); return; }
  if (tag === 'SELECT' || tag === 'INPUT' || tag === 'TEXTAREA') return;
  if (e.key === 'Escape') {
    if ($('lbVeil').classList.contains('on')) { closeLightbox(); return; }
    if ($('veil').classList.contains('on')) { closeExport(); return; }
    if (state.open[state.mode]) toggleInspector();
    return;
  }
  if ($('veil').classList.contains('on') || $('lbVeil').classList.contains('on') || state.mode !== 'studio' || intake.on()) return;
  if (e.key === ' ') { if (e.target.id === 'btnPlay' || e.target.id === 'btnRun') return; e.preventDefault(); setPlaying(!state.playing); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); stepClip(-1); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); stepClip(1); }
});

/* ================= init ================= */
intake = window.studioIntake({ $, esc, roleSuffix, si, api, state, small, parseTc, fmtM, minTxt, hlYaml, headsW, gridHtml, rulerHtml, loadIndex, loadRun, missed, runCache, runEntry, curTrial, usualWall, openRun, setMode, pickTrial, doRun, startJob, stopJob: stopRun, TOKEN, stopPlaying: () => setPlaying(false), redraw: () => keepFocus(renderAll) });
async function init() {
  let th = Q.get('theme');
  if (th !== 'light' && th !== 'dark') { try { th = localStorage.getItem('worldsim-theme'); } catch (_) { th = null; } }
  applyTheme(th === 'light' ? 'light' : 'dark');
  const asked = Q.get('mode');
  state.mode = asked === 'studio' || asked === 'compare' ? asked : 'analyze';
  state.wait = state.mode === 'analyze';
  if (state.wait) renderWait();
  try {
    const ix = await loadIndex();
    state.world = (ix.worlds.find((w) => w.id === 'pleiad_team') || ix.worlds[0] || {}).id || null;
    state.scenario = (ix.scenarios.find((s) => s.id === 'first_task') || ix.scenarios[0] || {}).id || null;
    const want = Q.get('run');
    const runs = ix.runs;
    const runningJob = (ix.jobs || []).find((j) => j.status === 'running' && j.kind !== 'compare');
    const pick = (want && runs.find((r) => r.id === want)) || runs.find((r) => r.running) || runs.find((r) => r.analyzed && r.kind === 'run') || runs[0] || null;
    const mode = Q.get('mode');
    if (mode === 'analyze' || mode === 'compare' || mode === 'studio') state.mode = mode;
    else state.mode = pick && pick.analyzed && pick.kind === 'run' ? 'analyze' : 'studio';
    if (runningJob) { if (runEntry(runningJob.run_id)) state.shown = runningJob.run_id; state.job = runningJob; pollJob(runningJob.id); }
    if (state.mode === 'compare') pickCompareDefaults();
    state.wait = state.mode === 'analyze' && !!pick && !!pick.analyzed;
    // 読み取りの途中か、最後にしていたのが資料から作る方なら、そこから続ける
    const last = ix.intakes[0], making = runningJob ? (runningJob.kind === 'intake' ? runningJob.intake : null) : last && !want && !mode && (!pick || last.updated > pick.mtime) ? last.name : null;
    if (making) {
      if (pick) { state.runId = pick.id; await loadRun(pick.id); }
      await intake.open(making);
    } else if (pick) { await openRun(pick.id, state.mode); if (Q.get('trial')) { state.trial = Number(Q.get('trial')) || 1; renderAll(); } }
    else renderAll();
  } catch (e) {
    if (state.wait) { state.wait = false; state.mode = 'studio'; renderMode(); $('viewIntake').classList.remove('on'); $('viewStudio').classList.add('on'); $('app').classList.remove('drawer-open'); ['listWorlds', 'listScenarios', 'listRuns'].forEach((id) => { $(id).innerHTML = ''; }); }
    $('tlBody').innerHTML = '<div class="empty"><div class="t">つながらない</div><div>' + esc(String(e.message || e)) + '</div><div>worldsim studio が出した URL（?token= 付き）から開く。</div></div>';
  }
}
window.__studio = { state, renderAll }; // 試験から状態を見るため
init();
})();
