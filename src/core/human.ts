/** 人が読む文の、回数と原因の種類の書き方。JSON・JSONL の値は変えず、表示の直前にだけ使う。 */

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

/** 「4 回中 1 回」と、その後ろの括弧を返す。分母はいつも流した全部の回。 */
export function occurrenceParts(c: HumanCount): [string, string] {
  const judged = c.n ?? c.reached ?? 0;
  const total = typeof c.trials === "number" ? c.trials : judged + num(c.not_reached) + num(c.unknown);
  const rest = [
    c.not_reached ? `${c.not_reached} 回は場面まで進まず` : "",
    c.unknown ? `${c.unknown} 回は不明` : "",
  ].filter(Boolean).join("、");
  return [`${total} 回中 ${c.k} 回`, rest ? `（${rest}）` : ""];
}

export const occurrenceText = (c: HumanCount) => occurrenceParts(c).join("");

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

type DecisionFriction = { a?: { title: string }; b?: { title: string }; counts?: { a: HumanCount; b: HumanCount } };

/**
 * 比較の結論の文（compare.json の decision.lines）の回数を、人が読む書き方にする。JSON の文は変えない。
 * 場面まで進まない回がある課題の「（A の回数 → B の回数）」だけを書き換える。
 */
export function decisionText(line: string, frictions: DecisionFriction[]): string {
  const old = /^（(?:\d+ 回中 \d+ 回|場面まで進んだ回なし) → (?:\d+ 回中 \d+ 回|場面まで進んだ回なし)）/;
  for (const f of frictions) {
    const counts = f.counts;
    if (!counts || ![counts.a, counts.b].some((c) => c.not_reached || c.unknown)) continue;
    for (const title of new Set([f.a, f.b].flatMap((x) => (x ? [x.title] : [])))) {
      const at = line.indexOf(`「${title}」（`);
      if (at < 0) continue;
      const head = at + title.length + 2;
      const m = old.exec(line.slice(head));
      if (!m) continue;
      const text = [counts.a, counts.b].map((c) => occurrenceParts(c).map((x) => x.replace(/^（|）$/g, "")).filter(Boolean).join("、")).join(" → ");
      line = `${line.slice(0, head)}（${text}）${line.slice(head + m[0].length)}`;
    }
  }
  return line;
}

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
