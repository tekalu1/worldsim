/** 人が読む文の、回数と原因の種類の書き方。JSON・JSONL の値は変えず、表示の直前にだけ使う。 */

import type { Lack } from "./issues.ts";

export interface HumanCount {
  /** 起きた回。 */
  k: number;
  /** 判定できた回（Cluster の n）。recheck の数では reached を使う。 */
  n?: number;
  /** 流した全部の回（見直しの数）。Cluster では同名の項目が試行番号の配列なので、その場合は無視する。 */
  trials?: number | number[];
  /** 起きうる場面まで進んだ回。 */
  reached?: number;
  not_reached?: number;
  unknown?: number;
}

const num = (x: number | undefined) => x ?? 0;

/** 全部の数から、数え方（回・日）を決める。違う 1 日を 1 回ずつ動かした Run では「日」。 */
export type CountUnit = (total: number) => "回" | "日";

/** 「4 回中 1 回」と、その後ろの括弧を返す。分母はいつも流した全部の回。 */
export function occurrenceParts(c: HumanCount, unit: CountUnit = () => "回"): [string, string] {
  const judged = c.n ?? c.reached ?? 0;
  const total = typeof c.trials === "number" ? c.trials : judged + num(c.not_reached) + num(c.unknown), u = unit(total);
  const rest = [
    c.not_reached ? `${c.not_reached} ${u}は場面まで進まず` : "",
    c.unknown ? `${c.unknown} ${u}は不明` : "",
  ].filter(Boolean).join("、");
  return [`${total} ${u}中 ${c.k} ${u}`, rest ? `（${rest}）` : ""];
}

export const occurrenceText = (c: HumanCount, unit?: CountUnit) => occurrenceParts(c, unit).join("");

/** 「無い」ことの言い方。[無いこと, いつの話か]。studio.js の lackParts と同じ。 */
export function lackParts(l: Lack, name: (id: string) => string): [string, string] {
  if (l.of === "word") return [`「${l.word}」が無い`, ""];
  const till = l.before ? `「${l.before}」を書く` : "";
  if (l.of === "send") return [`${l.word ? `「${l.word}」の` : ""}連絡なし`, till && `${till}前`];
  return [`${name(l.who)}は${l.after ? `、${l.after === "write" ? "書いた" : "書き直した"}後${till && `、${till}まで`}に` : till && `、${till}前に`}開いていない`, ""];
}

/** 「無い」ことを 1 つの文にする。だれからだれへの連絡かは、画面では線で見せる。 */
export function lackText(l: Lack, name: (id: string) => string): string {
  const [what, when] = lackParts(l, name);
  return `${l.of === "send" ? `${name(l.from)}${l.both ? " ↔ " : " → "}${name(l.to)} ` : ""}${what}${when && `（${when}）`}`;
}

/** 1 日が予定より前に止まった理由。JSON の値（stop_reason）を、人が読む言葉にする。 */
const STOP_TEXT: Record<string, string> = {
  "limit:max_llm_calls": "AI の呼び出しの上限",
  "limit:max_cost_usd": "費用の上限",
  "limit:max_wall_minutes": "実際の時間の上限",
  "limit:max_run_cost_usd": "Run の費用の上限",
  aborted: "途中で止めた",
};
export const stopText = (reason: string) => STOP_TEXT[reason] ?? reason;

export const CAUSE_TEXT: Record<string, string> = {
  app_ux: "画面",
  system_error: "不具合",
  work_process: "仕事の進め方",
  simulation_artifact: "模擬の都合",
};

/** 人が読む文では原因の種類を日本語にする。未知の値は壊さずそのまま出す。 */
export const causeText = (c: string | null | undefined) => (c ? CAUSE_TEXT[c] ?? c : "");

/** work_process の中の種類。JSON の値は英語のまま。 */
export const WORK_KIND_TEXT: Record<string, string> = {
  miscommunication: "行き違い",
  waiting_for_confirmation: "確認待ち",
  person_dependency: "属人化",
  workaround: "決まりを避けた自己流",
  duplicate_or_rework: "二重作業とやり直し",
};

/** 課題の種類（issues.ts の IssueKind）。 */
export const ISSUE_KIND_TEXT: Record<string, string> = { effort: "手間", strain: "疲れ", doubt: "迷い", gap: "行き違い", app: "アプリ" };

/** 流した全部の回が場面まで進んだときだけ true。 */
export const reachedAll = (c: { trials: number; reached: number; not_reached: number; unknown: number } | null | undefined) =>
  !!c && c.trials > 0 && c.reached === c.trials && c.not_reached === 0 && c.unknown === 0;

export const canCompareRates = (counts: { a: Parameters<typeof reachedAll>[0]; b: Parameters<typeof reachedAll>[0] } | null | undefined) =>
  !!counts && reachedAll(counts.a) && reachedAll(counts.b);

export const signedPt = (rateChange: number) => {
  const d = Math.round(rateChange * 100);
  return (d === 0 ? "±0" : (d < 0 ? "−" : "+") + Math.abs(d)) + "pt";
};

/** 起きた割合の差（pt）。前も後も全部の回が場面まで進んだときだけ出す。 */
export const rateDeltaText = (rateChange: number | null | undefined, counts: Parameters<typeof canCompareRates>[0]) =>
  rateChange == null || !canCompareRates(counts) ? "—" : signedPt(rateChange);
