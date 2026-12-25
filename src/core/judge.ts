// 後付けの Judge（Phase 1 §2）。試行が終わってから、facts（客観）と actors（主観）を突き合わせて摩擦を判定する。
// - 拾う段と確かめる段を分ける。拾う段は、対象のソフトを見る目と、人をまたいだ仕事の流れ（work-flow.ts）を見る目を別々の呼び出しにする。
//   確かめる段は、候補を根拠の行と照らして、落とす・まとめる（同じ原因）・分ける（原因が違う）を決める。
// - 根拠は facts の id（と画面の写真・時刻）で示させる。facts に無い id・主観だけの根拠の判定は採らない（rejected に残す）。
// - 同じ摩擦を試行をまたいでまとめ（cluster）、再現率 k/N を出す。
// Judge に「起きてほしい摩擦の答え」は渡さない。渡すのは記録だけ。
import { z } from "zod";
import { extractJson } from "./actions.ts";
import type { ActorStepRecord, FactBase } from "./records.ts";
import type { LlmImage, LlmProvider, LlmResult } from "./llm.ts";
import { causeKeysOfFindings, extractCauseKey, type CauseHints, type CauseKey } from "./cause-key.ts";
import { RECORD_VERSION } from "./analyze.ts";
import { formatLongDate } from "./schema.ts";
import type { WorldParts } from "./parts.ts";
import { readJson, readJsonl, subStore, writeJson, type RecordStore } from "./store.ts";
import { buildWorkFlow, hasExchange, renderWorkFlow, type WorkFlow } from "./work-flow.ts";

/** 課題の分類。simulation_artifact は模擬の都合で起きたもので、利用者に見せる課題の数には入れない。 */
export const CAUSES = ["app_ux", "system_error", "work_process", "simulation_artifact"] as const;
/** work_process の下の種類: 行き違い・確認待ち・属人化・決まりを避けた自己流・二重作業とやり直し。 */
export const WORK_PROCESS_KINDS = ["miscommunication", "waiting_for_confirmation", "person_dependency", "workaround", "duplicate_or_rework"] as const;
export const SEVERITIES = ["high", "medium", "low"] as const;
/** 摩擦が仕事に与えたこと（Judge が選ぶ。重さはこれと手数・時間から、こちらで決める）。 */
export const EFFECTS = ["goal_not_reached", "needed_help", "detour", "minor"] as const;
/** 重さの基準（数字）。high = goal_not_reached・needed_help・遠回りの時間が high_minutes 以上 / medium = 遠回りの手数が medium_steps 以上 / low = それ未満。 */
export const SEVERITY_RULES = { high_minutes: 10, medium_steps: 3 } as const;

const VisualCheckSchema = z.object({
  input: z.enum(["image", "snapshot", "none"]),
  result: z.enum(["human_reproducible", "designed_behavior", "worldsim_artifact", "uncertain", "unavailable"]),
  screenshots: z.array(z.string()).default([]),
  reason: z.string().optional(),
  screen: z.string().optional(),
  element: z.string().optional(),
});

const CauseKeySchema = z.object({
  key: z.string(),
  cause: z.enum(CAUSES),
  subject: z.string(),
  element: z.string(),
  mechanism: z.string(),
  basis: z.enum(["rules", "fallback"]),
  rule: z.string().optional(),
  matched_on: z.enum(["primary", "secondary"]).optional(),
});

const FindingSchema = z.object({
  title: z.string().min(1),
  /** 試行をまたいで同じ摩擦を見分けるための短い名前（画面・操作・起きたこと）。 */
  signature: z.string().min(1),
  cause: z.enum(CAUSES),
  /** cause が work_process のときの種類。 */
  work_process_kind: z.enum(WORK_PROCESS_KINDS).optional().catch(undefined),
  /** 重さ。判定のあとに、effect・手数・時間から決め直す（Judge が書いたものは severity_by_judge に残す）。 */
  severity: z.enum(SEVERITIES).default("low"),
  effect: z.enum(EFFECTS).default("detour"),
  actor: z.string().optional().default(""),
  steps: z.array(z.number().int()).default([]),
  evidence: z.object({
    facts: z.array(z.string()).default([]),
    screenshots: z.array(z.string()).default([]),
    time: z.string().optional(),
  }),
  /** facts と画面から言えること（客観）。 */
  observed: z.string().default(""),
  /** Actor の考え（主観）。 */
  actor_view: z.string().default(""),
  /** 何を失ったか（手数・時間・目的に届かなかった等）。 */
  impact: z.string().default(""),
  /** 何がそうさせたか（1 件に 1 つ）と、それを防ぐために変える 1 つのこと。まとめるかどうかはこの 2 つで決める。 */
  root_cause: z.string().default(""),
  fix: z.string().default(""),
  // ---- 以下は Judge の答えではなく、判定のあとに記録から計算して足すもの ----
  /** 記録から数えた遠回り: steps に挙げた手の数と、その手に使った時間（分）。 */
  detour: z.object({ steps: z.number(), minutes: z.number() }).optional(),
  /** 重さの決め方（どの基準に当たったか）。 */
  severity_basis: z.string().optional(),
  /** Judge が最初に書いた重さ（こちらの基準と違ったときだけ残す）。 */
  severity_by_judge: z.enum(SEVERITIES).optional(),
  /** 確かめる段で cause を直したかどうか。 */
  cause_check: z
    .object({
      result: z.enum(["kept", "changed"]),
      from: z.enum(CAUSES).optional(),
      to: z.enum(CAUSES).optional(),
      reason: z.string().optional(),
    })
    .optional(),
  visual_check: VisualCheckSchema.optional(),
  cause_key: CauseKeySchema.optional(),
});
export type Finding = z.infer<typeof FindingSchema>;

export interface TrialJudgement {
  trial: number | null;
  dir: string;
  model: string;
  findings: Finding[];
  /** 根拠が確かめられず採らなかったもの。 */
  rejected: { finding: unknown; reason: string }[];
  /** 確かめる段で落としたもの（理由つき）。 */
  dropped?: { finding: Finding; reason: string }[];
  llm: { calls: number; cost_usd: number; input_tokens: number; output_tokens: number; wall_ms: number; error?: string };
  /** 記録の渡し方（full = 全部 / window = 摩擦の候補の前後だけ）と、その大きさ。 */
  input?: { mode: "full" | "window"; radius?: number; rows_total: number; rows_shown: number; candidates?: number; windows?: number; chars: number };
  /** 後処理で直したもの（重さを基準で決め直した件数・cause を変えた件数・まとめて減った件数・分けて増えた件数）。 */
  fixes?: { severity_changed: number; cause_changed: number; visual_changed?: number; merged?: number; split?: number };
  visual?: { candidates: number; checked: number; changed: number; images: number; image_bytes: number; snapshot_fallback: number; llm_calls: number; cost_usd: number; wall_ms: number };
}

export interface Cluster {
  id: string;
  title: string;
  cause: (typeof CAUSES)[number];
  severity: (typeof SEVERITIES)[number];
  members: { trial: number; index: number }[];
  trials: number[];
  k: number;
  n: number;
  rate: number;
  cause_key?: CauseKey;
  cause_keys?: string[];
  signatures?: string[];
}

export interface RunJudgement {
  run_dir: string;
  model: string;
  /** 呼んだ口の名前（LlmProvider.name）。 */
  provider?: string;
  n: number;
  trials: TrialJudgement[];
  clusters: Cluster[];
  llm: { calls: number; cost_usd: number; wall_ms: number };
}

const short = (s: unknown, n: number) => {
  const t = (typeof s === "string" ? s : JSON.stringify(s ?? "")).replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
};

// ---- 記録を行にする（全部渡すときも、窓だけ渡すときも、同じ行を使う）----

/** 時系列の 1 行（事実か手）。reasons は「摩擦の候補」になった理由（空なら候補ではない）。 */
export interface TimelineRow {
  t: number;
  order: number;
  kind: "fact" | "step";
  /** 事実の id（kind=fact）。 */
  id?: string;
  /** 手の番号（kind=step）。 */
  step?: number;
  actor?: string;
  text: string;
  /** 候補の少し外側で渡す短い 1 行（手の番号・事実の id・操作と結果の頭だけ）。 */
  brief: string;
  /** 窓の外でも流れが分かるように残す短い 1 行（里程標の事実だけ）。 */
  compact?: string;
  reasons: string[];
}

const SKIP_FACTS = new Set(["action_result", "screenshot", "run_started", "infra_ready", "ai_stand_in_ready"]);
/** それだけで摩擦の候補になる事実の型（エラー・止まり・同じことの繰り返し・記録の仕組みの詰まり）。 */
export const FRICTION_FACTS = new Set([
  "http_error", "request_failed", "nav_failed", "js_console_error", "js_page_error", "js_dialog", "outside_target", "no_visible_change",
  "same_screen_dwell", "repeated_action", "actor_blocked", "ref_gone", "limit_exceeded", "actor_step_cap", "actor_gave_up",
]);
/** 窓の外でも 1 行で残す事実（仕事の流れの目印: 届いた・送った・できた・AI の往復・終わり）。 */
export const MILESTONE_FACTS = new Set(["mail_received", "mail_sent", "file_created", "file_modified", "event_fired", "ai_request", "ai_reply", "stop_condition_met", "actor_finished", "run_finished", "say", "note_written", "app_event"]);
/** 考え（主観）に出た、詰まり・戸惑いの言葉。候補を拾うためだけに使う（摩擦かどうかは Judge が決める）。 */
const THOUGHT_CONFUSION = /わから|分から|見つから|できな|出来な|うまくいかな|なぜ|どうして|どうすれば|困|戸惑|迷|エラー|失敗|反応しな|押せな|無効|送信できな|未送信|表示されな/;

/** 同じ人が同じメール・ファイルを n 回目に読んだ手から候補にする（2 回目は見直しで、3 回目から繰り返し）。 */
export const REREAD_MIN = 3;
/** 待ち・受信箱・見るだけの手がこの数だけ続いたら、その最初と最後を候補にする。 */
export const WAIT_CHAIN_MIN = 6;

/** 行を作り、摩擦の候補の理由を付ける。 */
export function buildRows(facts: FactBase[], steps: ActorStepRecord[]): TimelineRow[] {
  const resultFact = new Map<string, FactBase>();
  for (const f of facts) if (f.type === "action_result" && f.step !== undefined) resultFact.set(`${f.actor}|${f.step}`, f);
  const rows: TimelineRow[] = [];
  for (const f of facts) {
    if (SKIP_FACTS.has(f.type)) continue;
    // w と browser_ts は本物の時計の時刻。世界の日付と違うので、評価役には渡さない
    const { id, t, w: _w, browser_ts: _b, type, tc, ...rest } = f as FactBase & { tc?: string };
    void _w;
    void _b;
    rows.push({
      t,
      order: 0,
      kind: "fact",
      id,
      text: `[${tc}] 事実 ${id} ${type} ${short(rest, 420)}`,
      brief: `[${tc}] 事実 ${id} ${type} ${short(rest, 170)}`,
      compact: MILESTONE_FACTS.has(type) ? `[${tc}] 事実 ${id} ${type} ${short(rest, 170)}` : undefined,
      reasons: FRICTION_FACTS.has(type) ? [`fact:${type}`] : [],
    });
  }
  const sorted = [...steps].sort((a, b) => a.t - b.t || a.step - b.step);
  const seenRead = new Map<string, number>();
  const waitRun = new Map<string, ActorStepRecord[]>();
  const reasonsOf = new Map<number, string[]>();
  const add = (n: number, r: string) => reasonsOf.set(n, [...(reasonsOf.get(n) ?? []), r]);
  const actionType = (s: ActorStepRecord) => (s.action && typeof s.action === "object" ? ((s.action as any).type as string | undefined) : undefined);
  const closeRun = (actor: string) => {
    const run = waitRun.get(actor) ?? [];
    if (run.length >= WAIT_CHAIN_MIN) {
      add(run[0].step, "wait_chain");
      add(run[run.length - 1].step, "wait_chain");
    }
    waitRun.set(actor, []);
  };
  for (const s of sorted) {
    const rf = resultFact.get(`${s.actor}|${s.step}`);
    if (s.blocked) add(s.step, "blocked");
    if (rf?.ok === false) add(s.step, "result_failed");
    if (THOUGHT_CONFUSION.test(s.thought ?? "")) add(s.step, "thought");
    const type = actionType(s);
    if (type === "read_mail" || type === "read_file") {
      const a = s.action as any;
      const key = `${s.actor}|${type}|${a.id ?? a.path ?? ""}`;
      const n = (seenRead.get(key) ?? 0) + 1;
      seenRead.set(key, n);
      if (n >= REREAD_MIN) add(s.step, "reread");
    }
    if (type === "wait" || type === "inbox" || type === "look") waitRun.set(s.actor, [...(waitRun.get(s.actor) ?? []), s]);
    else closeRun(s.actor);
  }
  for (const actor of [...waitRun.keys()]) closeRun(actor);
  for (const s of steps) {
    const rf = resultFact.get(`${s.actor}|${s.step}`);
    const parts = [
      `[${(s as any).tc}] 手 #${s.step} ${s.actor}${rf ? `（事実 ${rf.id}${rf.ok === false ? ` 失敗 ${rf.error_code ?? ""}` : ""}）` : ""}`,
      `  操作: ${short(s.action, 260)}`,
      `  結果: ${short(s.result, 360)}`,
      `  考え（主観）: ${short(s.thought, 300)}`,
    ];
    if (s.blocked) parts.push(`  actor_blocked: ${s.blocked}`);
    if (s.screenshot) parts.push(`  画面: ${s.screenshot}`);
    const brief = `[${(s as any).tc}] 手 #${s.step} ${s.actor}${rf ? `（事実 ${rf.id}${rf.ok === false ? ` 失敗 ${rf.error_code ?? ""}` : ""}）` : ""} 操作: ${short(s.action, 90)} → ${short(s.result, 90)}`;
    rows.push({ t: s.t, order: 1, kind: "step", step: s.step, actor: s.actor, text: parts.join("\n"), brief, reasons: reasonsOf.get(s.step) ?? [] });
  }
  rows.sort((a, b) => a.t - b.t || a.order - b.order);
  return rows;
}

/** 記録を Judge に渡す時系列の文にする（facts は id 付き。actors の考えは「考え:」として分ける）。全部の行を渡す版。 */
export function buildTimeline(facts: FactBase[], steps: ActorStepRecord[]): string {
  return buildRows(facts, steps)
    .map((r) => r.text)
    .join("\n");
}

export interface WindowPlan {
  /** 詳しく渡した行の範囲（先頭からの位置）。 */
  windows: [number, number][];
  /** 摩擦の候補の行の数。 */
  candidates: number;
  /** 理由ごとの候補の数。 */
  by_reason: Record<string, number>;
  rows_total: number;
  /** 詳しく（全文で）渡した行の数。 */
  rows_shown: number;
  /** 短い 1 行で渡した行の数（候補の少し外側）。 */
  rows_brief: number;
  text: string;
  /** 本文（全文・1 行）に出した手の番号・事実の id。 */
  shown_steps: Set<number>;
  shown_facts: Set<string>;
  /** 全文で出した手の番号。 */
  detailed_steps: Set<number>;
}

/** 窓の広さ（行数）。core = 全文で見せる範囲（強い候補は strong、弱い候補は weak）/ context = 短い 1 行で見せる範囲。 */
export type WindowSize = { strong: number; weak: number; context: number };
export const DEFAULT_WINDOW: WindowSize = { strong: 2, weak: 0, context: 2 };
/** 候補の理由のうち、それだけで摩擦の目印になる強いもの（事実・失敗した操作・記録の仕組みの詰まり）。 */
const isStrong = (r: string) => r.startsWith("fact:") || r === "result_failed" || r === "blocked";

/**
 * 摩擦の候補の前後だけを渡す記録を作る。3 段にする:
 * - 候補の前後（強い候補は strong 行、弱い候補は weak 行）: 全文（操作・結果・考え・画面）
 * - その外側 context 行まで: 短い 1 行（手の番号と事実の id が分かる程度）
 * - それより外: 仕事の流れの目印（届いた・送った・できた・AI の往復・終わり）の事実を 1 行ずつと、「省略 n 行」の印だけ
 */
export function planWindows(rows: TimelineRow[], size: WindowSize = DEFAULT_WINDOW): WindowPlan {
  const byReason: Record<string, number> = {};
  const core = new Set<number>();
  const near = new Set<number>();
  let candidates = 0;
  const span = (set: Set<number>, i: number, radius: number) => {
    for (let k = Math.max(0, i - radius); k <= Math.min(rows.length - 1, i + radius); k++) set.add(k);
  };
  rows.forEach((r, i) => {
    if (!r.reasons.length) return;
    candidates++;
    for (const x of new Set(r.reasons.map((q) => q.split(":")[0]))) byReason[x] = (byReason[x] ?? 0) + 1;
    span(core, i, r.reasons.some(isStrong) ? size.strong : size.weak);
    span(near, i, size.context);
  });
  const windows: [number, number][] = [];
  [...core].sort((a, b) => a - b).forEach((i) => {
    const last = windows[windows.length - 1];
    if (last && i === last[1] + 1) last[1] = i;
    else windows.push([i, i]);
  });
  const shownSteps = new Set<number>();
  const detailed = new Set<number>();
  const shownFacts = new Set<string>();
  const lines: string[] = [];
  let gap: TimelineRow[] = [];
  let briefCount = 0;
  const flushGap = () => {
    if (!gap.length) return;
    const stepNos = gap.filter((r) => r.kind === "step").map((r) => r.step!);
    lines.push(`… ここは省略（${gap.length} 行${stepNos.length ? `・手 #${Math.min(...stepNos)}〜#${Math.max(...stepNos)} の ${stepNos.length} 手` : ""}）…`);
    gap = [];
  };
  rows.forEach((r, i) => {
    const mark = () => {
      if (r.kind === "step") shownSteps.add(r.step!);
      else if (r.id) shownFacts.add(r.id);
    };
    if (core.has(i)) {
      flushGap();
      lines.push(r.text);
      mark();
      if (r.kind === "step") detailed.add(r.step!);
    } else if (near.has(i)) {
      flushGap();
      lines.push(r.brief);
      briefCount++;
      mark();
    } else if (r.compact) {
      flushGap();
      lines.push(r.compact);
      mark();
    } else gap.push(r);
  });
  flushGap();
  return {
    windows,
    candidates,
    by_reason: byReason,
    rows_total: rows.length,
    rows_shown: core.size,
    rows_brief: briefCount,
    text: lines.join("\n"),
    shown_steps: shownSteps,
    shown_facts: shownFacts,
    detailed_steps: detailed,
  };
}

const CAUSE_DEFS = `- app_ux: 対象のソフトの作り（表示・言葉・操作の流れ・既定の状態）のせいで、迷った・遠回りした・止まった。
- system_error: 対象のソフトや環境のエラー（HTTP の失敗・JS のエラー・応答が無い・落ちた）。
- work_process: 人と仕事の流れの課題（行き違い・確認待ち・属人化・決まりを避けた自己流・二重作業とやり直し）。AI の勘違いでも、同じ情報と画面を渡された人にも起こりうる勘違いで、周りの仕事に響いたものはここに入れる。
- simulation_artifact: 模擬の都合で起きたもの（返事の形の誤り・存在しない要素の指定・道具の制約・記録を作った仕組みの側の詰まり、AI の見え方・覚え方でだけ起きる読み落としや読み直し）。
境目: 同じ情報と画面を渡された人にも起こりうるなら課題、AI の見え方・覚え方・道具の都合でだけ起きるなら simulation_artifact。`;

/** 拾う段の答えの形（2 つの目で同じ）。 */
const FINDING_RULES = `- 1 件には原因を 1 つだけ書く。同じ画面・同じ時間・同じ人に起きたことでも、直し方が違う原因は別の件にする。同じ原因で何人に何度起きても 1 件にまとめ、steps に全部の手の番号を入れる（steps は、その摩擦のために使った手だけ）。
- root_cause は、何がそうさせたかを 1 文で書く（起きたことの言い換えにしない）。fix は、それを防ぐために変える 1 つのこと。
- effect は、その摩擦が仕事に与えたことで、次のどれか 1 つ。重さ（severity）は書かない。遠回りの手数と時間は、こちらで記録から数えて決める。
  - goal_not_reached: 記録の終わりまでに、その人はこの摩擦を越えられず、手順を最後まで進められなかった。
  - needed_help: 越えるために、別の人（同僚・部長・情報システム）に聞いた・頼んだ。
  - detour: 越えられたが、遠回りした（無駄な手があった）。
  - minor: 小さな引っかかりで、遠回りはほぼ無い。
- signature は、別の記録の同じ摩擦と見比べるための短い名前（どこで・何をして・どうなったか。人の名前や時刻は入れない）。
- 文の中で言葉を引くときは「」を使う（JSON の文字列に半角の引用符を入れない）。

答えは JSON だけ（前後に説明を書かない）:
{"findings":[{"title":"...","signature":"...","cause":"app_ux|system_error|work_process|simulation_artifact","work_process_kind":"cause が work_process のときだけ","effect":"goal_not_reached|needed_help|detour|minor","actor":"...","steps":[12,13],"evidence":{"facts":["f0042"],"screenshots":["screenshots/012-tanaka.jpg"],"time":"09:14:03"},"observed":"...","actor_view":"...","impact":"...","root_cause":"...","fix":"..."}]}`;

const JUDGE_SYSTEM = `あなたは業務ソフトの使いやすさを調べる評価者です。ある職場で、人がソフトを使って仕事をした記録を読み、
「仕事の進みを妨げたこと（摩擦）」を見つけて分類します。

記録には 2 種類あります。
- 事実（facts）: 画面・ファイル・メール・通信で実際に起きたこと。id（f0001 など）が付いている。客観。
- 手（actors）: その人が見たもの・考え・選んだ操作。「考え（主観）」は本人の思い込みを含む。

判定のきまり:
- 根拠には必ず事実の id を挙げる。考え（主観）だけを根拠にしない。考えは actor_view に書き、observed には事実と画面から言えることだけを書く。
- 「対象のソフト」は、依頼の中で示す 1 つだけ。メール・共有フォルダー・声での連絡は、職場の人が使う道具で、対象のソフトではない。
- cause は次のどれか 1 つ:
${CAUSE_DEFS}
- メール本文の読み落とし・同じメールの読み直し・指示の誤読・部長への聞き直しなど、人の側の動きから来た詰まりは app_ux にしない（人にも起こりえて周りの仕事に響いたなら work_process、そうでなければ simulation_artifact）。
- cause が work_process のときは work_process_kind を付ける: miscommunication（行き違い）・waiting_for_confirmation（確認待ち）・person_dependency（属人化）・workaround（決まりを避けた自己流）・duplicate_or_rework（二重作業とやり直し）。
- 対象のソフトの中の AI の返事の「中身」（何を書いたか・何を知っていたか・ファイルを作れたか）は、記録の仕組みが用意した代役が作っている。
  返事の中身の良し悪しから来た詰まりは simulation_artifact にする。app_ux にするのは、ソフトの画面・言葉・操作の流れ・既定の状態から来たものだけ。
- 判定の中で矛盾させない。observed や impact に「ソフトの作りに問題は無い」と書くなら、cause を app_ux にしない。
- 摩擦が無ければ空の配列でよい。無理に作らない。
${FINDING_RULES}`;

/** 仕事の流れを別の目で見るとき、対象のソフトを見る目に足す一言。 */
const APP_ONLY_NOTE = `## 分担
人と仕事の流れの課題（work_process）は、別の係が同じ記録から調べます。ここでは app_ux・system_error・simulation_artifact だけを挙げてください。`;

/** 仕事の流れの課題にしないもの（拾う段と確かめる段で同じ）。 */
const NOT_WORK_PROBLEMS = `- （確認待ちの候補で）理由のある確認・承認・手続きで、すぐに返り、仕事が止まらなかったもの。属人化は別で、仕事に要る知識や判断が 1 人にしかなく文書にも無ければ、すぐ返事があっても課題
- 決めた分担どおりの仕事（同じファイルでも、それぞれが自分の担当の所を書いた）
- 返事の要らないお知らせに返事が無いこと
- 一度の確かめの質問にすぐ答えがあり、作り直しにならなかったもの
- その人の役目そのものを頼み、すぐ対応されたもの
- 出した物への一度の見直しで済み、先に伝えられた条件の伝え漏れではないもの
- 本人が念のために足した小さな手間で、ほかの人や仕事の進みに響いていないもの
- 模擬の都合で起きたもの（無い id の指定、声の届かない相手への声かけ、同じ内容を数秒おきに何度も送る機械的な繰り返しなど）`;

const WORK_SYSTEM = `あなたは職場の仕事の流れを調べる評価者です。ある職場の人たちが仕事をした記録から「人と仕事の流れの課題」を挙げます。
ソフトの画面や操作の使いにくさは別の係が調べるので、ここでは挙げません。

渡すもの:
- 人をまたいだ用件の流れ: 誰が誰に何を送り・話し、次の返しがいつだったか。先頭は事実の id。
- 規則で見つけた目安: 長い待ち・返事の無い依頼・同じ内容の送り直し・1 人に集まる問い・似た仕事など。問題とは限らず、目安に出ない問題もある。
- 読み書きしたファイル: 決まりや手順が書いてあれば、実際の進め方と比べる。
- 時系列: 各人の手と考え。考えは本人の思い込みを含むので、根拠は事実に取る。

種類（work_process_kind）:
- miscommunication（行き違い）: 伝えた中身・宛先・言葉の指すものが食い違い、違う物を作った・違う動きをした。
- waiting_for_confirmation（確認待ち）: 誰かの確認・承認・返事がそろうまで仕事が止まった。
- person_dependency（属人化）: 仕事に要る知識・判断・権限が 1 人にしかなく（文書にも無く）、その人に聞く・頼むしかなかった。
- workaround（決まりを避けた自己流）: 決まった手順や経路があるのに、間に合わない・使えないなどの理由で、外れたやり方をした。
- duplicate_or_rework（二重作業とやり直し）: 同じ仕事を 2 人以上がした、または一度した仕事をやり直した。

調べ方: 用件ごとに、誰が始め、何を待ち、誰に聞き、どう終わったかを追う。手順書や決まりがあれば、実際の経路と比べる。
誰がその仕事を持つと決まっていたか、何を知っていればできたか、それがどこに書いてあったかを確かめる。
起きたことの原因が 2 つ以上あれば（たとえば知識の置き場と分担の決め方）、別の件として挙げる。

次のものは課題にしない:
${NOT_WORK_PROBLEMS}

決まり:
- cause は work_process。
- 根拠には必ず事実の id を挙げる。observed には事実から言えることだけを書き、考えは actor_view に書く。
- 課題が無ければ空の配列でよい。無理に作らない。
${FINDING_RULES}`;

const VERIFY_SYSTEM = `あなたは評価の確かめ係です。別の評価者が記録から挙げた「課題の候補」を、根拠の記録と照らして確かめます。
候補は多めに挙がっています。本物だけを、原因ごとに 1 件ずつ残してください。

候補ごとに verdict を 1 つ決めます。
- keep: 根拠の記録が、起きたことと原因の両方を支えている。
- drop: 書かれたことが根拠の記録で起きていない・原因が記録から言えない・設計どおりの確認の画面で人なら意味と進め方が分かる・下の「課題にしないもの」に当たる、のどれか。reason に、どれに当たるかを短く書く。
課題にしないもの:
${NOT_WORK_PROBLEMS}
- merge: ほかの候補と同じ原因（1 つの直しで両方が消える）か、ほかの候補の結果として起きた派生の手間。into に、残す側の番号を書く。
- split: 1 件の中に、直し方が違う原因が 2 つ以上ある。parts に分けた後の件を書く（変わる項目だけでよい。title・root_cause・fix は必ず書く）。
原因が違う候補は、同じ画面・同じ時間・同じ人のことでもまとめません。

keep の候補で、cause が本文や根拠と食い違うとき（模擬の都合だけで起きたのに app_ux や work_process など）は、cause に正しい値を書きます。cause の意味:
${CAUSE_DEFS}
対象のソフトの中の AI の返事の中身から来た詰まりは simulation_artifact。
work_process の種類（work_process_kind）が違うときは、work_process_kind に正しい値を書きます。

答えは JSON だけ: {"reviews":[{"i":0,"verdict":"keep"},{"i":1,"verdict":"drop","reason":"..."},{"i":2,"verdict":"merge","into":0,"reason":"..."},{"i":3,"verdict":"split","reason":"...","parts":[{"title":"...","root_cause":"...","fix":"...","steps":[4],"evidence":{"facts":["f0007"]}},{"title":"...","root_cause":"...","fix":"..."}]}]}`;

const WINDOW_NOTE = `記録は、摩擦の候補（エラー・失敗した操作・同じことの繰り返し・詰まりを書いた考え・長い待ち）の前後だけを詳しく渡しています。
- 詳しい手には、操作・結果・考え・画面があります。1 行だけの手は、操作と結果の頭だけです。
- 「… ここは省略（n 行）…」の部分は渡していません。省略した部分に起きたことは推測しません。
- 事実の id は、記録に書いてあるもの（手の見出しの「（事実 f…）」も含む）から選びます。`;

/** 対象のソフトと、World の道具を、Judge に伝える文。サービスの種類ごとの言い方は、登録された部品が持つ。 */
export function describeTarget(world: any, parts: WorldParts): string {
  const services = Object.entries<any>(world?.infrastructure?.services ?? {});
  const target = services.flatMap(([name, s]) => {
    const service = parts.services.get(s?.kind);
    return (service ? service.describe?.(name, s) : parts.recordedDescriptions.get(s?.kind)?.(name)) ?? [];
  });
  const tools = services.flatMap(([, s]) => parts.services.get(s?.kind)?.tool ?? []);
  return `- 対象のソフト（摩擦の原因が「ソフトの作り」になりうるのは、これだけ）: ${target.join("、") || "（世界の中のアプリ）"}
- 職場の人が使う道具（対象ではない。ここでの詰まりは app_ux にしない）: ${[...tools, "声での連絡（say）"].join("・")}`;
}

function addUsage(acc: TrialJudgement["llm"], r: LlmResult) {
  acc.calls++;
  acc.cost_usd += r.costUsd;
  acc.input_tokens += r.usage.inputTokens + r.usage.cacheCreationTokens + r.usage.cacheReadTokens;
  acc.output_tokens += r.usage.outputTokens;
  acc.wall_ms += r.wallMs;
}

// ---- 重さを数字で決める ----

const actionTypeOf = (s: ActorStepRecord) => (s.action && typeof s.action === "object" ? ((s.action as any).type as string | undefined) : undefined);

/** 判定が挙げた手から、遠回りの手数と時間（分）を数える。時間は、その手を打ってから同じ人の次の手までの仮想時間の合計。 */
export function measureDetour(stepNos: number[], steps: ActorStepRecord[]): { steps: number; minutes: number } {
  const byActor = new Map<string, ActorStepRecord[]>();
  for (const s of steps) byActor.set(s.actor, [...(byActor.get(s.actor) ?? []), s]);
  for (const list of byActor.values()) list.sort((a, b) => a.step - b.step);
  let ms = 0;
  let n = 0;
  for (const no of new Set(stepNos)) {
    const s = steps.find((x) => x.step === no);
    if (!s) continue;
    n++;
    const list = byActor.get(s.actor) ?? [];
    const next = list.find((x) => x.step > s.step);
    if (next) ms += Math.max(0, next.t - s.t);
  }
  return { steps: n, minutes: Math.round((ms / 60000) * 10) / 10 };
}

/**
 * 重さを、effect と記録から数えた手数・時間で決める。
 * high = 越えられなかった（その後の手が少ない）・人に頼んだ（頼む手がある）・遠回りが high_minutes 分以上 / medium = 遠回りが medium_steps 手以上 / low = それ未満。
 * effect の主張が記録で確かめられないときは、遠回りの数字だけで決める。
 */
export function decideSeverity(f: Pick<Finding, "effect" | "steps" | "actor">, steps: ActorStepRecord[]): { severity: Finding["severity"]; detour: { steps: number; minutes: number }; basis: string } {
  const detour = measureDetour(f.steps, steps);
  const listed = steps.filter((s) => f.steps.includes(s.step));
  const actor = f.actor && steps.some((s) => s.actor === f.actor) ? f.actor : listed[listed.length - 1]?.actor;
  const mine = steps.filter((s) => s.actor === actor).sort((a, b) => a.step - b.step);
  const lastListed = Math.max(0, ...listed.filter((s) => s.actor === actor).map((s) => s.step));
  const unverified = (why: string) => `${f.effect}と書かれたが、${why}ので遠回りの数字で決めた`;
  let effectNote = "";
  if (f.effect === "goal_not_reached" || f.effect === "needed_help") {
    if (!listed.length) {
      // 手が挙がっていないので確かめられない。重さは medium で止める（high にしない）。
      return { severity: "medium", detour, basis: `${f.effect}と書かれたが、手が挙がっておらず確かめられない（high にしない）` };
    }
    if (f.effect === "goal_not_reached") {
      const later = mine.filter((s) => s.step > lastListed).length;
      const allowed = Math.max(3, Math.ceil(mine.length * 0.2));
      if (later <= allowed) return { severity: "high", detour, basis: `目的に届かなかった（最後の手のあと、同じ人の手は ${later} 手だけ）` };
      effectNote = unverified(`最後の手のあとも同じ人が ${later} 手動いている`);
    } else {
      const after = mine.filter((s) => s.step > lastListed).slice(0, 3);
      const asked = [...listed.filter((s) => s.actor === actor), ...after].some((s) => ["say", "send_mail"].includes(actionTypeOf(s) ?? ""));
      if (asked) return { severity: "high", detour, basis: "人の助けが要った（聞く・頼む操作がある）" };
      effectNote = unverified("聞く・頼む操作が記録に無い");
    }
  }
  const { high_minutes, medium_steps } = SEVERITY_RULES;
  const nums = `遠回り ${detour.steps} 手・${detour.minutes} 分`;
  if (detour.minutes >= high_minutes) return { severity: "high", detour, basis: `${nums}（${high_minutes} 分以上）${effectNote ? `。${effectNote}` : ""}` };
  if (detour.steps >= medium_steps) return { severity: "medium", detour, basis: `${nums}（${medium_steps} 手以上）${effectNote ? `。${effectNote}` : ""}` };
  return { severity: "low", detour, basis: `${nums}（${medium_steps} 手未満）${effectNote ? `。${effectNote}` : ""}` };
}

// ---- 仕事の流れを見る目に渡す時系列 ----

/**
 * 仕事の流れを見るときの時系列。待ち・受信箱・画面を見るだけの手は省き（待った長さは用件の流れに出る）、手は短く、考えを添える。
 * 失敗した手は省かない（模擬の都合で進めなかった仕事を、仕事の課題と読み違えないため）。欠勤と復帰は残す（返事が無い理由になる）。
 */
export function buildWorkTimeline(rows: TimelineRow[], steps: ActorStepRecord[], maxChars = 30_000): string {
  const byStep = new Map(steps.map((s) => [s.step, s]));
  const render = (withThought: boolean) =>
    rows
      .flatMap((r) => {
        if (r.kind === "fact") return r.reasons.length || / (event_fired|goal_reached|run_finished|actor_absent|actor_returned|mail_held) /.test(r.text) ? [r.brief] : [];
        const s = byStep.get(r.step!)!;
        if (!r.reasons.includes("result_failed") && ["wait", "inbox", "look", "finish"].includes(actionTypeOf(s) ?? "")) return [];
        return [withThought && s.thought ? `${r.brief} ／考え: ${short(s.thought, 80)}` : r.brief];
      })
      .join("\n");
  const full = render(true);
  return full.length <= maxChars ? full : render(false).slice(0, maxChars);
}

// ---- 確かめる段 ----

const FACT_ID = /f\d{3,}/g;

export interface Verification {
  findings: Finding[];
  dropped: { finding: Finding; reason: string }[];
  cause_changed: number;
  merged: number;
  split: number;
}

/**
 * 候補を根拠の行と照らして、落とす・まとめる・分ける・cause を直す。
 * 答えが読めない・番号が合わない・分けた後の形が壊れているときは、その候補をそのまま残す。
 */
export async function verifyFindings(
  findings: Finding[],
  context: { target: string; rows: TimelineRow[]; ledger?: string; factIds: Set<string | undefined> },
  llm: LlmProvider,
  usage: TrialJudgement["llm"],
): Promise<Verification> {
  const out: Verification = { findings: [], dropped: [], cause_changed: 0, merged: 0, split: 0 };
  if (!findings.length) return out;
  const evidenceLines = (f: Finding) => {
    const ids = new Set(f.evidence.facts);
    const steps = new Set(f.steps);
    const hit = context.rows.filter((r) => (r.kind === "fact" ? ids.has(r.id!) : steps.has(r.step!) || (r.text.match(FACT_ID) ?? []).some((id) => ids.has(id))));
    return hit.slice(0, 14).map((r) => r.text).join("\n") || "（根拠の行が無い）";
  };
  const list = findings
    .map(
      (f, i) =>
        `### [${i}] cause=${f.cause}${f.work_process_kind ? ` work_process_kind=${f.work_process_kind}` : ""}\ntitle: ${f.title}\nobserved: ${short(f.observed, 600)}\nimpact: ${short(f.impact, 300)}\nroot_cause: ${short(f.root_cause, 200)}\nfix: ${short(f.fix, 200)}\n根拠の行:\n${evidenceLines(f)}`,
    )
    .join("\n\n");
  const prompt = `## 対象のソフトと道具\n${context.target}\n\n${context.ledger ? `${context.ledger}\n\n` : ""}## 課題の候補\n${list}\n\nきまりどおりの JSON で答えてください。`;
  const r = await llm.complete({ actorId: "judge-verify", system: VERIFY_SYSTEM, prompt });
  addUsage(usage, r);
  let reviews: any[] = [];
  try {
    const raw = (extractJson(r.text) as any)?.reviews;
    if (Array.isArray(raw)) reviews = raw;
  } catch {
    reviews = [];
  }
  const reviewOf = (i: number) => reviews.find((x) => x?.i === i);
  const stays = (i: number) => !["drop", "merge"].includes(reviewOf(i)?.verdict);
  const union = <T>(a: T[], b: T[]) => [...new Set([...a, ...b])];
  // まとめる先が残るものだけまとめる。根拠と手は、残す側に足す
  const mergedAway = new Set<number>();
  findings.forEach((f, i) => {
    const v = reviewOf(i);
    const into = v?.verdict === "merge" ? findings[v.into] : undefined;
    if (!into || v.into === i || !stays(v.into)) return;
    into.evidence.facts = union(into.evidence.facts, f.evidence.facts);
    into.evidence.screenshots = union(into.evidence.screenshots, f.evidence.screenshots);
    into.steps = union(into.steps, f.steps).sort((a, b) => a - b);
    mergedAway.add(i);
    out.merged++;
  });
  findings.forEach((f, i) => {
    if (mergedAway.has(i)) return;
    const v = reviewOf(i);
    if (v?.verdict === "drop") {
      out.dropped.push({ finding: f, reason: String(v.reason ?? "") });
      return;
    }
    if (v?.verdict === "split" && Array.isArray(v.parts)) {
      const parts = v.parts.flatMap((part: any) => {
        const facts = (part?.evidence?.facts ?? []).filter((id: string) => context.factIds.has(id));
        const p = FindingSchema.safeParse({ ...f, ...part, severity: undefined, evidence: { ...f.evidence, facts: facts.length ? facts : f.evidence.facts } });
        return p.success && typeof part?.title === "string" ? [{ ...p.data, signature: String(part.signature ?? part.title) }] : [];
      });
      if (parts.length >= 2) {
        out.findings.push(...parts);
        out.split += parts.length - 1;
        return;
      }
    }
    const cause = (CAUSES as readonly string[]).includes(v?.cause) ? (v.cause as Finding["cause"]) : f.cause;
    if (cause !== f.cause) {
      f.cause_check = { result: "changed", from: f.cause, to: cause, reason: String(v.reason ?? "") };
      f.cause = cause;
      out.cause_changed++;
    } else f.cause_check = { result: "kept" };
    if (f.cause !== "work_process") delete f.work_process_kind;
    else if ((WORK_PROCESS_KINDS as readonly string[]).includes(v?.work_process_kind)) f.work_process_kind = v.work_process_kind;
    out.findings.push(f);
  });
  return out;
}

const VISUAL_CHECK_SYSTEM = `あなたは業務ソフトの画面を見直す評価者です。ある摩擦について、画面の写真（またはアクセシビリティの文字記録）を見て、
画面を目で見ている人でも同じことが起きるかを判定します。

前提:
- 記録を作った Actor は画面をアクセシビリティの文字で見ています。人に見える重なり・暗転・中央のダイアログが、文字記録では背景の部品と対等に並ぶことがあります。
- ブラウザーのドライバーは、ダイアログの後ろで inert な入力欄への fill に成功と返すことがあります。人ならその入力欄は使えません。
- オンボーディングや確認のモーダルが中央に出て背景が暗くなり、意味と進め方（「会話を始める」など）が分かる場合は、設計どおりの動きです。人にとって閉じ方や意味が分かりにくい場合だけ app_ux に残します。

- 写真には、その画面がどの操作で開いたかが写りません。写真ごとの文脈（直近の操作）で、その画面に来た経緯を確かめてから、画面の状態が操作の結果として自然かを判断します。

decision は次のどれか 1 つ:
- human_reproducible: 画面を見ている人でも、対象のソフトの作りが原因で同じ摩擦が起きる
- designed_behavior: 設計どおりのモーダル・確認画面で、人なら意味と進め方が分かる。app_ux にしない
- worldsim_artifact: 文字だけの見え方・ドライバーの挙動など、WorldSim の記録の仕組みの差から生じた。人には起きない
- uncertain: 画像・記録からは判断できない

答えは JSON だけ: {"decision":"human_reproducible|designed_behavior|worldsim_artifact|uncertain","reason":"短い理由","screen":"画面の名前","element":"関係する部品"}`;

const VISUAL_DECISIONS = new Set(["human_reproducible", "designed_behavior", "worldsim_artifact", "uncertain"]);

/** 並びから n 枚を等間隔に採る（n=1 は先頭、n>=2 は先頭と末尾を含む）。 */
function spreadPick<T>(list: T[], n: number): T[] {
  if (n <= 0) return [];
  if (list.length <= n) return list.slice();
  if (n === 1) return [list[0]];
  const picked = new Set<number>();
  for (let i = 0; i < n; i++) picked.add(Math.round((i * (list.length - 1)) / (n - 1)));
  return [...picked].sort((a, b) => a - b).map((i) => list[i]);
}

export function pickVisualScreenshots(f: Finding, steps: ActorStepRecord[], store: RecordStore, max = 3): string[] {
  const exists = (s?: string): s is string => !!s && store.readBytes(s) !== undefined;
  const stepOf = (s: string) => Number(/(\d+)[^/\\]*$/.exec(s)?.[1] ?? Number.MAX_SAFE_INTEGER);
  const byStep = (a: string, b: string) => stepOf(a) - stepOf(b);
  // 1) Judge が「摩擦の証拠」として挙げた写真を先に採る。手の全体（steps）の写真から採ると、
  //    摩擦が起きた画面を外して、前後の無関係な画面だけを見せることがある
  const evidence = [...new Set(f.evidence.screenshots.filter(exists))].sort(byStep);
  const chosen = spreadPick(evidence, max);
  // 2) 余った枠を、摩擦の手（steps）の写真で補う
  const rest: string[] = [];
  const add = (s?: string) => {
    if (exists(s) && !evidence.includes(s) && !rest.includes(s)) rest.push(s);
  };
  for (const n of f.steps) {
    const own = steps.find((s) => s.step === n);
    if (own?.screenshot) add(own.screenshot);
    else {
      // 失敗したクリックなど、その手に写真が無いときは、同じ人がその手の前に最後に見ていた画面を使う
      // （摩擦が起きた時点の画面。後の写真だけだと、ダイアログを閉じた後しか写らないことがある）
      const who = own?.actor ?? f.actor;
      const prev = steps.filter((s) => s.step < n && s.actor === who && s.screenshot).sort((a, b) => b.step - a.step)[0];
      add(prev?.screenshot);
    }
  }
  rest.sort(byStep);
  // 手の順に並べる（前後が両方入る）
  return [...chosen, ...spreadPick(rest, max - chosen.length)].sort(byStep);
}

function visualMediaType(file: string): LlmImage["mediaType"] | null {
  const ext = /\.[^./\\]+$/.exec(file)?.[0].toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return null;
}

function loadVisualImages(store: RecordStore, shots: string[], maxBytes = 4_000_000): { images: LlmImage[]; used: string[]; bytes: number } {
  const images: LlmImage[] = [];
  const used: string[] = [];
  let bytes = 0;
  for (const rel of shots) {
    const mediaType = visualMediaType(rel);
    const data = mediaType ? store.readBytes(rel) : undefined;
    if (!mediaType || !data || data.length > maxBytes) continue;
    images.push({ mediaType, data: Buffer.from(data).toString("base64") });
    used.push(rel);
    bytes += data.length;
  }
  return { images, used, bytes };
}

function visualSnapshotText(f: Finding, steps: ActorStepRecord[], store: RecordStore): string {
  const parts: string[] = [];
  for (const n of f.steps) {
    const s = steps.find((x) => x.step === n);
    if (!s?.snapshot) continue;
    const text = store.readText(s.snapshot);
    if (text === undefined) continue;
    parts.push(`### 手 #${n} の snapshot\n${text.slice(0, 2500)}`);
    if (parts.join("\n").length > 6000) break;
  }
  return parts.join("\n\n").slice(0, 6500);
}

/** 写真ごとに、その写真を撮った手と、同じ人の直前の操作を書く。写真だけだと、どの操作で開いた画面かが分からない。 */
export function describeVisualShots(used: string[], steps: ActorStepRecord[], fallbackActor?: string): string {
  const stepOf = (s: string) => Number(/(\d+)[^/\\]*$/.exec(s)?.[1] ?? NaN);
  const text = (s: ActorStepRecord) => String((s as any).result ?? "").replace(/\s+/g, " ").trim().slice(0, 80) || JSON.stringify(s.action ?? {}).slice(0, 80);
  return used
    .map((rel) => {
      const rec = steps.find((s) => s.screenshot === rel);
      const n = rec?.step ?? stepOf(rel);
      const who = rec?.actor ?? fallbackActor;
      if (!Number.isFinite(n) || !who) return `- ${rel}`;
      const recent = steps.filter((s) => s.actor === who && s.step <= n).sort((a, b) => a.step - b.step).slice(-3);
      return `- ${rel}: 手 #${n}（${who}）の後の画面。直近の操作: ${recent.map((s) => `#${s.step} ${text(s)}`).join(" → ")}`;
    })
    .join("\n");
}

type VisualDecision = NonNullable<Finding["visual_check"]>["result"];

function visualDecision(raw: any): VisualDecision {
  const d = String(raw?.decision ?? raw?.result ?? "");
  if (VISUAL_DECISIONS.has(d)) return d as VisualDecision;
  if (raw?.worldsim_artifact === true) return "worldsim_artifact";
  if (raw?.designed_behavior === true) return "designed_behavior";
  if (raw?.human_reproducible === true) return "human_reproducible";
  return "uncertain";
}

export async function checkAppUxVisually(
  f: Finding,
  store: RecordStore,
  steps: ActorStepRecord[],
  target: string,
  llm: LlmProvider,
  usage: TrialJudgement["llm"],
  maxShots = 3,
): Promise<{ changed: boolean; images: number; image_bytes: number; input: "image" | "snapshot" | "none"; called: boolean }> {
  const shots = pickVisualScreenshots(f, steps, store, maxShots);
  const loaded = loadVisualImages(store, shots);
  const snapshot = loaded.images.length ? "" : visualSnapshotText(f, steps, store);
  const input = loaded.images.length ? "image" : snapshot ? "snapshot" : "none";
  if (input === "none") {
    f.visual_check = { input, result: "unavailable", screenshots: [], reason: "画面の写真も snapshot も無い" };
    return { changed: false, images: 0, image_bytes: 0, input, called: false };
  }
  const prompt = `## 対象のソフトと道具
${target}

## 摩擦の判定（app_ux の候補）
title: ${f.title}
observed: ${f.observed}
actor_view: ${f.actor_view}
impact: ${f.impact}
steps: ${f.steps.join(", ")}

## 画面
${input === "image" ? `画像を ${loaded.images.length} 枚渡した（${loaded.used.join(", ")}）。画像に見える状態を、文字記録より優先して判断してください。
写真は、その手を終えた後の画面です。どの操作で開いた画面かは、次の文脈で確かめてください。
${describeVisualShots(loaded.used, steps, f.actor)}` : `画像は無い。次のアクセシビリティの文字記録だけで判断してください。これは人に見える画面そのものではありません。\n${snapshot}`}

画面を目で見ている人でも同じことが起きるか、きまりどおりの JSON で答えてください。`;
  const r = await llm.complete({ actorId: "judge-visual", system: VISUAL_CHECK_SYSTEM, prompt, images: loaded.images });
  addUsage(usage, r);
  let raw: any = null;
  try {
    raw = extractJson(r.text);
  } catch {
    raw = null;
  }
  const result = r.error ? "uncertain" : visualDecision(raw);
  const reason = String(raw?.reason ?? r.error ?? "画面確認の答えを読めなかった");
  f.visual_check = { input, result, screenshots: loaded.used, reason, screen: raw?.screen ? String(raw.screen) : undefined, element: raw?.element ? String(raw.element) : undefined };
  if ((result === "designed_behavior" || result === "worldsim_artifact") && f.cause === "app_ux") {
    f.cause = "simulation_artifact";
    const note = result === "designed_behavior" ? `画面確認: ${reason}。設計どおりの動きで、人には意味と進め方が分かる（WorldSim の見え方の差）` : `画面確認: ${reason}。人に見える画面では起きず、WorldSim の見え方の差`;
    if (!f.observed.includes("WorldSim の見え方の差")) f.observed = `${f.observed}${f.observed ? "\n" : ""}${note}`;
    return { changed: true, images: loaded.images.length, image_bytes: loaded.bytes, input, called: true };
  }
  return { changed: false, images: loaded.images.length, image_bytes: loaded.bytes, input, called: true };
}

function attachCauseKeys(t: TrialJudgement, facts: FactBase[], hints: CauseHints[]): void {
  for (const f of t.findings) {
    const ev = facts.filter((x) => f.evidence.facts.includes(x.id!));
    f.cause_key = extractCauseKey(f, ev, hints);
  }
}

function attachClusterKeys(trials: TrialJudgement[], clusters: Cluster[]): void {
  for (const c of clusters) {
    const members = c.members.map((m) => trials.find((t) => (t.trial ?? 0) === m.trial)?.findings[m.index]).filter((f): f is Finding => !!f);
    const keys = causeKeysOfFindings(members);
    c.cause_keys = keys;
    c.signatures = [...new Set(members.map((f) => f.signature).filter(Boolean))];
    const counts = new Map<string, number>();
    for (const f of members) if (f.cause_key) counts.set(f.cause_key.key, (counts.get(f.cause_key.key) ?? 0) + 1);
    const best = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
    c.cause_key = members.find((f) => f.cause_key?.key === best)?.cause_key ?? members.find((f) => f.cause_key)?.cause_key;
  }
}

export type JudgeMode = "full" | "window";
export interface JudgeOptions {
  /** 記録の渡し方。既定は window（環境変数 WORLDSIM_JUDGE_MODE で変えられる）。 */
  mode?: JudgeMode;
  window?: WindowSize;
  /** 世界の部品（対象のアプリの言い方と、原因の鍵の規則）。 */
  parts: WorldParts;
  /** 結果の出力先（既定は記録の置き場。指定すると、元の judge.json は触らない）。 */
  outStore?: RecordStore;
  /** 確かめる段（根拠と照らして落とす・まとめる・分ける。既定は行う）。 */
  verify?: boolean;
  visualCheck?: boolean;
  visualShots?: number;
}

const defaultMode = (): JudgeMode => (process.env.WORLDSIM_JUDGE_MODE === "full" ? "full" : "window");

const worldOf = (store: RecordStore): any => readJson(store, "resolved_world.json")?.world ?? null;
const lastSegment = (label: string) => label.split(/[\\/]/).filter(Boolean).pop() ?? label;

/** 1 試行を判定する。結果は置き場の judge.json（outStore を指定したら、その中の <試行の名前>/judge.json）に書く。 */
export async function judgeTrial(store: RecordStore, llm: LlmProvider, modelName: string, opts: JudgeOptions): Promise<TrialJudgement> {
  const facts = readJsonl<FactBase>(store, "facts.jsonl");
  const steps = readJsonl<ActorStepRecord>(store, "actors.jsonl");
  const meta: any = readJson(store, "run_meta.json") ?? {};
  if (meta.run_id !== undefined && meta.record_version !== RECORD_VERSION) throw new Error(`${store.label}: この記録は古い形（版 ${meta.record_version ?? 1}）で、この版の WorldSim（版 ${RECORD_VERSION}）では読めない。もう一度 Run してください`);
  const world = worldOf(store);
  const people = (world?.actors ?? []).map((a: any) => `- ${a.id}: ${a.name}（${a.role}）目的: ${a.goal}`).join("\n");
  const mode = opts.mode ?? defaultMode();
  const rows = buildRows(facts, steps);
  const fullText = rows.map((r) => r.text).join("\n");
  let timeline = fullText;
  const input: NonNullable<TrialJudgement["input"]> = { mode, rows_total: rows.length, rows_shown: rows.length, chars: fullText.length };
  if (mode === "window") {
    const plan = planWindows(rows, opts.window ?? DEFAULT_WINDOW);
    timeline = plan.text;
    input.rows_shown = plan.rows_shown + plan.rows_brief;
    input.candidates = plan.candidates;
    input.windows = plan.windows.length;
    input.chars = plan.text.length;
  }
  const target = describeTarget(world, opts.parts);
  const flow = workFlowOf(store, world, facts, steps);
  const ledger = flow ? renderWorkFlow(flow) : undefined;
  const header = `## 対象のソフトと道具
${target}

## 職場の人
${people}

${meta.date ? `## 世界の日付\n${formatLongDate(meta.date)}。記録の時刻は、この日の時刻です。\n\n` : ""}## 終わり方
${meta.stop_reason ?? "?"}（${(facts.find((f) => f.type === "run_finished") as any)?.tc ?? ""}）`;
  const appPrompt = `${header}

## 記録（時刻順）${mode === "window" ? `\n${WINDOW_NOTE}\n` : ""}
${timeline}
${flow ? `\n${APP_ONLY_NOTE}\n` : ""}
上の記録から摩擦を見つけて、きまりどおりの JSON で答えてください。`;
  const out: TrialJudgement = { trial: meta.trial ?? null, dir: store.label, model: modelName, findings: [], rejected: [], llm: { calls: 0, cost_usd: 0, input_tokens: 0, output_tokens: 0, wall_ms: 0 }, input };

  // ---- 拾う段 ----
  const ask = async (actorId: string, system: string, prompt: string): Promise<unknown[]> => {
    let broken = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await llm.complete({ actorId, system, prompt: attempt ? `${prompt}\n\n（前の答えは JSON として読めませんでした: ${broken}。文字列の中の引用は「」にして、JSON だけで答えてください）` : prompt });
      addUsage(out.llm, r);
      if (r.error) {
        out.llm.error = broken = r.error;
        continue;
      }
      try {
        return ((extractJson(r.text) as any)?.findings ?? []) as unknown[];
      } catch (e) {
        out.llm.error = broken = (e as Error).message;
      }
    }
    return [];
  };
  // 対象のソフトが世界に無ければ、ソフトを見る目は使わない（仕事の流れだけを見る）
  const hasTarget = !flow || Object.keys(world?.infrastructure?.services ?? {}).length > 0;
  const [fromApp, fromWork] = await Promise.all([
    hasTarget ? ask("judge", JUDGE_SYSTEM, appPrompt) : [],
    flow
      ? ask(
          "judge-work",
          WORK_SYSTEM,
          `${header}

${ledger}

## 時系列
${buildWorkTimeline(rows, steps)}

上の記録から人と仕事の流れの課題を挙げて、きまりどおりの JSON で答えてください。`,
        )
      : [],
  ]);
  const factIds = new Set(facts.map((f) => f.id));
  const stepNos = new Set(steps.map((s) => s.step));
  const stepTime = new Map(steps.map((s) => [s.step, (s as any).tc as string]));
  const candidates: Finding[] = [];
  const judgedSeverity = new Map<Finding, Finding["severity"]>();
  const items = [...fromApp.map((item) => ({ item, work: false })), ...fromWork.map((item) => ({ item, work: true }))];
  for (const { item, work } of items) {
    // 古い形（severity を Judge が書く）で来たものは、Judge の重さとして残す
    const judged = item && typeof item === "object" && (SEVERITIES as readonly string[]).includes((item as any).severity) ? ((item as any).severity as Finding["severity"]) : undefined;
    const p = FindingSchema.safeParse(item && typeof item === "object" ? { ...(work ? { cause: "work_process" } : {}), ...(item as object), severity: undefined } : item);
    if (!p.success) {
      out.rejected.push({ finding: item, reason: `形が違う: ${p.error.issues.map((i) => i.path.join(".")).join(", ")}` });
      continue;
    }
    const f = p.data;
    const good = f.evidence.facts.filter((id) => factIds.has(id));
    if (!good.length) {
      out.rejected.push({ finding: f, reason: `根拠の事実の id が記録に無い（${f.evidence.facts.join(", ") || "なし"}）` });
      continue;
    }
    f.evidence.facts = good;
    f.steps = f.steps.filter((n) => stepNos.has(n));
    if (judged) judgedSeverity.set(f, judged);
    candidates.push(f);
  }

  // ---- 確かめる段 ----
  // 画面の写真での確認より先に行う。逆の順だと、画面確認が書き足した「WorldSim の見え方の差」の注記を読んで cause を戻すことがある（Phase 3c の陽性対照 2 回目）
  let causeChanged = 0;
  let checked = candidates;
  let regrouped: { merged?: number; split?: number } = {};
  if (opts.verify !== false && candidates.length) {
    const v = await verifyFindings(candidates, { target, rows, ledger, factIds }, llm, out.llm);
    checked = v.findings;
    causeChanged = v.cause_changed;
    if (v.dropped.length) out.dropped = v.dropped;
    regrouped = { ...(v.merged ? { merged: v.merged } : {}), ...(v.split ? { split: v.split } : {}) };
  }

  let severityChanged = 0;
  for (const f of checked) {
    f.evidence.screenshots = f.evidence.screenshots.filter((s) => store.readBytes(s) !== undefined);
    f.steps = f.steps.filter((n) => stepNos.has(n));
    // 画面の写真が無ければ、挙げた手の写真を足す
    if (!f.evidence.screenshots.length) {
      for (const n of f.steps) {
        const s = steps.find((x) => x.step === n && x.screenshot);
        if (s?.screenshot) {
          f.evidence.screenshots.push(s.screenshot);
          break;
        }
      }
    }
    if (!f.evidence.time) f.evidence.time = f.steps.length ? stepTime.get(f.steps[0]) : (facts.find((x) => x.id === f.evidence.facts[0]) as any)?.tc;
    // 重さは、effect と記録から数えた手数・時間で決める
    const sev = decideSeverity(f, steps);
    f.severity = sev.severity;
    f.detour = sev.detour;
    f.severity_basis = sev.basis;
    const judged = judgedSeverity.get(f);
    if (judged && judged !== sev.severity) {
      f.severity_by_judge = judged;
      severityChanged++;
    }
    out.findings.push(f);
  }
  const visual = { candidates: 0, checked: 0, changed: 0, images: 0, image_bytes: 0, snapshot_fallback: 0, llm_calls: 0, cost_usd: 0, wall_ms: 0 };
  if (opts.visualCheck !== false) {
    for (const f of out.findings) {
      if (f.cause !== "app_ux") continue;
      visual.candidates++;
      const before = { calls: out.llm.calls, cost: out.llm.cost_usd, wall: out.llm.wall_ms };
      const v = await checkAppUxVisually(f, store, steps, target, llm, out.llm, opts.visualShots ?? 3);
      visual.llm_calls += out.llm.calls - before.calls;
      visual.cost_usd += out.llm.cost_usd - before.cost;
      visual.wall_ms += out.llm.wall_ms - before.wall;
      visual.images += v.images;
      visual.image_bytes += v.image_bytes;
      if (v.input === "snapshot") visual.snapshot_fallback++;
      if (v.called) visual.checked++;
      if (v.changed) visual.changed++;
    }
    visual.cost_usd = Math.round(visual.cost_usd * 1e5) / 1e5;
    out.visual = visual;
  }
  attachCauseKeys(out, facts, opts.parts.causeHints(world));
  out.fixes = { severity_changed: severityChanged, cause_changed: visual.changed + causeChanged, ...(visual.changed ? { visual_changed: visual.changed } : {}), ...regrouped };
  out.llm.cost_usd = Math.round(out.llm.cost_usd * 1e5) / 1e5;
  writeTrialJudgement(out, store, opts.outStore);
  return out;
}

/** 人をまたいだ用件の流れ。人が 1 人だけ・やり取りが無いときは undefined（仕事の流れを別に見ない）。 */
function workFlowOf(store: RecordStore, world: any, facts: FactBase[], steps: ActorStepRecord[]): WorkFlow | undefined {
  const actors: any[] = world?.actors ?? [];
  if (actors.length < 2) return undefined;
  const people = actors.map((a) => ({ id: String(a.id), name: String(a.name), mail: world?.infrastructure?.workstations?.[a.workstation]?.mail as string | undefined }));
  const scenario: any = readJson(store, "scenario.json");
  const flow = buildWorkFlow({ people, facts, steps, events: scenario?.events });
  return hasExchange(flow) ? flow : undefined;
}

export function writeTrialJudgement(out: TrialJudgement, store: RecordStore, outStore?: RecordStore): void {
  writeJson(outStore ? subStore(outStore, lastSegment(store.label)) : store, "judge.json", out);
}

const CLUSTER_SYSTEM = `あなたは業務ソフトの使いやすさを調べる評価者です。同じ条件で何回か繰り返した記録から、それぞれ見つかった摩擦の一覧を受け取ります。
別々の回で見つかった「同じ摩擦」（原因が同じで、1 つの直しで両方が消えるもの）を 1 つのまとまりにしてください。
- 1 つの摩擦は、ちょうど 1 つのまとまりに入れる。似ているだけで原因が違うもの（直し方が違うもの）は、同じ画面・同じ時間でも分ける。起き方が違っても、原因と直しが同じならまとめる。
- 同じ回の中の 2 件は、別の摩擦として確かめてあるので、同じまとまりに入れない。
答えは JSON だけ: {"clusters":[{"title":"まとまりの短い名前","members":["t1-0","t2-3"]}]}`;

/** 試行をまたいで同じ摩擦をまとめる。LLM が使えないとき・答えが壊れているときは signature の一致でまとめる。 */
export async function clusterFindings(trials: TrialJudgement[], n: number, llm: LlmProvider | null, usage?: RunJudgement["llm"]): Promise<Cluster[]> {
  const items: { key: string; trial: number; index: number; f: Finding }[] = [];
  trials.forEach((t, ti) => t.findings.forEach((f, i) => items.push({ key: `t${t.trial ?? ti + 1}-${i}`, trial: t.trial ?? ti + 1, index: i, f })));
  if (!items.length) return [];
  let groups: { title: string; members: string[] }[] | null = null;
  // 1 回分しか無ければ、まとめる相手が無い（同じ回の中は、確かめる段でまとめてある）
  if (llm && new Set(items.map((x) => x.trial)).size < 2) groups = items.map((x) => ({ title: x.f.title, members: [x.key] }));
  else if (llm) {
    const list = items.map((x) => `- ${x.key} [${x.f.cause}/${x.f.severity}] ${x.f.signature} — ${short(x.f.observed, 200)}${x.f.root_cause ? `\n  原因: ${short(x.f.root_cause, 200)}／直し: ${short(x.f.fix, 150)}` : ""}`).join("\n");
    const r = await llm.complete({ actorId: "judge-cluster", system: CLUSTER_SYSTEM, prompt: `摩擦の一覧（id は t<回>-<番号>）:\n${list}` });
    if (usage) {
      usage.calls++;
      usage.cost_usd += r.costUsd;
      usage.wall_ms += r.wallMs;
    }
    try {
      const raw = extractJson(r.text) as { clusters?: { title?: string; members?: string[] }[] };
      const seen = new Set<string>();
      const ok = (raw.clusters ?? [])
        .map((c) => {
          const trialsInside = new Set<number>();
          const members = (c.members ?? []).filter((m) => {
            const item = items.find((x) => x.key === m);
            if (!item || seen.has(m) || trialsInside.has(item.trial)) return false;
            seen.add(m);
            trialsInside.add(item.trial);
            return true;
          });
          return { title: String(c.title ?? ""), members };
        })
        .filter((c) => c.members.length);
      // 漏れた摩擦は 1 件ずつのまとまりにする
      for (const x of items) if (!seen.has(x.key)) ok.push({ title: x.f.title, members: [x.key] });
      groups = ok;
    } catch {
      groups = null;
    }
  }
  if (!groups) {
    const by = new Map<string, string[]>();
    for (const x of items) by.set(x.f.signature, [...(by.get(x.f.signature) ?? []), x.key]);
    groups = [...by].map(([sig, members]) => ({ title: sig, members }));
  }
  const sevRank = { high: 3, medium: 2, low: 1 } as const;
  const clusters = groups.map((g, gi) => {
    const mem = g.members.map((k) => items.find((x) => x.key === k)!);
    const causeCount = new Map<string, number>();
    for (const m of mem) causeCount.set(m.f.cause, (causeCount.get(m.f.cause) ?? 0) + 1);
    const cause = [...causeCount].sort((a, b) => b[1] - a[1])[0][0] as Cluster["cause"];
    const severity = mem.map((m) => m.f.severity).sort((a, b) => sevRank[b] - sevRank[a])[0];
    const trialsHit = [...new Set(mem.map((m) => m.trial))].sort((a, b) => a - b);
    const keys = causeKeysOfFindings(mem.map((m) => m.f));
    const keyCounts = new Map<string, number>();
    for (const m of mem) if (m.f.cause_key) keyCounts.set(m.f.cause_key.key, (keyCounts.get(m.f.cause_key.key) ?? 0) + 1);
    const bestKey = [...keyCounts].sort((a, b) => b[1] - a[1])[0]?.[0];
    return {
      id: `c${gi + 1}`,
      title: g.title || mem[0].f.title,
      cause,
      severity,
      members: mem.map((m) => ({ trial: m.trial, index: m.index })),
      trials: trialsHit,
      k: trialsHit.length,
      n,
      rate: Math.round((trialsHit.length / n) * 1000) / 1000,
      cause_key: mem.find((m) => m.f.cause_key?.key === bestKey)?.f.cause_key ?? mem.find((m) => m.f.cause_key)?.f.cause_key,
      cause_keys: keys.length ? keys : undefined,
      signatures: [...new Set(mem.map((m) => m.f.signature).filter(Boolean))],
    };
  });
  clusters.sort((a, b) => b.rate - a.rate || sevRank[b.severity] - sevRank[a.severity]);
  clusters.forEach((c, i) => (c.id = `c${i + 1}`));
  return clusters;
}

/** Run（または 1 試行）の置き場を判定して judge.json を書く。llm は使い終わったら閉じる。 */
export async function judgeRun(store: RecordStore, opts: JudgeOptions & { llm: LlmProvider; model: string; concurrency?: number; log?: (m: string) => void }): Promise<RunJudgement> {
  const say = opts.log ?? ((m: string) => console.error(m));
  const { model, llm } = opts;
  const trials = trialStores(store);
  const results: TrialJudgement[] = new Array(trials.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= trials.length) return;
      say(`[judge] ${lastSegment(trials[i].label)} を判定中`);
      results[i] = await judgeTrial(trials[i], llm, model, opts);
      if (results[i].trial === null) results[i].trial = i + 1;
      say(`[judge] ${lastSegment(trials[i].label)}: 摩擦 ${results[i].findings.length} 件（採らなかった ${results[i].rejected.length}、確かめて落とした ${results[i].dropped?.length ?? 0}、cause を直した ${results[i].fixes?.cause_changed ?? 0}）$${results[i].llm.cost_usd}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.concurrency ?? 3, trials.length) }, worker));
  const usage = { calls: 0, cost_usd: 0, wall_ms: 0 };
  for (const t of results) {
    usage.calls += t.llm.calls;
    usage.cost_usd += t.llm.cost_usd;
    usage.wall_ms += t.llm.wall_ms;
  }
  const clusters = await clusterFindings(results, trials.length, llm, usage);
  // 同じまとまりの中で cause が割れていたら、多数の cause にそろえる（試行ごとの judge.json にも反映する）
  const aligned = alignClusterCauses(results, clusters);
  if (aligned) {
    for (const t of results) {
      const own = trials[results.indexOf(t)];
      attachCauseKeys(t, readJsonl<FactBase>(own, "facts.jsonl"), opts.parts.causeHints(worldOf(own)));
      writeTrialJudgement(t, own, opts.outStore);
    }
    attachClusterKeys(results, clusters);
  }
  usage.cost_usd = Math.round(usage.cost_usd * 1e5) / 1e5;
  llm.dispose?.();
  const out: RunJudgement = { run_dir: store.label, model, provider: llm.name, n: trials.length, trials: results, clusters, llm: usage };
  writeJson(opts.outStore ?? store, "judge.json", out);
  return out;
}

/** 書いてある判定の原因の鍵を、今の規則で付け直す（LLM は使わない。cause・題名は変えない）。 */
export function refreshCauseKeys(j: RunJudgement, storeOf: (dir: string) => RecordStore, parts: WorldParts): void {
  for (const t of j.trials) {
    const store = storeOf(t.dir);
    attachCauseKeys(t, readJsonl<FactBase>(store, "facts.jsonl"), parts.causeHints(worldOf(store)));
  }
  attachClusterKeys(j.trials, j.clusters);
}

/**
 * 書いてある判定の app_ux にだけ、画面確認をかける（摩擦の集合・題名・まとまりは変えない）。
 * Phase 3b で、元の判定と「画面確認を足した判定」を同じ摩擦の上で比べるのに使う。
 */
export async function recheckRunVisually(j: RunJudgement, llm: LlmProvider, opts: { storeOf: (dir: string) => RecordStore; parts: WorldParts; visualShots?: number; outStore?: RecordStore }): Promise<NonNullable<TrialJudgement["visual"]>> {
  const total = { candidates: 0, checked: 0, changed: 0, images: 0, image_bytes: 0, snapshot_fallback: 0, llm_calls: 0, cost_usd: 0, wall_ms: 0 };
  for (const t of j.trials) {
    const store = opts.storeOf(t.dir);
    const steps = readJsonl<ActorStepRecord>(store, "actors.jsonl");
    const target = describeTarget(worldOf(store), opts.parts);
    const usage = { calls: 0, cost_usd: 0, input_tokens: 0, output_tokens: 0, wall_ms: 0 };
    const v = { candidates: 0, checked: 0, changed: 0, images: 0, image_bytes: 0, snapshot_fallback: 0, llm_calls: 0, cost_usd: 0, wall_ms: 0 };
    for (const f of t.findings) {
      if (f.cause !== "app_ux") continue;
      v.candidates++;
      const r = await checkAppUxVisually(f, store, steps, target, llm, usage, opts.visualShots ?? 3);
      v.images += r.images;
      v.image_bytes += r.image_bytes;
      if (r.input === "snapshot") v.snapshot_fallback++;
      if (r.called) v.checked++;
      if (r.changed) v.changed++;
    }
    v.llm_calls = usage.calls;
    v.cost_usd = Math.round(usage.cost_usd * 1e5) / 1e5;
    v.wall_ms = usage.wall_ms;
    t.visual = v;
    t.fixes = { severity_changed: t.fixes?.severity_changed ?? 0, cause_changed: (t.fixes?.cause_changed ?? 0) + v.changed, ...(v.changed ? { visual_changed: v.changed } : {}) };
    for (const k of Object.keys(total) as (keyof typeof total)[]) total[k] += v[k];
  }
  total.cost_usd = Math.round(total.cost_usd * 1e5) / 1e5;
  // まとまりの cause を、変えた後の多数にそろえ直す（全員が変わったら、まとまりの cause も変わる）
  for (const c of j.clusters) {
    const members = c.members.map((m) => j.trials.find((t) => (t.trial ?? 0) === m.trial)?.findings[m.index]).filter((f): f is Finding => !!f);
    const count = new Map<string, number>();
    for (const f of members) count.set(f.cause, (count.get(f.cause) ?? 0) + 1);
    const top = [...count].sort((a, b) => b[1] - a[1])[0];
    if (top) c.cause = top[0] as Cluster["cause"];
  }
  refreshCauseKeys(j, opts.storeOf, opts.parts);
  j.llm = { calls: j.llm.calls + total.llm_calls, cost_usd: Math.round((j.llm.cost_usd + total.cost_usd) * 1e5) / 1e5, wall_ms: j.llm.wall_ms + total.wall_ms };
  if (opts.outStore) for (const t of j.trials) writeTrialJudgement(t, opts.storeOf(t.dir), opts.outStore);
  return total;
}

/**
 * 同じ摩擦のまとまりの中で、回ごとに cause が違うとき、多数の cause にそろえる（同数なら変えない）。
 * 1 回ごとの確かめる段では拾えない、「同じ内容の別の回は simulation_artifact なのにこの回だけ app_ux」を直す。
 * 直した件数を返す。
 */
export function alignClusterCauses(trials: TrialJudgement[], clusters: Cluster[]): number {
  let changed = 0;
  for (const c of clusters) {
    const members = c.members.map((m) => trials.find((t) => (t.trial ?? 0) === m.trial)?.findings[m.index]).filter((f): f is Finding => !!f);
    const count = new Map<string, number>();
    for (const f of members) count.set(f.cause, (count.get(f.cause) ?? 0) + 1);
    if (count.size < 2) continue;
    const ranked = [...count].sort((a, b) => b[1] - a[1]);
    if (ranked[0][1] === ranked[1][1]) continue;
    const to = ranked[0][0] as Finding["cause"];
    for (const f of members) {
      if (f.cause === to) continue;
      f.cause_check = { result: "changed", from: f.cause, to, reason: `同じまとまり（${c.title}）の ${ranked[0][1]}/${members.length} 件は ${to}。多数にそろえた` };
      f.cause = to;
      changed++;
    }
    c.cause = to;
  }
  return changed;
}

/** Run の置き場の中の試行の置き場（trial-01..）。試行の置き場そのものなら、それ 1 つ。 */
export function trialStores(store: RecordStore): RecordStore[] {
  if (store.readText("facts.jsonl") !== undefined) return [store];
  return store
    .list("")
    .filter((d) => /^trial-\d+$/.test(d))
    .sort()
    .map((d) => subStore(store, d))
    .filter((s) => s.readText("facts.jsonl") !== undefined);
}
