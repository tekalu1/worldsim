// 課題 1 つを、直す側（開発する AI・人）に渡す包みにする。記録された事実と、AI の評価役の読み取り（推測を含む）を分けて持つ。
// メールの本文・受信箱の中身・人物の考えは入れない。出力の全部にトークンの伏せをかける。
// ディスクの読み書きと、打つコマンドの組み立ては呼ぶ側（src/handoff.ts）が持つ。
import { describeAction } from "./actor.ts";
import type { Action } from "./actions.ts";
import type { Cluster, Finding, RunJudgement } from "./judge.ts";
import { maskSecrets, type ActorStepRecord, type FactBase } from "./records.ts";
import type { Scenario, World } from "./schema.ts";

export const HANDOFF_VERSION = 1;

/** 課題の 1 試行分の記録（呼ぶ側が読む）。 */
export interface HandoffTrial {
  trial: number;
  /** run フォルダーから見た、この試行のフォルダー（1 試行だけの run は ""）。 */
  dir: string;
  world: World;
  scenario: Scenario;
  facts: FactBase[];
  steps: ActorStepRecord[];
  goals: { name: string; reached: boolean }[];
  completed: boolean | null;
}

export interface HandoffTest {
  /** 包みのフォルダーから見たテストのファイル。 */
  file: string;
  /** 流し方（アプリのリポジトリで打つ形）。 */
  run: string;
  app: string;
  expected: string[];
  setup: string[];
}

export interface HandoffCommand {
  label: string;
  command: string;
}

export interface HandoffInput {
  runId: string;
  judgement: RunJudgement;
  cluster: Cluster;
  trials: HandoffTrial[];
  /** 流したアプリの版（サービスの id と、版の指し方）。 */
  apps: { id: string; version: string }[];
  test: HandoffTest | null;
  /** テストが無いときの理由。 */
  noTest?: string;
  /** 確かめ直しのコマンド（次に打つもの）。 */
  commands: HandoffCommand[];
}

export interface Handoff {
  version: typeof HANDOFF_VERSION;
  id: string;
  title: string;
  /** app = アプリの直し。work = 人と仕事の流れ（決まり・手順書・役割の見直しで直すこともある）。 */
  kind: "app" | "work";
  category: string;
  severity: string;
  run: { id: string; world: string; scenario: string; trials: number; apps: { id: string; version: string }[] };
  frequency: { not_reached?: number; unknown?: number; rechecks?: Cluster["rechecks"]; k: number; n: number; trials: number[] };
  /** 誰のどの仕事が止まったか。 */
  blocked: { trial: number; actor: string; name: string; role: string; goals: { name: string; reached: boolean }[]; completed: boolean | null; effect: string; detour?: { steps: number; minutes: number } }[];
  /** 記録された事実。 */
  records: {
    /** 代表の試行で、この人がそこまでにした手順。 */
    steps: { trial: number; step: number; time: string; actor: string; action: string; result?: string }[];
    facts: { trial: number; id: string; time: string; type: string; summary: string }[];
    screenshots: { trial: number; source: string; file: string }[];
    /** 人どうしのやり取り（件名と一言の冒頭だけ。メールの本文は入れない）。人と仕事の流れの課題で使う。 */
    exchanges: { trial: number; time: string; from: string; to: string; what: string }[];
  };
  /** AI の評価役の読み取り（推測を含む）。 */
  readings: { simulation?: Finding["simulation"]; trial: number; observed: string; actor_view: string; impact: string; root_cause?: string; suggested_fix?: string; cause: string; work_process_kind?: string; visual_check?: { result: string; reason?: string; element?: string } }[];
  expected: { text: string; from: "test" | "scenario" | "title" }[];
  done_when: { test: HandoffTest | null; recheck: string };
  unknowns: string[];
  next: HandoffCommand[];
}

const clip = (s: unknown, n: number) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
};
const timeOf = (x: unknown) => String((x as { tc?: string }).tc ?? "");

/** 事実 1 行を、項目を選んで短くする。知らない種類は種類の名前だけ（中身を写さない）。step はその事実を起こした手。 */
export function factSummary(f: FactBase, step?: ActorStepRecord): string {
  const s = (k: string, n = 160) => clip(f[k], n);
  switch (f.type) {
    case "action_result": {
      if (f.kind === "note") return `${f.actor ?? ""} が自分用のメモを書いた`;
      const line = step ? stepLine(step, 0) : null;
      const what = line ? `${line.action}${line.result ? ` → ${line.result}` : ""}` : `${s("kind", 20)} ${s("action", 40)}`;
      return `${f.actor ?? ""} ${what}${f.ok ? "" : `（失敗 ${s("error")}）`}`;
    }
    case "js_dialog": return `画面の確認の窓（${s("kind", 20)}）「${s("text", 200)}」`;
    case "request_failed":
    case "nav_failed": return `通信の失敗 ${s("method", 10)} ${s("url")} ${s("error")}`;
    case "http_error": return `HTTP の失敗 ${s("status", 10)} ${s("method", 10)} ${s("url")}`;
    case "js_console_error":
    case "js_page_error": return `画面の中のプログラムの誤り: ${s("text", 200) || s("error", 200) || s("message", 200)}`;
    case "mail_sent": return `メールを送った ${clip(f.from, 60)} → ${clip([f.to].flat().join(", "), 80)} 件名「${s("subject", 80)}」`;
    case "mail_received": return `${f.actor ?? ""} にメールが届いた（差出人 ${clip(f.from, 60)}、件名「${s("subject", 80)}」）`;
    case "say": return `${f.actor ?? ""} が声をかけた「${s("text", 100)}」`;
    case "screenshot": return `${f.actor ?? ""} の画面の写真 ${s("path", 80)}`;
    case "same_screen_dwell": return `${f.actor ?? ""} が同じ画面に ${s("count", 6)} 手とどまった ${s("url", 100)}`;
    case "repeated_action": return `${f.actor ?? ""} が同じ操作を ${s("count", 6)} 回した: ${s("action", 100)}`;
    case "no_visible_change": return `${f.actor ?? ""} の操作の後、画面が変わらなかった`;
    case "screen_changed_while_waiting": return `${f.actor ?? ""} が待っている間に画面が変わった`;
    case "busy_wait": return `${s("service", 40)} の裏の処理を待った`;
    case "busy_wait_limit": return `${s("service", 40)} の裏の処理が、待つ上限の ${s("timeout", 6)} 秒で終わらなかった（アプリのせいとは限らない）`;
    case "file_created":
    case "file_modified": return `ファイル${f.type === "file_created" ? "ができた" : "が変わった"} ${s("path", 120)}`;
    case "goal_reached": return `目標に達した「${s("name", 80) || s("goal", 80)}」`;
    case "event_fired": return `出来事が起きた ${s("event_id", 60)}`;
    case "agent_blocked":
    case "actor_blocked": return `${f.actor ?? ""} の操作が模擬の道具の側で通らなかった（${s("reason", 40)}。アプリのせいではない）`;
    case "actor_gave_up": return `${f.actor ?? ""} が仕事をあきらめた`;
    case "actor_finished": return `${f.actor ?? ""} が仕事を終えた`;
    case "run_finished": return `世界の時計が止まった（${s("reason", 40)}）`;
    default: return f.type;
  }
}

/** 手 1 つを 1 行に。メール・受信箱の結果（本文が入る）は写さない。 */
function stepLine(s: ActorStepRecord, trial: number): Handoff["records"]["steps"][number] | null {
  const a = s.action as Action | null;
  if (!a || typeof a !== "object" || a.type === "note" || s.blocked) return null;
  const action = a.type === "fill" ? `入力 「${clip(a.text, 60)}」` : a.type === "select" ? `選択 「${clip([a.option].flat().join("」「"), 60)}」` : ["click", "press", "look"].includes(a.type) ? a.type : clip(describeAction(a), 160);
  const showResult = ["goto", "click", "fill", "select", "press", "pick_files", "cancel_pick", "gui_click", "gui_type", "gui_save"].includes(a.type);
  return { trial, step: s.step, time: timeOf(s), actor: s.actor, action, ...(showResult ? { result: clip(s.result, 160) } : {}) };
}

/** 続けて欄に入力した手は 1 行にまとめる（手の番号と時刻は最初のもの）。 */
function mergeFills(lines: Handoff["records"]["steps"]): Handoff["records"]["steps"] {
  const out: Handoff["records"]["steps"] = [];
  const field = (l: Handoff["records"]["steps"][number]) => {
    const name = /^「(.+?)」の(?:欄|一覧)/.exec(l.result ?? "")?.[1];
    const value = /^(?:入力|選択) (「.*」)$/.exec(l.action)?.[1];
    return name && value ? `${name}${value}` : null;
  };
  let open: Handoff["records"]["steps"][number] | null = null;
  for (const l of lines) {
    const x = field(l);
    if (x && open && open.actor === l.actor) open.action += `、${x}`;
    else if (x) {
      open = { trial: l.trial, step: l.step, time: l.time, actor: l.actor, action: `欄に入力: ${x}` };
      out.push(open);
    } else {
      open = null;
      out.push(l);
    }
  }
  return out;
}

function findingOf(j: RunJudgement, m: { trial: number; index: number }): Finding | undefined {
  return j.trials.find((t) => t.trial === m.trial)?.findings[m.index];
}

export function buildHandoff(input: HandoffInput): Handoff {
  const { cluster: c, judgement: j, trials } = input;
  const kind = c.cause === "work_process" ? "work" : "app";
  const members = c.members.flatMap((m) => {
    const f = findingOf(j, m);
    const t = trials.find((x) => x.trial === m.trial);
    return f && t ? [{ f, t }] : [];
  });
  // 代表 = テストを作れた課題と同じく、画面だけを見た確かめが「人でも起きる」になった試行を先にする
  const rep = members.find((m) => m.f.visual_check?.result === "human_reproducible") ?? members[0];

  const blocked: Handoff["blocked"] = [];
  const readings: Handoff["readings"] = [];
  const facts: Handoff["records"]["facts"] = [];
  const screenshots: Handoff["records"]["screenshots"] = [];
  const exchanges: Handoff["records"]["exchanges"] = [];
  for (const { f, t } of members) {
    const actor = t.world.actors.find((a) => a.id === f.actor);
    if (!blocked.some((b) => b.trial === t.trial && b.actor === f.actor)) {
      blocked.push({ trial: t.trial, actor: f.actor, name: actor?.name ?? f.actor, role: actor?.role ?? "", goals: t.goals, completed: t.completed, effect: f.impact || f.effect, ...(f.detour ? { detour: f.detour } : {}) });
    }
    readings.push({
      trial: t.trial,
      observed: f.observed,
      actor_view: f.actor_view,
      impact: f.impact,
      simulation: f.simulation,
      ...(f.root_cause ? { root_cause: f.root_cause } : {}),
      ...(f.fix ? { suggested_fix: f.fix } : {}),
      cause: f.cause,
      ...(f.work_process_kind ? { work_process_kind: f.work_process_kind } : {}),
      ...(f.visual_check ? { visual_check: { result: f.visual_check.result, reason: f.visual_check.reason, element: f.visual_check.element } } : {}),
    });
    for (const id of f.evidence.facts) {
      const x = t.facts.find((y) => y.id === id);
      if (x && !facts.some((y) => y.trial === t.trial && y.id === id)) facts.push({ trial: t.trial, id, time: timeOf(x), type: x.type, summary: factSummary(x, t.steps.find((y) => y.step === x.step && y.actor === x.actor)) });
    }
    for (const s of f.evidence.screenshots) {
      const file = `screenshots/t${t.trial}-${s.split("/").pop()}`;
      if (!screenshots.some((x) => x.file === file)) screenshots.push({ trial: t.trial, source: s, file });
    }
    if (kind === "work") {
      const until = Math.max(0, ...t.steps.filter((s) => f.steps.includes(s.step)).map((s) => s.t));
      for (const x of t.facts) {
        if (x.t > (until || Infinity)) continue;
        if (x.type === "mail_sent") exchanges.push({ trial: t.trial, time: timeOf(x), from: String(x.from ?? x.actor ?? ""), to: [x.to].flat().join(", "), what: `メール 件名「${clip(x.subject, 80)}」` });
        if (x.type === "say") exchanges.push({ trial: t.trial, time: timeOf(x), from: String(x.actor ?? ""), to: String(x.to ?? "（全員）"), what: `声「${clip(x.text, 80)}」` });
      }
    }
  }

  let steps: Handoff["records"]["steps"] = [];
  if (rep) {
    const last = rep.f.steps.length ? Math.max(...rep.f.steps) : Infinity;
    steps = mergeFills(
      rep.t.steps.filter((s) => (!rep.f.actor || s.actor === rep.f.actor || rep.f.steps.includes(s.step)) && s.step <= last).flatMap((s) => stepLine(s, rep.t.trial) ?? []),
    );
  }

  const goals = [...new Set((rep?.t.scenario.goals ?? []).map((g) => g.name))];
  const expected: Handoff["expected"] = input.test?.expected.length
    ? input.test.expected.map((text) => ({ text, from: "test" as const }))
    : [
        { text: `「${c.title}」が起きない`, from: "title" as const },
        ...(goals.length ? [{ text: `仕事の目標に達する: ${goals.join("、")}`, from: "scenario" as const }] : []),
      ];

  const unknowns: string[] = [];
  if (c.k < c.n) unknowns.push(`${c.n} 回中 ${c.n - c.k} 回では起きていない。起きる条件は分かっていない`);
  if (c.n < 5) unknowns.push(`試行が ${c.n} 回と少ないので、起きる割合は大まかな目安`);
  if (!input.test) unknowns.push(`自動テストは無い${input.noTest ? `（${input.noTest}）` : ""}`);
  else unknowns.push("自動テストは、直す前の版で失敗することだけを確かめた。直した版で通るかは、確かめ直すまで分からない");
  if (members.some((m) => m.f.cause === "app_ux") && !members.some((m) => m.f.visual_check?.result === "human_reproducible"))
    unknowns.push("画面だけを見た確かめで「人でも起きる」と確かめられていない（模擬の道具の見え方が原因のこともある）");
  unknowns.push("使っている人は AI。人が同じように困るかは確かめていない");
  unknowns.push("評価役の読み取りと、つまずきの分類は AI の推測を含む");

  const world = rep?.t.world.name ?? "";
  const scenario = rep?.t.scenario.name ?? "";
  const h: Handoff = {
    version: HANDOFF_VERSION,
    id: c.id,
    title: c.title,
    kind,
    category: c.cause,
    severity: c.severity,
    run: { id: input.runId, world, scenario, trials: j.n, apps: input.apps },
    frequency: { not_reached: c.not_reached, unknown: c.unknown, rechecks: c.rechecks, k: c.k, n: c.n, trials: c.trials },
    blocked,
    records: { steps, facts, screenshots, exchanges },
    readings,
    expected,
    done_when: {
      test: input.test,
      recheck: "同じ世界・同じシナリオを直した版で流し直し、比較でこのつまずきが「直った」になる",
    },
    unknowns,
    next: input.commands,
  };
  return JSON.parse(maskSecrets(JSON.stringify(h))) as Handoff;
}

const ws = (s: string) => s.replace(/\s+/g, " ").trim();

export function renderHandoff(h: Handoff): string {
  const L: string[] = [];
  L.push(`# つまずき ${h.id}: ${ws(h.title)}`);
  L.push("");
  L.push(h.kind === "app" ? "- 直す対象: アプリ" : "- 直す対象: 人と仕事の流れ。アプリの直しとは限らない（決まり・手順書・役割の見直しで直すこともある）");
  L.push(`- 分類: ${h.category}（重さ ${h.severity}）`);
  L.push(`- 起きた回数: ${h.frequency.n} 回中 ${h.frequency.k} 回（試行 ${h.frequency.trials.join(", ")}、場面未到達 ${h.frequency.not_reached ?? 0}、不明 ${h.frequency.unknown ?? 0}）`);
  L.push(`- 世界とシナリオ: ${h.run.world} × ${h.run.scenario}（run ${h.run.id}）`);
  for (const a of h.run.apps) L.push(`- アプリ ${a.id} の版: ${a.version}`);
  L.push("");
  L.push("## 次にすること");
  L.push("");
  L.push("下の「直ったと言える条件」を満たすまで直す。直し方は指定しない。");
  L.push("");
  h.next.forEach((n, i) => {
    L.push(`${i + 1}. ${n.label}`);
    if (n.command) L.push("", "   ```", `   ${n.command}`, "   ```");
  });
  L.push("");
  L.push("## 直ったと言える条件");
  L.push("");
  const t = h.done_when.test;
  if (t) L.push(`- 自動テスト [${t.file}](${t.file}) が通る: \`${t.run}\``);
  L.push(`- ${h.done_when.recheck}`);
  L.push("");
  L.push("## 期待する姿");
  L.push("");
  for (const e of h.expected) L.push(`- ${ws(e.text)}`);
  if (t?.setup.length) L.push(`- （テストの前提）${t.setup.join("、")}`);
  L.push("");
  L.push("## 起きたこと（記録の事実）");
  L.push("");
  L.push("### 誰のどの仕事が止まったか");
  L.push("");
  for (const b of h.blocked) {
    const goals = b.goals.map((g) => `${g.name} ${g.reached ? "○" : "×"}`).join("、");
    L.push(`- 試行 ${b.trial}: ${b.name}（${ws(b.role).slice(0, 80)}）${goals ? ` — 目標: ${goals}` : ""}${b.detour?.minutes ? ` — 失った時間 ${b.detour.minutes} 分` : ""}`);
  }
  if (h.records.steps.length) {
    L.push("");
    L.push(`### そこまでの手順（試行 ${h.records.steps[0].trial}）`);
    L.push("");
    for (const s of h.records.steps) L.push(`- ${s.time} 手 ${s.step} ${s.actor}: ${ws(s.action)}${s.result ? ` → ${ws(s.result)}` : ""}`);
  }
  if (h.records.exchanges.length) {
    L.push("");
    L.push("### 人どうしのやり取り（メールの本文は入れていない）");
    L.push("");
    for (const x of h.records.exchanges) L.push(`- 試行 ${x.trial} ${x.time} ${x.from} → ${x.to}: ${ws(x.what)}`);
  }
  L.push("");
  L.push("### 根拠の事実（事実の id は、run の試行フォルダーの facts.jsonl）");
  L.push("");
  for (const f of h.records.facts) L.push(`- 試行 ${f.trial} ${f.id} ${f.time}: ${ws(f.summary)}`);
  if (h.records.screenshots.length) {
    L.push("");
    L.push("### 画面の写真");
    L.push("");
    for (const s of h.records.screenshots) L.push(`- [${s.file}](${s.file})`);
  }
  L.push("");
  L.push("## AI の評価役の読み取り（事実ではなく、推測を含む）");
  L.push("");
  for (const r of h.readings) {
    L.push(`- 試行 ${r.trial}: ${ws(r.observed)}`);
    if (r.actor_view) L.push(`  - 本人の受け取り方: ${ws(r.actor_view)}`);
    if (r.simulation === "possible") L.push("  - **模擬の作りが原因かもしれない。実物で確かめる。**");
    if (r.impact) L.push(`  - 失ったもの: ${ws(r.impact)}`);
    if (r.root_cause) L.push(`  - 原因の見立て: ${ws(r.root_cause)}`);
    if (r.suggested_fix) L.push(`  - 評価役の案（指示ではない。直し方は自分で決める）: ${ws(r.suggested_fix)}`);
    if (r.visual_check?.reason) L.push(`  - 画面だけを見た確かめ（${r.visual_check.result}）: ${ws(r.visual_check.reason)}`);
  }
  L.push("");
  L.push("## 確かでないこと");
  L.push("");
  for (const u of h.unknowns) L.push(`- ${u}`);
  L.push("");
  return L.join("\n");
}

export type Verdict = "直った" | "減った" | "増えた" | "残っている" | "直っていない" | "言えない" | "テストは通った" | (string & {});

/**
 * 「この課題が直ったか」。test は自動テストの結果（無ければ null）、diff は比較のこの課題の行（流し直していなければ undefined、行が無ければ null）。
 * 比較が、この課題をほかの課題と同じ原因として 1 行にまとめていたら（a_members）、残り・増減はこの課題だけのものとは言えない。
 * 「まだ起きた」のときは、比較が同じとみなした直した版の課題の題と根拠を添える（比較が別の困りごとを結び付けることがある）。
 */
export function verifyVerdict(o: { test: "passed" | "failed" | null; diff?: { status: string; scene_gone?: { note: string }; scene_new?: { note: string }; rate_change: number; counts?: { a: { k: number; reached: number }; b: { k: number; reached: number } }; more_runs?: number | null; a_members?: string[]; b?: { title: string }; match?: { reason: string } } | null }): { verdict: Verdict; reason: string } {
  const v = verdictOf(o);
  const b = o.test !== "failed" ? o.diff?.b : undefined;
  if (b) v.reason += `。比較が同じつまずきとみなしたのは、直した版の「${b.title}」${o.diff!.match ? `（根拠: ${o.diff!.match.reason}）` : ""}。中身が別の困りごとなら、このつまずきのことではない`;
  const group = o.diff?.a_members;
  if (!group || group.length < 2) return v;
  const note = `（比較は ${group.join("・")} を同じ原因としてまとめて数えている）`;
  const unsure = o.test !== "failed";
  return { verdict: unsure ? "言えない" : v.verdict, reason: v.reason + note };
}

function verdictOf(o: Parameters<typeof verifyVerdict>[0]): { verdict: Verdict; reason: string } {
  if (o.test === "failed") return { verdict: "直っていない", reason: "自動テストが失敗した" };
  if (o.diff?.status === "scene_new") {
    return { verdict: "言えない", reason: "新しく起きた（前は場面に来ていない）。" + (o.diff.scene_new?.note ?? "以前からあった問題か確かめてください。") };
  }
  if (o.diff?.status === "scene_gone") {
    return { verdict: "言えない", reason: "起きなくなった（場面に来ていない）。" + (o.diff.scene_gone?.note ?? "仕事が途中で止まっていないかを確かめてください。") };
  }
  if (o.diff === undefined) {
    return o.test === "passed"
      ? { verdict: "テストは通った", reason: "自動テストは通った。シナリオの流し直しはしていないので、「直った」とはまだ言えない" }
      : { verdict: "言えない", reason: "自動テストも流し直しもしていない" };
  }
  if (o.test === "passed") {
    const after = o.diff?.counts?.b;
    if (!after?.reached) return { verdict: "言えない", reason: "テストは通ったが、流し直しでは確かめられていない" };
    if (after.k) return { verdict: "残っている", reason: `自動テストは通ったが、場面まで進んだ ${after.reached} 回中 ${after.k} 回で再発した` };
    return { verdict: "直った", reason: `自動テストが修正前に失敗し、修正後に通った。場面まで進んだ ${after.reached} 回で起きなかった` };
  }
  if (!o.diff) return { verdict: "言えない", reason: "比較の結果に、このつまずきの行が無い" };
  if (o.diff.status === "unclear" || o.diff.status === "unchecked") {
    const more = o.diff.more_runs;
    return { verdict: "言えない", reason: `差があるとは言えない${more == null ? "" : `（あと各 ${more} 回が目安）`}` };
  }
  const counts = o.diff.counts;
  if (counts && (!counts.a.reached || !counts.b.reached))
    return { verdict: "言えない", reason: "片方でつまずきが起きうる場面まで進んだ回がない" };
  if (o.diff.status === "resolved") {
    if (!counts || !counts.a.k || counts.b.k) return { verdict: "言えない", reason: "解消を裏付ける見直しの回数がない" };
    return { verdict: "直った", reason: "全試行の見直しで発生割合が下がり、直した版では一度も起きなかった" };
  }
  if (o.diff.status === "reduced") return { verdict: "減った", reason: "起きる割合は下がったが、まだ起きた" };
  if (o.diff.status === "increased" || o.diff.status === "new") return { verdict: "増えた", reason: "起きる割合が上がった" };
  // 比較の判定の言葉が増えても、そのまま見せる
  return { verdict: o.diff.status, reason: `比較の判定は ${o.diff.status}` };
}
