// 課題の組み立て: 記録から拾う線・評価役のまとまりとの合流・並び・決まりの迷い。人は台本。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { DoubtReport } from "../src/core/doubts.ts";
import { readTrial, type TrialRecord } from "../src/core/issue-finds.ts";
import { buildIssues, order, rulesOf, type Issue, type Size, type Weighed } from "../src/core/issues.ts";
import type { RunJudgement } from "../src/core/judge.ts";
import type { LlmProvider } from "../src/core/llm.ts";
import { MemoryEnvironment } from "../src/core/memory-env.ts";
import { createParts } from "../src/core/parts.ts";
import { noRest } from "../src/core/rest.ts";
import type { RuleText } from "../src/core/rules-text.ts";
import { runWorld } from "../src/core/run.ts";
import { formatClock, parseClock } from "../src/core/schema.ts";
import { MemoryStore, writeJson } from "../src/core/store.ts";
import { parseScenario, parseWorld } from "../src/core/validate.ts";
import { office } from "../src/embed/office.ts";
import { ScriptedProvider } from "../src/llm/scripted.ts";
import { analyzeRun } from "../src/run-analysis.ts";
import { fsStore } from "../src/store-fs.ts";

const parts = createParts();
const people = [{ id: "sato", name: "佐藤", role: "営業", goal: "依頼に応える" }, { id: "takahashi", name: "高橋", role: "総務", goal: "依頼に応える" }];
const world = parseWorld(office({ name: "office", people }), parts);

/** 頼まれごと。社員の外から届く。 */
interface Mail { at: string; to: string; subject: string; body: string }
/** 1 手。at があれば、その時刻まで待ってから行う。mail は、その件名のメールを開く。 */
type Move = { at?: string; mail?: string; action?: object };
const write = (file: string, content: string): Move => ({ action: { type: "write_file", path: `/mnt/shared/${file}.txt`, content } });
const send = (to: string, subject: string, body: string): Move => ({ action: { type: "send_mail", to: [`${to}@example.test`], subject, body } });

async function trial(mails: Mail[], moves: Record<string, Move[]>, no = 1): Promise<TrialRecord> {
  const events = mails.map((m, i) => ({ id: `e${i}`, type: "external", at: m.at, action: { kind: "mail", from: "desk@example.org", from_name: "受付の森", to: [`${m.to}@example.test`], subject: m.subject, body: m.body } }));
  const scenario = parseScenario({ name: "requests", start: "09:00", stop: { at: "21:00" }, events }, world, parts);
  const env = new MemoryEnvironment(world);
  const left = new Map(Object.entries(moves).map(([id, xs]) => [id, [...xs]]));
  const llm: LlmProvider = {
    name: "moves",
    async complete({ actorId, prompt }) {
      const now = /(\d{2}:\d{2})/.exec(prompt.slice(prompt.indexOf("## いまの時刻")))![1];
      const mine = left.get(actorId) ?? [];
      const [next] = mine;
      const found = next?.mail && (await env.mails()).find((m) => m.subject === next.mail);
      let action: object = { type: "finish" };
      if (next && ((next.at ?? "") > now || (next.mail && !found))) action = { type: "wait", minutes: 10 };
      else if (next) action = found ? { type: "read_mail", id: found.id } : mine[0].action!;
      if (next && (action as { type: string }).type !== "wait") mine.shift();
      return { text: JSON.stringify({ thought: "", action }), costUsd: 0, wallMs: 0, usage: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 } };
    },
  };
  const store = new MemoryStore(`trial-0${no}`);
  await runWorld({ world, scenario, env, store, llm, runId: "r" });
  writeJson(store, "run_meta.json", { ...JSON.parse(store.readText("run_meta.json")!), trial: no });
  return readTrial(store, no - 1);
}

const NONE = { trials: [], clusters: [] } as unknown as RunJudgement;
const find = (records: TrialRecord[], j = NONE) => buildIssues(records, j).issues;
const ITEMS = ["折りたたみ椅子 10 脚 47000 円", "油性ペン 黒 20 本 2400 円", "コピー用紙 A4 5 箱 9500 円", "来客用のカップ 10 個 6800 円", "ホワイトボード 1 台 18000 円", "名札のケース 50 枚 3500 円"];
const list = (head: string, times = 1) => [head, ...Array.from({ length: times }, (_, n) => ITEMS.map((x) => `品目${n ? n + 1 : ""}: ${x}`)).flat()].join("\n");
const ORDER: Mail = { at: "09:00", to: "sato", subject: "備品の申請", body: "備品の申請書を作って、台帳にも書いてください。" };

test("ふつうの読み書きと返事だけの日には、課題を出さない", async () => {
  const day = await trial([{ at: "09:00", to: "sato", subject: "鍵の場所", body: "会議室の鍵はどこにありますか。" }, { ...ORDER, at: "09:30" }], {
    sato: [{ mail: "鍵の場所" }, { action: { type: "send_mail", to: ["desk@example.org"], subject: "Re: 鍵の場所", body: "受付の右の棚にあります。" } }, { mail: "備品の申請" }, write("申請書", list("申請書")), send("takahashi", "備品の申請書を出しました", "申請書を置きました。確認をお願いします。")],
    takahashi: [{ mail: "備品の申請書を出しました" }, send("sato", "Re: 備品の申請書を出しました", "確認しました。"), ],
  });
  assert.deepEqual(find([day]), []);
});

test("同じ中身を別の物にも書いたら、写す手間を課題にする。短い写しは出さない", async () => {
  const both = (times: number) => trial([ORDER], { sato: [{ mail: "備品の申請" }, write("申請書", list("申請書", times)), write("台帳", list("台帳\n書いた日: 10 月 19 日", times))] });
  assert.deepEqual(find([await both(1)]), []);
  const [i, ...rest] = find([await both(5)]);
  assert.deepEqual(rest, []);
  assert.deepEqual([i.kind, i.title, i.actor, i.work, i.size.of], ["effort", "「申請書」と同じ内容を、「台帳」にも書いている", "sato", "備品の申請", "copy"]);
  assert.ok(i.size.value >= 10, String(i.size.value));
  assert.equal(i.evidence?.type, "docs");
  if (i.evidence?.type === "docs") {
    assert.deepEqual(i.evidence.outputs.map((o) => o.doc.title), ["台帳"]);
    assert.ok(i.evidence.sources[0].fields.some((f) => f.name === "品目" && f.text === ITEMS[0]));
  }
});

test("後から来た用件で作り直したら課題にし、書き方の癖で書き直しただけなら出さない", async () => {
  const long = (n: number) => list(`申請書 ${n} 版`, 5).replaceAll("円", `円（${n} 階で使う）`);
  const change: Mail = { at: "11:00", to: "sato", subject: "置き場の変更", body: "置き場が変わったので、申請書を書き直してください。" };
  const habit = await trial([ORDER], { sato: [{ mail: "備品の申請" }, write("申請書", long(1)), write("申請書", long(2))] });
  assert.deepEqual(find([habit]), []);
  const redone = await trial([ORDER, change], { sato: [{ mail: "備品の申請" }, write("申請書", long(1)), { mail: "置き場の変更" }, write("申請書", long(2))] });
  const [i] = find([redone]);
  assert.deepEqual([i.title, i.work], ["できた「申請書」を、後から書き直している", "置き場の変更"]);
  // 職場の外の人は、差出人の名前で指す
  assert.deepEqual(i.asks.map((a) => a.to), ["sato", "受付の森"]);
});

const ask: Move[] = [send("takahashi", "発注してよいですか", "椅子を発注してよいですか。教えてください。"), { mail: "Re: 発注してよいですか" }, write("発注の控え", "発注した。")];
const waiting = (at: string) => trial([ORDER], { sato: [{ mail: "備品の申請" }, ...ask], takahashi: [{ at, mail: "発注してよいですか" }, send("sato", "Re: 発注してよいですか", "お願いします。")] });

test("返事を待って手が止まったら課題にし、すぐ返れば出さない。待った長さは根拠の連絡と一緒に出す", async () => {
  assert.deepEqual(find([await waiting("09:00")]), []);
  const [i, ...rest] = find([await waiting("11:00")]);
  assert.deepEqual(rest, []);
  assert.deepEqual([i.kind, i.title, i.size.of, i.size.unit], ["gap", "高橋の返事が来るまで、佐藤の仕事が止まる", "wait", "min"]);
  assert.ok(i.size.value > 100 && i.size.value < 130, String(i.size.value));
  assert.ok(i.evidence?.type === "messages");
  const [first, back] = i.evidence.list;
  assert.ok("from" in first && first.from === "sato" && first.seen! >= parseClock("11:00"));
  assert.ok("from" in back && back.from === "takahashi" && back.ref.step !== undefined);
});

test("届いた連絡を最後まで見なければ課題にする。聞いていないことへのお礼は、見られなくても出さない", async () => {
  const told = (reply: boolean) => trial([ORDER], {
    sato: [{ at: "10:00", mail: "備品の申請" }, ...(reply ? [{ mail: "納期の変更" }, send("takahashi", "Re: 納期の変更", "承知しました。")] : []), { at: "12:00", ...write("控え", "控え") }],
    takahashi: [send("sato", "納期の変更", "椅子の納期が、金曜から翌週の火曜に変わりました。"), { at: "12:00", ...write("納品の控え", "控え") }],
  });
  assert.deepEqual(find([await told(true)]), []);
  const [i] = find([await told(false)]);
  assert.deepEqual([i.title, i.actor, i.size], ["高橋からの連絡を、佐藤が最後まで見ていない", "sato", { of: "unseen", value: 1, unit: null }]);
  assert.ok(i.evidence?.type === "messages" && "from" in i.evidence.list[0] && i.evidence.list[0].seen === null);
});

/** 頼まれごとを、届いた順に 1 つずつ片付ける。times は、書く量（110 で 45 分ほど）。0 は読むだけ。 */
const inTurn = (asks: { at: string; subject: string; times: number; by?: string }[]) => trial(asks.map(({ at, subject, by }) => ({ at, to: "sato", subject, body: `${subject}${by ? `を、${by} までに書いてください。` : "のことです。"}` })), {
  sato: asks.flatMap(({ subject, times }) => [{ mail: subject }, ...(times ? [write(subject, "倉庫の棚を数えて足りない物を書き出す。".repeat(times))] : [])]),
});
const strains = (r: TrialRecord) => find([r]).filter((i) => i.kind === "strain");

test("休まずに働いた長さではなく、休むと何かが遅れる長さを課題にする", async () => {
  // 1 つの仕事だけ・次の仕事が手の空くころに届く・読むだけの知らせと短い用件が待っている日は、いつでも休める
  assert.deepEqual(strains(await busy("09:00")), []);
  const calm = [{ at: "09:00", subject: "棚の報告", times: 110 }, { at: "09:40", subject: "机の報告", times: 111 }, { at: "10:25", subject: "椅子の報告", times: 112 }];
  assert.deepEqual(strains(await inTurn(calm)), []);
  assert.deepEqual(strains(await inTurn([...calm, { at: "09:01", subject: "清掃の日", times: 0 }, { at: "09:02", subject: "鍵の場所", times: 3 }])), []);
  // 頼まれごとがたまり続ける日は、休むと最後の仕事を待たせる
  const piled = [calm[0], { ...calm[1], at: "09:05" }, { ...calm[2], at: "09:10" }];
  const [i, ...rest] = strains(await inTurn(piled));
  assert.deepEqual(rest, []);
  assert.match(i.title, /^休むと 2 件の仕事が遅れるので、2 時間( \d+ 分)?休めない$/);
  assert.deepEqual([i.size.of, i.asks], ["stretch", [{ to: "sato", text: "「椅子の報告」は、いつまでに要ると言われていますか" }]]);
  // 同じたまり方でも、締め切りに余裕があれば休める。余裕が無ければ、締め切りを理由に挙げる
  assert.deepEqual(strains(await inTurn(piled.map((x) => ({ ...x, by: "17:00" })))), []);
  const tight = strains(await inTurn(piled.map((x, n) => ({ ...x, by: n === 2 ? "11:00" : "17:00" }))));
  assert.match(tight[0].title, /^休むと「椅子の報告」が遅れるので、2 時間/);
  assert.equal(tight[0].asks[0].text, "「椅子の報告」の 11:00 の締め切りは、誰が決めていますか");
});

test("手が止まる回数には、今の仕事が終わるまで置いておける連絡を数えない", async () => {
  const day = (from: number, times = 3) => inTurn([{ at: "09:00", subject: "棚の報告", times: 200 }, ...[0, 1, 2, 3, 4].map((n) => ({ subject: `質問 ${n + 1}`, times, at: formatClock(parseClock("09:00") + (from + n * 4) * 60_000).slice(0, 5) }))]);
  const stops = (r: TrialRecord) => strains(r).filter((i) => i.size.of === "interrupt").map((i) => i.size.value);
  assert.deepEqual(stops(await day(5)), [5]);
  assert.deepEqual(stops(await day(5, 0)), []);
  assert.deepEqual(stops(await day(55)), []);
});

test("席を離れる仕事の途中では休めない。終わった所では休める", () => {
  const m = (min: number) => min * 60_000;
  const slot = { case: "見回り", ready: 0, ms: m(180), waited: 0, from: 0, to: m(180) };
  const day = { slots: [slot], interruptions: [], dues: [], moments: Array.from({ length: 36 }, (_, i) => ({ t: m(i * 5), ms: m(5) })) } as unknown as Parameters<typeof noRest>[2];
  const work = { arrivals: new Map([["sato", [{ t: 0, case: "見回り" }]]]), cases: new Map() } as unknown as Parameters<typeof noRest>[0];
  assert.deepEqual(noRest(work, "sato", day, [{ from: 0, to: m(150) }]), { from: 0, to: m(150), cases: [] });
  assert.equal(noRest(work, "sato", day, [{ from: 0, to: m(90) }, { from: m(90), to: m(180) }]), null);
});

const busy = (at: string, no = 1) => trial([{ ...ORDER, at }], { sato: [{ mail: "備品の申請" }, ...[1, 2, 3].map((n) => write(`報告 ${n}`, "倉庫の棚を数えて足りない物を書き出す。".repeat(110 + n)))] }, no);

test("遅い時刻は、半分より多くの回で起きたときだけ課題にする", async () => {
  const [day, evening] = await Promise.all([busy("09:00"), busy("16:00", 2)]);
  const late = find([evening]).find((i) => i.size.of === "late")!;
  assert.match(late.title, /^18:00 を過ぎてから \d+ 分働いている$|^18:00 を過ぎてから 1 時間/);
  assert.equal(find([day, evening]).some((i) => i.size.of === "late"), false);
});

test("締め切りは、同じ時刻でも仕事の数で数える。間に合う量なら出さない", async () => {
  const dues = (times: number) => trial([1, 2, 3].map((n) => ({ at: "09:00", to: "sato", subject: `報告 ${n}`, body: `報告 ${n} を、11:00 までに書いてください。` })), {
    sato: [1, 2, 3].flatMap((n) => [{ mail: `報告 ${n}` }, write(`報告 ${n}`, "倉庫の棚を数えて足りない物を書き出す。".repeat(times + n))]),
  });
  const due = (r: TrialRecord) => find([r]).filter((i) => i.size.of === "due").map((i) => [i.title, i.size.value]);
  assert.deepEqual(due(await dues(110)), [["11:00 の締め切りが 3 つ重なる", 3]]);
  assert.deepEqual(due(await dues(5)), []);
});

test("1 つの用件で 3 人に確かめたら課題にし、2 人なら出さない", async () => {
  const day = (to: string[]) => trial([ORDER], { sato: [{ mail: "備品の申請" }, ...to.map((id) => send(id, `椅子の置き場（${id}）`, "椅子はどこに置きますか。教えてください。"))] });
  const many = (r: TrialRecord) => find([r]).filter((i) => i.size.of === "asked").map((i) => [i.kind, i.title, i.work, i.size.value]);
  assert.deepEqual(many(await day(["takahashi", "ito", "kato"])), [["gap", "1 つの用件を進めるのに、佐藤が 3 人に確かめている", "備品の申請", 3]]);
  assert.deepEqual(many(await day(["takahashi", "ito"])), []);
});

test("人ごとの 1 日の線は、手の時間を途切れなく並べ、疲れは休まないほど上がる", async () => {
  const { days } = buildIssues([await waiting("11:00"), await busy("09:00", 2)], NONE);
  const sato = days.find((d) => d.trial === 1 && d.actor === "sato")!;
  assert.ok(sato.acts.some((a) => a.act === "wait" && a.to - a.from > 100 * 60_000));
  for (const d of days) for (const [i, a] of d.acts.entries()) assert.ok(a.to > a.from && (!i || a.from >= d.acts[i - 1].to - 1), JSON.stringify(d.acts));
  const { strain } = days.find((d) => d.trial === 2)!;
  assert.ok(strain[0].v < 1.01 && strain.at(-1)!.v > 1.08);
});

const finding = (f: object) => ({ title: "t", signature: "s", severity: "medium", effect: "detour", observed: "", actor_view: "", impact: "", root_cause: "", fix: "", ...f });
const judged = (f: { steps: number[]; facts: string[]; cause?: string; kind?: string; asks?: object[] }): RunJudgement => ({
  run_dir: "r", model: "m", n: 1, llm: { calls: 0, cost_usd: 0, wall_ms: 0 },
  trials: [{ trial: 1, dir: "trial-01", model: "m", rejected: [], llm: {}, findings: [finding({ actor: "sato", cause: f.cause ?? "work_process", work_process_kind: f.kind, steps: f.steps, evidence: { facts: f.facts, screenshots: [] }, asks: f.asks })] }],
  clusters: [{ id: "c1", title: "承認が遅れて発注が止まった", cause: f.cause ?? "work_process", severity: "medium", members: [{ trial: 1, index: 0 }], trials: [1], k: 1, n: 1, rate: 1 }],
}) as unknown as RunJudgement;

test("評価役のまとまりと記録の課題は、根拠の手か連絡が重なれば 1 件にする。題の言葉では決めない", async () => {
  const r = await waiting("11:00");
  const [own] = find([r]);
  const same = find([r], judged({ steps: own.refs[0].steps, facts: [], kind: "waiting_for_confirmation" }));
  assert.deepEqual(same.map((i) => [i.title, i.cluster]), [[own.title, "c1"]]);
  const asks = [{ to: "sato", text: "発注の前に、誰に確かめていますか" }];
  const other = find([r], judged({ steps: [1], facts: [], kind: "miscommunication", asks }));
  assert.equal(other.length, 2);
  // 大きさは、何に使った時間かで言う。待った手を挙げた属人化は、聞いた回数ではなく待った時間
  const sizes = (kind: string, steps: number[]) => find([r], judged({ steps, facts: [], kind })).find((i) => i.cluster)!.size;
  const wait = r.steps.find((s) => s.actor === "sato" && (s.action as { type: string }).type === "wait" && s.t > parseClock("09:10"))!.step;
  assert.deepEqual([sizes("person_dependency", [wait]).of, sizes("person_dependency", [1])], ["wait", { of: "blocked", value: 1, unit: "times" }]);
  // @ts-expect-error 1 つの記号の単位は 1 つ
  const mixed: Size = { of: "asked", value: 3, unit: "min" };
  assert.ok(mixed);
  assert.deepEqual(other.find((i) => i.cluster)!.asks, asks);
  // 模擬の都合で起きたと評価役が見たものは、記録からも出さない
  assert.deepEqual(find([r], judged({ steps: own.refs[0].steps, facts: [], cause: "simulation_artifact" })), []);
  // 画面の課題は、同じ手でも別の出来事
  assert.deepEqual(find([r], judged({ steps: own.refs[0].steps, facts: [], cause: "app_ux" })).map((i) => i.kind).sort(), ["app", "gap"]);
});

test("並びは、起きた割合と失った分の掛け算", () => {
  const w = (title: string, trials: number[], loss: number): Weighed => ({ loss, issue: { title, trials, n: 4 } as unknown as Omit<Issue, "id"> });
  assert.deepEqual(order([w("まれで重い", [1], 60), w("いつも軽い", [1, 2, 3, 4], 10), w("いつも重い", [1, 2, 3, 4], 30)]).map((x) => x.issue.title), ["いつも重い", "まれで重い", "いつも軽い"]);
});

const clause = (n: number, text: string, quote?: string, settled: string[] = []) => ({
  id: `r${n}`, heading: "", text, path: "docs/購入のきまり.md", line: n, source: text, rank: n, score: 1 - n / 10, look: 0, scene: 0, cases: [],
  ...(quote ? { doubt: { quote, why: "", split: { facts: "課長が外出中", reading_a: "先に発注する", reading_b: "了承を待つ" }, settled_by: settled, ask_whom: "課長", ask_what: "外出中の了承は、誰が代わりますか" } } : {}),
});
const REPORT = { rules: [clause(2, "- 急ぎのときは、課長の\n了承で発注してよい。", "課長の了承"), clause(1, "合計が大きいときは見積もりを付ける。", "合計が大きい", ["r3"]), clause(3, "5 万円から大きい合計とする。")], llm: { raters: [], writer: "w", calls: 0, cost_usd: 0 } } as unknown as DoubtReport<RuleText>;

test("迷いは、文書の順に並べて印と読み方を付ける。答えがほかの文にあるものは、課題にしない", async () => {
  const [rules] = rulesOf(REPORT);
  assert.equal(rules.doc, "購入のきまり");
  assert.deepEqual(rules.clauses.map((c) => [c.id, c.level]), [["r1", 3], ["r2", 2], ["r3", 0]]);
  // 改行をまたぐ言葉も、元の文の位置で指す
  const { text, words } = rules.clauses[1];
  assert.equal(text.slice(...words![0]), "課長の\n了承");
  assert.ok(text.startsWith("急ぎ"), "箇条書きの印は出さない");
  const { issues } = buildIssues([await trial([ORDER], { sato: [{ mail: "備品の申請" }] })], NONE, REPORT);
  assert.deepEqual(issues.map((i) => [i.kind, i.title, i.trials.length, i.n]), [["doubt", "「課長の了承」が、2 通りに読める", 0, 1]]);
  assert.deepEqual(issues[0].evidence, { type: "rule", doc: "購入のきまり", clause: "r2" });
});

test("analyze に決まりの文書を渡すと、迷いを課題と digest.md に足し、次の分析でも使う", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "issues-"));
  try {
    const run = path.join(dir, "run");
    const { store } = await waiting("11:00");
    const out = fsStore(path.join(run, "trial-01"));
    for (const name of ["resolved_world.json", "scenario.json", "run_meta.json", "facts.jsonl", "actors.jsonl"]) out.write(name, store.readText(name)!);
    for (const s of store.readText("actors.jsonl")!.trim().split("\n").map((l) => JSON.parse(l))) for (const blob of [s.observation?.blob, s.response]) if (blob) out.write(`blobs/${blob}`, store.readText(`blobs/${blob}`)!);
    const rules = path.join(dir, "購入のきまり.md");
    fs.writeFileSync(rules, "急ぎのときは、課長の了承で発注してよい。\n\n使った後は、棚に戻す。\n");
    const scene = { facts: "事実。", question: "どうするか。", main: "r1" };
    const rulesLlm = () => new ScriptedProvider({ "doubts-rate": [{ r1: 9, r2: 1 }], "doubts-scene": [{ cases: Array(6).fill(scene) }], "doubts-why": [(q) => (q.prompt.includes("provision [r1]") ? { ...REPORT.rules[0].doubt, quote: "課長の了承", settled_by: "" } : { ...REPORT.rules[0].doubt, quote: "棚に戻す", settled_by: "r1" })] });
    const opts = { specs: "none" as const, judgeLlm: new ScriptedProvider({ judge: [{ findings: [] }], "judge-work": [{ findings: [] }] }), log: () => {} };
    const first = await analyzeRun(run, { ...opts, rules: [rules], rulesLlm });
    const kinds = (a: typeof first) => a.issues!.issues.map((i) => i.kind).sort();
    assert.deepEqual(kinds(first), ["doubt", "gap"]);
    const digest = fs.readFileSync(path.join(run, "digest.md"), "utf8");
    assert.match(digest, /## 課題（1 回あたりに失う分の多い順、2 件）/);
    assert.match(digest, /高橋の返事が来るまで、佐藤の仕事が止まる — 1 回中 1 回（行き違い、\d 時間/);
    assert.match(digest, /「課長の了承」が、2 通りに読める — この試行では誰も通らなかった（迷い、2 通り）/);
    assert.match(digest, /- 聞く（課長）: 外出中の了承は、誰が代わりますか/);
    assert.deepEqual(kinds(await analyzeRun(run, opts)), ["doubt", "gap"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
