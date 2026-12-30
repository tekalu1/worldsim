// 人が読む回数・原因の種類の書き方。画面（素の JavaScript）と文書（TypeScript）が食い違わないことを確かめる。
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { decide, renderCompare, type CompareResult } from "../src/core/compare.ts";
import { causeText, lackParts, lackText, occurrenceText, rateDeltaText } from "../src/core/human.ts";
import type { Lack } from "../src/core/issues.ts";
import { renderRunDigest } from "../src/core/run-analysis.ts";
import type { RunAggregate } from "../src/core/run-analysis.ts";

/** 画面の JavaScript から、文を作る関数だけを抜き出して動かす。 */
function studioFunctions<T>(want: string): T {
  const src = fs.readFileSync("studio/studio.js", "utf8");
  const from = ["const esc0 =", "const esc =", "const si =", "const sevIcon =", "function clusterSev(", "const rateParts =", "const ratedOf =", "const OUTCOME =", "const outcomeOf =", "const rateTxt =", "function decisionHtml("];
  const code = from.map((head) => {
    const at = src.indexOf(`\n${head}`) + 1;
    assert.ok(at, head);
    const line = src.slice(at, src.indexOf("\n", at));
    // 1 行で閉じないものは、行の頭の } まで
    return /[;}]\s*$/.test(line) ? line : src.slice(at, src.indexOf("\n}", at) + 2) + ";";
  });
  return vm.runInNewContext([...code, want].join("\n"), {}) as T;
}

test("回数は、分母を流した全部の回にして書く", () => {
  assert.equal(occurrenceText({ k: 1, n: 1, not_reached: 3, unknown: 0 }), "4 回中 1 回（3 回は場面まで進まず）");
  assert.equal(occurrenceText({ k: 0, n: 0, trials: 4, reached: 0, not_reached: 4, unknown: 0 }), "4 回中 0 回（4 回は場面まで進まず）");
  assert.equal(occurrenceText({ k: 2, n: 4 }), "4 回中 2 回");
  assert.equal(occurrenceText({ k: 1, n: 2, not_reached: 1, unknown: 1 }), "4 回中 1 回（1 回は場面まで進まず、1 回は不明）");
});

test("原因の種類は、人が読む文では日本語にする", () => {
  assert.equal(causeText("app_ux"), "画面");
  assert.equal(causeText("system_error"), "不具合");
  assert.equal(causeText("work_process"), "仕事の進め方");
  assert.equal(causeText("simulation_artifact"), "模擬の都合");
});

test("起きた割合の差は、前も後も全部の回が場面まで進んだときだけ出す", () => {
  const all = { trials: 4, k: 1, reached: 4, not_reached: 0, unknown: 0 };
  const part = { trials: 4, k: 1, reached: 3, not_reached: 1, unknown: 0 };
  assert.equal(rateDeltaText(-0.5, { a: all, b: all }), "−50pt");
  assert.equal(rateDeltaText(-0.5, { a: part, b: all }), "—");
  assert.equal(rateDeltaText(-0.5, { a: all, b: part }), "—");
  assert.equal(rateDeltaText(null, { a: all, b: all }), "—");
});

test("Studio の JavaScript と文書の TypeScript は、同じ入力で同じ回数の文になる", () => {
  const src = fs.readFileSync("studio/studio.js", "utf8");
  const pick = (re: RegExp) => {
    const m = src.match(re);
    assert.ok(m, String(re));
    return m[0];
  };
  const code = [
    pick(/const CAUSE_LABEL[^\n]+\nconst causeText[^\n]+\n/),
    pick(/const rateParts =[\s\S]*?const rateTxt[^\n]+\n/),
    pick(/const reachedAll[^\n]+\nconst canCompareRates[^\n]+\n/),
    pick(/const sgn =[^\n]+\n/),
    pick(/const changeText =[^\n]+\n/),
    "({ rateTxt, causeText, reachedAll, canCompareRates, changeText })",
  ].join("\n");
  const ui = vm.runInNewContext(code, {}) as {
    rateTxt: (c: { k: number; n: number; not_reached?: number; unknown?: number }) => string;
    causeText: (c: string) => string;
    canCompareRates: (f: { counts: { a: object; b: object } }) => boolean;
    changeText: (f: object) => string;
  };
  const cases = [
    { k: 1, n: 1, not_reached: 3, unknown: 0 },
    { k: 0, n: 0, not_reached: 4, unknown: 0 },
    { k: 2, n: 4 },
    { k: 1, n: 2, not_reached: 1, unknown: 1 },
  ];
  for (const c of cases) assert.equal(ui.rateTxt(c), occurrenceText(c));
  for (const c of ["app_ux", "system_error", "work_process", "simulation_artifact"]) assert.equal(ui.causeText(c), causeText(c));
  const counts = { a: { trials: 2, reached: 2, not_reached: 0, unknown: 0 }, b: { trials: 2, reached: 2, not_reached: 0, unknown: 0 } };
  assert.equal(ui.canCompareRates({ counts }), true);
  assert.equal(ui.canCompareRates({ counts: { ...counts, b: { ...counts.b, reached: 1, not_reached: 1 } } }), false);
  assert.equal(ui.changeText({ counts, rate_change: -0.5 }), rateDeltaText(-0.5, counts));
  // 場面に来なくなった・初めて来た課題は、説明の文を消さない
  for (const key of ["scene_gone", "scene_new"]) assert.equal(ui.changeText({ counts, rate_change: 0, [key]: { note: "説明" } }), "説明");
});

test("比較の結論は、画面と compare.md で同じ中身になる", () => {
  const ui = studioFunctions<(d: CompareResult["decision"]) => string>("decisionHtml");
  const counts = (k: number, reached = 4) => ({ trials: 4, k, reached, not_reached: 4 - reached, unknown: 0 });
  const row = (status: string, title: string, severity: string, a: object, b: object) => ({ status, a: { id: title, title, k: 0, n: 4, rate: 0, cause: "app_ux", severity }, rate_change: 0, counts: { a, b } });
  const goal = { name: "届く", a: { k: 4, n: 4 }, b: { k: 3, n: 4 }, p: 1, verdict: "unclear", more_runs: 9 };
  const metric = { name: "retries_total", a: 12, b: 8, delta: -4, better: "b", p: 0.01, verdict: "better" };
  const recheck = { model: "m", provider: "p", calls: 1, cost_usd: 0, unknown: 0 };
  const gone = { ...row("scene_gone", "消えた画面", "medium", counts(4), counts(0, 0)), scene_gone: { a: 4, b: 4, p: 0.01, note: "確かめてください。" } };
  const cases = [
    { frictions: [row("resolved", "直る 1", "high", counts(4), counts(0)), row("resolved", "直る 2", "low", counts(4), counts(0)), row("unclear", "残る <b>", "high", counts(4), counts(2, 3)), row("new", "新しい", "low", counts(0), counts(4))], goals: [goal], metrics: [metric], recheck },
    { frictions: ["一", "二", "三", "四"].map((t) => row("unclear", t, "medium", counts(4), counts(4))), goals: [], metrics: [], recheck },
    { frictions: [gone], goals: [], metrics: [], recheck, target: "消えた画面" },
    { frictions: [], goals: [], metrics: [], recheck: null },
  ];
  for (const c of cases) {
    const res = { a: "a", b: "b", trials: { a: 4, b: 4 }, match: { method: "llm", cost_usd: 0 }, ...c } as unknown as CompareResult;
    const md = renderCompare(res, { scenario: "s" } as RunAggregate, { scenario: "s" } as RunAggregate).split("\n\n")[0];
    const html = ui(decide(res))
      .replace(/<\/div><div class="kv">/, "\n").replace(/<\/span><span class="k">/g, "\n").replace(/<\/span><span class="v">/g, ": ")
      .replace(/<\/div><div>/g, "、").replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
    assert.equal(html, md.replace(/\*\*/g, "").replace(/  \n/g, "\n"));
    // 回数は「まだ残っている所」にだけ書き、あと何回要るかは表に任せる
    assert.doesNotMatch(html, /あと \d+ 回|回ずつ| → \d+ 回中/);
  }
});

test("回数の書き方と、回の切り替えの言葉が合う", () => {
  const { rateTxt, outcomeOf, OUTCOME } = studioFunctions<{ rateTxt: (c: object) => string; outcomeOf: (c: object, n: number) => string; OUTCOME: Record<string, string> }>("({ rateTxt, outcomeOf, OUTCOME })");
  const re = (trial: number, result: string) => ({ trial, result, facts: [] });
  const cases: [object, string, string[]][] = [
    // 全部の回で起きた
    [{ k: 3, n: 3, not_reached: 0, unknown: 0, trials: [1, 2, 3], rechecks: [] }, "3 回中 3 回", ["起きた", "起きた", "起きた"]],
    // 一部の回で起きた
    [{ k: 2, n: 3, not_reached: 0, unknown: 0, trials: [1, 3], rechecks: [re(2, "not_occurred"), re(3, "occurred")] }, "3 回中 2 回", ["起きた", "起きず", "起きた"]],
    // 場面まで進まない回・不明の回がある
    [{ k: 1, n: 1, not_reached: 2, unknown: 1, trials: [2], rechecks: [re(1, "not_reached"), re(3, "not_reached"), re(4, "unknown")] }, "4 回中 1 回（2 回は場面まで進まず、1 回は不明）", ["進まず", "起きた", "進まず", "不明"]],
    // 見直しをしていない: 起きなかった回が「起きず」か「進まず」かは分からないので、言葉を添えない
    [{ k: 1, n: 2, trials: [2] }, "2 回中 1 回", ["", "起きた"]],
    // 進まなかった回の番号が記録に無い
    [{ k: 1, n: 1, not_reached: 3, trials: [1] }, "4 回中 1 回（3 回は場面まで進まず）", ["起きた", "", "", ""]],
  ];
  for (const [c, want, seg] of cases) {
    assert.equal(rateTxt(c), want);
    assert.deepEqual(seg.map((_, i) => OUTCOME[outcomeOf(c, i + 1)] ?? ""), seg);
  }
});

/** まとまりをそのまま課題にした分析。 */
const asIssue = (c: { id: string; title: string; trials: number[]; n: number }, kind: string) => ({ issues: [{ id: "i1", kind, title: c.title, actor: "a", work: "備品の購入", size: { of: "wait", value: 95, unit: "min" }, evidence: null, asks: [{ to: "a", text: "返事はいつ来ましたか" }], trials: c.trials, n: c.n, refs: [], cluster: c.id }], rules: [], days: [] });

test("digest.md は回数と原因の種類を人が読む書き方にする", () => {
  const aggregate = {
    run_id: "r", world: "w", scenario: "s", n: 4, completed: 0, completion_rate: 0,
    completion_min_median: null, completion_min: [], app_error_rate: null, app_errors: 0, browser_ops: 0,
    outside_target_rate: null, retries_total: 0, retries_per_trial: [], actor_blocked_rate: null,
    goals: [], notes_total: 0, reread_ratio: null, alternation_loops: 0, alternation_reads: 0,
    cost: { actor_usd: 0, ai_stand_in_usd: 0, judge_usd: 0, spec_usd: 0, total_usd: 0, per_trial_usd: [] },
    tokens: { actor_input: 0, actor_output: 0, actor_cache_creation: 0, actor_cache_read: 0 },
    llm_calls: { actor: 0, ai_stand_in: 0, judge: 0, spec: 0 },
  } as unknown as RunAggregate;
  const cluster = { id: "c1", title: "送信ボタンが押せない", cause: "app_ux", severity: "medium", members: [], trials: [], k: 1, n: 1, not_reached: 3, unknown: 0, rate: 1 };
  const md = renderRunDigest("r", { aggregate, clusters: [cluster], issues: asIssue(cluster, "app"), specs: null } as never, { model: "m", trials: [] } as never);
  assert.match(md, /### i1\. 送信ボタンが押せない — 4 回中 1 回（3 回は場面まで進まず）（アプリ、1 時間 35 分）/);
  assert.match(md, /- 評価役: c1\. 送信ボタンが押せない（画面 \/ medium）/);
  assert.match(md, /- 聞く（a）: 返事はいつ来ましたか/);
  assert.doesNotMatch(md, /app_ux|場面未到達 3/);
});

const LACKS: [Lack, string][] = [
  [{ of: "word", word: "締め切り" }, "「締め切り」が無い"],
  [{ of: "open", who: "a" }, "青木は開いていない"],
  [{ of: "open", who: "a", before: "見積もり" }, "青木は、「見積もり」を書く前に開いていない"],
  [{ of: "open", who: "a", after: "write" }, "青木は、書いた後に開いていない"],
  [{ of: "open", who: "a", after: "rewrite", before: "見積もり" }, "青木は、書き直した後、「見積もり」を書くまでに開いていない"],
  [{ of: "send", from: "a", to: "北町事務機" }, "青木 → 北町事務機 連絡なし"],
  [{ of: "send", from: "a", to: "b", word: "数", both: true, before: "見積もり" }, "青木 ↔ 馬場 「数」の連絡なし（「見積もり」を書く前）"],
];
const nameOf = (id: string) => ({ a: "青木", b: "馬場" })[id] ?? id;

test("「無い」ことの言い方は、画面と文書で同じになる", () => {
  const line = fs.readFileSync("studio/studio.js", "utf8").match(/^const lackParts = [\s\S]*?\n\};\n/m);
  assert.ok(line);
  const ui = vm.runInNewContext(`${line[0]}lackParts`, {}) as typeof lackParts;
  for (const [l, want] of LACKS) {
    assert.equal(lackText(l, nameOf), want);
    assert.deepEqual([...ui(l, nameOf)], lackParts(l, nameOf));
  }
});

test("digest.md は「無い」ことを、書類や連絡の文の外に書く", () => {
  const aggregate = { run_id: "r", n: 1, completed: 1, completion_min: [], goals: [], cost: {}, retries_per_trial: [] } as unknown as RunAggregate;
  const people = [{ id: "a", name: "青木" }, { id: "b", name: "馬場" }], none = { of: "send", from: "a", to: "b" };
  const md = (evidence: object) => {
    const issues = asIssue({ id: "c9", title: "控えが 2 つある", trials: [1], n: 1 }, "gap");
    Object.assign(issues.issues[0], { evidence, cluster: undefined });
    return renderRunDigest("r", { aggregate, clusters: [], issues, specs: null } as never, { model: "m", trials: [] } as never, people as never).match(/- 記録: .*/)?.[0];
  };
  const doc = (title: string, lacks?: object[]) => ({ title, place: "file", fields: [{ text: "3 箱" }], ...(lacks && { lacks }) });
  assert.equal(md({ type: "docs", trial: 1, actor: "a", times: 1, sources: [doc("注文", [{ of: "word", word: "締め切り" }, none])], outputs: [{ doc: doc("控え", [none]), min: 3, act: "type" }] }), "- 記録: 「注文」（「締め切り」が無い） → 「控え」3 分 / 青木 → 馬場 連絡なし（trial 1）");
  const mail = { from: "a", to: "b", at: 9 * 3600_000, text: "3 箱です", place: "mail", ref: { trial: 1, facts: [] } };
  // 開いていないことが印でもう出ていれば、2 度は書かない
  assert.equal(md({ type: "messages", trial: 1, people: ["a", "b"], list: [{ ...mail, seen: null, lacks: [{ of: "open", who: "b" }, none] }, { ...mail, from: "b", to: "a", lacks: [{ of: "open", who: "a", before: "控え" }] }] }), "- 記録: 09:00 青木→馬場「3 箱です」（開いていない） / 09:00 馬場→青木「3 箱です」（青木は、「控え」を書く前に開いていない） / 青木 → 馬場 連絡なし（trial 1）");
});

test("digest.md は、違う 1 日を 1 回ずつ動かした数を「日」で書く", () => {
  const aggregate = { run_id: "r", n: 3, completed: 2, completion_min: [], goals: [], cost: {}, retries_per_trial: [] } as unknown as RunAggregate;
  const cluster = { id: "c1", title: "返事を待つ", cause: "work_process", severity: "low", members: [], trials: [1, 3], k: 2, n: 3 };
  const md = (eachDay: boolean) => renderRunDigest("r", { aggregate, clusters: [cluster], issues: asIssue(cluster, "gap"), specs: null } as never, { model: "m", trials: [] } as never, [], undefined, eachDay);
  assert.match(md(true), /完了: 3 日中 2 日（[\s\S]*返事を待つ — 3 日中 2 日（/);
  assert.match(md(false), /完了: 3 回中 2 回（[\s\S]*返事を待つ — 3 回中 2 回（/);
});

test("digest.md は work_process の種類と、自動テストを作らなかった理由も人が読む書き方にする", () => {
  const cluster = { id: "c1", title: "承認待ちで止まる", cause: "work_process", severity: "low", members: [{ trial: 1, index: 0 }], trials: [1], k: 1, n: 4, rate: 0.25 };
  const judged = { model: "m", trials: [{ trial: 1, dir: "r/trial-01", rejected: [], findings: [{ work_process_kind: "waiting_for_confirmation", actor: "a", steps: [], evidence: { facts: [], screenshots: [] }, observed: "o" }] }] };
  const specs = { convention: "c", min_k: 2, specs: [], skipped_clusters: [{ cluster: "c1", title: "承認待ちで止まる", reason: "work_process（ソフトの側の摩擦ではない）" }, { cluster: "c1", title: "承認待ちで止まる", reason: "再現 1/4 が 2 未満" }] };
  const aggregate = { run_id: "r", n: 4, completed: 2, completion_min: [], goals: [{ name: "依頼を出した", reached: 3, n: 4 }], cost: {}, retries_per_trial: [] } as unknown as RunAggregate;
  const md = renderRunDigest("r", { aggregate, clusters: [cluster], issues: asIssue(cluster, "gap"), specs } as never, judged as never);
  assert.match(md, /完了: 4 回中 2 回/);
  assert.match(md, /依頼を出した 4 回中 3 回/);
  assert.match(md, /（仕事の進め方: 確認待ち \/ low）/);
  assert.match(md, /仕事の進め方（ソフトの側の摩擦ではない）/);
  assert.match(md, /起きたのは 4 回中 1 回で、2 回に届かない/);
  assert.doesNotMatch(md, /work_process|waiting_for_confirmation|k ≥/);
});

test("compare.md は回数・原因の種類・pt の出し方を画面とそろえる", () => {
  const row = {
    status: "unclear", rate_change: -0.5,
    a: { id: "c1", title: "入力内容が消える", k: 1, n: 1, rate: 1, cause: "app_ux", severity: "medium" },
    counts: {
      a: { trials: 4, k: 1, reached: 1, not_reached: 3, unknown: 0 },
      b: { trials: 4, k: 0, reached: 4, not_reached: 0, unknown: 0 },
    },
  };
  const res = {
    a: "a", b: "b", trials: { a: 4, b: 4 },
    metrics: [], goals: [], frictions: [row], match: { method: "cause", cost_usd: 0 }, recheck: null,
  } as unknown as CompareResult;
  const md = renderCompare(res, { scenario: "s" } as RunAggregate, { scenario: "s" } as RunAggregate);
  assert.match(md, /\| 画面 \| 4 回中 1 回（3 回は場面まで進まず） \| 4 回中 0 回 \| — \|/);
  assert.doesNotMatch(md, /app_ux|判定できた|場面まで進んだ回なし/);
});

test("Studio は、手を道具の返事の言葉で書き、読めない返事だけ記号のまま出す", () => {
  const src = fs.readFileSync("studio/studio.js", "utf8");
  const trunc = src.match(/^(?:const|function) trunc\b[^\n]+\n/m);
  const body = src.match(/function actSummary\(a\) \{[\s\S]*?\n\}\n[\s\S]*?function actText\(o\) \{[\s\S]*?\n\}\n/);
  assert.ok(trunc && body);
  const actText = vm.runInNewContext(`${trunc[0]}${body[0]}(actText)`, {}) as (o: { action: object; result?: string }) => string;
  const cases: [object, string, string][] = [
    [{ type: "click", ref: "e1" }, "「申請一覧」を押しました。", "「申請一覧」を押した"],
    [{ type: "fill", ref: "e2", text: "R-3123" }, "「領収書番号3」の欄に入れました。", "「領収書番号3」の欄に「R-3123」と入れた"],
    [{ type: "fill", ref: "e2", text: "メモ" }, "薄い字で「例: 自由記述」と表示されている欄に入れました。", "薄い字で「例: 自由記述」と表示されている欄に「メモ」と入れた"],
    [{ type: "select", ref: "e3", option: "交通費" }, "「区分」の一覧で「交通費」を選びました。", "「区分」の一覧で「交通費」を選んだ"],
    [{ type: "select", ref: "e3", option: "交通費" }, "「交通費」を選びました。", "「交通費」を選んだ"],
    [{ type: "press", key: "Enter" }, "薄い字で「検索」と表示されている欄で Enter を押しました。", "薄い字で「検索」と表示されている欄で Enter を押した"],
    [{ type: "gui_click", ref: "g1" }, "「保存」を押しました。（押した所の窓: 表計算）", "「保存」を押した"],
    [{ type: "gui_type", text: "120" }, "「表計算」の窓で文字を打ちました。", "「表計算」の窓で「120」と打った"],
    [{ type: "gui_key", key: "ctrl+s" }, "「表計算」の窓で ctrl+s を押しました。", "「表計算」の窓で ctrl+s を押した"],
    [{ type: "pick_files", paths: "/mnt/shared/名簿.csv" }, "ファイル「名簿.csv」を選びました。", "「名簿.csv」を選んだ"],
    [{ type: "pick_files", paths: ["/mnt/shared/a.csv", "/mnt/shared/b.csv"] }, "ファイル「a.csv」「b.csv」を選びました。", "「a.csv」など 2 件を選んだ"],
    [{ type: "pick_files", paths: ["~/無い.csv"] }, "うまくいきませんでした: 「~/無い.csv」は見つかりません", "ファイルを選べなかった"],
    [{ type: "cancel_pick" }, "ファイルを選ぶ窓を、何も選ばずに閉じました。", "ファイルを選ぶのをやめた"],
    [{ type: "say", text: "お願いします" }, "", "みんなに声をかけた"],
    [{ type: "click", ref: "e1" }, "押しました。", "click e1"],
  ];
  for (const [action, result, want] of cases) assert.equal(actText({ action, result }), want);
});
