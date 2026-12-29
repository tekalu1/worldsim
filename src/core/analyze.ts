// Run の記録（facts / actors）から metrics.json と digest.md を作る。純粋関数（ファイルは読まない）。
// 試行ごとの規則の集計。判定（Judge）と Run 単位のまとめは judge.ts・run-analysis.ts。
import { formatClock, formatDate, parseClock, type Scenario } from "./schema.ts";
import { stopText } from "./human.ts";
import type { ActorStepRecord, FactBase } from "./records.ts";
import { readJson, readJsonl, writeJson, type RecordStore } from "./store.ts";

/** 記録の形の版。合わない記録は読まない（古い記録との互換は作らない）。 */
export const RECORD_VERSION = 2;

/** run_meta を読む。形の版が合わなければ、読めないと分かる誤りにする。 */
export function readRunMeta(store: RecordStore): RunMeta {
  const meta = readJson<RunMeta>(store, "run_meta.json");
  if (!meta) throw new Error(`${store.label}: run_meta.json が無い`);
  if (meta.record_version !== RECORD_VERSION) throw new Error(`${store.label}: この記録は古い形（版 ${meta.record_version ?? 1}）で、この版の WorldSim（版 ${RECORD_VERSION}）では読めない。もう一度 Run してください`);
  return meta;
}

/** 予定した所まで動かなかった 1 日。止まった時刻は virtual.end、理由は stop_reason。 */
export interface Cut {
  /** 予定した終わりの時刻。 */
  until: string;
  /** 終わりまでに起きるはずだった、時刻の決まっている出来事のうち、起きなかった物。 */
  missed: { id: string; at: string; kind: string; to: string[]; subject?: string }[];
  /** 1 人の手の上限などで、その日より先に止まった人。 */
  people: { actor: string; at: string }[];
}

const hhmm = (ms: number) => formatClock(ms).slice(0, 5);

/** 上限か人の手で打ち切られた記録と、先に止まった人のいる記録から、動かなかった分を拾う。最後まで動いた 1 日には無い。 */
function cutOf(facts: FactBase[], meta: RunMeta, scenario?: Scenario): Cut | undefined {
  if (!scenario) return undefined;
  const stopped = meta.stop_reason.startsWith("limit:") || meta.stop_reason === "aborted";
  const people = facts.filter((f) => f.type === "actor_step_cap" || f.type === "actor_gave_up").map((f) => ({ actor: String(f.actor), at: hhmm(f.t) }));
  if (!stopped && !people.length) return undefined;
  const fired = new Set(facts.filter((f) => f.type === "event_fired").map((f) => f.event_id));
  const due = stopped ? scenario.events.filter((e) => e.at !== undefined && !fired.has(e.id) && parseClock(e.at) >= meta.virtual_start_ms && parseClock(e.at) < parseClock(scenario.stop.at)) : [];
  return {
    until: hhmm(parseClock(scenario.stop.at)),
    missed: due.sort((a, b) => parseClock(a.at!) - parseClock(b.at!)).map((e) => {
      const act = e.action as { kind: string; to?: string[]; actor?: string; subject?: string };
      return { id: e.id, at: hhmm(parseClock(e.at!)), kind: act.kind, to: act.to ?? (act.actor ? [act.actor] : []), ...(act.subject ? { subject: act.subject } : {}) };
    }),
    people,
  };
}

/** 途中で止まったことを、1 行にする。 */
export function cutText(c: Cut & { at: string; stop_reason: string }, name = (id: string) => id): string {
  const early = c.stop_reason.startsWith("limit:") || c.stop_reason === "aborted";
  return [
    ...(early ? [`${c.at} で止まった（予定は ${c.until} まで。${stopText(c.stop_reason)}）`] : []),
    ...(c.missed.length ? [`届かなかった出来事: ${c.missed.map((m) => `${m.at} ${m.subject ? `「${m.subject}」` : m.kind}${m.to.length ? `（${m.to.map(name).join("、")}へ）` : ""}`).join("、")}`] : []),
    ...(c.people.length ? [`先に止まった人: ${c.people.map((p) => `${name(p.actor)}（${p.at}）`).join("、")}`] : []),
  ].join("。");
}

export interface RunMeta {
  record_version: number;
  /** Scenario の目標の名前（達したものは facts の goal_reached）。 */
  goals: string[];
  run_id: string;
  world: string;
  scenario: string;
  stop_reason: string;
  /** 世界の日付（仮想時計が始まる日。YYYY-MM-DD）。日付を持つ前の記録には無い。 */
  date?: string;
  unsynced_clocks?: string[];
  /** 裏の処理を上限まで待っても終わらず、時計だけを進めたアプリ。無ければ項目ごと無い。 */
  busy_wait_limits?: string[];
  virtual_start_ms: number;
  virtual_end_ms: number;
  wall_start_iso: string;
  wall_ms: number;
  llm_provider: string;
  llm_calls: number;
  llm_wall_ms: number;
  cost_usd: number;
  limits: Record<string, number>;
  /** 対象アプリの版（commit）。分からない環境では null。 */
  app_commit: string | null;
  infra: Record<string, unknown>;
  trial?: number | null;
  app_image?: string;
  /** AI の代役（対象アプリの AI の返事を作った口）の数。Actor の LLM とは別に数える。 */
  ai_stand_in?: Record<string, unknown> | null;
  /** 節目（Checkpoint）から分岐して始めた Run のとき、その元。metrics は分岐の時刻からあとだけを数える。 */
  branch?: Record<string, unknown> | null;
  /** この Run が取った Checkpoint（id・仮想時刻・フォルダー・所要時間・大きさ）。 */
  checkpoints?: Record<string, unknown>[];
}

/**
 * 読んだ手が、実際に何を読んだか（読み直しの数え方の鍵）。読んでいない手・失敗した読みは null。
 * read_mail は id が "latest" のことがある（毎回違うメールを指す）ので、id ではなく結果の頭（差出人・件名・日時…）で同じメールかを見分ける。
 * 結果の頭が取れない記録（古い形式・テスト）は id にそろえる。
 */
export function readTarget(s: ActorStepRecord): string | null {
  const a = s.action as { type?: string; id?: string; path?: string } | null;
  if (!a || (a.type !== "read_mail" && a.type !== "read_file")) return null;
  const result = typeof s.result === "string" ? s.result : "";
  if (result.startsWith("失敗:")) return null;
  if (a.type === "read_file") return `read_file|${a.path}`;
  return result.startsWith("差出人:") ? `read_mail|${result.slice(0, 300)}` : `read_mail|${a.id}`;
}

/** 読み直し = 同じ Actor が、同じメール（結果の頭で見分ける。"latest" も実際のメールで見る）/ read_file の path をもう一度読んだ手。失敗した読みは数えない。
 *  ファイルは、その間に自分が write_file / copy / move した後の読み直し（書いた結果の確認）は数えない。 */
export function countRereads(steps: ActorStepRecord[]): { read_mail: number; read_file: number; total: number; ratio: number | null } {
  const seen = new Set<string>();
  const r = { read_mail: 0, read_file: 0 };
  for (const s of steps) {
    const a = s.action as { type?: string; id?: string; path?: string } | null;
    if (!a) continue;
    if (a.type === "write_file" || a.type === "copy_file" || a.type === "move_file") {
      for (const k of [...seen]) if (k.startsWith(`${s.actor}|read_file|`)) seen.delete(k);
    }
    const target = readTarget(s);
    if (target === null) continue;
    const type = a.type as "read_mail" | "read_file";
    const key = `${s.actor}|${target}`;
    if (seen.has(key)) r[type]++;
    seen.add(key);
  }
  const total = r.read_mail + r.read_file;
  return { ...r, total, ratio: steps.length ? round(total / steps.length) : null };
}

/**
 * 交互ループ = 同じ Actor が、2 つ（以上）の読み先を A, B, A, B… と往復した読み方（メールとファイルを交互に読み直す、など）。
 * 読んだ手（read_mail / read_file）だけを並べ、n 番目が n-2 番目と同じ読み先で n-1 番目と違うものが 2 つ以上続いたら 1 つのループ。
 * loops = ループの数、reads = ループの中の読み直し（A, B, A, B なら 2 の読み直し）の合計。
 */
export function countAlternations(steps: ActorStepRecord[]): { loops: number; reads: number } {
  const seqs = new Map<string, string[]>();
  for (const s of steps) {
    const target = readTarget(s);
    if (target === null) continue;
    const q = seqs.get(s.actor) ?? [];
    q.push(target);
    seqs.set(s.actor, q);
  }
  let loops = 0;
  let reads = 0;
  for (const q of seqs.values()) {
    let run = 0;
    for (let i = 0; i < q.length; i++) {
      const back2 = i >= 2 && q[i] === q[i - 2] && q[i] !== q[i - 1];
      if (back2) run++;
      else {
        if (run >= 2) { loops++; reads += run; }
        run = 0;
      }
    }
    if (run >= 2) { loops++; reads += run; }
  }
  return { loops, reads };
}

/** リトライ = 同じ Actor が、直前の自分の手と同じ手（wait を除く）をもう一度選んだ回数。 */
export function countRetries(steps: ActorStepRecord[]): number {
  const last = new Map<string, string>();
  let n = 0;
  for (const s of steps) {
    const a = s.action as { type?: string } | null;
    if (!a) continue;
    const k = JSON.stringify(a);
    if (a.type !== "wait" && last.get(s.actor) === k) n++;
    last.set(s.actor, k);
  }
  return n;
}

/**
 * 欠勤で動けなかった時間（仮想の分）と、その間に届いて待たされたメールの数。人ごと。
 * 手の途中で欠勤になったら、その手が終わってから数える。復帰しなければ、Run の終わりまで。
 */
export function absenceTime(facts: FactBase[], endMs: number): Record<string, { unable_min: number; held_mails: number }> {
  const out: Record<string, { ms: number; held: number }> = {};
  const since = new Map<string, number>();
  const of = (actor: string) => (out[actor] ??= { ms: 0, held: 0 });
  const close = (actor: string, at: number) => {
    const from = since.get(actor);
    if (from !== undefined) of(actor).ms += Math.max(0, at - from);
    since.delete(actor);
  };
  for (const f of facts) {
    if (f.type === "actor_absent") {
      of(String(f.actor));
      since.set(String(f.actor), f.t + Number(f.finishing_ms ?? 0));
    } else if (f.type === "actor_returned") close(String(f.actor), f.t);
    else if (f.type === "mail_held") of(String(f.actor)).held++;
  }
  for (const actor of [...since.keys()]) close(actor, endMs);
  return Object.fromEntries(Object.entries(out).map(([actor, v]) => [actor, { unable_min: round(v.ms / 60_000, 1), held_mails: v.held }]));
}

export interface Metrics {
  run_id: string;
  trial: number | null;
  /** 欠勤した人ごとの、動けなかった時間。欠勤が無ければ空。 */
  absence: Record<string, { unable_min: number; held_mails: number }>;
  /** 終わりの条件（stop.when）を満たして終わったか、と、そこまでの仮想の分。 */
  outcome: { completed: boolean; completion_min: number | null };
  /** Compare で使う率。分母はブラウザーの操作の数。 */
  rates: { app_errors: number; app_error_rate: number | null; outside_target_rate: number | null; retries: number };
  /** alternation_loops: メール・ファイルを A,B,A,B… と往復して読み直したループの数（countAlternations）。 */
  memory: { notes: number; rereads: number; reread_ratio: number | null; alternation_loops: number; alternation_reads: number };
  ai_stand_in: Record<string, unknown> | null;
  world: string;
  scenario: string;
  stop_reason: string;
  app_commit: string | null;
  /** 目標ごとに、達したか・達した仮想の分（開始から）。終わりまで進んだか（outcome.completed）とは別。 */
  goals: { name: string; reached: boolean; at_min: number | null }[];
  virtual: { date?: string; start: string; end: string; elapsed_min: number };
  /** 予定した所まで動かなかったときだけ。ここに無い目標は「しなかった」、あれば「分からない」。 */
  cut?: Cut;
  wall: { total_ms: number; llm_ms: number; llm_share: number; non_llm_ms: number };
  llm: {
    provider: string;
    calls: number;
    retries: number;
    avg_call_ms: number;
    input_tokens: number;
    output_tokens: number;
    cache_creation_tokens: number;
    cache_read_tokens: number;
    cost_usd: number;
    cost_per_step_usd: number;
  };
  steps: { total: number; by_action: Record<string, number>; per_actor: Record<string, { steps: number; llm_wall_ms: number; cost_usd: number; blocked: number }> };
  browser_ops: { total: number; ok: number; success_rate: number | null; failed_by_code: Record<string, number>; avg_rtt_ms: number | null };
  /** デスクトップ Workstation の GUI 操作（gui_*）。デスクトップが無い試行では total 0。by_action は手の種類ごとの {成功/全体}。 */
  desktop_ops: { total: number; ok: number; success_rate: number | null; failed_by_code: Record<string, number>; avg_rtt_ms: number | null; by_action: Record<string, { total: number; ok: number }> };
  actor_blocked: { count: number; rate: number | null; by_reason: Record<string, number> };
  app_signals: {
    http_error: number;
    http_error_by_key: Record<string, number>;
    js_console_error: number;
    js_page_error: number;
    request_failed: number;
    nav_failed: number;
    outside_target: number;
    js_dialog: number;
  };
  friction_signals: { no_visible_change: number; same_screen_dwell_max: number; repeated_action_max: number };
  /** Driver 側の事実（アプリの摩擦ではない）: 画面が作り直されて古くなった ref を探し直せた回数 / 探し直せず ELEMENT_GONE になった回数。 */
  driver_signals: { ref_recovered: number; ref_gone: number };
  mails: { sent: number; received: number };
  files: { created: number; modified: number };
  infra: Record<string, unknown>;
}

const inc = (o: Record<string, number>, k: string, n = 1) => {
  o[k] = (o[k] ?? 0) + n;
};
const urlKey = (u: string) => {
  try {
    const x = new URL(u);
    return `${x.host}${x.pathname}`;
  } catch {
    return u.slice(0, 80);
  }
};
const round = (n: number, d = 3) => Math.round(n * 10 ** d) / 10 ** d;

export function computeMetrics(facts: FactBase[], steps: ActorStepRecord[], meta: RunMeta, scenario?: Scenario): Metrics {
  const cut = cutOf(facts, meta, scenario);
  const of = (t: string) => facts.filter((f) => f.type === t);
  const by_action: Record<string, number> = {};
  const per_actor: Metrics["steps"]["per_actor"] = {};
  const tok = { i: 0, o: 0, cc: 0, cr: 0 };
  const blockedBy: Record<string, number> = {};
  for (const s of steps) {
    const a = (s.action as { type?: string } | null)?.type ?? "(決められなかった)";
    inc(by_action, a);
    const pa = (per_actor[s.actor] ??= { steps: 0, llm_wall_ms: 0, cost_usd: 0, blocked: 0 });
    pa.steps++;
    if (s.llm) {
      pa.llm_wall_ms += s.llm.wall_ms;
      pa.cost_usd = round(pa.cost_usd + s.llm.cost_usd, 6);
      tok.i += s.llm.input_tokens;
      tok.o += s.llm.output_tokens;
      tok.cc += s.llm.cache_creation_tokens;
      tok.cr += s.llm.cache_read_tokens;
    }
    if (s.blocked) {
      pa.blocked++;
      inc(blockedBy, s.blocked);
    }
  }
  const browser = of("action_result").filter((f) => f.kind === "browser");
  const failedBy: Record<string, number> = {};
  let ok = 0;
  let rttSum = 0;
  let rttN = 0;
  for (const f of browser) {
    if (f.ok) ok++;
    else inc(failedBy, String(f.error_code ?? "ERROR"));
    if (typeof f.rtt === "number" && f.rtt > 0) {
      rttSum += f.rtt;
      rttN++;
    }
  }
  const desktop = of("action_result").filter((f) => f.kind === "desktop");
  const dFailedBy: Record<string, number> = {};
  const dByAction: Record<string, { total: number; ok: number }> = {};
  let dOk = 0;
  let dRttSum = 0;
  let dRttN = 0;
  for (const f of desktop) {
    const a = (dByAction[String(f.action)] ??= { total: 0, ok: 0 });
    a.total++;
    if (f.ok) {
      dOk++;
      a.ok++;
    } else inc(dFailedBy, String(f.error_code ?? "ERROR"));
    if (typeof f.rtt === "number" && f.rtt > 0) {
      dRttSum += f.rtt;
      dRttN++;
    }
  }
  const httpBy: Record<string, number> = {};
  for (const f of of("http_error")) inc(httpBy, `${f.status} ${f.method} ${urlKey(String(f.url))}`);
  const blockedCount = steps.filter((s) => s.blocked).length;
  const llmShare = meta.wall_ms > 0 ? meta.llm_wall_ms / meta.wall_ms : 0;
  const stopMet = of("stop_condition_met")[0];
  const appErrors = of("http_error").length + of("js_console_error").length + of("js_page_error").length + of("request_failed").length + of("nav_failed").length;
  const rr = countRereads(steps);
  const alt = countAlternations(steps);
  return {
    run_id: meta.run_id,
    trial: meta.trial ?? null,
    outcome: { completed: meta.stop_reason === "stop_condition", completion_min: stopMet ? round((stopMet.t - meta.virtual_start_ms) / 60000, 1) : null },
    rates: {
      app_errors: appErrors,
      app_error_rate: browser.length ? round(appErrors / browser.length) : null,
      outside_target_rate: browser.length ? round(of("outside_target").length / browser.length) : null,
      retries: countRetries(steps),
    },
    memory: { notes: of("note_written").length, rereads: rr.total, reread_ratio: rr.ratio, alternation_loops: alt.loops, alternation_reads: alt.reads },
    absence: absenceTime(facts, meta.virtual_end_ms),
    ai_stand_in: meta.ai_stand_in ?? null,
    world: meta.world,
    scenario: meta.scenario,
    stop_reason: meta.stop_reason,
    app_commit: meta.app_commit,
    goals: meta.goals.map((name) => {
      const hit = facts.find((f) => f.type === "goal_reached" && f.goal === name);
      return { name, reached: Boolean(hit), at_min: hit ? Math.round(((hit.t - meta.virtual_start_ms) / 60_000) * 10) / 10 : null };
    }),
    virtual: { ...(meta.date ? { date: meta.date } : {}), start: formatClock(meta.virtual_start_ms), end: formatClock(meta.virtual_end_ms), elapsed_min: round((meta.virtual_end_ms - meta.virtual_start_ms) / 60000, 1) },
    ...(cut ? { cut } : {}),
    wall: { total_ms: meta.wall_ms, llm_ms: meta.llm_wall_ms, llm_share: round(llmShare), non_llm_ms: meta.wall_ms - meta.llm_wall_ms },
    llm: {
      provider: meta.llm_provider,
      calls: meta.llm_calls,
      retries: of("llm_retry").length,
      avg_call_ms: meta.llm_calls ? Math.round(meta.llm_wall_ms / meta.llm_calls) : 0,
      input_tokens: tok.i,
      output_tokens: tok.o,
      cache_creation_tokens: tok.cc,
      cache_read_tokens: tok.cr,
      cost_usd: round(meta.cost_usd, 5),
      cost_per_step_usd: steps.length ? round(meta.cost_usd / steps.length, 5) : 0,
    },
    steps: { total: steps.length, by_action, per_actor },
    browser_ops: { total: browser.length, ok, success_rate: browser.length ? round(ok / browser.length) : null, failed_by_code: failedBy, avg_rtt_ms: rttN ? Math.round(rttSum / rttN) : null },
    desktop_ops: {
      total: desktop.length,
      ok: dOk,
      success_rate: desktop.length ? round(dOk / desktop.length) : null,
      failed_by_code: dFailedBy,
      avg_rtt_ms: dRttN ? Math.round(dRttSum / dRttN) : null,
      by_action: dByAction,
    },
    actor_blocked: { count: blockedCount, rate: steps.length ? round(blockedCount / steps.length) : null, by_reason: blockedBy },
    app_signals: {
      http_error: of("http_error").length,
      http_error_by_key: httpBy,
      js_console_error: of("js_console_error").length,
      js_page_error: of("js_page_error").length,
      request_failed: of("request_failed").length,
      nav_failed: of("nav_failed").length,
      outside_target: of("outside_target").length,
      js_dialog: of("js_dialog").length,
    },
    friction_signals: {
      no_visible_change: of("no_visible_change").length,
      same_screen_dwell_max: Math.max(0, ...of("same_screen_dwell").map((f) => Number(f.count))),
      repeated_action_max: Math.max(0, ...of("repeated_action").map((f) => Number(f.count))),
    },
    driver_signals: { ref_recovered: of("ref_recovered").length, ref_gone: of("ref_gone").length },
    mails: { sent: of("mail_sent").length, received: of("mail_received").length },
    files: { created: of("file_created").length, modified: of("file_modified").length },
    infra: meta.infra,
  };
}

// ---------------------------------------------------------------- digest
const CONFUSION = /わから|分から|見つから|できな|出来な|うまくいかな|なぜ|どうして|どうすれば|困|戸惑|迷|ない（|エラー|失敗|反応しな|押せな|無効|未ログイン|ログイン|送信できな|未送信|表示されな/;

interface Hotspot {
  kind: string;
  title: string;
  actor?: string;
  step?: number;
  tc?: string;
  detail?: string;
  weight: number;
}

export function renderDigest(facts: FactBase[], steps: ActorStepRecord[], metrics: Metrics): string {
  const byStep = new Map(steps.map((s) => [s.step, s]));
  const shotFor = (actor: string | undefined, step: number | undefined): string | undefined => {
    if (!actor || step === undefined) return undefined;
    for (let i = step; i >= Math.max(1, step - 6); i--) {
      const s = byStep.get(i);
      if (s && s.actor === actor && s.screenshot) return s.screenshot;
    }
    return undefined;
  };
  const thoughtFor = (step: number | undefined) => (step !== undefined ? byStep.get(step)?.thought : undefined);

  const hs: Hotspot[] = [];
  const seen = new Set<string>();

  // 1. アプリの HTTP / JS エラー（同じものはまとめる）
  for (const t of ["http_error", "js_console_error", "js_page_error", "request_failed", "nav_failed", "outside_target", "js_dialog"]) {
    for (const f of facts.filter((x) => x.type === t)) {
      const key = t === "http_error" ? `${t}|${f.status}|${f.method}|${urlKey(String(f.url))}` : `${t}|${String(f.text ?? f.url ?? f.error ?? "").slice(0, 100)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const n = facts.filter((x) => x.type === t && (t === "http_error" ? x.status === f.status && x.method === f.method && urlKey(String(x.url)) === urlKey(String(f.url)) : String(x.text ?? x.url ?? x.error ?? "").slice(0, 100) === String(f.text ?? f.url ?? f.error ?? "").slice(0, 100))).length;
      const what = t === "http_error" ? `HTTP ${f.status} ${f.method} ${urlKey(String(f.url))}` : `${f.text ?? f.url ?? ""}${f.error ? ` (${f.error})` : ""}`;
      hs.push({ kind: t, title: `${t}: ${what}（${n} 回）`, actor: f.actor, step: f.step, tc: String((f as any).tc), weight: 50 + n });
    }
  }
  // 2. 同じ画面に居続けた
  for (const f of facts.filter((x) => x.type === "same_screen_dwell")) {
    const c = Number(f.count);
    hs.push({ kind: "dwell", title: `同じ画面に ${c} 手居続けた: 「${f.title}」`, actor: f.actor, step: f.step, tc: String((f as any).tc), detail: `${f.first_step} 手目から`, weight: 20 + c * 3 });
  }
  // 3. 見た目が変わらなかった操作 / 同じ操作の繰り返し
  for (const f of facts.filter((x) => x.type === "no_visible_change" && Number(x.count) >= 2)) {
    hs.push({ kind: "no_change", title: `操作しても画面が変わらない（${f.count} 回続けて）: ${f.action}`, actor: f.actor, step: f.step, tc: String((f as any).tc), weight: 30 + Number(f.count) * 4 });
  }
  for (const f of facts.filter((x) => x.type === "repeated_action")) {
    hs.push({ kind: "retry", title: `同じ操作を ${f.count} 回繰り返した: ${f.action}`, actor: f.actor, step: f.step, tc: String((f as any).tc), weight: 25 + Number(f.count) * 4 });
  }
  // 4. Actor が戸惑いを書いた手
  for (const s of steps) {
    if (!s.thought || s.blocked) continue;
    if (CONFUSION.test(s.thought)) {
      hs.push({ kind: "confusion", title: `戸惑いの記述`, actor: s.actor, step: s.step, tc: String((s as any).tc), weight: 10 });
    }
  }
  hs.sort((a, b) => b.weight - a.weight || (a.step ?? 0) - (b.step ?? 0));

  const L: string[] = [];
  L.push(`# Friction Digest — ${metrics.run_id}`);
  L.push("");
  L.push(`- World: ${metrics.world} / Scenario: ${metrics.scenario} / 終了理由: **${metrics.stop_reason}**（仮想 ${metrics.virtual.date ? `${metrics.virtual.date.slice(0, 4)} 年 ${formatDate(metrics.virtual.date)} ` : ""}${metrics.virtual.start} → ${metrics.virtual.end}、${metrics.virtual.elapsed_min} 分）`);
  if (metrics.cut) L.push(`- **最後まで動いていない**: ${cutText({ ...metrics.cut, at: metrics.virtual.end.slice(0, 5), stop_reason: metrics.stop_reason })}`);
  L.push(`- 対象アプリの版: ${metrics.app_commit?.slice(0, 12) ?? "?"} / 手数: ${metrics.steps.total} / LLM 呼び出し: ${metrics.llm.calls} / コスト: $${metrics.llm.cost_usd}`);
  L.push(`- ブラウザー操作の成功率: ${metrics.browser_ops.success_rate === null ? "-" : `${Math.round(metrics.browser_ops.success_rate * 100)}%`}（${metrics.browser_ops.ok}/${metrics.browser_ops.total}）/ agent_blocked: ${metrics.actor_blocked.count}（${Object.entries(metrics.actor_blocked.by_reason).map(([k, v]) => `${k} ${v}`).join(", ") || "なし"}）`);
  if (metrics.goals.length) L.push(`- 目標: ${metrics.goals.map((g) => `${g.name} ${g.reached ? `○（${g.at_min} 分）` : metrics.cut ? "—（途中で止まり、分からない）" : "×"}`).join(" / ")}`);
  const away = Object.entries(metrics.absence);
  if (away.length) L.push(`- 欠勤で動けなかった時間: ${away.map(([actor, v]) => `${actor} ${v.unable_min} 分（待たせたメール ${v.held_mails} 通）`).join(" / ")}`);
  if (metrics.desktop_ops.total) {
    const d = metrics.desktop_ops;
    L.push(`- デスクトップ（GUI）操作の成功率: ${Math.round((d.success_rate ?? 0) * 100)}%（${d.ok}/${d.total}）/ ${Object.entries(d.by_action).map(([k, v]) => `${k} ${v.ok}/${v.total}`).join(", ")}`);
  }
  L.push("");
  L.push("> 規則だけで拾った候補です（判定の前）。「摩擦かどうか」の判定は Judge（`worldsim analyze <run>` の judge.json と、Run の digest.md）にあります。Actor の考えは主観で、画面の事実は facts.jsonl・screenshots にあります。");
  L.push("");

  const top = hs.slice(0, 25);
  if (!top.length) {
    L.push("## 摩擦の候補");
    L.push("");
    L.push("拾えたものはありませんでした。");
  } else {
    L.push(`## 摩擦の候補（重みの大きい順、上位 ${top.length} / 全 ${hs.length} 件）`);
    top.forEach((h, i) => {
      L.push("");
      L.push(`### ${i + 1}. ${h.title}`);
      L.push("");
      L.push(`- 種類: ${h.kind} / 誰が: ${h.actor ?? "-"} / ${h.step !== undefined ? `手 #${h.step}` : ""} ${h.tc ? `（仮想 ${h.tc}）` : ""}${h.detail ? ` / ${h.detail}` : ""}`);
      const th = thoughtFor(h.step);
      if (th) L.push(`- その手の Actor の考え: 「${th.replace(/\n/g, " ").slice(0, 240)}」`);
      const st = h.step !== undefined ? byStep.get(h.step) : undefined;
      if (st) L.push(`- 選んだ手 → 結果: \`${JSON.stringify(st.action).slice(0, 160)}\` → ${st.result.replace(/\n/g, " ").slice(0, 160)}`);
      const shot = shotFor(h.actor, h.step);
      if (shot) L.push(`- 画面: [${shot}](${shot})\n\n  ![${shot}](${shot})`);
    });
  }

  const blocked = steps.filter((s) => s.blocked);
  L.push("");
  L.push("## Driver / LLM 側の詰まり（actor_blocked。アプリの摩擦ではない）");
  L.push("");
  if (!blocked.length) L.push("なし");
  for (const s of blocked) L.push(`- #${s.step} ${s.actor} (仮想 ${(s as any).tc}) **${s.blocked}**: ${s.result.replace(/\n/g, " ").slice(0, 160)}`);
  L.push("");
  return L.join("\n");
}

/** 置き場に metrics.json と digest.md を書く。 */
export function writeAnalysis(store: RecordStore, facts: FactBase[], steps: ActorStepRecord[], meta: RunMeta): Metrics {
  const m = computeMetrics(facts, steps, meta, readJson<Scenario>(store, "scenario.json"));
  writeJson(store, "metrics.json", m);
  store.write("digest.md", renderDigest(facts, steps, m));
  return m;
}

/** 置き場の記録（facts.jsonl / actors.jsonl / run_meta.json）から作り直す。 */
export function analyzeStore(store: RecordStore): Metrics {
  const meta = readRunMeta(store);
  return writeAnalysis(store, readJsonl<FactBase>(store, "facts.jsonl"), readJsonl<ActorStepRecord>(store, "actors.jsonl"), meta);
}
